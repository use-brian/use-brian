package postgres

import (
	"context"
	"github.com/jackc/pgx/v5"
	"time"
)

// A message is a projection of an authenticated, incoming message event.
// Never expose tool history, previous anonymous payloads or follow-up inputs.
type Message struct {
	ID      string    `json:"id"`
	Tag     string    `json:"tag"`
	Sender  string    `json:"sender"`
	Text    string    `json:"text"`
	Created time.Time `json:"createdAt"`
}

func (s *Store) Messages(ctx context.Context, offset int) ([]Message, error) {
	rows, err := s.pool.Query(ctx, `SELECT id::text,tag,actor,event->'data'->>'text',started_at
 FROM workflow_runs WHERE workspace_id=$1 AND tag=ANY($2)
 AND actor IS NOT NULL AND parent_run_id IS NULL AND event->>'trigger'='message'
 AND jsonb_typeof(event->'data'->'text')='string'
 ORDER BY started_at DESC,id LIMIT 50 OFFSET $3`, s.workspace, s.tags, offset)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Message])
}
