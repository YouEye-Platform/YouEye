package cmd

import (
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
)

// `youeye app connect` waits for the Control Panel's answer, which comes once the consumer's connect setup has run:
// Nextcloud's ONLYOFFICE step retries for minutes, and a connection that takes longer than an ordinary request still
// reports success (it gave up at 2 minutes before).
func TestAppConnectWaitsPastTheOrdinaryTimeout(t *testing.T) {
	oldShort, oldLong := controlapi.RequestTimeout, controlapi.LongRequestTimeout
	controlapi.RequestTimeout, controlapi.LongRequestTimeout = 50*time.Millisecond, 5*time.Second
	t.Cleanup(func() { controlapi.RequestTimeout, controlapi.LongRequestTimeout = oldShort, oldLong })
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/suggestions": func(string) (int, string) {
			time.Sleep(300 * time.Millisecond)
			return 200, `{"ok":true}`
		},
	})
	var err error
	printed := captureStdout(t, func() { err = appConnectCmd.RunE(appConnectCmd, []string{"nextcloud", "onlyoffice"}) })
	if err != nil || !strings.Contains(printed, "Connected nextcloud → onlyoffice") {
		t.Fatalf("app connect: %v\n%s", err, printed)
	}
	checkSent(t, fake, `POST /api/suggestions {"action":"approve","from":"nextcloud","id":"bridge-nextcloud-onlyoffice","to":"onlyoffice"}`)
}

// Past the long bound the command still fails with the message that the work may still be running.
func TestAppConnectPastTheLongTimeoutSaysItMayStillRun(t *testing.T) {
	oldShort, oldLong := controlapi.RequestTimeout, controlapi.LongRequestTimeout
	controlapi.RequestTimeout, controlapi.LongRequestTimeout = 50*time.Millisecond, 100*time.Millisecond
	t.Cleanup(func() { controlapi.RequestTimeout, controlapi.LongRequestTimeout = oldShort, oldLong })
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/suggestions": func(string) (int, string) {
			time.Sleep(400 * time.Millisecond)
			return 200, `{"ok":true}`
		},
	})
	var err error
	captureStdout(t, func() { err = appConnectCmd.RunE(appConnectCmd, []string{"nextcloud", "onlyoffice"}) })
	if err == nil || !strings.Contains(err.Error(), "may still be running") {
		t.Fatalf("app connect past the long bound: %v", err)
	}
}

// A connection approved while an app of it is stopped is wired when that app starts: the command says so and exits
// 0, instead of "Connected". One waiting for its target's install says that.
func TestAppConnectSaysWhatTheConnectionWaitsFor(t *testing.T) {
	for _, tc := range []struct{ answer, want string }{
		{`{"ok":true,"state":"waiting-start","waitingFor":"onlyoffice"}`, "Connection approved; it is set up when onlyoffice starts"},
		{`{"ok":true,"state":"waiting-start","waitingFor":"nextcloud"}`, "Connection approved; it is set up when nextcloud starts"},
		{`{"ok":true,"state":"waiting-install","waitingFor":"onlyoffice"}`, "Connection approved; it is set up when onlyoffice is installed"},
		{`{"ok":true,"state":"connected"}`, "Connected nextcloud → onlyoffice"},
	} {
		answer := tc.answer
		useFakeControlPanel(t, map[string]func(string) (int, string){
			"POST /api/suggestions": func(string) (int, string) { return 200, answer },
		})
		var err error
		printed := captureStdout(t, func() { err = appConnectCmd.RunE(appConnectCmd, []string{"nextcloud", "onlyoffice"}) })
		if err != nil || !strings.Contains(printed, tc.want) {
			t.Fatalf("answer %s: %v\n%s", answer, err, printed)
		}
		if tc.want != "Connected nextcloud → onlyoffice" && strings.Contains(printed, "Connected") {
			t.Fatalf("a waiting connection must not say Connected: %s", printed)
		}
	}
}

// A connection that was made but whose setup failed is not "Connected": the command prints the step and the reason
// and exits non-zero.
func TestAppConnectSetupFailedExitsNonZeroWithTheReason(t *testing.T) {
	var sent string
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/suggestions": func(body string) (int, string) {
			sent = body
			return 200, `{"ok":true,"state":"setup-failed","bridgeId":"radarr-to-prowlarr","step":"connect-prowlarr step 2 (http)","reason":"POST /api/v1/applications returned HTTP 400: API Key is invalid"}`
		},
	})
	var err error
	printed := captureStdout(t, func() { err = appConnectCmd.RunE(appConnectCmd, []string{"radarr", "prowlarr"}) })
	if err == nil {
		t.Fatalf("a failed setup must exit non-zero:\n%s", printed)
	}
	want := "connected radarr → prowlarr, but setup failed at connect-prowlarr step 2 (http): POST /api/v1/applications returned HTTP 400: API Key is invalid"
	if !strings.Contains(err.Error(), want) {
		t.Fatalf("error %q does not contain %q", err, want)
	}
	if strings.Contains(printed, "Connected radarr") {
		t.Fatalf("a failed setup must not print Connected: %s", printed)
	}
	// The pair itself goes along: app ids hold dashes, so the id alone can name two pairs.
	for _, field := range []string{`"from":"radarr"`, `"to":"prowlarr"`, `"id":"bridge-radarr-prowlarr"`} {
		if !strings.Contains(sent, field) {
			t.Fatalf("the request %s lacks %s", sent, field)
		}
	}
	// Without a reason the command still fails, pointing at the journal.
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/suggestions": func(string) (int, string) { return 200, `{"ok":true,"state":"setup-failed"}` },
	})
	captureStdout(t, func() { err = appConnectCmd.RunE(appConnectCmd, []string{"radarr", "prowlarr"}) })
	if err == nil || !strings.Contains(err.Error(), "setup failed: the cause is in the Control Panel journal") {
		t.Fatalf("without a reason: %v", err)
	}
}

// An app whose image has no DHCP client is restarted once to finish the connection: the command says so, beside
// Connected (or beside a failed setup's error), and prints nothing for an answer without `restarted`.
func TestAppConnectSaysWhichAppRestarted(t *testing.T) {
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/suggestions": func(string) (int, string) {
			return 200, `{"ok":true,"state":"connected","restarted":["chaptarr"]}`
		},
	})
	var err error
	printed := captureStdout(t, func() { err = appConnectCmd.RunE(appConnectCmd, []string{"chaptarr", "prowlarr"}) })
	if err != nil || !strings.Contains(printed, "chaptarr restarted to finish the connection") || !strings.Contains(printed, "Connected chaptarr → prowlarr") {
		t.Fatalf("restarted: %v\n%s", err, printed)
	}
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/suggestions": func(string) (int, string) {
			return 200, `{"ok":true,"state":"setup-failed","reason":"no answer","restarted":["chaptarr"]}`
		},
	})
	printed = captureStdout(t, func() { err = appConnectCmd.RunE(appConnectCmd, []string{"chaptarr", "prowlarr"}) })
	if err == nil || !strings.Contains(printed, "chaptarr restarted to finish the connection") {
		t.Fatalf("restarted, setup failed: %v\n%s", err, printed)
	}
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/suggestions": func(string) (int, string) { return 200, `{"ok":true,"state":"connected"}` },
	})
	printed = captureStdout(t, func() { err = appConnectCmd.RunE(appConnectCmd, []string{"sonarr", "prowlarr"}) })
	if err != nil || strings.Contains(printed, "restarted") {
		t.Fatalf("no restart: %v\n%s", err, printed)
	}
}
