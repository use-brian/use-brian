package builtin

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
	"use-brian-v2/backend/workflow"
)

type tool struct {
	provider, name, description, required, optional, outputs string
	write                                                    bool
}

const pageFields = "tag id pageId title version archived family page text updatedAt"
const officeFields = "tag id artifactId title version archived family snapshot text updatedAt"

var recordRegistry, recordKinds = recordTools()
var registry = append(recordRegistry, []tool{
	{"page", "listPages", "Search titles. Returns summaries with id, title and version, without Page content.", "", "query archived offset", "items", false},
	{"page", "renderPage", "Create a new Page from title and text or structured page.blocks. Returns pageId.", "title", "page icon text tag", pageFields, true},
	{"page", "getCurrentPage", "Read one Page by pageId. Returns top-level title, text and page with blocks and stable IDs.", "pageId", "version", pageFields, false},
	{"page", "getBlock", "Read one block by ID.", "pageId blockId", "version", "pageId version block", false},
	{"page", "getSection", "Read a heading and its contents up to the next heading of equal or higher rank.", "pageId headingId", "version", "pageId version headingId blocks", false},
	{"page", "getBlockRange", "Read an inclusive range of blocks in document order.", "pageId fromBlockId toBlockId", "version", "pageId version fromBlockId toBlockId blocks", false},
	{"page", "patchPage", "Edit a Page atomically with ops or replace page.blocks.", "pageId expectedVersion", "title icon ops page", pageFields + " idMap", true},
	{"page", "exportPage", "Read one Page as Markdown by pageId. Returns title, markdown and text.", "pageId", "version", "pageId title version markdown text", false},
	{"page", "getPageHistory", "List earlier Page revisions.", "pageId", "offset", "versions", false},
	{"page", "restorePageVersion", "Restore a Page revision as a new version.", "pageId version expectedVersion", "", pageFields, true},
	{"page", "changePageLifecycle", "Move a Page into or out of the archive.", "pageId archived expectedVersion", "", pageFields, true},
	{"office", "listOfficeArtifacts", "Search titles. Returns summaries with id, title and family, without file contents.", "", "query archived offset", "items", false},
	{"office", "createOfficeArtifact", "Create a file from title and text or snapshot. Required family must be document, presentation or spreadsheet.", "title family", "snapshot text tag", officeFields, true},
	{"office", "getOfficeArtifact", "Read a single Office file by artifactId. Use for extraction or summaries. Returns title, text and snapshot.", "artifactId", "version", officeFields, false},
	{"office", "reviseOfficeArtifact", "Replace Office content or change its title.", "artifactId expectedVersion", "title snapshot text", officeFields, true},
	{"office", "getOfficeHistory", "List earlier Office revisions.", "artifactId", "offset", "versions", false},
	{"office", "restoreOfficeVersion", "Restore an Office revision as a new version.", "artifactId expectedVersion version", "", officeFields, true},
	{"office", "changeOfficeLifecycle", "Move an Office file into or out of the archive.", "artifactId archived expectedVersion", "", officeFields, true},
	{"office", "exportOfficeArtifact", "Download by artifactId. Returns filename, MIME type and native DOCX, PPTX or XLSX bytes as base64.", "artifactId", "version", "artifactId version filename mimeType base64", false},
}...)
var fields = map[string]tools.Field{
	"projectId":       {Type: "string", Description: "Project ID in the same workspace and audience."},
	"taskId":          {Type: "string", Description: "Task ID in this workspace."},
	"companyId":       {Type: "string", Description: "CRM company ID with the same audience."},
	"contactId":       {Type: "string", Description: "CRM contact ID with the same audience."},
	"dealId":          {Type: "string", Description: "CRM deal ID in this workspace."},
	"notes":           {Type: "string", Description: "Free-form notes or project brief."},
	"status":          {Type: "string", Description: "Task status: todo, in_progress, in_review, blocked, done or archived."},
	"priority":        {Type: "string", Description: "Task priority: low, medium, high or urgent."},
	"due":             {Type: "string", Description: "Task due date (YYYY-MM-DD)."},
	"assigneeId":      {Type: "string", Description: "Workspace member ID in this task's audience."},
	"domain":          {Type: "string", Description: "Company web domain."},
	"email":           {Type: "string", Description: "Contact email address."},
	"phone":           {Type: "string", Description: "Contact phone number."},
	"stage":           {Type: "string", Description: "Deal stage: lead, qualified, proposal, negotiation, won or lost."},
	"amount":          {Type: "string", Description: "Non-negative decimal deal value as text."},
	"currencyCode":    {Type: "string", Description: "Three-letter currency code, for example USD."},
	"closeDate":       {Type: "string", Description: "Expected deal close date (YYYY-MM-DD)."},
	"tag":             {Type: "string", Description: "Visibility tag from the workspace. Workflow writes inherit the run tag."},
	"id":              {Type: "string", Description: "Workspace item ID."},
	"title":           {Type: "string", Description: "Item title, 1 to 255 characters."},
	"pageId":          {Type: "string", Description: "Page ID in this workspace."},
	"artifactId":      {Type: "string", Description: "Office file ID in this workspace."},
	"archived":        {Type: "boolean", Description: "True for archived items, false for active items."},
	"version":         {Type: "integer", Description: "Revision number, starting at 1."},
	"expectedVersion": {Type: "integer", Description: "Current version required for this change."},
	"updatedAt":       {Type: "string", Description: "Timestamp of the revision."},
	"blockId":         {Type: "string", Description: "Stable block ID from a Page."},
	"headingId":       {Type: "string", Description: "Heading block that begins the section."},
	"fromBlockId":     {Type: "string", Description: "First block in the range."},
	"toBlockId":       {Type: "string", Description: "Last block in the range."},
	"blocks":          {Type: "array", Description: "Page blocks in document order."},
	"icon":            {Type: "string", Description: "Short Page icon or emoji."},
	"text":            {Type: "string", Description: "Plain content or a text rendering of the item."},
	"page":            {Type: "object", Description: "Page with ordered blocks containing kind, text and optional id, level or checked."},
	"ops":             {Type: "array", Description: "Ordered Page changes using op add, edit, move, delete, setTitle or setIcon."},
	"block":           {Type: "object", Description: "A single Page block."},
	"markdown":        {Type: "string", Description: "Markdown representation of the Page."},
	"idMap":           {Type: "object", Description: "New permanent IDs for temporary patch IDs."},
	"family":          {Type: "string", Description: "Office family (document, presentation or spreadsheet), or page for Page results."},
	"snapshot":        {Type: "object", Description: "Document text, slides with title and body, or worksheets with name and rows of scalar cells."},
	"items":           {Type: "array", Description: "Up to 100 item summaries, newest first."},
	"versions":        {Type: "array", Description: "Up to 100 version summaries, newest first."},
	"query":           {Type: "string", Description: "Case-insensitive title search."},
	"offset":          {Type: "integer", Description: "Number of entries to skip."},
	"base64":          {Type: "string", Description: "Base64 encoded file content."},
	"filename":        {Type: "string", Description: "Suggested download filename."},
	"mimeType":        {Type: "string", Description: "File media type."},
}

func (t tool) info() tools.Info {
	if info, ok := cloudCatalog[t.name]; ok {
		return info
	}
	dir := "data_retrieval"
	if t.write {
		dir = "content_creation"
	}
	categories := []tools.Category{tools.Category(t.provider)}
	if kind, ok := recordKinds[t.name]; ok {
		if t.write {
			dir = "data_management"
		}
		categories = append(categories, kind.category)
	}
	categories = append(categories, tools.Category(dir))
	if entry, ok := libraryActions[t.name]; ok {
		categories = append(categories, tools.Category(entry.kind.family))
	}
	if recordingActions[t.name] {
		categories = append(categories, "recordings")
	}
	spec := func(names, description string) tools.DataSpec {
		m := map[string]tools.Field{}
		for _, k := range strings.Fields(names) {
			m[k] = fields[k]
			if f, ok := extraFields[k]; ok {
				m[k] = f
			}
		}
		return tools.DataSpec{Fields: m, Description: description}
	}
	return tools.Info{Name: t.name, Provider: t.provider, Description: t.description, Type: tools.MCP, Categories: categories, RequiredInputs: strings.Fields(t.required), InputSpec: spec(t.required+" "+t.optional, t.description), OutputSpec: spec(t.outputs, "Workspace-scoped result.")}
}

// The catalog may advertise uninstalled plugins, but only registered handlers
// expose actionable tools and their schemas to workflows and MCP clients.
type Plugin struct {
	Description string           `json:"description"`
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	Installed   bool             `json:"installed"`
	Categories  []tools.Category `json:"categories"`
	ToolCount   int              `json:"toolCount"`
}

func Plugins(installed map[string]bool) []Plugin {
	list := []Plugin{{ID: "page", Name: "Page"}, {ID: "office", Name: "Office"}, {ID: "projects", Name: "Projects & Tasks"}, {ID: "crm", Name: "CRM"}}
	list = append(list, extraPlugins...)
	for i, p := range list {
		list[i].Installed = installed[p.ID]
		list[i].Description = PluginDescription(p.ID)
		for _, t := range registry {
			if t.provider == p.ID {
				list[i].ToolCount++
				for _, c := range t.info().Categories {
					if string(c) != p.ID && !slices.Contains(list[i].Categories, c) {
						list[i].Categories = append(list[i].Categories, c)
					}
				}
			}
		}
	}
	return list
}

func IsBuiltin(name string) bool {
	for _, t := range registry {
		if t.name == name {
			return true
		}
	}
	return false
}

// The HTTP MCP transport and in-process workflow actions use the same
// handler. Only a trusted run can supply a checkpoint idempotency key.
func (t tool) call(ctx context.Context, db *postgres.Store, raw json.RawMessage, key string, project bool) (json.RawMessage, error) {
	var args actions.Object
	if len(raw) == 0 {
		raw = json.RawMessage("{}")
	}
	if json.Unmarshal(raw, &args) != nil || args == nil {
		return nil, invalid
	}
	info := t.info()
	for k := range args {
		if _, ok := info.InputSpec.Fields[k]; !ok {
			if !project {
				return nil, invalid
			}
			delete(args, k)
		} else if string(args[k]) == "null" {
			return nil, invalid
		}
	}
	for _, k := range info.RequiredInputs {
		if args[k] == nil {
			return nil, invalid
		}
	}
	raw, err := json.Marshal(args)
	if err != nil {
		return nil, invalid
	}
	var out json.RawMessage
	err = db.Library(ctx, t.provider, func(lib *postgres.Library) error {
		var v any
		var err error
		if _, ok := cloudCatalog[t.name]; ok {
			v, err = callCloud(ctx, db, t, args)
		} else if entry, ok := libraryActions[t.name]; ok {
			v, err = entry.operate(ctx, lib, raw, key)
		} else if recordingActions[t.name] {
			v, err = recordingCall(ctx, lib, t.name, raw, key)
		} else if kind, ok := recordKinds[t.name]; ok {
			v, err = kind.operate(ctx, lib, t, raw, key)
		} else {
			var in input
			if decode(raw, &in) != nil {
				return invalid
			}
			v, err = operate(ctx, lib, t, in, key)
		}
		if err != nil {
			return err
		}
		out, err = json.Marshal(v)
		if len(out) > 1<<20 {
			return invalid
		}
		return err
	})
	return out, err
}

func Register(db *postgres.Store, enabled map[string]bool, handlers map[string]actions.Workflow, catalog tools.Catalog) {
	for _, t := range registry {
		if !enabled[t.provider] {
			continue
		}
		info := t.info()
		for _, category := range info.Categories {
			catalog[category] = append(catalog[category], info)
		}
		handlers[t.name] = actions.Once(func(ctx context.Context, e workflow.Event) (actions.Result, error) {
			raw, err := t.call(ctx, db, e.Data, e.IdempotencyKey(), true)
			if err != nil {
				return nil, err
			}
			var result actions.Object
			if json.Unmarshal(raw, &result) != nil {
				return nil, tools.ErrCall
			}
			return result, nil
		})
	}
}

func Handler(db *postgres.Store, provider string) http.Handler {
	server := mcp.NewServer(&mcp.Implementation{Name: provider, Version: "2.0.0"}, nil)
	for _, t := range registry {
		if t.provider != provider {
			continue
		}
		info := t.info()
		schema := map[string]any{"type": "object", "properties": info.InputSpec.Fields, "additionalProperties": false}
		if len(info.RequiredInputs) > 0 {
			schema["required"] = info.RequiredInputs
		}
		output := map[string]any{"type": "object", "properties": info.OutputSpec.Fields}
		server.AddTool(&mcp.Tool{Name: t.name, Description: t.description, InputSchema: schema, OutputSchema: output}, func(ctx context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			out, err := t.call(ctx, db, request.Params.Arguments, "", false)
			if err != nil {
				message := "workspace operation failed"
				for _, safe := range []error{invalid, postgres.ErrAccess, postgres.ErrDisabled, postgres.ErrVersion, postgres.ErrMissing, errConnection, tools.ErrCall} {
					if errors.Is(err, safe) {
						message = safe.Error()
					}
				}
				return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: message}}}, nil
			}
			return &mcp.CallToolResult{StructuredContent: out, Content: []mcp.Content{&mcp.TextContent{Text: string(out)}}}, nil
		})
	}
	return mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
}
