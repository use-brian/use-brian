package planner

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func TestPlannerGuards(t *testing.T) {
	calls := 0
	action := actions.Once(func(context.Context, workflow.Event) (actions.Result, error) {
		calls++
		return actions.Object{}, nil
	})
	handlers := map[string]actions.Workflow{"read": action, "write": action}
	catalog := tools.Catalog{tools.DataRetrieval: {
		{Type: tools.API, Name: "read", RequiredInputs: []string{"id"}, InputSpec: tools.DataSpec{Fields: map[string]tools.Field{"id": {Type: "string"}}}},
		{Type: tools.MCP, Name: "write"},
	}}
	valid := workflow.InputMap{"id": {Step: 1, Field: "id"}}
	event := workflow.Event{Goal: "read", AllowedTools: []string{"read"}, Data: json.RawMessage(`{"id":"abc"}`)}
	for _, tc := range []struct {
		name     string
		decision Decision
		want     error
		count    int
	}{
		{"no answer", Decision{}, ErrDecision, 0},
		{"mixed decision", Decision{Tool: "read", Inputs: valid, Answer: "done"}, ErrDecision, 0},
		{"unlisted tool", Decision{Tool: "write"}, ErrDecision, 0},
		{"missing argument", Decision{Tool: "read"}, ErrDecision, 0},
		{"unexpected argument", Decision{Tool: "read", Inputs: workflow.InputMap{"id": valid["id"], "extra": valid["id"]}}, ErrDecision, 0},
		{"unknown source", Decision{Tool: "read", Inputs: workflow.InputMap{"id": {Step: 2, Field: "id"}}}, ErrDecision, 0},
		{"missing field", Decision{Tool: "read", Inputs: workflow.InputMap{"id": {Step: 1, Path: "/missing"}}}, ErrDecision, 0},
		{"immediate answer", Decision{Answer: "done"}, nil, 0},
		{"bounded loop", Decision{Tool: "read", Inputs: valid}, ErrLimit, maxCalls},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls = 0
			w, err := New(func(_ context.Context, req Request) (Decision, error) {
				if req.Remaining != maxCalls-calls || len(req.Tools) != 1 {
					t.Fatal("unexpected budget or allowed tools")
				}
				return tc.decision, nil
			}, catalog, handlers)
			if err != nil {
				t.Fatal(err)
			}
			_, err = w.Run(t.Context(), event)
			if !errors.Is(err, tc.want) || calls != tc.count {
				t.Fatalf("got %v and %d calls", err, calls)
			}
		})
	}
}
