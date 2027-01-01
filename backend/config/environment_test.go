package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadEnvironment(t *testing.T) {
	root := t.TempDir()
	backend := filepath.Join(root, "backend")
	if err := os.Mkdir(backend, 0700); err != nil {
		t.Fatal(err)
	}
	t.Chdir(backend)
	if err := LoadEnvironment(); err != nil {
		t.Fatalf("missing optional file: %v", err)
	}
	write := func(dir, data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, ".env"), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	clearLLMSettings(t)
	t.Setenv("DATABASE_URL", "preview")
	write(root, "DATABASE_URL=local\nLLM_MODEL='test model' # test\nLLM_TOKEN=from-file\n")
	for _, dir := range []string{root, backend} {
		t.Chdir(dir)
		if err := os.Unsetenv("LLM_MODEL"); err != nil {
			t.Fatal(err)
		}
		if err := LoadEnvironment(); err != nil {
			t.Fatal(err)
		}
		wf, theme := Models()
		if wf.Model != "test model" || wf != theme || wf.Token != "" || os.Getenv("DATABASE_URL") != "preview" {
			t.Error("expected shared model and preserved process settings")
		}
	}
	write(backend, "LLM_MODEL=local\n")
	if err := os.Unsetenv("LLM_MODEL"); err != nil {
		t.Fatal(err)
	}
	if err := LoadEnvironment(); err != nil || os.Getenv("LLM_MODEL") != "local" {
		t.Error("working directory file should take priority")
	}
	write(backend, "LLM_TOKEN='private-test-value\n")
	if err := LoadEnvironment(); err == nil || strings.Contains(err.Error(), "private-test-value") {
		t.Error("expected a redacted error for malformed configuration")
	}
}
