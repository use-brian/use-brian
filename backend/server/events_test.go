package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"use-brian-v2/backend/runner"
)

func postEvent(handler http.Handler, body, signature string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/api/events", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if signature != "" {
		req.Header.Set("X-Event-Signature", signature)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestEventTriggers(t *testing.T) {
	t.Setenv("WORKFLOW_SIGNING_SECRET", "")
	handler := routes(nil)
	for _, trigger := range []string{"webhook", "message", "schedule"} {
		t.Run(trigger, func(t *testing.T) {
			body := `{"trigger":"` + trigger + `","data":{"demoStart":2,"demoTarget":16,"payload":{"id":"a"}},
				"metadata":{"user":{"id":"private-user"},"timestamp":"2026-01-02T03:04:05Z"}}`
			rec := postEvent(handler, body, "")
			if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "private-user") {
				t.Fatalf("unexpected response %d %s", rec.Code, rec.Body)
			}
			var result struct {
				Trigger   string
				Timestamp string
				Attempts  []runner.DemoAttempt
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			want := []runner.DemoAttempt{{Event: 2, Action: 4, Eval: false}, {Event: 3, Action: 9, Eval: false}, {Event: 4, Action: 16, Eval: true}}
			if result.Trigger != trigger || result.Timestamp != "2026-01-02T03:04:05Z" ||
				!slices.Equal(result.Attempts, want) {
				t.Fatalf("unexpected result: %+v", result)
			}
		})
	}
}

func TestEventSignatures(t *testing.T) {
	const secret = "test-only"
	const body = `{"trigger":"webhook", "data":{"id":42}}`
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(body))
	signature := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	t.Setenv("WORKFLOW_SIGNING_SECRET", secret)
	handler := routes(nil)
	for _, tc := range []struct {
		name, body, signature string
		want                  int
	}{
		{"signed", body, signature, http.StatusOK},
		{"missing", body, "", http.StatusUnauthorized},
		{"malformed", body, "invalid", http.StatusUnauthorized},
		{"altered", body + " ", signature, http.StatusUnauthorized},
		{"verify before decode", "{", signature, http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := postEvent(handler, tc.body, tc.signature)
			if rec.Code != tc.want || strings.Contains(rec.Body.String(), signature) {
				t.Fatalf("unexpected response %d %s", rec.Code, rec.Body)
			}
		})
	}
	if rec := postEvent(receiveEvent(nil, nil, nil), body, signature); rec.Code != http.StatusUnauthorized {
		t.Errorf("accepted unverifiable signature: %d", rec.Code)
	}
}

func TestInvalidEvent(t *testing.T) {
	handler := receiveEvent(nil, nil, nil)
	for _, body := range []string{
		`{`, `{}`, `{"trigger":"unknown"}`, `{"trigger":"message","data":[]}`,
		`{"trigger":"schedule","metadata":{"timestamp":"yesterday"}}`,
		`{"trigger":"webhook","data":{"demoStart":-1}}`,
		`{"trigger":"message","data":{"demoTarget":26}}`,
	} {
		if rec := postEvent(handler, body, ""); rec.Code != http.StatusBadRequest {
			t.Errorf("body %s: unexpected status %d", body, rec.Code)
		}
	}
	if rec := postEvent(handler, strings.Repeat(" ", 1<<20+1), ""); rec.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("oversized event: unexpected status %d", rec.Code)
	}
}
