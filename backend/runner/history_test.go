package runner

import (
	"encoding/json"
	"testing"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/workflow"
)

func TestTraceRunKeepsEachIterationsInputs(t *testing.T) {
	event := workflow.Event{
		Actions:           []string{"read", "agent"},
		Data:              json.RawMessage(`{"query":"notes"}`),
		AgentInstructions: map[int]string{2: "Summarize"},
	}
	snapshot := postgres.RunSnapshot{
		Event: event,
		History: json.RawMessage(`[
			{"attempt":1,"action":{"steps":[
				{"action":"read","success":true,"result":{"text":"first"}},
				{"action":"agent","success":true,"result":{"summary":"one"}}
			]},"eval":{"passed":false}},
			{"attempt":2,"action":{"steps":[
				{"action":"read","success":true,"result":{"text":"second"}},
				{"action":"agent","success":true,"result":{"summary":"two"}}
			]},"eval":{"passed":true}}
		]`),
	}
	trace, err := TraceRun(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(trace.Iterations) != 2 {
		t.Fatal(trace)
	}
	for index, want := range []string{"first", "second"} {
		iteration := trace.Iterations[index]
		if len(iteration.Actions) != 2 || iteration.Attempt != index+1 {
			t.Fatal(iteration)
		}
		input, err := json.Marshal(iteration.Actions[1].Input)
		if err != nil || string(input) != `{"data":{"text":"`+want+`"},"instruction":"Summarize"}` {
			t.Fatalf("attempt %d has incorrect Agent input %s (%v)", iteration.Attempt, input, err)
		}
	}
}
