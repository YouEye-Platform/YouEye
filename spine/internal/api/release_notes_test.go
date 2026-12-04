package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

func notesBody(channel string, lines ...string) string {
	entries := []string{}
	for i, line := range lines {
		entries = append(entries, fmt.Sprintf(`{"line":%q,"version":%q,"sequence":%d,"published_at":"2026-12-01T00:00:00Z","notes":{"en":{"summary":"Notes of %s."}}}`,
			line, line, 1796000000+i, line))
	}
	return fmt.Sprintf(`{"schema":%q,"channel":%q,"published_at":"2026-12-01T00:00:00Z","lines":[%s]}`, releasecache.ReleaseNotesSchema, channel, strings.Join(entries, ","))
}

// releaseNotesHost sends each channel's notes address of testReleaseRepository
// to /<channel> on a local host, through releasecache's real conditional
// fetch. Closing the server makes the host unreachable.
func releaseNotesHost(t *testing.T) (*indexHost, *httptest.Server) {
	t.Helper()
	host := &indexHost{serve: map[string]func(http.ResponseWriter, string){}}
	server := httptest.NewServer(host)
	t.Cleanup(server.Close)
	paths := map[string]string{}
	for _, channel := range releasecache.Channels {
		for _, address := range releasecache.ReleaseNotesURLs(testReleaseRepository, channel) {
			paths[address] = "/" + channel
		}
	}
	client := &http.Client{Transport: roundTripper(func(r *http.Request) (*http.Response, error) {
		path, ok := paths[r.URL.String()]
		if !ok {
			return nil, fmt.Errorf("unexpected address %s", r.URL)
		}
		r = r.Clone(r.Context())
		r.URL, _ = url.Parse(server.URL + path)
		r.Host = r.URL.Host
		return http.DefaultTransport.RoundTrip(r)
	})}
	old := fetchReleaseNotes
	fetchReleaseNotes = func(ctx context.Context, repository, channel string, previous releasecache.ReleaseNotesCopy) (releasecache.ReleaseNotes, releasecache.ReleaseNotesCopy, error) {
		return releasecache.FetchReleaseNotes(ctx, client, repository, channel, previous)
	}
	t.Cleanup(func() { fetchReleaseNotes = old })
	return host, server
}

// notesServer is a server whose copy lives at path (shared by "restarts").
func notesServer(t *testing.T, bootstrap, state, path string) *Server {
	t.Helper()
	s := NewServer("test", config.Default())
	s.coreBootstrapPath, s.coreStatePath, s.releaseNotesPath = bootstrap, state, path
	return s
}

func setChannel(t *testing.T, s *Server, channel string) {
	t.Helper()
	policy := systemupdate.ReleasePolicy{Schema: systemupdate.ReleasePolicySchema, Repository: testReleaseRepository, Channel: channel, CoreManifestSHA256: strings.Repeat("a", 64)}
	if err := systemupdate.SaveReleasePolicy(filepath.Join(s.coreBootstrapPath, "release-policy.json"), policy); err != nil {
		t.Fatal(err)
	}
}

// askNotes is one request; the fetch it starts may still run.
func askNotes(t *testing.T, s *Server) map[string]any {
	t.Helper()
	w := httptest.NewRecorder()
	s.handleReleaseNotes(w, httptest.NewRequest(http.MethodGet, "/api/releases/notes", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	return decodeBody(t, w)
}

// settleNotes waits until no fetch runs.
func settleNotes(s *Server) {
	s.releaseNotes.mu.Lock()
	done := s.releaseNotes.refreshing
	s.releaseNotes.mu.Unlock()
	if done != nil {
		<-done
	}
}

// getNotes is one request, then waits for the fetch it started.
func getNotes(t *testing.T, s *Server) map[string]any {
	t.Helper()
	body := askNotes(t, s)
	settleNotes(s)
	return body
}

// refreshedNotes makes the copy due and answers after the fetch: the request
// that finds it due answers from the copy at once, the next one has the result.
func refreshedNotes(t *testing.T, s *Server) map[string]any {
	t.Helper()
	expireNotes(s)
	getNotes(t, s)
	return askNotes(t, s)
}

func lineNames(body map[string]any) string {
	names := []string{}
	lines, _ := body["lines"].([]any)
	for _, line := range lines {
		names = append(names, line.(map[string]any)["line"].(string))
	}
	return strings.Join(names, ",")
}

func expireNotes(s *Server) {
	s.releaseNotes.mu.Lock()
	s.releaseNotes.expires = time.Now().Add(-time.Second)
	s.releaseNotes.retry = time.Time{}
	s.releaseNotes.mu.Unlock()
}

// Fetched, kept on Data, asked again with If-None-Match, and answered from
// the kept copy after a restart while the host is down.
func TestReleaseNotesFetchKeepAndRestart(t *testing.T) {
	host, server := releaseNotesHost(t)
	bootstrap, state, path := t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "state", "release-notes.json")
	s := notesServer(t, bootstrap, state, path)
	setChannel(t, s, "stable")
	body := notesBody("stable", "0.6.21", "0.6.22")
	host.set("/stable", withETag(body, `"n1"`))

	first := getNotes(t, s)
	if lineNames(first) != "0.6.22,0.6.21" || first["channel"] != "stable" || first["repository"] != testReleaseRepository ||
		first["published_at"] != "2026-12-01T00:00:00Z" || first["fetched_at"] == nil || first["unavailable"] != nil {
		t.Fatal(first)
	}
	checkRequests(t, host, "/stable ")
	kept, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(kept), `"etag":"\"n1\""`) || !strings.Contains(string(kept), `"channel":"stable"`) {
		t.Fatalf("kept copy %s: %v", kept, err)
	}
	info, _ := os.Stat(path)

	// Within the TTL: no request.
	getNotes(t, s)
	checkRequests(t, host)
	// Due: a conditional request, a 304, the same answer, the file untouched.
	if again := refreshedNotes(t, s); lineNames(again) != "0.6.22,0.6.21" || again["fetched_at"] != first["fetched_at"] {
		t.Fatal(again)
	}
	checkRequests(t, host, `/stable "n1"`)
	if after, _ := os.Stat(path); !after.ModTime().Equal(info.ModTime()) {
		t.Fatal("a 304 rewrote the kept copy")
	}

	// A restart: the copy on Data answers at once and is asked about with its ETag.
	restarted := notesServer(t, bootstrap, state, path)
	if again := getNotes(t, restarted); lineNames(again) != "0.6.22,0.6.21" {
		t.Fatal(again)
	}
	checkRequests(t, host, `/stable "n1"`)

	// Another restart with the host down: the copy answers.
	server.Close()
	down := notesServer(t, bootstrap, state, path)
	if again := getNotes(t, down); lineNames(again) != "0.6.22,0.6.21" || again["unavailable"] != nil || again["fetched_at"] != first["fetched_at"] {
		t.Fatal(again)
	}
	if down.releaseNotes.lastErr == nil || down.releaseNotes.failures != 1 || !down.releaseNotes.retry.After(time.Now()) {
		t.Fatal("the failure was not remembered for the back-off")
	}
}

// A changed file replaces the copy; a broken file or a file of another
// channel keeps it; a 404 drops it.
func TestReleaseNotesChangesBrokenAndNotFound(t *testing.T) {
	host, _ := releaseNotesHost(t)
	path := filepath.Join(t.TempDir(), "release-notes.json")
	s := notesServer(t, t.TempDir(), t.TempDir(), path)
	setChannel(t, s, "dev")
	host.set("/dev", withETag(notesBody("dev", "0.6.21"), `"d1"`))
	if body := getNotes(t, s); lineNames(body) != "0.6.21" {
		t.Fatal(body)
	}
	host.set("/dev", withETag(notesBody("dev", "0.6.21", "0.6.22"), `"d2"`))
	if body := refreshedNotes(t, s); lineNames(body) != "0.6.22,0.6.21" {
		t.Fatal(body)
	}
	if kept, _ := os.ReadFile(path); !strings.Contains(string(kept), "0.6.22") {
		t.Fatalf("the new copy was not kept: %s", kept)
	}
	for name, serve := range map[string]func(http.ResponseWriter, string){
		"broken":        withETag(`{"schema":`, `"d3"`),
		"other schema":  withETag(strings.Replace(notesBody("dev", "0.6.23"), ".v1", ".v2", 1), `"d4"`),
		"other channel": withETag(notesBody("alpha", "0.6.23"), `"d5"`),
		"server error":  status(http.StatusInternalServerError),
	} {
		host.set("/dev", serve)
		if body := refreshedNotes(t, s); lineNames(body) != "0.6.22,0.6.21" || body["unavailable"] != nil {
			t.Fatalf("%s: %v", name, body)
		}
	}
	host.set("/dev", nil) // 404
	body := refreshedNotes(t, s)
	if lineNames(body) != "" || body["unavailable"] != nil || body["fetched_at"] != nil {
		t.Fatal(body)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("a 404 kept the copy: %v", err)
	}
	// Still none on the next request, without asking again.
	host.take()
	if body := getNotes(t, s); lineNames(body) != "" || body["unavailable"] != nil {
		t.Fatal(body)
	}
	checkRequests(t, host)
}

// Without a copy, a failing host answers no lines and "unavailable" (never an
// error status), and is not asked again during the back-off.
func TestReleaseNotesUnavailable(t *testing.T) {
	host, _ := releaseNotesHost(t)
	s := notesServer(t, t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "release-notes.json"))
	setChannel(t, s, "beta")
	host.set("/beta", status(http.StatusBadGateway))
	if body := getNotes(t, s); lineNames(body) != "" || body["unavailable"] != true {
		t.Fatal(body)
	}
	checkRequests(t, host, "/beta ")
	if body := getNotes(t, s); body["unavailable"] != true {
		t.Fatal(body)
	}
	checkRequests(t, host)
	host.set("/beta", withETag("{", `"b1"`))
	expireNotes(s)
	if body := getNotes(t, s); body["unavailable"] != true {
		t.Fatal(body)
	}
	// No release policy at all.
	broken := notesServer(t, t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "release-notes.json"))
	if body := getNotes(t, broken); body["unavailable"] != true || lineNames(body) != "" {
		t.Fatal(body)
	}
	w := httptest.NewRecorder()
	s.handleReleaseNotes(w, httptest.NewRequest(http.MethodPost, "/api/releases/notes", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatal(w.Code)
	}
}

// A channel change drops the copy of the old channel, also one found on Data
// after a restart.
func TestReleaseNotesChannelChange(t *testing.T) {
	host, _ := releaseNotesHost(t)
	bootstrap, state, path := t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "release-notes.json")
	s := notesServer(t, bootstrap, state, path)
	setChannel(t, s, "alpha")
	host.set("/alpha", withETag(notesBody("alpha", "0.6.22"), `"a1"`))
	host.set("/stable", status(http.StatusBadGateway))
	if body := getNotes(t, s); lineNames(body) != "0.6.22" {
		t.Fatal(body)
	}
	setChannel(t, s, "stable")
	if body := getNotes(t, s); lineNames(body) != "" || body["unavailable"] != true || body["channel"] != "stable" {
		t.Fatal(body)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("the old channel's copy was kept")
	}

	// A restart after the change: the copy of alpha on Data is dropped too.
	setChannel(t, s, "alpha")
	expireNotes(s)
	if body := getNotes(t, s); lineNames(body) != "0.6.22" {
		t.Fatal(body)
	}
	setChannel(t, s, "stable")
	restarted := notesServer(t, bootstrap, state, path)
	if body := getNotes(t, restarted); lineNames(body) != "" || body["unavailable"] != true {
		t.Fatal(body)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("the old channel's copy survived the restart")
	}
}

// The route is registered beside the index.
func TestReleaseNotesRoute(t *testing.T) {
	host, _ := releaseNotesHost(t)
	s := notesServer(t, t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "release-notes.json"))
	setChannel(t, s, "stable")
	host.set("/stable", withETag(notesBody("stable", "0.6.21"), `"r1"`))
	w := httptest.NewRecorder()
	s.mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/releases/notes", nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"line":"0.6.21"`) {
		t.Fatal(w.Code, w.Body.String())
	}
}

// A caller that gives up does not cancel the fetch: a slow host is no failure
// and starts no back-off, and the next request finds the result.
func TestReleaseNotesFetchOutlivesTheCaller(t *testing.T) {
	s := notesServer(t, t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "release-notes.json"))
	setChannel(t, s, "stable")
	old := fetchReleaseNotes
	fetchReleaseNotes = func(ctx context.Context, _, channel string, _ releasecache.ReleaseNotesCopy) (releasecache.ReleaseNotes, releasecache.ReleaseNotesCopy, error) {
		if err := ctx.Err(); err != nil {
			return releasecache.ReleaseNotes{}, releasecache.ReleaseNotesCopy{}, err
		}
		body := notesBody(channel, "0.6.21")
		notes, err := releasecache.ParseReleaseNotes([]byte(body))
		return notes, releasecache.ReleaseNotesCopy{URL: "https://example.test/notes.json", Raw: []byte(body)}, err
	}
	t.Cleanup(func() { fetchReleaseNotes = old })
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	w := httptest.NewRecorder()
	s.handleReleaseNotes(w, httptest.NewRequest(http.MethodGet, "/api/releases/notes", nil).WithContext(ctx))
	if w.Code != http.StatusOK {
		t.Fatal(w.Code)
	}
	settleNotes(s)
	if s.releaseNotes.lastErr != nil || s.releaseNotes.failures != 0 {
		t.Fatal(s.releaseNotes.lastErr)
	}
	if body := askNotes(t, s); lineNames(body) != "0.6.21" {
		t.Fatal(body)
	}
}

// A slow host never holds a request that has something to show: the copy
// answers at once. Without a copy a request waits a little, then says
// "unavailable". The back-off counts from when the fetch ended.
func TestReleaseNotesSlowHost(t *testing.T) {
	path := filepath.Join(t.TempDir(), "release-notes.json")
	s := notesServer(t, t.TempDir(), t.TempDir(), path)
	setChannel(t, s, "stable")
	release := make(chan struct{})
	var calls atomic.Int32
	old, oldWait := fetchReleaseNotes, releaseNotesWait
	fetchReleaseNotes = func(ctx context.Context, _, channel string, _ releasecache.ReleaseNotesCopy) (releasecache.ReleaseNotes, releasecache.ReleaseNotesCopy, error) {
		if calls.Add(1) > 1 {
			<-release
			return releasecache.ReleaseNotes{}, releasecache.ReleaseNotesCopy{}, errors.New("host down")
		}
		body := notesBody(channel, "0.6.21")
		notes, err := releasecache.ParseReleaseNotes([]byte(body))
		return notes, releasecache.ReleaseNotesCopy{URL: "https://example.test/notes.json", Raw: []byte(body)}, err
	}
	releaseNotesWait = 50 * time.Millisecond
	t.Cleanup(func() { fetchReleaseNotes, releaseNotesWait = old, oldWait })

	if body := getNotes(t, s); lineNames(body) != "0.6.21" {
		t.Fatal(body)
	}
	// Due, and the host hangs: the copy answers at once, twice, with one fetch.
	expireNotes(s)
	started := time.Now()
	for range 2 {
		if body := askNotes(t, s); lineNames(body) != "0.6.21" || body["unavailable"] != nil {
			t.Fatal(body)
		}
	}
	if time.Since(started) > time.Second {
		t.Fatalf("waited %v", time.Since(started))
	}
	for deadline := time.Now().Add(5 * time.Second); calls.Load() < 2 && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	if calls.Load() != 2 {
		t.Fatalf("%d fetches", calls.Load())
	}
	time.Sleep(100 * time.Millisecond)
	ended := time.Now()
	close(release)
	settleNotes(s)
	if s.releaseNotes.failures != 1 || s.releaseNotes.retry.Before(ended.Add(30*time.Second)) {
		t.Fatalf("back-off from the start of the fetch: retry %v, ended %v", s.releaseNotes.retry, ended)
	}

	// Without a copy (another server, nothing on Data) a request waits a little only.
	release = make(chan struct{})
	calls.Store(1)
	fresh := notesServer(t, t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "release-notes.json"))
	setChannel(t, fresh, "stable")
	started = time.Now()
	if body := askNotes(t, fresh); body["unavailable"] != true || time.Since(started) > time.Second {
		t.Fatal(body, time.Since(started))
	}
	close(release)
	settleNotes(fresh)
}
