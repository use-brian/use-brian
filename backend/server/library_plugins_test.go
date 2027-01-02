package server

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

// Exercise the same authenticated MCP transport as the frontend, including the
// database visibility filter and the new Page attachment tables.
func TestLibraryPlugins(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	type data = map[string]any
	request := func(token, method, path string, body data, want int) string {
		t.Helper()
		raw, _ := json.Marshal(body)
		r := httptest.NewRequest(method, "/api/workspaces/default"+path, bytes.NewReader(raw))
		r.RemoteAddr = "127.0.0.1:4400"
		r.Host = "localhost:5173"
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s: %d: %s", path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	member := func(token, path, id string) string {
		var result struct{ Token string }
		if json.Unmarshal([]byte(request(token, "POST", path, data{"id": id}, 201)), &result) != nil || result.Token == "" {
			t.Fatal("member setup failed")
		}
		return result.Token
	}
	admin := member("", "/setup", "Owner")
	other := member(admin, "/members", "Other")
	for _, p := range []string{"feed", "brain", "memory", "graph", "skills", "google", "shopify", "page"} {
		request(other, "PUT", "/plugins/"+p, nil, 403)
		request(admin, "PUT", "/plugins/"+p, nil, 200)
	}
	call := func(actor, p, name string, in data, fail bool) data {
		t.Helper()
		raw := request(actor, "POST", "/mcp/"+p, data{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": data{"name": name, "arguments": in}}, 200)
		var msg struct {
			Result struct {
				IsError           bool
				StructuredContent data
			}
			Error any
		}
		if json.Unmarshal([]byte(raw), &msg) != nil || msg.Error != nil || msg.Result.IsError != fail || !fail && msg.Result.StructuredContent == nil {
			t.Fatalf("%s: %s", name, raw)
		}
		return msg.Result.StructuredContent
	}
	read := func(p, name string, in data) data { t.Helper(); return call(admin, p, name, in, false) }
	skill := read("skills", "proposeSkill", data{"title": "Summarize", "text": "Write three sentences"})
	call(admin, "skills", "useSkill", data{"id": skill["id"]}, true)
	read("skills", "enableSkill", data{"id": skill["id"], "expectedVersion": 1})
	if read("skills", "useSkill", data{"id": skill["id"]})["text"] != "Write three sentences" {
		t.Fatal("skill text")
	}
	call(other, "skills", "getSkill", data{"id": skill["id"]}, true)
	read("skills", "updateViewedSkill", data{"id": skill["id"], "text": "new", "expectedVersion": 2})
	call(admin, "skills", "useSkill", data{"id": skill["id"]}, true)
	campaign := read("feed", "saveCampaign", data{"title": "Launch"})
	post := read("feed", "createFeedDraft", data{"campaignId": campaign["id"], "title": "News", "text": "Hello"})
	call(admin, "feed", "confirmFeedPost", data{"id": post["id"], "expectedVersion": 1}, true)
	read("feed", "submitFeedDraft", data{"id": post["id"], "expectedVersion": 1})
	read("feed", "reviewFeedDraft", data{"id": post["id"], "expectedVersion": 2, "state": "approved"})
	read("feed", "confirmFeedPost", data{"id": post["id"], "expectedVersion": 3})
	a := read("graph", "createEntity", data{"title": "Ada", "entityType": "person"})
	b := read("graph", "createEntity", data{"title": "Team", "entityType": "company"})
	link := data{"fromId": a["id"], "toId": b["id"], "title": "Works at", "tag": "workspace"}
	call(admin, "graph", "createEdge", link, true)
	delete(link, "tag")
	read("graph", "createEdge", link)
	if len(read("graph", "listEdges", data{"entityId": a["id"]})["items"].([]any)) != 1 {
		t.Fatal("edge missing")
	}
	read("brain", "addKnowledgeEntry", data{"title": "Plan", "text": "Violet project"})
	m := read("memory", "saveMemory", data{"title": "Preference", "text": "Violet background"})
	call(admin, "memory", "updateMemory", data{"id": m["id"], "expectedVersion": 2, "title": "stale"}, true)
	search := func(token string) int {
		return len(call(token, "brain", "searchBrain", data{"query": "violet"}, false)["items"].([]any))
	}
	if search(admin) != 2 || search(other) != 0 {
		t.Fatal("search scope")
	}
	request(admin, "DELETE", "/plugins/memory", nil, 200)
	if search(admin) != 1 || strings.Contains(request(admin, "GET", "/actions", nil, 200), "saveMemory") {
		t.Fatal("uninstalled memory surfaced")
	}
	request(admin, "PUT", "/plugins/memory", nil, 200)
	if search(admin) != 2 {
		t.Fatal("reinstall lost memory")
	}
	page := read("page", "renderPage", data{"title": "Meeting"})
	rec := read("page", "saveRecording", data{"pageId": page["pageId"], "transcript": "Violet", "parts": 1, "mimeType": "audio/webm"})
	audio := data{"recordingId": rec["recordingId"], "part": 0, "base64": "YWJj"}
	read("page", "uploadRecordingPart", audio)
	read("page", "uploadRecordingPart", audio)
	audio["base64"] = "YQ=="
	call(admin, "page", "uploadRecordingPart", audio, true)
	delete(audio, "base64")
	call(other, "page", "getRecordingDownload", audio, true)
	if read("page", "getRecordingDownload", audio)["base64"] != "YWJj" {
		t.Fatal("audio mismatch")
	}
	if len(read("page", "searchRecording", data{"query": "violet"})["items"].([]any)) != 1 {
		t.Fatal("missing transcript match")
	}
	read("page", "changePageLifecycle", data{"pageId": page["pageId"], "expectedVersion": 1, "archived": true})
	call(admin, "page", "getRecordingDownload", audio, true)
	t.Setenv("BRIAN_PLUGIN_CONNECTIONS", `{"another":{"Owner":{"shopify":{"accessToken":"other"}}}}`)
	call(admin, "shopify", "shopifyGetShop", data{}, true)
	call(admin, "google", "googleCalendarListCalendars", data{}, true)
	event := data{"trigger": "message", "action": "useSkill", "data": data{"id": skill["id"]}}
	request(admin, "POST", "/events", event, 400)
	read("skills", "enableSkill", data{"id": skill["id"], "expectedVersion": 3})
	if body := request(admin, "POST", "/events", event, 200); !strings.Contains(body, `"text":"new"`) {
		t.Fatal("enabled skill not available in the workflow", body)
	}
	request(other, "POST", "/events", event, 404)
}
