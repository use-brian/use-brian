package planner

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

var ErrDraft = errors.New("invalid workflow draft, check available actions and field mappings")

// DraftInput retains the exact approved tool set for validation and testing.
// Only the compact, workspace-filtered catalog crosses the model boundary.
type DraftInput struct {
	Requirement string
	Tools       map[string]tools.Info
}

func (d DraftInput) MarshalJSON() ([]byte, error) {
	return json.Marshal(map[string]any{"requirement": d.Requirement, "tools": GuidedCatalog(d.Tools)})
}

type toolSet map[string]tools.Info

func field(kind, description string) tools.Field {
	return tools.Field{Type: kind, Description: description}
}

type fields = map[string]tools.Field

func builtinInfo(name, description string, categories []tools.Category, in, out fields, required ...string) tools.Info {
	return tools.Info{Name: name, Description: description, Type: "builtin", Categories: categories, RequiredInputs: required,
		InputSpec: tools.DataSpec{Fields: in, Description: description}, OutputSpec: tools.DataSpec{Fields: out, Description: "Result available to subsequent actions."}}
}

// RegisterAuthoring builds a fresh catalog for this workspace. No database
// records, member details, credentials or connector configuration go to the model.
func RegisterAuthoring(handlers map[string]actions.Workflow, catalog tools.Catalog, complete chat.Complete) {
	enabled := toolSet{}
	for _, group := range catalog {
		for _, info := range group {
			if handlers[info.Name].Action != nil && info.Type != "builtin" {
				enabled[info.Name] = info
			}
		}
	}
	text := field("string", "Text to process.")
	for name, description := range map[string]string{"trim": "Trim surrounding whitespace and preserve other fields.", "uppercase": "Uppercase text and preserve other fields."} {
		if handlers[name].Action != nil {
			enabled[name] = builtinInfo(name, description, []tools.Category{"text_processing"}, fields{"text": text}, fields{"text": text}, "text")
		}
	}
	if handlers["count"].Action != nil {
		enabled["count"] = builtinInfo("count", "Increment the audience counter for this trigger.", []tools.Category{"counting"}, nil, fields{"count": field("integer", "Updated count.")})
	}
	if handlers["notify"].Action != nil {
		enabled["notify"] = builtinInfo("notify", "Post the step input to the configured notification destination.", []tools.Category{"communication"}, nil, fields{"statusCode": field("integer", "HTTP status code.")})
	}
	add := func(info tools.Info, act actions.Action) {
		handlers[info.Name] = actions.Once(act)
		for _, c := range info.Categories {
			catalog[c] = append(catalog[c], info)
		}
	}
	if complete != nil {
		info := builtinInfo("agent", "Send this step’s input to the model and return text or structured fields. Supply the task here or in the text input.", []tools.Category{"ai", "text_processing"}, fields{"text": text, "context": field("object", "Optional context. With instructions, map arrays or other data by their own key, for example items.")}, fields{"text": field("string", "Model response.")})
		enabled[info.Name] = info
		available, calls := connectors(catalog, handlers)
		add(info, agent(complete, available, calls))
		w := handlers[info.Name]
		w.ValidatePlan = func(e workflow.Event) error {
			for _, names := range e.AgentTools {
				if _, err := available.selectTools(names); err != nil {
					return err
				}
			}
			return nil
		}
		handlers[info.Name] = w
	}
	requirement := field("string", "Describe the workflow to prepare.")
	category := field("string", "Optional capability category to filter available actions.")
	definition := field("object", "Workflow definition with name, trigger, actions, optional inputMappings, agentInstructions, agentOutputs, forEach and branches.")
	output := fields{"workflow": definition}
	authoring := []tools.Category{"workflow_authoring"}
	add(builtinInfo("listWorkflowTools", "List eligible actions, categories and field descriptions without running them.", []tools.Category{"workflow_authoring", "data_retrieval"}, fields{"category": category, "text": requirement}, fields{"tools": field("object", "Eligible tools keyed by name."), "category": category, "text": requirement}), func(_ context.Context, e workflow.Event) (actions.Result, error) {
		in, err := readRequest(e.Data)
		if err != nil {
			return nil, err
		}
		return object(map[string]any{"text": in.Text, "category": in.Category, "tools": enabled.filter(in.Category)})
	})
	if complete != nil {
		add(builtinInfo("draftWorkflow", "Use the builder Agent and its private MCP tools to prepare a draft without executing or saving it.", []tools.Category{"workflow_authoring", "ai"}, fields{"text": requirement, "category": category}, output, "text"), func(ctx context.Context, e workflow.Event) (actions.Result, error) {
			in, err := readRequest(e.Data)
			if err != nil || strings.TrimSpace(in.Text) == "" {
				return nil, tools.ErrInput
			}
			// Never trust a caller-supplied catalog, including a mapped input.
			candidates := enabled.filter(in.Category)
			if len(candidates) == 0 {
				return nil, ErrDraft
			}
			return candidates.buildWithAgent(ctx, complete, in.Text)
		})
	}
	add(builtinInfo("validateWorkflow", "Check a proposed workflow against enabled actions and field mappings without saving it.", authoring, fields{"workflow": definition}, output, "workflow"), func(_ context.Context, e workflow.Event) (actions.Result, error) {
		var in struct{ Workflow json.RawMessage }
		if json.Unmarshal(e.Data, &in) != nil {
			return nil, tools.ErrInput
		}
		return enabled.validate(in.Workflow, false)
	})
}

type buildRequest struct {
	Text     string
	Category tools.Category
}

func readRequest(data []byte) (buildRequest, error) {
	var in buildRequest
	if json.Unmarshal(data, &in) != nil || len(in.Text) > 16000 || len(in.Category) > 128 {
		return in, tools.ErrInput
	}
	return in, nil
}

func object(v any) (actions.Result, error) {
	raw, err := json.Marshal(v)
	if err != nil || len(raw) > 1<<20 {
		return nil, tools.ErrInput
	}
	var out actions.Object
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (all toolSet) filter(category tools.Category) toolSet {
	if category == "" {
		return all
	}
	matches := toolSet{}
	for name, info := range all {
		if slices.Contains(info.Categories, category) {
			matches[name] = info
		}
	}
	return matches
}

// A draft cannot change visibility, overwrite a definition, route to an
// unreviewed workflow, or recursively invoke the authoring tools.
func (all toolSet) validate(raw json.RawMessage, draft bool) (actions.Result, error) {
	var d workflow.Definition
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.DisallowUnknownFields()
	if !json.Valid(raw) || decoder.Decode(&d) != nil || d.Name == workflow.BuilderName || d.OnSuccess != "" || d.OnFailure != "" || d.Goal != "" || d.Trigger == "" {
		return nil, ErrDraft
	}
	// A generated proposal must never grant an Agent tool access.
	if draft && len(d.AgentTools) > 0 {
		return nil, ErrDraft
	}
	for _, names := range d.AgentTools {
		selected, err := all.selectTools(names)
		if err != nil {
			return nil, ErrDraft
		}
		for _, tool := range selected {
			if tool.Type != tools.API && tool.Type != tools.MCP {
				return nil, ErrDraft
			}
		}
	}
	if _, err := d.Bind(workflow.Event{}); err != nil {
		return nil, ErrDraft
	}
	names := d.Actions
	if d.Action != "" {
		names = []string{d.Action}
	}
	outputs := make([]fields, len(names))
	for i, name := range names {
		tool, ok := all[name]
		if !ok {
			return nil, ErrDraft
		}
		loop, each := d.ForEach[i+1]
		outputs[i] = tool.OutputSpec.Fields
		if schema := d.AgentOutputs[i+1]; schema != nil {
			outputs[i] = fields{}
			for k, kind := range schema {
				outputs[i][k] = field(kind, k)
			}
		}
		if each {
			if loop.Field != "" && !passthrough(names[loop.Step-1]) && outputs[loop.Step-1][loop.Field].Type != "array" {
				return nil, ErrDraft
			}
			outputs[i] = fields{"items": field("array", "Results"), "count": field("integer", "Total")}
		}
		if b, ok := d.Branches[i+1]; ok && b.Field != "" && !passthrough(name) && outputs[i][b.Field].Type == "" {
			return nil, ErrDraft
		}
		if i == 0 {
			continue
		}
		mapping := d.InputMappings[i+1]
		for _, key := range tool.RequiredInputs {
			if mapping != nil {
				if _, ok := mapping[key]; !ok {
					return nil, ErrDraft
				}
			} else if _, ok := outputs[i-1][key]; !each && !ok && !passthrough(names[i-1]) {
				return nil, ErrDraft
			}
		}
		for key, ref := range mapping {
			dest, known := tool.InputSpec.Fields[key]
			if !known && name != "agent" && name != "notify" && !passthrough(name) {
				return nil, ErrDraft
			}
			if ref.Item {
				continue
			}
			source := names[ref.Step-1]
			root := ref.Field
			nested := false
			if ref.Path != "" {
				root, _, nested = strings.Cut(ref.Path[1:], "/")
				root = strings.ReplaceAll(strings.ReplaceAll(root, "~1", "/"), "~0", "~")
			}
			src, found := outputs[ref.Step-1][root]
			if !found && !passthrough(source) {
				return nil, ErrDraft
			}
			if found && nested && src.Type != "array" && src.Type != "object" {
				return nil, ErrDraft
			}
			// An instructed Agent receives the mapped JSON object as data.
			// A collection is valid context without stringifying it.
			if name == "agent" && key == "context" && d.AgentInstructions[i+1] != "" && src.Type == "array" && !nested {
				continue
			}
			if found && known && !nested && src.Type != dest.Type && !(src.Type == "integer" && dest.Type == "number") {
				return nil, ErrDraft
			}
		}
	}
	return object(map[string]any{"workflow": d})
}
func passthrough(name string) bool { return name == "trim" || name == "uppercase" }
