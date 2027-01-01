package codex

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestPinnedRuntime(t *testing.T) {
	if os.Getenv("TEST_CODEX_RUNTIME") != "1" {
		t.Skip("requires the pinned Outpost runtime")
	}
	binary := Binary("../../outpost-runtime")
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, inference := range []bool{false, true} {
		ctx, cancel := context.WithTimeout(t.Context(), rpcTimeout)
		defer cancel()
		p, err := start(ctx, binary, home, inference)
		if err != nil {
			t.Fatalf("initialize inference=%t: %v", inference, err)
		}
		var info struct{ Account any }
		err = p.call(ctx, "account/read", map[string]bool{"refreshToken": false}, &info)
		p.close()
		if err != nil || info.Account != nil {
			t.Fatalf("expected a fresh signed-out runtime (inference=%t)", inference)
		}
	}
}

// Exercise the real pinned binary against a loopback Responses fixture. No
// ChatGPT login, customer data or external inference is involved.
func TestPinnedTextBoundary(t *testing.T) {
	if os.Getenv("TEST_CODEX_RUNTIME") != "1" {
		t.Skip("requires the pinned Outpost runtime")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var seen atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/responses") {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Tools []any
			Input []struct {
				Role    string
				Content []struct{ Text string }
			}
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Tools) != 0 || r.Header.Get("Authorization") != "" ||
			len(req.Input) != 2 || req.Input[0].Role != "developer" || req.Input[1].Role != "user" ||
			len(req.Input[0].Content) != 1 || req.Input[0].Content[0].Text != "Test system." ||
			len(req.Input[1].Content) != 1 || req.Input[1].Content[0].Text != `{"text":"Test input."}` {
			t.Error("unexpected tools, credentials or message roles")
		}
		seen.Store(true)
		w.Header().Set("Content-Type", "text/event-stream")
		for _, event := range []string{
			`{"type":"response.created","response":{"id":"resp_fixture","status":"in_progress"}}`,
			`{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_fixture","role":"assistant","content":[]}}`,
			`{"type":"response.output_text.delta","item_id":"msg_fixture","output_index":0,"content_index":0,"delta":"OK"}`,
			`{"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_fixture","role":"assistant","content":[{"type":"output_text","text":"OK"}]}}`,
			`{"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":[],"usage":{"input_tokens":27,"input_tokens_details":{"cached_tokens":4},"output_tokens":6,"output_tokens_details":{"reasoning_tokens":2},"total_tokens":33}}}`,
		} {
			fmt.Fprintf(w, "data: %s\n\n", event)
		}
	}))
	defer server.Close()
	config := fmt.Sprintf(`model_provider="fixture"
[model_providers.fixture]
name="Local fixture"
base_url="%s/v1"
wire_api="responses"
requires_openai_auth=false
`, server.URL)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), rpcTimeout)
	defer cancel()
	p, err := start(ctx, Binary("../../outpost-runtime"), home, true)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	var usage Usage
	got, err := p.infer(WithUsage(ctx, &usage), "gpt-5.4", "Test system.", map[string]string{"text": "Test input."})
	if usage.TotalTokens != 33 || usage.CachedInputTokens != 4 || usage.InputTokens != 27 || usage.OutputTokens != 6 || usage.ReasoningOutputTokens != 2 {
		t.Errorf("incorrect runtime usage: %+v", usage)
	}
	if err != nil || got != "OK" || !seen.Load() {
		t.Fatalf("received=%t, result=%q, err=%v", seen.Load(), got, err)
	}
}
