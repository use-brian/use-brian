// Package google implements Google Workspace tools for an externally authorized account.
package google

import (
	"strings"

	"use-brian-v2/backend/tools"
)

type operation struct {
	name, description, required, optional, outputs string
	write                                          bool
}

const eventFields = "calendarId allDay description location attendees visibility colorId recurrence timeZone availability conference sendUpdates"
const eventResult = "id summary start:object end:object htmlLink attendees"
const fileResult = "id name mimeType webViewLink modifiedTime parents"
const deckResult = "presentationId replies"
const docResult = "documentId replies"

var operations = []operation{
	{"googleCalendarListCalendars", "List calendars accessible to the connected account.", "", "pageToken", "items nextPageToken", false},
	{"googleCalendarListEventColors", "List the global Calendar event and calendar palettes.", "", "", "event calendar", false},
	{"googleCalendarListEvents", "Search expanded calendar events in start order, from now unless timeMin is set.", "", "calendarId query timeMin timeMax maxResults pageToken", "items nextPageToken timeZone timeMin", false},
	{"googleCalendarGetEvent", "Fetch one event or recurring instance.", "eventId", "calendarId", eventResult, false},
	{"googleCalendarQueryFreeBusy", "Get busy periods per calendar for an RFC 3339 window.", "timeMin timeMax", "calendarIds", "calendars timeMin timeMax", false},
	{"googleCalendarCreateEvent", "Create a calendar event. End is exclusive; conference may be google_meet or none.", "summary start end", eventFields, eventResult, true},
	{"googleCalendarUpdateEvent", "Patch the event identified by eventId. Attendees and recurrence replace entire lists.", "eventId", "summary start end " + eventFields, eventResult, true},
	{"googleCalendarDeleteEvent", "Delete the specified calendar event or instance.", "eventId", "calendarId sendUpdates", "deleted", true},
	{"googleDriveListFiles", "Search non-trashed Drive files by full text and optional parent folder.", "", "query folderId maxResults pageToken", "files nextPageToken", false},
	{"googleDriveGetFile", "Read Drive file metadata.", "fileId", "", fileResult, false},
	{"googleDriveGetFileContent", "Read UTF-8 text or export Docs/Slides as plain text and Sheets as CSV.", "fileId", "exportMimeType", "content mimeType", false},
	{"googleDriveCreateFile", "Upload a UTF-8 text file, optionally converting to a native Google document.", "name content", "mimeType folderId", fileResult, true},
	{"googleDriveUpdateFile", "Rename a Drive file or replace its entire content with plain text.", "fileId", "name content", fileResult, true},
	{"gmailListMessages", "Search Gmail for message and thread IDs.", "", "query maxResults pageToken", "messages nextPageToken resultSizeEstimate", false},
	{"gmailGetMessage", "Read a Gmail message including MIME payload (base64url part data).", "messageId", "", "id threadId snippet payload labelIds", false},
	{"gmailSendMessage", "Send a plain-text email through Gmail, optionally from a verified alias.", "to subject body", "cc bcc from", "id threadId labelIds", true},
	{"googleDocsGetContent", "Read a Google document including structured body content.", "documentId", "", "documentId title body:object", false},
	{"googleDocsCreate", "Create a blank Google document.", "title", "", "documentId title", true},
	{"googleDocsAppendText", "Append text at the end of the document body.", "documentId text", "", docResult, true},
	{"googleDocsReplaceText", "Replace all case-sensitive matches in a document.", "documentId findText replaceText", "", docResult, true},
	{"googleSheetsGetInfo", "Get spreadsheet and sheet properties without grid data.", "spreadsheetId", "", "spreadsheetId properties sheets spreadsheetUrl", false},
	{"googleSheetsReadRange", "Read a range of cells in A1 notation.", "spreadsheetId range", "", "range values majorDimension", false},
	{"googleSheetsWriteRange", "Overwrite cells with literal values, not formulas.", "spreadsheetId range values", "", "spreadsheetId updatedRange updatedCells", true},
	{"googleSheetsAppendRows", "Append rows of literal values to a table.", "spreadsheetId range values", "", "spreadsheetId tableRange updates:object", true},
	{"googleSheetsCreate", "Create a blank spreadsheet.", "title", "", "spreadsheetId properties spreadsheetUrl", true},
	{"googleSheetsFormat", "Format the first or named tab: bold the header, freeze rows/columns, wrap text or auto-resize columns.", "spreadsheetId", "sheetName boldHeader freezeRows freezeColumns autoResizeColumns wrapText", "spreadsheetId replies", true},
	{"googleSlidesGetPresentation", "Read presentation metadata and slides.", "presentationId", "", "presentationId title slides", false},
	{"googleSlidesGetSlideContent", "Read one slide by zero-based index.", "presentationId slideIndex", "", "objectId pageElements slideProperties", false},
	{"googleSlidesGetThumbnail", "Get a short-lived slide thumbnail URL; size SMALL, MEDIUM or LARGE.", "presentationId slideObjectId", "size", "contentUrl width height", false},
	{"googleSlidesCreatePresentation", "Create a blank slide deck.", "title", "", "presentationId title", true},
	{"googleSlidesCreateSlide", "Insert a new slide using a predefined layout (default BLANK).", "presentationId", "layout insertionIndex placeholders", deckResult, true},
	{"googleSlidesUpdateSlideContent", "Replace text on the specified slide. Each update contains text and either shapeObjectId or a unique placeholderType.", "presentationId slideObjectId updates", "", deckResult, true},
	{"googleSlidesDeleteSlide", "Delete the specified slide by object ID.", "presentationId slideObjectId", "", deckResult, true},
	{"googleSlidesDuplicateSlide", "Duplicate a slide immediately after the original.", "presentationId slideObjectId", "", deckResult, true},
	{"googleSlidesReorderSlides", "Move the specified slides to a zero-based insertion index.", "presentationId slideObjectIds insertionIndex", "", deckResult, true},
}

var descriptions = map[string]string{
	"placeholders":   "Text keyed by layout placeholder type, e.g. TITLE and BODY for TITLE_AND_BODY.",
	"maxResults":     "Positive page size; capped at the service limit.",
	"layout":         "Predefined Google Slides layout such as TITLE, TITLE_AND_BODY or BLANK.",
	"timeMin":        "Start of the time window (RFC 3339).",
	"timeMax":        "End of the time window (RFC 3339).",
	"timeZone":       "IANA time zone, e.g. Europe/Paris.",
	"calendarId":     "Calendar ID or email; defaults to primary.",
	"calendarIds":    "Calendar IDs or emails; defaults to primary.",
	"attendees":      "Guest emails or Calendar attendee objects.",
	"recurrence":     "Calendar recurrence strings, e.g. RRULE:FREQ=WEEKLY.",
	"start":          "RFC 3339 start, or YYYY-MM-DD if allDay.",
	"end":            "Exclusive RFC 3339 end, or YYYY-MM-DD if allDay.",
	"availability":   "busy or free.",
	"sendUpdates":    "all, externalOnly or none.",
	"range":          "A1 notation, e.g. Sheet1!A1:C10.",
	"values":         "Rows of string, numeric or boolean cells.",
	"to":             "One to twenty recipient email addresses.",
	"cc":             "Visible recipient email addresses.",
	"bcc":            "Hidden recipient email addresses.",
	"slideObjectIds": "Slide IDs in presentation order.",
	"pageToken":      "Continuation token from the preceding page; reuse the same filters.",
}

func spec(description, fields string) tools.DataSpec {
	s := tools.DataSpec{Description: description, Fields: map[string]tools.Field{}}
	for _, field := range strings.Fields(fields) {
		key, typ, explicit := strings.Cut(field, ":")
		if !explicit {
			switch key {
			case "items", "attendees", "recurrence", "calendarIds", "files", "parents", "messages", "to", "cc", "bcc", "labelIds", "replies", "sheets", "values", "slides", "pageElements", "slideObjectIds", "updates":
				typ = "array"
			case "event", "calendar", "calendars", "payload", "properties", "placeholders", "slideProperties":
				typ = "object"
			case "maxResults", "resultSizeEstimate", "updatedCells", "slideIndex", "insertionIndex", "width", "height", "freezeRows", "freezeColumns":
				typ = "integer"
			case "allDay", "deleted", "boldHeader", "autoResizeColumns", "wrapText":
				typ = "boolean"
			default:
				typ = "string"
			}
		}
		desc := descriptions[key]
		if desc == "" {
			desc = "Google Workspace " + key + "."
		}
		s.Fields[key] = tools.Field{Type: typ, Description: desc}
	}
	return s
}

func (o operation) info() tools.Info {
	category := tools.DataRetrieval
	if o.write {
		category = tools.Communication
	}
	if strings.HasPrefix(o.name, "gmail") {
		category = tools.Email
	}
	return tools.Info{
		Name: o.name, Provider: "google", Type: tools.MCP,
		Categories: []tools.Category{category}, Description: o.description,
		RequiredInputs: strings.Fields(o.required),
		InputSpec:      spec(o.description, o.required+" "+o.optional),
		OutputSpec:     spec("Google Workspace result; fields may be omitted when empty.", o.outputs),
	}
}

// Tools returns independent catalog entries; write authorization is checked by Call.

func Tools() []tools.Info {
	out := make([]tools.Info, 0, len(operations))
	for _, o := range operations {
		out = append(out, o.info())
	}
	return out
}
