// Package tools binds operator-configured HTTP and MCP calls to workflow actions.
package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/workflow"
)

// Category describes a capability independently of its transport.
type Category string

const (
	DataRetrieval Category = "data_retrieval"
	Contacts      Category = "contacts"
	Email         Category = "email"
	Communication Category = "communication"
	API                    = "api"
	MCP                    = "mcp"
)

// DataSpec describes the workflow-facing object, independent of remote argument names.
type DataSpec struct {
	Description string           `json:"description"`
	Fields      map[string]Field `json:"fields,omitempty"`
}

type Field struct {
	Type        string `json:"type"`
	Description string `json:"description"`
}

// Definition is registered at startup in Go. Only Info is published.
type Definition struct {
	Name        string
	Categories  []Category
	Description string
	InputSpec   DataSpec
	OutputSpec  DataSpec
	Type        string
	URL         string
	Method      string
	Tool        string
	TokenEnv    string
	Input       map[string]string
}

type Info struct {
	Provider       string     `json:"provider,omitempty"`
	Name           string     `json:"name"`
	Type           string     `json:"type"`
	Categories     []Category `json:"categories"`
	Description    string     `json:"description,omitempty"`
	InputSpec      DataSpec   `json:"input"`
	OutputSpec     DataSpec   `json:"output"`
	RequiredInputs []string   `json:"requiredInputs,omitempty"`
}

type Catalog map[Category][]Info

func (d Definition) info() (Info, error) {
	var categories []Category
	for _, category := range d.Categories {
		category = Category(strings.TrimSpace(string(category)))
		if category == "" {
			return Info{}, errors.New("empty category")
		}
		if !slices.Contains(categories, category) {
			categories = append(categories, category)
		}
	}
	if len(categories) == 0 {
		return Info{}, errors.New("missing categories")
	}
	if err := d.InputSpec.validate("input"); err != nil {
		return Info{}, err
	}
	if err := d.OutputSpec.validate("output"); err != nil {
		return Info{}, err
	}
	fields := make([]string, 0, len(d.Input))
	for _, field := range d.Input {
		if _, ok := d.InputSpec.Fields[field]; !ok {
			return Info{}, fmt.Errorf("missing description for required input %q", field)
		}
		fields = append(fields, field)
	}
	slices.Sort(fields)
	d.InputSpec.Fields = maps.Clone(d.InputSpec.Fields)
	d.OutputSpec.Fields = maps.Clone(d.OutputSpec.Fields)
	return Info{
		Name: d.Name, Type: d.Type, Categories: categories, Description: d.Description,
		InputSpec: d.InputSpec, OutputSpec: d.OutputSpec, RequiredInputs: slices.Compact(fields),
	}, nil
}

func (s DataSpec) validate(direction string) error {
	if strings.TrimSpace(s.Description) == "" {
		return fmt.Errorf("missing %s description", direction)
	}
	for name, field := range s.Fields {
		if strings.TrimSpace(name) == "" || strings.TrimSpace(field.Type) == "" || strings.TrimSpace(field.Description) == "" {
			return fmt.Errorf("incomplete %s field %q", direction, name)
		}
	}
	return nil
}

var (
	ErrInput    = errors.New("invalid or missing tool input")
	ErrCall     = errors.New("external tool call failed")
	namePattern = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_.-]*$`)
)

// Register validates the whole set before publishing any named action.
// Categories are discovery metadata and never trigger execution.
func Register(defs []Definition, handlers map[string]actions.Workflow) (Catalog, error) {
	catalog := Catalog{}
	additions := map[string]actions.Workflow{}
	for i, def := range defs {
		_, exists := handlers[def.Name]
		_, duplicate := additions[def.Name]
		if !namePattern.MatchString(def.Name) || exists || duplicate || def.Name == "demo" || def.Name == "notify" || def.Name == "llm" || def.Name == "agent" || def.Name == "listWorkflowTools" || def.Name == "draftWorkflow" || def.Name == "validateWorkflow" {
			return nil, fmt.Errorf("tool %d has an invalid or reserved name", i+1)
		}
		info, err := def.info()
		if err != nil {
			return nil, fmt.Errorf("tool %s: %w", def.Name, err)
		}
		def.Input = maps.Clone(def.Input)
		action, err := def.action()
		if err != nil {
			return nil, fmt.Errorf("tool %s: %w", def.Name, err)
		}
		additions[def.Name] = actions.Once(action)
		for _, category := range info.Categories {
			catalog[category] = append(catalog[category], info)
		}
	}
	for name, w := range additions {
		handlers[name] = w
	}
	return catalog, nil
}

func (d Definition) action() (actions.Action, error) {
	u, err := url.Parse(d.URL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return nil, errors.New("expected an HTTP(S) endpoint without embedded credentials or fragment")
	}
	for dest, source := range d.Input {
		if dest == "" || source == "" {
			return nil, errors.New("input mappings require nonempty field names")
		}
	}
	var token string
	if d.TokenEnv != "" {
		token = os.Getenv(d.TokenEnv)
		if token == "" {
			return nil, errors.New("configured bearer token is missing")
		}
	}
	client := &http.Client{
		Timeout:       15 * time.Second,
		Transport:     bearerTransport{token: token},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	var call func(context.Context, *http.Client, actions.Object, string) (actions.Object, error)
	switch d.Type {
	case API:
		if d.Tool != "" || (d.Method != "GET" && d.Method != "POST" && d.Method != "PUT" && d.Method != "PATCH") {
			return nil, errors.New("API tools require GET, POST, PUT or PATCH and no MCP tool name")
		}
		call = d.callAPI
	case MCP:
		if strings.TrimSpace(d.Tool) == "" || d.Method != "" {
			return nil, errors.New("MCP tools require a remote tool name and no HTTP method")
		}
		call = d.callMCP
	default:
		return nil, errors.New("type must be api or mcp")
	}
	return func(ctx context.Context, event workflow.Event) (actions.Result, error) {
		input, err := d.arguments(event.Data)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		output, err := call(ctx, client, input, event.IdempotencyKey())
		if err != nil {
			if errors.Is(err, ErrInput) {
				return nil, ErrInput
			}
			if ctx.Err() != nil {
				return nil, errors.Join(ErrCall, ctx.Err())
			}
			// Remote errors can contain request URLs, payloads, or credentials.
			return nil, ErrCall
		}
		return output, nil
	}, nil
}

// Optional mappings select and rename fields from the current step's data.
func (d Definition) arguments(data json.RawMessage) (actions.Object, error) {
	var fields actions.Object
	if json.Unmarshal(data, &fields) != nil || fields == nil {
		return nil, ErrInput
	}
	if d.Input == nil && d.Method != "GET" {
		return fields, nil
	}
	args := actions.Object{}
	for dest, source := range d.Input {
		value, ok := fields[source]
		if !ok {
			return nil, ErrInput
		}
		args[dest] = value
	}
	return args, nil
}
