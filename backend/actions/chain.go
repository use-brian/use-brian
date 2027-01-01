package actions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"

	"use-brian-v2/backend/workflow"
)

type Step struct {
	Name   string
	Action Action
	Inputs workflow.InputMap // Nil passes through the entire previous result.
}

type StepResult struct {
	Skipped bool            `json:"skipped,omitempty"`
	Branch  *bool           `json:"branch,omitempty"`
	Action  string          `json:"action"`
	Result  json.RawMessage `json:"result"`
	Success bool            `json:"success"`
}

// ChainResult retains the ordered step outputs for Eval and iteration history.
type ChainResult struct {
	Steps []StepResult `json:"steps"`
}

func (r ChainResult) Successful() bool {
	return len(r.Steps) > 0 && r.Steps[len(r.Steps)-1].Success
}

func (r ChainResult) HandoffData() any {
	if len(r.Steps) == 0 {
		return nil
	}
	for i := len(r.Steps) - 1; i >= 0; i-- {
		if !r.Steps[i].Skipped {
			return r.Steps[i].Result
		}
	}
	return nil
}

// MapInputs builds an input object from completed steps, including dynamically
// chosen mappings that could not be validated before the chain started.
func (r ChainResult) MapInputs(inputs workflow.InputMap) (json.RawMessage, error) {
	if err := inputs.Validate(len(r.Steps) + 1); err != nil {
		return nil, err
	}
	return r.mappedData(inputs, make(map[int]any))
}

func (r ChainResult) mappedData(inputs workflow.InputMap, sources map[int]any) (json.RawMessage, error) {
	data := make(Object, len(inputs))
	// Bound expansion when several inputs select the same large value.
	const maxBytes = 1 << 20
	size := 0
	for name, ref := range inputs {
		source, ok := sources[ref.Step]
		if !ok {
			if ref.Step < 1 || ref.Step > len(r.Steps) || r.Steps[ref.Step-1].Skipped {
				return nil, fmt.Errorf("%w: step %d has no result on this path", workflow.ErrInputMapping, ref.Step)
			}
			decoder := json.NewDecoder(bytes.NewReader(r.Steps[ref.Step-1].Result))
			decoder.UseNumber() // Keep large integers exact at every nesting level.
			if err := decoder.Decode(&source); err != nil {
				return nil, fmt.Errorf("%w: invalid step %d output", workflow.ErrInputMapping, ref.Step)
			}
			sources[ref.Step] = source
		}
		selected, err := ref.Select(source)
		if err != nil {
			return nil, err
		}
		value, err := json.Marshal(selected)
		if err != nil {
			return nil, err
		}
		size += len(name) + len(value)
		if size > maxBytes {
			return nil, fmt.Errorf("%w: mapped data exceeds 1 MiB", workflow.ErrInputMapping)
		}
		data[name] = value
	}
	encoded, err := json.Marshal(data)
	if len(encoded) > maxBytes {
		return nil, fmt.Errorf("%w: mapped data exceeds 1 MiB", workflow.ErrInputMapping)
	}
	return encoded, err
}

// Chain runs one sequence per iteration. Each step receives private input data
// and the original event's metadata and history.
func Chain(steps ...Step) Action {
	steps = slices.Clone(steps)
	for i := range steps {
		steps[i].Inputs = maps.Clone(steps[i].Inputs)
	}
	return func(ctx context.Context, event workflow.Event) (Result, error) {
		if len(steps) == 0 {
			return nil, errors.New("empty action chain")
		}
		for i, step := range steps {
			if step.Name == "" || step.Action == nil {
				return nil, fmt.Errorf("invalid action at step %d", i+1)
			}
			if step.Inputs != nil {
				_, loop := event.ForEach[i+1]
				if err := step.Inputs.ValidateFor(i+1, loop); err != nil {
					return nil, err
				}
			}
		}

		skip := map[int]bool{}
		var chain ChainResult
		data := event.Data
		for i, step := range steps {
			if err := ctx.Err(); err != nil {
				return chain, err
			}
			branch, conditional := event.Branches[i+1]
			if skip[i+1] {
				for _, n := range slices.Concat(branch.Then, branch.Else) {
					skip[n] = true
				}
				chain.Steps = append(chain.Steps, StepResult{Action: step.Name, Skipped: true, Success: true})
				continue
			}
			input := event.Clone()
			input.Step = i + 1
			input.Action = step.Name
			input.OriginalData = input.Data
			input.Data = bytes.Clone(data)
			record, err := chain.runStep(ctx, step, input)
			if err == nil && record.Success && conditional {
				var matched bool
				matched, err = branch.Match(record.Result)
				if err == nil {
					record.Branch = &matched
					rejected := branch.Then
					if matched {
						rejected = branch.Else
					}
					for _, n := range rejected {
						skip[n] = true
					}
				} else {
					record.Success = false
				}
			}
			chain.Steps = append(chain.Steps, record)
			if err != nil {
				return chain, fmt.Errorf("step %d (%s): %w", i+1, step.Name, err)
			}
			if !record.Success {
				break
			}
			data = record.Result
		}
		return chain, nil
	}
}

// LoopInputs resolves all items before the first invocation. Index zero in
// sources is reserved for the current item, never a user-supplied step.
func (r ChainResult) LoopInputs(source workflow.FieldRef, mappings workflow.InputMap) ([]json.RawMessage, error) {
	n := len(r.Steps) + 1
	if err := (workflow.InputMap{"items": source}).Validate(n); err != nil {
		return nil, err
	}
	if mappings != nil {
		if err := mappings.ValidateFor(n, true); err != nil {
			return nil, err
		}
	}
	sources := make(map[int]any)
	raw, err := r.mappedData(workflow.InputMap{"items": source}, sources)
	if err != nil {
		return nil, err
	}
	var list struct{ Items []any }
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if dec.Decode(&list) != nil || list.Items == nil || len(list.Items) > workflow.MaxItems {
		return nil, fmt.Errorf("%w: forEach expects an array of up to %d objects", workflow.ErrInputMapping, workflow.MaxItems)
	}
	inputs := make([]json.RawMessage, len(list.Items))
	total := 0
	for i, item := range list.Items {
		if _, ok := item.(map[string]any); !ok {
			return nil, fmt.Errorf("%w: expected object at item %d", workflow.ErrInputMapping, i+1)
		}
		if mappings == nil {
			inputs[i], err = json.Marshal(item)
		} else {
			sources[0] = item
			inputs[i], err = r.mappedData(mappings, sources)
		}
		if err != nil {
			return nil, fmt.Errorf("item %d: %w", i+1, err)
		}
		total += len(inputs[i])
		if total > 4<<20 {
			return nil, fmt.Errorf("%w: combined forEach inputs exceed 4 MiB", workflow.ErrInputMapping)
		}
	}
	return inputs, nil
}

type LoopResult struct {
	Items      []json.RawMessage `json:"items"`
	Count      int               `json:"count"`
	FailedItem int               `json:"failedItem,omitempty"`
}

func invoke(ctx context.Context, action Action, input workflow.Event) (json.RawMessage, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	result, err := action(ctx, input)
	if err != nil {
		return nil, false, err
	}
	if result == nil {
		return nil, false, errors.New("missing action result")
	}
	raw, err := json.Marshal(result)
	return raw, err == nil && result.Successful(), err
}

func (r ChainResult) runStep(ctx context.Context, step Step, input workflow.Event) (StepResult, error) {
	record := StepResult{Action: step.Name}
	source, loop := input.ForEach[input.Step]
	if !loop {
		var err error
		if step.Inputs != nil {
			input.Data, err = r.MapInputs(step.Inputs)
			if err != nil {
				return record, err
			}
		}
		record.Result, record.Success, err = invoke(ctx, step.Action, input)
		return record, err
	}
	items, err := r.LoopInputs(source, step.Inputs)
	if err != nil {
		return record, err
	}
	out := LoopResult{Items: make([]json.RawMessage, 0, len(items))}
	size := 0
	for i, data := range items {
		call := input.Clone()
		call.ItemIndex, call.Data = i+1, data
		raw, passed, callErr := invoke(ctx, step.Action, call)
		size += len(raw)
		if size > 4<<20 {
			callErr = fmt.Errorf("%w: combined forEach outputs exceed 4 MiB", workflow.ErrInputMapping)
		}
		if callErr == nil {
			out.Items = append(out.Items, raw)
		}
		if callErr != nil || !passed {
			out.FailedItem = i + 1
			if callErr != nil {
				err = fmt.Errorf("item %d: %w", i+1, callErr)
			}
			break
		}
		out.Count++
	}
	record.Success = out.FailedItem == 0
	record.Result, _ = json.Marshal(out)
	return record, err
}
