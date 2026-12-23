package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

func bridge(t *testing.T) (UIClient, *[]*http.Request) {
	t.Helper()
	var seen []*http.Request
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Clone(context.Background()))
		switch r.URL.Path {
		case "/api/agent-bridge/apps":
			_, _ = w.Write([]byte(`{"apps":[{"id":"immich","name":"Immich","url":"https://photos.home.example","status":"running"}]}`))
		case "/api/agent-bridge/timeline":
			_, _ = w.Write([]byte(`{"collecting":true,"pinSet":true,"history":12,"future":2,"imported":0}`))
		case "/api/agent-bridge/notifications":
			_, _ = w.Write([]byte(`{"notifications":[{"id":"n1","type":"info","title":"Backup done","read":false}],"unread":3}`))
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	t.Cleanup(server.Close)
	return UIClient{Base: server.URL, Token: func() (string, error) { return "ui-key", nil }}, &seen
}

func source(ui Dashboard) Source {
	return New(Backends{UI: ui, Host: func(context.Context) (string, error) { return "home.example", nil }})
}

func run(t *testing.T, s Source, caller *auth.Caller, name, args string) *mcp.Result {
	t.Helper()
	tools, _ := s.Tools(context.Background(), nil)
	for _, tool := range tools {
		if tool.Name == name {
			result, err := tool.Handler(context.Background(), &mcp.Call{Caller: caller}, json.RawMessage(args))
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			return result
		}
	}
	t.Fatalf("no tool %s", name)
	return nil
}

func TestEveryToolReadsOnlyAndNeedsItsScope(t *testing.T) {
	tools, _ := source(nil).Tools(context.Background(), nil)
	scopes := map[string]string{}
	for _, tool := range tools {
		if tool.Annotations.ReadOnly == nil || !*tool.Annotations.ReadOnly || *tool.Annotations.Destructive {
			t.Fatalf("%s is not read-only", tool.Name)
		}
		scopes[tool.Name] = tool.Scope
	}
	if scopes["whoami"] != "" || scopes["list_my_apps"] != auth.ScopeAppsRead || scopes["list_my_notifications"] != auth.ScopeNotificationsRead ||
		scopes["list_my_timeline"] != auth.ScopeTimelineRead {
		t.Fatalf("scopes %v", scopes)
	}
}

func TestAppsAndNotificationsAsThePerson(t *testing.T) {
	ui, seen := bridge(t)
	caller := &auth.Caller{Subject: "11111111-2222-3333-4444-555555555555", Scopes: []string{auth.ScopeAppsRead, auth.ScopeNotificationsRead}}
	s := source(ui)
	result := run(t, s, caller, "list_my_apps", `{}`)
	if !strings.Contains(result.Content[0].Text, "photos.home.example") {
		t.Fatalf("apps %+v", result)
	}
	r := (*seen)[0]
	if r.Header.Get("X-Agent-Bridge-Token") != "ui-key" || r.Header.Get("X-YouEye-Identity") != caller.Subject || r.Header.Get("X-YouEye-Public-Host") != "home.example" {
		t.Fatalf("headers %v", r.Header)
	}
	result = run(t, s, caller, "list_my_notifications", `{"limit":5,"unread_only":true}`)
	if result.IsError || !strings.Contains(result.Content[0].Text, `"unread":3`) {
		t.Fatalf("notifications %+v", result)
	}
	if q := (*seen)[1].URL.Query(); q.Get("limit") != "5" || q.Get("unread") != "1" {
		t.Fatalf("query %v", q)
	}
	run(t, s, caller, "list_my_notifications", `{}`)
	if q := (*seen)[2].URL.Query(); q.Get("limit") != "20" || q.Has("unread") {
		t.Fatalf("default query %v", q)
	}
	for _, args := range []string{`{"limit":0}`, `{"limit":51}`, `{"since":"x"}`, `{"limit":"5"}`} {
		if result := run(t, s, caller, "list_my_notifications", args); !result.IsError {
			t.Fatalf("%s accepted", args)
		}
	}
	if len(*seen) != 3 {
		t.Fatalf("a refused argument reached the dashboard: %d", len(*seen))
	}
}

func TestDashboardFailureIsAnError(t *testing.T) {
	ui, _ := bridge(t)
	ui.Base += "/nowhere"
	if _, err := ui.Apps(context.Background(), &auth.Caller{Subject: "s"}, ""); err == nil {
		t.Fatal("a failing dashboard is no error")
	}
	if _, err := (UIClient{}).Apps(context.Background(), &auth.Caller{}, ""); err == nil {
		t.Fatal("no address is no error")
	}
}

func TestWhoamiShowsOnlyUsableScopes(t *testing.T) {
	caller := &auth.Caller{Username: "ann", Kind: auth.KindKey, ClientName: "script", Scopes: []string{auth.ScopeAppsRead, auth.ScopeBoxManage}}
	result := run(t, source(nil), caller, "whoami", `{}`)
	text := result.Content[0].Text
	if !strings.Contains(text, `"apps:read"`) || strings.Contains(text, "box:manage") || !strings.Contains(text, `"connectedAs":"script"`) {
		t.Fatalf("whoami %s", text)
	}
}

// keys stands in for YouEye ID's agents.timeline and agents.timelineForget.
type keys struct {
	access    *auth.TimelineAccess
	err       error
	asked     []string
	forgotten []string
}

func (k *keys) Timeline(_ context.Context, credential, resource string) (*auth.TimelineAccess, error) {
	k.asked = append(k.asked, credential+" "+resource)
	return k.access, k.err
}

func (k *keys) ForgetTimeline(_ context.Context, credential, _ string, wrapped string) error {
	k.forgotten = append(k.forgotten, wrapped)
	return nil
}

const person = "11111111-2222-3333-4444-555555555555"

func given(mode string) *auth.TimelineAccess {
	return &auth.TimelineAccess{Access: auth.TimelineEntries, Identity: person, Mode: mode,
		TimelineKey: auth.TimelineKey{KeyID: "kid", PrivateKey: "private-half", Wrapped: "wrapped-key"}}
}

// timelineBridge is the dashboard: counts, and entries for the wrapped key "wrapped-key" only ("old-key": a PIN
// changed since).
func timelineBridge(t *testing.T) (UIClient, *[]map[string]any) {
	t.Helper()
	var bodies []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Agent-Bridge-Token") != "ui-key" || r.Header.Get("X-YouEye-Identity") != person {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/api/agent-bridge/timeline" {
			_, _ = w.Write([]byte(`{"collecting":true,"pinSet":true,"history":12,"future":2,"imported":0}`))
			return
		}
		var body map[string]any
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&body) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		bodies = append(bodies, body)
		if body["access"].(map[string]any)["wrapped"] != "wrapped-key" {
			w.WriteHeader(http.StatusConflict)
			return
		}
		switch r.URL.Path {
		case "/api/agent-bridge/timeline/entries":
			_, _ = w.Write([]byte(`{"entries":[` +
				`{"id":"aaaaaaaa-0000-4000-8000-000000000001","part":"history","added":"2026-12-01T10:00:00.000Z","app":"cinema","type":"movie-viewed","title":"Watched a film","data":{"rating":5}},` +
				`{"id":"aaaaaaaa-0000-4000-8000-000000000002","part":"future","added":"2026-12-02T10:00:00.000Z","title":"Plan"}],"total":14}`))
		case "/api/agent-bridge/timeline/entry":
			if body["id"] != "aaaaaaaa-0000-4000-8000-000000000001" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_, _ = w.Write([]byte(`{"entry":{"id":"aaaaaaaa-0000-4000-8000-000000000001","part":"history","added":"2026-12-01T10:00:00.000Z","title":"Watched a film"}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	return UIClient{Base: server.URL, Token: func() (string, error) { return "ui-key", nil }}, &bodies
}

// serve runs one tools/call through an mcp.Server, as youeye-api does: the answer's text and the call's activity line.
func serve(t *testing.T, s Source, caller *auth.Caller, name, args string) (string, bool, mcp.Activity) {
	t.Helper()
	server := &mcp.Server{Name: "t", Version: "1"}
	server.Add(s)
	var lines []mcp.Activity
	call := &mcp.Call{Caller: caller, Audit: func(_ context.Context, a mcp.Activity) { lines = append(lines, a) }}
	response := server.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"`+name+`","arguments":`+args+`}}`))
	raw, _ := json.Marshal(response)
	var out struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	if json.Unmarshal(raw, &out) != nil || len(out.Result.Content) == 0 || len(lines) != 1 {
		t.Fatalf("%s: %s %+v", name, raw, lines)
	}
	return out.Result.Content[0].Text, out.Result.IsError, lines[0]
}

func timelineSource(ui Dashboard, k *keys) Source {
	return New(Backends{UI: ui, Identity: k, Host: func(context.Context) (string, error) { return "home.example", nil },
		Resource: func(context.Context) (string, error) { return "https://home.example/mcp", nil }})
}

func timelineCaller() *auth.Caller {
	return &auth.Caller{Subject: person, Kind: auth.KindAgent, Credential: "agent-token", Scopes: []string{auth.ScopeTimelineRead}}
}

func TestTimelineGivesItsSizeWhenEntriesAreNotAllowed(t *testing.T) {
	ui, bodies := timelineBridge(t)
	for _, reason := range []string{auth.TimelineNotGiven, auth.TimelineReconnect} {
		k := &keys{access: &auth.TimelineAccess{Access: auth.TimelineCounts, Reason: reason}}
		text, isError, line := serve(t, timelineSource(ui, k), timelineCaller(), "list_my_timeline", `{}`)
		var out struct {
			Collecting bool           `json:"collecting"`
			Counts     map[string]int `json:"counts"`
			Contents   string         `json:"contents"`
			Hint       string         `json:"hint"`
		}
		if isError || json.Unmarshal([]byte(text), &out) != nil {
			t.Fatalf("timeline %s", text)
		}
		if !out.Collecting || out.Counts["history"] != 12 || out.Counts["future"] != 2 || !strings.HasPrefix(out.Contents, "locked") ||
			!strings.Contains(out.Hint, "Settings → Keys and access") || strings.Contains(out.Hint, "another sign-in") != (reason == auth.TimelineReconnect) {
			t.Fatalf("%s: timeline %+v", reason, out)
		}
		if len(line.Entries) != 0 || line.Outcome != mcp.OutcomeOK {
			t.Fatalf("a counts-only read names entries: %+v", line)
		}
		if k.asked[0] != "agent-token https://home.example/mcp" {
			t.Fatalf("asked YouEye ID %v", k.asked)
		}
	}
	if len(*bodies) != 0 {
		t.Fatalf("entries were read without access: %v", *bodies)
	}
	// get_timeline_entry without access is refused, with the same hint.
	k := &keys{access: &auth.TimelineAccess{Access: auth.TimelineCounts, Reason: auth.TimelineNotGiven}}
	text, isError, line := serve(t, timelineSource(ui, k), timelineCaller(), "get_timeline_entry", `{"id":"aaaaaaaa-0000-4000-8000-000000000001"}`)
	if !isError || !strings.Contains(text, "Settings → Keys and access") || line.Outcome != mcp.OutcomeRefused {
		t.Fatalf("entry without access: %s %+v", text, line)
	}
}

func TestTimelineHintsSendAPersonalKeyToPersonalKeys(t *testing.T) {
	ui, _ := timelineBridge(t)
	key := timelineCaller()
	key.Kind = auth.KindKey
	hint := func(caller *auth.Caller, reason, tool, args string) string {
		k := &keys{access: &auth.TimelineAccess{Access: auth.TimelineCounts, Reason: reason}}
		text, _, _ := serve(t, timelineSource(ui, k), caller, tool, args)
		return text
	}
	for _, tool := range [][2]string{{"list_my_timeline", `{}`}, {"get_timeline_entry", `{"id":"aaaaaaaa-0000-4000-8000-000000000001"}`}} {
		if text := hint(key, auth.TimelineNotGiven, tool[0], tool[1]); !strings.Contains(text, "not let this key read") || !strings.Contains(text, "Personal keys → this key → Timeline entries") || strings.Contains(text, "AI agents") {
			t.Fatalf("%s, a key: %s", tool[0], text)
		}
		if text := hint(timelineCaller(), auth.TimelineNotGiven, tool[0], tool[1]); !strings.Contains(text, "AI agents → this agent → Timeline entries") || strings.Contains(text, "Personal keys") {
			t.Fatalf("%s, an agent: %s", tool[0], text)
		}
	}
	// A key made before keys could read entries: the way out is a new key, not another sign-in.
	if text := hint(key, auth.TimelineReconnect, "list_my_timeline", `{}`); !strings.Contains(text, "make a new key") || strings.Contains(text, "another sign-in") {
		t.Fatalf("an old key: %s", text)
	}
}

func TestTimelineEntriesWithTheKeyAndEveryReadInTheActivity(t *testing.T) {
	ui, bodies := timelineBridge(t)
	k := &keys{access: given("always")}
	text, isError, line := serve(t, timelineSource(ui, k), timelineCaller(), "list_my_timeline",
		`{"part":"history","from":"2026-11-01","to":"2026-12-31T23:59:59+02:00","sort":"oldest","limit":5,"offset":10,"app":"cinema"}`)
	var out struct {
		Entries []TimelineEntry `json:"entries"`
		Total   int             `json:"total"`
		Access  map[string]any  `json:"access"`
	}
	if isError || json.Unmarshal([]byte(text), &out) != nil || len(out.Entries) != 2 || out.Total != 14 || out.Access["mode"] != "always" {
		t.Fatalf("entries %s", text)
	}
	if out.Entries[0].Title != "Watched a film" || string(out.Entries[0].Data) != `{"rating":5}` {
		t.Fatalf("entry %+v", out.Entries[0])
	}
	body := (*bodies)[0]
	access := body["access"].(map[string]any)
	filters := body["filters"].(map[string]any)
	if access["privateKey"] != "private-half" || access["keyId"] != "kid" || filters["part"] != "history" || filters["sort"] != "asc" ||
		filters["limit"] != float64(5) || filters["offset"] != float64(10) || filters["app"] != "cinema" || filters["from"] != "2026-11-01T00:00:00Z" || filters["to"] != "2026-12-31T21:59:59Z" {
		t.Fatalf("asked the dashboard %v", body)
	}
	if line.Outcome != mcp.OutcomeOK || line.Action != "read" || line.Detail != "read 2 timeline entries" || len(line.Entries) != 2 ||
		line.Entries[0] != (mcp.ActivityEntry{ID: "aaaaaaaa-0000-4000-8000-000000000001", Part: "history", Added: "2026-12-01T10:00:00.000Z"}) {
		t.Fatalf("activity %+v", line)
	}

	text, isError, line = serve(t, timelineSource(ui, k), timelineCaller(), "get_timeline_entry", `{"id":"aaaaaaaa-0000-4000-8000-000000000001"}`)
	if isError || !strings.Contains(text, "Watched a film") || line.Detail != "read 1 timeline entry" || len(line.Entries) != 1 {
		t.Fatalf("one entry %s %+v", text, line)
	}
	text, isError, line = serve(t, timelineSource(ui, k), timelineCaller(), "get_timeline_entry", `{"id":"aaaaaaaa-0000-4000-8000-000000000009"}`)
	if !isError || !strings.Contains(text, "No timeline entry") || len(line.Entries) != 0 {
		t.Fatalf("no such entry %s %+v", text, line)
	}
}

func TestOneTimeAndExpiringAccessSayWhatIsLeft(t *testing.T) {
	ui, _ := timelineBridge(t)
	until := time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)
	expiring := given("expires")
	expiring.ExpiresAt = &until
	text, _, _ := serve(t, timelineSource(ui, &keys{access: expiring}), timelineCaller(), "list_my_timeline", `{}`)
	if !strings.Contains(text, `"until":"2026-12-22T09:00:00Z"`) {
		t.Fatalf("expires %s", text)
	}
	text, _, line := serve(t, timelineSource(ui, &keys{access: given("once")}), timelineCaller(), "list_my_timeline", `{}`)
	if !strings.Contains(text, "one-time read") || !strings.Contains(line.Detail, "one-time read") {
		t.Fatalf("once %s %+v", text, line)
	}
}

func TestANewPINForgetsTheKeyAndGivesTheCounts(t *testing.T) {
	ui, _ := timelineBridge(t)
	old := given("always")
	old.Wrapped = "old-key"
	k := &keys{access: old}
	text, isError, line := serve(t, timelineSource(ui, k), timelineCaller(), "list_my_timeline", `{}`)
	if isError || !strings.Contains(text, `"counts"`) || !strings.Contains(text, "changed their timeline PIN") || len(line.Entries) != 0 {
		t.Fatalf("stale key %s %+v", text, line)
	}
	if len(k.forgotten) != 1 || k.forgotten[0] != "old-key" {
		t.Fatalf("forgot %v", k.forgotten)
	}
	text, isError, _ = serve(t, timelineSource(ui, k), timelineCaller(), "get_timeline_entry", `{"id":"aaaaaaaa-0000-4000-8000-000000000001"}`)
	if !isError || !strings.Contains(text, "Settings → Keys and access") || len(k.forgotten) != 2 {
		t.Fatalf("stale key, one entry: %s %v", text, k.forgotten)
	}
}

func TestTimelineKeyForAnotherPersonIsNotUsed(t *testing.T) {
	ui, bodies := timelineBridge(t)
	other := given("always")
	other.Identity = "99999999-2222-3333-4444-555555555555"
	text, _, _ := serve(t, timelineSource(ui, &keys{access: other}), timelineCaller(), "list_my_timeline", `{}`)
	if !strings.Contains(text, `"counts"`) || len(*bodies) != 0 {
		t.Fatalf("another person's key was used: %s", text)
	}
}

func TestTimelineArgumentsAreCheckedBeforeAnyRead(t *testing.T) {
	ui, bodies := timelineBridge(t)
	k := &keys{access: given("once")}
	for _, args := range []string{`{"part":"all"}`, `{"limit":0}`, `{"limit":51}`, `{"offset":-1}`, `{"from":"yesterday"}`,
		`{"sort":"random"}`, `{"page":2}`, `{"to":"2026-12-01T10:00"}`, `{"from":"2026-12-01T10:00:00"}`, `{"app":"` + strings.Repeat("a", 101) + `"}`} {
		if _, isError, _ := serve(t, timelineSource(ui, k), timelineCaller(), "list_my_timeline", args); !isError {
			t.Fatalf("%s accepted", args)
		}
	}
	for _, args := range []string{`{}`, `{"id":"1"}`, `{"id":"aaaaaaaa-0000-4000-8000-000000000001","x":1}`} {
		if _, isError, _ := serve(t, timelineSource(ui, k), timelineCaller(), "get_timeline_entry", args); !isError {
			t.Fatalf("entry %s accepted", args)
		}
	}
	// A refused argument never takes the one-time read.
	if len(k.asked) != 0 || len(*bodies) != 0 {
		t.Fatalf("a refused argument reached YouEye ID or the dashboard: %v %v", k.asked, *bodies)
	}
}

func TestDashboardTimelineFailureIsAnError(t *testing.T) {
	ui, _ := timelineBridge(t)
	ui.Base += "/nowhere"
	if _, _, err := ui.TimelineEntries(context.Background(), &auth.Caller{Subject: person}, auth.TimelineKey{Wrapped: "wrapped-key"}, TimelineFilter{}); err == nil {
		t.Fatal("a dashboard without the route is no error")
	}
}

func TestTimelineDatesAreWholeDaysInUTC(t *testing.T) {
	for _, c := range []struct {
		value string
		end   bool
		want  string
	}{
		{"", false, ""},
		{"2026-03-01", false, "2026-03-01T00:00:00Z"},
		{"2026-03-01", true, "2026-03-01T23:59:59.999Z"},
		{"2026-03-01T18:00:00Z", true, "2026-03-01T18:00:00Z"},
		{"2026-03-01T18:00:00.5+01:00", false, "2026-03-01T17:00:00.5Z"},
	} {
		if got, ok := timelineBound(c.value, c.end); !ok || got != c.want {
			t.Fatalf("%q end=%v: %q %v", c.value, c.end, got, ok)
		}
	}
	for _, bad := range []string{"2026-03-01T18:00:00", "2026-13-01", "yesterday", "2026-03-01 18:00:00Z"} {
		if _, ok := timelineBound(bad, false); ok {
			t.Fatalf("%q accepted", bad)
		}
	}
}

func TestAOneTimeReadThatFindsNothingSaysItIsUsedUp(t *testing.T) {
	ui, _ := timelineBridge(t)
	// No entry with that id: refused, and the activity says the one-time read went.
	text, isError, line := serve(t, timelineSource(ui, &keys{access: given("once")}), timelineCaller(), "get_timeline_entry",
		`{"id":"aaaaaaaa-0000-4000-8000-000000000009"}`)
	if !isError || !strings.Contains(text, "one-time read") || !strings.Contains(line.Detail, "one-time read was used up") {
		t.Fatalf("no such entry, once: %s %+v", text, line)
	}
	// A new PIN since: the counts, and the same line.
	stale := given("once")
	stale.Wrapped = "old-key"
	_, _, line = serve(t, timelineSource(ui, &keys{access: stale}), timelineCaller(), "list_my_timeline", `{}`)
	if !strings.Contains(line.Detail, "one-time read was used up") {
		t.Fatalf("stale, once: %+v", line)
	}
	_, _, line = serve(t, timelineSource(ui, &keys{access: stale}), timelineCaller(), "get_timeline_entry", `{"id":"aaaaaaaa-0000-4000-8000-000000000001"}`)
	if !strings.Contains(line.Detail, "one-time read was used up") {
		t.Fatalf("stale entry, once: %+v", line)
	}
	// The dashboard failing: an error, and the line.
	ui.Base += "/nowhere"
	_, isError, line = serve(t, timelineSource(ui, &keys{access: given("once")}), timelineCaller(), "list_my_timeline", `{}`)
	if !isError || line.Outcome != mcp.OutcomeError || !strings.Contains(line.Detail, "one-time read was used up") {
		t.Fatalf("dashboard down, once: %+v", line)
	}
	// Another mode says nothing of it.
	_, _, line = serve(t, timelineSource(ui, &keys{access: given("always")}), timelineCaller(), "list_my_timeline", `{}`)
	if strings.Contains(line.Detail, "one-time") {
		t.Fatalf("dashboard down, always: %+v", line)
	}
}

func TestDashboardRefusingTheFiltersIsAnError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"sort is asc or desc"}`))
	}))
	t.Cleanup(server.Close)
	ui := UIClient{Base: server.URL, Token: func() (string, error) { return "ui-key", nil }}
	if _, _, err := ui.TimelineEntries(context.Background(), &auth.Caller{Subject: person}, auth.TimelineKey{}, TimelineFilter{}); err == nil {
		t.Fatal("a refused read is no error")
	}
}

// A list of entries may wait for the dashboard to open thousands it has not read yet; the one-time read is used up when
// it is asked, so giving up early would waste it. Everything else keeps the short limit.
func TestTimelineEntriesMayTakeLonger(t *testing.T) {
	if got := uiTimeout("timeline/entries"); got != 60*time.Second {
		t.Fatalf("timeline/entries: %s", got)
	}
	for _, path := range []string{"timeline", "timeline/entry", "apps", "notifications"} {
		if got := uiTimeout(path); got != 10*time.Second {
			t.Fatalf("%s: %s", path, got)
		}
	}
}
