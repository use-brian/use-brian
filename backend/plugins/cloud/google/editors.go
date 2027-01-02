package google

import (
	"crypto/rand"
	"net/url"
)

const (
	docsAPI   = "https://docs.googleapis.com/v1/documents"
	sheetsAPI = "https://sheets.googleapis.com/v4/spreadsheets"
	slidesAPI = "https://slides.googleapis.com/v1/presentations"
)

func (s *session) docs(name string, a inputs) (object, error) {
	doc := docsAPI + "/" + a.segment("documentId")
	switch name {
	case "googleDocsGetContent":
		return s.api("GET", doc, nil, nil)
	case "googleDocsCreate":
		return s.api("POST", docsAPI, nil, a.pick("title"))
	case "googleDocsAppendText":
		return s.batch(doc, object{"insertText": object{"endOfSegmentLocation": object{}, "text": a["text"]}})
	case "googleDocsReplaceText":
		return s.batch(doc, object{"replaceAllText": object{"containsText": object{"text": a["findText"], "matchCase": true}, "replaceText": a["replaceText"]}})
	}
	return nil, errInput
}

func (s *session) sheets(name string, a inputs) (object, error) {
	book := sheetsAPI + "/" + a.segment("spreadsheetId")
	cells := book + "/values/" + a.segment("range")
	switch name {
	case "googleSheetsCreate":
		return s.api("POST", sheetsAPI, nil, object{"properties": a.pick("title")})
	case "googleSheetsGetInfo":
		return s.api("GET", book, url.Values{"fields": {"spreadsheetId,spreadsheetUrl,properties,sheets(properties)"}}, nil)
	case "googleSheetsReadRange":
		return s.api("GET", cells, nil, nil)
	case "googleSheetsWriteRange", "googleSheetsAppendRows":
		if len(a.list("values")) == 0 {
			return nil, errInput
		}
		for _, row := range a.list("values") {
			cols, ok := row.([]any)
			if !ok || len(cols) == 0 {
				return nil, errInput
			}
			for _, v := range cols {
				switch v.(type) {
				case float64, string, bool:
				default:
					return nil, errInput
				}
			}
		}
		q := url.Values{"valueInputOption": {"RAW"}}
		if name == "googleSheetsAppendRows" {
			return s.api("POST", cells+":append", q, a.pick("values"))
		}
		return s.api("PUT", cells, q, a.pick("values"))
	case "googleSheetsFormat":
		return s.format(book, a)
	}
	return nil, errInput
}

func (s *session) format(book string, a inputs) (object, error) {
	meta, err := s.api("GET", book, url.Values{"fields": {"sheets(properties(sheetId,title))"}}, nil)
	if err != nil {
		return nil, err
	}
	sheets, _ := meta["sheets"].([]any)
	for _, sheet := range sheets {
		tab, _ := sheet.(object)
		props, _ := tab["properties"].(object)
		id, ok := props["sheetId"].(float64)
		if !ok {
			return nil, errCall
		}
		if a.str("sheetName") != "" && props["title"] != a["sheetName"] {
			continue
		}
		var requests []object
		for _, key := range []string{"Rows", "Columns"} {
			if n := a["freeze"+key]; n != nil {
				field := "frozen" + key[:len(key)-1] + "Count"
				requests = append(requests, object{"updateSheetProperties": object{"properties": object{"sheetId": id, "gridProperties": object{field: n}}, "fields": "gridProperties." + field}})
			}
		}
		if a["boldHeader"] != nil {
			requests = append(requests, object{"repeatCell": object{"range": object{"sheetId": id, "endRowIndex": 1}, "cell": object{"userEnteredFormat": object{"textFormat": object{"bold": a["boldHeader"]}}}, "fields": "userEnteredFormat.textFormat.bold"}})
		}
		if a["wrapText"] != nil {
			strategy := "WRAP"
			if a["wrapText"] == false {
				strategy = "OVERFLOW_CELL"
			}
			requests = append(requests, object{"repeatCell": object{"range": object{"sheetId": id}, "cell": object{"userEnteredFormat": object{"wrapStrategy": strategy}}, "fields": "userEnteredFormat.wrapStrategy"}})
		}
		if a["autoResizeColumns"] == true {
			requests = append(requests, object{"autoResizeDimensions": object{"dimensions": object{"sheetId": id, "dimension": "COLUMNS"}}})
		}
		if len(requests) == 0 {
			return nil, errInput
		}
		return s.batch(book, requests...)
	}
	return nil, errInput
}

func (s *session) slides(name string, a inputs) (object, error) {
	deck := slidesAPI + "/" + a.segment("presentationId")
	slide := object{"objectId": a["slideObjectId"]}
	switch name {
	case "googleSlidesCreatePresentation":
		return s.api("POST", slidesAPI, nil, a.pick("title"))
	case "googleSlidesGetPresentation":
		return s.api("GET", deck, nil, nil)
	case "googleSlidesGetSlideContent":
		data, err := s.api("GET", deck, url.Values{"fields": {"slides"}}, nil)
		if err != nil {
			return nil, err
		}
		pages, _ := data["slides"].([]any)
		i := a["slideIndex"].(int)
		if i >= len(pages) {
			return nil, errInput
		}
		page, ok := pages[i].(object)
		if !ok {
			return nil, errCall
		}
		return page, nil
	case "googleSlidesGetThumbnail":
		size := a.str("size")
		if size == "" {
			size = "MEDIUM"
		}
		return s.api("GET", deck+"/pages/"+a.segment("slideObjectId")+"/thumbnail", url.Values{"thumbnailProperties.thumbnailSize": {size}}, nil)
	case "googleSlidesCreateSlide":
		return s.createSlide(deck, a)
	case "googleSlidesUpdateSlideContent":
		return s.updateSlide(deck, a)
	case "googleSlidesDeleteSlide":
		return s.batch(deck, object{"deleteObject": slide})
	case "googleSlidesDuplicateSlide":
		return s.batch(deck, object{"duplicateObject": slide})
	case "googleSlidesReorderSlides":
		if len(a.list("slideObjectIds")) == 0 {
			return nil, errInput
		}
		for _, id := range a.list("slideObjectIds") {
			if v, ok := id.(string); !ok || v == "" {
				return nil, errInput
			}
		}
		return s.batch(deck, object{"updateSlidesPosition": a.pick("slideObjectIds", "insertionIndex")})
	}
	return nil, errInput
}

// Assign shape IDs in the create request so inserting text is part of the same atomic batch.
func (s *session) createSlide(deck string, a inputs) (object, error) {
	layout := a.str("layout")
	placeholders, _ := a["placeholders"].(object)
	if len(placeholders) > 32 {
		return nil, errInput
	}
	if layout == "" {
		layout = "BLANK"
		if len(placeholders) > 0 {
			layout = "TITLE_AND_BODY"
			if placeholders["SUBTITLE"] != nil {
				layout = "TITLE"
			}
		}
	}
	body := a.pick("insertionIndex")
	body["slideLayoutReference"] = object{"predefinedLayout": layout}
	requests := []object{{"createSlide": body}}
	var mappings []object
	for role, value := range placeholders {
		text, ok := value.(string)
		if !ok || role == "" || text == "" {
			return nil, errInput
		}
		id := "shape_" + rand.Text()
		mappings = append(mappings, object{"layoutPlaceholder": object{"type": role, "index": 0}, "objectId": id})
		requests = append(requests, object{"insertText": object{"objectId": id, "text": text, "insertionIndex": 0}})
	}
	if len(mappings) > 0 {
		body["placeholderIdMappings"] = mappings
	}
	return s.batch(deck, requests...)
}

func (s *session) updateSlide(deck string, a inputs) (object, error) {
	updates := a.list("updates")
	if len(updates) == 0 || len(updates) > 100 {
		return nil, errInput
	}
	page, err := s.api("GET", deck+"/pages/"+a.segment("slideObjectId"), nil, nil)
	if err != nil {
		return nil, err
	}
	elements, _ := page["pageElements"].([]any)
	shapes := map[string]object{}
	roles := map[string][]string{}
	for _, element := range elements {
		el, _ := element.(object)
		id, _ := el["objectId"].(string)
		shape, _ := el["shape"].(object)
		if id == "" || shape == nil {
			continue
		}
		shapes[id] = shape
		ph, _ := shape["placeholder"].(object)
		if role, ok := ph["type"].(string); ok {
			roles[role] = append(roles[role], id)
		}
	}
	var requests []object
	for _, update := range updates {
		u, _ := update.(object)
		text, ok := u["text"].(string)
		if !ok || len(u) != 2 {
			return nil, errInput
		}
		id, _ := u["shapeObjectId"].(string)
		if role, ok := u["placeholderType"].(string); ok {
			if len(roles[role]) != 1 {
				return nil, errInput
			}
			id = roles[role][0]
		}
		shape := shapes[id]
		if shape == nil {
			return nil, errInput
		}
		delete(shapes, id)
		if shape["text"] != nil {
			requests = append(requests, object{"deleteText": object{"objectId": id, "textRange": object{"type": "ALL"}}})
		}
		if text != "" {
			requests = append(requests, object{"insertText": object{"objectId": id, "insertionIndex": 0, "text": text}})
		}
	}
	if len(requests) == 0 {
		return nil, errInput
	}
	return s.batch(deck, requests...)
}
