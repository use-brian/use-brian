package builtin

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"strings"

	"use-brian-v2/backend/postgres"
)

// Generate native Open XML packages directly from the supported editing model.
// Strings are always text, including spreadsheet cells beginning with '='.
const (
	relNS      = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
	packageNS  = "http://schemas.openxmlformats.org/package/2006"
	mimePrefix = "application/vnd.openxmlformats-officedocument."
	sheetsNS   = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
	deckNS     = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="` + relNS + `"`
	tree       = `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`
)

func escaped(s string) string {
	var b strings.Builder
	xml.EscapeText(&b, []byte(s))
	return b.String()
}
func relationships(links ...string) string {
	var b strings.Builder
	fmt.Fprintf(&b, `<Relationships xmlns="%s/relationships">`, packageNS)
	for i, link := range links {
		kind, path, _ := strings.Cut(link, ":")
		fmt.Fprintf(&b, `<Relationship Id="rId%d" Type="%s/%s" Target="%s"/>`, i+1, relNS, kind, path)
	}
	return b.String() + "</Relationships>"
}

type parts map[string]string

func exportOffice(item postgres.Item, s snapshot) (any, error) {
	files := parts{}
	var ext, mime, root string
	switch item.Family {
	case "document":
		ext, mime, root = "docx", "wordprocessingml.document", "word/document.xml"
		var body strings.Builder
		for _, line := range strings.Split(s.Text, "\n") {
			fmt.Fprintf(&body, `<w:p><w:r><w:t xml:space="preserve">%s</w:t></w:r></w:p>`, escaped(line))
		}
		files[root] = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` + body.String() + "</w:body></w:document>"
	case "spreadsheet":
		ext, mime, root = "xlsx", "spreadsheetml.sheet", "xl/workbook.xml"
		files[root] = workbook(files, s.Worksheets)
	case "presentation":
		ext, mime, root = "pptx", "presentationml.presentation", "ppt/presentation.xml"
		files[root] = presentation(files, s.Slides)
	default:
		return nil, invalid
	}
	files["_rels/.rels"] = relationships("officeDocument:" + root)
	var types strings.Builder
	fmt.Fprintf(&types, `<Types xmlns="%s/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`, packageNS)
	for path := range files {
		if strings.HasSuffix(path, ".rels") {
			continue
		}
		kind := mime + ".main"
		switch {
		case strings.HasPrefix(path, "xl/worksheets/"):
			kind = "spreadsheetml.worksheet"
		case strings.HasPrefix(path, "ppt/slides/"):
			kind = "presentationml.slide"
		case strings.HasPrefix(path, "ppt/slideLayouts/"):
			kind = "presentationml.slideLayout"
		case strings.HasPrefix(path, "ppt/slideMasters/"):
			kind = "presentationml.slideMaster"
		}
		fmt.Fprintf(&types, `<Override PartName="/%s" ContentType="%s%s+xml"/>`, path, mimePrefix, kind)
	}
	files["[Content_Types].xml"] = types.String() + "</Types>"
	var out bytes.Buffer
	zw := zip.NewWriter(&out)
	for path, body := range files {
		writer, err := zw.Create(path)
		if err != nil {
			return nil, err
		}
		if _, err = writer.Write([]byte(xml.Header + body)); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	name := strings.NewReplacer("/", "-", "\\", "-").Replace(item.Title)
	return map[string]any{"artifactId": item.ID, "version": item.Version, "filename": name + "." + ext, "mimeType": mimePrefix + mime, "base64": base64.StdEncoding.EncodeToString(out.Bytes())}, nil
}

func col(n int) string {
	var s string
	for n > 0 {
		n--
		s = string(rune('A'+n%26)) + s
		n /= 26
	}
	return s
}
func workbook(files parts, sheets []sheet) string {
	var links []string
	var list strings.Builder
	for i, s := range sheets {
		path := fmt.Sprintf("worksheets/sheet%d.xml", i+1)
		links = append(links, "worksheet:"+path)
		fmt.Fprintf(&list, `<sheet name="%s" sheetId="%d" r:id="rId%d"/>`, escaped(s.Name), i+1, i+1)
		var rows strings.Builder
		for y, row := range s.Rows {
			fmt.Fprintf(&rows, `<row r="%d">`, y+1)
			for x, value := range row {
				ref := fmt.Sprintf("%s%d", col(x+1), y+1)
				switch v := value.(type) {
				case string:
					fmt.Fprintf(&rows, `<c r="%s" t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>`, ref, escaped(v))
				case json.Number:
					fmt.Fprintf(&rows, `<c r="%s"><v>%s</v></c>`, ref, v)
				case bool:
					b := 0
					if v {
						b = 1
					}
					fmt.Fprintf(&rows, `<c r="%s" t="b"><v>%d</v></c>`, ref, b)
				}
			}
			rows.WriteString("</row>")
		}
		files["xl/"+path] = `<worksheet xmlns="` + sheetsNS + `"><sheetData>` + rows.String() + "</sheetData></worksheet>"
	}
	files["xl/_rels/workbook.xml.rels"] = relationships(links...)
	return `<workbook xmlns="` + sheetsNS + `" xmlns:r="` + relNS + `"><sheets>` + list.String() + "</sheets></workbook>"
}

func textBox(id, y, h, pt int, text string) string {
	var lines strings.Builder
	for _, line := range strings.Split(text, "\n") {
		fmt.Fprintf(&lines, `<a:p><a:r><a:rPr sz="%d"><a:solidFill><a:srgbClr val="192C35"/></a:solidFill></a:rPr><a:t>%s</a:t></a:r></a:p>`, pt*100, escaped(line))
	}
	return fmt.Sprintf(`<p:sp><p:nvSpPr><p:cNvPr id="%d" name="Text %d"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="700000" y="%d"/><a:ext cx="10700000" cy="%d"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>%s</p:txBody></p:sp>`, id, id, y, h, lines.String())
}
func presentation(files parts, slides []slide) string {
	links := []string{"slideMaster:slideMasters/slideMaster1.xml"}
	blank := "<p:cSld>" + tree + "</p:spTree></p:cSld>"
	files["ppt/slideMasters/slideMaster1.xml"] = "<p:sldMaster " + deckNS + ">" + blank + `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`
	files["ppt/slideMasters/_rels/slideMaster1.xml.rels"] = relationships("slideLayout:../slideLayouts/slideLayout1.xml")
	files["ppt/slideLayouts/slideLayout1.xml"] = "<p:sldLayout " + deckNS + ` type="blank">` + blank + "</p:sldLayout>"
	files["ppt/slideLayouts/_rels/slideLayout1.xml.rels"] = relationships("slideMaster:../slideMasters/slideMaster1.xml")
	var list strings.Builder
	for i, s := range slides {
		name := fmt.Sprintf("slide%d.xml", i+1)
		links = append(links, "slide:slides/"+name)
		fmt.Fprintf(&list, `<p:sldId id="%d" r:id="rId%d"/>`, 256+i, i+2)
		files["ppt/slides/"+name] = "<p:sld " + deckNS + "><p:cSld>" + tree + textBox(2, 500000, 1250000, 36, s.Title) + textBox(3, 1900000, 4400000, 21, s.Body) + "</p:spTree></p:cSld></p:sld>"
		files["ppt/slides/_rels/"+name+".rels"] = relationships("slideLayout:../slideLayouts/slideLayout1.xml")
	}
	files["ppt/_rels/presentation.xml.rels"] = relationships(links...)
	return "<p:presentation " + deckNS + `><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>` + list.String() + `</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`
}
