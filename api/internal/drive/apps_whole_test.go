package drive

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// More of what an app's folder must never do to someone's files: take one place for two, empty a file it could not see,
// send or give a part as the whole, or mix an old file with a new one.

const inDocs = "/dav/apps/Cloud/Documents/"

func toDocs(name string) string { return "http://example.com" + inDocs + name }

// unmarked answers a download with body alone: no length, and no end but the connection's.
func unmarked(w http.ResponseWriter, body string) {
	conn, _, err := w.(http.Hijacker).Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n"+body)
}

// overHTTP is a page's download over a real connection, which hears of one broken off.
func overHTTP(t *testing.T, b *browser) func(p string) (int, string, error) {
	t.Helper()
	server := httptest.NewServer(b.h)
	t.Cleanup(server.Close)
	return func(p string) (int, string, error) {
		req, _ := http.NewRequest("GET", server.URL+p, nil)
		req.Host = strings.TrimPrefix(testOrigin, "https://")
		for name, value := range b.cookies {
			req.AddCookie(&http.Cookie{Name: name, Value: value})
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, "", err
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		return resp.StatusCode, string(raw), err
	}
}

// waiting is what waits in Anna's Home's Drive folder.
func waiting(t *testing.T) []string {
	t.Helper()
	left, _ := filepath.Glob(filepath.Join(HomePath(annaID), uploadsDir, "*"))
	return left
}

// A move or copy onto the same thing by its other name (".config" is shown as "_.config") is refused before anything
// is deleted.
func TestAppsOnePlaceTwoNames(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	docs := filepath.Join(f.root, "anna", "Documents")
	if rec := do("MKCOL", inDocs+".config", nil); rec.Code != http.StatusCreated {
		t.Fatal(rec.Code)
	}
	if rec := do("PUT", inDocs+".config/a.txt", strings.NewReader("settings")); rec.Code != http.StatusCreated {
		t.Fatal(rec.Code)
	}
	for _, name := range []string{"Report.txt", "report.txt"} {
		_ = os.WriteFile(filepath.Join(docs, name), []byte(name), 0o644)
	}
	d.apps.forgetApp(annaID, "cloud")
	for _, method := range []string{"MOVE", "COPY"} {
		for _, pair := range [][2]string{{"_.config", ".config"}, {".config", "_.config"}, {"_.config/", ".config/"}, {"_.config/a.txt", ".config"},
			{".config", "_.config/deeper"}, {"_.config/a.txt", ".config/a.txt"}, {"report%20(2).txt", "report.txt"}} {
			if rec := do(method, inDocs+pair[0], nil, "Destination", toDocs(pair[1]), "Overwrite", "T"); rec.Code != http.StatusForbidden {
				t.Errorf("%s %s onto %s: %d", method, pair[0], pair[1], rec.Code)
			}
			if raw, _ := os.ReadFile(filepath.Join(docs, ".config", "a.txt")); string(raw) != "settings" {
				t.Fatalf("%s %s onto %s: the folder's file is %q", method, pair[0], pair[1], raw)
			}
			if raw, _ := os.ReadFile(filepath.Join(docs, "report.txt")); string(raw) != "report.txt" {
				t.Fatalf("%s %s onto %s: the file is %q", method, pair[0], pair[1], raw)
			}
		}
	}
	// Beside it is another place.
	if rec := do("MOVE", inDocs+"_.config", nil, "Destination", toDocs("config"), "Overwrite", "T"); rec.Code != http.StatusCreated {
		t.Fatalf("a real move: %d", rec.Code)
	}
	if raw, _ := os.ReadFile(filepath.Join(docs, "config", "a.txt")); string(raw) != "settings" {
		t.Fatalf("moved: %q", raw)
	}
}

const lockBody = `<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>` +
	`<D:locktype><D:write/></D:locktype><D:owner>anna</D:owner></D:lockinfo>`

// A LOCK makes an empty file only where the app has none: not when its folder could not be read for a moment, nor over
// one that came since it was listed.
func TestAppsLockEmptiesNothing(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	docs := filepath.Join(f.root, "anna", "Documents")
	var asked atomic.Int32
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PROPFIND" && asked.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return true
		}
		return false
	}, nil)
	do("LOCK", inDocs+"anna.txt", strings.NewReader(lockBody))
	if raw, _ := os.ReadFile(filepath.Join(docs, "anna.txt")); string(raw) != "the notes of anna" {
		t.Fatalf("a folder that could not be read for a moment: the file is now %q", raw)
	}
	f.hook(nil, nil)
	do("PROPFIND", inDocs, nil, "Depth", "1")
	_ = os.WriteFile(filepath.Join(docs, "phone.txt"), []byte("from the phone"), 0o644)
	if rec := do("LOCK", inDocs+"phone.txt", strings.NewReader(lockBody)); rec.Code != http.StatusConflict || rec.Header().Get("Lock-Token") != "" {
		t.Errorf("a lock on a new name that was taken: %d", rec.Code)
	}
	if raw, _ := os.ReadFile(filepath.Join(docs, "phone.txt")); string(raw) != "from the phone" {
		t.Fatalf("a file that came since it was listed: %q", raw)
	}
	if rec := do("LOCK", inDocs+"new.txt", strings.NewReader(lockBody)); rec.Code != http.StatusCreated {
		t.Fatalf("a new name: %d", rec.Code)
	}
	if raw, err := os.ReadFile(filepath.Join(docs, "new.txt")); err != nil || len(raw) != 0 {
		t.Fatalf("the locked new file: %q %v", raw, err)
	}
	if rec := do("LOCK", "/dav/home/new.txt", strings.NewReader(lockBody)); rec.Code != http.StatusCreated {
		t.Fatalf("a new name in Home: %d", rec.Code)
	}
}

// A new file never goes over one that came in the app since its folder was listed; the next save, which sees it, does.
func TestAppsNewFileOverNothing(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	docs := filepath.Join(f.root, "anna", "Documents")
	v := d.appsService().appsFor(c, c.People[0])
	came := func(name string) {
		t.Helper()
		if _, err := v.List(context.Background(), "Cloud/Documents"); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(docs, name), []byte("from the phone"), 0o644)
	}
	came("list.txt")
	if rec := do("PUT", inDocs+"list.txt", strings.NewReader("mine")); rec.Code != http.StatusConflict {
		t.Errorf("over one it had not seen: %d", rec.Code)
	}
	if raw, _ := os.ReadFile(filepath.Join(docs, "list.txt")); string(raw) != "from the phone" {
		t.Fatalf("the file that came: %q", raw)
	}
	if rec := do("PUT", inDocs+"list.txt", strings.NewReader("mine")); rec.Code >= 300 {
		t.Errorf("the next save: %d", rec.Code)
	}
	if raw, _ := os.ReadFile(filepath.Join(docs, "list.txt")); string(raw) != "mine" {
		t.Fatalf("the next save: %q", raw)
	}

	came("smb.txt")
	home, _ := personHome(c.People[0])
	w, err := openAppWriter(context.Background(), v, home, true, "Cloud/Documents/smb.txt", os.O_RDWR|os.O_CREATE)
	if err != nil {
		t.Fatal(err)
	}
	h := &fuseWriter{w: w, uid: 20001}
	if _, errno := h.Write(context.Background(), []byte("mine"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := h.Flush(context.Background()); errno != syscall.EEXIST {
		t.Errorf("over SMB: %v", errno)
	}
	h.Release(context.Background())
	if raw, _ := os.ReadFile(filepath.Join(docs, "smb.txt")); string(raw) != "from the phone" {
		t.Fatalf("over SMB the file that came is %q", raw)
	}

	// A new file saved twice while it is open.
	home, _ = personHome(c.People[0])
	if w, err = openAppWriter(context.Background(), v, home, true, "Cloud/Documents/twice.txt", os.O_RDWR|os.O_CREATE); err != nil {
		t.Fatal(err)
	}
	h = &fuseWriter{w: w, uid: 20001}
	for i, part := range []string{"one ", "two"} {
		if _, errno := h.Write(context.Background(), []byte(part), int64(i*4)); errno != 0 {
			t.Fatal(errno)
		}
		if errno := h.Fsync(context.Background(), 0); errno != 0 {
			t.Fatalf("save %d: %v", i+1, errno)
		}
	}
	h.Release(context.Background())
	if raw, _ := os.ReadFile(filepath.Join(docs, "twice.txt")); string(raw) != "one two" {
		t.Fatalf("saved twice: %q", raw)
	}
}

// A client that says a file's size first (Windows) and goes away in the middle has nothing sent; nor has one that
// wrote a later part before an earlier one.
func TestAppsHalfWrittenOverSMB(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	v := d.appsService().appsFor(c, c.People[0])
	file := filepath.Join(f.root, "anna", "Documents", "anna.txt")
	open := func() *fuseWriter {
		t.Helper()
		home, _ := personHome(c.People[0])
		w, err := openAppWriter(ctx, v, home, true, "Cloud/Documents/anna.txt", os.O_RDWR|os.O_TRUNC)
		if err != nil {
			t.Fatal(err)
		}
		return &fuseWriter{w: w, uid: 20001}
	}
	write := func(h *fuseWriter, part string, off int64) {
		t.Helper()
		if _, errno := h.Write(ctx, []byte(part), off); errno != 0 {
			t.Fatal(errno)
		}
	}
	kept := func(what string) {
		t.Helper()
		if raw, _ := os.ReadFile(file); string(raw) != "the notes of anna" {
			t.Fatalf("%s: the app has %q", what, raw)
		}
	}
	h := open()
	// (A Linux client's kernel syncs right after it emptied the file, before it writes any of it.)
	if errno := h.Fsync(ctx, 0); errno != 0 {
		t.Errorf("a sync before anything is written: %v", errno)
	}
	kept("a sync before anything is written")
	if err := h.w.Truncate(12); err != nil {
		t.Fatal(err)
	}
	write(h, "half", 0)
	if errno := h.Fsync(ctx, 0); errno != 0 {
		t.Errorf("a sync in the middle: %v", errno)
	}
	if errno := h.Flush(ctx); errno == 0 {
		t.Error("a file half written was closed as a whole one")
	}
	h.Release(ctx)
	kept("a size, then half of it")

	h = open()
	write(h, "last", 8)
	write(h, "half", 0)
	if errno := h.Flush(ctx); errno == 0 {
		t.Error("a file with a part left out was closed as a whole one")
	}
	kept("a later part first")
	// The client is still there: the rest makes it whole.
	write(h, "midd", 4)
	if errno := h.Flush(ctx); errno != 0 {
		t.Fatalf("whole now: %v", errno)
	}
	h.Release(ctx)
	if raw, _ := os.ReadFile(file); string(raw) != "halfmiddlast" {
		t.Fatalf("saved: %q", raw)
	}

	// A file emptied on purpose is empty in the app once it is closed.
	h = open()
	if errno := h.Fsync(ctx, 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := h.Flush(ctx); errno != 0 {
		t.Fatal(errno)
	}
	h.Release(ctx)
	if raw, err := os.ReadFile(file); err != nil || len(raw) != 0 {
		t.Fatalf("emptied: %q, %v", raw, err)
	}

	// A size set too large, then to what was written.
	h = open()
	_ = h.w.Truncate(4096)
	write(h, "short", 0)
	if err := h.w.Truncate(5); err != nil {
		t.Fatal(err)
	}
	if errno := h.Flush(ctx); errno != 0 {
		t.Fatalf("cut to what was written: %v", errno)
	}
	h.Release(ctx)
	if raw, _ := os.ReadFile(file); string(raw) != "short" {
		t.Fatalf("saved: %q", raw)
	}
}

// A copy from an app into Home takes its place only once it is whole: what was there stays when it fails, and nothing
// is left of the copy.
func TestAppsCopyToHomeIsWhole(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	home := HomePath(annaID)
	const photo, photos = "/dav/apps/Photos/All%20photos/beach.jpg", "/dav/apps/Photos/All%20photos"
	reset := func() {
		t.Helper()
		_ = os.RemoveAll(filepath.Join(home, "Album"))
		_ = os.MkdirAll(filepath.Join(home, "Album"), 0o700)
		_ = os.WriteFile(filepath.Join(home, "Album", "mine.txt"), []byte("mine"), 0o600)
		_ = os.WriteFile(filepath.Join(home, "beach.jpg"), []byte("my own beach"), 0o600)
	}
	kept := func(what string) {
		t.Helper()
		if raw, _ := os.ReadFile(filepath.Join(home, "beach.jpg")); string(raw) != "my own beach" {
			t.Fatalf("%s: Home's file is %q", what, raw)
		}
		if raw, _ := os.ReadFile(filepath.Join(home, "Album", "mine.txt")); string(raw) != "mine" {
			t.Fatalf("%s: the file in Home's folder is %q", what, raw)
		}
		if _, err := os.Stat(filepath.Join(home, "new.jpg")); !os.IsNotExist(err) {
			t.Fatalf("%s: a part of the copy is in Home: %v", what, err)
		}
		if left := waiting(t); len(left) != 0 {
			t.Fatalf("%s: left behind: %v", what, left)
		}
	}
	steps := [][2]string{{photo, "beach.jpg"}, {photo, "Album"}, {photos, "Album"}, {photos, "beach.jpg"}, {photo, "new.jpg"}}
	reset()
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if !strings.HasSuffix(r.URL.Path, "/original") {
			return false
		}
		w.Header().Set("Content-Length", "13")
		_, _ = io.WriteString(w, "beach")
		panic(http.ErrAbortHandler)
	})
	for _, step := range steps {
		if rec := do("COPY", step[0], nil, "Destination", "http://example.com/dav/home/"+step[1], "Overwrite", "T"); rec.Code < 400 {
			t.Errorf("a copy of %s cut off: %d", step[0], rec.Code)
		}
		kept("a copy of " + step[0] + " onto " + step[1] + " cut off")
	}
	f.hook(nil, nil)
	old := itemsMax
	itemsMax = 2
	t.Cleanup(func() { itemsMax = old })
	d.apps.forgetApp(annaID, "photos")
	if rec := do("COPY", photos, nil, "Destination", "http://example.com/dav/home/Album", "Overwrite", "T"); rec.Code < 400 {
		t.Errorf("a folder with more than Drive reads: %d", rec.Code)
	}
	kept("a folder with more than Drive reads")
	itemsMax = old
	d.apps.forgetApp(annaID, "photos")
	if rec := do("COPY", photo, nil, "Destination", "http://example.com/dav/home/beach.jpg", "Overwrite", "F"); rec.Code != http.StatusPreconditionFailed {
		t.Errorf("a copy that may not replace: %d", rec.Code)
	}
	if rec := do("COPY", photo, nil, "Destination", "http://example.com/dav/home/None/beach.jpg"); rec.Code != http.StatusConflict {
		t.Errorf("into a folder that is not there: %d", rec.Code)
	}
	kept("copies refused")

	for _, step := range steps {
		reset()
		if rec := do("COPY", step[0], nil, "Destination", "http://example.com/dav/home/"+step[1], "Overwrite", "T"); rec.Code != http.StatusNoContent && rec.Code != http.StatusCreated {
			t.Fatalf("%v: %d", step, rec.Code)
		}
		at, want := filepath.Join(home, step[1]), "beach of anna"
		if step[0] == photos {
			if _, err := os.Stat(filepath.Join(at, "mine.txt")); !os.IsNotExist(err) {
				t.Errorf("%v: the old folder's file is in the new one: %v", step, err)
			}
			at = filepath.Join(at, "beach.jpg")
		}
		raw, err := os.ReadFile(at)
		info, _ := os.Stat(at)
		if err != nil || string(raw) != want || info.Mode().Perm() != 0o600 || info.Sys().(*syscall.Stat_t).Uid != 20001 {
			t.Fatalf("%v: %q %v %v", step, raw, err, info)
		}
		if left := waiting(t); len(left) != 0 {
			t.Fatalf("%v: left behind: %v", step, left)
		}
	}
}

// What came at the destination while a copy was on its way is never replaced by it.
func TestAppsCopyToHomeMeanwhile(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	home := HomePath(annaID)
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/original") {
			_ = os.WriteFile(filepath.Join(home, "new.jpg"), []byte("hers"), 0o600)
			_ = os.MkdirAll(filepath.Join(home, "NewDir"), 0o700)
			_ = os.WriteFile(filepath.Join(home, "NewDir", "thesis.txt"), []byte("hers"), 0o600)
		}
		return false
	})
	for _, step := range [][3]string{{"beach.jpg", "new.jpg", "new.jpg"}, {"", "NewDir", "NewDir/thesis.txt"}} {
		_ = os.RemoveAll(filepath.Join(home, step[1]))
		if rec := do("COPY", "/dav/apps/Photos/All%20photos/"+step[0], nil, "Destination", "http://example.com/dav/home/"+step[1]); rec.Code != http.StatusConflict {
			t.Errorf("onto %s: %d", step[1], rec.Code)
		}
		if raw, _ := os.ReadFile(filepath.Join(home, step[2])); string(raw) != "hers" {
			t.Fatalf("%s is %q", step[2], raw)
		}
		if left := waiting(t); len(left) != 0 {
			t.Fatalf("left behind: %v", left)
		}
	}
}

// A copy or move onto a folder in an app that fails on the way leaves that folder as it was.
func TestAppsReplaceAFolderInAnApp(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	docs := filepath.Join(f.root, "anna", "Documents")
	reset := func() {
		t.Helper()
		_ = os.RemoveAll(docs)
		_ = os.MkdirAll(filepath.Join(docs, "Album"), 0o755)
		_ = os.MkdirAll(filepath.Join(docs, "Other"), 0o755)
		_ = os.WriteFile(filepath.Join(docs, "Album", "mine.txt"), []byte("mine"), 0o644)
		_ = os.WriteFile(filepath.Join(docs, "Other", "o.txt"), []byte("other"), 0o644)
		_ = os.WriteFile(filepath.Join(docs, "anna.txt"), []byte("the notes of anna"), 0o644)
		d.apps.forgetApp(annaID, "cloud")
	}
	puts := 0
	fail := func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PUT" {
			puts++
			if puts%2 == 1 {
				return false
			}
		} else if r.Method != "MOVE" || !strings.Contains(r.URL.Path, "/Other") {
			return false
		}
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusInsufficientStorage)
		return true
	}
	for _, step := range [][3]string{{"COPY", "/dav/apps/Photos/All%20photos", "Album"}, {"COPY", "/dav/apps/Photos/All%20photos", "anna.txt"},
		{"MOVE", inDocs + "Other", "Album"}, {"MOVE", inDocs + "Other", "anna.txt"}} {
		reset()
		puts = 0
		f.hook(fail, nil)
		if rec := do(step[0], step[1], nil, "Destination", toDocs(step[2]), "Overwrite", "T"); rec.Code != http.StatusInsufficientStorage {
			t.Errorf("%v: %d", step, rec.Code)
		}
		f.hook(nil, nil)
		mine, _ := os.ReadFile(filepath.Join(docs, "Album", "mine.txt"))
		notes, _ := os.ReadFile(filepath.Join(docs, "anna.txt"))
		if got := appFiles(t, f); got != "Album,Other,anna.txt" || string(mine) != "mine" || string(notes) != "the notes of anna" {
			t.Fatalf("%v failed: %s, %q, %q", step, got, mine, notes)
		}
		reset()
		if rec := do(step[0], step[1], nil, "Destination", toDocs(step[2]), "Overwrite", "T"); rec.Code != http.StatusNoContent {
			t.Errorf("%v: %d", step, rec.Code)
		}
		want := "Album,Other,anna.txt"
		if step[0] == "MOVE" {
			want = "Album,anna.txt"
		}
		inside, _ := os.ReadDir(filepath.Join(docs, step[2]))
		if got := appFiles(t, f); got != want || len(inside) == 0 || inside[0].Name() == "mine.txt" {
			t.Fatalf("%v: %s, inside %v", step, got, inside)
		}
	}
}

// What was set aside for a copy or move goes back under its own name however that fails, and what others put in its
// place meanwhile stays.
func TestAppsSetAsideGoesBack(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	docs := filepath.Join(f.root, "anna", "Documents")
	reset := func() {
		t.Helper()
		f.hook(nil, nil)
		_ = os.RemoveAll(docs)
		for _, name := range []string{"Album", "Other", ".config"} {
			_ = os.MkdirAll(filepath.Join(docs, name), 0o755)
			_ = os.WriteFile(filepath.Join(docs, name, "in.txt"), []byte(name), 0o644)
		}
		_ = os.WriteFile(filepath.Join(docs, "anna.txt"), []byte("the notes of anna"), 0o644)
		d.apps.forgetApp(annaID, "cloud")
	}
	holds := func(name, want string) {
		t.Helper()
		if raw, _ := os.ReadFile(filepath.Join(docs, name)); string(raw) != want {
			t.Fatalf("%s is %q; there: %s", name, raw, appFiles(t, f))
		}
	}
	answer := func(method, part string, status int) {
		f.hook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method != method || !strings.Contains(r.URL.Path, part) {
				return false
			}
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(status)
			return true
		}, nil)
	}

	// A file onto a folder, refused.
	reset()
	answer("PUT", "", http.StatusInsufficientStorage)
	if rec := do("COPY", inDocs+"anna.txt", nil, "Destination", toDocs("Album"), "Overwrite", "T"); rec.Code != http.StatusInsufficientStorage {
		t.Errorf("a refused file: %d", rec.Code)
	}
	holds("Album/in.txt", "Album")

	// Someone else's file took the place of the folder.
	reset()
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PUT" {
			_ = os.WriteFile(filepath.Join(docs, "Album"), []byte("hers"), 0o644)
		}
		return false
	}, nil)
	if rec := do("COPY", inDocs+"anna.txt", nil, "Destination", toDocs("Album"), "Overwrite", "T"); rec.Code != http.StatusConflict {
		t.Errorf("a name taken meanwhile: %d", rec.Code)
	}
	holds("Album", "hers")
	if kept, _ := filepath.Glob(filepath.Join(docs, "Album (replaced *)", "in.txt")); len(kept) != 1 {
		t.Fatalf("the folder is gone: %s", appFiles(t, f))
	}

	// The move is done, the old folder can't be deleted.
	reset()
	answer("DELETE", "replaced", http.StatusLocked)
	if rec := do("MOVE", inDocs+"Other", nil, "Destination", toDocs("Album"), "Overwrite", "T"); rec.Code != http.StatusNoContent {
		t.Errorf("a move that was done: %d", rec.Code)
	}
	holds("Album/in.txt", "Other")

	// The app renames the folder, and its answer is lost.
	reset()
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "MOVE" && strings.HasSuffix(strings.TrimSuffix(r.URL.Path, "/"), "/Album") {
			to, _ := url.Parse(r.Header.Get("Destination"))
			_ = os.Rename(filepath.Join(docs, "Album"), filepath.Join(docs, path.Base(to.Path)))
			w.WriteHeader(http.StatusGatewayTimeout)
			return true
		}
		if r.Method == "MOVE" && strings.Contains(r.URL.Path, "/Other") {
			w.WriteHeader(http.StatusInsufficientStorage)
			return true
		}
		return false
	}, nil)
	if rec := do("MOVE", inDocs+"Other", nil, "Destination", toDocs("Album"), "Overwrite", "T"); rec.Code != http.StatusInsufficientStorage {
		t.Errorf("a lost answer: %d", rec.Code)
	}
	holds("Album/in.txt", "Album")
	holds("Other/in.txt", "Other")

	// A folder shown under another name keeps its own.
	reset()
	answer("MOVE", "/Other", http.StatusInsufficientStorage)
	if rec := do("MOVE", inDocs+"Other", nil, "Destination", toDocs("_.config"), "Overwrite", "T"); rec.Code != http.StatusInsufficientStorage {
		t.Errorf("a folder shown under another name: %d", rec.Code)
	}
	holds(".config/in.txt", ".config")
	if got := appFiles(t, f); strings.Contains(got, "replaced") {
		t.Errorf("left: %s", got)
	}

	// Its own name is one that Drive can't give: it goes back under the shown one.
	reset()
	_ = os.Rename(filepath.Join(docs, "Album"), filepath.Join(docs, "Al\tbum"))
	d.apps.forgetApp(annaID, "cloud")
	shown := ""
	items, err := d.appsService().appsFor(c, c.People[0]).List(context.Background(), "Cloud/Documents")
	for _, it := range items {
		if strings.HasPrefix(it.Name, "Al") {
			shown = it.Name
		}
	}
	if err != nil || shown == "" || strings.Contains(shown, "\t") {
		t.Fatalf("shown as %q, %v", shown, err)
	}
	answer("MOVE", "/Other", http.StatusInsufficientStorage)
	if rec := do("MOVE", inDocs+"Other", nil, "Destination", toDocs(url.PathEscape(shown)), "Overwrite", "T"); rec.Code != http.StatusInsufficientStorage {
		t.Errorf("a name Drive can't give: %d", rec.Code)
	}
	holds(shown+"/in.txt", "Album")
}

// An app that only takes uploads is sent no empty file for a lock; the file comes with the PUT.
func TestAppsLockInAnUploadFolder(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	sent := 0
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "GET" {
			sent++
		}
		return false
	})
	const file = "/dav/apps/Docs/All%20documents/new.pdf"
	rec := do("LOCK", file, strings.NewReader(lockBody))
	if rec.Code != http.StatusCreated || sent != 0 {
		t.Fatalf("lock: %d, %d sent", rec.Code, sent)
	}
	if rec := do("PUT", file, strings.NewReader("%PDF-1"), "If", "("+rec.Header().Get("Lock-Token")+")"); rec.Code != http.StatusCreated || sent != 1 {
		t.Errorf("put: %d, %d sent", rec.Code, sent)
	}
}

// A download that tells neither its length nor its end, and ends early, is never given as a whole file.
func TestAppsUnmarkedDownload(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	get := overHTTP(t, b)
	const photo = "/api/download?path=/apps/Photos/All%20photos/beach.jpg"
	var body atomic.Value
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/original") {
			unmarked(w, body.Load().(string))
			return true
		}
		return false
	})
	body.Store("beach of anna")
	if code, raw, err := get(photo); code != 200 || raw != "beach of anna" || err != nil {
		t.Fatalf("a whole one: %d %q %v", code, raw, err)
	}
	if rec := do("COPY", "/dav/apps/Photos/All%20photos/beach.jpg", nil, "Destination", "http://example.com/dav/home/whole.jpg"); rec.Code != http.StatusCreated {
		t.Fatalf("a copy of a whole one: %d", rec.Code)
	}
	body.Store("beach")
	if code, raw, err := get(photo); err == nil && code == 200 {
		t.Errorf("one cut off came as a whole file: %q", raw)
	}
	if code, raw, err := get("/api/download?path=/apps/Photos/All%20photos"); err == nil && code == 200 {
		t.Errorf("a zip with one cut off came as a whole one of %d bytes", len(raw))
	}
	code, out := b.json("POST", "/api/copy", map[string]any{"paths": []string{"/apps/Photos/All photos/beach.jpg"}, "to": "/home"})
	if results, _ := out["results"].([]any); code != 200 || len(results) != 1 || results[0].(map[string]any)["error"] == nil {
		t.Errorf("saved to Home: %d %v", code, out)
	}
	if rec := do("COPY", "/dav/apps/Photos/All%20photos/beach.jpg", nil, "Destination", "http://example.com/dav/home/cut.jpg"); rec.Code < 400 {
		t.Errorf("a copy over WebDAV: %d", rec.Code)
	}
	for _, name := range []string{"beach.jpg", "cut.jpg"} {
		if _, err := os.Stat(filepath.Join(HomePath(annaID), name)); !os.IsNotExist(err) {
			t.Errorf("%s is in Home: %v", name, err)
		}
	}
}

// A file listed as empty that is not any more, whose download tells no length, is an error over WebDAV, not an empty
// file a sync client would keep.
func TestAppsNoLongerEmpty(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	docs := filepath.Join(f.root, "anna", "Documents")
	_ = os.WriteFile(filepath.Join(docs, "empty.txt"), nil, 0o644)
	var body atomic.Value
	body.Store("")
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "GET" {
			return false
		}
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		_, _ = io.WriteString(w, body.Load().(string))
		return true
	}, nil)
	if rec := do("GET", inDocs+"empty.txt", nil); rec.Code != 200 || rec.Body.Len() != 0 {
		t.Fatalf("an empty file: %d %q", rec.Code, rec.Body)
	}
	body.Store("written since")
	if rec := do("GET", inDocs+"empty.txt", nil); rec.Code == 200 {
		t.Fatalf("a file written since it was listed: %d %q", rec.Code, rec.Body)
	}
}

// The rest of a download that broke off is given only while the file is the same one (If-Range).
func TestAppsRestOfADownload(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	file := filepath.Join(f.root, "anna", "Documents", "anna.txt")
	for _, how := range []struct {
		what, path, mark string
		get              func(method, path string, body io.Reader, headers ...string) *httptest.ResponseRecorder
	}{
		{"the pages", "/api/download?path=/apps/Cloud/Documents/anna.txt", "Last-Modified", b.do},
		{"WebDAV", inDocs + "anna.txt", "ETag", do},
	} {
		_ = os.WriteFile(file, []byte("the notes of anna"), 0o644)
		_ = os.Chtimes(file, time.Unix(1_700_000_000, 0), time.Unix(1_700_000_000, 0))
		d.apps.forgetApp(annaID, "cloud")
		mark := how.get("GET", how.path, nil).Header().Get(how.mark)
		if mark == "" {
			t.Fatalf("%s: no %s", how.what, how.mark)
		}
		if rec := how.get("GET", how.path, nil, "Range", "bytes=4-", "If-Range", mark); rec.Code != http.StatusPartialContent || rec.Body.String() != "notes of anna" {
			t.Errorf("%s, the same file: %d %q", how.what, rec.Code, rec.Body)
		}
		_ = os.WriteFile(file, []byte("other words here!"), 0o644)
		if rec := how.get("GET", how.path, nil, "Range", "bytes=4-", "If-Range", mark); rec.Code != 200 || rec.Body.String() != "other words here!" {
			t.Errorf("%s, a file changed since: %d %q", how.what, rec.Code, rec.Body)
		}
	}
	// An album's files are listed without a date: nothing says that one is still the same.
	const photo = "/dav/apps/Photos/Albums/Holidays/beach.jpg"
	mark := do("GET", photo, nil).Header().Get("ETag")
	if rec := do("GET", photo, nil, "Range", "bytes=4-", "If-Range", mark); rec.Code != 200 || rec.Body.String() != "beach of anna" {
		t.Errorf("a file without a date (%s): %d %q", mark, rec.Code, rec.Body)
	}
	if rec := b.do("GET", "/api/download?path=/apps/Cloud/Documents/anna.txt", nil, "Range", "bytes=4-", "If-Range", `"something"`); rec.Code != 200 {
		t.Errorf("a mark Drive never gave: %d", rec.Code)
	}
}

// A Home without a byte of room: the upload that went to its app is finished, now and after a restart of Drive.
func TestAppsUploadFromAFullHome(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	smallHome(t, "256k")
	b := signIn(t, d, sub, annaID)
	id := uploadTo(t, b, "/apps/Cloud/Documents", "last.bin", strings.Repeat("x", 100_000))
	filler, err := os.Create(filepath.Join(HomePath(annaID), "filler"))
	if err != nil {
		t.Fatal(err)
	}
	for piece := make([]byte, 4096); err == nil; {
		_, err = filler.Write(piece)
	}
	filler.Close()
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || out["path"] != "/apps/Cloud/Documents/last.bin" {
		t.Fatalf("finish: %d %v", code, out)
	}
	if got := appFiles(t, f); got != "anna.txt,last.bin" {
		t.Fatalf("in the app: %s", got)
	}
	d.finished.Clear() // (a restart)
	for _, call := range [][2]string{{"GET", ""}, {"POST", "/finish"}} {
		if code, out := b.json(call[0], "/api/uploads/"+id+call[1], nil); code != 200 || out["path"] != "/apps/Cloud/Documents/last.bin" {
			t.Fatalf("asked again: %d %v", code, out)
		}
	}

	// The same without an answer from an app that can't be asked: said again after a restart, never sent twice.
	_ = os.Remove(filler.Name())
	var posts atomic.Int32
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "POST" {
			return false
		}
		posts.Add(1)
		_, _ = io.Copy(io.Discard, r.Body)
		panic(http.ErrAbortHandler)
	})
	id = uploadTo(t, b, "/apps/Docs/All documents", "scan.pdf", strings.Repeat("x", 100_000))
	if filler, err = os.Create(filler.Name()); err != nil {
		t.Fatal(err)
	}
	for piece := make([]byte, 4096); err == nil; {
		_, err = filler.Write(piece)
	}
	filler.Close()
	for range 2 {
		if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != http.StatusConflict || out["error"] != "app_unsure" || posts.Load() != 1 {
			t.Fatalf("no answer: %d %v after %d sends", code, out, posts.Load())
		}
		d.sends.mu.Lock()
		d.sends.sentAs = nil // (a restart)
		d.sends.mu.Unlock()
	}
}

// The note of a file an app may have stays as long as an upload's part would; a refused key's first try is not taken
// for a file that arrived.
func TestAppsUnsureIsKeptAndTrue(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "POST" {
			return false
		}
		_, _ = io.Copy(io.Discard, r.Body)
		panic(http.ErrAbortHandler)
	})
	id := uploadTo(t, b, "/apps/Docs/All documents", "scan.pdf", "%PDF-1 scan")
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != http.StatusConflict || out["error"] != "app_unsure" {
		t.Fatalf("no answer: %d %v", code, out)
	}
	home, _ := personHome(c.People[0])
	defer home.root.Close()
	purgeUploads(home, time.Now().Add(uploadKeep-time.Hour))
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != http.StatusConflict || out["error"] != "app_unsure" {
		t.Fatalf("a day later: %d %v", code, out)
	}
	purgeUploads(home, time.Now().Add(uploadKeep+time.Hour))
	if left := waiting(t); len(left) != 0 {
		t.Fatalf("left after the time it is kept: %v", left)
	}

	// The key is refused with the whole file, and the app is gone before the second try.
	id = uploadTo(t, b, "/apps/Docs/All documents", "two.pdf", "%PDF-2 scan")
	f.mu.Lock()
	f.stale[annaID+"/docs"] = true
	f.mu.Unlock()
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "POST" {
			return false
		}
		_, _ = io.Copy(io.Discard, r.Body)
		_ = f.api.Listener.Close()
		w.Header().Set("Connection", "close")
		w.WriteHeader(http.StatusUnauthorized)
		return true
	})
	code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil)
	if code < 400 || out["error"] == "app_unsure" {
		t.Fatalf("a file that never went: %d %v", code, out)
	}
	if code, out := b.json("GET", "/api/uploads/"+id, nil); code != 200 || out["offset"].(float64) != 11 || len(waiting(t)) != 2 {
		t.Fatalf("its part: %d %v %v", code, out, waiting(t))
	}
}
