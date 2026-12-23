package drive

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/webdav"
)

// What an app's folder must never do to someone's files: replace a good one with a part of another, keep a copy too
// many, give a file cut off as a whole one, lose one behind its name, or delete what nobody asked to delete.

// davClient calls Drive's WebDAV with a device password of Anna's.
func davClient(t *testing.T, d *Drive, c *Config) func(method, path string, body io.Reader, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	code, out := control(t, d.controlHandler(), "POST", "/internal/v1/people/"+c.People[0].ID+"/devices", `{"name":"Laptop"}`)
	if code != http.StatusCreated {
		t.Fatalf("device: %d %v", code, out)
	}
	login, password := out["device"].(map[string]any)["login"].(string), out["password"].(string)
	return func(method, path string, body io.Reader, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, body)
		req.SetBasicAuth(login, password)
		for i := 0; i+1 < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		d.serveDAV(rec, req)
		return rec
	}
}

// smallHome puts Anna's Home on a disk of its own with size bytes.
func smallHome(t *testing.T, size string) {
	t.Helper()
	home := HomePath(annaID)
	if err := syscall.Mount("tmpfs", home, "tmpfs", 0, "size="+size); err != nil {
		t.Skipf("no tmpfs can be mounted here: %v", err)
	}
	t.Cleanup(func() { _ = syscall.Unmount(home, syscall.MNT_DETACH) })
	if err := os.Chown(home, 20001, 20001); err != nil {
		t.Fatal(err)
	}
}

// cutReader gives data, then an error (a client gone in the middle of its upload).
type cutReader struct{ r io.Reader }

func (c cutReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

// A save that does not fit in the person's Home, or arrives only in part, leaves the app's file as it was.
func TestAppsFailedSaveKeepsTheFile(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	smallHome(t, "256k")
	do := davClient(t, d, c)
	var puts atomic.Int32
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PUT" || r.Method == "DELETE" {
			puts.Add(1)
		}
		return false
	}, nil)
	docs := filepath.Join(f.root, "anna", "Documents")
	kept := func(what string) {
		t.Helper()
		if raw, _ := os.ReadFile(filepath.Join(docs, "anna.txt")); string(raw) != "the notes of anna" {
			t.Fatalf("%s: the app's file is now %d bytes", what, len(raw))
		}
		if n := puts.Load(); n != 0 {
			t.Fatalf("%s: %d changes reached the app", what, n)
		}
		if left, _ := filepath.Glob(filepath.Join(HomePath(annaID), uploadsDir, "*")); len(left) != 0 {
			t.Fatalf("%s: left in Home: %v", what, left)
		}
	}
	big := bytes.Repeat([]byte("x"), 400_000)
	if rec := do("PUT", "/dav/apps/Cloud/Documents/anna.txt", bytes.NewReader(big)); rec.Code != http.StatusInsufficientStorage {
		t.Errorf("a PUT past the Home's room: %d", rec.Code)
	}
	kept("a PUT past the Home's room")
	if rec := do("PUT", "/dav/apps/Cloud/Documents/anna.txt", cutReader{strings.NewReader("half")}); rec.Code < 400 {
		t.Errorf("a PUT cut off: %d", rec.Code)
	}
	kept("a PUT cut off")

	// A copy onto it, from an app whose download breaks off, and one that does not fit.
	var body atomic.Value
	body.Store("")
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PUT" || r.Method == "DELETE" {
			puts.Add(1)
		}
		return false
	}, func(w http.ResponseWriter, r *http.Request) bool {
		if !strings.HasSuffix(r.URL.Path, "/original") {
			return false
		}
		switch body.Load() {
		case "cut":
			w.Header().Set("Content-Length", "400000")
			_, _ = w.Write(big[:1000])
			panic(http.ErrAbortHandler)
		case "big":
			_, _ = w.Write(big)
		default:
			return false
		}
		return true
	})
	for _, how := range []string{"cut", "big"} {
		body.Store(how)
		rec := do("COPY", "/dav/apps/Photos/All%20photos/beach.jpg", nil, "Destination", "http://example.com/dav/apps/Cloud/Documents/anna.txt")
		if rec.Code < 400 {
			t.Errorf("a copy over it (%s): %d", how, rec.Code)
		}
		kept("a copy over it (" + how + ")")
	}

	// Over SMB: the writes past the room fail, and so does the close; nothing is sent.
	v := d.appsService().appsFor(c, c.People[0])
	home, ok := personHome(c.People[0])
	if !ok {
		t.Fatal("no Home")
	}
	w, err := openAppWriter(context.Background(), v, home, true, "Cloud/Documents/anna.txt", os.O_RDWR|os.O_TRUNC)
	if err != nil {
		t.Fatal(err)
	}
	h := &fuseWriter{w: w, uid: 20001}
	ctx := context.Background()
	failed := false
	for off := 0; off < len(big); off += 65536 {
		if _, errno := h.Write(ctx, big[off:min(off+65536, len(big))], int64(off)); errno != 0 {
			failed = failed || errno == syscall.ENOSPC
		}
	}
	if !failed {
		t.Error("every write past the room succeeded")
	}
	if errno := h.Flush(ctx); errno != syscall.ENOSPC {
		t.Errorf("the close after a failed write: %v", errno)
	}
	if errno := h.Fsync(ctx, 0); errno != syscall.ENOSPC {
		t.Errorf("a sync after a failed write: %v", errno)
	}
	h.Release(ctx)
	kept("a save over SMB past the room")

	// One that fits is saved.
	if rec := do("PUT", "/dav/apps/Cloud/Documents/anna.txt", strings.NewReader("new notes")); rec.Code != http.StatusCreated && rec.Code != http.StatusNoContent {
		t.Fatalf("a PUT that fits: %d", rec.Code)
	}
	if raw, _ := os.ReadFile(filepath.Join(docs, "anna.txt")); string(raw) != "new notes" {
		t.Fatalf("saved: %q", raw)
	}
}

// A COPY or MOVE onto a file replaces it only once the new one is there: a refusal leaves the old one.
func TestAppsReplaceOverWebDAV(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	docs := filepath.Join(f.root, "anna", "Documents")
	if rec := do("PUT", "/dav/home/new.txt", strings.NewReader("from home")); rec.Code != http.StatusCreated {
		t.Fatalf("in Home: %d", rec.Code)
	}
	if rec := do("PUT", "/dav/apps/Cloud/Documents/draft.txt", strings.NewReader("a draft")); rec.Code != http.StatusCreated {
		t.Fatalf("in the app: %d", rec.Code)
	}
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PUT" || r.Method == "MOVE" || r.Method == "COPY" {
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusForbidden)
			return true
		}
		return false
	}, nil)
	to := []string{"Destination", "http://example.com/dav/apps/Cloud/Documents/anna.txt", "Overwrite", "T"}
	for _, step := range [][]string{{"COPY", "/dav/home/new.txt"}, {"MOVE", "/dav/apps/Cloud/Documents/draft.txt"}, {"COPY", "/dav/apps/Cloud/Documents/draft.txt"}} {
		if rec := do(step[0], step[1], nil, to...); rec.Code != http.StatusForbidden {
			t.Errorf("%v refused by the app: %d", step, rec.Code)
		}
		if raw, _ := os.ReadFile(filepath.Join(docs, "anna.txt")); string(raw) != "the notes of anna" {
			t.Fatalf("%v refused by the app: the file there is now %q", step, raw)
		}
	}
	f.hook(nil, nil)
	if rec := do("MOVE", "/dav/apps/Cloud/Documents/draft.txt", nil, to[0], to[1], "Overwrite", "F"); rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("a move that may not replace: %d", rec.Code)
	}
	for _, step := range [][]string{{"COPY", "/dav/home/new.txt", "from home"}, {"MOVE", "/dav/apps/Cloud/Documents/draft.txt", "a draft"}} {
		if rec := do(step[0], step[1], nil, to...); rec.Code >= 300 {
			t.Fatalf("%v: %d", step, rec.Code)
		}
		if raw, _ := os.ReadFile(filepath.Join(docs, "anna.txt")); string(raw) != step[2] {
			t.Fatalf("%v: %q", step, raw)
		}
	}
	if _, err := os.Stat(filepath.Join(docs, "draft.txt")); !os.IsNotExist(err) {
		t.Fatalf("the moved file stays: %v", err)
	}
}

// uploadTo sends a whole file in one piece and gives its id, ready to finish.
func uploadTo(t *testing.T, b *browser, dir, name, body string) string {
	t.Helper()
	code, out := b.json("POST", "/api/uploads", map[string]any{"path": dir, "name": name, "size": len(body)})
	if code != http.StatusCreated {
		t.Fatalf("upload start: %d %v", code, out)
	}
	id := out["id"].(string)
	if rec := b.do("PUT", "/api/uploads/"+id, strings.NewReader(body), "Upload-Offset", "0"); rec.Code != 200 {
		t.Fatalf("piece: %d %s", rec.Code, rec.Body)
	}
	return id
}

func setFinishWait(t *testing.T, wait time.Duration) {
	old := appFinishWait
	appFinishWait = wait
	t.Cleanup(func() { appFinishWait = old })
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("not in 10 seconds: %s", what)
		}
	}
}

func appFiles(t *testing.T, f *fakeApps) string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(f.root, "anna", "Documents"))
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return strings.Join(out, ",")
}

// An app that takes longer than a page waits gets the file once: the finishes given up join the one send.
func TestAppsUploadOutlivesThePage(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	setFinishWait(t, 50*time.Millisecond)
	b := signIn(t, d, sub, annaID)
	var puts atomic.Int32
	release := make(chan struct{})
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PUT" {
			puts.Add(1)
			<-release
		}
		return false
	}, nil)
	id := uploadTo(t, b, "/apps/Cloud/Documents", "video.mp4", "a long video")
	for i := range 3 {
		code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil)
		if code != http.StatusConflict || out["error"] != "busy" || out["sending"] != true {
			t.Fatalf("finish %d while it is sent: %d %v", i, code, out)
		}
	}
	// Two at once, and a page that gives up in the middle.
	ctx, giveUp := context.WithCancel(context.Background())
	giveUp()
	req := httptest.NewRequest("POST", testOrigin+"/api/uploads/"+id+"/finish", nil).WithContext(ctx)
	for name, value := range b.cookies {
		req.AddCookie(&http.Cookie{Name: name, Value: value})
	}
	req.Header.Set("Origin", testOrigin)
	req.Header.Set("X-Drive-CSRF", b.csrf)
	b.h.ServeHTTP(httptest.NewRecorder(), req)
	if code, out := b.json("GET", "/api/uploads/"+id, nil); code != 200 || out["offset"].(float64) != 12 || out["path"] != nil {
		t.Fatalf("where it stands: %d %v", code, out)
	}
	close(release)
	var out map[string]any
	eventually(t, "the finish", func() bool {
		var code int
		code, out = b.json("POST", "/api/uploads/"+id+"/finish", nil)
		return code == 200
	})
	if out["path"] != "/apps/Cloud/Documents/video.mp4" || puts.Load() != 1 || appFiles(t, f) != "anna.txt,video.mp4" {
		t.Fatalf("finished as %v after %d sends: %s", out, puts.Load(), appFiles(t, f))
	}
	// Asked once more: the same file.
	if code, again := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || again["path"] != out["path"] {
		t.Fatalf("asked again: %d %v", code, again)
	}
	if left, _ := filepath.Glob(filepath.Join(HomePath(annaID), uploadsDir, "*.part")); len(left) != 0 {
		t.Fatalf("parts left: %v", left)
	}
}

// A send that fails while nobody waits is told to the next finish, once.
func TestAppsUploadFailureIsHeard(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	setFinishWait(t, 50*time.Millisecond)
	b := signIn(t, d, sub, annaID)
	var puts atomic.Int32
	release := make(chan struct{})
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PUT" && puts.Add(1) == 1 {
			<-release
			w.WriteHeader(http.StatusInsufficientStorage)
			return true
		}
		return false
	}, nil)
	id := uploadTo(t, b, "/apps/Cloud/Documents", "full.txt", "too much")
	if code, _ := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != http.StatusConflict {
		t.Fatalf("while it is sent: %d", code)
	}
	close(release)
	eventually(t, "the send's end", func() bool {
		d.sends.mu.Lock()
		defer d.sends.mu.Unlock()
		for _, s := range d.sends.m {
			return !s.ended.IsZero()
		}
		return false
	})
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != http.StatusInsufficientStorage || puts.Load() != 1 {
		t.Fatalf("the failure: %d %v after %d sends", code, out, puts.Load())
	}
	// The person tries again.
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || out["path"] != "/apps/Cloud/Documents/full.txt" || puts.Load() != 2 {
		t.Fatalf("again: %d %v after %d sends", code, out, puts.Load())
	}
}

// An app that takes the file and breaks off before it says so: the file is looked for, never sent as a second one.
func TestAppsUploadWithoutAnAnswer(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	docs := filepath.Join(f.root, "anna", "Documents")
	var puts atomic.Int32
	var late atomic.Bool
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "PUT" {
			return false
		}
		raw, _ := io.ReadAll(r.Body)
		if puts.Add(1) == 1 {
			if late.Load() {
				// The app is still at it: the file is there only later.
				time.AfterFunc(300*time.Millisecond, func() { _ = os.WriteFile(filepath.Join(docs, "late.bin"), raw, 0o644) })
			} else {
				_ = os.WriteFile(filepath.Join(docs, filepath.Base(r.URL.Path)), raw, 0o644)
			}
			panic(http.ErrAbortHandler)
		}
		if r.Header.Get("If-None-Match") == "*" {
			if _, err := os.Stat(filepath.Join(docs, filepath.Base(r.URL.Path))); err == nil {
				w.WriteHeader(http.StatusPreconditionFailed)
				return true
			}
		}
		_ = os.WriteFile(filepath.Join(docs, filepath.Base(r.URL.Path)), raw, 0o644)
		w.WriteHeader(http.StatusCreated)
		return true
	}, nil)
	id := uploadTo(t, b, "/apps/Cloud/Documents", "there.bin", "all of it")
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || out["path"] != "/apps/Cloud/Documents/there.bin" || puts.Load() != 1 {
		t.Fatalf("a lost answer: %d %v after %d sends", code, out, puts.Load())
	}
	puts.Store(0)
	late.Store(true)
	id = uploadTo(t, b, "/apps/Cloud/Documents", "late.bin", "all of it")
	if code, _ := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != http.StatusBadGateway {
		t.Fatalf("no answer and no file yet: %d", code)
	}
	eventually(t, "the app's own late file", func() bool { _, err := os.Stat(filepath.Join(docs, "late.bin")); return err == nil })
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || out["path"] != "/apps/Cloud/Documents/late.bin" || puts.Load() != 1 {
		t.Fatalf("the next finish: %d %v after %d sends", code, out, puts.Load())
	}
	if got := appFiles(t, f); got != "anna.txt,late.bin,there.bin" {
		t.Fatalf("in the app: %s", got)
	}
}

// An app with lists alone can't be looked through for a file it may have: the person is told to look, and nothing is
// sent again; nor after Drive stopped in the middle.
func TestAppsUploadUnsure(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	var posts atomic.Int32
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "POST" {
			return false
		}
		posts.Add(1)
		_, _ = io.Copy(io.Discard, r.Body)
		panic(http.ErrAbortHandler)
	})
	id := uploadTo(t, b, "/apps/Docs/All documents", "scan.pdf", "%PDF-1 scan")
	for i := range 3 {
		if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != http.StatusConflict || out["error"] != "app_unsure" || posts.Load() != 1 {
			t.Fatalf("finish %d: %d %v after %d sends", i, code, out, posts.Load())
		}
	}
	if code, out := b.json("GET", "/api/uploads/"+id, nil); code != 200 || out["offset"].(float64) != 11 {
		t.Fatalf("where it stands: %d %v", code, out)
	}
	if rec := b.do("DELETE", "/api/uploads/"+id, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("cancel: %d", rec.Code)
	}

	// Drive stopped while a file went to the app: its note says under which name.
	f.hook(nil, nil)
	for _, app := range []struct {
		dir, name string
		code      int
	}{{"/apps/Docs/All documents", "two.pdf", http.StatusConflict}, {"/apps/Cloud/Documents", "two.txt", 200}} {
		id := uploadTo(t, b, app.dir, app.name, "%PDF-2")
		_, entry, _ := strings.Cut(id, ".")
		name := filepath.Join(HomePath(annaID), uploadsDir, entry+".json")
		raw, _ := os.ReadFile(name)
		_ = os.WriteFile(name, bytes.Replace(raw, []byte(`{`), []byte(`{"sentAs":"`+app.name+`",`), 1), 0o600)
		if app.code == 200 {
			// The app got it all.
			_ = os.WriteFile(filepath.Join(f.root, "anna", "Documents", app.name), []byte("%PDF-2"), 0o644)
		}
		code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil)
		if code != app.code {
			t.Fatalf("%s after a restart: %d %v", app.name, code, out)
		}
	}
	f.mu.Lock()
	uploads := len(f.uploads)
	f.mu.Unlock()
	if got := appFiles(t, f); uploads != 0 || got != "anna.txt,two.txt" {
		t.Fatalf("sent again: %d uploads, %s", uploads, got)
	}
}

// A cancel, a reload that takes the app away, and Drive's own stop end a send; one the app has not got whole starts
// again at the next finish.
func TestAppsUploadStopped(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	setFinishWait(t, 50*time.Millisecond)
	b := signIn(t, d, sub, annaID)
	begun := make(chan struct{}, 8)
	var hold atomic.Bool
	hold.Store(true)
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "POST" && hold.Load() {
			begun <- struct{}{}
			for piece := make([]byte, 64<<10); ; time.Sleep(5 * time.Millisecond) {
				if _, err := r.Body.Read(piece); err != nil {
					return true
				}
			}
		}
		return false
	})
	big := strings.Repeat("%PDF big ", 3<<20)
	start := func() string {
		id := uploadTo(t, b, "/apps/Docs/All documents", "big.pdf", big)
		if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != http.StatusConflict || out["sending"] != true {
			t.Fatalf("while it is sent: %d %v", code, out)
		}
		<-begun
		return id
	}
	id := start()
	if rec := b.do("DELETE", "/api/uploads/"+id, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("cancel: %d %s", rec.Code, rec.Body)
	}
	if left, _ := filepath.Glob(filepath.Join(HomePath(annaID), uploadsDir, "*")); len(left) != 0 {
		t.Fatalf("left after a cancel: %v", left)
	}
	d.sends.mu.Lock()
	if len(d.sends.m)+len(d.sends.sentAs) != 0 {
		t.Errorf("a cancelled send is kept: %v %v", d.sends.m, d.sends.sentAs)
	}
	d.sends.mu.Unlock()

	id = start()
	d.sends.stop(5 * time.Second)
	hold.Store(false)
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code == http.StatusConflict && out["sending"] == true {
		eventually(t, "the finish", func() bool { code, out = b.json("POST", "/api/uploads/"+id+"/finish", nil); return code == 200 })
	} else if code != 200 {
		t.Fatalf("after a stop: %d %v", code, out)
	}

	hold.Store(true)
	start()
	for i := range c.Apps {
		if c.Apps[i].ID == "docs" {
			c.Apps[i].Files.People = []string{bobID}
		}
	}
	writeConfig(t, d, c)
	eventually(t, "the send of an app taken away to end", func() bool {
		d.sends.mu.Lock()
		defer d.sends.mu.Unlock()
		return len(d.sends.m) == 0
	})
}

// A file changed in the app since Drive listed it is read whole, at its size now: on the pages, over WebDAV and over
// SMB; an app that tells no size gives the whole file or an error, never a part as all of it.
func TestAppsChangedSinceListed(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	ctx := context.Background()
	b := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	v := d.appsService().appsFor(c, c.People[0])
	long := strings.Repeat("0123456789", 20)
	file := filepath.Join(f.root, "anna", "Documents", "anna.txt")
	again := func(body string) {
		t.Helper()
		_ = os.WriteFile(file, []byte("the notes of anna"), 0o644)
		d.apps.forgetApp(annaID, "cloud")
		if items, err := v.List(ctx, "Cloud/Documents"); err != nil || items[0].Size != 17 {
			t.Fatalf("listed: %v %v", items, err)
		}
		_ = os.WriteFile(file, []byte(body), 0o644)
	}
	smb := func(rel string) (string, error) {
		r, err := openFuseReader(ctx, v, rel)
		if err != nil {
			return "", err
		}
		defer r.Release(ctx)
		// As a client does: up to the size it is shown.
		it, err := v.Stat(ctx, rel)
		if err != nil {
			return "", err
		}
		var out []byte
		for int64(len(out)) < it.Size {
			res, errno := r.Read(ctx, make([]byte, min(64, it.Size-int64(len(out)))), int64(len(out)))
			if errno != 0 {
				return string(out), errno
			}
			raw, _ := res.Bytes(nil)
			if len(raw) == 0 {
				break
			}
			out = append(out, raw...)
		}
		return string(out), nil
	}
	for _, now := range []string{long, "short", ""} {
		again(now)
		if rec := b.do("GET", "/api/download?path=/apps/Cloud/Documents/anna.txt", nil); rec.Code != 200 || rec.Body.String() != now {
			t.Errorf("on the pages: %d %q", rec.Code, rec.Body)
		}
		again(now)
		if rec := do("GET", "/dav/apps/Cloud/Documents/anna.txt", nil); rec.Code != 200 || rec.Body.String() != now {
			t.Errorf("over WebDAV: %d %q", rec.Code, rec.Body)
		}
		again(now)
		if got, err := smb("Cloud/Documents/anna.txt"); err != nil || got != now {
			t.Errorf("over SMB: %q %v", got, err)
		}
		// The size shown afterwards is the file's.
		if it, err := v.Stat(ctx, "Cloud/Documents/anna.txt"); err != nil || it.Size != len64(now) {
			t.Errorf("shown afterwards: %+v %v, want %d", it, err, len(now))
		}
	}
	// Opened and closed without a read (a client that only looks).
	if r, err := openFuseReader(ctx, v, "Cloud/Documents/anna.txt"); err != nil {
		t.Error(err)
	} else {
		r.Release(ctx)
	}
	again(long)
	if rec := b.do("GET", "/api/download?path=/apps/Cloud/Documents/anna.txt", nil, "Range", "bytes=190-"); rec.Code != http.StatusPartialContent ||
		rec.Header().Get("Content-Range") != "bytes 190-199/200" || rec.Body.String() != "0123456789" {
		t.Errorf("a range: %d %v %q", rec.Code, rec.Header(), rec.Body)
	}

	// No size in the download (sent in chunks): beach.jpg is listed with 13 bytes.
	var chunked atomic.Value
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if !strings.HasSuffix(r.URL.Path, "/original") {
			return false
		}
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		_, _ = io.WriteString(w, chunked.Load().(string))
		return true
	})
	for _, now := range []string{"beach of anna", long, "short"} {
		chunked.Store(now)
		if rec := b.do("GET", "/api/download?path=/apps/Photos/All%20photos/beach.jpg", nil); rec.Code != 200 || rec.Body.String() != now ||
			rec.Header().Get("Content-Length") != "" {
			t.Errorf("no size on the pages: %d %q %v", rec.Code, rec.Body, rec.Header())
		}
		if got, err := smb("Photos/All photos/beach.jpg"); (now == "beach of anna") != (err == nil && got == now) || err == nil && got != now {
			t.Errorf("no size over SMB: %q %v", got, err)
		}
		// Over WebDAV the answer has promised 13 bytes: fewer reach the client as a broken download.
		rec := do("GET", "/dav/apps/Photos/All%20photos/beach.jpg", nil)
		if whole := rec.Code == 200 && fmt.Sprint(rec.Body.Len()) == rec.Header().Get("Content-Length"); whole != (now == "beach of anna") {
			t.Errorf("no size over WebDAV: %d %q %v", rec.Code, rec.Body, rec.Header())
		}
	}
}

// A program that writes under a name Drive shows another way finds its file again under the name it gave: an editor's
// save (".goutputstream-…", then a rename onto the file), a folder ".git".
func TestAppsNamesAsWritten(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	docs := filepath.Join(f.root, "anna", "Documents")
	const draft = "/dav/apps/Cloud/Documents/.goutputstream-X"
	if rec := do("PUT", draft, strings.NewReader("edited")); rec.Code != http.StatusCreated {
		t.Fatalf("write: %d", rec.Code)
	}
	if rec := do("GET", draft, nil); rec.Code != 200 || rec.Body.String() != "edited" {
		t.Fatalf("read back: %d %q", rec.Code, rec.Body)
	}
	if rec := do("MOVE", draft, nil, "Destination", "http://example.com/dav/apps/Cloud/Documents/anna.txt", "Overwrite", "T"); rec.Code >= 300 {
		t.Fatalf("rename onto the file: %d", rec.Code)
	}
	if raw, _ := os.ReadFile(filepath.Join(docs, "anna.txt")); string(raw) != "edited" {
		t.Fatalf("saved: %q", raw)
	}
	if rec := do("PUT", draft, strings.NewReader("again")); rec.Code != http.StatusCreated {
		t.Fatalf("write again: %d", rec.Code)
	}
	if rec := do("DELETE", draft, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("delete: %d", rec.Code)
	}
	if rec := do("MKCOL", "/dav/apps/Cloud/Documents/.git", nil); rec.Code != http.StatusCreated {
		t.Fatalf("a folder: %d", rec.Code)
	}
	if rec := do("PUT", "/dav/apps/Cloud/Documents/.git/HEAD", strings.NewReader("ref")); rec.Code != http.StatusCreated {
		t.Fatalf("a file in it: %d", rec.Code)
	}
	if rec := do("PROPFIND", "/dav/apps/Cloud/Documents/.git/", nil, "Depth", "1"); rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "HEAD") {
		t.Fatalf("the folder: %d %s", rec.Code, rec.Body)
	}
	if got := appFiles(t, f); got != ".git,anna.txt" {
		t.Fatalf("in the app: %s", got)
	}
}

// An app that isn't ready is an empty folder in a deep listing, beside everything else; a listing of that folder
// itself says it can't be read.
func TestAppsDeepListingWithoutAnApp(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	for _, reason := range []string{"add_key", "busy"} {
		f.mu.Lock()
		f.noKey[annaID+"/cloud"] = reason
		f.mu.Unlock()
		d.apps.door.forget(annaID, "cloud")
		rec := do("PROPFIND", "/dav/", nil, "Depth", "infinity")
		for _, part := range []string{"/dav/Home/", "/dav/Apps/Cloud/", "/dav/Apps/Docs/All%20documents/letter.pdf", "/dav/Apps/Photos/All%20photos/beach.jpg"} {
			if rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "<D:href>"+part+"</D:href>") {
				t.Errorf("%s: %d, no %s", reason, rec.Code, part)
			}
		}
		if rec := do("PROPFIND", "/dav/apps/Cloud/", nil, "Depth", "1"); rec.Code != map[string]int{"add_key": 403, "busy": 503}[reason] {
			t.Errorf("%s: the app's own folder: %d", reason, rec.Code)
		}
		if rec := do("PROPFIND", "/dav/apps/Cloud/", nil, "Depth", "0"); rec.Code != http.StatusMultiStatus {
			t.Errorf("%s: about the app's folder: %d", reason, rec.Code)
		}
	}
}

// A folder is read from the app once, however many ask at the same time; each waits only as long as it may.
func TestAppsListedOnce(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	v := d.appsService().appsFor(c, c.People[0])
	var calls atomic.Int32
	release := make(chan struct{})
	let := sync.OnceFunc(func() { close(release) })
	defer let()
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PROPFIND" {
			calls.Add(1)
			<-release
		}
		return false
	}, nil)
	short, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := v.Stat(short, "Cloud/Documents/anna.txt"); !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 2*time.Second {
		t.Fatalf("a wait past its limit: %v after %s", err, time.Since(start))
	}
	calls.Store(0)
	eventually(t, "a listing nobody waits for to end", func() bool {
		d.apps.mu.Lock()
		defer d.apps.mu.Unlock()
		return len(d.apps.fetches) == 0
	})
	var wg sync.WaitGroup
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if it, err := v.Stat(context.Background(), "Cloud/Documents/anna.txt"); err != nil || it.Size != 17 {
				t.Errorf("a lookup: %+v %v", it, err)
			}
		}()
	}
	eventually(t, "all twenty to wait", func() bool {
		d.apps.mu.Lock()
		defer d.apps.mu.Unlock()
		for _, fetch := range d.apps.fetches {
			return fetch.wait == 20
		}
		return false
	})
	// One who leaves takes nothing from the others.
	gone, leave := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer leave()
	if _, err := v.Stat(gone, "Cloud/Documents/anna.txt"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("one who left: %v", err)
	}
	let()
	wg.Wait()
	if n := calls.Load(); n > 2 {
		t.Fatalf("20 lookups made %d calls", n)
	}
}

// rmdir deletes an empty folder only, whatever a listing in memory says.
func TestAppsRmdir(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	v := d.appsService().appsFor(c, c.People[0])
	if err := v.Mkdir(ctx, "Cloud/Documents/New"); err != nil {
		t.Fatal(err)
	}
	if items, err := v.List(ctx, "Cloud/Documents/New"); err != nil || len(items) != 0 {
		t.Fatalf("empty: %v %v", items, err)
	}
	inApp := filepath.Join(f.root, "anna", "Documents", "New")
	if err := os.WriteFile(filepath.Join(inApp, "phone.jpg"), []byte("just now"), 0o644); err != nil {
		t.Fatal(err)
	}
	if errno := fuseErrno(v.Rmdir(ctx, "Cloud/Documents/New")); errno != syscall.ENOTEMPTY {
		t.Fatalf("a folder with a file just put in it: %v", errno)
	}
	if _, err := os.Stat(filepath.Join(inApp, "phone.jpg")); err != nil {
		t.Fatalf("the file: %v", err)
	}
	if errno := fuseErrno(v.Rmdir(ctx, "Cloud/Documents/anna.txt")); errno != syscall.ENOTDIR {
		t.Fatalf("a file: %v", errno)
	}
	_ = os.Remove(filepath.Join(inApp, "phone.jpg"))
	if err := v.Rmdir(ctx, "Cloud/Documents/New"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(inApp); !os.IsNotExist(err) {
		t.Fatalf("the empty folder stays: %v", err)
	}
}

// A folder's download that can't have everything breaks off, and one too big for Drive is refused before it begins; the
// page is told when a folder has more than it lists.
func TestAppsIncompleteIsSaid(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	server := httptest.NewServer(b.h)
	t.Cleanup(server.Close)
	download := func(p string) (int, []byte, error) {
		t.Helper()
		req, _ := http.NewRequest("GET", server.URL+p, nil)
		req.Host = strings.TrimPrefix(testOrigin, "https://")
		for name, value := range b.cookies {
			req.AddCookie(&http.Cookie{Name: name, Value: value})
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, nil, err
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		return resp.StatusCode, raw, err
	}
	const photos = "/api/download?path=/apps/Photos/All%20photos"
	code, raw, err := download(photos)
	z, zerr := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if code != 200 || err != nil || zerr != nil || len(z.File) != 4 {
		t.Fatalf("the whole folder: %d %v %v", code, err, zerr)
	}
	var downloads atomic.Int32
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/original") && downloads.Add(1) > 1 {
			http.Error(w, "broken", http.StatusInternalServerError)
			return true
		}
		return false
	})
	if code, raw, err := download(photos); code == 200 && err == nil {
		t.Fatalf("a folder with a file the app does not give came as a whole zip of %d bytes", len(raw))
	}
	f.hook(nil, nil)

	old := itemsMax
	itemsMax = 3
	t.Cleanup(func() { itemsMax = old })
	d.apps.forgetApp(annaID, "photos")
	code, out := b.json("GET", "/api/files?path=/apps/Photos/All%20photos", nil)
	if place := out["app"].(map[string]any); code != 200 || len(out["entries"].([]any)) != 3 || place["more"] != true {
		t.Fatalf("a folder with more: %d %v", code, out)
	}
	if code, out := b.json("GET", photos, nil); code != http.StatusUnprocessableEntity || out["error"] != "app_too_many" {
		t.Fatalf("its zip: %d %v", code, out)
	}
	for i := range 2 {
		_ = os.WriteFile(filepath.Join(f.root, "anna", "Documents", fmt.Sprintf("%d.txt", i)), nil, 0o644)
	}
	code, out = b.json("GET", "/api/files?path=/apps/Cloud/Documents", nil)
	if place := out["app"].(map[string]any); code != 200 || len(out["entries"].([]any)) != 3 || place["more"] != nil {
		t.Fatalf("a folder with just as many: %d %v", code, out)
	}
	_ = os.WriteFile(filepath.Join(f.root, "anna", "Documents", "one-more.txt"), nil, 0o644)
	d.apps.forgetApp(annaID, "cloud")
	code, out = b.json("GET", "/api/files?path=/apps/Cloud/Documents", nil)
	if place := out["app"].(map[string]any); code != 200 || len(out["entries"].([]any)) != 3 || place["more"] != true {
		t.Fatalf("one more than that: %d %v", code, out)
	}
}

// Setting a file's times (a client after each copy) downloads nothing.
func TestAppsTimesDownloadNothing(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	do := davClient(t, d, c)
	var gets atomic.Int32
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "GET" {
			gets.Add(1)
		}
		return false
	}, nil)
	body := `<?xml version="1.0"?><propertyupdate xmlns="DAV:"><set><prop><Z:Win32LastModifiedTime xmlns:Z="urn:schemas-microsoft-com:">` +
		`Mon, 01 Jun 2026 10:00:00 GMT</Z:Win32LastModifiedTime></prop></set></propertyupdate>`
	if rec := do("PROPPATCH", "/dav/apps/Cloud/Documents/anna.txt", strings.NewReader(body)); rec.Code != http.StatusMultiStatus {
		t.Fatalf("times: %d %s", rec.Code, rec.Body)
	}
	if gets.Load() != 0 {
		t.Fatalf("%d downloads to set a file's times", gets.Load())
	}
	// A change in the middle still starts from the app's file.
	home, _ := personHome(c.People[0])
	w, err := openAppWriter(context.Background(), d.appsService().appsFor(c, c.People[0]), home, true, "Cloud/Documents/anna.txt", os.O_RDWR)
	if err != nil {
		t.Fatal(err)
	}
	if info, err := w.Stat(); err != nil || info.Size() != 17 {
		t.Fatalf("its size before: %v %v", info, err)
	}
	if _, err := w.WriteAt([]byte("NOTES"), 4); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", "anna.txt")); string(raw) != "the NOTES of anna" {
		t.Fatalf("changed: %q", raw)
	}
	var _ webdav.File = w
}

// An app that can't replace a file (its folders are made from its lists) never takes a save over one: sent, it would be
// a second document, and one more at each save, while the first stays as it was.
func TestAppsNoSaveOverADocument(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	uploads := func() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.uploads) }
	if rec := do("PUT", at("/dav"+allDocs+"invoice.pdf"), strings.NewReader("%PDF-1 edited")); rec.Code != http.StatusForbidden || uploads() != 0 {
		t.Fatalf("a save over a document: %d, %d uploads", rec.Code, uploads())
	}
	if rec := do("PUT", at("/dav"+allDocs+"another.pdf"), strings.NewReader("%PDF-1 new")); rec.Code != http.StatusCreated || uploads() != 1 {
		t.Fatalf("a new document: %d, %d uploads", rec.Code, uploads())
	}
	// Copied over one, it takes its place as any copy does (the app deletes, and has a trash), or is refused: never beside.
	if rec := do("COPY", "/dav/apps/Cloud/Documents/anna.txt", nil, "Destination", "http://example.com"+at("/dav"+allDocs+"letter.pdf"), "Overwrite", "T"); rec.Code < 300 {
		f.mu.Lock()
		deleted := len(f.deleted)
		f.mu.Unlock()
		if deleted == 0 {
			t.Fatalf("a copy over a document went beside it: %d", rec.Code)
		}
	}
	had := uploads()
	home, _ := personHome(c.People[0])
	defer home.root.Close()
	v, name := d.appsService().appsFor(c, c.People[0]), strings.TrimPrefix(allDocs, "/apps/")+"invoice.pdf"
	if _, err := openAppWriter(context.Background(), v, home, true, name, os.O_RDWR|os.O_TRUNC); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("emptied: %v", err)
	}
	// Opened to be read and written, it reads, and no write is taken.
	w, err := openAppWriter(context.Background(), v, home, true, name, os.O_RDWR)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.WriteAt([]byte("x"), 0); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("written: %v", err)
	}
	if err := w.Truncate(0); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("cut: %v", err)
	}
	buf := make([]byte, 5)
	if _, err := w.ReadAt(buf, 0); err != nil || string(buf) != `{"id"` {
		t.Fatalf("read: %q %v", buf, err)
	}
	if err := w.Close(); err != nil || uploads() != had {
		t.Fatalf("closed: %v, %d uploads", err, uploads())
	}
}

// A photo app takes raw photos too, which nothing but their name says.
func TestAppsRawPhotoTypes(t *testing.T) {
	for name, want := range map[string]string{"IMG_1.DNG": "image/x-raw-dng", "a.cr3": "image/x-raw-cr3", "a.txt": "", "dng": "", "raw.": ""} {
		if got := rawPhotoType(name); got != want || want != "" && !typeAllowed([]string{"image/*", "video/*"}, got) {
			t.Errorf("%s: %q", name, got)
		}
	}
}

// The pages offer no delete on an app's own fixed folders.
func TestAppsFixedFolders(t *testing.T) {
	d, _, _, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	_, out := b.json("GET", "/api/files?path=/apps/Docs", nil)
	top := out["entries"].([]any)[0].(map[string]any)
	if top["name"] != "All documents" || top["write"] != nil {
		t.Fatalf("a fixed folder: %v", top)
	}
	if code, out := b.json("POST", "/api/delete", map[string]any{"paths": []string{"/apps/Docs/All documents"}}); code != 200 ||
		out["results"].([]any)[0].(map[string]any)["error"] != "forbidden" {
		t.Fatalf("its delete: %d %v", code, out)
	}
	_, out = b.json("GET", "/api/files?path=/apps/Docs/All%20documents", nil)
	if place := out["app"].(map[string]any); place["upload"] != true || out["entries"].([]any)[0].(map[string]any)["write"] != true {
		t.Fatalf("what is in it: %v", out)
	}
}
