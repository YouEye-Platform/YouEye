package drive

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

func TestSmbUser(t *testing.T) {
	for login, want := range map[string]string{"anna~3": "anna_3", "Bob.K~12": "bob.k_12", "a-b_c~1": "a-b_c_1", "ünï~2": "__n___2"} {
		if got := smbUser(login); got != want {
			t.Errorf("%s: %q, want %q", login, got, want)
		}
	}
}

func TestRenderSmbConfApps(t *testing.T) {
	c := testConfig()
	c.Apps = append(c.Apps, AppFolders{ID: "cloud", Name: "Cloud", Files: &AppFiles{Name: "Cloud", Kind: "webdav", View: "files",
		People: []string{c.People[0].ID}}})
	devices := []Device{{Login: "anna~1", PersonID: c.People[0].ID}, {Login: "bob.k~2", PersonID: c.People[1].ID}}
	paths := SambaPaths{Run: "/run/x", State: "/var/x", Passdb: "/run/x/p", Port: 445}
	if conf := RenderSmbConf(c, devices, paths); strings.Contains(conf, "[apps]") {
		t.Fatalf("an apps share with nothing mounted:\n%s", conf)
	}
	paths.Apps = AppsMount
	conf := RenderSmbConf(c, devices, paths)
	share := conf[strings.Index(conf, "[apps]"):]
	for _, line := range []string{"path = /drive/apps/%U", `valid users = "anna~1"`, "vfs objects =\n", "ea support = no", "store dos attributes = no"} {
		if !strings.Contains(share, line) {
			t.Errorf("no %q in:\n%s", line, share)
		}
	}
	// Nobody with an app's files: the share lets no one in.
	c.Apps[len(c.Apps)-1].Files.People = nil
	if conf := RenderSmbConf(c, devices, paths); !strings.Contains(conf[strings.Index(conf, "[apps]"):], "valid users = nobody-at-all") {
		t.Fatalf("apps share for nobody:\n%s", conf)
	}
	// Beside a shared folder called apps, the apps folder has the name it has in the pages: apps_files.
	c.Shared = append(c.Shared, SharedFolder{Group: "apps", Members: []string{c.People[0].ID}})
	if conf := RenderSmbConf(c, devices, paths); !strings.Contains(conf, "[apps_files]") || strings.Contains(conf, "[apps]") {
		t.Fatalf("apps beside a shared folder called apps:\n%s", conf)
	}
}

// appsDevices is appsDrive with a device password for Anna and one for Bob.
func appsDevices(t *testing.T) (*Drive, *Config, *fakeApps, Device, Device) {
	t.Helper()
	d, c, f, _ := appsDrive(t)
	anna, _, err := d.store.Add(c.People[0], "Laptop")
	if err != nil {
		t.Fatal(err)
	}
	bob, _, err := d.store.Add(c.People[1], "Phone")
	if err != nil {
		t.Fatal(err)
	}
	return d, c, f, anna, bob
}

func TestAppsLoginAndCaller(t *testing.T) {
	d, c, _, anna, bob := appsDevices(t)
	v, p, ok := d.appsLogin(smbUser(anna.Login))
	if !ok || p.ID != annaID || len(v.top()) != 3 {
		t.Fatalf("anna's login: %v %v", p, ok)
	}
	if _, p, ok := d.appsLogin(smbUser(bob.Login)); !ok || p.ID != bobID {
		t.Fatalf("bob's login: %v %v", p, ok)
	}
	for _, name := range []string{"", anna.Login, "anna", "nobody_1"} {
		if _, _, ok := d.appsLogin(name); ok {
			t.Errorf("%q resolves", name)
		}
	}
	if got := strings.Join(d.appsLogins(), ","); got != smbUser(anna.Login)+","+smbUser(bob.Login) {
		t.Fatalf("logins: %s", got)
	}
	// Bob loses every app: his login has no apps folder any more, at once.
	for i := range c.Apps {
		if c.Apps[i].Files != nil {
			c.Apps[i].Files.People = []string{annaID}
		}
	}
	writeConfig(t, d, c)
	if _, _, ok := d.appsLogin(smbUser(bob.Login)); ok {
		t.Fatal("bob still has an apps folder")
	}
	as := func(uid uint32) context.Context {
		return fuse.NewContext(context.Background(), &fuse.Caller{Owner: fuse.Owner{Uid: uid, Gid: uid}})
	}
	if !callerMay(as(20001), 20001) || !callerMay(as(0), 20001) || callerMay(as(20002), 20001) || callerMay(context.Background(), 20001) {
		t.Fatal("the uid check")
	}
	for err, want := range map[error]syscall.Errno{errNotFound: syscall.ENOENT, errAppReadOnly: syscall.EACCES, errCrossApp: syscall.EXDEV,
		stateErr("add_key"): syscall.EACCES, stateErr("unreachable"): syscall.EIO, context.DeadlineExceeded: syscall.ETIMEDOUT} {
		if got := fuseErrno(err); got != want {
			t.Errorf("%v: %v, want %v", err, got, want)
		}
	}
}

func TestFuseReader(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	v := d.appsService().appsFor(c, c.People[0])
	ctx := context.Background()
	r := newFuseReader(v, "Photos/All photos/beach.jpg", "a1", int64(len("beach of anna")))
	read := func(off int64, n int) (string, syscall.Errno) {
		res, errno := r.Read(ctx, make([]byte, n), off)
		if errno != 0 {
			return "", errno
		}
		raw, _ := res.Bytes(nil)
		return string(raw), 0
	}
	for _, step := range []struct {
		off  int64
		n    int
		want string
	}{{0, 5, "beach"}, {5, 3, " of"}, {2, 3, "ach"}, {9, 10, "anna"}, {13, 4, ""}} {
		if got, errno := read(step.off, step.n); errno != 0 || got != step.want {
			t.Fatalf("read %d+%d: %q %v", step.off, step.n, got, errno)
		}
	}
	r.Release(ctx)
	r = newFuseReader(v, "Photos/All photos/beach.jpg", "a1", int64(len("beach of anna")))
	// A download that stops sending ends the read at the limit, and the next read starts again.
	old := fuseLimit
	fuseLimit = 300 * time.Millisecond
	t.Cleanup(func() { fuseLimit = old })
	f.mu.Lock()
	f.stall = true
	f.mu.Unlock()
	start := time.Now()
	got, errno := read(0, 5)
	if errno != 0 || got != "beach" {
		t.Fatalf("the first bytes: %q %v", got, errno)
	}
	if _, errno := read(5, 5); errno != syscall.ETIMEDOUT || time.Since(start) > 3*time.Second {
		t.Fatalf("a stalled download: %v after %s", errno, time.Since(start))
	}
	if len(r.streams.streams) != 0 {
		t.Fatal("the stalled stream is kept")
	}
	r.Release(ctx)
}

// A file deleted while it is open for writing stays deleted: Samba deletes a file that is to go at its close before it
// closes it, and a program's temporary file is often gone before the app ever had it.
func TestFuseWriterOfADeletedFile(t *testing.T) {
	d, _, f, anna, _ := appsDevices(t)
	root := &fs.Inode{}
	fs.NewNodeFS(root, &fs.Options{})
	ctx := fuse.NewContext(context.Background(), &fuse.Caller{Owner: fuse.Owner{Uid: 20001, Gid: 20001}})
	folder := func(under *fs.Inode, name string) *fuseNode {
		n := &fuseNode{d: d, login: smbUser(anna.Login)}
		under.AddChild(name, under.NewPersistentInode(ctx, n, fs.StableAttr{Mode: syscall.S_IFDIR}), true)
		return n
	}
	docs := folder(folder(folder(root, smbUser(anna.Login)).EmbeddedInode(), "Cloud").EmbeddedInode(), "Documents")
	in := func(name string) string {
		raw, err := os.ReadFile(filepath.Join(f.root, "anna", "Documents", name))
		if err != nil {
			return "none"
		}
		return string(raw)
	}
	must := func(what string, errno syscall.Errno) {
		t.Helper()
		if errno != 0 {
			t.Fatalf("%s: %v", what, errno)
		}
	}
	open := func(at *fuseNode, name, text string) *fuseWriter {
		t.Helper()
		_, h, _, errno := at.Create(ctx, name, syscall.O_RDWR, 0o644, &fuse.EntryOut{})
		must("open "+name, errno)
		_, errno = h.(*fuseWriter).Write(ctx, []byte(text), 0)
		must("write "+name, errno)
		return h.(*fuseWriter)
	}
	closed := func(h *fuseWriter) {
		t.Helper()
		must("close", h.Flush(ctx))
		h.Release(ctx)
	}
	for _, name := range []string{"~$letter.docx", "anna.txt"} {
		h := open(docs, name, "NEW")
		var out fuse.EntryOut
		if _, errno := docs.Lookup(ctx, name, &out); errno != 0 || out.Size == 0 {
			t.Fatalf("%s is not there while it is written: %v, %d bytes", name, errno, out.Size)
		}
		must("delete "+name, docs.Unlink(ctx, name))
		if _, errno := docs.Lookup(ctx, name, &out); errno != syscall.ENOENT {
			t.Fatalf("%s is there after its delete: %v", name, errno)
		}
		_, errno := h.Write(ctx, []byte("more"), 3)
		must("write after the delete", errno)
		must("sync", h.Fsync(ctx, 0))
		closed(h)
		if got := in(name); got != "none" {
			t.Fatalf("%s came back: %q", name, got)
		}
		// Its name is free for the next one.
		closed(open(docs, name, "next"))
		if got := in(name); got != "next" {
			t.Fatalf("the next %s: %q", name, got)
		}
	}
	// A new file that is still being written can't be opened a second time, and its folder is not empty.
	must("mkdir", func() syscall.Errno { _, errno := docs.Mkdir(ctx, "Trip", 0o755, &fuse.EntryOut{}); return errno }())
	trip := folder(docs.EmbeddedInode(), "Trip")
	h := open(trip, "a.txt", "a")
	second := folder(trip.EmbeddedInode(), "a.txt")
	for _, flags := range []uint32{syscall.O_RDONLY, syscall.O_RDWR} {
		if _, _, errno := second.Open(ctx, flags); errno != syscall.EBUSY {
			t.Fatalf("a second open: %v", errno)
		}
	}
	if errno := docs.Rmdir(ctx, "Trip"); errno != syscall.ENOTEMPTY {
		t.Fatalf("its folder: %v", errno)
	}
	closed(h)
	if got := in("Trip/a.txt"); got != "a" {
		t.Fatalf("in the folder: %q", got)
	}
	// One deleted while it is being sent, or whose delete the app refuses, stays.
	h = open(docs, "anna.txt", "kept")
	h.mu.Lock()
	errno := docs.Unlink(ctx, "anna.txt")
	h.mu.Unlock()
	if errno != syscall.EBUSY {
		t.Fatalf("while it is sent: %v", errno)
	}
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "DELETE" {
			w.WriteHeader(http.StatusForbidden)
			return true
		}
		return false
	}, nil)
	if errno := docs.Unlink(ctx, "anna.txt"); errno == 0 {
		t.Fatal("deleted, though the app refused")
	}
	f.hook(nil, nil)
	closed(h)
	if got := in("anna.txt"); got != "kept" {
		t.Fatalf("after a refused delete: %q", got)
	}
	// A file renamed over an open one takes its place for good.
	h = open(docs, "anna.txt", "old")
	closed(open(docs, "new.txt", "new"))
	must("rename over it", docs.Rename(ctx, "new.txt", docs, "anna.txt", 0))
	closed(h)
	if in("anna.txt") != "new" || in("new.txt") != "none" {
		t.Fatalf("after a rename over it: %q, %q", in("anna.txt"), in("new.txt"))
	}
	if n := len(d.writers.keys); n != 0 {
		t.Fatalf("%d files still known as open", n)
	}
}

// smbFolder is a login's folder in the mount, asked as its person.
func smbFolder(login string, d *Drive, parts ...string) (*fuseNode, context.Context) {
	at := &fs.Inode{}
	fs.NewNodeFS(at, &fs.Options{})
	ctx := fuse.NewContext(context.Background(), &fuse.Caller{Owner: fuse.Owner{Uid: 20001, Gid: 20001}})
	var n *fuseNode
	for _, name := range append([]string{smbUser(login)}, parts...) {
		n = &fuseNode{d: d, login: smbUser(login)}
		inode := at.NewPersistentInode(ctx, n, fs.StableAttr{Mode: syscall.S_IFDIR})
		at.AddChild(name, inode, true)
		at = inode
	}
	return n, ctx
}

func smbOpen(t *testing.T, ctx context.Context, at *fuseNode, name string) *fuseWriter {
	t.Helper()
	_, h, _, errno := at.Create(ctx, name, syscall.O_RDWR, 0o644, &fuse.EntryOut{})
	if errno != 0 {
		t.Fatalf("open %s: %v", name, errno)
	}
	return h.(*fuseWriter)
}

// A person has a file open on one computer and deletes it, or saves another over it, on another: what is saved on the
// first from then on is not kept, and its program hears so.
func TestFuseWriterDeletedElsewhere(t *testing.T) {
	d, c, f, laptop, _ := appsDevices(t)
	desktop, _, err := d.store.Add(c.People[0], "Desktop")
	if err != nil {
		t.Fatal(err)
	}
	one, ctx := smbFolder(laptop.Login, d, "Cloud", "Documents")
	two, _ := smbFolder(desktop.Login, d, "Cloud", "Documents")
	inApp := filepath.Join(f.root, "anna", "Documents")
	save := func(at *fuseNode, name, text string) {
		t.Helper()
		h := smbOpen(t, ctx, at, name)
		if _, errno := h.Write(ctx, []byte(text), 0); errno != 0 {
			t.Fatal(errno)
		}
		if errno := h.Flush(ctx); errno != 0 {
			t.Fatal(errno)
		}
		h.Release(ctx)
	}
	for what, change := range map[string]func() syscall.Errno{
		"deleted": func() syscall.Errno { return two.Unlink(ctx, "anna.txt") },
		"replaced": func() syscall.Errno {
			save(two, "new.txt", "the desktop's")
			return two.Rename(ctx, "new.txt", two, "anna.txt", 0)
		},
	} {
		save(one, "anna.txt", "old")
		written, untouched, later := smbOpen(t, ctx, one, "anna.txt"), smbOpen(t, ctx, one, "anna.txt"), smbOpen(t, ctx, one, "anna.txt")
		if _, errno := written.Write(ctx, []byte("an hour's work"), 0); errno != 0 {
			t.Fatal(errno)
		}
		if errno := change(); errno != 0 {
			t.Fatalf("%s: %v", what, errno)
		}
		if errno := written.Flush(ctx); errno == 0 {
			t.Errorf("%s: what was written before says that it is saved", what)
		}
		if _, errno := later.Write(ctx, []byte("an hour's work"), 0); errno == 0 {
			t.Errorf("%s: what is written after says that it is", what)
		}
		if errno := untouched.Flush(ctx); errno != 0 {
			t.Errorf("%s: closed with nothing changed: %v", what, errno)
		}
		for _, h := range []*fuseWriter{written, untouched, later} {
			h.Release(ctx)
		}
		raw, _ := os.ReadFile(filepath.Join(inApp, "anna.txt"))
		if want := map[string]string{"deleted": "", "replaced": "the desktop's"}[what]; string(raw) != want {
			t.Errorf("%s: the app has %q", what, raw)
		}
	}
	// The folder removed under a file that is gone from the app already: what is not saved is said too.
	if _, errno := one.Mkdir(ctx, "Trip", 0o755, &fuse.EntryOut{}); errno != 0 {
		t.Fatal(errno)
	}
	trip, _ := smbFolder(laptop.Login, d, "Cloud", "Documents", "Trip")
	save(trip, "a.txt", "old")
	inside := smbOpen(t, ctx, trip, "a.txt")
	if _, errno := inside.Write(ctx, []byte("an hour's work"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if err := os.Remove(filepath.Join(inApp, "Trip", "a.txt")); err != nil {
		t.Fatal(err)
	}
	if errno := one.Rmdir(ctx, "Trip"); errno != 0 {
		t.Fatal(errno)
	}
	if errno := inside.Flush(ctx); errno == 0 {
		t.Error("with its folder: closed as saved")
	}
	inside.Release(ctx)
	// A temporary file deleted before the app had it takes nobody else's with it.
	h := smbOpen(t, ctx, one, "tmp.txt")
	if err := os.WriteFile(filepath.Join(inApp, "tmp.txt"), []byte("the phone's"), 0o644); err != nil {
		t.Fatal(err)
	}
	d.appsService().forgetApp(annaID, "cloud")
	if errno := one.Unlink(ctx, "tmp.txt"); errno != 0 {
		t.Fatal(errno)
	}
	if errno := h.Flush(ctx); errno != 0 {
		t.Fatal(errno)
	}
	h.Release(ctx)
	if raw, _ := os.ReadFile(filepath.Join(inApp, "tmp.txt")); string(raw) != "the phone's" {
		t.Fatalf("another's file: %q", raw)
	}
}

// listsAtOnce makes Docs list what it is sent at once, as a photo app does.
type listsAtOnce struct {
	mu   sync.Mutex
	docs map[int][2]string // its name and text
	next int
}

func (l *listsAtOnce) serve(w http.ResponseWriter, r *http.Request) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	switch {
	case r.URL.Path == "/api/documents/post_document/" && r.Method == "POST":
		file, h, err := r.FormFile("document")
		if err != nil {
			http.Error(w, "no", http.StatusBadRequest)
			return true
		}
		raw, _ := io.ReadAll(file)
		l.next++
		l.docs[100+l.next] = [2]string{h.Filename, string(raw)}
		writeJSON(w, http.StatusOK, "ok")
		return true
	case r.URL.Path == "/api/documents/":
		out := []any{}
		for id, doc := range l.docs {
			out = append(out, map[string]any{"id": id, "original_file_name": doc[0], "title": doc[0], "tags": []any{}})
		}
		writeJSON(w, http.StatusOK, map[string]any{"results": out, "next": nil})
		return true
	}
	for id, doc := range l.docs {
		switch at := fmt.Sprintf("/api/documents/%d/", id); r.URL.Path {
		case at + "download/":
			_, _ = io.WriteString(w, doc[1])
			return true
		case at, at + "metadata/":
			if r.Method == "DELETE" {
				delete(l.docs, id)
				w.WriteHeader(http.StatusNoContent)
				return true
			}
			writeJSON(w, http.StatusOK, map[string]any{"id": id, "size": len(doc[1]), "original_size": len(doc[1])})
			return true
		}
	}
	return false
}

func (l *listsAtOnce) has() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []string
	for _, doc := range l.docs {
		out = append(out, doc[0]+"="+doc[1])
	}
	slices.Sort(out)
	return strings.Join(out, ",")
}

// A document whose download breaks before its first byte is not an empty one: a save over it is refused, and it stays.
func TestAppsBrokenDownloadIsNotEmpty(t *testing.T) {
	t.Run("in parts", func(t *testing.T) {
		brokenDownload(t, func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		})
	})
	t.Run("up to the connection's end", func(t *testing.T) {
		brokenDownload(t, func(w http.ResponseWriter) {
			c, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
			c.Close()
		})
	})
}

func brokenDownload(t *testing.T, breaks func(http.ResponseWriter)) {
	d, c, f, anna, _ := appsDevices(t)
	l := &listsAtOnce{docs: map[int][2]string{7: {"contract.pdf", "%PDF-1 the only copy"}}}
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == "GET" && (r.URL.Path == "/api/documents/7/" || r.URL.Path == "/api/documents/7/metadata/"):
			http.Error(w, "no", http.StatusInternalServerError) // no size either
			return true
		case strings.HasSuffix(r.URL.Path, "/download/"):
			breaks(w)
			return true
		}
		return l.serve(w, r)
	})
	do := davClient(t, d, c)
	file := at("/dav" + allDocs + "contract.pdf")
	if rec := do("PUT", file, strings.NewReader("%PDF-1 other")); rec.Code != http.StatusForbidden {
		t.Errorf("saved over it: %d", rec.Code)
	}
	if rec := do("GET", file, nil); rec.Code == http.StatusOK && rec.Body.Len() == 0 {
		t.Error("read as an empty file")
	}
	docs, ctx := smbFolder(anna.Login, d, "Docs", "All documents")
	if _, _, _, errno := docs.Create(ctx, "contract.pdf", syscall.O_RDWR|syscall.O_TRUNC, 0o644, &fuse.EntryOut{}); errno != syscall.EACCES {
		t.Errorf("emptied over SMB: %v", errno)
	}
	if l.has() != "contract.pdf=%PDF-1 the only copy" {
		t.Fatalf("the app has %s", l.has())
	}
}

// A client that makes a new file first and writes it then ends with one whole file in an app that can only add files,
// also when it syncs in the middle.
func TestAppsEmptyThenWhole(t *testing.T) {
	d, c, f, anna, _ := appsDevices(t)
	l := &listsAtOnce{docs: map[int][2]string{}}
	f.hook(nil, l.serve)
	do := davClient(t, d, c)
	file := at("/dav" + allDocs + "new.pdf")
	if rec := do("PUT", file, strings.NewReader("")); rec.Code != http.StatusCreated {
		t.Fatalf("made: %d", rec.Code)
	}
	lock := do("LOCK", file, strings.NewReader(lockBody))
	held := "(" + lock.Header().Get("Lock-Token") + ")"
	if rec := do("PUT", file, strings.NewReader("%PDF-1 whole"), "If", held); rec.Code >= 300 || l.has() != "new.pdf=%PDF-1 whole" {
		t.Fatalf("written: %d, the app has %s", rec.Code, l.has())
	}
	if rec := do("GET", file, nil); rec.Body.String() != "%PDF-1 whole" {
		t.Fatalf("by its name: %d %q", rec.Code, rec.Body)
	}
	if rec := do("PUT", file, strings.NewReader("%PDF-1 again"), "If", held); rec.Code != http.StatusForbidden {
		t.Fatalf("saved over: %d", rec.Code)
	}

	docs, ctx := smbFolder(anna.Login, d, "Docs", "All documents")
	step := func(what string, errno syscall.Errno) {
		t.Helper()
		if errno != 0 {
			t.Fatalf("%s: %v, the app has %s", what, errno, l.has())
		}
	}
	for range 2 { // made, and opened again with nothing written
		h := smbOpen(t, ctx, docs, "scan.pdf")
		step("close", h.Flush(ctx))
		h.Release(ctx)
	}
	if l.has() != "new.pdf=%PDF-1 whole,scan.pdf=" {
		t.Fatalf("made over SMB: %s", l.has())
	}
	h := smbOpen(t, ctx, docs, "scan.pdf")
	_, errno := h.Write(ctx, []byte("%PDF-1 half"), 0)
	step("write", errno)
	step("sync", h.Fsync(ctx, 0))
	_, errno = h.Write(ctx, []byte(" and rest"), 11)
	step("write on", errno)
	step("close", h.Flush(ctx))
	h.Release(ctx)
	if l.has() != "new.pdf=%PDF-1 whole,scan.pdf=%PDF-1 half and rest" {
		t.Fatalf("written over SMB: %s", l.has())
	}
}

// A file renamed, or its folder, while it is open for writing keeps being that file: what is written goes to the new name.
func TestFuseWriterFollowsItsFile(t *testing.T) {
	d, _, f, anna, _ := appsDevices(t)
	root := &fs.Inode{}
	fs.NewNodeFS(root, &fs.Options{})
	ctx := fuse.NewContext(context.Background(), &fuse.Caller{Owner: fuse.Owner{Uid: 20001, Gid: 20001}})
	folder := func(under *fs.Inode, name string) *fuseNode {
		n := &fuseNode{d: d, login: smbUser(anna.Login)}
		under.AddChild(name, under.NewPersistentInode(ctx, n, fs.StableAttr{Mode: syscall.S_IFDIR}), true)
		return n
	}
	cloud := folder(folder(root, smbUser(anna.Login)).EmbeddedInode(), "Cloud")
	docs := folder(cloud.EmbeddedInode(), "Documents")
	inApp := filepath.Join(f.root, "anna", "Documents")
	in := func(name string) string {
		raw, err := os.ReadFile(filepath.Join(inApp, name))
		if err != nil {
			return "none"
		}
		return string(raw)
	}
	must := func(what string, errno syscall.Errno) {
		t.Helper()
		if errno != 0 {
			t.Fatalf("%s: %v", what, errno)
		}
	}
	open := func(at *fuseNode, name string) *fuseWriter {
		t.Helper()
		_, h, _, errno := at.Create(ctx, name, syscall.O_RDWR|syscall.O_TRUNC, 0o644, &fuse.EntryOut{})
		must("open "+name, errno)
		return h.(*fuseWriter)
	}
	write := func(h *fuseWriter, text string, off int64) {
		t.Helper()
		_, errno := h.Write(ctx, []byte(text), off)
		must("write", errno)
	}
	h := open(docs, "anna.txt")
	write(h, "new", 0)
	must("rename", docs.Rename(ctx, "anna.txt", docs, "kept.txt", 0))
	write(h, " text", 3)
	must("close", h.Flush(ctx))
	if in("anna.txt") != "none" || in("kept.txt") != "new text" {
		t.Fatalf("after a rename: anna.txt %q, kept.txt %q", in("anna.txt"), in("kept.txt"))
	}
	// Its folder too, and once more; another file, whose name begins the same, stays where it is.
	must("mkdir", func() syscall.Errno { _, errno := docs.Mkdir(ctx, "Trip", 0o755, &fuse.EntryOut{}); return errno }())
	must("move", docs.Rename(ctx, "kept.txt", folder(docs.EmbeddedInode(), "Trip"), "a.txt", 0))
	other := open(docs, "Trip.txt")
	write(other, "other", 0)
	must("rename the folder", docs.Rename(ctx, "Trip", docs, "Journey", 0))
	write(h, "NEW", 0)
	must("close", h.Flush(ctx))
	must("close the other", other.Flush(ctx))
	if in("Trip/a.txt") != "none" || in("Journey/a.txt") != "NEW text" || in("Trip.txt") != "other" {
		t.Fatalf("after its folder's: %q %q, the other %q", in("Trip/a.txt"), in("Journey/a.txt"), in("Trip.txt"))
	}
	// While it is being sent its name is in use, and nothing is renamed.
	h.mu.Lock()
	errno := docs.Rename(ctx, "Journey", docs, "Voyage", 0)
	h.mu.Unlock()
	if errno != syscall.EBUSY || in("Journey/a.txt") != "NEW text" {
		t.Fatalf("while it is sent: %v, %q", errno, in("Journey/a.txt"))
	}
	// A rename the app refuses changes nothing, and a closed file is known no more.
	if errno := docs.Rename(ctx, "Journey", docs, "Trip.txt", unixRenameNoReplace); errno == 0 {
		t.Fatal("renamed over another")
	}
	write(h, "end", 0)
	must("close", h.Flush(ctx))
	if in("Journey/a.txt") != "end text" {
		t.Fatalf("after a refused rename: %q", in("Journey/a.txt"))
	}
	h.Release(ctx)
	other.Release(ctx)
	if n := len(d.writers.keys); n != 0 {
		t.Fatalf("%d closed files are still known", n)
	}
}

// smbSaves are what tests of saves over SMB use: a request from smbd's process pid, the text of a file in anna's
// Documents in the app ("none" when there is none), and one opened there, emptied, with text written.
func smbSaves(t *testing.T, d *Drive, f *fakeApps, anna Device) (func(uint32) context.Context, func(string) string, func(uint32, string, string) *fuseWriter) {
	t.Helper()
	root := &fs.Inode{}
	fs.NewNodeFS(root, &fs.Options{})
	from := func(pid uint32) context.Context {
		return fuse.NewContext(context.Background(), &fuse.Caller{Owner: fuse.Owner{Uid: 20001, Gid: 20001}, Pid: pid})
	}
	docs := root
	for _, name := range []string{smbUser(anna.Login), "Cloud", "Documents"} {
		n := docs.NewPersistentInode(from(1), &fuseNode{d: d, login: smbUser(anna.Login)}, fs.StableAttr{Mode: syscall.S_IFDIR})
		docs.AddChild(name, n, true)
		docs = n
	}
	in := func(name string) string {
		raw, err := os.ReadFile(filepath.Join(f.root, "anna", "Documents", name))
		if err != nil {
			return "none"
		}
		return string(raw)
	}
	return from, in, func(pid uint32, name, text string) *fuseWriter {
		t.Helper()
		_, h, _, errno := docs.Operations().(*fuseNode).Create(from(pid), name, syscall.O_RDWR|syscall.O_TRUNC, 0o644, &fuse.EntryOut{})
		if errno != 0 {
			t.Fatalf("open %s: %v", name, errno)
		}
		if text != "" {
			if _, errno := h.(*fuseWriter).Write(from(pid), []byte(text), 0); errno != 0 {
				t.Fatalf("write %s: %v", name, errno)
			}
		}
		return h.(*fuseWriter)
	}
}

// TestFuseWriterRevoked: a computer's connection is ended (its password was revoked) by endSessions itself: neither a
// save under way on it nor a file smbd was just opening is sent, and another computer's is.
func TestFuseWriterRevoked(t *testing.T) {
	d, _, f, anna, _ := appsDevices(t)
	from, in, save := smbSaves(t, d, f, anna)
	smbd := exec.Command("sleep", "60")
	if err := smbd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = smbd.Process.Kill(); _ = smbd.Wait() }()
	pid := uint32(smbd.Process.Pid)
	d.proc = testProcesses()
	d.SmbstatusPath = filepath.Join(t.TempDir(), "smbstatus")
	list := fmt.Sprintf("#!/bin/sh\necho '{\"sessions\":{\"1\":{\"uid\":20001,\"server_id\":{\"pid\":\"%d\"}}}}'\n", pid)
	if err := os.WriteFile(d.SmbstatusPath, []byte(list), 0o755); err != nil {
		t.Fatal(err)
	}
	open, other := save(pid, "anna.txt", "hal"), save(uint32(os.Getpid()), "other.txt", "whole")
	if err := d.endSessions(context.Background(), sessionEnds{People: map[int]bool{20001: true}}); err != nil {
		t.Fatal(err)
	}
	opening := save(pid, "new.txt", "")
	for h, name := range map[*fuseWriter]string{open: "anna.txt", opening: "new.txt"} {
		if errno := h.Flush(from(pid)); errno == 0 {
			t.Errorf("%s was saved on the ended connection", name)
		}
		h.Release(from(pid))
	}
	if errno := other.Flush(from(uint32(os.Getpid()))); errno != 0 || in("other.txt") != "whole" {
		t.Fatalf("on the other connection: %v, the app has %q", errno, in("other.txt"))
	}
	other.Release(from(1))
	if in("anna.txt") != "the notes of anna" || in("new.txt") != "none" {
		t.Fatalf("after the revoke: anna.txt %q, new.txt %q", in("anna.txt"), in("new.txt"))
	}
	// The pid is another process's later (as after it started again): that one saves.
	d.writers.ended[os.Getpid()] = "an earlier process"
	later := save(uint32(os.Getpid()), "other.txt", "later")
	defer later.Release(from(1))
	if errno := later.Flush(from(uint32(os.Getpid()))); errno != 0 || in("other.txt") != "later" {
		t.Fatalf("a pid used again: %v, the app has %q", errno, in("other.txt"))
	}
}

// TestFuseWriterCutOff: Drive stops, or ends one computer's connection, in the middle of a save over SMB. smbd closes
// the file then, as for a client that is done, but nothing of it goes to the app: what was there stays. Each case has a
// Drive and an app of its own, so that one case's end never stands in for another's.
func TestFuseWriterCutOff(t *testing.T) {
	type drive struct {
		in   func(string) string
		save func(string, string) *fuseWriter
		d    *Drive
		f    *fakeApps
		stop context.CancelFunc
	}
	const pid = 9
	start := func(t *testing.T) drive {
		d, _, f, anna, _ := appsDevices(t)
		running, stop := context.WithCancel(context.Background())
		t.Cleanup(stop)
		d.writers.until = running
		from, in, save := smbSaves(t, d, f, anna)
		return drive{in: in, d: d, f: f, stop: stop, save: func(name, text string) *fuseWriter {
			h := save(pid, name, text)
			t.Cleanup(func() { stop(); h.Release(from(pid)) }) // (the stop first: it ends a close that still waits)
			if h.until.Err() != nil {
				t.Fatalf("%s counts as cut off before anything ended", name)
			}
			return h
		}}
	}
	// closed is a close by smbd: its answer has to come within seconds.
	closed := func(t *testing.T, h *fuseWriter) syscall.Errno {
		t.Helper()
		answer := make(chan syscall.Errno, 1)
		go func() { answer <- h.Flush(context.Background()) }()
		select {
		case errno := <-answer:
			return errno
		case <-time.After(5 * time.Second):
			t.Fatal("the close still waits after 5 s")
			return 0
		}
	}
	kept := func(t *testing.T, s drive, name, want string, errno syscall.Errno) {
		t.Helper()
		if errno == 0 || s.in(name) != want {
			t.Errorf("%s: errno %d, the app has %q; want an error and %q", name, errno, s.in(name), want)
		}
	}
	t.Run("one connection ends", func(t *testing.T) {
		s := start(t)
		h := s.save("anna.txt", "hal")
		s.d.writers.cut(pid)
		kept(t, s, "anna.txt", "the notes of anna", closed(t, h))
	})
	t.Run("another connection ends", func(t *testing.T) {
		s := start(t)
		h := s.save("anna.txt", "whole")
		s.d.writers.cut(pid + 1)
		if errno := closed(t, h); errno != 0 || s.in("anna.txt") != "whole" {
			t.Errorf("errno %d, the app has %q", errno, s.in("anna.txt"))
		}
	})
	t.Run("Drive stops: a file only emptied so far", func(t *testing.T) {
		s := start(t)
		h := s.save("anna.txt", "")
		s.stop()
		kept(t, s, "anna.txt", "the notes of anna", closed(t, h))
	})
	t.Run("Drive stops: a new file", func(t *testing.T) {
		s := start(t)
		h := s.save("new.txt", "ha")
		s.stop()
		kept(t, s, "new.txt", "none", closed(t, h))
	})
	t.Run("smbd closes the file just before Drive hears of the stop", func(t *testing.T) {
		// A machine that stood still until the close no longer waited shows nothing: again then.
		for range 5 {
			s := start(t)
			h := s.save("anna.txt", "")
			began := time.Now()
			time.AfterFunc(20*time.Millisecond, s.stop)
			errno := closed(t, h)
			if errno == 0 || s.in("anna.txt") != "the notes of anna" {
				if time.Since(began) >= stopHeard {
					continue
				}
				kept(t, s, "anna.txt", "the notes of anna", errno)
			}
			return
		}
		t.Error("sent in five tries, each after the whole wait")
	})
	t.Run("Drive stops: a send that has begun", func(t *testing.T) {
		s := start(t)
		h := s.save("anna.txt", "WH")
		over := make(chan struct{})
		defer close(over)
		s.f.hook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method != http.MethodPut {
				return false
			}
			_, _ = io.Copy(io.Discard, r.Body)
			s.stop()
			select {
			case <-r.Context().Done():
			case <-over:
			}
			return true
		}, nil)
		kept(t, s, "anna.txt", "the notes of anna", closed(t, h))
	})
}

// TestFuseMount mounts the apps folder (as root, where /dev/fuse is): a login's folder is its person's alone, files
// read and write through it, and a stuck app gives an error at the limit.
func TestFuseMount(t *testing.T) {
	if _, err := os.Stat("/dev/fuse"); err != nil || os.Geteuid() != 0 {
		t.Skip("no /dev/fuse here (or not root)")
	}
	d, c, f, anna, bob := appsDevices(t)
	at := filepath.Join(t.TempDir(), "apps")
	m, err := d.mountApps(at)
	if err != nil {
		t.Skipf("FUSE can't be mounted here: %v", err)
	}
	t.Cleanup(m.stop)
	mine := filepath.Join(at, smbUser(anna.Login))
	entries, err := os.ReadDir(mine)
	if err != nil || len(entries) != 3 {
		t.Fatalf("anna's apps: %v %v", entries, err)
	}
	info, err := os.Stat(mine)
	if st := info.Sys().(*syscall.Stat_t); err != nil || st.Uid != 20001 || info.Mode().Perm() != 0o700 {
		t.Fatalf("anna's folder: %v %v", info.Mode(), err)
	}
	raw, err := os.ReadFile(filepath.Join(mine, "Cloud", "Documents", "anna.txt"))
	if err != nil || string(raw) != "the notes of anna" {
		t.Fatalf("read: %q %v", raw, err)
	}
	if err := os.WriteFile(filepath.Join(mine, "Cloud", "Documents", "over-smb.txt"), []byte("written"), 0o644); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", "over-smb.txt")); string(raw) != "written" {
		t.Fatalf("in the app: %q", raw)
	}
	if err := os.WriteFile(filepath.Join(mine, "Photos", "All photos", "x.jpg"), []byte("x"), 0o644); err == nil {
		t.Fatal("a write into a read-only app")
	}
	// Bob's uid gets nothing of Anna's (the uid check, beside the folder's mode).
	errs := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		syscall.Setfsuid(20002)
		defer syscall.Setfsuid(0)
		_, err := os.ReadDir(mine)
		errs <- err
	}()
	if err := <-errs; err == nil {
		t.Fatal("bob reads anna's apps folder")
	}
	_ = bob
	docs, inApp := filepath.Join(mine, "Cloud", "Documents"), filepath.Join(f.root, "anna", "Documents")
	// A file that grew in the app since it was listed is read whole, at the size a client is shown once it is open.
	file := filepath.Join(docs, "anna.txt")
	if info, err := os.Stat(file); err != nil || info.Size() != 17 {
		t.Fatalf("listed: %v %v", info, err)
	}
	long := strings.Repeat("0123456789", 20)
	if err := os.WriteFile(filepath.Join(inApp, "anna.txt"), []byte(long), 0o644); err != nil {
		t.Fatal(err)
	}
	open, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	info, err = open.Stat()
	got := make([]byte, 400)
	n, _ := open.Read(got)
	open.Close()
	if err != nil || info.Size() != 200 || string(got[:n]) != long {
		t.Fatalf("a file that grew: %v %v, read %d", info, err, n)
	}
	// An editor's save: a new file under a hidden name, renamed over the old one.
	draft := filepath.Join(docs, ".goutputstream-X")
	if err := os.WriteFile(draft, []byte("edited"), 0o644); err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(draft); err != nil || string(raw) != "edited" {
		t.Fatalf("the draft: %q %v", raw, err)
	}
	if err := os.Rename(draft, file); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(inApp, "anna.txt")); string(raw) != "edited" {
		t.Fatalf("saved: %q", raw)
	}
	// A size set by name is all there is to it; a file whose client set its size and went away is not sent.
	if err := os.Truncate(file, 8); err != nil {
		t.Fatalf("a size set by name: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(inApp, "anna.txt")); string(raw) != "edited\x00\x00" {
		t.Fatalf("a size set by name: %q", raw)
	}
	half, err := os.OpenFile(file, os.O_RDWR|os.O_TRUNC, 0)
	if err != nil {
		t.Fatal(err)
	}
	_ = half.Truncate(4096)
	_, _ = half.Write([]byte("half"))
	if err := half.Close(); err == nil {
		t.Fatal("a file half written was closed as a whole one")
	}
	if raw, _ := os.ReadFile(filepath.Join(inApp, "anna.txt")); string(raw) != "edited\x00\x00" {
		t.Fatalf("after half of a file: %q", raw)
	}
	if err := os.WriteFile(file, []byte("edited"), 0o644); err != nil {
		t.Fatal(err)
	}
	// rmdir of a folder that just got a file: refused, and the file stays.
	if err := os.Mkdir(filepath.Join(docs, "New"), 0o755); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(filepath.Join(docs, "New")); err != nil || len(entries) != 0 {
		t.Fatalf("a new folder: %v %v", entries, err)
	}
	if err := os.WriteFile(filepath.Join(inApp, "New", "phone.jpg"), []byte("just now"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Rmdir(filepath.Join(docs, "New")); err != syscall.ENOTEMPTY {
		t.Fatalf("rmdir of a folder with a file: %v", err)
	}
	if _, err := os.Stat(filepath.Join(inApp, "New", "phone.jpg")); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(filepath.Join(inApp, "New", "phone.jpg"))
	if err := syscall.Rmdir(filepath.Join(docs, "New")); err != nil {
		t.Fatalf("rmdir of an empty folder: %v", err)
	}
	// A save past the room in Home fails, and the app's file stays.
	home := HomePath(annaID)
	if err := syscall.Mount("tmpfs", home, "tmpfs", 0, "size=256k"); err != nil {
		t.Logf("no small Home here: %v", err)
	} else {
		err := os.WriteFile(file, make([]byte, 400_000), 0o644)
		_ = syscall.Unmount(home, syscall.MNT_DETACH)
		if err == nil {
			t.Fatal("a save past the room in Home succeeded")
		}
		if raw, _ := os.ReadFile(filepath.Join(inApp, "anna.txt")); string(raw) != "edited" {
			t.Fatalf("after a save that failed the app has %d bytes", len(raw))
		}
	}
	computersOwnFiles(t, d, docs, inApp)
	// A stuck app ends the read at the limit.
	old := fuseLimit
	fuseLimit = time.Second
	t.Cleanup(func() { fuseLimit = old })
	f.mu.Lock()
	f.hang = true
	f.mu.Unlock()
	d.appsService().forgetApp(annaID, "photos")
	start := time.Now()
	_, err = os.ReadFile(filepath.Join(mine, "Photos", "Albums", "Holidays", "beach.jpg"))
	if err == nil || time.Since(start) > 10*time.Second {
		t.Fatalf("a stuck app: %v after %s", err, time.Since(start))
	}
	_ = c
}

// computersOwnFiles: what a Mac or Windows keeps beside a file is taken and leaves nothing in the app, and the files
// they leave in every folder are refused.
func computersOwnFiles(t *testing.T, d *Drive, docs, inApp string) {
	t.Helper()
	file := filepath.Join(docs, "tagged.txt")
	if err := os.WriteFile(file, []byte("text"), 0o644); err != nil {
		t.Fatal(err)
	}
	const stream = "user.DosStream.AFP_AfpInfo:$DATA"
	before := filesUnder(t, inApp)
	for _, name := range []string{stream, "user.DOSATTRIB"} {
		if err := unix.Setxattr(file, name, []byte("kept "+name), 0); err != nil {
			t.Fatalf("set %s: %v", name, err)
		}
	}
	if err := unix.Setxattr(file, "user.other", []byte("x"), 0); err != unix.EOPNOTSUPP {
		t.Fatalf("another attribute: %v", err)
	}
	buf := make([]byte, 256)
	if n, err := unix.Getxattr(file, stream, buf); err != nil || string(buf[:n]) != "kept "+stream {
		t.Fatalf("read: %q %v", buf[:max(n, 0)], err)
	}
	if n, err := unix.Listxattr(file, buf); err != nil || string(buf[:n]) != "user.DOSATTRIB\x00"+stream+"\x00" {
		t.Fatalf("listed: %q %v", buf[:max(n, 0)], err)
	}
	if _, err := unix.Getxattr(file, "user.none", buf); err != unix.ENODATA {
		t.Fatalf("one there is not: %v", err)
	}
	if after := filesUnder(t, inApp); !slices.Equal(after, before) {
		t.Fatalf("in the app: %q, before %q", after, before)
	}
	// It goes where the file goes, and is gone with it.
	moved := filepath.Join(docs, "moved.txt")
	if err := os.Rename(file, moved); err != nil {
		t.Fatal(err)
	}
	if n, err := unix.Getxattr(moved, stream, buf); err != nil || string(buf[:n]) != "kept "+stream {
		t.Fatalf("after a rename: %q %v", buf[:max(n, 0)], err)
	}
	if err := unix.Removexattr(moved, "user.DOSATTRIB"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(moved); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(moved, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := unix.Getxattr(moved, stream, buf); err != unix.ENODATA {
		t.Fatalf("a new file of a deleted one's name: %v", err)
	}
	// Litter: refused, not shown when the app has some, and no reason to keep a folder.
	for _, name := range []string{"._tagged.txt", ".DS_Store", "Thumbs.db", "desktop.ini"} {
		if err := os.WriteFile(filepath.Join(docs, name), []byte("x"), 0o644); !errors.Is(err, os.ErrPermission) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := os.Rename(moved, filepath.Join(docs, "Thumbs.db")); err == nil {
		t.Error("a file renamed to one of Windows' own")
	}
	if err := os.Mkdir(filepath.Join(docs, "Trip"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inApp, "Trip", "Thumbs.db"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(filepath.Join(docs, "Trip")); err != nil || len(entries) != 0 {
		t.Errorf("a folder with only Thumbs.db shows %v %v", entries, err)
	}
	if err := syscall.Rmdir(filepath.Join(docs, "Trip")); err != nil {
		t.Errorf("rmdir of a folder with only Thumbs.db: %v", err)
	}
}

func filesUnder(t *testing.T, dir string) (out []string) {
	t.Helper()
	if err := filepath.WalkDir(dir, func(p string, _ os.DirEntry, err error) error {
		out = append(out, p)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestFileAttrs(t *testing.T) {
	a := &fileAttrs{most: 1000 + 7*attrKeeping}
	key := func(rel string) string { return attrsKey(annaID, rel) }
	const dos = "user.DOSATTRIB"
	if !keptAttr(dos) || !keptAttr("user.DosStream.x:$DATA") || keptAttr("user.youeye.share") || keptAttr("security.capability") {
		t.Fatal("which attributes are kept")
	}
	if errno := a.set(key("a/x"), dos, []byte("1"), unix.XATTR_REPLACE); errno != syscall.ENODATA {
		t.Fatal(errno)
	}
	for _, rel := range []string{"a/x", "a/sub/y", "ab"} {
		if errno := a.set(key(rel), dos, []byte(rel), unix.XATTR_CREATE); errno != 0 {
			t.Fatal(errno)
		}
	}
	if errno := a.set(key("ab"), dos, nil, unix.XATTR_CREATE); errno != syscall.EEXIST {
		t.Fatal(errno)
	}
	// A folder takes what is in it along, and nothing beside it; what the new name had is gone.
	_ = a.set(key("b/old"), dos, []byte("old"), 0)
	a.moved(key("a"), key("b"))
	for rel, want := range map[string]string{"b/x": "b/x", "b/sub/y": "b/sub/y", "ab": "ab", "a/x": "", "b/old": ""} {
		got, ok := a.get(key(rel), dos)
		if ok != (want != "") || ok && string(got) != "a"+want[1:] {
			t.Errorf("%s after the move: %q %v", rel, got, ok)
		}
	}
	a.forget(key("b"))
	if _, ok := a.get(key("b/sub/y"), dos); ok || len(a.files) != 1 {
		t.Fatalf("after deleting the folder: %d files", len(a.files))
	}
	// Bounded: the ones used longest ago go first, and the count comes back to nothing.
	for i := range 40 {
		_ = a.set(key(fmt.Sprint("f", i)), dos, make([]byte, 100), 0)
		a.get(key("ab"), dos)
	}
	if _, ok := a.get(key("ab"), dos); !ok || a.bytes > a.most || len(a.files) > 7 || a.used.Len() != len(a.files) {
		t.Fatalf("%d bytes in %d files", a.bytes, len(a.files))
	}
	for i := range 40 {
		_ = a.remove(key(fmt.Sprint("f", i)), dos)
	}
	a.forget(key("ab"))
	if a.bytes != 0 || len(a.files) != 0 || a.used.Len() != 0 {
		t.Fatalf("left: %d bytes, %d files", a.bytes, len(a.files))
	}
	for i := range fileAttrsEach + 1 {
		if errno := a.set(key("n"), fmt.Sprint("user.DosStream.", i), nil, 0); (errno != 0) != (i == fileAttrsEach) {
			t.Fatalf("attribute %d: %v", i, errno)
		}
	}
	if errno := a.set(key("n"), dos, make([]byte, attrValueMax+1), 0); errno != syscall.E2BIG {
		t.Fatal(errno)
	}
}
