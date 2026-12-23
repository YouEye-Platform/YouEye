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
)

// indexed is what an index holds: each path with its size ("" for a folder).
func indexed(x *nameIndex) []string {
	x.mu.RLock()
	defer x.mu.RUnlock()
	var out []string
	for folder, r := range x.roots {
		r.mu.RLock()
		for i, e := range r.entries {
			if e.length == 0 {
				continue
			}
			if e.dir {
				inside := 0
				for _, other := range r.entries {
					if other.length != 0 && other.parent == uint32(i) {
						inside++
					}
				}
				if int64(inside) != e.size {
					out = append(out, fmt.Sprintf("%s: %d counted in it, %d there", r.path(uint32(i)), e.size, inside))
				}
			}
			line := folder + "/" + r.path(uint32(i))
			if !e.dir {
				line += fmt.Sprint(" ", e.size)
			}
			out = append(out, line)
		}
		r.mu.RUnlock()
	}
	slices.Sort(out)
	return out
}

// walked is what a walk finds on the disk now.
func walked(d *Drive) []string {
	fresh := nameIndex{}
	fresh.configure(d.currentConfig(), d.log)
	for _, r := range fresh.roots {
		fresh.walk(context.Background(), r)
	}
	return indexed(&fresh)
}

// indexIsRight compares the index with what a walk finds on the disk now: Drive's own changes left it as a walk would.
func indexIsRight(t *testing.T, d *Drive) {
	t.Helper()
	got, want := indexed(&d.index), walked(d)
	if !slices.Equal(got, want) {
		for _, line := range want {
			if !slices.Contains(got, line) {
				t.Errorf("not in the index: %s", line)
			}
		}
		for _, line := range got {
			if !slices.Contains(want, line) {
				t.Errorf("not on the disk: %s", line)
			}
		}
		t.FailNow()
	}
	if total := d.index.total.Load(); total != int64(len(got)) {
		t.Fatalf("%d counted, %d there", total, len(got))
	}
}

func TestLibrarySearch(t *testing.T) {
	d, c, sub := libraryDrive(t)
	media, now := SharedPath("media"), time.Now()
	for i, rel := range []string{"media/movies/Heat find.mkv", "music/find.flac", "torrents/find.part", "down/usenet/find.nzb", "beside/find.txt"} {
		putTestFile(t, filepath.Join(media, rel), now.Add(-time.Duration(i+1)*time.Hour))
	}
	putTestFile(t, filepath.Join(SharedPath("personal"), "photos/find.jpg"), now)
	walkAll(d)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)

	// Each in its own place, once, though an admin sees the space whole as well; what lies beside the folders only there.
	paths(t, anna, "search?q=find", "/photos/find.jpg", "/movies/Heat find.mkv", "/music/find.flac", "/downloads/Torrents fr/find.part",
		"/downloads/Usenet fr/find.nzb", "/media/beside/find.txt")
	paths(t, bob, "search?q=find", "/movies/Heat find.mkv", "/music/find.flac", "/downloads/Torrents de/find.part", "/downloads/Usenet de/find.nzb")
	paths(t, anna, "search?q=find&in=/media", "/media/media/movies/Heat find.mkv", "/media/music/find.flac", "/media/torrents/find.part",
		"/media/down/usenet/find.nzb", "/media/beside/find.txt")
	paths(t, bob, "search?q=find&in=/media")
	paths(t, bob, "search?q=find&in=/downloads", "/downloads/Torrents de/find.part", "/downloads/Usenet de/find.nzb")
	paths(t, bob, "search?q=find&in="+strings.ReplaceAll("/downloads/Usenet de", " ", "+"), "/downloads/Usenet de/find.nzb")
	paths(t, anna, "search?q=movies")
	paths(t, anna, "search?q=beside", "/media/beside")

	// Working folders and a space beside its folders are not in Recent.
	paths(t, anna, "recent", "/photos/find.jpg", "/movies/Heat find.mkv", "/music/find.flac")
	paths(t, bob, "recent", "/movies/Heat find.mkv", "/music/find.flac")

	// The names are the person's words, and what they may only look at says so.
	for _, item := range found(t, bob, "search?q=find").Entries {
		if item.Place != map[string]string{"movies": "Movies de", "music": "Music de", "downloads": "Downloads de"}[strings.Split(item.Path, "/")[1]] ||
			item.ReadOnly != strings.HasPrefix(item.Path, "/music/") || item.Top {
			t.Fatalf("an item: %+v", item)
		}
	}

	// Taken off a folder, a person finds nothing of it at the next query.
	c.Household[0].Members = []string{annaID}
	applyConfig(t, d, c)
	paths(t, bob, "search?q=heat")
	paths(t, bob, "recent", "/music/find.flac")

	// A folder that moves between two folders of a space stays one entry, and its star goes along for both.
	postOK(t, bob, "stars", map[string]any{"path": "/downloads/Torrents de/find.part", "starred": true})
	postOK(t, anna, "stars", map[string]any{"path": "/media/torrents/find.part", "starred": true})
	paths(t, anna, "stars", "/media/torrents/find.part") // (where she starred it)
	if also := found(t, anna, "stars").Entries[0].Also; !slices.Equal(also, []string{"/downloads/Torrents fr/find.part"}) {
		t.Fatal("where else she sees it:", also)
	}
	postOK(t, anna, "move", map[string]any{"paths": []string{"/downloads/Torrents fr/find.part"}, "to": "/movies"})
	paths(t, anna, "stars", "/media/media/movies/find.part")
	if got := found(t, bob, "stars").Entries; len(got) != 1 || !got[0].Missing || got[0].Path != "/downloads/Torrents de/find.part" {
		t.Fatalf("a star that went where bob may not look: %+v", got)
	}
	paths(t, bob, "search?q=find.part")
	indexIsRight(t, d)
	postOK(t, anna, "move", map[string]any{"paths": []string{"/movies/find.part"}, "to": "/home"})
	paths(t, anna, "stars", "/home/find.part")
	indexIsRight(t, d)
	postOK(t, bob, "stars", map[string]any{"path": "/downloads/Torrents de/find.part", "starred": false})
	paths(t, bob, "stars")
}

func TestSharedSearch(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	now := time.Now()
	for i, rel := range []string{"Trip/find day.txt", "Trip/in/find.jpg", "Trip/in/deep/find.pdf", "find secret.txt", "Papers/find.ods", "Papers/find too.ods"} {
		putTestFile(t, filepath.Join(home, rel), now.Add(-time.Duration(i+1)*time.Hour))
	}
	walkAll(d)
	paths(t, bob, "search?q=find")
	trip := share(t, anna, "/home/Trip", "", map[string]string{bobID: "view"})
	deep := share(t, anna, "/home/Trip/in", "", map[string]string{bobID: "edit"})
	sheet := share(t, anna, "/home/Papers/find.ods", "", map[string]string{bobID: "edit"})
	inTrip, inDeep, file := "/with-me/"+trip+"/Trip", "/with-me/"+deep+"/in", "/with-me/"+sheet+"/find.ods"

	paths(t, bob, "search?q=find", inTrip+"/find day.txt", inDeep+"/find.jpg", inDeep+"/deep/find.pdf", file)
	paths(t, bob, "search?q=find&in=/with-me", inTrip+"/find day.txt", inDeep+"/find.jpg", inDeep+"/deep/find.pdf", file)
	paths(t, bob, "search?q=find&in="+inTrip, inTrip+"/find day.txt", inTrip+"/in/find.jpg", inTrip+"/in/deep/find.pdf")
	paths(t, bob, "search?q=find&in="+file)
	paths(t, bob, "search?q=find&in=/home")
	paths(t, bob, "search?q=trip", inTrip)
	paths(t, bob, "search?q=trip&in="+inTrip)
	paths(t, bob, "recent")
	paths(t, anna, "search?q=find.ods", "/home/Papers/find.ods")
	for _, item := range found(t, bob, "search?q=trip").Entries {
		if !item.Top || !item.ReadOnly || item.Folder != "/with-me" || item.Place != "Für mich freigegeben" || !item.Dir {
			t.Fatalf("a shared folder: %+v", item)
		}
	}
	for _, item := range found(t, bob, "search?q=find.jpg").Entries {
		if item.Top || item.ReadOnly || item.Folder != inDeep {
			t.Fatalf("in a shared folder: %+v", item)
		}
	}

	// Stars on a shared folder, on a file in it and on a shared file; the owner's renames are followed.
	for _, p := range []string{inTrip, inTrip + "/find day.txt", file} {
		postOK(t, bob, "stars", map[string]any{"path": p, "starred": true})
	}
	if code, _ := bob.json("POST", "/api/stars", map[string]any{"path": "/with-me", "starred": true}); code != 404 {
		t.Fatalf("Shared with me itself: %d", code)
	}
	postOK(t, anna, "rename", map[string]string{"path": "/home/Trip", "name": "Journey"})
	postOK(t, anna, "move", map[string]any{"paths": []string{"/home/Papers/find.ods"}, "to": "/home"})
	inTrip = "/with-me/" + trip + "/Journey"
	starred := func(missing bool, want ...string) {
		t.Helper()
		var got []string
		for _, item := range found(t, bob, "stars").Entries {
			if item.Missing != missing {
				t.Fatalf("missing: %+v", item)
			}
			got = append(got, item.Path)
		}
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Fatalf("bob's stars: %v, want %v", got, want)
		}
	}
	starred(false, inTrip, inTrip+"/find day.txt", file)
	paths(t, bob, "search?q=journey", inTrip)

	// Stop sharing ends all of it at the next request, and the stars can still be taken away.
	for _, id := range []string{trip, sheet} {
		if rec := anna.do("DELETE", "/api/shares/"+id, nil); rec.Code != 204 {
			t.Fatal(rec.Code, rec.Body)
		}
	}
	paths(t, bob, "search?q=journey")
	paths(t, bob, "search?q=find", inDeep+"/find.jpg", inDeep+"/deep/find.pdf")
	paths(t, bob, "search?q=find&in="+inTrip)
	starred(true, inTrip, inTrip+"/find day.txt", file)
	if code, _ := bob.json("POST", "/api/stars", map[string]any{"path": inTrip, "starred": true}); code != 404 {
		t.Fatalf("starred what is not shared: %d", code)
	}
	for _, p := range []string{inTrip, inTrip + "/find day.txt", file} {
		postOK(t, bob, "stars", map[string]any{"path": p, "starred": false})
	}
	paths(t, bob, "stars")
	if rec := anna.do("DELETE", "/api/shares/"+deep, nil); rec.Code != 204 {
		t.Fatal(rec.Code)
	}
	paths(t, bob, "search?q=find")
	indexIsRight(t, d)
}

// What is shared a moment after it came from a computer is not in the index yet: the answer says so.
func TestSharedSearchPartial(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	walkAll(d)
	put(t, HomePath(annaID)+"/Late/a.txt", "a")
	put(t, HomePath(annaID)+"/.hidden/a.txt", "a")
	share(t, anna, "/home/.hidden", "view", nil)
	if found(t, bob, "search?q=a").Partial {
		t.Fatal("what is hidden never comes")
	}
	share(t, anna, "/home/Late", "view", nil)
	if !found(t, bob, "search?q=a").Partial {
		t.Fatal("not said")
	}
	walkAll(d)
	if got := found(t, bob, "search?q=a.txt"); got.Partial || len(got.Entries) != 1 {
		t.Fatalf("after a walk: %+v", got)
	}
}

// A star stays on a document a program saves over WebDAV, however it does that.
func TestStarThroughSaves(t *testing.T) {
	for name, steps := range map[string][][3]string{
		"Word":     {{"PUT", "~WRD1.tmp", "newer"}, {"MOVE", "a.docx", "~WRL2.tmp"}, {"MOVE", "~WRD1.tmp", "a.docx"}, {"DELETE", "~WRL2.tmp", ""}},
		"backup":   {{"MOVE", "a.docx", "a.docx~"}, {"PUT", "a.docx", "newer"}, {"DELETE", "a.docx~", ""}},
		"over it":  {{"PUT", "lu7.tmp", "newer"}, {"MOVE", "lu7.tmp", "a.docx"}},
		"TextEdit": {{"MKCOL", "a.sb-1", ""}, {"PUT", "a.sb-1/a.docx", "newer"}, {"MOVE", "a.sb-1/a.docx", "a.docx"}, {"DELETE", "a.sb-1", ""}},
		"in place": {{"PUT", "a.docx", "newer"}},
	} {
		t.Run(name, func(t *testing.T) {
			d, _, sub := webDrive(t)
			anna := signIn(t, d, sub, annaID)
			put(t, HomePath(annaID)+"/a.docx", "old")
			walkAll(d)
			postOK(t, anna, "stars", map[string]any{"path": "/home/a.docx", "starred": true})
			do := davDo(davAs(t, d, annaID))
			for _, s := range steps {
				do.step(t, "/dav/home/", s[0], s[1], s[2])
				indexIsRight(t, d)
			}
			got := found(t, anna, "stars").Entries
			if len(got) != 1 || got[0].Missing || got[0].Path != "/home/a.docx" || got[0].Size != 5 {
				t.Fatalf("the star: %+v", got)
			}
			paths(t, anna, "search?q=docx", "/home/a.docx")
		})
	}
	// A file really renamed and then deleted keeps its star where it was deleted.
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	put(t, HomePath(annaID)+"/a", "old")
	postOK(t, anna, "stars", map[string]any{"path": "/home/a", "starred": true})
	do := davDo(davAs(t, d, annaID))
	do.step(t, "/dav/home/", "MOVE", "a", "b")
	do.step(t, "/dav/home/", "DELETE", "b", "")
	if got := found(t, anna, "stars").Entries; len(got) != 1 || !got[0].Missing || got[0].Path != "/home/b" {
		t.Fatalf("the star: %+v", got)
	}
}

// Each way into and out of a folder leaves the index as a walk would.
func TestEveryChangeIndexed(t *testing.T) {
	d, _, sub, anna, id, doc, bob, _ := sharedDoc(t)
	home := HomePath(annaID)
	put(t, home+"/Trip/a.txt", "a")
	put(t, home+"/Trip/in/b.txt", "bb")
	trip := share(t, anna, "/home/Trip", "edit", nil)
	bobs := signIn(t, d, sub, bobID)
	walkAll(d)
	inTrip, file := "/with-me/"+trip+"/Trip", "/with-me/"+id+"/Budget.docx"
	step := func(what string, do func()) { t.Helper(); do(); t.Log(what); indexIsRight(t, d) }

	step("a folder", func() { postOK(t, bobs, "folders", map[string]string{"path": inTrip + "/new"}) })
	step("an upload", func() {
		if code, out := upload(t, bobs, inTrip+"/new", "up.txt", "123"); code != 200 {
			t.Fatal(code, out)
		}
	})
	step("a rename", func() { postOK(t, bobs, "rename", map[string]string{"path": inTrip + "/new", "name": "newer"}) })
	step("a copy", func() { postOK(t, bobs, "copy", map[string]any{"paths": []string{inTrip}, "to": "/home"}) })
	step("a move out", func() { postOK(t, bobs, "move", map[string]any{"paths": []string{inTrip + "/newer"}, "to": "/media"}) })
	step("a move in", func() {
		postOK(t, bobs, "move", map[string]any{"paths": []string{"/media/newer"}, "to": inTrip + "/in"})
	})
	step("a delete", func() { postOK(t, bobs, "delete", map[string]any{"paths": []string{inTrip + "/in"}}) })
	step("a restore", func() {
		_, out := bobs.json("GET", "/api/trash", nil)
		for _, item := range out["items"].([]any) {
			postOK(t, bobs, "trash/restore", map[string]any{"ids": []string{item.(map[string]any)["id"].(string)}})
		}
	})
	step("a new version", func() {
		_, start := bobs.json("POST", "/api/uploads", map[string]any{"path": file, "name": "Budget.docx", "size": 7, "replace": true})
		up, _ := start["id"].(string)
		if up == "" {
			t.Fatal(start)
		}
		if rec := bobs.do("PUT", "/api/uploads/"+up, strings.NewReader("version"), "Upload-Offset", "0"); rec.Code != 200 {
			t.Fatal(rec.Body)
		}
		postOK(t, bobs, "uploads/"+up+"/finish", nil)
		if read(t, doc) != "version" {
			t.Fatal(read(t, doc))
		}
	})

	for _, s := range [][3]string{
		{"PUT", "~WRD1.tmp", "a new one"}, {"MOVE", "Budget.docx", "~WRL2.tmp"}, {"MOVE", "~WRD1.tmp", "Budget.docx"}, {"DELETE", "~WRL2.tmp", ""},
		{"MOVE", "Budget.docx", "x.tmp"}, {"PUT", "Budget.docx", "another one"}, {"DELETE", "x.tmp", ""}, {"PUT", "Budget.docx", "in place"},
		{"MKCOL", "Trip/dav", ""}, {"PUT", "Trip/dav/c.txt", "ccc"}, {"MOVE", "Trip/dav", "Trip/dav 2"}, {"PUT", "Trip/dav 2/c.txt", "cc"},
		{"MOVE", "Trip/dav 2/c.txt", "Trip/a.txt"}, {"DELETE", "Trip/dav 2", ""},
	} {
		step(strings.Join(s[:], " "), func() { bob.step(t, fromAnna, s[0], s[1], s[2]) })
	}
	step("a WebDAV copy", func() {
		if rec := bob("COPY", at(fromAnna+"Trip"), "", "Destination", to("/dav/home/Trip 9")); rec.Code != 201 {
			t.Fatal(rec.Code, rec.Body)
		}
	})
	if path.Base(doc) != "Budget.docx" {
		t.Fatal()
	}
	if err := os.Remove(doc); err != nil { // (the helper does see a difference)
		t.Fatal(err)
	}
	if slices.Contains(indexed(&d.index), doc+" 8") == false {
		t.Fatal("the last version is not in the index")
	}
}

// Changes in Shared with me over SMB are in the index as well, and a file once it is closed.
func TestWithMeIndexed(t *testing.T) {
	onTrees(t, func(t *testing.T, _ bool, treeOf func(d *Drive) tree) {
		d, _, _, anna, _, login := sharedTree(t)
		walkAll(d)
		postOK(t, anna, "stars", map[string]any{"path": "/home/Papers/Budget.docx", "starred": true})
		bob, trip := treeOf(d), login+"/Anna/Trip"
		size := func(p string, want int64) {
			t.Helper()
			eventually(t, fmt.Sprint(p, " with ", want), func() bool {
				for _, item := range found(t, anna, "search?q="+path.Base(p)).Entries {
					if item.Path == p && item.Size == want {
						return true
					}
				}
				return false
			})
			// (The answer's size is the disk's. The index hears of a write when the kernel lets go of the file, a moment later.)
			eventually(t, fmt.Sprint(p, " in the index"), func() bool { return slices.Equal(indexed(&d.index), walked(d)) })
			indexIsRight(t, d)
		}
		mustDo(t, "mkdir", bob.mkdir(trip+"/smb"))
		indexIsRight(t, d)
		save(t, bob, trip+"/smb/a.txt", "content")
		size("/home/Trip/smb/a.txt", 7)
		mustDo(t, "rename", bob.rename(trip+"/smb/a.txt", trip+"/smb/b.txt", 0))
		size("/home/Trip/smb/b.txt", 7)
		mustDo(t, "truncate", bob.truncate(trip+"/smb/b.txt", 2))
		size("/home/Trip/smb/b.txt", 2)
		mustDo(t, "remove", bob.remove(trip+"/smb/b.txt", false))
		indexIsRight(t, d)
		mustDo(t, "rmdir", bob.remove(trip+"/smb", true))
		indexIsRight(t, d)

		// A shared document that a program saves by way of new files keeps its owner's star.
		doc := login + "/Anna/Budget.docx"
		save(t, bob, login+"/Anna/new.tmp", "a newer one")
		mustDo(t, "put away", bob.rename(doc, login+"/Anna/old.tmp", 0))
		mustDo(t, "put in its place", bob.rename(login+"/Anna/new.tmp", doc, 0))
		mustDo(t, "remove the old one", bob.remove(login+"/Anna/old.tmp", false))
		size("/home/Papers/Budget.docx", 11)
		if got := found(t, anna, "stars").Entries; len(got) != 1 || got[0].Missing || got[0].Size != 11 {
			t.Fatalf("the star: %+v", got)
		}
	})
}

// Capitals never count, also where a letter has no capital of its own (ß is written SS or ẞ) or two small ones (Σ is ς at
// a word's end, else σ). The pages' own filter of a folder folds names the same way.
func TestSearchFoldsSpecialLetters(t *testing.T) {
	for name, asked := range map[string][]string{
		"Straße.txt":   {"straße", "strasse", "STRASSE", "STRAẞE", "Strasse.TXT"},
		"STRAẞE 2.txt": {"straße 2", "strasse 2", "STRASSE 2"},
		"Fussweg.txt":  {"fußweg", "FUẞWEG"},
		"Οδός.txt":     {"οδός", "οδος", "ΟΔΌΣ", "ΟΔΟΣ", "οδοσ"},
		"ΣΟΦΌΣ.txt":    {"σοφός", "σοφος", "ΣΟΦΟΣ"},
		"Café Ёжик":    {"cafe", "CAFÉ", "ежик"},
	} {
		for _, q := range asked {
			if got := foldName(name); !strings.Contains(got, foldName(q)) {
				t.Errorf("%q (%q) is not found by %q (%q)", name, got, q, foldName(q))
			}
		}
	}
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	put(t, filepath.Join(HomePath(annaID), "Straße.txt"), "x")
	put(t, filepath.Join(HomePath(annaID), "Οδός.txt"), "x")
	walkAll(d)
	for _, q := range []string{"straße", "strasse", "STRASSE"} {
		paths(t, anna, "search?q="+url.QueryEscape(q), "/home/Straße.txt")
	}
	for _, q := range []string{"οδός", "ΟΔΟΣ"} {
		paths(t, anna, "search?q="+url.QueryEscape(q), "/home/Οδός.txt")
	}
}
