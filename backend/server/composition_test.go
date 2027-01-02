package server

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func TestPostgresSequenceAndHandoff(t *testing.T) {
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	ctx := t.Context()
	const library = "/api/workflows"
	libraryRequest(t, h, "POST", "/api/sequences", `{"name":"format","actions":["trim","uppercase","trim"],
		"inputMappings":{"3":{"text":{"step":2,"field":"text"},"raw":{"step":1,"field":"text"}}}}`, "", 201)
	for _, body := range []string{
		`{"name":"counter","action":"count"}`,
		`{"name":"format","trigger":"schedule","schedule":{"type":"daily","time":"09:00","timezone":"UTC"},"actions":["@format"],"onSuccess":"counter"}`,
		`{"name":"finish","action":"trim","trigger":"message","onSuccess":"counter"}`,
		`{"name":"report","trigger":"message","actions":["trim","@format","uppercase"],
		  "inputMappings":{"2":{"text":{"step":1,"path":"/customer/name"}},
		   "3":{"text":{"step":2,"field":"text"},"label":{"step":2,"field":"raw"},"id":{"step":1,"field":"id"}}},
		  "onSuccess":"finish"}`,
	} {
		libraryRequest(t, h, "POST", library, body, "", 201)
	}
	for _, invalid := range []string{
		`{"name":"bad","action":"count","onSuccess":"missing"}`,
		`{"name":"bad","actions":["@counter"]}`,
		`{"name":"bad","actions":["count","@missing"]}`,
		`{"name":"bad","trigger":"webhook","actions":["trim"],"onSuccess":"finish"}`,
	} {
		libraryRequest(t, h, "POST", library, invalid, "", 400)
	}
	libraryRequest(t, h, "PUT", library+"/counter", `{"version":1,"action":"count","onSuccess":"report"}`, "", 400)
	libraryRequest(t, h, "PUT", library+"/format", `{"version":1,"actions":["@report"]}`, "", 400)
	libraryRequest(t, h, "POST", library+"/report/run", `{"trigger":"message","onSuccess":"counter"}`, "", 400)
	libraryRequest(t, h, "POST", library+"/report/run", `{"trigger":"message","onFailure":"counter"}`, "", 400)
	rec := libraryRequest(t, h, "POST", library+"/report/run", `{"trigger":"message",
		"data":{"text":" welcome ","customer":{"name":" Sam "},"id":9007199254740993},"metadata":{"user":{"id":"u1"}}}`, "", 200)
	var response struct {
		Actions   []string
		FollowUps []runner.RunStatus
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil || len(response.Actions) != 5 || len(response.FollowUps) != 2 ||
		response.FollowUps[0].Workflow != "finish" || response.FollowUps[1].Workflow != "counter" || response.FollowUps[1].Status != "succeeded" {
		t.Fatalf("unexpected response %s: %v", rec.Body, err)
	}
	var saved bool
	err := conn.QueryRow(ctx, `
		SELECT f.event #>> '{data,text}'='SAM' AND f.event #>> '{data,label}'='Sam'
			AND f.event #>> '{data,id}'='9007199254740993' AND f.event #>> '{metadata,user,id}'='u1'
			AND f.event->>'trigger'='message' AND f.parent_run_id=$1 AND c.parent_run_id=f.id
			AND c.history #>> '{0,action,count}'='1' AND f.status='succeeded'
		FROM workflow_runs f, workflow_runs c WHERE f.id=$2 AND c.id=$3`,
		rec.Header().Get("X-Workflow-Run-ID"), response.FollowUps[0].RunID, response.FollowUps[1].RunID).Scan(&saved)
	if err != nil || !saved {
		t.Fatalf("wrong handoff: %v", err)
	}
	// A workflow with the same name has no bearing on sequence expansion.
	only := libraryRequest(t, h, "POST", "/api/events", `{"trigger":"webhook","actions":["@format"],"data":{"text":" hi "}}`, "", 200)
	if strings.Contains(only.Body.String(), "followUps") || !strings.Contains(only.Body.String(), `"text":"HI"`) {
		t.Fatal(only.Body)
	}
	// Neither an action error nor an exhausted Eval should start onSuccess.
	libraryRequest(t, h, "POST", "/api/events", `{"trigger":"message","action":"trim","onSuccess":"counter"}`, "", 400)
	handlers := registry.Actions()
	rejected := handlers["trim"]
	rejected.Eval = func(context.Context, workflow.Event, actions.Result) (workflow.Evaluation, error) {
		return workflow.Evaluation{Passed: false}, nil
	}
	handlers["rejected"] = rejected
	libraryRequest(t, apiRoutes(db, handlers, tools.Catalog{}), "POST", "/api/events",
		`{"trigger":"message","action":"rejected","data":{"text":"ok"},"onSuccess":"counter"}`, "", 500)
	libraryRequest(t, h, "POST", "/api/events", `{"trigger":"message","action":"demo","data":{"demoTarget":25},"onSuccess":"counter"}`, "", 200)
	var children int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM workflow_runs WHERE parent_run_id IS NOT NULL").Scan(&children); err != nil || children != 3 {
		t.Fatalf("expected a single child after the demo passed on its fifth Eval, got %d children: %v", children, err)
	}

	// The parent's count commits. The child's trim fails without a text field,
	// so its own onSuccess must never run.
	failed := libraryRequest(t, h, "POST", "/api/events", `{"trigger":"message","action":"count","onSuccess":"finish"}`, "", 200)
	if err := json.Unmarshal(failed.Body.Bytes(), &response); err != nil || len(response.FollowUps) != 1 ||
		response.FollowUps[0].Status != "failed" || response.FollowUps[0].Workflow != "finish" {
		t.Fatalf("missing child failure %s", failed.Body)
	}
	var total int
	if err := conn.QueryRow(ctx, "SELECT total FROM workflow_counts WHERE trigger_type='message'").Scan(&total); err != nil || total != 3 {
		t.Fatalf("unexpected counter after failed child: %d %v", total, err)
	}
}

func TestHandoffRecovery(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	libraryRequest(t, h, "POST", "/api/workflows", `{"name":"after","action":"count"}`, "", 201)
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","actions":["trim"],"onSuccess":"after","data":{"text":" hello "}}`))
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
	// Restore a pending parent after editing the target. Use the original plan.
	libraryRequest(t, h, "PUT", "/api/workflows/after", `{"version":1,"action":"uppercase"}`, "", 200)
	parent, err := db.Claim(ctx, run.ID)
	if err != nil || parent == nil {
		t.Fatalf("parent not restored: %v", err)
	}
	handler, _ := runner.Lookup(parent.Event, handlers)
	_, _, err = runner.Execute(ctx, parent.Event, handler, parent)
	if err != nil || parent.NextID == "" {
		t.Fatalf("missing child: %v", err)
	}
	// Simulate a second crash between committing the parent and claiming its child.
	db.Close()
	restarted := open()
	defer restarted.Close()
	for range 2 {
		if err := runner.RecoverPending(ctx, restarted, handlers); err != nil {
			t.Fatal(err)
		}
	}
	var ok bool
	err = conn.QueryRow(ctx, `SELECT status='succeeded' AND event->>'workflowVersion'='1'
		AND event #>> '{data,text}'='hello' AND history #>> '{0,action,count}'='1'
		FROM workflow_runs WHERE id=$1 AND parent_run_id=$2`, parent.NextID, parent.ID).Scan(&ok)
	if err != nil || !ok {
		t.Fatalf("wrong recovered invocation: %v", err)
	}
}
