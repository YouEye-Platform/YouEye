package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// An agent's `app_logs`: each container of the app, its newest lines, with the box's people and secrets removed.
func TestReadAppLogsRedactedRemovesPeopleAndSecrets(t *testing.T) {
	oldRoot, oldList, oldPSQL, oldJournal := logsIncusLogRoot, logsListInstances, supportIdentityPSQL, appLogsJournal
	t.Cleanup(func() {
		logsIncusLogRoot, logsListInstances, supportIdentityPSQL, appLogsJournal = oldRoot, oldList, oldPSQL, oldJournal
	})
	logsIncusLogRoot = t.TempDir()
	logsListInstances = func() ([]logInstance, error) {
		return []logInstance{
			{Name: "app-jelly", OCI: true, AppID: "jelly"},
			{Name: "app-jelly-db", OCI: true, AppID: "jelly"},
			{Name: "app-jelly-extra", OCI: true, AppID: "jellyextra"},
			{Name: "app-other", OCI: true, AppID: "other"},
		}, nil
	}
	supportIdentityPSQL = func(context.Context, string) (string, error) {
		return `[{"u":"margaret","e":"maggie@example.org","n":"Margaret Hale","f":null,"l":null}]`, nil
	}
	appLogsJournal = func(context.Context, *bytes.Buffer, string, int) error {
		t.Fatal("an OCI app read a journal")
		return nil
	}
	for name, text := range map[string]string{
		"app-jelly":    "old line\nmargaret signed in from 192.168.7.31\nauthorization: Bearer abcdefghijklmnop1234\n",
		"app-jelly-db": "database system is ready\n",
		"app-other":    "not this app\n",
	} {
		if err := os.MkdirAll(filepath.Join(logsIncusLogRoot, name), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(logsIncusLogRoot, name, "console.log"), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	parts, err := readAppLogsRedacted(context.Background(), "jelly", 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(parts) != 2 || parts[0].Container != "app-jelly" || parts[0].Role != "main" || parts[1].Role != "db" {
		t.Fatalf("parts = %+v", parts)
	}
	main := parts[0].Text
	if strings.Contains(main, "old line") || strings.Contains(main, "margaret") || strings.Contains(main, "192.168.7.31") ||
		strings.Contains(main, "abcdefghijklmnop1234") {
		t.Fatalf("not redacted or not the newest lines:\n%s", main)
	}
	if !strings.Contains(main, "signed in from") || parts[1].Text != "database system is ready\n" {
		t.Fatalf("text lost: %+v", parts)
	}
	if none, err := readAppLogsRedacted(context.Background(), "missing", 5); err != nil || none != nil {
		t.Fatalf("missing app = %v, %v", none, err)
	}
}

// A container without console output yet says so; the others are still read.
func TestReadAppLogsRedactedNamesAMissingLog(t *testing.T) {
	oldRoot, oldList, oldPSQL := logsIncusLogRoot, logsListInstances, supportIdentityPSQL
	t.Cleanup(func() { logsIncusLogRoot, logsListInstances, supportIdentityPSQL = oldRoot, oldList, oldPSQL })
	logsIncusLogRoot = t.TempDir()
	logsListInstances = func() ([]logInstance, error) { return []logInstance{{Name: "app-new", OCI: true, AppID: "new"}}, nil }
	supportIdentityPSQL = func(context.Context, string) (string, error) { return "[]", nil }
	parts, err := readAppLogsRedacted(context.Background(), "new", 10)
	if err != nil || len(parts) != 1 || !strings.Contains(parts[0].Error, "no console output yet") {
		t.Fatalf("parts = %+v, %v", parts, err)
	}
}

// The app's own generated secrets, the owner's values for its secret inputs and its sign-in client's secret go by
// value, in any shape the app prints them; plain inputs, short values, other apps' values and links stay.
func TestReadAppLogsRedactedRemovesTheAppsStoredValues(t *testing.T) {
	oldRoot, oldData, oldList, oldPSQL, oldAsk := logsIncusLogRoot, appLogsDataRoot, logsListInstances, supportIdentityPSQL, appLogsPSQL
	t.Cleanup(func() {
		logsIncusLogRoot, appLogsDataRoot, logsListInstances, supportIdentityPSQL, appLogsPSQL = oldRoot, oldData, oldList, oldPSQL, oldAsk
	})
	logsIncusLogRoot, appLogsDataRoot = t.TempDir(), t.TempDir()
	logsListInstances = func() ([]logInstance, error) {
		return []logInstance{{Name: "app-wiki", OCI: true, AppID: "wiki"}}, nil
	}
	supportIdentityPSQL = func(context.Context, string) (string, error) { return "[]", nil }
	var asked []string
	appLogsPSQL = func(_ context.Context, database, query string) (string, error) {
		asked = append(asked, database+": "+query)
		switch query {
		case `SELECT to_json(manifest::jsonb->'frozen'->>'manifest') FROM apps WHERE id='wiki'`:
			// The frozen copy (the app's YAML document), after a server warning that shares psql's output.
			document := "id: wiki\ninputs:\n  media_folder:\n    label: Media folder\n  smtp_password:\n    label: SMTP password\n    secret: true\n"
			quoted, _ := json.Marshal(document)
			return "WARNING:  database \"youeye_ui\" has a collation version mismatch\n" + string(quoted) + "\n", nil
		case `SELECT to_json(coalesce(client_secret, '')) FROM identity_clients WHERE client_id='youeye-app-wiki'`:
			return "WARNING:  some notice\n\"oidcclientsecretvalue\"\n", nil
		}
		return "", errors.New("not asked for this")
	}
	write := func(path, value string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	app := filepath.Join(appLogsDataRoot, "app-wiki")
	write(filepath.Join(app, "install.json"), `{"appId":"wiki","ssoSlug":"youeye-app-wiki"}`)
	write(filepath.Join(app, "secrets", "admin_password"), "plainwordsecret\r\n")
	write(filepath.Join(app, "secrets", "db_password"), "p@ss w0rd/with+parts:x")
	write(filepath.Join(app, "secrets", "pin"), "4821")
	write(filepath.Join(app, "secrets", "long"), "AAAAAAbbbbbb")
	write(filepath.Join(app, "secrets", "short_overlap"), "xxAAAAAA")
	write(filepath.Join(app, "inputs", "smtp_password"), "mailboxmagic")
	write(filepath.Join(app, "inputs", "media_folder"), "/media/movies")
	write(filepath.Join(appLogsDataRoot, "app-other", "secrets", "key"), "otherappsvalue")
	if err := os.Symlink(filepath.Join(appLogsDataRoot, "app-other", "secrets", "key"), filepath.Join(app, "inputs", "linked")); err != nil {
		t.Fatal(err)
	}
	dsn := (&url.URL{Scheme: "postgres", User: url.UserPassword("wiki", "p@ss w0rd/with+parts:x"), Host: "db:5432", Path: "/wiki"}).String()
	log := strings.Join([]string{
		"Wiki ready. Sign in as admin with plainwordsecret",
		"connecting to " + dsn,
		"query ?pw=" + url.QueryEscape("p@ss w0rd/with+parts:x") + "&x=1",
		`{"db":"p@ss w0rd\/with+parts:x"}`,
		"mail relay login mailboxmagic accepted",
		"scanning /media/movies",
		"oidc client oidcclientsecretvalue",
		"worker 4821 started",
		"otherappsvalue belongs to another app",
		"overlap xxAAAAAAbbbbbbyy",
		"database system is ready",
	}, "\n") + "\n"
	write(filepath.Join(logsIncusLogRoot, "app-wiki", "console.log"), log)
	parts, err := readAppLogsRedacted(context.Background(), "wiki", 50)
	if err != nil || len(parts) != 1 {
		t.Fatalf("parts = %+v, %v", parts, err)
	}
	got := parts[0].Text
	for _, secret := range []string{"plainwordsecret", "p@ss", "w0rd", "parts", "mailboxmagic", "oidcclientsecretvalue", "AAAAAA", "bbbbbb"} {
		if strings.Contains(got, secret) {
			t.Errorf("%q is still there:\n%s", secret, got)
		}
	}
	for _, kept := range []string{"Wiki ready. Sign in as admin with <removed:secret>", "mail relay login <removed:secret> accepted",
		"scanning /media/movies", "worker 4821 started", "otherappsvalue belongs", "overlap <removed:secret>yy",
		"database system is ready"} {
		if !strings.Contains(got, kept) {
			t.Errorf("%q is missing:\n%s", kept, got)
		}
	}
	// Without the manifest (youeye_ui does not answer, or holds no frozen copy), every input counts as secret; an app's
	// own served manifest (top-level inputs) is never asked.
	for _, ui := range []func() (string, error){
		func() (string, error) { return "", errors.New("down") },
		func() (string, error) { return "null\n", nil },
		func() (string, error) { return `"inputs: [not, a, map]"` + "\n", nil },
	} {
		appLogsPSQL = func(_ context.Context, database, _ string) (string, error) {
			if database == "youeye_ui" {
				return ui()
			}
			return `"oidcclientsecretvalue"` + "\n", nil
		}
		if values, err := appStoredValues(context.Background(), "wiki"); err != nil || !contains(values, "/media/movies") {
			t.Errorf("values without the manifest = %q, %v", values, err)
		}
	}
	// A sign-in client whose secret YouEye ID does not give (asked twice): no logs, an error that says why.
	tries := 0
	appLogsPSQL = func(_ context.Context, database, _ string) (string, error) {
		if database == "youeye_id" {
			tries++
		}
		return "", errors.New("down")
	}
	if parts, err := readAppLogsRedacted(context.Background(), "wiki", 50); !errors.Is(err, errClientSecretUnread) || parts != nil || tries != 2 {
		t.Errorf("client secret unread: parts %+v, err %v, tries %d", parts, err, tries)
	}
	// An app without a sign-in client needs no answer from YouEye ID; one whose client is gone gives nothing more.
	write(filepath.Join(app, "install.json"), `{"appId":"wiki"}`)
	if values, err := appStoredValues(context.Background(), "wiki"); err != nil || !contains(values, "mailboxmagic") {
		t.Errorf("no client = %q, %v", values, err)
	}
	write(filepath.Join(app, "install.json"), `{"appId":"wiki","ssoClientId":"gone-client"}`)
	appLogsPSQL = func(context.Context, string, string) (string, error) { return "\n", nil }
	if _, err := appStoredValues(context.Background(), "wiki"); err != nil {
		t.Errorf("a client with no row: %v", err)
	}
	// An install record that cannot be read may name a client: no logs either.
	write(filepath.Join(app, "install.json"), `{"ssoSlug":`)
	if _, err := appStoredValues(context.Background(), "wiki"); !errors.Is(err, errClientSecretUnread) {
		t.Errorf("a broken install record: %v", err)
	}
	if values, err := appStoredValues(context.Background(), "../app-wiki"); values != nil || err != nil {
		t.Errorf("an app id with a path read %v, %v", values, err)
	}
	for _, query := range asked {
		if strings.Contains(query, "..") {
			t.Errorf("asked %q", query)
		}
	}
}

func contains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

// The client secret is read first, so the limits on all values never leave it out.
func TestAppStoredValuesKeepTheClientSecretPastTheLimits(t *testing.T) {
	oldData, oldAsk := appLogsDataRoot, appLogsPSQL
	t.Cleanup(func() { appLogsDataRoot, appLogsPSQL = oldData, oldAsk })
	appLogsDataRoot = t.TempDir()
	app := filepath.Join(appLogsDataRoot, "app-big")
	if err := os.MkdirAll(filepath.Join(app, "secrets"), 0o700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < storedValueFiles; i++ {
		if err := os.WriteFile(filepath.Join(app, "secrets", fmt.Sprintf("s%03d", i)), []byte(manyLines(i)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(app, "install.json"), []byte(`{"ssoSlug":"youeye-app-big"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	appLogsPSQL = func(_ context.Context, database, _ string) (string, error) {
		if database == "youeye_id" {
			return `"theclientsecret"` + "\n", nil
		}
		return "", errors.New("down")
	}
	values, err := appStoredValues(context.Background(), "big")
	if err != nil || !contains(values, "theclientsecret") {
		t.Fatalf("client secret left out: %v (%d values)", err, len(values))
	}
}

// Removing values is one pass over the text: the most values against the most log a part may hold stays quick.
func TestRemoveStoredValuesIsBounded(t *testing.T) {
	var set storedValueSet
	for i := 0; len(set.list) < storedValueForms && i < 10*storedValueForms; i++ {
		set.add(fmt.Sprintf("value-%06d-%s", i, strings.Repeat("x", 200)))
	}
	values := set.forms()
	line := "an ordinary line of an app's log with value-000123- in it and nothing more\n"
	text := strings.Repeat(line, (4<<20)/len(line)) + values[len(values)-1] + "\n"
	began := time.Now()
	got := removeStoredValues(text, values)
	if took := time.Since(began); took > 3*time.Second {
		t.Errorf("4 MB against %d values took %s", len(values), took)
	}
	if !strings.HasSuffix(got, removedSecret+"\n") || strings.Count(got, removedSecret) != 1 {
		t.Errorf("removed %d values, end %q", strings.Count(got, removedSecret), got[len(got)-40:])
	}
}

// Overlapping and adjacent values go as one stretch; the text around stays.
func TestRemoveStoredValuesMergesOverlaps(t *testing.T) {
	for text, want := range map[string]string{
		"a abcdefgh b":         "a <removed:secret> b",
		"a abcdefghijklmnop b": "a <removed:secret> b",
		"a efghijklmnop b":     "a <removed:secret> b",
		"abcdefghijklmnopq":    "<removed:secret>q",
		"x abcdef abcdef y":    "x <removed:secret> <removed:secret> y",
		"x abcdefabcdefgh y":   "x <removed:secret> y",
		"nothing here":         "nothing here",
	} {
		if got := removeStoredValues(text, []string{"efghijklmnop", "abcdefgh", "abcdef"}); got != want {
			t.Errorf("%q: got %q, want %q", text, got, want)
		}
	}
}

// manyLines: a value of storedValueLines distinct lines, each looked for on its own (so the forms fill up).
func manyLines(file int) string {
	var lines []string
	for line := 0; line < storedValueLines; line++ {
		lines = append(lines, fmt.Sprintf("value/%03d+%03d", file, line))
	}
	return strings.Join(lines, "\n")
}

// A value that repeats its own start against a log of the same letter: still quick (no comparison per place of the
// whole value), and found where it is.
func TestRemoveStoredValuesRepetitiveValue(t *testing.T) {
	value := strings.Repeat("a", 60000) + "b"
	text := strings.Repeat("a", 1<<20) + "b tail"
	began := time.Now()
	got := removeStoredValues(text, []string{value})
	if took := time.Since(began); took > time.Second {
		t.Errorf("took %s", took)
	}
	if !strings.HasSuffix(got, "a"+removedSecret+" tail") || len(got) != len(text)-len(value)+len(removedSecret) {
		t.Errorf("got ...%q (%d bytes)", got[len(got)-40:], len(got))
	}
	// Both ways of looking give the same places.
	values := []string{"efghijklmnop", "abcdefgh", "abcdef", value}
	for _, sample := range []string{"x abcdefghijklmnop abcdef y", text[len(text)-70000:], "abcdefabcdefgh"} {
		one, ok := storedValueSpansOnePass(sample, values)
		if each := storedValueSpansEach(sample, values); !ok || fmt.Sprint(merged(one)) != fmt.Sprint(merged(each)) {
			t.Errorf("%.30q: one pass %v (%v), each %v", sample, merged(one), ok, merged(each))
		}
	}
}

// merged: spans as removeStoredValues joins them.
func merged(spans [][2]int) [][2]int {
	var out [][2]int
	for _, span := range spans {
		if n := len(out); n > 0 && span[0] <= out[n-1][1] {
			out[n-1][1] = max(out[n-1][1], span[1])
			continue
		}
		out = append(out, span)
	}
	return out
}
