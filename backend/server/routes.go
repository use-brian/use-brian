package server

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/plugins/builtin"
	"use-brian-v2/backend/plugins/dispatch"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
)

type accountKey struct{}

func apiRoutes(store *postgres.Store, handlers map[string]actions.Workflow, catalog tools.Catalog) http.Handler {
	return deployment{}.routes(store, handlers, catalog)
}

func (d deployment) routes(store *postgres.Store, handlers map[string]actions.Workflow, catalog tools.Catalog) http.Handler {
	mux := http.NewServeMux()
	relay := browser.NewRelay()
	secret := []byte(os.Getenv("WORKFLOW_SIGNING_SECRET"))
	d.register(mux, secret)
	registerBrowserPairing(mux, relay, secret)
	registerMembers(mux, secret)
	registerIdentity(mux, secret)

	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"status":"ok"}`)
	})
	d.registerWorkspaces(mux, store, secret, relay)
	mux.HandleFunc("POST /api/workspaces/{workspace}/mcp/{provider}", signedRequest(secret, func(w http.ResponseWriter, r *http.Request, body []byte) {
		if store == nil {
			planError(w, runner.ErrLibraryUnavailable)
			return
		}
		account := r.Context().Value(accountKey{}).(*postgres.Store)
		scoped, ws, err := account.Resolve(r.Context(), r.PathValue("workspace"))
		if err != nil {
			workspaceError(w, err)
			return
		}
		provider := r.PathValue("provider")
		if provider == dispatch.ID || provider == browser.ID || !ws.Plugins[provider] {
			http.Error(w, "plugin not installed", 403)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		builtin.Handler(scoped, provider).ServeHTTP(w, r)
	}))
	dispatchWorkflow := func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("workspace")
		prefix := "/api"
		if id != "" {
			prefix += "/workspaces/{workspace}"
		}
		if store == nil {
			if id != "" {
				planError(w, runner.ErrLibraryUnavailable)
				return
			}
			workflowRoutes(prefix, secret, nil, handlers, catalog).ServeHTTP(w, r)
			return
		}
		account := r.Context().Value(accountKey{}).(*postgres.Store)
		scoped, ws, err := account.Resolve(r.Context(), id)
		if err != nil {
			workspaceError(w, err)
			return
		}
		ws = d.describe(r, ws, secret)
		// Never lend a paired browser to a cross-site form submission.
		if ws.Plugins[browser.ID] && http.NewCrossOriginProtection().Check(r) == nil {
			r = r.WithContext(relay.ForOwner(r.Context(), browser.Owner{Workspace: ws.ID, Member: ws.Member}))
		}
		model, complete := d.completion(ws, "WORKFLOW_LLM_")
		r = r.WithContext(runner.WithCodexModel(r.Context(), model))
		active, available, err := registry.ForWorkspace(scoped, ws, handlers, catalog, complete)
		if err != nil {
			http.Error(w, "workspace tools unavailable", 503)
			return
		}
		if r.Pattern == "GET /api/workspaces/{workspace}/chat" || r.Pattern == "POST /api/workspaces/{workspace}/chat" {
			signedRequest(secret, chatHandler(scoped, ws, active)).ServeHTTP(w, r)
			return
		}
		workflowRoutes(prefix, secret, scoped, active, available).ServeHTTP(w, r)
	}
	mux.HandleFunc("GET /api/workspaces/{workspace}/tools", signedRequest(secret, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		dispatchWorkflow(w, r)
	}))
	mux.HandleFunc("GET /api/workspaces/{workspace}/chat", dispatchWorkflow)
	mux.HandleFunc("POST /api/workspaces/{workspace}/chat", dispatchWorkflow)
	mux.HandleFunc("/api/workspaces/{workspace}/", dispatchWorkflow)
	mux.HandleFunc("/api/", dispatchWorkflow)
	return authenticate(mux, store, relay, secret)
}

func authenticate(mux http.Handler, store *postgres.Store, relay *browser.Relay, secret []byte) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if store != nil && r.Method == "GET" && r.URL.EscapedPath() == "/api/browser/relay" {
			relay.ServeHTTP(w, r)
			return
		}
		if store == nil || (r.Method == http.MethodGet || r.Method == http.MethodHead) && r.URL.EscapedPath() == "/api/health" {
			mux.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		account, err := store.Authenticate(r.Context(), r.Header.Get("Authorization"))
		if errors.Is(err, postgres.ErrLegacy) {
			if r.Method != http.MethodPost || r.URL.EscapedPath() != exchangePath {
				signedRequest(secret, func(w http.ResponseWriter, r *http.Request, _ []byte) {
					http.Error(w, postgres.ErrLegacy.Error(), 401)
				})(w, r)
				return
			}
			err = nil
		}
		if errors.Is(err, postgres.ErrIdentity) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, err.Error(), 401)
			return
		}
		if err != nil {
			workspaceError(w, err)
			return
		}
		mux.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), accountKey{}, account)))
	})
}
