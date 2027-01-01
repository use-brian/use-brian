package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/runner"
)

func readRuns(w http.ResponseWriter, r *http.Request, store *postgres.Store) {
	var result any
	var err error
	if id := r.PathValue("run"); id != "" {
		var run postgres.RunSnapshot
		run, err = store.RunSnapshot(r.Context(), id)
		if errors.Is(err, postgres.ErrMissing) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		if err == nil {
			result, err = runner.TraceRun(run)
		}
	} else {
		q := r.URL.Query()
		var offset int
		if raw := q.Get("offset"); raw != "" {
			n, parseErr := strconv.ParseInt(raw, 10, 32)
			if parseErr != nil || n < 0 {
				http.Error(w, "invalid offset", 400)
				return
			}
			offset = int(n)
		}
		result, err = store.Runs(r.Context(), q.Get("workflow"), offset)
	}
	if err != nil {
		http.Error(w, "run history unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(result)
}
