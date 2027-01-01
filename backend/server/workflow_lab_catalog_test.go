package server

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/plugins/builtin"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

// Legacy descriptions freeze the original comparison. Production uses the
// registered descriptions, including on the direct MCP surface.
func originalDescriptions(entries map[string]tools.Info) {
	baseline := map[string]string{
		"listPages":            "List workspace pages by title.",
		"getCurrentPage":       "Read a Page and its stable block IDs.",
		"renderPage":           "Create a Page from page.blocks or plain text.",
		"exportPage":           "Serialize a Page as Markdown.",
		"listOfficeArtifacts":  "Find Office files by title.",
		"getOfficeArtifact":    "Read an Office file and its contents.",
		"createOfficeArtifact": "Create a document, presentation or spreadsheet from content.",
		"exportOfficeArtifact": "Download a native DOCX, PPTX or XLSX file as base64.",
		"createProject":        "Create a project using its name as title.",
		"createTask":           "Create a task using its name as title.",
		"createContact":        "Create a contact using its name as title.",
		"createDeal":           "Create a deal using its name as title.",
		"getDeal":              "Read a deal by ID.",
		"listTasks":            "Search visible tasks by title and return their current fields.",
	}
	for name, info := range entries {
		if old, ok := baseline[name]; ok {
			info.Description, info.InputSpec.Description = old, old
			entries[name] = info
		}
	}
}

func TestCatalogDescriptions(t *testing.T) {
	for _, p := range builtin.Plugins(nil) {
		if p.Description == "" {
			t.Fatalf("empty %s description", p.ID)
		}
	}
	mock := func(_ context.Context, _ string, _ any) (string, error) { return "", nil }
	for _, format := range []string{"compact", "guided"} {
		handlers := registry.Actions()
		catalog := tools.Catalog{}
		builtin.Register(nil, map[string]bool{"office": true}, handlers, catalog)
		planner.RegisterAuthoring(handlers, catalog, mock)
		result, err := handlers["listWorkflowTools"].Action(t.Context(), workflow.Event{Data: []byte("{}")})
		if err != nil {
			t.Fatal(err)
		}
		var candidates map[string]tools.Info
		if err = json.Unmarshal(result.(actions.Object)["tools"], &candidates); err != nil {
			t.Fatal(err)
		}
		var description any
		if format == "compact" {
			originalDescriptions(candidates)
			description = planner.CompactCatalog(candidates)
		} else {
			description = planner.GuidedCatalog(candidates)
		}
		raw, _ := json.Marshal(description)
		s := string(raw)
		if strings.Contains(s, "getCurrentPage") || strings.Contains(s, "createDeal") || strings.Contains(s, "createTask") {
			t.Fatal("uninstalled tools sent")
		}
		if format == "compact" && (!strings.Contains(s, "Find Office files by title.") || strings.Contains(s, "plugins")) {
			t.Fatal("changed baseline")
		}
		if format == "guided" && (!strings.Contains(s, "without file contents") || !strings.Contains(s, "Office stores") || strings.Contains(s, "CRM stores")) {
			t.Fatal("incorrect filtered descriptions")
		}
	}
}
