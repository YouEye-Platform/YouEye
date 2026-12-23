package drive

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// What the index does when the disk, or somebody on it, does something in the middle.

// disk puts something before every question to the disk about a name; an error is the disk's answer.
func disk(t *testing.T, before func(name string) error) {
	t.Helper()
	statAt = func(dir int, name string, st *unix.Stat_t, flags int) error {
		if err := before(name); err != nil {
			return err
		}
		return unix.Fstatat(dir, name, st, flags)
	}
	t.Cleanup(func() { statAt = unix.Fstatat })
}

func itemNames(items []searchItem) (out []string) {
	for _, item := range items {
		out = append(out, item.Name)
	}
	slices.Sort(out)
	return out
}

// Someone a folder is shared with never hears of what was never in it, however late the index is.
func TestSearchTellsOnlyWhatIsShared(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	put(t, home+"/Trip/gift for bob.txt", "a ring")
	put(t, home+"/Trip/plan.txt", "plan")
	put(t, home+"/Photos/private secret.txt", "private")
	walkAll(d)
	move := func(from, to string) {
		t.Helper()
		if err := os.Rename(filepath.Join(home, from), filepath.Join(home, to)); err != nil {
			t.Fatal(err)
		}
	}
	// Taken out over SMB, then shared.
	move("Trip/gift for bob.txt", "gift for bob.txt")
	id := share(t, anna, "/home/Trip", "view", nil)
	paths(t, bob, "search?q=gift")
	paths(t, bob, "search?q=plan", "/with-me/"+id+"/Trip/plan.txt")
	// Renamed over SMB to what a private folder was called.
	move("Photos", "Photos old")
	move("Trip", "Photos")
	d.shares.reload(d.currentConfig())
	paths(t, bob, "search?q=secret")
	paths(t, bob, "search?q=txt")
	walkAll(d)
	paths(t, bob, "search?q=txt", "/with-me/"+id+"/Photos/plan.txt")
	paths(t, anna, "search?q=secret", "/home/Photos old/private secret.txt")
	// A file where a folder was is another thing.
	if err := os.RemoveAll(home + "/Photos old"); err != nil {
		t.Fatal(err)
	}
	put(t, home+"/Photos old", "a file")
	paths(t, anna, "search?q=old")
}

// A disk that never answers holds up what is on it, and nothing else: no search, change, reload or walk elsewhere.
func TestDiskThatHangs(t *testing.T) {
	d, c, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	stuckAfter, patchWait = 20*time.Millisecond, 50*time.Millisecond
	t.Cleanup(func() { stuckAfter, patchWait = 30*time.Second, 500*time.Millisecond })
	put(t, HomePath(annaID)+"/hangs", "a")
	now := time.Now()
	putTestFile(t, HomePath(bobID)+"/fine", now)
	putTestFile(t, SharedPath("media")+"/fine", now)
	release := make(chan struct{})
	asked := make(chan struct{})
	var once sync.Once
	disk(t, func(name string) error {
		if name == "hangs" {
			once.Do(func() { close(asked) })
			<-release
		}
		return nil
	})
	stopped := make(chan struct{})
	ctx, cancel := context.WithCancel(t.Context())
	go func() { defer close(stopped); d.index.run(ctx) }()
	defer func() {
		close(release)
		cancel()
		<-stopped
		for volume := range d.index.roots {
			eventually(t, "the disk is through", func() bool { return owedOf(d, volume) == 0 })
		}
	}()
	<-asked
	within := func(what string, do func()) {
		t.Helper()
		done := make(chan struct{})
		go func() { defer close(done); do() }()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("held up: " + what)
		}
	}
	within("the other volumes' walks", func() {
		for found(t, bob, "search?q=fine").Partial {
			time.Sleep(5 * time.Millisecond)
		}
	})
	paths(t, bob, "search?q=fine", "/home/fine", "/media/fine")
	within("a change elsewhere", func() { postOK(t, bob, "folders", map[string]string{"path": "/home/new"}) })
	within("a change beside it", func() { d.index.patch(HomePath(annaID), "hangs") })
	within("a search over it", func() {
		if got := found(t, anna, "search?q=fine"); !got.Partial || len(got.Entries) != 1 {
			t.Errorf("%+v", got)
		}
	})
	within("a reload", func() { d.setConfig(c) })
}

// A folder deleted while it is read, and one the disk can't read, end nothing but themselves.
func TestWalkGoesOn(t *testing.T) {
	d, _, _ := testDrive(t)
	home := HomePath(annaID)
	for i := range 2000 {
		put(t, fmt.Sprintf("%s/a/file with a long name %d", home, i), "a")
	}
	put(t, home+"/b/in/c", "c")
	put(t, home+"/z", "z")
	r := d.index.roots[home]
	var once sync.Once
	disk(t, func(name string) error {
		if strings.HasPrefix(name, "file with") {
			once.Do(func() {
				if err := os.RemoveAll(home + "/a"); err != nil {
					t.Error(err)
				}
			})
		}
		return nil
	})
	d.index.walk(t.Context(), r)
	if !r.ready || r.lookup("b/in/c") == 0 || r.lookup("z") == 0 {
		t.Fatal("the walk ended with a folder that was deleted")
	}
	d.index.walk(t.Context(), r)
	indexIsRight(t, d)

	// What can't be read is still there.
	for _, bad := range []string{"in", "c", "b"} {
		disk(t, func(name string) error {
			if name == bad {
				return unix.EIO
			}
			return nil
		})
		put(t, home+"/new "+bad, "new")
		d.index.walk(t.Context(), r)
		if r.lookup("b/in/c") == 0 || r.lookup("new "+bad) == 0 {
			t.Fatalf("%s can't be read: %v", bad, indexed(&d.index))
		}
	}
	statAt = unix.Fstatat
	d.index.walk(t.Context(), r)
	indexIsRight(t, d)
}

// A change made while the disk is asked is not written over by the older answer.
func TestChangeDuringWalk(t *testing.T) {
	d, _, _ := testDrive(t)
	home := HomePath(annaID)
	put(t, home+"/gone", "a")
	put(t, home+"/grows", "a")
	r := d.index.roots[home]
	changes := map[string]func(){
		"gone":  func() { _ = os.Remove(home + "/gone") },
		"grows": func() { put(t, home+"/grows", "longer") },
	}
	statAt = func(dir int, name string, st *unix.Stat_t, flags int) error {
		err := unix.Fstatat(dir, name, st, flags)
		if change := changes[name]; change != nil {
			changes[name] = nil
			change()
			d.index.patch(home, name)
		}
		return err
	}
	t.Cleanup(func() { statAt = unix.Fstatat })
	d.index.walk(t.Context(), r)
	indexIsRight(t, d)
}

// Recent is what changed or came lately: not what came back from the trash, or what a delete that failed left there.
func TestRecentAfterRestore(t *testing.T) {
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	home := HomePath(annaID)
	old := time.Now().Add(-300 * 24 * time.Hour)
	for i := range 5 {
		putTestFile(t, fmt.Sprintf("%s/Songs/%d.mp3", home, i), old)
	}
	putTestFile(t, home+"/note.txt", old)
	walkAll(d)
	paths(t, anna, "recent")
	postOK(t, anna, "delete", map[string]any{"paths": []string{"/home/Songs"}})
	_, trash := anna.json("GET", "/api/trash", nil)
	postOK(t, anna, "trash/restore", map[string]any{"ids": []string{trash["items"].([]any)[0].(map[string]any)["id"].(string)}})
	paths(t, anna, "recent")
	paths(t, anna, "search?q=3.mp3", "/home/Songs/3.mp3")
	// A patch over a folder that is there: what is in it stays known since it was, what is gone goes, what came is new.
	if err := os.Remove(home + "/Songs/1.mp3"); err != nil {
		t.Fatal(err)
	}
	putTestFile(t, home+"/Songs/more/new.mp3", old)
	d.index.patch(home, "Songs")
	paths(t, anna, "recent", "/home/Songs/more/new.mp3")
	indexIsRight(t, d)
	// A new version counts, whatever its date.
	if err := os.WriteFile(home+"/note.txt", []byte("another"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(home+"/note.txt", old, old); err != nil {
		t.Fatal(err)
	}
	d.index.patch(home, "note.txt")
	if got := itemNames(found(t, anna, "recent").Entries); !slices.Equal(got, []string{"new.mp3", "note.txt"}) {
		t.Fatal(got)
	}
}

// A big folder renamed before the first walk got to it is read after the rename, which does not wait for it.
func TestRenameDoesNotWait(t *testing.T) {
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	home := HomePath(annaID)
	old := time.Now().Add(-90 * 24 * time.Hour)
	for i := range 50 {
		putTestFile(t, fmt.Sprintf("%s/Big/%d.jpg", home, i), old)
	}
	patchWait = time.Millisecond
	release := make(chan struct{})
	disk(t, func(name string) error {
		if strings.HasSuffix(name, ".jpg") {
			<-release
		}
		return nil
	})
	began := time.Now()
	postOK(t, anna, "rename", map[string]string{"path": "/home/Big", "name": "Bigger"})
	if took := time.Since(began); took > 2*time.Second {
		t.Fatal(took)
	}
	if !found(t, anna, "search?q=bigger").Partial {
		t.Fatal("not said")
	}
	close(release)
	r := d.index.roots[home]
	for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(time.Millisecond) {
		r.mu.RLock()
		done := r.patches == 0
		r.mu.RUnlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("never done")
		}
	}
	patchWait = 500 * time.Millisecond
	paths(t, anna, "search?q=17.jpg", "/home/Bigger/17.jpg")
	walkAll(d)
	paths(t, anna, "recent")
	indexIsRight(t, d)
}

// A file put in a renamed folder before the index heard of the rename is not lost with it.
func TestPatchBeforeRename(t *testing.T) {
	d, _, _ := testDrive(t)
	home := HomePath(annaID)
	put(t, home+"/a/in/x", "x")
	walkAll(d)
	if err := os.Rename(home+"/a", home+"/b"); err != nil {
		t.Fatal(err)
	}
	put(t, home+"/b/new", "new")
	d.index.patch(home, "b/new")
	d.index.moved(home, "a", home, "b")
	indexIsRight(t, d)
}

// A program that saves by a MOVE over the document takes no star back to what now has the document's older name.
func TestStarStaysThroughMoveOver(t *testing.T) {
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	put(t, HomePath(annaID)+"/doc.txt", "old")
	walkAll(d)
	postOK(t, anna, "stars", map[string]any{"path": "/home/doc.txt", "starred": true})
	postOK(t, anna, "rename", map[string]string{"path": "/home/doc.txt", "name": "report.txt"})
	do := davDo(davAs(t, d, annaID))
	do.step(t, "/dav/home/", "PUT", "doc.txt", "another")
	do.step(t, "/dav/home/", "PUT", "save.tmp", "newer")
	do.step(t, "/dav/home/", "MOVE", "save.tmp", "report.txt")
	paths(t, anna, "stars", "/home/report.txt")
}

// What is known of a volume stays while its storage is away.
func TestIndexKeepsAway(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	putTestFile(t, SharedPath("media")+"/a.txt", time.Now().Add(-90*24*time.Hour))
	walkAll(d)
	away := false
	c.Shared[0].Available = &away
	d.setConfig(c)
	paths(t, anna, "search?q=a.txt")
	c.Shared[0].Available = nil
	d.setConfig(c)
	if got := found(t, anna, "search?q=a.txt"); got.Partial || len(got.Entries) != 1 {
		t.Fatalf("%+v", got)
	}
}

// A hit on a disk that stopped answering is left out, and the others are there; so are the stars.
func TestSearchOverDiskThatHangs(t *testing.T) {
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	askWait = 50 * time.Millisecond
	t.Cleanup(func() { askWait = 3 * time.Second })
	for i := range searchMax + 60 {
		put(t, fmt.Sprintf("%s/film %d", HomePath(annaID), i), "a")
	}
	putTestFile(t, SharedPath("media")+"/old film", time.Now().Add(-time.Hour))
	walkAll(d)
	put(t, HomePath(annaID)+"/film gone", "a")
	for _, p := range []string{"/home/film 1", "/media/old film", "/home/film gone"} {
		postOK(t, anna, "stars", map[string]any{"path": p, "starred": true})
	}
	release := make(chan struct{})
	disk(t, func(name string) error {
		if strings.HasPrefix(name, "film") {
			<-release
		}
		return nil
	})
	asks := func() int { return asksOf(d, HomePath(annaID)) }
	for range asksMost + 3 {
		for _, url := range []string{"search?q=film", "recent"} {
			if got := found(t, anna, url); !got.Partial || !slices.Equal(itemNames(got.Entries), []string{"old film"}) {
				t.Fatalf("%s: %+v", url, got)
			}
		}
	}
	if got := asks(); got != asksMost {
		t.Fatalf("%d requests wait for the disk", got)
	}
	got := found(t, anna, "stars")
	if !got.Partial || !slices.Equal(itemNames(got.Entries), []string{"film 1", "film gone", "old film"}) {
		t.Fatalf("the stars: %+v", got)
	}
	for _, item := range got.Entries {
		// (The index never heard of the second: as far as is known, it isn't there.)
		if item.Missing != (item.Name == "film gone") || item.Name == "film 1" && item.Size != 1 {
			t.Errorf("the star: %+v", item)
		}
	}
	close(release)
	eventually(t, "the disk answers again", func() bool { return asks() == 0 })
	if got := found(t, anna, "search?q=film"); got.Partial || len(got.Entries) != searchMax {
		t.Fatalf("%d, partial %v", len(got.Entries), got.Partial)
	}
	if got := found(t, anna, "stars"); got.Partial {
		t.Fatal("the stars are still not looked for")
	}
}

// A folder moved away over SMB hides no other hit, however much was in it.
func TestSearchPastWhatIsGone(t *testing.T) {
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	home := HomePath(annaID)
	for i := range 2*searchMax + 100 {
		put(t, fmt.Sprintf("%s/In/pic %d", home, i), "a")
	}
	for i := range 5 {
		putTestFile(t, fmt.Sprintf("%s/Docs/a pic %d", home, i), time.Now().Add(-time.Hour))
	}
	walkAll(d)
	if err := os.Rename(home+"/In", home+"/Sorted"); err != nil {
		t.Fatal(err)
	}
	for _, url := range []string{"recent", "search?q=pic"} {
		if got := found(t, anna, url); len(got.Entries) != 5 || got.More || got.Partial {
			t.Errorf("%s: %d, more %v, partial %v", url, len(got.Entries), got.More, got.Partial)
		}
	}
}

// owedOf is how much still waits for a volume's disk after everybody went on, and asksOf the searches of it.
func owedOf(d *Drive, volume string) int {
	r := d.index.root(volume)
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.asks + r.patches
}

func asksOf(d *Drive, volume string) int {
	r := d.index.root(volume)
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.asks
}

// A disk that answers slowly is answered for as far as it came.
func TestSearchOverSlowDisk(t *testing.T) {
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	askWait = 400 * time.Millisecond
	t.Cleanup(func() { askWait = 3 * time.Second })
	home := HomePath(annaID)
	for i := range 80 {
		put(t, fmt.Sprintf("%s/new/pic %d", home, i), "a")
	}
	for i := range recentMax {
		putTestFile(t, fmt.Sprintf("%s/In/pic %d", home, i), time.Now().Add(-time.Hour))
	}
	for i := range 1000 {
		putTestFile(t, fmt.Sprintf("%s/old/pic %d", home, i), time.Now().Add(-2*time.Hour))
	}
	putTestFile(t, SharedPath("media")+"/pic last", time.Now().Add(-3*time.Hour))
	walkAll(d)
	if err := os.RemoveAll(home + "/In"); err != nil {
		t.Fatal(err)
	}
	disk(t, func(name string) error {
		if name != "pic last" && strings.HasPrefix(name, "pic") {
			time.Sleep(time.Millisecond)
		}
		return nil
	})
	got := found(t, anna, "recent")
	eventually(t, "the disk is through", func() bool { return asksOf(d, home) == 0 })
	if !got.Partial || len(got.Entries) < 81 {
		t.Fatalf("%d, partial %v", len(got.Entries), got.Partial)
	}
	for i, item := range got.Entries {
		if new := strings.HasPrefix(item.Path, "/home/new/"); new != (i < 80) {
			t.Fatalf("%d is %s", i, item.Path)
		}
	}
}

// A folder renamed in Drive after the walk met it and before the walk opened it is read whole, whoever is first.
func TestRenameBeforeOpen(t *testing.T) {
	for _, again := range []bool{false, true} { // (a first reading, and a later one)
		for _, replaced := range []bool{false, true} { // (another folder of the old name is there by then)
			for _, known := range []bool{false, true} {
				t.Run(fmt.Sprint("again ", again, " replaced ", replaced, " known ", known), func(t *testing.T) {
					d, _, _ := testDrive(t)
					home := HomePath(annaID)
					r := d.index.root(home)
					if again && !known {
						d.index.walk(t.Context(), r)
					}
					old := time.Now().Add(-90 * 24 * time.Hour)
					putTestFile(t, home+"/a/in/x", old)
					if again && known {
						d.index.walk(t.Context(), r)
					}
					renamed := false
					statAt = func(dir int, name string, st *unix.Stat_t, flags int) error {
						err := unix.Fstatat(dir, name, st, flags)
						if name == "a" && !renamed {
							renamed = true
							if err := os.Rename(home+"/a", home+"/b"); err != nil {
								t.Error(err)
							}
							if replaced {
								put(t, home+"/a/y", "y")
							}
						}
						return err
					}
					t.Cleanup(func() { statAt = unix.Fstatat })
					d.index.walk(t.Context(), r)
					d.index.moved(home, "a", home, "b")
					if replaced {
						d.index.patch(home, "a") // (Drive made it)
					}
					indexIsRight(t, d)
					if e, ok, _ := d.index.known(home, "b/in/x"); again && known && (!ok || e.seen != old.UnixMilli()) {
						t.Errorf("what was in it is new: %+v", e)
					}
				})
			}
		}
	}

	// The rename was told of before the walk tried to open it.
	d, _, _ := testDrive(t)
	home := HomePath(annaID)
	r := d.index.root(home)
	put(t, home+"/a/in/x", "x")
	s := &reading{x: &d.index, r: r, ctx: t.Context(), old: true}
	dir, dev, err := openVolume(home)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	s.dev = dev
	inside, err := s.take(dir, 0, 0, "a")
	if err != nil || inside == nil {
		t.Fatal(inside, err)
	}
	if err := os.Rename(home+"/a", home+"/b"); err != nil {
		t.Fatal(err)
	}
	d.index.moved(home, "a", home, "b")
	s.other(0, "a", inside)
	indexIsRight(t, d)
}

// The next volume waits for a silent disk only as long as is left.
func TestNextWaitsForTheRest(t *testing.T) {
	d, _, _ := testDrive(t)
	r := d.index.root(HomePath(annaID))
	r.busy = true
	r.beat.Store(time.Now().Add(5*time.Second - stuckAfter).UnixMilli())
	if got, delay := d.index.next(); got != nil || delay > 5*time.Second || delay < 4*time.Second {
		t.Fatal(got, delay)
	}
}
