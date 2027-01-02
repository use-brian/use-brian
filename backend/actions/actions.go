// Package actions provides event handlers for the workflow engine.
package actions

import (
	"context"
	"errors"
	"sync"

	"use-brian-v2/backend/workflow"
)

// Action can capture application dependencies while receiving the full event.
type Action func(context.Context, workflow.Event) (Result, error)

// Result supplies the default success check for single-attempt actions.
type Result interface {
	Successful() bool
}

// Workflow pairs a registered action with its server-defined evaluation rule.
type Workflow struct {
	Action      Action
	Steps       []Step
	Eval        workflow.Eval[workflow.Event, Result]
	MaxAttempts int
	// ValidatePlan checks workspace dependencies before a run starts or resumes.
	ValidatePlan func(workflow.Event) error
	// Restore decodes persisted action results and feedback for multi-attempt workflows.
	Restore func([]byte) (workflow.History, error)
}

type CountResult struct {
	Count uint64 `json:"count"`
}

func (r CountResult) Successful() bool { return r.Count > 0 }

// NewCounter returns an action with independent, process-local totals per trigger.
func NewCounter() Action {
	var mu sync.Mutex
	counts := make(map[workflow.Trigger]uint64)
	return func(_ context.Context, event workflow.Event) (Result, error) {
		mu.Lock()
		defer mu.Unlock()
		counts[event.Trigger]++
		return CountResult{Count: counts[event.Trigger]}, nil
	}
}

// Once avoids repeating a side effect when its result fails evaluation.
func Once(action Action) Workflow {
	return Workflow{Action: action, MaxAttempts: 1, Eval: checkResult}
}

// Sequence evaluates the whole chain once by default.
func Sequence(steps ...Step) Workflow {
	return Workflow{
		Steps: steps, MaxAttempts: 1, Eval: checkResult,
		Restore: workflow.RestoreHistory[ChainResult, any],
	}
}

func checkResult(_ context.Context, _ workflow.Event, r Result) (workflow.Evaluation, error) {
	return workflow.Evaluation{Passed: r != nil && r.Successful()}, nil
}

func (action Action) Run(ctx context.Context, event workflow.Event) (Result, error) {
	return Once(action).Run(ctx, event)
}

func (w Workflow) Run(ctx context.Context, event workflow.Event) (Result, error) {
	result, _, err := w.RunWithHistory(ctx, event)
	return result, err
}

func (w Workflow) RunWithHistory(ctx context.Context, event workflow.Event) (Result, workflow.History, error) {
	return w.RunFrom(ctx, event, workflow.Progress{})
}

func (w Workflow) RunFrom(ctx context.Context, event workflow.Event, progress workflow.Progress) (Result, workflow.History, error) {
	if w.Steps != nil {
		if w.Action != nil {
			return nil, progress.History, errors.New("choose either Action or Steps")
		}
		w.Action = Chain(w.Steps...)
	}
	engine := workflow.Engine[workflow.Event, Result]{
		Event:       event.Source,
		Action:      w.Action,
		MaxAttempts: w.MaxAttempts,
		Eval:        w.Eval,
	}
	return engine.RunFrom(ctx, progress)
}
