package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"

	"use-brian-v2/backend/actions"
)

const maxResponse = 1 << 20

type bearerTransport struct{ token string }

func (t bearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if t.token != "" {
		req = req.Clone(req.Context())
		req.Header.Set("Authorization", "Bearer "+t.token)
	}
	resp, err := http.DefaultTransport.RoundTrip(req)
	if err == nil {
		resp.Body = http.MaxBytesReader(nil, resp.Body, maxResponse)
	}
	return resp, err
}

func (d Definition) callAPI(ctx context.Context, client *http.Client, args actions.Object, key string) (actions.Object, error) {
	var body io.Reader
	if d.Method != "GET" {
		data, err := json.Marshal(args)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, d.Method, d.URL, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if d.Method == "GET" {
		query := req.URL.Query()
		for name, raw := range args {
			value := string(raw)
			switch raw[0] {
			case '"':
				if json.Unmarshal(raw, &value) != nil {
					return nil, ErrInput
				}
			case '[', '{', 'n':
				return nil, ErrInput
			}
			query.Set(name, value)
		}
		req.URL.RawQuery = query.Encode()
	} else {
		req.Header.Set("Content-Type", "application/json")
		if key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, ErrCall
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return actions.Object{}, nil
	}
	return object(data)
}

func object(data []byte) (actions.Object, error) {
	data = bytes.TrimSpace(data)
	if len(data) > maxResponse || !json.Valid(data) {
		return nil, ErrCall
	}
	if data[0] != '{' {
		return actions.Object{"value": data}, nil
	}
	var out actions.Object
	err := json.Unmarshal(data, &out)
	return out, err
}
