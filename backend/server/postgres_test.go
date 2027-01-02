package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/workflow"
)

func testDatabase(t *testing.T) (*pgx.Conn, func() *postgres.Store) {
	t.Helper()
	t.Setenv("WORKFLOW_SIGNING_SECRET", "")
	return isolatedDatabase(t)
}

func isolatedDatabase(t *testing.T) (*pgx.Conn, func() *postgres.Store) {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL to test PostgreSQL")
	}
	ctx := t.Context()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close(context.Background()) })
	schema := fmt.Sprintf("brian_test_%d", time.Now().UnixNano())
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE") })
	if _, err := conn.Exec(ctx, "SET search_path TO "+schema); err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	open := func() *postgres.Store {
		t.Helper()
		db, err := postgres.Open(ctx, u.String())
		if err != nil {
			t.Fatal(err)
		}
		return db
	}
	return conn, open
}

func TestPostgresWorkflows(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	handler := routes(db)
	rec := postEvent(handler, `{"trigger":"message","data":{"demoTarget":16},"metadata":{"user":{"id":"u1"},"signature":"ignored"}}`, "")
	id := rec.Header().Get("X-Workflow-Run-ID")
	if rec.Code != http.StatusOK || id == "" {
		t.Fatalf("missing run: %d %s", rec.Code, rec.Body)
	}
	bad := postEvent(handler, `{"trigger":"webhook","data":{"demoTarget":0}}`, "")
	if bad.Code != http.StatusBadRequest {
		t.Fatal(bad.Body)
	}
	demo := httptest.NewRecorder()
	handler.ServeHTTP(demo, httptest.NewRequest(http.MethodPost, "/api/workflows/demo", nil))
	if demo.Code != http.StatusOK || demo.Header().Get("X-Workflow-Run-ID") == "" {
		t.Fatalf("demo not recorded: %d %s", demo.Code, demo.Body)
	}
	const count = `{"trigger":"schedule","action":"count"}`
	if first := postEvent(handler, count, ""); !strings.Contains(first.Body.String(), `"count":1`) {
		t.Fatal(first.Body)
	}
	db.Close()
	reopened := open()
	defer reopened.Close()
	if second := postEvent(routes(reopened), count, ""); !strings.Contains(second.Body.String(), `"count":2`) {
		t.Fatal(second.Body)
	}
	var saved bool
	err := conn.QueryRow(ctx, `
		SELECT status = 'succeeded' AND finished_at IS NOT NULL
			AND event #>> '{metadata,user,id}' = 'u1'
			AND NOT (event->'metadata' ? 'signature')
			AND event #>> '{data,demoTarget}' = '16'
			AND jsonb_array_length(history) = 4
			AND history #>> '{0,action,square}' = '1'
			AND history #>> '{1,eval,feedback,increment}' = '1'
			AND history #>> '{3,eval,passed}' = 'true'
		FROM workflow_runs WHERE id = $1`, id).Scan(&saved)
	if err != nil || !saved {
		t.Fatalf("incomplete history: %v", err)
	}
	err = conn.QueryRow(ctx, `
		SELECT status = 'failed' AND history #>> '{0,failedStage}' = 'eval'
		FROM workflow_runs WHERE id = $1`, bad.Header().Get("X-Workflow-Run-ID")).Scan(&saved)
	if err != nil || !saved {
		t.Fatalf("missing failed evaluation: %v", err)
	}
}

func TestPostgresRecovery(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","data":{"demoTarget":16},"metadata":{"user":{"id":"u1"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	event.Metadata.Signature = "verified-test-value"
	var id string
	func() {
		run, err := db.Start(ctx, event, runner.DemoLimit)
		if err != nil {
			t.Fatal(err)
		}
		defer run.Close()
		id = run.ID
		interrupt := errors.New("interrupted after commit")
		save := func(ctx context.Context, entry workflow.Iteration, terminal bool) error {
			if err := run.Save(ctx, entry, terminal); err != nil {
				return err
			}
			// A separate connection must see this commit before Event is called again.
			var n int
			if err := conn.QueryRow(ctx, "SELECT jsonb_array_length(history) FROM workflow_runs WHERE id=$1 AND status='running'", id).Scan(&n); err != nil || n != entry.Attempt {
				t.Fatalf("checkpoint %d: saw %d entries: %v", entry.Attempt, n, err)
			}
			if n == 2 {
				return interrupt
			}
			return nil
		}
		if _, err := runner.DemoWorkflow(ctx, event, runner.DemoLimit, workflow.Progress{Save: save}); !errors.Is(err, interrupt) {
			t.Fatalf("expected interruption: %v", err)
		}
		if other, err := db.Claim(ctx, id); err != nil || other != nil {
			if other != nil {
				other.Close()
			}
			t.Fatalf("active run was not protected: %v", err)
		}
	}()
	db.Close()

	restarted := open()
	defer restarted.Close()
	func() {
		run, err := restarted.Claim(ctx, id)
		if err != nil || run == nil {
			t.Fatalf("checkpoint missing: %v", err)
		}
		defer run.Close()
		if run.Event.Metadata.Signature != event.Metadata.Signature ||
			!run.Event.Metadata.Timestamp.Equal(event.Metadata.Timestamp) || run.Event.Metadata.User.ID != "u1" {
			t.Fatal("recovered event metadata changed")
		}
		if err := run.Save(ctx, workflow.Iteration{Attempt: 2}, false); err == nil {
			t.Fatal("duplicate checkpoint accepted")
		}
	}()
	for range 2 {
		if err := runner.RecoverPending(ctx, restarted, registry.Actions()); err != nil {
			t.Fatal(err)
		}
	}
	var resumed bool
	err = conn.QueryRow(ctx, `
		SELECT status = 'succeeded' AND pending_signature IS NULL
			AND jsonb_array_length(history) = 4
			AND history #>> '{0,action,square}' = '1'
			AND history #>> '{1,action,square}' = '4'
			AND history #>> '{2,attempt}' = '3'
			AND history #>> '{2,action,square}' = '9'
			AND history #>> '{3,action,square}' = '16'
			AND history #>> '{3,eval,passed}' = 'true'
		FROM workflow_runs WHERE id = $1`, id).Scan(&resumed)
	if err != nil || !resumed {
		t.Fatalf("incorrect recovery: %v", err)
	}
}

func TestPostgresCounterRecovery(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"schedule","action":"count"}`))
	if err != nil {
		t.Fatal(err)
	}
	run, err := db.Start(ctx, event, 1)
	if err != nil {
		t.Fatal(err)
	}
	_, err = run.Increment(ctx, event.Trigger)
	run.Close() // Stop before committing the iteration.
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := runner.RecoverPending(ctx, db, registry.Actions()); err != nil {
			t.Fatal(err)
		}
	}
	var countedOnce bool
	err = conn.QueryRow(ctx, `
		SELECT total=1 AND status='succeeded' AND history #>> '{0,action,count}'='1'
		FROM workflow_runs CROSS JOIN workflow_counts WHERE id=$1`, run.ID).Scan(&countedOnce)
	if err != nil || !countedOnce {
		t.Fatalf("counter commit: %v", err)
	}
}

func TestPostgresChainRecovery(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","actions":["trim","uppercase","count","count"],"data":{"text":" hello "}}`))
	if err != nil {
		t.Fatal(err)
	}
	run, err := db.Start(ctx, event, 1)
	if err != nil {
		t.Fatal(err)
	}
	run.Close()
	for range 2 {
		if err := runner.RecoverPending(ctx, db, registry.Actions()); err != nil {
			t.Fatal(err)
		}
	}
	var saved bool
	err = conn.QueryRow(ctx, `
		SELECT status='succeeded' AND jsonb_array_length(history)=1 AND total=2
		AND event #>> '{data,text}' = ' hello '
		AND history #>> '{0,action,steps,0,result,text}' = 'hello'
		AND history #>> '{0,action,steps,1,result,text}' = 'HELLO'
		AND history #>> '{0,action,steps,2,result,count}' = '1'
		AND history #>> '{0,action,steps,3,result,count}' = '2'
		FROM workflow_runs CROSS JOIN workflow_counts WHERE id=$1`, run.ID).Scan(&saved)
	if err != nil || !saved {
		t.Fatalf("missing step results or repeated count: %v", err)
	}
}
