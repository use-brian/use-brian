package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func TestToolChain(t *testing.T) {
	t.Setenv("WORKFLOW_SIGNING_SECRET", "")
	t.Setenv("CONTACTS_API_TOKEN", "test-only")
	t.Setenv("MAIL_MCP_TOKEN", "mail-only")
	server := mcp.NewServer(&mcp.Implementation{Name: "mock-mail", Version: "1.0"}, nil)
	type message struct {
		To   string `json:"to"`
		Body string `json:"body"`
	}
	type receipt struct {
		Accepted bool `json:"accepted"`
	}
	mcp.AddTool(server, &mcp.Tool{Name: "send_email"}, func(_ context.Context, req *mcp.CallToolRequest, in message) (*mcp.CallToolResult, receipt, error) {
		if in.To != "test@example.org" || in.Body != "HELLO" {
			return nil, receipt{}, fmt.Errorf("unexpected mapped input")
		}
		return nil, receipt{true}, nil
	})
	server.AddTool(&mcp.Tool{Name: "refuse", InputSchema: map[string]any{"type": "object"}}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: "private upstream error"}}}, nil
	})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /contacts", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "id=acct+1" || r.Header.Get("Authorization") != "Bearer test-only" {
			t.Error("unexpected query or authorization")
			http.Error(w, "bad request", 400)
			return
		}
		fmt.Fprint(w, `{"email":"test@example.org","text":"hello","contacts":[{"address":"test@example.org","messages":[{"body":"hello"}]}]}`)
	})
	mux.Handle("/mcp", mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil))
	remote := httptest.NewServer(mux)
	defer remote.Close()

	t.Setenv("WORKFLOW_CONTACTS_API_URL", remote.URL+"/contacts")
	t.Setenv("WORKFLOW_MAIL_MCP_URL", remote.URL+"/mcp")
	defs := append(registry.Connectors(), tools.Definition{
		Name: "rejected", Categories: []tools.Category{tools.Email}, Type: tools.MCP, Tool: "refuse", URL: remote.URL + "/mcp",
		InputSpec: tools.DataSpec{Description: "Any request."}, OutputSpec: tools.DataSpec{Description: "Always returns an error."},
	})
	handlers := registry.Actions()
	catalog, err := tools.Register(defs, handlers)
	if err != nil {
		t.Fatal(err)
	}
	handler := apiRoutes(nil, handlers, catalog)
	list := httptest.NewRecorder()
	handler.ServeHTTP(list, httptest.NewRequest(http.MethodGet, "/api/tools", nil))
	if list.Code != 200 || len(catalog[tools.Email]) != 2 || len(catalog[tools.DataRetrieval]) != 1 ||
		strings.Contains(list.Body.String(), remote.URL) || strings.Contains(list.Body.String(), "CONTACTS_API_TOKEN") || strings.Contains(list.Body.String(), "test-only") {
		t.Fatalf("unexpected catalog: %s", list.Body)
	}
	filtered := httptest.NewRecorder()
	handler.ServeHTTP(filtered, httptest.NewRequest(http.MethodGet, "/api/tools?category=data_retrieval", nil))
	var selected tools.Catalog
	if err := json.Unmarshal(filtered.Body.Bytes(), &selected); err != nil || len(selected) != 1 || len(selected[tools.DataRetrieval]) != 1 {
		t.Fatalf("unexpected filtered catalog: %s", filtered.Body)
	}
	contact := selected[tools.DataRetrieval][0]
	if contact.Name != "lookup_contact" || contact.Description == "" || !slices.Equal(contact.RequiredInputs, []string{"customerId"}) ||
		!slices.Equal(contact.Categories, []tools.Category{tools.DataRetrieval, tools.Contacts}) ||
		contact.InputSpec.Description == "" || contact.OutputSpec.Description == "" ||
		contact.InputSpec.Fields["customerId"].Type != "string" {
		t.Fatalf("missing capability metadata: %+v", contact)
	}
	var all tools.Catalog
	if err := json.Unmarshal(list.Body.Bytes(), &all); err != nil {
		t.Fatal(err)
	}
	if len(all[tools.Contacts]) != 1 || all[tools.Contacts][0].Name != contact.Name || len(all[tools.Communication]) != 1 {
		t.Fatalf("missing secondary categories: %s", list.Body)
	}
	mail := all[tools.Communication][0]
	if mail.Name != "send_email" || !slices.Equal(mail.RequiredInputs, []string{"email", "text"}) ||
		mail.OutputSpec.Fields["accepted"].Type != "boolean" {
		t.Fatalf("incomplete email metadata: %+v", mail)
	}
	for _, name := range mail.RequiredInputs {
		out, in := contact.OutputSpec.Fields[name], mail.InputSpec.Fields[name]
		if out.Description == "" || in.Description == "" || out.Type != in.Type {
			t.Fatalf("incompatible field %q: %+v -> %+v", name, out, in)
		}
	}
	response := postEvent(handler, `{"trigger":"message","actions":["lookup_contact","uppercase","send_email"],"data":{"customerId":"acct 1","ignored":"private"}}`, "")
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"result":{"accepted":true}`) {
		t.Fatalf("chain status %d: %s", response.Code, response.Body)
	}
	response = postEvent(handler, `{
		"trigger":"message","actions":["lookup_contact","uppercase","send_email"],
		"data":{"customerId":"acct 1"},
		"inputMappings":{
			"2":{"text":{"step":1,"path":"/contacts/0/messages/0/body"}},
			"3":{"email":{"step":1,"path":"/contacts/0/address"},"text":{"step":2,"field":"text"}}
		}
	}`, "")
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"result":{"accepted":true}`) ||
		!strings.Contains(response.Body.String(), `"result":{"text":"HELLO"}`) {
		t.Fatalf("mapped chain status %d: %s", response.Code, response.Body)
	}
	for _, tc := range []struct {
		body   string
		status int
	}{
		{`{"trigger":"message","action":"lookup_contact"}`, 400},
		{`{"trigger":"message","action":"data_retrieval","data":{"customerId":"acct 1"}}`, 400},
		{`{"trigger":"message","actions":["rejected","count"]}`, 502},
	} {
		rec := postEvent(handler, tc.body, "")
		if rec.Code != tc.status || strings.Contains(rec.Body.String(), "private upstream error") {
			t.Fatalf("status %d: %s", rec.Code, rec.Body)
		}
	}
	t.Run("LLM chooses API then MCP", func(t *testing.T) {
		testPlannerHTTP(t, handlers, catalog)
	})
}

func TestAPITool(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /submit", func(w http.ResponseWriter, r *http.Request) {
		var args map[string]string
		if err := json.NewDecoder(r.Body).Decode(&args); err != nil || args["recipient"] != "test@example.org" || len(args) != 1 || r.Header.Get("Idempotency-Key") != "run:1:2" {
			t.Error("incorrect request body or idempotency key")
		}
		fmt.Fprint(w, `[1,9007199254740993]`)
	})
	mux.HandleFunc("GET /redirect", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/forbidden", http.StatusFound)
	})
	mux.HandleFunc("/forbidden", func(http.ResponseWriter, *http.Request) { t.Error("redirect followed") })
	remote := httptest.NewServer(mux)
	defer remote.Close()
	handlers := registry.Actions()
	defs := []tools.Definition{
		{
			Name: "send", Type: tools.API, Method: http.MethodPost, Categories: []tools.Category{tools.Email}, URL: remote.URL + "/submit", Input: map[string]string{"recipient": "address"},
			InputSpec:  tools.DataSpec{Description: "Email recipient.", Fields: map[string]tools.Field{"address": {Type: "string", Description: "Recipient email address."}}},
			OutputSpec: tools.DataSpec{Description: "Receipt numbers."},
		},
		{
			Name: "redirect", Type: tools.API, Method: http.MethodGet, Categories: []tools.Category{tools.DataRetrieval}, URL: remote.URL + "/redirect",
			InputSpec: tools.DataSpec{Description: "No input."}, OutputSpec: tools.DataSpec{Description: "Redirect response."},
		},
	}
	if _, err := tools.Register(defs, handlers); err != nil {
		t.Fatal(err)
	}
	event := workflow.Event{RunID: "run", Step: 2, Data: json.RawMessage(`{"address":"test@example.org","ignored":true}`)}
	result, err := handlers["send"].Run(t.Context(), event)
	raw, _ := json.Marshal(result)
	if err != nil || string(raw) != `{"value":[1,9007199254740993]}` {
		t.Fatalf("API result %s error %v", raw, err)
	}
	if _, err := handlers["redirect"].Run(t.Context(), event); err == nil {
		t.Fatal("expected redirect error")
	}
}

func TestInvalidTools(t *testing.T) {
	t.Setenv("TEST_UNSET", "")
	valid := tools.Definition{
		Name: "valid", Type: tools.API, Categories: []tools.Category{tools.DataRetrieval}, Method: http.MethodGet, URL: "https://example.org",
		InputSpec: tools.DataSpec{Description: "No input."}, OutputSpec: tools.DataSpec{Description: "Record list."},
	}
	for _, mutate := range []func(*tools.Definition){
		func(d *tools.Definition) { d.Name = "count" },
		func(d *tools.Definition) { d.Name = "valid" },
		func(d *tools.Definition) { d.URL = "file:///tmp" },
		func(d *tools.Definition) { d.Categories = nil },
		func(d *tools.Definition) { d.Categories = []tools.Category{tools.Email, " "} },
		func(d *tools.Definition) { d.InputSpec.Description = "" },
		func(d *tools.Definition) { d.OutputSpec.Description = " " },
		func(d *tools.Definition) { d.Input = map[string]string{"id": "undocumented"} },
		func(d *tools.Definition) { d.OutputSpec.Fields = map[string]tools.Field{"count": {Type: "integer"}} },
		func(d *tools.Definition) { d.Type = tools.MCP; d.Method = "" },
		func(d *tools.Definition) { d.TokenEnv = "TEST_UNSET" },
	} {
		bad := valid
		bad.Name = "bad"
		mutate(&bad)
		handlers := registry.Actions()
		if _, err := tools.Register([]tools.Definition{valid, bad}, handlers); err == nil || handlers["valid"].Action != nil {
			t.Errorf("invalid definition accepted: %v", bad)
		}
	}
}

func TestConfiguredToolsAreOptIn(t *testing.T) {
	t.Setenv("WORKFLOW_CONTACTS_API_URL", "")
	t.Setenv("WORKFLOW_MAIL_MCP_URL", "")
	if len(registry.Connectors()) != 0 {
		t.Fatal("unexpected tools without endpoints")
	}
	t.Setenv("WORKFLOW_CONTACTS_API_URL", "https://contacts.example.org")
	t.Setenv("CONTACTS_API_TOKEN", "test-only")
	handlers := registry.Actions()
	catalog, err := tools.Register(registry.Connectors(), handlers)
	if err != nil || len(catalog) != 2 || handlers["lookup_contact"].Action == nil || handlers["send_email"].Action != nil {
		t.Fatalf("unexpected configured tools: %v %v", catalog, err)
	}
}

func TestToolCategoryDiscovery(t *testing.T) {
	t.Setenv("WORKFLOW_CONTACTS_API_URL", "https://contacts.example.org")
	t.Setenv("CONTACTS_API_TOKEN", "test-only")
	t.Setenv("WORKFLOW_MAIL_MCP_URL", "")
	defs := registry.Connectors()
	defs[0].Categories = append(defs[0].Categories, tools.Contacts)
	handlers := registry.Actions()
	catalog, err := tools.Register(defs, handlers)
	if err != nil {
		t.Fatal(err)
	}
	handler := apiRoutes(nil, handlers, catalog)
	for _, category := range []tools.Category{tools.DataRetrieval, tools.Contacts} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/tools?category="+string(category), nil))
		var filtered tools.Catalog
		if err := json.Unmarshal(rec.Body.Bytes(), &filtered); err != nil || len(filtered) != 1 || len(filtered[category]) != 1 {
			t.Fatalf("unexpected catalog for %s: %s", category, rec.Body)
		}
		info := filtered[category][0]
		if info.Name != "lookup_contact" || !slices.Equal(info.Categories, []tools.Category{tools.DataRetrieval, tools.Contacts}) {
			t.Fatalf("unexpected categories: %+v", info)
		}
	}
}

func TestPostgresToolRecovery(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	var requests atomic.Int32
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != "POST" || !strings.HasSuffix(r.Header.Get("Idempotency-Key"), ":1:2") {
			t.Error("missing recovered step key")
		}
		var input map[string]string
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input["name"] != "Sam" {
			t.Error("incorrect transformed input")
		}
		fmt.Fprint(w, `{"messages":[{"salutation":"hi"},{"salutation":"hello"}]}`)
	}))
	defer remote.Close()
	defs := []tools.Definition{{
		Name: "greeting", Categories: []tools.Category{tools.DataRetrieval}, Type: tools.API, Method: http.MethodPost,
		URL: remote.URL, Input: map[string]string{"name": "text"},
		InputSpec:  tools.DataSpec{Description: "Name to greet.", Fields: map[string]tools.Field{"text": {Type: "string", Description: "First name."}}},
		OutputSpec: tools.DataSpec{Description: "Greeting text."},
	}}
	event, err := workflow.DecodeEvent([]byte(`{
		"trigger":"webhook","actions":["trim","greeting","uppercase"],"data":{"text":"  Sam "},
		"inputMappings":{"3":{"text":{"step":2,"path":"/messages/1/salutation"}}}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	run, err := db.Start(ctx, event, 1)
	if err != nil {
		t.Fatal(err)
	}
	run.Close()
	handlers := registry.Actions()
	if _, err := tools.Register(defs, handlers); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := runner.RecoverPending(ctx, db, handlers); err != nil {
			t.Fatal(err)
		}
	}
	var saved bool
	err = conn.QueryRow(ctx, `
		SELECT status='succeeded' AND history #>> '{0,action,steps,1,result,messages,1,salutation}'='hello'
			AND history #>> '{0,action,steps,2,result,text}'='HELLO'
		FROM workflow_runs WHERE id=$1`, run.ID).Scan(&saved)
	if err != nil || !saved || requests.Load() != 1 {
		t.Fatalf("unexpected tool recovery: %v, calls %d", err, requests.Load())
	}
}
