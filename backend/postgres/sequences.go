package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"use-brian-v2/backend/workflow"
)

var (
	ErrSequenceMissing  = errors.New("sequence not found")
	ErrSequenceConflict = errors.New("sequence already exists or version is stale")
)

type SavedSequence struct {
	workflow.Sequence
	Version int64  `json:"version"`
	Tag     string `json:"tag"`
}

func (s *Store) Sequences(ctx context.Context) ([]WorkflowSummary, error) {
	rows, err := s.pool.Query(ctx, "SELECT tag, name, version FROM action_sequences WHERE workspace_id=$1 AND tag=ANY($2) ORDER BY name", s.workspace, s.tags)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[WorkflowSummary])
}

func (s *Store) Sequence(ctx context.Context, name string) (SavedSequence, error) {
	var saved SavedSequence
	err := s.pool.QueryRow(ctx,
		"SELECT definition, version, tag FROM action_sequences WHERE name=$1 AND workspace_id=$2 AND tag=ANY($3)", name, s.workspace, s.tags).
		Scan(&saved.Sequence, &saved.Version, &saved.Tag)
	if errors.Is(err, pgx.ErrNoRows) {
		return SavedSequence{}, ErrSequenceMissing
	}
	return saved, err
}

func (s *Store) SaveSequence(ctx context.Context, saved SavedSequence) (SavedSequence, error) {
	if err := saved.Validate(); err != nil {
		return SavedSequence{}, err
	}
	if saved.Version == 0 || saved.Tag != "" {
		tag, err := chooseTag(s.tags, saved.Tag)
		if err != nil {
			return saved, err
		}
		saved.Tag = tag
	}
	var row pgx.Row
	if saved.Version == 0 {
		row = s.pool.QueryRow(ctx, `
			INSERT INTO action_sequences (name, definition, workspace_id,tag) VALUES ($1, $2, $3,$4)
			ON CONFLICT (workspace_id, name) DO NOTHING RETURNING version,tag`, saved.Name, saved.Sequence, s.workspace, saved.Tag)
	} else {
		row = s.pool.QueryRow(ctx, `
			UPDATE action_sequences SET definition=$2, version=version+1
			WHERE name=$1 AND version=$3 AND workspace_id=$4 AND tag=ANY($5) AND ($6='' OR tag=$6) RETURNING version,tag`, saved.Name, saved.Sequence, saved.Version, s.workspace, s.tags, saved.Tag)
	}
	err := row.Scan(&saved.Version, &saved.Tag)
	if errors.Is(err, pgx.ErrNoRows) {
		return SavedSequence{}, ErrSequenceConflict
	}
	return saved, err
}
