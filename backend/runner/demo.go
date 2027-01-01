package runner

import (
	"context"
	"encoding/json"
	"errors"

	"use-brian-v2/backend/workflow"
)

type DemoAttempt struct {
	Event  int  `json:"event"`
	Action int  `json:"action"`
	Eval   bool `json:"eval"`
}

type demoResult struct {
	Number int `json:"number"`
	Square int `json:"square"`
}

type demoFeedback struct {
	Increment int `json:"increment"`
}

var ErrDemoStart = errors.New("data.demoStart must be an integer from 1 to 3")
var ErrDemoTarget = errors.New("data.demoTarget must be an integer from 1 to 25")

const DemoLimit = 5

func DemoWorkflow(ctx context.Context, event workflow.Event, limit int, progress workflow.Progress) (workflow.History, error) {
	engine := workflow.Engine[workflow.Event, demoResult]{
		MaxAttempts: limit,
		Event:       event.Source,
		Action: func(_ context.Context, input workflow.Event) (demoResult, error) {
			data := struct {
				Start int `json:"demoStart"`
			}{Start: 1}
			if err := json.Unmarshal(input.Data, &data); err != nil || data.Start < 1 || data.Start > 3 {
				return demoResult{}, ErrDemoStart
			}
			n := data.Start
			if previous := input.Previous; previous != nil {
				last, ok := previous.Action.(demoResult)
				feedback, valid := previous.Eval.Feedback.(demoFeedback)
				if !ok || !valid {
					return demoResult{}, errors.New("invalid demo retry state")
				}
				n = last.Number + feedback.Increment
			}
			return demoResult{Number: n, Square: n * n}, nil
		},
		Eval: func(_ context.Context, input workflow.Event, result demoResult) (workflow.Evaluation, error) {
			data := struct {
				Target int `json:"demoTarget"`
			}{Target: 9}
			if err := json.Unmarshal(input.Data, &data); err != nil || data.Target < 1 || data.Target > 25 {
				return workflow.Evaluation{}, ErrDemoTarget
			}
			if result.Square < data.Target {
				return workflow.Evaluation{Feedback: demoFeedback{Increment: 1}}, nil
			}
			return workflow.Evaluation{Passed: true}, nil
		},
	}
	_, history, err := engine.RunFrom(ctx, progress)
	return history, err
}

func DemoAttempts(history workflow.History) []DemoAttempt {
	attempts := make([]DemoAttempt, 0, history.Len())
	for _, entry := range history.All() {
		result := entry.Action.(demoResult)
		attempts = append(attempts, DemoAttempt{Event: result.Number, Action: result.Square, Eval: entry.Eval.Passed})
	}
	return attempts
}
