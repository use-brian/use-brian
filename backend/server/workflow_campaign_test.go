//go:build workflowlab

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"testing"
	"time"

	"use-brian-v2/backend/config"
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/internal/codex"
	"use-brian-v2/backend/plugins/dispatch"
	"use-brian-v2/backend/postgres"
)

type labGroup func(context.Context, string, []*codex.LabCall)

type requestSlot struct {
	slot  int
	call  *codex.LabCall
	ready chan struct{}
}

type groupResult struct {
	labResponse
	WallSeconds float64
}

// At each barrier, every trial has either completed or reached a model call.
// All actual workflow actions still use separate workspaces. Provider access
// stays with the account manager and no thread is reused between Agent calls.
func trialGroup(ctx context.Context, db *postgres.Store, model string, requests []labRequest, batch labGroup) []groupResult {
	slots := make(chan requestSlot)
	results := make([]groupResult, len(requests))
	for i, req := range requests {
		go func() {
			start := time.Now()
			complete := func(ctx context.Context, system string, input any) (string, error) {
				call := &codex.LabCall{Context: ctx, System: system, Input: input}
				slot := requestSlot{i, call, make(chan struct{})}
				slots <- slot
				<-slot.ready
				if call.Answer == "" {
					return "", chat.ErrModel
				}
				return call.Answer, nil
			}
			results[i].labResponse = labTrial(ctx, db, model, complete, req)
			results[i].WallSeconds = time.Since(start).Seconds()
			slots <- requestSlot{slot: i}
		}()
	}
	for remaining := len(requests); remaining > 0; {
		var waiting []requestSlot
		var jobs []*codex.LabCall
		for len(waiting) < remaining {
			s := <-slots
			if s.call == nil {
				remaining--
				continue
			}
			waiting = append(waiting, s)
			jobs = append(jobs, s.call)
		}
		if len(waiting) == 0 {
			break
		}
		batch(ctx, model, jobs)
		for _, s := range waiting {
			close(s.ready)
		}
	}
	return results
}

func TestWorkflowCampaign(t *testing.T) {
	name := os.Getenv("TEST_WORKFLOW_CAMPAIGN")
	if name == "" {
		t.Skip("live follow-up evaluation only")
	}
	qualification := name == "qualification1" || regexp.MustCompile(`^mcp[1-9][0-9]*$`).MatchString(name)
	web := regexp.MustCompile(`^browser[1-9][0-9]*$`).MatchString(name)
	if name != "difficulty" && name != "external" && !qualification && !web {
		t.Fatal("unknown campaign")
	}
	useBackendDir(t)
	if err := config.LoadEnvironment(); err != nil {
		t.Fatal(err)
	}
	if web {
		installBrowserFixture(t)
	}
	if web && !dispatch.Enabled() {
		t.Fatal("requires isolated browser and sandbox tools")
	}
	if (qualification || name == "external") && !dispatch.Enabled() {
		t.Fatal("requires local demo deployment")
	}
	d, err := loadDeployment()
	if err != nil || d.provider == nil {
		t.Fatal("Outpost required")
	}
	defer d.provider.Close()
	m, ok := d.provider.(*codex.Manager)
	if !ok || m.Model() == "" {
		t.Fatal("select a Codex model")
	}
	model := m.Model()
	preview := os.Getenv("LAB_PREVIEW") == "1"
	if preview {
		go func() {
			if err := serveDeployment(d); err != nil {
				panic(err)
			}
		}()
	}
	// Release temporary schemas when the run finishes, even in preview mode.
	t.Run("evaluate", func(t *testing.T) {
		_, open := isolatedDatabase(t)
		db := open()
		defer db.Close()
		script := "campaign.py"
		if web {
			script = "browser_campaign.py"
		}
		if qualification {
			script = "qualification.py"
		}
		cmd := exec.CommandContext(t.Context(), "python3", "-u", script, name, os.Getenv("LAB_DRAFTS_PER_LEVEL"))
		cmd.Dir = "../quality/workflow"
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LAB_MODEL=" + model, "PYTHONDONTWRITEBYTECODE=1"}
		cmd.Stderr = os.Stderr
		reader, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		writer, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err = cmd.Start(); err != nil {
			t.Fatal(err)
		}
		dec, enc := json.NewDecoder(reader), json.NewEncoder(writer)
		for {
			var requests []labRequest
			err = dec.Decode(&requests)
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
			if len(requests) < 1 || len(requests) > codex.MaxLabBatch {
				t.Fatal("invalid batch size")
			}
			result := trialGroup(t.Context(), db, model, requests, m.LabBatch)
			if err = enc.Encode(result); err != nil {
				t.Fatal(err)
			}
		}
		writer.Close()
		if err = cmd.Wait(); err != nil {
			t.Fatal(err)
		}
	})
	fmt.Fprintln(os.Stderr, "Evaluation finished", name, "failed", t.Failed())
	if preview {
		select {}
	}
}

func TestTrialGroup(t *testing.T) {
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	jobs := []labRequest{
		{Op: "prepare", Apps: []string{"projects"}, System: "first", Format: "guided", Requirement: "create task"},
		{Op: "run", Apps: []string{"projects"}, Reply: `{"name":"case","trigger":"message","actions":["createTask"]}`, Input: []byte(`{"title":"first task"}`)},
		{Op: "run", Apps: []string{"projects"}, Reply: `{"name":"other","trigger":"message","actions":["listTasks"]}`, Input: []byte("{}")},
		{Op: "review", System: "reviewer", Input: json.RawMessage("{}")},
		{Op: "run", Apps: []string{"projects"}, Reply: `{"name":"double","trigger":"message","actions":["agent","agent"],"agentInstructions":{"1":"a","2":"b"}}`, Input: []byte("{}")},
	}
	groups := []int{}
	results := trialGroup(t.Context(), db, "fixture", jobs, func(_ context.Context, _ string, calls []*codex.LabCall) {
		groups = append(groups, len(calls))
		for _, c := range calls {
			switch c.System {
			case "first":
				c.Answer = jobs[1].Reply
			case "reviewer":
				c.Answer = "reviewed"
			default:
				c.Answer = "hello"
			}
		}
	})
	for _, r := range results {
		if r.Error != "" || r.Failed {
			t.Fatal(r.Error)
		}
	}
	raw, _ := json.Marshal(results[2].Result)
	if fmt.Sprint(groups) != "[3 1]" || results[3].Reply != "reviewed" || string(raw) != `{"steps":[{"action":"listTasks","result":{"items":[]},"success":true}]}` || len(results[4].Calls) != 2 {
		t.Fatal(groups, string(raw))
	}
}
