package actions

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"time"

	"use-brian-v2/backend/workflow"
)

type DeliveryResult struct {
	StatusCode int `json:"statusCode"`
}

func (r DeliveryResult) Successful() bool { return r.StatusCode >= 200 && r.StatusCode < 300 }

// NewNotifier posts to the configured destination only. Incoming event fields
// cannot override the target, headers, or method.
func NewNotifier(destination string, transport http.RoundTripper) Action {
	client := &http.Client{
		Transport: transport,
		Timeout:   5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return func(ctx context.Context, event workflow.Event) (Result, error) {
		metadata := workflow.Metadata{Timestamp: event.Metadata.Timestamp}
		if user := event.Metadata.User; user != nil {
			metadata.User = &workflow.User{ID: user.ID}
		}
		body, err := json.Marshal(workflow.Event{
			Trigger:  event.Trigger,
			Data:     event.Data,
			Metadata: metadata,
		})
		if err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, destination, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		if key := event.IdempotencyKey(); key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		return DeliveryResult{StatusCode: resp.StatusCode}, nil
	}
}
