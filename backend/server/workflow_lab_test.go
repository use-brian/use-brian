package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/config"
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/internal/codex"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

// go test starts in server/. A standalone campaign binary may already be
// running from backend/. Keep fixture, model and .env paths identical.
func useBackendDir(t *testing.T) {
	t.Helper()
	if _, err := os.Stat("go.mod"); errors.Is(err, os.ErrNotExist) {
		t.Chdir("..")
	}
	if _, err := os.Stat("go.mod"); err != nil {
		t.Fatal("expected backend module directory", err)
	}
}

type labRequest struct {
	Op, System, Requirement, Reply, Format string
	Input                                  json.RawMessage
	Apps                                   []string
	Seeds                                  []struct {
		Action string
		Data   json.RawMessage
		Key    string
	}
}
type labCall struct {
	Usage  codex.Usage
	Millis int64
	Bytes  int
}
type labContract struct {
	Required, Optional, Returns []string
	OutputFields                map[string]tools.Field `json:",omitempty"`
}

type labResponse struct {
	BuilderTrace                []planner.BuilderToolResult `json:",omitempty"`
	Decisions                   []string                    `json:",omitempty"`
	Contracts                   map[string]labContract      `json:",omitempty"`
	Model, System, Reply, Error string
	Calls                       []labCall
	Failed                      bool
	Infrastructure              bool `json:",omitempty"`
	Result                      any
}

// Infrastructure faults are not evidence for or against a generated plan.
// In particular a missing PostgreSQL file must never penalize one candidate.
func labStorageFault(err error) bool {
	var server *pgconn.PgError
	if errors.As(err, &server) {
		for _, prefix := range []string{"08", "53", "57P", "58", "XX"} {
			if strings.HasPrefix(server.Code, prefix) {
				return true
			}
		}
		return false
	}
	var network net.Error
	return errors.As(err, &network) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

func labTrial(ctx context.Context, db *postgres.Store, model string, complete chat.Complete, req labRequest) (out labResponse) {
	out.Model = model
	infer := func(ctx context.Context, system string, input any) (string, error) {
		if len(out.Calls) >= 6 {
			return "", errors.New("agent call limit")
		}
		data, _ := json.Marshal(input)
		c := labCall{Bytes: len(data) + len(system)}
		start := time.Now()
		reply, err := complete(codex.WithUsage(ctx, &c.Usage), system, input)
		c.Millis = time.Since(start).Milliseconds()
		out.Calls = append(out.Calls, c)
		if err != nil {
			out.Failed = true
		}
		return reply, err
	}
	if req.Op == "review" {
		// Each reviewer receives a new ephemeral thread, separate from the builder.
		out.Reply, _ = infer(ctx, req.System, req.Input)
		return
	}
	out.Infrastructure = true
	w, err := db.CreateWorkspace(ctx, "Synthetic evaluation")
	if err != nil {
		out.Error = err.Error()
		return
	}
	store := db.Scope(w.ID)
	for _, app := range req.Apps {
		if err = store.SetInstalled(ctx, app, true); err != nil {
			out.Error = err.Error()
			return
		}
	}
	ws, err := store.Workspace(ctx)
	if err != nil {
		out.Error = err.Error()
		return
	}
	base := registry.Actions()
	delete(base, "notify") // No configured connectors or notification destinations.
	var available tools.Catalog
	call := infer
	contracts := func() {
		// Supply the reviewer with the actual I/O keys, even on a
		// rejected draft. Do not reveal which prompt or catalog won.
		var proposed workflow.Definition
		if json.Unmarshal([]byte(out.Reply), &proposed) == nil {
			names := append(proposed.Actions, proposed.Action)
			for _, group := range available {
				for _, info := range group {
					if !slices.Contains(names, info.Name) {
						continue
					}
					if out.Contracts == nil {
						out.Contracts = map[string]labContract{}
					}
					keys := slices.Sorted(maps.Keys(info.InputSpec.Fields))
					out.Contracts[info.Name] = labContract{Required: info.RequiredInputs,
						Optional: slices.DeleteFunc(keys, func(k string) bool { return slices.Contains(info.RequiredInputs, k) }),
						Returns:  slices.Sorted(maps.Keys(info.OutputSpec.Fields))}
					if (req.Format == "guided" || req.Format == "mcp") && (info.Provider == "dispatch" || info.Provider == browser.ID) {
						contract := out.Contracts[info.Name]
						contract.OutputFields = info.OutputSpec.Fields
						out.Contracts[info.Name] = contract
					}
				}
			}
		}

	}
	if req.Op == "prepare" && req.Format == "mcp" {
		ctx = planner.WithBuilderTrace(ctx, func(r planner.BuilderToolResult) { out.BuilderTrace = append(out.BuilderTrace, r) })
		call = func(ctx context.Context, system string, input any) (string, error) {
			if system != req.System {
				return "", errors.New("compiled MCP Agent instruction differs from evaluation")
			}
			out.System = system
			answer, err := infer(ctx, system, input)
			out.Decisions = append(out.Decisions, answer)
			out.Reply = answer
			return answer, err
		}
	} else if req.Op != "run" {
		call = func(ctx context.Context, system string, input any) (string, error) {
			out.System = system
			if req.System != "" {
				out.System = req.System
			}
			body, ok := input.(planner.DraftInput)
			if !ok || len(body.Tools) == 0 {
				return "", errors.New("missing tool catalog")
			}
			body.Tools = maps.Clone(body.Tools)
			if req.Op == "inspect" {
				originalDescriptions(body.Tools)
				out.Result = map[string]any{"requirement": body.Requirement, "tools": body.Tools}
				return "{}", nil
			}
			if req.Reply != "" {
				out.Reply = req.Reply
				return req.Reply, nil
			}
			if req.Format != "" {
				var candidates any
				switch req.Format {
				case "full", "compact":
					originalDescriptions(body.Tools)
					candidates = body.Tools
					if req.Format == "compact" {
						candidates = planner.CompactCatalog(body.Tools)
					}
				case "guided":
					candidates = planner.GuidedCatalog(body.Tools)
				default:
					return "", errors.New("unknown lab format")
				}
				input = map[string]any{"requirement": body.Requirement, "tools": candidates}
			}
			answer, err := infer(ctx, out.System, input)
			out.Reply = answer
			return answer, err
		}
	}
	handlers, available, err := registry.ForWorkspace(store, ws, base, tools.Catalog{}, call)
	if err == nil && ws.Plugins[browser.ID] {
		err = registerFixtureDownloads(handlers, available)
	}
	if err != nil {
		out.Error = err.Error()
		return
	}
	out.Infrastructure = false
	run := func(d workflow.Definition, data json.RawMessage) (actions.Result, error) {
		e, err := d.Bind(workflow.Event{Data: data})
		if err != nil {
			return nil, err
		}
		h, err := runner.Lookup(e, handlers)
		if err != nil {
			return nil, err
		}
		return h.Run(ctx, e)
	}
	if req.Op != "run" {
		// Historical format replay is test-only. Never add this path to the
		// production Agent, which rejects full definitions from the model.
		if req.Format != "mcp" {
			handlers["draftWorkflow"] = actions.Once(func(ctx context.Context, e workflow.Event) (actions.Result, error) {
				var in struct {
					Text  string
					Tools map[string]tools.Info
				}
				if json.Unmarshal(e.Data, &in) != nil {
					return nil, planner.ErrDraft
				}
				answer, err := call(ctx, req.System, planner.DraftInput{Requirement: in.Text, Tools: in.Tools})
				if err != nil {
					return nil, err
				}
				var d workflow.Definition
				if json.Unmarshal([]byte(answer), &d) != nil || len(d.AgentTools) > 0 {
					return nil, planner.ErrDraft
				}
				data, _ := json.Marshal(map[string]json.RawMessage{"workflow": json.RawMessage(answer)})
				return handlers["validateWorkflow"].Action(ctx, workflow.Event{Data: data})
			})
		}
		defer contracts()
		data, _ := json.Marshal(map[string]string{"text": req.Requirement})
		result, err := run(workflow.Builder(), data)
		if req.Op == "inspect" {
			return
		}
		if err != nil {
			out.Infrastructure = labStorageFault(err) || (len(out.Calls) == 0 && req.Reply == "")
			out.Error = err.Error()
			return
		}
		out.Result = result.(actions.ChainResult).HandoffData()
		if req.Format == "mcp" {
			var d struct{ Workflow json.RawMessage }
			data, _ := json.Marshal(out.Result)
			if json.Unmarshal(data, &d) != nil || len(d.Workflow) == 0 {
				out.Infrastructure = true
				out.Error = "missing compiled draft"
				return
			}
			out.Reply = string(d.Workflow)
		}
		return
	}
	// Validate again before allowing any synthetic execution, even after resume.
	var d workflow.Definition
	if err := json.Unmarshal([]byte(req.Reply), &d); err != nil || len(d.AgentTools) != 0 {
		out.Error = "invalid definition"
		return
	}
	data, _ := json.Marshal(map[string]any{"workflow": d})
	if _, err = handlers["validateWorkflow"].Action(ctx, workflow.Event{Data: data}); err != nil {
		out.Error = err.Error()
		return
	}
	out.Infrastructure = true
	var input actions.Object
	if json.Unmarshal(req.Input, &input) != nil || input == nil {
		out.Error = "invalid fixture"
		return
	}
	for _, seed := range req.Seeds {
		h, ok := handlers[seed.Action]
		if !ok || (!strings.HasPrefix(seed.Action, "create") && seed.Action != "renderPage") {
			out.Error = "unavailable seed"
			return
		}
		result, err := h.Action(ctx, workflow.Event{Data: seed.Data})
		if err != nil {
			out.Error = "seed: " + err.Error()
			return
		}
		if seed.Key != "" {
			input[seed.Key] = result.(actions.Object)[seed.Key]
		}
	}
	data, _ = json.Marshal(input)
	ctx, closeBrowser := browser.WithSession(withFixture(ctx))
	defer closeBrowser()
	result, err := run(d, data)
	out.Infrastructure = labStorageFault(err)
	if err != nil {
		out.Error = err.Error()
	}
	out.Result = result
	return
}

// TestWorkflowLab is opt-in only. Python controls the experiment over private
// pipes, never an HTTP route. The preview can share the same serialized manager.
func TestWorkflowLab(t *testing.T) {
	if os.Getenv("TEST_WORKFLOW_LAB") != "1" {
		t.Skip("requires explicit live evaluation")
	}
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	useBackendDir(t)
	if err := config.LoadEnvironment(); err != nil {
		t.Fatal(err)
	}
	d, err := loadDeployment()
	if err != nil || d.provider == nil {
		t.Fatal("Outpost required")
	}
	defer d.provider.Close()
	model, complete := d.provider.Completion()
	if model == "" || complete == nil {
		t.Fatal("select a Codex model")
	}
	preview := os.Getenv("LAB_PREVIEW") == "1"
	if preview {
		go func() {
			if err := serveDeployment(d); err != nil {
				panic(err)
			}
		}()
	}
	err = labRounds(t.Context(), db, model, complete)
	fmt.Fprintln(os.Stderr, "Workflow evaluation stopped:", err)
	if preview {
		select {}
	}
	if err != nil {
		t.Fatal(err)
	}
}

func labRounds(ctx context.Context, db *postgres.Store, model string, complete chat.Complete) error {
	for n := 0; n < 50; n++ {
		cmd := exec.CommandContext(ctx, "python3", "-u", "run.py")
		cmd.Dir = "../quality/workflow"
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LAB_MODEL=" + model, "LAB_GUIDED_CATALOG=1", "PYTHONDONTWRITEBYTECODE=1"}
		cmd.Stderr = os.Stderr
		reader, err := cmd.StdoutPipe()
		if err != nil {
			return err
		}
		writer, err := cmd.StdinPipe()
		if err != nil {
			return err
		}
		if err = cmd.Start(); err != nil {
			return err
		}
		dec, enc := json.NewDecoder(reader), json.NewEncoder(writer)
		for {
			var req labRequest
			err = dec.Decode(&req)
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return err
			}
			if err = enc.Encode(labTrial(ctx, db, model, complete, req)); err != nil {
				return err
			}
		}
		writer.Close()
		err = cmd.Wait()
		if err == nil {
			return nil
		}
		if cmd.ProcessState.ExitCode() != 10 {
			return err
		}
	}
	return nil
}

func TestLabIsolation(t *testing.T) {
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	fake := func(_ context.Context, _ string, _ any) (string, error) {
		return "", errors.New("unexpected model request")
	}
	req := labRequest{Op: "prepare", Apps: []string{"page", "projects"}, Requirement: "Page to task", Reply: `{"name":"demo","trigger":"message","actions":["getCurrentPage","createTask"]}`}
	r := labTrial(t.Context(), db, "test", fake, req)
	if r.Error != "" || r.Result == nil {
		t.Fatal(r.Error)
	}
	req.Op = "run"
	req.Input = json.RawMessage("{}")
	if err := json.Unmarshal([]byte(`{"seeds":[{"action":"renderPage","key":"pageId","data":{"title":"Test","text":"Hi"}}]}`), &req); err != nil {
		t.Fatal(err)
	}
	r = labTrial(t.Context(), db, "test", fake, req)
	if r.Error != "" || r.Result == nil {
		t.Fatal(r.Error)
	}
	req.Op = "prepare"
	req.Apps = []string{"projects"}
	if labTrial(t.Context(), db, "test", fake, req).Error == "" {
		t.Fatal("uninstalled Page tool accepted")
	}
}

func TestLabHybrid(t *testing.T) {
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	prompt := "Page todos to new project with tasks. No todos? skip."
	req := labRequest{Op: "prepare", Apps: []string{"page", "office", "crm", "projects"}, System: "Test instructions", Requirement: prompt, Format: "compact"}
	var full, short int
	inspect := req
	inspect.Op = "inspect"
	raw, _ := json.Marshal(labTrial(t.Context(), db, "fixture", nil, inspect).Result)
	full = len(raw)
	draft := func(_ context.Context, system string, input any) (string, error) {
		body, _ := json.Marshal(input)
		short = len(body)
		if system != req.System || !strings.Contains(string(body), prompt) || !strings.Contains(string(body), "getCurrentPage") || strings.Contains(string(body), "http://") {
			t.Fatal("incorrect builder input")
		}
		return hybridPlan, nil
	}
	r := labTrial(t.Context(), db, "fixture", draft, req)
	if r.Error != "" || r.Failed || r.Reply != hybridPlan || len(r.Calls) != 1 {
		t.Fatal("builder:", r.Error)
	}
	if short*2 >= full || short == 0 {
		t.Fatal("expected at least 50 percent payload reduction", short, full)
	}
	t.Logf("all plugins, catalog and request JSON bytes: full %d compact %d", full, short)
	req.Op = "run"
	req.Input = json.RawMessage("{}")
	req.Reply = r.Reply
	for _, matched := range []bool{true, false} {
		text := "Nothing pending"
		if matched {
			text = "Tasks: inspect beams, order bolts"
		}
		if err := json.Unmarshal([]byte(fmt.Sprintf(`{"seeds":[{"action":"renderPage","key":"pageId","data":{"title":"Site inspection","text":%q}}]}`, text)), &req); err != nil {
			t.Fatal(err)
		}
		agent := func(_ context.Context, _ string, input any) (string, error) {
			body, _ := json.Marshal(input)
			if !strings.Contains(string(body), text) {
				t.Fatal("lost Page contents")
			}
			if matched {
				return `{"summary":"Work pending","tasks":[{"title":"inspect beams"},{"title":"order bolts"}]}`, nil
			}
			return `{"summary":"No tasks","tasks":[]}`, nil
		}
		out := labTrial(t.Context(), db, "fixture", agent, req)
		if out.Error != "" || out.Failed || len(out.Calls) != 1 {
			t.Fatal("runtime:", out.Error)
		}
		steps := out.Result.(actions.ChainResult).Steps
		if *steps[1].Branch != matched || steps[2].Skipped == matched || steps[3].Skipped == matched {
			t.Fatal("wrong path")
		}
		if matched && !strings.Contains(string(steps[3].Result), `"count":2`) {
			t.Fatal("expected two linked tasks")
		}
	}
}

// Re-run a stored deterministic fixture without invoking an external provider.
// Never overwrite the original evidence or a previous replay.
func TestLabRecheck(t *testing.T) {
	if os.Getenv("TEST_WORKFLOW_RECHECK") != "1" {
		t.Skip("offline diagnostic replay only")
	}
	useBackendDir(t)
	const stem = "../quality/workflow/records/recheck-50-7-"
	raw, err := os.ReadFile(stem + "request.json")
	if err != nil {
		t.Fatal(err)
	}
	var req labRequest
	if json.Unmarshal(raw, &req) != nil || req.Op != "run" {
		t.Fatal("invalid replay")
	}
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	replay := labTrial(t.Context(), db, "offline", func(context.Context, string, any) (string, error) {
		return "", errors.New("cannot call a model in diagnostic replay")
	}, req)
	if replay.Error != "" || len(replay.Calls) != 0 {
		t.Fatal(replay.Error)
	}
	f, err := os.OpenFile(stem+"response.json", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err = json.NewEncoder(f).Encode(replay); err != nil {
		t.Fatal(err)
	}
}

func TestLabStorageFault(t *testing.T) {
	for _, code := range []string{"58P01", "08006", "53100", "57P01", "XX001", "23505", "22001"} {
		err := fmt.Errorf("step 3: %w", &pgconn.PgError{Code: code})
		if labStorageFault(err) != (!strings.HasPrefix(code, "2")) {
			t.Fatal("misclassified", code)
		}
	}
	if labStorageFault(nil) || labStorageFault(tools.ErrInput) || !labStorageFault(io.ErrUnexpectedEOF) {
		t.Fatal("unexpected error classification")
	}
}

func TestLabMCPBuilder(t *testing.T) {
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	req := labRequest{Op: "prepare", Apps: []string{"projects"}, Format: "mcp", System: planner.BuilderInstruction(), Requirement: "new task"}
	fake := func(ctx context.Context, system string, input any) (string, error) {
		b, _ := json.Marshal(input)
		if !strings.Contains(string(b), "createTask") || strings.Contains(string(b), "getCurrentPage") {
			t.Fatal("catalog escaped workspace")
		}
		return `{"calls":[{"tool":"begin","args":{"name":"intake"}},{"tool":"add_action","args":{"action":"createTask"}},{"tool":"validate","args":{}}]}`, nil
	}
	d := labTrial(t.Context(), db, "fixture", fake, req)
	if d.Error != "" || len(d.Decisions) != 1 || len(d.BuilderTrace) != 4 || !d.BuilderTrace[3].Valid || !strings.Contains(d.Reply, `"actions":["createTask"]`) || d.Contracts["createTask"].Returns == nil {
		t.Fatalf("missing MCP evidence %#v", d)
	}
	req.Op = "run"
	req.Input = []byte(`{"title":"review case"}`)
	req.Reply = d.Reply
	result := labTrial(t.Context(), db, "fixture", fake, req)
	if result.Error != "" || len(result.Calls) != 0 {
		t.Fatal(result.Error)
	}
}
