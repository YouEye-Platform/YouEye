package cmd

import (
	"errors"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
)

func TestAppRemoveKeepsDataByDefault(t *testing.T) {
	if !appRemoveKeepData || appRemoveDeleteData {
		t.Fatal("removing an app without flags must keep its data")
	}
	if appRemoveCmd.Flags().Lookup("delete-data") == nil {
		t.Fatal("expected an explicit delete-data option")
	}
}

func TestAppRemoveMessageSuccess(t *testing.T) {
	for _, tc := range []struct {
		name   string
		result map[string]interface{}
		want   string
	}{
		{
			name:   "default message",
			result: map[string]interface{}{"success": true},
			want:   "fixture-app removed",
		},
		{
			name:   "control panel message",
			result: map[string]interface{}{"success": true, "message": "fixture cleanup complete"},
			want:   "fixture cleanup complete",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := appRemoveMessage("fixture-app", tc.result)
			if err != nil {
				t.Fatalf("successful uninstall returned error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("message = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestAppRemoveMessageFailure(t *testing.T) {
	result := map[string]interface{}{
		"success": false,
		"errors":  []interface{}{"dependency output with private-token-marker"},
	}

	message, err := appRemoveMessage("fixture-app", result)
	if err == nil {
		t.Fatal("success:false uninstall returned nil error")
	}
	if message != "" {
		t.Fatalf("success:false uninstall returned success message %q", message)
	}
	if strings.Contains(err.Error(), "private-token-marker") {
		t.Fatalf("uninstall error leaked response diagnostics: %v", err)
	}
	if strings.Contains(err.Error(), " removed") {
		t.Fatalf("uninstall error falsely claimed removal: %v", err)
	}
	if !strings.Contains(err.Error(), "some cleanup may have succeeded") {
		t.Fatalf("uninstall error did not retain partial-cleanup truth: %v", err)
	}
}

func TestAppRemoveMessageRequiresBooleanSuccess(t *testing.T) {
	for _, result := range []map[string]interface{}{
		{},
		{"success": "false"},
	} {
		message, err := appRemoveMessage("fixture-app", result)
		if err == nil || message != "" {
			t.Fatalf("invalid uninstall result returned message=%q error=%v", message, err)
		}
	}
}

func TestAppRemoveConnectionsLeft(t *testing.T) {
	result := map[string]interface{}{
		"success": true,
		"connectionsLeft": []interface{}{
			map[string]interface{}{"appId": "sonarr", "name": "Sonarr"},
			map[string]interface{}{"appId": "sonarr", "name": "Sonarr"},
			map[string]interface{}{"appId": "radarr"},
			map[string]interface{}{"appId": "lidarr", "name": "  "},
			map[string]interface{}{"appId": "prowlarr", "name": "Prow\x1b[31mlarr"},
			map[string]interface{}{},
			"not an entry",
		},
	}
	got := appRemoveConnectionsLeft("sabnzbd", result)
	want := []string{
		"Sonarr may still list sabnzbd: remove it in Sonarr's settings.",
		"radarr may still list sabnzbd: remove it in radarr's settings.",
		"lidarr may still list sabnzbd: remove it in lidarr's settings.",
		"Prowlarr may still list sabnzbd: remove it in Prowlarr's settings.",
		"A connected app may still list sabnzbd: remove it in that app's settings.",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("lines =\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestAppRemoveConnectionsLeftOlderControlPanel(t *testing.T) {
	// Before 0.6.20 the uninstall sent neither warnings nor connectionsLeft; a malformed field prints nothing either.
	for _, result := range []map[string]interface{}{
		{"success": true},
		{"success": true, "connectionsLeft": nil},
		{"success": true, "connectionsLeft": "sonarr"},
		{"success": true, "connectionsLeft": []interface{}{}},
	} {
		if got := appRemoveConnectionsLeft("sabnzbd", result); len(got) != 0 {
			t.Fatalf("result %v printed %q", result, got)
		}
	}
}

func TestAppRemoveConnectionsLeftIsCapped(t *testing.T) {
	var list []interface{}
	for i := 0; i < 30; i++ {
		list = append(list, map[string]interface{}{"appId": "app-" + string(rune('a'+i%26)) + string(rune('a'+i/26))})
	}
	if got := appRemoveConnectionsLeft("sabnzbd", map[string]interface{}{"success": true, "connectionsLeft": list}); len(got) != appRemoveConnectionsLeftMax {
		t.Fatalf("printed %d lines, want %d", len(got), appRemoveConnectionsLeftMax)
	}
}

func TestAppRecoveryFailureShowsTheNextStep(t *testing.T) {
	response := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"Try youeye app remove demo --keep-data","code":"recovery_failed"}`)}
	if got := appRecoveryFailure("demo", response).Error(); got != "Try youeye app remove demo --keep-data" {
		t.Fatal(got)
	}
}

// A busy refusal shows the Control Panel's words (for --keep-data: whether the keep was recorded) and no --force
// hint. Only a broken install needs the hint.
func TestAppRemoveFailureBusy(t *testing.T) {
	recorded := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"success":false,"code":"operation_in_progress",` +
		`"keepRecorded":true,"errors":["Another operation on this app is in progress, so this removal did not start. Your choice to keep the data is recorded."]}`)}
	err := appRemoveFailure("fixture-app", false, recorded)
	if err == nil || !strings.Contains(err.Error(), "Your choice to keep the data is recorded") || strings.Contains(err.Error(), "--force") {
		t.Fatalf("busy keep answer = %v", err)
	}
	notRecorded := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"success":false,"code":"operation_in_progress",` +
		`"keepRecorded":false,"errors":["Another operation on this app is in progress, so this removal did not start, and your choice to keep the data could not be recorded. Try again in a moment."]}`)}
	if err := appRemoveFailure("fixture-app", false, notRecorded); err == nil || !strings.Contains(err.Error(), "could not be recorded") {
		t.Fatalf("busy, not recorded = %v", err)
	}
	for _, code := range []string{"recovery_required", "unavailable"} {
		refused := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"code":"` + code + `","errors":["Run youeye app recover fixture-app first"]}`)}
		if err := appRemoveFailure("fixture-app", false, refused); err == nil || strings.Contains(err.Error(), "--force") || (code == "recovery_required" && !strings.Contains(err.Error(), "recover fixture-app")) {
			t.Fatalf("refusal = %v", err)
		}
	}
	other := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"success":false,"code":"broken_install","errors":["boom"]}`)}
	if err := appRemoveFailure("fixture-app", false, other); err == nil || !strings.Contains(err.Error(), "youeye app remove fixture-app --force") {
		t.Fatalf("other refusal = %v", err)
	}
	if err := appRemoveFailure("fixture-app", true, errors.New("unreachable")); err == nil || strings.Contains(err.Error(), "--force") {
		t.Fatalf("forced refusal = %v", err)
	}
	// A keep request came in while the delete-data removal ran (seen live): finish keeping the data.
	kept := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"success":false,"code":"kept_during_removal",` +
		`"errors":["The app data is kept: a keep request came in during the removal"]}`)}
	for _, force := range []bool{false, true} {
		err := appRemoveFailure("fixture-app", force, kept)
		if err == nil || !strings.Contains(err.Error(), "already be gone") || !strings.Contains(err.Error(), "youeye app remove fixture-app --keep-data") || strings.Contains(err.Error(), "--force") {
			t.Fatalf("kept during removal (force=%v) = %v", force, err)
		}
	}
}

func TestAppRemoveIncompleteData(t *testing.T) {
	const notice = "App removed. Already missing: volume one. Make a whole-box backup for manual recovery."
	got, err := appRemoveMessage("fixture", map[string]interface{}{"success": true, "message": notice})
	if err != nil || got != notice {
		t.Fatalf("partial keep = %q, %v", got, err)
	}
}
