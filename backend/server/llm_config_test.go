package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func clearLLMSettings(t *testing.T) {
	t.Helper()
	for _, prefix := range []string{"LLM_", "WORKFLOW_LLM_", "THEME_LLM_"} {
		for _, key := range []string{"URL", "MODEL", "TOKEN"} {
			t.Setenv(prefix+key, "")
		}
	}
}

func TestLLMSharedClientSettings(t *testing.T) {
	clearLLMSettings(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct{ Model string }
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.Model != "shared" || r.Header.Get("Authorization") != "Bearer shared-token" {
			t.Error("unexpected model or authorization")
		}
		w.Write([]byte(`{"choices":[{"message":{"content":"done"}}]}`))
	}))
	defer server.Close()
	t.Setenv("LLM_URL", server.URL)
	t.Setenv("LLM_MODEL", "shared")
	t.Setenv("LLM_TOKEN", "shared-token")
	handlers := registry.Actions()
	if err := registry.ConfigurePlanner(handlers, tools.Catalog{}); err != nil {
		t.Fatal(err)
	}
	if handlers["llm"].Action == nil || handlers["draftWorkflow"].Action == nil || handlers["agent"].Action == nil {
		t.Fatal("model should enable the planner, drafting and agent actions")
	}
	if _, err := handlers["agent"].Run(t.Context(), workflow.Event{Action: "agent", Data: json.RawMessage(`{"text":"Hello"}`)}); err != nil {
		t.Fatal(err)
	}
	generate := themeModel()
	if generate == nil {
		t.Fatal("theme model unavailable")
	}
	if got, err := generate(t.Context(), "theme", "test"); err != nil || got != "done" {
		t.Fatal(got, err)
	}
}
