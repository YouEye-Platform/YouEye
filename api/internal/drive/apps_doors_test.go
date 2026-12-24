package drive

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// devicesAndPages is appsDrive with Anna's laptop, and what signIn needs.
func devicesAndPages(t *testing.T) (*Drive, *Config, *fakeApps, Device, *string) {
	t.Helper()
	d, c, f, sub := appsDrive(t)
	laptop, _, err := d.store.Add(c.People[0], "Laptop")
	if err != nil {
		t.Fatal(err)
	}
	return d, c, f, laptop, sub
}

// What a computer has open for writing in an app follows a delete or a rename made on the pages or over WebDAV, as it
// does one made on another computer.
func TestAppsOpenFileFollowsEveryDoor(t *testing.T) {
	for _, door := range []string{"the pages", "WebDAV"} {
		t.Run(door, func(t *testing.T) {
			d, c, f, anna, sub := devicesAndPages(t)
			page, dav := signIn(t, d, sub, annaID), davClient(t, d, c)
			inApp := filepath.Join(f.root, "anna", "Documents")
			for _, dir := range []string{"Trip", "Old"} {
				if err := os.Mkdir(filepath.Join(inApp, dir), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			for _, name := range []string{"gone.txt", "was.txt", "from.txt", "over.txt", "Trip/a.txt", "Old/b.txt"} {
				_ = os.WriteFile(filepath.Join(inApp, name), []byte("before"), 0o644)
			}
			in := func(name string) string {
				raw, err := os.ReadFile(filepath.Join(inApp, name))
				if err != nil {
					return "none"
				}
				return string(raw)
			}
			docs, ctx := smbFolder(anna.Login, d, "Cloud", "Documents")
			folder := func(name string) *fuseNode {
				n, _ := smbFolder(anna.Login, d, "Cloud", "Documents", name)
				return n
			}
			open := func(at *fuseNode, name string) *fuseWriter {
				t.Helper()
				h := smbOpen(t, ctx, at, name)
				if _, errno := h.Write(ctx, []byte("SAVED"), 0); errno != 0 {
					t.Fatal(errno)
				}
				return h
			}
			remove := func(name string) int {
				if door == "WebDAV" {
					return dav("DELETE", inDocs+name, nil).Code
				}
				_, out := page.json("POST", "/api/delete", map[string]any{"paths": []string{"/apps/Cloud/Documents/" + name}})
				if e := out["results"].([]any)[0].(map[string]any)["error"]; e != nil {
					if e != "in_use" {
						t.Errorf("the page says %v", e)
					}
					return http.StatusLocked
				}
				return http.StatusNoContent
			}
			rename := func(from, to string) int {
				if door == "WebDAV" {
					return dav("MOVE", inDocs+from, nil, "Destination", toDocs(to), "Overwrite", "T").Code
				}
				code, _ := page.json("POST", "/api/rename", map[string]any{"path": "/apps/Cloud/Documents/" + from, "name": to})
				return code
			}
			ok := func(what string, code int) {
				t.Helper()
				if code >= 300 {
					t.Fatalf("%s: %d", what, code)
				}
			}

			// Deleted: its save says so, and it stays away. (Its folder: the same.)
			for name, h := range map[string]*fuseWriter{"gone.txt": open(docs, "gone.txt"), "Old": open(folder("Old"), "b.txt")} {
				ok("delete "+name, remove(name))
				if errno := h.Flush(ctx); errno == 0 {
					t.Errorf("%s: saved, though it was deleted", name)
				}
				h.Release(ctx)
				if _, err := os.Stat(filepath.Join(inApp, name)); !os.IsNotExist(err) {
					t.Errorf("%s is back", name)
				}
			}
			// Renamed: the save goes to the new name. (Its folder: the same.)
			h := open(docs, "was.txt")
			ok("rename", rename("was.txt", "is.txt"))
			if errno := h.Flush(ctx); errno != 0 || in("was.txt") != "none" || in("is.txt") != "SAVEDe" {
				t.Errorf("renamed: %v, was.txt %q, is.txt %q", errno, in("was.txt"), in("is.txt"))
			}
			h.Release(ctx)
			h = open(folder("Trip"), "a.txt")
			ok("rename its folder", rename("Trip", "Journey"))
			if errno := h.Flush(ctx); errno != 0 || in("Trip/a.txt") != "none" || in("Journey/a.txt") != "SAVEDe" {
				t.Errorf("its folder renamed: %v, %q %q", errno, in("Trip/a.txt"), in("Journey/a.txt"))
			}
			h.Release(ctx)
			// Another file moved over it is the one that stays.
			if door == "WebDAV" {
				h = open(docs, "over.txt")
				ok("move over it", rename("from.txt", "over.txt"))
				if errno := h.Flush(ctx); errno == 0 || in("over.txt") != "before" {
					t.Errorf("replaced: %v, %q", errno, in("over.txt"))
				}
				h.Release(ctx)
			}
			// A new file that a computer still writes has its name already: nothing else gets it.
			if door == "the pages" {
				_, made, _, errno := docs.Create(ctx, "new.txt", syscall.O_WRONLY, 0o600, &fuse.EntryOut{})
				if errno != 0 {
					t.Fatal(errno)
				}
				h = made.(*fuseWriter)
				if _, errno := h.Write(ctx, []byte("typed"), 0); errno != 0 {
					t.Fatal(errno)
				}
				if code := rename("from.txt", "new.txt"); code != http.StatusLocked || in("from.txt") != "before" {
					t.Errorf("a rename onto a new file: %d, from.txt %q", code, in("from.txt"))
				}
				if errno := h.Flush(ctx); errno != 0 || in("new.txt") != "typed" {
					t.Errorf("the new file: %v %q", errno, in("new.txt"))
				}
				h.Release(ctx)
			}
			// While it is being sent, it is in use.
			h = open(docs, "is.txt")
			h.mu.Lock()
			del, ren := remove("is.txt"), rename("is.txt", "other.txt")
			h.mu.Unlock()
			if del != http.StatusLocked || ren != http.StatusLocked || in("is.txt") != "SAVEDe" {
				t.Errorf("while it is sent: %d %d, %q", del, ren, in("is.txt"))
			}
			h.Release(ctx)
			if n := len(d.writers.keys); n != 0 {
				t.Errorf("%d files still known as open", n)
			}
		})
	}
}

// Another person's file of the same name in the same app is another file.
func TestAppsOpenFileOfAnotherPerson(t *testing.T) {
	d, c, f, anna, _ := appsDevices(t)
	for _, who := range []string{"anna", "bob.k"} {
		_ = os.MkdirAll(filepath.Join(f.root, who, "Documents"), 0o755)
		_ = os.WriteFile(filepath.Join(f.root, who, "Documents", "same.txt"), []byte("before"), 0o644)
	}
	docs, ctx := smbFolder(anna.Login, d, "Cloud", "Documents")
	h := smbOpen(t, ctx, docs, "same.txt")
	if _, errno := h.Write(ctx, []byte("SAVED"), 0); errno != 0 {
		t.Fatal(errno)
	}
	v := d.appsService().appsFor(c, c.People[1])
	if err := v.Delete(ctx, "Cloud/Documents/same.txt"); err != nil {
		t.Fatal(err)
	}
	if errno := h.Flush(ctx); errno != 0 {
		t.Fatalf("anna's save: %v", errno)
	}
	h.Release(ctx)
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", "same.txt")); string(raw) != "SAVEDe" {
		t.Fatalf("anna's file is %q", raw)
	}
}

// A file asked for by another spelling of its name is the one that is open.
func TestAppsOpenFileBySpelling(t *testing.T) {
	d, c, f, anna, _ := appsDevices(t)
	inApp := filepath.Join(f.root, "anna", "Documents")
	_ = os.WriteFile(filepath.Join(inApp, "Re\u0301sume\u0301.txt"), []byte("before"), 0o644)
	docs, ctx := smbFolder(anna.Login, d, "Cloud", "Documents")
	h := smbOpen(t, ctx, docs, "R\u00e9sum\u00e9.txt")
	if _, errno := h.Write(ctx, []byte("SAVED"), 0); errno != 0 {
		t.Fatal(errno)
	}
	v := d.appsService().appsFor(c, c.People[0])
	if err := v.Delete(ctx, "Cloud/Documents/Re\u0301sume\u0301.txt"); err != nil {
		t.Fatal(err)
	}
	if errno := h.Flush(ctx); errno == 0 {
		t.Fatal("saved, though it was deleted")
	}
	h.Release(ctx)
	if left, _ := os.ReadDir(inApp); len(left) != 1 {
		t.Fatalf("the folder holds %v", left)
	}
}

// A rename of a file onto itself, or of a folder into itself, changes nothing (Linux never passes one on to Drive).
func TestFuseRenameOntoItself(t *testing.T) {
	d, _, f, anna, _ := appsDevices(t)
	inApp := filepath.Join(f.root, "anna", "Documents")
	_ = os.WriteFile(filepath.Join(inApp, "f.txt"), []byte("before"), 0o644)
	_ = os.Mkdir(filepath.Join(inApp, "Trip"), 0o755)
	docs, ctx := smbFolder(anna.Login, d, "Cloud", "Documents")
	h := smbOpen(t, ctx, docs, "f.txt")
	if errno := docs.Rename(ctx, "f.txt", docs, "f.txt", 0); errno != 0 {
		t.Fatalf("onto itself: %v", errno)
	}
	if _, errno := h.Write(ctx, []byte("AFTER"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := h.Flush(ctx); errno != 0 {
		t.Fatal(errno)
	}
	h.Release(ctx)
	if raw, _ := os.ReadFile(filepath.Join(inApp, "f.txt")); string(raw) != "AFTERe" {
		t.Fatalf("the file is %q", raw)
	}
	trip := &fuseNode{d: d, login: smbUser(anna.Login)}
	docs.AddChild("Trip", docs.NewPersistentInode(ctx, trip, fs.StableAttr{Mode: syscall.S_IFDIR}), true)
	if errno := docs.Rename(ctx, "Trip", trip, "Trip", 0); errno != syscall.EINVAL {
		t.Fatalf("into itself: %v", errno)
	}
	if _, err := os.Stat(filepath.Join(inApp, "Trip")); err != nil {
		t.Fatal(err)
	}
}

// A file listed as empty whose download sends nothing and does not end: opening it ends in the time a request has.
func TestFuseOpenOfAStalledEmptyFile(t *testing.T) {
	was := fuseLimit
	fuseLimit = 300 * time.Millisecond
	t.Cleanup(func() { fuseLimit = was })
	d, _, f, anna, _ := appsDevices(t)
	_ = os.WriteFile(filepath.Join(f.root, "anna", "Documents", "empty.txt"), nil, 0o644)
	var open atomic.Int32
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "GET" {
			return false
		}
		open.Add(1)
		defer open.Add(-1)
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		return true
	}, nil)
	docs, ctx := smbFolder(anna.Login, d, "Cloud", "Documents")
	file, errno := docs.Lookup(ctx, "empty.txt", &fuse.EntryOut{})
	if errno != 0 {
		t.Fatal(errno)
	}
	docs.AddChild("empty.txt", file, true)
	begun := time.Now()
	if _, _, errno := file.Operations().(*fuseNode).Open(ctx, syscall.O_RDONLY); errno == 0 {
		t.Fatal("opened as an empty file")
	}
	if took := time.Since(begun); took > 5*time.Second {
		t.Fatalf("it took %v", took)
	}
	for end := time.Now().Add(5 * time.Second); open.Load() != 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("its download is still open")
		}
	}
}

// An app that does not answer a delete: it ends in the time a request has.
func TestFuseDeleteInAStalledApp(t *testing.T) {
	was := fuseLimit
	fuseLimit = 300 * time.Millisecond
	t.Cleanup(func() { fuseLimit = was })
	d, _, f, anna, _ := appsDevices(t)
	inApp := filepath.Join(f.root, "anna", "Documents")
	_ = os.WriteFile(filepath.Join(inApp, "a.txt"), []byte("a"), 0o644)
	_ = os.Mkdir(filepath.Join(inApp, "Empty"), 0o755)
	f.hook(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method != "DELETE" {
			return false
		}
		select {
		case <-r.Context().Done():
		case <-time.After(6 * time.Second):
		}
		return true
	}, nil)
	docs, ctx := smbFolder(anna.Login, d, "Cloud", "Documents")
	for name, remove := range map[string]func(context.Context, string) syscall.Errno{"a.txt": docs.Unlink, "Empty": docs.Rmdir} {
		begun := time.Now()
		if errno := remove(ctx, name); errno == 0 || time.Since(begun) > 4*time.Second {
			t.Errorf("%s: %v after %v", name, errno, time.Since(begun))
		}
	}
}

// A document whose size the app doesn't tell, in a download that doesn't say where it ends, may be cut off: it is never
// kept as a file. With a size in the list it is, whole.
func TestAppsUnmarkedWithoutASize(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	get := overHTTP(t, b)
	var sized, cut, chunked atomic.Bool
	const pdf = "%PDF-1 the whole document"
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == "DELETE":
			t.Error("the app's document is deleted")
		case r.URL.Path == "/api/documents/7/download/":
			switch {
			case chunked.Load():
				w.(http.Flusher).Flush()
				_, _ = io.WriteString(w, pdf)
			case cut.Load():
				unmarked(w, pdf[:9])
			default:
				unmarked(w, pdf)
			}
		case strings.HasPrefix(r.URL.Path, "/api/documents/7/"):
			if !sized.Load() {
				http.Error(w, "no", http.StatusInternalServerError)
				return true
			}
			writeJSON(w, 200, map[string]any{"id": 7, "size": len(pdf)})
		default:
			return false
		}
		return true
	})
	const doc = "/Docs/All documents/letter.pdf"
	save := func() any {
		t.Helper()
		code, out := b.json("POST", "/api/copy", map[string]any{"paths": []string{"/apps" + doc}, "to": "/home"})
		results, _ := out["results"].([]any)
		if code != 200 || len(results) != 1 {
			t.Fatalf("copy: %d %v", code, out)
		}
		return results[0].(map[string]any)["error"]
	}
	home := func(name string) string {
		raw, err := os.ReadFile(filepath.Join(HomePath(annaID), name))
		_ = os.Remove(filepath.Join(HomePath(annaID), name))
		if err != nil {
			return "none"
		}
		return string(raw)
	}
	davCopy := func(method string) int {
		return do(method, at("/dav/apps"+doc), nil, "Destination", "http://example.com/dav/home/dav.pdf").Code
	}
	zip := func() error {
		code, _, err := get("/api/download?path=" + strings.ReplaceAll("/apps/Docs/All documents", " ", "%20"))
		if err == nil && code != 200 {
			return os.ErrInvalid
		}
		return err
	}

	if e := save(); e != "app_no_size" || home("letter.pdf") != "none" {
		t.Errorf("saved to Home: %v", e)
	}
	if code := davCopy("COPY"); code < 400 || home("dav.pdf") != "none" {
		t.Errorf("a copy over WebDAV: %d", code)
	}
	if code := davCopy("MOVE"); code < 400 || home("dav.pdf") != "none" {
		t.Errorf("a move over WebDAV: %d", code)
	}
	if zip() == nil {
		t.Error("a zip with it came as a whole one")
	}
	if code, raw, err := get("/api/download?path=" + strings.ReplaceAll("/apps"+doc, " ", "%20")); code != 200 || raw != pdf || err != nil {
		t.Errorf("its download: %d %q %v", code, raw, err)
	}
	// One that says where it ends is whole, size or not.
	chunked.Store(true)
	if e := save(); e != nil || home("letter.pdf") != pdf {
		t.Errorf("one that says its end: %v", e)
	}
	if code := davCopy("COPY"); code != http.StatusCreated || home("dav.pdf") != pdf {
		t.Errorf("one that says its end, over WebDAV: %d", code)
	}
	chunked.Store(false)

	sized.Store(true)
	d.apps.forgetApp(annaID, "docs")
	if e := save(); e != nil || home("letter.pdf") != pdf {
		t.Errorf("with a size: %v", e)
	}
	if code := davCopy("COPY"); code != http.StatusCreated || home("dav.pdf") != pdf {
		t.Errorf("with a size, over WebDAV: %d", code)
	}
	if err := zip(); err != nil {
		t.Errorf("a zip, with a size: %v", err)
	}
	cut.Store(true)
	if e := save(); e == nil || home("letter.pdf") != "none" {
		t.Errorf("cut off, with a size: %v", e)
	}
	if zip() == nil {
		t.Error("cut off, with a size: a whole zip")
	}
}

// A file's own name begins with a dot in the app: it has that name everywhere, and "_.config" is another file.
func TestAppsDotNames(t *testing.T) {
	d, c, f, laptop, _ := appsDevices(t)
	do := davClient(t, d, c)
	inApp := filepath.Join(f.root, "anna", "Documents")
	list := func() string {
		return strings.Join(davList(t, func(m, target, body string, h ...string) *httptest.ResponseRecorder {
			return do(m, target, strings.NewReader(body), h...)
		}, strings.TrimSuffix(inDocs, "/")), ",")
	}
	if rec := do("PUT", inDocs+".config", strings.NewReader("mine")); rec.Code != http.StatusCreated {
		t.Fatal(rec.Code)
	}
	if got := list(); got != ".config,anna.txt" {
		t.Fatalf("listed %s", got)
	}
	if rec := do("DELETE", inDocs+"_.config", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("a delete of _.config: %d", rec.Code)
	}
	if raw, _ := os.ReadFile(filepath.Join(inApp, ".config")); string(raw) != "mine" {
		t.Fatalf("the file is %q", raw)
	}
	if rec := do("PUT", inDocs+"_.config", strings.NewReader("another")); rec.Code != http.StatusCreated {
		t.Fatal(rec.Code)
	}
	if got := list(); got != ".config,_.config,anna.txt" {
		t.Fatalf("both: %s", got)
	}
	// Over SMB the same.
	docs, ctx := smbFolder(laptop.Login, d, "Cloud", "Documents")
	var seen []string
	dir, errno := docs.Readdir(ctx)
	for errno == 0 && dir.HasNext() {
		e, _ := dir.Next()
		seen = append(seen, e.Name)
	}
	if got := strings.Join(seen, ","); got != ".config,_.config,anna.txt" {
		t.Fatalf("over SMB: %s %v", got, errno)
	}
	// Drive's own names are never an app's.
	_ = os.Mkdir(filepath.Join(inApp, internalDir), 0o755)
	_ = os.Mkdir(filepath.Join(inApp, snapshotDir), 0o755)
	d.apps.forgetApp(annaID, "cloud")
	if got := list(); got != ".config,_.config,_"+internalDir+",_"+snapshotDir+",anna.txt" {
		t.Fatalf("with Drive's own names: %s", got)
	}
	// A title is no file name.
	items := []appItem{{Name: ".dotfile.jpg", ref: "1"}}
	d.apps.nameItems("photos", items, idLess, titled)
	if items[0].Name != "_.dotfile.jpg" {
		t.Fatalf("a photo's title: %s", items[0].Name)
	}
}

// The pages show an app's dotfiles, not what computers leave in every folder; a copy of one in Home can be seen there. A
// folder with only such files goes over SMB.
func TestAppsDotNamesOnThePages(t *testing.T) {
	d, _, f, laptop, sub := devicesAndPages(t)
	b := signIn(t, d, sub, annaID)
	trip := filepath.Join(f.root, "anna", "Documents", "Trip")
	_ = os.Mkdir(trip, 0o755)
	for _, name := range []string{".config", ".DS_Store", "._photo.jpg", "Thumbs.db", "~$plan.docx", "~plan.txt"} {
		_ = os.WriteFile(filepath.Join(trip, name), []byte("x"), 0o644)
	}
	const at = "/apps/Cloud/Documents/Trip"
	if got := strings.Join(namesIn(t, b, at), ","); got != ".config,~plan.txt" {
		t.Fatalf("the page lists %s", got)
	}
	code, out := b.json("POST", "/api/copy", map[string]any{"paths": []string{at + "/.config"}, "to": "/home"})
	if _, err := os.Stat(filepath.Join(HomePath(annaID), "_.config")); code != 200 || err != nil {
		t.Fatalf("a copy in Home: %d %v %v", code, out, err)
	}
	if code, out := b.json("POST", "/api/rename", map[string]any{"path": at + "/.config", "name": ".settings"}); code != 200 {
		t.Fatalf("renamed: %d %v", code, out)
	}
	for _, name := range []string{".settings", "~plan.txt", "~$plan.docx"} {
		if err := os.Remove(filepath.Join(trip, name)); err != nil {
			t.Fatal(err)
		}
	}
	docs, ctx := smbFolder(laptop.Login, d, "Cloud", "Documents")
	if errno := docs.Rmdir(ctx, "Trip"); errno != 0 {
		t.Fatalf("a folder with only what computers left: %v", errno)
	}
	if _, err := os.Stat(trip); !os.IsNotExist(err) {
		t.Fatal("it is still there")
	}
}

// An app's answer with errors in it is not an empty folder, nor a whole one.
func TestAppsHalfAnAnswer(t *testing.T) {
	d, c, f, laptop, sub := devicesAndPages(t)
	b := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	docs, ctx := smbFolder(laptop.Login, d, "Cloud", "Documents")
	_ = os.Mkdir(filepath.Join(f.root, "anna", "Documents", "Trip"), 0o755)
	for _, name := range []string{"a.txt", "b.txt", "c.txt"} {
		_ = os.WriteFile(filepath.Join(f.root, "anna", "Documents", "Trip", name), []byte("text "+name), 0o644)
	}
	const folder = "/remote.php/dav/files/anna/Documents/Trip/"
	item := func(name string, status int) string {
		kind := ""
		if name == "" {
			kind = "<d:resourcetype><d:collection/></d:resourcetype>"
		}
		return "<d:response><d:href>" + folder + name + "</d:href><d:propstat><d:prop>" + kind + "<d:getcontentlength>10</d:getcontentlength></d:prop><d:status>HTTP/1.1 " +
			strconv.Itoa(status) + " " + http.StatusText(status) + "</d:status></d:propstat></d:response>"
	}
	var answer atomic.Value
	var deletes atomic.Int32
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "DELETE" {
			deletes.Add(1)
		}
		if r.Method != "PROPFIND" || r.URL.Path != folder {
			return false
		}
		w.WriteHeader(http.StatusMultiStatus)
		_, _ = io.WriteString(w, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">`+answer.Load().(string)+`</d:multistatus>`)
		return true
	}, nil)
	say := func(s string) { answer.Store(s); d.apps.forgetApp(annaID, "cloud") }
	const at = "/apps/Cloud/Documents/Trip"

	// Only that the folder itself can't be read.
	say(item("", 403))
	if code, out := b.json("GET", "/api/files?path="+at, nil); code != http.StatusBadGateway || out["error"] != "app_failed" {
		t.Errorf("listed: %d %v", code, out)
	}
	if errno := docs.Rmdir(ctx, "Trip"); errno == 0 || deletes.Load() != 0 {
		t.Errorf("removed: %v, %d deletes", errno, deletes.Load())
	}
	// One of three.
	say(item("", 200) + item("a.txt", 200) + item("b.txt", 404) + item("c.txt", 200))
	code, out := b.json("GET", "/api/files?path="+at, nil)
	if entries, _ := out["entries"].([]any); code != 200 || len(entries) != 2 || out["app"].(map[string]any)["unread"] != true {
		t.Errorf("two of three: %d %v", code, out)
	}
	if code, out := b.json("GET", "/api/download?path="+at, nil); code != http.StatusUnprocessableEntity || out["error"] != "app_unread" {
		t.Errorf("a zip: %d %v", code, out)
	}
	if rec := do("COPY", "/dav"+at, nil, "Destination", "http://example.com/dav/home/Trip"); rec.Code < 400 {
		t.Errorf("a copy to Home: %d", rec.Code)
	}
	if _, err := os.Stat(filepath.Join(HomePath(annaID), "Trip")); !os.IsNotExist(err) {
		t.Error("a part of the folder is in Home")
	}
	if rec := do("GET", "/dav"+at+"/a.txt", nil); rec.Code != 200 || rec.Body.String() != "text a.txt" {
		t.Errorf("a file: %d %q", rec.Code, rec.Body)
	}
	if got := strings.Join(davList(t, func(m, target, body string, h ...string) *httptest.ResponseRecorder {
		return do(m, target, strings.NewReader(body), h...)
	}, "/dav"+at), ","); got != "a.txt,c.txt" {
		t.Errorf("over WebDAV: %s", got)
	}
	// None left that can be read, one that can't: not an empty folder.
	say(item("", 200) + item("b.txt", 404))
	if errno := docs.Rmdir(ctx, "Trip"); errno == 0 || deletes.Load() != 0 {
		t.Errorf("removed with an item it can't read: %v", errno)
	}
	// Empty, and it says so.
	say(item("", 200))
	if errno := docs.Rmdir(ctx, "Trip"); errno != 0 || deletes.Load() != 1 {
		t.Errorf("an empty folder: %v, %d deletes", errno, deletes.Load())
	}
}
