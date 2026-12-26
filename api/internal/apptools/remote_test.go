package apptools

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

// fakeMCP is an app's own MCP server: JSON answers or an event stream, with a session id.
type fakeMCP struct {
	t   *testing.T
	sse bool

	mu        sync.Mutex
	lists     int
	keys      []string
	deleted   []string
	lastCall  map[string]any
	badHeader string
}

func (f *fakeMCP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keys = append(f.keys, r.Header.Get("Authorization"))
	if r.Method == http.MethodDelete {
		f.deleted = append(f.deleted, r.Header.Get("Mcp-Session-Id"))
		return
	}
	if r.Header.Get("Accept") != "application/json, text/event-stream" {
		f.badHeader = "accept " + r.Header.Get("Accept")
	}
	var message struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params map[string]any  `json:"params"`
	}
	raw, _ := io.ReadAll(r.Body)
	if err := json.Unmarshal(raw, &message); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if message.Method != "initialize" {
		if r.Header.Get("Mcp-Session-Id") != "sess-1" || r.Header.Get("MCP-Protocol-Version") != "2025-06-18" {
			f.badHeader = fmt.Sprintf("%s without session: %v", message.Method, r.Header)
		}
	}
	var result any
	switch message.Method {
	case "initialize":
		w.Header().Set("Mcp-Session-Id", "sess-1")
		result = map[string]any{"protocolVersion": "2025-06-18", "capabilities": map[string]any{"tools": map[string]any{}},
			"serverInfo": map[string]any{"name": "fake", "version": "1"}}
	case "notifications/initialized":
		w.WriteHeader(http.StatusAccepted)
		return
	case "tools/list":
		f.lists++
		schema := map[string]any{"type": "object", "properties": map[string]any{"q": map[string]any{"type": "string"}}}
		if message.Params["cursor"] == nil {
			result = map[string]any{"tools": []any{
				map[string]any{"name": "search", "title": "Search", "description": "Find.", "inputSchema": schema,
					"annotations": map[string]any{"readOnlyHint": true}},
				map[string]any{"name": "delete_all", "description": "Deletes.", "inputSchema": schema,
					"annotations": map[string]any{"destructiveHint": true}},
				map[string]any{"name": "bad.name", "description": "x", "inputSchema": schema},
			}, "nextCursor": "page2"}
		} else {
			result = map[string]any{"tools": []any{
				map[string]any{"name": "fail", "description": "Fails.", "inputSchema": schema, "annotations": map[string]any{"readOnlyHint": true}},
			}}
		}
	case "tools/call":
		f.lastCall = message.Params
		if message.Params["name"] == "fail" {
			f.answer(w, map[string]any{"jsonrpc": "2.0", "id": message.ID, "error": map[string]any{"code": -32000, "message": "the index is " + strings.Repeat("broken ", 200)}})
			return
		}
		result = map[string]any{
			"content": []any{
				map[string]any{"type": "text", "text": "found 2"},
				map[string]any{"type": "image", "data": "aGk=", "mimeType": "image/png"},
			},
			"structuredContent": map[string]any{"count": 2},
			"isError":           false,
		}
	default:
		f.answer(w, map[string]any{"jsonrpc": "2.0", "id": message.ID, "error": map[string]any{"code": -32601, "message": "no"}})
		return
	}
	f.answer(w, map[string]any{"jsonrpc": "2.0", "id": message.ID, "result": result})
}

func (f *fakeMCP) answer(w http.ResponseWriter, message any) {
	if !f.sse {
		raw, _ := json.Marshal(message)
		w.Header().Set("Content-Type", "application/json")
		w.Write(raw)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	// A notification first, then the answer over several data lines.
	fmt.Fprint(w, ": ping\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\n")
	indented, _ := json.MarshalIndent(message, "", "  ")
	fmt.Fprint(w, "event: message\r\nid: 7\r\n")
	for _, line := range strings.Split(string(indented), "\n") {
		fmt.Fprintf(w, "data: %s\r\n", line)
	}
	fmt.Fprint(w, "\r\n")
}

func mcpApp(url string) App {
	return App{ID: "notes", Name: "Notes", Access: auth.AppChange, URL: "http://127.0.0.1:1",
		Auth: AppAuth{ID: "own", Scheme: "bearer", Provision: "setup"}, MCP: &AppMCP{URL: url}}
}

func TestAppMCPServer(t *testing.T) {
	for _, sse := range []bool{false, true} {
		t.Run(fmt.Sprintf("sse=%v", sse), func(t *testing.T) {
			fake := &fakeMCP{t: t, sse: sse}
			server := httptest.NewServer(fake)
			defer server.Close()
			catalog := &fakeCatalog{apps: []App{mcpApp(server.URL + "/mcp")}}
			s, dir := newSource(t, catalog)
			writeEntry(t, dir, "notes", "alice1", "own", "nk", nil)
			clock := time.Now()
			s.now = func() time.Time { return clock }

			reader := person("alice1", "a", map[string]string{"notes": auth.AppRead})
			got := listTools(t, s, reader)
			if len(got) != 2 || got["notes__search"].Title != "Search" || got["notes__fail"].Name == "" {
				t.Fatalf("read access lists %v", got)
			}
			if got["notes__search"].Access != auth.AppRead || got["notes__search"].App != "notes" {
				t.Fatalf("tool %+v", got["notes__search"])
			}
			offered, err := s.Tools(context.Background(), &mcp.Call{Caller: reader, Want: "notes__delete_all"})
			if err != nil || len(offered) != 3 {
				t.Fatalf("offered for the call: %v %v", offered, err)
			}
			r, err := offered[slices.IndexFunc(offered, func(tool mcp.Tool) bool { return tool.Name == "notes__delete_all" })].
				Handler(context.Background(), &mcp.Call{Caller: reader}, json.RawMessage(`{}`))
			if err != nil || !r.IsError || !r.Refused || !strings.Contains(textOf(r), "only read in Notes") || fake.lastCall != nil {
				t.Fatalf("a change tool with read access: %+v", r)
			}
			// The manifest's change tool of the same name as one the server lets it read: the call it may make wins.
			both := mcpApp(server.URL + "/mcp")
			both.Tools = []ToolSpec{{Name: "search", Description: "Search.", Access: auth.AppChange, Method: "POST", Path: "/search"}}
			catalog.apps = []App{both}
			if offered, err = s.Tools(context.Background(), &mcp.Call{Caller: reader, Want: "notes__search"}); err != nil || offered[0].Name != "notes__search" || offered[0].Access != auth.AppRead {
				t.Fatalf("a name used twice: %+v %v", offered, err)
			}
			catalog.apps = []App{mcpApp(server.URL + "/mcp")}
			writer := person("alice1", "a", map[string]string{"notes": auth.AppChange})
			got = listTools(t, s, writer)
			if _, ok := got["notes__delete_all"]; !ok || len(got) != 3 || got["notes__delete_all"].Access != auth.AppChange {
				t.Fatalf("change access lists %v", got)
			}
			if fake.lists != 2 {
				t.Fatalf("listed %d pages, want 2 (one listing, cached)", fake.lists)
			}
			clock = clock.Add(61 * time.Second)
			listTools(t, s, writer)
			if fake.lists != 4 {
				t.Fatalf("listed %d pages after the cache time", fake.lists)
			}

			r = mustRun(t, s, writer, "notes__search", `{"q":"milk"}`)
			if r.IsError || len(r.Content) != 2 || r.Content[0].Type != "text" || r.Content[1].Type != "image" ||
				!strings.Contains(string(r.Content[1].Raw), `"mimeType":"image/png"`) {
				t.Fatalf("call %+v", r)
			}
			if structured, _ := json.Marshal(r.Structured); string(structured) != `{"count":2}` {
				t.Fatalf("structured %s", structured)
			}
			if fake.lastCall["name"] != "search" || fake.lastCall["arguments"].(map[string]any)["q"] != "milk" {
				t.Fatalf("forwarded %v", fake.lastCall)
			}
			r = mustRun(t, s, writer, "notes__fail", `{}`)
			if !r.IsError || !strings.Contains(textOf(r), "the index is broken") || len(textOf(r)) > 600 {
				t.Fatalf("JSON-RPC error: %s", textOf(r))
			}
			if fake.badHeader != "" {
				t.Fatal(fake.badHeader)
			}
			for _, key := range fake.keys {
				if key != "Bearer nk" {
					t.Fatalf("key %q", key)
				}
			}
			if len(fake.deleted) == 0 || fake.deleted[0] != "sess-1" {
				t.Fatalf("sessions not closed: %v", fake.deleted)
			}
		})
	}
}

func TestFailingAppMCPServerOffersNothing(t *testing.T) {
	var hits int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	app := mcpApp(server.URL)
	app.Tools = paperless("http://127.0.0.1:1").Tools
	s, dir := newSource(t, &fakeCatalog{apps: []App{app}})
	writeEntry(t, dir, "notes", "alice1", "own", "nk", nil)
	got := listTools(t, s, person("alice1", "a", map[string]string{"notes": auth.AppRead}))
	if len(got) != 2 {
		t.Fatalf("tools %v", got)
	}
	listTools(t, s, person("alice1", "a", map[string]string{"notes": auth.AppRead}))
	if hits != 1 {
		t.Fatalf("a failing server was asked %d times within half a minute", hits)
	}
	// Without a key the app's server is not asked at all.
	listTools(t, s, person("bob2", "b", map[string]string{"notes": auth.AppRead}))
	if hits != 1 {
		t.Fatal("asked without a key")
	}
}

func TestAppMCPRefusesTheKey(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var m map[string]any
		json.Unmarshal(raw, &m)
		if m["method"] == "tools/call" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		(&fakeMCP{t: t}).ServeHTTP(w, r)
	}))
	defer server.Close()
	s, dir := newSource(t, &fakeCatalog{apps: []App{mcpApp(server.URL)}})
	writeEntry(t, dir, "notes", "alice1", "own", "nk", nil)
	caller := person("alice1", "a", map[string]string{"notes": auth.AppRead})
	r, err := run(t, s, caller, "notes__search", `{}`)
	if err != nil || !r.IsError || !strings.Contains(textOf(r), "refused this person's key") {
		t.Fatalf("%v %v", textOf(r), err)
	}
}

func TestAppMCPWithoutAKeySaysWhatToDo(t *testing.T) {
	var hits int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits++ }))
	defer server.Close()
	s, _ := newSource(t, &fakeCatalog{apps: []App{mcpApp(server.URL)}})
	caller := person("bob2", "b", map[string]string{"notes": auth.AppRead})
	got := listTools(t, s, caller)
	if _, ok := got["notes__needs_key"]; len(got) != 1 || !ok {
		t.Fatalf("tools %v", got)
	}
	r, err := run(t, s, caller, "notes__needs_key", `{}`)
	if err != nil || !r.IsError || !strings.Contains(textOf(r), "Make key") {
		t.Fatalf("%v %v", textOf(r), err)
	}
	if hits != 0 {
		t.Fatal("the app's server was asked without a key")
	}
}

func TestAppMCPRefusingAYouEyeIDSignInDoesNotAskForAKey(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var m map[string]any
		json.Unmarshal(raw, &m)
		if m["method"] == "tools/call" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		(&fakeMCP{t: t}).ServeHTTP(w, r)
	}))
	defer server.Close()
	app := mcpApp(server.URL)
	app.Auth = AppAuth{ID: "sso", Scheme: "bearer", Provision: "identity"}
	s, _ := newSource(t, &fakeCatalog{apps: []App{app}, token: "tok-1"})
	caller := person("alice1", "a", map[string]string{"notes": auth.AppRead})
	r, err := run(t, s, caller, "notes__search", `{}`)
	if err != nil || !r.IsError || strings.Contains(textOf(r), "Keys and access") || !strings.Contains(textOf(r), "YouEye sign-in") {
		t.Fatalf("%v %v", textOf(r), err)
	}
}
