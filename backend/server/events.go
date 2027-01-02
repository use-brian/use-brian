package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"slices"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/planner"
	"use-brian-v2/backend/plugins/browser"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

// rerunEvent accepts only input changes. Rebind named workflows using the
// caller's current permissions. Inline runs keep their resolved action list.
func rerunEvent(ctx context.Context, store *postgres.Store, id string, body []byte) (workflow.Event, error) {
	if store == nil {
		return workflow.Event{}, runner.ErrLibraryUnavailable
	}
	original, err := store.RerunInput(ctx, id)
	if errors.Is(err, postgres.ErrMissing) {
		return workflow.Event{}, postgres.ErrMissing
	}
	if err != nil {
		return workflow.Event{}, runner.ErrLibraryUnavailable
	}
	var edits struct {
		Data     json.RawMessage `json:"data"`
		Metadata json.RawMessage `json:"metadata"`
	}
	if len(bytes.TrimSpace(body)) > 0 {
		if err := decodeStrictObject(body, &edits); err != nil {
			return workflow.Event{}, errors.New("only data and metadata can be changed")
		}
	}
	if edits.Data != nil {
		if edits.Data[0] != '{' {
			return workflow.Event{}, errors.New("data must be a JSON object")
		}
		original.Data = edits.Data
	}
	if edits.Metadata != nil {
		// Metadata is a replacement. Retain the timestamp when it is omitted.
		metadata := workflow.Metadata{Timestamp: original.Metadata.Timestamp}
		if err := decodeStrictObject(edits.Metadata, &metadata); err != nil || metadata.Timestamp.IsZero() {
			return workflow.Event{}, errors.New("metadata must contain only user information and an optional RFC 3339 timestamp")
		}
		original.Metadata = metadata
	}
	return original, nil
}

func decodeStrictObject(body []byte, target any) error {
	body = bytes.TrimSpace(body)
	if len(body) == 0 || body[0] != '{' {
		return errors.New("expected an object")
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(target); err != nil {
		return err
	}
	if dec.Decode(new(any)) != io.EOF {
		return errors.New("unexpected trailing data")
	}
	return nil
}

func receiveEvent(store *postgres.Store, secret []byte, handlers map[string]actions.Workflow) http.HandlerFunc {
	return signedRequest(secret, func(w http.ResponseWriter, r *http.Request, body []byte) {
		var event workflow.Event
		var err error
		if id := r.PathValue("run"); id != "" {
			event, err = rerunEvent(r.Context(), store, id, body)
		} else {
			event, err = workflow.DecodeEvent(body)
		}
		if err != nil {
			switch {
			case errors.Is(err, postgres.ErrMissing):
				http.Error(w, "run not found", http.StatusNotFound)
			default:
				planError(w, err)
			}
			return
		}
		event.Metadata.Signature = r.Header.Get("X-Event-Signature")
		name := r.PathValue("name")
		if name == "" {
			name = event.Workflow
		}
		if name != "" {
			if store == nil {
				http.Error(w, "saved workflows require PostgreSQL", http.StatusServiceUnavailable)
				return
			}
			saved, err := availableWorkflow(r.Context(), store, handlers, name)
			if err != nil {
				workflowStoreError(w, err)
				return
			}
			event, err = saved.Bind(event)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
		}

		serveWorkflow(w, r, store, event, handlers, false)
	})
}

func serveWorkflow(w http.ResponseWriter, r *http.Request, store *postgres.Store, event workflow.Event, handlers map[string]actions.Workflow, demoOnly bool) {
	ctx := r.Context()
	if !event.Matches() {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"status": "filtered", "workflow": event.Workflow})
		return
	}
	event, next, err := runner.ResolvePlan(ctx, store, event, handlers)
	if err != nil {
		planError(w, err)
		return
	}
	handler, _ := runner.Lookup(event, handlers)
	var run *postgres.Run
	if store != nil {
		run, err = store.Start(ctx, event, handler.MaxAttempts, next...)
		if errors.Is(err, postgres.ErrAccess) {
			http.Error(w, err.Error(), 403)
			return
		}
		if err != nil {
			http.Error(w, "cannot start workflow", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("X-Workflow-Run-ID", run.ID)
	}

	result, history, err := runner.Execute(ctx, event, handler, run)
	routedFailure := errors.Is(err, workflow.ErrAttemptsExceeded) && run != nil && run.NextID != ""
	if err != nil && !routedFailure {
		switch {
		case errors.Is(err, browser.ErrDisconnected):
			http.Error(w, browser.ErrDisconnected.Error(), http.StatusConflict)
		case errors.Is(err, browser.ErrBusy):
			http.Error(w, browser.ErrBusy.Error(), http.StatusConflict)
		case errors.Is(err, browser.ErrStopped):
			http.Error(w, browser.ErrStopped.Error(), http.StatusForbidden)
		case errors.Is(err, browser.ErrDomain):
			http.Error(w, browser.ErrDomain.Error(), http.StatusForbidden)
		case errors.Is(err, browser.ErrUnavailable):
			http.Error(w, browser.ErrUnavailable.Error(), http.StatusBadGateway)
		case errors.Is(err, postgres.ErrVersion):
			http.Error(w, postgres.ErrVersion.Error(), http.StatusConflict)
		case errors.Is(err, postgres.ErrMissing):
			http.Error(w, postgres.ErrMissing.Error(), http.StatusNotFound)
		case errors.Is(err, postgres.ErrAccess):
			http.Error(w, postgres.ErrAccess.Error(), 403)
		case errors.Is(err, postgres.ErrDisabled):
			http.Error(w, postgres.ErrDisabled.Error(), http.StatusForbidden)
		case errors.Is(err, planner.ErrDraft):
			http.Error(w, planner.ErrDraft.Error(), http.StatusBadRequest)
		case errors.Is(err, planner.ErrModel):
			http.Error(w, planner.ErrModel.Error(), http.StatusBadGateway)
		case errors.Is(err, planner.ErrDecision):
			http.Error(w, "planner could not produce a valid decision", http.StatusBadGateway)
		case errors.Is(err, planner.ErrLimit):
			http.Error(w, planner.ErrLimit.Error(), http.StatusUnprocessableEntity)
		case errors.Is(err, workflow.ErrInputMapping):
			http.Error(w, err.Error(), http.StatusBadRequest)
		case errors.Is(err, tools.ErrInput):
			http.Error(w, tools.ErrInput.Error(), http.StatusBadRequest)
		case errors.Is(err, tools.ErrCall):
			http.Error(w, tools.ErrCall.Error(), http.StatusBadGateway)
		case errors.Is(err, actions.ErrText):
			http.Error(w, actions.ErrText.Error(), http.StatusBadRequest)
		case errors.Is(err, runner.ErrDemoStart):
			http.Error(w, runner.ErrDemoStart.Error(), http.StatusBadRequest)
		case errors.Is(err, runner.ErrDemoTarget):
			http.Error(w, runner.ErrDemoTarget.Error(), http.StatusBadRequest)
		case event.Action == "notify" || slices.Contains(event.Actions, "notify"):
			http.Error(w, "action failed", http.StatusBadGateway)
		default:
			http.Error(w, "workflow failed", http.StatusInternalServerError)
		}
		return
	}

	w.Header().Set("Content-Type", "application/json")
	response := map[string]any{"trigger": event.Trigger, "timestamp": event.Metadata.Timestamp}
	if run != nil && run.NextID != "" {
		followUps, err := runner.RunPending(context.WithoutCancel(ctx), store, handlers, run.NextID)
		if err != nil {
			log.Printf("Unable to claim a follow-up of run %s", run.ID)
		}
		response["followUps"] = followUps
	}
	if event.Workflow != "" {
		response["workflow"] = event.Workflow
		response["workflowVersion"] = event.WorkflowVersion
	}
	if routedFailure {
		last, _ := history.Get(history.Len())
		response["status"] = run.Status
		response["eval"] = last.Eval
		response["result"] = last.HandoffData()
	} else if runner.IsDemo(event) {
		attempts := runner.DemoAttempts(history)
		if demoOnly {
			json.NewEncoder(w).Encode(attempts)
			return
		}
		response["attempts"] = attempts
	} else if turn, ok := result.(planner.Turn); ok {
		response["action"] = event.Action
		response["steps"] = planner.Outputs(history)
		response["result"] = turn.Decision.Answer
	} else if chain, ok := result.(actions.ChainResult); ok {
		response["actions"] = event.Actions
		response["steps"] = chain.Steps
		response["result"] = chain.HandoffData()
	} else {
		response["action"] = event.Action
		response["result"] = result
	}
	json.NewEncoder(w).Encode(response)
}
