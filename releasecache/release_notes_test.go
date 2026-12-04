package releasecache

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// The shared sample (also read by the Control Panel's tests): two valid
// lines, newest first; the invalid line and the invalid language skipped; the
// unknown key ignored.
func TestParseReleaseNotesSample(t *testing.T) {
	raw, err := os.ReadFile("testdata/release-notes.json")
	if err != nil {
		t.Fatal(err)
	}
	notes, err := ParseReleaseNotes(raw)
	if err != nil {
		t.Fatal(err)
	}
	if notes.Schema != ReleaseNotesSchema || notes.Channel != "stable" || len(notes.Lines) != 2 {
		t.Fatalf("%+v", notes)
	}
	if notes.Lines[0].Line != "0.6.22" || notes.Lines[1].Line != "0.6.21" {
		t.Fatalf("lines not newest first: %s, %s", notes.Lines[0].Line, notes.Lines[1].Line)
	}
	older := notes.Lines[1]
	if older.Version != "0.6.21" || older.Sequence != 1796100000 || older.InternalCount != 4 || len(older.Notes) != 3 {
		t.Fatalf("%+v", older)
	}
	if got := older.Notes["de"].Fixed; len(got) != 1 || !strings.HasPrefix(got[0], "Eine umbenannte Box") {
		t.Fatalf("de fixed = %q", got)
	}
	newer := notes.Lines[0]
	if _, ok := newer.Notes["Not a language"]; ok || len(newer.Notes) != 3 {
		t.Fatalf("invalid language kept: %v", newer.Notes)
	}
	if newer.Notes["en"].Improved == nil {
		t.Fatal("an empty kind must stay a list")
	}
	// A null language is no language (0.6.21's fr); a null English fails its line (0.6.20).
	if _, ok := older.Notes["fr"]; ok {
		t.Fatalf("a null language kept: %+v", older.Notes["fr"])
	}
	all := strings.Join(notes.Skipped, "\n")
	if len(notes.Skipped) != 4 || !strings.Contains(all, "0.6.24-dev.1") || !strings.Contains(all, `line 0.6.21: language "fr"`) ||
		!strings.Contains(all, "line 0.6.20: English notes are not valid") {
		t.Fatalf("skipped = %q", notes.Skipped)
	}
	// What Spine hands on keeps every list a list.
	out, _ := json.Marshal(notes)
	if strings.Contains(string(out), "null") || strings.Contains(string(out), "publisher_hint") {
		t.Fatalf("%s", out)
	}
}

func notesFile(lines ...string) string {
	return `{"schema":"youeye.release-notes.v1","channel":"dev","published_at":"2026-12-01T00:00:00Z","lines":[` + strings.Join(lines, ",") + `]}`
}

func notesLine(line, version, en string) string {
	return `{"line":"` + line + `","version":"` + version + `","sequence":1796000000,"published_at":"2026-12-01T00:00:00Z","notes":{"en":` + en + `}}`
}

func TestParseReleaseNotesRules(t *testing.T) {
	ok := `{"summary":"Plain text."}`
	long := func(n int) string { return strings.Repeat("ä", n) }
	entries := func(n int) string {
		list := make([]string, n)
		for i := range list {
			list[i] = `"x"`
		}
		return "[" + strings.Join(list, ",") + "]"
	}
	for _, c := range []struct {
		name string
		line string
		keep bool
	}{
		{"valid", notesLine("0.6.22", "0.6.22-dev.3", ok), true},
		{"internal only", notesLine("0.6.22", "0.6.22", `{"summary":""}`), true},
		{"summary at the limit", notesLine("0.6.22", "0.6.22", `{"summary":"`+long(400)+`"}`), true},
		{"summary too long", notesLine("0.6.22", "0.6.22", `{"summary":"`+long(401)+`"}`), false},
		{"entry at the limit", notesLine("0.6.22", "0.6.22", `{"summary":"","new":["`+long(300)+`"]}`), true},
		{"entry too long", notesLine("0.6.22", "0.6.22", `{"summary":"","new":["`+long(301)+`"]}`), false},
		{"50 entries", notesLine("0.6.22", "0.6.22", `{"summary":"","fixed":`+entries(50)+`}`), true},
		{"51 entries", notesLine("0.6.22", "0.6.22", `{"summary":"","fixed":`+entries(51)+`}`), false},
		{"empty entry", notesLine("0.6.22", "0.6.22", `{"summary":"","fixed":[" "]}`), false},
		{"line break", notesLine("0.6.22", "0.6.22", `{"summary":"one\ntwo"}`), false},
		{"no English", `{"line":"0.6.22","version":"0.6.22","sequence":1,"published_at":"2026-12-01T00:00:00Z","notes":{"de":` + ok + `}}`, false},
		{"version of another line", notesLine("0.6.22", "0.6.21", ok), false},
		{"line with a suffix", notesLine("0.6.22-dev.1", "0.6.22-dev.1", ok), false},
		{"no sequence", `{"line":"0.6.22","version":"0.6.22","published_at":"2026-12-01T00:00:00Z","notes":{"en":` + ok + `}}`, false},
		{"no published_at", `{"line":"0.6.22","version":"0.6.22","sequence":1,"notes":{"en":` + ok + `}}`, false},
		{"negative internal count", `{"line":"0.6.22","version":"0.6.22","sequence":1,"published_at":"2026-12-01T00:00:00Z","internal_count":-1,"notes":{"en":` + ok + `}}`, false},
		{"not an object", `"0.6.22"`, false},
		{"null English", notesLine("0.6.22", "0.6.22", `null`), false},
		{"English a list", notesLine("0.6.22", "0.6.22", `[]`), false},
		{"null German", `{"line":"0.6.22","version":"0.6.22","sequence":1,"published_at":"2026-12-01T00:00:00Z","notes":{"en":` + ok + `,"de":null}}`, true},
	} {
		notes, err := ParseReleaseNotes([]byte(notesFile(c.line)))
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if kept := len(notes.Lines) == 1; kept != c.keep {
			t.Errorf("%s: kept %v, skipped %q", c.name, kept, notes.Skipped)
		}
	}
	// Times are handed on in UTC with a dot fraction, whatever form the file used.
	notes, _ := ParseReleaseNotes([]byte(strings.Replace(notesFile(strings.Replace(notesLine("0.6.22", "0.6.22", ok), "2026-12-01T00:00:00Z", "2026-12-01T10:00:00,5+02:00", 1)),
		`"published_at":"2026-12-01T00:00:00Z"`, `"published_at":"2026-12-01T00:00:00+24:00"`, 1)))
	if len(notes.Lines) != 1 || notes.Lines[0].PublishedAt != "2026-12-01T08:00:00.5Z" || notes.PublishedAt != "2026-11-30T00:00:00Z" {
		t.Fatalf("%+v %q", notes, notes.Skipped)
	}
	// A null language is dropped and named; the line stays.
	notes, _ = ParseReleaseNotes([]byte(notesFile(`{"line":"0.6.22","version":"0.6.22","sequence":1,"published_at":"2026-12-01T00:00:00Z","notes":{"en":` + ok + `,"de":null}}`)))
	if _, kept := notes.Lines[0].Notes["de"]; kept || len(notes.Skipped) != 1 {
		t.Fatalf("%+v %q", notes.Lines[0].Notes, notes.Skipped)
	}
	// A duplicate line: the first is kept.
	notes, _ = ParseReleaseNotes([]byte(notesFile(notesLine("0.6.22", "0.6.22-dev.1", `{"summary":"first"}`), notesLine("0.6.22", "0.6.22-dev.2", `{"summary":"second"}`))))
	if len(notes.Lines) != 1 || notes.Lines[0].Notes["en"].Summary != "first" {
		t.Fatalf("%+v", notes)
	}
	// Language codes.
	for code, want := range map[string]bool{"en": true, "de": true, "pt-BR": true, "zh-Hant": true, "es-419": true, "zh-Hant-TW": true,
		"EN": false, "pt_BR": false, "pt-br": false, "e": false, "english": false, "": false} {
		if ValidReleaseNotesLanguage(code) != want {
			t.Errorf("language %q: want %v", code, want)
		}
	}
}

func TestParseReleaseNotesRefusesTheFile(t *testing.T) {
	for name, raw := range map[string]string{
		"empty":           "",
		"not JSON":        "notes",
		"other schema":    strings.Replace(notesFile(), "release-notes.v1", "release-notes.v2", 1),
		"unknown channel": strings.Replace(notesFile(), `"dev"`, `"nightly"`, 1),
		"no published_at": strings.Replace(notesFile(), "2026-12-01T00:00:00Z", "yesterday", 1),
		"too large":       notesFile() + strings.Repeat(" ", ReleaseNotesLimit),
	} {
		if _, err := ParseReleaseNotes([]byte(raw)); err == nil {
			t.Errorf("%s: read", name)
		}
	}
}

func TestReleaseNotesURLs(t *testing.T) {
	if got := ReleaseNotesURLs(OfficialRepository, "stable"); len(got) != 2 || got[0] != "https://releases.youeye.me/v1/notes/stable.json" ||
		got[1] != OfficialRepository+"/releases/download/channel-stable/notes.json" {
		t.Fatal(got)
	}
	if got := ReleaseNotesURLs(OfficialRepository, "alpha"); len(got) != 1 {
		t.Fatal(got)
	}
	if got := ReleaseNotesURLs("https://forge.example/owner/YouEye", "beta"); len(got) != 1 || got[0] != "https://forge.example/owner/YouEye/releases/download/channel-beta/notes.json" {
		t.Fatal(got)
	}
}

func TestFetchReleaseNotes(t *testing.T) {
	host := &indexHost{serve: map[string]func(http.ResponseWriter, string){}}
	server := httptest.NewServer(host)
	defer server.Close()
	targets := []string{server.URL + "/a", server.URL + "/b"}
	ctx := context.Background()
	body := notesFile(notesLine("0.6.22", "0.6.22-dev.1", `{"summary":"x"}`))

	// The first address 404, the second serves it.
	host.set("/b", withETag(body, `"v1"`))
	notes, kept, err := fetchReleaseNotesFrom(ctx, server.Client(), targets, "dev", ReleaseNotesCopy{})
	if err != nil || len(notes.Lines) != 1 || kept.URL != targets[1] || kept.ETag != `"v1"` || string(kept.Raw) != body {
		t.Fatal(notes, kept, err)
	}
	checkRequests(t, host, "/a ", "/b ")

	// Asked again with the copy: a 304 answers it.
	notes, kept, err = fetchReleaseNotesFrom(ctx, server.Client(), targets, "dev", kept)
	if err != nil || len(notes.Lines) != 1 || string(kept.Raw) != body || kept.ETag != `"v1"` {
		t.Fatal(notes, kept, err)
	}
	checkRequests(t, host, "/a ", `/b "v1"`)

	// Every address 404: the channel has no notes.
	host.set("/b", nil)
	if _, _, err = fetchReleaseNotesFrom(ctx, server.Client(), targets, "dev", kept); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	// One 404 and one failure: not "no notes".
	host.set("/b", answerStatus(http.StatusBadGateway))
	if _, _, err = fetchReleaseNotesFrom(ctx, server.Client(), targets, "dev", kept); err == nil || errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	// A broken file, and a file of another channel.
	host.set("/b", withETag("{", `"v2"`))
	if _, _, err = fetchReleaseNotesFrom(ctx, server.Client(), targets, "dev", ReleaseNotesCopy{}); !errors.Is(err, ErrInvalidReleaseNotes) {
		t.Fatal(err)
	}
	host.set("/b", withETag(strings.Replace(body, `"dev"`, `"alpha"`, 1), `"v3"`))
	if _, _, err = fetchReleaseNotesFrom(ctx, server.Client(), targets, "dev", ReleaseNotesCopy{}); !errors.Is(err, ErrInvalidReleaseNotes) {
		t.Fatal(err)
	}
	// Larger than the limit.
	host.set("/b", withETag(body+strings.Repeat(" ", ReleaseNotesLimit), `"v4"`))
	if _, _, err = fetchReleaseNotesFrom(ctx, server.Client(), targets, "dev", ReleaseNotesCopy{}); err == nil {
		t.Fatal("a file over the limit was read")
	}
	// The host down.
	server.Close()
	if _, _, err = fetchReleaseNotesFrom(ctx, server.Client(), targets, "dev", kept); err == nil || errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}
