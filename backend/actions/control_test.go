package actions

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"use-brian-v2/backend/workflow"
)

func TestBranchMergeAndSkip(t *testing.T) {
	for _, tc := range []struct {
		input, want string
		skipped     int
	}{{"alpha", "ALPHA", 2}, {"beta", "other", 1}} {
		event := workflow.Event{Data: json.RawMessage(`{"text":"` + tc.input + `"}`), Branches: map[int]workflow.Branch{1: {Field: "text", Operator: "equals", Value: "alpha", Then: []int{2}, Else: []int{3}}}}
		result, err := Chain(
			Step{Name: "start", Action: TransformText(strings.TrimSpace)},
			Step{Name: "upper", Action: TransformText(strings.ToUpper)},
			Step{Name: "else", Action: TransformText(func(string) string { return "other" })},
			Step{Name: "join", Action: TransformText(strings.TrimSpace)},
		)(t.Context(), event)
		if err != nil {
			t.Fatal(err)
		}
		got := result.(ChainResult)
		if !got.Successful() || !got.Steps[tc.skipped].Skipped || string(got.Steps[3].Result) != `{"text":"`+tc.want+`"}` {
			t.Fatal(got)
		}
		if _, err := got.MapInputs(workflow.InputMap{"text": {Step: tc.skipped + 1, Field: "text"}}); !errors.Is(err, workflow.ErrInputMapping) {
			t.Fatal("read skipped action", err)
		}
	}
}

func TestForEachBoundaries(t *testing.T) {
	for _, tc := range []struct {
		list  string
		calls int
		fails bool
	}{
		{`[]`, 0, false}, {`[{"id":1},{"id":2}]`, 2, false}, {`[{"id":1},{}]`, 0, true},
		{`[{"id":1},null]`, 0, true}, {`false`, 0, true}, {`[` + strings.Repeat(`{"id":1},`, 100) + `{"id":1}]`, 0, true},
	} {
		calls := 0
		event := workflow.Event{RunID: "run", ForEach: map[int]workflow.FieldRef{2: {Step: 1, Path: "/body/rows"}}}
		result, err := Chain(
			Step{Name: "list", Action: func(context.Context, workflow.Event) (Result, error) {
				return Object{"body": json.RawMessage(`{"rows":` + tc.list + `}`)}, nil
			}},
			Step{Name: "save", Inputs: workflow.InputMap{"number": {Item: true, Path: "/id"}}, Action: func(_ context.Context, e workflow.Event) (Result, error) {
				calls++
				if e.ItemIndex != calls || e.Step != 2 {
					t.Fatal("wrong index")
				}
				if calls == 2 && (e.IdempotencyKey() != "run:1:2:2" || string(e.Data) != `{"number":2}`) {
					t.Fatal(e)
				}
				return Object{"key": e.Data}, nil
			}},
		)(t.Context(), event)
		if calls != tc.calls || errors.Is(err, workflow.ErrInputMapping) != tc.fails || (err != nil) != tc.fails {
			t.Fatalf("calls=%d err=%v", calls, err)
		}
		if !tc.fails && !result.Successful() {
			t.Fatal("expected success")
		}
	}
}

func TestForEachStopsOnError(t *testing.T) {
	calls := 0
	event := workflow.Event{ForEach: map[int]workflow.FieldRef{2: {Step: 1, Field: "rows"}}}
	result, err := Chain(Step{Name: "list", Action: func(context.Context, workflow.Event) (Result, error) {
		return Object{"rows": json.RawMessage(`[{},{},{}]`)}, nil
	}},
		Step{Name: "act", Action: func(context.Context, workflow.Event) (Result, error) {
			calls++
			if calls == 2 {
				return nil, errors.New("stop")
			}
			return Object{}, nil
		}})(t.Context(), event)
	var loop LoopResult
	if err == nil || calls != 2 || result.Successful() || json.Unmarshal(result.(ChainResult).Steps[1].Result, &loop) != nil || loop.Count != 1 || loop.FailedItem != 2 {
		t.Fatal(result, err)
	}
}
