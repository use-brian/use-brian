package browser

import (
	"context"
	"encoding/json"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Driver interface {
	Call(context.Context, string, json.RawMessage) (json.RawMessage, error)
	Close()
}
type factoryKey struct{}
type sessionKey struct{}

func WithDriver(ctx context.Context, makeDriver func() Driver) context.Context {
	return context.WithValue(ctx, factoryKey{}, makeDriver)
}
func (r *Relay) ForOwner(ctx context.Context, o Owner) context.Context {
	if ctx.Value(factoryKey{}) != nil {
		return ctx
	}
	return WithDriver(ctx, func() Driver { return &task{relay: r, owner: o, tabs: map[string]bool{}} })
}
func WithSession(ctx context.Context) (context.Context, func()) {
	factory, ok := ctx.Value(factoryKey{}).(func() Driver)
	if !ok {
		return ctx, func() {}
	}
	d := factory()
	return context.WithValue(ctx, sessionKey{}, d), d.Close
}
func Call(ctx context.Context, tool string, input json.RawMessage) (json.RawMessage, error) {
	d, ok := ctx.Value(sessionKey{}).(Driver)
	if !ok {
		return nil, ErrDisconnected
	}
	return d.Call(ctx, tool, input)
}

type task struct {
	mu      sync.Mutex
	relay   *Relay
	owner   Owner
	peer    *peer
	retired bool
	tabs    map[string]bool
	active  string
	serial  int
	refs    map[string]node
}

func (t *task) Close() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.finish()
}
func (t *task) finish() {
	t.retired = true
	if t.peer == nil {
		return
	}
	defer t.peer.busy.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if t.peer.command(ctx, "stop", map[string]any{}, nil) != nil {
		t.peer.conn.CloseNow()
	}
	t.peer = nil
}
func (t *task) acquire() error {
	if t.retired {
		return ErrStopped
	}
	if t.peer != nil {
		return nil
	}
	t.relay.mu.Lock()
	defer t.relay.mu.Unlock()
	p := t.relay.peers[t.owner]
	if p == nil {
		return ErrDisconnected
	}
	if !p.busy.TryLock() {
		return ErrBusy
	}
	t.peer = p
	return nil
}

type node struct {
	Role     string `json:"role"`
	Name     string `json:"name"`
	Ref      string `json:"ref,omitempty"`
	LinkURL  string `json:"linkUrl,omitempty"`
	Disabled bool   `json:"disabled,omitempty"`
	Checked  any    `json:"checked,omitempty"`
}
type args struct {
	URL, Ref, Text, TabID, Mode, Intent string
	Fields                              []map[string]any
	Offset                              int
	Limit                               *int
}
type object = map[string]any

func webURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.User == nil && !strings.Contains(raw, "\\")
}

func (t *task) Call(ctx context.Context, tool string, raw json.RawMessage) (json.RawMessage, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	var a args
	if json.Unmarshal(raw, &a) != nil {
		return nil, ErrUnavailable
	}
	if err := t.acquire(); err != nil {
		return nil, err
	}
	data, err := t.apply(ctx, tool, a)
	if err != nil {
		t.finish()
		return nil, err
	}
	return json.Marshal(data)
}

// Only tabs created for this run can be inspected or closed. In particular,
// never expose the user's original consent tab or a previous workflow's tabs.
func (t *task) selectTab(ctx context.Context, id string) error {
	if !t.tabs[id] {
		return ErrUnavailable
	}
	if err := t.peer.command(ctx, "switchTab", object{"tabId": id}, nil); err != nil {
		return err
	}
	t.active = id
	t.refs = nil
	return nil
}

var committing = regexp.MustCompile(`(?i)\b(send|submit|pay|buy|purchase|post|publish|delete|transfer|order|subscribe|sign in|log in|confirm|save|upload|remove|checkout|book|invite|accept)\b`)

func (t *task) apply(ctx context.Context, tool string, a args) (object, error) {
	send := t.peer.command
	if t.active != "" && tool != "browserDiscardTask" {
		if err := t.checkTab(ctx); err != nil {
			return nil, err
		}
	}
	switch tool {
	case "browserDiscardTask":
		t.finish()
		return object{"discarded": true}, nil
	case "browserReadPage", "browserOpenTab", "browserNavigate":
		if !webURL(a.URL) {
			return nil, ErrDomain
		}
		if tool == "browserNavigate" && t.active != "" {
			if err := send(ctx, "navigate", object{"url": a.URL}, nil); err != nil {
				return nil, err
			}
		} else {
			var tab struct{ TabID string }
			if err := send(ctx, "openTab", object{"url": a.URL}, &tab); err != nil {
				return nil, err
			}
			if tab.TabID == "" {
				return nil, ErrUnavailable
			}
			t.active = tab.TabID
			t.tabs[t.active] = true
		}
	case "browserListTabs":
		tabs := []object{}
		if len(t.tabs) > 0 {
			var data struct{ Tabs []object }
			if err := send(ctx, "listTabs", object{}, &data); err != nil {
				return nil, err
			}
			for _, tab := range data.Tabs {
				id, _ := tab["id"].(string)
				if t.tabs[id] && tab["taskOwned"] == true {
					tabs = append(tabs, tab)
				}
			}
		}
		return object{"tabs": tabs, "activeTabId": t.active}, nil
	case "browserSwitchTab":
		if err := t.selectTab(ctx, a.TabID); err != nil {
			return nil, err
		}
	case "browserCloseTab":
		if !t.tabs[a.TabID] {
			return nil, ErrUnavailable
		}
		if err := send(ctx, "closeTab", object{"tabId": a.TabID}, nil); err != nil {
			return nil, err
		}
		delete(t.tabs, a.TabID)
		if t.active == a.TabID {
			t.active = ""
			for id := range t.tabs {
				t.active = id
				break
			}
		}
		if t.active != "" {
			if err := t.selectTab(ctx, t.active); err != nil {
				return nil, err
			}
		}
		return object{"closed": true, "activeTabId": t.active}, nil
	default:
		if t.active == "" {
			return nil, ErrUnavailable
		}
		switch tool {
		case "browserCurrentUrl":
			var tab struct{ URL, Title string }
			if err := send(ctx, "currentUrl", object{}, &tab); err != nil {
				return nil, err
			}
			if !webURL(tab.URL) {
				return nil, ErrDomain
			}
			return object{"url": tab.URL, "title": tab.Title, "tabId": t.active}, nil
		case "browserSnapshot":
			if a.Mode == "" {
				a.Mode = "interactive"
			}
		case "browserClick":
			n, ok := t.refs[a.Ref]
			if !ok || n.Disabled || n.Name == "" || committing.MatchString(n.Name) || (a.Intent != "" && a.Intent != "activate") || (n.Role == "link" && !webURL(n.LinkURL)) {
				return nil, ErrUnavailable
			}
			if err := send(ctx, "click", object{"ref": n.Ref}, nil); err != nil {
				return nil, err
			}
		case "browserType", "browserFillForm":
			if tool == "browserType" {
				a.Fields = []object{{"ref": a.Ref, "action": "fill", "value": a.Text}}
			}
			if len(a.Fields) < 1 || len(a.Fields) > 50 {
				return nil, ErrUnavailable
			}
			original := map[string]string{}
			for _, field := range a.Fields {
				ref, _ := field["ref"].(string)
				n, ok := t.refs[ref]
				if !ok || n.Disabled || original[n.Ref] != "" || !slices.Contains([]string{"textbox", "textfield", "searchbox", "checkbox", "combobox", "radio", "spinbutton", "popupbutton", "listbox"}, n.Role) {
					return nil, ErrUnavailable
				}
				original[n.Ref] = ref
				field["ref"] = n.Ref
			}
			var result struct{ Fields []object }
			if err := send(ctx, "fillForm", object{"fields": a.Fields}, &result); err != nil {
				return nil, err
			}
			if len(result.Fields) != len(a.Fields) {
				return nil, ErrUnavailable
			}
			for _, field := range result.Fields {
				ref, _ := field["ref"].(string)
				if field["status"] != "success" || original[ref] == "" {
					return nil, ErrUnavailable
				}
				field["ref"] = original[ref]
			}
			out, err := t.observe(ctx, args{}, false)
			if err == nil {
				out["fields"] = result.Fields
			}
			return out, err
		default:
			return nil, ErrUnavailable
		}
	}
	return t.observe(ctx, a, tool == "browserClick")
}

// Chrome may still be committing a new tab's first navigation when openTab
// returns. Never consume the original consent tab if a task tab disappears.
func (t *task) checkTab(ctx context.Context) error {
	deadline := time.Now().Add(12 * time.Second)
	for {
		var state struct {
			ActiveTabID string
			Tabs        []struct {
				ID, URL   string
				TaskOwned bool
			}
		}
		if err := t.peer.command(ctx, "listTabs", object{}, &state); err != nil {
			return err
		}
		if state.ActiveTabID != t.active || !t.tabs[t.active] {
			return ErrStopped
		}
		for _, tab := range state.Tabs {
			if tab.ID != t.active || !tab.TaskOwned {
				continue
			}
			if webURL(tab.URL) {
				return nil
			}
			if tab.URL != "" && tab.URL != "about:blank" {
				return ErrDomain
			}
		}
		if time.Now().After(deadline) {
			return ErrUnavailable
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(120 * time.Millisecond):
		}
	}
}

func (t *task) observe(ctx context.Context, a args, afterClick bool) (object, error) {
	if err := t.checkTab(ctx); err != nil {
		return nil, err
	}
	if a.Mode == "" {
		a.Mode = "full"
	}
	limit := 150
	if a.Limit != nil {
		limit = *a.Limit
	}
	if a.Offset < 0 || limit < 1 || limit > 150 || (a.Mode != "interactive" && a.Mode != "full") {
		return nil, ErrUnavailable
	}
	var page struct {
		URL, Title string
		Nodes      []node
	}
	// A committed URL can precede the first accessibility tree. Retry only
	// observations, never navigation, clicks or form edits.
	for deadline := time.Now().Add(10 * time.Second); ; {
		if err := t.peer.command(ctx, "snapshot", object{"mode": "full", "afterClick": afterClick}, &page); err != nil {
			return nil, err
		}
		if len(page.Nodes) != 0 || a.URL == "" {
			break
		}
		if time.Now().After(deadline) {
			return nil, ErrUnavailable
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
		if err := t.checkTab(ctx); err != nil {
			return nil, err
		}
	}
	if !webURL(page.URL) {
		return nil, ErrDomain
	}
	if err := t.checkTab(ctx); err != nil {
		return nil, err
	}
	var text strings.Builder
	items, links := []object{}, []object{}
	rows := []node{}
	for _, n := range page.Nodes {
		if n.Role == "statictext" && text.Len() < 24000 {
			text.WriteString(n.Name)
			text.WriteByte('\n')
		}
		if n.Role == "listitem" && len(items) < 100 && strings.TrimSpace(n.Name) != "" {
			items = append(items, object{"title": n.Name})
		}
		if n.Ref != "" || a.Mode == "full" {
			rows = append(rows, n)
		}
	}
	start := min(a.Offset, len(rows))
	end := min(start+limit, len(rows))
	next := -1
	if end < len(rows) {
		next = end
	}
	rows = rows[start:end]
	t.refs = map[string]node{}
	for i, n := range rows {
		if n.Ref == "" {
			continue
		}
		t.serial++
		ref := "@e" + strconv.Itoa(t.serial)
		t.refs[ref] = n
		rows[i].Ref = ref
		if n.Role == "link" && webURL(n.LinkURL) {
			links = append(links, object{"ref": ref, "url": n.LinkURL, "title": n.Name})
		}
	}
	return object{"url": page.URL, "title": page.Title, "tabId": t.active, "text": strings.TrimSpace(text.String()), "items": items, "links": links, "nodes": rows, "nextOffset": next}, nil
}
