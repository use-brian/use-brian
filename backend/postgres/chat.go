package postgres

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

type ChatMessage struct {
	ID      string    `json:"id"`
	Sender  string    `json:"sender"`
	Text    string    `json:"text"`
	Created time.Time `json:"createdAt"`
	RunID   string    `json:"runId,omitempty"`
	Status  string    `json:"status,omitempty"`
}

type ChatPage struct {
	Messages []ChatMessage `json:"messages"`
	Commands []string      `json:"commands"`
	More     bool          `json:"more"`
}

func (s *Store) PostMessage(ctx context.Context, audience, text string) (ChatMessage, error) {
	tag, err := chooseTag(s.tags, audience)
	if err != nil {
		return ChatMessage{}, err
	}
	m := ChatMessage{Sender: s.member, Text: text}
	err = s.pool.QueryRow(ctx, `INSERT INTO chat_messages(workspace_id,tag,sender,body)
 VALUES ($1,$2,NULLIF($3,''),$4) RETURNING id::text,created_at`, s.workspace, tag, s.member, text).Scan(&m.ID, &m.Created)
	return m, err
}

func (s *Store) Chat(ctx context.Context, audience string, offset int) (ChatPage, error) {
	var page ChatPage
	tag, err := chooseTag(s.tags, audience)
	if err != nil {
		return page, err
	}
	rows, err := s.pool.Query(ctx, `SELECT m.id::text,COALESCE(m.sender,''),m.body,m.created_at,
 COALESCE(r.id::text,''),COALESCE(r.status,'')
 FROM chat_messages m LEFT JOIN workflow_runs r
 ON r.id=m.run_id AND r.workspace_id=m.workspace_id AND r.tag=m.tag
 WHERE m.workspace_id=$1 AND m.tag=$2
 ORDER BY m.created_at DESC,m.id DESC LIMIT 51 OFFSET $3`, s.workspace, tag, offset)
	if err != nil {
		return page, err
	}
	page.Messages, err = pgx.CollectRows(rows, pgx.RowToStructByPos[ChatMessage])
	if err != nil {
		return page, err
	}
	if len(page.Messages) > 50 {
		page.More = true
		page.Messages = page.Messages[:50]
	}
	// Workflow visibility and the audience of the resulting run are independent.
	rows, err = s.pool.Query(ctx, `SELECT name FROM workflow_definitions WHERE workspace_id=$1 AND tag=ANY($2)
 AND COALESCE(definition->>'trigger','') IN ('','message') ORDER BY name`, s.workspace, s.tags)
	if err != nil {
		return page, err
	}
	page.Commands, err = pgx.CollectRows(rows, pgx.RowTo[string])
	return page, err
}
