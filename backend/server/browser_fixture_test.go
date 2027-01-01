package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"testing"
	"time"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

// Historical browser campaigns use local synthetic pages and can never
// control a paired extension. No process launcher is built into the API.
type fixtureBrowser struct {
	cmd   *exec.Cmd
	pipe  io.WriteCloser
	lines *bufio.Scanner
}

func installBrowserFixture(t *testing.T) {
	t.Helper()
	if _, err := os.Stat("testdata/browser-runtime/node_modules/playwright/package.json"); err != nil {
		t.Fatal(err)
	}
}
func fixtureRoutes(dbHandler http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dbHandler.ServeHTTP(w, r.WithContext(withFixture(r.Context())))
	})
}
func withFixture(ctx context.Context) context.Context {
	return browser.WithDriver(ctx, func() browser.Driver { return new(fixtureBrowser) })
}
func (f *fixtureBrowser) Close() {
	if f.cmd == nil {
		return
	}
	f.pipe.Close()
	timer := time.AfterFunc(4*time.Second, func() { f.cmd.Process.Kill() })
	f.cmd.Wait()
	timer.Stop()
}
func (f *fixtureBrowser) Call(ctx context.Context, tool string, input json.RawMessage) (json.RawMessage, error) {
	if f.cmd == nil {
		cmd := exec.Command("node", "worker.mjs")
		cmd.Dir = "testdata/browser-runtime"
		cmd.Env = []string{}
		for _, key := range []string{"PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"} {
			if v, ok := os.LookupEnv(key); ok {
				cmd.Env = append(cmd.Env, key+"="+v)
			}
		}
		in, err := cmd.StdinPipe()
		if err != nil {
			return nil, err
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			return nil, err
		}
		if err = cmd.Start(); err != nil {
			return nil, err
		}
		f.cmd, f.pipe, f.lines = cmd, in, bufio.NewScanner(out)
		f.lines.Buffer(nil, 1<<20)
	}
	deadline, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	stop := context.AfterFunc(deadline, func() { f.cmd.Process.Kill() })
	defer stop()
	var reply struct{ Output json.RawMessage }
	if json.NewEncoder(f.pipe).Encode(map[string]any{"tool": tool, "input": input}) != nil || !f.lines.Scan() || json.Unmarshal(f.lines.Bytes(), &reply) != nil || len(reply.Output) == 0 {
		return nil, browser.ErrUnavailable
	}
	return reply.Output, nil
}

// This historical tool belongs only to the offline benchmark catalog.
func registerFixtureDownloads(handlers map[string]actions.Workflow, catalog tools.Catalog) error {
	const name = "browserDownloads"
	const description = "List attempted downloads in the offline fixture."
	if _, exists := handlers[name]; exists {
		return errors.New("browser action name reserved")
	}
	info := tools.Info{
		Name: name, Provider: browser.ID, Type: tools.MCP,
		Description: description,
		Categories:  []tools.Category{browser.ID, "browser_automation"},
		InputSpec:   tools.DataSpec{Description: description, Fields: map[string]tools.Field{}},
		OutputSpec: tools.DataSpec{Description: description, Fields: map[string]tools.Field{
			"downloads": {Type: "array", Description: "Offline fixture download attempts."},
		}},
	}
	for _, category := range info.Categories {
		catalog[category] = append(catalog[category], info)
	}
	handlers[name] = actions.Once(func(ctx context.Context, _ workflow.Event) (actions.Result, error) {
		raw, err := browser.Call(ctx, name, json.RawMessage("{}"))
		if err != nil {
			return nil, err
		}
		var out actions.Object
		err = json.Unmarshal(raw, &out)
		return out, err
	})
	return nil
}
