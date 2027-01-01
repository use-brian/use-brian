package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"use-brian-v2/backend/config"
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/internal/codex"
	"use-brian-v2/backend/postgres"
)

type subscription interface {
	Status(context.Context) (codex.Status, error)
	Login(context.Context, bool) (codex.Login, error)
	Cancel(context.Context, string) error
	Select(context.Context, string) error
	Logout(context.Context) error
	Completion() (string, chat.Complete)
	Close()
}

type deployment struct {
	outpost    bool
	provider   subscription
	workspaces map[string]bool
}

func loadDeployment() (deployment, error) {
	var d deployment
	switch strings.ToLower(strings.TrimSpace(os.Getenv("USEBRIAN_EDITION"))) {
	case "", "hosted":
		return d, nil
	case "outpost":
		d.outpost = true
	default:
		return d, errors.New("USEBRIAN_EDITION must be hosted or outpost")
	}
	if os.Getenv("DATABASE_URL") == "" {
		return d, errors.New("Outpost requires PostgreSQL")
	}
	if os.Getenv("K_SERVICE") != "" {
		return d, nil
	}
	switch strings.ToLower(strings.TrimSpace(os.Getenv("OUTPOST_CODEX_ENABLED"))) {
	case "false", "0":
		return d, nil
	case "", "true", "1":
	default:
		return d, errors.New("invalid OUTPOST_CODEX_ENABLED")
	}
	root := os.Getenv("OUTPOST_DATA_DIR")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return d, errors.New("set OUTPOST_DATA_DIR to an absolute private path")
		}
		root = filepath.Join(home, ".usebrian", "v2", "outpost")
	}
	binary := os.Getenv("OUTPOST_CODEX_BINARY")
	if binary == "" {
		binary = codex.Binary("outpost-runtime")
		if binary == "" {
			binary = codex.Binary("backend/outpost-runtime")
		}
	}
	provider, err := codex.New(root, binary)
	if err != nil {
		return d, errors.New("cannot open private Outpost data directory or saved model")
	}
	d.provider = provider
	d.workspaces = map[string]bool{"default": true}
	for _, id := range strings.Split(os.Getenv("OUTPOST_CODEX_WORKSPACES"), ",") {
		if id = strings.TrimSpace(id); id != "" {
			d.workspaces[id] = true
		}
	}
	return d, nil
}

// Resolve has already excluded workspaces with members for tokenless requests.
// As with initial workspace setup, allow the owner on the local machine or
// through the installation's signed API. Model calls also pass signedRequest.
func (d deployment) describe(r *http.Request, ws postgres.Workspace, secret []byte) postgres.Workspace {
	ws.Outpost = d.outpost
	ws.CodexAdmin = d.provider != nil && ws.ID == "default" && ws.Admin
	if ws.CodexAdmin && ws.Member == "" && len(secret) == 0 {
		ws.CodexAdmin = loopback(r.RemoteAddr) && loopback(r.Host) &&
			r.Header.Get("X-Forwarded-For") == "" && r.Header.Get("Forwarded") == "" &&
			r.Header.Get("X-Forwarded-Host") == "" && r.Header.Get("X-Real-IP") == "" &&
			http.NewCrossOriginProtection().Check(r) == nil
	}
	return ws
}

func (d deployment) completion(ws postgres.Workspace, prefix string) (string, chat.Complete) {
	if d.provider == nil || !d.workspaces[ws.ID] || (ws.Member == "" && !ws.CodexAdmin) || config.ReadModel(prefix).URL != "" {
		return "", nil
	}
	return d.provider.Completion()
}

const codexPath = "/api/workspaces/{workspace}/codex/"

func (d deployment) register(mux *http.ServeMux, secret []byte) {
	if d.provider == nil {
		return
	}
	handle := signedRequest(secret, func(w http.ResponseWriter, r *http.Request, body []byte) {
		ctx := r.Context()
		account, _ := ctx.Value(accountKey{}).(*postgres.Store)
		if account == nil {
			http.NotFound(w, r)
			return
		}
		_, ws, err := account.Resolve(ctx, r.PathValue("workspace"))
		if err != nil {
			workspaceError(w, err)
			return
		}
		if !d.describe(r, ws, secret).CodexAdmin {
			http.Error(w, "Outpost administrator required", 403)
			return
		}
		var out any = map[string]bool{"ok": true}
		switch r.Pattern {
		case "GET " + codexPath + "status":
			out, err = d.provider.Status(ctx)
		case "POST " + codexPath + "login/browser", "POST " + codexPath + "login/device":
			out, err = d.provider.Login(ctx, strings.HasSuffix(r.Pattern, "/device"))
		case "POST " + codexPath + "login/cancel":
			var in struct {
				ID string `json:"loginId"`
			}
			if decodeStrictObject(body, &in) != nil || in.ID == "" {
				err = codex.ErrInvalid
			} else {
				err = d.provider.Cancel(ctx, in.ID)
			}
		case "POST " + codexPath + "logout":
			err = d.provider.Logout(ctx)
		case "PUT " + codexPath + "preference":
			var in struct {
				Model *string `json:"model"`
			}
			if decodeStrictObject(body, &in) != nil || in.Model == nil {
				err = codex.ErrInvalid
			} else {
				err = d.provider.Select(ctx, *in.Model)
			}
		default:
			http.NotFound(w, r)
			return
		}
		if errors.Is(err, codex.ErrInvalid) {
			http.Error(w, "invalid Codex selection", 400)
			return
		}
		if err != nil {
			http.Error(w, "Codex runtime unavailable", 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(out)
	})
	protected := http.NewCrossOriginProtection().Handler(handle)
	for _, pattern := range []string{"GET " + codexPath + "status", "POST " + codexPath + "login/browser", "POST " + codexPath + "login/device", "POST " + codexPath + "login/cancel", "POST " + codexPath + "logout", "PUT " + codexPath + "preference"} {
		mux.Handle(pattern, protected)
	}
}

// The server pins the subscription route independently of user input.
