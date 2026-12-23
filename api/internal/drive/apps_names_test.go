package drive

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// scans makes the fake Docs app hold documents that can come and go; a download is "doc <id>".
type scans struct {
	mu      sync.Mutex
	docs    [][2]string // id, name
	deleted []string
}

func (s *scans) set(docs ...[2]string) { s.mu.Lock(); s.docs = docs; s.mu.Unlock() }

// gone is what was deleted in the app since it was asked last.
func (s *scans) gone() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := strings.Join(s.deleted, ",")
	s.deleted = nil
	return out
}

func (s *scans) serve(f *fakeApps) {
	f.hook(nil, func(w http.ResponseWriter, r *http.Request) bool {
		rest, ok := strings.CutPrefix(r.URL.Path, "/api/documents/")
		if !ok || r.Method == "POST" {
			return false
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if rest == "" {
			out := []any{}
			for _, doc := range s.docs {
				out = append(out, map[string]any{"id": doc[0], "original_file_name": doc[1], "tags": []any{}})
			}
			writeJSON(w, 200, map[string]any{"results": out, "next": nil})
			return true
		}
		id, what, _ := strings.Cut(rest, "/")
		at := slices.IndexFunc(s.docs, func(doc [2]string) bool { return doc[0] == id })
		switch {
		case at < 0:
			http.NotFound(w, r)
		case what == "download/":
			_, _ = io.WriteString(w, "doc "+id)
		case r.Method == "DELETE":
			s.deleted = append(s.deleted, id)
			s.docs = slices.Delete(slices.Clone(s.docs), at, at+1)
			w.WriteHeader(http.StatusNoContent)
		default:
			writeJSON(w, 200, map[string]any{"id": id, "size": len("doc " + id)})
		}
		return true
	})
}

func scanned(ids ...string) (docs [][2]string) {
	for _, id := range ids {
		docs = append(docs, [2]string{id, "scan.pdf"})
	}
	return docs
}

const allDocs = "/apps/Docs/All documents/"

// listedIDs is what the page lists in the documents, as "name=id".
func listedIDs(t *testing.T, b *browser) string {
	t.Helper()
	code, out := b.json("GET", "/api/files?path="+url.QueryEscape(strings.TrimSuffix(allDocs, "/")), nil)
	if code != 200 {
		t.Fatalf("the documents: %d %v", code, out)
	}
	var list []string
	for _, e := range out["entries"].([]any) {
		e := e.(map[string]any)
		list = append(list, fmt.Sprint(e["name"], "=", e["id"]))
	}
	slices.Sort(list)
	return strings.Join(list, " ")
}

// Documents of one name are told apart by a number, and each keeps its number while others go: deleting the first two
// of three deletes those two, in one request of the pages, in two over WebDAV, and over SMB.
func TestAppsDeletingEqualNames(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	var s scans
	s.serve(f)
	anna := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	for name, remove := range map[string]func(first, second string){
		"the pages": func(first, second string) {
			if _, out := anna.json("POST", "/api/delete", map[string]any{"paths": []string{allDocs + first, allDocs + second}}); len(results(out)) != 2 ||
				results(out)[0] != "" || results(out)[1] != "" {
				t.Fatalf("delete: %v", out)
			}
		},
		"WebDAV": func(first, second string) {
			for _, name := range []string{first, second} {
				if rec := do("DELETE", at("/dav"+allDocs+name), nil); rec.Code != http.StatusNoContent {
					t.Fatalf("DELETE %s: %d", name, rec.Code)
				}
			}
		},
		"SMB": func(first, second string) {
			for _, name := range []string{first, second} {
				// (Each request there has a view of its own, and Unlink deletes by name.)
				v := d.appsService().appsFor(c, c.People[0])
				if err := v.Delete(context.Background(), strings.TrimPrefix(allDocs, "/apps/")+name); err != nil {
					t.Fatalf("unlink %s: %v", name, err)
				}
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			d.apps = newAppsService(d.StateDir) // (Drive started just now)
			s.set(scanned("1", "2", "3")...)
			if got := listedIDs(t, anna); got != "scan (2).pdf=2 scan (3).pdf=3 scan.pdf=1" {
				t.Fatalf("listed: %s", got)
			}
			remove("scan.pdf", "scan (2).pdf")
			if got := s.gone(); got != "1,2" {
				t.Fatalf("deleted %s, not 1,2", got)
			}
			if got := listedIDs(t, anna); got != "scan (3).pdf=3" {
				t.Fatalf("left: %s", got)
			}
		})
	}
}

// A name stays its document's when another of that name comes that would be numbered before it, long after the listing
// was read, and goes to no other for a while when its document is gone.
func TestAppsNamesStay(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	var s scans
	s.serve(f)
	anna := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	var ahead atomic.Int64
	d.appsService().now = func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	get := func(name string) string {
		t.Helper()
		page := anna.do("GET", "/api/download?path="+url.QueryEscape(allDocs+name), nil)
		dav := do("GET", at("/dav"+allDocs+name), nil)
		if page.Code != dav.Code || page.Code == 200 && page.Body.String() != dav.Body.String() {
			t.Fatalf("%s: %d %s on the pages, %d %s over WebDAV", name, page.Code, page.Body, dav.Code, dav.Body)
		}
		if page.Code != 200 {
			return fmt.Sprint(page.Code)
		}
		return page.Body.String()
	}

	s.set(scanned("20")...)
	if got := listedIDs(t, anna); got != "scan.pdf=20" {
		t.Fatalf("listed: %s", got)
	}
	s.set(scanned("10", "20")...)
	ahead.Add(int64(2 * time.Minute))
	if got := get("scan.pdf"); got != "doc 20" {
		t.Fatalf("scan.pdf is now %q", got)
	}
	if got := listedIDs(t, anna); got != "scan (2).pdf=10 scan.pdf=20" {
		t.Fatalf("with the new one: %s", got)
	}
	// Gone in the app: its name is nobody's, neither the other's nor a new one's.
	s.set(scanned("10", "30")...)
	ahead.Add(int64(2 * time.Minute))
	if got := get("scan.pdf"); got != "404" {
		t.Fatalf("the deleted one's name is %q", got)
	}
	if rec := do("DELETE", at("/dav"+allDocs+"scan.pdf"), nil); rec.Code != http.StatusNotFound || s.gone() != "" {
		t.Fatalf("a delete by the deleted one's name: %d", rec.Code)
	}
	if got := get("scan (2).pdf"); got != "doc 10" {
		t.Fatalf("scan (2).pdf is now %q", got)
	}
	// One that was away has its name again.
	s.set(scanned("10", "20", "30")...)
	ahead.Add(int64(2 * time.Minute))
	if got := listedIDs(t, anna); got != "scan (2).pdf=10 scan (3).pdf=30 scan.pdf=20" {
		t.Fatalf("back again: %s", got)
	}
	// Renamed in the app: its new name, and the old one goes to nobody else either.
	s.set([2]string{"10", "scan.pdf"}, [2]string{"20", "bill.pdf"}, [2]string{"30", "scan.pdf"})
	ahead.Add(int64(2 * time.Minute))
	if got := listedIDs(t, anna); got != "bill.pdf=20 scan (2).pdf=10 scan (3).pdf=30" {
		t.Fatalf("renamed in the app: %s", got)
	}
	// In the end the name is free.
	s.set([2]string{"5", "scan.pdf"}, [2]string{"20", "bill.pdf"})
	ahead.Add(int64(nameHeldFor + time.Minute))
	if got := listedIDs(t, anna); got != "bill.pdf=20 scan.pdf=5" {
		t.Fatalf("much later: %s", got)
	}
}

// What a person puts under a name they deleted gets that name.
func TestAppsPutUnderADeletedName(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	var s scans
	s.serve(f)
	anna := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	s.set(scanned("1", "2")...)
	listedIDs(t, anna)
	if rec := do("DELETE", at("/dav"+allDocs+"scan.pdf"), nil); rec.Code != http.StatusNoContent {
		t.Fatal(rec.Code)
	}
	if got := listedIDs(t, anna); got != "scan (2).pdf=2" {
		t.Fatalf("after the delete: %s", got)
	}
	if rec := do("PUT", at("/dav"+allDocs+"scan.pdf"), strings.NewReader("a new scan")); rec.Code != http.StatusCreated {
		t.Fatalf("put: %d %s", rec.Code, rec.Body)
	}
	s.set(scanned("2", "3")...)
	if got := listedIDs(t, anna); got != "scan (2).pdf=2 scan.pdf=3" {
		t.Fatalf("after the upload: %s", got)
	}
}

// The pages send an item's id with its name: what is opened, copied and deleted is that item, or nothing, also when
// Drive started again in between and the names were given anew.
func TestAppsItemsByID(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	var s scans
	s.serve(f)
	anna := signIn(t, d, sub, annaID)
	s.set(scanned("20")...)
	if got := listedIDs(t, anna); got != "scan.pdf=20" {
		t.Fatalf("listed: %s", got)
	}
	startAgain := func(ids ...string) {
		d.apps = newAppsService(d.StateDir)
		s.set(scanned(ids...)...)
	}
	const scan = allDocs + "scan.pdf"
	ids := map[string]string{scan: "20"}
	startAgain("10", "20")
	if rec := anna.do("GET", "/api/download?path="+url.QueryEscape(scan)+"&id=20", nil); rec.Code != 200 || rec.Body.String() != "doc 20" {
		t.Fatalf("download of 20: %d %s", rec.Code, rec.Body)
	}
	if _, out := anna.json("POST", "/api/copy", map[string]any{"paths": []string{scan}, "to": "/home", "ids": ids}); results(out)[0] != "" {
		t.Fatalf("copy to Home: %v", out)
	}
	// (The name it has now, which tells it apart in Home too.)
	if got := read(t, filepath.Join(HomePath(annaID), "scan (2).pdf")); got != "doc 20" {
		t.Fatalf("copied %q", got)
	}
	if _, out := anna.json("POST", "/api/delete", map[string]any{"paths": []string{scan}, "ids": ids}); results(out)[0] != "" || s.gone() != "20" {
		t.Fatalf("delete of 20: %v", out)
	}
	startAgain("10")
	if rec := anna.do("GET", "/api/download?path="+url.QueryEscape(scan)+"&id=20", nil); rec.Code != 404 {
		t.Fatalf("download of one that is gone: %d %s", rec.Code, rec.Body)
	}
	for _, call := range []string{"/api/delete", "/api/copy"} {
		if _, out := anna.json("POST", call, map[string]any{"paths": []string{scan}, "to": "/home", "ids": ids}); results(out)[0] != "not_found" || s.gone() != "" {
			t.Fatalf("%s of one that is gone: %v", call, out)
		}
	}

	// In a WebDAV app an item's id is its own name there.
	cloud := filepath.Join(f.root, "anna", "Documents")
	put(t, filepath.Join(cloud, `a_b.txt`), "with _")
	_, out := anna.json("GET", "/api/files?path=/apps/Cloud/Documents", nil)
	for _, e := range out["entries"].([]any) {
		if e := e.(map[string]any); e["name"] != e["id"] {
			t.Fatalf("an item's id: %v", e)
		}
	}
	put(t, filepath.Join(cloud, `a\b.txt`), `with \`)
	d.apps = newAppsService(d.StateDir)
	const file = "/apps/Cloud/Documents/a_b.txt"
	if code, out := anna.json("POST", "/api/rename", map[string]any{"path": file, "id": "a_b.txt", "name": "mine.txt"}); code != 200 {
		t.Fatalf("rename: %d %v", code, out)
	}
	if got := read(t, filepath.Join(cloud, "mine.txt")); got != "with _" {
		t.Fatalf("renamed %q", got)
	}
	if code, _ := anna.json("POST", "/api/rename", map[string]any{"path": file, "id": "a_b.txt", "name": "again.txt"}); code != 404 {
		t.Fatalf("rename of one that is gone: %d", code)
	}
	if _, err := os.Stat(filepath.Join(cloud, `a\b.txt`)); err != nil {
		t.Fatal(err)
	}
}

// A file open over SMB is read on only while its name is still its own.
func TestFuseReaderStaysWithItsFile(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	var s scans
	s.serve(f)
	s.set(scanned("20")...)
	ctx, rel := context.Background(), strings.TrimPrefix(allDocs, "/apps/")+"scan.pdf"
	r, err := openFuseReader(ctx, d.appsService().appsFor(c, c.People[0]), rel)
	if err != nil {
		t.Fatal(err)
	}
	r.Release(ctx) // (its first download is over: the next read asks again)
	d.apps = newAppsService(d.StateDir)
	s.set(scanned("10", "20")...)
	v := d.appsService().appsFor(c, c.People[0])
	for ref, want := range map[string]bool{"10": true, "20": false} {
		r := newFuseReader(v, rel, ref, int64(len("doc 10")))
		if _, errno := r.Read(ctx, make([]byte, 6), 0); (errno == 0) != want {
			t.Fatalf("the file %s read on: %v", ref, errno)
		}
		r.Release(ctx)
	}
}

// A file shared by itself is copied to an app as any other; the share itself, or a folder, is not.
func TestAppsCopyOfASharedFile(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	put(t, filepath.Join(home, "Papers", "Budget.txt"), "the budget")
	put(t, filepath.Join(home, "Trip", "a.txt"), "a")
	file := "/with-me/" + share(t, anna, "/home/Papers/Budget.txt", "", map[string]string{bobID: "view"}) + "/Budget.txt"
	trip := "/with-me/" + share(t, anna, "/home/Trip", "", map[string]string{bobID: "view"}) + "/Trip"
	send := func(p string) string {
		t.Helper()
		_, out := bob.json("POST", "/api/copy", map[string]any{"paths": []string{p}, "to": "/apps/Cloud/Documents"})
		return results(out)[0]
	}
	if got := send(file); got != "" {
		t.Fatalf("a file shared by itself: %s", got)
	}
	if got := read(t, filepath.Join(f.root, "bob.k", "Documents", "Budget.txt")); got != "the budget" {
		t.Fatalf("in the app: %q", got)
	}
	if got := send(trip + "/a.txt"); got != "" {
		t.Fatalf("a file in a shared folder: %s", got)
	}
	for p, want := range map[string]string{trip: "app_folder", "/home": "top", "/with-me": "not_found"} {
		if got := send(p); got != want {
			t.Errorf("%s: %q, not %q", p, got, want)
		}
	}
	// Its name goes to another file: that one is not shared.
	if err := os.Rename(filepath.Join(home, "Papers", "Budget.txt"), filepath.Join(home, "Papers", "Old.txt")); err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(home, "Papers", "Budget.txt"), "private")
	_ = send(file)
	if got := read(t, filepath.Join(f.root, "bob.k", "Documents", "Budget.txt")); got != "the budget" {
		t.Fatalf("the other file went to the app: %q", got)
	}
	left, _ := filepath.Glob(filepath.Join(f.root, "bob.k", "Documents", "Budget (*).txt"))
	for _, name := range left {
		if read(t, name) != "the budget" {
			t.Fatalf("%s holds what isn't shared", name)
		}
	}
}

// Photos: the small picture is the photo's by its id, and an album that comes takes no other's name.
func TestAppsThumbnailByID(t *testing.T) {
	d, _, _, sub := appsDrive(t)
	anna := signIn(t, d, sub, annaID)
	const second = "/apps/Photos/All photos/beach (2).jpg"
	for id, want := range map[string]string{"a2": "thumb of a2", "a1": "thumb of a1", "a9": "404"} {
		rec := anna.do("GET", "/api/download?thumbnail=1&path="+url.QueryEscape(second)+"&id="+id, nil)
		if got := rec.Body.String(); rec.Code == 200 && got != want || rec.Code != 200 && want != fmt.Sprint(rec.Code) {
			t.Fatalf("the small picture of %s: %d %s", id, rec.Code, got)
		}
	}
}

// Two apps whose folders have one name keep theirs when another comes that is before them.
func TestAppsFolderNamesStay(t *testing.T) {
	s := newAppsService(t.TempDir())
	anna := Person{ID: annaID}
	app := func(id string) AppFolders {
		return AppFolders{ID: id, Name: id, Files: &AppFiles{Name: "Cloud", People: []string{annaID}}}
	}
	c := &Config{Apps: []AppFolders{app("nextcloud")}}
	if v := s.appsFor(c, anna); v.apps["Cloud"].ID != "nextcloud" {
		t.Fatalf("one app: %v", v.names)
	}
	c.Apps = append(c.Apps, app("filecloud"))
	for _, s := range []*appsService{s, s} {
		if v := s.appsFor(c, anna); v.apps["Cloud"].ID != "nextcloud" || v.apps["Cloud (2)"].ID != "filecloud" {
			t.Fatalf("a second one: %v", v.names)
		}
	}
	c.Apps = c.Apps[1:]
	if v := s.appsFor(c, anna); v.apps["Cloud (2)"].ID != "filecloud" || len(v.apps) != 1 {
		t.Fatalf("the first one removed: %v", v.names)
	}
}

// A folder of very many items of one name is named in a moment (everyone's apps wait for it): when it is new, when all
// were away and are back, and when all are others.
func TestAppsManyEqualNames(t *testing.T) {
	const many = 10000
	s := newAppsService(t.TempDir())
	clock := time.Now()
	s.now = func() time.Time { return clock }
	less := func(a, b string) bool { return len(a) < len(b) || len(a) == len(b) && a < b }
	named := func(from, n int) map[string]string {
		t.Helper()
		items := make([]appItem, n)
		for i := range items {
			items[i] = appItem{Name: "Scan.pdf", ref: fmt.Sprint(from + i)}
		}
		begun := time.Now()
		s.nameItems("docs", items, less, true)
		if took := time.Since(begun); took > 3*time.Second {
			t.Fatalf("%d items from %d: named in %s", n, from, took)
		}
		names, seen := map[string]string{}, map[string]bool{}
		for _, it := range items {
			if key := strings.ToLower(it.Name); seen[key] {
				t.Fatalf("two items are %s", it.Name)
			} else {
				seen[key] = true
			}
			names[it.ref] = it.Name
		}
		return names
	}
	first := named(1, many)
	if first["1"] != "Scan.pdf" || first["2"] != "Scan (2).pdf" || first[fmt.Sprint(many)] != fmt.Sprintf("Scan (%d).pdf", many) {
		t.Fatalf("named %q, %q … %q", first["1"], first["2"], first[fmt.Sprint(many)])
	}
	named(1, 0)
	clock = clock.Add(time.Minute)
	for ref, name := range named(1, many) {
		if name != first[ref] {
			t.Fatalf("%s came back as %s, and was %s", ref, name, first[ref])
		}
	}
	others := named(many+1, many)
	if got := others[fmt.Sprint(many+1)]; got != fmt.Sprintf("Scan (%d).pdf", many+1) {
		t.Fatalf("another one has %s", got)
	}
}

// One that comes back has the name it had, also when its plain name is free by then.
func TestAppsNameComesBack(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	var s scans
	s.serve(f)
	anna := signIn(t, d, sub, annaID)
	var ahead atomic.Int64
	d.appsService().now = func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	for _, step := range []struct {
		ids  []string
		want string
	}{
		{[]string{"1", "2"}, "scan (2).pdf=2 scan.pdf=1"},
		{[]string{"2"}, "scan (2).pdf=2"},
		{nil, ""},
		{[]string{"2"}, "scan (2).pdf=2"}, // (the first one's name is free now, the second one's still held)
	} {
		s.set(scanned(step.ids...)...)
		if got := listedIDs(t, anna); got != step.want {
			t.Fatalf("%v: %s", step.ids, got)
		}
		ahead.Add(int64(nameHeldFor/2 + time.Minute))
	}
}

// Two documents of one long title, whose last dot is near its start: what follows a dot there is no extension, and
// numbering them ends, for the one who lists them and for everyone else.
func TestAppsLongNameWithADot(t *testing.T) {
	d, _, f, sub := appsDrive(t)
	var s scans
	s.serve(f)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	title := "1. Договор аренды квартиры " + strings.Repeat("приложение и подписи ", 8) + ".pdf"
	s.set([2]string{"1", title}, [2]string{"2", title})
	within := func(what string, do func()) {
		t.Helper()
		done := make(chan struct{})
		go func() { defer close(done); do() }()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			panic(what + ": no answer") // (a goroutine that spins can't be stopped otherwise)
		}
	}
	within("the documents", func() {
		list := strings.Split(listedIDs(t, anna), "=")
		if len(list) != 3 || !strings.Contains(list[1], "1. Договор") || !strings.HasSuffix(list[1], " (2)") && !strings.HasSuffix(list[0], " (2)") {
			t.Errorf("listed: %q", list)
		}
	})
	within("someone else", func() { bob.do("GET", "/api/me", nil) })

	for _, name := range []string{"a." + strings.Repeat("e", 250), "." + strings.Repeat("e", 250), strings.Repeat("e", 255), "a." + strings.Repeat("ё", 126)} {
		within("a copy of a long name", func() {
			for _, got := range []string{numbered(name, 2, false), numbered(name, 2, true), freeAppName([]appItem{{Name: name}}, name)} {
				if len(got) > 255 || !strings.HasSuffix(got, " (2)") || !utf8.ValidString(got) {
					t.Errorf("%.20s…: %d bytes, %q", name, len(got), got)
				}
			}
		})
	}
	if got := numbered("budget."+strings.Repeat("x", 20), 2, false); got != "budget (2)."+strings.Repeat("x", 20) {
		t.Errorf("an extension that is one: %s", got)
	}
}

// Whatever comes, goes, returns and is renamed: no two items have one name, an item that stays keeps its name, and the
// name of one that is gone is nobody else's for an hour.
func TestAppsNamesThroughHistories(t *testing.T) {
	long := strings.Repeat("л", 125)
	names := []string{"x.pdf", "X.PDF", "x (2).pdf", "x (3).pdf", "X (2).pdf", "x (2) (2).pdf", "x", "x (2)", ".x", "x.", long + "aa.pdf",
		long + "ab.pdf", long + "a (2).pdf", "x. (2)", "a." + strings.Repeat("e", 252), "İ.pdf", "i̇.pdf", "ſ.pdf", "s.pdf", "K.pdf", "k.pdf"}
	less := func(a, b string) bool { return a < b }
	type item struct {
		name string
		dir  bool
	}
	type had struct {
		ref   string
		until time.Time
	}
	for seed := int64(0); seed < 400; seed++ {
		r := rand.New(rand.NewSource(seed))
		s := newAppsService(t.TempDir())
		clock := time.Now()
		s.now = func() time.Time { return clock }
		live, before := map[string]item{}, map[string]item{}
		shown, held := map[string]string{}, map[string]had{}
		for step := 0; step < 25; step++ {
			clock = clock.Add(time.Duration(r.Intn(25)) * time.Minute)
			for range r.Intn(5) {
				ref := fmt.Sprint(1 + r.Intn(9))
				if _, ok := live[ref]; ok && r.Intn(2) == 0 {
					delete(live, ref)
				} else {
					live[ref] = item{names[r.Intn(len(names))], r.Intn(5) == 0}
				}
			}
			var items []appItem
			for ref, it := range live {
				items = append(items, appItem{Name: it.name, Dir: it.dir, ref: ref})
			}
			s.nameItems("k", items, less, true)
			whose, now := map[string]string{}, map[string]string{}
			for _, it := range items {
				key := strings.ToLower(it.Name)
				if other, ok := whose[key]; ok {
					t.Fatalf("seed %d, step %d: %s and %s are both %q", seed, step, other, it.ref, it.Name)
				}
				whose[key], now[it.ref] = it.ref, it.Name
				if len(it.Name) > 255 {
					t.Fatalf("seed %d, step %d: a name of %d bytes", seed, step, len(it.Name))
				}
				if h, ok := held[key]; ok && h.ref != it.ref && clock.Before(h.until) {
					t.Fatalf("seed %d, step %d: %q of %s went to %s", seed, step, it.Name, h.ref, it.ref)
				}
				if was, ok := shown[it.ref]; ok && before[it.ref] == live[it.ref] && was != it.Name {
					t.Fatalf("seed %d, step %d: %s was %q and is %q", seed, step, it.ref, was, it.Name)
				}
			}
			for ref, name := range shown {
				if now[ref] != name {
					held[strings.ToLower(name)] = had{ref, clock.Add(nameHeldFor)}
				}
			}
			shown, before = now, maps.Clone(live)
		}
	}
}

// A folder's names are remembered for the folders looked into last, however many a computer looks through, and in a time
// that grows with their number: 40,000 folders of 10 files, a few very big ones, and the one kept in use all the while.
func TestAppsNamesOfManyFolders(t *testing.T) {
	s := newAppsService(t.TempDir())
	clock := time.Now()
	s.now = func() time.Time { return clock }
	less := func(a, b string) bool { return a < b }
	look := func(folder string, refs ...string) string {
		items := make([]appItem, len(refs))
		for i, ref := range refs {
			items[i] = appItem{Name: "scan.pdf", ref: ref}
		}
		s.nameItems(folder, items, less, true)
		out := make([]string, len(items))
		for i, it := range items {
			out[i] = it.ref + "=" + it.Name
		}
		return strings.Join(out, " ")
	}
	remembered := func() (names int) {
		for _, n := range s.names {
			names += len(n.shown) + len(n.held)
		}
		return names
	}
	const folders, files = 40000, 10
	refs := make([]string, files)
	for i := range refs {
		refs[i] = fmt.Sprint("f", i)
	}
	look("in use", "20")
	look("left", "20")
	begun := time.Now()
	for i := range folders {
		clock = clock.Add(time.Millisecond)
		look(fmt.Sprint("folder ", i), refs...)
		if i%1000 == 0 {
			look("in use", "20")
		}
	}
	if took := time.Since(begun); took > 10*time.Second {
		t.Fatalf("%d folders named in %s", folders, took)
	}
	if len(s.names) > 5000 {
		t.Fatalf("%d folders remembered", len(s.names))
	}
	// The one in use still knows its item; the one left alone is named anew.
	if got := look("in use", "10", "20"); got != "10=scan (2).pdf 20=scan.pdf" {
		t.Fatalf("the folder in use: %s", got)
	}
	if got := look(fmt.Sprint("folder ", folders-1), append([]string{"a"}, refs...)...); !strings.HasPrefix(got, "a=scan (11).pdf f0=scan.pdf") {
		t.Fatalf("the last folder: %s", got)
	}
	if got := look("left", "10", "20"); got != "10=scan.pdf 20=scan (2).pdf" {
		t.Fatalf("the folder left: %s", got)
	}
	big := make([]string, 10000)
	for i := range big {
		big[i] = fmt.Sprintf("b%05d", i)
	}
	for i := range 30 {
		look(fmt.Sprint("big ", i), big...)
	}
	if got := remembered(); got > 250000 {
		t.Fatalf("%d names remembered", got)
	}
	// Folders nobody looks into any more go after a day.
	clock = clock.Add(25 * time.Hour)
	look("in use", "20")
	if len(s.names) != 1 {
		t.Fatalf("%d folders remembered after a day", len(s.names))
	}
}

// The listings in memory are those used last, however many folders a computer looks through and however big they are,
// and they go after two days.
func TestAppsListingsOfManyFolders(t *testing.T) {
	s := newAppsService(t.TempDir())
	clock := time.Now()
	s.now = func() time.Time { return clock }
	asked := 0
	look := func(folder string, files int) {
		t.Helper()
		l, err := s.listed(context.Background(), annaID, "cloud", folder, func(context.Context) (appList, error) {
			asked++
			return appList{items: make([]appItem, files)}, nil
		})
		if err != nil || len(l.items) != files {
			t.Fatalf("%s: %d items, %v", folder, len(l.items), err)
		}
	}
	held := func() (items int) {
		s.mu.Lock()
		defer s.mu.Unlock()
		for _, l := range s.lists {
			items += len(l.items)
		}
		return items
	}
	for i := range 1500 {
		look(fmt.Sprint("folder ", i), 200)
		if i%100 == 0 {
			look("in use", 10)
		}
	}
	if got := held(); got > 250000 {
		t.Fatalf("%d items held", got)
	}
	// The one in use is not asked for again.
	if asked != 1501 {
		t.Fatalf("asked %d times", asked)
	}
	clock = clock.Add(49 * time.Hour)
	look("later", 10)
	if got := held(); got != 10 {
		t.Fatalf("%d items held two days later", got)
	}
	begun := time.Now()
	for i := range 20000 {
		look(fmt.Sprint("small ", i), 1)
	}
	if took := time.Since(begun); took > 10*time.Second {
		t.Fatalf("20000 folders in %s", took)
	}
	if len(s.lists) > 5000 {
		t.Fatalf("%d listings held", len(s.lists))
	}
	// One bigger than all that stays for its time.
	look("big", 300000)
	asked = 0
	if look("big", 300000); asked != 0 || held() != 300000 {
		t.Fatalf("the big one: asked %d times, %d items held", asked, held())
	}
	// What is dropped at a change is counted: later ones stay.
	s.forgetApp(annaID, "cloud")
	look("a", 150000)
	look("b", 40000)
	if got := held(); got != 190000 {
		t.Fatalf("%d items held after a change", got)
	}
}

// Nextcloud holds Scan.pdf and scan.pdf, and Drive tells the second one apart by a number. With the first one gone, a
// person renames the second to its own name: that is how it is shown then, a folder as well.
func TestAppsRenameToItsOwnName(t *testing.T) {
	for _, by := range []string{"the pages", "a move that may replace", "a move that may not replace"} {
		t.Run(by, func(t *testing.T) { renameToItsOwnName(t, by) })
	}
}

func renameToItsOwnName(t *testing.T, by string) {
	d, c, f, sub := appsDrive(t)
	docs := filepath.Join(f.root, "anna", "Documents")
	const at = "/apps/Cloud/Documents/"
	_ = os.Remove(filepath.Join(docs, "anna.txt"))
	for _, dir := range []string{"Trip", "trip"} {
		if err := os.MkdirAll(filepath.Join(docs, dir), 0o755); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(docs, dir, "in "+dir+".txt"), []byte(dir), 0o644)
	}
	for _, file := range []string{"Scan.pdf", "scan.pdf", ".draft"} {
		_ = os.WriteFile(filepath.Join(docs, file), []byte("the file "+file), 0o644)
	}
	anna := signIn(t, d, sub, annaID)
	list := func(dir string) string {
		t.Helper()
		code, out := anna.json("GET", "/api/files?path="+url.QueryEscape(strings.TrimSuffix(at+dir, "/")), nil)
		if code != 200 {
			t.Fatalf("list %s: %d %v", dir, code, out)
		}
		var names []string
		for _, e := range out["entries"].([]any) {
			names = append(names, e.(map[string]any)["name"].(string))
		}
		slices.Sort(names)
		return strings.Join(names, ", ")
	}
	view := func() *appView { return d.appsService().appsFor(c, c.People[0]) }
	ctx := context.Background()
	do := func(from, to string) error {
		if by == "the pages" {
			if code, out := anna.json("POST", "/api/rename", map[string]any{"path": at + from, "name": to}); code != 200 || out["path"] != at+to {
				return fmt.Errorf("%d %v", code, out)
			}
			return nil
		}
		if by == "a move that may replace" {
			return view().MoveOver(ctx, at[6:]+from, at[6:]+to)
		}
		return view().Move(ctx, at[6:]+from, at[6:]+to, false)
	}
	if got := list(""); got != "Scan.pdf, Trip, _.draft, scan (2).pdf, trip (2)" {
		t.Fatalf("listed %s", got)
	}
	// While the other one is there its name is taken.
	for from, to := range map[string]string{"scan (2).pdf": "scan.pdf", "trip (2)": "trip"} {
		if err := do(from, to); err == nil {
			t.Fatalf("%s took a name in use", from)
		}
	}
	if code, out := anna.json("POST", "/api/delete", map[string]any{"paths": []string{at + "Scan.pdf", at + "Trip"}}); code != 200 {
		t.Fatalf("delete: %d %v", code, out)
	}
	if got := list(""); got != "_.draft, scan (2).pdf, trip (2)" {
		t.Fatalf("the numbers did not stay: %s", got)
	}
	// Over WebDAV it is one place by two names (over SMB too for a rename that may not replace), and a move of it onto itself is refused: the file stays.
	wd := davClient(t, d, c)
	if rec := wd("MOVE", "/dav"+strings.ReplaceAll(at+"scan (2).pdf", " ", "%20"), nil, "Destination", "http://example.com/dav"+at+"scan.pdf", "Overwrite", "T"); rec.Code != http.StatusForbidden {
		t.Fatalf("MOVE: %d", rec.Code)
	}
	for from, to := range map[string]string{"scan (2).pdf": "scan.pdf", "trip (2)": "trip"} {
		if err := do(from, to); err != nil {
			t.Fatalf("%s to %s: %v", from, to, err)
		}
	}
	if got := list(""); got != "_.draft, scan.pdf, trip" {
		t.Fatalf("listed %s", got)
	}
	if got := list("trip"); got != "in trip.txt" {
		t.Fatalf("the folder holds %s", got)
	}
	if got := read(t, filepath.Join(docs, "scan.pdf")); got != "the file scan.pdf" {
		t.Fatalf("the file is %q", got)
	}
	// Its shown name again changes nothing, and a name Drive can't show stays shown its way.
	if err := view().MoveOver(ctx, at[6:]+"_.draft", at[6:]+".draft"); err != nil {
		t.Fatalf(".draft: %v", err)
	}
	if got := list(""); got != "_.draft, scan.pdf, trip" {
		t.Fatalf("listed %s", got)
	}
}

// davFolder answers a PROPFIND of a Nextcloud folder with these files.
func davFolder(w http.ResponseWriter, folder string, files []string) {
	href := func(p string) string { return (&url.URL{Path: "/remote.php/dav/files/anna/" + p}).EscapedPath() }
	var b strings.Builder
	b.WriteString(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">`)
	one := func(at, kind string) {
		fmt.Fprintf(&b, `<d:response><d:href>%s</d:href><d:propstat><d:prop><d:resourcetype>%s</d:resourcetype><d:getcontentlength>8</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`, at, kind)
	}
	one(href(folder)+"/", "<d:collection/>")
	for _, name := range files {
		one(href(folder+"/"+name), "")
	}
	b.WriteString(`</d:multistatus>`)
	w.WriteHeader(http.StatusMultiStatus)
	_, _ = io.WriteString(w, b.String())
}

// The other file is deleted and the name taken back while a listing from before is still on its way: when that one
// comes, the name stays.
func TestAppsOwnNameOverALateListing(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	docs := filepath.Join(f.root, "anna", "Documents")
	for _, n := range []string{"Scan.pdf", "scan.pdf"} {
		_ = os.WriteFile(filepath.Join(docs, n), []byte(n), 0o644)
	}
	s := d.appsService()
	v := s.appsFor(c, c.People[0])
	ctx := context.Background()
	shown := func() string {
		t.Helper()
		items, err := v.List(ctx, "Cloud/Documents")
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(names(items), ", ")
	}
	if got := shown(); got != "anna.txt, scan (2).pdf, Scan.pdf" {
		t.Fatalf("listed %s", got)
	}
	s.forgetApp(annaID, "cloud")
	asked, answer, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var late atomic.Bool
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != "PROPFIND" || !strings.HasSuffix(strings.Trim(r.URL.Path, "/"), "/Documents") || !late.CompareAndSwap(false, true) {
			return false
		}
		close(asked)
		<-answer
		davFolder(w, "Documents", []string{"anna.txt", "Scan.pdf", "scan.pdf"})
		return true
	}, nil)
	go func() { defer close(done); _, _ = v.List(ctx, "Cloud/Documents") }()
	<-asked
	_ = os.Remove(filepath.Join(docs, "Scan.pdf"))
	s.forgetApp(annaID, "cloud")
	if got := shown(); got != "anna.txt, scan (2).pdf" {
		t.Fatalf("after the delete: %s", got)
	}
	if err := v.Move(ctx, "Cloud/Documents/scan (2).pdf", "Cloud/Documents/scan.pdf", false); err != nil {
		t.Fatal(err)
	}
	close(answer)
	<-done
	s.forgetApp(annaID, "cloud")
	if got := shown(); got != "anna.txt, scan.pdf" {
		t.Fatalf("after the late listing: %s", got)
	}
}

// What a listing keeps of a file does not grow with how deep its folder is: at the limit of 200,000 items a long path
// with each would be most of what Drive's container has.
func TestAppsListingsDeepDown(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	deep := strings.Repeat("Договоры и акты выполненных работ/", 8) + "2026"
	const folders, files = 20, 500
	list := make([]string, files)
	for i := range list {
		list[i] = fmt.Sprintf("Договор %04d.pdf", i)
	}
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == "PROPFIND" {
			davFolder(w, strings.Trim(strings.TrimPrefix(r.URL.Path, "/remote.php/dav/files/anna"), "/"), list)
		}
		return r.Method == "PROPFIND"
	}, nil)
	v := d.appsService().appsFor(c, c.People[0])
	source, err := v.source(context.Background(), c.Apps[slices.IndexFunc(c.Apps, func(a AppFolders) bool { return a.ID == "cloud" })])
	if err != nil {
		t.Fatal(err)
	}
	w := source.(*webdavSource)
	used := func() uint64 {
		runtime.GC()
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return m.HeapAlloc
	}
	before := used()
	kept := make([]appList, folders)
	for i := range kept {
		inner := fmt.Sprint(deep, "/", i)
		if kept[i], err = w.propfind(context.Background(), inner, "/remote.php/dav/files/anna/"+(&url.URL{Path: inner}).EscapedPath()); err != nil || len(kept[i].items) != files {
			t.Fatalf("%d items, %v", len(kept[i].items), err)
		}
	}
	each := (int64(used()) - int64(before)) / (folders * files)
	t.Logf("%d bytes an item", each)
	if each > 500 { // (260; 810 with each name holding its whole path)
		t.Fatalf("%d bytes an item", each)
	}
	if open := kept[0].items[0].Open; !strings.Contains(open, url.PathEscape("акты")) {
		t.Fatalf("its page is %q", open)
	}
	runtime.KeepAlive(kept)
}

// A name with a dot at its end is shown without it: the item takes it only when nothing else is shown so. It said that
// the rename was done, and the item kept its number.
func TestAppsRenameToANameShownOtherwise(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	docs := filepath.Join(f.root, "anna", "Documents")
	_ = os.Remove(filepath.Join(docs, "anna.txt"))
	for _, n := range []string{"note", "note."} {
		_ = os.WriteFile(filepath.Join(docs, n), []byte("the file "+n), 0o644)
	}
	anna := signIn(t, d, sub, annaID)
	v := d.appsService().appsFor(c, c.People[0])
	shown := func() string {
		t.Helper()
		items, err := v.List(context.Background(), "Cloud/Documents")
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, it := range items {
			names = append(names, it.ref+" as "+it.Name)
		}
		slices.Sort(names)
		return strings.Join(names, ", ")
	}
	rename := func() int {
		code, _ := anna.json("POST", "/api/rename", map[string]any{"path": "/apps/Cloud/Documents/note (2)", "name": "note."})
		return code
	}
	if got := shown(); got != "note as note, note. as note (2)" {
		t.Fatalf("listed %s", got)
	}
	if code := rename(); code != http.StatusConflict {
		t.Fatalf("a name in use: %d", code)
	}
	if code, out := anna.json("POST", "/api/delete", map[string]any{"paths": []string{"/apps/Cloud/Documents/note"}}); code != 200 {
		t.Fatalf("delete: %d %v", code, out)
	}
	if code := rename(); code != 200 {
		t.Fatalf("a free name: %d", code)
	}
	if got := shown(); got != "note. as note" {
		t.Fatalf("listed %s", got)
	}
}

// A folder with more in it than one answer Drive reads whole shows its first items, as a smaller one does; an answer
// that ends in the middle, or is something else, is never a shorter folder.
func TestAppsWideFolder(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	list := make([]string, 60000)
	for i := range list {
		list[i] = fmt.Sprintf("Договор поставки оборудования заказчику от поставщика %05d подписан.pdf", i)
	}
	answer := func(w http.ResponseWriter) { davFolder(w, "Documents", list) }
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		ours := r.Method == "PROPFIND" && strings.HasSuffix(strings.Trim(r.URL.Path, "/"), "Documents")
		if ours {
			answer(w)
		}
		return ours
	}, nil)
	s := d.appsService()
	v := s.appsFor(c, c.People[0])
	if l, err := v.Listing(context.Background(), "Cloud/Documents"); err != nil || len(l.items) != itemsMax || !l.more {
		t.Fatalf("%d items, more %v, %v", len(l.items), l.more, err)
	}
	// Fewer than Drive shows, in an answer longer than it reads: those that came.
	list = list[:9000]
	for i := range list {
		list[i] = strings.Repeat("Договор ", 90) + fmt.Sprint(i)
	}
	s.forgetApp(annaID, "cloud")
	if l, err := v.Listing(context.Background(), "Cloud/Documents"); err != nil || len(l.items) < 5000 || len(l.items) >= 9000 || !l.more {
		t.Fatalf("%d items, more %v, %v", len(l.items), l.more, err)
	}

	list = []string{"a.txt", "b.txt", "c.txt"}
	whole := httptest.NewRecorder()
	davFolder(whole, "Documents", list)
	body := whole.Body.String()
	other := strings.ReplaceAll(body, "/remote.php/", "/nextcloud/remote.php/")
	send := func(body string) {
		answer = func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusMultiStatus)
			_, _ = io.WriteString(w, body)
		}
		s.forgetApp(annaID, "cloud")
	}
	for what, body := range map[string]string{"cut": body[:len(body)-40], "cut in its root's end": body[:len(body)-4], "empty": "",
		"items that can't be read": strings.ReplaceAll(body, " 200 ", " 500 "),
		"a page":                   "<html><body>Sign in</body></html>", "about another place": other, "about nothing": `<d:multistatus xmlns:d="DAV:"/>`} {
		send(body)
		if l, err := v.Listing(context.Background(), "Cloud/Documents"); err == nil {
			t.Fatalf("%s: %d items and no error", what, len(l.items))
		}
		if err := v.Rmdir(context.Background(), "Cloud/Documents"); err == nil {
			t.Fatalf("%s: the folder was taken for an empty one, and removed", what)
		}
	}
	if _, err := os.Stat(filepath.Join(f.root, "anna", "Documents", "anna.txt")); err != nil {
		t.Fatal(err)
	}
	// Whole at its root's end, whatever comes after it, and whether or not the app ends the answer.
	for what, after := range map[string]string{"a page's end": "<br><p>Warning: x & y", "another item": body[strings.Index(body, "<d:response>"):strings.LastIndex(body, "</d:multistatus>")]} {
		send(body + after)
		if l, err := v.Listing(context.Background(), "Cloud/Documents"); err != nil || len(l.items) != 3 {
			t.Fatalf("%s: %d items, %v", what, len(l.items), err)
		}
	}
	done := make(chan struct{})
	defer close(done)
	answer = func(w http.ResponseWriter) {
		w.WriteHeader(http.StatusMultiStatus)
		_, _ = io.WriteString(w, body)
		_ = http.NewResponseController(w).Flush()
		<-done
	}
	s.forgetApp(annaID, "cloud")
	at := time.Now()
	if l, err := v.Listing(context.Background(), "Cloud/Documents"); err != nil || len(l.items) != 3 || time.Since(at) > 2*time.Second {
		t.Fatalf("an answer left open: %d items after %s, %v", len(l.items), time.Since(at), err)
	}
}

// Accented letters written as a letter and its mark, as a Mac hands names over, and as one character.
const (
	markedName = "Re\u0301sume\u0301 \u0438\u0306.pdf"
	markedDir  = "\u041a\u0430\u0442\u0430\u043b\u043e\u0433 \u0438\u0306"
)

// An app that keeps names in one form (Nextcloud) or as they came: Drive finds what it made there under either form.
func TestAppsAccentsInEitherForm(t *testing.T) {
	for _, app := range []struct {
		what    string
		compose bool
		made    []string // how the names are written when made, and when asked for
		asked   func(string) string
	}{
		{"composes names", true, []string{markedName, markedDir}, norm.NFD.String},
		{"keeps names as they are, asked composed", false, []string{markedName, markedDir}, norm.NFC.String},
		{"keeps names as they are, made composed", false, []string{norm.NFC.String(markedName), norm.NFC.String(markedDir)}, norm.NFD.String},
	} {
		t.Run(app.what, func(t *testing.T) {
			d, c, f, sub := appsDrive(t)
			if app.compose {
				f.hook(func(w http.ResponseWriter, r *http.Request) bool {
					r.URL.Path = norm.NFC.String(r.URL.Path)
					return false
				}, nil)
			}
			file, dir := app.made[0], app.made[1]
			b := signIn(t, d, sub, annaID)
			do := davClient(t, d, c)
			at := func(names ...string) string {
				p := "/dav/apps/Cloud/Documents"
				for _, n := range names {
					p += "/" + url.PathEscape(n)
				}
				return p
			}
			want := func(what string, rec *httptest.ResponseRecorder, codes ...int) {
				t.Helper()
				if !slices.Contains(codes, rec.Code) {
					t.Fatalf("%s: %d %s", what, rec.Code, rec.Body)
				}
			}

			// A save over WebDAV: an empty file first, then its contents.
			want("PUT", do("PUT", at(file), strings.NewReader("")), 201)
			want("PROPFIND", do("PROPFIND", at(app.asked(file)), nil, "Depth", "0"), 207)
			want("PUT again", do("PUT", at(app.asked(file)), strings.NewReader("contents")), 201, 204)
			if rec := do("GET", at(app.asked(file)), nil); rec.Code != 200 || rec.Body.String() != "contents" {
				t.Fatalf("GET: %d %q", rec.Code, rec.Body)
			}
			// A folder, and what goes into it.
			want("MKCOL", do("MKCOL", at(dir), nil), 201)
			want("PUT in it", do("PUT", at(app.asked(dir), "a.txt"), strings.NewReader("x")), 201)
			want("GET in it", do("GET", at(app.asked(dir), "a.txt"), nil), 200)

			// The pages: the same name again goes beside it, uploaded or sent from Home.
			id := uploadTo(t, b, "/apps/Cloud/Documents", app.asked(file), "second")
			if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 {
				t.Fatalf("upload: %d %v", code, out)
			}
			home := filepath.Join(HomePath(annaID), app.asked(file))
			if err := os.WriteFile(home, []byte("home"), 0o644); err != nil {
				t.Fatal(err)
			}
			_ = os.Chown(home, 20001, 20001)
			if code, out := b.json("POST", "/api/copy", map[string]any{"paths": []string{"/home/" + app.asked(file)}, "to": "/apps/Cloud/Documents"}); code != 200 {
				t.Fatalf("send to: %d %v", code, out)
			}
			got := map[string]string{}
			for _, name := range strings.Split(appFiles(t, f), ",") {
				raw, _ := os.ReadFile(filepath.Join(f.root, "anna", "Documents", name))
				got[norm.NFC.String(name)] = string(raw)
			}
			stem := strings.TrimSuffix(norm.NFC.String(file), ".pdf")
			for name, body := range map[string]string{stem + ".pdf": "contents", stem + " (2).pdf": "second", stem + " (3).pdf": "home"} {
				if got[name] != body {
					t.Fatalf("%q holds %q, want %q; the app has %q", name, got[name], body, got)
				}
			}
			want("DELETE", do("DELETE", at(app.asked(file)), nil), 204)
			want("GET after it", do("GET", at(file), nil), 404)
		})
	}
}

// A folder deleted in the app while Drive still lists it: what goes into it says that it isn't there, not that the name
// is taken.
func TestAppsIntoAFolderJustDeleted(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	v := d.appsService().appsFor(c, c.People[0])
	ctx := context.Background()
	if err := v.Mkdir(ctx, "Cloud/Documents/New"); err != nil {
		t.Fatal(err)
	}
	f.hook(func(w http.ResponseWriter, r *http.Request) bool {
		gone := slices.Contains([]string{"MKCOL", "PUT", "MOVE", "COPY"}, r.Method)
		if gone {
			w.WriteHeader(http.StatusConflict)
		}
		return gone
	}, nil)
	if rec := davClient(t, d, c)("PUT", "/dav/apps/Cloud/Documents/New/a.txt", strings.NewReader("x")); rec.Code != http.StatusConflict {
		t.Fatalf("a file over WebDAV: %d", rec.Code)
	}
	for _, copied := range []bool{false, true} {
		if err := v.Move(ctx, "Cloud/Documents/anna.txt", "Cloud/Documents/New/anna.txt", copied); !errors.Is(err, errNotFound) {
			t.Fatalf("moved there, copy %v: %v", copied, err)
		}
	}
	if err := v.Mkdir(ctx, "Cloud/Documents/New/2026"); !errors.Is(err, errNotFound) {
		t.Fatalf("a folder: %v", err)
	}
	for _, free := range []bool{false, true} {
		if _, err := v.Put(ctx, "Cloud/Documents/New", "a.txt", strings.NewReader("x"), 1, time.Time{}, free); !errors.Is(err, errNotFound) {
			t.Fatalf("a file, free %v: %v", free, err)
		}
	}
}

// An app of lists (documents, photos) that keeps names as they were uploaded: a Mac asks over SMB for the composed form.
// A document is never found by its number there.
func TestAppsListedAccentsInEitherForm(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	s := &scans{}
	s.set([2]string{"5", markedName}, [2]string{"6", norm.NFC.String(markedName)}, [2]string{"7", markedDir + ".pdf"})
	s.serve(f)
	v := d.appsService().appsFor(c, c.People[0])
	ctx := context.Background()
	items, err := v.List(ctx, "Docs/All documents")
	if err != nil || len(items) != 3 {
		t.Fatalf("%d items, %v", len(items), err)
	}
	seen := map[string]bool{}
	for _, it := range items {
		if it.Name != norm.NFC.String(it.Name) || seen[it.Name] {
			t.Fatalf("shown as %+q", it.Name)
		}
		seen[it.Name] = true
		for _, name := range []string{it.Name, norm.NFD.String(it.Name)} {
			if got, err := v.Stat(ctx, "Docs/All documents/"+name); err != nil || got.ref != it.ref {
				t.Fatalf("%+q: document %q, %v; want %q", name, got.ref, err, it.ref)
			}
			body, _, err := v.Open(ctx, "Docs/All documents/"+name, 0)
			if err != nil {
				t.Fatalf("%+q: %v", name, err)
			}
			raw, _ := io.ReadAll(body)
			_ = body.Close()
			if string(raw) != "doc "+it.ref {
				t.Fatalf("%+q holds %q", name, raw)
			}
		}
	}
	if _, err := v.Stat(ctx, "Docs/All documents/5"); !errors.Is(err, errNotFound) {
		t.Fatalf("a document's number: %v", err)
	}
	if err := v.Delete(ctx, "Docs/All documents/"+norm.NFC.String(markedDir)+".pdf"); err != nil || s.gone() != "7" {
		t.Fatalf("deleted: %v", err)
	}
}

// ".й.txt" is shown as "_.й.txt", and a real "_.й.txt" with a number: the name shown comes first, in either form.
func TestAppsShownNameBeforeOwnName(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	dir := filepath.Join(f.root, "anna", "Documents")
	for _, n := range []string{".\u0439.txt", "_.\u0439.txt"} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	v := d.appsService().appsFor(c, c.People[0])
	for _, name := range []string{"_.\u0439.txt", "_.\u0438\u0306.txt"} {
		if it, err := v.Stat(context.Background(), "Cloud/Documents/"+name); err != nil || it.ref != ".\u0439.txt" {
			t.Fatalf("%+q is %+q, %v", name, it.ref, err)
		}
	}
}

// An app that keeps both forms of a name: each form of the name asked for is the item shown by it.
func TestAppsBothFormsInOneFolder(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	dir := filepath.Join(f.root, "anna", "Documents")
	v := d.appsService().appsFor(c, c.People[0])
	ctx := context.Background()
	for _, n := range []string{"\u0439.txt", "\u0438\u0306.txt"} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		v.fresh("Cloud/Documents")
		if _, err := v.List(ctx, "Cloud/Documents"); err != nil {
			t.Fatal(err)
		}
	}
	items, _ := v.List(ctx, "Cloud/Documents")
	for _, it := range items {
		for _, name := range []string{it.Name, norm.NFD.String(it.Name)} {
			if got, err := v.Stat(ctx, "Cloud/Documents/"+name); err != nil || got.ref != it.ref {
				t.Fatalf("%+q is %+q, %v; shown is %+q", name, got.ref, err, it.ref)
			}
		}
	}
}

// Shown as "й (2).txt" though it is "й.txt" in the app: renamed to that, in either form, it loses its number.
func TestAppsRenameToItsOwnNameInEitherForm(t *testing.T) {
	for _, name := range []string{"\u0439.txt", "\u0438\u0306.txt"} {
		d, c, f, sub := appsDrive(t)
		f.hook(func(w http.ResponseWriter, r *http.Request) bool {
			r.URL.Path = norm.NFC.String(r.URL.Path)
			return false
		}, nil)
		dir := filepath.Join(f.root, "anna", "Documents")
		for _, n := range []string{"\u0419.txt", "\u0439.txt"} {
			if err := os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		b := signIn(t, d, sub, annaID)
		v := d.appsService().appsFor(c, c.People[0])
		ctx := context.Background()
		shown := "Cloud/Documents/\u0439 (2).txt"
		if it, err := v.Stat(ctx, shown); err != nil || it.ref != "\u0439.txt" {
			t.Fatalf("the second one: %+q %v", it.ref, err)
		}
		if err := os.Remove(filepath.Join(dir, "\u0419.txt")); err != nil {
			t.Fatal(err)
		}
		v.fresh("Cloud/Documents")
		if _, err := v.Stat(ctx, shown); err != nil {
			t.Fatal(err)
		}
		if code, out := b.json("POST", "/api/rename", map[string]any{"path": "/apps/" + shown, "name": name}); code != 200 {
			t.Fatalf("%+q: %d %v", name, code, out)
		}
		if items, _ := v.List(ctx, "Cloud/Documents"); !slices.ContainsFunc(items, func(it appItem) bool { return it.Name == "\u0439.txt" }) {
			t.Fatalf("renamed to %+q: %v", name, items)
		}
	}
}

// A document deleted through Drive and uploaded again under the same name, as a Mac writes it: no number.
func TestAppsMarkedNameComesBack(t *testing.T) {
	d, c, f, sub := appsDrive(t)
	var s scans
	s.serve(f)
	b := signIn(t, d, sub, annaID)
	do := davClient(t, d, c)
	s.set([2]string{"1", markedName})
	name := strings.TrimSuffix(listedIDs(t, b), "=1")
	if rec := do("DELETE", at("/dav/apps/Docs/All documents/"+name), nil); rec.Code != 204 {
		t.Fatalf("delete: %d", rec.Code)
	}
	listedIDs(t, b)
	id := uploadTo(t, b, "/apps/Docs/All documents", markedName, "a new scan")
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 {
		t.Fatalf("upload: %d %v", code, out)
	}
	s.set([2]string{"2", markedName})
	if got := listedIDs(t, b); got != norm.NFC.String(markedName)+"=2" {
		t.Fatalf("listed %+q", got)
	}
}

// An app its owner gave a name with accents is found in either form.
func TestAppsAppNameInEitherForm(t *testing.T) {
	d, c, _, _ := appsDrive(t)
	c = d.currentConfig()
	name := "\u041c\u043e\u0439 cloud"
	for i := range c.Apps {
		if c.Apps[i].Files != nil && c.Apps[i].Files.Kind == "webdav" {
			c.Apps[i].Files.Name = name
		}
	}
	do := davClient(t, d, c)
	for _, n := range []string{name, norm.NFD.String(name)} {
		if rec := do("PROPFIND", at("/dav/apps/"+n+"/Documents"), nil, "Depth", "1"); rec.Code != 207 {
			t.Fatalf("%+q: %d", n, rec.Code)
		}
	}
}
