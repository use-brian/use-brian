package workflow

import (
	"encoding/json"
	"errors"
	"slices"
)

// Iteration records an attempt. Treat the action and feedback values as read-only.
type Iteration struct {
	Attempt     int        `json:"attempt"`
	Action      any        `json:"action"`
	Eval        Evaluation `json:"eval"`
	FailedStage string     `json:"failedStage,omitempty"`
}

// HandoffData returns the public result of an evaluated iteration. Composite
// actions can expose their final output while keeping internal steps in history.
func (it Iteration) HandoffData() any {
	if output, ok := it.Action.(interface{ HandoffData() any }); ok {
		return output.HandoffData()
	}
	return it.Action
}

// Previous is the most recent iteration supplied to a retry.
type Previous = Iteration

// History is an ordered, read-only view of the iterations in one run.
type History struct {
	entries []Iteration
}

func (h History) Len() int { return len(h.entries) }

// Get uses one-based attempt numbers. Current and future attempts are absent.
func (h History) Get(attempt int) (Iteration, bool) {
	if attempt < 1 || attempt > len(h.entries) {
		return Iteration{}, false
	}
	return h.entries[attempt-1], true
}

func (h History) All() []Iteration { return slices.Clone(h.entries) }

// RestoreHistory reconstructs completed, nonterminal attempts with the concrete
// action and feedback types expected by the workflow.
func RestoreHistory[A, F any](data []byte) (History, error) {
	var rows []struct {
		Attempt int
		Action  A
		Eval    struct {
			Passed   bool
			Feedback *F
		}
		FailedStage string
	}
	if err := json.Unmarshal(data, &rows); err != nil {
		return History{}, err
	}
	var h History
	for i, row := range rows {
		if row.Attempt != i+1 || row.Eval.Passed || row.FailedStage != "" {
			return History{}, errors.New("invalid or terminal workflow checkpoint")
		}
		entry := Iteration{Attempt: row.Attempt, Action: row.Action}
		if row.Eval.Feedback != nil {
			entry.Eval.Feedback = *row.Eval.Feedback
		}
		h.entries = append(h.entries, entry)
	}
	return h, nil
}
