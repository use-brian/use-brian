package runner

import (
	"encoding/json"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/workflow"
)

type ActionTrace struct {
	Branch *bool  `json:"branch,omitempty"`
	Name   string `json:"name"`
	Input  any    `json:"input"`
	Output any    `json:"output"`
	Status string `json:"status"`
}

type IterationTrace struct {
	Attempt     int             `json:"attempt"`
	Actions     []ActionTrace   `json:"actions"`
	Eval        json.RawMessage `json:"eval"`
	FailedStage string          `json:"failedStage,omitempty"`
}

type RunTrace struct {
	postgres.RunSummary
	Data       json.RawMessage   `json:"data"`
	Metadata   workflow.Metadata `json:"metadata"`
	Iterations []IterationTrace  `json:"iterations"`
}

// TraceRun uses the frozen plan and the original event. The same mapper
// used by execution recovers each step's input without rerunning any action.
func TraceRun(run postgres.RunSnapshot) (RunTrace, error) {
	event := run.Event
	trace := RunTrace{RunSummary: run.RunSummary, Data: event.Data, Metadata: event.Metadata, Iterations: []IterationTrace{}}
	var records []struct {
		Attempt     int
		Action      json.RawMessage
		Eval        json.RawMessage
		FailedStage string
	}
	if err := json.Unmarshal(run.History, &records); err != nil {
		return trace, err
	}
	sources := []actions.StepResult{{Action: "event", Result: event.Data, Success: true}}
	var decision *planner.Decision
	for _, record := range records {
		it := IterationTrace{Attempt: record.Attempt, Actions: []ActionTrace{}, FailedStage: record.FailedStage, Eval: record.Eval}
		if record.FailedStage != "" {
			it.Eval = nil
		}
		failed := record.FailedStage == "action"
		switch {
		case record.FailedStage == "event":
			// No action ran.
		case len(event.Actions) > 0:
			var chain actions.ChainResult
			if err := json.Unmarshal(record.Action, &chain); err != nil {
				return trace, err
			}
			data := event.Data
			for i, step := range chain.Steps {
				if step.Skipped {
					it.Actions = append(it.Actions, ActionTrace{Name: step.Action, Status: "skipped"})
					continue
				}
				traceStep := ActionTrace{Name: step.Action, Input: data, Output: step.Result, Status: "succeeded", Branch: step.Branch}
				if !step.Success {
					traceStep.Status = "failed"
				}
				previous := actions.ChainResult{Steps: chain.Steps[:i]}
				mapping := event.InputMappings[i+1]
				var err error
				if source, ok := event.ForEach[i+1]; ok {
					traceStep.Input, err = previous.LoopInputs(source, mapping)
				} else if mapping != nil {
					traceStep.Input, err = previous.MapInputs(mapping)
				}
				if err != nil {
					traceStep.Status = "mapping_failed"
					traceStep.Input = nil
				}
				traceStep.Input = traceInput(event, i+1, traceStep.Input)
				it.Actions = append(it.Actions, traceStep)
				data = step.Result
			}
		case event.Action == "llm":
			var turn planner.Turn
			if err := json.Unmarshal(record.Action, &turn); err != nil {
				return trace, err
			}
			step := ActionTrace{Name: "llm", Input: map[string]any{"goal": event.Goal, "allowedTools": event.AllowedTools, "sources": sources}, Output: turn.Decision, Status: "succeeded"}
			if decision != nil && decision.Tool != "" {
				step.Name = decision.Tool
				step.Input = json.RawMessage("{}")
				if len(decision.Inputs) > 0 {
					data, err := (actions.ChainResult{Steps: sources}).MapInputs(decision.Inputs)
					if err != nil {
						step.Status = "mapping_failed"
					}
					step.Input = data
				}
				if turn.Output != nil {
					step.Output = turn.Output.Result
					sources = append(sources, *turn.Output)
				}
			}
			if failed && step.Status != "mapping_failed" {
				step.Status = "failed"
			}
			it.Actions = append(it.Actions, step)
			decision = turn.Decision
		default:
			name := event.Action
			if name == "" {
				name = "demo"
			}
			step := ActionTrace{Name: name, Input: event.Data, Output: record.Action, Status: "succeeded"}
			step.Input = traceInput(event, 1, event.Data)
			if failed {
				step.Status = "failed"
				if IsDemo(event) {
					// Invalid demo input returns a zero value, not a computed result.
					step.Output = nil
				}
			}
			it.Actions = append(it.Actions, step)
		}
		trace.Iterations = append(trace.Iterations, it)
	}
	return trace, nil
}

func traceInput(event workflow.Event, step int, data any) any {
	instruction, allowed := event.AgentInstructions[step], event.AgentTools[step]
	if instruction == "" && len(allowed) == 0 {
		return data
	}
	input := map[string]any{"data": data}
	if instruction != "" {
		input["instruction"] = instruction
	}
	if len(allowed) > 0 {
		input["allowedTools"] = allowed
	}
	return input
}
