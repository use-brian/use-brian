//go:build workflowlab

package server

import (
	"context"
	"encoding/csv"
	"errors"
	"os"
	"testing"

	"use-brian-v2/backend/actions"
)

// Replay the same compiled drafts without a link. No model, production
// connectors or previous test workspaces are available in these runs.
func TestBrowserReplayNoLinks(t *testing.T) {
	if os.Getenv("TEST_BROWSER_REPLAY") != "1" {
		t.Skip("requires the audited browser2 export and Chromium")
	}
	useBackendDir(t)
	installBrowserFixture(t)
	t.Setenv("BRIAN_DISPATCH_DEMO_URL", "")
	f, err := os.Open("../quality/workflow/records/browser2-links.csv")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	rows, err := csv.NewReader(f).ReadAll()
	if err != nil || len(rows) != 51 {
		t.Fatal("incomplete first-link export", err)
	}
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	for _, row := range rows[1:] {
		t.Run(row[0]+"-"+row[1], func(t *testing.T) {
			req := labRequest{
				Op: "run", Apps: []string{"browser", "crm", "page", "projects"},
				Input: []byte(`{"url":"https://demo.brian.invalid/replay/unlinked"}`),
				Reply: row[2],
			}
			res := labTrial(t.Context(), db, "offline", func(context.Context, string, any) (string, error) {
				return "", errors.New("model unavailable in offline replay")
			}, req)
			chain, ok := res.Result.(actions.ChainResult)
			if res.Error != "" || !ok || !chain.Successful() || len(res.Calls) != 0 || len(chain.Steps) < 2 {
				t.Fatal("failed no-link execution", res.Error)
			}
			for _, step := range chain.Steps[1:] {
				if !step.Skipped {
					t.Fatalf("unexpected action without a link: %s", step.Action)
				}
			}
		})
	}
}
