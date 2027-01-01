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

func TestBuilderMCPRepair(t *testing.T) {
	catalog := toolSet{
		"source": {Name: "source", OutputSpec: tools.DataSpec{Fields: fields{"rows": field("array", "Pending items"), "owner": field("object", "Owner")}}},
		"save":   {Name: "save", RequiredInputs: []string{"title"}, InputSpec: tools.DataSpec{Fields: fields{"title": field("string", "Title")}}},
	}
	var steps []string
	ctx := WithBuilderTrace(t.Context(), func(r BuilderToolResult) { steps = append(steps, r.Tool) })
	n := 0
	result, err := catalog.buildWithAgent(ctx, func(_ context.Context, system string, input any) (string, error) {
		n++
		body, _ := json.Marshal(input)
		if system != BuilderInstruction() || !strings.Contains(string(body), "Pending items") || !strings.Contains(string(body), "add_action") {
			t.Fatalf("failed discovery: %s", body)
		}
		if n == 1 {
			return `{"calls":[{"tool":"begin","args":{"name":"intake"}},{"tool":"add_action","args":{"action":"source"}},{"tool":"add_action","args":{"action":"save","inputs":{"title":"1.missing"}}},{"tool":"validate","args":{}}]}`, nil
		}
		if !strings.Contains(string(body), "failure") {
			t.Fatalf("missing validation result: %s", body)
		}
		return `{"calls":[{"tool":"add_action","args":{"replace":2,"action":"save","inputs":{"title":"item.title"},"each":"1.rows"}},{"tool":"add_action","args":{"action":"save","inputs":{"title":"1/owner/name"}}},{"tool":"branch","args":{"source":"1.rows","operator":"notEmpty","then":[2],"else":[3]}},{"tool":"validate","args":{}}]}`, nil
	}, "Create one per item else use owner")
	if err != nil || n != 2 || fmt.Sprint(steps) != "[discover begin add_action add_action validate add_action add_action branch validate]" {
		t.Fatal(err, n, steps)
	}
	var d workflow.Definition
	if json.Unmarshal(result.(actions.Object)["workflow"], &d) != nil || d.ForEach[2].Field != "rows" || d.InputMappings[3]["title"].Path != "/owner/name" || d.Branches[1].Else[0] != 3 || d.Trigger != "message" {
		t.Fatal(d)
	}
}

func TestBuilderMCPRejectsBypass(t *testing.T) {
	for _, answer := range []string{
		`{"name":"raw","trigger":"message","actions":["trim"]}`,
		`{"calls":[{"tool":"begin","args":{"name":"x"}},{"tool":"add_action","args":{"action":"trim"}}]}`,
		`{"calls":[{"tool":"begin","args":{"name":"x"}},{"tool":"add_action","args":{"action":"disabled"}},{"tool":"validate"}]}`,
		`{"calls":[{"tool":"begin","args":{"name":"x"}},{"tool":"add_action","args":{"action":"trim","agentTools":["write"]}},{"tool":"validate"}]}`,
		`{"calls":[{"tool":"trim","args":{"text":"blocked"}}]}`,
		`{"calls":[{"tool":"begin","args":{"name":"x"}},{"tool":"add_action","args":{"action":"trim"}},{"tool":"add_action","args":{"action":"trim"}},{"tool":"add_action","args":{"action":"trim"}},{"tool":"branch","args":{"source":"1.text","operator":"notEmpty","then":[2],"else":[3]}},{"tool":"validate"}]}`,
	} {
		n := 0
		_, err := (toolSet{"trim": {Name: "trim"}}).buildWithAgent(t.Context(), func(context.Context, string, any) (string, error) { n++; return answer, nil }, "trim")
		if !errors.Is(err, ErrDraft) || n > maxBuilderTurns {
			t.Fatal(answer, err, n)
		}
	}
}

func TestBuilderBrowserLinkRepair(t *testing.T) {
	catalog := toolSet{
		"open":  {Provider: "browser", OutputSpec: tools.DataSpec{Fields: fields{"links": field("array", "Visible links")}}},
		"click": {Provider: "browser", RequiredInputs: []string{"ref"}, InputSpec: tools.DataSpec{Fields: fields{"ref": field("string", "Control")}}},
	}
	if (toolSet{"read": {Provider: "page"}}).instruction() != BuilderInstruction() {
		t.Fatal("browser instruction leaked into a workspace without browser tools")
	}
	turns := 0
	result, err := catalog.buildWithAgent(t.Context(), func(_ context.Context, system string, input any) (string, error) {
		turns++
		if !strings.Contains(system, strings.TrimSpace(browserInstruction)) {
			t.Fatal("missing browser instruction")
		}
		if turns == 1 {
			return `{"calls":[{"tool":"begin","args":{"name":"follow"}},{"tool":"add_action","args":{"action":"open"}},{"tool":"add_action","args":{"action":"click","inputs":{"ref":"1/links/0/ref"}}},{"tool":"validate"}]}`, nil
		}
		body, _ := json.Marshal(input)
		if !strings.Contains(string(body), "first link") {
			t.Fatal("missing validation feedback")
		}
		return `{"calls":[{"tool":"branch","args":{"source":"1.links","operator":"notEmpty","then":[2]}},{"tool":"validate"}]}`, nil
	}, "follow first link")
	if err != nil || turns != 2 {
		t.Fatal(turns, err)
	}
	var d workflow.Definition
	if json.Unmarshal(result.(actions.Object)["workflow"], &d) != nil {
		t.Fatal("missing definition")
	}
	b := d.Branches[1]
	for _, input := range []struct {
		raw  string
		want bool
	}{{`{"links":[]}`, false}, {`{"links":[{"ref":"@e1"}]}`, true}} {
		if match, err := b.Match([]byte(input.raw)); err != nil || match != input.want {
			t.Fatal(input.raw, match, err)
		}
	}
}
