package runner

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/workflow"
)

var ErrLibraryUnavailable = errors.New("workflow and sequence storage requires PostgreSQL")

// A plan uses one revision of each sequence, including across Eval branches.
func SequenceLoader(ctx context.Context, store *postgres.Store, cache map[string]workflow.Sequence) func(string) (workflow.Sequence, error) {
	return func(name string) (workflow.Sequence, error) {
		if seq, ok := cache[name]; ok {
			return seq, nil
		}
		if store == nil {
			return workflow.Sequence{}, ErrLibraryUnavailable
		}
		saved, err := store.Sequence(ctx, name)
		if errors.Is(err, postgres.ErrSequenceMissing) {
			return workflow.Sequence{}, fmt.Errorf("unknown action sequence %q", name)
		}
		if err != nil {
			return workflow.Sequence{}, ErrLibraryUnavailable
		}
		cache[name] = saved.Sequence
		return saved.Sequence, nil
	}
}

// ResolvePlan validates both outcomes before any side effects. A shared target
// appears once, after every workflow that can invoke it.
func ResolvePlan(ctx context.Context, store *postgres.Store, root workflow.Event, handlers map[string]actions.Workflow) (workflow.Event, []postgres.FollowUp, error) {
	load := SequenceLoader(ctx, store, make(map[string]workflow.Sequence))
	var next []postgres.FollowUp
	active := make(map[string]bool)
	visited := make(map[string]bool)
	var visit func(workflow.Event) error
	visit = func(event workflow.Event) error {
		if len(visited) >= 16 {
			return errors.New("a plan may contain up to 16 workflows")
		}
		active[event.Workflow], visited[event.Workflow] = true, true
		expanded, err := event.ExpandSequences(load)
		if err != nil {
			return err
		}
		if expanded.UsesModel() {
			expanded.CodexModel = codexModel(ctx)
		}
		handler, err := Lookup(expanded, handlers)
		if err != nil {
			return err
		}
		for _, name := range []string{event.OnSuccess, event.OnFailure} {
			if name == "" {
				continue
			}
			if active[name] {
				return fmt.Errorf("workflow cycle at %q", name)
			}
			if visited[name] {
				continue
			}
			if store == nil {
				return ErrLibraryUnavailable
			}
			saved, err := store.Workflow(ctx, name)
			if errors.Is(err, postgres.ErrWorkflowMissing) {
				return fmt.Errorf("unknown workflow reference %q", name)
			}
			if err != nil {
				return ErrLibraryUnavailable
			}
			child, err := saved.Bind(workflow.Event{Trigger: event.Trigger})
			if err != nil {
				return err
			}
			if err := visit(child); err != nil {
				return err
			}
		}
		delete(active, event.Workflow)
		if event.Workflow == root.Workflow {
			root = expanded
		} else {
			next = append(next, postgres.FollowUp{Event: expanded, MaxAttempts: handler.MaxAttempts})
		}
		return nil
	}
	if err := visit(root); err != nil {
		return workflow.Event{}, nil, err
	}
	slices.Reverse(next)
	return root, next, nil
}
