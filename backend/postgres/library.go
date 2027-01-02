package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// A shared run's history must not capture a member's personal provider data.
func (s *Store) ConnectorIdentity(ctx context.Context) (string, string, error) {
	actor := s.member
	if r, ok := ctx.Value(runKey{}).(*Run); ok {
		if r.workspace != s.workspace || r.tag != "personal:"+r.actor || actor != "" && actor != r.actor {
			return "", "", ErrAccess
		}
		actor = r.actor
	}
	if actor == "" {
		return "", "", ErrAccess
	}
	return s.workspace, actor, nil
}

// SearchEntries reads only installed providers. In a workflow l.tags has already
// been narrowed to that run's audience, even on a replay.
func (l *Library) SearchEntries(ctx context.Context, family, query, entity string, offset int) ([]Item, error) {
	providers := []string{l.provider}
	if l.provider == "brain" && family == "" {
		providers = []string{"brain", "memory", "graph"}
	}
	rows, err := l.tx.Query(ctx, `SELECT i.tag,i.id::text,i.family,i.title,i.version,i.archived,i.updated_at,r.content
 FROM workspace_items i JOIN workspace_revisions r USING(workspace_id,provider,id,version)
 JOIN workspace_plugins p ON p.workspace_id=i.workspace_id AND p.plugin_id=i.provider
 WHERE i.workspace_id=$1 AND i.provider=ANY($2) AND i.tag=ANY($3) AND NOT i.archived
 AND ($4='' OR i.family=$4) AND strpos(lower(i.title||' '||coalesce(r.content->>'text','')||' '||coalesce(r.content->>'source','')),lower($5))>0
 AND ($6='' OR r.content->>'fromId'=$6 OR r.content->>'toId'=$6)
 ORDER BY i.updated_at DESC,i.id LIMIT 20 OFFSET $7`, l.workspace, providers, l.tags, family, query, entity, offset)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Item])
}
