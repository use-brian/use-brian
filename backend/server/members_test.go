package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMemberManagementHTTP(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	before, err := db.CreateWorkspace(t.Context(), "Pre-existing")
	if err != nil {
		t.Fatal(err)
	}
	h := routes(db)
	call := func(key, method, path, body string, status int) string {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Host = "localhost:5173"
		r.RemoteAddr = "127.0.0.1:40000"
		r.Header.Set("Origin", "http://localhost:5173")
		r.Header.Set("Content-Type", "application/json")
		if key != "" {
			r.Header.Set("Authorization", "Bearer "+key)
		}
		res := httptest.NewRecorder()
		h.ServeHTTP(res, r)
		if res.Code != status {
			t.Fatalf("%s %s: got %d want %d", method, path, res.Code, status)
		}
		if res.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("credential response must not be cached")
		}
		return res.Body.String()
	}
	token := func(body string) string {
		t.Helper()
		var result struct{ Token string }
		if json.Unmarshal([]byte(body), &result) != nil || result.Token == "" {
			t.Fatal("expected one-time credential")
		}
		return result.Token
	}
	const members = "/api/workspaces/default/members"
	const profile = "/api/account/profile"
	const ws = "/api/workspaces/default"
	call("", "GET", profile, "", 403)
	call("", "PUT", profile, `{"displayName":"Fake"}`, 403)
	call("", "PUT", ws, `{"name":"Personal","iconSeed":42}`, 200)
	const setup = `{"id":"Hinson"}`
	call("", "GET", members, "", 403)
	call("", "POST", members, setup, 403)
	call("", "POST", "/api/account/token", "{}", 403)
	for _, origin := range []string{"https://untrusted.example", "http://localhost:5173"} {
		r := httptest.NewRequest("POST", ws+"/setup", strings.NewReader(setup))
		r.Header.Set("Content-Type", "application/json")
		r.Host = "localhost:5173"
		r.Header.Set("Origin", origin)
		if origin == "https://untrusted.example" {
			r.RemoteAddr = "127.0.0.1:50000"
		}
		res := httptest.NewRecorder()
		h.ServeHTTP(res, r)
		if res.Code != 403 {
			t.Fatal("setup accepted from untrusted source", res.Code)
		}
	}
	admin := token(call("", "POST", ws+"/setup", setup, 201))
	if list := call("", "GET", "/api/workspaces", "", 200); strings.Contains(list, "default") || !strings.Contains(list, before.ID) {
		t.Fatal("local workspace isolation", list)
	}
	call("", "POST", ws+"/setup", setup, 409)
	call("", "GET", ws+"/chat", "", 401)
	call("", "GET", ws+"/workflows", "", 401)
	call("", "GET", "/api/tools", "", 401)
	call("", "GET", "/api/workspaces/"+before.ID, "", 200)
	call(admin, "POST", "/api/workspaces", `{"name":"No inherited admins"}`, 400)
	created := call(admin, "POST", "/api/workspaces", `{"name":"Third","adminId":"Hinson"}`, 201)
	var newWorkspace struct{ ID string }
	if json.Unmarshal([]byte(created), &newWorkspace) != nil || newWorkspace.ID == "" {
		t.Fatal("missing workspace")
	}
	third := "/api/workspaces/" + newWorkspace.ID
	otherKey := token(created)
	call(otherKey, "GET", third, "", 200)
	call(admin, "GET", third, "", 404)
	call(otherKey, "GET", ws, "", 404)
	call(admin, "POST", "/api/workspaces/"+before.ID+"/setup", setup, 403)

	call(admin, "DELETE", members+"/Hinson", "", 409)
	call(admin, "PUT", members+"/Hinson", `{"teams":["Engineering"],"admin":false}`, 409)
	call(admin, "PUT", members+"/Hinson", `{"teams":["Engineering"],"admin":true}`, 200)
	user := token(call(admin, "POST", members, `{"id":"Alex","teams":["Engineering"]}`, 201))
	call(user, "GET", members, "", 403)
	call(user, "PUT", ws, `{"name":"Not allowed"}`, 403)
	call(admin, "PUT", ws, `{"name":" "}`, 400)
	call(admin, "PUT", ws, `{"name":"My team","icon":"dGVzdA=="}`, 400)
	call(user, "PUT", profile, `{"id":"Hinson","displayName":"Fake"}`, 400)
	call(user, "PUT", profile, `{"displayName":"Alex","avatar":"dGVzdA=="}`, 400)
	makePNG := func(size int) string {
		var buf bytes.Buffer
		if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, size, size))); err != nil {
			t.Fatal(err)
		}
		return base64.StdEncoding.EncodeToString(buf.Bytes())
	}
	call(user, "PUT", profile, `{"displayName":"Too large","avatar":"`+makePNG(129)+`"}`, 400)
	photo := makePNG(32)
	call(admin, "PUT", ws, `{"name":"My team","iconSeed":42,"icon":"`+photo+`"}`, 200)
	call(user, "PUT", profile, `{"displayName":" Alex Smith ","avatar":"`+photo+`"}`, 200)
	if out := call(user, "GET", profile, "", 200); !strings.Contains(out, "Alex Smith") || !strings.Contains(out, photo) {
		t.Fatal("missing profile")
	}
	if out := call(admin, "GET", profile, "", 200); strings.Contains(out, "Alex Smith") || strings.Contains(out, photo) {
		t.Fatal("profile leaked")
	}
	if out := call(user, "GET", "/api/workspaces", "", 200); !strings.Contains(out, "My team") || !strings.Contains(out, photo) || !strings.Contains(out, `"iconSeed":42`) || !strings.Contains(out, "personal:Alex") {
		t.Fatal("workspace identity or permissions lost")
	}
	if out := call(admin, "GET", members, "", 200); !strings.Contains(out, "Alex Smith") || !strings.Contains(out, photo) {
		t.Fatal("missing roster profile")
	}
	call(user, "PUT", profile, `{"displayName":"Alex"}`, 200)
	call(admin, "PUT", ws, `{"name":"Personal","iconSeed":-3}`, 200)
	if strings.Contains(call(user, "GET", profile, "", 200)+call(user, "GET", "/api/workspaces", "", 200), photo) {
		t.Fatal("image removal failed")
	}
	call(user, "POST", members, `{"id":"Lee"}`, 403)
	call(user, "PUT", members+"/Alex", `{"admin":true}`, 403)
	call(user, "DELETE", members+"/Hinson", "", 403)
	call(user, "POST", "/api/account/token", `{"id":"Hinson"}`, 400)
	list := call(admin, "GET", members, "", 200)
	if strings.Contains(list, "token") || !strings.Contains(list, "Alex") {
		t.Fatal("invalid roster")
	}
	other := "/api/workspaces/" + before.ID
	call(user, "GET", other, "", 404)
	call(admin, "POST", other+"/members", `{"id":"Alex"}`, 404)
	call(admin, "POST", members, `{"id":"Lee","existing":true}`, 400)
	otherAdmin := token(call("", "POST", other+"/setup", setup, 201))
	call(admin, "GET", other, "", 404)
	call(otherAdmin, "GET", ws, "", 404)
	call(otherAdmin, "GET", "/api/tools", "", 404)
	otherUser := token(call(otherAdmin, "POST", other+"/members", `{"id":"Alex"}`, 201))
	call(otherUser, "GET", ws, "", 404)
	call(user, "GET", other, "", 404)
	call(user, "PUT", profile, `{"displayName":"Alex Smith"}`, 200)
	if strings.Contains(call(otherUser, "GET", profile, "", 200), "Alex Smith") {
		t.Fatal("profile crossed workspace")
	}
	call(user, "POST", ws+"/teams", `{"name":"Design","members":["Alex"]}`, 403)
	call(admin, "POST", ws+"/teams", `{"name":"Design","members":["Alex","Hinson"]}`, 201)
	call(admin, "POST", ws+"/teams", `{"name":"Design","members":[]}`, 409)
	call(admin, "PUT", ws+"/teams", `{"name":"Design","members":["Missing"]}`, 400)
	for _, key := range []string{admin, user} {
		if !strings.Contains(call(key, "GET", ws, "", 200), "team:Design") {
			t.Fatal("team missing")
		}
	}
	if strings.Contains(call(otherUser, "GET", other, "", 200), "team:Design") || strings.Contains(call(otherAdmin, "GET", other+"/teams", "", 200), "Design") {
		t.Fatal("team crossed workspace")
	}
	call(admin, "PUT", ws+"/teams", `{"name":"Design","members":[]}`, 200)
	if strings.Contains(call(user, "GET", ws, "", 200), "team:Design") || !strings.Contains(call(admin, "GET", ws+"/teams", "", 200), "Design") {
		t.Fatal("empty team")
	}
	call(admin, "PUT", members+"/Alex", `{"teams":["Operations"],"admin":false}`, 200)
	if out := call(user, "GET", "/api/workspaces/default", "", 200); strings.Contains(out, "Engineering") || !strings.Contains(out, "Operations") {
		t.Fatal("team update not applied")
	}
	rotated := token(call(user, "POST", "/api/account/token", "{}", 200))
	call(user, "GET", ws, "", 401)
	call(rotated, "GET", ws, "", 200)
	call(otherUser, "GET", other, "", 200)
	call(admin, "DELETE", members+"/Alex", "", 200)
	call(rotated, "GET", ws, "", 401)
	call(otherUser, "GET", other, "", 200)
	call(admin, "POST", members, `{"id":"Alex"}`, 409)
}

func TestSharedUserMigration(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	_, err := conn.Exec(ctx, `
 CREATE TABLE workspaces(id text PRIMARY KEY,name text NOT NULL,created_at timestamptz DEFAULT now());
 INSERT INTO workspaces(id,name) VALUES('default','Personal'),('second','Studio');
 CREATE TABLE accounts(id text PRIMARY KEY,token_hash bytea UNIQUE,display_name text);
 INSERT INTO accounts VALUES('Hinson',sha256('shared'::bytea),'Hinson Lee'),('Alex',sha256('single'::bytea),'Alex');
 CREATE TABLE workspace_members(workspace_id text REFERENCES workspaces(id),member_id text REFERENCES accounts(id),teams text[],admin boolean, PRIMARY KEY(workspace_id,member_id));
 INSERT INTO workspace_members VALUES('default','Hinson','{Engineering}',true),('second','Hinson','{}',true),('default','Alex','{}',false);`)
	if err != nil {
		t.Fatal(err)
	}
	db := open()
	h := routes(db)
	call := func(path string, code int) string {
		r := httptest.NewRequest("POST", path, strings.NewReader("{}"))
		r.Header.Set("Authorization", "Bearer shared")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("%s: %d", path, w.Code)
		}
		return w.Body.String()
	}
	call("/api/events", 401)
	var tokens []struct{ ID, Token string }
	if json.Unmarshal([]byte(call(exchangePath, 200)), &tokens) != nil || len(tokens) != 2 || tokens[0].Token == tokens[1].Token {
		t.Fatal("expected two independent tokens")
	}
	call(exchangePath, 401)
	db.Close()
	db = open()
	defer db.Close()
	if _, err := db.Authenticate(ctx, "Bearer single"); err != nil {
		t.Fatal(err)
	}
	for _, key := range tokens {
		s, err := db.Authenticate(ctx, "Bearer "+key.Token)
		if err != nil {
			t.Fatal(err)
		}
		ws, err := s.Workspaces(ctx)
		if err != nil || len(ws) != 1 || ws[0].ID != key.ID {
			t.Fatal("workspace access after migration", err)
		}
		profile, err := s.Profile(ctx)
		if err != nil || profile.DisplayName != "Hinson Lee" {
			t.Fatal("profile lost", err)
		}
		teams, err := s.Teams(ctx)
		if err != nil || (key.ID == "default") != (len(teams) == 1) {
			t.Fatal("teams after migration", err)
		}
	}
}
