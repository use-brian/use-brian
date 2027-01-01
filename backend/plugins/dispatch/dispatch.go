// Package dispatch describes a synthetic, stateless MCP integration. The
// connector and the standalone server use the same field declarations.
package dispatch

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"use-brian-v2/backend/tools"
)

const ID = "dispatch"

func LocalEndpoint(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "http" && u.User == nil && u.Hostname() == "127.0.0.1" && u.Port() != "" && u.Path == "/mcp" && u.RawQuery == "" && u.Fragment == ""
}

var schema = map[string]tools.Field{
	"dispatchId": {Type: "string", Description: "ID of one Dispatch job. For sample data try demo-open or demo-closed."},
	"title":      {Type: "string", Description: "Job or record title."},
	"text":       {Type: "string", Description: "Plain text body."},
	"status":     {Type: "string", Description: "Dispatch job state, open or closed."},
	"items":      {Type: "array", Description: "Pending work in source order. Each object has title and text. Empty for completed jobs."},
	"owner":      {Type: "object", Description: "Job owner with name and email fields."},
	"batchId":    {Type: "string", Description: "ID returned by createDispatchBatch for grouping work."},
	"receipt":    {Type: "string", Description: "Dispatch Sandbox receipt for the completed simulation. No production storage or delivery."},
}

func spec(description, names string) tools.DataSpec {
	s := tools.DataSpec{Description: description, Fields: map[string]tools.Field{}}
	for _, key := range strings.Fields(names) {
		s.Fields[key] = schema[key]
	}
	return s
}

func Definitions(endpoint string) []tools.Definition {
	var defs []tools.Definition
	for _, t := range []struct {
		name, desc, in, out string
		category            tools.Category
	}{
		{"getDispatch", "Retrieve one Dispatch job by dispatchId with status, owner and pending line items.", "dispatchId", "dispatchId title text status items owner", tools.DataRetrieval},
		{"createDispatchTicket", "Simulate a standalone Dispatch service ticket from title.", "title", "title", "task_management"},
		{"createDispatchNote", "Simulate a Dispatch note with both title and text.", "title text", "title text", "content_creation"},
		{"createDispatchAlert", "Simulate an internal Dispatch alert named by title. No delivery.", "title", "title", tools.Communication},
		{"createDispatchBatch", "Simulate a Dispatch work batch named by title. Returns batchId for its children.", "title", "title batchId", "project_management"},
		{"createDispatchItem", "Simulate one work item under an existing Dispatch batch. Requires batchId and title.", "title batchId", "title batchId", "task_management"},
	} {
		input := map[string]string{}
		for _, key := range strings.Fields(t.in) {
			input[key] = key
		}
		defs = append(defs, tools.Definition{Name: t.name, Type: tools.MCP, Tool: t.name, URL: endpoint, Categories: []tools.Category{ID, t.category}, Description: t.desc, Input: input, InputSpec: spec(t.desc, t.in), OutputSpec: spec("Synthetic Dispatch response.", t.out+" receipt")})
	}
	return defs
}

// Respond only with generated sample data or a receipt echoing the declared
// inputs. The service has no database, workspace credentials or outbound calls.
func simulate(d tools.Definition, arg map[string]string) map[string]any {
	out := map[string]any{"receipt": "simulation/" + d.Name}
	for k := range d.Input {
		out[k] = arg[k]
	}
	switch d.Name {
	case "getDispatch":
		id := arg["dispatchId"]
		topic, state, _ := strings.Cut(id, "-")
		out["title"] = topic + " dispatch"
		out["owner"] = map[string]string{"name": "Robin Lee", "email": "robin@example.org"}
		out["status"] = "open"
		out["text"] = "Next steps: check " + topic + " inventory and confirm transport."
		out["items"] = []map[string]string{{"title": "Check " + topic + " inventory", "text": "Verify the available stock."}, {"title": "Confirm transport", "text": "Arrange collection."}}
		if state == "closed" {
			out["status"] = "closed"
			out["text"] = "Delivery complete. Nothing outstanding."
			out["items"] = []any{}
		}
	case "createDispatchBatch":
		out["batchId"] = "batch-" + arg["title"]
	}
	return out
}

func Handler() http.Handler {
	server := mcp.NewServer(&mcp.Implementation{Name: "dispatch-demo", Version: "1.0"}, nil)
	for _, d := range Definitions("") {
		props := map[string]any{}
		required := []string{}
		for k, f := range d.InputSpec.Fields {
			props[k] = f
			required = append(required, k)
		}
		server.AddTool(&mcp.Tool{Name: d.Name, Description: d.Description, InputSchema: map[string]any{"type": "object", "properties": props, "required": required, "additionalProperties": false}}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			var in map[string]string
			if json.Unmarshal(req.Params.Arguments, &in) != nil || len(in) != len(required) {
				return nil, errors.New("invalid inputs")
			}
			for _, key := range required {
				if strings.TrimSpace(in[key]) == "" {
					return nil, errors.New("missing input")
				}
			}
			return &mcp.CallToolResult{StructuredContent: simulate(d, in), Content: []mcp.Content{&mcp.TextContent{Text: "Simulated."}}}, nil
		})
	}
	return mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
}
