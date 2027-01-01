package config

import (
	"os"
	"strings"
)

type Model struct {
	URL, Model, Token string
}

func ReadModel(prefix string) Model {
	return Model{
		URL:   strings.TrimSpace(os.Getenv(prefix + "URL")),
		Model: strings.TrimSpace(os.Getenv(prefix + "MODEL")),
		Token: strings.TrimSpace(os.Getenv(prefix + "TOKEN")),
	}
}

func (base Model) with(overrides Model) Model {
	if overrides.URL != "" && overrides.URL != base.URL {
		base.URL = overrides.URL
		// Never send a shared credential to a different endpoint.
		base.Token = ""
	}
	if overrides.Model != "" {
		base.Model = overrides.Model
	}
	if overrides.Token != "" {
		base.Token = overrides.Token
	}
	return base
}

func Models() (workflows, themes Model) {
	shared := ReadModel("LLM_")
	workflows = shared.with(ReadModel("WORKFLOW_LLM_"))
	if shared == (Model{}) {
		// Older installations used the workflow endpoint as the default for themes.
		shared = workflows
	}
	return workflows, shared.with(ReadModel("THEME_LLM_"))
}
