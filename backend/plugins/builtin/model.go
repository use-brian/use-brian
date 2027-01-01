// Package builtin provides workspace-bound plugin tools.
package builtin

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"strings"
	"unicode/utf8"
	"use-brian-v2/backend/tools"
)

var invalid = tools.ErrInput

func decode(raw []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		return invalid
	}
	return nil
}

type block struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Text    string `json:"text,omitempty"`
	Level   int    `json:"level,omitempty"`
	Checked bool   `json:"checked,omitempty"`
}
type page struct {
	Icon   string  `json:"icon,omitempty"`
	Blocks []block `json:"blocks"`
}
type op struct {
	Op      string          `json:"op"`
	Block   block           `json:"block"`
	BlockID string          `json:"blockId"`
	After   string          `json:"after"`
	Patch   json.RawMessage `json:"patch"`
	Title   string          `json:"title"`
	Icon    string          `json:"icon"`
}

func (p page) find(id string) int {
	return slices.IndexFunc(p.Blocks, func(b block) bool { return b.ID == id })
}

func blockID() string { var b [16]byte; rand.Read(b[:]); return fmt.Sprintf("%x", b) }

func (p *page) validate() error {
	if len(p.Blocks) > 1000 || len(p.Icon) > 128 {
		return invalid
	}
	ids := map[string]bool{}
	for i := range p.Blocks {
		b := &p.Blocks[i]
		if b.ID == "" {
			b.ID = blockID()
		}
		if ids[b.ID] || b.ID == "start" || b.ID == "end" || len(b.ID) > 128 || utf8.RuneCountInString(b.Text) > 8192 {
			return invalid
		}
		ids[b.ID] = true
		switch b.Kind {
		case "heading":
			if b.Level == 0 {
				b.Level = 1
			}
			if b.Level < 1 || b.Level > 4 {
				return invalid
			}
		case "text", "code", "quote", "divider", "callout", "to_do", "bulleted_list_item", "numbered_list_item":
		default:
			return invalid
		}
	}
	if p.Blocks == nil {
		p.Blocks = []block{}
	}
	return nil
}

// Page operations follow the original anchor and temporary ID semantics.
// Nothing is persisted until the complete patch validates.
func (p *page) apply(title *string, ops []op, ids map[string]string) error {
	if len(ops) > 1000 {
		return invalid
	}
	resolve := func(id string) string {
		if ids[id] != "" {
			return ids[id]
		}
		return id
	}
	for _, o := range ops {
		index := p.find(resolve(o.BlockID))
		switch o.Op {
		case "setTitle":
			*title = o.Title
		case "setIcon":
			p.Icon = o.Icon
		case "edit":
			if index < 0 || len(o.Patch) == 0 {
				return invalid
			}
			b := p.Blocks[index]
			if decode(o.Patch, &b) != nil || b.ID != p.Blocks[index].ID || b.Kind != p.Blocks[index].Kind {
				return invalid
			}
			p.Blocks[index] = b
		case "delete":
			if index < 0 {
				return invalid
			}
			p.Blocks = slices.Delete(p.Blocks, index, index+1)
		case "add", "move":
			b := o.Block
			if o.Op == "move" {
				if index < 0 || o.After == "" {
					return invalid
				}
				b = p.Blocks[index]
				p.Blocks = slices.Delete(p.Blocks, index, index+1)
			} else {
				if b.ID == "" || strings.HasPrefix(b.ID, "tmp-") {
					fresh := blockID()
					if b.ID != "" {
						if ids[b.ID] != "" {
							return invalid
						}
						ids[b.ID] = fresh
					}
					b.ID = fresh
				}
				if p.find(b.ID) >= 0 {
					return invalid
				}
			}
			at := len(p.Blocks)
			switch o.After {
			case "start":
				at = 0
			case "", "end":
			default:
				at = p.find(resolve(o.After)) + 1
				if at == 0 {
					return invalid
				}
			}
			p.Blocks = slices.Insert(p.Blocks, at, b)
		default:
			return invalid
		}
	}
	return nil
}

func (p page) markdown() string {
	lines := make([]string, 0, len(p.Blocks))
	for _, b := range p.Blocks {
		s := b.Text
		switch b.Kind {
		case "heading":
			s = strings.Repeat("#", b.Level) + " " + s
		case "divider":
			s = "---"
		case "code":
			s = "```\n" + s + "\n```"
		case "quote", "callout":
			s = "> " + s
		case "to_do":
			if b.Checked {
				s = "- [x] " + s
			} else {
				s = "- [ ] " + s
			}
		case "bulleted_list_item":
			s = "- " + s
		case "numbered_list_item":
			s = "1. " + s
		}
		lines = append(lines, s)
	}
	return strings.Join(lines, "\n\n")
}

type slide struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}
type sheet struct {
	Name string  `json:"name"`
	Rows [][]any `json:"rows"`
}
type snapshot struct {
	Text       string  `json:"text,omitempty"`
	Slides     []slide `json:"slides,omitempty"`
	Worksheets []sheet `json:"worksheets,omitempty"`
}

func (s snapshot) validate(family string) error {
	switch family {
	case "document":
		if s.Slides != nil || s.Worksheets != nil {
			return invalid
		}
	case "presentation":
		if len(s.Slides) < 1 || len(s.Slides) > 250 || s.Worksheets != nil || s.Text != "" {
			return invalid
		}
	case "spreadsheet":
		if len(s.Worksheets) < 1 || len(s.Worksheets) > 50 || s.Slides != nil || s.Text != "" {
			return invalid
		}
		seen := map[string]bool{}
		for _, ws := range s.Worksheets {
			name := strings.ToLower(strings.TrimSpace(ws.Name))
			if name == "" || seen[name] || strings.ContainsAny(name, "[]:*?/\\") || utf8.RuneCountInString(ws.Name) > 31 || ws.Rows == nil || len(ws.Rows) > 10000 {
				return invalid
			}
			seen[name] = true
			for _, row := range ws.Rows {
				if row == nil || len(row) > 256 {
					return invalid
				}
				for _, value := range row {
					switch value.(type) {
					case string, json.Number, bool, nil:
					default:
						return invalid
					}
				}
			}
		}
	default:
		return invalid
	}
	return nil
}
func (s snapshot) plain() string {
	if s.Text != "" {
		return s.Text
	}
	var lines []string
	for _, v := range s.Slides {
		lines = append(lines, v.Title, v.Body)
	}
	for _, ws := range s.Worksheets {
		lines = append(lines, ws.Name)
		for _, row := range ws.Rows {
			cells := make([]string, len(row))
			for i, v := range row {
				if v != nil {
					cells[i] = fmt.Sprint(v)
				}
			}
			lines = append(lines, strings.Join(cells, "\t"))
		}
	}
	return strings.Join(lines, "\n")
}
