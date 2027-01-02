package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

var ErrMissing = errors.New("item not found")
var ErrVersion = errors.New("version conflict")

type Item struct {
	Tag      string            `json:"tag"`
	ID       string            `json:"id"`
	Family   string            `json:"family"`
	Title    string            `json:"title"`
	Version  int64             `json:"version"`
	Archived bool              `json:"archived"`
	Updated  time.Time         `json:"updatedAt"`
	Content  json.RawMessage   `json:"content,omitempty"`
	StepIDs  map[string]string `json:"-" db:"-"`
}

func (l *Library) List(ctx context.Context, archived bool, query string, offset int) ([]Item, error) {
	rows, err := l.tx.Query(ctx, `SELECT tag,id::text,family,title,version,archived,updated_at,NULL::jsonb
 FROM workspace_items WHERE workspace_id=$1 AND provider=$2 AND archived=$3
 AND tag=ANY($6) AND strpos(lower(title), lower($4))>0 ORDER BY updated_at DESC,id LIMIT 100 OFFSET $5`, l.workspace, l.provider, archived, query, offset, l.tags)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Item])
}

func (l *Library) History(ctx context.Context, id string, offset int) ([]Item, error) {
	rows, err := l.tx.Query(ctx, `SELECT i.tag,i.id::text,i.family,r.title,r.version,r.archived,r.created_at,NULL::jsonb
 FROM workspace_items i JOIN workspace_revisions r USING(workspace_id,provider,id)
 WHERE i.workspace_id=$1 AND i.provider=$2 AND i.id::text=$3 AND i.tag=ANY($5) ORDER BY r.version DESC LIMIT 100 OFFSET $4`, l.workspace, l.provider, id, offset, l.tags)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Item])
}

// A replay key identifies a completed write even if the head has advanced.
func (l *Library) Read(ctx context.Context, id string, version int64, stepKey string) (Item, error) {
	var item Item
	err := l.tx.QueryRow(ctx, `SELECT i.tag,i.id::text,i.family,r.title,r.version,r.archived,r.created_at,r.content,r.step_ids
 FROM workspace_items i JOIN workspace_revisions r USING(workspace_id,provider,id)
 WHERE i.workspace_id=$1 AND i.provider=$2 AND i.tag=ANY($6) AND
 (($5<>'' AND r.step_key=$5) OR ($5='' AND i.id::text=$3 AND r.version=COALESCE(NULLIF($4::bigint,0),i.version)))`,
		l.workspace, l.provider, id, version, stepKey, l.tags).Scan(&item.Tag, &item.ID, &item.Family, &item.Title, &item.Version, &item.Archived, &item.Updated, &item.Content, &item.StepIDs)
	if errors.Is(err, pgx.ErrNoRows) {
		return item, ErrMissing
	}
	return item, err
}

func (l *Library) Save(ctx context.Context, item Item, key string) (Item, error) {
	tag, err := chooseTag(l.tags, item.Tag)
	if err != nil {
		return Item{}, err
	}
	item.Tag = tag
	if item.ID == "" {
		err = l.tx.QueryRow(ctx, `INSERT INTO workspace_items(workspace_id,provider,title,family,tag)
   VALUES($1,$2,$3,$4,$5) RETURNING id::text,version,updated_at`,
			l.workspace, l.provider, item.Title, item.Family, tag).Scan(&item.ID, &item.Version, &item.Updated)
	} else {
		err = l.tx.QueryRow(ctx, `UPDATE workspace_items SET title=$4,version=version+1,archived=$5,updated_at=now()
   WHERE workspace_id=$1 AND provider=$2 AND id::text=$3 AND version=$6 AND tag=$7 RETURNING version,updated_at`,
			l.workspace, l.provider, item.ID, item.Title, item.Archived, item.Version, tag).Scan(&item.Version, &item.Updated)
		if errors.Is(err, pgx.ErrNoRows) {
			return item, ErrVersion
		}
	}
	if err != nil {
		return item, err
	}
	_, err = l.tx.Exec(ctx, `INSERT INTO workspace_revisions(workspace_id,provider,id,title,version,archived,content,step_key,step_ids)
 VALUES ($1,$2,$3,$4,$5,$6,$7,NULLIF($8,''),$9)`, l.workspace, l.provider, item.ID, item.Title, item.Version, item.Archived, item.Content, key, item.StepIDs)
	return item, err
}

// Records returns current fields for one family in a single, tag-filtered query.
func (l *Library) Records(ctx context.Context, family, query string, offset int) ([]Item, error) {
	rows, err := l.tx.Query(ctx, `SELECT i.tag,i.id::text,i.family,i.title,i.version,i.archived,i.updated_at,r.content
 FROM workspace_items i JOIN workspace_revisions r USING(workspace_id,provider,id,version)
 WHERE i.workspace_id=$1 AND i.provider=$2 AND i.family=$3 AND i.tag=ANY($4)
 AND strpos(lower(i.title),lower($5))>0 ORDER BY i.updated_at DESC,i.id LIMIT 100 OFFSET $6`, l.workspace, l.provider, family, l.tags, query, offset)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Item])
}

// A relationship must not disclose a more restrictive record to another audience.
func (l *Library) CheckLink(ctx context.Context, family, id, tag string) error {
	tag, err := chooseTag(l.tags, tag)
	if err != nil {
		return err
	}
	var exists bool
	if family == "member" {
		err = l.tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM workspace_members WHERE workspace_id=$1 AND member_id=$2 AND NOT removed
     AND ($3='workspace' OR $3='personal:'||member_id OR substring($3 from 6)=ANY(teams) AND $3 LIKE 'team:%'))`, l.workspace, id, tag).Scan(&exists)
	} else {
		err = l.tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM workspace_items WHERE workspace_id=$1 AND provider=$2 AND family=$3 AND id::text=$4 AND tag=$5 AND NOT archived)`, l.workspace, l.provider, family, id, tag).Scan(&exists)
	}
	if err != nil {
		return err
	}
	if !exists {
		return ErrMissing
	}
	return nil
}
