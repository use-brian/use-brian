package registry

import (
	"context"
	"testing"

	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
)

func TestWorkspaceCatalogIsolation(t *testing.T) {
	t.Setenv("LLM_URL", "")
	t.Setenv("WORKFLOW_LLM_URL", "")
	base, catalog := Actions(), tools.Catalog{}
	ws := postgres.Workspace{Plugins: map[string]bool{browser.ID: true}}
	model := func(context.Context, string, any) (string, error) {
		t.Fatal("registration must not call the model")
		return "", nil
	}

	for _, complete := range []chat.Complete{model, nil} {
		handlers, visible, err := ForWorkspace(nil, ws, base, catalog, complete)
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := handlers["browserExplore"]; ok != (complete != nil) {
			t.Fatal("Explore must follow the workspace model")
		}
		entries := visible[browser.ID]
		if len(entries) == 0 || browser.Plugin(true, complete != nil).ToolCount != len(entries) {
			t.Fatal("plugin count differs from registered browser actions")
		}
		for _, info := range entries {
			if handlers[info.Name].Action == nil {
				t.Fatalf("missing handler for %s", info.Name)
			}
		}
	}
	other, visible, err := ForWorkspace(nil, postgres.Workspace{}, base, catalog, nil)
	if err != nil {
		t.Fatal(err)
	}
	if other["browserReadPage"].Action != nil || len(visible[browser.ID]) != 0 || len(catalog) != 0 {
		t.Fatal("installed tools leaked into another workspace or the base catalog")
	}
}
