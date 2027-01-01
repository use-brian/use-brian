package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/workflow"
)

const hybridPlan = `{"name":"page-tasks","trigger":"message",
"actions":["getCurrentPage","agent","createProject","createTask","getProject"],
"agentInstructions":{"2":"Extract the summary and tasks with title."},
"agentOutputs":{"2":{"summary":"string","tasks":"array"}},
"inputMappings":{"2":{"text":{"step":1,"field":"text"}},"3":{"title":{"step":1,"field":"title"},"notes":{"step":2,"field":"summary"}},"4":{"title":{"item":true,"field":"title"},"projectId":{"step":3,"field":"projectId"}},"5":{"projectId":{"step":3,"field":"projectId"}}},
"forEach":{"4":{"step":2,"field":"tasks"}},
"branches":{"2":{"field":"tasks","operator":"notEmpty","then":[3,4,5]}}}`

func TestHybridWorkflow(t *testing.T) {
	clearLLMSettings(t)
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var req struct{ Messages []struct{ Content string } }
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) != 2 {
			t.Error("invalid model request")
			return
		}
		payload := req.Messages[1].Content
		reply := `{"summary":"Summary","tasks":[{"title":"First"},{"title":"Second"}]}`
		switch {
		case strings.Contains(payload, `"requirement"`):
			reply = `{"calls":[{"tool":"begin","args":{"name":"page-tasks"}},{"tool":"add_action","args":{"action":"getCurrentPage"}},{"tool":"add_action","args":{"action":"agent","instruction":"Extract the summary and tasks with title.","outputs":{"summary":"string","tasks":"array"},"inputs":{"text":"1.text"}}},{"tool":"add_action","args":{"action":"createProject","inputs":{"title":"1.title","notes":"2.summary"}}},{"tool":"add_action","args":{"action":"createTask","inputs":{"title":"item.title","projectId":"3.projectId"},"each":"2.tasks"}},{"tool":"add_action","args":{"action":"getProject","inputs":{"projectId":"3.projectId"}}},{"tool":"branch","args":{"source":"2.tasks","operator":"notEmpty","then":[3,4,5]}},{"tool":"validate"}]}`
		case strings.Contains(payload, "empty list"):
			reply = `{"summary":"No action","tasks":[]}`
		case strings.Contains(payload, "bad list"):
			reply = `{"summary":"Bad","tasks":[{"name":"Missing title"}]}`
		case !strings.Contains(payload, `"itemFields":{"tasks":["title"]}`) || strings.Contains(payload, "private-value"):
			t.Error("wrong agent request")
		}
		fmt.Fprintf(w, `{"choices":[{"message":{"content":%q}}]}`, reply)
	}))
	defer server.Close()
	t.Setenv("LLM_URL", server.URL)
	t.Setenv("LLM_MODEL", "test")
	h := routes(db)
	ask := func(method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		return libraryRequest(t, h, method, "/api/workspaces/default"+path, body, "", status)
	}
	for _, name := range []string{"page", "projects"} {
		ask("PUT", "/plugins/"+name, "", 200)
	}
	draft := ask("POST", "/workflows/builtin:build-workflow/run", `{"trigger":"message","data":{"text":"Summarize into tasks."}}`, 200)
	var built struct {
		Result struct{ Workflow json.RawMessage }
	}
	if err := json.Unmarshal(draft.Body.Bytes(), &built); err != nil {
		t.Fatal(err)
	}
	ask("POST", "/workflows", string(built.Result.Workflow), 201)
	for _, input := range []string{"two tasks", "empty list", "bad list"} {
		page := ask("POST", "/events", fmt.Sprintf(`{"trigger":"message","action":"renderPage","data":{"text":%q,"title":"private-value"}}`, input), 200)
		var data struct{ Result struct{ PageID string } }
		json.Unmarshal(page.Body.Bytes(), &data)
		want := 200
		if input == "bad list" {
			want = 502
		}
		rec := ask("POST", "/workflows/page-tasks/run", fmt.Sprintf(`{"trigger":"message","data":{"pageId":%q}}`, data.Result.PageID), want)
		history := ask("GET", "/runs/"+rec.Header().Get("X-Workflow-Run-ID"), "", 200)
		if input == "two tasks" && (!strings.Contains(history.Body.String(), `"count":2`) || !strings.Contains(history.Body.String(), `"branch":true`)) {
			t.Fatal(history.Body)
		}
		if input == "empty list" && (!strings.Contains(rec.Body.String(), `"summary":"No action"`) || strings.Count(history.Body.String(), `"status":"skipped"`) != 3) {
			t.Fatal(history.Body)
		}
	}
	if calls.Load() != 4 {
		t.Fatal("expected one call per run", calls.Load())
	}
	var tasks, projects, links int
	err := conn.QueryRow(t.Context(), `select count(*) filter(where family='task'),count(*) filter(where family='project'),count(distinct content->>'projectId') filter(where family='task') from workspace_revisions join workspace_items using(id,workspace_id,provider,version)`).Scan(&tasks, &projects, &links)
	if err != nil || tasks != 2 || projects != 1 || links != 1 {
		t.Fatal(err, tasks, projects, links)
	}
	ask("DELETE", "/plugins/projects", "", 200)
	ask("POST", "/workflows/page-tasks/run", `{"trigger":"message","data":{}}`, 400)
}

func TestLoopRecovery(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	ctx := t.Context()
	event := workflow.Event{Trigger: "message", Actions: []string{"agent", "write"}, Data: json.RawMessage(`{}`), ForEach: map[int]workflow.FieldRef{2: {Step: 1, Field: "tasks"}}}
	run, err := db.Start(ctx, event, 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := run.SaveStep(ctx, run.ID+":1:1", json.RawMessage(`{"tasks":[{"title":"First"},{"title":"Second"}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := run.SaveStep(ctx, run.ID+":1:2:1", json.RawMessage(`{"saved":"First"}`)); err != nil {
		t.Fatal(err)
	}
	run.Close()
	calls := 0
	handlers := map[string]actions.Workflow{
		"agent": actions.Once(func(context.Context, workflow.Event) (actions.Result, error) {
			t.Fatal("repeated extraction")
			return nil, nil
		}),
		"write": actions.Once(func(_ context.Context, e workflow.Event) (actions.Result, error) {
			calls++
			if e.IdempotencyKey() != run.ID+":1:2:2" || !strings.Contains(string(e.Data), "Second") {
				t.Fatal("wrong item", e)
			}
			return actions.Object{"saved": json.RawMessage(`"Second"`)}, nil
		}),
	}
	if err := runner.RecoverPending(ctx, db, handlers); err != nil {
		t.Fatal(err)
	}
	result, err := db.RunSnapshot(ctx, run.ID)
	if err != nil || calls != 1 || result.Status != "succeeded" || !strings.Contains(string(result.History), "First") {
		t.Fatal(err, calls, result.Status)
	}
}
