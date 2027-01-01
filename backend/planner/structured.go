package planner

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/workflow"
)

const structuredInstruction = `Return all and only the keys listed in output, even for branches that may be skipped. Follow each declared type. All string outputs must be nonblank. Arrays contain at most 100 objects. For each array, every object must include all its itemFields, with no null or blank values. Use [] for no matches, keeping the enclosing object. Use relevant source wording for required descriptions. Never invent facts or identifiers. Follow explicit constants in the task even if a source field has the same name. No markdown fences.`

func itemFieldsFor(e workflow.Event) map[string][]string {
	// Supply the downstream item keys without sending unrelated tool definitions.
	itemFields := map[string][]string{}
	for n, source := range e.ForEach {
		if source.Step != e.Step || source.Field == "" {
			continue
		}
		for _, ref := range e.InputMappings[n] {
			if ref.Item && ref.Field != "" {
				itemFields[source.Field] = append(itemFields[source.Field], ref.Field)
			}
		}
	}
	for field, keys := range itemFields {
		slices.Sort(keys)
		itemFields[field] = slices.Compact(keys)
	}
	return itemFields
}

func parseStructured(raw []byte, schema workflow.OutputSchema, itemFields map[string][]string) (actions.Result, error) {
	if !json.Valid(raw) || bytes.Contains(raw, []byte(`\u0000`)) {
		return nil, ErrModel
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var fields map[string]any
	if dec.Decode(&fields) != nil || len(fields) != len(schema) {
		return nil, ErrModel
	}
	for key, kind := range schema {
		switch v := fields[key].(type) {
		case string:
			if kind != "string" || strings.TrimSpace(v) == "" {
				return nil, ErrModel
			}
		case bool:
			if kind != "boolean" {
				return nil, ErrModel
			}
		case json.Number:
			if kind != "number" {
				return nil, ErrModel
			}
		case map[string]any:
			if kind != "object" {
				return nil, ErrModel
			}
		case []any:
			if kind != "array" || len(v) > workflow.MaxItems {
				return nil, ErrModel
			}
			for _, entry := range v {
				item, ok := entry.(map[string]any)
				if !ok {
					return nil, ErrModel
				}
				for _, name := range itemFields[key] {
					if item[name] == nil {
						return nil, ErrModel
					}
					if text, ok := item[name].(string); ok && strings.TrimSpace(text) == "" {
						return nil, ErrModel
					}
				}
			}
		default:
			return nil, ErrModel
		}
	}
	return object(fields)
}
