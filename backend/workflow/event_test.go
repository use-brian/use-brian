package workflow

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestEventRetry(t *testing.T) {
	const data = `{"order":{"id":9007199254740993,"items":["book"]}}`
	event, err := DecodeEvent([]byte(`{"trigger":"message","data":` + data +
		`,"metadata":{"user":{"id":"u1","name":"Sam","email":"sam@example.org"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	if event.Metadata.Timestamp.IsZero() || event.Metadata.Timestamp.Location() != time.UTC {
		t.Fatal("expected a generated UTC timestamp")
	}
	event.Metadata.Signature = "verified"
	wantUser := User{ID: "u1", Name: "Sam", Email: "sam@example.org"}
	type feedback struct{ Increment int }
	calls := 0
	checkInput := func(input Event) {
		t.Helper()
		if input.Trigger != TriggerMessage || string(input.Data) != data ||
			input.Metadata.User == nil || *input.Metadata.User != wantUser ||
			input.Metadata.Timestamp != event.Metadata.Timestamp || input.Metadata.Signature != "verified" {
			t.Fatalf("unexpected event on attempt %d: %+v", calls, input)
		}
		if input.History.Len() != calls-1 {
			t.Fatalf("attempt %d got %d entries", calls, input.History.Len())
		}
		for n := 1; n < calls; n++ {
			entry, ok := input.History.Get(n)
			if !ok || entry.Attempt != n || entry.Action != n*(n+1)/2 || entry.Eval.Passed ||
				entry.Eval.Feedback != (feedback{Increment: n + 1}) {
				t.Fatalf("attempt %d missing result %d: %+v", calls, n, entry)
			}
		}
		if _, ok := input.History.Get(calls); ok {
			t.Fatal("current iteration included in history")
		}
		if calls == 1 {
			if input.Previous != nil {
				t.Fatal("first attempt inherited retry state")
			}
			return
		}
		prev := input.Previous
		if prev == nil || prev.Attempt != calls-1 || prev.Action != (calls-1)*calls/2 ||
			prev.Eval.Passed || prev.Eval.Feedback != (feedback{Increment: calls}) {
			t.Fatalf("attempt %d received wrong results: %+v", calls, prev)
		}
	}
	engine := Engine[Event, int]{
		MaxAttempts: 3,
		Event:       event.Source,
		Action: func(_ context.Context, input Event) (int, error) {
			calls++
			checkInput(input)
			input.Data[0] = '!'
			input.Metadata.User.Name = "changed"
			if input.Previous == nil {
				return 1, nil
			}
			value := input.Previous.Action.(int) + input.Previous.Eval.Feedback.(feedback).Increment
			input.Previous.Action = -1
			input.History.All()[0].Action = -1
			return value, nil
		},
		Eval: func(_ context.Context, input Event, result int) (Evaluation, error) {
			checkInput(input)
			input.Data[0] = '?'
			input.Metadata.User.ID = "changed"
			return Evaluation{Passed: result >= 6, Feedback: feedback{Increment: calls + 1}}, nil
		},
	}
	for range 2 {
		calls = 0
		if result, err := engine.RunResult(t.Context()); err != nil || result != 6 || calls != 3 {
			t.Fatalf("result %d after %d calls, error %v", result, calls, err)
		}
	}
}

func TestDecodeEventDefaults(t *testing.T) {
	event, err := DecodeEvent([]byte(`{"trigger":"schedule","previous":{"action":"fake"},"history":[{"attempt":1}],"metadata":{"signature":"unverified"}}`))
	if err != nil {
		t.Fatal(err)
	}
	if string(event.Data) != "{}" || event.Metadata.User != nil || event.Metadata.Signature != "" || event.Previous != nil || event.History.Len() != 0 {
		t.Fatalf("unexpected defaults: %+v", event)
	}
	original, err := json.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	event.Previous = &Previous{Attempt: 1, Action: "private", Eval: Evaluation{Feedback: "internal"}}
	event.History = History{entries: []Iteration{*event.Previous}}
	if body, err := json.Marshal(event); err != nil || string(body) != string(original) {
		t.Fatalf("retry state changed event JSON: %s, %v", body, err)
	}
}
