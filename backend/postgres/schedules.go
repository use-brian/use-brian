package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"use-brian-v2/backend/workflow"
)

var ErrSchedule = errors.New("schedule requires settings and a future occurrence or an explicit pause")

// Occurrence is an optimistic claim token. Never construct it from HTTP input.
type Occurrence struct {
	SavedWorkflow
	WorkspaceID, Owner string
	Due                time.Time
}

func (s *Store) DueSchedules(ctx context.Context, now time.Time) ([]Occurrence, error) {
	rows, err := s.pool.Query(ctx, `SELECT workspace_id,coalesce(schedule_owner,''),next_run_at,definition,version,tag
 FROM workflow_definitions WHERE next_run_at<=$1 AND (schedule_retry_at IS NULL OR schedule_retry_at<=$1)
 ORDER BY next_run_at,workspace_id,name LIMIT 32`, now)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Occurrence, error) {
		var o Occurrence
		err := row.Scan(&o.WorkspaceID, &o.Owner, &o.Due, &o.Definition, &o.Version, &o.Tag)
		return o, err
	})
}

// Resolve only the schedule's own audience. A shared workflow may not pull in
// the editor's private sequences, follow-ups or personal connector credentials.
func (s *Store) ScheduleScope(ctx context.Context, o Occurrence) (*Store, Workspace, error) {
	scoped := s.Scope(o.WorkspaceID)
	ws, err := scoped.Workspace(ctx)
	if err != nil {
		return nil, Workspace{}, err
	}
	scoped.member, scoped.tags = o.Owner, []string{o.Tag}
	ws.Member, ws.Tags, ws.Admin = o.Owner, scoped.tags, false
	return scoped, ws, nil
}

// Failed preflight (e.g. plugin uninstalled) must not discard a one-time job
// or let unavailable schedules starve the rest of the queue.
func (s *Store) DeferSchedule(ctx context.Context, o Occurrence, now time.Time) error {
	_, err := s.pool.Exec(ctx, `UPDATE workflow_definitions SET schedule_status='blocked',schedule_retry_at=$5
 WHERE workspace_id=$1 AND name=$2 AND version=$3 AND next_run_at=$4`, o.WorkspaceID, o.Name, o.Version, o.Due, now.Add(time.Minute))
	return err
}

// AdvanceSchedule advances the cursor and creates a recoverable run in ONE
// statement. Competing pollers, edits, and restarts cannot enqueue the same
// occurrence twice. Recheck authority at admission, not just when saving.
func (s *Store) AdvanceSchedule(ctx context.Context, o Occurrence, next *time.Time, event workflow.Event, attempts int, children []FollowUp, matched bool) (string, error) {
	if s.workspace != o.WorkspaceID || s.member != o.Owner || o.Schedule == nil || o.Schedule.Paused || next != nil && !next.After(o.Due) {
		return "", ErrAccess
	}
	status := "active"
	if next == nil {
		status = "completed"
	}
	if !matched {
		status = "filtered"
	}
	var admitted bool
	var id string
	err := s.pool.QueryRow(ctx, `WITH advanced AS (
 UPDATE workflow_definitions d SET next_run_at=$5,schedule_status=$6,schedule_retry_at=NULL
 WHERE d.workspace_id=$1 AND d.name=$2 AND d.version=$3 AND d.next_run_at=$4 AND d.tag=$7
 AND d.schedule_owner IS NOT DISTINCT FROM NULLIF($8,'')
 AND ((d.schedule_owner IS NULL AND d.tag='workspace' AND NOT EXISTS (
   SELECT FROM workspace_members m WHERE m.workspace_id=d.workspace_id AND NOT m.removed))
 OR EXISTS (SELECT FROM workspace_members m WHERE m.workspace_id=d.workspace_id
   AND m.member_id=d.schedule_owner AND NOT m.removed AND (d.tag='workspace' OR d.tag='personal:'||m.member_id
   OR (left(d.tag,5)='team:' AND substr(d.tag,6)=ANY(m.teams)))))
 RETURNING workspace_id,tag,schedule_owner
 ), queued AS (
 INSERT INTO workflow_runs(workspace_id,tag,actor,event,max_attempts,follow_ups)
 SELECT workspace_id,tag,schedule_owner,$9,$10,$11 FROM advanced WHERE $12 RETURNING id
 ) SELECT EXISTS(SELECT FROM advanced),coalesce((SELECT id::text FROM queued),'')`, o.WorkspaceID, o.Name, o.Version, o.Due, next, status, o.Tag, o.Owner, event, attempts, children, matched).Scan(&admitted, &id)
	if err == nil && !admitted {
		return "", ErrAccess
	}
	return id, err
}
