package drive

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/webdav"
	"golang.org/x/sys/unix"
)

const (
	annaID = "11111111-1111-4111-8111-111111111111"
	bobID  = "22222222-2222-4222-8222-222222222222"
)

// fakeApps is the Control Panel's door and three apps: Cloud (WebDAV, writable), Photos (a JSON list paged in its
// body, and albums) and Docs (a JSON list paged by next, with tags, sizes by stat, uploads and deletes).
type fakeApps struct {
	davTop bool // the WebDAV files are at "/"
	t      *testing.T
	door   *httptest.Server
	dav    *httptest.Server
	api    *httptest.Server
	root   string

	mu sync.Mutex
	// keys are each person's key per app; generation goes up when a refused key is made anew.
	generation map[string]int
	// stale makes the apps refuse the current key of person/app once (as a key revoked in the app would).
	stale       map[string]bool
	doorAsks    map[string]int
	refusals    map[string]int
	noKey       map[string]string // person/app → the door's reason
	uploads     []string
	deleted     []string
	hang        bool
	stall       bool // a download sends its first bytes, then nothing
	redirect    bool
	tokenWanted string
	// tagsStatus is what the tag list answers instead of its tags (0: the tags); tagCalls counts its calls.
	tagsStatus int
	tagCalls   int
	onTags     func(r *http.Request) // called at each tag list call (outside mu)
	docsStatus int                   // what the document list answers instead of its documents (0: the documents)
	// onDAV and onAPI may answer a call instead (true: answered; called outside mu).
	onDAV, onAPI func(w http.ResponseWriter, r *http.Request) bool
}

// hook sets onDAV and onAPI.
func (f *fakeApps) hook(dav, api func(w http.ResponseWriter, r *http.Request) bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.onDAV, f.onAPI = dav, api
}

func appKeyFor(person, app string, generation int) string {
	return fmt.Sprintf("key-%s-%s-%d", app, person[:4], generation)
}

func newFakeApps(t *testing.T, stateDir string) *fakeApps {
	f := &fakeApps{t: t, root: t.TempDir(), generation: map[string]int{}, stale: map[string]bool{}, doorAsks: map[string]int{},
		refusals: map[string]int{}, noKey: map[string]string{}, tokenWanted: strings.Repeat("d", 48)}
	if err := os.WriteFile(filepath.Join(stateDir, DoorTokenFile), []byte(f.tokenWanted+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, user := range []string{"anna", "bob.k"} {
		dir := filepath.Join(f.root, user)
		_ = os.MkdirAll(filepath.Join(dir, "Documents"), 0o755)
		_ = os.WriteFile(filepath.Join(dir, "Documents", user+".txt"), []byte("the notes of "+user), 0o644)
		_ = os.WriteFile(filepath.Join(dir, ".hidden"), []byte("x"), 0o644)
	}
	f.dav, f.api, f.door = fakeServer(t, f.serveDAV), fakeServer(t, f.serveAPI), fakeServer(t, f.serveDoor)
	return f
}

// fakeServer is a server whose connections have a receive buffer of a fixed size. Linux sizes them itself otherwise,
// and shrinks one to 2 KB for good now and then, when the reader is slow and the machine busy: an upload then goes on
// at some 10 KB a second, whoever sends it.
func fakeServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	s := httptest.NewUnstartedServer(handler)
	raw, err := s.Listener.(*net.TCPListener).SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	// (The connections take it over from the listener.)
	if cerr := raw.Control(func(fd uintptr) { err = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_RCVBUF, 1<<20) }); cerr != nil || err != nil {
		t.Fatal(cerr, err)
	}
	s.Start()
	t.Cleanup(func() {
		s.CloseClientConnections() // a request that goes on must not hold the end of the test
		s.Close()
	})
	return s
}

func (f *fakeApps) username(person string) string {
	if person == annaID {
		return "anna"
	}
	return "bob.k"
}

// person is whose key a request carries (the current one, and not refused).
func (f *fakeApps) person(app, key string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range []string{annaID, bobID} {
		k := p + "/" + app
		if key == appKeyFor(p, app, f.generation[k]) {
			if f.stale[k] {
				return "", false
			}
			return p, true
		}
	}
	return "", false
}

func (f *fakeApps) serveDoor(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer "+f.tokenWanted {
		http.Error(w, "no", http.StatusUnauthorized)
		return
	}
	var body struct {
		App, Person string
		Make        bool
		KeySHA      string `json:"key_sha256"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	k := body.Person + "/" + body.App
	f.mu.Lock()
	defer f.mu.Unlock()
	if strings.HasSuffix(r.URL.Path, "/key-refused") {
		f.refusals[k]++
		if f.stale[k] {
			// The key no longer works: a new one is made, as the Control Panel does for a key it made.
			f.stale[k] = false
			f.generation[k]++
		}
		writeJSON(w, 200, map[string]string{"outcome": "remade"})
		return
	}
	f.doorAsks[k]++
	if reason, ok := f.noKey[k]; ok {
		writeJSON(w, 200, map[string]string{"reason": reason})
		return
	}
	user := f.username(body.Person)
	key := appKeyFor(body.Person, body.App, f.generation[k])
	answer := map[string]any{"key_sha256": strings.Repeat(strconv.Itoa(f.generation[k]%10), 64)}
	switch body.App {
	case "cloud":
		answer["base"] = f.dav.URL
		answer["header"] = map[string]string{"name": "Authorization", "value": "Basic " + basic(user, key)}
		at := "/remote.php/dav/files/" + user
		if f.davTop {
			at = "/"
		}
		answer["drive"] = map[string]any{"auth": "own", "webdav": map[string]any{"path": at,
			"write": true, "open": "/apps/files/files?dir={dir}"}}
	case "photos":
		answer["base"] = f.api.URL
		answer["header"] = map[string]string{"name": "x-api-key", "value": key}
		files := map[string]any{"path": "/api/search/metadata", "method": "POST", "body": map[string]any{"size": 2},
			"page": map[string]any{"param": "page", "start": 1, "in": "body"}, "items": "assets.items", "id": "id",
			"name": "originalFileName", "changed": "fileModifiedAt", "size": "exifInfo.fileSizeInByte", "type": "originalMimeType",
			"download": "/api/assets/{id}/original", "thumbnail": "/api/assets/{id}/thumbnail", "open": "/photos/{id}"}
		albumFiles := map[string]any{"path": "/api/albums/{id}", "items": "assets", "id": "id", "name": "originalFileName",
			"download": "/api/assets/{id}/original"}
		answer["drive"] = map[string]any{"auth": "own", "view": "photos", "tree": []any{
			map[string]any{"folder": "All photos", "files": files},
			map[string]any{"folder": "Albums", "each": map[string]any{"path": "/api/albums", "items": "$", "id": "id", "name": "albumName"},
				"files": albumFiles},
		}}
	case "docs":
		answer["base"] = f.api.URL
		answer["header"] = map[string]string{"name": "Authorization", "value": "Token " + key}
		files := map[string]any{"path": "/api/documents/", "query": map[string]string{"page_size": "2"}, "next": "next",
			"items": "results", "id": "id", "name": "original_file_name", "changed": "modified", "title": "title", "tags": "tags",
			"tag_names": map[string]any{"path": "/api/tags/", "items": "results", "id": "id", "name": "name"},
			"stat":      map[string]any{"path": "/api/documents/{id}/", "size": "size"},
			"download":  "/api/documents/{id}/download/", "delete": map[string]any{"path": "/api/documents/{id}/"}}
		answer["drive"] = map[string]any{"auth": "own", "view": "documents", "tree": []any{
			map[string]any{"folder": "All documents", "files": files, "upload": map[string]any{"path": "/api/documents/post_document/",
				"field": "document", "form": map[string]string{"title": "${file.name}"}, "types": []string{"application/pdf", "text/*"}}},
		}}
	}
	writeJSON(w, 200, answer)
}

func basic(user, key string) string {
	req, _ := http.NewRequest("GET", "/", nil)
	req.SetBasicAuth(user, key)
	return strings.TrimPrefix(req.Header.Get("Authorization"), "Basic ")
}

func (f *fakeApps) serveDAV(w http.ResponseWriter, r *http.Request) {
	user, key, ok := r.BasicAuth()
	p, known := f.person("cloud", key)
	if !ok || !known || f.username(p) != user {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	prefix := "/remote.php/dav/files/" + user
	if f.davTop {
		prefix = ""
	}
	if !strings.HasPrefix(r.URL.Path, prefix) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	f.mu.Lock()
	hook := f.onDAV
	f.mu.Unlock()
	if hook != nil && hook(w, r) {
		return
	}
	if r.Method == "PUT" && r.Header.Get("If-None-Match") == "*" {
		if _, err := os.Stat(filepath.Join(f.root, user, strings.TrimPrefix(r.URL.Path, prefix))); err == nil {
			w.WriteHeader(http.StatusPreconditionFailed) // as Nextcloud does (the handler below knows no conditions)
			return
		}
	}
	h := &webdav.Handler{Prefix: prefix, FileSystem: webdav.Dir(filepath.Join(f.root, user)), LockSystem: webdav.NewMemLS()}
	h.ServeHTTP(w, r)
}

type fakeAsset struct {
	ID, Name, Body string
}

func (f *fakeApps) assets(person string) []fakeAsset {
	who := f.username(person)
	out := []fakeAsset{{"a1", "beach.jpg", "beach of " + who}, {"a2", "beach.jpg", "another beach of " + who},
		{"a3", ".dotfile.jpg", "dot"}, {"../x", "escape.jpg", "no"}, {"a5", "city/night.jpg", "night of " + who}}
	if person == bobID {
		out = out[:1]
	}
	return out
}

func (f *fakeApps) serveAPI(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	hang, redirect, hook := f.hang, f.redirect, f.onAPI
	f.mu.Unlock()
	if hook != nil && hook(w, r) {
		return
	}
	if hang {
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
		return
	}
	if redirect {
		http.Redirect(w, r, "http://elsewhere.example/", http.StatusFound)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/documents/") || strings.HasPrefix(r.URL.Path, "/api/tags/") {
		f.serveDocs(w, r)
		return
	}
	p, ok := f.person("photos", r.Header.Get("x-api-key"))
	if !ok {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	assets := f.assets(p)
	item := func(a fakeAsset) map[string]any {
		return map[string]any{"id": a.ID, "originalFileName": a.Name, "fileModifiedAt": "2026-05-01T10:00:00.000Z",
			"originalMimeType": "image/jpeg", "exifInfo": map[string]any{"fileSizeInByte": len(a.Body)}}
	}
	switch {
	case r.URL.Path == "/api/search/metadata" && r.Method == "POST":
		var body struct{ Page, Size int }
		_ = json.NewDecoder(r.Body).Decode(&body)
		var page []any
		for i := (body.Page - 1) * body.Size; i >= 0 && i < len(assets) && i < body.Page*body.Size; i++ {
			page = append(page, item(assets[i]))
		}
		writeJSON(w, 200, map[string]any{"assets": map[string]any{"items": orEmpty(page)}})
	case r.URL.Path == "/api/albums":
		writeJSON(w, 200, []any{map[string]any{"id": "al1", "albumName": "Holidays"}})
	case r.URL.Path == "/api/albums/al1":
		writeJSON(w, 200, map[string]any{"assets": []any{item(assets[0])}})
	case strings.HasPrefix(r.URL.Path, "/api/assets/"):
		rest := strings.TrimPrefix(r.URL.EscapedPath(), "/api/assets/")
		id, what, _ := strings.Cut(rest, "/")
		for _, a := range assets {
			if a.ID == id {
				if what == "thumbnail" {
					w.Header().Set("Content-Type", "image/jpeg")
					_, _ = io.WriteString(w, "thumb of "+a.ID)
					return
				}
				f.mu.Lock()
				stall := f.stall
				f.mu.Unlock()
				if stall {
					_, _ = io.WriteString(w, a.Body[:5])
					w.(http.Flusher).Flush()
					<-r.Context().Done()
					return
				}
				http.ServeContent(w, r, "", time.Time{}, strings.NewReader(a.Body))
				return
			}
		}
		http.NotFound(w, r)
	default:
		http.NotFound(w, r)
	}
}

func orEmpty(v []any) []any {
	if v == nil {
		return []any{}
	}
	return v
}

func (f *fakeApps) serveDocs(w http.ResponseWriter, r *http.Request) {
	key, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Token ")
	p, ok := f.person("docs", key)
	if !ok {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	docs := []map[string]any{
		{"id": json.Number("3"), "original_file_name": "invoice.pdf", "title": "Invoice March", "tags": []any{1, 2}},
		{"id": json.Number("1"), "original_file_name": "invoice.pdf", "title": "Invoice January", "tags": []any{1}},
		{"id": json.Number("7"), "original_file_name": "letter.pdf", "title": "A letter of " + f.username(p), "tags": []any{}},
	}
	switch {
	case r.URL.Path == "/api/tags/":
		f.mu.Lock()
		f.tagCalls++
		status, onTags := f.tagsStatus, f.onTags
		f.mu.Unlock()
		if onTags != nil {
			onTags(r)
		}
		if status != 0 {
			http.Error(w, "not for this role", status)
			return
		}
		writeJSON(w, 200, map[string]any{"results": []any{map[string]any{"id": 1, "name": "Bills"}, map[string]any{"id": 2, "name": "2026"}}})
	case r.URL.Path == "/api/documents/post_document/" && r.Method == "POST":
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			http.Error(w, "bad form", 400)
			return
		}
		file, header, err := r.FormFile("document")
		if err != nil {
			http.Error(w, "no document", 400)
			return
		}
		raw, _ := io.ReadAll(file)
		f.mu.Lock()
		f.uploads = append(f.uploads, fmt.Sprintf("%s %s %s %s", f.username(p), header.Filename, r.FormValue("title"), raw))
		f.mu.Unlock()
		writeJSON(w, 200, "a-task-id")
	case r.URL.Path == "/api/documents/":
		f.mu.Lock()
		status := f.docsStatus
		f.mu.Unlock()
		if status != 0 {
			http.Error(w, "not for this role", status)
			return
		}
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		if page == 0 {
			page = 1
		}
		var out []any
		for i := (page - 1) * 2; i < len(docs) && i < page*2; i++ {
			out = append(out, docs[i])
		}
		next := any(nil)
		if page*2 < len(docs) {
			// Written with the app's own web address, as an app behind a proxy does.
			next = "https://docs.example.com/api/documents/?page=" + strconv.Itoa(page+1) + "&page_size=2"
		}
		writeJSON(w, 200, map[string]any{"results": orEmpty(out), "next": next})
	default:
		id, what, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/api/documents/"), "/")
		for _, d := range docs {
			if d["id"].(json.Number).String() != id {
				continue
			}
			body := "pdf " + id + " of " + f.username(p)
			switch {
			case what == "download":
				http.ServeContent(w, r, "", time.Time{}, strings.NewReader(body))
			case r.Method == "DELETE":
				f.mu.Lock()
				f.deleted = append(f.deleted, f.username(p)+" "+id)
				f.mu.Unlock()
				w.WriteHeader(http.StatusNoContent)
			default:
				writeJSON(w, 200, map[string]any{"id": d["id"], "size": len(body)})
			}
			return
		}
		http.NotFound(w, r)
	}
}

// appsDrive is a Drive with the three apps: Cloud and Docs for Anna and Bob, Photos for Anna only.
func appsDrive(t *testing.T) (*Drive, *Config, *fakeApps, *string) {
	t.Helper()
	d, c, sub := webDrive(t)
	f := newFakeApps(t, d.StateDir)
	c.Door = f.door.URL
	c.Apps = append(c.Apps,
		AppFolders{ID: "cloud", Name: "Cloud", URL: "https://cloud.example.com/",
			Files: &AppFiles{Name: "Cloud", Kind: "webdav", View: "files", Write: true, People: []string{annaID, bobID}}},
		AppFolders{ID: "photos", Name: "Photos", URL: "https://photos.example.com",
			Files: &AppFiles{Name: "Photos", Kind: "tree", View: "photos", People: []string{annaID}}},
		AppFolders{ID: "docs", Name: "Docs", Files: &AppFiles{Name: "Docs", Kind: "tree", View: "documents", Write: true,
			People: []string{annaID, bobID}}},
	)
	writeConfig(t, d, c)
	return d, c, f, sub
}

func writeConfig(t *testing.T, d *Drive, c *Config) {
	t.Helper()
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
}

func names(items []appItem) []string {
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.Name
		if it.Dir {
			out[i] += "/"
		}
	}
	return out
}

func readApp(t *testing.T, v *appView, rel string, off int64) string {
	t.Helper()
	r, _, err := v.Open(context.Background(), rel, off)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	raw, _ := io.ReadAll(r)
	return string(raw)
}

func TestAppsEachSeesOnlyTheirOwn(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	anna := d.appsService().appsFor(c, c.People[0])
	bob := d.appsService().appsFor(c, c.People[1])
	if got := names(anna.top()); strings.Join(got, ",") != "Cloud/,Docs/,Photos/" {
		t.Fatalf("anna's apps: %v", got)
	}
	if got := names(bob.top()); strings.Join(got, ",") != "Cloud/,Docs/" {
		t.Fatalf("bob's apps: %v", got)
	}
	// WebDAV: each their own files, a hidden name by its own.
	items, err := anna.List(ctx, "Cloud")
	if err != nil || strings.Join(names(items), ",") != "Documents/,.hidden" {
		t.Fatalf("anna's cloud: %v %v", names(items), err)
	}
	if items[0].Open != "/apps/files/files?dir=%2FDocuments" {
		t.Fatalf("a folder's page: %q", items[0].Open)
	}
	if got := readApp(t, anna, "Cloud/Documents/anna.txt", 0); got != "the notes of anna" {
		t.Fatalf("anna reads %q", got)
	}
	if got := readApp(t, bob, "Cloud/Documents/bob.k.txt", 4); got != "notes of bob.k" {
		t.Fatalf("bob reads from 4: %q", got)
	}
	if _, _, err := bob.Open(ctx, "Cloud/Documents/anna.txt", 0); err != errNotFound {
		t.Fatalf("bob reads anna's: %v", err)
	}
	if _, err := bob.List(ctx, "Photos"); err != errNotFound {
		t.Fatalf("bob opens Photos: %v", err)
	}
	// A tree paged in its body: equal names numbered in id order, an id with .. left out, a / in a name made safe.
	items, err = anna.List(ctx, "Photos/All photos")
	if err != nil || strings.Join(names(items), ",") != "_.dotfile.jpg,beach (2).jpg,beach.jpg,city_night.jpg" {
		t.Fatalf("anna's photos: %v %v", names(items), err)
	}
	beach, _ := find(items, "beach.jpg")
	if beach.ref != "a1" || beach.Size != len64("beach of anna") || beach.Type != "image/jpeg" || beach.Open != "/photos/a1" || !beach.Thumb {
		t.Fatalf("beach: %+v", beach)
	}
	if got := readApp(t, anna, "Photos/All photos/beach (2).jpg", 0); got != "another beach of anna" {
		t.Fatalf("the second beach: %q", got)
	}
	if got := readApp(t, anna, "Photos/Albums/Holidays/beach.jpg", 6); got != "of anna" {
		t.Fatalf("in the album, from 6: %q", got)
	}
	// Paged by next: only its path and query are used (on the app itself); sizes by stat; tags by name.
	docs, err := bob.List(ctx, "Docs/All documents")
	if err != nil || strings.Join(names(docs), ",") != "invoice (2).pdf,invoice.pdf,letter.pdf" {
		t.Fatalf("bob's documents: %v %v", names(docs), err)
	}
	first, _ := find(docs, "invoice.pdf")
	if first.ref != "1" || first.Title != "Invoice January" || strings.Join(first.Tags, ",") != "Bills" || first.Size != len64("pdf 1 of bob.k") {
		t.Fatalf("invoice: %+v", first)
	}
	third, _ := find(docs, "invoice (2).pdf")
	if strings.Join(third.Tags, ",") != "Bills,2026" {
		t.Fatalf("tags: %v", third.Tags)
	}
	letter, _ := find(docs, "letter.pdf")
	if letter.Title != "A letter of bob.k" {
		t.Fatalf("bob's letter: %+v", letter)
	}
	// The door was asked once per person and app (kept), never with a wrong token.
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.doorAsks[annaID+"/photos"] != 1 || f.doorAsks[bobID+"/docs"] != 1 {
		t.Fatalf("door asks: %v", f.doorAsks)
	}
}

func len64(s string) int64 { return int64(len(s)) }

// An app may serve the person's files at the top of its address.
func TestAppsAtTheTop(t *testing.T) {
	d, _, f, _ := appsDrive(t)
	f.davTop = true
	put(t, filepath.Join(f.root, "anna", "a.txt"), "a")
	do := davAs(t, d, annaID)
	if got := davList(t, do, "/dav/apps/Cloud"); !slices.Equal(got, []string{".hidden", "Documents", "a.txt"}) {
		t.Fatalf("%q", got)
	}
	if got := do("GET", at("/dav/apps/Cloud/Documents/anna.txt"), "").Body.String(); got != "the notes of anna" {
		t.Fatalf("read %q", got)
	}
	if rec := do("PUT", at("/dav/apps/Cloud/a.txt"), "new"); rec.Code >= 300 || read(t, filepath.Join(f.root, "anna", "a.txt")) != "new" {
		t.Fatalf("write: %d", rec.Code)
	}
}

func TestAppsWrites(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	anna := d.appsService().appsFor(c, c.People[0])
	if _, err := anna.Put(ctx, "Cloud/Documents", "new.txt", strings.NewReader("hello"), 5, time.Time{}, true); err != nil {
		t.Fatal(err)
	}
	name, err := anna.Put(ctx, "Cloud/Documents", "new.txt", strings.NewReader("again"), 5, time.Time{}, true)
	if err != nil || name != "new (2).txt" {
		t.Fatalf("a taken name: %q %v", name, err)
	}
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", "new (2).txt")); string(raw) != "again" {
		t.Fatalf("in the app: %q", raw)
	}
	if err := anna.Mkdir(ctx, "Cloud/Documents/Sub"); err != nil {
		t.Fatal(err)
	}
	if err := anna.Move(ctx, "Cloud/Documents/new.txt", "Cloud/Documents/Sub/moved.txt", false); err != nil {
		t.Fatal(err)
	}
	if err := anna.Move(ctx, "Cloud/Documents/Sub/moved.txt", "Docs/All documents/x.txt", false); err != errCrossApp {
		t.Fatalf("a move between apps: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", "Sub", "moved.txt")); string(raw) != "hello" {
		t.Fatalf("moved: %q", raw)
	}
	if err := anna.Delete(ctx, "Cloud/Documents/Sub"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(f.root, "anna", "Documents", "Sub")); !os.IsNotExist(err) {
		t.Fatalf("deleted folder: %v", err)
	}
	// A read-only app refuses every change before asking it.
	if _, err := anna.Put(ctx, "Photos/All photos", "x.jpg", strings.NewReader("x"), 1, time.Time{}, true); err != errAppReadOnly {
		t.Fatalf("put to photos: %v", err)
	}
	if err := anna.Delete(ctx, "Photos/All photos/beach.jpg"); err != errAppReadOnly {
		t.Fatalf("delete in photos: %v", err)
	}
	// Uploads to a tree: the declared form, refused before sending when the type is not one it takes; deletes.
	if _, err := anna.Put(ctx, "Docs/All documents", "scan.pdf", strings.NewReader("%PDF-1"), 6, time.Time{}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := anna.Put(ctx, "Docs/All documents", "song.mp3", strings.NewReader("ID3"), 3, time.Time{}, true); err != errAppRefusedFile {
		t.Fatalf("a type the app does not take: %v", err)
	}
	if err := anna.Delete(ctx, "Docs/All documents/invoice (2).pdf"); err != nil {
		t.Fatal(err)
	}
	if err := anna.Mkdir(ctx, "Docs/All documents/New"); err != errForbidden {
		t.Fatalf("a folder in a tree: %v", err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if strings.Join(f.uploads, "|") != "anna scan.pdf scan.pdf %PDF-1" || strings.Join(f.deleted, "|") != "anna 3" {
		t.Fatalf("uploads %q, deleted %q", f.uploads, f.deleted)
	}
}

func TestAppsRefusedKeyIsRemadeOnce(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	anna := d.appsService().appsFor(c, c.People[0])
	if _, err := anna.List(ctx, "Cloud"); err != nil {
		t.Fatal(err)
	}
	// The app stops taking the key (revoked in the app): one refusal to the door, a new key, the call again.
	f.mu.Lock()
	f.stale[annaID+"/cloud"] = true
	f.mu.Unlock()
	d.appsService().forgetApp(annaID, "cloud")
	if items, err := anna.List(ctx, "Cloud/Documents"); err != nil || len(items) != 1 {
		t.Fatalf("after a new key: %v %v", names(items), err)
	}
	f.mu.Lock()
	if f.refusals[annaID+"/cloud"] != 1 || f.generation[annaID+"/cloud"] != 1 {
		t.Fatalf("refusals %v generations %v", f.refusals, f.generation)
	}
	// A door that can't make a new one: the folder says the key is refused, and nothing loops.
	f.noKey[annaID+"/photos"] = "refused"
	f.mu.Unlock()
	if _, err := anna.List(ctx, "Photos"); describe(err) != "refused" {
		t.Fatalf("photos with a refused key: %v", err)
	}
	if e := fileError(stateErr("add_key")); e.Status != http.StatusConflict || e.Code != "app_add_key" {
		t.Fatalf("add_key on the pages: %+v", e)
	}
	// The state is asked without making a key.
	f.mu.Lock()
	f.noKey[bobID+"/docs"] = "no_key"
	f.mu.Unlock()
	bob := d.appsService().appsFor(c, c.People[1])
	if got := bob.state(ctx, bob.apps["Docs"]); got != "no_key" {
		t.Fatalf("bob's docs state: %q", got)
	}
}

func TestAppsLimits(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	anna := d.appsService().appsFor(c, c.People[0])
	// A redirect is not followed.
	f.mu.Lock()
	f.redirect = true
	f.mu.Unlock()
	if _, err := anna.List(ctx, "Photos/All photos"); fileError(err).Code != "app_failed" {
		t.Fatalf("a redirect: %v", err)
	}
	// An app that hangs ends at the limit.
	f.mu.Lock()
	f.redirect, f.hang = false, true
	f.mu.Unlock()
	old := appCallLimit
	appCallLimit = 300 * time.Millisecond
	t.Cleanup(func() { appCallLimit = old })
	start := time.Now()
	_, err := anna.List(ctx, "Photos/Albums")
	if took := time.Since(start); describe(err) != "unreachable" || took > 3*time.Second {
		t.Fatalf("a hanging app: %v after %s", err, took)
	}
	// Ids Drive would put in a path are checked; paths and next pages stay on the app.
	for id, ok := range map[string]bool{"a1": true, "123": true, "../x": false, "a/b": false, "a%2Fb": false, "": false} {
		if validItemID(id) != ok {
			t.Errorf("id %q: %v", id, !ok)
		}
	}
	for next, want := range map[string]string{"https://elsewhere.example/api/x/?page=2": "/api/x/?page=2",
		"/api/x/?page=3": "/api/x/?page=3", "//evil/x": "/x", "javascript:alert(1)": "", "/api/../admin": ""} {
		got, _ := samePathQuery(next)
		if got != want {
			t.Errorf("next %q: %q, want %q", next, got, want)
		}
	}
	if _, err := appBase("http://example.com:80"); err == nil {
		t.Error("a base by name")
	}
}

func TestAppsReloadDropsAccess(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	anna := d.appsService().appsFor(c, c.People[0])
	if _, err := anna.List(ctx, "Photos/All photos"); err != nil {
		t.Fatal(err)
	}
	// Anna may no longer open Photos: at the reload her folder, its key and its listings go at once.
	c.Apps[2].Files.People = nil
	writeConfig(t, d, c)
	again := d.appsService().appsFor(d.currentConfig(), c.People[0])
	if _, ok := again.apps["Photos"]; ok {
		t.Fatal("photos still listed")
	}
	if _, err := again.List(ctx, "Photos/All photos"); err != errNotFound {
		t.Fatalf("photos after the reload: %v", err)
	}
	d.apps.mu.Lock()
	for k := range d.apps.lists {
		if strings.Contains(k, "/photos/") {
			t.Errorf("a listing kept: %s", k)
		}
	}
	d.apps.mu.Unlock()
	d.apps.door.mu.Lock()
	if _, ok := d.apps.door.cache[annaID+"/photos"]; ok {
		t.Error("the key kept")
	}
	d.apps.door.mu.Unlock()
	_ = f
	// An older config (no files, no door) still loads.
	old := `{"schema":"youeye.drive.config.v1","people":[],"shared":[],"apps":[{"id":"jellyfin","name":"Jellyfin","folders":[]}]}`
	var oc Config
	if err := json.Unmarshal([]byte(old), &oc); err != nil || oc.Validate() != nil {
		t.Fatalf("an older config: %v", err)
	}
}

func TestAppsOnThePages(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	code, me := b.json("GET", "/api/me", nil)
	if code != 200 || me["apps_root"] != "apps" {
		t.Fatalf("me: %v", me)
	}
	code, out := b.json("GET", "/api/files?path=/apps", nil)
	entries, _ := out["entries"].([]any)
	if code != 200 || len(entries) != 3 {
		t.Fatalf("the apps folder: %d %v", code, out)
	}
	f.mu.Lock()
	f.noKey[annaID+"/docs"] = "add_key"
	f.mu.Unlock()
	d.apps.door.forget(annaID, "docs")
	code, out = b.json("GET", "/api/files?path=/apps", nil)
	states := map[string]string{}
	for _, e := range out["entries"].([]any) {
		m := e.(map[string]any)
		states[m["name"].(string)], _ = m["state"].(string)
	}
	if states["Docs"] != "add_key" || states["Cloud"] != "" {
		t.Fatalf("states: %v", states)
	}
	if code, out := b.json("GET", "/api/files?path=/apps/Docs", nil); code != http.StatusConflict || out["error"] != "app_add_key" {
		t.Fatalf("docs without a key: %d %v", code, out)
	}
	code, out = b.json("GET", "/api/files?path=/apps/Cloud/Documents", nil)
	if code != 200 || len(out["entries"].([]any)) != 1 {
		t.Fatalf("cloud documents: %d %v", code, out)
	}
	// What the pages may offer in a folder: a writable WebDAV app takes uploads in any folder; a read-only app none.
	if place, _ := out["app"].(map[string]any); place["kind"] != "webdav" || place["write"] != true || place["upload"] != true {
		t.Fatalf("cloud's place: %v", out["app"])
	}
	code, out = b.json("GET", "/api/files?path=/apps/Photos", nil)
	if place, _ := out["app"].(map[string]any); code != 200 || place["view"] != "photos" || place["write"] != false || place["upload"] != false {
		t.Fatalf("photos' place: %d %v", code, out)
	}
	// A range of an app's file.
	rec := b.do("GET", "/api/download?path=/apps/Photos/All%20photos/beach.jpg", nil, "Range", "bytes=6-7")
	if rec.Code != http.StatusPartialContent || rec.Body.String() != "of" || rec.Header().Get("Content-Range") != "bytes 6-7/13" {
		t.Fatalf("a range: %d %q %s", rec.Code, rec.Body, rec.Header())
	}
	rec = b.do("GET", "/api/download?path=/apps/Photos/All%20photos/beach.jpg&thumbnail=1", nil)
	if rec.Code != 200 || rec.Body.String() != "thumb of a1" {
		t.Fatalf("a thumbnail: %d %q", rec.Code, rec.Body)
	}
	// Save a copy to Home; send a file from Home to the app.
	code, out = b.json("POST", "/api/copy", map[string]any{"paths": []string{"/apps/Cloud/Documents/anna.txt"}, "to": "/home"})
	if code != 200 || out["results"].([]any)[0].(map[string]any)["to"] != "/home/anna.txt" {
		t.Fatalf("save a copy: %d %v", code, out)
	}
	if raw, _ := os.ReadFile(filepath.Join(HomePath(annaID), "anna.txt")); string(raw) != "the notes of anna" {
		t.Fatalf("in Home: %q", raw)
	}
	code, out = b.json("POST", "/api/copy", map[string]any{"paths": []string{"/home/anna.txt"}, "to": "/apps/Cloud"})
	if code != 200 || out["results"].([]any)[0].(map[string]any)["to"] != "/apps/Cloud/anna.txt" {
		t.Fatalf("send to the app: %d %v", code, out)
	}
	if code, out := b.json("POST", "/api/move", map[string]any{"paths": []string{"/home/anna.txt"}, "to": "/apps/Cloud"}); code != 200 ||
		out["results"].([]any)[0].(map[string]any)["error"] != "cross_app" {
		t.Fatalf("a move into an app: %d %v", code, out)
	}
	// An upload into the app: pieces wait in Home, the file goes to the app at the finish.
	code, out = b.json("POST", "/api/uploads", map[string]any{"path": "/apps/Cloud/Documents", "name": "up.txt", "size": 5})
	if code != http.StatusCreated {
		t.Fatalf("upload start: %d %v", code, out)
	}
	id := out["id"].(string)
	if rec := b.do("PUT", "/api/uploads/"+id, bytes.NewReader([]byte("piece")), "Upload-Offset", "0"); rec.Code != 200 {
		t.Fatalf("piece: %d %s", rec.Code, rec.Body)
	}
	code, out = b.json("POST", "/api/uploads/"+id+"/finish", nil)
	if code != 200 || out["path"] != "/apps/Cloud/Documents/up.txt" {
		t.Fatalf("finish: %d %v", code, out)
	}
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", "up.txt")); string(raw) != "piece" {
		t.Fatalf("uploaded: %q", raw)
	}
	parts, _ := filepath.Glob(filepath.Join(HomePath(annaID), uploadsDir, "*.part"))
	if len(parts) != 0 {
		t.Fatalf("parts left: %v", parts)
	}
	// Delete, rename, a new folder; nothing of the kind in a read-only app.
	if code, out := b.json("POST", "/api/rename", map[string]any{"path": "/apps/Cloud/Documents/up.txt", "name": "down.txt"}); code != 200 {
		t.Fatalf("rename: %d %v", code, out)
	}
	if code, out := b.json("POST", "/api/folders", map[string]any{"path": "/apps/Photos/All photos/x"}); code != http.StatusForbidden || out["error"] != "read_only" {
		t.Fatalf("a folder in photos: %d %v", code, out)
	}
	code, out = b.json("POST", "/api/delete", map[string]any{"paths": []string{"/apps/Cloud/Documents/down.txt", "/apps/Photos/All photos/beach.jpg"}})
	results := out["results"].([]any)
	if code != 200 || results[0].(map[string]any)["error"] != nil || results[1].(map[string]any)["error"] != "read_only" {
		t.Fatalf("delete: %d %v", code, out)
	}
	// Bob has no Photos.
	bob := signIn(t, d, sub, bobID)
	if code, _ := bob.json("GET", "/api/files?path=/apps/Photos", nil); code != http.StatusNotFound {
		t.Fatalf("bob's photos: %d", code)
	}
}

func TestAppsOverWebDAV(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	code, out := control(t, d.controlHandler(), "POST", "/internal/v1/people/"+c.People[0].ID+"/devices", `{"name":"Laptop"}`)
	if code != http.StatusCreated {
		t.Fatalf("device: %d %v", code, out)
	}
	login, password := out["device"].(map[string]any)["login"].(string), out["password"].(string)
	dav := http.HandlerFunc(d.serveDAV)
	do := func(method, path, body string, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.SetBasicAuth(login, password)
		for i := 0; i+1 < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		dav.ServeHTTP(rec, req)
		return rec
	}
	if rec := do("PROPFIND", "/dav/", "", "Depth", "1"); rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "/dav/Apps/") {
		t.Fatalf("the top: %d %s", rec.Code, rec.Body)
	}
	if rec := do("PROPFIND", "/dav/apps/Photos/All%20photos/", "", "Depth", "1"); rec.Code != http.StatusMultiStatus ||
		!strings.Contains(rec.Body.String(), "beach%20%282%29.jpg") {
		t.Fatalf("photos: %d %s", rec.Code, rec.Body)
	}
	if rec := do("GET", "/dav/apps/Photos/All%20photos/beach.jpg", "", "Range", "bytes=0-4"); rec.Code != http.StatusPartialContent || rec.Body.String() != "beach" {
		t.Fatalf("a range over WebDAV: %d %q", rec.Code, rec.Body)
	}
	if rec := do("PUT", "/dav/apps/Cloud/Documents/from-laptop.txt", "laptop"); rec.Code != http.StatusCreated {
		t.Fatalf("put: %d %s", rec.Code, rec.Body)
	}
	if raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", "from-laptop.txt")); string(raw) != "laptop" {
		t.Fatalf("in the app: %q", raw)
	}
	// Every change to a read-only app, and to the app folders themselves, is refused as one.
	for _, change := range [][]string{{"PUT", "/dav/apps/Photos/All%20photos/x.jpg"}, {"MKCOL", "/dav/apps/Photos/new"},
		{"DELETE", "/dav/apps/Photos/All%20photos/beach.jpg"}, {"DELETE", "/dav/apps/Cloud"}, {"PUT", "/dav/apps/x.txt"}, {"MKCOL", "/dav/apps/New"},
		// Refused only when the app gets the file, at its end: a type it does not take.
		{"PUT", "/dav/apps/Docs/All%20documents/song.mp3"},
		{"COPY", "/dav/apps/Cloud/Documents/from-laptop.txt", "Destination", "http://example.com/dav/apps/Docs/All%20documents/song.mp3"},
		{"MOVE", "/dav/apps/Photos/All%20photos/beach.jpg", "Destination", "http://example.com/dav/apps/Photos/b.jpg"},
		{"COPY", "/dav/apps/Cloud/Documents/from-laptop.txt", "Destination", "http://example.com/dav/apps/Photos/b.txt"}} {
		if rec := do(change[0], change[1], "", change[2:]...); rec.Code != http.StatusForbidden || strings.TrimSpace(rec.Body.String()) != "Forbidden" {
			t.Errorf("%v: %d %q", change, rec.Code, rec.Body)
		}
	}
	if rec := do("MKCOL", "/dav/apps/Cloud", ""); rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("a folder that is there: %d", rec.Code)
	}
	for _, missing := range []string{"GET", "DELETE"} {
		if rec := do(missing, "/dav/apps/Cloud/Documents/none.txt", ""); rec.Code != http.StatusNotFound {
			t.Errorf("%s of a missing file: %d", missing, rec.Code)
		}
	}
	if rec := do("MOVE", "/dav/apps/Cloud/Documents/from-laptop.txt", "", "Destination", "http://example.com/dav/home/from-laptop.txt"); rec.Code != http.StatusBadGateway {
		t.Fatalf("a move out of the app: %d", rec.Code)
	}
	if rec := do("COPY", "/dav/apps/Cloud/Documents/from-laptop.txt", "", "Destination", "http://example.com/dav/home/from-laptop.txt"); rec.Code != http.StatusCreated {
		t.Fatalf("a copy to Home: %d %s", rec.Code, rec.Body)
	}
	if raw, _ := os.ReadFile(filepath.Join(HomePath(annaID), "from-laptop.txt")); string(raw) != "laptop" {
		t.Fatalf("copied to Home: %q", raw)
	}
	if rec := do("DELETE", "/dav/apps/Cloud/Documents/from-laptop.txt", ""); rec.Code != http.StatusNoContent {
		t.Fatalf("delete: %d", rec.Code)
	}
	staging, _ := filepath.Glob(filepath.Join(HomePath(annaID), uploadsDir, "*.part"))
	if len(staging) != 0 {
		t.Fatalf("staging left: %v", staging)
	}
}

func TestAppsNamesAndConfig(t *testing.T) {
	items := []appItem{{Name: "a (2).txt", ref: "9"}, {Name: "A.txt", ref: "10"}, {Name: "a.txt", ref: "2"}, {Name: "x/y", ref: "3"},
		{Name: "..", ref: "4"}, {Name: "", ref: "bad/ref"}, {Name: "Folder", Dir: true, ref: "5"}, {Name: "folder", Dir: true, ref: "6"}}
	uniqueNames(items, idLess)
	got := map[string]string{}
	for _, it := range items {
		got[it.ref] = it.Name
	}
	want := map[string]string{"9": "a (2).txt", "2": "a.txt", "10": "A (3).txt", "3": "x_y", "4": "4", "bad/ref": "bad_ref",
		"5": "Folder", "6": "folder (2)"}
	for ref, name := range want {
		if got[ref] != name {
			t.Errorf("%s: %q, want %q (all %v)", ref, got[ref], name, got)
		}
	}
	c := testConfig()
	c.Door = "http://10.0.0.16:3000"
	c.Apps = append(c.Apps, AppFolders{ID: "cloud", Name: "Cloud", Files: &AppFiles{Name: "Cloud", Kind: "webdav", View: "files",
		People: []string{c.People[0].ID}}})
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(c *Config){
		"a door by name":       func(c *Config) { c.Door = "http://control:3000" },
		"a door over https":    func(c *Config) { c.Door = "https://10.0.0.16:3000" },
		"a door with a path":   func(c *Config) { c.Door = "http://10.0.0.16:3000/x" },
		"an unknown kind":      func(c *Config) { c.Apps[len(c.Apps)-1].Files.Kind = "ftp" },
		"an unknown view":      func(c *Config) { c.Apps[len(c.Apps)-1].Files.View = "music" },
		"a folder name with /": func(c *Config) { c.Apps[len(c.Apps)-1].Files.Name = "a/b" },
		"someone not here":     func(c *Config) { c.Apps[len(c.Apps)-1].Files.People = []string{"nobody"} },
	} {
		bad := testConfig()
		bad.Door = c.Door
		bad.Apps = append(bad.Apps, AppFolders{ID: "cloud", Name: "Cloud", Files: &AppFiles{Name: "Cloud", Kind: "webdav", View: "files",
			People: []string{c.People[0].ID}}})
		change(bad)
		if bad.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
