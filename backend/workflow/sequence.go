package workflow

import (
	"errors"
	"fmt"
	"strings"
)

// Sequence is a reusable list of steps with local input mappings. It has no
// trigger, evaluation rule or outgoing workflow routes.
type Sequence struct {
	Name              string               `json:"name"`
	Actions           []string             `json:"actions"`
	AgentTools        map[int][]string     `json:"agentTools,omitempty"`
	AgentOutputs      map[int]OutputSchema `json:"agentOutputs,omitempty"`
	ForEach           map[int]FieldRef     `json:"forEach,omitempty"`
	Branches          map[int]Branch       `json:"branches,omitempty"`
	AgentInstructions map[int]string       `json:"agentInstructions,omitempty"`
	InputMappings     map[int]InputMap     `json:"inputMappings,omitempty"`
}

func (s Sequence) Validate() error {
	if !workflowName.MatchString(s.Name) || len(s.Actions) == 0 {
		return errors.New("a sequence requires a valid name and a nonempty actions list")
	}
	return s.plan().validatePlan()
}

func (s Sequence) plan() Event {
	return Event{Actions: s.Actions, InputMappings: s.InputMappings, AgentInstructions: s.AgentInstructions, AgentTools: s.AgentTools, AgentOutputs: s.AgentOutputs, ForEach: s.ForEach, Branches: s.Branches}
}

// ExpandSequences replaces @name with the actions of a saved sequence.
// Mappings outside the sequence address it as a single step. Its first action
// receives the mapped inputs and its last action supplies the output.
func (e Event) ExpandSequences(load func(string) (Sequence, error)) (Event, error) {
	if e.Actions == nil {
		return e, nil
	}
	var actions []string
	mappings := make(map[int]InputMap)
	var instructions map[int]string
	permissions := map[int][]string{}
	outputs := map[int]OutputSchema{}
	loops := map[int]FieldRef{}
	branches := map[int]Branch{}
	active := make(map[string]bool)
	var expand func(Event) error
	expand = func(plan Event) error {
		if err := plan.validatePlan(); err != nil {
			return err
		}
		// Translate local one-based positions into expanded step numbers.
		ends := make([]int, len(plan.Actions)+1)
		ends[0] = len(actions)
		for i, action := range plan.Actions {
			first := len(actions) + 1
			if first > 32 {
				return errors.New("expanded chain exceeds 32 actions")
			}
			if allowed := plan.AgentTools[i+1]; len(allowed) > 0 {
				permissions[first] = allowed
			}
			if schema := plan.AgentOutputs[i+1]; schema != nil {
				outputs[first] = schema
			}
			if ref, ok := plan.ForEach[i+1]; ok {
				ref.Step = ends[ref.Step]
				loops[first] = ref
			}
			if instruction := plan.AgentInstructions[i+1]; instruction != "" {
				if instructions == nil {
					instructions = map[int]string{}
				}
				instructions[first] = instruction
			}
			if inputs := plan.InputMappings[i+1]; inputs != nil {
				mappings[first] = make(InputMap, len(inputs))
				for key, ref := range inputs {
					if !ref.Item {
						ref.Step = ends[ref.Step]
					}
					mappings[first][key] = ref
				}
			}
			if name, ok := strings.CutPrefix(action, "@"); ok {
				if !workflowName.MatchString(name) || active[name] || len(active) >= 16 {
					return fmt.Errorf("invalid, cyclic or too deeply nested sequence %q", action)
				}
				d, err := load(name)
				if err != nil {
					return err
				}
				if len(d.Actions) == 0 {
					return fmt.Errorf("sequence %q requires an actions list", name)
				}
				active[name] = true
				if err := expand(d.plan()); err != nil {
					return err
				}
				delete(active, name)
			} else {
				actions = append(actions, action)
			}
			ends[i+1] = len(actions)
		}
		// A branch pointing at a sequence controls all of its expanded steps.
		expandTargets := func(indices []int) []int {
			var out []int
			for _, index := range indices {
				for j := ends[index-1] + 1; j <= ends[index]; j++ {
					out = append(out, j)
				}
			}
			return out
		}
		for index, b := range plan.Branches {
			b.Then, b.Else = expandTargets(b.Then), expandTargets(b.Else)
			branches[ends[index]] = b
		}
		return nil
	}
	if err := expand(e); err != nil {
		return Event{}, err
	}
	e.AgentTools = permissions
	e.AgentInstructions = instructions
	e.AgentOutputs, e.ForEach, e.Branches = outputs, loops, branches
	e.Actions, e.InputMappings = actions, mappings
	return e, nil
}
