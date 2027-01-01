// Package registry assembles the actions and tool catalog available to each workspace.
package registry

import (
	"os"
	"strings"

	"use-brian-v2/backend/actions"
)

// Actions returns a fresh set of base actions for the deployment.
func Actions() map[string]actions.Workflow {
	handlers := map[string]actions.Workflow{
		"count":     actions.Once(actions.NewCounter()),
		"trim":      actions.Once(actions.TransformText(strings.TrimSpace)),
		"uppercase": actions.Once(actions.TransformText(strings.ToUpper)),
	}
	if destination := os.Getenv("WORKFLOW_NOTIFY_URL"); destination != "" {
		handlers["notify"] = actions.Once(actions.NewNotifier(destination, nil))
	}
	return handlers
}
