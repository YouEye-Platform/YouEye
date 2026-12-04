package cmd

import (
	"strings"
	"testing"
	"time"
)

func useTLSClock(t *testing.T, at string) {
	t.Helper()
	now, err := time.Parse(time.RFC3339, at)
	if err != nil {
		t.Fatal(err)
	}
	old := tlsNow
	tlsNow = func() time.Time { return now }
	t.Cleanup(func() { tlsNow = old })
}

const tlsStatusFixture = `{"mode":"manual","hasExternalCert":true,"subjects":["calm-river.ui.bingo","*.calm-river.ui.bingo"],
	"expiryWarning":true,"cert":{"issuer":"YouEye Names","domains":["calm-river.ui.bingo"],"expiresAt":"2026-12-12T08:00:00.000Z","issuedAt":"2026-09-13T08:00:00.000Z"}}`

const namesStatusFixture = `{"active":true,"fallback":{"on":true,"reason":"expiring","since":"2026-12-11T09:00:00.000Z"},
	"state":{"name":"calm-river","fqdn":"calm-river.ui.bingo","status":"attention",
	"certificate":{"fingerprint":"aa","provider":"letsencrypt","issuedAt":"2026-09-13T08:00:00.000Z","expiresAt":"2026-12-12T08:00:00.000Z"},
	"lastBrokerContactAt":"2026-11-20T06:00:00.000Z","lastHeartbeatAt":"2026-11-20T06:00:00.000Z","nextCheckAt":"2026-12-11T13:00:00.000Z",
	"lastError":{"code":"fetch failed","requestId":"req-42","at":"2026-12-11T12:00:00.000Z","retryAfterSeconds":null}}}`

func TestTLSStatusShowsExpiryAndNames(t *testing.T) {
	useTLSClock(t, "2026-12-11T12:00:00Z")
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/tls/status":              answer(200, tlsStatusFixture),
		"GET /api/tls/youeye-names/status": answer(200, namesStatusFixture),
	})
	var err error
	printed := captureStdout(t, func() { err = tlsStatusCmd.RunE(tlsStatusCmd, nil) })
	if err != nil {
		t.Fatal(err)
	}
	checkSent(t, fake, "GET /api/tls/status", "GET /api/tls/youeye-names/status")
	for _, want := range []string{
		"2026-12-12 08:00 UTC (20 hours left)", // Expires reads expiresAt (it was empty before)
		"YouEye Names",
		"calm-river.ui.bingo",
		"attention",
		"2026-11-20 06:00 UTC",
		"2026-12-11 13:00 UTC",
		"fetch failed (reference req-42) at 2026-12-11 12:00 UTC",
		"in use since 2026-12-11 09:00 UTC (the Names certificate could not be renewed in time; back after the next renewal)",
	} {
		if !strings.Contains(printed, want) {
			t.Fatalf("status lacks %q:\n%s", want, printed)
		}
	}
}

func TestTLSStatusWithoutNames(t *testing.T) {
	useTLSClock(t, "2026-11-01T08:00:00Z")
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/tls/status":              answer(200, tlsStatusFixture),
		"GET /api/tls/youeye-names/status": answer(200, `{"active":false,"fallback":null,"state":null}`),
	})
	printed := captureStdout(t, func() {
		if err := tlsStatusCmd.RunE(tlsStatusCmd, nil); err != nil {
			t.Fatal(err)
		}
	})
	if !strings.Contains(printed, "2026-12-12 08:00 UTC (41 days left)") || strings.Contains(printed, "YouEye Names\n") && strings.Contains(printed, "Box certificate") {
		t.Fatalf("status without a name:\n%s", printed)
	}
	// An older Control Panel without the Names route: the TLS part still prints.
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/tls/status": answer(200, tlsStatusFixture),
	})
	printed = captureStdout(t, func() {
		if err := tlsStatusCmd.RunE(tlsStatusCmd, nil); err != nil {
			t.Fatal(err)
		}
	})
	if !strings.Contains(printed, "41 days left") || strings.Contains(printed, "Box certificate") {
		t.Fatalf("status from an older Control Panel:\n%s", printed)
	}
}

func TestTLSStatusBoxCertificateNotInUse(t *testing.T) {
	useTLSClock(t, "2026-11-01T08:00:00Z")
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/tls/status": answer(200, tlsStatusFixture),
		"GET /api/tls/youeye-names/status": answer(200, strings.Replace(strings.Replace(namesStatusFixture,
			`"fallback":{"on":true,"reason":"expiring","since":"2026-12-11T09:00:00.000Z"}`, `"fallback":{"on":false,"reason":null,"since":null}`, 1),
			`"lastError":{"code":"fetch failed","requestId":"req-42","at":"2026-12-11T12:00:00.000Z","retryAfterSeconds":null}`, `"lastError":null`, 1)),
	})
	printed := captureStdout(t, func() {
		if err := tlsStatusCmd.RunE(tlsStatusCmd, nil); err != nil {
			t.Fatal(err)
		}
	})
	for _, want := range []string{"not in use", "Last error", "none"} {
		if !strings.Contains(printed, want) {
			t.Fatalf("status lacks %q:\n%s", want, printed)
		}
	}
}

func TestTLSExpiryText(t *testing.T) {
	useTLSClock(t, "2026-12-11T12:00:00Z")
	for value, want := range map[string]string{
		"2026-12-12T13:00:00Z":     "2026-12-12 13:00 UTC (1 day left)",
		"2026-12-11T13:00:00Z":     "2026-12-11 13:00 UTC (1 hour left)",
		"2026-12-11T06:00:00Z":     "2026-12-11 06:00 UTC (expired today)",
		"2026-12-09T06:00:00.000Z": "2026-12-09 06:00 UTC (expired 2 days ago)",
		"soon":                     "soon",
		"":                         "",
	} {
		if got := expiryText(value); got != want {
			t.Fatalf("expiryText(%q) = %q, want %q", value, got, want)
		}
	}
}

func TestTLSFallbackCommand(t *testing.T) {
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/tls/youeye-names/fallback": answer(200, `{"ok":true,"fallback":{"on":true,"reason":"owner","since":"2026-12-11T09:00:00.000Z"}}`),
	})
	var err error
	printed := captureStdout(t, func() { err = tlsFallbackCmd.RunE(tlsFallbackCmd, []string{"on"}) })
	if err != nil || !strings.Contains(printed, "box's own certificate now serves") {
		t.Fatalf("on: %v\n%s", err, printed)
	}
	checkSent(t, fake, `POST /api/tls/youeye-names/fallback {"on":true}`)
	printed = captureStdout(t, func() { err = tlsFallbackCmd.RunE(tlsFallbackCmd, []string{"OFF"}) })
	if err != nil || !strings.Contains(printed, "in use again") {
		t.Fatalf("off: %v\n%s", err, printed)
	}
	checkSent(t, fake, `POST /api/tls/youeye-names/fallback {"on":false}`)

	if err := tlsFallbackCmd.RunE(tlsFallbackCmd, []string{"maybe"}); err == nil {
		t.Fatal("maybe was accepted")
	}
	checkSent(t, fake)

	// Without a Names name the Control Panel refuses; the CLI shows its message.
	fake.routes["POST /api/tls/youeye-names/fallback"] = answer(409, `{"error":"YouEye Names is not active on this server.","code":"names_not_active"}`)
	captureStdout(t, func() { err = tlsFallbackCmd.RunE(tlsFallbackCmd, []string{"on"}) })
	if err == nil || err.Error() != "YouEye Names is not active on this server." {
		t.Fatalf("refusal: %v", err)
	}
}
