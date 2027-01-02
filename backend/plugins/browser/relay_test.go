package browser

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func TestRelayScopesAndRevocation(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	r := NewRelay()
	srv := httptest.NewServer(r)
	defer srv.Close()
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	if _, res, err := websocket.Dial(ctx, url, nil); err == nil || res.StatusCode != 403 {
		t.Fatal("unexpected origin accepted")
	}
	connect := func(token string, valid bool) (*websocket.Conn, string) {
		t.Helper()
		c, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"chrome-extension://" + r.ExtensionID()}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.CloseNow() })
		if err = wsjson.Write(ctx, c, frame{Type: "hello", PairingToken: token}); err != nil {
			t.Fatal(err)
		}
		var ready struct{ Type, SessionToken string }
		err = wsjson.Read(ctx, c, &ready)
		if !valid {
			if websocket.CloseStatus(err) != 4401 {
				t.Fatal("stale or unknown grant accepted", err)
			}
		} else if err != nil || ready.Type != "ready" {
			t.Fatal("no ready frame", err)
		}
		return c, ready.SessionToken
	}
	owner := Owner{"alpha", "Hinson"}
	first := r.Pair(owner)
	pair := r.Pair(owner)
	connect(first, false)
	c, session := connect(pair, true)
	if session == "" || !r.Connected(owner) {
		t.Fatal("missing session")
	}
	connect(pair, false)
	for _, other := range []Owner{{"alpha", "Alex"}, {"beta", "Hinson"}, {"alpha", ""}} {
		scoped, closeRun := WithSession(r.ForOwner(ctx, other))
		_, err := Call(scoped, "browserReadPage", json.RawMessage(`{"url":"https://go.dev"}`))
		closeRun()
		if !errors.Is(err, ErrDisconnected) {
			t.Fatal("cross-owner browser access", err)
		}
	}
	c.CloseNow()
	c, _ = connect(session, true)
	if err := wsjson.Write(ctx, c, frame{Type: "ping"}); err != nil {
		t.Fatal(err)
	}
	var pong frame
	if wsjson.Read(ctx, c, &pong) != nil || pong.Type != "pong" {
		t.Fatal("missing heartbeat")
	}
	run, end := WithSession(r.ForOwner(ctx, owner))
	defer end()
	result := make(chan error, 1)
	go func() {
		_, err := Call(run, "browserNavigate", json.RawMessage(`{"url":"https://go.dev"}`))
		result <- err
	}()
	var cmd struct{ Type, Op, ControlMode, ID string }
	if wsjson.Read(ctx, c, &cmd) != nil || cmd.Type != "command" || cmd.Op != "openTab" || cmd.ControlMode != "task_tabs" {
		t.Fatal(cmd)
	}
	second, stop := WithSession(r.ForOwner(ctx, owner))
	defer stop()
	if _, err := Call(second, "browserListTabs", json.RawMessage("{}")); !errors.Is(err, ErrBusy) {
		t.Fatal("two workflows shared Chrome")
	}
	if err := wsjson.Write(ctx, c, map[string]string{"type": "event", "kind": "stopped"}); err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, ErrStopped) {
		t.Fatal("Stop did not cancel request", err)
	}
	connect(session, true)
	r.Revoke(owner.Workspace, &owner.Member)
	if r.Connected(owner) {
		t.Fatal("still paired after disconnect")
	}
	connect(session, false)
}
