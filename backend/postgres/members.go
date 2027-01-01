package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

var (
	ErrMemberConflict = errors.New("this user ID is already used or retired in this workspace")
	ErrLastAdmin      = errors.New("keep at least one workspace administrator")
	ErrSetupDone      = errors.New("member access is already enabled")
)

type Member struct {
	DisplayName string   `json:"displayName,omitempty"`
	Avatar      []byte   `json:"avatar,omitempty"`
	ID          string   `json:"id"`
	Teams       []string `json:"teams"`
	Admin       bool     `json:"admin"`
}

func (m *Member) normalize() error {
	if !memberName.MatchString(m.ID) || len(m.Teams) > 100 {
		return ErrInvalid
	}
	clean := []string{}
	for _, v := range m.Teams {
		team := strings.TrimSpace(v)
		if team == "" || strings.ContainsAny(team, "\n\r\x00,") || utf8.RuneCountInString(team) > 80 {
			return ErrInvalid
		}
		if !slices.Contains(clean, team) {
			clean = append(clean, team)
		}
	}
	m.Teams = clean
	return nil
}

func newCredential() (string, []byte) {
	var key [32]byte
	rand.Read(key[:])
	token := base64.RawURLEncoding.EncodeToString(key[:])
	digest := sha256.Sum256([]byte(token))
	return token, digest[:]
}

// Only the selected workspace changes from local access to member sign-in.
func (s *Store) Setup(ctx context.Context, id string) (string, error) {
	if s.member != "" {
		return "", ErrAccess
	}
	if !memberName.MatchString(id) {
		return "", ErrInvalid
	}
	token, digest := newCredential()
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lockLocalAccess(ctx, tx, s.workspace); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "INSERT INTO workspace_members(workspace_id,member_id,token_hash,admin) VALUES($1,$2,$3,true)", s.workspace, id, digest)
		return err
	})
	if err != nil {
		return "", err
	}
	return token, nil
}

func (s *Store) RotateToken(ctx context.Context) (string, error) {
	if s.member == "" {
		return "", ErrAccess
	}
	token, digest := newCredential()
	res, err := s.pool.Exec(ctx, "UPDATE workspace_members SET token_hash=$1 WHERE member_id=$2 AND token_hash=$3 AND workspace_id=$4", digest, s.member, s.credential, s.workspace)
	if err != nil {
		return "", err
	}
	if res.RowsAffected() != 1 {
		return "", ErrIdentity
	}
	return token, nil
}

func (s *Store) Members(ctx context.Context) ([]Member, error) {
	rows, err := s.pool.Query(ctx, `SELECT display_name,avatar_png,member_id,teams,admin FROM workspace_members
 WHERE workspace_id=$1 AND NOT removed AND EXISTS(SELECT FROM workspace_members WHERE workspace_id=$1 AND member_id=$2 AND admin AND token_hash=$3)
 ORDER BY member_id`, s.workspace, s.member, s.credential)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Member])
}

// Serialize role changes in a workspace, then recheck the caller's role.
func (s *Store) memberChange(ctx context.Context, change func(pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var id string
		if err := tx.QueryRow(ctx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", s.workspace).Scan(&id); err != nil {
			return err
		}
		var admin bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspace_members WHERE workspace_id=$1 AND member_id=$2 AND admin AND token_hash=$3)", id, s.member, s.credential).Scan(&admin); err != nil {
			return err
		}
		if !admin {
			return ErrAccess
		}
		if err := change(tx); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspace_members WHERE workspace_id=$1 AND admin)", id).Scan(&admin); err != nil {
			return err
		}
		if !admin {
			return ErrLastAdmin
		}
		return nil
	})
}

func (s *Store) recordTeams(ctx context.Context, tx pgx.Tx, teams []string) error {
	_, err := tx.Exec(ctx, "INSERT INTO workspace_teams(workspace_id,name) SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING", s.workspace, teams)
	return err
}
func (s *Store) AddMember(ctx context.Context, m Member) (string, error) {
	if err := m.normalize(); err != nil {
		return "", err
	}
	token, digest := newCredential()
	err := s.memberChange(ctx, func(tx pgx.Tx) error {
		res, err := tx.Exec(ctx, `INSERT INTO workspace_members(workspace_id,member_id,teams,admin,token_hash)
   VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, s.workspace, m.ID, m.Teams, m.Admin, digest)
		if err != nil {
			return err
		}
		if res.RowsAffected() != 1 {
			return ErrMemberConflict
		}
		return s.recordTeams(ctx, tx, m.Teams)
	})
	if err != nil {
		return "", err
	}
	return token, nil
}

func (s *Store) UpdateMember(ctx context.Context, m Member) error {
	if err := m.normalize(); err != nil {
		return err
	}
	return s.memberChange(ctx, func(tx pgx.Tx) error {
		res, err := tx.Exec(ctx, "UPDATE workspace_members SET teams=$3,admin=$4 WHERE workspace_id=$1 AND member_id=$2 AND NOT removed", s.workspace, m.ID, m.Teams, m.Admin)
		if err == nil && res.RowsAffected() == 0 {
			return ErrMissing
		}
		if err != nil {
			return err
		}
		return s.recordTeams(ctx, tx, m.Teams)
	})
}

func (s *Store) RemoveMember(ctx context.Context, id string) error {
	return s.memberChange(ctx, func(tx pgx.Tx) error {
		res, err := tx.Exec(ctx, "UPDATE workspace_members SET removed=true,token_hash=NULL,legacy_hash=NULL,admin=false,teams='{}',avatar_png=NULL,display_name='' WHERE workspace_id=$1 AND member_id=$2 AND NOT removed", s.workspace, id)
		if err == nil && res.RowsAffected() == 0 {
			return ErrMissing
		}
		return err
	})
}

// Team definitions survive an empty roster. Membership is stored once, on the
// user, so a request can resolve the entire tag set without a per-item join.
func (s *Store) Teams(ctx context.Context) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT name FROM workspace_teams WHERE workspace_id=$1 AND
 EXISTS(SELECT FROM workspace_members WHERE workspace_id=$1 AND member_id=$2 AND admin AND token_hash=$3) ORDER BY name`, s.workspace, s.member, s.credential)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func (s *Store) SetTeam(ctx context.Context, name string, ids []string, create bool) error {
	team := Member{ID: s.member, Teams: []string{name}}
	if team.normalize() != nil || ids == nil {
		return ErrInvalid
	}
	name = team.Teams[0]
	return s.memberChange(ctx, func(tx pgx.Tx) error {
		if create {
			res, err := tx.Exec(ctx, "INSERT INTO workspace_teams(workspace_id,name) VALUES($1,$2) ON CONFLICT DO NOTHING", s.workspace, name)
			if err != nil {
				return err
			}
			if res.RowsAffected() == 0 {
				return ErrTeamConflict
			}
		} else {
			var found bool
			if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspace_teams WHERE workspace_id=$1 AND name=$2)", s.workspace, name).Scan(&found); err != nil {
				return err
			}
			if !found {
				return ErrMissing
			}
		}
		var valid int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM workspace_members WHERE workspace_id=$1 AND NOT removed AND member_id=ANY($2) AND (cardinality(teams)<100 OR $3=ANY(teams))`, s.workspace, ids, name).Scan(&valid); err != nil {
			return err
		}
		if valid != len(ids) {
			return ErrInvalid
		}
		_, err := tx.Exec(ctx, `UPDATE workspace_members SET teams=CASE WHEN member_id=ANY($3)
 THEN array_append(teams,$2) ELSE array_remove(teams,$2) END
 WHERE workspace_id=$1 AND NOT removed AND (member_id=ANY($3)) <> ($2=ANY(teams))`, s.workspace, name, ids)
		return err
	})
}

var ErrTeamConflict = errors.New("this team already exists in this workspace")

type WorkspaceToken struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Token string `json:"token"`
}

// Old multi-workspace credentials are accepted only at this one-time exchange.
func (s *Store) ExchangeLegacy(ctx context.Context) ([]WorkspaceToken, error) {
	var result []WorkspaceToken
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT w.id,w.name FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id WHERE m.legacy_hash=$1 ORDER BY w.id FOR UPDATE OF m`, s.credential)
		if err != nil {
			return err
		}
		result, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (WorkspaceToken, error) {
			var t WorkspaceToken
			err := row.Scan(&t.ID, &t.Name)
			return t, err
		})
		if err != nil {
			return err
		}
		if len(result) == 0 {
			return ErrIdentity
		}
		for i := range result {
			token, digest := newCredential()
			result[i].Token = token
			if _, err := tx.Exec(ctx, "UPDATE workspace_members SET token_hash=$1,legacy_hash=NULL WHERE workspace_id=$2 AND legacy_hash=$3", digest, result[i].ID, s.credential); err != nil {
				return err
			}
		}
		return nil
	})
	return result, err
}
