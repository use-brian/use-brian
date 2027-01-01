package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/workflow"
)

func TestCountAction(t *testing.T) {
	t.Setenv("WORKFLOW_SIGNING_SECRET", "")
	t.Setenv("WORKFLOW_NOTIFY_URL", "")
	handler := routes(nil)
	for _, tc := range []struct {
		trigger string
		want    int
	}{{"message", 1}, {"webhook", 1}, {"message", 2}} {
		rec := postEvent(handler, `{"trigger":"`+tc.trigger+`","action":"count"}`, "")
		var response struct {
			Action string
			Result struct{ Count int }
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if rec.Code != http.StatusOK || response.Action != "count" || response.Result.Count != tc.want {
			t.Fatalf("unexpected count response %d %s", rec.Code, rec.Body)
		}
	}
	for _, name := range []string{"notify", "unknown"} {
		rec := postEvent(handler, `{"trigger":"message","action":"`+name+`"}`, "")
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("action %s: unexpected status %d", name, rec.Code)
		}
	}
}

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestNotifyAction(t *testing.T) {
	const destination = "https://receiver.example/events"
	const body = `{"trigger":"message","action":"notify",
		"data":{"text":"hello","url":"https://ignored.example"},
		"metadata":{"timestamp":"2026-01-02T03:04:05Z",
			"user":{"id":"u1","name":"Sam","email":"sam@example.org"}}}`
	secret := []byte("test-only")
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(body))
	signature := "sha256=" + hex.EncodeToString(mac.Sum(nil))

	for _, tc := range []struct {
		name         string
		status, want int
	}{
		{"delivered", http.StatusAccepted, http.StatusOK},
		{"redirect", http.StatusTemporaryRedirect, http.StatusBadGateway},
		{"unavailable", http.StatusServiceUnavailable, http.StatusBadGateway},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			notify := actions.NewNotifier(destination, transportFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				defer r.Body.Close()
				if r.Method != http.MethodPost || r.URL.String() != destination ||
					r.Header.Get("Content-Type") != "application/json" || r.Header.Get("X-Event-Signature") != "" {
					t.Fatalf("unexpected outbound request %s %s %v", r.Method, r.URL, r.Header)
				}
				if _, ok := r.Context().Deadline(); !ok {
					t.Error("missing delivery timeout")
				}
				var sent workflow.Event
				decoder := json.NewDecoder(r.Body)
				decoder.DisallowUnknownFields()
				if err := decoder.Decode(&sent); err != nil {
					t.Fatal(err)
				}
				if sent.Action != "" || sent.Trigger != workflow.TriggerMessage ||
					sent.Metadata.User == nil || *sent.Metadata.User != (workflow.User{ID: "u1"}) ||
					sent.Metadata.Timestamp.Format(time.RFC3339) != "2026-01-02T03:04:05Z" ||
					string(sent.Data) != `{"text":"hello","url":"https://ignored.example"}` {
					t.Fatalf("unexpected payload: %+v", sent)
				}
				resp := httptest.NewRecorder()
				resp.Header().Set("Location", "https://redirect.example")
				resp.WriteHeader(tc.status)
				return resp.Result(), nil
			}))
			handler := receiveEvent(nil, secret, map[string]actions.Workflow{
				"notify": actions.Once(func(ctx context.Context, event workflow.Event) (actions.Result, error) {
					if event.Metadata.Signature != signature || event.Metadata.User.Email != "sam@example.org" {
						t.Fatal("action missing verified event metadata")
					}
					return notify(ctx, event)
				}),
			})
			if rec := postEvent(handler, body, ""); rec.Code != http.StatusUnauthorized || calls != 0 {
				t.Fatal("unsigned event reached the action")
			}
			rec := postEvent(handler, body, signature)
			if rec.Code != tc.want || calls != 1 {
				t.Fatalf("got %d and %d calls, want %d and one call", rec.Code, calls, tc.want)
			}
			if tc.want == http.StatusOK && !strings.Contains(rec.Body.String(), `"statusCode":202`) {
				t.Fatalf("missing delivery result: %s", rec.Body)
			}
		})
	}
}

func TestNotificationRetryKey(t *testing.T) {
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","action":"notify","runID":"untrusted"}`))
	if err != nil || event.RunID != "" {
		t.Fatalf("unexpected run ID from sender: %q, %v", event.RunID, err)
	}
	var keys []string
	notify := actions.NewNotifier("https://receiver.example", transportFunc(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		keys = append(keys, r.Header.Get("Idempotency-Key"))
		return httptest.NewRecorder().Result(), nil
	}))
	for _, id := range []string{"original", "original", "separate"} {
		event.RunID = id
		if _, err := notify.Run(t.Context(), event); err != nil {
			t.Fatal(err)
		}
	}
	if len(keys) != 3 || keys[0] == "" || keys[0] != keys[1] || keys[1] == keys[2] {
		t.Fatalf("unexpected idempotency keys: %v", keys)
	}
	keys = nil
	step := actions.Step{Name: "notify", Action: notify}
	chain := actions.Sequence(step, step)
	for range 2 {
		if _, err := chain.Run(t.Context(), event); err != nil {
			t.Fatal(err)
		}
	}
	if len(keys) != 4 || keys[0] == keys[1] || keys[0] != keys[2] || keys[1] != keys[3] {
		t.Fatalf("expected a stable key per step: %v", keys)
	}
}

func TestInputMappingsWithRepeatedActions(t *testing.T) {
	handler := receiveEvent(nil, nil, registry.Actions())
	rec := postEvent(handler, `{
		"trigger": "message",
		"actions": ["trim", "uppercase", "trim"],
		"data": {"text": "  Hello  ", "subject": "welcome", "internal": true},
		"inputMappings": {
			"2": {"text": {"step": 1, "field": "subject"}},
			"3": {
				"text": {"step": 1, "field": "text"},
				"title": {"step": 2, "field": "text"}
			}
		}
	}`, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"result":{"text":"Hello","title":"WELCOME"}`) {
		t.Fatalf("unexpected result %d %s", rec.Code, rec.Body)
	}
}

func TestActionChainHTTP(t *testing.T) {
	handlers := registry.Actions()
	var calls int
	handlers["notify"] = actions.Once(actions.NewNotifier("https://receiver.example", transportFunc(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		calls++
		var sent workflow.Event
		if err := json.NewDecoder(r.Body).Decode(&sent); err != nil {
			t.Fatal(err)
		}
		if string(sent.Data) != `{"id":9007199254740993,"text":"HELLO"}` || sent.Metadata.User.ID != "u1" ||
			sent.Action != "" || sent.Actions != nil {
			t.Fatalf("wrong outgoing payload: %+v %s", sent, sent.Data)
		}
		return httptest.NewRecorder().Result(), nil
	})))
	handler := receiveEvent(nil, nil, handlers)
	for _, body := range []string{
		`{"trigger":"message","actions":[]}`,
		`{"trigger":"message","actions":["notify","unknown"]}`,
		`{"trigger":"message","actions":["notify"],"action":"count"}`,
		`{"trigger":"message","actions":["trim","notify"],"data":{"text":42}}`,
		`{"trigger":"message","action":"notify","inputMappings":{"2":{"text":{"step":1,"field":"name"}}}}`,
		`{"trigger":"message","actions":["notify","trim"],"inputMappings":{"3":{"text":{"step":1,"field":"name"}}}}`,
		`{"trigger":"message","actions":["notify","trim"],"inputMappings":{"2":null}}`,
		`{"trigger":"message","actions":["notify","trim"],"inputMappings":{"2":{"text":{"step":1,"path":"bad"}}}}`,
		`{"trigger":"message","actions":["trim","notify"],"data":{"text":"ok","list":[]},"inputMappings":{"2":{"text":{"step":1,"path":"/list/0"}}}}`,
		`{"trigger":"message","actions":["notify","trim"],"inputMappings":{"2":{"text":{"step":2,"field":"name"}}}}`,
		`{"trigger":"message","actions":["trim","notify"],"data":{"text":"ok"},"inputMappings":{"2":{"text":{"step":1,"field":"missing"}}}}`,
	} {
		if rec := postEvent(handler, body, ""); rec.Code != http.StatusBadRequest || calls != 0 {
			t.Fatalf("invalid chain %s: status %d calls %d", body, rec.Code, calls)
		}
	}
	rec := postEvent(handler, `{"trigger":"message","actions":["trim","uppercase","notify"],
		"data":{"text":" hello ","id":9007199254740993},"metadata":{"user":{"id":"u1"}}}`, "")
	var response struct {
		Result actions.DeliveryResult
		Steps  []actions.StepResult
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusOK || calls != 1 || response.Result.StatusCode != 200 || len(response.Steps) != 3 ||
		response.Steps[0].Action != "trim" || !response.Steps[2].Success {
		t.Fatalf("unexpected chain response %d %s", rec.Code, rec.Body)
	}
}
