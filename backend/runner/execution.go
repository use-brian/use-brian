// Package runner resolves and executes workflow plans with optional PostgreSQL checkpoints.
package runner

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/workflow"
)

func IsDemo(event workflow.Event) bool {
	return event.Actions == nil && (event.Action == "" || event.Action == "demo")
}

var errUnknownAction = errors.New("unknown or disabled action")

func Lookup(event workflow.Event, handlers map[string]actions.Workflow) (actions.Workflow, error) {
	if event.Actions != nil {
		if validate := handlers["agent"].ValidatePlan; len(event.AgentTools) > 0 && validate != nil {
			if err := validate(event); err != nil {
				return actions.Workflow{}, err
			}
		}
		steps := make([]actions.Step, 0, len(event.Actions))
		for i, name := range event.Actions {
			handler, ok := handlers[name]
			if !ok || handler.Action == nil || name == "llm" {
				return actions.Workflow{}, errUnknownAction
			}
			steps = append(steps, actions.Step{Name: name, Action: handler.Action, Inputs: event.InputMappings[i+1]})
		}
		if len(steps) == 0 {
			return actions.Workflow{}, errUnknownAction
		}
		return actions.Sequence(steps...), nil
	}
	if IsDemo(event) {
		return actions.Workflow{
			MaxAttempts: DemoLimit,
			Restore:     workflow.RestoreHistory[demoResult, demoFeedback],
		}, nil
	}
	w, ok := handlers[event.Action]
	if !ok {
		return actions.Workflow{}, errUnknownAction
	}
	if w.ValidatePlan != nil {
		return w, w.ValidatePlan(event)
	}
	return w, nil
}

type completedCall json.RawMessage

func (v completedCall) Successful() bool             { return true }
func (v completedCall) MarshalJSON() ([]byte, error) { return v, nil }

// Replay the exact earlier results, including Agent extraction order, after a
// crash. A new explicit rerun has a fresh run ID and recomputes all steps.
func checkpointed(run *postgres.Run, call actions.Action) actions.Action {
	return func(ctx context.Context, event workflow.Event) (actions.Result, error) {
		key := event.IdempotencyKey()
		if saved, ok := run.PendingSteps[key]; ok {
			return completedCall(saved), nil
		}
		result, err := call(ctx, event)
		if err != nil || result == nil || !result.Successful() {
			return result, err
		}
		raw, err := json.Marshal(result)
		if err != nil {
			return nil, err
		}
		if err := run.SaveStep(ctx, key, raw); err != nil {
			return nil, err
		}
		return result, nil
	}
}

// Execute owns the run's connection until the last checkpoint. It must release
// the advisory lock and connection before a child can acquire a connection.
func Execute(ctx context.Context, event workflow.Event, handler actions.Workflow, run *postgres.Run) (actions.Result, workflow.History, error) {
	ctx, closeBrowser := browser.WithSession(ctx)
	defer closeBrowser()
	var progress workflow.Progress
	if run != nil {
		defer run.Close()
		ctx = run.WithRun(ctx)
		if len(event.AgentTools) > 0 {
			ctx = planner.WithAgentCheckpoints(ctx, run.PendingSteps, run.SaveStep)
		}
		event.RunID = run.ID
		progress.Save = run.Save
		if run.MaxAttempts > 0 {
			handler.MaxAttempts = run.MaxAttempts
		}
		if len(run.History) > 0 && string(run.History) != "[]" {
			if handler.Restore == nil {
				return nil, workflow.History{}, errors.New("workflow has no history decoder")
			}
			history, err := handler.Restore(run.History)
			if err != nil {
				return nil, workflow.History{}, err
			}
			progress.History = history
		}
		counter := func(ctx context.Context, input workflow.Event) (actions.Result, error) {
			total, err := run.Increment(ctx, input.Trigger)
			return actions.CountResult{Count: total}, err
		}
		if event.Action == "count" {
			handler.Action = counter
		}
		handler.Steps = slices.Clone(handler.Steps)
		for i, step := range handler.Steps {
			if step.Name == "count" {
				handler.Steps[i].Action = counter
			}
			if len(event.ForEach) > 0 || len(event.Branches) > 0 || len(event.AgentOutputs) > 0 || len(event.AgentTools) > 0 {
				handler.Steps[i].Action = checkpointed(run, handler.Steps[i].Action)
			}
		}
	}
	if IsDemo(event) {
		history, err := DemoWorkflow(ctx, event, handler.MaxAttempts, progress)
		return nil, history, err
	}
	return handler.RunFrom(ctx, event, progress)
}
