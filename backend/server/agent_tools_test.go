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
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func TestAgentPermissions(t *testing.T) {
	clearLLMSettings(t)
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	var turns atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		turns.Add(1)
		var req struct {
			Messages []struct{ Role, Content string }
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) != 2 {
			t.Error("invalid messages")
			return
		}
		sys, user := req.Messages[0], req.Messages[1]
		if sys.Role != "system" || user.Role != "user" || strings.Contains(sys.Content, "from event") {
			t.Error("wrong message roles")
		}
		var input planner.Request
		if json.Unmarshal([]byte(user.Content), &input) != nil {
			t.Error("invalid input")
			return
		}
		reply := `{"tool":"listPages","inputs":{}}`
		switch {
		case strings.Contains(user.Content, `"requirement"`):
			reply = `{"name":"bad","trigger":"message","action":"agent","agentTools":{"1":["listPages"]}}`
		case strings.HasPrefix(sys.Content, "Find the page.\n\n"):
			if len(input.Tools) != 1 || input.Tools["listPages"].Name != "listPages" || strings.Contains(user.Content, "Find the page.") {
				t.Error("wrong tool selection or instruction")
			}
			if len(input.Sources) == 2 {
				if !strings.Contains(string(input.Sources[1].Result), "Demo page") || input.Remaining != 4 {
					t.Error("missing page result")
				}
				reply = `{"answer":{"text":"found"}}`
			}
		case strings.HasPrefix(sys.Content, "No access."):
			if len(input.Tools) != 0 || !strings.Contains(user.Content, "found") {
				t.Error("leaked tools across steps or missing data")
			}
			reply = "done"
		default:
			if !strings.Contains(user.Content, "from event") || len(input.Tools) != 1 || input.Tools["getCurrentPage"].Name != "getCurrentPage" {
				t.Error("wrong event instruction or tool")
			}
		}
		fmt.Fprintf(w, `{"choices":[{"message":{"content":%q}}]}`, reply)
	}))
	defer model.Close()
	t.Setenv("LLM_URL", model.URL)
	t.Setenv("LLM_MODEL", "test")
	h := routes(db)
	ask := func(method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		return libraryRequest(t, h, method, "/api/workspaces/default"+path, body, "", status)
	}
	ask("PUT", "/plugins/page", "", 200)
	ask("POST", "/events", `{"trigger":"message","action":"renderPage","data":{"title":"Demo page","text":"hello"}}`, 200)
	for _, bad := range []string{`"agent"`, `"trim"`, `"listPages","listPages"`, `"listCompanies"`} {
		ask("POST", "/workflows", `{"name":"invalid","actions":["count","agent"],"agentTools":{"2":[`+bad+`]}}`, 400)
	}
	ask("POST", "/sequences", `{"name":"lookup","actions":["agent"],"agentInstructions":{"1":"Find the page."},"agentTools":{"1":["listPages"]},"agentOutputs":{"1":{"text":"string"}}}`, 201)
	ask("POST", "/workflows", `{"name":"lookup-page","actions":["trim","@lookup","agent"],"agentInstructions":{"3":"No access."}}`, 201)
	const path = "/workflows/lookup-page/run"
	ask("POST", path, `{"trigger":"message","agentTools":{"2":["getCurrentPage"]}}`, 400)
	if turns.Load() != 0 {
		t.Fatal("model invoked during validation")
	}
	const body = `{"trigger":"message","data":{"text":"from event"}}`
	run := ask("POST", path, body, 200)
	if turns.Load() != 3 || !strings.Contains(run.Body.String(), "done") {
		t.Fatal(run.Body)
	}
	history := ask("GET", "/runs/"+run.Header().Get("X-Workflow-Run-ID"), "", 200)
	if !strings.Contains(history.Body.String(), `"allowedTools":["listPages"]`) {
		t.Fatal(history.Body)
	}
	// The model asks for listPages despite only being allowed getCurrentPage.
	ask("POST", "/events", `{"trigger":"message","action":"agent","agentTools":{"1":["getCurrentPage"]},"data":{"text":"from event"}}`, 502)
	ask("POST", "/workflows/builtin:build-workflow/run", body, 400)
	ask("DELETE", "/plugins/page", "", 200)
	ask("POST", path, body, 400)
	if turns.Load() != 5 {
		t.Fatal(turns.Load())
	}
}

func TestAgentToolRecovery(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	ctx := t.Context()
	event := workflow.Event{Trigger: "message", Action: "agent", AgentTools: map[int][]string{1: {"read"}}, Data: json.RawMessage(`{"text":"read"}`)}
	run, err := db.Start(ctx, event, 1)
	if err != nil {
		t.Fatal(err)
	}
	key := run.ID + ":1:tool:1"
	if err := run.SaveStep(ctx, key+":decision", json.RawMessage(`{"tool":"read"}`)); err != nil {
		t.Fatal(err)
	}
	if err := run.SaveStep(ctx, key, json.RawMessage(`{"text":"cached"}`)); err != nil {
		t.Fatal(err)
	}
	run.Close()
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Messages []struct{ Content string } }
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) != 2 || !strings.Contains(req.Messages[1].Content, "cached") {
			t.Error("lost prior result")
		}
		fmt.Fprintf(w, `{"choices":[{"message":{"content":%q}}]}`, `{"answer":"complete"}`)
	}))
	defer model.Close()
	handlers := map[string]actions.Workflow{"read": actions.Once(func(context.Context, workflow.Event) (actions.Result, error) {
		t.Fatal("tool repeated")
		return nil, nil
	})}
	catalog := tools.Catalog{tools.DataRetrieval: {{Type: tools.API, Name: "read"}}}
	complete, err := chat.New(model.URL, "test", "")
	if err != nil {
		t.Fatal(err)
	}
	planner.RegisterAuthoring(handlers, catalog, complete)
	results, err := runner.RunPending(ctx, db, handlers, run.ID)
	if err != nil || len(results) != 1 || results[0].Status != "succeeded" {
		t.Fatal(err, results)
	}
}
