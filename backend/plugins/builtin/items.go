package builtin

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"

	"use-brian-v2/backend/postgres"
)

type input struct {
	Tag         string    `json:"tag"`
	Title       string    `json:"title"`
	Text        string    `json:"text"`
	Query       string    `json:"query"`
	Offset      int       `json:"offset"`
	Archived    bool      `json:"archived"`
	Version     int64     `json:"version"`
	Expected    int64     `json:"expectedVersion"`
	PageID      string    `json:"pageId"`
	Page        *page     `json:"page"`
	Icon        string    `json:"icon"`
	Ops         []op      `json:"ops"`
	BlockID     string    `json:"blockId"`
	HeadingID   string    `json:"headingId"`
	FromBlockID string    `json:"fromBlockId"`
	ToBlockID   string    `json:"toBlockId"`
	ArtifactID  string    `json:"artifactId"`
	Family      string    `json:"family"`
	Snapshot    *snapshot `json:"snapshot"`
}

func operate(ctx context.Context, lib *postgres.Library, spec tool, in input, key string) (any, error) {
	if in.Offset < 0 || in.Version < 0 {
		return nil, invalid
	}
	id := in.PageID
	if spec.provider == "office" {
		id = in.ArtifactID
	}
	if spec.write && key != "" {
		previous, err := lib.Read(ctx, "", 0, key)
		if err == nil {
			return present(previous, previous.StepIDs)
		}
		if !errors.Is(err, postgres.ErrMissing) {
			return nil, err
		}
	}
	switch spec.name {
	case "listPages", "listOfficeArtifacts":
		items, err := lib.List(ctx, in.Archived, in.Query, in.Offset)
		return map[string]any{"items": items}, err
	case "getPageHistory", "getOfficeHistory":
		items, err := lib.History(ctx, id, in.Offset)
		return map[string]any{"versions": items}, err
	}
	var item postgres.Item
	create := spec.name == "renderPage" || spec.name == "createOfficeArtifact"
	if create {
		item.Tag = in.Tag
		item.Title = in.Title
		item.Family = in.Family
		if spec.provider == "page" {
			item.Family = "page"
		}
	} else {
		var err error
		version := in.Version
		if spec.write {
			version = 0
		}
		item, err = lib.Read(ctx, id, version, "")
		if err != nil {
			return nil, err
		}
		if spec.write && item.Version != in.Expected {
			return nil, postgres.ErrVersion
		}
	}
	ids := map[string]string{}
	switch spec.name {
	case "changeOfficeLifecycle", "changePageLifecycle":
		item.Archived = in.Archived
	case "restorePageVersion", "restoreOfficeVersion":
		if in.Version < 1 {
			return nil, invalid
		}
		old, err := lib.Read(ctx, id, in.Version, "")
		if err != nil {
			return nil, err
		}
		item.Content, item.Title, item.Archived = old.Content, old.Title, false
	case "renderPage", "patchPage":
		if item.Archived {
			return nil, invalid
		}
		var p page
		if in.Page != nil {
			if len(in.Ops) > 0 {
				return nil, invalid
			}
			p = *in.Page
		} else if create {
			if in.Text != "" {
				p.Blocks = []block{{Kind: "text", Text: in.Text}}
			}
		} else if err := decode(item.Content, &p); err != nil {
			return nil, err
		}
		if in.Icon != "" {
			p.Icon = in.Icon
		}
		if in.Title != "" {
			item.Title = in.Title
		}
		if err := p.apply(&item.Title, in.Ops, ids); err != nil {
			return nil, err
		}
		if err := p.validate(); err != nil {
			return nil, err
		}
		item.Content, _ = json.Marshal(p)
	case "createOfficeArtifact", "reviseOfficeArtifact":
		if item.Archived {
			return nil, invalid
		}
		if in.Title != "" {
			item.Title = in.Title
		}
		var s snapshot
		if in.Snapshot != nil {
			s = *in.Snapshot
		} else if !create && in.Text == "" {
			if err := decode(item.Content, &s); err != nil {
				return nil, err
			}
		} else {
			switch item.Family {
			case "document":
				s.Text = in.Text
			case "presentation":
				s.Slides = []slide{{Title: item.Title, Body: in.Text}}
			case "spreadsheet":
				s.Worksheets = []sheet{{Name: "Sheet 1", Rows: [][]any{{in.Text}}}}
			}
		}
		if err := s.validate(item.Family); err != nil {
			return nil, err
		}
		item.Content, _ = json.Marshal(s)
	case "getBlock", "getSection", "getBlockRange", "exportPage":
		var p page
		if err := decode(item.Content, &p); err != nil {
			return nil, err
		}
		switch spec.name {
		case "getSection":
			start := p.find(in.HeadingID)
			if start < 0 {
				return nil, postgres.ErrMissing
			}
			head := p.Blocks[start]
			if head.Kind != "heading" {
				return nil, invalid
			}
			end := start + 1
			for ; end < len(p.Blocks); end++ {
				b := p.Blocks[end]
				if b.Kind == "heading" && b.Level <= head.Level {
					break
				}
			}
			return map[string]any{"pageId": id, "version": item.Version, "headingId": head.ID, "blocks": p.Blocks[start:end]}, nil
		case "getBlockRange":
			from, to := p.find(in.FromBlockID), p.find(in.ToBlockID)
			if from < 0 || to < 0 {
				return nil, postgres.ErrMissing
			}
			if to < from {
				return nil, invalid
			}
			return map[string]any{"pageId": id, "version": item.Version, "fromBlockId": in.FromBlockID, "toBlockId": in.ToBlockID, "blocks": p.Blocks[from : to+1]}, nil
		case "exportPage":
			return map[string]any{"pageId": id, "title": item.Title, "version": item.Version, "markdown": p.markdown(), "text": p.markdown()}, nil
		}
		i := p.find(in.BlockID)
		if i < 0 {
			return nil, postgres.ErrMissing
		}
		return map[string]any{"pageId": id, "version": item.Version, "block": p.Blocks[i]}, nil
	case "exportOfficeArtifact":
		var s snapshot
		if err := decode(item.Content, &s); err != nil {
			return nil, err
		}
		return exportOffice(item, s)
	}
	if spec.write {
		item.Title = strings.TrimSpace(item.Title)
		if item.Title == "" || utf8.RuneCountInString(item.Title) > 255 || len(item.Content) > 384<<10 {
			return nil, invalid
		}
		var err error
		item.StepIDs = nil
		if key != "" && len(ids) > 0 {
			item.StepIDs = ids
		}
		item, err = lib.Save(ctx, item, key)
		if err != nil {
			return nil, err
		}
	}
	return present(item, ids)
}

func present(item postgres.Item, ids map[string]string) (any, error) {
	out := map[string]any{"tag": item.Tag, "id": item.ID, "family": item.Family, "title": item.Title, "version": item.Version, "archived": item.Archived, "updatedAt": item.Updated}
	if item.Family == "page" {
		var p page
		if err := decode(item.Content, &p); err != nil {
			return nil, err
		}
		out["pageId"], out["page"], out["text"] = item.ID, p, p.markdown()
		if len(ids) > 0 {
			out["idMap"] = ids
		}
	} else {
		var s snapshot
		if err := decode(item.Content, &s); err != nil {
			return nil, err
		}
		out["artifactId"], out["snapshot"], out["text"] = item.ID, s, s.plain()
	}
	return out, nil
}
