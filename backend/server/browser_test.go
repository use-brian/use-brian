package server

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestBrowserPlugin(t *testing.T) {
	if os.Getenv("TEST_BROWSER_RUNTIME") != "1" {
		t.Skip("requires installed Chromium and Playwright")
	}
	useBackendDir(t)
	installBrowserFixture(t)
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	h := fixtureRoutes(routes(db))
	a, b := newWorkspace(t, h, "Browsing"), newWorkspace(t, h, "Other")
	ask := func(m, path, body string, status int) string {
		return libraryRequest(t, h, m, path, body, "", status).Body.String()
	}
	ask("PUT", a+"/plugins/browser", "", 200)
	if strings.Contains(ask("GET", b+"/actions", "", 200), "browserNavigate") {
		t.Fatal("browser leaked")
	}
	if !strings.Contains(ask("GET", a+"/actions", "", 200), "browserFillForm") {
		t.Fatal("browser unavailable")
	}
	out := ask("POST", a+"/events", `{"trigger":"message","actions":["browserNavigate","browserClick","browserCurrentUrl"],"data":{"url":"https://demo.brian.invalid/farm/open"},"inputMappings":{"2":{"ref":{"step":1,"path":"/links/0/ref"}}}}`, 200)
	if !strings.Contains(out, "farm details") {
		t.Fatal(out)
	}
	unlinked := ask("POST", a+"/events", `{"trigger":"message","actions":["browserNavigate","browserClick","browserCurrentUrl"],"data":{"url":"https://demo.brian.invalid/farm/unlinked"},"inputMappings":{"2":{"ref":{"step":1,"path":"/links/0/ref"}}},"branches":{"1":{"field":"links","operator":"notEmpty","then":[2,3]}}}`, 200)
	if !strings.Contains(unlinked, `"branch":false`) || strings.Count(unlinked, `"skipped":true`) < 2 {
		t.Fatal(unlinked)
	}
	ask("DELETE", a+"/plugins/browser", "", 200)
	if strings.Contains(ask("GET", a+"/actions", "", 200), "browserNavigate") {
		t.Fatal("stale handler")
	}
	calls := 0
	agent := func(_ context.Context, system string, input any) (string, error) {
		calls++
		if calls == 1 {
			return `{"link":0}`, nil
		}
		return `{"text":"Details found."}`, nil
	}
	exploration := labTrial(t.Context(), db, "test", agent, labRequest{Op: "run", Apps: []string{"browser"}, Reply: `{"name":"research","trigger":"message","actions":["browserExplore"]}`, Input: []byte(`{"url":"https://demo.brian.invalid/farm/open","goal":"Read the details."}`)})
	raw, _ := json.Marshal(exploration.Result)
	if exploration.Error != "" || calls != 2 || !strings.Contains(string(raw), "farm details") {
		t.Fatal("exploration", exploration.Error, string(raw))
	}
	r := labTrial(t.Context(), db, "test", nil, labRequest{Op: "run", Apps: []string{"browser", "projects"}, Reply: `{"name":"web","trigger":"message","actions":["browserReadPage","createTask"],"forEach":{"2":{"step":1,"field":"items"}},"inputMappings":{"2":{"title":{"item":true,"field":"title"}}}}`, Input: []byte(`{"url":"https://demo.brian.invalid/farm/open"}`)})
	data, _ := json.Marshal(r.Result)
	if r.Error != "" || !strings.Contains(string(data), `"count":2`) {
		t.Fatal(r.Error, string(data))
	}
}
