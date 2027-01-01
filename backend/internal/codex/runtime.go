// Package codex talks to the pinned Outpost app-server over private stdio.
// The runtime owns ChatGPT credentials. Brian never reads its credential file.
package codex

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

var ErrUnavailable = errors.New("Codex runtime unavailable")

type frame struct {
	ID                    json.RawMessage
	Method                string
	Result, Params, Error json.RawMessage
}
type peer struct {
	cmd   *exec.Cmd
	in    io.WriteCloser
	out   chan frame
	done  chan struct{}
	dir   string
	seq   int
	login *completion
}
type completion struct {
	LoginID string
	Success bool
}

func Binary(root string) string {
	platform := map[string]string{"windows": "win32"}[runtime.GOOS]
	if platform == "" {
		platform = runtime.GOOS
	}
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	name := "codex"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	matches, _ := filepath.Glob(filepath.Join(root, "node_modules", "@openai", "codex-"+platform+"-"+arch, "vendor", "*", "bin", name))
	if len(matches) != 1 {
		return ""
	}
	path, _ := filepath.Abs(matches[0])
	return path
}

func environment(home string) []string {
	env := []string{"CODEX_HOME=" + home, "HOME=" + home, "USERPROFILE=" + home}
	for _, key := range strings.Fields("PATH SystemRoot TMPDIR TEMP TMP LANG LC_ALL SSL_CERT_FILE CODEX_CA_CERTIFICATE HTTPS_PROXY NO_PROXY") {
		if value := os.Getenv(key); value != "" {
			env = append(env, key+"="+value)
		}
	}
	return env
}

// Match v1's pinned 0.171.0 text-only surface. Native Codex tools must never
// bypass the workflow's API and MCP permission checks.
func inferenceArgs(ctx context.Context, binary, dir string) ([]string, error) {
	meta := filepath.Join(dir, "metadata")
	if err := os.Mkdir(meta, 0700); err != nil {
		return nil, ErrUnavailable
	}
	cmd := exec.CommandContext(ctx, binary, "debug", "models")
	cmd.Dir, cmd.Env = dir, environment(meta)
	raw, err := cmd.Output()
	var catalog struct {
		Models []map[string]any `json:"models"`
	}
	if err != nil || len(raw) > 4<<20 || json.Unmarshal(raw, &catalog) != nil || len(catalog.Models) == 0 {
		return nil, ErrUnavailable
	}
	for _, model := range catalog.Models {
		if model == nil {
			return nil, ErrUnavailable
		}
		model["tool_mode"], model["experimental_supported_tools"], model["apply_patch_tool_type"] = nil, []string{}, nil
	}
	data, err := json.Marshal(catalog)
	path := filepath.Join(dir, "models.json")
	if err != nil || os.WriteFile(path, data, 0600) != nil {
		return nil, ErrUnavailable
	}
	args := []string{"--strict-config", "-c", fmt.Sprintf("model_catalog_json=%q", path), "-c", `web_search="disabled"`, "-c", `shell_environment_policy.inherit="none"`, "-c", "project_root_markers=[]"}
	for _, key := range strings.Fields(`tools.experimental_request_user_input.enabled tools.update_plan.enabled agents.enabled
 orchestrator.skills.enabled orchestrator.mcp.enabled skills.bundled.enabled skills.include_instructions
 include_apps_instructions include_collaboration_mode_instructions include_environment_context include_permissions_instructions`) {
		args = append(args, "-c", key+"=false")
	}
	for _, feature := range strings.Fields(`apps artifact auth_elicitation browser_use browser_use_external browser_use_full_cdp_access
 code_mode code_mode_buffered_exec code_mode_host code_mode_only computer_use current_time_reminder default_mode_request_user_input
 deferred_executor executor_capability_discovery goals guardian_approval hooks image_generation in_app_browser memories multi_agent
 multi_agent_v2 plugin_sharing plugins remote_plugin request_permissions_tool send_message_to_user_async shell_snapshot shell_tool
 sleep_tool skill_mcp_dependency_install skill_search tool_call_mcp_elicitation tool_suggest unified_exec view_image workspace_dependencies`) {
		args = append(args, "--disable", feature)
	}
	return args, nil
}

func start(ctx context.Context, binary, home string, inference bool) (*peer, error) {
	if !filepath.IsAbs(binary) {
		return nil, ErrUnavailable
	}
	dir, err := os.MkdirTemp("", "brian-codex-*")
	if err != nil {
		return nil, ErrUnavailable
	}
	p := &peer{dir: dir, done: make(chan struct{}), out: make(chan frame, 16)}
	ready := false
	defer func() {
		if !ready {
			p.close()
		}
	}()
	check := exec.CommandContext(ctx, binary, "--version")
	check.Dir, check.Env = dir, environment(dir)
	version, err := check.Output()
	if err != nil || strings.TrimSpace(string(version)) != "codex-cli 0.171.0" {
		return nil, ErrUnavailable
	}
	args := []string{"app-server", "--listen", "stdio://", "-c", `cli_auth_credentials_store="file"`}
	if inference {
		opts, err := inferenceArgs(ctx, binary, dir)
		if err != nil {
			return nil, err
		}
		args = append(args, opts...)
	}
	cmd := exec.Command(binary, args...)
	cmd.Dir, cmd.Env = dir, environment(home)
	p.in, err = cmd.StdinPipe()
	if err != nil {
		return nil, ErrUnavailable
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return nil, ErrUnavailable
	}
	p.cmd = cmd
	go func() {
		defer close(p.out)
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(nil, 8<<20)
		for scanner.Scan() {
			var msg frame
			if json.Unmarshal(scanner.Bytes(), &msg) != nil {
				return
			}
			select {
			case p.out <- msg:
			case <-p.done:
				return
			}
		}
	}()
	var init struct{ CodexHome string }
	params := map[string]any{"clientInfo": map[string]string{"name": "use_brian_v2", "title": "Use Brian", "version": "2.0.0"}, "capabilities": map[string]bool{"experimentalApi": true}}
	if p.call(ctx, "initialize", params, &init) != nil || init.CodexHome != home || p.send(ctx, map[string]any{"method": "initialized", "params": map[string]any{}}) != nil {
		return nil, ErrUnavailable
	}
	ready = true
	return p, nil
}

func (p *peer) close() {
	close(p.done)
	if p.cmd != nil {
		p.in.Close()
		_ = p.cmd.Process.Kill()
		_ = p.cmd.Wait()
	}
	os.RemoveAll(p.dir)
}

func (p *peer) send(ctx context.Context, msg any) error {
	if ctx.Err() != nil {
		return ErrUnavailable
	}
	stop := context.AfterFunc(ctx, func() { p.in.Close() })
	defer stop()
	if json.NewEncoder(p.in).Encode(msg) != nil {
		return ErrUnavailable
	}
	return nil
}

func (p *peer) next(ctx context.Context) (frame, error) {
	select {
	case <-ctx.Done():
		return frame{}, ErrUnavailable
	case msg, ok := <-p.out:
		// Reject all server requests including tool calls and approval prompts.
		if !ok || (msg.Method != "" && msg.ID != nil) || msg.Error != nil {
			return frame{}, ErrUnavailable
		}
		if msg.Method == "account/login/completed" {
			var c completion
			if json.Unmarshal(msg.Params, &c) == nil {
				p.login = &c
			}
		}
		return msg, nil
	}
}

func (p *peer) call(ctx context.Context, method string, params, out any) error {
	p.seq++
	if p.send(ctx, map[string]any{"method": method, "params": params, "id": p.seq}) != nil {
		return ErrUnavailable
	}
	for {
		msg, err := p.next(ctx)
		if err != nil {
			return err
		}
		if msg.Method != "" {
			continue
		}
		if !bytes.Equal(msg.ID, []byte(fmt.Sprint(p.seq))) || json.Unmarshal(msg.Result, out) != nil {
			return ErrUnavailable
		}
		return nil
	}
}

type threadStart struct {
	Thread struct{ ID string }
	Model  string
}

func (p *peer) startThread(ctx context.Context, model, system string) (string, error) {
	var thread threadStart
	params := map[string]any{"model": model, "baseInstructions": system, "developerInstructions": nil, "ephemeral": true, "cwd": p.dir,
		"approvalPolicy": "never", "sandbox": "read-only", "allowProviderModelFallback": false, "dynamicTools": []string{},
		"environments": []string{}, "runtimeWorkspaceRoots": []string{}, "selectedCapabilityRoots": []string{}}
	if p.call(ctx, "thread/start", params, &thread) != nil || thread.Thread.ID == "" || thread.Model != model {
		return "", ErrUnavailable
	}
	return thread.Thread.ID, nil
}

type turnStart struct{ Turn struct{ ID string } }

func turnParams(threadID string, raw []byte) any {
	return map[string]any{"threadId": threadID, "input": []any{map[string]any{"type": "text", "text": string(raw), "text_elements": []any{}}}}
}

type turnEvent struct {
	ThreadID, TurnID string
	TokenUsage       struct{ Last Usage }
	Item             struct{ Type, Text, Phase string }
	Turn             struct{ ID, Status string }
}

type textTurn struct {
	id, answer string
	usage      *Usage
}

func (t *textTurn) receive(method string, n turnEvent) (bool, error) {
	switch method {
	case "thread/tokenUsage/updated":
		if n.TurnID == t.id && t.usage != nil {
			*t.usage = n.TokenUsage.Last
		}
	case "item/started", "item/completed":
		if n.TurnID != t.id {
			return false, nil
		}
		switch n.Item.Type {
		case "userMessage", "reasoning":
		case "agentMessage":
			if method == "item/completed" && n.Item.Phase != "commentary" {
				t.answer = n.Item.Text
			}
		default:
			return false, ErrUnavailable
		}
	case "turn/completed":
		if n.Turn.ID != t.id || n.Turn.Status != "completed" || strings.TrimSpace(t.answer) == "" || len(t.answer) > 64<<10 {
			return false, ErrUnavailable
		}
		return true, nil
	}
	return false, nil
}

func (p *peer) infer(ctx context.Context, model, system string, input any) (string, error) {
	raw, err := json.Marshal(input)
	if err != nil || len(raw) > 6<<20 {
		return "", ErrUnavailable
	}
	id, err := p.startThread(ctx, model, system)
	if err != nil {
		return "", err
	}
	var started turnStart
	if p.call(ctx, "turn/start", turnParams(id, raw), &started) != nil || started.Turn.ID == "" {
		return "", ErrUnavailable
	}
	dst, _ := ctx.Value(usageKey{}).(*Usage)
	t := textTurn{id: started.Turn.ID, usage: dst}
	for {
		msg, err := p.next(ctx)
		if err != nil {
			return "", err
		}
		var n turnEvent
		if json.Unmarshal(msg.Params, &n) != nil || n.ThreadID != id {
			continue
		}
		done, err := t.receive(msg.Method, n)
		if err != nil {
			return "", err
		}
		if done {
			return t.answer, nil
		}
	}
}

const rpcTimeout = 15 * time.Second

// Usage counts a single ephemeral turn, including any cached input.
type Usage struct {
	InputTokens, CachedInputTokens, OutputTokens, ReasoningOutputTokens, TotalTokens int64
}

type usageKey struct{}

// WithUsage captures token counts if reported by app-server. Use a new
// destination for each completion. A zero total means no usage was reported.
func WithUsage(ctx context.Context, dst *Usage) context.Context {
	return context.WithValue(ctx, usageKey{}, dst)
}
