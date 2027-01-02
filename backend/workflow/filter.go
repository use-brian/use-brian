package workflow

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strconv"
	"strings"
)

// A field selects a literal key from data. A path is a JSON Pointer into the
// public event envelope; signatures, credentials and internal run state are not exposed.
type EventFilter struct {
	Mode       string      `json:"mode"`
	Conditions []Condition `json:"conditions"`
}
type Condition struct {
	Field    string `json:"field,omitempty"`
	Path     string `json:"path,omitempty"`
	Operator string `json:"operator"`
	Value    string `json:"value,omitempty"`
}

func (f *EventFilter) validate() error {
	if f == nil {
		return nil
	}
	if f.Mode != "all" && f.Mode != "any" || len(f.Conditions) < 1 || len(f.Conditions) > 32 {
		return errors.New("filter requires all or any and 1 to 32 conditions")
	}
	for _, c := range f.Conditions {
		if (c.Field == "") == (c.Path == "") || len(c.Field)+len(c.Path) > 512 || len(c.Value) > 4096 || c.Field != "" && strings.TrimSpace(c.Field) == "" {
			return errors.New("specify one filter field or path")
		}
		if c.Path != "" && (!validPointer(c.Path) || !slices.Contains([]string{"data", "metadata", "trigger"}, strings.Split(c.Path, "/")[1])) {
			return errors.New("filter paths must start with /data, /metadata or /trigger")
		}
		switch c.Operator {
		case "exists", "missing", "empty", "notEmpty":
			if c.Value != "" {
				return errors.New("unexpected filter value")
			}
		case "equals", "notEquals":
		case "contains", "startsWith", "endsWith":
			if c.Value == "" {
				return errors.New("filter text must not be empty")
			}
		case "lessThan", "greaterThan", "atLeast", "atMost":
			if !validNumber(c.Value) {
				return errors.New("numeric filter requires a JSON number")
			}
		default:
			return errors.New("unknown filter operator")
		}
	}
	return nil
}

func validNumber(text string) bool {
	if !json.Valid([]byte(text)) {
		return false
	}
	_, err := strconv.ParseFloat(text, 64)
	return err == nil
}

func (e Event) Matches() bool {
	f := e.Filter
	if f == nil {
		return true
	}
	var data map[string]any
	dec := json.NewDecoder(bytes.NewReader(e.Data))
	dec.UseNumber()
	if dec.Decode(&data) != nil {
		return false
	}
	meta := map[string]any{"timestamp": e.Metadata.Timestamp.UTC().Format("2006-01-02T15:04:05.999999999Z07:00")}
	if u := e.Metadata.User; u != nil {
		user := map[string]any{"id": u.ID}
		if u.Name != "" {
			user["name"] = u.Name
		}
		if u.Email != "" {
			user["email"] = u.Email
		}
		meta["user"] = user
	}
	envelope := map[string]any{"data": data, "metadata": meta, "trigger": string(e.Trigger)}
	for _, c := range f.Conditions {
		v, ok := data[c.Field]
		if c.Path != "" {
			var err error
			v, err = (FieldRef{Path: c.Path}).Select(envelope)
			ok = err == nil
		}
		matched := c.match(v, ok)
		if f.Mode == "any" && matched {
			return true
		}
		if f.Mode == "all" && !matched {
			return false
		}
	}
	return f.Mode == "all" && len(f.Conditions) > 0
}

func (c Condition) match(v any, exists bool) bool {
	if c.Operator == "missing" {
		return !exists
	}
	if !exists {
		return false
	}
	switch c.Operator {
	case "exists":
		return true
	case "empty", "notEmpty":
		return emptyValue(v) == (c.Operator == "empty")
	case "equals", "notEquals":
		switch v.(type) {
		case string, json.Number, bool:
			return (fmt.Sprint(v) == c.Value) == (c.Operator == "equals")
		}
	case "contains":
		switch x := v.(type) {
		case string:
			return strings.Contains(x, c.Value)
		case []any:
			return slices.Contains(x, any(c.Value))
		}
	case "startsWith":
		x, ok := v.(string)
		return ok && strings.HasPrefix(x, c.Value)
	case "endsWith":
		x, ok := v.(string)
		return ok && strings.HasSuffix(x, c.Value)
	case "lessThan", "greaterThan", "atLeast", "atMost":
		n, ok := v.(json.Number)
		if !ok || !validNumber(string(n)) || !validNumber(c.Value) {
			return false
		}
		a, okA := new(big.Rat).SetString(n.String())
		b, okB := new(big.Rat).SetString(c.Value)
		if !okA || !okB {
			return false
		}
		cmp := a.Cmp(b)
		switch c.Operator {
		case "lessThan":
			return cmp < 0
		case "greaterThan":
			return cmp > 0
		case "atLeast":
			return cmp >= 0
		case "atMost":
			return cmp <= 0
		}
	}
	return false
}
