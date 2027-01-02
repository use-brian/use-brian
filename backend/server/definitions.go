package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/runner"
	"use-brian-v2/backend/workflow"
)

func planError(w http.ResponseWriter, err error) {
	if errors.Is(err, runner.ErrLibraryUnavailable) {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	http.Error(w, err.Error(), http.StatusBadRequest)
}

func workflowStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, postgres.ErrAccess):
		http.Error(w, err.Error(), 403)
	case errors.Is(err, postgres.ErrWorkflowMissing), errors.Is(err, postgres.ErrSequenceMissing):
		http.Error(w, err.Error(), http.StatusNotFound)
	case errors.Is(err, postgres.ErrSchedule):
		http.Error(w, err.Error(), 400)
	case errors.Is(err, postgres.ErrWorkflowConflict), errors.Is(err, postgres.ErrSequenceConflict):
		http.Error(w, err.Error(), http.StatusConflict)
	default:
		http.Error(w, "workflow storage unavailable", http.StatusServiceUnavailable)
	}
}

func decodeDefinition(r *http.Request, body []byte, target any, name *string, version *int64) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if decoder.Decode(target) != nil || decoder.Decode(new(any)) != io.EOF {
		return errors.New("invalid definition")
	}
	if r.Method == http.MethodPost {
		if *version != 0 {
			return errors.New("omit version when creating a definition")
		}
	} else {
		pathName := r.PathValue("name")
		if *version < 1 || (*name != "" && *name != pathName) {
			return errors.New("provide the current version and matching name")
		}
		*name = pathName
	}
	return nil
}

func availableWorkflow(ctx context.Context, store *postgres.Store, handlers map[string]actions.Workflow, name string) (postgres.SavedWorkflow, error) {
	if name == workflow.BuilderName && handlers["draftWorkflow"].Action != nil {
		return postgres.SavedWorkflow{Definition: workflow.Builder(), Version: 1, Tag: "workspace"}, nil
	}
	return store.Workflow(ctx, name)
}

func registerWorkflowLibrary(mux *http.ServeMux, store *postgres.Store, secret []byte, handlers map[string]actions.Workflow, prefix string) {
	for _, path := range []string{prefix + "/workflows", prefix + "/sequences"} {
		sequences := path == prefix+"/sequences"
		handler := signedRequest(secret, func(w http.ResponseWriter, r *http.Request, body []byte) {
			if store == nil {
				planError(w, runner.ErrLibraryUnavailable)
				return
			}
			name := r.PathValue("name")
			ctx := r.Context()
			var response any
			var err error
			if r.Method == http.MethodGet || r.Method == http.MethodHead {
				switch {
				case sequences && name == "":
					response, err = store.Sequences(ctx)
				case sequences:
					response, err = store.Sequence(ctx, name)
				case name == "":
					var list []postgres.WorkflowSummary
					list, err = store.Workflows(ctx)
					if handlers["draftWorkflow"].Action != nil {
						list = append(list, postgres.WorkflowSummary{Builtin: true, Tag: "workspace", Name: workflow.BuilderName, Version: 1})
					}
					response = list
				default:
					response, err = availableWorkflow(ctx, store, handlers, name)
				}
			} else if sequences {
				var saved postgres.SavedSequence
				if err := decodeDefinition(r, body, &saved, &saved.Name, &saved.Version); err != nil {
					planError(w, err)
					return
				}
				if err := saved.Validate(); err != nil {
					planError(w, err)
					return
				}
				// Seed the cache with the proposed revision to catch cycles on edit.
				load := runner.SequenceLoader(ctx, store, map[string]workflow.Sequence{saved.Name: saved.Sequence})
				event, expandErr := (workflow.Event{Actions: []string{"@" + saved.Name}}).ExpandSequences(load)
				if expandErr != nil {
					planError(w, expandErr)
					return
				}
				if _, err := runner.Lookup(event, handlers); err != nil {
					planError(w, err)
					return
				}
				response, err = store.SaveSequence(ctx, saved)
			} else {
				var saved postgres.SavedWorkflow
				if err := decodeDefinition(r, body, &saved, &saved.Name, &saved.Version); err != nil {
					planError(w, err)
					return
				}
				event, bindErr := saved.Bind(workflow.Event{})
				if bindErr != nil {
					planError(w, bindErr)
					return
				}
				if _, _, err := runner.ResolvePlan(ctx, store, event, handlers); err != nil {
					planError(w, err)
					return
				}
				response, err = store.SaveWorkflow(ctx, saved)
			}
			if err != nil {
				workflowStoreError(w, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if r.Method == http.MethodPost {
				w.WriteHeader(http.StatusCreated)
			}
			json.NewEncoder(w).Encode(response)
		})
		mux.HandleFunc("GET "+path, handler)
		mux.HandleFunc("GET "+path+"/{name}", handler)
		mux.HandleFunc("POST "+path, handler)
		mux.HandleFunc("PUT "+path+"/{name}", handler)
	}
}
