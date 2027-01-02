package google

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/mail"
	"strings"
	"testing"

	"use-brian-v2/backend/tools"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func reply(code int, data string) (*http.Response, error) {
	return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(data))}, nil
}

func args(data string) map[string]json.RawMessage {
	var a map[string]json.RawMessage
	if err := json.Unmarshal([]byte(data), &a); err != nil {
		panic(err)
	}
	return a
}

func read(t *testing.T, r io.Reader) string {
	t.Helper()
	b, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

var account = Config{AccessToken: "sample-access", AllowWrites: true}

func noNetwork(r *http.Request) (*http.Response, error) { panic("unexpected request") }

func TestCatalogAndPolicy(t *testing.T) {
	seen := map[string]bool{}
	for _, info := range Tools() {
		if seen[info.Name] || info.Provider != "google" || info.Type != tools.MCP || len(info.Categories) == 0 || info.Description == "" || len(info.OutputSpec.Fields) == 0 {
			t.Fatal(info.Name)
		}
		seen[info.Name] = true
		for _, k := range info.RequiredInputs {
			if info.InputSpec.Fields[k].Type == "" {
				t.Fatal(info.Name, k)
			}
		}
		for _, spec := range []tools.DataSpec{info.InputSpec, info.OutputSpec} {
			for _, field := range spec.Fields {
				if field.Description == "" || field.Type == "" {
					t.Fatal(info.Name)
				}
			}
		}
		if !strings.Contains(info.Name, "List") && !strings.Contains(info.Name, "Get") && info.Name != "googleCalendarQueryFreeBusy" && info.Name != "googleSheetsReadRange" {
			_, err := call(t.Context(), info.Name, nil, Config{AccessToken: "secret"}, transport(noNetwork))
			if err != errWrite {
				t.Fatal(info.Name, err)
			}
		}
	}
	if len(seen) < 30 {
		t.Fatal(len(seen))
	}
}

func TestInvalidInputs(t *testing.T) {
	for _, tc := range []struct{ name, data string }{
		{"unknown", `{}`}, {"googleDriveGetFile", `{"fileId":"../other"}`}, {"googleDocsGetContent", `{"documentId":"%2F"}`}, {"googleCalendarListEvents", `{"maxResults":1.5}`}, {"googleCalendarListCalendars", `{"url":"https://example.com"}`}, {"googleSlidesGetSlideContent", `{"slideIndex":-1,"presentationId":"x"}`}, {"googleSheetsWriteRange", `{"spreadsheetId":"x","range":"A1","values":[1]}`}, {"gmailSendMessage", `{"to":["recipient@example.com"],"subject":"x\r\nBcc: attacker@example.com","body":"test"}`}, {"gmailSendMessage", `{"to":["test@example.com\nCc:bad@example.com"],"body":"test","subject":"test"}`}, {"gmailSendMessage", `{"to":[],"body":"test","subject":"test"}`},
	} {
		if _, err := call(t.Context(), tc.name, args(tc.data), account, transport(noNetwork)); err != errInput {
			t.Fatalf("%s: %v", tc.name, err)
		}
	}
	if _, err := call(t.Context(), "googleCalendarListCalendars", nil, Config{}, transport(noNetwork)); err != errAuth {
		t.Fatal(err)
	}
}

func TestRefresh(t *testing.T) {
	for _, initial := range []string{"expired", ""} {
		cfg := Config{AccessToken: initial, RefreshToken: "refresh+token", ClientSecret: "secret", ClientID: "client"}
		refreshed := false
		result, err := call(t.Context(), "googleDriveListFiles", args(`{"query":"O'Brien"}`), cfg, transport(func(r *http.Request) (*http.Response, error) {
			if _, ok := r.Context().Deadline(); !ok || r.URL.Scheme != "https" {
				t.Fatal("unsafe request")
			}
			if r.URL.String() == "https://oauth2.googleapis.com/token" {
				if refreshed || r.Method != "POST" || r.Header.Get("Authorization") != "" || r.FormValue("grant_type") != "refresh_token" || r.FormValue("refresh_token") != "refresh+token" || r.FormValue("client_secret") != "secret" || r.FormValue("client_id") != "client" {
					t.Fatal("bad refresh")
				}
				refreshed = true
				return reply(200, `{"access_token":"new"}`)
			}
			if r.URL.Host != "www.googleapis.com" || r.URL.Query().Get("q") != `trashed = false and fullText contains 'O\'Brien'` {
				t.Fatal(r.URL)
			}
			if !refreshed {
				if initial == "" || r.Header.Get("Authorization") != "Bearer expired" {
					t.Fatal("unexpected first call")
				}
				return reply(401, "secret")
			}
			if r.Header.Get("Authorization") != "Bearer new" {
				t.Fatal("token not refreshed")
			}
			return reply(200, `{"files":[],"nextPageToken":"more"}`)
		}))
		if err != nil || result["nextPageToken"] != "more" || !refreshed {
			t.Fatal(result, err)
		}
	}
}

func TestBoundedSanitizedFailures(t *testing.T) {
	for _, status := range []int{0, 200, 307, 403, 500} {
		calls := 0
		_, err := call(context.Background(), "googleCalendarListEvents", args(`{"query":"private"}`), account, transport(func(r *http.Request) (*http.Response, error) {
			calls++
			switch status {
			case 0:
				return nil, errors.New("sample-access private")
			case 200:
				return reply(200, `{"x":"`+strings.Repeat("a", maxBody)+`"}`)
			}
			resp, _ := reply(status, "sample-access private")
			resp.Header.Set("Location", "https://example.com/private")
			return resp, nil
		}))
		if calls != 1 || !errors.Is(err, errCall) || strings.Contains(err.Error(), "sample-access") || strings.Contains(err.Error(), "private") {
			t.Fatal(status, calls, err)
		}
	}
}

func TestRequests(t *testing.T) {
	for _, tc := range []struct{ name, data, method, endpoint, body string }{
		{"googleCalendarCreateEvent", `{"summary":"Lunch","start":"2027-01-01","end":"2027-01-02","attendees":["a@example.com"]}`, "POST", calendarAPI + "/calendars/primary/events", `{"attendees":[{"email":"a@example.com"}],"end":{"date":"2027-01-02"},"start":{"date":"2027-01-01"},"summary":"Lunch"}`},
		{"googleCalendarQueryFreeBusy", `{"timeMin":"2026-01-01T00:00:00Z","timeMax":"2026-01-02T00:00:00Z"}`, "POST", calendarAPI + "/freeBusy", `{"items":[{"id":"primary"}],"timeMax":"2026-01-02T00:00:00Z","timeMin":"2026-01-01T00:00:00Z"}`},
		{"googleDocsAppendText", `{"documentId":"d","text":"test"}`, "POST", docsAPI + "/d:batchUpdate", `{"requests":[{"insertText":{"endOfSegmentLocation":{},"text":"test"}}]}`},
		{"googleSheetsAppendRows", `{"spreadsheetId":"s","range":"Sheet 1!A1:B2","values":[[1,"=1+1"]]}`, "POST", sheetsAPI + "/s/values/Sheet%201%21A1:B2:append?valueInputOption=RAW", `{"values":[[1,"=1+1"]]}`},
		{"googleSlidesCreateSlide", `{"presentationId":"p","insertionIndex":0}`, "POST", slidesAPI + "/p:batchUpdate", `{"requests":[{"createSlide":{"insertionIndex":0,"slideLayoutReference":{"predefinedLayout":"BLANK"}}}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, err := call(t.Context(), tc.name, args(tc.data), account, transport(func(r *http.Request) (*http.Response, error) {
				body := read(t, r.Body)
				if r.URL.String() != tc.endpoint || r.Method != tc.method || r.Header.Get("Authorization") != "Bearer sample-access" || body != tc.body {
					t.Fatal(r.Method, r.URL, body)
				}
				return reply(200, `{"id":"result"}`)
			}))
			if err != nil || out["id"] != "result" {
				t.Fatal(out, err)
			}
		})
	}
}

func TestSend(t *testing.T) {
	_, err := call(t.Context(), "gmailSendMessage", args(`{"to":["person@example.com"],"cc":["cc@example.com"],"subject":"Héllo","body":"Hello, world!"}`), account, transport(func(r *http.Request) (*http.Response, error) {
		if r.Method != "POST" || r.URL.String() != gmailAPI+"/send" {
			t.Fatal(r.URL)
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		msg, err := mail.ReadMessage(base64.NewDecoder(base64.RawURLEncoding, strings.NewReader(body["raw"])))
		if err != nil {
			t.Fatal(err)
		}
		subject, err := new(mime.WordDecoder).DecodeHeader(msg.Header.Get("Subject"))
		if err != nil || subject != "Héllo" || msg.Header.Get("Cc") != "<cc@example.com>" || read(t, base64.NewDecoder(base64.StdEncoding, msg.Body)) != "Hello, world!" {
			t.Fatal(msg.Header, err)
		}
		return reply(200, `{"id":"sent"}`)
	}))
	if err != nil {
		t.Fatal(err)
	}
}

func TestDriveUploadAndExport(t *testing.T) {
	_, err := call(t.Context(), "googleDriveCreateFile", args(`{"name":"Report","content":"hello","folderId":"folder"}`), account, transport(func(r *http.Request) (*http.Response, error) {
		typ, p, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || typ != "multipart/related" || r.URL.Path != "/upload/drive/v3/files" || r.URL.Query().Get("uploadType") != "multipart" {
			t.Fatal(err, r.URL)
		}
		parts := multipart.NewReader(r.Body, p["boundary"])
		for _, expected := range []string{`{"name":"Report","parents":["folder"]}`, "hello"} {
			part, err := parts.NextPart()
			if err != nil || strings.TrimSpace(read(t, part)) != expected {
				t.Fatal(err)
			}
		}
		return reply(200, `{"id":"file"}`)
	}))
	if err != nil {
		t.Fatal(err)
	}
	out, err := call(t.Context(), "googleDriveGetFileContent", args(`{"fileId":"file"}`), account, transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/drive/v3/files/file" {
			return reply(200, `{"mimeType":"application/vnd.google-apps.spreadsheet"}`)
		}
		if r.URL.String() != driveAPI+"/file/export?mimeType=text%2Fcsv" {
			t.Fatal(r.URL)
		}
		return reply(200, "a,b")
	}))
	if err != nil || out["content"] != "a,b" {
		t.Fatal(out, err)
	}
}

func TestOneRefreshOnly(t *testing.T) {
	var config Config
	if err := json.Unmarshal([]byte(`{"clientId":"client","clientSecret":"private","refreshToken":"refresh","accessToken":"expired","allowWrites":true}`), &config); err != nil {
		t.Fatal(err)
	}
	calls := 0
	_, err := call(t.Context(), "googleDocsCreate", args(`{"title":"Test"}`), config, transport(func(r *http.Request) (*http.Response, error) {
		calls++
		if calls > 3 {
			t.Fatal("too many requests")
		}
		if calls == 2 {
			if r.URL.Host != "oauth2.googleapis.com" {
				t.Fatal(r.URL)
			}
			return reply(200, `{"access_token":"refreshed"}`)
		}
		if r.URL.String() != docsAPI || read(t, r.Body) != `{"title":"Test"}` {
			t.Fatal("request changed")
		}
		return reply(401, "private")
	}))
	if err != errAuth || calls != 3 {
		t.Fatal(err, calls)
	}
}
func TestSlideShapeScope(t *testing.T) {
	for _, tc := range []struct {
		update string
		valid  bool
	}{{`{"placeholderType":"TITLE","text":"New"}`, true}, {`{"shapeObjectId":"other_slide_shape","text":"Bad"}`, false}} {
		calls := 0
		_, err := call(t.Context(), "googleSlidesUpdateSlideContent", args(`{"presentationId":"p","slideObjectId":"s","updates":[`+tc.update+`]}`), account, transport(func(r *http.Request) (*http.Response, error) {
			calls++
			if calls == 1 {
				if r.Method != "GET" || r.URL.String() != slidesAPI+"/p/pages/s" {
					t.Fatal(r.URL)
				}
				return reply(200, `{"pageElements":[{"objectId":"shape","shape":{"placeholder":{"type":"TITLE"},"text":{}}}]}`)
			}
			if !tc.valid || r.Method != "POST" || r.URL.String() != slidesAPI+"/p:batchUpdate" {
				t.Fatal(r.URL)
			}
			if body := read(t, r.Body); body != `{"requests":[{"deleteText":{"objectId":"shape","textRange":{"type":"ALL"}}},{"insertText":{"insertionIndex":0,"objectId":"shape","text":"New"}}]}` {
				t.Fatal(body)
			}
			return reply(200, `{"replies":[{},{}]}`)
		}))
		if tc.valid && (err != nil || calls != 2) || !tc.valid && err != errInput {
			t.Fatal(err, calls)
		}
	}
}
func TestSheetFormat(t *testing.T) {
	calls := 0
	_, err := call(t.Context(), "googleSheetsFormat", args(`{"spreadsheetId":"book","freezeRows":1,"boldHeader":true,"wrapText":true,"autoResizeColumns":true}`), account, transport(func(r *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			return reply(200, `{"sheets":[{"properties":{"sheetId":0,"title":"Sheet1"}}]}`)
		}
		if r.Method != "POST" || r.URL.String() != sheetsAPI+"/book:batchUpdate" {
			t.Fatal(r.URL)
		}
		body := read(t, r.Body)
		for _, want := range []string{`"sheetId":0`, `"frozenRowCount":1`, `"bold":true`, `"wrapStrategy":"WRAP"`, `"autoResizeDimensions"`} {
			if !strings.Contains(body, want) {
				t.Fatal(body)
			}
		}
		return reply(200, `{"replies":[]}`)
	}))
	if err != nil || calls != 2 {
		t.Fatal(err, calls)
	}
}
func TestDeleteEvent(t *testing.T) {
	result, err := call(t.Context(), "googleCalendarDeleteEvent", args(`{"eventId":"event","calendarId":"name@example.com","sendUpdates":"none"}`), account, transport(func(r *http.Request) (*http.Response, error) {
		if r.Method != "DELETE" || r.URL.String() != calendarAPI+"/calendars/name@example.com/events/event?sendUpdates=none" {
			t.Fatal(r.URL)
		}
		return reply(204, "")
	}))
	if err != nil || result["deleted"] != true {
		t.Fatal(result, err)
	}
}
