package server

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func TestTimedWorkflows(t *testing.T) {
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	ctx := t.Context()
	h := routes(db)
	base := "/api/workspaces/default"
	save := func(name, body string, code int) postgres.SavedWorkflow {
		t.Helper()
		method, url := "POST", base+"/workflows"
		if name != "" {
			method = "PUT"
			url += "/" + name
		}
		r := libraryRequest(t, h, method, url, body, "", code)
		var w postgres.SavedWorkflow
		if code < 300 && json.Unmarshal(r.Body.Bytes(), &w) != nil {
			t.Fatal(r.Body.String())
		}
		return w
	}
	for _, invalid := range []string{
		`{"name":"legacy","trigger":"cronjob","action":"count"}`,
		`{"name":"none","trigger":"schedule","action":"count"}`,
		`{"name":"bad","trigger":"message","schedule":{"type":"daily","time":"12:00","timezone":"UTC"},"action":"count"}`,
		`{"name":"past","trigger":"schedule","schedule":{"type":"once","datetime":"2001-01-01T00:00","timezone":"UTC"},"action":"count"}`,
	} {
		save("", invalid, 400)
	}
	due := time.Now().UTC().Truncate(time.Second).Add(time.Minute)
	once := save("", fmt.Sprintf(`{"name":"once","trigger":"schedule","schedule":{"type":"once","datetime":%q,"timezone":"UTC","data":{"text":"test"}},"action":"uppercase"}`, due.Format(time.RFC3339)), 201)
	if once.NextRunAt == nil || !once.NextRunAt.Equal(due) {
		t.Fatal(once)
	}
	get := func(now time.Time) []postgres.Occurrence {
		t.Helper()
		list, err := db.DueSchedules(ctx, now)
		if err != nil {
			t.Fatal(err)
		}
		return list
	}
	if len(get(due.Add(-time.Second))) != 0 {
		t.Fatal("early fire")
	}
	jobs := get(due)
	if len(jobs) != 1 {
		t.Fatal(jobs)
	}
	dispatch := func(o postgres.Occurrence, at time.Time) error {
		return (deployment{}).dispatchSchedule(ctx, db, registry.Actions(), tools.Catalog{}, o, at)
	}
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() { defer wg.Done(); errs <- dispatch(jobs[0], due) }()
	}
	wg.Wait()
	close(errs)
	var success int
	for err := range errs {
		if err == nil {
			success++
		} else if err != postgres.ErrAccess {
			t.Fatal(err)
		}
	}
	if success != 1 || len(get(due.AddDate(1, 0, 0))) != 0 {
		t.Fatal("one-shot duplicate")
	}
	var count int
	var status, history string
	if err := conn.QueryRow(ctx, "SELECT count(*),max(status),max(history::text) FROM workflow_runs WHERE event->>'trigger'='schedule'").Scan(&count, &status, &history); err != nil || count != 1 || status != "succeeded" || !strings.Contains(history, "TEST") {
		t.Fatal(count, status, history, err)
	}
	w := save("", `{"name":"every","trigger":"schedule","schedule":{"type":"cron","expression":"*/5 * * * *","timezone":"UTC"},"action":"count","filter":{"mode":"all","conditions":[{"field":"missing","operator":"exists"}]}}`, 201)
	late := w.NextRunAt.Add(2 * time.Hour)
	job := get(late)[0]
	if err := dispatch(job, late); err != nil {
		t.Fatal(err)
	}
	after, err := db.Workflow(ctx, "every")
	if err != nil || after.ScheduleStatus != "filtered" || !after.NextRunAt.Equal(late.Add(5*time.Minute)) {
		t.Fatal(after, err)
	}
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM workflow_runs").Scan(&count); err != nil || count != 1 {
		t.Fatal("filtered event produced a run", err)
	}
	job = get(*after.NextRunAt)[0]
	save("every", `{"version":1,"trigger":"schedule","schedule":{"type":"daily","time":"10:00","timezone":"UTC","paused":true},"action":"count"}`, 200)
	if dispatch(job, job.Due) == nil || len(get(late.AddDate(1, 0, 0))) != 0 {
		t.Fatal("stale schedule survived edit")
	}
}

func TestScheduleChecksCurrentAuthority(t *testing.T) {
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	ctx := t.Context()
	save := func(s *postgres.Store, tag, name string) {
		t.Helper()
		_, err := s.SaveWorkflow(ctx, postgres.SavedWorkflow{Definition: workflow.Definition{Name: name, Trigger: workflow.TriggerSchedule, Schedule: &workflow.Schedule{Type: "daily", Timezone: "UTC", Time: "09:00"}, Action: "count"}, Tag: tag})
		if err != nil {
			t.Fatal(err)
		}
	}
	save(db, "workspace", "before-setup")
	login := func(token string, err error) *postgres.Store {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		account, err := db.Authenticate(ctx, "Bearer "+token)
		if err != nil {
			t.Fatal(err)
		}
		view, _, err := account.Resolve(ctx, "default")
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	admin := login(db.Setup(ctx, "admin"))
	member := login(admin.AddMember(ctx, postgres.Member{ID: "Sam", Teams: []string{"Ops"}}))
	save(member, "team:Ops", "revoked")
	save(member, "personal:Sam", "personal")
	save(member, "workspace", "shared")
	if err := admin.UpdateMember(ctx, postgres.Member{ID: "Sam"}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Add(25 * time.Hour)
	due, err := db.DueSchedules(ctx, now)
	if err != nil || len(due) != 4 {
		t.Fatal(due, err)
	}
	for _, job := range due {
		if job.Name == "shared" {
			continue
		}
		err := (deployment{}).dispatchSchedule(ctx, db, registry.Actions(), tools.Catalog{}, job, now)
		if job.Name == "personal" {
			if err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err != postgres.ErrAccess {
			t.Fatal(job.Name, err)
		}
		if err := db.DeferSchedule(ctx, job, now); err != nil {
			t.Fatal(err)
		}
	}
	if err := admin.RemoveMember(ctx, "Sam"); err != nil {
		t.Fatal(err)
	}
	due, err = db.DueSchedules(ctx, now)
	if err != nil || len(due) != 1 || due[0].Name != "shared" {
		t.Fatal(due, err)
	}
	if err := (deployment{}).dispatchSchedule(ctx, db, registry.Actions(), tools.Catalog{}, due[0], now); err != postgres.ErrAccess {
		t.Fatal(err)
	}
	var ok bool
	if err := conn.QueryRow(ctx, `SELECT count(*)=1 AND bool_and(workspace_id='default' AND actor='Sam' AND tag='personal:Sam' AND status='succeeded') FROM workflow_runs`).Scan(&ok); err != nil || !ok {
		t.Fatal(ok, err)
	}
}

func TestFilterAdmissionAndHandoff(t *testing.T) {
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	const filter = `"filter":{"mode":"all","conditions":[{"path":"/data/text","operator":"contains","value":"OK"}]}`
	post := func(path, body string, status int) string {
		t.Helper()
		return libraryRequest(t, h, "POST", "/api/"+path, body, "", status).Body.String()
	}
	post("workflows", `{"name":"child","action":"count",`+filter+`}`, 201)
	post("workflows", `{"name":"root","action":"trim","onSuccess":"child"}`, 201)
	post("workflows", `{"name":"bad","action":"trim","filter":{"mode":"any","conditions":[]}}`, 400)
	for _, target := range []string{"events", "workflows/child/run"} {
		r := libraryRequest(t, h, "POST", "/api/"+target, `{"trigger":"webhook","workflow":"child","data":{"text":"ignored"}}`, "", 200)
		if !strings.Contains(r.Body.String(), `"status":"filtered"`) || r.Header().Get("X-Workflow-Run-ID") != "" {
			t.Fatal(r.Body.String())
		}
	}
	if out := post("workspaces/default/chat", `{"text":"/child nope"}`, 200); !strings.Contains(out, "filtered") {
		t.Fatal(out)
	}
	post("events", `{"trigger":"message","workflow":"root","data":{"text":"ignored"}}`, 200)
	post("events", `{"trigger":"message","workflow":"root","data":{"text":" OK "}}`, 200)
	var count int
	if err := conn.QueryRow(t.Context(), "SELECT count(*) FROM workflow_runs").Scan(&count); err != nil || count != 3 {
		t.Fatal(count, err)
	}
}
