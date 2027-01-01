package server

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func TestPostgresEvalBranches(t *testing.T) {
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	handlers := registry.Actions()
	check := handlers["trim"]
	check.MaxAttempts = 2
	check.Eval = func(_ context.Context, event workflow.Event, result actions.Result) (workflow.Evaluation, error) {
		switch string(result.(actions.Object)["text"]) {
		case `"error"`:
			return workflow.Evaluation{}, errors.New("evaluation unavailable")
		case `"retry"`:
			return workflow.Evaluation{Passed: event.History.Len() == 1}, nil
		}
		return workflow.Evaluation{Feedback: "review required"}, nil
	}
	handlers["check"] = check
	h := apiRoutes(db, handlers, tools.Catalog{})
	const library = "/api/workflows"
	for _, body := range []string{
		`{"name":"done","action":"count"}`,
		`{"name":"review","action":"uppercase","onSuccess":"done"}`,
		`{"name":"validate","action":"check","onSuccess":"done","onFailure":"review"}`,
	} {
		libraryRequest(t, h, "POST", library, body, "", 201)
	}
	libraryRequest(t, h, "POST", library, `{"name":"bad","action":"count","onFailure":"missing"}`, "", 400)
	libraryRequest(t, h, "PUT", library+"/done", `{"version":1,"action":"count","onFailure":"validate"}`, "", 400)
	const path = library + "/validate/run"
	libraryRequest(t, h, "POST", path, `{"trigger":"message"}`, "", 400)
	libraryRequest(t, h, "POST", path, `{"trigger":"message","data":{"text":"error"}}`, "", 500)
	rec := libraryRequest(t, h, "POST", path, `{"trigger":"message","data":{"text":" retry "}}`, "", 200)
	var response struct {
		Status    string
		Eval      workflow.Evaluation
		FollowUps []runner.RunStatus
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil || len(response.FollowUps) != 1 || response.FollowUps[0].Workflow != "done" {
		t.Fatalf("retry took the wrong branch: %s", rec.Body)
	}
	rec = libraryRequest(t, h, "POST", path, `{"trigger":"message","data":{"text":" declined "}}`, "", 200)
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil || response.Status != "failed" ||
		response.Eval.Passed || response.Eval.Feedback != "review required" || len(response.FollowUps) != 2 ||
		response.FollowUps[0].Workflow != "review" || response.FollowUps[1].Workflow != "done" {
		t.Fatalf("unexpected failure branch: %s", rec.Body)
	}
	var saved bool
	err := conn.QueryRow(t.Context(), `SELECT p.status='failed' AND jsonb_array_length(p.history)=2
		AND c.parent_run_id=p.id AND c.event #>> '{data,text}'='declined'
		AND c.history #>> '{0,action,text}'='DECLINED' AND c.status='succeeded'
		AND (SELECT count(*) FROM workflow_runs WHERE parent_run_id IS NOT NULL)=3
		FROM workflow_runs p, workflow_runs c WHERE p.id=$1 AND c.id=$2`,
		rec.Header().Get("X-Workflow-Run-ID"), response.FollowUps[0].RunID).Scan(&saved)
	if err != nil || !saved {
		t.Fatalf("incorrect Eval checkpoints: %v", err)
	}
}

func TestFailureBranchRecovery(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	libraryRequest(t, h, "POST", "/api/sequences", `{"name":"adjust","actions":["uppercase"]}`, "", 201)
	libraryRequest(t, h, "POST", "/api/workflows", `{"name":"fix","actions":["@adjust"]}`, "", 201)
	libraryRequest(t, h, "POST", "/api/workflows", `{"name":"done","action":"count"}`, "", 201)
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","action":"trim","onFailure":"fix","onSuccess":"done"}`))
	if err != nil {
		t.Fatal(err)
	}
	handlers := registry.Actions()
	root, next, err := runner.ResolvePlan(ctx, db, event, handlers)
	if err != nil {
		t.Fatal(err)
	}
	run, err := db.Start(ctx, root, 1, next...)
	if err != nil {
		t.Fatal(err)
	}
	run.Close()
	libraryRequest(t, h, "PUT", "/api/sequences/adjust", `{"version":1,"actions":["trim"]}`, "", 200)
	parent, err := db.Claim(ctx, run.ID)
	if err != nil || parent == nil {
		t.Fatalf("claim failed: %v", err)
	}
	err = parent.Save(ctx, workflow.Iteration{Attempt: 1, Action: actions.Object{"text": json.RawMessage(`"pending"`)},
		Eval: workflow.Evaluation{Passed: false}}, true)
	parent.Close()
	if err != nil || parent.NextID == "" {
		t.Fatalf("failure handoff missing: %v", err)
	}
	db.Close()
	reopened := open()
	defer reopened.Close()
	for range 2 {
		if err := runner.RecoverPending(ctx, reopened, handlers); err != nil {
			t.Fatal(err)
		}
	}
	var ok bool
	err = conn.QueryRow(ctx, `SELECT status='succeeded' AND event->>'workflow'='fix'
		AND history #>> '{0,action,steps,0,result,text}'='PENDING'
		AND (SELECT count(*) FROM workflow_runs)=2 FROM workflow_runs WHERE id=$1`, parent.NextID).Scan(&ok)
	if err != nil || !ok {
		t.Fatalf("wrong recovered failure branch: %v", err)
	}
}
