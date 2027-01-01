package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/internal/codex"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

type testSubscription struct {
	subscription
	model string
	calls int
}

func (s *testSubscription) Status(context.Context) (codex.Status, error) {
	return codex.Status{Connected: true, Model: s.model, Models: []string{"example"}}, nil
}
func (s *testSubscription) Select(_ context.Context, model string) error {
	if model == "bad" {
		return errors.New("unredacted credential from runtime")
	}
	s.model = model
	return nil
}
func (s *testSubscription) Completion() (string, chat.Complete) {
	if s.model == "" {
		return "", nil
	}
	return s.model, func(ctx context.Context, system string, input any) (string, error) {
		s.calls++
		if strings.HasPrefix(system, "Design a colour") {
			return `{"name":"Sky","primary":"#224466","accent":"#663344","neutral":"#223344"}`, nil
		}
		return "completed", nil
	}
}

func TestDeploymentSelection(t *testing.T) {
	t.Setenv("DATABASE_URL", "configured")
	t.Setenv("OUTPOST_DATA_DIR", filepath.Join(t.TempDir(), "outpost"))
	t.Setenv("K_SERVICE", "")
	t.Setenv("OUTPOST_CODEX_ENABLED", "")
	for _, edition := range []string{"", "hosted"} {
		t.Setenv("USEBRIAN_EDITION", edition)
		if d, err := loadDeployment(); err != nil || d.outpost || d.provider != nil {
			t.Fatal(edition, err)
		}
	}
	t.Setenv("USEBRIAN_EDITION", "outpost")
	t.Setenv("K_SERVICE", "hosted")
	if d, err := loadDeployment(); err != nil || d.provider != nil {
		t.Fatal("Cloud Run started subscription provider")
	}
	t.Setenv("K_SERVICE", "")
	t.Setenv("OUTPOST_CODEX_ENABLED", "false")
	if d, err := loadDeployment(); err != nil || !d.outpost || d.provider != nil {
		t.Fatal("could not disable provider")
	}
	t.Setenv("OUTPOST_CODEX_ENABLED", "true")
	t.Setenv("OUTPOST_CODEX_WORKSPACES", "customer,another")
	d, err := loadDeployment()
	if err != nil || !d.outpost || d.provider == nil || !d.workspaces["customer"] || !d.workspaces["default"] {
		t.Fatal(err)
	}
	d.provider.Close()
	t.Setenv("DATABASE_URL", "")
	if _, err := loadDeployment(); err == nil {
		t.Fatal("outpost must have durable membership")
	}
}

func TestOutpostAPI(t *testing.T) {
	clearLLMSettings(t)
	ctx := t.Context()
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	provider := &testSubscription{}
	d := deployment{outpost: true, provider: provider, workspaces: map[string]bool{"default": true}}
	h := d.routes(db, registry.Actions(), tools.Catalog{})
	const base = "/api/workspaces/default"
	const path = base + "/codex/"
	ask := func(key, method, url, body string, code int) string {
		t.Helper()
		r := httptest.NewRequest(method, url, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if key != "" {
			r.Header.Set("Authorization", "Bearer "+key)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != code || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: wanted %d, got %d (%s)", url, code, rec.Code, rec.Body)
		}
		return rec.Body.String()
	}
	ask("", "GET", path+"status", "", 403)
	token, err := db.Scope("default").Setup(ctx, "Owner")
	if err != nil {
		t.Fatal(err)
	}
	admin, err := db.Authenticate(ctx, "Bearer "+token)
	if err != nil {
		t.Fatal(err)
	}
	scoped, _, err := admin.Resolve(ctx, "default")
	if err != nil {
		t.Fatal(err)
	}
	member, err := scoped.AddMember(ctx, postgres.Member{ID: "User"})
	if err != nil {
		t.Fatal(err)
	}
	other, otherToken, err := db.NewWorkspace(ctx, "Other", "Owner")
	if err != nil {
		t.Fatal(err)
	}
	if got := ask(token, "GET", "/api/workspaces", "", 200); !strings.Contains(got, `"codexAdmin":true`) {
		t.Fatal(got)
	}
	ask(member, "GET", path+"status", "", 403)
	ask(otherToken, "GET", "/api/workspaces/"+other.ID+"/codex/status", "", 403)
	ask(otherToken, "GET", path+"status", "", 404)
	ask(member, "PUT", path+"preference", `{"model":"example"}`, 403)
	ask(token, "GET", path+"status", "", 200)
	if got := ask(token, "PUT", path+"preference", `{"model":"bad"}`, 503); strings.Contains(got, "credential") {
		t.Fatal("leaked runtime error")
	}
	ask(token, "PUT", path+"preference", `{"model":"example"}`, 200)
	const event = `{"trigger":"message","action":"agent","data":{"text":"test"}}`
	ask(member, "POST", base+"/events", `{"trigger":"message","action":"agent","codexModel":"example"}`, 400)
	if !strings.Contains(ask(member, "POST", base+"/events", event, 200), "completed") {
		t.Fatal("agent did not use selected provider")
	}
	ask(otherToken, "POST", "/api/workspaces/"+other.ID+"/events", event, 400)
	ask(member, "POST", base+"/themes", `{"prompt":"blue"}`, 201)
	if provider.calls != 2 {
		t.Fatal(provider.calls)
	}
	t.Setenv("WORKFLOW_LLM_URL", "https://example.test/chat")
	if _, fn := d.completion(postgres.Workspace{ID: "default", Member: "User"}, "WORKFLOW_LLM_"); fn != nil {
		t.Fatal("explicit endpoint was ignored")
	}
	t.Setenv("WORKFLOW_LLM_URL", "")
	var input workflow.Event
	json.Unmarshal([]byte(event), &input)
	input.CodexModel = "example"
	run, err := scoped.Start(ctx, input, 1)
	if err != nil {
		t.Fatal(err)
	}
	run.Close()
	provider.model = "changed"
	if err := d.recoverWorkspaces(ctx, db, registry.Actions(), tools.Catalog{}); err != nil || provider.calls != 2 {
		t.Fatal("recovery switched model", err)
	}
	provider.model = "example"
	if err := d.recoverWorkspaces(ctx, db, registry.Actions(), tools.Catalog{}); err != nil || provider.calls != 3 {
		t.Fatal("recovery did not resume", err)
	}
	h = routes(db)
	ask(token, "GET", path+"status", "", 404)
	if got := ask(token, "GET", "/api/workspaces", "", 200); strings.Contains(got, "codexAdmin") {
		t.Fatal("hosted exposes Outpost")
	}
}

func (s *testSubscription) Login(_ context.Context, device bool) (codex.Login, error) {
	login := codex.Login{ID: "fixture", URL: "https://auth.openai.com/example"}
	if device {
		login.Code = "TEST-1234"
	}
	return login, nil
}
func (s *testSubscription) Cancel(_ context.Context, id string) error {
	if id != "fixture" {
		return codex.ErrInvalid
	}
	return nil
}
func (s *testSubscription) Logout(context.Context) error { s.model = ""; return nil }

func TestOutpostLocalOwner(t *testing.T) {
	clearLLMSettings(t)
	t.Setenv("WORKFLOW_SIGNING_SECRET", "")
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	provider := &testSubscription{}
	d := deployment{outpost: true, provider: provider, workspaces: map[string]bool{"default": true}}
	h := d.routes(db, registry.Actions(), tools.Catalog{})
	const base = "/api/workspaces/default"
	const path = base + "/codex/"
	const event = `{"trigger":"message","action":"agent","data":{"text":"test"}}`
	local := func(method, url, body string, code int, headers ...string) string {
		t.Helper()
		r := httptest.NewRequest(method, url, strings.NewReader(body))
		r.Host = "127.0.0.1:5188"
		r.RemoteAddr = "127.0.0.1:12345"
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", "http://"+r.Host)
		for i := 0; i < len(headers); i += 2 {
			r.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != code {
			t.Fatalf("%s: wanted %d, got %d: %s", url, code, rec.Code, rec.Body)
		}
		return rec.Body.String()
	}
	if !strings.Contains(local("GET", "/api/workspaces", "", 200), `"codexAdmin":true`) {
		t.Fatal("owner settings missing")
	}
	local("GET", path+"status", "", 200)
	local("POST", path+"login/browser", "", 200)
	local("POST", path+"login/cancel", `{"loginId":"fixture"}`, 200)
	if !strings.Contains(local("POST", path+"login/device", "", 200), "TEST-1234") {
		t.Fatal("missing handoff")
	}
	local("PUT", path+"preference", `{"model":"example"}`, 200)
	local("POST", base+"/events", event, 200)
	local("POST", base+"/themes", `{"prompt":"blue"}`, 201)
	if provider.calls != 2 {
		t.Fatal("local workflows and themes must use the selected model")
	}
	for _, header := range []string{"X-Forwarded-For", "Forwarded", "X-Forwarded-Host", "X-Real-IP"} {
		if strings.Contains(local("GET", "/api/workspaces", "", 200, header, "external.example"), "codexAdmin") {
			t.Fatal("forwarded visitor received owner controls")
		}
		local("GET", path+"status", "", 403, header, "external.example")
		local("POST", path+"login/device", "", 403, header, "external.example")
		local("POST", base+"/events", event, 400, header, "external.example")
	}
	local("POST", path+"logout", "", 403, "Origin", "https://external.example")
	local("POST", base+"/events", event, 400, "Sec-Fetch-Site", "cross-site")
	if provider.calls != 2 || provider.model != "example" {
		t.Fatal("untrusted request used or changed subscription")
	}
	local("POST", path+"logout", "", 200)
	if provider.model != "" {
		t.Fatal("owner logout failed")
	}
	// A self-hosted owner can use request signing instead of member setup.
	t.Setenv("WORKFLOW_SIGNING_SECRET", "fixture-secret")
	signed := d.routes(db, registry.Actions(), tools.Catalog{})
	sign := func(method, url, body string) string {
		mac := hmac.New(sha256.New, []byte("fixture-secret"))
		mac.Write([]byte(method + "\n" + url + "\n" + body))
		return "sha256=" + hex.EncodeToString(mac.Sum(nil))
	}
	libraryRequest(t, signed, "GET", path+"status", "", "", 401)
	libraryRequest(t, signed, "GET", path+"status", "", sign("GET", path+"status", ""), 200)
	const choice = `{"model":"example"}`
	libraryRequest(t, signed, "PUT", path+"preference", choice, sign("PUT", path+"preference", choice), 200)
	libraryRequest(t, signed, "POST", base+"/events", event, "", 401)
	libraryRequest(t, signed, "POST", base+"/events", event, sign("POST", base+"/events", event), 200)
	if provider.calls != 3 {
		t.Fatal("signed owner access failed")
	}
	// Leave another local workspace available so the default workspace must
	// enforce its own membership after setup.
	other, err := db.CreateWorkspace(t.Context(), "Other")
	if err != nil {
		t.Fatal(err)
	}
	local("GET", "/api/workspaces/"+other.ID+"/codex/status", "", 403)
	if _, err := db.Scope("default").Setup(t.Context(), "Owner"); err != nil {
		t.Fatal(err)
	}
	local("GET", path+"status", "", 401)
	libraryRequest(t, signed, "GET", path+"status", "", sign("GET", path+"status", ""), 401)
	local("POST", path+"login/browser", "", 401)
	local("POST", base+"/events", event, 401)
}
