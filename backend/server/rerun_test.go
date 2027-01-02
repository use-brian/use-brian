package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"

	"use-brian-v2/backend/runner"
)

func TestRerun(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	const base = "/api/workspaces/default"
	post := func(path, body string, status int) string {
		t.Helper()
		return libraryRequest(t, h, "POST", base+path, body, "", status).Header().Get("X-Workflow-Run-ID")
	}
	details := func(id string) string {
		t.Helper()
		return libraryRequest(t, h, "GET", base+"/runs/"+id, "", "", 200).Body.String()
	}
	post("/workflows", `{"name":"notes","action":"trim"}`, 201)
	source := post("/workflows/notes/run", `{"trigger":"message","metadata":{"timestamp":"2026-01-01T00:00:00.123456789Z","user":{"id":"original","email":"a@example.com"}},"data":{"text":" one ","nested":[{"id":9007199254740993}]}}`, 200)
	before := details(source)
	path := "/runs/" + source + "/rerun"
	newID := post(path, "{}", 200)
	if newID == "" || newID == source {
		t.Fatal("expected independent run")
	}
	var a, b runner.RunTrace
	if json.Unmarshal([]byte(before), &a) != nil || json.Unmarshal([]byte(details(newID)), &b) != nil || b.RerunOf != source ||
		b.Trigger != a.Trigger || b.Tag != a.Tag || b.Version != 1 ||
		!b.Metadata.Timestamp.Equal(a.Metadata.Timestamp) || b.Metadata.User == nil ||
		*b.Metadata.User != *a.Metadata.User || string(a.Data) != string(b.Data) || !strings.Contains(string(b.Data), "9007199254740993") {
		t.Fatal(before, details(newID))
	}
	for _, bad := range []string{`{"data":null}`, `{"data":[]}`, `{"workflow":"other"}`, `{"action":"count"}`, `{"trigger":"webhook"}`, `{"metadata":{"signature":"fake"}}`, `{"metadata":{"timestamp":"bad"}}`, `{"tag":"workspace"}`, `{} {}`, `null`} {
		if id := post(path, bad, 400); id != "" {
			t.Fatal("invalid rerun started", id)
		}
	}
	other := newWorkspace(t, h, "Other")
	libraryRequest(t, h, "POST", other+path, "{}", "", 404)
	libraryRequest(t, h, "PUT", base+"/workflows/notes", `{"action":"uppercase","version":1}`, "", 200)
	edited := post(path, `{"data":{"text":"edited"},"metadata":{"user":{"id":"new"},"timestamp":"2025-02-03T12:34:56Z"}}`, 200)
	raw := details(edited)
	if !strings.Contains(raw, `"workflowVersion":2`) ||
		!strings.Contains(raw, `"output":{"text":"EDITED"}`) || !strings.Contains(raw, `"id":"new"`) ||
		!strings.Contains(raw, "2025-02-03T12:34:56Z") || strings.Contains(raw, "original") || strings.Contains(raw, "nested") {
		t.Fatal(raw)
	}
	failed := post(path, `{"data":{}}`, 400)
	if failed == "" || !strings.Contains(details(failed), `"failedStage":"action"`) {
		t.Fatal("missing failed rerun")
	}
	post("/runs/"+failed+"/rerun", `{"data":{"text":"fixed"}}`, 200)
	if details(source) != before {
		t.Fatal("source changed")
	}
	inline := post("/events", `{"trigger":"schedule","actions":["trim","uppercase"],"data":{"text":" old "}}`, 200)
	inlineID := post("/runs/"+inline+"/rerun", `{"data":{"text":" new "}}`, 200)
	if trace := details(inlineID); !strings.Contains(trace, `"text":"NEW"`) || !strings.Contains(trace, `"trigger":"schedule"`) {
		t.Fatal(trace)
	}
	libraryRequest(t, h, "PUT", base+"/plugins/page", "", "", 200)
	page := post("/events", `{"trigger":"webhook","action":"renderPage","data":{"title":"Test"}}`, 200)
	libraryRequest(t, h, "DELETE", base+"/plugins/page", "", "", 200)
	if id := post("/runs/"+page+"/rerun", "{}", 400); id != "" {
		t.Fatal("missing plugin started run")
	}
	t.Setenv("WORKFLOW_SIGNING_SECRET", "rerun-test")
	h = routes(db)
	post(path, "{}", 401)
	mac := hmac.New(sha256.New, []byte("rerun-test"))
	mac.Write([]byte("POST\n" + base + path + "\n{}"))
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	libraryRequest(t, h, "POST", base+path, `{"data":{}}`, sig, 401)
	libraryRequest(t, h, "POST", base+path, "{}", sig, 200)
}
