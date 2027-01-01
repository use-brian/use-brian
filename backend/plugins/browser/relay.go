// Package browser connects workflow actions to the Use Brian Browser Agent
// extension. The relay never opens a browser or retrieves a website itself.
package browser

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const ExtensionID = "nnmbbacnkekaoccmkmlfaghjaamgdpjn"

var (
	ErrUnavailable  = errors.New("Chrome did not complete the browser action. Check the tab and try again")
	ErrDisconnected = errors.New("connect the Use Brian Chrome extension in Plugins → Browser")
	ErrStopped      = errors.New("browser control stopped or permission declined in Chrome")
	ErrBusy         = errors.New("this Chrome connection is already in use by another workflow")
	ErrDomain       = errors.New("choose an HTTP or HTTPS website that Chrome can control")
)

// Owner comes from the authenticated workspace, never from trigger metadata.
type Owner struct{ Workspace, Member string }
type grant struct {
	owner   Owner
	profile string
	pairing bool
	expires time.Time
}
type Relay struct {
	extensionID string
	mu          sync.Mutex
	grants      map[[32]byte]grant
	peers       map[Owner]*peer
}
type frame struct {
	Type         string          `json:"type"`
	PairingToken string          `json:"pairingToken"`
	ID           string          `json:"id"`
	OK           bool            `json:"ok"`
	Code         string          `json:"code"`
	Data         json.RawMessage `json:"data"`
}
type peer struct {
	conn    *websocket.Conn
	busy    sync.Mutex
	results chan frame
	done    chan struct{}
}

func NewRelay() *Relay {
	id := os.Getenv("BRIAN_BROWSER_EXTENSION_ID")
	if !regexp.MustCompile("^[a-p]{32}$").MatchString(id) {
		id = ExtensionID
	}
	return &Relay{extensionID: id, grants: make(map[[32]byte]grant), peers: make(map[Owner]*peer)}
}
func (r *Relay) ExtensionID() string { return r.extensionID }

// The extension reads the middle segment to associate pairing and session
// identities. Authentication uses the digest of the entire random capability,
// never the untrusted identity claims sent over the wire.
func (r *Relay) issue(g grant) string {
	kind := "browser-ext-session"
	if g.pairing {
		kind = "browser-ext-pair"
	}
	member := g.owner.Member
	if member == "" {
		member = "local-owner"
	}
	body, _ := json.Marshal(map[string]any{"kind": kind, "exp": g.expires.Unix(), "workspaceId": g.owner.Workspace, "userId": member, "browserProfileId": g.profile})
	token := "brian." + base64.RawURLEncoding.EncodeToString(body) + "." + rand.Text()
	r.grants[sha256.Sum256([]byte(token))] = g
	return token
}
func (r *Relay) Pair(o Owner) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	for k, g := range r.grants {
		if time.Now().After(g.expires) || g.owner == o && g.pairing {
			delete(r.grants, k)
		}
	}
	return r.issue(grant{o, rand.Text(), true, time.Now().Add(5 * time.Minute)})
}
func (r *Relay) Connected(o Owner) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.peers[o] != nil
}
func (r *Relay) Revoke(workspace string, member *string) {
	matches := func(o Owner) bool { return o.Workspace == workspace && (member == nil || *member == o.Member) }
	r.mu.Lock()
	defer r.mu.Unlock()
	for k, g := range r.grants {
		if matches(g.owner) {
			delete(r.grants, k)
		}
	}
	for o, p := range r.peers {
		if matches(o) {
			delete(r.peers, o)
			go p.conn.Close(4401, "pairing revoked")
		}
	}
}

func (r *Relay) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Header.Get("Origin") != "chrome-extension://"+r.extensionID {
		http.Error(w, "Chrome extension required", 403)
		return
	}
	// The exact extension origin was checked above. Other origins are forbidden.
	c, err := websocket.Accept(w, req, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(8192)
	ctx, cancel := context.WithTimeout(req.Context(), 8*time.Second)
	defer cancel()
	var hello frame
	if wsjson.Read(ctx, c, &hello) != nil || hello.Type != "hello" {
		return
	}
	key := sha256.Sum256([]byte(hello.PairingToken))
	r.mu.Lock()
	g, ok := r.grants[key]
	if !ok || !time.Now().Before(g.expires) {
		r.mu.Unlock()
		c.Close(4401, "pair again")
		return
	}
	ready := map[string]string{"type": "ready"}
	if g.pairing {
		for k, other := range r.grants {
			if other.owner == g.owner {
				delete(r.grants, k)
			}
		}
		g.pairing = false
		g.expires = time.Now().Add(24 * time.Hour)
		ready["sessionToken"] = r.issue(g)
	}
	p := &peer{conn: c, results: make(chan frame, 1), done: make(chan struct{})}
	if old := r.peers[g.owner]; old != nil {
		go old.conn.Close(4000, "replaced")
	}
	r.peers[g.owner] = p
	r.mu.Unlock()
	defer func() {
		close(p.done)
		r.mu.Lock()
		if r.peers[g.owner] == p {
			delete(r.peers, g.owner)
		}
		r.mu.Unlock()
	}()
	if wsjson.Write(ctx, c, ready) != nil {
		return
	}
	c.SetReadLimit(2 << 20)
	live, end := context.WithDeadline(req.Context(), g.expires)
	defer end()
	for {
		var in frame
		// The extension pings every 20 seconds. Drop stale sockets after
		// three missed heartbeats so the panel offers reconnection.
		read, cancelRead := context.WithTimeout(live, 65*time.Second)
		err := wsjson.Read(read, c, &in)
		cancelRead()
		if err != nil {
			return
		}
		switch in.Type {
		case "ping":
			if wsjson.Write(live, c, map[string]string{"type": "pong"}) != nil {
				return
			}
		case "event":
			// A user Stop, detach, or tab closure fences all pending observations.
			return
		case "result":
			select {
			case p.results <- in:
			default:
				return
			}
		default:
			return
		}
	}
}
func (p *peer) command(ctx context.Context, op string, args any, out any) error {
	id := rand.Text()
	ctx, cancel := context.WithTimeout(ctx, 75*time.Second)
	defer cancel()
	msg := map[string]any{"type": "command", "id": id, "op": op, "args": args, "controlMode": "task_tabs"}
	if wsjson.Write(ctx, p.conn, msg) != nil {
		return ErrDisconnected
	}
	select {
	case <-ctx.Done():
		p.conn.CloseNow()
		return ErrStopped
	case <-p.done:
		return ErrStopped
	case reply := <-p.results:
		if reply.ID != id {
			p.conn.CloseNow()
			return ErrStopped
		}
		if !reply.OK {
			switch reply.Code {
			case "stopped", "consent_denied", "denied", "detached", "tab_closed":
				return ErrStopped
			}
			return ErrUnavailable
		}
		if out != nil && json.Unmarshal(reply.Data, out) != nil {
			return ErrUnavailable
		}
		return nil
	}
}
