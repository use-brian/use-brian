package server

import (
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"time"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func workflowRoutes(prefix string, secret []byte, store *postgres.Store, handlers map[string]actions.Workflow, catalog tools.Catalog) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+prefix+"/tools", func(w http.ResponseWriter, r *http.Request) {
		list := catalog
		if category := tools.Category(r.URL.Query().Get("category")); category != "" {
			list = tools.Catalog{}
			if entries, ok := catalog[category]; ok {
				list[category] = entries
			}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(list)
	})
	// The editor uses the same workspace registry as plan resolution.
	mux.HandleFunc("GET "+prefix+"/actions", signedRequest(secret, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		info := map[string]tools.Info{}
		for _, group := range catalog {
			for _, tool := range group {
				info[tool.Name] = tool
			}
		}
		names := slices.Sorted(maps.Keys(handlers))
		list := make([]tools.Info, 0, len(names))
		for _, name := range names {
			tool, ok := info[name]
			if !ok {
				tool = tools.Info{Name: name, Type: "builtin"}
			}
			list = append(list, tool)
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(list)
	}))
	receive := receiveEvent(store, secret, handlers)
	mux.HandleFunc("POST "+prefix+"/events", receive)
	mux.HandleFunc("POST "+prefix+"/runs/{run}/rerun", receive)
	mux.HandleFunc("POST "+prefix+"/workflows/{name}/run", receive)
	registerWorkflowLibrary(mux, store, secret, handlers, prefix)
	if prefix == "/api" {
		mux.HandleFunc("POST /api/workflows/demo", func(w http.ResponseWriter, r *http.Request) {
			event := workflow.Event{Trigger: workflow.TriggerWebhook, Action: "demo", Data: []byte("{}")}
			event.Metadata.Timestamp = time.Now().UTC()
			serveWorkflow(w, r, store, event, nil, true)
		})
	}

	return mux
}
