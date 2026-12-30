package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAgentsPageTellsAnAgentHowToConnect(t *testing.T) {
	h, c := handler()
	get := func(method string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, AgentsPath, nil)) // no Authorization
		return w
	}
	w := get(http.MethodGet)
	page := w.Body.String()
	if w.Code != 200 || w.Header().Get("Content-Type") != "text/markdown; charset=utf-8" || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("WWW-Authenticate") != "" {
		t.Fatalf("%d %v", w.Code, w.Header())
	}
	if strings.Contains(page, "{{") || strings.Contains(page, "}}\"") || strings.Count(page, "https://home.example/mcp") != strings.Count(agentsPage, addressPlace) {
		t.Fatalf("not filled in:\n%s", page)
	}
	for _, command := range []string{
		"claude mcp add --transport http --scope user youeye https://home.example/mcp\n",
		`script -qe /dev/null -c "claude mcp login --no-browser youeye"`,
		"script -q /dev/null claude mcp login --no-browser youeye\n",
		"codex mcp add youeye --url https://home.example/mcp\n",
		"gemini mcp add --transport http --scope user youeye https://home.example/mcp\n",
		`code --add-mcp '{"name":"youeye","type":"http","url":"https://home.example/mcp"}'`,
		"`whoami`", "`youeye_guide`", "Never switch certificate checking off",
		// A server that signs its own certificate: what the person does, and what a program on Node.js needs then.
		"Connect an agent", "`NODE_USE_SYSTEM_CA=1`", "`NODE_EXTRA_CA_CERTS`",
	} {
		if !strings.Contains(page, command) {
			t.Errorf("missing %q", command)
		}
	}
	if strings.Contains(page, "YouEye Name") || strings.Contains(page, "NODE_TLS_REJECT_UNAUTHORIZED") {
		t.Error("it asks for a YouEye Name, or switches certificate checking off")
	}
	if c.resource != "" {
		t.Fatal("it checked a credential")
	}
	if head := get(http.MethodHead); head.Code != 200 || head.Header().Get("Content-Type") != "text/markdown; charset=utf-8" {
		t.Fatalf("HEAD %d %v", head.Code, head.Header())
	}
	if post := get(http.MethodPost); post.Code != http.StatusMethodNotAllowed || post.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("POST %d", post.Code)
	}
	h.Site = func(context.Context) (Site, error) { return Site{}, errors.New("YouEye ID is starting") }
	if down := get(http.MethodGet); down.Code != 503 || strings.Contains(down.Body.String(), "claude") {
		t.Fatalf("no address: %d %s", down.Code, down.Body)
	}
}
