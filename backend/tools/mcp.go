package tools

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"use-brian-v2/backend/actions"
)

func (d Definition) callMCP(ctx context.Context, httpClient *http.Client, args actions.Object, key string) (actions.Object, error) {
	client := mcp.NewClient(&mcp.Implementation{Name: "use-brian-v2", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint: d.URL, HTTPClient: httpClient, MaxRetries: -1, DisableStandaloneSSE: true, MaxEventSize: maxResponse,
	}, nil)
	if err != nil {
		return nil, err
	}
	defer session.Close()

	params := &mcp.CallToolParams{Name: d.Tool, Arguments: args}
	if key != "" {
		params.Meta = mcp.Meta{"use-brian-v2/idempotencyKey": key}
	}
	result, err := session.CallTool(ctx, params)
	if err != nil || result.IsError || result.NeedsInput() {
		return nil, ErrCall
	}
	output := result.StructuredContent
	if output == nil {
		output = map[string]any{"content": result.Content}
		if len(result.Content) == 1 {
			if text, ok := result.Content[0].(*mcp.TextContent); ok {
				output = map[string]string{"text": text.Text}
			}
		}
	}
	data, err := json.Marshal(output)
	if err != nil {
		return nil, err
	}
	return object(data)
}
