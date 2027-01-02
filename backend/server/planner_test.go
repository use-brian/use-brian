package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

// Reuse the API and MCP test servers in TestToolChain.
func testPlannerHTTP(t *testing.T, handlers map[string]actions.Workflow, catalog tools.Catalog) {
	var requests atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model    string
			Messages []struct{ Role, Content string }
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Model != "test-model" ||
			r.Header.Get("Authorization") != "Bearer model-secret" || len(body.Messages) != 2 {
			t.Error("unexpected chat request")
			w.WriteHeader(400)
			return
		}
		content := body.Messages[1].Content
		var req planner.Request
		if err := json.Unmarshal([]byte(content), &req); err != nil || req.Goal != "Send the welcome email" ||
			len(req.Tools) != 2 || len(req.Tools["lookup_contact"].Categories) != 2 ||
			req.Tools["send_email"].InputSpec.Fields["text"].Description == "" ||
			strings.Contains(content, "private-user") || strings.Contains(content, "test-only") || strings.Contains(content, "http://") {
			t.Error("unexpected model context")
		}
		var decision string
		switch requests.Add(1) {
		case 1:
			decision = `{"tool":"lookup_contact","inputs":{"customerId":{"step":1,"path":"/customer/id"}}}`
		case 2:
			if len(req.Sources) != 2 || req.Sources[1].Action != "lookup_contact" || !strings.Contains(string(req.Sources[1].Result), "test@example.org") {
				t.Error("contact result missing")
			}
			decision = `{"tool":"send_email","inputs":{"email":{"step":2,"path":"/contacts/0/address"},"text":{"step":1,"field":"body"}}}`
		case 3:
			if len(req.Sources) != 3 || !strings.Contains(string(req.Sources[2].Result), `"accepted":true`) {
				t.Error("mail result missing")
			}
			decision = `{"answer":"Mail accepted"}`
		case 4:
			decision = `{"tool":"rejected"}`
		case 5:
			decision = `{"answer":"success","unexpected":"private model output"}`
		default:
			http.Error(w, "private model output", 503)
			return
		}
		fmt.Fprintf(w, `{"choices":[{"message":{"content":%q}}]}`, decision)
	}))
	defer model.Close()
	t.Setenv("WORKFLOW_LLM_URL", model.URL)
	t.Setenv("WORKFLOW_LLM_MODEL", "test-model")
	t.Setenv("WORKFLOW_LLM_TOKEN", "model-secret")
	if err := registry.ConfigurePlanner(handlers, catalog); err != nil {
		t.Fatal(err)
	}
	handler := apiRoutes(nil, handlers, catalog)
	if rec := postEvent(handler, `{"trigger":"message","actions":["trim","uppercase"],"data":{"text":" hi "}}`, ""); rec.Code != 200 || requests.Load() != 0 {
		t.Fatal("fixed chain involved planner")
	}
	for _, invalid := range []string{
		`{"trigger":"message","action":"llm"}`,
		`{"trigger":"message","action":"llm","goal":"find"}`,
		`{"trigger":"message","action":"llm","goal":"find","allowedTools":[]}`,
		`{"trigger":"message","action":"llm","goal":"find","allowedTools":["lookup_contact","lookup_contact"]}`,
		`{"trigger":"message","action":"llm","goal":"find","allowedTools":["listWorkflowTools"]}`,
		`{"trigger":"message","action":"llm","goal":"find","allowedTools":["agent"]}`,
		`{"trigger":"message","action":"llm","goal":"find","allowedTools":["unknown"]}`,
		`{"trigger":"message","action":"count","allowedTools":["lookup_contact"]}`,
		`{"trigger":"message","actions":["count","llm"]}`,
		`{"trigger":"message","action":"count","goal":"unexpected"}`,
	} {
		if rec := postEvent(handler, invalid, ""); rec.Code != 400 || requests.Load() != 0 {
			t.Fatalf("accepted invalid planner request %s", invalid)
		}
	}
	const event = `{"trigger":"message","action":"llm","goal":"Send the welcome email","allowedTools":["lookup_contact","send_email"],
		"data":{"customer":{"id":"acct 1"},"body":"HELLO"},"metadata":{"user":{"id":"private-user"}}}`
	rec := postEvent(handler, event, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"result":"Mail accepted"`) ||
		!strings.Contains(rec.Body.String(), `"action":"send_email"`) || requests.Load() != 3 {
		t.Fatalf("unexpected planned workflow %d %s", rec.Code, rec.Body)
	}
	for range 3 {
		rec = postEvent(handler, event, "")
		if rec.Code != 502 || strings.Contains(rec.Body.String(), "private") {
			t.Fatalf("unexpected error response %d %s", rec.Code, rec.Body)
		}
	}
}

func TestPostgresPlannerRecovery(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	var plans, calls int
	handlers := registry.Actions()
	handlers["read"] = actions.Once(func(_ context.Context, event workflow.Event) (actions.Result, error) {
		calls++
		if event.IdempotencyKey() == "" || string(event.Data) != fmt.Sprintf(`{"id":%d}`, calls) {
			t.Fatalf("incorrect recovered input %s", event.Data)
		}
		return actions.Object{"next": json.RawMessage(fmt.Sprint(calls + 1))}, nil
	})
	catalog := tools.Catalog{tools.DataRetrieval: {{Type: tools.API, Name: "read", RequiredInputs: []string{"id"},
		InputSpec: tools.DataSpec{Fields: map[string]tools.Field{"id": {Type: "integer"}}}}}}
	decide := func(_ context.Context, r planner.Request) (planner.Decision, error) {
		plans++
		if r.Goal != "Read twice" || len(r.Sources) != plans || len(r.Tools) != 1 || r.Tools["read"].Name != "read" {
			t.Fatalf("lost goal or previous steps on recovery: %+v", r)
		}
		if plans == 3 {
			return planner.Decision{Answer: "done"}, nil
		}
		return planner.Decision{Tool: "read", Inputs: workflow.InputMap{"id": {Step: plans, Field: "next"}}}, nil
	}
	w, err := planner.New(decide, catalog, handlers)
	if err != nil {
		t.Fatal(err)
	}
	handlers["llm"] = w
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"webhook","action":"llm","goal":"Read twice","allowedTools":["read"],"data":{"next":1}}`))
	if err != nil {
		t.Fatal(err)
	}
	run, err := db.Start(ctx, event, w.MaxAttempts)
	if err != nil {
		t.Fatal(err)
	}
	event.RunID = run.ID
	stop := errors.New("restart after second decision")
	_, _, err = w.RunFrom(ctx, event, workflow.Progress{Save: func(ctx context.Context, it workflow.Iteration, terminal bool) error {
		if err := run.Save(ctx, it, terminal); err != nil {
			return err
		}
		if it.Attempt == 3 {
			return stop
		}
		return nil
	}})
	run.Close()
	if !errors.Is(err, stop) || plans != 2 || calls != 1 {
		t.Fatalf("unexpected checkpoint %v, plans %d calls %d", err, plans, calls)
	}
	// A disabled connector must leave the pending decision untouched until
	// the original workflow's tool is available again.
	disabled, err := planner.New(decide, tools.Catalog{}, handlers)
	if err != nil {
		t.Fatal(err)
	}
	if err := runner.RecoverPending(ctx, db, map[string]actions.Workflow{"llm": disabled}); err != nil || plans != 2 || calls != 1 {
		t.Fatalf("resumed without the selected tool: %v, plans %d calls %d", err, plans, calls)
	}
	for range 2 {
		if err := runner.RecoverPending(ctx, db, handlers); err != nil {
			t.Fatal(err)
		}
	}
	var saved bool
	err = conn.QueryRow(ctx, `SELECT status='succeeded' AND jsonb_array_length(history)=5
		AND history #>> '{4,action,decision,answer}'='done' FROM workflow_runs WHERE id=$1`, run.ID).Scan(&saved)
	if err != nil || !saved || plans != 3 || calls != 2 {
		t.Fatalf("unexpected recovery %v, plans %d calls %d", err, plans, calls)
	}
	snapshot, err := db.RunSnapshot(ctx, run.ID)
	if err != nil {
		t.Fatal(err)
	}
	trace, err := runner.TraceRun(snapshot)
	if err != nil || len(trace.Iterations) != 5 {
		t.Fatal(err, trace)
	}
	step := trace.Iterations[3].Actions[0]
	if step.Name != "read" || string(step.Input.(json.RawMessage)) != `{"id":2}` || calls != 2 || plans != 3 {
		t.Fatal(step)
	}

}

func TestPlannerWorkspacePluginSelection(t *testing.T) {
	clearLLMSettings(t)
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	var requests atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Messages []struct{ Content string } }
		var request planner.Request
		if json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Messages) != 2 ||
			json.Unmarshal([]byte(body.Messages[1].Content), &request) != nil ||
			len(request.Tools) != 1 || request.Tools["listCompanies"].Provider != "crm" {
			t.Error("expected only the selected CRM tool in model context")
		}
		// The model asks for an installed tool that this workflow did not select.
		requests.Add(1)
		fmt.Fprintf(w, `{"choices":[{"message":{"content":%q}}]}`, `{"tool":"listContacts"}`)
	}))
	defer model.Close()
	t.Setenv("LLM_URL", model.URL)
	t.Setenv("LLM_MODEL", "test")
	h := routes(db)
	base := newWorkspace(t, h, "Sales")
	const plan = `{"name":"companies","action":"llm","goal":"List companies","allowedTools":["listCompanies"]}`
	const event = `{"trigger":"message"}`
	libraryRequest(t, h, "POST", base+"/workflows", plan, "", 400)
	libraryRequest(t, h, "PUT", base+"/plugins/crm", "", "", 200)
	libraryRequest(t, h, "POST", base+"/workflows", plan, "", 201)
	libraryRequest(t, h, "POST", base+"/workflows/companies/run", event, "", 502)
	libraryRequest(t, h, "DELETE", base+"/plugins/crm", "", "", 200)
	libraryRequest(t, h, "POST", base+"/workflows/companies/run", event, "", 400)
	if requests.Load() != 1 {
		t.Fatal("unexpected number of model requests", requests.Load())
	}
}
