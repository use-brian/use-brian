package planner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

func TestAgentToolBudgetAndMappings(t *testing.T) {
	available := toolSet{"read": {Type: tools.API, Name: "read", RequiredInputs: []string{"id"}, InputSpec: tools.DataSpec{Fields: fields{"id": field("integer", "record ID")}}}}
	event := workflow.Event{RunID: "run", Step: 2, ItemIndex: 3, AgentInstructions: map[int]string{2: "Read the records."}, AgentTools: map[int][]string{2: {"read"}}, Data: json.RawMessage(`{"rows":[{"id":1}]}`)}
	calls := 0
	read := func(_ context.Context, e workflow.Event) (actions.Result, error) {
		calls++
		if e.IdempotencyKey() != fmt.Sprintf("run:1:2:3:tool:%d", calls) || string(e.Data) != fmt.Sprintf(`{"id":%d}`, calls) {
			t.Fatal("incorrect key or mapped data", e.IdempotencyKey(), string(e.Data))
		}
		return actions.Object{"rows": json.RawMessage(fmt.Sprintf(`[{"id":%d}]`, calls+1))}, nil
	}
	complete := func(_ context.Context, system string, input any) (string, error) {
		if !strings.HasPrefix(system, "Read the records.\n\n") || input.(map[string]any)["remainingCalls"] != maxCalls-calls {
			t.Fatal("lost instruction or budget")
		}
		return fmt.Sprintf(`{"tool":"read","inputs":{"id":{"step":%d,"path":"/rows/0/id"}}}`, calls+1), nil
	}
	act := agent(complete, available, map[string]actions.Action{"read": read})
	if _, err := act(t.Context(), event); !errors.Is(err, ErrLimit) || calls != maxCalls {
		t.Fatal(err, calls)
	}
}

func TestAgentCannotDispatchWithoutPermission(t *testing.T) {
	const reply = `{"tool":"read"}`
	complete := func(_ context.Context, system string, input any) (string, error) {
		if strings.Contains(system, "incoming") || input.(map[string]any)["instruction"] != "incoming" || input.(map[string]any)["tools"] != nil {
			t.Fatal("unexpected system prompt or tool list")
		}
		return reply, nil
	}
	act := agent(complete, toolSet{"read": {Name: "read", Type: tools.MCP}}, map[string]actions.Action{"read": func(context.Context, workflow.Event) (actions.Result, error) {
		t.Fatal("unauthorized call")
		return nil, nil
	}})
	result, err := act(t.Context(), workflow.Event{Data: json.RawMessage(`{"text":"incoming","agentTools":{"1":["read"]}}`)})
	if err != nil || result == nil {
		t.Fatal(err)
	}
	var text string
	if json.Unmarshal(result.(actions.Object)["text"], &text) != nil || text != reply {
		t.Fatal("expected plain text")
	}
}

func TestAgentStructuredContract(t *testing.T) {
	event := workflow.Event{
		Step: 1, AgentInstructions: map[int]string{1: "Extract follow-ups."},
		AgentOutputs: map[int]workflow.OutputSchema{1: {"tasks": "array", "summary": "string"}},
		ForEach: map[int]workflow.FieldRef{
			2: {Step: 1, Field: "tasks"}, 3: {Step: 1, Field: "tasks"},
			5: {Step: 4, Field: "other"},
		},
		InputMappings: map[int]workflow.InputMap{
			2: {"title": {Item: true, Field: "name"}, "notes": {Item: true, Field: "body"}},
			3: {"title": {Item: true, Field: "name"}, "text": {Step: 1, Field: "summary"}},
			5: {"other": {Item: true, Field: "unrelated"}},
		},
	}
	for _, sample := range []struct {
		reply string
		valid bool
	}{
		{`{"tasks":[{"name":"Call","body":"Call the team."}],"summary":"Two updates."}`, true},
		{`{"tasks":[],"summary":"Nothing pending."}`, true},
		{`{"tasks":[{"name":"Call","body":""}],"summary":"Updates."}`, false},
		{`{"tasks":[{"name":"Call"}],"summary":"Updates."}`, false},
		{`{"tasks":[]}`, false},
	} {
		complete := func(_ context.Context, system string, input any) (string, error) {
			fields, _ := json.Marshal(input.(map[string]any)["itemFields"])
			if string(fields) != `{"tasks":["body","name"]}` || !strings.Contains(system, "no null or blank values") {
				t.Fatal("missing or unrelated constraints", string(fields))
			}
			return sample.reply, nil
		}
		_, err := agent(complete, nil, nil)(t.Context(), event)
		if (err == nil) != sample.valid {
			t.Fatal(sample.reply, err)
		}
	}
}
