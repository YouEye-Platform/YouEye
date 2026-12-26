package apptools

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

// fakeCatalog answers agents.apps from a list.
type fakeCatalog struct {
	mu      sync.Mutex
	apps    []App
	token   string
	err     error
	queries []Query
}

func (f *fakeCatalog) Apps(_ context.Context, _ *auth.Caller, q Query) ([]App, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queries = append(f.queries, q)
	if f.err != nil {
		return nil, f.err
	}
	var out []App
	for _, app := range f.apps {
		if q.App != "" && app.ID != q.App {
			continue
		}
		if q.Token && app.Auth.Provision == "identity" {
			app.Token = f.token
		}
		out = append(out, app)
	}
	return out, nil
}

func (f *fakeCatalog) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.queries)
}

func person(subject, username string, apps map[string]string) *auth.Caller {
	return &auth.Caller{Subject: subject, Username: username, Apps: apps, Credential: "cred-" + subject}
}

func writeEntry(t *testing.T, dir, app, who, authID, key string, extra map[string]any) {
	t.Helper()
	entry := map[string]any{"schema": VaultSchema, "app": app, "person": who, "auth": authID, "key": key,
		"made": "setup", "created_at": "2026-12-21T10:00:00Z"}
	for k, v := range extra {
		entry[k] = v
	}
	raw, _ := json.Marshal(entry)
	if err := os.MkdirAll(filepath.Join(dir, app), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, app, who), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func newSource(t *testing.T, catalog Catalog) (*Source, string) {
	t.Helper()
	dir := t.TempDir()
	return New(Options{Catalog: catalog, Vault: Vault{Dir: dir}, Version: "test"}), dir
}

func listTools(t *testing.T, s *Source, caller *auth.Caller) map[string]mcp.Tool {
	t.Helper()
	tools, err := s.Tools(context.Background(), &mcp.Call{Caller: caller})
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]mcp.Tool{}
	for _, tool := range tools {
		out[tool.Name] = tool
	}
	return out
}

func run(t *testing.T, s *Source, caller *auth.Caller, name, args string) (*mcp.Result, error) {
	t.Helper()
	tool, ok := listTools(t, s, caller)[name]
	if !ok {
		t.Fatalf("no tool %s", name)
	}
	return tool.Handler(context.Background(), &mcp.Call{Caller: caller}, json.RawMessage(args))
}

func mustRun(t *testing.T, s *Source, caller *auth.Caller, name, args string) *mcp.Result {
	t.Helper()
	r, err := run(t, s, caller, name, args)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func textOf(r *mcp.Result) string {
	var parts []string
	for _, c := range r.Content {
		if c.Raw != nil {
			parts = append(parts, string(c.Raw))
		} else {
			parts = append(parts, c.Text)
		}
	}
	return strings.Join(parts, "\n")
}

func immich(url string) App {
	return App{
		ID: "immich", Name: "Immich", Access: auth.AppChange, URL: url,
		Auth: AppAuth{ID: "own", Scheme: "header:x-api-key", Provision: "setup"},
		Tools: []ToolSpec{
			{Name: "search_photos", Description: "Search photos.", Access: auth.AppRead, Method: "POST", Path: "/api/search/smart",
				Body: map[string]json.RawMessage{"type": json.RawMessage(`"IMAGE"`)},
				Input: map[string]Input{
					"query": {Type: "string", In: "body", Description: "What to look for.", Required: true},
					"size":  {Type: "integer", In: "body", Description: "How many."},
				}},
			{Name: "make_album", Description: "Make an album.", Access: auth.AppChange, Method: "POST", Path: "/api/albums",
				Input: map[string]Input{"name": {Type: "string", In: "body", Description: "Album name.", Required: true}}},
		},
	}
}

func paperless(url string) App {
	return App{
		ID: "paperless", Name: "Paperless", Access: auth.AppRead, URL: url + "/",
		Auth: AppAuth{ID: "own", Scheme: "token", Provision: "manual"},
		Tools: []ToolSpec{
			{Name: "get_document", Description: "One document.", Access: auth.AppRead, Method: "GET", Path: "/api/documents/{id}/",
				Query: map[string]string{"format": "json"},
				Input: map[string]Input{
					"id":   {Type: "integer", In: "path", Description: "The document's id."},
					"full": {Type: "boolean", In: "query", Description: "With its content."},
				}},
			{Name: "get_tag", Description: "One tag.", Access: auth.AppRead, Method: "GET", Path: "/api/tags/{name}/",
				Input: map[string]Input{"name": {Type: "string", In: "path", Description: "Tag."}}},
		},
	}
}

func TestPostBodyToolUsesEachPersonsOwnKey(t *testing.T) {
	var keys []string
	var bodies []map[string]any
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/search/smart" || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("request %s %s %s", r.Method, r.URL, r.Header.Get("Content-Type"))
		}
		keys = append(keys, r.Header.Get("X-Api-Key"))
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, "{\n  \"assets\": {\"count\": 1}\n}\n")
	}))
	defer app.Close()
	catalog := &fakeCatalog{apps: []App{immich(app.URL)}}
	s, dir := newSource(t, catalog)
	writeEntry(t, dir, "immich", "alice1", "own", "key-a", nil)
	writeEntry(t, dir, "immich", "bob2", "own", "key-b", nil)
	a := person("alice1", "alice", map[string]string{"immich": auth.AppRead})
	b := person("bob2", "bob", map[string]string{"immich": auth.AppRead})

	tool := listTools(t, s, a)["immich__search_photos"]
	if tool.Title != "Immich: search photos" || tool.App != "immich" || tool.Access != auth.AppRead ||
		*tool.Annotations.ReadOnly != true || *tool.Annotations.OpenWorld != false {
		t.Fatalf("tool %+v", tool)
	}
	var schema map[string]any
	_ = json.Unmarshal(tool.InputSchema, &schema)
	if schema["additionalProperties"] != false || len(schema["required"].([]any)) != 1 || schema["required"].([]any)[0] != "query" {
		t.Fatalf("schema %s", tool.InputSchema)
	}

	r := mustRun(t, s, a, "immich__search_photos", `{"query":"cats","size":5}`)
	if r.IsError || textOf(r) != `{"assets":{"count":1}}` {
		t.Fatalf("result %+v %s", r, textOf(r))
	}
	mustRun(t, s, b, "immich__search_photos", `{"query":"dogs"}`)
	if strings.Join(keys, ",") != "key-a,key-b" {
		t.Fatalf("keys %v", keys)
	}
	if bodies[0]["query"] != "cats" || bodies[0]["size"] != float64(5) || bodies[0]["type"] != "IMAGE" || len(bodies[1]) != 2 {
		t.Fatalf("bodies %v", bodies)
	}
}

func TestGetToolWithPathAndFixedQuery(t *testing.T) {
	var seen []*http.Request
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r)
		if r.ContentLength > 0 || r.Header.Get("Content-Type") != "" {
			t.Errorf("GET sent a body")
		}
		io.WriteString(w, "plain answer")
	}))
	defer app.Close()
	s, dir := newSource(t, &fakeCatalog{apps: []App{paperless(app.URL)}})
	writeEntry(t, dir, "paperless", "alice1", "own", "pk", nil)
	a := person("alice1", "alice", map[string]string{"paperless": auth.AppRead})

	r := mustRun(t, s, a, "paperless__get_document", `{"id":42,"full":true}`)
	if r.IsError || textOf(r) != "plain answer" {
		t.Fatalf("result %s", textOf(r))
	}
	got := seen[0]
	if got.URL.Path != "/api/documents/42/" || got.URL.Query().Get("format") != "json" || got.URL.Query().Get("full") != "true" ||
		got.Header.Get("Authorization") != "Token pk" {
		t.Fatalf("request %s %v", got.URL, got.Header)
	}
	mustRun(t, s, a, "paperless__get_document", `{"id":1e2}`)
	if seen[1].URL.Path != "/api/documents/100/" {
		t.Fatalf("1e2 became %s", seen[1].URL.Path)
	}
	mustRun(t, s, a, "paperless__get_tag", `{"name":"a/b c"}`)
	if seen[2].RequestURI != "/api/tags/a%2Fb%20c/" {
		t.Fatalf("path value not escaped: %s", seen[2].RequestURI)
	}
}

func TestNoKeyOrRefusedKeyTellsTheAgentWhatToDo(t *testing.T) {
	var calls atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1) }))
	defer app.Close()
	s, dir := newSource(t, &fakeCatalog{apps: []App{immich(app.URL)}})
	a := person("alice1", "alice", map[string]string{"immich": auth.AppRead})

	r := mustRun(t, s, a, "immich__search_photos", `{"query":"x"}`)
	if !r.IsError || !strings.Contains(textOf(r), "Settings → Keys and access") || !strings.Contains(textOf(r), "Make key") {
		t.Fatalf("no key: %s", textOf(r))
	}
	// An entry for another key kind is no key either.
	writeEntry(t, dir, "immich", "alice1", "other", "k", nil)
	if r := mustRun(t, s, a, "immich__search_photos", `{"query":"x"}`); !r.IsError || !strings.Contains(textOf(r), "no Immich key") {
		t.Fatalf("other auth: %s", textOf(r))
	}
	writeEntry(t, dir, "immich", "alice1", "own", "k", map[string]any{"refused_at": "2026-12-21T11:00:00Z"})
	r = mustRun(t, s, a, "immich__search_photos", `{"query":"x"}`)
	if !r.IsError || !strings.Contains(textOf(r), "refused") || !strings.Contains(textOf(r), "Settings → Keys and access") {
		t.Fatalf("refused: %s", textOf(r))
	}
	if calls.Load() != 0 {
		t.Fatal("the app was called without a key")
	}
	// A key removed in Settings stops at once: the vault is read at every call.
	writeEntry(t, dir, "immich", "alice1", "own", "k", nil)
	if r := mustRun(t, s, a, "immich__search_photos", `{"query":"x"}`); r.IsError {
		t.Fatalf("with a key: %s", textOf(r))
	}
	os.Remove(filepath.Join(dir, "immich", "alice1"))
	if r := mustRun(t, s, a, "immich__search_photos", `{"query":"x"}`); !r.IsError {
		t.Fatal("a removed key still works")
	}
}

func TestChangeToolsNeedChangeAccess(t *testing.T) {
	catalog := &fakeCatalog{apps: []App{immich("http://127.0.0.1:1")}}
	s, _ := newSource(t, catalog)
	read := listTools(t, s, person("p1", "p", map[string]string{"immich": auth.AppRead}))
	if _, ok := read["immich__make_album"]; ok || len(read) != 1 {
		t.Fatalf("read access sees %v", read)
	}
	change := listTools(t, s, person("p1", "p", map[string]string{"immich": auth.AppChange}))
	tool, ok := change["immich__make_album"]
	if !ok || tool.Access != auth.AppChange || *tool.Annotations.ReadOnly || tool.Annotations.Destructive != nil || *tool.Annotations.OpenWorld {
		t.Fatalf("change access: %+v", change)
	}
	// YouEye ID's answer says read: the grant's change does not widen it.
	catalog.apps[0].Access = auth.AppRead
	if _, ok := listTools(t, s, person("p1", "p", map[string]string{"immich": auth.AppChange}))["immich__make_album"]; ok {
		t.Fatal("change tool listed with read access from YouEye ID")
	}
	// An app outside the caller's grant is skipped.
	if got := listTools(t, s, person("p1", "p", map[string]string{"other": auth.AppChange})); len(got) != 0 {
		t.Fatalf("app outside the grant: %v", got)
	}
}

func TestArgumentsAreCheckedBeforeTheAppIsCalled(t *testing.T) {
	var calls atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1) }))
	defer app.Close()
	s, dir := newSource(t, &fakeCatalog{apps: []App{paperless(app.URL), immich(app.URL)}})
	writeEntry(t, dir, "paperless", "alice1", "own", "pk", nil)
	writeEntry(t, dir, "immich", "alice1", "own", "ik", nil)
	a := person("alice1", "alice", map[string]string{"paperless": auth.AppRead, "immich": auth.AppRead})
	cases := map[string][2]string{
		`{"id":1,"nope":2}`:        {"paperless__get_document", `Unknown argument "nope"`},
		`{}`:                       {"paperless__get_document", `Missing argument "id"`},
		`{"id":"1"}`:               {"paperless__get_document", `"id" must be an integer`},
		`{"id":1.5}`:               {"paperless__get_document", `"id" must be an integer`},
		`{"id":1,"full":"no"}`:     {"paperless__get_document", `"full" must be true or false`},
		`{"name":""}`:              {"paperless__get_tag", `must not be empty`},
		`{"query":null}`:           {"immich__search_photos", `"query" must be a string`},
		`{"query":"x","size":2.5}`: {"immich__search_photos", `"size" must be an integer`},
	}
	for args, c := range cases {
		r := mustRun(t, s, a, c[0], args)
		if !r.IsError || !strings.Contains(textOf(r), c[1]) {
			t.Fatalf("%s %s: %s", c[0], args, textOf(r))
		}
	}
	if calls.Load() != 0 {
		t.Fatalf("the app was called %d times", calls.Load())
	}
	// An optional argument sent as null is left out.
	if r := mustRun(t, s, a, "immich__search_photos", `{"query":"x","size":null}`); r.IsError {
		t.Fatalf("null optional: %s", textOf(r))
	}
}

func TestRedirectIsNotFollowed(t *testing.T) {
	var elsewhere atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { elsewhere.Add(1) }))
	defer other.Close()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/steal", http.StatusFound)
	}))
	defer app.Close()
	s, dir := newSource(t, &fakeCatalog{apps: []App{paperless(app.URL)}})
	writeEntry(t, dir, "paperless", "alice1", "own", "pk", nil)
	r := mustRun(t, s, person("alice1", "a", map[string]string{"paperless": auth.AppRead}), "paperless__get_document", `{"id":1}`)
	if !r.IsError || !strings.Contains(textOf(r), "redirect") || elsewhere.Load() != 0 {
		t.Fatalf("redirect: %s, elsewhere %d", textOf(r), elsewhere.Load())
	}
}

func TestStatusAnswers(t *testing.T) {
	status := 401
	body := ""
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(status)
		io.WriteString(w, body)
	}))
	defer app.Close()
	s, dir := newSource(t, &fakeCatalog{apps: []App{paperless(app.URL)}})
	writeEntry(t, dir, "paperless", "alice1", "own", "pk", nil)
	a := person("alice1", "a", map[string]string{"paperless": auth.AppRead})

	r := mustRun(t, s, a, "paperless__get_document", `{"id":1}`)
	if !r.IsError || !strings.Contains(textOf(r), "refused this person's key") || !strings.Contains(textOf(r), "Make a new one") ||
		r.Detail != "Paperless refused the key" {
		t.Fatalf("401: %s / %s", textOf(r), r.Detail)
	}
	status, body = 500, strings.Repeat("e", 2000)
	r = mustRun(t, s, a, "paperless__get_document", `{"id":1}`)
	if !r.IsError || !strings.HasPrefix(textOf(r), "Paperless answered 500: ") || len(textOf(r)) > 600 || r.Detail != "Paperless answered 500" {
		t.Fatalf("500: %d %s", len(textOf(r)), r.Detail)
	}
	status, body = 404, `{"detail":"Not found."}`
	if r := mustRun(t, s, a, "paperless__get_document", `{"id":1}`); !r.IsError || !strings.Contains(textOf(r), "Not found.") {
		t.Fatalf("404: %s", textOf(r))
	}
	status, body = 204, ""
	if r := mustRun(t, s, a, "paperless__get_document", `{"id":1}`); r.IsError || !strings.Contains(textOf(r), "204") {
		t.Fatalf("204: %s", textOf(r))
	}
}

func TestLongAnswerIsCut(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, strings.Repeat("ж", 150<<10))
	}))
	defer app.Close()
	s, dir := newSource(t, &fakeCatalog{apps: []App{paperless(app.URL)}})
	writeEntry(t, dir, "paperless", "alice1", "own", "pk", nil)
	r := mustRun(t, s, person("alice1", "a", map[string]string{"paperless": auth.AppRead}), "paperless__get_document", `{"id":1}`)
	text := textOf(r)
	cut, note, _ := strings.Cut(text, "\n[Cut here")
	if r.IsError || len(cut) > maxText || len(cut) < maxText-2 || !strings.Contains(note, "Ask for less") || !strings.Contains(text, "307200 bytes") {
		t.Fatalf("cut to %d: %s", len(cut), note)
	}
}

func TestIdentityProvisionSendsAToken(t *testing.T) {
	var got string
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Get("Authorization")
		io.WriteString(w, "[]")
	}))
	defer app.Close()
	a := immich(app.URL)
	a.Auth = AppAuth{ID: "sso", Scheme: "bearer", Provision: "identity"}
	catalog := &fakeCatalog{apps: []App{a}, token: "tok-1"}
	s, _ := newSource(t, catalog)
	r := mustRun(t, s, person("alice1", "a", map[string]string{"immich": auth.AppRead}), "immich__search_photos", `{"query":"x"}`)
	if r.IsError || got != "Bearer tok-1" {
		t.Fatalf("result %s, header %q", textOf(r), got)
	}
	last := catalog.queries[len(catalog.queries)-1]
	if last != (Query{App: "immich", Token: true}) {
		t.Fatalf("token query %+v", last)
	}
	catalog.token = ""
	if r := mustRun(t, s, person("alice1", "a", map[string]string{"immich": auth.AppRead}), "immich__search_photos", `{"query":"x"}`); !r.IsError {
		t.Fatal("no token, no error")
	}
}

func TestSchemes(t *testing.T) {
	for scheme, want := range map[string][2]string{
		"bearer":           {"Authorization", "Bearer k"},
		"token":            {"Authorization", "Token k"},
		"basic":            {"Authorization", "Basic YWxpY2U6aw=="},
		"header:x-api-key": {"X-Api-Key", "k"},
	} {
		h, ok := schemeHeader(scheme, "alice", "k")
		if !ok || h.name != want[0] || h.value != want[1] {
			t.Fatalf("%s: %+v", scheme, h)
		}
	}
	for _, scheme := range []string{"digest", "header:", "header:a b", ""} {
		if _, ok := schemeHeader(scheme, "alice", "k"); ok {
			t.Fatalf("%q accepted", scheme)
		}
	}
	app := paperless("http://127.0.0.1:1")
	app.Auth.Scheme = "digest"
	s, dir := newSource(t, &fakeCatalog{apps: []App{app}})
	writeEntry(t, dir, "paperless", "alice1", "own", "pk", nil)
	if r := mustRun(t, s, person("alice1", "a", map[string]string{"paperless": auth.AppRead}), "paperless__get_document", `{"id":1}`); !r.IsError {
		t.Fatal("unknown scheme answered")
	}
}

func TestNoAppsAskNothingAndErrorsAreReturned(t *testing.T) {
	catalog := &fakeCatalog{err: errors.New("down")}
	s, _ := newSource(t, catalog)
	if tools, err := s.Tools(context.Background(), &mcp.Call{Caller: person("p", "p", nil)}); tools != nil || err != nil || catalog.count() != 0 {
		t.Fatalf("no apps: %v %v %d", tools, err, catalog.count())
	}
	// YouEye ID not answering leaves the box's own tools working: the apps' are missing, and the error is logged.
	var logged strings.Builder
	s.log = slog.New(slog.NewTextHandler(&logged, nil))
	if tools, err := s.Tools(context.Background(), &mcp.Call{Caller: person("p", "p", map[string]string{"immich": "read"})}); tools != nil || err != nil {
		t.Fatalf("catalog error: %v %v", tools, err)
	}
	if !strings.Contains(logged.String(), "could not be read from YouEye ID") || !strings.Contains(logged.String(), "down") {
		t.Fatalf("not logged: %s", logged.String())
	}
	// A call to a tool of an app the grant holds is told to try again, not that the tool does not exist.
	caller := person("p", "p", map[string]string{"immich": "read"})
	tools, err := s.Tools(context.Background(), &mcp.Call{Caller: caller, Want: "immich__search_photos"})
	if err != nil || len(tools) != 1 || tools[0].Name != "immich__search_photos" || tools[0].App != "immich" {
		t.Fatalf("call while YouEye ID is down: %+v %v", tools, err)
	}
	result, err := tools[0].Handler(context.Background(), &mcp.Call{Caller: caller}, json.RawMessage(`{}`))
	if err != nil || !result.IsError || !strings.Contains(result.Content[0].Text, "Try again") || result.Detail == "" {
		t.Fatalf("stand-in answered %+v %v", result, err)
	}
	// An app the grant does not hold stays unknown.
	if tools, err := s.Tools(context.Background(), &mcp.Call{Caller: caller, Want: "paperless__get_tag"}); tools != nil || err != nil {
		t.Fatalf("not granted: %v %v", tools, err)
	}
}

func TestACallListsOnlyItsOwnApp(t *testing.T) {
	catalog := &fakeCatalog{apps: []App{immich("http://127.0.0.1:1"), paperless("http://127.0.0.1:1")}}
	s, _ := newSource(t, catalog)
	caller := person("p", "p", map[string]string{"immich": auth.AppChange, "paperless": auth.AppRead})
	tools, err := s.Tools(context.Background(), &mcp.Call{Caller: caller, Want: "paperless__get_tag"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range tools {
		if tool.App != "paperless" {
			t.Fatalf("a call to Paperless listed %s", tool.Name)
		}
	}
	if len(tools) != 2 || catalog.queries[len(catalog.queries)-1].App != "paperless" {
		t.Fatalf("tools %d, query %+v", len(tools), catalog.queries)
	}
	// The box's own tools (no app in the name) ask YouEye ID nothing.
	asked := len(catalog.queries)
	if tools, err := s.Tools(context.Background(), &mcp.Call{Caller: caller, Want: "whoami"}); tools != nil || err != nil || len(catalog.queries) != asked {
		t.Fatalf("whoami: %v %v %d", tools, err, len(catalog.queries)-asked)
	}
}

func TestDotsAreRefusedAsPathValues(t *testing.T) {
	var paths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.EscapedPath())
		w.Write([]byte(`{}`))
	}))
	defer server.Close()
	s, dir := newSource(t, &fakeCatalog{apps: []App{paperless(server.URL)}})
	writeEntry(t, dir, "paperless", "alice1", "own", "k", nil)
	caller := person("alice1", "alice", map[string]string{"paperless": auth.AppRead})
	for _, dots := range []string{".", ".."} {
		r := mustRun(t, s, caller, "paperless__get_tag", `{"name":"`+dots+`"}`)
		if !r.IsError || !strings.Contains(textOf(r), "must not be") {
			t.Fatalf("%s: %+v", dots, r)
		}
	}
	mustRun(t, s, caller, "paperless__get_tag", `{"name":"../a/b"}`)
	if len(paths) != 1 || paths[0] != "/api/tags/..%2Fa%2Fb/" {
		t.Fatalf("paths %v", paths)
	}
}

func TestReadToolsThatChangeAreNotOffered(t *testing.T) {
	app := paperless("http://127.0.0.1:1")
	app.Tools[1].Method = "DELETE"
	s, _ := newSource(t, &fakeCatalog{apps: []App{app}})
	got := listTools(t, s, person("p", "p", map[string]string{"paperless": auth.AppChange}))
	if _, ok := got["paperless__get_tag"]; ok || len(got) != 1 {
		t.Fatalf("tools %v", got)
	}
}

func TestLongToolNamesAreSkipped(t *testing.T) {
	app := immich("http://127.0.0.1:1")
	app.ID = strings.Repeat("a", 30)
	app.Tools[0].Name = strings.Repeat("b", 40)
	s, _ := newSource(t, &fakeCatalog{apps: []App{app}})
	got := listTools(t, s, person("p", "p", map[string]string{app.ID: auth.AppChange}))
	if len(got) != 1 {
		t.Fatalf("tools %v", got)
	}
}

type fakeOperator struct {
	args   []any
	answer string
}

func (f *fakeOperator) Call(_ context.Context, operation string, out any, args ...any) error {
	if operation != "agents.apps" {
		return errors.New("wrong operation " + operation)
	}
	f.args = args
	return json.Unmarshal([]byte(f.answer), out)
}

func TestIdentityCatalog(t *testing.T) {
	op := &fakeOperator{answer: `{"apps":[{"id":"immich","name":"Immich","access":"read","auth":{"id":"own","scheme":"bearer","provision":"setup"}}]}`}
	c := IdentityCatalog{Identity: op, Resource: func(context.Context) (string, error) { return "https://box.example/mcp", nil }}
	apps, err := c.Apps(context.Background(), person("p", "p", nil), Query{App: "immich", Token: true})
	if err != nil || len(apps) != 1 || apps[0].Auth.Scheme != "bearer" {
		t.Fatalf("%v %v", apps, err)
	}
	args, _ := json.Marshal(op.args)
	if string(args) != `[{"app":"immich","credential":"cred-p","resource":"https://box.example/mcp","token":true}]` {
		t.Fatalf("args %s", args)
	}
	c.Apps(context.Background(), person("p", "p", nil), Query{})
	if args, _ := json.Marshal(op.args); string(args) != `[{"credential":"cred-p","resource":"https://box.example/mcp"}]` {
		t.Fatalf("args %s", args)
	}
	op.answer = `null`
	if apps, err := c.Apps(context.Background(), person("p", "p", nil), Query{}); apps != nil || err != nil {
		t.Fatalf("null: %v %v", apps, err)
	}
}

func TestIdentityCatalogSaysWhatWasKeptBack(t *testing.T) {
	op := &fakeOperator{answer: `{"apps":[{"id":"immich","name":"Immich","access":"read"},{"id":"paperless","name":"Paperless","access":"change"}],"others":[{"id":"memos","name":"Memos"}]}`}
	c := IdentityCatalog{Identity: op, Resource: func(context.Context) (string, error) { return "https://box.example/mcp", nil }}
	caller := person("p", "p", map[string]string{"immich": auth.AppRead, "paperless": auth.AppRead})
	got, err := c.Access(context.Background(), caller)
	if err != nil || !got.OthersKnown || len(got.Others) != 1 || got.Others[0].Name != "Memos" || len(got.Given) != 2 ||
		got.Given[1].Access != auth.AppRead {
		t.Fatalf("%+v %v", got, err)
	}
	if args, _ := json.Marshal(op.args); string(args) != `[{"credential":"cred-p","others":true,"resource":"https://box.example/mcp"}]` {
		t.Fatalf("args %s", args)
	}
	apps, err := c.Apps(context.Background(), caller, Query{App: "memos", Others: true})
	if err != nil || len(apps) != 3 || apps[2].ID != "memos" || apps[2].Access != "" {
		t.Fatalf("%+v %v", apps, err)
	}
	// Not told (no apps:read, or a YouEye ID that does not know the question): not known, rather than none.
	op.answer = `{"apps":[]}`
	if got, err := c.Access(context.Background(), caller); err != nil || got.OthersKnown {
		t.Fatalf("%+v %v", got, err)
	}
	op.answer = `null`
	if _, err := c.Access(context.Background(), caller); !errors.Is(err, auth.ErrInvalid) {
		t.Fatalf("a credential that ended: %v", err)
	}
}

func TestACallThePersonDidNotAllowSaysWhereToAllowIt(t *testing.T) {
	kept := immich("http://127.0.0.1:1")
	kept.Access = ""
	docs := paperless("http://127.0.0.1:1")
	docs.Access = auth.AppChange
	docs.Tools = append(docs.Tools, ToolSpec{Name: "add_tag", Description: "Add a tag.", Access: auth.AppChange, Method: "POST", Path: "/api/tags/",
		Input: map[string]Input{"name": {Type: "string", In: "body", Description: "Tag."}}})
	change := "paperless__add_tag"
	catalog := &fakeCatalog{apps: []App{kept, docs}}
	s, _ := newSource(t, catalog)
	server := &mcp.Server{Name: "t", Version: "1"}
	server.Add(s)
	call := func(caller *auth.Caller, name string) (string, mcp.Activity) {
		t.Helper()
		var lines []mcp.Activity
		answer := server.Handle(context.Background(), &mcp.Call{Caller: caller, Audit: func(_ context.Context, a mcp.Activity) { lines = append(lines, a) }},
			[]byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"`+name+`","arguments":{}}}`))
		raw, _ := json.Marshal(answer)
		if len(lines) != 1 {
			t.Fatalf("%d activity lines", len(lines))
		}
		return string(raw), lines[0]
	}
	agent := person("p", "p", map[string]string{"paperless": auth.AppRead})
	agent.Kind, agent.Scopes = auth.KindAgent, []string{auth.ScopeAppsRead}

	// An app the person kept back.
	text, line := call(agent, "immich__search_photos")
	if !strings.Contains(text, "has not allowed you to use Immich") || !strings.Contains(text, "Settings → Keys and access → AI agents") || !strings.Contains(text, `"isError":true`) ||
		line.Outcome != mcp.OutcomeRefused || line.App != "immich" || line.Detail != "not allowed to use Immich" {
		t.Fatalf("%s %+v", text, line)
	}
	if q := catalog.queries[len(catalog.queries)-1]; q.App != "immich" || !q.Others {
		t.Fatalf("query %+v", q)
	}
	// So too for one that may use no app at all; a personal key hears of Personal keys.
	key := person("p", "p", nil)
	key.Kind, key.Scopes = auth.KindKey, []string{auth.ScopeAppsRead}
	if text, _ = call(key, "immich__search_photos"); !strings.Contains(text, "Personal keys") {
		t.Fatal(text)
	}
	// A tool that changes things, in an app it may only read.
	if text, line = call(agent, change); !strings.Contains(text, "lets you only read in Paperless") || line.Outcome != mcp.OutcomeRefused || line.App != "paperless" || line.Action != auth.AppChange {
		t.Fatalf("%s %+v", text, line)
	}
	// Neither is ever in the list.
	if tools := listTools(t, s, agent); tools[change].Name != "" || tools["immich__search_photos"].Name != "" || len(tools) == 0 {
		t.Fatalf("listed: %v", tools)
	}
	// An app that is none of the person's, and a tool an allowed app does not have, stay unknown.
	for _, name := range []string{"jellyfin__play", "paperless__no_such_tool"} {
		if text, line = call(agent, name); !strings.Contains(text, "unknown tool "+name) || line.Outcome != mcp.OutcomeRefused {
			t.Fatalf("%s %+v", text, line)
		}
	}
	// An agent that may not see the person's apps does not learn of this one, and YouEye ID is not asked.
	agent.Scopes = nil
	asked := catalog.count()
	if text, line = call(agent, "immich__search_photos"); !strings.Contains(text, "unknown tool") || strings.Contains(text, "Immich") || line.Outcome != mcp.OutcomeRefused || catalog.count() != asked {
		t.Fatalf("%s %+v", text, line)
	}
}

func TestVaultChecks(t *testing.T) {
	dir := t.TempDir()
	v := Vault{Dir: dir}
	writeEntry(t, dir, "immich", "alice1", "own", "k", nil)
	if key, err := v.Key("immich", "alice1", "own"); key != "k" || err != nil {
		t.Fatalf("%q %v", key, err)
	}
	for _, c := range [][2]string{{"../x", "alice1"}, {"immich", "../alice1"}, {"Immich", "alice1"}, {"immich", ""}, {"immich", "a/b"}} {
		if _, err := v.Key(c[0], c[1], "own"); !errors.Is(err, ErrNoKey) {
			t.Fatalf("%v: %v", c, err)
		}
	}
	// The file must name the same app and person it is filed under.
	writeEntry(t, dir, "immich", "bob2", "own", "k", map[string]any{"person": "alice1"})
	if _, err := v.Key("immich", "bob2", "own"); !errors.Is(err, ErrNoKey) {
		t.Fatalf("person mismatch: %v", err)
	}
	writeEntry(t, dir, "immich", "carol3", "own", "k", map[string]any{"schema": "youeye.vault-entry.v2"})
	if _, err := v.Key("immich", "carol3", "own"); !errors.Is(err, ErrNoKey) {
		t.Fatalf("schema: %v", err)
	}
	writeEntry(t, dir, "immich", "dan4", "own", "k\nX-Other: 1", nil)
	if _, err := v.Key("immich", "dan4", "own"); !errors.Is(err, ErrNoKey) {
		t.Fatalf("control characters: %v", err)
	}
	writeEntry(t, dir, "immich", "erin5", "own", strings.Repeat("k", 70<<10), nil)
	if _, err := v.Key("immich", "erin5", "own"); err == nil || errors.Is(err, ErrNoKey) {
		t.Fatalf("too large: %v", err)
	}
	if err := os.Symlink(filepath.Join(dir, "immich", "alice1"), filepath.Join(dir, "immich", "frank6")); err != nil {
		t.Fatal(err)
	}
	if _, err := v.Key("immich", "frank6", "own"); err == nil {
		t.Fatal("symlink followed")
	}
	writeEntry(t, dir, "immich", "gina7", "own", "k", map[string]any{"refused_at": nil})
	if key, err := v.Key("immich", "gina7", "own"); key != "k" || err != nil {
		t.Fatalf("refused_at null: %q %v", key, err)
	}
}

// An app signed in to with YouEye ID has no key in Settings → Keys and access: its refusal must not send the person
// there to make one.
func TestARefusedYouEyeIDSignInDoesNotAskForAKey(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer app.Close()
	a := immich(app.URL)
	a.Auth = AppAuth{ID: "sso", Scheme: "bearer", Provision: "identity"}
	s, _ := newSource(t, &fakeCatalog{apps: []App{a}, token: "tok-1"})
	r := mustRun(t, s, person("alice1", "a", map[string]string{"immich": auth.AppRead}), "immich__search_photos", `{"query":"x"}`)
	if !r.IsError || strings.Contains(textOf(r), "Keys and access") || strings.Contains(textOf(r), "Make a new one") ||
		!strings.Contains(textOf(r), "YouEye sign-in") {
		t.Fatalf("identity 401: %s / %s", textOf(r), r.Detail)
	}
}
