package server

import (
	"strings"
	"testing"
)

func TestFilterAdmissionAndHandoff(t *testing.T) {
	conn, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	const filter = `"filter":{"mode":"all","conditions":[{"path":"/data/text","operator":"contains","value":"OK"}]}`
	post := func(path, body string, status int) string {
		t.Helper()
		return libraryRequest(t, h, "POST", "/api/"+path, body, "", status).Body.String()
	}
	post("workflows", `{"name":"child","action":"count",`+filter+`}`, 201)
	post("workflows", `{"name":"root","action":"trim","onSuccess":"child"}`, 201)
	post("workflows", `{"name":"bad","action":"trim","filter":{"mode":"any","conditions":[]}}`, 400)
	for _, target := range []string{"events", "workflows/child/run"} {
		r := libraryRequest(t, h, "POST", "/api/"+target, `{"trigger":"webhook","workflow":"child","data":{"text":"ignored"}}`, "", 200)
		if !strings.Contains(r.Body.String(), `"status":"filtered"`) || r.Header().Get("X-Workflow-Run-ID") != "" {
			t.Fatal(r.Body.String())
		}
	}
	if out := post("workspaces/default/chat", `{"text":"/child nope"}`, 200); !strings.Contains(out, "filtered") {
		t.Fatal(out)
	}
	post("events", `{"trigger":"message","workflow":"root","data":{"text":"ignored"}}`, 200)
	post("events", `{"trigger":"message","workflow":"root","data":{"text":" OK "}}`, 200)
	var count int
	if err := conn.QueryRow(t.Context(), "SELECT count(*) FROM workflow_runs").Scan(&count); err != nil || count != 3 {
		t.Fatal(count, err)
	}
}
