package server

import (
	"context"
	"encoding/json"
	"log"
	"sync"
	"time"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

// An overdue timer fires once for its oldest outstanding occurrence, not
// once per missed minute. The event timestamp remains that scheduled instant.
func (d deployment) dispatchSchedule(ctx context.Context, store *postgres.Store, base map[string]actions.Workflow, catalog tools.Catalog, o postgres.Occurrence, now time.Time) error {
	if o.Schedule == nil || o.Trigger != workflow.TriggerSchedule || o.Due.After(now) {
		return postgres.ErrSchedule
	}
	next, err := o.Schedule.Next(now)
	if err != nil {
		return err
	}
	scoped, ws, err := store.ScheduleScope(ctx, o)
	if err != nil {
		return err
	}
	input := workflow.Event{Trigger: workflow.TriggerSchedule, Tag: o.Tag, Data: o.Schedule.Data, Metadata: workflow.Metadata{Timestamp: o.Due.UTC()}}
	if input.Data == nil {
		input.Data = json.RawMessage(`{}`)
	}
	if o.Owner != "" {
		input.Metadata.User = &workflow.User{ID: o.Owner}
	}
	event, err := o.Bind(input)
	if err != nil {
		return err
	}
	if !event.Matches() {
		_, err = scoped.AdvanceSchedule(ctx, o, next, event, 0, nil, false)
		return err
	}
	model, complete := d.completion(ws, "WORKFLOW_LLM_")
	ctx = runner.WithCodexModel(ctx, model)
	handlers, _, err := registry.ForWorkspace(scoped, ws, base, catalog, complete)
	if err != nil {
		return err
	}
	event, children, err := runner.ResolvePlan(ctx, scoped, event, handlers)
	if err != nil {
		return err
	}
	handler, err := runner.Lookup(event, handlers)
	if err != nil {
		return err
	}
	id, err := scoped.AdvanceSchedule(ctx, o, next, event, handler.MaxAttempts, children, true)
	if err != nil {
		return err
	}
	_, err = runner.RunPending(ctx, scoped, handlers, id)
	return err
}

func (d deployment) scheduleLoop(ctx context.Context, store *postgres.Store, base map[string]actions.Workflow, catalog tools.Catalog) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var running sync.WaitGroup
	defer running.Wait()
	slots := make(chan struct{}, 4)
	for ctx.Err() == nil {
		now := time.Now().UTC()
		due, err := store.DueSchedules(ctx, now)
		if err != nil && ctx.Err() == nil {
			log.Print("Unable to poll workflow schedules")
		}
		for _, o := range due {
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			running.Add(1)
			go func() {
				defer running.Done()
				defer func() { <-slots }()
				if err := d.dispatchSchedule(ctx, store, base, catalog, o, time.Now().UTC()); err != nil && ctx.Err() == nil {
					// Harmless if another worker won or the definition was edited.
					if err := store.DeferSchedule(ctx, o, time.Now().UTC()); err != nil {
						log.Print("Unable to defer blocked workflow schedule")
					}
				}
			}()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
