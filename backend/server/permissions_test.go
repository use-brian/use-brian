package server

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/workflow"
)

func TestTagPermissions(t *testing.T) {
	ctx := t.Context()
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	const a = "/api/workspaces/default"
	const team = "team:Engineering"
	for _, p := range []string{"page", "office", "projects", "crm"} {
		if err := db.SetInstalled(ctx, p, true); err != nil {
			t.Fatal(err)
		}
	}
	hinson, err := db.Setup(ctx, "Hinson")
	if err != nil {
		t.Fatal(err)
	}
	account, err := db.Authenticate(ctx, "Bearer "+hinson)
	if err != nil {
		t.Fatal(err)
	}
	admin, _, err := account.Resolve(ctx, "default")
	if err != nil {
		t.Fatal(err)
	}
	if err := admin.UpdateMember(ctx, postgres.Member{ID: "Hinson", Teams: []string{"Engineering"}, Admin: true}); err != nil {
		t.Fatal(err)
	}
	grant := func(name string, groups ...string) string {
		t.Helper()
		token, err := admin.AddMember(ctx, postgres.Member{ID: name, Teams: groups})
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	alex := grant("Alex", "Engineering", "Operations")
	lee := grant("Lee", "Operations")
	req := func(key, method, path, body string, code int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		if key != "" {
			r.Header.Set("Authorization", "Bearer "+key)
		}
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != code {
			t.Fatalf("%s %s expected %d got %d: %s", method, path, code, rec.Code, rec.Body)
		}
		return rec
	}
	req("", "GET", "/api/workspaces", "", 401)
	req("guess", "GET", a+"/tools", "", 401)
	req("", "POST", "/api/events", `{"trigger":"message","metadata":{"user":{"id":"Hinson"}}}`, 401)
	req(lee, "DELETE", a+"/plugins/page", "", 403)
	req(hinson, "PUT", a+"/plugins/page", "", 200)
	var w postgres.Workspace
	if err := json.Unmarshal(req(hinson, "POST", "/api/workspaces", `{"name":"Other","adminId":"Hinson"}`, 201).Body.Bytes(), &w); err != nil || !w.Admin {
		t.Fatal(w, err)
	}
	req(alex, "GET", "/api/workspaces/"+w.ID, "", 404)
	req("", "GET", a+"/themes", "", 401)
	req(alex, "GET", "/api/workspaces/"+w.ID+"/themes", "", 404)
	req(alex, "POST", "/api/workspaces/"+w.ID+"/themes", `{"seed":`+seedJSON+"}", 404)
	req(alex, "POST", a+"/themes", `{"seed":`+seedJSON+"}", 201)
	if !strings.Contains(req(lee, "GET", a+"/themes", "", 200).Body.String(), "Fir") {
		t.Fatal("theme was not shared with a workspace member")
	}
	if strings.Contains(req(alex, "GET", "/api/workspaces", "", 200).Body.String(), "Other") {
		t.Fatal("workspace leaked")
	}
	tool := func(token, provider, name string, args map[string]any, fail bool) map[string]any {
		t.Helper()
		encoded, _ := json.Marshal(args)
		body := fmt.Sprintf(`{"id":1,"jsonrpc":"2.0","method":"tools/call","params":{"name":%q,"arguments":%s}}`, name, encoded)
		out := req(token, "POST", a+"/mcp/"+provider, body, 200)
		var reply struct {
			Result struct {
				IsError           bool
				StructuredContent map[string]any
			}
		}
		if err := json.Unmarshal(out.Body.Bytes(), &reply); err != nil || reply.Result.IsError != fail || (!fail && reply.Result.StructuredContent == nil) {
			t.Fatalf("%s: %s", name, out.Body)
		}
		return reply.Result.StructuredContent
	}
	type args = map[string]any
	project := tool(hinson, "projects", "createProject", args{"title": "Release", "tag": team}, false)
	task := tool(alex, "projects", "createTask", args{"title": "Check notes", "tag": team, "projectId": project["id"], "assigneeId": "Alex"}, false)
	tool(lee, "projects", "getTask", args{"taskId": task["id"]}, true)
	tool(hinson, "projects", "createTask", args{"title": "Leak", "tag": "workspace", "projectId": project["id"]}, true)
	tool(alex, "projects", "updateTask", args{"taskId": task["id"], "expectedVersion": 1, "assigneeId": "Lee"}, true)
	tool(alex, "projects", "updateTask", args{"taskId": task["id"], "expectedVersion": 1, "status": "invalid"}, true)
	updated := tool(alex, "projects", "updateTask", args{"taskId": task["id"], "expectedVersion": 1, "status": "done"}, false)
	if updated["status"] != "done" || updated["projectId"] != project["id"] || updated["assigneeId"] != "Alex" {
		t.Fatal(updated)
	}
	tool(alex, "projects", "updateTask", args{"taskId": task["id"], "expectedVersion": 1, "status": "blocked"}, true)
	if len(tool(lee, "projects", "listTasks", args{}, false)["items"].([]any)) != 0 {
		t.Fatal("task leaked")
	}
	company := tool(hinson, "crm", "createCompany", args{"title": "Acme", "tag": team}, false)
	contact := tool(alex, "crm", "createContact", args{"title": "Ada", "companyId": company["id"], "tag": team}, false)
	deal := tool(hinson, "crm", "createDeal", args{"title": "Renewal", "companyId": company["id"], "contactId": contact["id"], "amount": "102.50", "currencyCode": "USD", "tag": team}, false)
	if deal["stage"] != "lead" {
		t.Fatal(deal)
	}
	tool(lee, "crm", "getDeal", args{"dealId": deal["id"]}, true)
	tool(hinson, "crm", "getCompany", args{"companyId": deal["id"]}, true)
	tool(hinson, "crm", "createContact", args{"title": "Invalid", "companyId": deal["id"], "tag": team}, true)
	tool(alex, "crm", "updateDeal", args{"dealId": deal["id"], "expectedVersion": 1, "stage": "bogus"}, true)
	tool(alex, "crm", "updateDeal", args{"dealId": deal["id"], "expectedVersion": 1, "stage": "won"}, false)
	page := tool(hinson, "page", "renderPage", args{"title": "Private"}, false)
	if page["tag"] != "personal:Hinson" {
		t.Fatal(page)
	}
	tool(alex, "page", "getCurrentPage", args{"pageId": page["id"]}, true)
	tool(hinson, "page", "renderPage", args{"title": "Team", "tag": team}, false)
	tool(hinson, "page", "renderPage", args{"title": "Everyone", "tag": "workspace"}, false)
	tool(lee, "page", "renderPage", args{"title": "Forged", "tag": team}, true)
	tool(lee, "page", "renderPage", args{"title": "Forged", "tag": "personal:Hinson"}, true)
	doc := tool(alex, "office", "createOfficeArtifact", args{"title": "Roadmap", "family": "document", "tag": team}, false)
	tool(hinson, "office", "reviseOfficeArtifact", args{"artifactId": doc["id"], "expectedVersion": 1, "text": "update"}, false)
	tool(lee, "office", "exportOfficeArtifact", args{"artifactId": doc["id"], "version": 1}, true)
	tool(lee, "office", "changeOfficeLifecycle", args{"artifactId": doc["id"], "expectedVersion": 2, "archived": true}, true)
	if versions := tool(lee, "office", "getOfficeHistory", args{"artifactId": doc["id"]}, false)["versions"].([]any); len(versions) != 0 {
		t.Fatal("revision leak")
	}
	for token, n := range map[string]int{hinson: 3, alex: 2, lee: 1} {
		if items := tool(token, "page", "listPages", args{}, false)["items"].([]any); len(items) != n {
			t.Fatalf("expected %d visible items: %v", n, items)
		}
	}
	req(hinson, "POST", a+"/sequences", `{"tag":"team:Engineering","name":"shared","actions":["trim"]}`, 201)
	req(hinson, "POST", a+"/workflows", `{"tag":"team:Engineering","name":"format","actions":["@shared"]}`, 201)
	req(hinson, "POST", a+"/workflows", `{"name":"hidden","action":"count"}`, 201)
	req(alex, "GET", a+"/workflows/hidden", "", 404)
	req(lee, "GET", "/api/sequences/shared", "", 404)
	req(lee, "POST", a+"/workflows/format/run", `{"trigger":"message"}`, 404)
	req(lee, "PUT", a+"/sequences/shared", `{"version":1,"actions":["count"]}`, 409)
	req(lee, "POST", a+"/workflows", `{"name":"unavailable","actions":["@shared"]}`, 400)
	req(lee, "POST", a+"/workflows", `{"tag":"team:Engineering","name":"forged","action":"count"}`, 403)
	req(lee, "POST", a+"/events", `{"tag":"team:Engineering","trigger":"message","action":"count"}`, 403)
	req(hinson, "POST", a+"/events", fmt.Sprintf(`{"tag":"workspace","trigger":"message","action":"getCurrentPage","data":{"pageId":%q}}`, page["id"]), 404)
	privateRun := req(hinson, "POST", a+"/events", `{"trigger":"message","action":"trim","data":{"text":"confidential"},"metadata":{"user":{"id":"Lee"}}}`, 200)
	teamRun := req(alex, "POST", a+"/workflows/format/run", `{"tag":"team:Engineering","trigger":"message","data":{"text":"roadmap"}}`, 200)
	req(lee, "POST", "/api/events", `{"tag":"workspace","trigger":"message","action":"trim","data":{"text":"news"}}`, 200)
	privateID := privateRun.Header().Get("X-Workflow-Run-ID")
	teamID := teamRun.Header().Get("X-Workflow-Run-ID")
	req(alex, "GET", a+"/runs/"+privateID, "", 404)
	req(hinson, "GET", a+"/runs/"+teamID, "", 200)
	req(lee, "GET", a+"/runs/"+teamID, "", 404)
	for token, n := range map[string]int{hinson: 3, alex: 2, lee: 1} {
		runs := req(token, "GET", a+"/runs", "", 200).Body.String()
		if strings.Contains(runs, privateID) != (token == hinson) || strings.Contains(runs, teamID) != (token != lee) {
			t.Fatal("unexpected run visibility", runs)
		}
		var messages []postgres.Message
		res := req(token, "GET", a+"/messages", "", 200)
		if json.Unmarshal(res.Body.Bytes(), &messages) != nil || len(messages) != n || messages[0].Text != "news" {
			t.Fatalf("expected %d messages, got %s", n, res.Body)
		}
		if token == hinson && (messages[2].Sender != "Hinson" || messages[2].Tag != "personal:Hinson") {
			t.Fatal(messages)
		}
	}
	req(alex, "POST", a+"/runs/"+privateID+"/rerun", "{}", 404)
	req(lee, "POST", a+"/runs/"+teamID+"/rerun", "{}", 404)
	rerun := req(hinson, "POST", a+"/runs/"+teamID+"/rerun", `{"metadata":{"user":{"id":"Alex"}}}`, 200)
	var attributed bool
	if err := conn.QueryRow(ctx, `SELECT actor='Hinson' AND tag='team:Engineering' AND rerun_of=$2 AND parent_run_id IS NULL FROM workflow_runs WHERE id=$1`, rerun.Header().Get("X-Workflow-Run-ID"), teamID).Scan(&attributed); err != nil || !attributed {
		t.Fatal("incorrect rerun actor or audience", err)
	}
	req(hinson, "POST", a+"/workflows", `{"name":"child","action":"renderPage","tag":"team:Engineering"}`, 201)
	req(hinson, "POST", a+"/workflows", `{"name":"parent","action":"trim","onSuccess":"child","tag":"team:Engineering"}`, 201)
	out := req(alex, "POST", a+"/workflows/parent/run", `{"tag":"team:Engineering","trigger":"webhook","data":{"title":"From run","text":" hello "}}`, 200)
	var ok bool
	if err := conn.QueryRow(ctx, `SELECT EXISTS(SELECT FROM workflow_runs WHERE parent_run_id=$1 AND tag='team:Engineering' AND actor='Alex' AND status='succeeded')`, out.Header().Get("X-Workflow-Run-ID")).Scan(&ok); err != nil || !ok {
		t.Fatal(err, out.Body)
	}
	if !strings.Contains(fmt.Sprint(tool(hinson, "page", "listPages", args{}, false)), "From run") {
		t.Fatal("missing team page")
	}
	account, err = db.Authenticate(ctx, "Bearer "+alex)
	if err != nil {
		t.Fatal(err)
	}
	scoped, _, err := account.Resolve(ctx, "default")
	if err != nil {
		t.Fatal(err)
	}
	event, err := workflow.DecodeEvent([]byte(`{"trigger":"message","action":"count","tag":"team:Engineering"}`))
	if err != nil {
		t.Fatal(err)
	}
	run, err := scoped.Start(ctx, event, 1)
	if err != nil {
		t.Fatal(err)
	}
	run.Close()
	if err := admin.UpdateMember(ctx, postgres.Member{ID: "Alex", Teams: []string{"Operations"}}); err != nil {
		t.Fatal(err)
	}
	req(alex, "GET", a+"/workflows/format", "", 404)
	if claim, err := db.Claim(ctx, run.ID); claim != nil || err != nil {
		t.Fatal("revoked actor reclaimed run", err)
	}
	if err := admin.UpdateMember(ctx, postgres.Member{ID: "Alex", Teams: []string{"Engineering"}}); err != nil {
		t.Fatal(err)
	}
	claim, err := db.Claim(ctx, run.ID)
	if err != nil || claim == nil {
		t.Fatal("failed to reclaim", err)
	}
	claim.Close()
	if err := admin.RemoveMember(ctx, "Lee"); err != nil {
		t.Fatal(err)
	}
	req(lee, "GET", a, "", 401)
	rotated, err := account.RotateToken(ctx)
	if err != nil || rotated == "" || rotated == alex {
		t.Fatal("token rotation", err)
	}
	req(alex, "GET", a, "", 401)
	req(rotated, "GET", a, "", 200)
	req("", "POST", "/api/health", "", 401)
	req("", "GET", a, "", 401)
}
