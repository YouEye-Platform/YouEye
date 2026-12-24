package drive

import (
	"errors"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

type davDo func(method, target, body string, headers ...string) *httptest.ResponseRecorder

// step is one request of a program that saves: "PUT name content", "MOVE name name", "DELETE name", "MKCOL name".
func (do davDo) step(t *testing.T, dir, method, name, arg string, want ...int) {
	t.Helper()
	body, headers := arg, []string{}
	if method == "MOVE" {
		body, headers = "", []string{"Destination", to(dir + arg), "Overwrite", "T"}
	}
	rec := do(method, at(dir+name), body, headers...)
	if len(want) == 0 && rec.Code >= 300 || len(want) > 0 && !slices.Contains(want, rec.Code) {
		t.Fatalf("%s %s %s: %d %s", method, name, arg, rec.Code, rec.Body)
	}
}

// sharedDoc is a file of Anna's shared with everyone to edit, with a third person at home.
func sharedDoc(t *testing.T) (d *Drive, c *Config, sub *string, anna *browser, id, doc string, bob, third davDo) {
	t.Helper()
	d, c, sub = webDrive(t)
	c.People = append(c.People, Person{ID: "10000000-0000-4000-8000-000000000003", Username: "cleo", Name: "Cleo", UID: 20003, Home: true, Language: "de"})
	if err := os.MkdirAll(HomePath(c.People[2].ID), 0o755); err != nil {
		t.Fatal(err)
	}
	applyConfig(t, d, c)
	anna = signIn(t, d, sub, annaID)
	doc = HomePath(annaID) + "/Papers/Budget.docx"
	put(t, doc, "old")
	put(t, path.Dir(doc)+"/Secret.docx", "secret")
	for _, f := range []string{doc, path.Dir(doc)} {
		if err := os.Chown(f, 20001, 20001); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(doc, 0o640); err != nil {
		t.Fatal(err)
	}
	id = share(t, anna, "/home/Papers/Budget.docx", "edit", nil)
	return d, c, sub, anna, id, doc, davAs(t, d, bobID), davAs(t, d, c.People[2].ID)
}

const fromAnna = "/dav/Für mich freigegeben/Anna/"

func savesOf(t *testing.T) []string {
	t.Helper()
	found, _ := filepath.Glob(filepath.Join(HomePath(annaID), savesDir, "*", "*"))
	return found
}

func TestSaveSequences(t *testing.T) {
	for name, steps := range map[string][][3]string{
		"Word": {
			{"PUT", "~$dget.docx", "lock"}, {"PUT", "~WRD0001.tmp", "new"}, {"MOVE", "Budget.docx", "~WRL0002.tmp"},
			{"MOVE", "~WRD0001.tmp", "Budget.docx"}, {"DELETE", "~WRL0002.tmp", ""}, {"DELETE", "~$dget.docx", ""}},
		"LibreOffice": {
			{"PUT", ".~lock.Budget.docx#", "lock"}, {"PUT", "lu7f3a.tmp", "new"}, {"MOVE", "lu7f3a.tmp", "Budget.docx"}, {"DELETE", ".~lock.Budget.docx#", ""}},
		"TextEdit": {
			{"MKCOL", "Budget.docx.sb-1f2e", ""}, {"PUT", "Budget.docx.sb-1f2e/Budget.docx", "new"},
			{"MOVE", "Budget.docx.sb-1f2e/Budget.docx", "Budget.docx"}, {"DELETE", "Budget.docx.sb-1f2e", ""}},
		"a backup first": {
			{"MOVE", "Budget.docx", "Budget.docx~"}, {"PUT", "Budget.docx", "new"}, {"DELETE", "Budget.docx~", ""}},
		"in place": {{"PUT", "Budget.docx", "new"}},
		"away and back": {
			{"MOVE", "Budget.docx", "a.tmp"}, {"MOVE", "a.tmp", "b.tmp"}, {"MOVE", "b.tmp", "Budget.docx"}, {"PUT", "Budget.docx", "new"}},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, _, anna, id, doc, bob, third := sharedDoc(t)
			for _, s := range steps {
				bob.step(t, fromAnna, s[0], s[1], s[2])
				// What is under way is the person's alone, and the owner's folder has nothing new in it.
				if got := davList(t, third, strings.TrimSuffix(fromAnna, "/Anna/")); len(got) > 1 {
					t.Fatalf("after %v the third sees %v", s, got)
				} else if len(got) == 1 && !slices.Equal(davList(t, third, fromAnna), []string{"Budget.docx"}) {
					t.Fatalf("after %v the third sees %v", s, davList(t, third, fromAnna))
				}
				names := namesIn(t, anna, "/home/Papers")
				if slices.ContainsFunc(names, func(n string) bool { return n != "Budget.docx" && n != "Secret.docx" }) {
					t.Fatalf("after %v the owner's folder has %v", s, names)
				}
				if state(t, anna, "Budget.docx") != "served" {
					t.Fatalf("after %v the owner's share is %s", s, state(t, anna, "Budget.docx"))
				}
			}
			if read(t, doc) != "new" || markOf(doc) != id {
				t.Fatalf("the document is %q with the mark %q", read(t, doc), markOf(doc))
			}
			ownedBy(t, doc, 20001, 0o640)
			if left := savesOf(t); len(left) != 0 {
				t.Fatalf("left among the saves: %v", left)
			}
			if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget.docx"}) {
				t.Fatalf("the folder has %v", got)
			}
			if read(t, path.Dir(doc)+"/Secret.docx") != "secret" {
				t.Fatal("something beside it changed")
			}
		})
	}
}

func TestSavesAreOnesOwn(t *testing.T) {
	d, _, _, anna, id, doc, bob, third := sharedDoc(t)
	bob.step(t, fromAnna, "PUT", "draft.tmp", "draft")
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget.docx", "draft.tmp"}) {
		t.Fatalf("Bob sees %v", got)
	}
	third.step(t, fromAnna, "GET", "draft.tmp", "", 404)
	third.step(t, fromAnna, "MOVE", "draft.tmp", "Budget.docx", 404)
	third.step(t, fromAnna, "DELETE", "draft.tmp", "", 404)
	third.step(t, fromAnna, "PUT", "draft.tmp", "other")
	if rec := bob("GET", at(fromAnna+"draft.tmp"), ""); rec.Body.String() != "draft" {
		t.Fatalf("Bob's draft is %q", rec.Body)
	}
	// Nothing leads from there to what lies beside the shared file, or into Drive's own folder.
	for _, name := range []string{"Secret.docx", "../Secret.docx", ".youeye-drive/x", "Budget.docx/x"} {
		bob.step(t, fromAnna, "GET", name, "", 404)
	}
	bob.step(t, fromAnna, "MKCOL", "dir", "")
	bob.step(t, fromAnna, "MOVE", "dir", "Budget.docx", 403)
	bob.step(t, "", "MOVE", fromAnna+"draft.tmp", "/dav/Home/draft.tmp", 502)
	bob.step(t, "", "MOVE", "/dav/Home/x.tmp", fromAnna+"Budget.docx", 403, 404)
	if read(t, doc) != "old" || markOf(doc) != id {
		t.Fatalf("the document changed: %q", read(t, doc))
	}

	// A shared file that is away: its old one can't be deleted or written over before the new one is there.
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "dir/away.tmp")
	bob.step(t, fromAnna, "DELETE", "dir/away.tmp", "", 403)
	bob.step(t, fromAnna, "DELETE", "dir", "", 403)
	bob.step(t, fromAnna, "MOVE", "draft.tmp", "dir/away.tmp", 403)
	bob.step(t, fromAnna, "MKCOL", "Budget.docx", "", 403, 409)
	third.step(t, fromAnna, "PUT", "Budget.docx", "mine", 403)
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"dir", "draft.tmp"}) {
		t.Fatalf("while it is away Bob sees %v", got)
	}
	// Its folder among the saves may get another name.
	bob.step(t, fromAnna, "MOVE", "dir", "dir2")

	// A name nobody took over goes back after ten minutes, also when Drive was started again meanwhile.
	d.tidySaves(time.Now().Add(9 * time.Minute))
	if _, err := os.Lstat(doc); err == nil {
		t.Fatal("back too soon")
	}
	d.shares = openShares(filepath.Join(d.StateDir, "shares.json"), discardLogger())
	d.tidySaves(time.Now().Add(11 * time.Minute))
	if read(t, doc) != "old" || markOf(doc) != id || d.shares.of(annaID)[0].Away != nil {
		t.Fatalf("not back: %v", d.shares.of(annaID))
	}
	ownedBy(t, doc, 20001, 0o640)

	// Something the owner put there meanwhile stays.
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "away.tmp")
	put(t, doc, "the owner's new one")
	d.tidySaves(time.Now().Add(11 * time.Minute))
	if read(t, doc) != "the owner's new one" || read(t, path.Dir(doc)+"/Budget (2).docx") != "old" || state(t, anna, "Budget (2).docx") != "served" {
		t.Fatalf("beside the owner's new one: %v", d.shares.of(annaID))
	}

	// Saves nothing used for an hour go; the ones in use stay.
	d.tidySaves(time.Now().Add(59 * time.Minute))
	if len(savesOf(t)) != 3 {
		t.Fatalf("before an hour: %v", savesOf(t))
	}
	d.tidySaves(time.Now().Add(61 * time.Minute))
	if left, _ := filepath.Glob(filepath.Join(HomePath(annaID), savesDir, "*")); len(left) != 0 {
		t.Fatalf("after an hour: %v", left)
	}
	// The hourly look at uploads leaves the saves alone.
	bob.step(t, fromAnna, "PUT", "draft.tmp", "draft")
	d.purge(time.Now().Add(100 * time.Hour))
	if len(savesOf(t)) != 1 {
		t.Fatalf("the uploads' purge took the saves: %v", savesOf(t))
	}
}

func TestSaveEndsWithTheShare(t *testing.T) {
	d, c, _, anna, id, doc, bob, _ := sharedDoc(t)
	bob.step(t, fromAnna, "PUT", "draft.tmp", "draft")

	// View refuses every step.
	share(t, anna, "/home/Papers/Budget.docx", "view", nil)
	for _, s := range [][3]string{{"PUT", "new.tmp", "x"}, {"MKCOL", "new", ""}, {"PUT", "Budget.docx", "x"}, {"DELETE", "Budget.docx", ""},
		{"MOVE", "Budget.docx", "away.tmp"}, {"MOVE", "Budget.docx", "draft.tmp"}} {
		bob.step(t, fromAnna, s[0], s[1], s[2], 403)
	}
	bob.step(t, fromAnna, "MOVE", "draft.tmp", "Budget.docx", 403, 404)
	bob.step(t, fromAnna, "GET", "draft.tmp", "", 404)
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget.docx"}) || read(t, doc) != "old" {
		t.Fatalf("with View: %v, %q", got, read(t, doc))
	}

	// The level counts at the step itself too, not only when the request began.
	put(t, HomePath(annaID)+"/"+savesDir+"/"+bobID+"/late.tmp", "late")
	if err := d.shares.replace(d.currentConfig(), bobID, id, savesDir+"/"+bobID+"/late.tmp"); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("a late replace: %v", err)
	}
	if err := d.shares.putAway(d.currentConfig(), bobID, id, "away.tmp"); !errors.Is(err, os.ErrPermission) || read(t, doc) != "old" {
		t.Fatalf("a late rename away: %v", err)
	}

	// Whoever renamed it away and may no longer edit it gives it back: at the next look, at Stop sharing, or when they go.
	edit := func() { t.Helper(); share(t, anna, "/home/Papers/Budget.docx", "edit", nil) }
	edit()
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "away.tmp")
	if err := d.shares.change(func(all []Share) []Share { all[0].Everyone = "view"; return all }); err != nil {
		t.Fatal(err)
	}
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget.docx"}) || read(t, doc) != "old" {
		t.Fatalf("with View again: %v", got)
	}
	edit()
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "away.tmp")
	if code, out := anna.json("DELETE", "/api/shares/"+id, nil); code != 204 || read(t, doc) != "old" || markOf(doc) != "" {
		t.Fatalf("Stop sharing while it is away: %d %v", code, out)
	}
	c.Shared, c.Apps = nil, nil
	share(t, anna, "/home/Papers/Budget.docx", "", map[string]string{bobID: "edit"})
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "away.tmp")
	c.People = slices.DeleteFunc(slices.Clone(c.People), func(p Person) bool { return p.ID == bobID })
	applyConfig(t, d, c)
	if read(t, doc) != "old" || len(d.shares.of(annaID)) != 0 {
		t.Fatalf("someone gone while it was away: %v", d.shares.of(annaID))
	}
}

// A stop of Drive in the middle of a step loses nothing.
func TestSaveCutOff(t *testing.T) {
	d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	saves := filepath.Join(HomePath(annaID), savesDir, bobID)
	away := func(as string) {
		t.Helper()
		if _, err := d.shares.edit(id, func(s *Share) { s.Away = &ShareAway{By: bobID, As: as, At: time.Now()} }); err != nil {
			t.Fatal(err)
		}
	}
	well := func(what, content string) {
		t.Helper()
		d.tidySaves(time.Now().Add(11 * time.Minute))
		if s, _ := d.shares.get(id); read(t, doc) != content || markOf(doc) != id || s.Away != nil || state(t, anna, "Budget.docx") != "served" {
			t.Fatalf("%s: %q, %v", what, read(t, doc), s)
		}
	}
	away("a.tmp") // said, not done
	well("before the rename away", "old")

	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.tmp")
	if err := os.Rename(saves+"/a.tmp", saves+"/b.tmp"); err != nil { // done among the saves, not said
		t.Fatal(err)
	}
	well("a rename among the saves", "old")

	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.tmp")
	bob.step(t, fromAnna, "PUT", "n.tmp", "new")
	bob.step(t, fromAnna, "MOVE", "n.tmp", "Budget.docx")
	put(t, saves+"/a.tmp", "old")
	if err := unix.Setxattr(saves+"/a.tmp", shareMark, []byte(id), 0); err != nil {
		t.Fatal(err)
	}
	away("a.tmp") // the new one came, not said
	bob.step(t, fromAnna, "PUT", "n.tmp", "newer")
	bob.step(t, fromAnna, "MOVE", "n.tmp", "Budget.docx")
	well("after the new one came", "newer")
	if _, err := os.Lstat(path.Dir(doc) + "/Budget (2).docx"); err == nil {
		t.Fatal("two of them")
	}
	if mark := markOf(saves + "/a.tmp"); mark != wasMark+id {
		t.Fatalf("the old one has the mark %q", mark)
	}
}

func TestReplaceOnThePages(t *testing.T) {
	d, _, sub, anna, id, doc, _, _ := sharedDoc(t)
	bob := signIn(t, d, sub, bobID)
	file := "/with-me/" + id + "/Budget.docx"
	replace := func(path, content string) (int, map[string]any) {
		t.Helper()
		code, out := bob.json("POST", "/api/uploads", map[string]any{"path": path, "name": "My draft.docx", "size": len(content), "replace": true})
		if code != 201 {
			return code, out
		}
		id := out["id"].(string)
		if rec := bob.do("PUT", "/api/uploads/"+id, strings.NewReader(content), "Upload-Offset", "0"); rec.Code != 200 {
			t.Fatalf("a piece: %d %s", rec.Code, rec.Body)
		}
		code, out = bob.json("POST", "/api/uploads/"+id+"/finish", nil)
		if code == 200 {
			if again, out := bob.json("POST", "/api/uploads/"+id+"/finish", nil); again != 200 || out["path"] != file {
				t.Fatalf("asked again: %d %v", again, out)
			}
		}
		return code, out
	}
	if code, out := replace(file, "version 2"); code != 200 || out["path"] != file {
		t.Fatalf("a new version: %d %v", code, out)
	}
	if read(t, doc) != "version 2" || markOf(doc) != id {
		t.Fatalf("the document is %q with %q", read(t, doc), markOf(doc))
	}
	ownedBy(t, doc, 20001, 0o640)
	if parts, _ := filepath.Glob(HomePath(annaID) + "/.youeye-drive/uploads/*.part"); len(parts) != 0 {
		t.Fatalf("left: %v", parts)
	}
	for _, p := range []string{"/home", "/with-me/" + newID() + "/x"} {
		if code, _ := replace(p, "x"); code != 400 && code != 404 {
			t.Fatalf("a new version of %s: %d", p, code)
		}
	}
	share(t, anna, "/home/Papers/Budget.docx", "view", nil)
	if code, out := replace(file, "x"); code != 403 {
		t.Fatalf("with View: %d %v", code, out)
	}
}

// An upload is finished only in the share it was started in.
func TestUploadStaysInItsShare(t *testing.T) {
	d, _, sub, anna, file, doc, _, _ := sharedDoc(t)
	home := HomePath(annaID)
	put(t, home+"/Trip/a.txt", "a")
	put(t, home+"/Look/b.txt", "b")
	trip := share(t, anna, "/home/Trip", "", map[string]string{bobID: "edit"})
	other := share(t, anna, "/home/Look", "", map[string]string{bobID: "edit"})
	bob := signIn(t, d, sub, bobID)
	start := func(path, name string, replace bool) (root, entry string) {
		t.Helper()
		code, out := bob.json("POST", "/api/uploads", map[string]any{"path": path, "name": name, "size": 3, "replace": replace})
		if code != 201 {
			t.Fatal(code, out)
		}
		if rec := bob.do("PUT", "/api/uploads/"+out["id"].(string), strings.NewReader("bad"), "Upload-Offset", "0"); rec.Code != 200 {
			t.Fatal(rec.Code, rec.Body)
		}
		root, entry, _ = strings.Cut(out["id"].(string), ".")
		return root, entry
	}
	for _, name := range []string{"Planted.txt", "Secret.docx"} {
		_, entry := start("/with-me/"+trip+"/Trip", name, false)
		for _, share := range []string{file, other} {
			id := shareKey + share + "." + entry
			for _, call := range [][2]string{{"POST", id + "/finish"}, {"GET", id}, {"DELETE", id}} {
				if code, out := bob.json(call[0], "/api/uploads/"+call[1], nil); code != 404 {
					t.Fatalf("%s under another share: %d %v", call[0], code, out)
				}
			}
		}
		if code, out := bob.json("POST", "/api/uploads/"+shareKey+trip+"."+entry+"/finish", nil); code != 200 {
			t.Fatalf("in its own: %d %v", code, out)
		}
	}
	_, entry := start("/with-me/"+file+"/x", "x", true)
	if code, _ := bob.json("POST", "/api/uploads/"+shareKey+trip+"."+entry+"/finish", nil); code != 404 {
		t.Fatalf("a new version finished in a folder: %d", code)
	}
	if got := namesIn(t, anna, "/home/Papers"); !slices.Equal(got, []string{"Budget.docx", "Secret.docx"}) || read(t, doc) != "old" ||
		read(t, path.Dir(doc)+"/Secret.docx") != "secret" {
		t.Fatalf("the owner's folder: %v", got)
	}
}

// inTrash is what the owner's trash has, by where it was.
func inTrash(t *testing.T, anna *browser) []string {
	t.Helper()
	_, out := anna.json("GET", "/api/trash", nil)
	got := []string{}
	for _, i := range out["items"].([]any) {
		got = append(got, i.(map[string]any)["path"].(string))
	}
	return got
}

// A document whose record of being away could not be read again is never put away, and one whose record is lost all the
// same ends in the owner's trash.
func TestPutAwayIsNeverLost(t *testing.T) {
	d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	for _, as := range []string{"Budget\x01.docx", ".youeye-drive"} {
		bob.step(t, fromAnna, "MOVE", "Budget.docx", as, 403)
	}
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.tmp")
	bob.step(t, fromAnna, "MOVE", "a.tmp", "Budget\x01.docx", 403)
	d.shares = openShares(filepath.Join(d.StateDir, "shares.json"), discardLogger())
	if s, ok := d.shares.get(id); !ok || s.Away == nil || s.Away.As != "a.tmp" {
		t.Fatalf("after a restart: %v %v", ok, s)
	}
	bob.step(t, fromAnna, "MKCOL", "dir", "")
	bob.step(t, fromAnna, "MOVE", "a.tmp", "dir/a.tmp")
	put(t, d.StateDir+"/shares.json", "{")
	d.shares = openShares(d.StateDir+"/shares.json", discardLogger())
	d.tidySaves(time.Now().Add(2 * time.Hour))
	if got := inTrash(t, anna); !slices.Equal(got, []string{"/home/a.tmp"}) || len(savesOf(t)) != 0 {
		t.Fatalf("with the record lost: trash %v, saves %v", got, savesOf(t))
	}
	_, out := anna.json("GET", "/api/trash", nil)
	anna.json("POST", "/api/trash/restore", map[string]any{"ids": []string{out["items"].([]any)[0].(map[string]any)["id"].(string)}})
	if read(t, HomePath(annaID)+"/a.tmp") != "old" || markOf(HomePath(annaID)+"/a.tmp") != "" {
		t.Fatal("not restored as it was")
	}
	_ = doc
}

// A program that puts the old document aside and stops before the new one is written leaves the old one to the owner.
func TestBrokenSaveKeepsTheOldOne(t *testing.T) {
	d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	broken := func(as string) {
		t.Helper()
		put(t, doc, "old")
		bob.step(t, fromAnna, "MOVE", "Budget.docx", as)
		bob.step(t, fromAnna, "PUT", "Budget.docx", "")
	}
	where := "/home/Papers/Budget.docx"
	broken("a.bak")
	d.tidySaves(time.Now().Add(2 * time.Hour))
	if got := inTrash(t, anna); !slices.Equal(got, []string{where}) {
		t.Fatalf("after an hour: %v", got)
	}
	broken("b.bak")
	bob.step(t, fromAnna, "DELETE", "b.bak", "")
	broken("c.bak")
	bob.step(t, fromAnna, "PUT", "other.tmp", "x")
	bob.step(t, fromAnna, "MOVE", "other.tmp", "c.bak")
	broken("d.bak")
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "d.bak") // (the empty one put away over the old one)
	if got := inTrash(t, anna); !slices.Equal(got, []string{where, where, where, where}) {
		t.Fatalf("deleted or written over: %v", got)
	}
	// Brought back over the empty one, it is the document again.
	bob.step(t, fromAnna, "MOVE", "d.bak", "Budget.docx")
	broken("e.bak")
	bob.step(t, fromAnna, "MOVE", "e.bak", "Budget.docx")
	if read(t, doc) != "old" || markOf(doc) != id || state(t, anna, "Budget.docx") != "served" {
		t.Fatalf("back: %q %q", read(t, doc), markOf(doc))
	}
	// A save that went well leaves nothing in the trash.
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "f.bak")
	bob.step(t, fromAnna, "PUT", "Budget.docx", "new")
	bob.step(t, fromAnna, "DELETE", "f.bak", "")
	if got := inTrash(t, anna); len(got) != 4 {
		t.Fatalf("after a good save: %v", got)
	}
}

func trashedText(t *testing.T) []string {
	t.Helper()
	var got []string
	items, _ := filepath.Glob(filepath.Join(HomePath(annaID), trashDir, "*", "item"))
	for _, item := range items {
		got = append(got, read(t, item))
	}
	slices.Sort(got)
	return got
}

// bringBack restores everything in a person's trash.
func bringBack(t *testing.T, b *browser) {
	t.Helper()
	_, out := b.json("GET", "/api/trash", nil)
	for _, i := range out["items"].([]any) {
		if code, out := b.json("POST", "/api/trash/restore", map[string]any{"ids": []any{i.(map[string]any)["id"]}}); code != 200 {
			t.Fatal(code, out)
		}
	}
}

// search has one of the owner's other shares lost, so their Home is looked through.
func search(t *testing.T, d *Drive, anna *browser) {
	t.Helper()
	lost := HomePath(annaID) + "/lost-" + newID()[:8] + ".txt"
	put(t, lost, "z")
	share(t, anna, "/home/"+path.Base(lost), "edit", nil)
	if err := os.Remove(lost); err != nil {
		t.Fatal(err)
	}
	searchNow(d)
	if state(t, anna, path.Base(lost)) != "not_found" {
		t.Fatal("no search")
	}
}

// A copy that took the mark along is never what a save goes to, also when the owner's Home is searched, or the copy is
// shared, while the document is away.
func TestSaveMeetsACopy(t *testing.T) {
	for _, name := range []string{"Budget.docx", "Budget 2025.docx"} {
		d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
		backup := HomePath(annaID) + "/Backup/" + name
		put(t, backup, "the backup")
		if err := unix.Setxattr(backup, shareMark, []byte(id), 0); err != nil {
			t.Fatal(err)
		}
		bob.step(t, fromAnna, "PUT", "n.tmp", "new")
		bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.tmp")
		search(t, d, anna)
		if name != "Budget.docx" {
			if other := share(t, anna, "/home/Backup/"+name, "view", nil); other == id {
				t.Fatal("the copy got the share")
			}
		}
		bob.step(t, fromAnna, "MOVE", "n.tmp", "Budget.docx")
		bob.step(t, fromAnna, "DELETE", "a.tmp", "")
		if read(t, backup) != "the backup" || read(t, doc) != "new" || markOf(doc) != id {
			t.Fatalf("%s: the backup %q, the document %q", name, read(t, backup), read(t, doc))
		}
	}
}

// Programs that keep a backup end the one before while the document is away: a good save leaves nothing in the trash.
// What does go there never comes back as the shared document while there is another.
func TestOldOnesAreNotTheShare(t *testing.T) {
	d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.bak")
	bob.step(t, fromAnna, "PUT", "Budget.docx", "v2")
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.tmp")
	bob.step(t, fromAnna, "DELETE", "a.bak", "")
	bob.step(t, fromAnna, "PUT", "Budget.docx", "v3")
	bob.step(t, fromAnna, "DELETE", "a.tmp", "")
	if got := inTrash(t, anna); len(got) != 0 || read(t, doc) != "v3" {
		t.Fatalf("after a good save: %v, %q", got, read(t, doc))
	}
	// The owner's own computer renames the document before the old one goes.
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "b.bak")
	bob.step(t, fromAnna, "PUT", "Budget.docx", "v4")
	plan := path.Dir(doc) + "/Plan.docx"
	if err := os.Rename(doc, plan); err != nil {
		t.Fatal(err)
	}
	bob.step(t, fromAnna, "DELETE", "b.bak", "")
	bringBack(t, anna)
	search(t, d, anna)
	if state(t, anna, "Plan.docx") != "served" || read(t, doc) != "v3" || markOf(doc) == id || markOf(plan) != id {
		t.Fatalf("Plan.docx is %s, marks %q %q", state(t, anna, "Plan.docx"), markOf(doc), markOf(plan))
	}
}

// An old document that a program could not bring back stays one, and ends in the trash.
func TestUndoThatFails(t *testing.T) {
	d, _, _, _, id, doc, bob, _ := sharedDoc(t)
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.bak")
	bob.step(t, fromAnna, "PUT", "Budget.docx", "")
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "b.tmp")
	dir := path.Dir(doc)
	if err := os.Rename(dir, dir+".moved"); err != nil {
		t.Fatal(err)
	}
	put(t, dir, "a file in the folder's place")
	if rec := bob("MOVE", at(fromAnna+"a.bak"), "", "Destination", to(fromAnna+"Budget.docx"), "Overwrite", "T"); rec.Code < 400 {
		t.Fatal(rec.Code)
	}
	saved := path.Join(HomePath(annaID), savesDir, bobID, "a.bak")
	if markOf(saved) != wasMark+id {
		t.Fatalf("its mark is %q", markOf(saved))
	}
	d.tidySaves(time.Now().Add(2 * time.Hour))
	if got := trashedText(t); !slices.Contains(got, "old") {
		t.Fatalf("the trash has %q", got)
	}
}

// Emptied in place, an old document goes to the trash first, unless the new one has something in it.
func TestOldOneWrittenOver(t *testing.T) {
	_, _, _, anna, _, doc, bob, _ := sharedDoc(t)
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.bak")
	bob.step(t, fromAnna, "PUT", "Budget.docx", "")
	bob.step(t, fromAnna, "PUT", "a.bak", "something else")
	bob.step(t, fromAnna, "PUT", "a.bak", "once more")
	if got := trashedText(t); !slices.Equal(got, []string{"old", "something else"}) {
		t.Fatalf("the trash has %q", got)
	}
	if got := inTrash(t, anna); got[0] != "/home/Papers/Budget.docx" {
		t.Fatalf("as %v", got)
	}
	bob.step(t, fromAnna, "PUT", "Budget.docx", "new")
	bob.step(t, fromAnna, "PUT", "a.bak", "x")
	if got := trashedText(t); len(got) != 2 || read(t, doc) != "new" {
		t.Fatalf("after a good save: %q", got)
	}
}

// Drive stopped before it said that the new one came: the old one is still told from it, and so is a new one that has
// two names.
func TestNewOneCutOff(t *testing.T) {
	d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	saves := filepath.Join(HomePath(annaID), savesDir, bobID)
	stopped := func(as string) *ShareAway {
		t.Helper()
		put(t, doc, "old")
		bob.step(t, fromAnna, "MOVE", "Budget.docx", as)
		s, _ := d.shares.get(id)
		return s.Away
	}
	mark := func(file string) {
		t.Helper()
		if err := unix.Setxattr(file, shareMark, []byte(id), 0); err != nil {
			t.Fatal(err)
		}
	}
	away := stopped("a.bak")
	bob.step(t, fromAnna, "PUT", "Budget.docx", "")
	mark(filepath.Join(saves, "a.bak"))
	if _, err := d.shares.edit(id, func(now *Share) { now.Away = away }); err != nil {
		t.Fatal(err)
	}
	bob.step(t, fromAnna, "PUT", "a.bak", "x")
	if got := trashedText(t); !slices.Equal(got, []string{"old"}) {
		t.Fatalf("the trash has %q", got)
	}
	bob.step(t, fromAnna, "PUT", "Budget.docx", "new")
	bob.step(t, fromAnna, "PUT", "n.tmp", "newer")
	bob.step(t, fromAnna, "MOVE", "n.tmp", "Budget.docx")
	if err := os.Link(doc, filepath.Join(saves, "n.tmp")); err != nil {
		t.Fatal(err)
	}
	d.tidySaves(time.Now().Add(2 * time.Hour))
	if read(t, doc) != "newer" || markOf(doc) != id || state(t, anna, "Budget.docx") != "served" || len(savesOf(t)) != 0 {
		t.Fatalf("%q, mark %q, saves %v", read(t, doc), markOf(doc), savesOf(t))
	}
	// Away and written in place, it is the document itself: nothing is kept of it.
	stopped("c.tmp")
	bob.step(t, fromAnna, "PUT", "c.tmp", "in place")
	bob.step(t, fromAnna, "MOVE", "c.tmp", "Budget.docx")
	if got := trashedText(t); !slices.Equal(got, []string{"old", "x"}) || read(t, doc) != "in place" { // (a.bak went after its hour)
		t.Fatalf("the trash has %q", got)
	}
}

// A file that is away never takes another shared one's place: its owner is to have it back.
func TestAwayIsNotAnothersNew(t *testing.T) {
	d, _, _, anna, _, doc, bob, _ := sharedDoc(t)
	two := path.Dir(doc) + "/Two.docx"
	put(t, two, "two")
	share(t, anna, "/home/Papers/Two.docx", "edit", nil)
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.tmp")
	bob.step(t, fromAnna, "MOVE", "a.tmp", "Two.docx", 403)
	d.tidySaves(time.Now().Add(11 * time.Minute))
	if read(t, doc) != "old" || read(t, two) != "two" || state(t, anna, "Budget.docx") != "served" || state(t, anna, "Two.docx") != "served" {
		t.Fatalf("%q %q", read(t, doc), read(t, two))
	}
}

// A file goes to a free name in one step, so a stop of Drive never leaves it under two.
func TestRenameIsOneStep(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"a/one", "a/two", "a/folder/x"} {
		put(t, filepath.Join(dir, f), f)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := os.Mkdir(filepath.Join(dir, "b"), 0o755); err != nil {
		t.Fatal(err)
	}
	watch, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		t.Skip(err)
	}
	defer unix.Close(watch)
	for _, d := range []string{"a", "b"} {
		if _, err := unix.InotifyAddWatch(watch, filepath.Join(dir, d), unix.IN_CREATE|unix.IN_DELETE); err != nil {
			t.Fatal(err)
		}
	}
	r := davRoot{root: root}
	for _, m := range [][2]string{{"a/one", "b/one"}, {"a/folder", "b/folder"}} {
		if err := renameNoReplace(r, m[0], m[1]); err != nil {
			t.Fatal(m, err)
		}
	}
	if n, err := unix.Read(watch, make([]byte, 4096)); n > 0 {
		t.Fatal("something was made or deleted on the way")
	} else if !errors.Is(err, unix.EAGAIN) {
		t.Fatal(err)
	}
	if err := renameNoReplace(r, "a/two", "b/one"); !errors.Is(err, errExists) || read(t, filepath.Join(dir, "b/one")) != "a/one" {
		t.Fatal(err)
	}
}

// What was the shared document goes to its owner's trash when the one who saved may not see it any more.
func TestOldOnesEndWithTheShare(t *testing.T) {
	d, _, _, anna, id, doc, bob, third := sharedDoc(t)
	put(t, path.Dir(doc)+"/Two.docx", "two")
	share(t, anna, "/home/Papers/Two.docx", "edit", nil)
	save := func(who davDo, was, now string) {
		t.Helper()
		who.step(t, fromAnna, "MOVE", "Budget.docx", "a.bak")
		who.step(t, fromAnna, "PUT", "Budget.docx", now)
		who.step(t, fromAnna, "GET", "a.bak", was, 200)
	}
	save(bob, "old", "one")
	save(third, "one", "two")
	bob.step(t, fromAnna, "PUT", "own.txt", "Bob's")
	share(t, anna, "/home/Papers/Budget.docx", "", map[string]string{bobID: "edit"})
	third.step(t, fromAnna, "GET", "a.bak", "", 404)
	bob.step(t, fromAnna, "GET", "a.bak", "old", 200)
	if code, out := anna.json("DELETE", "/api/shares/"+id, nil); code != 204 {
		t.Fatal(code, out)
	}
	bob.step(t, fromAnna, "GET", "a.bak", "", 404)
	bob.step(t, fromAnna, "GET", "own.txt", "Bob's", 200)
	got := trashedText(t)
	slices.Sort(got)
	if !slices.Equal(got, []string{"old", "one"}) || read(t, doc) != "two" {
		t.Fatalf("the trash has %q, the document %q", got, read(t, doc))
	}
	if n := len(d.shares.of(annaID)); n != 1 {
		t.Fatal(n)
	}
}

// A search that looks while someone saves waits for them, and the other way round.
func TestSearchAndSaveInTurn(t *testing.T) {
	d, _, _, _, id, doc, bob, _ := sharedDoc(t)
	unlock := d.shares.lock(annaID)
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.shares.follow(annaID, time.Now(), map[string][]string{id: {"Backup/Budget.docx"}})
	}()
	select {
	case <-done:
		t.Fatal("the search did not wait")
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	<-done
	bob.step(t, fromAnna, "PUT", "Budget.docx", "new")
	if read(t, doc) != "new" {
		t.Fatal(read(t, doc))
	}
}

// Drive stopped between the two halves of giving a file back: it has both names, and keeps its mark.
func TestGiveBackCutOff(t *testing.T) {
	d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	bob.step(t, fromAnna, "MOVE", "Budget.docx", "a.tmp")
	if err := os.Link(filepath.Join(HomePath(annaID), savesDir, bobID, "a.tmp"), doc); err != nil {
		t.Fatal(err)
	}
	d.tidySaves(time.Now().Add(11 * time.Minute))
	if markOf(doc) != id || state(t, anna, "Budget.docx") != "served" || len(savesOf(t)) != 0 {
		t.Fatalf("mark %q, saves %v", markOf(doc), savesOf(t))
	}
}

// What takes a shared file's place while a request is under way is not read in its name.
func TestSoleIsReadAsItself(t *testing.T) {
	d, c, _, _, id, doc, _, _ := sharedDoc(t)
	bob, _ := c.Person(bobID)
	f := openDavFS(c, bob).withShares(d.shares)
	defer f.Close()
	name := "/with-me/" + id + "/Budget.docx"
	from, err := resolve(f, name)
	if err != nil {
		t.Fatal(err)
	}
	put(t, doc+".n", "private")
	if err := os.Rename(doc+".n", doc); err != nil {
		t.Fatal(err)
	}
	dest, err := resolve(f, "/home")
	if err != nil {
		t.Fatal(err)
	}
	if to, err := transferOne(f, name, dest, false); err == nil {
		t.Fatalf("copied to %s: %q", to, read(t, HomePath(bobID)+"/Budget.docx"))
	}
	if file, err := openPreview(from); err == nil {
		file.Close()
		t.Fatal("a preview of another file")
	}
	dav := strings.TrimPrefix(fromAnna, "/dav") + "Budget.docx"
	if _, err := f.Stat(t.Context(), dav); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stat: %v", err)
	}
	if file, err := f.OpenFile(t.Context(), dav, os.O_RDONLY, 0); err == nil {
		file.Close()
		t.Fatal("opened over WebDAV")
	}
}
