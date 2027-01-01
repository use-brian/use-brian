// Package postgres persists workflow runs and trigger counts.
package postgres

import (
	"context"
	_ "embed"

	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schema string

type Store struct {
	credential []byte
	local      bool // Unauthenticated HTTP requests see only workspaces without users.
	pool       *pgxpool.Pool
	workspace  string
	member     string
	tags       []string
}

// Open checks connectivity and creates missing tables in the configured schema.
func Open(ctx context.Context, url string) (*Store, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	if _, err := pool.Exec(ctx, schema); err != nil {
		pool.Close()
		return nil, err
	}
	return &Store{pool: pool, workspace: "default", tags: memberTags("", nil)}, nil
}

func (s *Store) Close() { s.pool.Close() }
