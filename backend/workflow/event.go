package workflow

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
)

type Trigger string

const (
	TriggerWebhook  Trigger = "webhook"
	TriggerMessage  Trigger = "message"
	TriggerSchedule Trigger = "schedule"
)

type Event struct {
	CodexModel        string               `json:"codexModel,omitempty"` // Pinned by the server for recovery.
	ChatText          string               `json:"-"`                    // Original chat submission, consumed once at run creation.
	Tag               string               `json:"tag,omitempty"`
	Trigger           Trigger              `json:"trigger"`
	Filter            *EventFilter         `json:"filter,omitempty"`
	Workflow          string               `json:"workflow,omitempty"`
	WorkflowVersion   int64                `json:"workflowVersion,omitempty"` // Set when resolving a saved workflow.
	Action            string               `json:"action,omitempty"`
	Goal              string               `json:"goal,omitempty"`
	AllowedTools      []string             `json:"allowedTools,omitempty"`
	Actions           []string             `json:"actions,omitempty"`
	AgentTools        map[int][]string     `json:"agentTools,omitempty"`
	AgentOutputs      map[int]OutputSchema `json:"agentOutputs,omitempty"`
	ForEach           map[int]FieldRef     `json:"forEach,omitempty"`
	Branches          map[int]Branch       `json:"branches,omitempty"`
	AgentInstructions map[int]string       `json:"agentInstructions,omitempty"`
	InputMappings     map[int]InputMap     `json:"inputMappings,omitempty"`
	OnSuccess         string               `json:"onSuccess,omitempty"`
	OnFailure         string               `json:"onFailure,omitempty"`
	Data              json.RawMessage      `json:"data"`
	OriginalData      json.RawMessage      `json:"-"` // Before the first step of a chain.
	ToolIndex         int                  `json:"-"` // One-based call within an Agent action.
	ItemIndex         int                  `json:"-"` // One-based position within a ForEach step.
	Step              int                  `json:"-"` // One-based position in the current chain.
	Metadata          Metadata             `json:"metadata"`
	Previous          *Previous            `json:"-"` // Run-local, never supplied by a sender.
	History           History              `json:"-"`
	RerunOf           string               `json:"-"` // Server-assigned source run for an explicit rerun.
	RunID             string               `json:"-"` // Stable across PostgreSQL recovery.
}

type Metadata struct {
	User      *User     `json:"user,omitempty"`
	Timestamp time.Time `json:"timestamp"`
	Signature string    `json:"-"` // Set by the transport after verification.
}

// IdempotencyKey stays stable when a PostgreSQL run repeats an interrupted step.
func (e Event) IdempotencyKey() string {
	if e.RunID == "" {
		return ""
	}
	key := fmt.Sprintf("%s:%d", e.RunID, e.History.Len()+1)
	if e.Step > 0 {
		key += fmt.Sprintf(":%d", e.Step)
	}
	if e.ItemIndex > 0 {
		key += fmt.Sprintf(":%d", e.ItemIndex)
	}
	if e.ToolIndex > 0 {
		key += fmt.Sprintf(":tool:%d", e.ToolIndex)
	}
	return key
}

type User struct {
	ID    string `json:"id"`
	Name  string `json:"name,omitempty"`
	Email string `json:"email,omitempty"`
}

// DecodeEvent keeps the payload intact for the action's own schema.
func DecodeEvent(body []byte) (Event, error) {
	var event Event
	if err := json.Unmarshal(body, &event); err != nil {
		return Event{}, errors.New("invalid event JSON or metadata")
	}
	if event.CodexModel != "" {
		return Event{}, errors.New("codexModel is assigned by the server")
	}
	if event.WorkflowVersion != 0 {
		return Event{}, errors.New("workflowVersion is assigned by the server")
	}
	if event.Workflow != "" && event.hasPlan() {
		return Event{}, errors.New("cannot override a saved workflow")
	}
	if err := event.validatePlan(); err != nil {
		return Event{}, err
	}
	if !event.Trigger.valid() {
		return Event{}, errors.New("trigger must be webhook, message or schedule")
	}
	if len(event.Data) == 0 {
		event.Data = json.RawMessage("{}")
	} else if event.Data[0] != '{' {
		return Event{}, errors.New("data must be a JSON object")
	}
	if event.Metadata.Timestamp.IsZero() {
		event.Metadata.Timestamp = time.Now().UTC()
	}
	return event, nil
}

func (t Trigger) valid() bool {
	return t == TriggerWebhook || t == TriggerMessage || t == TriggerSchedule
}

func (event Event) hasPlan() bool {
	return event.Filter != nil || event.Action != "" || event.Actions != nil || event.Goal != "" || event.AllowedTools != nil || event.InputMappings != nil || event.AgentInstructions != nil ||
		event.AgentTools != nil || event.AgentOutputs != nil || event.ForEach != nil || event.Branches != nil || event.OnSuccess != "" || event.OnFailure != ""
}

func (event Event) validatePlan() error {
	if err := event.Filter.validate(); err != nil {
		return err
	}
	if event.Action == "llm" {
		if strings.TrimSpace(event.Goal) == "" {
			return errors.New("llm requires a goal")
		}
		if len(event.AllowedTools) == 0 {
			return errors.New("llm requires at least one allowed tool")
		}
	} else if event.AllowedTools != nil {
		return errors.New("allowedTools requires action llm")
	} else if event.Goal != "" {
		return errors.New("goal requires action llm")
	}
	if event.Actions != nil {
		if event.Action != "" {
			return errors.New("choose either action or actions")
		}
		if len(event.Actions) == 0 || len(event.Actions) > 32 {
			return errors.New("actions must contain 1 to 32 names")
		}
	}
	for step, instruction := range event.AgentInstructions {
		if !event.isAgent(step) || strings.TrimSpace(instruction) == "" || len(instruction) > 8000 || strings.ContainsRune(instruction, 0) {
			return errors.New("agent instructions must reference an agent step and contain 1 to 8000 bytes")
		}
	}
	if err := event.validateControls(); err != nil {
		return err
	}
	for step, inputs := range event.InputMappings {
		if step < 2 || step > len(event.Actions) {
			return fmt.Errorf("%w: destination step %d must be a later action in the chain", ErrInputMapping, step)
		}
		_, loop := event.ForEach[step]
		if err := inputs.ValidateFor(step, loop); err != nil {
			return err
		}
	}
	return nil
}

// Source attaches the completed iterations to a fresh copy of the original event.
func (e Event) Source(_ context.Context, history History) (Event, error) {
	e.History = history
	e.Previous = nil
	if last, ok := history.Get(history.Len()); ok {
		e.Previous = &last
	}
	return e.Clone(), nil
}

// Clone isolates the mutable payload and user information between stages.
func (e Event) Clone() Event {
	if e.Filter != nil {
		e.Filter = &EventFilter{Mode: e.Filter.Mode, Conditions: slices.Clone(e.Filter.Conditions)}
	}
	e.Data = bytes.Clone(e.Data)
	e.OriginalData = bytes.Clone(e.OriginalData)
	e.AllowedTools = append([]string(nil), e.AllowedTools...)
	e.Actions = append([]string(nil), e.Actions...)
	e.ForEach = maps.Clone(e.ForEach)
	e.Branches = maps.Clone(e.Branches)
	for n, b := range e.Branches {
		e.Branches[n] = b.Clone()
	}
	e.AgentTools = maps.Clone(e.AgentTools)
	for n, names := range e.AgentTools {
		e.AgentTools[n] = append([]string(nil), names...)
	}
	e.AgentOutputs = maps.Clone(e.AgentOutputs)
	for n, schema := range e.AgentOutputs {
		e.AgentOutputs[n] = maps.Clone(schema)
	}
	e.AgentInstructions = maps.Clone(e.AgentInstructions)
	e.InputMappings = maps.Clone(e.InputMappings)
	for step, inputs := range e.InputMappings {
		e.InputMappings[step] = maps.Clone(inputs)
	}
	if e.Metadata.User != nil {
		user := *e.Metadata.User
		e.Metadata.User = &user
	}
	if e.Previous != nil {
		previous := *e.Previous
		e.Previous = &previous
	}
	return e
}

// UsesModel is evaluated after sequence expansion.
func (e Event) UsesModel() bool {
	for _, name := range []string{"agent", "llm", "draftWorkflow"} {
		if e.Action == name || slices.Contains(e.Actions, name) {
			return true
		}
	}
	return false
}
