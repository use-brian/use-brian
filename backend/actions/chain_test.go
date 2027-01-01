package actions

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"use-brian-v2/backend/workflow"
)

func TestChainRetry(t *testing.T) {
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","data":{"text":" hello "},"metadata":{"user":{"id":"u1"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	event.Metadata.Signature = "verified"
	first := TransformText(strings.TrimSpace)
	second := TransformText(strings.ToUpper)
	w := Sequence(
		Step{Name: "trim", Action: func(ctx context.Context, input workflow.Event) (Result, error) {
			if input.Step != 1 || string(input.Data) != string(event.Data) {
				t.Fatal("iteration did not start with the original data")
			}
			input.Metadata.User.ID = "changed"
			return first(ctx, input)
		}},
		Step{Name: "uppercase", Action: func(ctx context.Context, input workflow.Event) (Result, error) {
			if input.Step != 2 || string(input.Data) != `{"text":"hello"}` || string(input.OriginalData) != string(event.Data) ||
				input.Metadata.User.ID != "u1" || input.Metadata.Signature != "verified" {
				t.Fatal("step input lost output or event context")
			}
			result, err := second(ctx, input)
			input.Data[0] = '!'
			return result, err
		}},
	)
	w.MaxAttempts = 2
	w.Eval = func(_ context.Context, input workflow.Event, result Result) (workflow.Evaluation, error) {
		steps := result.(ChainResult).Steps
		if string(input.Data) != string(event.Data) || len(steps) != 2 ||
			string(steps[0].Result) != `{"text":"hello"}` || string(steps[1].Result) != `{"text":"HELLO"}` {
			t.Fatalf("Eval saw incorrect outputs: %+v", steps)
		}
		if input.History.Len() == 0 {
			return workflow.Evaluation{Feedback: "again"}, nil
		}
		previous := input.Previous.Action.(ChainResult)
		return workflow.Evaluation{Passed: previous.Successful() && input.Previous.Eval.Feedback == "again"}, nil
	}
	_, history, err := w.RunWithHistory(t.Context(), event)
	if err != nil || history.Len() != 2 {
		t.Fatalf("history length %d, error %v", history.Len(), err)
	}
}

func TestChainStopsOnFailure(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want error
	}{
		{"unsuccessful result", nil, workflow.ErrAttemptsExceeded},
		{"action error", ErrText, ErrText},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := Sequence(
				Step{Name: "first", Action: func(context.Context, workflow.Event) (Result, error) {
					return DeliveryResult{StatusCode: 503}, tc.err
				}},
				Step{Name: "unused", Action: func(context.Context, workflow.Event) (Result, error) {
					t.Fatal("continued past a failed step")
					return nil, nil
				}},
			)
			result, err := w.Run(t.Context(), workflow.Event{})
			if !errors.Is(err, tc.want) || result.Successful() || len(result.(ChainResult).Steps) != 1 {
				t.Fatalf("unexpected chain result %+v, error %v", result, err)
			}
		})
	}
}

func TestChainMapsEarlierOutputs(t *testing.T) {
	event := workflow.Event{Data: json.RawMessage(`{"text":" hi ","id":9007199254740993,"info":[{"a":null}],"extra":true}`)}
	inputs := workflow.InputMap{
		"recipient": {Step: 1, Field: "id"},
		"details":   {Step: 1, Field: "info"},
		"body":      {Step: 2, Field: "text"},
	}
	chain := Chain(
		Step{Name: "trim", Action: TransformText(strings.TrimSpace)},
		Step{Name: "uppercase", Action: TransformText(strings.ToUpper), Inputs: workflow.InputMap{
			"text": {Step: 1, Field: "text"},
		}},
		Step{Name: "deliver", Inputs: inputs, Action: func(_ context.Context, input workflow.Event) (Result, error) {
			if string(input.Data) != `{"body":"HI","details":[{"a":null}],"recipient":9007199254740993}` ||
				string(input.OriginalData) != string(event.Data) {
				t.Fatalf("incorrect mapped input: %s (original %s)", input.Data, input.OriginalData)
			}
			input.Data[0] = '!'
			return DeliveryResult{StatusCode: 200}, nil
		}},
	)
	delete(inputs, "body")
	result, err := chain(t.Context(), event)
	if err != nil || !result.Successful() {
		t.Fatalf("mapped chain: %v, %v", result, err)
	}
	steps := result.(ChainResult).Steps
	if !strings.Contains(string(steps[0].Result), `"extra":true`) || string(steps[1].Result) != `{"text":"HI"}` {
		t.Fatalf("unexpected intermediate results: %+v", steps)
	}
}

func TestInvalidMappingPreventsSideEffects(t *testing.T) {
	unused := func(context.Context, workflow.Event) (Result, error) {
		t.Fatal("action ran before mapping validation")
		return nil, nil
	}
	for _, inputs := range []workflow.InputMap{
		{},
		{"text": {Step: 0, Field: "body"}},
		{"text": {Step: 2, Field: "body"}},
		{"text": {Step: 3, Field: "body"}},
		{" ": {Step: 1, Field: "body"}},
		{"text": {Step: 1}},
		{"text": {Step: 1, Path: "contacts/0"}},
		{"text": {Step: 1, Path: "/bad~escape"}},
		{"text": {Step: 1, Path: "/bad~"}},
		{"text": {Step: 1, Field: "body", Path: "/body"}},
	} {
		chain := Chain(Step{Name: "first", Action: unused}, Step{Name: "second", Action: unused, Inputs: inputs})
		if _, err := chain(t.Context(), workflow.Event{}); !errors.Is(err, workflow.ErrInputMapping) {
			t.Fatalf("mapping %+v: got %v", inputs, err)
		}
	}
}

func TestChainSelectsNestedValues(t *testing.T) {
	event := workflow.Event{Data: json.RawMessage(`{
		"text":" hello ","contacts":[{"id":1},{"id":9007199254740993,"tags":[["a","b"]],"info":{"enabled":false}}],
		"a/b":{"~key":{"01":null}},"/contacts/1/id":"literal"
	}`)}
	chain := Chain(
		Step{Name: "trim", Action: TransformText(strings.TrimSpace)},
		Step{Name: "uppercase", Action: TransformText(strings.ToUpper), Inputs: workflow.InputMap{
			"text":      {Step: 1, Path: "/contacts/1/tags/0/1"},
			"recipient": {Step: 1, Path: "/contacts/1/id"},
			"settings":  {Step: 1, Path: "/contacts/1/info"},
			"labels":    {Step: 1, Path: "/contacts/1/tags/0"},
			"nullable":  {Step: 1, Path: "/a~1b/~0key/01"},
			"exact":     {Step: 1, Field: "/contacts/1/id"},
		}},
	)
	result, err := chain(t.Context(), event)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"exact":"literal","labels":["a","b"],"nullable":null,"recipient":9007199254740993,"settings":{"enabled":false},"text":"B"}`
	if got := string(result.(ChainResult).Steps[1].Result); got != want {
		t.Fatalf("mapped result %s, want %s", got, want)
	}
}

func TestUnresolvedPathStopsBeforeDestination(t *testing.T) {
	event := workflow.Event{Data: json.RawMessage(`{"text":"hello","items":[{"name":"private"},null]}`)}
	for _, path := range []string{
		"/items/0/missing", "/items/0/name/child", "/items/1/name",
		"/items/2", "/items/-1", "/items/01", "/items/+1", "/items/name", "/items/9999999999999999999999",
	} {
		chain := Chain(
			Step{Name: "trim", Action: TransformText(strings.TrimSpace)},
			Step{Name: "unused", Inputs: workflow.InputMap{"text": {Step: 1, Path: path}},
				Action: func(context.Context, workflow.Event) (Result, error) {
					t.Fatal("destination ran with an unresolved path")
					return nil, nil
				}},
		)
		result, err := chain(t.Context(), event)
		if !errors.Is(err, workflow.ErrInputMapping) || strings.Contains(err.Error(), "private") || result.Successful() {
			t.Fatalf("path %s: result %v, error %v", path, result, err)
		}
	}
}
