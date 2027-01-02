package server

import (
	"encoding/json"
	"strings"
	"testing"

	"use-brian-v2/backend/plugins/builtin"
)

func TestPluginLifecycle(t *testing.T) {
	conn, open := testDatabase(t)
	ctx := t.Context()
	// Old flags migrate only on the first open, including a disabled plugin.
	_, err := conn.Exec(ctx, `CREATE TABLE workspace_providers(workspace_id text,provider text,enabled boolean);
 INSERT INTO workspace_providers VALUES('default','page',true),('default','office',false)`)
	if err != nil {
		t.Fatal(err)
	}
	db := open()
	h := routes(db)
	const root = "/api/workspaces/default"
	ask := func(method, path, body string, status int) string {
		t.Helper()
		return libraryRequest(t, h, method, root+path, body, "", status).Body.String()
	}
	check := func(page, office bool) {
		t.Helper()
		t.Helper()
		var plugins []builtin.Plugin
		if err := json.Unmarshal([]byte(ask("GET", "/plugins", "", 200)), &plugins); err != nil {
			t.Fatal(err)
		}
		expected := map[string]bool{"page": page, "office": office, "projects": false, "crm": false, "browser": false,
			"feed": false, "memory": false, "brain": false, "graph": false, "skills": false, "google": false, "shopify": false}
		for _, p := range plugins {
			installed, ok := expected[p.ID]
			if !ok || installed != p.Installed || p.Name == "" || p.ToolCount < 1 || len(p.Categories) < 2 {
				t.Fatalf("unexpected plugin listing: %+v", p)
			}
			delete(expected, p.ID)
		}
		if len(expected) > 0 {
			t.Fatalf("missing plugins: %v", expected)
		}
		actions := ask("GET", "/actions", "", 200)
		if strings.Contains(actions, "renderPage") != page || strings.Contains(actions, "createOfficeArtifact") != office {
			t.Fatal("unexpected action catalog")
		}
		var n int
		if err := conn.QueryRow(ctx, "SELECT count(*) FROM workspace_plugins WHERE workspace_id='default'").Scan(&n); err != nil {
			t.Fatal(err)
		}
		want := 0
		if page {
			want++
		}
		if office {
			want++
		}
		if n != want {
			t.Fatalf("expected %d installation records, got %d", want, n)
		}
	}
	check(true, false)
	ask("PUT", "/plugins/unknown", "", 400)
	ask("POST", "/sequences", `{"name":"write","actions":["renderPage"]}`, 201)
	ask("POST", "/workflows", `{"name":"notes","actions":["@write"]}`, 201)
	const event = `{"trigger":"message","data":{"title":"Preserved"}}`
	ask("POST", "/workflows/notes/run", event, 200)
	ask("DELETE", "/plugins/page", "", 200)
	ask("DELETE", "/plugins/page", "", 200)
	check(false, false)
	ask("PUT", "/plugins/office", "", 200)
	ask("PUT", "/plugins/office", "", 200)
	db.Close()
	db = open()
	defer db.Close()
	h = routes(db)
	check(false, true)
	ask("POST", "/mcp/page", "{}", 403)
	ask("POST", "/workflows/notes/run", event, 400)
	ask("POST", "/sequences", `{"name":"missing","actions":["getCurrentPage"]}`, 400)
	ask("PUT", "/plugins/page", "", 200)
	check(true, true)
	if !strings.Contains(ask("POST", "/events", `{"trigger":"message","action":"listPages"}`, 200), "Preserved") {
		t.Fatal("content lost on reinstall")
	}
	ask("POST", "/workflows/notes/run", event, 200)
}

func TestRecordPluginWorkflows(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	a, b := newWorkspace(t, h, "Sales"), newWorkspace(t, h, "Marketing")
	ask := func(method, path, body string, code int) string {
		t.Helper()
		return libraryRequest(t, h, method, a+path, body, "", code).Body.String()
	}
	var catalog []builtin.Plugin
	if json.Unmarshal([]byte(ask("GET", "/plugins?category=sales", "", 200)), &catalog) != nil || len(catalog) != 1 || catalog[0].ID != "crm" || catalog[0].Installed {
		t.Fatal(catalog)
	}
	if strings.Contains(ask("GET", "/tools?category=sales", "", 200), "listDeals") {
		t.Fatal("inactive tool")
	}
	for _, id := range []string{"projects", "crm"} {
		ask("POST", "/mcp/"+id, "{}", 403)
		ask("PUT", "/plugins/"+id, "", 200)
	}
	if got := ask("GET", "/tools?category=task_management", "", 200); !strings.Contains(got, "createTask") || strings.Contains(got, "createProject") {
		t.Fatal(got)
	}
	for _, tc := range []struct{ plugin, first, second, list, link string }{
		{"projects", "createProject", "createTask", "listTasks", "projectId"},
		{"crm", "createCompany", "createContact", "listContacts", "companyId"},
	} {
		body := `{"name":"` + tc.plugin + `","actions":["` + tc.first + `","` + tc.second + `"],"inputMappings":{"2":{"` + tc.link + `":{"step":1,"field":"id"},"title":{"step":1,"field":"title"}}}}`
		ask("POST", "/workflows", body, 201)
		run := "/workflows/" + tc.plugin + "/run"
		event := `{"trigger":"message","data":{"title":"Spring launch"}}`
		if got := ask("POST", run, event, 200); !strings.Contains(got, tc.link) {
			t.Fatal(got)
		}
		ask("DELETE", "/plugins/"+tc.plugin, "", 200)
		ask("POST", run, event, 400)
		ask("PUT", "/plugins/"+tc.plugin, "", 200)
		list := `{"trigger":"message","action":"` + tc.list + `"}`
		if got := ask("POST", "/events", list, 200); !strings.Contains(got, "Spring launch") {
			t.Fatal(got)
		}
		libraryRequest(t, h, "PUT", b+"/plugins/"+tc.plugin, "", "", 200)
		if got := libraryRequest(t, h, "POST", b+"/events", list, "", 200); strings.Contains(got.Body.String(), "Spring launch") {
			t.Fatal("record leaked across workspaces")
		}
	}
}
