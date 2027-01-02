package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// Audio and transcripts inherit the linked Page audience, never a client-supplied tag.
type Recording struct {
	ID         string    `json:"recordingId"`
	PageID     string    `json:"pageId"`
	Title      string    `json:"title"`
	Mime       string    `json:"mimeType"`
	Transcript string    `json:"transcript,omitempty"`
	Parts      int       `json:"parts"`
	Created    time.Time `json:"createdAt"`
}

func (l *Library) SaveRecording(ctx context.Context, r Recording, key string) (Recording, error) {
	if l.provider != "page" {
		return Recording{}, ErrAccess
	}
	err := l.tx.QueryRow(ctx, `INSERT INTO page_recordings(workspace_id,page_id,mime,transcript,parts,step_key)
 SELECT workspace_id,id,$4,$5,$6,nullif($7,'') FROM workspace_items
 WHERE workspace_id=$1 AND provider='page' AND id::text=$2 AND tag=ANY($3) AND NOT archived
 ON CONFLICT (workspace_id,step_key) DO UPDATE SET step_key=excluded.step_key WHERE page_recordings.page_id=excluded.page_id
 RETURNING id::text,created_at,mime,transcript,parts`, l.workspace, r.PageID, l.tags, r.Mime, r.Transcript, r.Parts, key).Scan(&r.ID, &r.Created, &r.Mime, &r.Transcript, &r.Parts)
	if errors.Is(err, pgx.ErrNoRows) {
		return Recording{}, ErrMissing
	}
	return r, err
}

func (l *Library) Recordings(ctx context.Context, page, id, query string, offset int) ([]Recording, error) {
	if l.provider != "page" {
		return nil, ErrAccess
	}
	rows, err := l.tx.Query(ctx, `SELECT r.id::text,r.page_id::text,i.title,r.mime,CASE WHEN $4='' THEN '' ELSE r.transcript END,r.parts,r.created_at
 FROM page_recordings r JOIN workspace_items i ON i.workspace_id=r.workspace_id AND i.id=r.page_id AND i.provider=r.provider
 WHERE r.workspace_id=$1 AND i.tag=ANY($2) AND NOT i.archived AND ($3='' OR r.page_id::text=$3)
 AND ($4='' OR r.id::text=$4) AND strpos(lower(i.title||' '||r.transcript),lower($5))>0
 ORDER BY r.created_at DESC,r.id LIMIT 100 OFFSET $6`, l.workspace, l.tags, page, id, query, offset)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Recording])
}

// Audio chunks are immutable. A retry must contain identical bytes.
func (l *Library) AudioPart(ctx context.Context, id string, part int, upload []byte) ([]byte, error) {
	records, err := l.Recordings(ctx, "", id, "", 0)
	if err != nil {
		return nil, err
	}
	if id == "" || len(records) != 1 || part < 0 || part >= records[0].Parts {
		return nil, ErrMissing
	}
	if len(upload) > 0 {
		res, err := l.tx.Exec(ctx, `INSERT INTO page_recording_audio(workspace_id,id,part,audio) VALUES($1,$2,$3,$4)
   ON CONFLICT (workspace_id,id,part) DO UPDATE SET part=excluded.part WHERE page_recording_audio.audio=excluded.audio`, l.workspace, id, part, upload)
		if err == nil && res.RowsAffected() != 1 {
			return nil, ErrVersion
		}
		return nil, err
	}
	var b []byte
	err = l.tx.QueryRow(ctx, `SELECT audio FROM page_recording_audio WHERE workspace_id=$1 AND id::text=$2 AND part=$3`, l.workspace, id, part).Scan(&b)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrMissing
	}
	return b, err
}
