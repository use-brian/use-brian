package google

import (
	"bytes"
	"encoding/json"
	"mime"
	"mime/multipart"
	"net/textproto"
	"net/url"
	"strings"
	"unicode/utf8"
)

const (
	driveAPI     = "https://www.googleapis.com/drive/v3/files"
	driveUpload  = "https://www.googleapis.com/upload/drive/v3/files"
	fileFields   = "id,name,mimeType,webViewLink,modifiedTime,parents,size,description"
	nativePrefix = "application/vnd.google-apps."
)

func driveLiteral(v string) string {
	return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(v) + "'"
}

func (s *session) drive(name string, a inputs) (object, error) {
	file := driveAPI + "/" + a.segment("fileId")
	q := url.Values{"fields": {fileFields}, "supportsAllDrives": {"true"}}
	switch name {
	case "googleDriveListFiles":
		filter := "trashed = false"
		if v := a.str("query"); v != "" {
			filter += " and fullText contains " + driveLiteral(v)
		}
		if v := a.str("folderId"); v != "" {
			filter += " and " + driveLiteral(v) + " in parents"
		}
		q.Set("q", filter)
		q.Set("fields", "nextPageToken,files("+fileFields+")")
		q.Set("pageSize", a.limit(20, 1000))
		q.Set("includeItemsFromAllDrives", "true")
		if token := a.str("pageToken"); token != "" {
			q.Set("pageToken", token)
		}
		return s.api("GET", driveAPI, q, nil)
	case "googleDriveGetFile":
		return s.api("GET", file, q, nil)
	case "googleDriveGetFileContent":
		typ := a.str("exportMimeType")
		export := typ != ""
		if !export {
			meta, err := s.api("GET", file, q, nil)
			if err != nil {
				return nil, err
			}
			typ, _ = meta["mimeType"].(string)
			switch typ {
			case nativePrefix + "document", nativePrefix + "presentation":
				typ = "text/plain"
				export = true
			case nativePrefix + "spreadsheet":
				typ = "text/csv"
				export = true
			}
		}
		q = url.Values{"alt": {"media"}, "supportsAllDrives": {"true"}}
		if export {
			file += "/export"
			q = url.Values{"mimeType": {typ}}
		}
		data, err := s.request("GET", file, q, "", nil)
		if err != nil {
			return nil, err
		}
		if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
			return nil, errCall
		}
		return object{"content": string(data), "mimeType": typ}, nil
	case "googleDriveCreateFile", "googleDriveUpdateFile":
		meta := a.pick("name", "mimeType")
		method, target := "POST", driveUpload
		if name == "googleDriveUpdateFile" {
			if a["content"] == nil {
				if a.str("name") == "" {
					return nil, errInput
				}
				return s.api("PATCH", file, q, meta)
			}
			method, target = "PATCH", driveUpload+"/"+a.segment("fileId")
		}
		if id := a.str("folderId"); id != "" {
			meta["parents"] = []string{id}
		}
		typ := a.str("mimeType")
		if typ == "" || strings.HasPrefix(typ, nativePrefix) {
			typ = "text/plain"
		}
		if _, _, err := mime.ParseMediaType(typ); err != nil || strings.ContainsAny(typ, "\r\n") {
			return nil, errInput
		}
		q.Set("uploadType", "multipart")
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		p, _ := w.CreatePart(textproto.MIMEHeader{"Content-Type": {"application/json; charset=UTF-8"}})
		if json.NewEncoder(p).Encode(meta) != nil {
			return nil, errInput
		}
		p, _ = w.CreatePart(textproto.MIMEHeader{"Content-Type": {typ}})
		p.Write([]byte(a.str("content")))
		w.Close()
		return response(s.request(method, target, q, "multipart/related; boundary="+w.Boundary(), buf.Bytes()))
	}
	return nil, errInput
}
