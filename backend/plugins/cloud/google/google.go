package google

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"use-brian-v2/backend/tools"
)

// Config is supplied by the trusted installation, never by tool arguments.
type Config struct {
	AccessToken  string `json:"accessToken"`
	ClientID     string `json:"clientId,omitempty"`
	ClientSecret string `json:"clientSecret,omitempty"`
	RefreshToken string `json:"refreshToken,omitempty"`
	AllowWrites  bool   `json:"allowWrites"`
}

const (
	maxInput = 1 << 20
	maxBody  = 2 << 20
	maxURL   = 8192
)

var (
	errInput = tools.ErrInput
	errCall  = tools.ErrCall
	errAuth  = errors.New("google: authorization required")
	errWrite = errors.New("google: writes are disabled")
)

type object = map[string]any
type inputs map[string]any

func (a inputs) str(key string) string { s, _ := a[key].(string); return s }

func (a inputs) segment(key string) string { return url.PathEscape(a.str(key)) }

func (a inputs) list(key string) []any { v, _ := a[key].([]any); return v }

func (a inputs) pick(keys ...string) object {
	out := object{}
	for _, k := range keys {
		if v, ok := a[k]; ok {
			out[k] = v
		}
	}
	return out
}

func (a inputs) query(keys ...string) url.Values {
	q := url.Values{}
	for _, k := range keys {
		if s := a.str(k); s != "" {
			q.Set(k, s)
		}
	}
	return q
}

func (a inputs) limit(fallback, maximum int) string {
	if n, ok := a["maxResults"].(int); ok {
		fallback = min(n, maximum)
	}
	return strconv.Itoa(fallback)
}

func parse(info tools.Info, args map[string]json.RawMessage) (inputs, error) {
	a := inputs{}
	remaining := maxInput
	for key, raw := range args {
		remaining -= len(key) + len(raw)
		f, ok := info.InputSpec.Fields[key]
		if !ok || remaining < 0 {
			return nil, errInput
		}
		var v any
		if json.Unmarshal(raw, &v) != nil {
			return nil, errInput
		}
		switch x := v.(type) {
		case string:
			if f.Type != "string" {
				return nil, errInput
			}
			if strings.HasSuffix(key, "Id") || key == "range" {
				if strings.TrimSpace(x) == "" || x == "." || x == ".." || strings.ContainsAny(x, "/\\%\x00\r\n") {
					return nil, errInput
				}
			}
		case float64:
			if f.Type != "integer" || x < 0 || x > 2147483647 || x != float64(int(x)) || key == "maxResults" && x < 1 {
				return nil, errInput
			}
			v = int(x)
		case bool:
			if f.Type != "boolean" {
				return nil, errInput
			}
		case object:
			if f.Type != "object" {
				return nil, errInput
			}
		case []any:
			if f.Type != "array" {
				return nil, errInput
			}
		default:
			return nil, errInput
		}
		a[key] = v
	}
	for _, key := range info.RequiredInputs {
		if a[key] == nil {
			return nil, errInput
		}
		if s, ok := a[key].(string); ok && strings.TrimSpace(s) == "" && key != "content" && key != "replaceText" && key != "body" && key != "subject" {
			return nil, errInput
		}
	}
	return a, nil
}

type session struct {
	ctx       context.Context
	client    *http.Client
	config    Config
	refreshed bool
}

// Call executes a single tool with one deadline for all provider requests.

func Call(ctx context.Context, name string, args map[string]json.RawMessage, config Config) (map[string]any, error) {
	return call(ctx, name, args, config, http.DefaultTransport)
}

func call(ctx context.Context, name string, args map[string]json.RawMessage, config Config, rt http.RoundTripper) (object, error) {
	for _, op := range operations {
		if op.name != name {
			continue
		}
		if op.write && !config.AllowWrites {
			return nil, errWrite
		}
		a, err := parse(op.info(), args)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		s := session{ctx: ctx, config: config, client: &http.Client{Transport: rt, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
		switch {
		case strings.HasPrefix(name, "googleCalendar"):
			return s.calendar(name, a)
		case strings.HasPrefix(name, "googleDrive"):
			return s.drive(name, a)
		case strings.HasPrefix(name, "gmail"):
			return s.gmail(name, a)
		case strings.HasPrefix(name, "googleDocs"):
			return s.docs(name, a)
		case strings.HasPrefix(name, "googleSheets"):
			return s.sheets(name, a)
		case strings.HasPrefix(name, "googleSlides"):
			return s.slides(name, a)
		}
	}
	return nil, errInput
}

func (s *session) refresh() error {
	c := s.config
	if s.refreshed || c.ClientID == "" || c.ClientSecret == "" || c.RefreshToken == "" {
		return errAuth
	}
	s.refreshed = true
	form := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {c.RefreshToken}, "client_id": {c.ClientID}, "client_secret": {c.ClientSecret}}
	data, status, err := s.exchange("POST", "https://oauth2.googleapis.com/token", "application/x-www-form-urlencoded", []byte(form.Encode()), "")
	var result struct {
		Token string `json:"access_token"`
	}
	if err != nil || status != 200 || json.Unmarshal(data, &result) != nil || result.Token == "" {
		return errAuth
	}
	s.config.AccessToken = result.Token
	return nil
}

// Never propagate request URLs, transport errors, or Google error bodies.

func (s *session) exchange(method, endpoint, contentType string, body []byte, token string) ([]byte, int, error) {
	if len(endpoint) > maxURL || len(body) > maxBody || len(token) > 16384 {
		return nil, 0, errInput
	}
	req, err := http.NewRequestWithContext(s.ctx, method, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, 0, errInput
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, 0, errCall
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, resp.StatusCode, nil
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil || len(data) > maxBody {
		return nil, 0, errCall
	}
	return data, resp.StatusCode, nil
}

func (s *session) request(method, endpoint string, q url.Values, contentType string, body []byte) ([]byte, error) {
	if len(q) > 0 {
		endpoint += "?" + q.Encode()
	}
	if s.config.AccessToken == "" {
		if err := s.refresh(); err != nil {
			return nil, err
		}
	}
	for {
		data, status, err := s.exchange(method, endpoint, contentType, body, s.config.AccessToken)
		if err != nil {
			return nil, err
		}
		if status == 401 {
			if err := s.refresh(); err != nil {
				return nil, err
			}
			continue
		}
		if status < 200 || status >= 300 {
			return nil, fmt.Errorf("google: %w (HTTP %d)", errCall, status)
		}
		return data, nil
	}
}

func response(data []byte, err error) (object, error) {
	if err != nil {
		return nil, err
	}
	var out object
	if json.Unmarshal(data, &out) != nil || out == nil || out["error"] != nil {
		return nil, errCall
	}
	return out, nil
}

func (s *session) api(method, endpoint string, q url.Values, body object) (object, error) {
	var data []byte
	var ct string
	if body != nil {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			return nil, errInput
		}
		ct = "application/json"
	}
	return response(s.request(method, endpoint, q, ct, data))
}

func (s *session) batch(endpoint string, requests ...object) (object, error) {
	return s.api("POST", endpoint+":batchUpdate", nil, object{"requests": requests})
}
