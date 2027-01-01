package browser

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/plugins/builtin"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

var browserErrors = []error{ErrDomain, ErrDisconnected, ErrStopped, ErrBusy}

const ID = "browser"
const pageObservation = "url title tabId text nodes items links nextOffset"

type browserTool struct{ name, description, required, optional, outputs string }

var browserTools = []browserTool{
	{"browserExplore", "Research a goal starting at a website URL. An Agent reads up to three same-origin pages and returns an answer plus the visited URLs. Use only for open-ended research.", "url goal", "", "text sources"},
	{"browserReadPage", "Read a rendered website by URL in a new workflow tab. Returns title, visible text, links and list items. Prefer this for single-page reads.", "url", "", pageObservation},
	{"browserNavigate", "Open a URL in the current tab or start the browser. Returns a fresh observation. Use before interacting with a website.", "url", "", pageObservation},
	{"browserCurrentUrl", "Return the active tab URL and title after navigation.", "", "", "url title tabId"},
	{"browserSnapshot", "Refresh the active tab observation. Interactive mode by default. Use full for static text and headings too.", "", "mode offset limit", pageObservation},
	{"browserClick", "Activate a non-submitting control by latest ref, e.g. first link via 1/links/0/ref. Returns a fresh observation. No sends or purchases.", "ref", "intent", pageObservation},
	{"browserType", "Fill a draft text field by current control ref, without submitting. Never use for credentials.", "ref text", "", pageObservation + " fields"},
	{"browserFillForm", "Fill up to 50 distinct controls by their current refs without submitting. Use fill, select or check.", "fields", "", pageObservation + " fields"},
	{"browserOpenTab", "Open another URL in a new task-owned tab and focus it.", "url", "", pageObservation},
	{"browserListTabs", "List only this workflow's open browser tabs with title, URL, id and active flag.", "", "", "tabs activeTabId"},
	{"browserSwitchTab", "Focus a tab in this run by tabId and return a fresh observation.", "tabId", "", pageObservation},
	{"browserCloseTab", "Close a tab by tabId. Returns closed and activeTabId.", "tabId", "", "closed activeTabId"},
	{"browserDiscardTask", "End this workflow's browsing session and discard its tabs.", "", "", "discarded"},
}
var browserFields = map[string]tools.Field{
	"goal":        {Type: "string", Description: "Research question about the site."},
	"sources":     {Type: "array", Description: "Visited pages in order, each with url and title."},
	"url":         {Type: "string", Description: "An HTTP or HTTPS URL to open in your paired Chrome browser."},
	"title":       {Type: "string", Description: "Rendered document title."},
	"text":        {Type: "string", Description: "Visible web page text or plain text to type."},
	"tabId":       {Type: "string", Description: "Opaque tab ID in this workflow."},
	"ref":         {Type: "string", Description: "Current control reference returned by a browser observation."},
	"mode":        {Type: "string", Description: "interactive or full."},
	"offset":      {Type: "integer", Description: "Zero-based node offset."},
	"limit":       {Type: "integer", Description: "1 to 150 nodes."},
	"intent":      {Type: "string", Description: "activate only, never submit."},
	"nextOffset":  {Type: "integer", Description: "Next node offset, or -1 at the end."},
	"items":       {Type: "array", Description: "Named list items in the Chrome accessibility tree, each with a title. May be empty."},
	"links":       {Type: "array", Description: "Visible same-origin links with url, title and ref in page order."},
	"nodes":       {Type: "array", Description: "Accessibility rows with role and name. Interactive rows include ref."},
	"fields":      {Type: "array", Description: "Input objects with ref, action and value (or checked for check). Result objects contain ref and status."},
	"tabs":        {Type: "array", Description: "Open tabs with id, title, url, active and taskOwned."},
	"activeTabId": {Type: "string", Description: "Current tab ID, empty when none."},
	"closed":      {Type: "boolean", Description: "Whether the tab closed."},
	"discarded":   {Type: "boolean", Description: "Whether the session was discarded."},
}

func browserSpec(names, desc string) tools.DataSpec {
	spec := tools.DataSpec{Fields: map[string]tools.Field{}, Description: desc}
	for _, k := range strings.Fields(names) {
		spec.Fields[k] = browserFields[k]
	}
	return spec
}

func (t browserTool) enabled(hasModel bool) bool {
	return t.name != "browserExplore" || hasModel
}

func Plugin(installed, hasModel bool) builtin.Plugin {
	p := builtin.Plugin{
		ID: ID, Name: "Browser", Installed: installed,
		Categories:  []tools.Category{tools.DataRetrieval, "browser_automation"},
		Description: "Use your Chrome extension to read websites and work with tabs, links and forms.",
	}
	for _, t := range browserTools {
		if t.enabled(hasModel) {
			p.ToolCount++
		}
	}
	return p
}

// Bind the server to one operation. The run context is captured on the server
// side and is never serialized into an MCP tool argument.
func (t browserTool) call(ctx context.Context, args actions.Object, complete chat.Complete) (actions.Result, error) {
	server := mcp.NewServer(&mcp.Implementation{Name: "brian-browser", Version: "1.0.0"}, nil)
	schema := map[string]any{"type": "object", "properties": browserSpec(t.required+" "+t.optional, t.description).Fields, "additionalProperties": false}
	if t.required != "" {
		schema["required"] = strings.Fields(t.required)
	}
	server.AddTool(&mcp.Tool{Name: t.name, Description: t.description, InputSchema: schema}, func(c context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		var data json.RawMessage
		var err error
		if t.name == "browserExplore" {
			data, err = Explore(c, req.Params.Arguments, complete)
		} else {
			data, err = Call(c, t.name, req.Params.Arguments)
		}
		if err != nil {
			for _, issue := range browserErrors {
				if errors.Is(err, issue) {
					return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: issue.Error()}}}, nil
				}
			}
			return nil, err
		}
		return &mcp.CallToolResult{StructuredContent: data, Content: []mcp.Content{&mcp.TextContent{Text: "Browser observation"}}}, nil
	})
	st, ct := mcp.NewInMemoryTransports()
	ss, err := server.Connect(ctx, st, nil)
	if err != nil {
		return nil, err
	}
	defer ss.Close()
	cs, err := mcp.NewClient(&mcp.Implementation{Name: "brian", Version: "1.0.0"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		return nil, err
	}
	defer cs.Close()
	reply, err := cs.CallTool(ctx, &mcp.CallToolParams{Name: t.name, Arguments: args})
	if err == nil && reply.IsError && len(reply.Content) == 1 {
		if msg, ok := reply.Content[0].(*mcp.TextContent); ok {
			for _, issue := range browserErrors {
				if msg.Text == issue.Error() {
					return nil, issue
				}
			}
		}
	}
	if err != nil || reply.IsError {
		return nil, ErrUnavailable
	}
	raw, err := json.Marshal(reply.StructuredContent)
	var result actions.Object
	if err != nil || json.Unmarshal(raw, &result) != nil || result == nil {
		return nil, ErrUnavailable
	}
	return result, nil
}

func Register(store *postgres.Store, handlers map[string]actions.Workflow, catalog tools.Catalog, complete chat.Complete) error {
	for _, t := range browserTools {
		if !t.enabled(complete != nil) {
			continue
		}
		if _, exists := handlers[t.name]; exists {
			return errors.New("browser action name reserved")
		}
		info := tools.Info{Name: t.name, Provider: ID, Type: tools.MCP, Description: t.description, RequiredInputs: strings.Fields(t.required),
			Categories: []tools.Category{ID, "browser_automation"}, InputSpec: browserSpec(t.required+" "+t.optional, t.description), OutputSpec: browserSpec(t.outputs, t.description)}
		if t.name == "browserExplore" || t.name == "browserReadPage" || t.name == "browserSnapshot" || t.name == "browserCurrentUrl" || t.name == "browserListTabs" {
			info.Categories = append(info.Categories, tools.DataRetrieval)
		}
		for _, category := range info.Categories {
			catalog[category] = append(catalog[category], info)
		}
		handlers[t.name] = actions.Once(func(ctx context.Context, e workflow.Event) (actions.Result, error) {
			var input actions.Object
			if json.Unmarshal(e.Data, &input) != nil {
				return nil, tools.ErrInput
			}
			args := actions.Object{}
			for _, k := range info.RequiredInputs {
				if input[k] == nil {
					return nil, tools.ErrInput
				}
			}
			for k := range info.InputSpec.Fields {
				if v, ok := input[k]; ok {
					args[k] = v
				}
			}
			var out actions.Result
			err := store.Library(ctx, ID, func(*postgres.Library) error {
				var callErr error
				out, callErr = t.call(ctx, args, complete)
				return callErr
			})
			return out, err
		})
	}
	return nil
}
