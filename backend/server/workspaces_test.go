package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func newWorkspace(t *testing.T, h http.Handler, name string) string {
	t.Helper()
	r := libraryRequest(t, h, "POST", "/api/workspaces", fmt.Sprintf(`{"name":%q}`, name), "", 201)
	var w postgres.Workspace
	if json.Unmarshal(r.Body.Bytes(), &w) != nil || w.ID == "" || len(w.Plugins) != 4 || w.Plugins["projects"] || w.Plugins["crm"] || w.Plugins["page"] || w.Plugins["office"] {
		t.Fatal(r.Body)
	}
	return "/api/workspaces/" + w.ID
}

func TestWorkspaceIsolation(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	a, b := newWorkspace(t, h, "Alpha"), newWorkspace(t, h, "Beta")
	request := func(method, path, body string, code int) string {
		return libraryRequest(t, h, method, path, body, "", code).Body.String()
	}
	for i, scope := range []string{a, b, "/api"} {
		request("POST", scope+"/sequences", `{"name":"shared","actions":["count"]}`, 201)
		request("POST", scope+"/workflows", `{"name":"same","actions":["@shared"]}`, 201)
		for j := 1; j <= i+1; j++ {
			got := request("POST", scope+"/workflows/same/run", `{"trigger":"message"}`, 200)
			if !strings.Contains(got, fmt.Sprintf(`"count":%d`, j)) {
				t.Fatal(got)
			}
		}
	}
	request("POST", a+"/workflows", `{"name":"private","action":"trim"}`, 201)
	request("GET", b+"/workflows/private", "", 404)
	request("POST", b+"/workflows", `{"name":"invalid","action":"count","onSuccess":"private"}`, 400)
	request("PUT", a+"/sequences/shared", `{"version":1,"actions":["trim"]}`, 200)
	if strings.Contains(request("GET", b+"/sequences/shared", "", 200), "trim") {
		t.Fatal("sequence crossed workspaces")
	}
	request("GET", "/api/workspaces/nonexistent/workflows", "", 404)
	request("POST", a+"/mcp/page", "{}", 403)
	request("POST", a+"/events", `{"trigger":"message","action":"renderPage","data":{"title":"A"}}`, 400)
	request("PUT", a+"/plugins/page", "", 200)
	if !strings.Contains(request("GET", a+"/tools", "", 200), "renderPage") || strings.Contains(request("GET", b+"/tools", "", 200), "renderPage") {
		t.Fatal("workspace catalog")
	}
	request("POST", a+"/mcp/office", "{}", 403)
	request("PUT", b+"/plugins/page", "", 200)
	scoped := db.Scope(strings.TrimPrefix(a, "/api/workspaces/"))
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","action":"renderPage","data":{"title":"Memo","text":"Alpha"}}`))
	if err != nil {
		t.Fatal(err)
	}
	run, err := scoped.Start(ctx, event, 1)
	if err != nil {
		t.Fatal(err)
	}
	// Stop after the content write but before the workflow checkpoint.
	ws, err := scoped.Workspace(ctx)
	if err != nil {
		t.Fatal(err)
	}
	handlers, _, err := registry.ForWorkspace(scoped, ws, registry.Actions(), tools.Catalog{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	event.RunID = run.ID
	result, err := handlers["renderPage"].Action(run.WithRun(ctx), event)
	run.Close()
	if err != nil {
		t.Fatal(err)
	}
	id := result.(actions.Object)["pageId"]
	var check int
	other := db.Scope(strings.TrimPrefix(b, "/api/workspaces/"))
	if wrong, err := other.Claim(ctx, run.ID); err != nil || wrong != nil {
		t.Fatal("wrong workspace claimed run")
	}
	request("DELETE", a+"/plugins/page", "", 200)
	if _, err := handlers["renderPage"].Action(ctx, event); err == nil {
		t.Fatal("disabled tool ran")
	}
	if err := recoverWorkspaces(ctx, db, registry.Actions(), tools.Catalog{}); err != nil {
		t.Fatal(err)
	}
	if ids, err := scoped.Pending(ctx); err != nil || len(ids) != 1 {
		t.Fatal("disabled tool should remain pending", err)
	}
	request("PUT", a+"/plugins/page", "", 200)
	if err := recoverWorkspaces(ctx, db, registry.Actions(), tools.Catalog{}); err != nil {
		t.Fatal(err)
	}
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM workspace_items").Scan(&check); err != nil || check != 1 {
		t.Fatal("duplicated write", err, check)
	}
	if ids, err := scoped.Pending(ctx); err != nil || len(ids) != 0 {
		t.Fatal("missing recovery", err)
	}
	read := fmt.Sprintf(`{"trigger":"message","action":"getCurrentPage","data":{"pageId":%s}}`, id)
	request("POST", a+"/events", read, 200)
	request("POST", b+"/events", read, 404)
	if strings.Contains(request("POST", b+"/events", `{"trigger":"message","action":"listPages"}`, 200), "Memo") {
		t.Fatal("list crossed workspaces")
	}
	// A later step may reference the ID a patch assigns to a new block.
	event.Step = 2
	event.Data = json.RawMessage(fmt.Sprintf(`{"pageId":%s,"expectedVersion":1,"ops":[{"op":"add","block":{"id":"tmp-1","kind":"text"}}]}`, id))
	var mapped string
	for i := 0; i < 2; i++ {
		got, err := handlers["patchPage"].Action(ctx, event)
		if err != nil {
			t.Fatal(err)
		}
		ids := string(got.(actions.Object)["idMap"])
		if !strings.Contains(ids, "tmp-1") || (i > 0 && mapped != ids) {
			t.Fatalf("replayed mapping %q, previous %q", ids, mapped)
		}
		mapped = ids
	}
}

func TestWorkspacePlannerAllowlist(t *testing.T) {
	t.Setenv("WORKFLOW_LLM_URL", "http://localhost:8000/chat")
	t.Setenv("WORKFLOW_LLM_MODEL", "stub")
	for _, enabled := range []bool{false, true, false} {
		ws := postgres.Workspace{Plugins: map[string]bool{"page": enabled, "office": true}}
		handlers, _, err := registry.ForWorkspace(nil, ws, registry.Actions(), tools.Catalog{}, nil)
		if err != nil {
			t.Fatal(err)
		}
		event := workflow.Event{Action: "llm", Goal: "Read the page", AllowedTools: []string{"getCurrentPage"}}
		if _, err := runner.Lookup(event, handlers); (err == nil) != enabled {
			t.Fatal("planner permission did not follow provider state")
		}
	}
}

func TestWorkspaceMCP(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	base := newWorkspace(t, h, "Studio")
	for _, p := range []string{"page", "office"} {
		libraryRequest(t, h, "PUT", base+"/plugins/"+p, "", "", 200)
	}
	remote := httptest.NewServer(h)
	defer remote.Close()
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	connect := func(provider string) *mcp.ClientSession {
		session, err := client.Connect(t.Context(), &mcp.StreamableClientTransport{Endpoint: remote.URL + base + "/mcp/" + provider, DisableStandaloneSSE: true, MaxRetries: -1}, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { session.Close() })
		list, err := session.ListTools(t.Context(), nil)
		if err != nil || len(list.Tools) < 5 {
			t.Fatalf("discovery: %v", err)
		}
		return session
	}
	page, office := connect("page"), connect("office")
	type data = map[string]any
	call := func(session *mcp.ClientSession, name string, args data, wantError bool) data {
		t.Helper()
		got, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil || got.IsError != wantError {
			t.Fatalf("%s: %v %+v", name, err, got)
		}
		if wantError {
			return nil
		}
		return got.StructuredContent.(map[string]any)
	}
	item := call(page, "renderPage", data{"title": "Plan", "text": "Draft"}, false)
	id := item["pageId"]
	call(page, "patchPage", data{"pageId": id, "expectedVersion": 1, "ops": []data{{"op": "setTitle", "title": "Changed"}, {"op": "add", "block": data{"kind": "text", "id": "tmp-1", "text": "Next"}}, {"op": "edit", "blockId": "tmp-1", "patch": data{"text": "Final"}}}}, false)
	call(page, "patchPage", data{"pageId": id, "expectedVersion": 1, "title": "stale"}, true)
	call(page, "patchPage", data{"pageId": id, "expectedVersion": 2, "ops": []data{{"op": "setTitle", "title": "Bad"}, {"op": "delete", "blockId": "absent"}}}, true)
	current := call(page, "exportPage", data{"pageId": id}, false)
	if current["title"] != "Changed" || current["markdown"] != "Draft\n\nFinal" {
		t.Fatal(current)
	}
	call(page, "restorePageVersion", data{"pageId": id, "expectedVersion": 2, "version": 1}, false)
	history := call(page, "getPageHistory", data{"pageId": id}, false)
	if len(history["versions"].([]any)) != 3 {
		t.Fatal(history)
	}
	call(page, "listPages", data{"workspaceId": "default"}, true)
	outline := call(page, "renderPage", data{"title": "Outline", "page": data{"blocks": []data{
		{"id": "a", "kind": "heading"}, {"id": "b", "kind": "heading", "level": 2}, {"id": "c", "kind": "text"}, {"id": "d", "kind": "heading"},
	}}}, false)
	section := call(page, "getSection", data{"pageId": outline["id"], "headingId": "a"}, false)
	span := call(page, "getBlockRange", data{"pageId": outline["id"], "fromBlockId": "c", "toBlockId": "d"}, false)
	if len(section["blocks"].([]any)) != 3 || len(span["blocks"].([]any)) != 2 {
		t.Fatal(section, span)
	}
	call(page, "getBlockRange", data{"pageId": outline["id"], "fromBlockId": "c", "toBlockId": "a"}, true)
	doc := call(office, "createOfficeArtifact", data{"title": "Plan", "family": "document", "text": "Revision 1"}, false)
	aid := doc["artifactId"]
	call(office, "reviseOfficeArtifact", data{"artifactId": aid, "expectedVersion": 1, "text": "Revision 2"}, false)
	call(office, "reviseOfficeArtifact", data{"artifactId": aid, "expectedVersion": 1, "text": "stale"}, true)
	call(office, "changeOfficeLifecycle", data{"artifactId": aid, "expectedVersion": 2, "archived": true}, false)
	archived := call(office, "listOfficeArtifacts", data{"archived": true}, false)
	if len(archived["items"].([]any)) != 1 {
		t.Fatal(archived)
	}
	call(office, "restoreOfficeVersion", data{"artifactId": aid, "expectedVersion": 3, "version": 1}, false)
	if got := call(office, "getOfficeArtifact", data{"artifactId": aid}, false); got["text"] != "Revision 1" {
		t.Fatal(got)
	}
	other := newWorkspace(t, h, "Another")
	libraryRequest(t, h, "PUT", other+"/plugins/office", "", "", 200)
	libraryRequest(t, h, "POST", other+"/events", fmt.Sprintf(`{"trigger":"message","action":"getOfficeArtifact","data":{"artifactId":%q}}`, aid), "", 404)
	chain := `{"trigger":"message","actions":["trim","renderPage","exportPage","createOfficeArtifact","getOfficeArtifact"],
 "inputMappings":{"4":{"text":{"step":3,"field":"markdown"},"title":{"step":2,"field":"title"},"family":{"step":1,"field":"family"}}},
 "data":{"title":"Workflow","family":"document","text":"  Recap  "}}`
	got := libraryRequest(t, h, "POST", base+"/events", chain, "", 200)
	if !strings.Contains(got.Body.String(), `"snapshot":{"text":"Recap"}`) {
		t.Fatal(got.Body)
	}
	libraryRequest(t, h, "DELETE", base+"/plugins/page", "", "", 200)
	libraryRequest(t, h, "POST", base+"/events", chain, "", 400)
}

func TestWorkspaceMigration(t *testing.T) {
	conn, open := testDatabase(t)
	_, err := conn.Exec(t.Context(), `
 CREATE TABLE workflow_definitions (name text PRIMARY KEY, version bigint DEFAULT 1, definition jsonb);
 INSERT INTO workflow_definitions(name,definition) VALUES ('existing','{"name":"existing","action":"count"}');
 CREATE TABLE workflow_counts(trigger_type text PRIMARY KEY,total bigint);
 INSERT INTO workflow_counts VALUES ('message',8);`)
	if err != nil {
		t.Fatal(err)
	}
	db := open()
	db.Close()
	db = open()
	defer db.Close()
	h := routes(db)
	for i, base := range []string{"/api", "/api/workspaces/default"} {
		res := libraryRequest(t, h, "POST", base+"/workflows/existing/run", `{"trigger":"message"}`, "", 200)
		if !strings.Contains(res.Body.String(), fmt.Sprintf(`"count":%d`, 9+i)) {
			t.Fatal(res.Body)
		}
	}
	other := newWorkspace(t, h, "Separate")
	libraryRequest(t, h, "GET", other+"/workflows/existing", "", "", 404)
	libraryRequest(t, h, "POST", "/api/workspaces/default/mcp/page", "{}", "", 403)
	t.Setenv("WORKFLOW_SIGNING_SECRET", "workspace-test")
	h = routes(db)
	libraryRequest(t, h, "GET", other+"/tools", "", "", 401)
	libraryRequest(t, h, "PUT", other+"/plugins/page", "", "", 401)
	libraryRequest(t, h, "POST", other+"/mcp/page", "{}", "", 401)
}

func TestRecordReplay(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	if err := db.SetInstalled(ctx, "crm", true); err != nil {
		t.Fatal(err)
	}
	ws, err := db.Workspace(ctx)
	if err != nil {
		t.Fatal(err)
	}
	handlers, _, err := registry.ForWorkspace(db, ws, registry.Actions(), tools.Catalog{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","action":"createDeal","data":{"title":"Renewal","stage":"qualified"}}`))
	if err != nil {
		t.Fatal(err)
	}
	run, err := db.Start(ctx, event, 1)
	if err != nil {
		t.Fatal(err)
	}
	event.RunID = run.ID
	_, err = handlers["createDeal"].Action(run.WithRun(ctx), event)
	run.Close()
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	db = open()
	defer db.Close()
	if err := recoverWorkspaces(ctx, db, registry.Actions(), tools.Catalog{}); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM workspace_revisions WHERE provider='crm'").Scan(&n); err != nil || n != 1 {
		t.Fatal("duplicate after restart", n, err)
	}
	if pending, err := db.Pending(ctx); err != nil || len(pending) > 0 {
		t.Fatal("record recovery failed", pending, err)
	}
}
