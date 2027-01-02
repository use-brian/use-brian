package builtin

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
)

// Each record type has its own public tool schemas. The registry is shared by
// the MCP transport, workflow editor and planner, including before installation.
type recordKind struct {
	provider, singular, plural, attributes string
	category                               tools.Category
}

func (k recordKind) family() string { return strings.ToLower(k.singular) }
func (k recordKind) id() string     { return k.family() + "Id" }

func recordTools() ([]tool, map[string]recordKind) {
	var list []tool
	kinds := map[string]recordKind{}
	for _, k := range []recordKind{
		{"projects", "Project", "Projects", "notes", "project_management"},
		{"projects", "Task", "Tasks", "notes projectId status priority due assigneeId", "task_management"},
		{"crm", "Company", "Companies", "notes domain", tools.Contacts},
		{"crm", "Contact", "Contacts", "notes companyId email phone", tools.Contacts},
		{"crm", "Deal", "Deals", "notes companyId contactId stage amount currencyCode closeDate", "sales"},
	} {
		out := "id title tag version updatedAt " + k.id() + " " + k.attributes
		for _, t := range []tool{
			{k.provider, "list" + k.plural, "Search visible " + strings.ToLower(k.plural) + " by title and return their current fields.", "", "query offset", "items", false},
			{k.provider, "get" + k.singular, "Read a " + k.family() + " by ID.", k.id(), "version", out, false},
			{k.provider, "create" + k.singular, "Create a " + k.family() + " using its name as title.", "title", "tag " + k.attributes, out, true},
			{k.provider, "update" + k.singular, "Edit a " + k.family() + ". Omitted fields stay unchanged. Use an empty string to clear an optional field.", k.id() + " expectedVersion", "title " + k.attributes, out, true},
		} {
			switch t.name {
			case "createProject":
				t.description = "Start a new project from title and optional notes. Returns projectId for related tasks."
			case "createTask":
				t.description = "Create one task from title. Supply projectId to put it under a project. Omit for a standalone task."
			case "createContact":
				t.description = "Create a person using title as their name. Link to an existing company with companyId."
			case "createDeal":
				t.description = "Create one sales opportunity from title. Optional companyId and contactId link existing records."
			case "getDeal":
				t.description = "Read a deal by dealId. The stage field identifies wins (won) and losses (lost)."
			case "listTasks":
				t.description = "List task records, optionally filtering by title. items contains taskId, title, status and any saved task fields."
			}
			list = append(list, t)
			kinds[t.name] = k
		}
	}
	return list, kinds
}

func (k recordKind) result(item postgres.Item) (map[string]any, error) {
	if item.Family != k.family() {
		return nil, postgres.ErrMissing
	}
	out := map[string]any{}
	if err := decode(item.Content, &out); err != nil {
		return nil, err
	}
	out["id"], out[k.id()], out["title"] = item.ID, item.ID, item.Title
	out["version"], out["tag"], out["updatedAt"] = item.Version, item.Tag, item.Updated
	return out, nil
}

func (k recordKind) operate(ctx context.Context, lib *postgres.Library, t tool, raw []byte, key string) (any, error) {
	var args map[string]json.RawMessage
	if decode(raw, &args) != nil {
		return nil, invalid
	}
	var control struct {
		Offset          int
		Version         int64
		ExpectedVersion int64
	}
	if json.Unmarshal(raw, &control) != nil || control.Offset < 0 || control.Version < 0 {
		return nil, invalid
	}
	values := map[string]string{}
	for name, v := range args {
		switch name {
		case "offset", "expectedVersion", "version":
			continue
		}
		var text string
		if json.Unmarshal(v, &text) != nil || strings.ContainsRune(text, 0) {
			return nil, invalid
		}
		values[name] = strings.TrimSpace(text)
	}
	if strings.HasPrefix(t.name, "list") {
		items, err := lib.Records(ctx, k.family(), values["query"], control.Offset)
		if err != nil {
			return nil, err
		}
		results := make([]map[string]any, 0, len(items))
		for _, item := range items {
			row, err := k.result(item)
			if err != nil {
				return nil, err
			}
			results = append(results, row)
		}
		return map[string]any{"items": results}, nil
	}
	if t.write && key != "" {
		previous, err := lib.Read(ctx, "", 0, key)
		if err == nil {
			return k.result(previous)
		}
		if !errors.Is(err, postgres.ErrMissing) {
			return nil, err
		}
	}
	item := postgres.Item{Tag: values["tag"], Family: k.family()}
	content := map[string]string{}
	if !strings.HasPrefix(t.name, "create") {
		var err error
		item, err = lib.Read(ctx, values[k.id()], control.Version, "")
		if err != nil {
			return nil, err
		}
		if item.Family != k.family() {
			return nil, postgres.ErrMissing
		}
		if !t.write {
			return k.result(item)
		}
		if item.Version != control.ExpectedVersion {
			return nil, postgres.ErrVersion
		}
		if err := decode(item.Content, &content); err != nil {
			return nil, err
		}
	} else {
		switch item.Family {
		case "task":
			content["status"] = "todo"
		case "deal":
			content["stage"] = "lead"
		}
	}
	if title, ok := values["title"]; ok {
		item.Title = title
	}
	if item.Title == "" || utf8.RuneCountInString(item.Title) > 255 {
		return nil, invalid
	}
	for _, name := range strings.Fields(k.attributes) {
		if value, ok := values[name]; ok {
			content[name] = value
		}
	}
	if err := validateRecord(content); err != nil {
		return nil, err
	}
	for field, family := range map[string]string{"projectId": "project", "companyId": "company", "contactId": "contact", "assigneeId": "member"} {
		if id := content[field]; id != "" {
			if err := lib.CheckLink(ctx, family, id, item.Tag); err != nil {
				return nil, err
			}
		}
	}
	item.Content, _ = json.Marshal(content)
	// Keep a full page of 100 records within the MCP response budget.
	if len(item.Content)+len(item.Title) > 6400 {
		return nil, invalid
	}
	saved, err := lib.Save(ctx, item, key)
	if err != nil {
		return nil, err
	}
	return k.result(saved)
}

var amountPattern = regexp.MustCompile(`^[0-9]{1,18}(\.[0-9]{1,6})?$`)
var currencyPattern = regexp.MustCompile(`^[A-Z]{3}$`)

func validateRecord(values map[string]string) error {
	for field, value := range values {
		if field != "notes" && len(value) > 320 {
			return invalid
		}
		switch field {
		case "status":
			switch value {
			case "todo", "in_progress", "in_review", "blocked", "done", "archived":
			default:
				return invalid
			}
		case "priority":
			switch value {
			case "", "low", "medium", "high", "urgent":
			default:
				return invalid
			}
		case "stage":
			switch value {
			case "lead", "qualified", "proposal", "negotiation", "won", "lost":
			default:
				return invalid
			}
		case "due", "closeDate":
			if _, err := time.Parse(time.DateOnly, value); value != "" && err != nil {
				return invalid
			}
		case "amount":
			if value != "" && !amountPattern.MatchString(value) {
				return invalid
			}
		case "currencyCode":
			if value != "" && !currencyPattern.MatchString(value) {
				return invalid
			}
		}
	}
	return nil
}
