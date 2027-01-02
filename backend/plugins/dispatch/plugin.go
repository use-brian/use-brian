package dispatch

import (
	"context"
	"os"
	"slices"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/plugins/builtin"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func Enabled() bool { return LocalEndpoint(os.Getenv("BRIAN_DISPATCH_DEMO_URL")) }

func Plugin(installed bool) builtin.Plugin {
	defs := Definitions("")
	plugin := builtin.Plugin{ID: ID, Name: "Dispatch Sandbox", Installed: installed, ToolCount: len(defs), Description: "Practice job lookups, tickets, batches and alerts with a local MCP simulator. Nothing is sent or saved by Dispatch."}
	for _, def := range defs {
		for _, category := range def.Categories {
			if category != ID && !slices.Contains(plugin.Categories, category) {
				plugin.Categories = append(plugin.Categories, category)
			}
		}
	}
	if !Enabled() {
		plugin.ToolCount = 0
	}
	return plugin
}

// Only the workspace installation selects the connector. Users and generated
// actions cannot supply a URL. Recheck the installation even for stale plans.
func Register(store *postgres.Store, handlers map[string]actions.Workflow, available tools.Catalog) error {
	endpoint := os.Getenv("BRIAN_DISPATCH_DEMO_URL")
	if !LocalEndpoint(endpoint) {
		return postgres.ErrDisabled
	}
	defs := Definitions(endpoint)
	catalog, err := tools.Register(defs, handlers)
	if err != nil {
		return err
	}
	for k, entries := range catalog {
		for _, info := range entries {
			info.Provider = ID
			available[k] = append(available[k], info)
		}
	}
	for _, d := range defs {
		call := handlers[d.Name].Action
		handlers[d.Name] = actions.Once(func(ctx context.Context, e workflow.Event) (result actions.Result, err error) {
			err = store.Library(ctx, ID, func(*postgres.Library) error {
				var callErr error
				result, callErr = call(ctx, e)
				return callErr
			})
			return
		})
	}
	return nil
}
