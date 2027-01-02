package server

import (
	"context"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/config"
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
)

func recoverWorkspaces(ctx context.Context, store *postgres.Store, base map[string]actions.Workflow, catalog tools.Catalog) error {
	return deployment{}.recoverWorkspaces(ctx, store, base, catalog)
}
func (d deployment) recoverWorkspaces(ctx context.Context, store *postgres.Store, base map[string]actions.Workflow, catalog tools.Catalog) error {
	all, err := store.Workspaces(ctx)
	if err != nil {
		return err
	}
	for _, w := range all {
		scoped := store.Scope(w.ID)
		// Claim verifies the persisted actor and audience before resuming.
		var model string
		var complete chat.Complete
		if d.provider != nil && d.workspaces[w.ID] && config.ReadModel("WORKFLOW_LLM_").URL == "" {
			model, complete = d.provider.Completion()
		}
		handlers, _, err := registry.ForWorkspace(scoped, w, base, catalog, complete)
		if err != nil {
			return err
		}
		if err := runner.RecoverPending(runner.WithCodexModel(ctx, model), scoped, handlers); err != nil {
			return err
		}
	}
	return nil
}
