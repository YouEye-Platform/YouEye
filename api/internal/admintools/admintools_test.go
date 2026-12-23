package admintools

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

const doorKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

type seen struct {
	path, auth, credential, client, body string
}

func door(t *testing.T, status int, answer string) (Source, *[]seen) {
	t.Helper()
	var calls []seen
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		calls = append(calls, seen{r.URL.Path, r.Header.Get("Authorization"), r.Header.Get(CredentialHeader), r.Header.Get(ClientHeader), string(body)})
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	t.Cleanup(server.Close)
	return New(Door{Base: server.URL, Token: func() (string, error) { return doorKey, nil }}), &calls
}

func admin() *mcp.Call {
	return &mcp.Call{Caller: &auth.Caller{Subject: "u1", Admin: true, Kind: auth.KindAgent, Scopes: []string{auth.ScopeBoxManage},
		Credential: "the-agents-token", Address: "192.168.1.20"}}
}

func tool(t *testing.T, s Source, name string) mcp.Tool {
	t.Helper()
	tools, _ := s.Tools(context.Background(), nil)
	for _, tool := range tools {
		if tool.Name == name {
			return tool
		}
	}
	t.Fatalf("no tool %s", name)
	return mcp.Tool{}
}

func TestAToolCallsItsActionAtTheDoorWithTheAgentsCredential(t *testing.T) {
	s, calls := door(t, 200, `{"result":{"app":"jellyfin","job":"j1"},"activity":{"app":"jellyfin","action":"update","detail":"queued the update of Jellyfin"}}`)
	call := admin()
	result, err := tool(t, s, "update_app").Handler(context.Background(), call, json.RawMessage(`{"app":"jellyfin"}`))
	if err != nil || result.IsError {
		t.Fatalf("%v %+v", err, result)
	}
	want := seen{"/api/internal/agent-admin/update_app", "Bearer " + doorKey, "the-agents-token", "192.168.1.20", `{"app":"jellyfin"}`}
	if len(*calls) != 1 || (*calls)[0] != want {
		t.Fatalf("door saw %+v", *calls)
	}
	if got := result.Structured.(map[string]any); got["job"] != "j1" {
		t.Fatalf("structured %+v", got)
	}
}

func TestAWaitingActionAnswersItsRequest(t *testing.T) {
	s, _ := door(t, 200, `{"waiting":{"request_id":"r1","state":"waiting"},"message":"Waiting for maple to allow it on the box","activity":{"app":"jellyfin","action":"uninstall"}}`)
	result, err := tool(t, s, "uninstall_app").Handler(context.Background(), admin(), json.RawMessage(`{"app":"jellyfin"}`))
	if err != nil || result.IsError {
		t.Fatalf("%v %+v", err, result)
	}
	structured := result.Structured.(map[string]any)
	if structured["waiting_for_approval"] != true || structured["request"].(map[string]any)["request_id"] != "r1" {
		t.Fatalf("structured %+v", structured)
	}
	if result.Content[0].Text != "Waiting for maple to allow it on the box" {
		t.Fatalf("first text %q", result.Content[0].Text)
	}
}

func TestRefusalsAreReadableAndMarkedRefused(t *testing.T) {
	s, _ := door(t, 403, `{"error":"Managing the box is only for agents on the home network","code":"not_home_network"}`)
	result, err := tool(t, s, "list_box_apps").Handler(context.Background(), admin(), json.RawMessage(`{}`))
	if err != nil || !result.IsError || !result.Refused || !strings.Contains(result.Content[0].Text, "home network") {
		t.Fatalf("%v %+v", err, result)
	}
	// YouEye ID not answering: readable, not refused.
	s, _ = door(t, 503, `{"error":"YouEye ID is not answering. Try again in a moment.","code":"identity_unavailable"}`)
	result, err = tool(t, s, "list_box_apps").Handler(context.Background(), admin(), nil)
	if err != nil || !result.IsError || result.Refused {
		t.Fatalf("%v %+v", err, result)
	}
	// Anything else broken on the box: an error the server hides behind "failed on the box".
	s, _ = door(t, 500, `{"error":"stack at 10.0.0.16","code":"internal"}`)
	if _, err := tool(t, s, "list_box_apps").Handler(context.Background(), admin(), nil); err == nil {
		t.Fatal("a 500 is an error")
	}
	// An older box without the door's address in the env file.
	none := New(Door{})
	result, err = tool(t, none, "list_box_apps").Handler(context.Background(), admin(), nil)
	if err != nil || !result.IsError || !strings.Contains(result.Content[0].Text, "update YouEye") {
		t.Fatalf("%v %+v", err, result)
	}
}

func TestTheToolsAreTheDoorsActionsAndNeedBoxManage(t *testing.T) {
	tools, _ := New(Door{}).Tools(context.Background(), nil)
	var names []string
	for _, tool := range tools {
		names = append(names, tool.Name)
		if tool.Scope != auth.ScopeBoxManage {
			t.Errorf("%s has scope %q", tool.Name, tool.Scope)
		}
		var schema map[string]any
		if err := json.Unmarshal(tool.InputSchema, &schema); err != nil || schema["type"] != "object" || schema["additionalProperties"] != false {
			t.Errorf("%s schema: %v %v", tool.Name, err, schema)
		}
		destructive := tool.Annotations.Destructive != nil && *tool.Annotations.Destructive
		if destructive != (tool.Name == "uninstall_app" || tool.Name == "start_youeye_update") {
			t.Errorf("%s destructiveHint %v", tool.Name, destructive)
		}
		if tool.Annotations.ReadOnly == nil || tool.Annotations.Destructive == nil || tool.Description == "" || tool.Title == "" {
			t.Errorf("%s lacks hints or words", tool.Name)
		}
	}
	// The same list as the Control Panel's (control-panel/src/lib/agents/box-manage-tools.ts).
	source, err := os.ReadFile("../../../control-panel/src/lib/agents/box-manage-tools.ts")
	if err != nil {
		t.Skip("the Control Panel's source is not beside this module")
	}
	block := regexp.MustCompile(`(?s)BOX_MANAGE_TOOLS = \[(.*?)\]`).FindSubmatch(source)
	var cp []string
	for _, match := range regexp.MustCompile(`'([a-z_]+)'`).FindAllSubmatch(block[1], -1) {
		cp = append(cp, string(match[1]))
	}
	slices.Sort(cp)
	slices.Sort(names)
	if !slices.Equal(cp, names) {
		t.Fatalf("youeye-api %v, the Control Panel %v", names, cp)
	}
}

// try_app_manifest with install: the draft it saved, beside the request that waits for the person.
func TestAWaitingActionCarriesWhatItDidBefore(t *testing.T) {
	s, _ := door(t, 200, `{"waiting":{"request_id":"r2","action":"install_app","not_from_a_market":true},"message":"Waiting","result":{"saved":true,"app":"memo-draft","warnings":["A draft is not from a market"]}}`)
	result, err := tool(t, s, "try_app_manifest").Handler(context.Background(), admin(), json.RawMessage(`{"manifest":"x","install":true}`))
	if err != nil || result.IsError {
		t.Fatalf("%v %+v", err, result)
	}
	structured := result.Structured.(map[string]any)
	draft, _ := structured["result"].(map[string]any)
	if structured["waiting_for_approval"] != true || draft["saved"] != true || draft["app"] != "memo-draft" {
		t.Fatalf("structured %+v", structured)
	}
}

// The app queue stopped (after a Control Panel restart gave up): the box's own words, not "failed on the box".
func TestAStoppedQueueIsReadable(t *testing.T) {
	s, _ := door(t, 503, `{"error":"App installs and updates are refused: the app queue could not start.","code":"queue_stopped"}`)
	result, err := tool(t, s, "install_app").Handler(context.Background(), admin(), json.RawMessage(`{"app":"memos"}`))
	if err != nil || !result.IsError || result.Refused || !strings.Contains(result.Content[0].Text, "app queue") {
		t.Fatalf("%v %+v", err, result)
	}
}

// The documentation of youeye-api names every box tool in its table, and never calls the box's tools read only: an
// admin's agent may install, update and remove apps (the person's own tools are the read-only ones).
func TestTheDocsNameEveryBoxToolAndKeepTheReadOnlyOnesThePersons(t *testing.T) {
	raw, err := os.ReadFile("../../../docs/youeye-api.md")
	if err != nil {
		t.Fatal(err)
	}
	doc := string(raw)
	for _, spec := range specs {
		if !strings.Contains(doc, "`"+spec.name+"`") {
			t.Errorf("docs/youeye-api.md does not name %s", spec.name)
		}
	}
	if strings.Contains(doc, "The box's own tools read only") {
		t.Error("docs/youeye-api.md calls the box's own tools read only")
	}
	if !strings.Contains(doc, "The person's own tools read only") {
		t.Error("docs/youeye-api.md does not say which tools read only")
	}
}
