// Package workflow runs a synchronous Event -> Action -> Eval loop.
package workflow

import (
	"context"
	"errors"
	"fmt"
)

var ErrAttemptsExceeded = errors.New("workflow attempt limit reached")

// Evaluation can supply guidance for the next attempt when Passed is false.
type Evaluation struct {
	Passed   bool `json:"passed"`
	Feedback any  `json:"feedback,omitempty"`
}

// Eval receives the input and result from the same attempt.
type Eval[Input, Result any] func(context.Context, Input, Result) (Evaluation, error)

// Progress belongs to one run. Save must commit the iteration before returning.
// A save error stops execution at the last durable checkpoint.
type Progress struct {
	History History
	Save    func(context.Context, Iteration, bool) error
}

// Engine runs a bounded Event -> Action -> Eval loop.
type Engine[Input, Result any] struct {
	Event       func(context.Context, History) (Input, error)
	Action      func(context.Context, Input) (Result, error)
	Eval        Eval[Input, Result]
	MaxAttempts int // Includes the first attempt.
}

func (e Engine[Input, Result]) Run(ctx context.Context) error {
	_, err := e.RunResult(ctx)
	return err
}

func (e Engine[Input, Result]) RunResult(ctx context.Context) (Result, error) {
	result, _, err := e.RunWithHistory(ctx)
	return result, err
}

func (e Engine[Input, Result]) RunWithHistory(ctx context.Context) (Result, History, error) {
	return e.RunFrom(ctx, Progress{})
}

// RunFrom resumes at the first uncommitted iteration, preserving the total budget.
func (e Engine[Input, Result]) RunFrom(ctx context.Context, progress Progress) (Result, History, error) {
	var result Result
	history := progress.History
	if e.Event == nil || e.Action == nil || e.Eval == nil {
		return result, history, errors.New("workflow requires Event, Action and Eval")
	}
	if e.MaxAttempts < 1 {
		return result, history, errors.New("workflow requires at least one attempt")
	}
	if last, ok := history.Get(history.Len()); ok && (last.Eval.Passed || last.FailedStage != "") {
		return result, history, errors.New("cannot resume a terminal workflow")
	}

	for history.Len() < e.MaxAttempts {
		var err error
		attempt := Iteration{Attempt: history.Len() + 1}
		result, err = e.iterate(ctx, history, &attempt)
		terminal := err != nil || attempt.Eval.Passed || attempt.Attempt == e.MaxAttempts
		if progress.Save != nil {
			if saveErr := progress.Save(ctx, attempt, terminal); saveErr != nil {
				return result, history, fmt.Errorf("checkpoint attempt %d: %w", attempt.Attempt, saveErr)
			}
		}
		history.entries = append(history.entries, attempt)
		if err != nil {
			return result, history, fmt.Errorf("attempt %d %s: %w", attempt.Attempt, attempt.FailedStage, err)
		}
		if attempt.Eval.Passed {
			return result, history, nil
		}
	}
	return result, history, ErrAttemptsExceeded
}

func (e Engine[Input, Result]) iterate(ctx context.Context, history History, attempt *Iteration) (Result, error) {
	var result Result
	attempt.FailedStage = "event"
	if err := ctx.Err(); err != nil {
		return result, err
	}
	event, err := e.Event(ctx, history)
	if err != nil {
		return result, err
	}
	attempt.FailedStage = "action"
	if err := ctx.Err(); err != nil {
		return result, err
	}
	input := event
	if c, ok := any(event).(interface{ Clone() Input }); ok {
		input = c.Clone()
	}
	result, err = e.Action(ctx, input)
	attempt.Action = result
	if err != nil {
		return result, err
	}
	attempt.FailedStage = "eval"
	if err := ctx.Err(); err != nil {
		return result, err
	}
	attempt.Eval, err = e.Eval(ctx, event, result)
	if err == nil {
		attempt.FailedStage = ""
	}
	return result, err
}
