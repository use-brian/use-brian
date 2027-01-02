package google

import (
	"encoding/base64"
	"mime"
	"net/mail"
	"net/url"
	"strings"
)

const gmailAPI = "https://gmail.googleapis.com/gmail/v1/users/me/messages"

func (s *session) gmail(name string, a inputs) (object, error) {
	switch name {
	case "gmailListMessages":
		q := a.query("pageToken")
		if v := a.str("query"); v != "" {
			q.Set("q", v)
		}
		q.Set("maxResults", a.limit(10, 500))
		return s.api("GET", gmailAPI, q, nil)
	case "gmailGetMessage":
		return s.api("GET", gmailAPI+"/"+a.segment("messageId"), url.Values{"format": {"full"}}, nil)
	case "gmailSendMessage":
		raw, err := message(a)
		if err != nil {
			return nil, err
		}
		return s.api("POST", gmailAPI+"/send", nil, object{"raw": raw})
	}
	return nil, errInput
}

func message(a inputs) (string, error) {
	if len(a.list("to")) == 0 || strings.ContainsAny(a.str("subject"), "\r\n\x00") {
		return "", errInput
	}
	var msg strings.Builder
	for _, key := range []string{"From", "To", "Cc", "Bcc"} {
		entries := a.list(strings.ToLower(key))
		if key == "From" && a["from"] != nil {
			entries = []any{a["from"]}
		}
		if len(entries) > 20 {
			return "", errInput
		}
		var addresses []string
		for _, entry := range entries {
			v, ok := entry.(string)
			if !ok || strings.ContainsAny(v, "\r\n\x00") {
				return "", errInput
			}
			addr, err := mail.ParseAddress(v)
			if err != nil {
				return "", errInput
			}
			addresses = append(addresses, addr.String())
		}
		if len(addresses) > 0 {
			msg.WriteString(key + ": " + strings.Join(addresses, ",\r\n ") + "\r\n")
		}
	}
	msg.WriteString("Subject: " + mime.QEncoding.Encode("UTF-8", a.str("subject")) + "\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n")
	content := base64.StdEncoding.EncodeToString([]byte(a.str("body")))
	for len(content) > 0 {
		n := min(len(content), 76)
		msg.WriteString(content[:n] + "\r\n")
		content = content[n:]
	}
	return base64.RawURLEncoding.EncodeToString([]byte(msg.String())), nil
}
