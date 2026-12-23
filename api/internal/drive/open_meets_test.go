package drive

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Files open in apps where sharing, view-only folders, the search index and older versions meet them.

func saveIn(t *testing.T, d *Drive, o Opened, text string, want int) {
	t.Helper()
	rec := wopiClient{t: t, d: d, from: officeAddr}.call("POST", wopiSrc(t, o).String()+"/contents", o.Token, text, "X-WOPI-Override", "PUT")
	if rec.Code != want {
		t.Fatalf("save %q: %d, not %d", text, rec.Code, want)
	}
}

func infoOf(t *testing.T, d *Drive, o Opened) map[string]any {
	t.Helper()
	rec := wopiClient{t: t, d: d, from: officeAddr}.call("GET", wopiSrc(t, o).String(), o.Token, "")
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); rec.Code != 200 || err != nil {
		t.Fatalf("CheckFileInfo: %d %s", rec.Code, rec.Body)
	}
	return out
}

// noMarksInTrash: what a save replaced is no part of the share any more.
func noMarksInTrash(t *testing.T, home string) {
	t.Helper()
	if err := filepath.WalkDir(filepath.Join(home, internalDir), func(file string, _ os.DirEntry, err error) error {
		if err == nil && markOf(file) != "" {
			t.Errorf("%s is still marked as shared", file)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestOpenASharedFile(t *testing.T) {
	for name, tc := range map[string]struct{ shared, path string }{
		"by itself":   {"/home/Papers/Budget.docx", ""},
		"in a folder": {"/home/Papers", "/Budget.docx"},
	} {
		t.Run(name, func(t *testing.T) {
			d, _, sub, _ := openDrive(t)
			anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
			home := HomePath(annaID)
			doc := filepath.Join(home, "Papers", "Budget.docx")
			put(t, doc, "1")
			put(t, filepath.Join(home, "Papers", "Secret.docx"), "secret")
			id := share(t, anna, tc.shared, "none", map[string]string{bobID: "edit"})
			at := "/with-me/" + id + "/" + filepath.Base(tc.shared) + tc.path

			hers, his := openIn(t, anna, "/home/Papers/Budget.docx", "office"), openIn(t, bob, at, "office")
			if !his.Write || his.Name != "Budget.docx" || wopiSrc(t, his).String() != wopiSrc(t, hers).String() {
				t.Fatalf("Bob's document is not Anna's: %+v", his)
			}
			if got := infoOf(t, d, his); got["OwnerId"] != annaID || got["UserCanWrite"] != true || got["UserId"] != bobID {
				t.Fatalf("what the app is told: %v", got)
			}
			saveIn(t, d, his, "22", 200)
			saveIn(t, d, hers, "333", 200)
			saveIn(t, d, his, "4444", 200)
			if got := readFile(t, doc); got != "4444" {
				t.Fatalf("saved %q", got)
			}
			info, err := os.Lstat(doc)
			if err != nil {
				t.Fatal(err)
			}
			if u, g := owner(info); u != 20001 || g != 20001 {
				t.Fatalf("the saved file is %d:%d", u, g)
			}
			if got := earlierVersions(t, anna); len(got) != 1 || got[0] != 1 {
				t.Fatalf("kept %v: only the version from before they began", got)
			}
			if by := readNote(t, home).By; by != bobID && tc.path != "" {
				t.Fatalf("the earlier version is %q's", by)
			}
			noMarksInTrash(t, home)
			if _, with := sharesOf(t, bob); len(with) != 1 {
				t.Fatalf("the share after the saves: %v", with)
			}
			if rec := bob.do("GET", "/api/download?path="+url.QueryEscape(at), nil); rec.Code != 200 || rec.Body.String() != "4444" {
				t.Fatalf("Bob reads %d %s", rec.Code, rec.Body)
			}

			// To look at only: from now on, and for one opened then.
			share(t, anna, tc.shared, "none", map[string]string{bobID: "view"})
			saveIn(t, d, his, "55555", 401)
			if o := openIn(t, bob, at, "office"); o.Write {
				t.Fatal("what Bob may only look at opens to be changed")
			} else if got := infoOf(t, d, o); got["UserCanWrite"] != false {
				t.Fatalf("what the app is told: %v", got)
			}
			// No longer shared, or renamed by its owner: closed.
			share(t, anna, tc.shared, "none", map[string]string{bobID: "edit"})
			his = openIn(t, bob, at, "office")
			postOK(t, anna, "rename", map[string]string{"path": "/home/Papers/Budget.docx", "name": "Plan.docx"})
			put(t, doc, "another")
			saveIn(t, d, his, "lost", 401)
			if got := readFile(t, doc); got != "another" {
				t.Fatalf("the other file is now %q", got)
			}
			at = "/with-me/" + id + "/" + filepath.Base(tc.shared) + "/Plan.docx"
			if tc.path == "" {
				at = "/with-me/" + id + "/Plan.docx"
			}
			his = openIn(t, bob, at, "office")
			if rec := anna.do("DELETE", "/api/shares/"+id, nil); rec.Code >= 300 {
				t.Fatalf("stop sharing: %d", rec.Code)
			}
			saveIn(t, d, his, "after", 404)
			if got := readFile(t, filepath.Join(home, "Papers", "Plan.docx")); got != "4444" {
				t.Fatalf("saved after the share ended: %q", got)
			}
		})
	}
}

func TestOpenInTheLibrary(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	withLibrary(c)
	_ = os.MkdirAll(SharedPath("personal"), 0o777)
	apply(t, d, c)
	bob := signIn(t, d, sub, bobID)
	doc := filepath.Join(SharedPath("media"), "down", "usenet", "a.docx")
	put(t, doc, "1")
	walkAll(d)
	const page = "/downloads/Usenet de/a.docx"
	o := openIn(t, bob, page, "office")
	saveIn(t, d, o, "22", 200)
	if got := readFile(t, doc); got != "22" {
		t.Fatalf("saved %q", got)
	}
	// Drive's own folder is at the space's top, never in the folder apps read.
	if _, err := os.Stat(filepath.Join(SharedPath("media"), "down", "usenet", internalDir)); err == nil {
		t.Fatal("Drive's folder is in the Library folder")
	}
	if note := readNote(t, SharedPath("media")); note.Path != "down/usenet/a.docx" || note.By != bobID || !note.Replaced {
		t.Fatalf("the note: %+v", note)
	}
	if got := earlierVersions(t, bob); len(got) != 1 {
		t.Fatalf("earlier versions in Bob's trash: %v", got)
	}
	for _, e := range found(t, bob, "search?q=a.docx").Entries {
		if e.Path == page && e.Size != 2 {
			t.Fatalf("search still has the old one: %+v", e)
		}
	}
	c.Household[2].Level = "view"
	apply(t, d, c)
	saveIn(t, d, o, "333", 401)
	if o := openIn(t, bob, page, "office"); o.Write || readFile(t, doc) != "22" {
		t.Fatal("a folder to look at only can be changed")
	}
}

// A saved file is new in Recent and keeps its star.
func TestSavedFileIsRecent(t *testing.T) {
	d, _, sub, _ := openDrive(t)
	anna := signIn(t, d, sub, annaID)
	put(t, filepath.Join(HomePath(annaID), "a.docx"), "1")
	put(t, filepath.Join(HomePath(annaID), "b.txt"), "b")
	postOK(t, anna, "stars", map[string]any{"path": "/home/a.docx", "starred": true})
	old := time.Now().Add(-24 * time.Hour)
	_ = os.Chtimes(filepath.Join(HomePath(annaID), "a.docx"), old, old)
	walkAll(d)
	paths(t, anna, "recent", "/home/b.txt", "/home/a.docx")
	saveIn(t, d, openIn(t, anna, "/home/a.docx", "office"), "22", 200)
	paths(t, anna, "recent", "/home/a.docx", "/home/b.txt")
	paths(t, anna, "stars", "/home/a.docx")
}

// A version brought back while an app has the file open: the app keeps the file, and its next save loses neither.
func TestRestoreUnderAnOpenFile(t *testing.T) {
	d, c, sub, _ := versionsDrive(t)
	c.Handlers = []Handler{{App: "diagrams", Name: "Diagrams", Origin: diagramOrigin, People: []string{annaID},
		Files: []FileHandler{{Types: []string{"txt"}, URL: "/edit?from=${open.read}&to=${open.save}", Write: true}}}}
	apply(t, d, c)
	anna := signIn(t, d, sub, annaID)
	file := filepath.Join(HomePath(annaID), "a.txt")
	walkAll(d)
	link := linkOf(t, openIn(t, anna, "/home/a.txt", "diagrams"), "from")
	put := func(text string) {
		t.Helper()
		if rec := anna.do("PUT", link, whileSending(text, func() {}), fromDiagrams...); rec.Code != 204 {
			t.Fatalf("save %q: %d %s", text, rec.Code, rec.Body)
		}
	}
	put("four")
	postOK(t, anna, "versions/restore", map[string]string{"path": "/home/a.txt", "at": "drive-20261221-0900"})
	if got := readFile(t, file); got != "two" {
		t.Fatalf("brought back %q", got)
	}
	if e := found(t, anna, "search?q=a.txt").Entries; len(e) != 1 || e[0].Size != 3 {
		t.Fatalf("search after it: %+v", e)
	}
	put("fives")
	if got := readFile(t, file); got != "fives" || len(d.opens.moving) != 0 {
		t.Fatalf("saved %q, held %v", got, d.opens.moving)
	}
	kept := map[string]bool{}
	for _, text := range trashedText(t) {
		kept[text] = true
	}
	if !kept["three"] || !kept["four"] || !kept["two"] {
		t.Fatalf("in the trash: %v", kept)
	}
}

// Someone who may no longer change a file holds nobody up: they can't lock it, and the lock their document had ends with
// their right to change it, so the owner's save from another app lands. The lock of someone who still may stays.
func TestLockEndsWithTheShare(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	c.Handlers[1].Files[0].Types = append(c.Handlers[1].Files[0].Types, "docx")
	apply(t, d, c)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	doc := filepath.Join(HomePath(annaID), "Papers", "Budget.docx")
	app := wopiClient{t: t, d: d, from: officeAddr}
	ask := func(o Opened, override, lock string) int {
		t.Helper()
		return app.call("POST", wopiSrc(t, o).String(), o.Token, "", "X-WOPI-Override", override, "X-WOPI-Lock", lock).Code
	}
	for name, tc := range map[string]struct{ shared, path string }{
		"by itself":   {"/home/Papers/Budget.docx", ""},
		"in a folder": {"/home/Papers", "/Budget.docx"},
	} {
		t.Run(name, func(t *testing.T) {
			put(t, doc, "1")
			to := func(level string) string { return share(t, anna, tc.shared, "none", map[string]string{bobID: level}) }
			id := to("edit")
			at := "/with-me/" + id + "/" + filepath.Base(tc.shared) + tc.path
			link := linkOf(t, openIn(t, anna, "/home/Papers/Budget.docx", "diagrams"), "to")
			save := func(text string, want int) {
				t.Helper()
				if rec := anna.do("PUT", link, strings.NewReader(text), fromDiagrams...); rec.Code != want {
					t.Fatalf("Anna's save %q: %d %s, not %d", text, rec.Code, rec.Body, want)
				}
			}

			// Locked by Bob while he may edit: Anna waits. Then he may only look.
			his := openIn(t, bob, at, "office")
			if code := ask(his, "LOCK", "one"); code != 200 {
				t.Fatalf("Bob's lock: %d", code)
			}
			save("too early", 409)
			to("view")
			save("22", 204)
			for _, override := range []string{"LOCK", "REFRESH_LOCK", "UNLOCK"} {
				if code := ask(his, override, "one"); code != 401 {
					t.Fatalf("%s by one who may only look: %d", override, code)
				}
			}
			if rec := app.call("POST", wopiSrc(t, his).String(), his.Token, "", "X-WOPI-Override", "GET_LOCK"); rec.Code != 200 || rec.Header().Get("X-WOPI-Lock") != "" {
				t.Fatalf("the lock after it: %d %q", rec.Code, rec.Header().Get("X-WOPI-Lock"))
			}
			save("333", 204)

			// Locked again, then not shared any more.
			to("edit")
			his = openIn(t, bob, at, "office")
			if code := ask(his, "LOCK", "two"); code != 200 {
				t.Fatalf("Bob's second lock: %d", code)
			}
			save("too early", 409)
			// (Anna has it open in the same app: the lock is the document's they edit together, and stays.)
			hers := openIn(t, anna, "/home/Papers/Budget.docx", "office")
			if rec := anna.do("DELETE", "/api/shares/"+id, nil); rec.Code >= 300 {
				t.Fatalf("stop sharing: %d", rec.Code)
			}
			save("too early", 409)
			if code := ask(hers, "UNLOCK", "two"); code != 200 {
				t.Fatalf("Anna's unlock: %d", code)
			}
			save("4444", 204)

			// The same without her: the lock ends with the share, and she may lock it herself.
			id = to("edit")
			at = "/with-me/" + id + "/" + filepath.Base(tc.shared) + tc.path
			age(d, hers.Token, func(s *openSession) { s.Ended = time.Now().Add(-openIdle) })
			his = openIn(t, bob, at, "office")
			if code := ask(his, "LOCK", "three"); code != 200 {
				t.Fatalf("Bob's third lock: %d", code)
			}
			if rec := anna.do("DELETE", "/api/shares/"+id, nil); rec.Code >= 300 {
				t.Fatalf("stop sharing: %d", rec.Code)
			}
			save("55555", 204)
			if got := readFile(t, doc); got != "55555" {
				t.Fatalf("saved %q", got)
			}
			hers = openIn(t, anna, "/home/Papers/Budget.docx", "office")
			if code := ask(hers, "LOCK", "hers"); code != 200 {
				t.Fatalf("Anna's lock after it: %d", code)
			}
			if code := ask(hers, "UNLOCK", "hers"); code != 200 {
				t.Fatalf("Anna's unlock after it: %d", code)
			}
			age(d, hers.Token, func(s *openSession) { s.Ended = time.Now().Add(-openIdle) })
		})
	}
}
