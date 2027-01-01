package config

import "testing"

func clearLLMSettings(t *testing.T) {
	t.Helper()
	for _, prefix := range []string{"LLM_", "WORKFLOW_LLM_", "THEME_LLM_"} {
		for _, key := range []string{"URL", "MODEL", "TOKEN"} {
			t.Setenv(prefix+key, "")
		}
	}
}

func TestLLMOverrides(t *testing.T) {
	clearLLMSettings(t)
	shared := Model{"https://example.test/chat", "shared", "shared-token"}
	t.Setenv("LLM_URL", shared.URL)
	t.Setenv("LLM_MODEL", shared.Model)
	t.Setenv("LLM_TOKEN", shared.Token)
	check := func(wantWF, wantTheme Model) {
		t.Helper()
		wf, theme := Models()
		if wf != wantWF || theme != wantTheme {
			t.Errorf("got workflow %+v and theme %+v", wf, theme)
		}
	}
	check(shared, shared)
	t.Setenv("THEME_LLM_MODEL", "palette")
	check(shared, Model{shared.URL, "palette", shared.Token})
	t.Setenv("WORKFLOW_LLM_URL", "https://workflow.test/chat")
	check(Model{"https://workflow.test/chat", shared.Model, ""}, Model{shared.URL, "palette", shared.Token})
	t.Setenv("WORKFLOW_LLM_TOKEN", "workflow-only")
	t.Setenv("THEME_LLM_URL", "https://theme.test/chat")
	check(Model{"https://workflow.test/chat", shared.Model, "workflow-only"}, Model{"https://theme.test/chat", "palette", ""})
	clearLLMSettings(t)
	t.Setenv("WORKFLOW_LLM_URL", shared.URL)
	t.Setenv("WORKFLOW_LLM_MODEL", shared.Model)
	t.Setenv("WORKFLOW_LLM_TOKEN", shared.Token)
	check(shared, shared)
	t.Setenv("THEME_LLM_MODEL", "palette")
	check(shared, Model{shared.URL, "palette", shared.Token})
}
