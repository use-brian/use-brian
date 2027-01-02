package planner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/workflow"
)

// A session owns one draft and only schema metadata. It has no execution
// handlers, database, connector secrets or way to save a workflow.
type authorSession struct {
	catalog toolSet
	draft   workflow.Definition
}

type beginArgs struct {
	Name    string           `json:"name" jsonschema:"Short workflow slug"`
	Trigger workflow.Trigger `json:"trigger,omitempty" jsonschema:"message (default), webhook or schedule"`
}
type addArgs struct {
	Action      string                `json:"action"`
	Inputs      map[string]string     `json:"inputs,omitempty" jsonschema:"Destination key to earlier step.field or step/path or item.field"`
	Each        string                `json:"each,omitempty" jsonschema:"Array reference for one call per item"`
	Instruction string                `json:"instruction,omitempty" jsonschema:"System prompt for an agent step"`
	Outputs     workflow.OutputSchema `json:"outputs,omitempty" jsonschema:"Agent output key to string, number, boolean, array or object"`
	Replace     int                   `json:"replace,omitempty" jsonschema:"Correct an existing step in place by number"`
}
type branchArgs struct {
	Source   string `json:"source"`
	Operator string `json:"operator" jsonschema:"equals, notEquals, greaterThan, lessThan, empty or notEmpty"`
	Value    string `json:"value,omitempty"`
	Then     []int  `json:"then,omitempty"`
	Else     []int  `json:"else,omitempty"`
}
type receipt struct {
	Step  int  `json:"step,omitempty"`
	Valid bool `json:"valid,omitempty"`
}

func (s *authorSession) server() *mcp.Server {
	server := mcp.NewServer(&mcp.Implementation{Name: "brian-workflow-authoring", Version: "1.0.0"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "discover", Description: "Read workspace action schemas only."}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{StructuredContent: GuidedCatalog(s.catalog), Content: []mcp.Content{&mcp.TextContent{Text: "Available actions"}}}, nil, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "begin", Description: "Start a new unsaved draft or discard the current draft."}, func(_ context.Context, _ *mcp.CallToolRequest, a beginArgs) (*mcp.CallToolResult, receipt, error) {
		if a.Trigger == "" {
			a.Trigger = workflow.TriggerMessage
		}
		if a.Trigger != workflow.TriggerMessage && a.Trigger != workflow.TriggerWebhook && a.Trigger != workflow.TriggerSchedule {
			return nil, receipt{}, errors.New("unsupported trigger")
		}
		s.draft = workflow.Definition{Name: a.Name, Trigger: a.Trigger, InputMappings: map[int]workflow.InputMap{}, ForEach: map[int]workflow.FieldRef{}, Branches: map[int]workflow.Branch{}, AgentInstructions: map[int]string{}, AgentOutputs: map[int]workflow.OutputSchema{}}
		return nil, receipt{}, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "add_action", Description: "Append one eligible step or replace a step. Returns its number."}, func(_ context.Context, _ *mcp.CallToolRequest, a addArgs) (*mcp.CallToolResult, receipt, error) {
		step, err := s.add(a)
		return nil, receipt{Step: step}, err
	})
	mcp.AddTool(server, &mcp.Tool{Name: "branch", Description: "Set a condition on a source output selecting later step numbers."}, func(_ context.Context, _ *mcp.CallToolRequest, a branchArgs) (*mcp.CallToolResult, receipt, error) {
		r, err := authorRef(a.Source)
		if err != nil || r.Item || r.Step >= len(s.draft.Actions) {
			return nil, receipt{}, errors.New("branch needs an existing source step.field and later targets")
		}
		s.draft.Branches[r.Step] = workflow.Branch{Field: r.Field, Path: r.Path, Operator: a.Operator, Value: a.Value, Then: a.Then, Else: a.Else}
		return nil, receipt{Step: r.Step}, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "validate", Description: "Check the complete draft and all paths. Does not run or save it."}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, receipt, error) {
		_, err := s.checked()
		return nil, receipt{Valid: err == nil}, err
	})
	return server
}

func authorRef(raw string) (workflow.FieldRef, error) {
	var r workflow.FieldRef
	i := strings.IndexAny(raw, "./")
	if i < 1 || i == len(raw)-1 {
		return r, errors.New("expected step.field, step/path or item.field")
	}
	if raw[:i] == "item" {
		r.Item = true
	} else {
		n, err := strconv.Atoi(raw[:i])
		if err != nil || n < 1 || n > 32 {
			return r, errors.New("invalid source step")
		}
		r.Step = n
	}
	if raw[i] == '/' {
		r.Path = raw[i:]
	} else {
		r.Field = raw[i+1:]
	}
	return r, nil
}

func (s *authorSession) add(a addArgs) (int, error) {
	d := &s.draft
	if d.Name == "" {
		return 0, errors.New("call begin with a name first")
	}
	n := len(d.Actions) + 1
	if a.Replace != 0 {
		if a.Replace < 1 || a.Replace >= n {
			return 0, errors.New("replacement step does not exist")
		}
		n = a.Replace
	}
	if n > 32 {
		return 0, errors.New("maximum 32 steps")
	}
	tool, ok := s.catalog[a.Action]
	if !ok {
		return 0, errors.New("action unavailable in this workspace or category")
	}
	if a.Action == "agent" {
		if strings.TrimSpace(a.Instruction) == "" {
			return 0, errors.New("agent needs instruction")
		}
	} else if a.Instruction != "" || a.Outputs != nil {
		return 0, errors.New("only agent accepts instruction or outputs")
	}
	if n == 1 && (len(a.Inputs) > 0 || a.Each != "") {
		return 0, errors.New("step 1 receives the event directly")
	}
	var loop workflow.FieldRef
	if a.Each != "" {
		var err error
		loop, err = authorRef(a.Each)
		if err != nil || loop.Item || loop.Step >= n {
			return 0, errors.New("each needs an earlier array reference")
		}
	}
	inputs := workflow.InputMap{}
	for k, v := range a.Inputs {
		ref, err := authorRef(v)
		if err != nil {
			return 0, fmt.Errorf("input %s: %w", k, err)
		}
		inputs[k] = ref
	}
	if len(inputs) > 0 {
		if err := inputs.ValidateFor(n, a.Each != ""); err != nil {
			return 0, err
		}
		for _, key := range tool.RequiredInputs {
			if _, ok := inputs[key]; !ok {
				return 0, fmt.Errorf("missing required input %s", key)
			}
		}
	}
	// Apply a whole edit atomically. Invalid calls leave the old step intact.
	if a.Replace == 0 {
		d.Actions = append(d.Actions, a.Action)
	} else {
		d.Actions[n-1] = a.Action
	}
	delete(d.InputMappings, n)
	delete(d.ForEach, n)
	delete(d.AgentInstructions, n)
	delete(d.AgentOutputs, n)
	if len(inputs) > 0 {
		d.InputMappings[n] = inputs
	}
	if a.Each != "" {
		d.ForEach[n] = loop
	}
	if a.Instruction != "" {
		d.AgentInstructions[n] = a.Instruction
	}
	if a.Outputs != nil {
		d.AgentOutputs[n] = a.Outputs
	}
	return n, nil
}

func (s *authorSession) checked() (actions.Result, error) {
	d := s.draft
	if _, err := d.Bind(workflow.Event{}); err != nil {
		return nil, err
	}
	// Each required source must execute on all paths reaching the consumer.
	for i := 2; i <= len(d.Actions); i++ {
		var deps []int
		if loop, ok := d.ForEach[i]; ok {
			deps = append(deps, loop.Step)
		} else if len(d.InputMappings[i]) == 0 {
			deps = append(deps, i-1)
		}
		for _, ref := range d.InputMappings[i] {
			if !ref.Item {
				deps = append(deps, ref.Step)
				if (ref.Path == "/links/0" || strings.HasPrefix(ref.Path, "/links/0/")) && s.catalog[d.Actions[ref.Step-1]].Provider == "browser" {
					b := d.Branches[ref.Step]
					guarded := b.Operator == "notEmpty" && slices.Contains(b.Then, i) ||
						b.Operator == "empty" && slices.Contains(b.Else, i)
					if (b.Field != "links" && b.Path != "/links") || !guarded {
						return nil, fmt.Errorf("step %d reads the first link, which may be absent. Call branch on %d.links with operator notEmpty and include step %d and dependent steps in then", i, ref.Step, i)
					}
				}
			}
		}
		for _, src := range deps {
			for _, b := range d.Branches {
				for _, side := range [][]int{b.Then, b.Else} {
					if slices.Contains(side, src) && !slices.Contains(side, i) {
						return nil, fmt.Errorf("step %d may read skipped step %d. Map from a guaranteed source or put both steps on the same side", i, src)
					}
				}
			}
		}
	}
	raw, err := json.Marshal(d)
	if err != nil {
		return nil, err
	}
	return s.catalog.validate(raw, true)
}
