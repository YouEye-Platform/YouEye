package drive

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// davList is what a PROPFIND lists in a folder, by name (its own entry left out).
func davList(t *testing.T, dav func(method, target, body string, headers ...string) *httptest.ResponseRecorder, dir string) []string {
	t.Helper()
	target := (&url.URL{Path: dir}).EscapedPath()
	rec := dav("PROPFIND", target, "", "Depth", "1")
	if rec.Code != 207 {
		t.Fatalf("PROPFIND %s: %d %s", dir, rec.Code, rec.Body)
	}
	var answer struct {
		Responses []struct {
			Href string `xml:"href"`
		} `xml:"response"`
	}
	if err := xml.Unmarshal(rec.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, r := range answer.Responses {
		at, err := url.PathUnescape(r.Href)
		if err != nil {
			t.Fatal(err)
		}
		if at = path.Clean(at); at != path.Clean(dir) {
			names = append(names, path.Base(at))
		}
	}
	slices.Sort(names)
	return names
}

func to(target string) string { return "http://example.com" + (&url.URL{Path: target}).EscapedPath() }

func at(target string) string { return (&url.URL{Path: target}).EscapedPath() }

func errorOf(out map[string]any) string { s, _ := out["error"].(string); return s }

func ownedBy(t *testing.T, file string, uid int, mode os.FileMode) {
	t.Helper()
	info, err := os.Lstat(file)
	if err != nil {
		t.Fatal(err)
	}
	if u, g := owner(info); u != uid || g != uid || info.Mode().Perm() != mode {
		t.Fatalf("%s is %d:%d %v, want %d %v", file, u, g, info.Mode().Perm(), uid, mode)
	}
}

func read(t *testing.T, file string) string {
	t.Helper()
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// upload sends a whole file as the pages do; it answers the code and body of the step that ended it.
func upload(t *testing.T, b *browser, dir, name, content string) (int, map[string]any) {
	t.Helper()
	code, out := b.json("POST", "/api/uploads", map[string]any{"path": dir, "name": name, "size": len(content)})
	if code != 201 {
		return code, out
	}
	id := out["id"].(string)
	if rec := b.do("PUT", "/api/uploads/"+id, strings.NewReader(content), "Upload-Offset", "0"); rec.Code != 200 {
		return rec.Code, map[string]any{"error": rec.Body.String()}
	}
	return b.json("POST", "/api/uploads/"+id+"/finish", nil)
}

func TestSharedFolderOnThePages(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	put(t, home+"/Trip/a.txt", "a")
	put(t, home+"/Trip/in/b.txt", "b")
	put(t, home+"/private.txt", "private")
	for name, target := range map[string]string{"up": "../private.txt", "all": "..", "far": home + "/private.txt"} {
		if err := os.Symlink(target, home+"/Trip/"+name); err != nil {
			t.Fatal(err)
		}
	}
	id := share(t, anna, "/home/Trip", "", map[string]string{bobID: "view"})
	trip := "/with-me/" + id + "/Trip"

	if got := places(t, bob)["with-me"]; got["items"] != 1.0 || got["name"] != "Für mich freigegeben" {
		t.Fatalf("Bob's place: %v", got)
	}
	if got := places(t, anna)["with-me"]; got["items"] != 0.0 {
		t.Fatalf("Anna's place: %v", got)
	}
	if got := namesIn(t, bob, trip); !slices.Equal(got, []string{"in", "a.txt"}) {
		t.Fatalf("in Trip: %v", got)
	}
	if rec := bob.do("GET", "/api/download?path="+trip+"/in/b.txt", nil); rec.Code != 200 || rec.Body.String() != "b" {
		t.Fatalf("a file in it: %d %s", rec.Code, rec.Body)
	}
	if rec := bob.do("GET", "/api/download?path="+trip, nil); rec.Code != 200 || !strings.Contains(rec.Header().Get("Content-Disposition"), "Trip.zip") ||
		bytes.Contains(rec.Body.Bytes(), []byte("private")) {
		t.Fatalf("the whole of it: %d %v", rec.Code, rec.Header())
	}
	// Nothing leads out of it, and what only leads to it is not a folder of its own.
	for _, p := range []string{trip + "/up", trip + "/all/private.txt", trip + "/far"} {
		if rec := bob.do("GET", "/api/download?path="+p, nil); rec.Code == 200 {
			t.Fatalf("%s leads to %s", p, rec.Body)
		}
	}
	for _, p := range []string{"/with-me", "/with-me/" + id, "/with-me/" + newID() + "/Trip", trip + "/../../../home"} {
		if code, out := bob.json("GET", "/api/files?path="+p, nil); code == 200 {
			t.Fatalf("%s lists %v", p, out)
		}
	}

	// View: every change is refused, and nothing changes.
	for name, do := range map[string]func() (int, map[string]any){
		"folder": func() (int, map[string]any) {
			return bob.json("POST", "/api/folders", map[string]string{"path": trip + "/new"})
		},
		"rename": func() (int, map[string]any) {
			return bob.json("POST", "/api/rename", map[string]string{"path": trip + "/a.txt", "name": "z.txt"})
		},
		"rename of itself": func() (int, map[string]any) {
			return bob.json("POST", "/api/rename", map[string]string{"path": trip, "name": "z"})
		},
		"upload": func() (int, map[string]any) { return upload(t, bob, trip, "c.txt", "c") },
		"copy into": func() (int, map[string]any) {
			return bob.json("POST", "/api/copy", map[string]any{"paths": []string{"/home/x"}, "to": trip})
		},
	} {
		if code, out := do(); code != 403 || errorOf(out) != "forbidden" {
			t.Errorf("%s with View: %d %v", name, code, out)
		}
	}
	for name, body := range map[string]map[string]any{
		"delete": {"paths": []string{trip + "/a.txt", trip}}, "move": {"paths": []string{trip + "/a.txt", trip}, "to": "/home"}} {
		if code, out := bob.json("POST", "/api/"+name, body); code != 200 || !slices.Equal(results(out), []string{"forbidden", "forbidden"}) {
			t.Errorf("%s with View: %d %v", name, code, out)
		}
	}
	// A copy to one's own Home is theirs: the whole folder too.
	if _, out := bob.json("POST", "/api/copy", map[string]any{"paths": []string{trip + "/a.txt", trip}, "to": "/home"}); !slices.Equal(results(out), []string{"", ""}) {
		t.Fatalf("copies: %v", out)
	}
	ownedBy(t, HomePath(bobID)+"/a.txt", 20002, 0o600)
	ownedBy(t, HomePath(bobID)+"/Trip/in", 20002, 0o700)
	if markOf(HomePath(bobID)+"/Trip") != "" {
		t.Fatal("a copy carries the mark")
	}

	// Can edit, from the next request: what is made is the owner's.
	share(t, anna, "/home/Trip", "edit", nil)
	if code, out := bob.json("POST", "/api/folders", map[string]string{"path": trip + "/new"}); code != 201 {
		t.Fatalf("a folder: %d %v", code, out)
	}
	if code, out := upload(t, bob, trip+"/new", "c.txt", "c"); code != 200 || out["path"] != trip+"/new/c.txt" {
		t.Fatalf("an upload: %d %v", code, out)
	}
	ownedBy(t, home+"/Trip/new", 20001, 0o700)
	ownedBy(t, home+"/Trip/new/c.txt", 20001, 0o600)
	if code, out := bob.json("POST", "/api/rename", map[string]string{"path": trip + "/new", "name": "newer"}); code != 200 || out["path"] != trip+"/newer" {
		t.Fatalf("a rename in it: %d %v", code, out)
	}
	// But never the shared folder itself.
	if code, out := bob.json("POST", "/api/rename", map[string]string{"path": trip, "name": "z"}); code != 403 || errorOf(out) != "top" {
		t.Fatalf("a rename of itself: %d %v", code, out)
	}
	for name, body := range map[string]map[string]any{"delete": {"paths": []string{trip}}, "move": {"paths": []string{trip}, "to": "/home"}} {
		if _, out := bob.json("POST", "/api/"+name, body); results(out)[0] != "top" {
			t.Fatalf("%s of itself: %v", name, out)
		}
	}
	if _, out := bob.json("POST", "/api/copy", map[string]any{"paths": []string{trip}, "to": trip + "/in"}); results(out)[0] != "into_itself" {
		t.Fatalf("a copy into itself: %v", out)
	}

	// The owner may give it another name while it is open: the page goes on.
	if code, _ := anna.json("POST", "/api/rename", map[string]string{"path": "/home/Trip", "name": "Italy"}); code != 200 {
		t.Fatal(code)
	}
	if code, out := bob.json("GET", "/api/files?path="+trip+"/in", nil); code != 200 || out["path"] != "/with-me/"+id+"/Italy/in" {
		t.Fatalf("after the owner's rename: %d %v", code, out)
	}

	// Stop sharing counts from the next request; an upload under way ends with it.
	_, begun := bob.json("POST", "/api/uploads", map[string]any{"path": trip, "name": "late.txt", "size": 1})
	if code, _ := anna.json("DELETE", "/api/shares/"+id, nil); code != 204 {
		t.Fatal(code)
	}
	for _, p := range []string{trip, trip + "/a.txt"} {
		if code, out := bob.json("GET", "/api/files?path="+p, nil); code != 404 || errorOf(out) != "not_shared" {
			t.Fatalf("%s after Stop sharing: %d %v", p, code, out)
		}
	}
	if code, _ := bob.json("GET", "/api/uploads/"+begun["id"].(string), nil); code != 404 {
		t.Fatalf("the upload goes on: %d", code)
	}
}

func TestSharedFileOnThePages(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	put(t, home+"/Papers/Budget.txt", "sheet")
	put(t, home+"/Papers/Secret.txt", "secret")
	put(t, home+"/top.txt", "top")
	id := share(t, anna, "/home/Papers/Budget.txt", "edit", nil)
	first := share(t, anna, "/home/top.txt", "edit", nil)
	file := "/with-me/" + id + "/Budget.txt"

	for p, want := range map[string]string{file: "sheet", "/with-me/" + first + "/top.txt": "top"} {
		if rec := bob.do("GET", "/api/download?path="+p, nil); rec.Code != 200 || rec.Body.String() != want {
			t.Fatalf("%s: %d %s", p, rec.Code, rec.Body)
		}
	}
	for _, p := range []string{file + "/../Secret.txt", file + "/Secret.txt", "/with-me/" + id + "/Budget.txt/.."} {
		if rec := bob.do("GET", "/api/download?path="+url.QueryEscape(p), nil); rec.Code == 200 {
			t.Fatalf("%s: %s", p, rec.Body)
		}
	}
	// The name in the path chooses nothing: the item is the share's.
	if rec := bob.do("GET", "/api/download?path=/with-me/"+id+"/Secret.txt", nil); rec.Body.String() != "sheet" {
		t.Fatalf("beside it: %d %s", rec.Code, rec.Body)
	}
	for _, p := range []string{file, "/with-me/" + id} {
		if code, out := bob.json("GET", "/api/files?path="+p, nil); code == 200 {
			t.Fatalf("%s lists %v", p, out)
		}
	}
	if code, out := bob.json("POST", "/api/rename", map[string]string{"path": file, "name": "z"}); code != 403 || errorOf(out) != "top" {
		t.Fatalf("a rename: %d %v", code, out)
	}
	for name, body := range map[string]map[string]any{"delete": {"paths": []string{file}}, "move": {"paths": []string{file}, "to": "/home"}} {
		if _, out := bob.json("POST", "/api/"+name, body); results(out)[0] != "top" {
			t.Fatalf("%s: %v", name, out)
		}
	}
	if code, _ := bob.json("POST", "/api/folders", map[string]string{"path": file + "/x"}); code == 201 {
		t.Fatal("a folder in a file")
	}
	if code, _ := upload(t, bob, file, "x", "x"); code == 200 {
		t.Fatal("an upload into a file")
	}
	if code, _ := upload(t, bob, "/with-me/"+id, "x", "x"); code == 200 {
		t.Fatal("an upload beside a shared file")
	}
	// Its root is no key for a trash item or an upload either.
	if _, out := bob.json("POST", "/api/trash/restore", map[string]any{"ids": []string{shareKey + id + "/" + newID()}}); results(out)[0] != "not_found" {
		t.Fatalf("a restore by its key: %v", out)
	}
	if _, out := bob.json("POST", "/api/copy", map[string]any{"paths": []string{file}, "to": "/home"}); out["results"].([]any)[0].(map[string]any)["to"] != "/home/Budget.txt" {
		t.Fatalf("a copy: %v", out)
	}
	ownedBy(t, HomePath(bobID)+"/Budget.txt", 20002, 0o600)

	// Recent and the trash show nothing of the folder it is in.
	walkAll(d)
	for _, f := range found(t, bob, "recent").Entries {
		if !strings.HasPrefix(f.Path, "/home/") {
			t.Fatalf("Recent shows %v", f)
		}
	}
	if code, _ := anna.json("POST", "/api/delete", map[string]any{"paths": []string{"/home/Papers/Secret.txt"}}); code != 200 {
		t.Fatal(code)
	}
	if _, out := bob.json("GET", "/api/trash", nil); len(out["items"].([]any)) != 0 {
		t.Fatalf("Bob's trash: %v", out)
	}
}

func trashOf(t *testing.T, b *browser) map[string]map[string]any {
	t.Helper()
	code, out := b.json("GET", "/api/trash", nil)
	if code != 200 {
		t.Fatalf("trash: %d %v", code, out)
	}
	items := map[string]map[string]any{}
	for _, i := range out["items"].([]any) {
		i := i.(map[string]any)
		if items[i["name"].(string)] != nil {
			t.Fatalf("twice in the trash: %v", i)
		}
		items[i["name"].(string)] = i
	}
	return items
}

func TestSharedTrash(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	for _, name := range []string{"a", "b", "c", "own", "sub/d"} {
		put(t, home+"/Trip/"+name+".txt", name)
	}
	id := share(t, anna, "/home/Trip", "edit", nil)
	inner := share(t, anna, "/home/Trip/sub", "edit", nil) // (shared by itself as well)
	trip := "/with-me/" + id + "/Trip"
	del := func(b *browser, paths ...string) {
		t.Helper()
		if _, out := b.json("POST", "/api/delete", map[string]any{"paths": paths}); slices.ContainsFunc(results(out), func(s string) bool { return s != "" }) {
			t.Fatalf("delete %v: %v", paths, out)
		}
	}
	del(bob, trip+"/a.txt", trip+"/b.txt", "/with-me/"+inner+"/sub/d.txt")
	del(anna, "/home/Trip/own.txt")
	// What moves out of a share waits there too.
	if _, out := bob.json("POST", "/api/move", map[string]any{"paths": []string{trip + "/c.txt"}, "to": "/home"}); results(out)[0] != "" {
		t.Fatalf("a move out: %v", out)
	}
	ownedBy(t, HomePath(bobID)+"/c.txt", 20002, 0o600)

	theirs, mine := trashOf(t, bob), trashOf(t, anna)
	if len(theirs) != 4 || len(mine) != 5 {
		t.Fatalf("Bob's trash: %v\nAnna's: %v", theirs, mine)
	}
	if a := mine["a.txt"]; a["mine"] != true || a["by"] != "Bob: K" || a["path"] != "/home/Trip/a.txt" {
		t.Fatalf("the owner's: %v", a)
	}
	if mine["own.txt"]["by"] != nil {
		t.Fatalf("what the owner deleted: %v", mine["own.txt"])
	}
	if a := theirs["a.txt"]; a["mine"] != false || a["by"] != nil || a["path"] != trip+"/a.txt" {
		t.Fatalf("the other's: %v", a)
	}
	one := func(name string) map[string]any { return map[string]any{"ids": []string{theirs[name]["id"].(string)}} }

	// They may put it back, not delete it for good; what the owner deleted is not theirs at all.
	if _, out := bob.json("POST", "/api/trash/remove", one("a.txt")); results(out)[0] != "forbidden" {
		t.Fatalf("gone for good: %v", out)
	}
	if _, out := bob.json("POST", "/api/trash/remove", map[string]any{"all": true}); len(out["results"].([]any)) != 0 {
		t.Fatalf("Bob emptied: %v", out)
	}
	_, entry, _ := strings.Cut(mine["own.txt"]["id"].(string), "/")
	if _, out := bob.json("POST", "/api/trash/restore", map[string]any{"ids": []string{shareKey + id + "/" + entry}}); results(out)[0] != "not_found" {
		t.Fatalf("a restore of the owner's: %v", out)
	}
	if _, out := bob.json("POST", "/api/trash/restore", one("a.txt")); out["results"].([]any)[0].(map[string]any)["to"] != trip+"/a.txt" {
		t.Fatalf("restore: %v", out)
	}
	if read(t, home+"/Trip/a.txt") != "a" {
		t.Fatal("not back")
	}

	// With View nothing of it is theirs any more; the owner has it all.
	share(t, anna, "/home/Trip", "view", nil)
	share(t, anna, "/home/Trip/sub", "view", nil)
	if left := trashOf(t, bob); len(left) != 0 {
		t.Fatalf("with View Bob has %v", left)
	}
	if _, out := bob.json("POST", "/api/trash/restore", one("b.txt")); results(out)[0] != "forbidden" {
		t.Fatalf("restore with View: %v", out)
	}
	if _, out := anna.json("POST", "/api/trash/remove", map[string]any{"ids": []string{mine["b.txt"]["id"].(string)}}); results(out)[0] != "" {
		t.Fatalf("the owner's delete for good: %v", out)
	}
	if _, out := anna.json("POST", "/api/trash/remove", map[string]any{"all": true}); len(out["results"].([]any)) != 3 || len(trashOf(t, anna)) != 0 {
		t.Fatalf("the owner emptied: %v", out)
	}
}

// A folder shared inside a shared folder is one place with two ways to it: nothing copies or moves it into itself.
func TestShareInAShare(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	put(t, home+"/A/B/f.txt", "f")
	a := "/with-me/" + share(t, anna, "/home/A", "edit", nil) + "/A"
	b := "/with-me/" + share(t, anna, "/home/A/B", "edit", nil) + "/B"
	for _, tc := range []struct{ what, from, to, want string }{
		{"copy", a, b, "into_itself"}, {"copy", a + "/B", b, "into_itself"}, {"move", a + "/B", b, "into_itself"},
	} {
		if _, out := bob.json("POST", "/api/"+tc.what, map[string]any{"paths": []string{tc.from}, "to": tc.to}); results(out)[0] != tc.want {
			t.Fatalf("%s %s to %s: %v", tc.what, tc.from, tc.to, out)
		}
	}
	if _, out := bob.json("POST", "/api/move", map[string]any{"paths": []string{a + "/B/f.txt"}, "to": b}); results(out)[0] != "" || read(t, home+"/A/B/f.txt") != "f" {
		t.Fatalf("a move to where it is: %v", out)
	}
	if entries, _ := os.ReadDir(home + "/A/B"); len(entries) != 1 {
		t.Fatalf("in B: %v", entries)
	}
	dav := davAs(t, d, bobID)
	all := "/dav/Für mich freigegeben/Anna/"
	for _, m := range []struct{ method, from, to string }{
		{"COPY", all + "A", all + "B/x"}, {"COPY", all + "A/B", all + "B/x"}, {"COPY", all + "B/f.txt", all + "A/B/f.txt"}, {"COPY", all + "B", all + "A/B"},
	} {
		if rec := dav(m.method, at(m.from), "", "Destination", to(m.to), "Overwrite", "T"); rec.Code != 403 {
			t.Fatalf("%s %s to %s: %d", m.method, m.from, m.to, rec.Code)
		}
	}
	if read(t, home+"/A/B/f.txt") != "f" {
		t.Fatal("the file is gone")
	}
	// Renamed through the outer one, the inner one stays shared.
	if code, out := bob.json("POST", "/api/rename", map[string]string{"path": a + "/B", "name": "C"}); code != 200 {
		t.Fatalf("rename: %d %v", code, out)
	}
	if len(d.shares.walks) != 0 || !slices.Equal(davList(t, dav, all), []string{"A", "C"}) {
		t.Fatalf("after the rename: %v", davList(t, dav, all))
	}
}

func TestSharedOverWebDAV(t *testing.T) {
	d, c, sub := webDrive(t)
	third := Person{ID: "10000000-0000-4000-8000-000000000003", Username: "bob.l", Name: "Bob: K", UID: 20003, Home: true, Language: "en"}
	c.People = append(c.People, third)
	if err := os.MkdirAll(HomePath(third.ID), 0o755); err != nil {
		t.Fatal(err)
	}
	applyConfig(t, d, c)
	anna, bob, other := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID), signIn(t, d, sub, third.ID)
	home := HomePath(annaID)
	put(t, home+"/Trip/a.txt", "a")
	put(t, home+"/Trip/.youeye-drive/x", "x")
	put(t, home+"/Papers/Budget.txt", "sheet")
	put(t, home+"/Papers/Secret.txt", "secret")
	put(t, home+"/Old/budget.txt", "old")
	put(t, HomePath(bobID)+"/Bobs.txt", "b")
	put(t, HomePath(third.ID)+"/Others.txt", "o")

	dav := davAs(t, d, bobID)
	if got := davList(t, dav, "/dav/"); slices.Contains(got, "Für mich freigegeben") {
		t.Fatalf("with nothing shared: %v", got)
	}
	share(t, anna, "/home/Trip", "", map[string]string{bobID: "view"})
	first := share(t, anna, "/home/Papers/Budget.txt", "edit", nil)
	share(t, anna, "/home/Old/budget.txt", "edit", nil)
	share(t, bob, "/home/Bobs.txt", "view", nil)
	share(t, other, "/home/Others.txt", "view", nil)

	// A folder for each owner, in the person's own words, equal names with a number: people by id, items as they were shared.
	all := "/dav/Für mich freigegeben"
	if got := davList(t, dav, "/dav/"); !slices.Contains(got, "Für mich freigegeben") {
		t.Fatalf("the top: %v", got)
	}
	if got := davList(t, dav, all); !slices.Equal(got, []string{"Anna", "Bob- K"}) {
		t.Fatalf("who shares: %v", got)
	}
	if got := davList(t, dav, all+"/Anna"); !slices.Equal(got, []string{"Budget.txt", "Trip", "budget (2).txt"}) {
		t.Fatalf("what Anna shares: %v", got)
	}
	if rec := dav("GET", at(all+"/Anna/budget (2).txt"), ""); rec.Code != 200 || rec.Body.String() != "old" {
		t.Fatalf("the numbered one: %d %s", rec.Code, rec.Body)
	}
	// The number stays when the other one can't be served just now.
	if err := os.Rename(home+"/Papers", filepath.Dir(MountRoot)+"/away"); err != nil {
		t.Fatal(err)
	}
	if got := davList(t, dav, all+"/Anna"); !slices.Equal(got, []string{"Trip", "budget (2).txt"}) {
		t.Fatalf("with one gone: %v", got)
	}
	if err := os.Rename(filepath.Dir(MountRoot)+"/away", home+"/Papers"); err != nil {
		t.Fatal(err)
	}
	if got := davList(t, davAs(t, d, annaID), "/dav/Partagés avec moi"); !slices.Equal(got, []string{"Bob- K", "Bob- K (2)"}) {
		t.Fatalf("two of one name: %v", got)
	}
	if got := davList(t, dav, all+"/Anna/Trip"); !slices.Equal(got, []string{"a.txt"}) {
		t.Fatalf("in Trip: %v", got)
	}

	// View: every method that writes is refused.
	trip := all + "/Anna/Trip"
	for _, m := range [][]string{{"PUT", trip + "/a.txt"}, {"PUT", trip + "/new.txt"}, {"DELETE", trip + "/a.txt"}, {"DELETE", trip}, {"MKCOL", trip + "/new"},
		{"PROPPATCH", trip + "/a.txt"}, {"LOCK", trip + "/a.txt"}, {"LOCK", trip + "/new.txt"},
		{"MOVE", trip + "/a.txt", trip + "/z.txt"}, {"MOVE", trip + "/a.txt", "/dav/Home/z.txt"}, {"MOVE", trip, "/dav/Home/z"}, {"COPY", "/dav/Home/Bobs.txt", trip + "/z.txt"},
		{"DELETE", all}, {"DELETE", all + "/Anna"}, {"MKCOL", all + "/x"}, {"PUT", all + "/x.txt"}, {"MOVE", all + "/Anna", "/dav/Home/z"}, {"MOVE", "/dav/Home/Bobs.txt", all + "/z.txt"}} {
		var headers []string
		if len(m) > 2 {
			headers = []string{"Destination", to(m[2]), "Overwrite", "T"}
		}
		body := map[string]string{"PUT": "x"}[m[0]]
		if rec := dav(m[0], at(m[1]), body, headers...); rec.Code != 403 {
			t.Errorf("%v with View: %d %s", m, rec.Code, rec.Body)
		}
	}
	if read(t, home+"/Trip/a.txt") != "a" {
		t.Fatal("changed with View")
	}
	// Can edit: in place, never the item itself.
	share(t, anna, "/home/Trip", "edit", nil)
	if rec := dav("PUT", at(trip+"/new.txt"), "new"); rec.Code != 201 {
		t.Fatalf("a new file: %d", rec.Code)
	}
	ownedBy(t, home+"/Trip/new.txt", 20001, 0o600)
	if rec := dav("MKCOL", at(trip+"/dir"), ""); rec.Code != 201 {
		t.Fatalf("a new folder: %d", rec.Code)
	}
	ownedBy(t, home+"/Trip/dir", 20001, 0o700)
	if rec := dav("MOVE", at(trip+"/new.txt"), "", "Destination", to(trip+"/dir/new.txt")); rec.Code != 201 {
		t.Fatalf("a move in it: %d", rec.Code)
	}
	if rec := dav("MOVE", at(trip+"/dir/new.txt"), "", "Destination", to("/dav/Home/new.txt")); rec.Code != 502 {
		t.Fatalf("a move out of it: %d", rec.Code)
	}
	if rec := dav("COPY", at(trip), "", "Destination", to("/dav/Home/Copy")); rec.Code != 201 {
		t.Fatalf("a copy of it: %d %s", rec.Code, rec.Body)
	}
	file := all + "/Anna/Budget.txt"
	before := inode(t, home+"/Papers/Budget.txt")
	if rec := dav("PUT", at(file), "short"); rec.Code != 201 && rec.Code != 204 {
		t.Fatalf("a shared file written: %d %s", rec.Code, rec.Body)
	}
	if read(t, home+"/Papers/Budget.txt") != "short" || inode(t, home+"/Papers/Budget.txt") != before || markOf(home+"/Papers/Budget.txt") != first {
		t.Fatal("not written in place")
	}
	if rec := dav("PUT", at(file), ""); rec.Code >= 300 || read(t, home+"/Papers/Budget.txt") != "" {
		t.Fatalf("emptied: %d", rec.Code)
	}
	for _, m := range [][]string{{"DELETE", trip}, {"MOVE", trip, "/dav/Home/z"}, {"MOVE", trip, all + "/Anna/z"}, {"COPY", "/dav/Home/Bobs.txt", trip},
		{"DELETE", file}, {"MOVE", file, "/dav/Home/z"}, {"COPY", "/dav/Home/Bobs.txt", file}} {
		var headers []string
		if len(m) > 2 {
			headers = []string{"Destination", to(m[2]), "Overwrite", "T"}
		}
		if rec := dav(m[0], at(m[1]), "", headers...); rec.Code != 403 {
			t.Errorf("%v with Can edit: %d", m, rec.Code)
		}
	}
	for _, name := range []string{file + "/x", all + "/Anna/Secret.txt", all + "/Anna/Papers/Secret.txt", all + "/Nobody/x", trip + "/.youeye-drive/x"} {
		if rec := dav("GET", at(name), ""); rec.Code != 404 {
			t.Errorf("GET %s: %d %s", name, rec.Code, rec.Body)
		}
	}

	// The owner's storage away: shown, and said, never empty or missing.
	away := false
	c.People[0].HomeAvailable = &away
	applyConfig(t, d, c)
	if got := davList(t, dav, all+"/Anna"); len(got) != 3 {
		t.Fatalf("with the owner's storage away: %v", got)
	}
	for _, name := range []string{trip, trip + "/a.txt", file} {
		if rec := dav("GET", at(name), ""); rec.Code != 503 {
			t.Errorf("GET %s with the storage away: %d", name, rec.Code)
		}
	}
	if rec := dav("PROPFIND", at(all), "", "Depth", "infinity"); rec.Code != 503 {
		t.Fatalf("everything at once with the storage away: %d", rec.Code)
	}
	c.People[0].HomeAvailable = nil
	applyConfig(t, d, c)

	// Someone off the list has nothing from the next request on.
	share(t, anna, "/home/Trip", "", map[string]string{third.ID: "view"})
	for _, name := range []string{trip, trip + "/a.txt"} {
		if rec := dav("GET", at(name), ""); rec.Code != 404 {
			t.Fatalf("GET %s off the list: %d", name, rec.Code)
		}
	}
}

func TestSharedPreviewsAndRoom(t *testing.T) {
	d, _, sub := webDrive(t)
	d.previews.dir, d.previews.wait = t.TempDir(), previewWait
	d.proc = testProcesses()
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	// A Home of 256 KiB.
	if err := unix.Mount("tmpfs", home, "tmpfs", 0, "size=256k,mode=700"); err != nil {
		t.Skipf("no small Home to fill: %v", err)
	}
	t.Cleanup(func() { _ = unix.Unmount(home, unix.MNT_DETACH) })
	var pic bytes.Buffer
	if err := png.Encode(&pic, image.NewRGBA(image.Rect(0, 0, 40, 40))); err != nil {
		t.Fatal(err)
	}
	put(t, home+"/Trip/pic.png", pic.String())
	id := share(t, anna, "/home/Trip", "edit", nil)
	one := share(t, anna, "/home/Trip/pic.png", "view", nil)
	trip := "/with-me/" + id + "/Trip"

	thumbs := []string{"/home/Trip/pic.png", trip + "/pic.png", "/with-me/" + one + "/pic.png"}
	for i, p := range thumbs {
		rec := map[bool]*browser{true: anna, false: bob}[i == 0].do("GET", "/api/thumbnail?size=m&path="+p, nil)
		if rec.Code != 200 || rec.Header().Get("Content-Type") != "image/jpeg" || rec.Body.Len() == 0 {
			t.Fatalf("a small picture of %s: %d %s", p, rec.Code, rec.Body)
		}
	}
	if kept, _ := filepath.Glob(filepath.Join(d.previews.dir, "*", "*.jpg")); len(kept) != 1 {
		t.Fatalf("kept %v", kept)
	}

	code, out := bob.json("POST", "/api/uploads", map[string]any{"path": trip, "name": "big", "size": 1 << 20})
	if code != http.StatusInsufficientStorage || errorOf(out) != "owner_full" {
		t.Fatalf("an upload with no room: %d %v", code, out)
	}
	if code, out = anna.json("POST", "/api/uploads", map[string]any{"path": "/home", "name": "big", "size": 1 << 20}); errorOf(out) != "full" {
		t.Fatalf("the owner's own: %d %v", code, out)
	}
	put(t, HomePath(bobID)+"/big", strings.Repeat("x", 1<<20))
	if _, out = bob.json("POST", "/api/copy", map[string]any{"paths": []string{"/home/big"}, "to": trip}); results(out)[0] != "owner_full" {
		t.Fatalf("a copy with no room: %v", out)
	}
	if left, _ := os.ReadDir(home + "/Trip"); len(left) != 1 {
		t.Fatalf("half a copy stays: %v", left)
	}
	if _, me := bob.json("GET", "/api/me", nil); strings.Contains(fmt.Sprint(me), strconv.Itoa(256<<10)) {
		t.Fatalf("Bob sees the size of Anna's Home: %v", me)
	}
	// An upload's part waits in the owner's Home, on their limit.
	if code, _ = bob.json("POST", "/api/uploads", map[string]any{"path": trip, "name": "small", "size": 10}); code != 201 {
		t.Fatal(code)
	}
	if parts, _ := filepath.Glob(home + "/.youeye-drive/uploads/*.part"); len(parts) != 1 {
		t.Fatalf("parts in the owner's Home: %v", parts)
	}

	if code, _ := anna.json("DELETE", "/api/shares/"+id, nil); code != 204 {
		t.Fatal(code)
	}
	if rec := bob.do("GET", "/api/thumbnail?size=m&path="+trip+"/pic.png", nil); rec.Code != 404 {
		t.Fatalf("a small picture after Stop sharing: %d", rec.Code)
	}
}
