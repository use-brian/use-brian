package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"image/png"
	"net/http"
	"strings"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/runner"
)

// Accept only small raster thumbnails. Decode, then re-encode so that the
// original container, metadata and any appended data never reach other users.
func thumbnail(data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, nil
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width > 128 || cfg.Height > 128 || cfg.Width != cfg.Height {
		return nil, postgres.ErrInvalid
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, postgres.ErrInvalid
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func registerIdentity(mux *http.ServeMux, secret []byte) {
	handler := signedRequest(secret, func(w http.ResponseWriter, r *http.Request, body []byte) {
		ctx := r.Context()
		account, _ := ctx.Value(accountKey{}).(*postgres.Store)
		if account == nil {
			planError(w, runner.ErrLibraryUnavailable)
			return
		}
		var out any
		var err error
		switch r.Pattern {
		case "GET /api/account/profile":
			out, err = account.Profile(ctx)
		case "PUT /api/account/profile":
			var profile postgres.Profile
			if decodeStrictObject(body, &profile) != nil {
				err = postgres.ErrInvalid
				break
			}
			profile.DisplayName = strings.TrimSpace(profile.DisplayName)
			profile.Avatar, err = thumbnail(profile.Avatar)
			if err == nil {
				err = account.UpdateProfile(ctx, profile)
			}
			out = profile
		case "PUT /api/workspaces/{workspace}":
			scoped, ws, loadErr := account.Resolve(ctx, r.PathValue("workspace"))
			if loadErr != nil {
				workspaceError(w, loadErr)
				return
			}
			if !ws.Admin {
				err = postgres.ErrAccess
				break
			}
			var in struct {
				Name     string `json:"name"`
				IconSeed *int32 `json:"iconSeed"`
				Icon     []byte `json:"icon"`
			}
			if decodeStrictObject(body, &in) != nil {
				err = postgres.ErrInvalid
				break
			}
			in.Name = strings.TrimSpace(in.Name)
			in.Icon, err = thumbnail(in.Icon)
			if err == nil {
				err = scoped.UpdateWorkspace(ctx, in.Name, in.IconSeed, in.Icon)
			}
			out = in
		}
		switch {
		case errors.Is(err, postgres.ErrAccess):
			http.Error(w, "profile or workspace access required", 403)
		case errors.Is(err, postgres.ErrInvalid):
			http.Error(w, "invalid name or image", 400)
		case err != nil:
			workspaceError(w, err)
		default:
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(out)
		}
	})
	protected := http.NewCrossOriginProtection().Handler(handler)
	for _, route := range []string{"GET /api/account/profile", "PUT /api/account/profile", "PUT /api/workspaces/{workspace}"} {
		mux.Handle(route, protected)
	}
}
