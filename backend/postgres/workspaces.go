package postgres

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
)

type Workspace struct {
	Outpost    bool            `json:"outpost,omitempty"`
	CodexAdmin bool            `json:"codexAdmin,omitempty"`
	IconSeed   *int32          `json:"iconSeed,omitempty"`
	Icon       []byte          `json:"icon,omitempty"`
	ID         string          `json:"id"`
	Name       string          `json:"name"`
	Plugins    map[string]bool `json:"plugins"`
	Member     string          `json:"member,omitempty"`
	Admin      bool            `json:"admin"`
	Tags       []string        `json:"tags"`
}

var ErrWorkspace = errors.New("workspace not found")
var ErrInvalid = errors.New("invalid workspace or plugin")
var ErrDisabled = errors.New("plugin not installed")

// Only the root store owns the shared pool. Views are immutable and never
// derived from workflow inputs, tool arguments or model output.
func (s *Store) Scope(id string) *Store {
	view := &Store{pool: s.pool, workspace: id, member: s.member, credential: s.credential, local: s.local}
	if s.member == "" {
		view.tags = memberTags("", nil)
	}
	return view
}

// Only the workspace directory needs thumbnails. Keep them out of routine scope checks.
const workspaceSelect = `SELECT w.id,w.name,'{"page":false,"office":false,"projects":false,"crm":false}'::jsonb ||
 COALESCE(jsonb_object_agg(p.plugin_id,true) FILTER (WHERE p.plugin_id IS NOT NULL),'{}'::jsonb),
 COALESCE(m.teams,'{}'),COALESCE(m.admin,$1=''),w.icon_seed,CASE WHEN $2='' THEN w.icon_png END
 FROM workspaces w LEFT JOIN workspace_plugins p ON p.workspace_id=w.id
 LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.member_id=$1 AND m.token_hash=$3 AND NOT m.removed
 WHERE ($1='' OR m.member_id IS NOT NULL) AND ($2='' OR w.id=$2)
 AND (NOT $4 OR NOT EXISTS(SELECT FROM workspace_members u WHERE u.workspace_id=w.id AND NOT u.removed))
 GROUP BY w.id,m.teams,m.admin ORDER BY w.created_at,w.id`

func (s *Store) scanWorkspace(row pgx.Row) (Workspace, error) {
	w := Workspace{Member: s.member}
	var teams []string
	err := row.Scan(&w.ID, &w.Name, &w.Plugins, &teams, &w.Admin, &w.IconSeed, &w.Icon)
	w.Tags = memberTags(s.member, teams)
	return w, err
}

func (s *Store) Workspaces(ctx context.Context) ([]Workspace, error) {
	rows, err := s.pool.Query(ctx, workspaceSelect, s.member, "", s.credential, s.local)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Workspace, error) { return s.scanWorkspace(row) })
}

func (s *Store) Workspace(ctx context.Context) (Workspace, error) {
	w, err := s.scanWorkspace(s.pool.QueryRow(ctx, workspaceSelect, s.member, s.workspace, s.credential, s.local))
	if errors.Is(err, pgx.ErrNoRows) {
		if s.local {
			var exists bool
			if err := s.pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspaces WHERE id=$1)", s.workspace).Scan(&exists); err != nil {
				return w, err
			}
			if exists {
				return w, ErrIdentity
			}
		}
		return w, ErrWorkspace
	}
	return w, err
}

// Resolve membership once for the entire request, including nested tool calls.
func (s *Store) Resolve(ctx context.Context, id string) (*Store, Workspace, error) {
	if id == "" {
		id = "default"
	}
	scoped := s.Scope(id)
	w, err := scoped.Workspace(ctx)
	if err != nil {
		return nil, Workspace{}, err
	}
	scoped.tags = w.Tags
	return scoped, w, nil
}

func lockLocalAccess(ctx context.Context, tx pgx.Tx, workspace string) error {
	var enabled bool
	var id string
	if err := tx.QueryRow(ctx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", workspace).Scan(&id); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrWorkspace
		}
		return err
	}
	if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspace_members WHERE workspace_id=$1 AND NOT removed)", workspace).Scan(&enabled); err != nil {
		return err
	}
	if enabled {
		return ErrSetupDone
	}
	return nil
}

func (s *Store) CreateWorkspace(ctx context.Context, name string) (Workspace, error) {
	w, _, err := s.NewWorkspace(ctx, name, "")
	return w, err
}

// Provision a fresh administrator atomically when creating from a signed-in
// session. The creator's token never grants access to the new workspace.
func (s *Store) NewWorkspace(ctx context.Context, name, admin string) (Workspace, string, error) {
	name = strings.TrimSpace(name)
	if !validLabel(name) || (admin != "" && !memberName.MatchString(admin)) || (s.member != "" && admin == "") {
		return Workspace{}, "", ErrInvalid
	}
	var id, token string
	var digest []byte
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, "INSERT INTO workspaces(name) VALUES($1) RETURNING id", name).Scan(&id); err != nil {
			return err
		}
		if admin == "" {
			return nil
		}
		token, digest = newCredential()
		_, err := tx.Exec(ctx, "INSERT INTO workspace_members(workspace_id,member_id,token_hash,admin) VALUES ($1,$2,$3,true)", id, admin, digest)
		return err
	})
	if err != nil {
		return Workspace{}, "", err
	}
	created := &Store{pool: s.pool, workspace: id, member: admin, credential: digest}
	w, err := created.Workspace(ctx)
	return w, token, err
}

// SetInstalled changes only plugin availability. Content and workflow
// definitions stay intact when a workspace removes a plugin.
func (s *Store) SetInstalled(ctx context.Context, plugin string, install bool) error {
	switch plugin {
	case "page", "office", "projects", "crm", "dispatch", "browser", "feed", "memory", "brain", "graph", "skills", "google", "shopify":
	default:
		return ErrInvalid
	}
	query := "DELETE FROM workspace_plugins WHERE workspace_id=$1 AND plugin_id=$2"
	if install {
		query = "INSERT INTO workspace_plugins(workspace_id,plugin_id) VALUES ($1,$2) ON CONFLICT DO NOTHING"
	}
	_, err := s.pool.Exec(ctx, query, s.workspace, plugin)
	return err
}

type runKey struct{}

// WithRun allows a local action to use the connection the run already holds.
// Acquiring a second connection here can exhaust a busy pool.
func (r *Run) WithRun(ctx context.Context) context.Context {
	return context.WithValue(ctx, runKey{}, r)
}

type Library struct {
	tx                  pgx.Tx
	workspace, provider string
	tags                []string
}

// Admission and the operation share a transaction so uninstallation also applies
// to stale plans and already connected clients.
func (s *Store) Library(ctx context.Context, provider string, fn func(*Library) error) error {
	var db interface {
		Begin(context.Context) (pgx.Tx, error)
	} = s.pool
	tags := s.tags
	if r, ok := ctx.Value(runKey{}).(*Run); ok {
		if r.workspace != s.workspace {
			return ErrWorkspace
		}
		// One run has one audience, even during recovery or a handoff.
		tags = []string{r.tag}
		if r.tx != nil {
			db = r.tx
		} else {
			db = r.conn
		}
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		var installed string
		err := tx.QueryRow(ctx, "SELECT plugin_id FROM workspace_plugins WHERE workspace_id=$1 AND plugin_id=$2 FOR SHARE", s.workspace, provider).Scan(&installed)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrDisabled
		}
		if err != nil {
			return err
		}
		return fn(&Library{tx, s.workspace, provider, tags})
	})
}
