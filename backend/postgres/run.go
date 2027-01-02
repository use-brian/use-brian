package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"use-brian-v2/backend/workflow"
)

// Run owns a session-level lock for the duration of execution. The server
// releases the lock automatically if this process loses its connection.
type Run struct {
	ID           string
	Event        workflow.Event
	PendingSteps map[string]json.RawMessage
	History      []byte
	MaxAttempts  int
	NextID       string
	Status       string
	workspace    string
	tag, actor   string
	followUps    []FollowUp
	conn         *pgxpool.Conn
	tx           pgx.Tx
}

// FollowUp pins a resolved workflow and its attempt budget before the first
// action runs. The preceding run's terminal Eval selects the next workflow.
type FollowUp struct {
	Event       workflow.Event `json:"event"`
	MaxAttempts int            `json:"maxAttempts"`
}

func (s *Store) Start(ctx context.Context, event workflow.Event, limit int, next ...FollowUp) (*Run, error) {
	tag, err := chooseTag(s.tags, event.Tag)
	if err != nil {
		return nil, err
	}
	event.Tag = tag
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	run := &Run{workspace: s.workspace, tag: tag, actor: s.member, conn: conn, Event: event, MaxAttempts: limit, followUps: next, Status: "running"}
	// The new row cannot be seen by recovery until its lock is held.
	err = conn.QueryRow(ctx, `
		WITH created AS (
		  INSERT INTO workflow_runs (event, max_attempts, pending_signature, follow_ups, workspace_id,tag,actor,rerun_of)
		  VALUES ($1, $2, NULLIF($3,''), $4, $5,$6,NULLIF($7,''),NULLIF($8,'')::uuid) RETURNING id,workspace_id,tag,actor
		), chat AS (
            INSERT INTO chat_messages (workspace_id,tag,sender,body,run_id)
            SELECT workspace_id,tag,actor,$9,id FROM created WHERE $9::text <> ''
        )
		SELECT id::text, pg_advisory_lock(hashtextextended(id::text, 0)) FROM created`,
		event, limit, event.Metadata.Signature, next, s.workspace, tag, s.member, event.RerunOf, event.ChatText).Scan(&run.ID, nil)
	if err != nil {
		run.discard()
		return nil, err
	}
	return run, nil
}

func (s *Store) Pending(ctx context.Context) ([]string, error) {
	rows, err := s.pool.Query(ctx, "SELECT id::text FROM workflow_runs WHERE workspace_id=$1 AND status='running' AND ($2='' OR (actor=$2 AND tag=ANY($3))) ORDER BY started_at", s.workspace, s.member, s.tags)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// Claim returns nil for an active run or one that has already finished.
func (s *Store) Claim(ctx context.Context, id string) (*Run, error) {
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	run := &Run{workspace: s.workspace, ID: id, conn: conn, Status: "running"}
	var locked bool
	err = conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(hashtextextended($1, 0))", id).Scan(&locked)
	if err != nil {
		run.discard()
		return nil, err
	}
	if !locked {
		conn.Release()
		return nil, nil
	}
	// Read after locking so we cannot use stale history from the initial scan.
	err = conn.QueryRow(ctx, `
		SELECT event, history, COALESCE(max_attempts, 0), COALESCE(pending_signature,''), follow_ups,tag,COALESCE(actor,''),pending_steps
  FROM workflow_runs r WHERE id=$1 AND status='running' AND workspace_id=$2
    AND ($3='' OR (actor=$3 AND tag=ANY($4)))
    AND ((actor IS NULL AND tag='workspace') OR EXISTS(
      SELECT FROM workspace_members m WHERE m.workspace_id=r.workspace_id AND m.member_id=r.actor AND NOT m.removed
      AND (r.tag='workspace' OR r.tag='personal:'||m.member_id
          OR (left(r.tag,5)='team:' AND substr(r.tag,6)=ANY(m.teams)))
    ))`, id, s.workspace, s.member, s.tags).
		Scan(&run.Event, &run.History, &run.MaxAttempts, &run.Event.Metadata.Signature, &run.followUps, &run.tag, &run.actor, &run.PendingSteps)
	if err != nil {
		run.Close()
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return run, nil
}

// Increment holds the count change in a transaction until Save commits it
// together with the checkpoint. On a crash PostgreSQL rolls back both.
func (r *Run) Increment(ctx context.Context, trigger workflow.Trigger) (uint64, error) {
	if r.tx == nil {
		tx, err := r.conn.Begin(ctx)
		if err != nil {
			return 0, err
		}
		r.tx = tx
	}
	var count uint64
	err := r.tx.QueryRow(ctx, `
		INSERT INTO workflow_counts (trigger_type, total, workspace_id,tag) VALUES ($1, 1, $2,$3)
		ON CONFLICT (workspace_id,tag,trigger_type) DO UPDATE SET total = workflow_counts.total + 1
		RETURNING total`, trigger, r.workspace, r.tag).Scan(&count)
	if err != nil {
		_ = r.tx.Rollback(ctx)
		r.tx = nil
		return 0, err
	}
	return count, nil
}

// enqueue creates one claimable child in the same transaction as the terminal
// parent checkpoint. A crash can never commit just one of those writes.
func (r *Run) enqueue(ctx context.Context, name string, result any) (string, error) {
	// Snapshots are ordered so every target's descendants follow it. This
	// also supports older linear onSuccess snapshots without a migration.
	index := 0
	for index < len(r.followUps) && r.followUps[index].Event.Workflow != name {
		index++
	}
	if index == len(r.followUps) {
		return "", errors.New("missing workflow handoff snapshot")
	}
	next := r.followUps[index]
	data, err := json.Marshal(result)
	if err != nil {
		return "", err
	}
	if data[0] != '{' {
		data = append(append([]byte(`{"value":`), data...), '}')
	}
	next.Event.Data = data
	next.Event.Tag = r.tag
	next.Event.Metadata = r.Event.Metadata
	next.Event.Metadata.Signature = "" // Original signature covers only the original request.
	if !next.Event.Matches() {
		return "", nil
	}
	if r.tx == nil {
		r.tx, err = r.conn.Begin(ctx)
		if err != nil {
			return "", err
		}
	}
	var id string
	err = r.tx.QueryRow(ctx, `
		INSERT INTO workflow_runs (event, max_attempts, parent_run_id, follow_ups, workspace_id,tag,actor)
		VALUES ($1, $2, $3, $4, $5,$6,NULLIF($7,'')) RETURNING id::text`,
		next.Event, next.MaxAttempts, r.ID, r.followUps[index+1:], r.workspace, r.tag, r.actor).Scan(&id)
	return id, err
}

// SaveStep freezes a successful call until the complete iteration is committed.
// The advisory lock prevents another worker from racing this checkpoint.
func (r *Run) SaveStep(ctx context.Context, key string, result json.RawMessage) error {
	tag, err := r.conn.Exec(ctx, `
		UPDATE workflow_runs SET pending_steps = COALESCE(pending_steps,'{}'::jsonb) || jsonb_build_object($3::text,$4::jsonb)
		WHERE id=$1 AND workspace_id=$2 AND status='running'`, r.ID, r.workspace, key, result)
	if err == nil && tag.RowsAffected() != 1 {
		return errors.New("step checkpoint lost its active run")
	}
	return err
}

func (r *Run) Save(ctx context.Context, entry workflow.Iteration, terminal bool) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	status := "running"
	var target string
	if terminal {
		status = "failed"
		// Only a completed evaluation may route a run. Action errors,
		// cancellation and Eval errors have no business outcome.
		if entry.FailedStage == "" {
			if entry.Eval.Passed {
				status, target = "succeeded", r.Event.OnSuccess
			} else {
				target = r.Event.OnFailure
			}
		}
	}
	var childID string
	if target != "" {
		var err error
		childID, err = r.enqueue(ctx, target, entry.HandoffData())
		if err != nil {
			return err
		}
	}
	// Increment or enqueue may have opened a transaction on this connection.
	tag, err := r.conn.Exec(ctx, `
		UPDATE workflow_runs SET
		    pending_steps = NULL,
		    history = history || jsonb_build_array($2::jsonb),
		    status = $3,
		    finished_at = CASE WHEN $3 <> 'running' THEN now() END,
		    pending_signature = CASE WHEN $3 = 'running' THEN pending_signature END
		WHERE id = $1 AND status = 'running' AND jsonb_array_length(history) = $4 AND workspace_id=$5`,
		r.ID, entry, status, entry.Attempt-1, r.workspace)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("workflow checkpoint out of sequence")
	}
	if r.tx != nil {
		err = r.tx.Commit(ctx)
		r.tx = nil
	}
	if err == nil {
		r.NextID = childID
		r.Status = status
	}
	return err
}

func (r *Run) discard() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = r.conn.Hijack().Close(ctx)
}

func (r *Run) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if r.tx != nil {
		_ = r.tx.Rollback(ctx)
	}
	var unlocked bool
	err := r.conn.QueryRow(ctx, "SELECT pg_advisory_unlock(hashtextextended($1, 0))", r.ID).Scan(&unlocked)
	if err != nil || !unlocked {
		r.discard()
		return
	}
	r.conn.Release()
}
