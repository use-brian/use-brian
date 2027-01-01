package actions

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"

	"use-brian-v2/backend/workflow"
)

func TestConcurrentCounter(t *testing.T) {
	count := NewCounter()
	event := workflow.Event{Trigger: workflow.TriggerMessage}
	const requests = 64
	var group sync.WaitGroup
	for range requests {
		group.Go(func() {
			if _, err := count.Run(t.Context(), event); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	result, err := count.Run(t.Context(), event)
	if err != nil || result != (CountResult{Count: requests + 1}) {
		t.Fatalf("unexpected final count: %v, %v", result, err)
	}
}

func TestCanceledNotification(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	notify := NewNotifier("https://receiver.example/events", nil)
	if _, err := notify.Run(ctx, workflow.Event{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want context.Canceled", err)
	}
}

func TestEvalUsesEventAndResult(t *testing.T) {
	event, err := workflow.DecodeEvent([]byte(`{
		"trigger":"message",
		"data":{"owner":"u1","target":2},
		"metadata":{"user":{"id":"u1"}}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		user      string
		wantCount uint64
		wantErr   error
	}{
		{"u1", 2, nil},
		{"u2", 3, workflow.ErrAttemptsExceeded},
	} {
		t.Run(tc.user, func(t *testing.T) {
			event.Metadata.User.ID = tc.user
			w := Workflow{
				MaxAttempts: 3,
				Action:      NewCounter(),
				Eval: func(_ context.Context, input workflow.Event, result Result) (workflow.Evaluation, error) {
					var data struct {
						Owner  string
						Target uint64
					}
					if err := json.Unmarshal(input.Data, &data); err != nil {
						return workflow.Evaluation{}, err
					}
					passed := input.Metadata.User.ID == data.Owner && result.(CountResult).Count >= data.Target
					return workflow.Evaluation{Passed: passed}, nil
				},
			}
			result, err := w.Run(t.Context(), event)
			if !errors.Is(err, tc.wantErr) || result != (CountResult{Count: tc.wantCount}) {
				t.Fatalf("got %v, %v, want count %d, %v", result, err, tc.wantCount, tc.wantErr)
			}
		})
	}
}
