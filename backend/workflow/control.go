package workflow

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// OutputSchema declares the required top-level fields of a structured Agent result.
type OutputSchema map[string]string

const MaxItems = 100

// Branch selects later action positions. Unlisted steps run on either path.
type Branch struct {
	Field    string `json:"field,omitempty"`
	Path     string `json:"path,omitempty"`
	Operator string `json:"operator"`
	Value    string `json:"value,omitempty"`
	Then     []int  `json:"then,omitempty"`
	Else     []int  `json:"else,omitempty"`
}

func (b Branch) Clone() Branch {
	b.Then, b.Else = slices.Clone(b.Then), slices.Clone(b.Else)
	return b
}

func (e Event) isAgent(n int) bool {
	return n == 1 && e.Action == "agent" || n > 0 && n <= len(e.Actions) && e.Actions[n-1] == "agent"
}

func (e Event) validateControls() error {
	for n := range e.AgentTools {
		if !e.isAgent(n) {
			return errors.New("agentTools must reference an Agent step")
		}
	}
	for n, schema := range e.AgentOutputs {
		if !e.isAgent(n) || len(schema) == 0 || len(schema) > 32 {
			return errors.New("agentOutputs requires an Agent step and 1 to 32 fields")
		}
		for name, kind := range schema {
			if !workflowName.MatchString(name) || !slices.Contains([]string{"string", "number", "boolean", "array", "object"}, kind) {
				return fmt.Errorf("invalid Agent output field or type at step %d", n)
			}
		}
	}
	for n, source := range e.ForEach {
		if n < 2 || n > len(e.Actions) || strings.HasPrefix(e.Actions[n-1], "@") {
			return errors.New("forEach requires an individual action after a source step")
		}
		if err := (InputMap{"items": source}).Validate(n); err != nil {
			return err
		}
		if schema := e.AgentOutputs[source.Step]; schema != nil && source.Field != "" && schema[source.Field] != "array" {
			return errors.New("forEach requires an array output")
		}
	}
	for n, b := range e.Branches {
		if n < 1 || n >= len(e.Actions) || len(b.Then)+len(b.Else) == 0 {
			return errors.New("a branch must select later steps")
		}
		if err := (InputMap{"condition": {Step: n, Field: b.Field, Path: b.Path}}).Validate(n + 1); err != nil {
			return err
		}
		switch b.Operator {
		case "equals", "notEquals", "notEmpty", "empty":
		case "greaterThan", "lessThan":
			if !json.Valid([]byte(b.Value)) {
				return errors.New("branch comparison requires a number")
			}
			if _, err := strconv.ParseFloat(b.Value, 64); err != nil {
				return errors.New("branch comparison requires a number")
			}
		default:
			return errors.New("unknown branch operator")
		}
		seen := map[int]bool{}
		for _, target := range slices.Concat(b.Then, b.Else) {
			if target <= n || target > len(e.Actions) || seen[target] {
				return errors.New("branch targets must be distinct later steps")
			}
			seen[target] = true
		}
	}
	return nil
}

func emptyValue(value any) bool {
	switch v := value.(type) {
	case string:
		return strings.TrimSpace(v) == ""
	case []any:
		return len(v) == 0
	case map[string]any:
		return len(v) == 0
	}
	return value == nil
}

func (b Branch) Match(data json.RawMessage) (bool, error) {
	var output any
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&output); err != nil {
		return false, err
	}
	value, err := (FieldRef{Field: b.Field, Path: b.Path}).Select(output)
	if err != nil {
		return false, err
	}
	switch b.Operator {
	case "notEmpty", "empty":
		return emptyValue(value) == (b.Operator == "empty"), nil
	case "equals", "notEquals":
		switch value.(type) {
		case string, json.Number, bool:
			return (fmt.Sprint(value) == b.Value) == (b.Operator == "equals"), nil
		}
	case "greaterThan", "lessThan":
		if x, ok := value.(json.Number); ok {
			left, err := x.Float64()
			right, parseErr := strconv.ParseFloat(b.Value, 64)
			if err == nil && parseErr == nil {
				if b.Operator == "greaterThan" {
					return left > right, nil
				}
				return left < right, nil
			}
		}
	}
	return false, fmt.Errorf("%w: incompatible branch value", ErrInputMapping)
}
