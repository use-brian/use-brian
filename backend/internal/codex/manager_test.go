package codex

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type mockRuntime struct {
	connected bool
	authURL   string
	calls     int
}

func (f *mockRuntime) call(_ context.Context, method string, params, output any) error {
	var result any = struct{}{}
	switch method {
	case "account/read":
		if f.connected {
			result = map[string]any{"account": map[string]string{"type": "chatgpt", "planType": "plus", "email": "example@example.org", "token": "private"}}
		}
	case "account/login/start":
		result = map[string]any{"type": params.(map[string]any)["type"], "loginId": "testing", "verificationUrl": f.authURL, "authUrl": f.authURL, "userCode": "ABCD-1234"}
	case "model/list":
		result = map[string]any{"data": []any{map[string]any{"model": "available"}, map[string]any{"model": "hidden", "hidden": true}}}
	case "account/logout":
		f.connected = false
	case "account/login/cancel":
	default:
		return ErrUnavailable
	}
	raw, _ := json.Marshal(result)
	return json.Unmarshal(raw, output)
}
func (f *mockRuntime) completion() *completion { return nil }
func (f *mockRuntime) infer(context.Context, string, string, any) (string, error) {
	f.calls++
	return "result", nil
}
func (f *mockRuntime) close() {}

func TestSubscriptionLifecycle(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "private")
	f := &mockRuntime{}
	newManager := func() *Manager {
		m, err := New(root, "")
		if err != nil {
			t.Fatal(err)
		}
		m.open = func(context.Context, bool) (session, error) { return f, nil }
		return m
	}
	m := newManager()
	defer m.Close()
	for _, url := range []string{"http://auth.openai.com", "https://auth.openai.com.example.org", "https://user@chatgpt.com", "https://chatgpt.com:8081", "https://untrusted.example"} {
		f.authURL = url
		if _, err := m.Login(ctx, false); !errors.Is(err, ErrUnavailable) {
			t.Fatal("untrusted redirect accepted")
		}
	}
	f.authURL = "https://auth.openai.com/example"
	login, err := m.Login(ctx, false)
	if err != nil || login.Code != "" || login.URL != f.authURL {
		t.Fatal("browser handoff")
	}
	if m.Cancel(ctx, "wrong") == nil || m.Cancel(ctx, login.ID) != nil {
		t.Fatal("cancel must match active login")
	}
	login, err = m.Login(ctx, true)
	if err != nil || login.Code != "ABCD-1234" {
		t.Fatal("device code")
	}
	s, err := m.Status(ctx)
	if err != nil || !s.Pending || s.LoginID != login.ID {
		t.Fatal("not pending")
	}
	f.connected = true
	s, err = m.Status(ctx)
	raw, _ := json.Marshal(s)
	if err != nil || !s.Connected || s.Pending || s.EmailHint != "e***@example.org" || strings.Contains(string(raw), "private") || !slices.Equal(s.Models, []string{"available"}) {
		t.Fatal("bad account or model list")
	}
	if m.Select(ctx, "hidden") == nil || m.Select(ctx, "available") != nil {
		t.Fatal("selection must match discovery")
	}
	reopened := newManager()
	defer reopened.Close()
	model, complete := reopened.Completion()
	if model != "available" || complete == nil {
		t.Fatal("lost provider choice")
	}
	if got, err := complete(ctx, "test", nil); err != nil || got != "result" {
		t.Fatal("inference failed")
	}
	if reopened.Logout(ctx) != nil || reopened.Model() != "" {
		t.Fatal("logout did not clear preference")
	}
	if _, err := complete(ctx, "test", nil); err == nil || f.calls != 1 {
		t.Fatal("stale run invoked a signed-out provider")
	}
}

func TestChildEnvironment(t *testing.T) {
	t.Setenv("OPENAI_API_KEY", "not-for-child")
	t.Setenv("LLM_TOKEN", "not-for-child")
	t.Setenv("DATABASE_URL", "not-for-child")
	t.Setenv("CODEX_HOME", "not-for-child")
	if strings.Contains(strings.Join(environment("private"), "\n"), "not-for-child") {
		t.Fatal("leaked host configuration")
	}
}
