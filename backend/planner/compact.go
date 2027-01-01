package planner

import (
	"maps"
	"slices"
	"strings"

	"use-brian-v2/backend/plugins/builtin"
	"use-brian-v2/backend/tools"
)

// CompactCatalog shares repeated field documentation across actions. A
// connector with a conflicting field definition keeps a local override.
func CompactCatalog(catalog map[string]tools.Info) map[string]any {
	type entry struct {
		Purpose    string                 `json:"purpose"`
		Categories []tools.Category       `json:"categories"`
		Required   []string               `json:"required,omitempty"`
		Optional   []string               `json:"optional,omitempty"`
		Returns    []string               `json:"returns,omitempty"`
		Overrides  map[string]tools.Field `json:"overrides,omitempty"`
	}
	fields := map[string]tools.Field{}
	actions := map[string]entry{}
	for _, name := range slices.Sorted(maps.Keys(catalog)) {
		info := catalog[name]
		e := entry{Purpose: info.Description, Categories: info.Categories, Required: info.RequiredInputs, Overrides: map[string]tools.Field{}}
		for _, side := range []string{"input", "output"} {
			spec := info.InputSpec
			if side == "output" {
				spec = info.OutputSpec
			}
			for _, k := range slices.Sorted(maps.Keys(spec.Fields)) {
				field := spec.Fields[k]
				if prior, ok := fields[k]; ok && prior != field {
					e.Overrides[strings.Join([]string{side, k}, ".")] = field
				} else {
					fields[k] = field
				}
				if side == "output" {
					e.Returns = append(e.Returns, k)
				} else if !slices.Contains(e.Required, k) {
					e.Optional = append(e.Optional, k)
				}
			}
		}
		actions[name] = e
	}
	return map[string]any{"fields": fields, "actions": actions}
}

// GuidedCatalog adds only plugin descriptions for the candidates still in
// scope after workspace installation, category and action filtering.
func GuidedCatalog(catalog map[string]tools.Info) any {
	result := CompactCatalog(catalog)
	plugins := map[string]string{}
	for _, info := range catalog {
		if desc := builtin.PluginDescription(info.Provider); desc != "" {
			plugins[info.Provider] = desc
		}
	}
	if len(plugins) > 0 {
		result["plugins"] = plugins
	}
	return result
}
