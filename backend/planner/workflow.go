// Package planner runs an opt-in workflow that alternates model decisions and
// tool calls. Each decision is checkpointed before its tool can run.
package planner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

const maxCalls = 5

var (
	ErrDecision = errors.New("invalid planner decision")
	ErrLimit    = errors.New("planner tool limit reached")
)

type Request struct {
	Goal      string                `json:"goal"`
	Tools     map[string]tools.Info `json:"tools"`
	Sources   []actions.StepResult  `json:"sources"`
	Remaining int                   `json:"remainingCalls"`
}

type Decision struct {
	Tool   string            `json:"tool,omitempty"`
	Inputs workflow.InputMap `json:"inputs,omitempty"`
	Answer string            `json:"answer,omitempty"`
}

type Decide func(context.Context, Request) (Decision, error)

type Turn struct {
	Decision *Decision           `json:"decision,omitempty"`
	Output   *actions.StepResult `json:"output,omitempty"`
}

func (t Turn) Successful() bool {
	return t.Decision != nil && t.Decision.Answer != ""
}

func (t Turn) HandoffData() any {
	if t.Decision == nil {
		return t.Output
	}
	return map[string]string{"text": t.Decision.Answer}
}

// Outputs returns completed tool calls without exposing internal planning turns.
func Outputs(history workflow.History) []actions.StepResult {
	steps := []actions.StepResult{}
	for _, entry := range history.All() {
		if turn, ok := entry.Action.(Turn); ok && turn.Output != nil {
			steps = append(steps, *turn.Output)
		}
	}
	return steps
}

// Resolve only declared arguments from known sources. Never execute an endpoint
// or literal argument supplied by the model.
func (r Request) resolve(d Decision) (json.RawMessage, error) {
	if r.Remaining <= 0 {
		return nil, ErrLimit
	}
	info, ok := r.Tools[d.Tool]
	if !ok || d.Answer != "" {
		return nil, ErrDecision
	}
	for _, name := range info.RequiredInputs {
		if _, ok := d.Inputs[name]; !ok {
			return nil, ErrDecision
		}
	}
	for name := range d.Inputs {
		if _, ok := info.InputSpec.Fields[name]; !ok {
			return nil, ErrDecision
		}
	}
	if len(d.Inputs) == 0 {
		return json.RawMessage("{}"), nil
	}
	data, err := (actions.ChainResult{Steps: r.Sources}).MapInputs(d.Inputs)
	if err != nil {
		return nil, ErrDecision
	}
	return data, nil
}

func (r Request) execute(ctx context.Context, event workflow.Event, d Decision, calls map[string]actions.Action) (actions.Result, error) {
	// Recheck the current allowlist and mappings on restart.
	data, err := r.resolve(d)
	if err != nil {
		return nil, err
	}
	event.Step = len(r.Sources) + 1
	raw, err := invoke(ctx, event, d.Tool, data, calls[d.Tool])
	if err != nil {
		return nil, err
	}
	return Turn{Output: &actions.StepResult{Action: d.Tool, Result: raw, Success: true}}, nil
}

func invoke(ctx context.Context, event workflow.Event, name string, data json.RawMessage, call actions.Action) (json.RawMessage, error) {
	event.Action, event.OriginalData, event.Data = name, event.Data, data
	result, err := call(ctx, event)
	if err != nil {
		return nil, err
	}
	if result == nil || !result.Successful() {
		return nil, tools.ErrCall
	}
	return json.Marshal(result)
}

func connectors(catalog tools.Catalog, handlers map[string]actions.Workflow) (toolSet, map[string]actions.Action) {
	available := toolSet{}
	calls := map[string]actions.Action{}
	for _, group := range catalog {
		for _, info := range group {
			call := handlers[info.Name].Action
			if (info.Type == tools.API || info.Type == tools.MCP) && call != nil {
				available[info.Name], calls[info.Name] = info, call
			}
		}
	}
	return available, calls
}
func (available toolSet) selectTools(names []string) (toolSet, error) {
	selected := toolSet{}
	for _, name := range names {
		info, ok := available[name]
		if !ok {
			return nil, fmt.Errorf("unknown or disabled planner tool %q", name)
		}
		if _, exists := selected[name]; exists {
			return nil, fmt.Errorf("duplicate planner tool %q", name)
		}
		selected[name] = info
	}
	return selected, nil
}

// New indexes the workspace connectors. Only a workflow's selected subset
// is sent to the model and accepted when executing a checkpointed decision.
func New(decide Decide, catalog tools.Catalog, handlers map[string]actions.Workflow) (actions.Workflow, error) {
	if decide == nil {
		return actions.Workflow{}, errors.New("planner requires a model")
	}
	available, calls := connectors(catalog, handlers)
	selectTools := func(event workflow.Event) (toolSet, error) {
		if len(event.AllowedTools) == 0 {
			return nil, errors.New("llm requires at least one allowed tool")
		}
		return available.selectTools(event.AllowedTools)
	}

	act := func(ctx context.Context, event workflow.Event) (actions.Result, error) {
		specs, err := selectTools(event)
		if err != nil {
			return nil, err
		}
		outputs := Outputs(event.History)
		sources := []actions.StepResult{{Action: "event", Result: event.Data, Success: true}}
		req := Request{Goal: event.Goal, Tools: specs, Sources: append(sources, outputs...), Remaining: maxCalls - len(outputs)}
		if event.Previous != nil {
			last, ok := event.Previous.Action.(Turn)
			if !ok || (last.Decision == nil) == (last.Output == nil) {
				return nil, ErrDecision
			}
			if d := last.Decision; d != nil {
				return req.execute(ctx, event, *d, calls)
			}
		}
		d, err := decide(ctx, req)
		if err != nil {
			return nil, err
		}
		if d.Answer != "" {
			if strings.TrimSpace(d.Answer) == "" || d.Tool != "" || d.Inputs != nil {
				return nil, ErrDecision
			}
		} else if _, err := req.resolve(d); err != nil {
			return nil, err
		}
		return Turn{Decision: &d}, nil
	}
	w := actions.Once(act)
	w.ValidatePlan = func(event workflow.Event) error {
		_, err := selectTools(event)
		return err
	}
	w.MaxAttempts = 2*maxCalls + 1
	w.Restore = workflow.RestoreHistory[Turn, any]
	return w, nil
}
