package runner

import (
	"context"
	"errors"
	"log"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/workflow"
)

func RecoverPending(ctx context.Context, store *postgres.Store, handlers map[string]actions.Workflow) error {
	ids, err := store.Pending(ctx)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := RunPending(ctx, store, handlers, id); err != nil {
			return err
		}
	}
	return nil
}

type RunStatus struct {
	RunID    string `json:"runId"`
	Workflow string `json:"workflow,omitempty"`
	Version  int64  `json:"workflowVersion,omitempty"`
	Status   string `json:"status"`
	Result   any    `json:"result,omitempty"`
}

// A completed parent releases its connection before we claim its child. HTTP
// requests and startup recovery use the same advisory locking and checkpoints.
func RunPending(ctx context.Context, store *postgres.Store, handlers map[string]actions.Workflow, id string) ([]RunStatus, error) {
	var results []RunStatus
	for id != "" {
		run, err := store.Claim(ctx, id)
		if run == nil {
			return append(results, RunStatus{RunID: id, Status: "unavailable"}), err
		}
		item := RunStatus{RunID: id, Workflow: run.Event.Workflow, Version: run.Event.WorkflowVersion}
		handler, err := Lookup(run.Event, handlers)
		switch {
		case err != nil:
			run.Close()
			log.Printf("Run %s remains pending: %v", id, err)
		case run.Event.UsesModel() && run.Event.CodexModel != codexModel(ctx):
			run.Close()
			log.Printf("Run %s remains pending until its original model route is restored", id)
		case run.MaxAttempts == 0 && !IsDemo(run.Event):
			run.Close()
			// Pre-checkpoint versions may already have committed a side effect.
			log.Printf("Legacy run %s requires review before repeating its action", id)
		default:
			_, history, err := Execute(ctx, run.Event, handler, run)
			if err != nil && !errors.Is(err, workflow.ErrAttemptsExceeded) {
				log.Printf("Run %s did not succeed", id)
			} else if last, found := history.Get(history.Len()); found {
				item.Result = last.HandoffData()
			}
		}
		item.Status = run.Status
		results = append(results, item)
		id = run.NextID
	}
	return results, nil
}

type codexModelKey struct{}

func codexModel(ctx context.Context) string {
	model, _ := ctx.Value(codexModelKey{}).(string)
	return model
}

func WithCodexModel(ctx context.Context, model string) context.Context {
	return context.WithValue(ctx, codexModelKey{}, model)
}
