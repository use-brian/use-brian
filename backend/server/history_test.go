package server

import (
	"encoding/json"
	"strings"
	"testing"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/runner"
)

func TestExecutionHistory(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	const base = "/api/workspaces/default"
	get := func(path string, status int) string {
		t.Helper()
		return libraryRequest(t, h, "GET", base+"/runs"+path, "", "", status).Body.String()
	}
	post := func(path, body string, status int) string {
		t.Helper()
		return libraryRequest(t, h, "POST", base+path, body, "", status).Header().Get("X-Workflow-Run-ID")
	}
	get("?offset=-1", 400)
	get("/invalid", 404)
	if empty := get("", 200); !strings.Contains(empty, `"runs":[]`) {
		t.Fatal(empty)
	}
	post("/sequences", `{"name":"format","actions":["trim","uppercase","trim"],"inputMappings":{"2":{"text":{"step":1,"path":"/contacts/0/name"}}}}`, 201)
	post("/workflows", `{"name":"notes","actions":["@format"]}`, 201)
	id := post("/workflows/notes/run", `{"trigger":"webhook","data":{"text":" notes ","contacts":[{"name":"Hinson"}]}}`, 200)
	libraryRequest(t, h, "PUT", base+"/sequences/format", `{"version":1,"actions":["count"]}`, "", 200)
	libraryRequest(t, h, "PUT", base+"/workflows/notes", `{"version":1,"action":"demo"}`, "", 200)
	raw := get("/"+id, 200)
	var details runner.RunTrace
	if err := json.Unmarshal([]byte(raw), &details); err != nil || details.Version != 1 || len(details.Iterations) != 1 {
		t.Fatal(err, raw)
	}
	steps := details.Iterations[0].Actions
	if len(steps) != 3 || steps[0].Input.(map[string]any)["text"] != " notes " || steps[0].Output.(map[string]any)["text"] != "notes" ||
		steps[1].Input.(map[string]any)["text"] != "Hinson" || steps[1].Output.(map[string]any)["text"] != "HINSON" ||
		steps[2].Input.(map[string]any)["text"] != "HINSON" {
		t.Fatal(raw)
	}
	other := newWorkspace(t, h, "Elsewhere")
	libraryRequest(t, h, "GET", other+"/runs/"+id, "", "", 404)
	failure := post("/events", `{"trigger":"message","actions":["trim","uppercase"],"inputMappings":{"2":{"text":{"step":1,"field":"missing"}}},"data":{"text":"hello"}}`, 400)
	if got := get("/"+failure, 200); !strings.Contains(got, `"status":"mapping_failed"`) || !strings.Contains(got, `"eval":null`) || !strings.Contains(got, `"failedStage":"action"`) {
		t.Fatal(got)
	}
	demo := post("/workflows/notes/run", `{"trigger":"message"}`, 200)
	raw = get("/"+demo, 200)
	if !strings.Contains(raw, `"attempt":3`) || strings.Count(raw, `"passed":false`) != 2 || !strings.Contains(raw, `"feedback":{"increment":1}`) || !strings.Contains(raw, `"passed":true`) {
		t.Fatal(raw)
	}
	evalFailure := post("/events", `{"trigger":"message","action":"demo","data":{"demoTarget":0}}`, 400)
	if got := get("/"+evalFailure, 200); !strings.Contains(got, `"failedStage":"eval"`) || !strings.Contains(got, `"eval":null`) {
		t.Fatal(got)
	}
	raw = get("?workflow=notes", 200)
	var page postgres.RunPage
	if err := json.Unmarshal([]byte(raw), &page); err != nil || len(page.Runs) != 2 || page.Runs[0].ID != demo || strings.Contains(raw, "Hinson") {
		t.Fatal(err, raw)
	}
	for range 22 {
		post("/events", `{"trigger":"message","action":"count"}`, 200)
	}
	if raw = get("", 200); !strings.Contains(raw, `"nextOffset":25`) {
		t.Fatal(raw)
	}
	if raw = get("?offset=25", 200); !strings.Contains(raw, id) || strings.Contains(raw, "nextOffset") {
		t.Fatal(raw)
	}
	t.Setenv("WORKFLOW_SIGNING_SECRET", "history")
	h = routes(db)
	get("", 401)
	get("/"+id, 401)
}
