package browser

import "testing"

func TestWebURLDoesNotFilterWebsiteHosts(t *testing.T) {
	// Validate syntax locally. Only the paired extension visits websites.
	for _, raw := range []string{
		"https://example.org/articles?a=1",
		"http://localhost:8000/",
		"https://intranet/",
		"http://192.168.1.10/",
		"https://[::1]:9000/",
	} {
		if !webURL(raw) {
			t.Errorf("rejected website %q", raw)
		}
	}
	for _, raw := range []string{
		"", "/relative", "https://", "file:///tmp/example", "chrome://settings",
		"chrome-extension://sample/", "https://name:password@example.org/",
	} {
		if webURL(raw) {
			t.Errorf("accepted unsupported URL %q", raw)
		}
	}
}
