package postgres

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

type Profile struct {
	DisplayName string `json:"displayName"`
	Avatar      []byte `json:"avatar,omitempty"`
}

func validLabel(name string) bool {
	return name != "" && utf8.RuneCountInString(name) <= 100 && !strings.ContainsAny(name, "\x00\r\n")
}

func (s *Store) Profile(ctx context.Context) (Profile, error) {
	var profile Profile
	if s.member == "" {
		return profile, ErrAccess
	}
	err := s.pool.QueryRow(ctx, "SELECT display_name,avatar_png FROM workspace_members WHERE member_id=$1 AND token_hash=$2 AND workspace_id=$3", s.member, s.credential, s.workspace).Scan(&profile.DisplayName, &profile.Avatar)
	if err == pgx.ErrNoRows {
		return profile, ErrIdentity
	}
	return profile, err
}

func (s *Store) UpdateProfile(ctx context.Context, p Profile) error {
	if s.member == "" {
		return ErrAccess
	}
	if !validLabel(p.DisplayName) {
		return ErrInvalid
	}
	res, err := s.pool.Exec(ctx, "UPDATE workspace_members SET display_name=$1, avatar_png=$2 WHERE member_id=$3 AND token_hash=$4 AND workspace_id=$5", p.DisplayName, p.Avatar, s.member, s.credential, s.workspace)
	if err == nil && res.RowsAffected() != 1 {
		return ErrIdentity
	}
	return err
}

func (s *Store) UpdateWorkspace(ctx context.Context, name string, seed *int32, icon []byte) error {
	if !validLabel(name) {
		return ErrInvalid
	}
	// Recheck membership under the same row lock used for admin changes.
	update := func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "UPDATE workspaces SET name=$2,icon_seed=$3,icon_png=$4 WHERE id=$1", s.workspace, name, seed, icon)
		return err
	}
	if s.member != "" {
		return s.memberChange(ctx, update)
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lockLocalAccess(ctx, tx, s.workspace); err != nil {
			return err
		}
		return update(tx)
	})
}
