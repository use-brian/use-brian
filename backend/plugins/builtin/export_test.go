package builtin

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"io"
	"strings"
	"testing"

	"use-brian-v2/backend/postgres"
)

func TestOfficeExports(t *testing.T) {
	const text = "=A1 & <note>"
	for _, tt := range []struct {
		family, extension, part string
		data                    snapshot
	}{
		{"document", "docx", "word/document.xml", snapshot{Text: text}},
		{"presentation", "pptx", "ppt/slides/slide2.xml", snapshot{Slides: []slide{{Title: "Intro"}, {Body: text}}}},
		{"spreadsheet", "xlsx", "xl/worksheets/sheet1.xml", snapshot{Worksheets: []sheet{{Name: "Q&A", Rows: [][]any{{text, json.Number("12"), true, nil}}}}}},
	} {
		t.Run(tt.family, func(t *testing.T) {
			out, err := exportOffice(postgres.Item{Family: tt.family, Title: "A/B"}, tt.data)
			if err != nil {
				t.Fatal(err)
			}
			result := out.(map[string]any)
			if result["filename"] != "A-B."+tt.extension {
				t.Fatal(result["filename"])
			}
			raw, err := base64.StdEncoding.DecodeString(result["base64"].(string))
			if err != nil {
				t.Fatal(err)
			}
			z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
			if err != nil {
				t.Fatal(err)
			}
			parts := map[string]string{}
			for _, f := range z.File {
				r, err := f.Open()
				if err != nil {
					t.Fatal(err)
				}
				data, err := io.ReadAll(r)
				r.Close()
				if err != nil {
					t.Fatal(err)
				}
				var root struct{ XMLName xml.Name }
				if err := xml.Unmarshal(data, &root); err != nil {
					t.Fatalf("%s: %v", f.Name, err)
				}
				parts[f.Name] = string(data)
			}
			if parts["[Content_Types].xml"] == "" || parts["_rels/.rels"] == "" || !strings.Contains(parts[tt.part], escaped(text)) {
				t.Fatal("missing package metadata or escaped text")
			}
			if tt.family == "spreadsheet" && (!strings.Contains(parts[tt.part], `t="inlineStr"`) || strings.Contains(parts[tt.part], "<f>") || !strings.Contains(parts[tt.part], "<v>12</v>")) {
				t.Fatal("unexpected cell types")
			}
		})
	}
}
