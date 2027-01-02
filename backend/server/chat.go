package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/workflow"
)

// A slash command only names a saved workflow. Arguments are event data,
// never a replacement plan, user identity, tag or trigger.
func parseCommand(text string) (string, json.RawMessage, error) {
	input := strings.TrimPrefix(text, "/")
	split := func(s string) (string, string) {
		if i := strings.IndexFunc(s, unicode.IsSpace); i >= 0 {
			return s[:i], strings.TrimSpace(s[i:])
		}
		return s, ""
	}
	name, args := split(input)
	if name == "run" {
		name, args = split(args)
	}
	if name == "" || strings.Contains(name, "/") {
		return "", nil, errors.New("choose a workflow after /")
	}
	if strings.HasPrefix(args, "{") {
		if !json.Valid([]byte(args)) {
			return "", nil, errors.New("invalid workflow input object")
		}
		return name, json.RawMessage(args), nil
	}
	if args == "" {
		return name, json.RawMessage("{}"), nil
	}
	data, err := json.Marshal(map[string]string{"text": args})
	return name, data, err
}

func messageOffset(w http.ResponseWriter, r *http.Request) (int, bool) {
	raw := r.URL.Query().Get("offset")
	if raw == "" {
		return 0, true
	}
	offset, err := strconv.Atoi(raw)
	if err != nil || offset < 0 {
		http.Error(w, "invalid offset", http.StatusBadRequest)
		return 0, false
	}
	return offset, true
}

func chatHandler(store *postgres.Store, ws postgres.Workspace, handlers map[string]actions.Workflow) func(http.ResponseWriter, *http.Request, []byte) {
	return func(w http.ResponseWriter, r *http.Request, body []byte) {
		ctx := r.Context()
		if r.Method == http.MethodGet {
			offset, ok := messageOffset(w, r)
			if !ok {
				return
			}
			page, err := store.Chat(ctx, r.URL.Query().Get("tag"), offset)
			if err != nil {
				workflowStoreError(w, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if handlers["draftWorkflow"].Action != nil {
				page.Commands = append(page.Commands, workflow.BuilderName)
			}
			json.NewEncoder(w).Encode(page)
			return
		}
		var input struct {
			Text string `json:"text"`
			Tag  string `json:"tag"`
		}
		if decodeStrictObject(body, &input) != nil || strings.TrimSpace(input.Text) == "" || utf8.RuneCountInString(input.Text) > 16000 || strings.ContainsRune(input.Text, 0) {
			http.Error(w, "enter a message of up to 16000 characters", 400)
			return
		}
		text := strings.TrimSpace(input.Text)
		if !strings.HasPrefix(text, "/") || strings.HasPrefix(text, "//") {
			if strings.HasPrefix(text, "//") {
				text = text[1:]
			}
			m, err := store.PostMessage(ctx, input.Tag, text)
			if err != nil {
				workflowStoreError(w, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			json.NewEncoder(w).Encode(m)
			return
		}
		name, data, err := parseCommand(text)
		if err != nil {
			planError(w, err)
			return
		}
		saved, err := availableWorkflow(ctx, store, handlers, name)
		if err != nil {
			workflowStoreError(w, err)
			return
		}
		metadata := workflow.Metadata{Timestamp: time.Now().UTC(), Signature: r.Header.Get("X-Event-Signature")}
		if ws.Member != "" {
			metadata.User = &workflow.User{ID: ws.Member}
		}
		event, err := saved.Bind(workflow.Event{Trigger: workflow.TriggerMessage, Tag: input.Tag, Data: data, Metadata: metadata, ChatText: text})
		if err != nil {
			planError(w, err)
			return
		}
		serveWorkflow(w, r, store, event, handlers, false)
	}
}
