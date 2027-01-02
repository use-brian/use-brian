package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"use-brian-v2/backend/workflow"
)

func TestWorkflowAuthoring(t *testing.T) {
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	var calls atomic.Int32
	const draft = `{"name":"brief","trigger":"message","actions":["trim","agent","uppercase"],"agentInstructions":{"2":"Summarize the text."},"inputMappings":{"2":{"text":{"step":1,"field":"text"}}}}`
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var req struct {
			Messages []struct{ Role, Content string }
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) != 2 || r.Header.Get("Authorization") != "Bearer test-secret" {
			t.Error("invalid model request")
			w.WriteHeader(400)
			return
		}
		body := req.Messages[1].Content
		for _, private := range []string{"test-secret", "private-user", "private-field", "createTask", "listPages", "http://"} {
			if strings.Contains(body, private) {
				t.Errorf("private or disabled information sent to model: %s", private)
			}
		}
		reply := "A short brief"
		if strings.Contains(body, `"requirement"`) {
			if !strings.Contains(body, "createDeal") || !strings.Contains(body, "agent") || !strings.Contains(body, "sales") {
				t.Error("missing active tool schemas")
			}
			reply = `{"calls":[{"tool":"begin","args":{"name":"brief"}},{"tool":"add_action","args":{"action":"trim"}},{"tool":"add_action","args":{"action":"agent","instruction":"Summarize the text.","inputs":{"text":"1.text"}}},{"tool":"add_action","args":{"action":"uppercase"}},{"tool":"validate","args":{}}]}`
			if strings.Contains(body, "invent") {
				reply = `{"calls":[{"tool":"begin","args":{"name":"oops"}},{"tool":"add_action","args":{"action":"createTask"}},{"tool":"validate"}]}`
				if strings.Contains(body, "previousCalls") {
					reply = `{"calls":[]}`
				}
			}
		} else if req.Messages[0].Role != "system" || req.Messages[1].Role != "user" || !strings.HasPrefix(req.Messages[0].Content, "Summarize the text.\n\n") || strings.Contains(body, "Summarize the text.") || !strings.Contains(body, `"text":"Hello"`) {
			t.Errorf("wrong agent input: %s", body)
		}
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]string{"content": reply}}}})
	}))
	defer model.Close()
	t.Setenv("WORKFLOW_LLM_URL", model.URL)
	t.Setenv("WORKFLOW_LLM_MODEL", "fixture")
	t.Setenv("WORKFLOW_LLM_TOKEN", "test-secret")
	h := routes(db)
	const root = "/api/workspaces/default"
	ask := func(method, path, body string, code int) *httptest.ResponseRecorder {
		t.Helper()
		return libraryRequest(t, h, method, root+path, body, "", code)
	}
	ask("PUT", "/plugins/crm", "", 200)
	for _, path := range []string{"/workflows", "/chat", "/workflows/" + workflow.BuilderName} {
		if !strings.Contains(ask("GET", path, "", 200).Body.String(), workflow.BuilderName) {
			t.Fatal("missing built-in", path)
		}
	}
	if out := ask("GET", "/tools?category=workflow_authoring", "", 200).Body.String(); !strings.Contains(out, "validateWorkflow") || !strings.Contains(out, "listWorkflowTools") || !strings.Contains(out, "draftWorkflow") {
		t.Fatal(out)
	}
	if out := ask("POST", "/events", `{"trigger":"message","action":"listWorkflowTools","data":{"category":"sales"}}`, 200).Body.String(); !strings.Contains(out, "createDeal") || strings.Contains(out, "createCompany") {
		t.Fatal(out)
	}
	ask("POST", "/workflows", `{"name":"builtin:build-workflow","action":"trim"}`, 403)
	const run = "/workflows/builtin:build-workflow/run"
	ask("POST", run, `{"trigger":"message","actions":["count"]}`, 400)
	ask("POST", run, `{"trigger":"webhook","data":{"text":"test"}}`, 400)
	if calls.Load() != 0 {
		t.Fatal("discovery called model")
	}
	resp := ask("POST", run, `{"trigger":"message","data":{"text":"Summarize","tools":{"createTask":{}},"ignored":"private-field"},"metadata":{"user":{"id":"private-user"}}}`, 200)
	var body struct {
		Result struct{ Workflow workflow.Definition }
		Steps  []any
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &body); err != nil || body.Result.Workflow.Name != "brief" || len(body.Steps) != 3 || calls.Load() != 1 {
		t.Fatal("invalid draft response", err)
	}
	var n int
	if err := conn.QueryRow(t.Context(), "SELECT count(*) FROM workflow_definitions").Scan(&n); err != nil || n != 0 {
		t.Fatal("draft saved without review", n, err)
	}
	ask("POST", "/runs/"+resp.Header().Get("X-Workflow-Run-ID")+"/rerun", "{}", 200)
	ask("POST", "/chat", `{"text":"/builtin:build-workflow Summarize"}`, 200)
	ask("POST", run, `{"trigger":"message","data":{"text":"invent a tool"}}`, 400)
	if calls.Load() != 5 {
		t.Fatal(calls.Load())
	}
	ask("POST", "/workflows", draft, 201)
	result := ask("POST", "/workflows/brief/run", `{"trigger":"message","data":{"text":" Hello ","ignored":"private-field"}}`, 200)
	if !strings.Contains(result.Body.String(), "A SHORT BRIEF") {
		t.Fatal(result.Body)
	}
	history := ask("GET", "/runs/"+result.Header().Get("X-Workflow-Run-ID"), "", 200).Body.String()
	if !strings.Contains(history, "Summarize the text.") || !strings.Contains(history, "A short brief") {
		t.Fatal(history)
	}
	ask("POST", "/sequences", `{"name":"note","actions":["agent"],"agentInstructions":{"1":"Summarize the text."}}`, 201)
	ask("POST", "/events", `{"trigger":"message","actions":["trim","@note","uppercase"],"data":{"text":"Hello"}}`, 200)
	ask("POST", "/events", `{"trigger":"message","action":"agent","data":{"text":"Hello"},"agentInstructions":{"1":"Summarize the text."}}`, 200)
	ask("POST", "/events", `{"trigger":"message","action":"count","agentInstructions":{"1":"bad"}}`, 400)
	ask("POST", "/events", `{"trigger":"message","action":"agent","data":{}}`, 400)
	if calls.Load() != 8 {
		t.Fatal(calls.Load())
	}
}

func TestAuthoringWithoutModel(t *testing.T) {
	clearLLMSettings(t)
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	names := libraryRequest(t, h, "GET", "/api/actions", "", "", 200).Body.String()
	if strings.Contains(names, `"name":"agent"`) || strings.Contains(names, "draftWorkflow") || !strings.Contains(names, "validateWorkflow") {
		t.Fatal(names)
	}
	for _, bad := range []string{
		`"actions":["agent"]`,
		`"actions":["draftWorkflow"]`,
		`"actions":["trim"],"onSuccess":"another"`,
		`"actions":["trim"],"tag":"workspace"`,
		`"actions":["count","trim"]`,
		`"actions":["count","trim"],"inputMappings":{"2":{"text":{"step":1,"field":"count"}}}`,
		`"actions":["trim","uppercase"],"inputMappings":{"2":{"text":{"step":2,"field":"text"}}}`,
	} {
		libraryRequest(t, h, "POST", "/api/events", `{"trigger":"message","action":"validateWorkflow","data":{"workflow":{"name":"bad","trigger":"message",`+bad+`}}}`, "", 400)
	}
	libraryRequest(t, h, "POST", "/api/events", `{"trigger":"message","action":"validateWorkflow","data":{"workflow":{"name":"clean","trigger":"message","actions":["trim","uppercase"]}}}`, "", 200)
}
