package registry

import (
	"maps"
	"slices"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/config"
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/plugins/builtin"
	"use-brian-v2/backend/plugins/dispatch"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
)

// ForWorkspace builds a private action map and catalog for a single workspace.
// Never append workspace tools or closures to the base registry.
func ForWorkspace(
	store *postgres.Store,
	w postgres.Workspace,
	base map[string]actions.Workflow,
	catalog tools.Catalog,
	complete chat.Complete,
) (map[string]actions.Workflow, tools.Catalog, error) {
	handlers := maps.Clone(base)
	available := tools.Catalog{}
	for k, v := range catalog {
		available[k] = slices.Clone(v)
	}
	builtin.Register(store, w.Plugins, handlers, available)
	if w.Plugins[dispatch.ID] && dispatch.Enabled() {
		if err := dispatch.Register(store, handlers, available); err != nil {
			return nil, nil, err
		}
	}
	complete, err := workflowModel(complete)
	if err != nil {
		return nil, nil, err
	}
	if w.Plugins[browser.ID] {
		if err := browser.Register(store, handlers, available, complete); err != nil {
			return nil, nil, err
		}
	}
	if err := configureAI(handlers, available, complete); err != nil {
		return nil, nil, err
	}
	return handlers, available, nil
}

func ConfigurePlanner(handlers map[string]actions.Workflow, catalog tools.Catalog) error {
	complete, err := workflowModel(nil)
	if err != nil {
		return err
	}
	return configureAI(handlers, catalog, complete)
}

func workflowModel(complete chat.Complete) (chat.Complete, error) {
	if complete != nil {
		return complete, nil
	}
	settings, _ := config.Models()
	if settings.URL == "" {
		return nil, nil
	}
	return chat.New(settings.URL, settings.Model, settings.Token)
}

func configureAI(handlers map[string]actions.Workflow, catalog tools.Catalog, complete chat.Complete) error {
	planner.RegisterAuthoring(handlers, catalog, complete)
	if complete == nil {
		return nil
	}
	decide := planner.Chat(complete)
	w, err := planner.New(decide, catalog, handlers)
	if err != nil {
		return err
	}
	handlers["llm"] = w
	return nil
}

// Plugins lists the available installs even when their actions are disabled.
func Plugins(installed map[string]bool, hasModel bool) []builtin.Plugin {
	plugins := builtin.Plugins(installed)
	plugins = append(plugins, browser.Plugin(installed[browser.ID], hasModel))
	if dispatch.Enabled() || installed[dispatch.ID] {
		plugins = append(plugins, dispatch.Plugin(installed[dispatch.ID]))
	}
	return plugins
}
