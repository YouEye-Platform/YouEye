package cmd

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"
)

func TestCheckCaddyAdminInContainerUsesExecCurl(t *testing.T) {
	oldRun, oldIP := doctorRunCommand, doctorSystemIP
	t.Cleanup(func() { doctorRunCommand, doctorSystemIP = oldRun, oldIP })
	doctorSystemIP = func(string) (string, error) { return "10.84.40.13", nil }

	var got []string
	doctorRunCommand = func(name string, args ...string) (string, error) {
		got = append([]string{name}, args...)
		return "200", nil
	}

	check := checkCaddyAdminInContainer("youeye-caddy")
	if !strings.Contains(strings.Join(got, " "), "http://10.84.40.13:2019/config/") {
		t.Fatalf("admin API not checked on the static address: %q", strings.Join(got, " "))
	}
	if check.Status != doctorOK {
		t.Fatalf("status = %s, want ok", check.Status)
	}
	if strings.Join(got[:4], " ") != "incus exec youeye-caddy --" {
		t.Fatalf("unexpected command prefix: %q", strings.Join(got, " "))
	}
}

func TestCheckBridgeTokenComparesTheFolderCopies(t *testing.T) {
	oldRead := doctorReadFile
	t.Cleanup(func() { doctorReadFile = oldRead })
	files := map[string]string{"/host": strings.Repeat("a", 64), "/control": strings.Repeat("a", 64) + "\n", "/ui": strings.Repeat("a", 64)}
	doctorReadFile = func(path string) ([]byte, error) {
		if v, ok := files[path]; ok {
			return []byte(v), nil
		}
		return nil, errors.New("missing")
	}
	if check := checkBridgeToken("/host", "/control", "/ui"); check.Status != doctorOK {
		t.Fatalf("status = %s, want ok", check.Status)
	}
	files["/ui"] = strings.Repeat("b", 64)
	if check := checkBridgeToken("/host", "/control", "/ui"); check.Status != doctorFail || !strings.Contains(check.Summary, "/ui does not match") {
		t.Fatalf("mismatch: %+v", check)
	}
	delete(files, "/ui")
	if check := checkBridgeToken("/host", "/control", "/ui"); check.Status != doctorFail || !strings.Contains(check.Summary, "missing in /ui") {
		t.Fatalf("missing: %+v", check)
	}
	delete(files, "/host")
	if check := checkBridgeToken("/host", "/control"); check.Status != doctorFail {
		t.Fatalf("no host copy: %+v", check)
	}
}

func TestPostgresProbeKeepsPasswordOutOfArguments(t *testing.T) {
	oldRead := doctorReadFile
	oldRun := doctorRunCommandWithInput
	t.Cleanup(func() {
		doctorReadFile = oldRead
		doctorRunCommandWithInput = oldRun
	})

	const password = "sensitive-test-value"
	doctorReadFile = func(path string) ([]byte, error) {
		return []byte(password), nil
	}
	doctorRunCommandWithInput = func(input, name string, args ...string) (string, error) {
		if input != password+"\n" {
			t.Fatalf("stdin was not the password payload")
		}
		if strings.Contains(strings.Join(append([]string{name}, args...), " "), password) {
			t.Fatalf("password leaked into command arguments")
		}
		return "1\n", nil
	}

	check := checkPostgresCredentialed()
	if check.Status != doctorOK {
		t.Fatalf("status = %s, want ok", check.Status)
	}
}

func TestUnknownSectionFails(t *testing.T) {
	report := runDoctor("not-a-section")
	if report.Failures != 1 || len(report.Checks) != 1 || report.Checks[0].Status != doctorFail {
		t.Fatalf("unexpected report: %+v", report)
	}
}

func TestDeferredSectionDoesNotClaimSuccess(t *testing.T) {
	report := runDoctor("storage")
	if len(report.Checks) != 1 || report.Checks[0].Status != doctorUnknown {
		t.Fatalf("unexpected report: %+v", report)
	}
}

func TestFirstIPv4InText(t *testing.T) {
	if got := firstIPv4InText("10.251.54.14 (eth0)"); got != "10.251.54.14" {
		t.Fatalf("got %q", got)
	}
}

func TestDoctorHostDNSCheckWarnsWhenHostResolverMisses(t *testing.T) {
	oldRun := doctorRunCommand
	t.Cleanup(func() { doctorRunCommand = oldRun })

	doctorRunCommand = func(name string, args ...string) (string, error) {
		if strings.Join(append([]string{name}, args...), " ") != "getent ahostsv4 example.test" {
			t.Fatalf("unexpected command: %s", strings.Join(append([]string{name}, args...), " "))
		}
		return "", errors.New("not found")
	}

	check := doctorHostDNSCheck("example.test", "192.0.2.10")
	if check.Status != doctorWarn {
		t.Fatalf("status = %s, want warning", check.Status)
	}
	if !strings.Contains(check.Summary, "authoritative Pi-hole checks determine appliance DNS health") {
		t.Fatalf("summary = %q, want authoritative Pi-hole explanation", check.Summary)
	}
}

func TestDoctorHostDNSCheckSucceedsWhenHostResolverMatches(t *testing.T) {
	oldRun := doctorRunCommand
	t.Cleanup(func() { doctorRunCommand = oldRun })

	doctorRunCommand = func(name string, args ...string) (string, error) {
		return "192.0.2.10 STREAM example.test\n", nil
	}

	check := doctorHostDNSCheck("example.test", "192.0.2.10")
	if check.Status != doctorOK {
		t.Fatalf("status = %s, want ok", check.Status)
	}
}

func TestDoctorIPv4LookupRequestsOnlyARecords(t *testing.T) {
	oldDial := doctorDNSDialContext
	t.Cleanup(func() { doctorDNSDialContext = oldDial })
	wantErr := errors.New("dial stopped for test")
	doctorDNSDialContext = func(_ context.Context, network, address string) (net.Conn, error) {
		if network != "udp" || address != "10.251.54.14:53" {
			t.Fatalf("unexpected DNS dial: %s %s", network, address)
		}
		return nil, wantErr
	}
	if _, err := doctorIPv4Lookup("example.test", "10.251.54.14"); err == nil || !strings.Contains(err.Error(), wantErr.Error()) {
		t.Fatalf("doctorIPv4Lookup error = %v, want error containing %q", err, wantErr)
	}
}

func TestDoctorIPv4LookupRejectsInvalidServer(t *testing.T) {
	if _, err := doctorIPv4Lookup("example.test", "not-an-ip"); err == nil {
		t.Fatal("doctorIPv4Lookup accepted an invalid DNS server")
	}
}

func TestDoctorDoesNotInferApplicationReadinessFromRunningContainer(t *testing.T) {
	check := doctorReportedAppCheck(map[string]interface{}{"id": "example", "status": "running"})
	if check.Status != doctorUnknown || !strings.Contains(check.Summary, "not reported") {
		t.Fatalf("unverified readiness: %+v", check)
	}
}

func TestDoctorPointerRequiresApplicationReadiness(t *testing.T) {
	oldReadiness := doctorPointerReadiness
	t.Cleanup(func() { doctorPointerReadiness = oldReadiness })
	for _, tc := range []struct {
		name, body   string
		commandError bool
		want         doctorStatus
	}{
		{"ready", `{"status":"ok"}`, false, doctorOK},
		{"degraded", `{"status":"degraded"}`, false, doctorWarn},
		{"missing-server", "", true, doctorFail},
		{"invalid-body", "not-json", false, doctorFail},
		{"empty-object", `{}`, false, doctorFail},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doctorPointerReadiness = func() (string, error) {
				if tc.commandError {
					return "", errors.New("connection refused")
				}
				return tc.body, nil
			}
			check := doctorReportedAppCheck(map[string]interface{}{"id": "pointer", "status": "running"})
			if check.Status != tc.want {
				t.Fatalf("check=%+v, want %s", check, tc.want)
			}
		})
	}
}

func TestDoctorListsYouEyeIDNotAnsweringBesideCriticalIssues(t *testing.T) {
	issue := func(id, severity, state string) interface{} {
		return map[string]interface{}{"id": id, "severity": severity, "state": state, "title": id, "body": "body"}
	}
	checks := doctorIssueChecks(map[string]interface{}{"issues": []interface{}{
		issue("service.id.down", "error", "open"),
		issue("service.caddy.down", "error", "open"),
		issue("app.nextcloud.update-recovery", "critical", "open"),
		issue("service.postgres.down", "critical", "resolved"),
	}})
	if len(checks) != 2 {
		t.Fatalf("checks = %+v, want YouEye ID and the critical app issue", checks)
	}
	if checks[0].Name != "YouEye ID" || checks[0].Status != doctorWarn || !strings.Contains(checks[0].Detail, "youeye logs id") {
		t.Fatalf("YouEye ID check = %+v", checks[0])
	}
	if checks[1].Detail != "run: youeye app recover nextcloud" {
		t.Fatalf("critical issue check = %+v", checks[1])
	}
	if got := doctorIssueChecks(map[string]interface{}{"issues": []interface{}{issue("service.id.down", "error", "resolved")}}); len(got) != 0 {
		t.Fatalf("a resolved YouEye ID issue is listed: %+v", got)
	}
}
