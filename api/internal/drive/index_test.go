package drive

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func walkAll(d *Drive) {
	d.index.mu.RLock()
	roots := slices.Collect(maps.Values(d.index.roots))
	d.index.mu.RUnlock()
	for _, r := range roots {
		d.index.walk(context.Background(), r)
	}
}
func found(t *testing.T, b *browser, route string) searchResults {
	t.Helper()
	rec := b.do("GET", "/api/"+route, nil)
	var got searchResults
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Entries == nil {
		t.Fatalf("%s: %d %s", route, rec.Code, rec.Body)
	}
	return got
}
func paths(t *testing.T, b *browser, route string, want ...string) {
	t.Helper()
	var got []string
	for _, item := range found(t, b, route).Entries {
		got = append(got, item.Path)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("%s: got %v, want %v", route, got, want)
	}
}
func postOK(t *testing.T, b *browser, route string, body any) map[string]any {
	t.Helper()
	code, out := b.json("POST", "/api/"+route, body)
	if code < 200 || code >= 300 {
		t.Fatalf("%s: %d %v", route, code, out)
	}
	if batch, ok := out["results"].([]any); ok {
		for _, item := range batch {
			if item.(map[string]any)["error"] != nil {
				t.Fatalf("%s: %v", route, item)
			}
		}
	}
	return out
}
func putTestFile(t *testing.T, full string, at time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(full), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte("file"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(full, at, at); err != nil {
		t.Fatal(err)
	}
}
func TestDriveSearch(t *testing.T) {
	d, c, sub := webDrive(t)
	anna, bob := c.People[0], c.People[1]
	a := signIn(t, d, sub, anna.ID)
	b := signIn(t, d, sub, bob.ID)
	home := HomePath(anna.ID)
	now := time.Now()
	for _, rel := range []string{"Arts/Café Ёжик.pdf", ".hidden/secret", "Arts/.secret", ".youeye-drive/secret", ".zfs/secret"} {
		putTestFile(t, filepath.Join(home, rel), now.Add(-time.Hour))
	}
	if err := os.Symlink(".hidden", filepath.Join(home, "linked")); err != nil {
		t.Fatal(err)
	}
	putTestFile(t, filepath.Join(SharedPath("media"), "Café.jpg"), now)
	d.setConfig(c)
	if !found(t, a, "search?q=cafe").Partial {
		t.Fatal("no partial warning")
	}
	walkAll(d)
	if found(t, a, "search?q=cafe").Partial {
		t.Fatal("still partial")
	}
	paths(t, a, "search?q=secret")
	paths(t, a, "search?q=linked")
	paths(t, a, "search?q="+url.QueryEscape("ежик cafe"), "/home/Arts/Café Ёжик.pdf")
	paths(t, a, "search?q=cafe", "/media/Café.jpg", "/home/Arts/Café Ёжик.pdf")
	paths(t, a, "search?q=Cafe&in=/home/Arts", "/home/Arts/Café Ёжик.pdf")
	paths(t, a, "search?q=arts&in=/home/Arts")
	paths(t, a, "recent", "/media/Café.jpg", "/home/Arts/Café Ёжик.pdf")
	paths(t, a, "recent?in=/home", "/home/Arts/Café Ёжик.pdf")
	paths(t, b, "search?q=cafe", "/media/Café.jpg")
	paths(t, b, "search?q=cafe&in=/home")
	postOK(t, b, "stars", map[string]any{"path": "/media/Café.jpg", "starred": true})
	c.Shared[0].Members = []string{anna.ID}
	d.setConfig(c)
	paths(t, b, "search?q=cafe")
	if !found(t, b, "stars").Entries[0].Missing {
		t.Fatal("revoked star available")
	}
	postOK(t, b, "stars", map[string]any{"path": "/media/Café.jpg", "starred": false})
	paths(t, b, "stars")
	c.Shared = nil
	d.setConfig(c)
	if len(d.index.roots) != 2 || d.index.total.Load() != 2 {
		t.Fatal("removed index retained", d.index.total.Load())
	}
	for _, q := range []string{"", "  ", strings.Repeat("x ", 11), strings.Repeat("é", 201)} {
		if rec := a.do("GET", "/api/search?q="+url.QueryEscape(q), nil); rec.Code != 400 {
			t.Fatalf("accepted %q", q)
		}
	}
}
func TestSearchLimitAndWalk(t *testing.T) {
	d, c, sub := webDrive(t)
	a := signIn(t, d, sub, c.People[0].ID)
	home := HomePath(c.People[0].ID)
	old := time.Now().Add(-50 * 24 * time.Hour)
	putTestFile(t, filepath.Join(home, "find"), old)
	for i := range 204 {
		putTestFile(t, filepath.Join(home, "find-dir", fmt.Sprintf("find-%03d", i)), time.Now().Add(-time.Duration(i+1)*time.Hour))
	}
	walkAll(d)
	most := found(t, a, "search?q=find")
	if len(most.Entries) != 200 || !most.More || most.Entries[0].Name != "find" || most.Entries[1].Name != "find-dir" || most.Entries[2].Name != "find-000" {
		t.Fatal("ranking", most.Entries[:3])
	}
	recent := found(t, a, "recent?in=/home")
	if len(recent.Entries) != 100 || !recent.More || recent.Entries[0].Name != "find-000" {
		t.Fatal("recent order")
	}
	putTestFile(t, filepath.Join(home, "incoming"), old)
	if err := os.Remove(filepath.Join(home, "find")); err != nil {
		t.Fatal(err)
	}
	walkAll(d)
	walkAll(d)
	if got := found(t, a, "recent").Entries[0]; got.Name != "incoming" || !got.Modified.Before(got.Changed.Add(-30*24*time.Hour)) {
		t.Fatal(got)
	}
	if d.index.total.Load() != 206 {
		t.Fatalf("total %d", d.index.total.Load())
	}
}
func TestIndexBound(t *testing.T) {
	d, c, _ := testDrive(t)
	var log bytes.Buffer
	x := &d.index
	x.limit = 3
	x.log = slog.New(slog.NewTextHandler(&log, nil))
	for _, p := range c.People {
		for i := range 5 {
			putTestFile(t, filepath.Join(HomePath(p.ID), fmt.Sprint(i)), time.Now())
		}
	}
	walkAll(d)
	if x.total.Load() != 3 || strings.Count(log.String(), "index is full") != 1 {
		t.Fatal(x.total.Load(), log.String())
	}
	dir, err := os.Open(HomePath(c.People[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	var st unix.Stat_t
	if err := unix.Fstat(int(dir.Fd()), &st); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := visibleStat(dir, "0", st.Dev+1); ok {
		t.Fatal("crossed device boundary")
	}
	if _, err := openChild(dir, ".", st.Dev+1); err != unix.EXDEV {
		t.Fatal(err)
	}
}
func TestIndexHeap(t *testing.T) {
	if testing.Short() {
		t.Skip("million-entry index")
	}
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	var tree nameTree
	for i := range indexLimit {
		tree.add(0, fmt.Sprintf("IMG_%08d.JPG", i), false, 123, 10, 20)
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	runtime.KeepAlive(&tree)
	growth := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	t.Logf("1 million entries: %.1f MiB", float64(growth)/(1<<20))
	if growth > 128<<20 {
		t.Fatalf("heap grew by %d bytes", growth)
	}
}
func TestDriveChangesAndStars(t *testing.T) {
	d, c, sub := webDrive(t)
	p := c.People[0]
	a := signIn(t, d, sub, p.ID)
	walkAll(d)
	postOK(t, a, "folders", map[string]string{"path": "/home/Inbox"})
	paths(t, a, "search?q=inbox", "/home/Inbox")
	old := time.Now().Add(-60 * 24 * time.Hour)
	start := postOK(t, a, "uploads", map[string]any{"path": "/home/Inbox", "name": "paper.txt", "size": 0, "modified": old.UnixMilli()})
	postOK(t, a, "uploads/"+start["id"].(string)+"/finish", nil)
	paths(t, a, "recent", "/home/Inbox/paper.txt")
	star := map[string]any{"path": "/home/Inbox/paper.txt", "starred": true}
	if rec := a.do(http.MethodPost, "/api/stars", nil, "X-Drive-CSRF", ""); rec.Code != 403 {
		t.Fatal(rec.Code)
	}
	if rec := a.do(http.MethodPost, "/api/stars", nil, "Origin", "https://other.example"); rec.Code != 403 {
		t.Fatal(rec.Code)
	}
	postOK(t, a, "stars", star)
	if fi, err := os.Stat(filepath.Join(d.StateDir, "stars.json")); err != nil || fi.Mode().Perm() != 0600 {
		t.Fatal(fi, err)
	}
	d.stars = starStore{} // (Drive starts again)
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	paths(t, a, "stars", "/home/Inbox/paper.txt")
	postOK(t, a, "rename", map[string]string{"path": "/home/Inbox/paper.txt", "name": "report.txt"})
	paths(t, a, "search?q=paper")
	paths(t, a, "stars", "/home/Inbox/report.txt")
	postOK(t, a, "move", map[string]any{"paths": []string{"/home/Inbox"}, "to": "/media"})
	paths(t, a, "stars", "/media/Inbox/report.txt")
	paths(t, a, "search?q=report", "/media/Inbox/report.txt")
	postOK(t, a, "copy", map[string]any{"paths": []string{"/media/Inbox"}, "to": "/home"})
	paths(t, a, "search?q=report&in=/home", "/home/Inbox/report.txt")
	postOK(t, a, "delete", map[string]any{"paths": []string{"/media/Inbox"}})
	paths(t, a, "search?q=report", "/home/Inbox/report.txt")
	if !found(t, a, "stars").Entries[0].Missing {
		t.Fatal("star not missing")
	}
	_, trash := a.json("GET", "/api/trash", nil)
	id := trash["items"].([]any)[0].(map[string]any)["id"].(string)
	postOK(t, a, "trash/restore", map[string]any{"ids": []string{id}})
	if found(t, a, "stars").Entries[0].Missing {
		t.Fatal("star not restored")
	}
	paths(t, a, "search?q=report&in=/media", "/media/Inbox/report.txt")
	postOK(t, a, "delete", map[string]any{"paths": []string{"/media/Inbox"}})
	postOK(t, a, "trash/remove", map[string]bool{"all": true})
	paths(t, a, "search?q=report&in=/media")
	if !found(t, a, "stars").Entries[0].Missing {
		t.Fatal("star removed by purge")
	}
}
func TestDAVSearchChanges(t *testing.T) {
	d, c, sub := webDrive(t)
	p := c.People[0]
	a := signIn(t, d, sub, p.ID)
	walkAll(d)
	f := d.filesFor(c, p)
	defer f.Close()
	ctx := t.Context()
	if err := f.Mkdir(ctx, "/home/testdir", 0700); err != nil {
		t.Fatal(err)
	}
	paths(t, a, "search?q=testdir", "/home/testdir")
	file, err := f.OpenFile(ctx, "/home/testdir/paper", os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.Write([]byte("paper")); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	paths(t, a, "search?q=paper", "/home/testdir/paper")
	postOK(t, a, "stars", map[string]any{"path": "/home/testdir/paper", "starred": true})
	if err := f.Rename(ctx, "/home/testdir", "/home/renamed"); err != nil {
		t.Fatal(err)
	}
	paths(t, a, "stars", "/home/renamed/paper")
	paths(t, a, "search?q=paper", "/home/renamed/paper")
	if err := f.RemoveAll(ctx, "/home/renamed"); err != nil {
		t.Fatal(err)
	}
	paths(t, a, "search?q=paper")
}
func TestStarRetentionAndLimit(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := c.People[0].ID
	a := signIn(t, d, sub, anna)
	putTestFile(t, filepath.Join(HomePath(anna), "extra"), time.Now())
	putTestFile(t, filepath.Join(HomePath(anna), "1"), time.Now())
	if err := d.stars.change(anna, func(stars map[string]star) {
		for i := range 1000 {
			stars[starKey(HomePath(anna), fmt.Sprint(i))] = star{Root: "home", Path: fmt.Sprintf("/home/%d", i), Place: "Home"}
		}
	}); err != nil {
		t.Fatal(err)
	}
	if code, out := a.json("POST", "/api/stars", map[string]any{"path": "/home/extra", "starred": true}); code != 409 || out["error"] != "star_limit" {
		t.Fatalf("one too many: %d %v", code, out)
	}
	postOK(t, a, "stars", map[string]any{"path": "/home/1", "starred": true})
	postOK(t, a, "stars", map[string]any{"path": "/home/2", "starred": false})
	postOK(t, a, "stars", map[string]any{"path": "/home/extra", "starred": true})
	for i, config := range []*Config{{Schema: ConfigSchema}, {Schema: ConfigSchema, People: c.People[1:], Keep: []string{anna}}, {Schema: ConfigSchema, People: c.People[1:]}} {
		raw, _ := json.Marshal(config)
		if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0600); err != nil {
			t.Fatal(err)
		}
		if err := d.Reload(); err != nil {
			t.Fatal(err)
		}
		if (d.stars.people[anna] != nil) != (i < 2) {
			t.Fatal("retention", i)
		}
		saved, err := os.ReadFile(filepath.Join(d.StateDir, "stars.json"))
		if err != nil || bytes.Contains(saved, []byte(anna)) != (i < 2) {
			t.Fatal("what is on disk", i, err)
		}
	}
}

// Stars that can't be read stay as they are on disk, and the rest of Drive goes on.
func TestUnreadableStars(t *testing.T) {
	d, c, sub := webDrive(t)
	a := signIn(t, d, sub, c.People[0].ID)
	putTestFile(t, filepath.Join(HomePath(c.People[0].ID), "a"), time.Now())
	file := filepath.Join(d.StateDir, "stars.json")
	if err := os.WriteFile(file, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	d.stars = starStore{}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	if code, _ := a.json("GET", "/api/stars", nil); code != 500 {
		t.Fatal(code)
	}
	if code, _ := a.json("POST", "/api/stars", map[string]any{"path": "/home/a", "starred": true}); code != 500 {
		t.Fatal(code)
	}
	postOK(t, a, "rename", map[string]string{"path": "/home/a", "name": "b"})
	if raw, _ := os.ReadFile(file); string(raw) != "{" {
		t.Fatalf("written over: %s", raw)
	}
}

func TestDirectorySlotReuse(t *testing.T) {
	var tree nameTree
	old := tree.add(0, "folder", true, 0, 0, 0)
	serial := tree.entries[old].serial
	tree.remove(old)
	tree.compact()
	if len(tree.entries) > 0 || cap(tree.names) > 0 || len(tree.buckets) > 0 {
		t.Fatal("empty tree held its storage")
	}
	next := tree.add(0, "folder", true, 0, 0, 0)
	if old != next || tree.currentDir(old, serial) {
		t.Fatal("old walk can still attach children")
	}
	for i := range 5000 {
		tree.add(next, fmt.Sprint(i), false, 1, 2, 3)
	}
	for i := range 4999 {
		tree.drop(tree.child(next, fmt.Sprint(i)))
	}
	tree.shrink()
	if tree.lookup("folder/4999") == 0 || len(tree.entries) != 3 {
		t.Fatal("sparse tree failed to shrink")
	}
}
func TestRefreshFullTree(t *testing.T) {
	d, c, _ := testDrive(t)
	home := HomePath(c.People[0].ID)
	r := d.index.roots[home]
	for i := range 10 {
		putTestFile(t, filepath.Join(home, fmt.Sprint(i)), time.Now())
	}
	d.index.walk(t.Context(), r)
	d.index.limit = 10
	// A new file ordered before an old one must not make the old one disappear.
	for i := 10; i < 100; i++ {
		putTestFile(t, filepath.Join(home, fmt.Sprint(i)), time.Now())
	}
	d.index.walk(t.Context(), r)
	if r.count != 10 || d.index.total.Load() != 10 {
		t.Fatal("capacity evicted previously indexed files", r.count)
	}
}

func TestIndexWorkerLifecycle(t *testing.T) {
	d, c, _ := testDrive(t)
	home := HomePath(c.People[0].ID)
	putTestFile(t, filepath.Join(home, "sample.txt"), time.Now())
	c.People[0].Home = false
	d.setConfig(c)
	ctx, cancel := context.WithCancel(t.Context())
	stopped := make(chan struct{})
	go func() { defer close(stopped); d.index.run(ctx) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-stopped:
		case <-time.After(3 * time.Second):
			t.Error("worker did not stop")
		}
	})
	await := func(check func() bool) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			d.index.mu.RLock()
			for _, r := range d.index.roots {
				r.mu.RLock()
			}
			ok := check()
			for _, r := range d.index.roots {
				r.mu.RUnlock()
			}
			d.index.mu.RUnlock()
			if ok {
				return
			}
			time.Sleep(time.Millisecond)
		}
		t.Fatal("walk did not finish")
	}
	await(func() bool {
		for _, r := range d.index.roots {
			if !r.ready {
				return false
			}
		}
		return true
	})
	c.People[0].Home = true
	d.setConfig(c)
	await(func() bool {
		r := d.index.roots[home]
		return r != nil && r.ready && r.lookup("sample.txt") != 0 && time.Until(r.due) > 9*time.Minute
	})
	c.People[0].Home = false
	d.setConfig(c)
	if d.index.roots[home] != nil {
		t.Fatal("unmounted Home retained")
	}
}

func TestHouseholdStarMoves(t *testing.T) {
	d, c, sub := webDrive(t)
	a := signIn(t, d, sub, c.People[0].ID)
	b := signIn(t, d, sub, c.People[1].ID)
	postOK(t, a, "folders", map[string]string{"path": "/media/Plans"})
	postOK(t, b, "stars", map[string]any{"path": "/media/Plans", "starred": true})
	postOK(t, a, "rename", map[string]string{"path": "/media/Plans", "name": "Plans 2"})
	paths(t, b, "stars", "/media/Plans 2")
	postOK(t, a, "move", map[string]any{"paths": []string{"/media/Plans 2"}, "to": "/home"})
	got := found(t, b, "stars").Entries
	if len(got) != 1 || !got[0].Missing || got[0].Path != "/media/Plans 2" {
		t.Fatal(got)
	}
	if code, _ := b.json("POST", "/api/stars", map[string]any{"path": "/home/Plans 2", "starred": true}); code != 404 {
		t.Fatalf("other Home: %d", code)
	}
}

// A volume replaced while a request still has the old one open: the index takes in what is mounted now.
func TestIndexOfReplacedMount(t *testing.T) {
	d, c, _ := testDrive(t)
	home := HomePath(c.People[0].ID)
	putTestFile(t, filepath.Join(home, "before.txt"), time.Now())
	stale := d.filesFor(c, c.People[0])
	defer stale.Close()
	if err := os.Rename(home, home+".old"); err != nil {
		t.Fatal(err)
	}
	putTestFile(t, filepath.Join(home, "after.txt"), time.Now())
	walkAll(d)
	stale.touched(stale.roots["home"], "before.txt")
	r := d.index.roots[home]
	if r.lookup("before.txt") != 0 || r.lookup("after.txt") == 0 {
		t.Fatal("an old handle patched the replacement")
	}
}

// A volume that is not mounted for a while leaves an empty folder: nothing is taken for deleted, and it is looked at
// again soon.
func TestIndexKeepsUnmounted(t *testing.T) {
	d, c, _ := testDrive(t)
	home := HomePath(c.People[0].ID)
	putTestFile(t, filepath.Join(home, "a.txt"), time.Now())
	walkAll(d)
	unmountedInTests[home] = true
	t.Cleanup(func() { delete(unmountedInTests, home) })
	if err := os.Remove(filepath.Join(home, "a.txt")); err != nil {
		t.Fatal(err)
	}
	walkAll(d)
	r := d.index.roots[home]
	if r.lookup("a.txt") == 0 || !r.ready || time.Until(r.due) > mountInterval {
		t.Fatal("an unmounted volume emptied the index", r.due)
	}
	delete(unmountedInTests, home)
	walkAll(d)
	if r.lookup("a.txt") != 0 {
		t.Fatal("still there after a walk")
	}
}

// A renamed folder stays the one it is in the index, so what is in it is not new; also while a walk goes on.
func TestIndexRelink(t *testing.T) {
	d, c, sub := webDrive(t)
	a := signIn(t, d, sub, c.People[0].ID)
	home := HomePath(c.People[0].ID)
	old := time.Now().Add(-90 * 24 * time.Hour)
	for i := range 20 {
		putTestFile(t, filepath.Join(home, "Photos", "2019", fmt.Sprintf("Été %d.jpg", i)), old)
	}
	putTestFile(t, filepath.Join(home, "Other", "x"), old)
	walkAll(d)
	paths(t, a, "recent")
	postOK(t, a, "rename", map[string]string{"path": "/home/Photos", "name": "Fotos"})
	postOK(t, a, "move", map[string]any{"paths": []string{"/home/Fotos"}, "to": "/home/Other"})
	paths(t, a, "recent")
	paths(t, a, "search?q=ete+11", "/home/Other/Fotos/2019/Été 11.jpg")
	paths(t, a, "search?q=photos")
	paths(t, a, "search?q=fotos", "/home/Other/Fotos")

	r := d.index.roots[home]
	r.generation++ // (a walk that began, and has been everywhere in vain)
	r.walking = true
	postOK(t, a, "move", map[string]any{"paths": []string{"/home/Other/Fotos"}, "to": "/home"})
	r.walking = false
	kept := 0
	for _, e := range r.entries {
		if e.length != 0 && e.generation == r.generation {
			kept++
		}
	}
	if kept != 22 {
		t.Fatalf("a walk would drop what was moved: %d kept", kept)
	}
	walkAll(d)
	paths(t, a, "recent")
	if d.index.total.Load() != 24 || r.count != 24 {
		t.Fatal("total", d.index.total.Load(), r.count)
	}

	// Under a hidden name it is gone, and back under another.
	postOK(t, a, "rename", map[string]string{"path": "/home/Fotos", "name": ".Fotos"})
	paths(t, a, "search?q=ete+11")
	if err := os.Rename(filepath.Join(home, ".Fotos"), filepath.Join(home, "Back")); err != nil {
		t.Fatal(err)
	}
	d.index.patch(home, "Back")
	paths(t, a, "search?q=ete+11", "/home/Back/2019/Été 11.jpg")
	// One that goes over another takes its place.
	f := d.filesFor(c, c.People[0])
	defer f.Close()
	putTestFile(t, filepath.Join(home, "new.tmp"), time.Now())
	d.index.patch(home, "new.tmp")
	if err := f.Rename(t.Context(), "/home/new.tmp", "/home/Other/x"); err != nil {
		t.Fatal(err)
	}
	paths(t, a, "recent?in=/home/Other", "/home/Other/x")
	if n := r.count; n != 24 {
		t.Fatal("count", n)
	}
}

// What a computer keeps for itself in a folder, and the lock file Office puts beside an open document, are for the
// computers: the pages, search and Recent leave them out.
func TestWhatProgramsLeaveBehind(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := c.People[0]
	a := signIn(t, d, sub, anna.ID)
	home := HomePath(anna.ID)
	now := time.Now()
	left := []string{"~$plan.docx", "Thumbs.db", "desktop.ini"}
	for _, name := range append([]string{"plan.docx", "~plan.txt"}, left...) {
		putTestFile(t, filepath.Join(home, "Plans", name), now)
	}
	putTestFile(t, filepath.Join(home, "Only", "~$plan.docx"), now)
	d.setConfig(c)
	walkAll(d)
	shows := func(folder string, want ...string) {
		t.Helper()
		if got := namesIn(t, a, folder); !slices.Equal(got, want) {
			t.Fatalf("%s shows %q, want %q", folder, got, want)
		}
	}
	shows("/home/Plans", "plan.docx", "~plan.txt")
	shows("/home/Only")
	quiet := func() {
		t.Helper()
		for _, q := range []string{"thumbs", "desktop.ini", "~$"} {
			paths(t, a, "search?q="+url.QueryEscape(q))
		}
		for _, item := range found(t, a, "recent").Entries {
			if leftBehind(item.Name) {
				t.Fatalf("Recent has %s", item.Path)
			}
		}
	}
	quiet()
	paths(t, a, "search?q="+url.QueryEscape("plan docx"), "/home/Plans/plan.docx")
	paths(t, a, "search?q="+url.QueryEscape("~plan"), "/home/Plans/~plan.txt")
	// A computer sees and makes them, and what it makes is not taken into the index either.
	f := d.filesFor(c, anna)
	defer f.Close()
	for _, name := range left {
		if _, err := f.Stat(t.Context(), "/home/Plans/"+name); err != nil {
			t.Fatalf("over WebDAV, %s: %v", name, err)
		}
	}
	w, err := f.OpenFile(t.Context(), "/home/Plans/~$other.docx", os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	quiet()
	paths(t, a, "search?q=other")
	// A folder with nothing else in it goes as any empty one.
	postOK(t, a, "delete", map[string]any{"paths": []string{"/home/Only", "/home/Plans"}})
	for _, name := range []string{"Only", "Plans"} {
		if _, err := os.Stat(filepath.Join(home, name)); !os.IsNotExist(err) {
			t.Fatalf("%s is still there: %v", name, err)
		}
	}
}
