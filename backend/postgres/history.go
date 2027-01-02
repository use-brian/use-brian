package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"use-brian-v2/backend/workflow"
)

type RunSummary struct {
	RerunOf    string     `json:"rerunOf,omitempty"`
	ID         string     `json:"id"`
	Workflow   string     `json:"workflow,omitempty"`
	Version    int64      `json:"workflowVersion,omitempty"`
	Trigger    string     `json:"trigger"`
	Tag        string     `json:"tag"`
	Status     string     `json:"status"`
	Attempts   int        `json:"attempts"`
	StartedAt  time.Time  `json:"startedAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
}

type RunPage struct {
	Runs       []RunSummary `json:"runs"`
	NextOffset *int         `json:"nextOffset,omitempty"`
}

// Query the run's audience directly. A shared definition can have private runs.
const visibleRuns = ` FROM workflow_runs WHERE workspace_id=$1 AND tag=ANY($2) `
const summaryColumns = `COALESCE(rerun_of::text,''),id::text,COALESCE(event->>'workflow',''),COALESCE((event->>'workflowVersion')::bigint,0),
 event->>'trigger',tag,status,jsonb_array_length(history),started_at,finished_at`

func (s *Store) Runs(ctx context.Context, name string, offset int) (RunPage, error) {
	const size = 25
	rows, err := s.pool.Query(ctx, "SELECT "+summaryColumns+visibleRuns+
		` AND ($3='' OR event->>'workflow'=$3) ORDER BY started_at DESC,id DESC LIMIT $4 OFFSET $5`,
		s.workspace, s.tags, name, size+1, offset)
	if err != nil {
		return RunPage{}, err
	}
	runs, err := pgx.CollectRows(rows, pgx.RowToStructByPos[RunSummary])
	page := RunPage{Runs: runs}
	if len(runs) > size {
		next := offset + size
		page.NextOffset = &next
		page.Runs = runs[:size]
	}
	return page, err
}

type RunSnapshot struct {
	RunSummary
	Event   workflow.Event
	History json.RawMessage
}

// Read a consistent checkpoint without claiming a run or fetching transport credentials.
func (s *Store) RunSnapshot(ctx context.Context, id string) (RunSnapshot, error) {
	var key pgtype.UUID
	if err := key.Scan(id); err != nil {
		return RunSnapshot{}, ErrMissing
	}
	var r RunSnapshot
	err := s.pool.QueryRow(ctx, "SELECT "+summaryColumns+",event,history"+visibleRuns+"AND id=$3", s.workspace, s.tags, key).
		Scan(&r.RerunOf, &r.ID, &r.Workflow, &r.Version, &r.Trigger, &r.Tag, &r.Status, &r.Attempts, &r.StartedAt, &r.FinishedAt, &r.Event, &r.History)
	if errors.Is(err, pgx.ErrNoRows) {
		return RunSnapshot{}, ErrMissing
	}
	return r, err
}

// RerunInput reads the frozen event without loading large step outputs,
// pending signatures, or a previous execution's retry state.
func (s *Store) RerunInput(ctx context.Context, id string) (workflow.Event, error) {
	var key pgtype.UUID
	if err := key.Scan(id); err != nil {
		return workflow.Event{}, ErrMissing
	}
	var event workflow.Event
	var tag, source string
	err := s.pool.QueryRow(ctx, "SELECT event,tag,id::text"+visibleRuns+"AND id=$3", s.workspace, s.tags, key).Scan(&event, &tag, &source)
	if errors.Is(err, pgx.ErrNoRows) {
		return workflow.Event{}, ErrMissing
	}
	if err != nil {
		return workflow.Event{}, err
	}
	if event.Workflow != "" {
		// The named workflow will be bound again under the caller's permissions.
		event = workflow.Event{Workflow: event.Workflow, Trigger: event.Trigger, Data: event.Data, Metadata: event.Metadata}
	}
	event.Tag, event.RerunOf = tag, source
	return event, nil
}
