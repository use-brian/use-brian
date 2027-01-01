package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"use-brian-v2/backend/postgres"
)

const seedJSON = `{"name":"Fir","primary":"#2A7","accent":"#c88c31","neutral":"#141515","appearance":"dark","mood":"muted"}`

func TestWorkspaceThemes(t *testing.T) {
	clearLLMSettings(t)
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model    string
			Messages []struct{ Content string }
		}
		if r.Header.Get("Authorization") != "Bearer theme-only" || json.NewDecoder(r.Body).Decode(&req) != nil || req.Model != "palette" || len(req.Messages) != 2 {
			t.Error("unexpected model request")
			http.Error(w, "invalid request", 400)
			return
		}
		input := req.Messages[1].Content
		result := seedJSON
		switch {
		case strings.Contains(input, "lighter"):
			if !strings.Contains(input, "Forest") || !strings.Contains(input, "#2A7") {
				t.Error("missing previous seed")
			}
			result = strings.Replace(result, "dark", "light", 1)
		case strings.Contains(input, "bad"):
			result = strings.Replace(result, "#2A7", "url(bad)", 1)
		case strings.Contains(input, "evergreens"):
		default:
			t.Error(input)
		}
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]string{"content": result}}}})
	}))
	defer model.Close()
	t.Setenv("THEME_LLM_URL", model.URL)
	t.Setenv("THEME_LLM_MODEL", "palette")
	t.Setenv("THEME_LLM_TOKEN", "theme-only")
	h := routes(db)
	const path = "/api/workspaces/default/themes"
	other := newWorkspace(t, h, "Other") + "/themes"
	ask := func(method, url, payload string, status int) string {
		t.Helper()
		return libraryRequest(t, h, method, url, payload, "", status).Body.String()
	}
	ask("POST", path, `{"prompt":"bad"}`, 502)
	ask("POST", path, `{"prompt":"  "}`, 400)
	var theme postgres.Theme
	if json.Unmarshal([]byte(ask("POST", path, `{"prompt":"evergreens"}`, 201)), &theme) != nil || theme.Seed.Appearance != "dark" || theme.ID == "" {
		t.Fatal(theme)
	}
	item := "/" + theme.ID
	if strings.Contains(ask("GET", other, "", 200), "Fir") {
		t.Fatal("theme leaked")
	}
	ask("PATCH", other+item, `{"name":"Leak"}`, 404)
	ask("POST", other+item+"/refine", `{"instruction":"lighter"}`, 404)
	ask("DELETE", other+item, "", 404)
	ask("PATCH", path+item, `{"name":"Forest"}`, 200)
	ask("POST", path+item+"/refine", `{"instruction":"lighter","version":1}`, 409)
	ask("POST", path+item+"/refine", `{"instruction":"lighter","version":2}`, 200)
	reopened := open()
	defer reopened.Close()
	t.Setenv("THEME_LLM_URL", "")
	h = routes(reopened)
	got := ask("GET", path, "", 200)
	if !strings.Contains(got, "Forest") || !strings.Contains(got, `"appearance":"light"`) || !strings.Contains(got, `"canGenerate":false`) {
		t.Fatal(got)
	}
	ask("POST", path, `{"prompt":"evergreens"}`, 503)
	manual := `{"seed":` + seedJSON + "}"
	for i := 1; i < postgres.MaxThemes; i++ {
		ask("POST", path, manual, 201)
	}
	ask("POST", path, manual, 409)
	ask("POST", other, manual, 201)
	ask("DELETE", path+item, "", 200)
	ask("POST", path, manual, 201)
}

func TestConcurrentThemeLimit(t *testing.T) {
	_, open := testDatabase(t)
	db := open()
	defer db.Close()
	var seed postgres.ThemeSeed
	if err := json.Unmarshal([]byte(seedJSON), &seed); err != nil {
		t.Fatal(err)
	}
	const attempts = postgres.MaxThemes + 4
	results := make(chan error, attempts)
	for range attempts {
		go func() { _, err := db.AddTheme(t.Context(), seed); results <- err }()
	}
	saved := 0
	for range attempts {
		switch err := <-results; err {
		case nil:
			saved++
		case postgres.ErrThemeLimit:
		default:
			t.Error(err)
		}
	}
	if saved != postgres.MaxThemes {
		t.Fatalf("saved %d palettes", saved)
	}
}
