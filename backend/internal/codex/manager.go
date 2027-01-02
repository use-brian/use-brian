package codex

import (
	"context"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"use-brian-v2/backend/internal/chat"
)

type Status struct {
	LoginID   string   `json:"loginId,omitempty"`
	Connected bool     `json:"connected"`
	EmailHint string   `json:"emailHint,omitempty"`
	Plan      string   `json:"plan,omitempty"`
	Models    []string `json:"models,omitempty"`
	Model     string   `json:"model,omitempty"`
	Pending   bool     `json:"pending"`
}
type Login struct {
	ID   string `json:"loginId"`
	URL  string `json:"url"`
	Code string `json:"userCode,omitempty"`
}

var ErrInvalid = errors.New("invalid Codex selection")
var label = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$`)
var userCode = regexp.MustCompile(`^[A-Za-z0-9-]{4,32}$`)

type session interface {
	call(context.Context, string, any, any) error
	completion() *completion
	infer(context.Context, string, string, any) (string, error)
	close()
}

func (p *peer) completion() *completion { return p.login }

// One dedicated credential home per installation. Keep authentication
// serialized, including refreshes of the same rotating OAuth credential.
type Manager struct {
	open      func(context.Context, bool) (session, error)
	selection string
	model     atomic.Pointer[string]
	gate      chan struct{}
	pending   session
	loginID   string
	timer     *time.Timer
}

func New(root, binary string) (*Manager, error) {
	if !filepath.IsAbs(root) {
		return nil, ErrUnavailable
	}
	home := filepath.Join(root, "codex-home")
	if os.MkdirAll(home, 0700) != nil {
		return nil, ErrUnavailable
	}
	for _, dir := range []string{root, home} {
		stat, err := os.Lstat(dir)
		if err != nil || !stat.IsDir() || stat.Mode().Perm()&0077 != 0 {
			return nil, ErrUnavailable
		}
	}
	home, err := filepath.EvalSymlinks(home)
	if err != nil {
		return nil, ErrUnavailable
	}
	m := &Manager{selection: filepath.Join(root, "model"), gate: make(chan struct{}, 1)}
	m.open = func(ctx context.Context, inference bool) (session, error) { return start(ctx, binary, home, inference) }
	raw, err := os.ReadFile(m.selection)
	if err != nil && !os.IsNotExist(err) {
		return nil, ErrUnavailable
	}
	model := string(raw)
	if model != "" && !label.MatchString(model) {
		return nil, ErrUnavailable
	}
	m.model.Store(&model)
	return m, nil
}

func (m *Manager) enter(ctx context.Context) bool {
	select {
	case m.gate <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}
func (m *Manager) leave() { <-m.gate }
func (m *Manager) clear() {
	if m.pending != nil {
		m.timer.Stop()
		m.pending.close()
		m.pending = nil
		m.loginID = ""
	}
}
func (m *Manager) Close() {
	m.enter(context.Background())
	defer m.leave()
	m.clear()
}

func trusted(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || (u.Port() != "" && u.Port() != "443") || strings.ContainsAny(raw, "\\\r\n\t") {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "openai.com" || strings.HasSuffix(host, ".openai.com") || host == "chatgpt.com" || strings.HasSuffix(host, ".chatgpt.com")
}

func (m *Manager) Login(ctx context.Context, device bool) (Login, error) {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	if !m.enter(ctx) {
		return Login{}, ErrUnavailable
	}
	defer m.leave()
	if m.pending != nil || m.Model() != "" {
		return Login{}, ErrInvalid
	}
	p, err := m.open(ctx, false)
	if err != nil {
		return Login{}, ErrUnavailable
	}
	defer func() {
		if m.pending == nil {
			p.close()
		}
	}()
	var account struct{ Account *struct{ Type string } }
	if p.call(ctx, "account/read", map[string]bool{"refreshToken": false}, &account) != nil || account.Account != nil {
		return Login{}, ErrUnavailable
	}
	args := map[string]any{"type": "chatgpt", "appBrand": "chatgpt", "useHostedLoginSuccessPage": true}
	if device {
		args = map[string]any{"type": "chatgptDeviceCode"}
	}
	var result struct{ Type, LoginID, AuthURL, VerificationURL, UserCode string }
	if p.call(ctx, "account/login/start", args, &result) != nil || result.Type != args["type"] || !label.MatchString(result.LoginID) {
		return Login{}, ErrUnavailable
	}
	login := Login{ID: result.LoginID, URL: result.AuthURL}
	if device {
		login.URL, login.Code = result.VerificationURL, result.UserCode
		if !userCode.MatchString(login.Code) {
			return Login{}, ErrUnavailable
		}
	}
	if !trusted(login.URL) {
		return Login{}, ErrUnavailable
	}
	m.pending, m.loginID = p, login.ID
	m.timer = time.AfterFunc(10*time.Minute, func() {
		m.enter(context.Background())
		defer m.leave()
		if m.pending == p {
			m.clear()
		}
	})
	return login, nil
}

func readStatus(ctx context.Context, p session) (Status, error) {
	var response struct {
		Account *struct{ Type, Email, PlanType string }
	}
	if p.call(ctx, "account/read", map[string]bool{"refreshToken": false}, &response) != nil {
		return Status{}, ErrUnavailable
	}
	a := response.Account
	if a == nil {
		return Status{}, nil
	}
	if a.Type != "chatgpt" {
		return Status{}, ErrUnavailable
	}
	status := Status{Connected: true}
	if label.MatchString(a.PlanType) {
		status.Plan = a.PlanType
	}
	if local, domain, ok := strings.Cut(a.Email, "@"); ok && local != "" && label.MatchString(domain) {
		status.EmailHint = string([]rune(local)[0]) + "***@" + domain
	}
	var cursor string
	for page := 0; page < 10; page++ {
		params := map[string]any{"limit": 100, "includeHidden": false}
		if cursor != "" {
			params["cursor"] = cursor
		}
		var list struct {
			Data []struct {
				Model  string
				Hidden bool
			}
			NextCursor string
		}
		if p.call(ctx, "model/list", params, &list) != nil {
			return Status{}, ErrUnavailable
		}
		for _, entry := range list.Data {
			if !entry.Hidden && label.MatchString(entry.Model) && !slices.Contains(status.Models, entry.Model) {
				status.Models = append(status.Models, entry.Model)
			}
		}
		cursor = list.NextCursor
		if cursor == "" {
			return status, nil
		}
	}
	return Status{}, ErrUnavailable
}

func (m *Manager) status(ctx context.Context) (Status, error) {
	p := m.pending
	if p == nil {
		var err error
		p, err = m.open(ctx, false)
		if err != nil {
			return Status{}, ErrUnavailable
		}
		defer p.close()
	}
	s, err := readStatus(ctx, p)
	if err != nil {
		m.clear()
		return Status{}, err
	}
	if m.pending != nil {
		c := p.completion()
		if s.Connected || c != nil && c.LoginID == m.loginID && !c.Success {
			m.clear()
		} else {
			s.Pending = true
			s.LoginID = m.loginID
		}
	}
	s.Model = m.Model()
	return s, nil
}

func (m *Manager) Status(ctx context.Context) (Status, error) {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	if !m.enter(ctx) {
		return Status{}, ErrUnavailable
	}
	defer m.leave()
	return m.status(ctx)
}

func (m *Manager) Cancel(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	if !m.enter(ctx) {
		return ErrUnavailable
	}
	defer m.leave()
	if m.pending == nil || id != m.loginID {
		return ErrInvalid
	}
	defer m.clear()
	var out struct{}
	return m.pending.call(ctx, "account/login/cancel", map[string]string{"loginId": id}, &out)
}

func (m *Manager) Model() string { return *m.model.Load() }

func (m *Manager) persist(model string) error {
	tmp, err := os.CreateTemp(filepath.Dir(m.selection), ".model-*")
	if err != nil {
		return ErrUnavailable
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.WriteString(model)
	if tmp.Close() != nil || err != nil || os.Rename(tmp.Name(), m.selection) != nil {
		return ErrUnavailable
	}
	m.model.Store(&model)
	return nil
}

func (m *Manager) Select(ctx context.Context, model string) error {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	if !m.enter(ctx) {
		return ErrUnavailable
	}
	defer m.leave()
	if model != "" {
		s, err := m.status(ctx)
		if err != nil {
			return err
		}
		if !s.Connected || !slices.Contains(s.Models, model) {
			return ErrInvalid
		}
	}
	return m.persist(model)
}

func (m *Manager) Logout(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	if !m.enter(ctx) {
		return ErrUnavailable
	}
	defer m.leave()
	m.clear()
	p, err := m.open(ctx, false)
	if err != nil {
		return ErrUnavailable
	}
	defer p.close()
	var out struct{}
	if p.call(ctx, "account/logout", struct{}{}, &out) != nil {
		return ErrUnavailable
	}
	return m.persist("")
}

// Bind the selected model for this run. Do not retry a failed request on
// another provider, which could disclose its input to a different endpoint.
func (m *Manager) Completion() (string, chat.Complete) {
	model := m.Model()
	if model == "" {
		return "", nil
	}
	return model, func(ctx context.Context, system string, input any) (string, error) {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		if !m.enter(ctx) {
			return "", chat.ErrModel
		}
		defer m.leave()
		if model != m.Model() {
			return "", chat.ErrModel
		}
		s, err := m.status(ctx)
		if err != nil || !s.Connected || !slices.Contains(s.Models, model) {
			return "", chat.ErrModel
		}
		p, err := m.open(ctx, true)
		if err != nil {
			return "", chat.ErrModel
		}
		defer p.close()
		text, err := p.infer(ctx, model, system, input)
		if err != nil {
			return "", chat.ErrModel
		}
		return text, nil
	}
}
