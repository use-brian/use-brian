package workflow

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

var ErrInputMapping = errors.New("invalid action input mapping")

// FieldRef selects either a literal field or a nested value in a step output.
type FieldRef struct {
	Item  bool   `json:"item,omitempty"` // Current ForEach element.
	Step  int    `json:"step,omitempty"` // One-based, even when action names repeat.
	Field string `json:"field,omitempty"`
	Path  string `json:"path,omitempty"` // Nonempty JSON Pointer, e.g. /contacts/0/email.
}

func validPointer(path string) bool {
	if !strings.HasPrefix(path, "/") {
		return false
	}
	for i := 0; i < len(path); i++ {
		if path[i] == '~' && (i+1 == len(path) || (path[i+1] != '0' && path[i+1] != '1')) {
			return false
		}
	}
	return true
}

// Select reads a decoded step result. A present JSON null is a valid value.
func (ref FieldRef) Select(output any) (any, error) {
	if ref.Path == "" {
		fields, _ := output.(map[string]any)
		value, ok := fields[ref.Field]
		if !ok {
			return nil, fmt.Errorf("%w: step %d has no output field %q", ErrInputMapping, ref.Step, ref.Field)
		}
		return value, nil
	}

	// Decode ~1 before ~0 so that ~01 denotes a literal ~1.
	for part := range strings.SplitSeq(strings.TrimPrefix(ref.Path, "/"), "/") {
		key := strings.ReplaceAll(strings.ReplaceAll(part, "~1", "/"), "~0", "~")
		switch current := output.(type) {
		case map[string]any:
			var ok bool
			output, ok = current[key]
			if !ok {
				return nil, fmt.Errorf("%w: step %d has no output at %q", ErrInputMapping, ref.Step, ref.Path)
			}
		case []any:
			index, err := strconv.Atoi(key)
			if err != nil || index < 0 || strconv.Itoa(index) != key || index >= len(current) {
				return nil, fmt.Errorf("%w: invalid array index %q in step %d path %q", ErrInputMapping, key, ref.Step, ref.Path)
			}
			output = current[index]
		default:
			return nil, fmt.Errorf("%w: cannot traverse step %d output at %q", ErrInputMapping, ref.Step, ref.Path)
		}
	}
	return output, nil
}

// InputMap maps each destination input name to an earlier step's output.
type InputMap map[string]FieldRef

func (m InputMap) Validate(destination int) error {
	return m.ValidateFor(destination, false)
}

func (m InputMap) ValidateFor(destination int, loop bool) error {
	if len(m) == 0 {
		return fmt.Errorf("%w: step %d requires at least one field", ErrInputMapping, destination)
	}
	for name, ref := range m {
		if strings.TrimSpace(name) == "" {
			return fmt.Errorf("%w: step %d requires nonempty input names", ErrInputMapping, destination)
		}
		if (ref.Path == "" && strings.TrimSpace(ref.Field) == "") || (ref.Path != "" && ref.Field != "") {
			return fmt.Errorf("%w: step %d requires exactly one field or path per input", ErrInputMapping, destination)
		}
		if ref.Path != "" && !validPointer(ref.Path) {
			return fmt.Errorf("%w: step %d requires a JSON Pointer starting with / and valid ~0 or ~1 escapes", ErrInputMapping, destination)
		}
		if ref.Item {
			if !loop || ref.Step != 0 {
				return fmt.Errorf("%w: item requires a forEach step and no source step number", ErrInputMapping)
			}
			continue
		}
		if ref.Step < 1 || ref.Step >= destination {
			return fmt.Errorf("%w: step %d must reference an earlier step", ErrInputMapping, destination)
		}
	}
	return nil
}
