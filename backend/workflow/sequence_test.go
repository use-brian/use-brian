package workflow

import (
	"reflect"
	"slices"
	"testing"
)

func TestSequenceStepNumbers(t *testing.T) {
	defs := map[string]Sequence{
		"pair": {Actions: []string{"trim", "uppercase"}, InputMappings: map[int]InputMap{
			2: {"text": {Step: 1, Path: "/person/name"}},
		}},
		"both": {Actions: []string{"@pair", "@pair"}},
	}
	load := func(name string) (Sequence, error) { return defs[name], nil }
	event := Event{Actions: []string{"trim", "@both", "notify"}, InputMappings: map[int]InputMap{
		2: {"person": {Step: 1, Field: "customer"}},
		3: {"label": {Step: 2, Field: "text"}, "id": {Step: 1, Field: "id"}},
	}}
	got, err := event.ExpandSequences(load)
	if err != nil {
		t.Fatal(err)
	}
	want := map[int]InputMap{
		2: {"person": {Step: 1, Field: "customer"}},
		3: {"text": {Step: 2, Path: "/person/name"}},
		5: {"text": {Step: 4, Path: "/person/name"}},
		6: {"label": {Step: 5, Field: "text"}, "id": {Step: 1, Field: "id"}},
	}
	if !slices.Equal(got.Actions, []string{"trim", "trim", "uppercase", "trim", "uppercase", "notify"}) || !reflect.DeepEqual(got.InputMappings, want) {
		t.Fatalf("unexpected expansion %+v", got)
	}
	if event.InputMappings[3]["label"].Step != 2 || defs["pair"].InputMappings[2]["text"].Step != 1 {
		t.Fatal("expansion mutated source mappings")
	}
	defs["loop"] = Sequence{Actions: []string{"@loop"}}
	for _, names := range [][]string{{"@loop"}, {"@missing"}, slices.Repeat([]string{"@both"}, 9)} {
		if _, err := (Event{Actions: names}).ExpandSequences(load); err == nil {
			t.Fatalf("accepted invalid sequence %v", names)
		}
	}
}
