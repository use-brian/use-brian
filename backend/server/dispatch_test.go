package server

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"use-brian-v2/backend/plugins/dispatch"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func TestWorkspaceDispatch(t *testing.T) {
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	a, b := newWorkspace(t, h, "Sandbox"), newWorkspace(t, h, "Unrelated")
	ask := func(m, path, body string, status int) string {
		return libraryRequest(t, h, m, path, body, "", status).Body.String()
	}
	for _, url := range []string{"", "https://example.org/mcp", "http://127.0.0.1:90/path", "http://127.0.0.1:80@other/mcp"} {
		t.Setenv("BRIAN_DISPATCH_DEMO_URL", url)
		ask("PUT", a+"/plugins/dispatch", "", 400)
	}
	server := httptest.NewServer(dispatch.Handler())
	defer server.Close()
	t.Setenv("BRIAN_DISPATCH_DEMO_URL", server.URL+"/mcp")
	ask("PUT", a+"/plugins/dispatch", "", 200)
	if strings.Contains(ask("GET", b+"/actions", "", 200), "getDispatch") {
		t.Fatal("workspace leak")
	}
	raw := ask("GET", a+"/actions", "", 200)
	if !strings.Contains(raw, "getDispatch") || !strings.Contains(raw, `"provider":"dispatch"`) || strings.Contains(raw, server.URL) {
		t.Fatal("unexpected catalog")
	}
	out := ask("POST", a+"/events", `{"trigger":"message","actions":["getDispatch","createDispatchNote"],"data":{"dispatchId":"demo-open"}}`, 200)
	if !strings.Contains(out, "simulation/createDispatchNote") || !strings.Contains(out, "demo dispatch") {
		t.Fatal(out)
	}
	w := postgres.Workspace{}
	if err := json.Unmarshal([]byte(ask("GET", a, "", 200)), &w); err != nil {
		t.Fatal(err)
	}
	handlers, _, err := registry.ForWorkspace(db.Scope(w.ID), w, registry.Actions(), tools.Catalog{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ask("DELETE", a+"/plugins/dispatch", "", 200)
	_, err = handlers["getDispatch"].Action(t.Context(), workflow.Event{Data: []byte(`{"dispatchId":"demo-open"}`)})
	if !errors.Is(err, postgres.ErrDisabled) {
		t.Fatal("stale workflow retained access", err)
	}
}
func TestExternalTrial(t *testing.T) {
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	server := httptest.NewServer(dispatch.Handler())
	defer server.Close()
	t.Setenv("BRIAN_DISPATCH_DEMO_URL", server.URL+"/mcp")
	req := labRequest{Apps: []string{"dispatch", "projects"}, Op: "run", Reply: `{"name":"route","trigger":"message","actions":["getDispatch","createDispatchBatch","createDispatchItem"],"forEach":{"3":{"step":1,"field":"items"}},"inputMappings":{"3":{"title":{"item":true,"field":"title"},"batchId":{"step":2,"field":"batchId"}}}}`}
	for _, state := range []string{"open", "closed"} {
		req.Input = []byte(`{"dispatchId":"demo-` + state + `"}`)
		resp := labTrial(t.Context(), db, "mock", nil, req)
		raw, _ := json.Marshal(resp.Result)
		if resp.Error != "" || !strings.Contains(string(raw), "simulation/getDispatch") || strings.Contains(string(raw), "simulation/createDispatchItem") != (state == "open") {
			t.Fatal(resp.Error, string(raw))
		}
	}
}
