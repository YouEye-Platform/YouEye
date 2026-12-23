package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

type checker struct {
	mu       sync.Mutex
	callers  map[string]*auth.Caller
	down     bool
	resource string
	lines    []mcp.Activity
}

func (c *checker) Check(_ context.Context, credential, resource string) (*auth.Caller, error) {
	c.resource = resource
	if c.down {
		return nil, errors.New("connection refused")
	}
	caller, ok := c.callers[credential]
	if !ok {
		return nil, auth.ErrInvalid
	}
	return caller, nil
}

func (c *checker) Record(_ context.Context, _ *auth.Caller, activity any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lines = append(c.lines, activity.(mcp.Activity))
	return nil
}

func handler() (*Handler, *checker) {
	c := &checker{callers: map[string]*auth.Caller{
		"good": {Subject: "s1", GrantID: "g1", Kind: auth.KindAgent, Scopes: []string{auth.ScopeAppsRead}},
	}}
	server := &mcp.Server{Name: "youeye", Version: "test"}
	server.Add(mcp.Static{
		{Name: "hello", InputSchema: json.RawMessage(`{"type":"object"}`), Handler: func(context.Context, *mcp.Call, json.RawMessage) (*mcp.Result, error) {
			return mcp.Text("hi"), nil
		}},
		{Name: "secret", Scope: auth.ScopeBoxManage, InputSchema: json.RawMessage(`{"type":"object"}`), Handler: func(context.Context, *mcp.Call, json.RawMessage) (*mcp.Result, error) {
			return mcp.Text("no"), nil
		}},
	})
	return &Handler{MCP: server, Checker: c, Scopes: []string{auth.ScopeAppsRead},
		Site: func(context.Context) (Site, error) {
			return Site{Resource: "https://home.example/mcp", Issuer: "https://id.home.example"}, nil
		}}, c
}

func post(h http.Handler, body string, headers map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, MCPPath, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range headers {
		if v == "" {
			r.Header.Del(k)
		} else {
			r.Header.Set(k, v)
		}
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestMetadataNamesYouEyeID(t *testing.T) {
	h, _ := handler()
	for _, path := range []string{MetadataPath, MetadataBase} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		var body map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &body)
		if w.Code != 200 || body["resource"] != "https://home.example/mcp" || body["authorization_servers"].([]any)[0] != "https://id.home.example" ||
			body["scopes_supported"].([]any)[0] != "apps:read" || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body)
		}
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, MetadataPath, nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST metadata %d", w.Code)
	}
}

func TestWithoutACredentialTheAgentIsToldWhereToSignIn(t *testing.T) {
	h, c := handler()
	w := post(h, `{"jsonrpc":"2.0","id":1,"method":"ping"}`, nil)
	if w.Code != 401 || w.Header().Get("WWW-Authenticate") != `Bearer resource_metadata="https://home.example/.well-known/oauth-protected-resource/mcp"` {
		t.Fatalf("%d %q", w.Code, w.Header().Get("WWW-Authenticate"))
	}
	w = post(h, `{"jsonrpc":"2.0","id":1,"method":"ping"}`, map[string]string{"Authorization": "Bearer revoked"})
	if w.Code != 401 || !strings.Contains(w.Header().Get("WWW-Authenticate"), `error="invalid_token"`) || c.resource != "https://home.example/mcp" {
		t.Fatalf("%d %q", w.Code, w.Header().Get("WWW-Authenticate"))
	}
	c.down = true
	if w = post(h, `{"jsonrpc":"2.0","id":1,"method":"ping"}`, map[string]string{"Authorization": "Bearer good"}); w.Code != 503 {
		t.Fatalf("YouEye ID down: %d", w.Code)
	}
}

func TestRefusals(t *testing.T) {
	h, _ := handler()
	good := map[string]string{"Authorization": "Bearer good"}
	with := func(k, v string) map[string]string {
		m := map[string]string{"Authorization": "Bearer good"}
		m[k] = v
		return m
	}
	for name, tc := range map[string]struct {
		headers map[string]string
		body    string
		status  int
	}{
		"another site":       {with("Origin", "https://evil.example"), `{}`, 403},
		"an unknown version": {with("MCP-Protocol-Version", "1999-01-01"), `{}`, 400},
		"not JSON":           {with("Content-Type", "text/plain"), `{}`, 415},
		"no JSON answer":     {with("Accept", "text/event-stream"), `{}`, 406},
		"too large":          {good, `{"jsonrpc":"2.0","id":1,"method":"ping","x":"` + strings.Repeat("a", maxBody) + `"}`, 413},
	} {
		if w := post(h, tc.body, tc.headers); w.Code != tc.status {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if w := post(h, `{"jsonrpc":"2.0","id":1,"method":"ping"}`, with("Origin", "https://HOME.example")); w.Code != 200 {
		t.Fatalf("own origin: %d", w.Code)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, MCPPath, nil))
	if w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != "POST" {
		t.Fatalf("GET /mcp %d", w.Code)
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/other", nil))
	if w.Code != 404 {
		t.Fatalf("/other %d", w.Code)
	}
}

func TestCallsAreAnsweredAndRecorded(t *testing.T) {
	h, c := handler()
	good := map[string]string{"Authorization": "Bearer good", "MCP-Protocol-Version": mcp.Versions[0]}
	w := post(h, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`, good)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"hello"`) || strings.Contains(w.Body.String(), `"secret"`) {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	w = post(h, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"hello","arguments":{}}}`, good)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"hi"`) {
		t.Fatalf("call: %d %s", w.Code, w.Body)
	}
	w = post(h, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"secret","arguments":{}}}`, good)
	if w.Code != 200 || strings.Contains(w.Body.String(), `"no"`) {
		t.Fatalf("secret: %d %s", w.Code, w.Body)
	}
	if len(c.lines) != 2 || !reflect.DeepEqual(c.lines[0], mcp.Activity{Tool: "hello", Outcome: mcp.OutcomeOK}) || c.lines[1].Outcome != mcp.OutcomeRefused {
		t.Fatalf("activity %+v", c.lines)
	}
	if w = post(h, `{"jsonrpc":"2.0","method":"notifications/initialized"}`, good); w.Code != http.StatusAccepted {
		t.Fatalf("notification: %d", w.Code)
	}
}

func TestHealthAndUnreachableYouEyeID(t *testing.T) {
	h, _ := handler()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if w.Code != 204 {
		t.Fatalf("healthz %d", w.Code)
	}
	h.Site = func(context.Context) (Site, error) { return Site{}, errors.New("down") }
	if w := post(h, `{}`, map[string]string{"Authorization": "Bearer good"}); w.Code != 503 {
		t.Fatalf("no site: %d", w.Code)
	}
}

func TestBoxManagementOnlyFromTheHomeNetwork(t *testing.T) {
	h, c := handler()
	c.callers["admin"] = &auth.Caller{Subject: "s2", GrantID: "g2", Kind: auth.KindAgent, Admin: true, Scopes: []string{auth.ScopeBoxManage}}
	list := func(forwarded ...string) string {
		r := httptest.NewRequest(http.MethodPost, MCPPath, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer admin")
		for _, value := range forwarded {
			r.Header.Add("X-Forwarded-For", value)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Body.String()
	}
	if !strings.Contains(list("192.168.1.20"), `"secret"`) {
		t.Fatal("an admin's agent on the home network sees the box's tools")
	}
	// The last entry is Caddy's own: whatever the agent sent before it does not count.
	if !strings.Contains(list("203.0.113.5, 192.168.1.20"), `"secret"`) {
		t.Fatal("Caddy's entry is the last one")
	}
	for _, forwarded := range [][]string{nil, {"203.0.113.5"}, {"192.168.1.20, 203.0.113.5"}, {"192.168.1.20", "203.0.113.5"}, {"127.0.0.1"}} {
		if strings.Contains(list(forwarded...), `"secret"`) {
			t.Fatalf("box tools from %v", forwarded)
		}
	}
}

// The agent's address reaches the tools (and the Control Panel's door) as a plain address: no zone, IPv4 as IPv4.
func TestForwardedClientIsAPlainAddress(t *testing.T) {
	for given, want := range map[string]string{
		"192.168.1.20":          "192.168.1.20",
		" fe80::1%eth0":         "fe80::1",
		"::ffff:192.168.1.20":   "192.168.1.20",
		"203.0.113.5, 10.0.0.7": "10.0.0.7",
		"not an address":        "",
		"192.168.1.20:4433":     "",
		"[fd00::1]":             "",
	} {
		r := httptest.NewRequest(http.MethodPost, MCPPath, nil)
		r.Header.Set("X-Forwarded-For", given)
		if got := forwardedClient(r); got != want {
			t.Errorf("%q: %q, want %q", given, got, want)
		}
	}
}

// A box:manage caller may send a draft app at its limits (8 MiB); anyone else at most 1 MiB.
func TestBoxManagersMaySendLargerMessages(t *testing.T) {
	h, c := handler()
	c.callers["admin"] = &auth.Caller{Subject: "s2", GrantID: "g2", Kind: auth.KindAgent, Admin: true, Scopes: []string{auth.ScopeBoxManage}}
	send := func(credential, forwarded string, size int) int {
		padding := strings.Repeat(" ", size)
		r := httptest.NewRequest(http.MethodPost, MCPPath, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`+padding))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+credential)
		r.Header.Set("X-Forwarded-For", forwarded)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if code := send("admin", "192.168.1.20", 3<<20); code != http.StatusOK {
		t.Fatalf("a 3 MiB draft from an admin's agent on the home network: %d", code)
	}
	if code := send("admin", "192.168.1.20", 9<<20); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("over 8 MiB: %d", code)
	}
	if code := send("admin", "203.0.113.5", 3<<20); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("the same agent off the home network holds no box:manage, so 1 MiB: %d", code)
	}
}
