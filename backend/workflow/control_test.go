package workflow

import (
	"slices"
	"testing"
)

func TestControlExpansion(t *testing.T) {
	seq := Sequence{Actions: []string{"agent", "trim"}, AgentOutputs: map[int]OutputSchema{1: {"rows": "array"}}, Branches: map[int]Branch{1: {Field: "rows", Operator: "notEmpty", Then: []int{2}}}, ForEach: map[int]FieldRef{2: {Step: 1, Field: "rows"}}, InputMappings: map[int]InputMap{2: {"text": {Item: true, Field: "title"}}}}
	event := Event{Actions: []string{"trim", "@extract", "uppercase"}, Branches: map[int]Branch{1: {Field: "text", Operator: "notEmpty", Then: []int{2}, Else: []int{3}}}}
	e, err := event.ExpandSequences(func(string) (Sequence, error) { return seq, nil })
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(e.Branches[1].Then, []int{2, 3}) || !slices.Equal(e.Branches[1].Else, []int{4}) || e.Branches[2].Then[0] != 3 || e.AgentOutputs[2]["rows"] != "array" || e.ForEach[3].Step != 2 || !e.InputMappings[3]["text"].Item {
		t.Fatal(e)
	}
	clone := e.Clone()
	clone.AgentOutputs[2]["rows"] = "string"
	clone.Branches[1].Then[0] = 4
	delete(clone.ForEach, 3)
	if e.AgentOutputs[2]["rows"] != "array" || e.Branches[1].Then[0] != 2 || e.ForEach[3].Step != 2 {
		t.Fatal("mutated controls")
	}
}

func TestInvalidControls(t *testing.T) {
	for _, bad := range []string{
		`"forEach":{"2":{"step":2,"field":"list"}}`,
		`"inputMappings":{"2":{"text":{"item":true,"field":"title"}}}`,
		`"branches":{"1":{"field":"text","operator":"notEmpty","then":[2],"else":[2]}}`,
		`"branches":{"1":{"field":"text","operator":"notEmpty","then":[1]}}`,
		`"agentOutputs":{"2":{"tasks":"array"}}`,
		`"agentOutputs":{"1":{"tasks":"script"}}`,
		`"agentOutputs":{"1":{"tasks":"string"}},"forEach":{"2":{"step":1,"field":"tasks"}}`,
	} {
		if _, err := DecodeEvent([]byte(`{"trigger":"message","actions":["agent","trim"],` + bad + `}`)); err == nil {
			t.Fatal("accepted", bad)
		}
	}
}
