package server

import (
	"strings"
	"testing"
)

func TestPostgresSequenceLibrary(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	h := routes(db)
	const seq = "/api/sequences"
	const workflows = "/api/workflows"
	libraryRequest(t, h, "POST", workflows, `{"name":"clean","actions":["uppercase"]}`, "", 201)
	libraryRequest(t, h, "POST", workflows, `{"name":"first","actions":["@clean"]}`, "", 400)
	libraryRequest(t, h, "GET", seq+"/clean", "", "", 404)
	for _, body := range []string{
		`{"name":"bad","actions":[]}`,
		`{"name":"bad","actions":["unknown"]}`,
		`{"name":"bad","actions":["@missing"]}`,
		`{"name":"bad","actions":["@bad"]}`,
		`{"name":"bad","actions":["trim"],"onFailure":"clean"}`,
		`{"name":"bad","actions":["trim"],"trigger":"message"}`,
		`{"name":"bad","actions":["trim"],"inputMappings":{"2":{"x":{"step":1,"field":"y"}}}}`,
	} {
		libraryRequest(t, h, "POST", seq, body, "", 400)
	}
	const original = `{"name":"clean","actions":["trim"]}`
	libraryRequest(t, h, "POST", seq, original, "", 201)
	libraryRequest(t, h, "POST", seq, original, "", 409)
	libraryRequest(t, h, "POST", seq, `{"name":"nested","actions":["@clean"]}`, "", 201)
	libraryRequest(t, h, "PUT", seq+"/clean", `{"version":1,"actions":["@nested"]}`, "", 400)
	libraryRequest(t, h, "POST", workflows, `{"name":"first","actions":["@clean"]}`, "", 201)
	libraryRequest(t, h, "POST", workflows, `{"name":"second","actions":["@nested"]}`, "", 201)
	db.Close()
	reopened := open()
	defer reopened.Close()
	h = routes(reopened)
	list := libraryRequest(t, h, "GET", seq, "", "", 200)
	if strings.Count(list.Body.String(), `"version":1`) != 2 {
		t.Fatal(list.Body)
	}
	const input = `{"trigger":"message","data":{"text":" hi "}}`
	check := func(want string) {
		t.Helper()
		for _, name := range []string{"first", "second"} {
			run := libraryRequest(t, h, "POST", workflows+"/"+name+"/run", input, "", 200)
			if !strings.Contains(run.Body.String(), `"result":{"text":"`+want+`"}`) {
				t.Fatal(run.Body)
			}
		}
	}
	check("hi")
	const update = `{"version":1,"actions":["trim","uppercase"]}`
	libraryRequest(t, h, "PUT", seq+"/clean", update, "", 200)
	libraryRequest(t, h, "PUT", seq+"/clean", update, "", 409)
	check("HI")
	got := libraryRequest(t, h, "GET", seq+"/clean", "", "", 200)
	if !strings.Contains(got.Body.String(), `"version":2`) {
		t.Fatal(got.Body)
	}
	originalWorkflow := libraryRequest(t, h, "GET", workflows+"/clean", "", "", 200)
	if !strings.Contains(originalWorkflow.Body.String(), `"version":1`) {
		t.Fatal(originalWorkflow.Body)
	}
}

func TestLegacySequenceMigration(t *testing.T) {
	conn, open := testDatabase(t)
	_, err := conn.Exec(t.Context(), `
		CREATE TABLE workflow_definitions (name text PRIMARY KEY, version bigint, definition jsonb);
		INSERT INTO workflow_definitions VALUES
		('old', 3, '{"name":"old","trigger":"webhook","actions":["trim","uppercase"],"inputMappings":{"2":{"text":{"step":1,"field":"subject"}}},"onSuccess":"another"}'),
		('consumer',1,'{"name":"consumer","actions":["@old"]}')`)
	if err != nil {
		t.Fatal(err)
	}
	db := open()
	defer db.Close()
	h := routes(db)
	seq := libraryRequest(t, h, "GET", "/api/sequences/old", "", "", 200)
	if strings.Contains(seq.Body.String(), "trigger") || strings.Contains(seq.Body.String(), "onSuccess") ||
		!strings.Contains(seq.Body.String(), "inputMappings") {
		t.Fatal(seq.Body)
	}
	libraryRequest(t, h, "PUT", "/api/workflows/old", `{"version":3,"action":"count"}`, "", 200)
	run := libraryRequest(t, h, "POST", "/api/workflows/consumer/run", `{"trigger":"message","data":{"text":"hi","subject":"welcome"}}`, "", 200)
	if !strings.Contains(run.Body.String(), `"text":"WELCOME"`) {
		t.Fatal(run.Body)
	}
}
