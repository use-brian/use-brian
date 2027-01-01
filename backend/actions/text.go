package actions

import (
	"context"
	"encoding/json"
	"errors"

	"use-brian-v2/backend/workflow"
)

var ErrText = errors.New("action requires a string in data.text")

// Object preserves the JSON representation of untouched fields, including large integers.
type Object map[string]json.RawMessage

func (o Object) Successful() bool { return o != nil }

func TransformText(transform func(string) string) Action {
	return func(_ context.Context, event workflow.Event) (Result, error) {
		var data Object
		var text *string
		if json.Unmarshal(event.Data, &data) != nil || json.Unmarshal(data["text"], &text) != nil || text == nil {
			return nil, ErrText
		}
		encoded, err := json.Marshal(transform(*text))
		if err != nil {
			return nil, err
		}
		data["text"] = encoded
		return data, nil
	}
}
