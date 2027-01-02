package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	"use-brian-v2/backend/config"
	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/plugins/builtin"
	"use-brian-v2/backend/plugins/dispatch"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
)

func (d deployment) registerWorkspaces(mux *http.ServeMux, store *postgres.Store, secret []byte, relay *browser.Relay) {
	generateTheme := themeModel()
	manage := signedRequest(secret, func(w http.ResponseWriter, r *http.Request, body []byte) {
		if store == nil {
			planError(w, runner.ErrLibraryUnavailable)
			return
		}
		store := r.Context().Value(accountKey{}).(*postgres.Store)
		ctx := r.Context()
		id := r.PathValue("workspace")
		var out any
		var err error
		status := http.StatusOK
		if id == "" {
			if r.Method == "POST" {
				var in struct {
					Name    string `json:"name"`
					AdminID string `json:"adminId"`
				}
				if json.Unmarshal(body, &in) != nil {
					http.Error(w, "invalid workspace", 400)
					return
				}
				created, token, createErr := store.NewWorkspace(ctx, in.Name, in.AdminID)
				err = createErr
				out = struct {
					postgres.Workspace
					Token string `json:"token,omitempty"`
				}{created, token}
				status = http.StatusCreated
			} else {
				list, listErr := store.Workspaces(ctx)
				for i := range list {
					list[i] = d.describe(r, list[i], secret)
				}
				out, err = list, listErr
			}
		} else {
			scoped, workspace, loadErr := store.Resolve(ctx, id)
			if loadErr != nil {
				workspaceError(w, loadErr)
				return
			}
			workspace = d.describe(r, workspace, secret)
			if strings.Contains(r.Pattern, "/themes") {
				_, model := d.completion(workspace, "THEME_LLM_")
				if model == nil {
					model = generateTheme
				}
				serveThemes(w, r, body, scoped, model)
				return
			}
			out = workspace
			if r.Pattern == "GET /api/workspaces/{workspace}/runs" || r.Pattern == "GET /api/workspaces/{workspace}/runs/{run}" {
				readRuns(w, r, scoped)
				return
			}
			if r.Pattern == "GET /api/workspaces/{workspace}/messages" {
				offset, ok := messageOffset(w, r)
				if !ok {
					return
				}
				out, err = scoped.Messages(ctx, offset)
			}
			if r.Pattern == "GET /api/workspaces/{workspace}/plugins" {
				settings, _ := config.Models()
				_, complete := d.completion(workspace, "WORKFLOW_LLM_")
				plugins := registry.Plugins(workspace.Plugins, complete != nil || settings.URL != "")
				if category := tools.Category(r.URL.Query().Get("category")); category != "" {
					plugins = slices.DeleteFunc(plugins, func(p builtin.Plugin) bool { return !slices.Contains(p.Categories, category) })
				}
				out = plugins
			}
			if r.Method == "PUT" || r.Method == "DELETE" {
				if !workspace.Admin {
					http.Error(w, "workspace administrator required", 403)
					return
				}
				if r.Method == "PUT" && r.PathValue("plugin") == dispatch.ID && !dispatch.Enabled() {
					workspaceError(w, postgres.ErrInvalid)
					return
				}
				err = scoped.SetInstalled(ctx, r.PathValue("plugin"), r.Method == "PUT")
				if err == nil {
					if r.Method == "DELETE" && r.PathValue("plugin") == browser.ID {
						relay.Revoke(id, nil)
					}
					out, err = scoped.Workspace(ctx)
				}
			}
		}
		if err != nil {
			workspaceError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(out)
	})
	for _, path := range []string{
		"GET /api/workspaces/{workspace}/themes", "POST /api/workspaces/{workspace}/themes",
		"PATCH /api/workspaces/{workspace}/themes/{theme}", "DELETE /api/workspaces/{workspace}/themes/{theme}",
		"POST /api/workspaces/{workspace}/themes/{theme}/refine",
		"GET /api/workspaces", "POST /api/workspaces", "GET /api/workspaces/{workspace}",
		"GET /api/workspaces/{workspace}/runs", "GET /api/workspaces/{workspace}/runs/{run}",
		"GET /api/workspaces/{workspace}/messages", "GET /api/workspaces/{workspace}/plugins",
		"PUT /api/workspaces/{workspace}/plugins/{plugin}", "DELETE /api/workspaces/{workspace}/plugins/{plugin}",
	} {
		mux.HandleFunc(path, manage)
	}
}

func workspaceError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, postgres.ErrIdentity):
		http.Error(w, err.Error(), http.StatusUnauthorized)
	case errors.Is(err, postgres.ErrInvalid):
		http.Error(w, err.Error(), 400)
	case errors.Is(err, postgres.ErrWorkspace):
		http.Error(w, err.Error(), 404)
	default:
		http.Error(w, "workspace unavailable", 503)
	}
}
