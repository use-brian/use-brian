package planner

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/internal/chat"
)

//go:embed builder_instruction.txt
var builderInstruction string

//go:embed browser_instruction.txt
var browserInstruction string

// BuilderInstruction is the default system prompt for the authoring Agent.
func BuilderInstruction() string { return strings.TrimSpace(builderInstruction) }

func (catalog toolSet) instruction() string {
	for _, info := range catalog {
		if info.Provider == "browser" {
			return BuilderInstruction() + "\n\n" + strings.TrimSpace(browserInstruction)
		}
	}
	return BuilderInstruction()
}

type builderRequest struct {
	Requirement string              `json:"requirement"`
	Tools       any                 `json:"tools"`
	Authoring   []*mcp.Tool         `json:"authoringTools"`
	Results     []BuilderToolResult `json:"previousCalls,omitempty"`
	Feedback    string              `json:"feedback,omitempty"`
}

type builderCall struct {
	Tool string          `json:"tool"`
	Args json.RawMessage `json:"args"`
}

// BuilderToolResult contains only authoring edits and acknowledgements.
// The full workspace catalog is never included in the trace.
type BuilderToolResult struct {
	Tool    string          `json:"tool"`
	Args    json.RawMessage `json:"args,omitempty"`
	Step    int             `json:"step,omitempty"`
	Failure string          `json:"failure,omitempty"`
	Valid   bool            `json:"valid,omitempty"`
}
type traceBuilderKey struct{}

// WithBuilderTrace observes the actual MCP replies for offline evaluation.
// The observer has no access to the server or the mutable draft.
func WithBuilderTrace(ctx context.Context, observe func(BuilderToolResult)) context.Context {
	return context.WithValue(ctx, traceBuilderKey{}, observe)
}

const maxBuilderTurns = 4
const maxBuilderCalls = 96

// buildWithAgent uses the same text completion interface as ordinary Agents.
// The reply is a batch of tool decisions, never a workflow definition. Every
// operation goes through a private SDK client/server pair, scoped to this run.
func (catalog toolSet) buildWithAgent(ctx context.Context, complete chat.Complete, requirement string) (actions.Result, error) {
	session := &authorSession{catalog: catalog}
	st, ct := mcp.NewInMemoryTransports()
	server, err := session.server().Connect(ctx, st, nil)
	if err != nil {
		return nil, err
	}
	defer server.Close()
	client, err := mcp.NewClient(&mcp.Implementation{Name: "brian-builder", Version: "1.0.0"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		return nil, err
	}
	defer client.Close()
	list, err := client.ListTools(ctx, nil)
	if err != nil {
		return nil, err
	}
	req := builderRequest{Requirement: requirement}
	allowed := map[string]bool{}
	for _, t := range list.Tools {
		if t.Name != "discover" {
			req.Authoring = append(req.Authoring, t)
			allowed[t.Name] = true
		}
	}
	discovery, err := client.CallTool(ctx, &mcp.CallToolParams{Name: "discover", Arguments: struct{}{}})
	if err != nil {
		return nil, err
	}
	if discovery.IsError || discovery.StructuredContent == nil {
		return nil, ErrDraft
	}
	req.Tools = discovery.StructuredContent
	observe, _ := ctx.Value(traceBuilderKey{}).(func(BuilderToolResult))
	if observe != nil {
		observe(BuilderToolResult{Tool: "discover"})
	}
	instruction := catalog.instruction()
	for turn := 0; turn < maxBuilderTurns; turn++ {
		answer, err := complete(ctx, instruction, req)
		if err != nil {
			return nil, err
		}
		var decision struct {
			Calls []builderCall `json:"calls"`
		}
		dec := json.NewDecoder(strings.NewReader(answer))
		dec.DisallowUnknownFields()
		if len(answer) > 64<<10 || !json.Valid([]byte(answer)) || dec.Decode(&decision) != nil || decision.Calls == nil {
			return nil, ErrDraft
		}
		if len(decision.Calls) == 0 || len(decision.Calls)+len(req.Results) > maxBuilderCalls {
			return nil, ErrDraft
		}
		req.Feedback = "Continue the existing draft and call validate when ready."
		for i, c := range decision.Calls {
			if !allowed[c.Tool] || (c.Tool == "validate" && i != len(decision.Calls)-1) {
				req.Feedback = "Only listed authoring tools are allowed. Call validate last."
				break
			}
			if len(c.Args) == 0 {
				c.Args = json.RawMessage("{}")
			}
			res, err := client.CallTool(ctx, &mcp.CallToolParams{Name: c.Tool, Arguments: c.Args})
			if err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				req.Feedback = fmt.Sprintf("Check the argument schema for %s. Remaining calls were not processed.", c.Tool)
				break
			}
			r := BuilderToolResult{Tool: c.Tool, Args: c.Args}
			if res.IsError {
				r.Failure = "Invalid arguments"
				if len(res.Content) > 0 {
					if msg, ok := res.Content[0].(*mcp.TextContent); ok {
						r.Failure = msg.Text[:min(512, len(msg.Text))]
					}
				}
			} else {
				raw, err := json.Marshal(res.StructuredContent)
				var ack receipt
				if err != nil || json.Unmarshal(raw, &ack) != nil {
					return nil, ErrDraft
				}
				r.Step, r.Valid = ack.Step, ack.Valid
			}
			if observe != nil {
				observe(r)
			}
			if res.IsError {
				// Only accepted edits are part of the working draft.
				r.Args = nil
			}
			req.Results = append(req.Results, r)
			if res.IsError {
				req.Feedback = "Correct the last failed call. Later calls were not processed. Make the correction in place or restart with begin."
				break
			}
			if c.Tool == "validate" && r.Valid {
				return session.checked()
			}
		}
	}
	return nil, ErrDraft
}
