package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

const MaxThemes = 5

var ErrThemeLimit = errors.New("remove a workspace theme before adding another")
var ErrThemeConflict = errors.New("theme changed or was removed, reopen Themes to refresh")

type ThemeSeed struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Primary     string `json:"primary"`
	Accent      string `json:"accent"`
	Neutral     string `json:"neutral"`
	Mood        string `json:"mood"`
	Appearance  string `json:"appearance"`
}
type Theme struct {
	ID      string    `json:"id"`
	Version int64     `json:"version"`
	Seed    ThemeSeed `json:"seed"`
}

func (s *Store) Themes(ctx context.Context) ([]Theme, error) {
	rows, err := s.pool.Query(ctx, "SELECT id,version,seed FROM workspace_themes WHERE workspace_id=$1 ORDER BY created_at,id", s.workspace)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Theme])
}

func (s *Store) AddTheme(ctx context.Context, seed ThemeSeed) (Theme, error) {
	theme := Theme{Seed: seed}
	// Serialize inserts for this workspace only. Generation happens outside the lock.
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", s.workspace); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `INSERT INTO workspace_themes(workspace_id,seed)
 SELECT $1,$2 WHERE (SELECT count(*) FROM workspace_themes WHERE workspace_id=$1)<$3
 RETURNING id,version`, s.workspace, seed, MaxThemes).Scan(&theme.ID, &theme.Version)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrThemeLimit
		}
		return err
	})
	return theme, err
}

func (s *Store) UpdateTheme(ctx context.Context, t Theme) (Theme, error) {
	err := s.pool.QueryRow(ctx, `UPDATE workspace_themes SET seed=$4,version=version+1
 WHERE workspace_id=$1 AND id=$2 AND version=$3 RETURNING version`, s.workspace, t.ID, t.Version, t.Seed).Scan(&t.Version)
	if errors.Is(err, pgx.ErrNoRows) {
		return t, ErrThemeConflict
	}
	return t, err
}

func (s *Store) DeleteTheme(ctx context.Context, t Theme) error {
	res, err := s.pool.Exec(ctx, "DELETE FROM workspace_themes WHERE workspace_id=$1 AND id=$2 AND version=$3", s.workspace, t.ID, t.Version)
	if err == nil && res.RowsAffected() == 0 {
		return ErrThemeConflict
	}
	return err
}
