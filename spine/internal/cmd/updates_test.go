package cmd

import (
	"bytes"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

// fakeConfigAPI answers GET and PATCH /api/config as Spine does for the keys the CLI uses.
type fakeConfigAPI struct {
	config  map[string]interface{}
	patches []map[string]interface{}
}

func (f *fakeConfigAPI) do(method, path string, body []byte) (int, []byte, error) {
	if path != "/api/config" {
		return http.StatusNotFound, nil, nil
	}
	if method == http.MethodPatch {
		var change map[string]interface{}
		if err := json.Unmarshal(body, &change); err != nil {
			return http.StatusBadRequest, nil, nil
		}
		if change["timezone"] == "Mars/Olympus" {
			return http.StatusBadRequest, []byte(`{"error":"unknown time zone \"Mars/Olympus\""}`), nil
		}
		f.patches = append(f.patches, change)
		for key, value := range change {
			f.config[key] = value
		}
	}
	encoded, _ := json.Marshal(f.config)
	return http.StatusOK, encoded, nil
}

func runUpdates(t *testing.T, api *fakeConfigAPI, args ...string) (string, error) {
	t.Helper()
	previous := updatesConfigClient
	updatesConfigClient = updatesConfig{do: api.do}
	defer func() { updatesConfigClient = previous }()
	command := updatesCmd
	if len(args) > 0 {
		command = map[string]*cobra.Command{"auto": updatesAutoCmd, "window": updatesWindowCmd, "timezone": updatesTimezoneCmd}[args[0]]
		args = args[1:]
	}
	if err := command.Args(command, args); err != nil {
		return "", err
	}
	var out bytes.Buffer
	runner := &cobra.Command{}
	runner.SetOut(&out)
	err := command.RunE(runner, args)
	return out.String(), err
}

func TestUpdatesShowsDefaults(t *testing.T) {
	api := &fakeConfigAPI{config: map[string]interface{}{"site_name": "Home"}}
	out, err := runUpdates(t, api)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"System updates:  on", "App updates:     on", "Window:          03:00–05:00 box time", "Time zone:       UTC (none set)"} {
		if !strings.Contains(out, want) {
			t.Fatalf("%q missing:\n%s", want, out)
		}
	}
}

func TestUpdatesAutoKeepsTheRestOfTheBlock(t *testing.T) {
	api := &fakeConfigAPI{config: map[string]interface{}{"timezone": "Europe/Berlin",
		"updates": map[string]interface{}{"apps": false, "window": map[string]interface{}{"start": "01:00", "end": "02:00"}, "notice_shown": true}}}
	if _, err := runUpdates(t, api, "auto", "system", "off"); err != nil {
		t.Fatal(err)
	}
	block := api.patches[0]["updates"].(map[string]interface{})
	if block["system"] != false || block["apps"] != false || block["notice_shown"] != true || block["window"].(map[string]interface{})["start"] != "01:00" {
		t.Fatalf("patch %v", api.patches[0])
	}
	out, err := runUpdates(t, api)
	if err != nil || !strings.Contains(out, "System updates:  off") || !strings.Contains(out, "App updates:     off") ||
		!strings.Contains(out, "01:00–02:00") || !strings.Contains(out, "Europe/Berlin") {
		t.Fatalf("%v\n%s", err, out)
	}
	if _, err := runUpdates(t, api, "auto", "apps", "on"); err != nil {
		t.Fatal(err)
	}
	if block := api.patches[1]["updates"].(map[string]interface{}); block["apps"] != true || block["system"] != false {
		t.Fatalf("patch %v", api.patches[1])
	}
	for _, bad := range [][]string{{"auto", "kernel", "on"}, {"auto", "system", "yes"}} {
		if _, err := runUpdates(t, api, bad...); err == nil {
			t.Fatalf("%v accepted", bad)
		}
	}
	if len(api.patches) != 2 {
		t.Fatalf("a refused command patched: %v", api.patches)
	}
}

func TestUpdatesWindowAndTimezone(t *testing.T) {
	api := &fakeConfigAPI{config: map[string]interface{}{}}
	out, err := runUpdates(t, api, "window", "23:30-1:00")
	if err != nil || !strings.Contains(out, "between 23:30 and 01:00") {
		t.Fatalf("%v %s", err, out)
	}
	window := api.patches[0]["updates"].(map[string]interface{})["window"].(map[string]interface{})
	if window["start"] != "23:30" || window["end"] != "01:00" || len(api.patches[0]["updates"].(map[string]interface{})) != 1 {
		t.Fatalf("patch %v", api.patches[0])
	}
	if _, err := runUpdates(t, api, "window", "03:00-03:00"); err == nil {
		t.Fatal("an empty window was accepted")
	}
	if _, err := runUpdates(t, api, "timezone", "Australia/Melbourne"); err != nil || api.config["timezone"] != "Australia/Melbourne" {
		t.Fatalf("%v %v", err, api.config)
	}
	if _, err := runUpdates(t, api, "timezone", "Mars/Olympus"); err == nil || !strings.Contains(err.Error(), "unknown time zone") {
		t.Fatalf("got %v", err)
	}
}

func TestUpdatesShowsTheJobRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "system-auto.json")
	record := systemAutoRecord{Schema: systemAutoRecordSchema,
		Attempts:  []systemAutoAttempt{{FromVersion: "0.6.20", TargetVersion: "0.6.21", Result: autoResultRolledBack, FinishedAt: "2026-12-11T16:20:00Z", Reason: "health check failed"}},
		Failed:    []systemAutoTarget{{Version: "0.6.21", Result: autoResultRolledBack, At: "2026-12-11T16:20:00Z"}},
		LastCheck: &systemAutoCheck{At: "2026-12-12T16:00:00Z", Result: "available"},
		Held:      &systemAutoHeld{Night: "2026-12-13", Code: autoHeldFailedBefore, Detail: "0.6.21"}}
	encoded, _ := json.Marshal(record)
	if err := writeFileAtomic(path, encoded, 0644); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	printUpdates(&out, map[string]interface{}{}, readSystemAutoRecord(path))
	for _, want := range []string{"Last update:     0.6.20 → 0.6.21: rolled-back", "health check failed", "Held (2026-12-13): failed-before: 0.6.21", "Not retried:     0.6.21"} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("%q missing:\n%s", want, out.String())
		}
	}
	if readSystemAutoRecord(filepath.Join(t.TempDir(), "absent")) != nil {
		t.Fatal("a missing record was read")
	}
}
