package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

var ErrAccess = errors.New("tag or operation not permitted")
var ErrIdentity = errors.New("member token required")

const workspaceTag = "workspace"

var memberName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$`)

func memberTags(member string, teams []string) []string {
	if member == "" {
		return []string{workspaceTag}
	}
	tags := []string{"personal:" + member}
	for _, team := range teams {
		tags = append(tags, "team:"+team)
	}
	return append(tags, workspaceTag)
}

var ErrLegacy = errors.New("exchange shared token")

// A credential identifies a single (workspace, member) pair. Even a matching
// member ID in another workspace never authorizes that request.
func (s *Store) Authenticate(ctx context.Context, authorization string) (*Store, error) {
	view := *s
	if authorization == "" {
		view.local = true
		var available bool
		if err := s.pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspaces w WHERE NOT EXISTS (SELECT FROM workspace_members m WHERE m.workspace_id=w.id AND NOT m.removed))").Scan(&available); err != nil {
			return nil, err
		}
		if !available {
			return nil, ErrIdentity
		}
	} else {
		scheme, token, ok := strings.Cut(authorization, " ")
		if !ok || !strings.EqualFold(scheme, "Bearer") || token == "" {
			return nil, ErrIdentity
		}
		digest := sha256.Sum256([]byte(token))
		view.credential = digest[:]
		err := s.pool.QueryRow(ctx, "SELECT workspace_id,member_id FROM workspace_members WHERE token_hash=$1 AND NOT removed", digest[:]).Scan(&view.workspace, &view.member)
		if errors.Is(err, pgx.ErrNoRows) {
			var legacy bool
			if err := s.pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspace_members WHERE legacy_hash=$1)", digest[:]).Scan(&legacy); err != nil {
				return nil, err
			}
			if legacy {
				return &view, ErrLegacy
			}
			return nil, ErrIdentity
		}
		if err != nil {
			return nil, err
		}
	}
	return &view, nil
}

func chooseTag(tags []string, requested string) (string, error) {
	if len(tags) == 0 {
		return "", ErrAccess
	}
	if requested == "" {
		return tags[0], nil
	}
	if !slices.Contains(tags, requested) {
		return "", ErrAccess
	}
	return requested, nil
}
