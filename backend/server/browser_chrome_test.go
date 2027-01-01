package server

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestChromeExtension(t *testing.T) {
	if os.Getenv("TEST_CHROME_EXTENSION") != "1" {
		t.Skip("requires v1 checkout and Playwright Chromium")
	}
	_, open := isolatedDatabase(t)
	db := open()
	defer db.Close()
	if err := db.SetInstalled(t.Context(), "browser", true); err != nil {
		t.Fatal(err)
	}
	useBackendDir(t)
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(dir))
	var id strings.Builder
	for _, v := range digest[:16] {
		id.WriteByte('a' + v/16)
		id.WriteByte('a' + v%16)
	}
	t.Setenv("BRIAN_BROWSER_EXTENSION_ID", id.String())
	mux := http.NewServeMux()
	mux.Handle("/api/", routes(db))
	mux.HandleFunc("/fixture", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `<title>Sample</title><p>Fresh article</p><a href="/destination">View details</a>`)
	})
	mux.HandleFunc("/destination", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "<title>Details</title><p>End of the test</p>")
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "testdata/chrome-relay.mjs", strings.Replace(server.URL, "127.0.0.1", "localhost", 1), dir)
	cmd.Env = []string{}
	for _, k := range []string{"PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH", "TEST_CHROME_PUBLIC"} {
		if v, ok := os.LookupEnv(k); ok {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
	}
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, output)
	}
}
