package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
)

func routes(store *postgres.Store) http.Handler {
	return apiRoutes(store, registry.Actions(), tools.Catalog{})
}

func TestHealth(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	rec := httptest.NewRecorder()
	routes(nil).ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status %d", rec.Code)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("unexpected content type %q", got)
	}
	if got := rec.Body.String(); got != `{"status":"ok"}` {
		t.Errorf("unexpected health response %q", got)
	}
}

func TestWorkflowDemo(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/api/workflows/demo", nil)
	rec := httptest.NewRecorder()
	routes(nil).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status %d: %s", rec.Code, rec.Body)
	}
	var attempts []runner.DemoAttempt
	if err := json.NewDecoder(rec.Body).Decode(&attempts); err != nil {
		t.Fatal(err)
	}
	want := []runner.DemoAttempt{
		{Event: 1, Action: 1, Eval: false},
		{Event: 2, Action: 4, Eval: false},
		{Event: 3, Action: 9, Eval: true},
	}
	if !slices.Equal(attempts, want) {
		t.Fatalf("attempts = %v, want %v", attempts, want)
	}
}
