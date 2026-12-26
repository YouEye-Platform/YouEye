package drive

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// watchedDoc is a file of Anna's shared with Bob, and the watch over it with a clock of the test's own.
type watchedDoc struct {
	t         *testing.T
	d         *Drive
	c         *Config
	w         *shareWatch
	now       time.Time
	anna, bob *browser
	id, dir   string
}

func watchDoc(t *testing.T) *watchedDoc {
	t.Helper()
	d, c, sub := webDrive(t)
	h := &watchedDoc{t: t, d: d, c: c, now: time.Now(), dir: HomePath(annaID) + "/Papers"}
	h.anna, h.bob = signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	h.do("new Budget.docx old")
	h.id = share(t, h.anna, "/home/Papers/Budget.docx", "none", map[string]string{bobID: "edit"})
	w, err := newShareWatch(d.shares, d.currentConfig, discardLogger())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.file.Close() })
	w.now = func() time.Time { return h.now }
	h.w = w
	w.sync()
	return h
}

// do does steps on the disk as Samba does them, as Anna: "new NAME TEXT", "mv FROM TO", "rm NAME", "mkdir NAME",
// "wait DURATION", "look" (Bob looks at what is shared with him, and Drive searches).
func (h *watchedDoc) do(steps ...string) {
	h.t.Helper()
	for _, step := range steps {
		f := strings.Fields(step)
		at := func(i int) string { return path.Join(h.dir, strings.ReplaceAll(f[i], "_", " ")) }
		var err error
		switch f[0] {
		case "new":
			put(h.t, at(1), strings.Join(f[2:], " "))
			err = os.Chown(at(1), 20001, 20001)
		case "mv":
			err = os.Rename(at(1), at(2))
		case "rm":
			err = os.RemoveAll(at(1))
		case "mkdir":
			err = os.MkdirAll(at(1), 0o700)
		case "wait":
			h.w.drain()
			var d time.Duration
			d, err = time.ParseDuration(f[1])
			h.now = h.now.Add(d)
		case "look":
			searchNow(h.d)
			sharesOf(h.t, h.bob)
			h.w.sync()
		default:
			err = fmt.Errorf("no such step")
		}
		if err != nil {
			h.t.Fatalf("%s: %v", step, err)
		}
	}
}

// lookForLost is the watch's look for a folder that went, and what comes of it.
func (h *watchedDoc) lookForLost() {
	h.w.drain()
	h.w.lookForLost()
	h.d.shares.mu.Lock()
	walk := h.d.shares.walks[annaID]
	h.d.shares.mu.Unlock()
	if walk != nil {
		<-walk.done
	}
	h.w.sync()
}

// marked is which files in the folder have the share's mark.
func (h *watchedDoc) marked() string {
	var got []string
	_ = filepath.WalkDir(h.dir, func(at string, _ os.DirEntry, _ error) error {
		if markOf(at) == h.id {
			got = append(got, strings.TrimPrefix(at, h.dir+"/"))
		}
		return nil
	})
	return strings.Join(got, ",")
}

// goesOn wants Bob to have the file with some text, and nothing else to have the mark.
func (h *watchedDoc) goesOn(text string) {
	h.t.Helper()
	h.w.drain()
	searchNow(h.d)
	h.w.shares.unmarkOld(h.c)
	h.d.shares.search(h.c.People[0]) // (waits for it)
	if got := h.marked(); got != "Budget.docx" {
		h.t.Fatalf("marked: %q", got)
	}
	_, with := sharesOf(h.t, h.bob)
	if with["Budget.docx"] == nil {
		h.t.Fatalf("Bob has %v", with)
	}
	page := with["Budget.docx"]["path"].(string)
	if rec := h.bob.do("GET", "/api/download?path="+url.QueryEscape(page), nil); rec.Code != 200 || rec.Body.String() != text {
		h.t.Fatalf("Bob reads %d %q, want %q", rec.Code, rec.Body, text)
	}
	if state(h.t, h.anna, "Budget.docx") != "served" {
		h.t.Fatal("not served")
	}
}

// ended wants what is at the name to be Anna's alone.
func (h *watchedDoc) ended() {
	h.t.Helper()
	h.w.drain()
	if got := markOf(h.dir + "/Budget.docx"); got != "" {
		h.t.Fatalf("a file that is not the shared one has the mark %q", got)
	}
	if _, with := sharesOf(h.t, h.bob); with["Budget.docx"] != nil {
		h.t.Fatalf("Bob has %v", with["Budget.docx"])
	}
}

// How programs save, as their renames reach the disk through Samba.
var programSaves = map[string][]string{
	// Word: the new one is written beside it, the old one gets another name, and goes once the new one has its name.
	"Word": {"new ~WRD0000.tmp two", "mv Budget.docx ~WRL0001.tmp", "mv ~WRD0000.tmp Budget.docx", "rm ~WRL0001.tmp"},
	// Word with "Always create backup copy".
	"Word with a backup": {"new ~WRD0000.tmp two", "mv Budget.docx Backup_of_Budget.wbk", "mv ~WRD0000.tmp Budget.docx"},
	// Excel: a name of eight signs, then the same.
	"Excel": {"new 5F3A1C00 two", "mv Budget.docx 7B2D4E10.tmp", "mv 5F3A1C00 Budget.docx", "rm 7B2D4E10.tmp"},
	// LibreOffice: a new file over the old one, or, when that can't be, the old one deleted first.
	"LibreOffice":              {"new lu4711.tmp two", "mv lu4711.tmp Budget.docx"},
	"LibreOffice, two steps":   {"new lu4711.tmp two", "rm Budget.docx", "mv lu4711.tmp Budget.docx"},
	"LibreOffice, with a copy": {"new Budget.docx.bak one", "rm Budget.docx", "new Budget.docx two"},
	// TextEdit and Pages: a folder beside it for the new one, the two change places, and the folder goes.
	"TextEdit": {"mkdir Budget.docx.sb-1f2e3d4c-Ab1Cd2", "new Budget.docx.sb-1f2e3d4c-Ab1Cd2/Budget.docx two",
		"mv Budget.docx Budget.docx.sb-1f2e3d4c-Ab1Cd2/old", "mv Budget.docx.sb-1f2e3d4c-Ab1Cd2/Budget.docx Budget.docx",
		"rm Budget.docx.sb-1f2e3d4c-Ab1Cd2"},
	"a Mac that keeps the old one": {"mkdir Old", "mv Budget.docx Old/Budget.docx", "new Budget.docx two"},
	// Editors that keep the old one, and tools that write a new one over it.
	"vim":            {"mv Budget.docx Budget.docx~", "new Budget.docx two"},
	"Notepad++":      {"mv Budget.docx Budget.docx.bak", "mv Budget.docx.bak Budget.docx", "new n.tmp two", "mv n.tmp Budget.docx"},
	"slow":           {"mv Budget.docx old.docx", "wait 40s", "new Budget.docx two"},
	"looked at":      {"new n.tmp two", "mv Budget.docx old.tmp", "look", "mv n.tmp Budget.docx", "rm old.tmp"},
	"looked at, 2":   {"mv Budget.docx old.tmp", "look", "mv old.tmp older.tmp", "look", "new Budget.docx two"},
	"a folder in it": {"rm Budget.docx", "mkdir Budget.docx", "rm Budget.docx", "new Budget.docx two"},
}

func TestShareGoesOnAfterItsOwnersSave(t *testing.T) {
	for name, steps := range programSaves {
		t.Run(name, func(t *testing.T) {
			h := watchDoc(t)
			// The watch hears of all of it at once, and then of each step as it comes.
			h.do(steps...)
			h.goesOn("two")
			h.w.sync()
			for _, step := range steps {
				h.do(strings.Replace(step, " two", " three", 1))
				h.w.drain()
				h.w.sync()
			}
			h.goesOn("three")
		})
	}
}

func TestShareEndsWithoutASave(t *testing.T) {
	for name, steps := range map[string][]string{
		"later":                  {"rm Budget.docx", "wait 2m", "new Budget.docx other"},
		"renamed, later":         {"mv Budget.docx old.docx", "wait 61s", "new Budget.docx other"},
		"while Drive looks away": nil,
	} {
		t.Run(name, func(t *testing.T) {
			h := watchDoc(t)
			if steps == nil {
				h.do("rm Budget.docx", "new n.tmp other", "mv n.tmp Budget.docx")
				w, err := newShareWatch(h.d.shares, h.d.currentConfig, discardLogger()) // (it starts again)
				if err != nil {
					t.Fatal(err)
				}
				defer w.file.Close()
				h.w = w
				w.sync()
			}
			h.do(steps...)
			h.ended()
		})
	}
	other := func(what string, with func(h *watchedDoc, at string) error) {
		t.Run(what, func(t *testing.T) {
			h := watchDoc(t)
			h.do("rm Budget.docx")
			if err := with(h, h.dir+"/Budget.docx"); err != nil {
				t.Fatal(err)
			}
			h.ended()
		})
	}
	other("a link", func(h *watchedDoc, at string) error {
		h.do("new Secret.docx secret")
		return os.Symlink("Secret.docx", at)
	})
	other("a folder", func(_ *watchedDoc, at string) error { return os.Mkdir(at, 0o700) })
	other("another person's", func(_ *watchedDoc, at string) error { return os.WriteFile(at, []byte("bob's"), 0o600) })
	other("shared itself", func(h *watchedDoc, at string) error {
		h.do("new Two.docx two")
		two := share(h.t, h.anna, "/home/Papers/Two.docx", "view", nil)
		h.do("mv Two.docx Budget.docx")
		h.w.drain()
		if markOf(at) != two {
			h.t.Fatalf("one share over another: %q", markOf(at))
		}
		return os.Remove(at)
	})
	other("events that were lost", func(h *watchedDoc, at string) error {
		h.w.drain()
		h.w.places = map[string]*watchedPlace{} // (as after IN_Q_OVERFLOW)
		h.w.verify()
		h.do("new Budget.docx other")
		return nil
	})
	other("in another folder's place", func(h *watchedDoc, at string) error {
		h.do("mv . ../Papers_2", "mkdir .", "new Budget.docx other")
		return nil
	})
}

// A rename or a delete on the pages is what it says, and no step of a save.
func TestSharePagesAreNoSave(t *testing.T) {
	h := watchDoc(t)
	if code, out := h.anna.json("POST", "/api/rename", map[string]string{"path": "/home/Papers/Budget.docx", "name": "Plan.docx"}); code != 200 {
		t.Fatalf("rename: %d %v", code, out)
	}
	h.do("new Budget.docx other")
	h.w.drain()
	h.w.sync()
	if got := h.marked(); got != "Plan.docx" {
		t.Fatalf("after a rename: %q", got)
	}
	if code, out := h.anna.json("POST", "/api/delete", map[string]any{"paths": []string{"/home/Papers/Plan.docx"}}); code != 200 {
		t.Fatalf("delete: %d %v", code, out)
	}
	h.do("new Plan.docx other")
	h.w.drain()
	if got := h.marked(); got != "" {
		t.Fatalf("after a delete: %q", got)
	}
	// It comes back from the trash as the shared one.
	h.do("rm Plan.docx")
	_, trash := h.anna.json("GET", "/api/trash", nil)
	id := trash["items"].([]any)[0].(map[string]any)["id"].(string)
	postOK(t, h.anna, "trash/restore", map[string]any{"ids": []string{id}})
	h.w.drain()
	if got := h.marked(); got != "Plan.docx" {
		t.Fatalf("back from the trash: %q", got)
	}
	h.do("new n.tmp two", "mv n.tmp Plan.docx")
	h.w.drain()
	if got := h.marked(); got != "Plan.docx" || state(t, h.anna, "Plan.docx") != "served" {
		t.Fatalf("saved after that: %q", got)
	}
}

// What Drive itself takes from its name for good leaves nothing to a later file there, wherever it went.
func TestShareEndsWhereDriveTookIt(t *testing.T) {
	post := func(h *watchedDoc, to string, body map[string]any) map[string]any {
		h.t.Helper()
		code, out := h.anna.json("POST", to, body)
		if results, ok := out["results"].([]any); code != 200 || ok && results[0].(map[string]any)["error"] != nil {
			h.t.Fatalf("%s: %d %v", to, code, out)
		}
		return out
	}
	paths := func(p ...string) map[string]any { return map[string]any{"paths": p} }
	for name, take := range map[string]func(h *watchedDoc){
		"deleted for good": func(h *watchedDoc) {
			post(h, "/api/delete", paths("/home/Papers/Budget.docx"))
			post(h, "/api/trash/remove", map[string]any{"all": true})
		},
		"moved to another volume": func(h *watchedDoc) {
			post(h, "/api/move", map[string]any{"paths": []string{"/home/Papers/Budget.docx"}, "to": "/media"})
		},
		"renamed by a computer, then deleted": func(h *watchedDoc) {
			h.do("mv Budget.docx Plan.docx")
			post(h, "/api/delete", paths("/home/Papers/Plan.docx"))
		},
		"renamed to and fro": func(h *watchedDoc) {
			var mine davDo = davAs(t, h.d, annaID)
			mine.step(t, "/dav/Home/Papers/", "MOVE", "Budget.docx", "Plan.docx")
			post(h, "/api/rename", map[string]any{"path": "/home/Papers/Plan.docx", "name": "Budget.docx"})
			h.w.sync()
			post(h, "/api/rename", map[string]any{"path": "/home/Papers/Budget.docx", "name": "Plan.docx"})
		},
	} {
		for _, heard := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, heard at once %v", name, heard), func(t *testing.T) {
				h := watchDoc(t)
				take(h)
				if heard {
					h.w.drain()
					h.w.sync()
				}
				h.do("new n.tmp private", "mv n.tmp Budget.docx")
				h.w.drain()
				h.w.sync()
				h.do("wait 1s", "new n.tmp private", "mv n.tmp Budget.docx")
				h.w.drain()
				if got := markOf(h.dir + "/Budget.docx"); got != "" {
					t.Fatalf("the new file has the mark %q", got)
				}
			})
		}
	}
	// A delete that fails takes nothing away.
	h := watchDoc(t)
	_, home := openHome(h.c, annaID)
	defer home.Close()
	r := homeRoot(home, h.c.People[0])
	if err := h.d.shares.taking(r, "Papers", func() error { return os.ErrPermission }); err == nil {
		t.Fatal("no error")
	}
	h.w.sync()
	h.do("new n.tmp two", "mv n.tmp Budget.docx")
	h.goesOn("two")
}

// Renamed and back over WebDAV, the shared file is at its place again, also when the watch heard of the steps before
// Drive had recorded them.
func TestShareGoesOnAfterARenameAndBack(t *testing.T) {
	h := watchDoc(t)
	h.do("mv Budget.docx Old.docx")
	h.d.shares.renamedBy(annaID, "Papers/Budget.docx", "Papers/Old.docx")
	h.d.shares.moved(annaID, "Papers/Budget.docx", "Papers/Old.docx", true)
	h.w.sync()
	h.do("mv Old.docx Budget.docx")
	h.w.drain()
	h.d.shares.renamedBy(annaID, "Papers/Old.docx", "Papers/Budget.docx")
	h.d.shares.moved(annaID, "Papers/Old.docx", "Papers/Budget.docx", true)
	h.w.sync()
	h.do("wait 2m", "new n.tmp two", "mv Budget.docx old.tmp", "mv n.tmp Budget.docx", "rm old.tmp")
	h.goesOn("two")
}

// A search that began before a save, and passed the old file by, leaves it to the next one.
func TestSearchBegunBeforeASave(t *testing.T) {
	h := watchDoc(t)
	begun, found := time.Now(), findMarks(HomePath(annaID))
	h.do("mkdir ../Old", "mv Budget.docx ../Old/Budget.docx", "new Budget.docx two")
	h.w.drain()
	h.d.shares.follow(annaID, begun, found)
	h.goesOn("two")
	if got := markOf(HomePath(annaID) + "/Old/Budget.docx"); got != "" {
		t.Fatalf("the old one has the mark %q", got)
	}
	if share, _ := h.d.shares.get(h.id); share.Stale != nil {
		t.Fatal("the old one is looked for on")
	}
}

// Renaming a folder on the pages takes no search: the records say where its files are.
func TestFolderRenamedOnThePagesIsNotSearchedFor(t *testing.T) {
	h := watchDoc(t)
	searchNow(h.d)
	if code, out := h.anna.json("POST", "/api/rename", map[string]string{"path": "/home/Papers", "name": "Plans"}); code != 200 {
		t.Fatalf("%d %v", code, out)
	}
	h.dir = HomePath(annaID) + "/Plans"
	h.lookForLost()
	// (The watch may hear of it before the record has it.)
	h.do("mv . ../Plans_2")
	h.dir += " 2"
	h.w.drain()
	h.d.shares.moved(annaID, "Plans", "Plans 2", false)
	h.lookForLost()
	if len(h.d.shares.walks) != 0 {
		t.Fatal("it was searched for")
	}
	h.do("new n.tmp two", "mv n.tmp Budget.docx")
	h.goesOn("two")
}

// A shared file moved over another, then saved: its people have the new one, and the other's don't.
func TestOneSharedFileOverAnother(t *testing.T) {
	for range 8 { // (the watch meets the two in any order)
		h := watchDoc(t)
		h.do("new Two.docx two")
		two := share(t, h.anna, "/home/Papers/Two.docx", "view", nil)
		h.w.sync()
		var mine davDo = davAs(t, h.d, annaID)
		mine.step(t, "/dav/Home/Papers/", "MOVE", "Two.docx", "Budget.docx")
		h.w.drain()
		h.w.sync()
		h.do("new n.tmp three", "mv n.tmp Budget.docx")
		h.w.drain()
		if got := markOf(h.dir + "/Budget.docx"); got != two {
			t.Fatalf("the mark is %q, want %q", got, two)
		}
	}
}

// Drive stops while the watch is in the middle of what it heard.
func TestShareWatchStopsAtWork(t *testing.T) {
	h := watchDoc(t)
	ctx, stop := context.WithCancel(context.Background())
	ended := make(chan struct{})
	go func() { defer close(ended); h.w.run(ctx) }()
	unlock := h.d.shares.lock(annaID)
	h.do("new n.tmp two", "mv n.tmp Budget.docx")
	time.Sleep(50 * time.Millisecond) // (it waits for the lock now)
	stop()
	time.Sleep(50 * time.Millisecond)
	unlock()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the watch never ends")
	}
}

// Over WebDAV the owner's computer goes the same ways, and Drive sees each step itself.
func TestShareGoesOnAfterASaveOverWebDAV(t *testing.T) {
	h := watchDoc(t)
	var mine davDo = davAs(t, h.d, annaID)
	for _, text := range []string{"two", "three"} {
		mine.step(t, "/dav/Home/Papers/", "MOVE", "Budget.docx", "Budget.docx~")
		h.w.sync()
		mine.step(t, "/dav/Home/Papers/", "PUT", "Budget.docx", text)
		h.w.drain()
		mine.step(t, "/dav/Home/Papers/", "DELETE", "Budget.docx~", "")
		h.goesOn(text)
	}
}

// Someone else's save holds the shared file's name for them (saves.go): that share keeps its own way.
func TestShareAwayIsNotTheOwners(t *testing.T) {
	h := watchDoc(t)
	var bob davDo = davAs(t, h.d, bobID)
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "old.tmp")
	h.w.drain()
	h.do("new Budget.docx other")
	h.w.drain()
	if got := markOf(h.dir + "/Budget.docx"); got != "" {
		t.Fatalf("a new file of the owner's in its place: %q", got)
	}
	h.do("rm Budget.docx")
	bob.step(t, fromAnna, "PUT", "new.tmp", "two")
	bob.step(t, fromAnna, "MOVE", "new.tmp", "Budget.docx")
	bob.step(t, fromAnna, "DELETE", "old.tmp", "")
	h.goesOn("two")
	h.do("new n.tmp three", "mv n.tmp Budget.docx")
	h.goesOn("three")
}

// The folders that are watched are those of the files shared now, where they are now.
func TestShareWatchFollowsTheShares(t *testing.T) {
	h := watchDoc(t)
	h.do("new More/Two.docx two", "new More/Three.docx three")
	two := share(t, h.anna, "/home/Papers/More/Two.docx", "view", nil)
	share(t, h.anna, "/home/Papers/More/Three.docx", "view", nil)
	share(t, h.anna, "/home/Papers/More", "view", nil)
	h.w.sync()
	if len(h.w.dirs) != 3 || len(h.w.places) != 3 { // (Papers, More and the Home above them)
		t.Fatalf("%d folders, %d files", len(h.w.dirs), len(h.w.places))
	}
	// Its folder renamed over SMB: found again, and a save there is one.
	h.do("mv More Less")
	h.lookForLost()
	h.do("new Less/n.tmp four", "mv Less/n.tmp Less/Two.docx")
	h.w.drain()
	if got := markOf(h.dir + "/Less/Two.docx"); got != two {
		t.Fatalf("a save in a renamed folder: %q", got)
	}
	// One above it, which nothing says: the look once a minute.
	searchNow(h.d)
	if err := os.Rename(h.dir, h.dir+" 2"); err != nil {
		t.Fatal(err)
	}
	h.dir += " 2"
	h.w.verify()
	h.lookForLost()
	h.do("new Less/n.tmp five", "mv Less/n.tmp Less/Two.docx", "new n.tmp six", "mv n.tmp Budget.docx")
	h.w.drain()
	if got := markOf(h.dir + "/Less/Two.docx"); got != two {
		t.Fatalf("a save below a renamed folder: %q", got)
	}
	h.goesOn("six")
	for _, s := range h.d.shares.of(annaID) {
		if s.ID != h.id {
			h.anna.json("DELETE", "/api/shares/"+s.ID, nil)
		}
	}
	h.w.sync()
	if len(h.w.dirs) != 2 || len(h.w.places) != 1 {
		t.Fatalf("after the shares ended: %d folders, %d files", len(h.w.dirs), len(h.w.places))
	}
	// A Home that is not there now.
	h.c.People[0].Home = false
	applyConfig(t, h.d, h.c)
	h.w.sync()
	if len(h.w.dirs) != 0 {
		t.Fatalf("%d folders of nobody's", len(h.w.dirs))
	}
}

// The watch as Drive runs it.
func TestShareWatchRuns(t *testing.T) {
	h := watchDoc(t)
	ctx, stop := context.WithCancel(context.Background())
	ended := make(chan struct{})
	go func() { defer close(ended); h.d.watchShares(ctx) }()
	pause := func() { time.Sleep(10 * time.Millisecond) }
	eventually(t, "the watch to begin", func() bool {
		if err := unix.Setxattr(h.dir+"/Budget.docx", shareMark, []byte(h.id), 0); err != nil { // (a save it missed)
			t.Fatal(err)
		}
		h.d.shares.tell()
		pause()
		h.do("new n.tmp two", "mv n.tmp Budget.docx")
		pause()
		return markOf(h.dir+"/Budget.docx") == h.id
	})
	h.do("new Two.docx one")
	two := share(t, h.anna, "/home/Papers/Two.docx", "view", nil)
	pause()
	for range 20 {
		h.do("new n.tmp two", "mv Two.docx old.tmp", "mv n.tmp Two.docx", "rm old.tmp")
	}
	eventually(t, "a new share to go on", func() bool { return markOf(h.dir+"/Two.docx") == two })
	stop()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the watch goes on")
	}
}

// watched starts the watch as Drive runs it, and waits until it watches. h.dir is then a folder of its own with the
// shared file, "Budget.docx", in it.
func (h *watchedDoc) watched(dir string) {
	h.t.Helper()
	h.anna.json("DELETE", "/api/shares/"+h.id, nil) // (Bob has one "Budget.docx")
	h.dir = filepath.Join(HomePath(annaID), dir)
	h.do("mkdir .", "new Budget.docx old")
	h.id = share(h.t, h.anna, "/home/"+dir+"/Budget.docx", "none", map[string]string{bobID: "edit"})
	h.w.file.Close()
	ctx, stop := context.WithCancel(context.Background())
	ended := make(chan struct{})
	go func() { defer close(ended); h.d.watchShares(ctx) }()
	h.t.Cleanup(func() { stop(); <-ended })
	eventually(h.t, "the watch to begin", func() bool {
		if err := unix.Setxattr(h.dir+"/Budget.docx", shareMark, []byte(h.id), 0); err != nil { // (a save it missed)
			h.t.Fatal(err)
		}
		h.d.shares.tell()
		time.Sleep(10 * time.Millisecond)
		h.do("new n.tmp old", "mv n.tmp Budget.docx")
		time.Sleep(10 * time.Millisecond)
		return markOf(h.dir+"/Budget.docx") == h.id
	})
}

// hasNew waits until Bob reads the text, from the one file with the mark.
func (h *watchedDoc) hasNew(text string) {
	h.t.Helper()
	eventually(h.t, "Bob to have "+text, func() bool {
		if h.marked() != "Budget.docx" {
			return false
		}
		_, with := sharesOf(h.t, h.bob)
		if with["Budget.docx"] == nil {
			return false
		}
		rec := h.bob.do("GET", "/api/download?path="+url.QueryEscape(with["Budget.docx"]["path"].(string)), nil)
		return rec.Code == 200 && rec.Body.String() == text
	})
}

// The two ways of a program's save: a new file renamed over the old one's name, and the old one deleted first.
var twoSaves = map[string][]string{
	"by rename":            {"new n.tmp two", "mv Budget.docx old.tmp", "mv n.tmp Budget.docx", "rm old.tmp"},
	"by delete and create": {"rm Budget.docx", "new Budget.docx two"},
}

// The owner renames the folder of a shared file on their computer and saves at once, before Drive has looked again.
func TestShareFollowsARenamedFolder(t *testing.T) {
	for saves, steps := range twoSaves {
		for name, tc := range map[string]struct{ dir, end string }{
			"its own folder": {"Papers", "Papers 2026"},
			"two levels up":  {"Work/Year/Papers", "Work 2026/Year/Papers"},
			"twice":          {"Papers", "Papers 2027"},
			"in between":     {"Papers", "Papers 2028"},
		} {
			t.Run(name+", "+saves, func(t *testing.T) {
				h := watchDoc(t)
				h.watched(tc.dir)
				home := HomePath(annaID)
				top, _, _ := strings.Cut(tc.dir, "/")
				last, _, _ := strings.Cut(tc.end, "/")
				rename := func(from, to string) {
					if err := os.Rename(home+"/"+from, home+"/"+to); err != nil {
						t.Fatal(err)
					}
					h.dir = home + "/" + to + strings.TrimPrefix(tc.dir, top)
				}
				switch name {
				case "twice":
					rename(top, "Papers 2026")
					rename("Papers 2026", last)
					h.do(steps...)
				case "in between": // of the steps of the save
					h.do(steps[0])
					rename(top, "Papers 2026")
					h.do(steps[1:]...)
					rename("Papers 2026", last)
				default:
					rename(top, last)
					h.do(steps...)
				}
				h.hasNew("two")
				if got := h.d.shares.of(annaID); !slices.ContainsFunc(got, func(s Share) bool { return s.ID == h.id && s.Path == tc.end+"/Budget.docx" }) {
					t.Fatalf("the records: %+v", got)
				}
				// Later, one more.
				h.do("new n.tmp three", "mv n.tmp Budget.docx")
				h.hasNew("three")
			})
		}
	}
}

// What is not the owner's next version stays theirs alone, also in a folder that was renamed.
func TestRenamedFolderGivesNothingAway(t *testing.T) {
	never := func(h *watchedDoc, files ...string) {
		h.t.Helper()
		for range 12 {
			time.Sleep(10 * time.Millisecond)
			for _, file := range files {
				if got := markOf(file); got != "" {
					h.t.Fatalf("%s has the mark %q", file, got)
				}
			}
		}
		if _, with := sharesOf(h.t, h.bob); with["Budget.docx"] != nil {
			h.t.Fatalf("Bob has %v", with["Budget.docx"])
		}
	}
	start := func(t *testing.T) (*watchedDoc, string) {
		h := watchDoc(t)
		h.watched("Work")
		return h, HomePath(annaID)
	}
	t.Run("another person's file", func(t *testing.T) {
		h, home := start(t)
		h.do("mv . ../Work_2", "rm ../Work_2/Budget.docx")
		file := home + "/Work 2/Budget.docx"
		if err := os.WriteFile(file, []byte("bob's"), 0o600); err != nil {
			t.Fatal(err)
		}
		never(h, file)
	})
	t.Run("a new folder of the old name", func(t *testing.T) {
		h, home := start(t)
		h.do("mv . ../Work_2", "mkdir .", "new Budget.docx other", "rm ../Work_2/Budget.docx")
		never(h, home+"/Work/Budget.docx")
	})
	t.Run("moved out of the Home", func(t *testing.T) {
		h, home := start(t)
		out := filepath.Dir(home) + "/out-" + filepath.Base(home)
		t.Cleanup(func() { _ = os.RemoveAll(out) })
		if err := os.Rename(h.dir, out); err != nil {
			t.Fatal(err)
		}
		h.do("mkdir .", "new Budget.docx other")
		h.dir = out
		h.do("rm Budget.docx", "new Budget.docx two")
		never(h, out+"/Budget.docx", home+"/Work/Budget.docx")
	})
}

// With more folders than can be watched, those with shared files are, and a new one takes the place of one above others.
func TestWatchedFoldersHaveTheSharedFilesFirst(t *testing.T) {
	h := watchDoc(t)
	many := func(from, n int) {
		var more []Share
		for i := from; i < from+n; i++ {
			at := fmt.Sprintf("Deep/%d/%d/a.docx", i%40, i)
			put(t, HomePath(annaID)+"/"+at, "a")
			s := Share{ID: newID(), Owner: annaID, Path: at, Kind: "file", Everyone: "view", People: map[string]string{}}
			if err := unix.Setxattr(HomePath(annaID)+"/"+at, shareMark, []byte(s.ID), 0); err != nil {
				t.Fatal(err)
			}
			more = append(more, s)
		}
		if err := h.d.shares.change(func(all []Share) []Share { return append(all, more...) }); err != nil {
			t.Fatal(err)
		}
		h.w.sync()
	}
	counts := func() (own, above int) {
		for _, dir := range h.w.dirs {
			if dir.files {
				own++
			} else {
				above++
			}
		}
		return own, above
	}
	many(0, 979)
	if own, above := counts(); own != 980 || above != 20 {
		t.Fatalf("%d with shared files, %d above", own, above)
	}
	many(979, 20)
	if own, above := counts(); own != 1000 || above != 0 || len(h.w.places) != 1000 {
		t.Fatalf("%d with shared files, %d above, %d places", own, above, len(h.w.places))
	}
	h.do("new n.tmp two", "mv n.tmp Budget.docx")
	h.goesOn("two")
}

// searched sets when Anna's Home was searched last.
func (h *watchedDoc) searched(ago time.Duration) {
	searchNow(h.d)
	h.d.shares.search(h.c.People[0])
	h.d.shares.mu.Lock()
	defer h.d.shares.mu.Unlock()
	h.d.shares.walks[annaID].at = time.Now().Add(-ago)
}

// A folder moved to a place Drive doesn't watch is found by which folder it is: its new file has no mark to find it by.
func TestShareFollowsAFolderOutOfSight(t *testing.T) {
	for saves, steps := range twoSaves {
		for _, refused := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, searched a moment ago %v", saves, refused), func(t *testing.T) {
				h := watchDoc(t)
				h.do("mkdir ../Archive/2026")
				h.searched(61 * time.Second)
				if refused {
					h.searched(time.Second)
				}
				h.do("mv . ../Archive/2026/Papers")
				h.dir = HomePath(annaID) + "/Archive/2026/Papers"
				h.w.drain()
				h.do(steps...)
				h.lookForLost()
				if refused {
					if got := markOf(h.dir + "/Budget.docx"); got != "" || !h.w.looks() {
						t.Fatalf("searched again already (%q), or no longer looked for", got)
					}
					h.d.shares.mu.Lock()
					h.d.shares.walks[annaID].at = time.Now().Add(-lostEvery)
					h.d.shares.mu.Unlock()
					h.now = h.now.Add(saveWithin + time.Second) // (what came in time counts when it is looked at later)
					h.lookForLost()
				}
				h.goesOn("two")
				if h.w.looks() {
					t.Fatal("it is looked for on")
				}
				h.do("new n.tmp three", "mv n.tmp Budget.docx")
				h.goesOn("three")
			})
		}
	}
	t.Run("on its own", func(t *testing.T) {
		h := watchDoc(t)
		h.watched("Work")
		h.do("mkdir ../Archive", "mv . ../Archive/Work")
		h.dir = HomePath(annaID) + "/Archive/Work"
		h.do(twoSaves["by delete and create"]...)
		h.hasNew("two")
	})
	t.Run("deleted with its folder", func(t *testing.T) {
		h := watchDoc(t)
		h.searched(61 * time.Second)
		h.do("rm .")
		h.lookForLost()
		h.lookForLost()
		if h.w.looks() || len(h.w.dirs) != 0 {
			t.Fatalf("still looked for: %v, %d folders", h.w.lost, len(h.w.dirs))
		}
		h.do("mkdir .", "new Budget.docx other")
		h.w.drain()
		h.ended()
	})
	t.Run("deleted on the pages", func(t *testing.T) {
		h := watchDoc(t)
		searchNow(h.d)
		postOK(t, h.anna, "delete", map[string]any{"paths": []string{"/home/Papers"}})
		h.lookForLost()
		h.lookForLost()
		if len(h.d.shares.walks) != 0 {
			t.Fatal("what Drive took itself was searched for")
		}
	})
}

// Drive starts again after a save whose old file went where nobody saw it, and before the search for that one.
func TestOldVersionIsFoundAfterARestart(t *testing.T) {
	h := watchDoc(t)
	h.do("mkdir ../Old", "mv Budget.docx ../Old/Budget.docx", "new Budget.docx two")
	h.w.drain()
	old := HomePath(annaID) + "/Old/Budget.docx"
	if markOf(old) != h.id || markOf(h.dir+"/Budget.docx") != h.id {
		t.Fatal("not two files with the mark")
	}
	h.d.shares = openShares(h.d.shares.path, discardLogger())
	w, err := newShareWatch(h.d.shares, h.d.currentConfig, discardLogger())
	if err != nil {
		t.Fatal(err)
	}
	defer w.file.Close()
	h.w = w
	w.sync()
	h.goesOn("two")
	if markOf(old) != "" {
		t.Fatal("the old one has the mark")
	}
	if share, _ := h.d.shares.get(h.id); share.Stale != nil || share.Twice {
		t.Fatalf("%+v", share)
	}
}

// A share that did end after its folder was renamed says so by its present name.
func TestShareReplacedInARenamedFolder(t *testing.T) {
	h := watchDoc(t)
	h.do("mv . ../Papers_2")
	h.dir += " 2"
	h.do("rm Budget.docx", "wait 2m", "new Budget.docx other")
	h.ended()
	mine, _ := sharesOf(t, h.anna)
	if got := mine["Budget.docx"]; got == nil || got["state"] != "not_found" || got["replaced"] != true || got["path"] != "/home/Papers 2/Budget.docx" {
		t.Fatalf("by me: %v", mine)
	}
}

// A folder moved to a place Drive doesn't watch, saved in there, and moved back before it was found.
func TestShareFollowsAFolderMovedAndBack(t *testing.T) {
	start := func(t *testing.T, saves string) *watchedDoc {
		h := watchDoc(t)
		h.do("mkdir ../Archive/2026")
		h.searched(time.Second)
		home := h.dir
		h.do("mv . ../Archive/2026/Papers")
		h.dir = HomePath(annaID) + "/Archive/2026/Papers"
		h.w.drain()
		h.do(twoSaves[saves]...)
		h.w.drain()
		h.do("mv . ../../../Papers")
		h.dir = home
		h.w.drain()
		return h
	}
	for saves := range twoSaves {
		t.Run(saves, func(t *testing.T) {
			h := start(t, saves)
			h.goesOn("two")
			h.lookForLost()
			if h.w.looks() {
				t.Fatal("it is looked for on")
			}
		})
		// What came there in time is judged once: a new file days later is the owner's alone, wherever its folder goes.
		t.Run(saves+", then deleted", func(t *testing.T) {
			h := start(t, saves)
			h.do("rm Budget.docx", "wait 48h", "new Budget.docx private")
			h.w.drain()
			h.do("mv . ../Papers_2")
			h.dir += " 2"
			h.w.drain()
			if got := markOf(h.dir + "/Budget.docx"); got != "" {
				t.Fatalf("the new file has the mark %q", got)
			}
			h.ended()
		})
	}
}

// Two saves in a folder that is still looked for, the second more than a minute after the first.
func TestShareSavedTwiceOutOfSight(t *testing.T) {
	for saves, steps := range twoSaves {
		t.Run(saves, func(t *testing.T) {
			h := watchDoc(t)
			h.do("mkdir ../Archive/2026")
			h.searched(61 * time.Second)
			h.do("mv . ../Archive/2026/Papers")
			h.dir = HomePath(annaID) + "/Archive/2026/Papers"
			h.w.drain()
			h.do(steps...)
			h.do("wait 61s")
			h.do("rm old.tmp")
			h.do(steps...)
			h.w.drain()
			h.lookForLost()
			h.goesOn("two")
		})
	}
	t.Run("deleted long before", func(t *testing.T) {
		h := watchDoc(t)
		h.do("mkdir ../Archive/2026")
		h.searched(61 * time.Second)
		h.do("mv . ../Archive/2026/Papers")
		h.dir = HomePath(annaID) + "/Archive/2026/Papers"
		h.w.drain()
		h.do(twoSaves["by delete and create"]...)
		h.do("wait 1s", "rm Budget.docx", "wait 61s", "new Budget.docx private")
		h.lookForLost()
		if got := markOf(h.dir + "/Budget.docx"); got != "" {
			t.Fatalf("the new file has the mark %q", got)
		}
	})
}
