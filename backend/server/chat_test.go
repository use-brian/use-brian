package server

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"use-brian-v2/backend/postgres"
)

func TestParseChatCommand(t *testing.T) {
	for _, c := range []struct{ text, name, data string }{
		{"/clean hello world", "clean", `{"text":"hello world"}`},
		{"/run clean\n你好", "clean", `{"text":"你好"}`},
		{"/count", "count", "{}"},
		{`/run run {"fields":[{"id":9007199254740993}]}`, "run", `{"fields":[{"id":9007199254740993}]}`},
	} {
		name, data, err := parseCommand(c.text)
		if err != nil || name != c.name || string(data) != c.data {
			t.Errorf("%q got %s %s %v", c.text, name, data, err)
		}
	}
	for _, s := range []string{"/", "/run", "/clean {bad", "/a/b"} {
		if _, _, err := parseCommand(s); err == nil {
			t.Error("accepted", s)
		}
	}
}

func TestWorkspaceChat(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	a, b := newWorkspace(t, h, "A"), newWorkspace(t, h, "B")
	post := func(path, body string, code int) *httptest.ResponseRecorder {
		return libraryRequest(t, h, "POST", a+path, body, "", code)
	}
	post("/workflows", `{"name":"clean","trigger":"message","actions":["trim","uppercase"]}`, 201)
	post("/workflows", `{"name":"only-hook","trigger":"webhook","action":"count"}`, 201)
	post("/workflows", `{"name":"total","action":"count"}`, 201)
	post("/chat", `{"text":"First post"}`, 201)
	post("/chat", `{"text":"//clean quoted"}`, 201)
	post("/chat", `{"text":"  "}`, 400)
	post("/chat", `{"text":"/missing"}`, 404)
	post("/chat", `{"text":"/only-hook"}`, 400)
	post("/chat", `{"text":"spam","sender":"Hinson"}`, 400)
	post("/chat", `{"text":"/clean hello","tag":"personal:Hinson"}`, 403)
	run := post("/chat", `{"text":"/clean hello"}`, 200)
	id := run.Header().Get("X-Workflow-Run-ID")
	if id == "" || !strings.Contains(run.Body.String(), "HELLO") {
		t.Fatal(run.Body)
	}
	post("/chat", `{"text":"/run clean {}"}`, 400)
	page := func(path string) postgres.ChatPage {
		t.Helper()
		var p postgres.ChatPage
		res := libraryRequest(t, h, "GET", path, "", "", 200)
		if err := json.Unmarshal(res.Body.Bytes(), &p); err != nil {
			t.Fatal(err)
		}
		return p
	}
	p := page(a + "/chat")
	if strings.Join(p.Commands, ",") != "clean,total" || len(p.Messages) != 4 || p.Messages[0].Status != "failed" || p.Messages[1].RunID != id || p.Messages[1].Status != "succeeded" || p.Messages[2].Text != "/clean quoted" || p.Messages[3].RunID != "" {
		t.Fatalf("%+v", p)
	}
	if len(page(a+"/chat?offset=2").Messages) != 2 || len(page(b+"/chat").Messages) != 0 || len(page(b+"/chat").Commands) != 0 {
		t.Fatal("pagination or workspace isolation")
	}
	post("/runs/"+id+"/rerun", `{}`, 200)
	if len(page(a+"/chat").Messages) != 4 {
		t.Fatal("rerun duplicated chat post")
	}
}

func TestMemberChat(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	ctx := t.Context()
	token, err := db.Setup(ctx, "Hinson")
	if err != nil {
		t.Fatal(err)
	}
	account, err := db.Authenticate(ctx, "Bearer "+token)
	if err != nil {
		t.Fatal(err)
	}
	admin, _, err := account.Resolve(ctx, "default")
	if err != nil {
		t.Fatal(err)
	}
	lee, err := admin.AddMember(ctx, postgres.Member{ID: "Lee"})
	if err != nil {
		t.Fatal(err)
	}
	h := routes(db)
	req := func(key, method, path, body string, code int) string {
		t.Helper()
		rec := httptest.NewRecorder()
		r := httptest.NewRequest(method, "/api/workspaces/default"+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+key)
		h.ServeHTTP(rec, r)
		if rec.Code != code {
			t.Fatalf("%d %s", rec.Code, rec.Body)
		}
		return rec.Body.String()
	}
	req(token, "POST", "/workflows", `{"name":"private","action":"trim"}`, 201)
	req(token, "POST", "/chat", `{"text":"/private confidential"}`, 200)
	req(token, "POST", "/chat", `{"text":"shared","tag":"workspace"}`, 201)
	req(lee, "GET", "/chat?tag=personal:Hinson", "", 403)
	req(lee, "POST", "/chat", `{"text":"/private x"}`, 404)
	if s := req(lee, "GET", "/chat", "", 200); strings.Contains(s, "private") || strings.Contains(s, "confidential") {
		t.Fatal(s)
	}
	if s := req(lee, "GET", "/chat?tag=workspace", "", 200); !strings.Contains(s, `"sender":"Hinson"`) || strings.Contains(s, "confidential") {
		t.Fatal(s)
	}
	if s := req(token, "GET", "/chat", "", 200); !strings.Contains(s, "confidential") || strings.Contains(s, "shared") {
		t.Fatal(s)
	}
}
