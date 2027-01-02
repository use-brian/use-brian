package builtin

import (
	"slices"
	"testing"

	"use-brian-v2/backend/tools"
)

func TestPluginCapabilities(t *testing.T) {
	counts := map[string]int{"projects": 8, "crm": 12, "page": 17, "office": 8,
		"feed": 13, "memory": 5, "brain": 6, "graph": 9, "skills": 8, "google": 35, "shopify": 16}
	for _, p := range Plugins(nil) {
		if p.Installed || p.ToolCount != counts[p.ID] || !slices.Contains(p.Categories, tools.DataRetrieval) {
			t.Fatalf("unexpected plugin metadata: %+v", p)
		}
		delete(counts, p.ID)
		for _, spec := range registry {
			if spec.provider != p.ID {
				continue
			}
			info := spec.info()
			for _, category := range info.Categories {
				if string(category) != p.ID && !slices.Contains(p.Categories, category) {
					t.Errorf("%s missing %s", p.ID, category)
				}
			}
			for _, schema := range []tools.DataSpec{info.InputSpec, info.OutputSpec} {
				for name, field := range schema.Fields {
					if field.Type == "" || field.Description == "" {
						t.Errorf("%s has incomplete %s", info.Name, name)
					}
				}
			}
		}
	}
	if len(counts) > 0 {
		t.Fatal(counts)
	}
}

func TestRecordFields(t *testing.T) {
	for name, bad := range map[string]string{"status": "won", "priority": "top", "stage": "done", "due": "2026-02-29", "closeDate": "tomorrow", "currencyCode": "US", "amount": "-1"} {
		if validateRecord(map[string]string{name: bad}) == nil {
			t.Errorf("accepted invalid %s", name)
		}
	}
	for _, state := range []string{"todo", "in_progress", "in_review", "blocked", "done", "archived"} {
		if validateRecord(map[string]string{"status": state, "due": "2028-02-29", "priority": "urgent"}) != nil {
			t.Fatal(state)
		}
	}
	for _, stage := range []string{"lead", "qualified", "proposal", "negotiation", "won", "lost"} {
		if validateRecord(map[string]string{"stage": stage, "currencyCode": "HKD", "amount": "1200.55"}) != nil {
			t.Fatal(stage)
		}
	}
}
