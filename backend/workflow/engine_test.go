package workflow

import (
	"context"
	"errors"
	"slices"
	"testing"
)

func TestRun(t *testing.T) {
	failure := errors.New("component failed")
	for _, tc := range []struct {
		name      string
		passAt    int
		failStage string
		wantErr   error
		wantSteps []string
	}{
		{"first attempt", 1, "", nil, []string{"event", "action", "eval"}},
		{"retry from event", 2, "", nil, []string{"event", "action", "eval", "event", "action", "eval"}},
		{"limit reached", 3, "", ErrAttemptsExceeded, []string{"event", "action", "eval", "event", "action", "eval"}},
		{"event error", 1, "event", failure, []string{"event"}},
		{"action error", 1, "action", failure, []string{"event", "action"}},
		{"eval error", 1, "eval", failure, []string{"event", "action", "eval"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var steps []string
			record := func(stage string) error {
				steps = append(steps, stage)
				if stage == tc.failStage {
					return failure
				}
				return nil
			}
			count := 0
			engine := Engine[int, int]{
				MaxAttempts: 2,
				Event: func(_ context.Context, history History) (int, error) {
					if history.Len() != count {
						t.Fatalf("history length %d, want %d", history.Len(), count)
					}
					count++
					return count, record("event")
				},
				Action: func(_ context.Context, n int) (int, error) {
					return 2 * n, record("action")
				},
				Eval: func(_ context.Context, input, result int) (Evaluation, error) {
					if input != count || result != 2*input {
						t.Fatalf("attempt %d: got input %d and result %d", count, input, result)
					}
					return Evaluation{Passed: input == tc.passAt, Feedback: input + 1}, record("eval")
				},
			}
			_, history, err := engine.RunWithHistory(t.Context())
			if !errors.Is(err, tc.wantErr) {
				t.Errorf("Run() error = %v, want %v", err, tc.wantErr)
			}
			last, ok := history.Get(count)
			if !ok || last.FailedStage != tc.failStage || (tc.failStage == "" && last.Eval.Passed != (err == nil)) {
				t.Errorf("unexpected terminal iteration: %+v", last)
			}
			if !slices.Equal(steps, tc.wantSteps) {
				t.Errorf("steps = %v, want %v", steps, tc.wantSteps)
			}
		})
	}
}

func TestCancellationBeforeAction(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	engine := Engine[int, int]{
		MaxAttempts: 2,
		Event: func(context.Context, History) (int, error) {
			cancel()
			return 1, nil
		},
		Action: func(context.Context, int) (int, error) {
			t.Fatal("action ran after cancellation")
			return 0, nil
		},
		Eval: func(context.Context, int, int) (Evaluation, error) { return Evaluation{Passed: true}, nil },
	}
	if err := engine.Run(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() error = %v, want context.Canceled", err)
	}
}

func TestRunFromCheckpoint(t *testing.T) {
	initial, err := RestoreHistory[int, int]([]byte(`[{"attempt":1,"action":4,"eval":{"passed":false,"feedback":2}}]`))
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	engine := Engine[int, int]{
		MaxAttempts: 3,
		Event: func(_ context.Context, history History) (int, error) {
			last, ok := history.Get(history.Len())
			if !ok {
				t.Fatal("lost restored history")
			}
			return last.Action.(int) + last.Eval.Feedback.(int), nil
		},
		Action: func(_ context.Context, input int) (int, error) {
			calls++
			return input, nil
		},
		Eval: func(context.Context, int, int) (Evaluation, error) {
			return Evaluation{Feedback: 2}, nil
		},
	}

	saveErr := errors.New("database unavailable")
	progress := Progress{History: initial, Save: func(context.Context, Iteration, bool) error { return saveErr }}
	_, history, err := engine.RunFrom(t.Context(), progress)
	if !errors.Is(err, saveErr) || history.Len() != 1 || calls != 1 {
		t.Fatalf("failed save: history=%d calls=%d err=%v", history.Len(), calls, err)
	}
	calls = 0
	var commits []int
	progress.Save = func(_ context.Context, entry Iteration, terminal bool) error {
		if terminal != (entry.Attempt == 3) {
			t.Fatalf("unexpected terminal flag on attempt %d", entry.Attempt)
		}
		commits = append(commits, entry.Attempt)
		return nil
	}
	result, history, err := engine.RunFrom(t.Context(), progress)
	if !errors.Is(err, ErrAttemptsExceeded) || history.Len() != 3 || calls != 2 ||
		result != 8 || !slices.Equal(commits, []int{2, 3}) {
		t.Fatalf("resumed result=%d history=%d calls=%d saves=%v err=%v", result, history.Len(), calls, commits, err)
	}
}
