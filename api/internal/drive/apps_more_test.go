package drive

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A file whose size its app's list does not give (an album's photo here): no size is made up, a range on the pages
// gets the whole file, WebDAV learns the size from the download, and a learnt size is kept.
func TestAppsUnknownSize(t *testing.T) {
	d, c, _, sub := appsDrive(t)
	ctx := context.Background()
	anna := d.appsService().appsFor(c, c.People[0])
	items, err := anna.List(ctx, "Photos/Albums/Holidays")
	if err != nil || len(items) != 1 || items[0].Size != -1 {
		t.Fatalf("the album: %+v %v", items, err)
	}
	body, it, err := anna.Open(ctx, "Photos/Albums/Holidays/beach.jpg", 0)
	if err != nil || it.Size != len64("beach of anna") || !it.told {
		t.Fatalf("learnt size: %+v %v", it, err)
	}
	body.Close()
	if it, err := anna.Stat(ctx, "Photos/Albums/Holidays/beach.jpg"); err != nil || it.Size != len64("beach of anna") {
		t.Fatalf("the size shown after a download: %+v %v", it, err)
	}
	d.apps.mu.Lock()
	learnt := len(d.apps.sizes)
	d.apps.mu.Unlock()
	if learnt != 1 {
		t.Fatalf("sizes kept: %d", learnt)
	}
	// A change in the app forgets what was learnt.
	d.apps.forgetApp(annaID, "photos")
	d.apps.mu.Lock()
	learnt = len(d.apps.sizes)
	d.apps.mu.Unlock()
	if learnt != 0 {
		t.Fatalf("sizes after a change: %d", learnt)
	}
	b := signIn(t, d, sub, annaID)
	code, out := b.json("GET", "/api/files?path=/apps/Photos/Albums/Holidays", nil)
	if e := out["entries"].([]any); code != 200 || e[0].(map[string]any)["size"].(float64) != -1 {
		t.Fatalf("the album on the pages: %d %v", code, out)
	}
	rec := b.do("GET", "/api/download?path=/apps/Photos/Albums/Holidays/beach.jpg", nil, "Range", "bytes=6-7")
	if rec.Code != 200 || rec.Body.String() != "beach of anna" || rec.Header().Get("Content-Length") != "13" {
		t.Fatalf("a range of a file of unknown size: %d %q %v", rec.Code, rec.Body, rec.Header())
	}
	// That download told the size: the next range (a player's) gets its part.
	rec = b.do("GET", "/api/download?path=/apps/Photos/Albums/Holidays/beach.jpg", nil, "Range", "bytes=6-7")
	if rec.Code != http.StatusPartialContent || rec.Body.String() != "of" || rec.Header().Get("Content-Range") != "bytes 6-7/13" {
		t.Fatalf("a range once the size is known: %d %q %v", rec.Code, rec.Body, rec.Header())
	}
	d.apps.forgetApp(annaID, "photos")

	code, dev := control(t, d.controlHandler(), "POST", "/internal/v1/people/"+annaID+"/devices", `{"name":"Laptop"}`)
	if code != http.StatusCreated {
		t.Fatalf("device: %d %v", code, dev)
	}
	login, password := dev["device"].(map[string]any)["login"].(string), dev["password"].(string)
	req := httptest.NewRequest("GET", "/dav/apps/Photos/Albums/Holidays/beach.jpg", nil)
	req.SetBasicAuth(login, password)
	req.Header.Set("Range", "bytes=6-7")
	w := httptest.NewRecorder()
	http.HandlerFunc(d.serveDAV).ServeHTTP(w, req)
	if w.Code != http.StatusPartialContent || w.Body.String() != "of" || w.Header().Get("Content-Range") != "bytes 6-7/13" {
		t.Fatalf("a range over WebDAV: %d %q %v", w.Code, w.Body, w.Header())
	}
	req = httptest.NewRequest("GET", "/dav/apps/Photos/Albums/Holidays/beach.jpg", nil)
	req.SetBasicAuth(login, password)
	w = httptest.NewRecorder()
	http.HandlerFunc(d.serveDAV).ServeHTTP(w, req)
	if w.Code != 200 || w.Body.String() != "beach of anna" {
		t.Fatalf("the whole file over WebDAV: %d %q", w.Code, w.Body)
	}
	// The listing shows the size the download told.
	req = httptest.NewRequest("PROPFIND", "/dav/apps/Photos/Albums/Holidays/", nil)
	req.SetBasicAuth(login, password)
	req.Header.Set("Depth", "1")
	w = httptest.NewRecorder()
	http.HandlerFunc(d.serveDAV).ServeHTTP(w, req)
	if w.Code != http.StatusMultiStatus || !strings.Contains(w.Body.String(), "<D:getcontentlength>13</D:getcontentlength>") {
		t.Fatalf("the listing over WebDAV: %d %s", w.Code, w.Body)
	}
	for h, want := range map[string]int64{"bytes 6-7/13": 13, "bytes 0-0/0": 0, "bytes */13": 13, "bytes 0-1/*": -1, "items 0-1/5": -1} {
		got, ok := rangeTotal(h)
		if !ok {
			got = -1
		}
		if got != want {
			t.Errorf("Content-Range %q: %d, want %d", h, got, want)
		}
	}
}

// A rename onto a file that is there replaces it (as SMB and a Finder save ask) only when asked; a file shown under
// another name is written to under its real one.
func TestAppsOverwrites(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	anna := d.appsService().appsFor(c, c.People[0])
	docs := filepath.Join(f.root, "anna", "Documents")
	if _, err := anna.Put(ctx, "Cloud/Documents", "draft.txt", strings.NewReader("new"), 3, time.Time{}, true); err != nil {
		t.Fatal(err)
	}
	if err := anna.Move(ctx, "Cloud/Documents/draft.txt", "Cloud/Documents/anna.txt", false); err == nil {
		t.Fatal("a move onto a file replaced it")
	}
	if err := anna.MoveOver(ctx, "Cloud/Documents/draft.txt", "Cloud/Documents/anna.txt"); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(docs, "anna.txt")); string(raw) != "new" {
		t.Fatalf("replaced: %q", raw)
	}
	if _, err := os.Stat(filepath.Join(docs, "draft.txt")); !os.IsNotExist(err) {
		t.Fatalf("the old name stays: %v", err)
	}
	// ".hidden" is shown as "_.hidden": a write to that name is a write to the app's ".hidden".
	if _, err := anna.Put(ctx, "Cloud", "_.hidden", strings.NewReader("changed"), 7, time.Time{}, false); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", ".hidden")); string(raw) != "changed" {
		t.Fatalf("the real file: %q", raw)
	}
	if _, err := os.Stat(filepath.Join(f.root, "anna", "_.hidden")); !os.IsNotExist(err) {
		t.Fatalf("a second file made: %v", err)
	}
}

// slowReader gives a few bytes at a time with a pause between (a staged file read as an upload goes is never this
// slow; the app taking it slowly is the same to the call).
type slowReader struct {
	data  []byte
	pause time.Duration
}

func (r *slowReader) ReadAt(p []byte, off int64) (int, error) {
	if off >= int64(len(r.data)) {
		return 0, io.EOF
	}
	time.Sleep(r.pause)
	n := copy(p[:min(len(p), 4)], r.data[off:])
	return n, nil
}

// An upload that takes longer than the call's limit goes on while it moves, and ends when it stops moving.
func TestAppsSlowUpload(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	anna := d.appsService().appsFor(c, c.People[0])
	if _, err := anna.List(ctx, "Cloud/Documents"); err != nil {
		t.Fatal(err)
	}
	oldLimit, oldIdle := appCallLimit, appIdle
	appCallLimit, appIdle = 300*time.Millisecond, 300*time.Millisecond
	t.Cleanup(func() { appCallLimit, appIdle = oldLimit, oldIdle })
	data := []byte(strings.Repeat("slow", 12)) // 12 reads of 4 bytes, 80 ms apart: about a second
	start := time.Now()
	if _, err := anna.Put(ctx, "Cloud/Documents", "slow.txt", &slowReader{data: data, pause: 80 * time.Millisecond}, int64(len(data)), time.Time{}, true); err != nil {
		t.Fatalf("a slow upload: %v after %s", err, time.Since(start))
	}
	if took := time.Since(start); took < appCallLimit {
		t.Fatalf("the upload was not slow: %s", took)
	}
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", "slow.txt")); string(raw) != string(data) {
		t.Fatalf("in the app: %q", raw)
	}
	// An app that stops taking the upload (it reads nothing more): the call ends once nothing moves for appIdle.
	f.mu.Lock()
	f.hang = true
	f.mu.Unlock()
	big := bytes.Repeat([]byte("stuck"), 4<<20)
	start = time.Now()
	_, err := anna.Put(ctx, "Docs/All documents", "stuck.txt", bytes.NewReader(big), int64(len(big)), time.Time{}, true)
	if took := time.Since(start); describe(err) != "unreachable" || took > 3*time.Second {
		t.Fatalf("a stuck upload: %v after %s", err, took)
	}
}

// A listing fetched while the app changed is used once and not kept.
func TestAppsListingAcrossAChange(t *testing.T) {
	s := newAppsService(t.TempDir())
	ctx := context.Background()
	got, err := s.listed(ctx, annaID, "cloud", "Documents", func(context.Context) (appList, error) {
		s.forgetApp(annaID, "cloud")
		return appList{items: []appItem{{Name: "old.txt"}}}, nil
	})
	if err != nil || len(got.items) != 1 {
		t.Fatalf("the listing: %v %v", got, err)
	}
	if _, ok := s.lists[listKey(annaID, "cloud", "Documents")]; ok {
		t.Fatal("a listing from before the change was kept")
	}
	if _, err := s.listed(ctx, annaID, "cloud", "Documents", func(context.Context) (appList, error) {
		return appList{items: []appItem{{Name: "new.txt"}}}, nil
	}); err != nil {
		t.Fatal(err)
	}
	if l, ok := s.lists[listKey(annaID, "cloud", "Documents")]; !ok || l.items[0].Name != "new.txt" {
		t.Fatalf("the listing after: %v", l)
	}
}

// One question to the door per person and app at a time; a request waits for it only as long as its own limit; a
// busy door is asked again only after a few seconds; an answer from before a reload is not kept.
func TestDoorQuestions(t *testing.T) {
	dir := t.TempDir()
	token := strings.Repeat("d", 48)
	if err := os.WriteFile(filepath.Join(dir, DoorTokenFile), []byte(token+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := newDoorClient(dir)
	var asks atomic.Int32
	release := make(chan struct{})
	var once sync.Once
	var askMu sync.Mutex
	var onAsk func()
	door := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asks.Add(1)
		askMu.Lock()
		hook := onAsk
		askMu.Unlock()
		if hook != nil {
			hook()
		}
		<-release
		writeJSON(w, 200, map[string]string{"reason": "no_key"})
	}))
	t.Cleanup(func() { once.Do(func() { close(release) }); door.Close() })

	first := make(chan error, 1)
	go func() { _, err := c.key(context.Background(), door.URL, "cloud", annaID, false); first <- err }()
	for asks.Load() == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	short, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := c.key(short, door.URL, "cloud", annaID, false); describe(err) != "busy" || time.Since(start) > 2*time.Second {
		t.Fatalf("a wait past its limit: %v after %s", err, time.Since(start))
	}
	once.Do(func() { close(release) })
	if err := <-first; describe(err) != "no_key" {
		t.Fatalf("the first question: %v", err)
	}
	if _, err := c.key(context.Background(), door.URL, "cloud", annaID, false); describe(err) != "no_key" || asks.Load() != 1 {
		t.Fatalf("kept: %v after %d asks", err, asks.Load())
	}

	// A door that can't be reached: busy, kept for a few seconds only.
	now := time.Now()
	c.now = func() time.Time { return now }
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	if _, err := c.key(context.Background(), gone.URL, "docs", annaID, false); describe(err) != "busy" {
		t.Fatalf("no door: %v", err)
	}
	if e, ok := c.cached(doorCacheKey(annaID, "docs"), false); !ok || e.state.Reason != "busy" {
		t.Fatal("busy not kept")
	}
	now = now.Add(doorRetryKeep)
	if _, ok := c.cached(doorCacheKey(annaID, "docs"), false); ok {
		t.Fatal("busy kept too long")
	}

	// A reload while the door answers: the answer is used, not kept.
	askMu.Lock()
	onAsk = func() { c.keep(&Config{}) }
	askMu.Unlock()
	if _, err := c.key(context.Background(), door.URL, "photos", annaID, false); describe(err) != "no_key" {
		t.Fatalf("across a reload: %v", err)
	}
	if _, ok := c.cached(doorCacheKey(annaID, "photos"), false); ok {
		t.Fatal("an answer from before the reload was kept")
	}
}
