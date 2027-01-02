package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"use-brian-v2/backend/workflow"
)

var (
	ErrWorkflowMissing  = errors.New("workflow not found")
	ErrWorkflowConflict = errors.New("workflow already exists or version is stale")
)

type SavedWorkflow struct {
	workflow.Definition
	Version        int64      `json:"version"`
	Tag            string     `json:"tag"`
	NextRunAt      *time.Time `json:"nextRunAt,omitempty"`
	ScheduleStatus string     `json:"scheduleStatus,omitempty"`
}

// Bind pins this version to the run's event alongside its resolved plan.
func (s SavedWorkflow) Bind(event workflow.Event) (workflow.Event, error) {
	bound, err := s.Definition.Bind(event)
	if err != nil {
		return workflow.Event{}, err
	}
	bound.WorkflowVersion = s.Version
	return bound, nil
}

type WorkflowSummary struct {
	Builtin        bool       `json:"builtin,omitempty" db:"-"`
	Tag            string     `json:"tag"`
	Name           string     `json:"name"`
	Version        int64      `json:"version"`
	NextRunAt      *time.Time `json:"nextRunAt,omitempty" db:"-"`
	ScheduleStatus string     `json:"scheduleStatus,omitempty" db:"-"`
}

func (s *Store) Workflows(ctx context.Context) ([]WorkflowSummary, error) {
	rows, err := s.pool.Query(ctx, "SELECT tag, name, version, next_run_at, schedule_status FROM workflow_definitions WHERE workspace_id=$1 AND tag=ANY($2) ORDER BY name", s.workspace, s.tags)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (WorkflowSummary, error) {
		var w WorkflowSummary
		err := row.Scan(&w.Tag, &w.Name, &w.Version, &w.NextRunAt, &w.ScheduleStatus)
		return w, err
	})
}

func (s *Store) Workflow(ctx context.Context, name string) (SavedWorkflow, error) {
	var saved SavedWorkflow
	err := s.pool.QueryRow(ctx,
		"SELECT definition, version, tag, next_run_at, schedule_status FROM workflow_definitions WHERE name=$1 AND workspace_id=$2 AND tag=ANY($3)", name, s.workspace, s.tags).
		Scan(&saved.Definition, &saved.Version, &saved.Tag, &saved.NextRunAt, &saved.ScheduleStatus)
	if errors.Is(err, pgx.ErrNoRows) {
		return SavedWorkflow{}, ErrWorkflowMissing
	}
	return saved, err
}

// SaveWorkflow treats version zero as a create request. Updates atomically
// check the current version so concurrent edits cannot replace each other.
func (s *Store) SaveWorkflow(ctx context.Context, saved SavedWorkflow) (SavedWorkflow, error) {
	if saved.Name == workflow.BuilderName {
		return SavedWorkflow{}, ErrAccess
	}
	if _, err := saved.Bind(workflow.Event{}); err != nil {
		return SavedWorkflow{}, err
	}
	if saved.Version == 0 || saved.Tag != "" {
		tag, err := chooseTag(s.tags, saved.Tag)
		if err != nil {
			return saved, err
		}
		saved.Tag = tag
	}
	saved.NextRunAt, saved.ScheduleStatus = nil, ""
	owner := ""
	if saved.Trigger == workflow.TriggerSchedule {
		if saved.Schedule == nil {
			return SavedWorkflow{}, ErrSchedule
		}
		next, err := saved.Schedule.Next(time.Now())
		if err != nil || next == nil && !saved.Schedule.Paused {
			return SavedWorkflow{}, ErrSchedule
		}
		owner, saved.NextRunAt, saved.ScheduleStatus = s.member, next, "active"
		if saved.Schedule.Paused {
			saved.ScheduleStatus = "paused"
		}
	}
	var row pgx.Row
	if saved.Version == 0 {
		row = s.pool.QueryRow(ctx, `
			INSERT INTO workflow_definitions (name,definition,workspace_id,tag,schedule_owner,next_run_at,schedule_status)
			VALUES ($1,$2,$3,$4,NULLIF($5,''),$6,$7)
			ON CONFLICT (workspace_id, name) DO NOTHING RETURNING version,tag`, saved.Name, saved.Definition, s.workspace, saved.Tag, owner, saved.NextRunAt, saved.ScheduleStatus)
	} else {
		row = s.pool.QueryRow(ctx, `
			UPDATE workflow_definitions SET definition=$2, version=version+1, schedule_owner=NULLIF($7,''),
			 next_run_at=$8, schedule_status=$9, schedule_retry_at=NULL
			WHERE name=$1 AND version=$3 AND workspace_id=$4 AND tag=ANY($5) AND ($6='' OR tag=$6) RETURNING version,tag`, saved.Name, saved.Definition, saved.Version, s.workspace, s.tags, saved.Tag, owner, saved.NextRunAt, saved.ScheduleStatus)
	}
	err := row.Scan(&saved.Version, &saved.Tag)
	if errors.Is(err, pgx.ErrNoRows) {
		return SavedWorkflow{}, ErrWorkflowConflict
	}
	return saved, err
}
