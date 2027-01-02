package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func libraryRequest(t *testing.T, h http.Handler, method, path, body, signature string, want int) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("X-Event-Signature", signature)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s got %d, want %d: %s", method, path, w.Code, want, w.Body)
	}
	return w
}

func TestWorkflowLibraryRequiresDatabaseAndSignature(t *testing.T) {
	t.Setenv("WORKFLOW_SIGNING_SECRET", "")
	h := routes(nil)
	const body = `{"trigger":"message"}`
	const path = "/api/workflows/format/run"
	libraryRequest(t, h, "GET", "/api/workflows", "", "", 503)
	libraryRequest(t, h, "POST", path, body, "", 503)
	libraryRequest(t, h, "POST", "/api/events", `{"trigger":"message","workflow":"format"}`, "", 503)
	t.Setenv("WORKFLOW_SIGNING_SECRET", "test-secret")
	h = routes(nil)
	mac := hmac.New(sha256.New, []byte("test-secret"))
	mac.Write([]byte("POST\n" + path + "\n" + body))
	signature := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	libraryRequest(t, h, "POST", path, body, signature, 503)
	libraryRequest(t, h, "POST", "/api/workflows/other/run", body, signature, 401)
	libraryRequest(t, h, "POST", "/api/workflows", body, "", 401)
	libraryRequest(t, h, "GET", "/api/workflows", "", "", 401)
}

func TestPostgresWorkflowLibrary(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	const library = "/api/workflows"
	const path = library + "/format"
	const definition = `{"name":"format","trigger":"message","actions":["trim","uppercase"],
		"inputMappings":{"2":{"text":{"step":1,"path":"/contacts/0/name"}}}}`
	for _, invalid := range []string{
		`{"name":"missing"}`, `{"name":"bad/name","action":"count"}`,
		`{"name":"unknown","actions":["count","disabled"]}`,
		`{"name":"plan","action":"llm","goal":"find contacts"}`,
		`{"name":"bad","action":"count","data":{"private":"value"}}`,
		`{"name":"bad","actions":["count","trim"],"inputMappings":{"2":{"text":{"step":2,"field":"text"}}}}`,
	} {
		libraryRequest(t, h, "POST", library, invalid, "", 400)
	}
	created := libraryRequest(t, h, "POST", library, definition, "", 201)
	if created.Header().Get("X-Workflow-Run-ID") != "" || !strings.Contains(created.Body.String(), `"version":1`) {
		t.Fatalf("unexpected creation response %s", created.Body)
	}
	libraryRequest(t, h, "POST", library, definition, "", 409)
	db.Close()
	reopened := open()
	defer reopened.Close()
	h = routes(reopened)
	list := libraryRequest(t, h, "GET", library, "", "", 200)
	if strings.TrimSpace(list.Body.String()) != `[{"tag":"workspace","name":"format","version":1}]` {
		t.Fatalf("unexpected definitions %s", list.Body)
	}
	got := libraryRequest(t, h, "GET", path, "", "", 200)
	if !strings.Contains(got.Body.String(), `"/contacts/0/name"`) {
		t.Fatal("lost mapping after restart")
	}
	for _, invalid := range []string{
		`{"trigger":"webhook"}`,
		`{"trigger":"message","action":"count"}`,
		`{"trigger":"message","workflow":"other"}`,
		`{"trigger":"message","workflowVersion":22}`,
	} {
		libraryRequest(t, h, "POST", path+"/run", invalid, "", 400)
	}
	libraryRequest(t, h, "POST", "/api/events", `{"trigger":"message","workflow":"missing"}`, "", 404)
	libraryRequest(t, h, "POST", "/api/events", `{"trigger":"message","workflow":"format","actions":["count"]}`, "", 400)
	var count int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM workflow_runs").Scan(&count); err != nil || count != 0 {
		t.Fatalf("saving or invalid invocation created %d runs: %v", count, err)
	}
	rec := libraryRequest(t, h, "POST", path+"/run", `{"trigger":"message","data":{"text":" hi ","contacts":[{"name":"Sam"}]},"metadata":{"user":{"id":"one"}}}`, "", 200)
	id := rec.Header().Get("X-Workflow-Run-ID")
	if id == "" || !strings.Contains(rec.Body.String(), `"result":{"text":"SAM"}`) {
		t.Fatalf("unexpected run %s", rec.Body)
	}
	var snapshot workflow.Event
	if err := conn.QueryRow(ctx, "SELECT event FROM workflow_runs WHERE id=$1", id).Scan(&snapshot); err != nil ||
		snapshot.Workflow != "format" || snapshot.WorkflowVersion != 1 || snapshot.Metadata.User.ID != "one" {
		t.Fatalf("missing snapshot %+v: %v", snapshot, err)
	}
	// Simulate a restart after the first version's run was created.
	pending, err := reopened.Start(ctx, snapshot, 1)
	if err != nil {
		t.Fatal(err)
	}
	pending.Close()
	const update = `{"version":1,"action":"trim"}`
	libraryRequest(t, h, "PUT", path, update, "", 200)
	libraryRequest(t, h, "PUT", path, update, "", 409)
	if err := runner.RecoverPending(ctx, reopened, registry.Actions()); err != nil {
		t.Fatal(err)
	}
	var result string
	if err := conn.QueryRow(ctx, `SELECT history #>> '{0,action,steps,1,result,text}' FROM workflow_runs WHERE id=$1 AND status='succeeded'`, pending.ID).Scan(&result); err != nil || result != "SAM" {
		t.Fatalf("recovery did not use original version: %q %v", result, err)
	}
	next := libraryRequest(t, h, "POST", "/api/events", `{"workflow":"format","trigger":"schedule","data":{"text":" other "}}`, "", 200)
	if !strings.Contains(next.Body.String(), `"workflowVersion":2`) || !strings.Contains(next.Body.String(), `"text":"other"`) || next.Header().Get("X-Workflow-Run-ID") == id {
		t.Fatalf("unexpected updated run %s", next.Body)
	}
}

func TestPostgresSavedPlanner(t *testing.T) {
	clearLLMSettings(t)
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	handlers := registry.Actions()
	catalog := tools.Catalog{tools.DataRetrieval: {{Type: tools.API, Name: "read"}, {Type: tools.MCP, Name: "other"}}}
	handlers["read"] = actions.Once(func(context.Context, workflow.Event) (actions.Result, error) {
		return actions.Object{"value": json.RawMessage("42")}, nil
	})
	handlers["other"] = handlers["read"]
	w, err := planner.New(func(_ context.Context, req planner.Request) (planner.Decision, error) {
		if len(req.Tools) != 1 || req.Tools[req.Goal].Name != req.Goal {
			t.Fatalf("unexpected tool access for %q: %v", req.Goal, req.Tools)
		}
		if len(req.Sources) == 1 {
			return planner.Decision{Tool: req.Goal}, nil
		}
		return planner.Decision{Answer: "Done"}, nil
	}, catalog, handlers)
	if err != nil {
		t.Fatal(err)
	}
	handlers["llm"] = w
	h := apiRoutes(db, handlers, catalog)
	libraryRequest(t, h, "POST", "/api/workflows", `{"name":"lookup","action":"llm","goal":"read","allowedTools":["read"]}`, "", 201)
	libraryRequest(t, h, "POST", "/api/workflows", `{"name":"second","action":"llm","goal":"other","allowedTools":["other"]}`, "", 201)
	libraryRequest(t, h, "POST", "/api/workflows", `{"name":"bad","action":"llm","goal":"read","allowedTools":["unknown"]}`, "", 400)
	libraryRequest(t, h, "POST", "/api/workflows/lookup/run", `{"trigger":"webhook","allowedTools":["other"]}`, "", 400)
	libraryRequest(t, h, "POST", "/api/events", `{"workflow":"second","trigger":"webhook"}`, "", 200)
	rec := libraryRequest(t, h, "POST", "/api/events", `{"workflow":"lookup","trigger":"webhook"}`, "", 200)
	if !strings.Contains(rec.Body.String(), `"value":42`) || !strings.Contains(rec.Body.String(), `"result":"Done"`) {
		t.Fatal(rec.Body)
	}
	libraryRequest(t, h, "PUT", "/api/workflows/lookup", `{"version":1,"action":"llm","goal":"other","allowedTools":["other"]}`, "", 200)
	rerun := libraryRequest(t, h, "POST", "/api/runs/"+rec.Header().Get("X-Workflow-Run-ID")+"/rerun", "{}", "", 200)
	if !strings.Contains(rerun.Body.String(), `"action":"other"`) {
		t.Fatal("rerun did not use the updated tool selection", rerun.Body)
	}
}
