package builtin

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
)

var extraPlugins = []Plugin{
	{ID: "feed", Name: "Feed"}, {ID: "memory", Name: "Memory"}, {ID: "brain", Name: "Brain"},
	{ID: "graph", Name: "Knowledge Graph"}, {ID: "skills", Name: "Skills Library"},
	{ID: "shopify", Name: "Shopify"}, {ID: "google", Name: "Google Workspace"},
}
var extraFields = map[string]tools.Field{
	"source":      {Type: "string", Description: "Citation or source of this entry."},
	"entityType":  {Type: "string", Description: "Entity type, such as person or company."},
	"fromId":      {Type: "string", Description: "Source entity ID, with the same audience."},
	"toId":        {Type: "string", Description: "Destination entity ID, with the same audience."},
	"entityId":    {Type: "string", Description: "Entity ID to filter incoming and outgoing connections."},
	"campaignId":  {Type: "string", Description: "Campaign ID with the same audience."},
	"channel":     {Type: "string", Description: "Intended distribution channel. No automatic posting."},
	"state":       {Type: "string", Description: "Editorial or skill activation state."},
	"review":      {Type: "string", Description: "Reviewer feedback on this draft."},
	"recordingId": {Type: "string", Description: "ID of the recording attached to a Page."},
	"transcript":  {Type: "string", Description: "Transcript captured with permission."},
	"parts":       {Type: "integer", Description: "Number of audio chunks, 0 for transcript only."},
	"part":        {Type: "integer", Description: "Zero-based audio chunk index."},
}

type entryKind struct{ provider, family, create, read, list, update, archive, required, optional string }
type libraryAction struct {
	kind entryKind
	op   string
}

var libraryActions = map[string]libraryAction{}

func init() {
	for _, k := range []entryKind{
		{"feed", "campaign", "saveCampaign", "getCampaign", "listCampaigns", "updateCampaign", "archiveCampaign", "", "text"},
		{"feed", "draft", "createFeedDraft", "readFeedDraft", "listFeedDrafts", "updateFeedDraft", "archiveFeedDraft", "text", "channel campaignId"},
		{"memory", "memory", "saveMemory", "getMemory", "searchMemories", "updateMemory", "retractMemory", "text", "source"},
		{"brain", "knowledge", "addKnowledgeEntry", "readKnowledgeEntry", "searchKnowledge", "updateKnowledgeEntry", "archiveKnowledgeEntry", "text", "source"},
		{"graph", "entity", "createEntity", "getEntity", "queryEntities", "updateEntity", "", "entityType", "text source"},
		{"graph", "edge", "createEdge", "getEdge", "listEdges", "updateEdge", "archiveEdge", "fromId toId", "text source"},
		{"skills", "skill", "proposeSkill", "getSkill", "listSkills", "updateViewedSkill", "archiveSkill", "text", "source"},
	} {
		add := func(name, op, description, required, optional, outputs string, write bool) {
			if name == "" {
				return
			}
			registry = append(registry, tool{k.provider, name, description, required, optional, outputs, write})
			libraryActions[name] = libraryAction{k, op}
		}
		attributes := strings.TrimSpace(k.required + " " + k.optional)
		entryOutput := "id title tag family version updatedAt archived " + attributes
		switch k.family {
		case "draft":
			entryOutput += " state review"
		case "skill":
			entryOutput += " state"
		}
		filter := "query offset"
		if k.family == "edge" {
			filter += " entityId"
		}
		add(k.list, "list", "Search visible "+k.family+" records by title, text or source. Returns 20 at a time.", "", filter, "items", false)
		add(k.read, "read", "Read one "+k.family+" record by id.", "id", "version", entryOutput, false)
		add(k.create, "create", "Create a "+k.family+" record. "+PluginDescription(k.provider), "title "+k.required, "tag "+k.optional, entryOutput, true)
		add(k.update, "update", "Edit a "+k.family+" record. Edited skills are disabled and edited posts return to draft.", "id expectedVersion", "title "+attributes, entryOutput, true)
		add(k.archive, "archive", "Remove a "+k.family+" from active results; retain revisions.", "id expectedVersion", "", entryOutput, true)
		switch k.family {
		case "knowledge":
			add("searchBrain", "brain", "Search the installed Brain, Memory and Knowledge Graph libraries under current visibility.", "", "query offset", "items", false)
		case "draft":
			add("submitFeedDraft", "submit", "Send a draft for editorial review.", "id expectedVersion", "", entryOutput, true)
			add("reviewFeedDraft", "review", "Approve or return a submitted post. Set state to approved or draft.", "id expectedVersion state", "review", entryOutput, true)
			add("confirmFeedPost", "published", "Mark an approved post as already published externally. Does not send.", "id expectedVersion", "", entryOutput, true)
		case "skill":
			add("enableSkill", "enabled", "Activate the reviewed skill revision.", "id expectedVersion", "", entryOutput, true)
			add("disableSkill", "disabled", "Deactivate a skill.", "id expectedVersion", "", entryOutput, true)
			add("useSkill", "use", "Read the enabled skill's instructions as text for an Agent step. Grants no tools or code execution.", "id", "", entryOutput, false)
		}
	}
}

func entryResult(item postgres.Item) (map[string]any, error) {
	var row map[string]any
	if err := decode(item.Content, &row); err != nil {
		return nil, err
	}
	row["id"], row["title"], row["family"], row["version"] = item.ID, item.Title, item.Family, item.Version
	row["tag"], row["updatedAt"], row["archived"] = item.Tag, item.Updated, item.Archived
	return row, nil
}

func (a libraryAction) operate(ctx context.Context, lib *postgres.Library, raw []byte, key string) (any, error) {
	var args map[string]json.RawMessage
	var control struct {
		Version, ExpectedVersion int64
		Offset                   int
	}
	if json.Unmarshal(raw, &args) != nil || json.Unmarshal(raw, &control) != nil || control.Offset < 0 || control.Version < 0 {
		return nil, invalid
	}
	values := map[string]string{}
	for k, b := range args {
		if k == "expectedVersion" || k == "version" || k == "offset" {
			continue
		}
		var v string
		if json.Unmarshal(b, &v) != nil || strings.ContainsRune(v, 0) || len(v) > 32768 {
			return nil, invalid
		}
		values[k] = strings.TrimSpace(v)
	}
	family := a.kind.family
	if a.op == "list" || a.op == "brain" {
		if a.op == "brain" {
			family = ""
		}
		items, err := lib.SearchEntries(ctx, family, values["query"], values["entityId"], control.Offset)
		if err != nil {
			return nil, err
		}
		rows := make([]map[string]any, 0, len(items))
		for _, item := range items {
			row, err := entryResult(item)
			if err != nil {
				return nil, err
			}
			rows = append(rows, row)
		}
		return map[string]any{"items": rows}, nil
	}
	if key != "" && a.op != "read" && a.op != "use" {
		previous, err := lib.Read(ctx, "", 0, key)
		if err == nil && previous.Family == family {
			return entryResult(previous)
		}
		if err == nil {
			return nil, invalid
		}
		if !errors.Is(err, postgres.ErrMissing) {
			return nil, err
		}
	}
	item := postgres.Item{Family: family, Tag: values["tag"]}
	data := map[string]string{}
	if a.op != "create" {
		var err error
		item, err = lib.Read(ctx, values["id"], control.Version, "")
		if err != nil {
			return nil, err
		}
		if item.Family != family || item.Archived {
			return nil, postgres.ErrMissing
		}
		if err = decode(item.Content, &data); err != nil {
			return nil, err
		}
		if a.op == "use" && data["state"] != "enabled" {
			return nil, invalid
		}
		if a.op == "read" || a.op == "use" {
			return entryResult(item)
		}
		if control.ExpectedVersion != item.Version {
			return nil, postgres.ErrVersion
		}
	}
	if title, ok := values["title"]; ok {
		item.Title = title
	}
	if item.Title == "" || utf8.RuneCountInString(item.Title) > 255 {
		return nil, invalid
	}
	if err := a.apply(data, values); err != nil {
		return nil, err
	}
	item.Archived = a.op == "archive"
	if !item.Archived {
		for field, target := range map[string]string{"fromId": "entity", "toId": "entity", "campaignId": "campaign"} {
			if id := data[field]; id != "" {
				if err := lib.CheckLink(ctx, target, id, item.Tag); err != nil {
					return nil, err
				}
			}
		}
	}
	item.Content, _ = json.Marshal(data)
	if len(item.Content) > 40000 {
		return nil, invalid
	}
	saved, err := lib.Save(ctx, item, key)
	if err != nil {
		return nil, err
	}
	return entryResult(saved)
}

func (a libraryAction) apply(data, in map[string]string) error {
	switch a.op {
	case "create", "update":
		for _, field := range strings.Fields(a.kind.required + " " + a.kind.optional) {
			if v, ok := in[field]; ok {
				data[field] = v
			}
		}
		for _, field := range strings.Fields(a.kind.required) {
			if data[field] == "" {
				return invalid
			}
		}
		switch a.kind.family {
		case "skill":
			data["state"] = "disabled"
		case "draft":
			if data["state"] == "published" {
				return invalid
			}
			data["state"] = "draft"
		case "edge":
			if data["fromId"] == data["toId"] {
				return invalid
			}
		}
	case "enabled", "disabled":
		data["state"] = a.op
	case "submit":
		if data["state"] != "draft" {
			return invalid
		}
		data["state"] = "review"
	case "review":
		if data["state"] != "review" || in["state"] != "approved" && in["state"] != "draft" {
			return invalid
		}
		data["state"], data["review"] = in["state"], in["review"]
	case "published":
		if data["state"] != "approved" {
			return invalid
		}
		data["state"] = "published"
	case "archive":
	default:
		return invalid
	}
	return nil
}
