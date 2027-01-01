package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"use-brian-v2/backend/config"
	"use-brian-v2/backend/internal/chat"
	"use-brian-v2/backend/postgres"
)

const paletteInstruction = `Design a colour palette for a clean, document-centric workspace.
Return only a JSON object with name (one or two evocative words, 40 characters max), description (160 characters max), primary (brand), accent (complementary hue), neutral (temperature of surfaces), appearance ("light" or "dark"), mood ("vivid" or "muted"). Colours must be #RRGGBB. Use dark appearance for requests for night or dark surfaces. Mood controls saturation independently. If current is supplied, change only what the instruction requests. Do not include CSS or markup.`

func themeModel() chat.Complete {
	_, settings := config.Models()
	complete, err := chat.New(settings.URL, settings.Model, settings.Token)
	if err != nil {
		return nil
	}
	return complete
}

var hexColor = regexp.MustCompile("^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$")

func themeText(value string, max int) bool {
	return value != "" && utf8.RuneCountInString(value) <= max && !strings.ContainsRune(value, 0)
}
func validSeed(seed *postgres.ThemeSeed) bool {
	seed.Name = strings.TrimSpace(seed.Name)
	seed.Description = strings.TrimSpace(seed.Description)
	if seed.Appearance == "" {
		seed.Appearance = "light"
		if seed.Mood == "dark" {
			seed.Appearance = "dark"
		}
	}
	if seed.Mood == "" {
		seed.Mood = "muted"
	}
	return themeText(seed.Name, 40) && (seed.Description == "" || themeText(seed.Description, 160)) &&
		hexColor.MatchString(seed.Primary) && hexColor.MatchString(seed.Accent) && hexColor.MatchString(seed.Neutral) &&
		(seed.Appearance == "light" || seed.Appearance == "dark") && slices.Contains([]string{"vivid", "muted", "light", "dark"}, seed.Mood)
}

func serveThemes(w http.ResponseWriter, r *http.Request, body []byte, store *postgres.Store, complete chat.Complete) {
	ctx := r.Context()
	themes, err := store.Themes(ctx)
	if err != nil {
		workspaceError(w, err)
		return
	}
	respond := func(status int, value any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(value)
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		respond(200, map[string]any{"themes": themes, "canGenerate": complete != nil, "limit": postgres.MaxThemes})
		return
	}
	var input struct {
		Prompt      string              `json:"prompt"`
		Seed        *postgres.ThemeSeed `json:"seed"`
		Name        string              `json:"name"`
		Instruction string              `json:"instruction"`
		Version     int64               `json:"version"`
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if len(body) > 0 && (decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF) {
		http.Error(w, "invalid theme request", 400)
		return
	}
	var theme postgres.Theme
	id := r.PathValue("theme")
	if id != "" {
		i := slices.IndexFunc(themes, func(t postgres.Theme) bool { return t.ID == id })
		if i < 0 {
			http.Error(w, "theme not found", 404)
			return
		}
		theme = themes[i]
		if input.Version != 0 && input.Version != theme.Version {
			http.Error(w, postgres.ErrThemeConflict.Error(), 409)
			return
		}
	} else if len(themes) >= postgres.MaxThemes {
		http.Error(w, postgres.ErrThemeLimit.Error(), 409)
		return
	}

	status := 200
	switch r.Method {
	case http.MethodDelete:
		err = store.DeleteTheme(ctx, theme)
	case http.MethodPatch:
		theme.Seed.Name = strings.TrimSpace(input.Name)
		if !themeText(theme.Seed.Name, 40) {
			http.Error(w, "enter a theme name up to 40 characters", 400)
			return
		}
		theme, err = store.UpdateTheme(ctx, theme)
	case http.MethodPost:
		var seed postgres.ThemeSeed
		if id == "" && input.Seed != nil {
			seed = *input.Seed
			if input.Prompt != "" || !validSeed(&seed) {
				http.Error(w, "invalid palette", 400)
				return
			}
		} else {
			prompt := strings.TrimSpace(input.Prompt)
			params := map[string]any{}
			if id != "" {
				prompt = strings.TrimSpace(input.Instruction)
				params["current"] = theme.Seed
			}
			if !themeText(prompt, 600) {
				http.Error(w, "describe a theme in 1 to 600 characters", 400)
				return
			}
			if complete == nil {
				http.Error(w, "theme generation is not configured", 503)
				return
			}
			params["instruction"] = prompt
			content, modelErr := complete(ctx, paletteInstruction, params)
			if modelErr != nil {
				http.Error(w, "theme generation failed, please try again", 502)
				return
			}
			content = strings.TrimSpace(content)
			if strings.HasPrefix(content, "```") {
				content = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(strings.TrimPrefix(content, "```"), "json"), "```"))
			}
			if json.Unmarshal([]byte(content), &seed) != nil || !validSeed(&seed) {
				http.Error(w, "the model returned an invalid palette, try a different description", 502)
				return
			}
		}
		if id == "" {
			status = 201
			theme, err = store.AddTheme(ctx, seed)
		} else {
			seed.Name = theme.Seed.Name
			theme.Seed = seed
			theme, err = store.UpdateTheme(ctx, theme)
		}
	}
	if errors.Is(err, postgres.ErrThemeLimit) || errors.Is(err, postgres.ErrThemeConflict) {
		http.Error(w, err.Error(), 409)
		return
	}
	if err != nil {
		workspaceError(w, err)
		return
	}
	respond(status, theme)
}
