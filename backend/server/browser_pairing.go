package server

import (
	"encoding/json"
	"net/http"

	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/runner"
)

func registerBrowserPairing(mux *http.ServeMux, relay *browser.Relay, secret []byte) {
	handler := signedRequest(secret, func(w http.ResponseWriter, r *http.Request, body []byte) {
		account, _ := r.Context().Value(accountKey{}).(*postgres.Store)
		if account == nil {
			planError(w, runner.ErrLibraryUnavailable)
			return
		}
		_, ws, err := account.Resolve(r.Context(), r.PathValue("workspace"))
		if err != nil {
			workspaceError(w, err)
			return
		}
		if !ws.Plugins[browser.ID] {
			http.Error(w, "install Browser first", 403)
			return
		}
		owner := browser.Owner{Workspace: ws.ID, Member: ws.Member}
		out := map[string]any{"extensionId": relay.ExtensionID()}
		switch r.Method {
		case "POST":
			out["pairingToken"] = relay.Pair(owner)
		case "DELETE":
			relay.Revoke(ws.ID, &ws.Member)
		}
		out["connected"] = relay.Connected(owner)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(out)
	})
	protected := http.NewCrossOriginProtection().Handler(handler)
	for _, method := range []string{"GET", "POST", "DELETE"} {
		mux.Handle(method+" /api/workspaces/{workspace}/browser/connection", protected)
	}
}
