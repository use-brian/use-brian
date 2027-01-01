package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

var ErrModel = errors.New("model request failed")

type Complete func(context.Context, string, any) (string, error)

func New(endpoint, model, token string) (Complete, error) {
	u, err := url.Parse(endpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.Fragment != "" || strings.TrimSpace(model) == "" {
		return nil, errors.New("model requires an HTTP(S) chat endpoint and model name")
	}
	client := &http.Client{
		Timeout:       30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return func(ctx context.Context, instruction string, input any) (string, error) {
		content, err := json.Marshal(input)
		if err != nil {
			return "", ErrModel
		}
		body, err := json.Marshal(map[string]any{
			"model": model,
			"messages": []map[string]string{
				{"role": "system", "content": instruction},
				{"role": "user", "content": string(content)},
			},
		})
		if err != nil {
			return "", ErrModel
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return "", ErrModel
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := client.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			return "", ErrModel
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return "", ErrModel
		}
		var response struct {
			Choices []struct {
				Message struct{ Content string }
			}
		}
		raw, err := io.ReadAll(http.MaxBytesReader(nil, resp.Body, 64<<10))
		if err != nil || json.Unmarshal(raw, &response) != nil || len(response.Choices) != 1 {
			return "", ErrModel
		}
		return response.Choices[0].Message.Content, nil
	}, nil
}
