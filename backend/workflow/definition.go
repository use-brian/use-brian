package workflow

import (
	"errors"
	"regexp"
	"time"
)

// Definition contains the reusable part of a workflow. Data, user information
// and run history belong to each invocation.
type Definition struct {
	Name              string               `json:"name"`
	Trigger           Trigger              `json:"trigger,omitempty"`
	Schedule          *Schedule            `json:"schedule,omitempty"`
	Filter            *EventFilter         `json:"filter,omitempty"`
	Action            string               `json:"action,omitempty"`
	Actions           []string             `json:"actions,omitempty"`
	Goal              string               `json:"goal,omitempty"`
	AllowedTools      []string             `json:"allowedTools,omitempty"`
	AgentTools        map[int][]string     `json:"agentTools,omitempty"`
	AgentOutputs      map[int]OutputSchema `json:"agentOutputs,omitempty"`
	ForEach           map[int]FieldRef     `json:"forEach,omitempty"`
	Branches          map[int]Branch       `json:"branches,omitempty"`
	AgentInstructions map[int]string       `json:"agentInstructions,omitempty"`
	InputMappings     map[int]InputMap     `json:"inputMappings,omitempty"`
	OnSuccess         string               `json:"onSuccess,omitempty"`
	OnFailure         string               `json:"onFailure,omitempty"`
}

// The colon keeps this server-owned definition outside the user namespace.
const BuilderName = "builtin:build-workflow"

func Builder() Definition {
	return Definition{Name: BuilderName, Trigger: TriggerMessage, Actions: []string{"listWorkflowTools", "draftWorkflow", "validateWorkflow"}}
}

var workflowName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

// Bind expands a definition into an event before checkpointing. Recovery uses
// that expanded event even if the named definition has since changed.
func (d Definition) Bind(event Event) (Event, error) {
	if !workflowName.MatchString(d.Name) && d.Name != BuilderName {
		return Event{}, errors.New("invalid workflow name")
	}
	if d.OnSuccess != "" && (!workflowName.MatchString(d.OnSuccess) || d.OnSuccess == d.Name) {
		return Event{}, errors.New("onSuccess requires a different workflow name")
	}
	if d.OnFailure != "" && (!workflowName.MatchString(d.OnFailure) || d.OnFailure == d.Name) {
		return Event{}, errors.New("onFailure requires a different workflow name")
	}
	if d.Trigger != "" && (!d.Trigger.valid() || event.Trigger != "" && d.Trigger != event.Trigger) {
		return Event{}, errors.New("invalid or mismatched workflow trigger")
	}
	if d.Action == "" && d.Actions == nil {
		return Event{}, errors.New("a workflow requires action or actions")
	}
	if event.hasPlan() || (event.Workflow != "" && event.Workflow != d.Name) {
		return Event{}, errors.New("cannot override a saved workflow")
	}
	if event.Trigger == "" {
		event.Trigger = d.Trigger
	}
	if d.Schedule != nil {
		if d.Trigger != TriggerSchedule {
			return Event{}, errors.New("schedule settings require the schedule trigger")
		}
		if _, err := d.Schedule.Next(time.Now()); err != nil {
			return Event{}, err
		}
	}
	event.Filter = d.Filter
	event.Workflow = d.Name
	event.Action, event.Actions = d.Action, d.Actions
	event.AllowedTools = d.AllowedTools
	event.AgentTools = d.AgentTools
	event.AgentInstructions = d.AgentInstructions
	event.AgentOutputs, event.ForEach, event.Branches = d.AgentOutputs, d.ForEach, d.Branches
	event.Goal, event.InputMappings = d.Goal, d.InputMappings
	event.OnSuccess, event.OnFailure = d.OnSuccess, d.OnFailure
	if err := event.validatePlan(); err != nil {
		return Event{}, err
	}
	return event.Clone(), nil
}
