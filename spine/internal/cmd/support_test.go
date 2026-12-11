package cmd

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
)

func TestSupportSectionsAreUniqueBoundedAndOrdered(t *testing.T) {
	seen := map[string]bool{}
	var total int64
	logsStarted := false
	for _, s := range supportSections() {
		if seen[s.Path] || s.Path == "" || s.Title == "" || s.Collect == nil || s.Cap <= 0 {
			t.Fatalf("bad section %+v", s)
		}
		seen[s.Path] = true
		total += s.Cap
		if strings.HasPrefix(s.Path, "logs/") {
			logsStarted = true
			if !s.KeepTail && s.Path != "logs/platform-consoles.txt" {
				t.Errorf("%s: a log keeps its newest lines", s.Path)
			}
		} else if logsStarted {
			t.Errorf("%s comes after the logs: the total cap would cut it first", s.Path)
		}
		if s.Cap > 4<<20 {
			t.Errorf("%s: a section cap over 4 MB", s.Path)
		}
	}
	for _, want := range []string{"system/doctor.json", "system/status.json", "updates/core-update.json", "updates/app-updates.json",
		"install/first-deploy.json", "apps/apps.json", "incus/instances.json", "storage/storage.txt", "network/network.json",
		"system/health-issues.json", "logs/youeye-warnings.txt", "logs/control-warnings.txt", "logs/ui-warnings.txt"} {
		if !seen[want] {
			t.Errorf("missing section %s", want)
		}
	}
	if total < supportreport.DefaultTotalCap/2 {
		t.Errorf("section caps add up to %d: the 20 MB total is never reached", total)
	}
}

func withSupportFakes(t *testing.T, files map[string]string, run func(name string, args ...string) ([]byte, error), psql func(string) (string, error)) {
	t.Helper()
	oldRead, oldRun, oldPSQL, oldIdentity := supportReadFile, supportRun, supportPSQL, supportIdentityPSQL
	t.Cleanup(func() {
		supportReadFile, supportRun, supportPSQL, supportIdentityPSQL = oldRead, oldRun, oldPSQL, oldIdentity
	})
	supportReadFile = func(p string) ([]byte, error) {
		if v, ok := files[p]; ok {
			return []byte(v), nil
		}
		return nil, os.ErrNotExist
	}
	supportRun = func(_ context.Context, _ int, _ bool, _ []byte, name string, args ...string) ([]byte, error) {
		if run == nil {
			return nil, errors.New("no command in tests")
		}
		return run(name, args...)
	}
	supportPSQL = func(_ context.Context, q string) (string, error) {
		if psql == nil {
			return "", errors.New("no database in tests")
		}
		return psql(q)
	}
	supportIdentityPSQL = func(_ context.Context, q string) (string, error) {
		if psql == nil || !strings.Contains(q, "identity_users") {
			return "", errors.New("no YouEye ID database in tests")
		}
		return psql(q)
	}
}

const testYouEyeYAML = `domain: family-box.example
site_name: The Millers
language: de
setup_completed: true
identity:
    name: Millers ID
    provider: youeye-id
extra:
    tls_choice: names
    smtp_password: hunter2
smtp:
    password: hunter3
`

func TestSupportSettingsKeepOnlyWhatADiagnosisNeeds(t *testing.T) {
	withSupportFakes(t, map[string]string{supportYouEyeYAML: testYouEyeYAML}, nil, nil)
	got := supportSettings()
	raw, _ := json.Marshal(got)
	s := string(raw)
	if strings.Contains(s, "hunter") || got["smtp"] != nil {
		t.Fatalf("settings carry secrets: %s", s)
	}
	if got["tls_choice"] != "names" || got["language"] != "de" || got["domain"] != "family-box.example" {
		t.Fatalf("settings lost what a diagnosis needs: %s", s)
	}
}

func TestSupportTeachLearnsTheBoxsOwnNames(t *testing.T) {
	files := map[string]string{
		supportYouEyeYAML: testYouEyeYAML,
		supportStateRoot + "/bootstrap/console-access.json": `{"accounts":[{"username":"millerdad","password_hash":"$y$x"}]}`,
		supportNamesState: `{"name":"calm-heron","fqdn":"calm-heron.youeye.me","privateKeyPem":"x"}`,
	}
	withSupportFakes(t, files, nil, nil)
	supportIdentityPSQL = func(_ context.Context, q string) (string, error) {
		if strings.Contains(q, "identity_users") {
			return `[{"u":"anna.miller","e":"anna@millers.example","n":"Anna Miller","f":"Anna","l":"Miller"},{"u":"ben","e":null,"n":null,"f":null,"l":null},{"u":"carla","e":"carla@millers.example","n":null,"f":null,"l":null}]`, nil
		}
		return "", errors.New("unexpected query")
	}
	r := supportreport.NewRedactor()
	supportTeach(context.Background(), r)
	text := "carla (carla@millers.example); login anna.miller (Anna Miller, anna@millers.example) and ben; console millerdad; site The Millers at control.family-box.example, Names calm-heron.youeye.me, Millers ID"
	out := r.Text(text)
	for _, needle := range []string{"carla", "anna", "Miller", "ben;", "millerdad", "The Millers", "family-box", "calm-heron", "Millers ID"} {
		if strings.Contains(out, needle) {
			t.Errorf("teach missed %q: %s", needle, out)
		}
	}
}

func TestSupportIncusInstancesDropsEnvironmentAndDevices(t *testing.T) {
	list := `[{"name":"app-nextcloud","status":"Running","type":"container","created_at":"2026-11-01T00:00:00Z",
	  "config":{"environment.POSTGRES_PASSWORD":"s3cret","image.description":"Nextcloud","volatile.eth0.hwaddr":"00:16:3e:aa:bb:cc","user.youeye.market.version":"31.0.1"},
	  "devices":{"data":{"source":"/var/lib/youeye/app-nextcloud"}},
	  "expanded_config":{"environment.X":"y"},
	  "state":{"status":"Running","memory":{"usage":123},"network":{"eth0":{"addresses":[{"address":"10.1.2.3"}]}}},
	  "snapshots":[{}, {}]}]`
	withSupportFakes(t, nil, func(name string, args ...string) ([]byte, error) { return []byte(list), nil }, nil)
	raw, err := supportIncusInstances(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	s := string(raw)
	for _, needle := range []string{"s3cret", "POSTGRES_PASSWORD", "00:16:3e", "devices", "expanded_config", "10.1.2.3"} {
		if strings.Contains(s, needle) {
			t.Errorf("instances carry %q: %s", needle, s)
		}
	}
	for _, want := range []string{`"name":"app-nextcloud"`, `"user.youeye.market.version":"31.0.1"`, `"snapshot_count":2`, `"usage":123`} {
		if !strings.Contains(s, want) {
			t.Errorf("instances lost %s: %s", want, s)
		}
	}
}

func TestSupportHealthIssuesReadsTheRegistry(t *testing.T) {
	withSupportFakes(t, nil, nil, func(q string) (string, error) {
		if !strings.Contains(q, "issue-registry-v1") {
			t.Fatalf("query %q", q)
		}
		return `{"issues":{"service.pointer.down":{"state":"open"}}}` + "\n", nil
	})
	raw, err := supportHealthIssues(context.Background())
	if err != nil || !strings.Contains(string(raw), "service.pointer.down") {
		t.Fatalf("%s %v", raw, err)
	}
	withSupportFakes(t, nil, nil, func(string) (string, error) { return "", nil })
	if raw, _ := supportHealthIssues(context.Background()); string(raw) != `{"issues":{}}` {
		t.Fatalf("empty registry: %s", raw)
	}
}

func TestSupportNamesKeepsNoKeys(t *testing.T) {
	state := `{"schemaVersion":1,"service":{"id":"x","canonicalOrigin":"https://names.youeye.me","apiVersion":"v1","managedZone":"youeye.me"},
	  "name":"calm-heron","fqdn":"calm-heron.youeye.me","status":"healthy",
	  "provisioning":{"stage":"activating","startedAt":"t","lastAttemptAt":"t","brokerRequestId":"r","privateKeyPem":"-----BEGIN EC PRIVATE KEY-----\nAAA\n-----END EC PRIVATE KEY-----","csrPem":"CSR"},
	  "certificate":{"fingerprint":"ab","provider":"letsencrypt","issuedAt":"t","expiresAt":"t"},"lastError":null}`
	withSupportFakes(t, map[string]string{supportNamesState: state}, nil, nil)
	raw, _ := json.Marshal(supportNames(context.Background()))
	s := string(raw)
	if strings.Contains(s, "PRIVATE") || strings.Contains(s, "CSR") || strings.Contains(s, "brokerRequestId") {
		t.Fatalf("names state carries key material: %s", s)
	}
	if !strings.Contains(s, `"status":"healthy"`) || !strings.Contains(s, `"stage":"activating"`) || !strings.Contains(s, "letsencrypt") {
		t.Fatalf("names state lost its status: %s", s)
	}
}

func TestSupportReportOfFakesHasNoPersonalData(t *testing.T) {
	files := map[string]string{supportYouEyeYAML: testYouEyeYAML}
	withSupportFakes(t, files, func(name string, args ...string) ([]byte, error) {
		return []byte("Nov 27 youeye[1]: login for anna.miller from 192.168.7.7 at control.family-box.example\n"), nil
	}, func(q string) (string, error) {
		if strings.Contains(q, "identity_users") {
			return `[{"u":"anna.miller","e":"anna@millers.example","n":"Anna Miller","f":"Anna","l":"Miller"}]`, nil
		}
		return `{"issues":{}}`, nil
	})
	sections := []supportreport.Section{}
	for _, s := range supportSections() {
		if strings.HasPrefix(s.Path, "logs/youeye") || s.Path == "network/network.json" {
			sections = append(sections, s)
		}
	}
	rep, err := supportreport.Build(context.Background(), sections, supportreport.Options{Teach: supportTeach})
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range rep.Files {
		for _, needle := range []string{"anna", "192.168.7.7", "family-box", "Millers"} {
			if strings.Contains(string(f.Data), needle) {
				t.Errorf("%s leaks %q:\n%s", f.Path, needle, f.Data)
			}
		}
	}
}

// The warning sections bound journalctl to its newest lines, so a big journal never times out before today.
func TestSupportWarningJournalsReadTheNewestLines(t *testing.T) {
	var calls [][]string
	withSupportFakes(t, map[string]string{}, func(name string, args ...string) ([]byte, error) {
		calls = append(calls, append([]string{name}, args...))
		return nil, nil
	}, func(string) (string, error) { return "", nil })
	ctx := context.Background()
	supportHostJournal(true)(ctx)
	supportSystemJournal(ctx)
	if len(calls) != 2 {
		t.Fatalf("calls = %v", calls)
	}
	for _, c := range calls {
		line := strings.Join(c, " ")
		if !strings.Contains(line, "-p warning --since "+supportJournalDays+" -n "+supportWarningLines) {
			t.Errorf("unbounded warning journal: %s", line)
		}
	}
}

// The core containers' sections read their console output: the newest lines, or only those that warn or fail.
func TestSupportCoreConsoleReadsTheConsoleLogs(t *testing.T) {
	old := logsIncusLogRoot
	t.Cleanup(func() { logsIncusLogRoot = old })
	logsIncusLogRoot = t.TempDir()
	for name, text := range map[string]string{
		"youeye-control": "ready on 3000\nWarning: slow query\n",
		"youeye-id":      "listening\nError: signing key missing\n",
	} {
		if err := os.MkdirAll(filepath.Join(logsIncusLogRoot, name), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(logsIncusLogRoot, name, "console.log"), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ctx := context.Background()
	recent, err := supportCoreConsole(false, supportControlName, supportIdentityName)(ctx)
	if err != nil || !strings.Contains(string(recent), "== youeye-id\nlistening\n") || !strings.Contains(string(recent), "ready on 3000") {
		t.Fatalf("recent: %v\n%s", err, recent)
	}
	warnings, err := supportCoreConsole(true, supportControlName, supportIdentityName)(ctx)
	if err != nil || strings.Contains(string(warnings), "ready on") || strings.Contains(string(warnings), "listening") ||
		!strings.Contains(string(warnings), "Warning: slow query") || !strings.Contains(string(warnings), "Error: signing key missing") {
		t.Fatalf("warnings: %v\n%s", err, warnings)
	}
	if _, err := supportCoreConsole(false, supportUIName)(ctx); err == nil {
		t.Fatal("a missing console log passed")
	}
}
