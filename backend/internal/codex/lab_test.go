//go:build workflowlab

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
	"testing"
	"time"
)

// A local Responses fixture deliberately returns different outputs out of
// order. It must never see credentials, tools or another thread's messages.
func TestLabThreadIsolation(t *testing.T) {
	if os.Getenv("TEST_CODEX_RUNTIME") != "1" {
		t.Skip("requires pinned binary")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/responses") {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Tools []any
			Input []struct{ Content []struct{ Text string } }
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Tools) > 0 || r.Header.Get("Authorization") != "" || len(req.Input) != 2 || len(req.Input[0].Content) != 1 || len(req.Input[1].Content) != 1 {
			t.Error("unexpected model request")
			http.Error(w, "unexpected", 400)
			return
		}
		var n int
		if _, err := fmt.Sscanf(req.Input[0].Content[0].Text, "job %d", &n); err != nil || req.Input[1].Content[0].Text != fmt.Sprint(n) {
			t.Error("mixed system and user messages")
			http.Error(w, "incorrect job", 400)
			return
		}
		time.Sleep(time.Duration(MaxLabBatch-n) * 45 * time.Millisecond)
		w.Header().Set("Content-Type", "text/event-stream")
		for _, event := range []string{
			`{"type":"response.created","response":{"id":"resp_fixture","status":"in_progress"}}`,
			`{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_fixture","role":"assistant","content":[]}}`,
			fmt.Sprintf(`{"type":"response.output_text.delta","item_id":"msg_fixture","output_index":0,"content_index":0,"delta":"A%d"}`, n),
			fmt.Sprintf(`{"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_fixture","role":"assistant","content":[{"type":"output_text","text":"A%d"}]}}`, n),
			fmt.Sprintf(`{"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":[],"usage":{"input_tokens":%d,"output_tokens":1,"total_tokens":%d}}}`, n+3, n+4),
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
	peer, err := start(ctx, Binary("../../outpost-runtime"), home, true)
	if err != nil {
		t.Fatal(err)
	}
	defer peer.close()
	calls := make([]*LabCall, MaxLabBatch)
	usages := make([]Usage, MaxLabBatch)
	for i := range calls {
		calls[i] = &LabCall{Context: WithUsage(ctx, &usages[i]), System: fmt.Sprintf("job %d", i), Input: i}
	}
	peer.labTurns(ctx, "gpt-5.4", calls)
	for i, c := range calls {
		if c.Answer != fmt.Sprintf("A%d", i) || usages[i].TotalTokens != int64(i+4) {
			t.Errorf("job %d, answer %q usage %+v", i, c.Answer, usages[i])
		}
	}
}
