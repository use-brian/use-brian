package server

import (
	"encoding/json"
	"errors"
	"mime"
	"net"
	"net/http"
	"strings"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/runner"
)

const setupPath = "/api/workspaces/{workspace}/setup"
const teamPath = "/api/workspaces/{workspace}/teams"
const exchangePath = "/api/account/exchange"
const memberPath = "/api/workspaces/{workspace}/members"

func loopback(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	return strings.EqualFold(host, "localhost") || net.ParseIP(strings.Trim(host, "[]")).IsLoopback()
}

func registerMembers(mux *http.ServeMux, secret []byte) {
	handle := signedRequest(secret, func(w http.ResponseWriter, r *http.Request, body []byte) {
		account, _ := r.Context().Value(accountKey{}).(*postgres.Store)
		if account == nil {
			planError(w, runner.ErrLibraryUnavailable)
			return
		}
		var team struct {
			Name    string   `json:"name"`
			Members []string `json:"members"`
		}
		var in struct {
			ID    string   `json:"id"`
			Teams []string `json:"teams"`
			Admin bool     `json:"admin"`
		}
		if r.Method == "POST" || r.Method == "PUT" {
			media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if strings.HasSuffix(r.Pattern, "/teams") {
				if media != "application/json" || decodeStrictObject(body, &team) != nil {
					http.Error(w, "expected a team name and members", 400)
					return
				}

			} else {
				if media != "application/json" || decodeStrictObject(body, &in) != nil {
					http.Error(w, "expected a JSON member request", 400)
					return
				}
			}
		}
		ctx := r.Context()
		var token string
		var err error
		var out any
		switch r.Pattern {
		case "POST " + exchangePath:
			out, err = account.ExchangeLegacy(ctx)
		case "POST " + setupPath:
			// Unsigned setup is for the direct local development server only.
			if len(secret) == 0 && (!loopback(r.RemoteAddr) || !loopback(r.Host) || r.Header.Get("X-Forwarded-For") != "") {
				http.Error(w, "Open Brian locally to set up the first administrator.", 403)
				return
			}
			if in.Admin || in.Teams != nil {
				http.Error(w, "expected the administrator ID", 400)
				return
			}
			token, err = account.Scope(r.PathValue("workspace")).Setup(ctx, in.ID)
		case "POST /api/account/token":
			if in.ID != "" || in.Admin || in.Teams != nil {
				http.Error(w, "token replacement is for your own account only", 400)
				return
			}
			token, err = account.RotateToken(ctx)
		default:
			scoped, ws, loadErr := account.Resolve(ctx, r.PathValue("workspace"))
			if loadErr != nil {
				workspaceError(w, loadErr)
				return
			}
			if ws.Member == "" || !ws.Admin {
				http.Error(w, "workspace administrator required", 403)
				return
			}
			if strings.HasSuffix(r.Pattern, "/teams") {
				if r.Method == "GET" || r.Method == "HEAD" {
					out, err = scoped.Teams(ctx)
				} else {
					err = scoped.SetTeam(ctx, team.Name, team.Members, r.Method == "POST")
				}
				break
			}
			member := postgres.Member{ID: in.ID, Admin: in.Admin, Teams: in.Teams}
			switch r.Method {
			case "GET", "HEAD":
				out, err = scoped.Members(ctx)
			case "POST":
				token, err = scoped.AddMember(ctx, member)
			case "PUT":
				target := r.PathValue("member")
				if member.ID != "" && member.ID != target {
					http.Error(w, "invalid member update", 400)
					return
				}
				member.ID = target
				err = scoped.UpdateMember(ctx, member)
			case "DELETE":
				err = scoped.RemoveMember(ctx, r.PathValue("member"))
			}
		}
		switch {
		case errors.Is(err, postgres.ErrTeamConflict), errors.Is(err, postgres.ErrMemberConflict), errors.Is(err, postgres.ErrSetupDone), errors.Is(err, postgres.ErrLastAdmin):
			http.Error(w, err.Error(), 409)
			return
		case errors.Is(err, postgres.ErrAccess), errors.Is(err, postgres.ErrIdentity):
			http.Error(w, err.Error(), 403)
			return
		case errors.Is(err, postgres.ErrMissing):
			http.Error(w, "member or team not found", 404)
			return
		case errors.Is(err, postgres.ErrWorkspace):
			workspaceError(w, err)
			return
		case errors.Is(err, postgres.ErrInvalid):
			http.Error(w, "invalid account ID or team name", 400)
			return
		case err != nil:
			workspaceError(w, err)
			return
		}
		if out == nil {
			out = struct {
				Token string `json:"token,omitempty"`
			}{token}
		}
		w.Header().Set("Content-Type", "application/json")
		if r.Method == "POST" && r.Pattern != "POST /api/account/token" && r.Pattern != "POST "+exchangePath {
			w.WriteHeader(http.StatusCreated)
		}
		json.NewEncoder(w).Encode(out)
	})
	protected := http.NewCrossOriginProtection().Handler(handle)
	for _, pattern := range []string{"POST " + setupPath, "POST " + exchangePath, "GET " + teamPath, "POST " + teamPath, "PUT " + teamPath, "POST /api/account/token", "GET " + memberPath, "POST " + memberPath, "PUT " + memberPath + "/{member}", "DELETE " + memberPath + "/{member}"} {
		mux.Handle(pattern, protected)
	}
}
