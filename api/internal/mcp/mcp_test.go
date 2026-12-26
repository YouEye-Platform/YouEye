package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/youeye-platform/YouEye/api/internal/auth"
)

func testServer(audit *[]Activity) (*Server, *Call) {
	s := &Server{Name: "youeye-api", Version: "test"}
	s.Add(Static{
		{Name: "whoami", Description: "who", Annotations: ReadOnly(), Handler: func(ctx context.Context, call *Call, args json.RawMessage) (*Result, error) {
			return JSON(map[string]string{"subject": call.Caller.Subject})
		}},
		{Name: "list_apps", Description: "apps", Scope: auth.ScopeAppsRead, Handler: func(context.Context, *Call, json.RawMessage) (*Result, error) {
			return Text("apps"), nil
		}},
		{Name: "manage", Description: "admin", Scope: auth.ScopeBoxManage, Handler: func(context.Context, *Call, json.RawMessage) (*Result, error) {
			return Text("managed"), nil
		}},
		{Name: "broken", Description: "fails", Handler: func(context.Context, *Call, json.RawMessage) (*Result, error) {
			return nil, errors.New("database at 10.0.0.1 refused")
		}},
		{Name: "echo", Description: "echo", Handler: func(_ context.Context, _ *Call, args json.RawMessage) (*Result, error) {
			return Text(string(args)), nil
		}},
	})
	call := &Call{
		Caller: &auth.Caller{Subject: "u1", Kind: auth.KindAgent, Address: "192.168.1.20", Scopes: []string{auth.ScopeAppsRead, auth.ScopeBoxManage}},
		Audit:  func(_ context.Context, a Activity) { *audit = append(*audit, a) },
	}
	return s, call
}

func decode(t *testing.T, r *Response) map[string]any {
	t.Helper()
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestInitializeNegotiates(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	for asked, want := range map[string]string{"2025-03-26": "2025-03-26", "2025-06-18": "2025-06-18", "2099-01-01": Versions[0], "": Versions[0]} {
		r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"`+asked+`","capabilities":{},"clientInfo":{"name":"x","version":"1"}}}`)))
		result := r["result"].(map[string]any)
		if result["protocolVersion"] != want {
			t.Fatalf("asked %q, got %v", asked, result["protocolVersion"])
		}
		if _, ok := result["capabilities"].(map[string]any)["tools"]; !ok {
			t.Fatal("no tools capability")
		}
	}
}

func TestInitializeIntroducesTheServerToTheCaller(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	initialize := func() map[string]any {
		return decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)))["result"].(map[string]any)
	}
	if _, told := initialize()["instructions"]; told {
		t.Fatal("instructions without any")
	}
	s.Instructions = func(_ context.Context, call *Call) string { return "for " + call.Caller.Subject }
	if got := initialize()["instructions"]; got != "for u1" {
		t.Fatalf("instructions %v", got)
	}
	s.Instructions = func(context.Context, *Call) string { return "" }
	if _, told := initialize()["instructions"]; told {
		t.Fatal("empty instructions sent")
	}
}

func TestLine(t *testing.T) {
	for in, want := range map[string]string{"  a \n\t b ": "a b", "a\u202eb\u200b": "ab", "abcdefghij": "abcdefghij", "abcdefghijk": "abcdefghi…", "\xff x": "x", "": ""} {
		if got := Line(in, 10); got != want {
			t.Fatalf("%q: %q, want %q", in, got, want)
		}
	}
}

func TestNotificationsAndResponsesGetNoAnswer(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	for _, msg := range []string{`{"jsonrpc":"2.0","method":"notifications/initialized"}`, `{"jsonrpc":"2.0","id":4,"result":{}}`} {
		if r := s.Handle(context.Background(), call, []byte(msg)); r != nil {
			t.Fatalf("%s answered %+v", msg, r)
		}
	}
}

func TestListDropsToolsOutsideTheGrant(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	names := func() []string {
		r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":"a","method":"tools/list"}`)))
		var out []string
		for _, tool := range r["result"].(map[string]any)["tools"].([]any) {
			out = append(out, tool.(map[string]any)["name"].(string))
		}
		return out
	}
	// Not an admin: box:manage on the grant is not enough.
	if got := strings.Join(names(), ","); got != "broken,echo,list_apps,whoami" {
		t.Fatalf("non-admin sees %s", got)
	}
	call.Caller.Admin = true
	if got := strings.Join(names(), ","); got != "broken,echo,list_apps,manage,whoami" {
		t.Fatalf("admin sees %s", got)
	}
	call.Caller.Scopes = nil
	if got := strings.Join(names(), ","); got != "broken,echo,whoami" {
		t.Fatalf("no scopes sees %s", got)
	}
}

func TestListDescribesAnnotationsAndSchema(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)))
	for _, raw := range r["result"].(map[string]any)["tools"].([]any) {
		tool := raw.(map[string]any)
		if tool["inputSchema"].(map[string]any)["type"] != "object" {
			t.Fatalf("%v has no object schema", tool["name"])
		}
		if tool["name"] == "whoami" {
			a := tool["annotations"].(map[string]any)
			if a["readOnlyHint"] != true || a["destructiveHint"] != false || a["openWorldHint"] != false {
				t.Fatalf("annotations %v", a)
			}
		}
	}
}

func TestCallRefusesAToolOutsideTheGrant(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"manage","arguments":{}}}`)))
	if r["error"] == nil {
		t.Fatalf("non-admin called manage: %v", r)
	}
	if len(audit) != 1 || audit[0].Outcome != OutcomeRefused || audit[0].Tool != "manage" {
		t.Fatalf("audit %+v", audit)
	}
}

func TestCallHidesInternalErrors(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"broken"}}`)))
	result := r["result"].(map[string]any)
	if result["isError"] != true {
		t.Fatalf("not an error: %v", result)
	}
	raw, _ := json.Marshal(result)
	if strings.Contains(string(raw), "10.0.0.1") {
		t.Fatalf("internal error leaked: %s", raw)
	}
	if len(audit) != 1 || audit[0].Outcome != OutcomeError {
		t.Fatalf("audit %+v", audit)
	}
}

func TestCallStructuredAndArguments(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"whoami"}}`)))
	result := r["result"].(map[string]any)
	if result["structuredContent"].(map[string]any)["subject"] != "u1" {
		t.Fatalf("result %v", result)
	}
	r = decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":null}}`)))
	if text := r["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"]; text != "{}" {
		t.Fatalf("null arguments became %v", text)
	}
	r = decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":[1]}}`)))
	if r["error"].(map[string]any)["code"].(float64) != CodeInvalidParams {
		t.Fatalf("array arguments: %v", r)
	}
	// A refused call writes its line too.
	if last := audit[len(audit)-1]; last.Tool != "echo" || last.Outcome != OutcomeRefused {
		t.Fatalf("no line for bad arguments: %+v", audit)
	}
	s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{}}`))
	if last := audit[len(audit)-1]; last.Tool != "tools/call" || last.Outcome != OutcomeRefused {
		t.Fatalf("no line for a call without a name: %+v", audit)
	}
}

func TestMalformedMessages(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	cases := map[string]float64{
		`not json`: CodeParse,
		`[{"jsonrpc":"2.0","id":1,"method":"ping"}]`:                 CodeInvalidRequest,
		`{"jsonrpc":"1.0","id":1,"method":"ping"}`:                   CodeInvalidRequest,
		`{"jsonrpc":"2.0","id":null,"method":"ping"}`:                CodeInvalidRequest,
		`{"jsonrpc":"2.0","id":{},"method":"ping"}`:                  CodeInvalidRequest,
		`{"jsonrpc":"2.0","id":1,"method":"nope"}`:                   CodeMethodNotFound,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}`: CodeInvalidParams,
		`{"jsonrpc":"2.0"}`:                                          CodeInvalidRequest,
	}
	for msg, code := range cases {
		r := s.Handle(context.Background(), call, []byte(msg))
		if r == nil || r.Error == nil || float64(r.Error.Code) != code {
			t.Fatalf("%s: %+v", msg, r)
		}
	}
	if r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":7,"method":"ping"}`))); r["error"] != nil {
		t.Fatalf("ping: %v", r)
	}
}

func TestActivityCarriesTheApp(t *testing.T) {
	var audit []Activity
	s := &Server{Name: "youeye-api", Version: "test"}
	s.Add(Static{
		{Name: "immich__search", App: "immich", Access: auth.AppRead, Handler: func(context.Context, *Call, json.RawMessage) (*Result, error) {
			return Text("ok"), nil
		}},
		{Name: "immich__make_album", App: "immich", Access: auth.AppChange, Handler: func(context.Context, *Call, json.RawMessage) (*Result, error) {
			r := Errorf("Immich answered 500: boom")
			r.Detail = "Immich answered 500"
			return r, nil
		}},
		{Name: "immich__image", App: "immich", Access: auth.AppRead, Handler: func(context.Context, *Call, json.RawMessage) (*Result, error) {
			return &Result{Content: []Content{{Type: "text", Text: "a"}, {Type: "image", Raw: json.RawMessage(`{"type":"image","data":"aGk=","mimeType":"image/png"}`)}}}, nil
		}},
	})
	call := &Call{Caller: &auth.Caller{Subject: "u1"}, Audit: func(_ context.Context, a Activity) { audit = append(audit, a) }}
	s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"immich__search"}}`))
	r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"immich__make_album"}}`)))
	if text := r["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"]; text != "Immich answered 500: boom" {
		t.Fatalf("result %v", r)
	}
	want := []Activity{
		{Tool: "immich__search", App: "immich", Action: "read", Outcome: OutcomeOK},
		{Tool: "immich__make_album", App: "immich", Action: "change", Outcome: OutcomeError, Detail: "Immich answered 500"},
	}
	if !reflect.DeepEqual(audit, want) {
		t.Fatalf("audit %+v", audit)
	}
	r = decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"immich__image"}}`)))
	content := r["result"].(map[string]any)["content"].([]any)
	if content[0].(map[string]any)["text"] != "a" || content[1].(map[string]any)["mimeType"] != "image/png" {
		t.Fatalf("content %v", content)
	}
}

type wantSource struct{ seen []string }

func (w *wantSource) Tools(_ context.Context, call *Call) ([]Tool, error) {
	w.seen = append(w.seen, call.Want)
	return []Tool{{Name: "app__find", Description: "find", Handler: func(context.Context, *Call, json.RawMessage) (*Result, error) {
		return Text("found"), nil
	}}}, nil
}

func TestACallTellsTheSourcesWhichToolItWants(t *testing.T) {
	var audit []Activity
	s, call := testServer(&audit)
	source := &wantSource{}
	s.Add(source)
	decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)))
	r := decode(t, s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"app__find","arguments":{}}}`)))
	if raw, _ := json.Marshal(r); !strings.Contains(string(raw), "found") {
		t.Fatalf("call answered %s", raw)
	}
	if len(source.seen) != 2 || source.seen[0] != "" || source.seen[1] != "app__find" {
		t.Fatalf("sources saw %q, want [\"\" \"app__find\"]", source.seen)
	}
	if call.Want != "" {
		t.Fatalf("the caller's own call was changed: %q", call.Want)
	}
}

func TestAToolsNoteAndRefusalReachItsActivityLine(t *testing.T) {
	var audit []Activity
	s := &Server{Name: "youeye-api", Version: "test"}
	s.Add(Static{
		{Name: "update", Handler: func(_ context.Context, call *Call, _ json.RawMessage) (*Result, error) {
			call.Note("jellyfin", "update", "queued the update of Jellyfin")
			return Text("queued"), nil
		}},
		{Name: "refused", Handler: func(_ context.Context, call *Call, _ json.RawMessage) (*Result, error) {
			call.Note("", "", "refused: "+strings.Repeat("é", 400))
			result := Errorf("not on the home network")
			result.Refused = true
			return result, nil
		}},
	})
	call := &Call{Caller: &auth.Caller{Subject: "u1"}, Audit: func(_ context.Context, a Activity) { audit = append(audit, a) }}
	s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"update"}}`))
	if len(audit) != 1 || !reflect.DeepEqual(audit[0], Activity{Tool: "update", App: "jellyfin", Action: "update", Outcome: OutcomeOK, Detail: "queued the update of Jellyfin"}) {
		t.Fatalf("one line with the note: %+v", audit)
	}
	call2 := &Call{Caller: call.Caller, Audit: call.Audit}
	s.Handle(context.Background(), call2, []byte(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"refused"}}`))
	if len(audit) != 2 || audit[1].Outcome != OutcomeRefused || len(audit[1].Detail) > 300 || !utf8.ValidString(audit[1].Detail) {
		t.Fatalf("a refused line, its detail cut on a character: %+v", audit[1])
	}
}

func TestNotedEntriesGoOnTheCallsLine(t *testing.T) {
	var audit []Activity
	s := &Server{Name: "t", Version: "1"}
	s.Add(Static{{Name: "read", InputSchema: json.RawMessage(`{"type":"object"}`), Handler: func(_ context.Context, call *Call, _ json.RawMessage) (*Result, error) {
		many := make([]ActivityEntry, MaxActivityEntries+5)
		for i := range many {
			many[i] = ActivityEntry{ID: "e", Part: "history"}
		}
		call.NoteEntries(many)
		call.Note("", "read", "read 55 timeline entries")
		return Text("ok"), nil
	}}})
	call := &Call{Caller: &auth.Caller{Subject: "u1"}, Audit: func(_ context.Context, a Activity) { audit = append(audit, a) }}
	s.Handle(context.Background(), call, []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read"}}`))
	if len(audit) != 1 || len(audit[0].Entries) != MaxActivityEntries || audit[0].Detail != "read 55 timeline entries" || audit[0].Action != "read" {
		t.Fatalf("audit %+v", audit)
	}
	raw, _ := json.Marshal(audit[0])
	if !strings.Contains(string(raw), `"entries":[{"id":"e","part":"history"}`) {
		t.Fatalf("line %s", raw)
	}
	raw, _ = json.Marshal(Activity{Tool: "x", Outcome: OutcomeOK})
	if strings.Contains(string(raw), "entries") {
		t.Fatalf("a line without entries names them: %s", raw)
	}
}
