package drive

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/text/unicode/norm"
)

func inFive(name string) map[string]string {
	return map[string]string{"en": name, "ru": name + " ru", "es": name + " es", "de": name + " de", "fr": name + " fr"}
}

// withLibrary gives a config a Library: Movies (to change) and Music (to look at) in media, Downloads of two parts,
// and Books that no app uses any more; Photos in a private space only Anna is in.
func withLibrary(c *Config) *Config {
	c.Shared = append(c.Shared, SharedFolder{Group: "personal", Members: []string{annaID}, Private: true, Names: inFive("Personal")})
	c.Shared[0].Names = inFive("Media")
	both := []string{annaID, bobID}
	c.Household = []HouseholdFolder{
		{ID: "movies", Names: inFive("Movies"), Icon: "film", Space: "media", At: "media/movies", Access: "edit", State: "in-use",
			Members: both, UsedBy: []HouseholdUse{{App: "jellyfin", Name: "Jellyfin", Access: "read"}}},
		{ID: "music", Names: inFive("Music"), Icon: "music", Space: "media", At: "music", Access: "read", State: "in-use", Members: both},
		{ID: "downloads", Names: inFive("Downloads"), Icon: "download", Space: "media", Access: "edit", Working: true, State: "in-use",
			Members: both, Parts: []HouseholdPart{{ID: "torrents", Names: inFive("Torrents"), At: "torrents"},
				{ID: "usenet", Names: inFive("Usenet"), At: "down/usenet"}}},
		{ID: "books", Names: inFive("Books"), Icon: "book", Space: "media", At: "books", Access: "edit", State: "unused", Members: both},
		{ID: "photos", Names: inFive("Photos"), Icon: "image", Space: "personal", At: "photos", Access: "edit", State: "in-use"},
	}
	return c
}

func libraryDrive(t *testing.T) (*Drive, *Config, *string) {
	t.Helper()
	d, c, sub := webDrive(t)
	withLibrary(c)
	if err := os.MkdirAll(SharedPath("personal"), 0o777); err != nil {
		t.Fatal(err)
	}
	applyConfig(t, d, c)
	return d, c, sub
}

func davAs(t *testing.T, d *Drive, person string) func(method, target, body string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	_, made := control(t, d.controlHandler(), "POST", "/internal/v1/people/"+person+"/devices", `{"name":"Mac"}`)
	login, password := made["device"].(map[string]any)["login"].(string), made["password"].(string)
	return func(method, target, body string, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		req.SetBasicAuth(login, password)
		for i := 0; i+1 < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		d.serveDAV(rec, req)
		return rec
	}
}

func put(t *testing.T, file, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(content), 0o664); err != nil {
		t.Fatal(err)
	}
}

func inode(t *testing.T, file string) uint64 {
	t.Helper()
	info, err := os.Lstat(file)
	if err != nil {
		t.Fatal(err)
	}
	return info.Sys().(*syscall.Stat_t).Ino
}

func places(t *testing.T, b *browser) map[string]map[string]any {
	t.Helper()
	_, me := b.json("GET", "/api/me", nil)
	out := map[string]map[string]any{}
	for _, p := range me["places"].([]any) {
		out[p.(map[string]any)["root"].(string)] = p.(map[string]any)
	}
	return out
}

func namesIn(t *testing.T, b *browser, dir string) []string {
	t.Helper()
	code, out := b.json("GET", "/api/files?path="+dir, nil)
	if code != 200 {
		t.Fatalf("list %s: %d %v", dir, code, out)
	}
	got := []string{}
	for _, e := range out["entries"].([]any) {
		got = append(got, e.(map[string]any)["name"].(string))
	}
	return got
}

func results(out map[string]any) (codes []string) {
	for _, r := range out["results"].([]any) {
		code, _ := r.(map[string]any)["error"].(string)
		codes = append(codes, code)
	}
	return codes
}

func TestLibraryValidate(t *testing.T) {
	if err := withLibrary(testConfig()).Validate(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(f *HouseholdFolder){
		"id":              func(f *HouseholdFolder) { f.ID = "../x" },
		"twice":           func(f *HouseholdFolder) { f.ID = "music" },
		"space":           func(f *HouseholdFolder) { f.Space = "elsewhere" },
		"no name":         func(f *HouseholdFolder) { f.Names = nil },
		"name with /":     func(f *HouseholdFolder) { f.Names["ru"] = "a/b" },
		"name with colon": func(f *HouseholdFolder) { f.Names["ru"] = "a:b" },
		"hidden name":     func(f *HouseholdFolder) { f.Names["en"] = ".movies" },
		"newline":         func(f *HouseholdFolder) { f.Names["en"] = "a\nb" },
		"nowhere":         func(f *HouseholdFolder) { f.At = "" },
		"place and parts": func(f *HouseholdFolder) { f.Parts = []HouseholdPart{{ID: "a", Names: inFive("A"), At: "a"}} },
		"above":           func(f *HouseholdFolder) { f.At = "a/../../b" },
		"dot":             func(f *HouseholdFolder) { f.At = "./a" },
		"absolute":        func(f *HouseholdFolder) { f.At = "/a" },
		"hidden place":    func(f *HouseholdFolder) { f.At = "a/.b" },
		"Drive's own":     func(f *HouseholdFolder) { f.At = ".youeye-drive/trash" },
		"trailing":        func(f *HouseholdFolder) { f.At = "a/" },
		"level":           func(f *HouseholdFolder) { f.Level = "admin" },
		"member":          func(f *HouseholdFolder) { f.Members = []string{"33333333"} },
		"state":           func(f *HouseholdFolder) { f.State = "gone" },
		"part above": func(f *HouseholdFolder) {
			f.At, f.Parts = "", []HouseholdPart{{ID: "a", Names: inFive("A"), At: "../a"}}
		},
		"part's name": func(f *HouseholdFolder) { f.At, f.Parts = "", []HouseholdPart{{ID: "a", Names: inFive("A?"), At: "a"}} },
		"part twice": func(f *HouseholdFolder) {
			f.At, f.Parts = "", []HouseholdPart{{ID: "a", Names: inFive("A"), At: "a"}, {ID: "a", Names: inFive("B"), At: "b"}}
		},
	} {
		c := withLibrary(testConfig())
		change(&c.Household[0])
		if err := c.Validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestLibraryPlaces(t *testing.T) {
	d, c, sub := libraryDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)

	// Anna is an admin and speaks French; Books is empty and used by nothing.
	got := places(t, anna)
	for _, root := range []string{"home", "movies", "music", "downloads", "photos", "media", "personal", "home_shared", "with-me"} {
		if got[root] == nil {
			t.Fatalf("no %s in %v", root, got)
		}
	}
	if len(got) != 9 || got["movies"]["name"] != "Movies fr" || got["movies"]["kind"] != "library" || got["movies"]["id"] != "movies" ||
		got["movies"]["icon"] != "film" || got["movies"]["apps"].([]any)[0] != "jellyfin" || got["music"]["level"] != "edit" ||
		got["media"]["kind"] != "space" || got["media"]["level"] != "view" || got["media"]["name"] != "Media fr" ||
		got["home_shared"]["kind"] != "shared" || got["movies"]["available"] != true {
		t.Fatalf("anna's places: %v", got)
	}
	parts := got["downloads"]["parts"].([]any)
	if len(parts) != 2 || parts[0].(map[string]any)["name"] != "Torrents fr" || parts[1].(map[string]any)["id"] != "usenet" {
		t.Fatalf("parts: %v", parts)
	}
	// Bob: what he is let in, View where the folder says so, no space whole.
	got = places(t, bob)
	if len(got) != 5 || got["movies"]["level"] != "edit" || got["music"]["level"] != "view" || got["downloads"] == nil || got["home"] == nil {
		t.Fatalf("bob's places: %v", got)
	}
	for _, dir := range []string{"/media", "/photos", "/personal", "/books", "/home_shared"} {
		if code, _ := bob.json("GET", "/api/files?path="+dir, nil); code != 404 {
			t.Fatalf("bob sees %s: %d", dir, code)
		}
	}
	// The missing places were made, as the household's.
	info, err := os.Stat(filepath.Join(SharedPath("media"), "media", "movies"))
	if err != nil || info.Mode() != os.ModeDir|os.ModeSetgid|0o775 {
		t.Fatalf("the place made: %v %v", info, err)
	}
	if uid, gid := owner(info); uid != HouseholdUID || gid != HouseholdGID {
		t.Fatalf("made for %d:%d", uid, gid)
	}
	if _, err := os.Lstat(filepath.Join(SharedPath("media"), "books")); err == nil {
		t.Fatal("a folder nothing uses was made")
	}
	// Books holds something again: shown, with no apps.
	put(t, filepath.Join(SharedPath("media"), "books", "a.epub"), "x")
	if got := places(t, bob)["books"]; got == nil || got["apps"] != nil {
		t.Fatalf("an unused folder with files: %v", got)
	}
	// A person taken off a folder's list, and a folder of nobody.
	c.Household[0].Members, c.Household[1].Members = []string{annaID}, []string{}
	applyConfig(t, d, c)
	if got := places(t, bob); got["movies"] != nil || got["music"] != nil {
		t.Fatalf("bob off the list: %v", got)
	}
	if got := places(t, anna); got["movies"] == nil || got["music"] != nil {
		t.Fatalf("anna: %v", got)
	}
}

// A folder's id that is already something else's name on the pages.
func TestLibraryRootNames(t *testing.T) {
	c := withLibrary(testConfig())
	c.Shared = append(c.Shared, SharedFolder{Group: "music", Members: []string{annaID}})
	for i, id := range []string{"home", "apps", "with-me"} {
		c.Household = append(c.Household, HouseholdFolder{ID: id, Names: inFive("X"), Space: "media", At: "x" + string(rune('0'+i)),
			Access: "edit", State: "in-use"})
	}
	var roots, shown []string
	for _, l := range c.LibraryFor(c.People[0]) {
		roots, shown = append(roots, l.Root), append(shown, l.Name)
	}
	if want := "apps_folder books downloads home_folder movies music_folder photos with-me_folder"; strings.Join(roots, " ") != want {
		t.Fatalf("roots: %v", roots)
	}
	if shown[0] != "X" || shown[3] != "X (2)" || shown[7] != "X (3)" {
		t.Fatalf("equal names: %v", shown)
	}
	if got := numberedNames([]string{"A", "a", "a (2)", "A"}); !slices.Equal(got, []string{"A", "a (3)", "a (2)", "A (4)"}) {
		t.Fatalf("numbers: %v", got)
	}
}

func TestLibraryLinkNotServed(t *testing.T) {
	d, _, sub := libraryDrive(t)
	media := SharedPath("media")
	put(t, filepath.Join(HomePath(annaID), "secret.txt"), "secret")
	_ = os.RemoveAll(filepath.Join(media, "media"))
	_ = os.RemoveAll(filepath.Join(media, "music"))
	_ = os.RemoveAll(filepath.Join(media, "down"))
	_ = os.Mkdir(filepath.Join(media, "real"), 0o775)
	_ = os.Mkdir(filepath.Join(media, "real", "movies"), 0o775)
	for link, to := range map[string]string{"media": "real", "music": HomePath(annaID), "down": "real"} {
		if err := os.Symlink(to, filepath.Join(media, link)); err != nil {
			t.Fatal(err)
		}
	}
	b := signIn(t, d, sub, bobID)
	for _, dir := range []string{"/movies", "/music", "/downloads/Usenet%20de"} {
		if code, out := b.json("GET", "/api/files?path="+dir, nil); code != 503 {
			t.Fatalf("%s behind a link: %d %v", dir, code, out)
		}
	}
	if got := namesIn(t, b, "/downloads"); !slices.Equal(got, []string{"Torrents de"}) {
		t.Fatalf("the parts that are served: %v", got)
	}
	if got := places(t, b)["movies"]; got["available"] != false {
		t.Fatalf("the place: %v", got)
	}
}

// Folder and part tops are where apps mount them: only what is inside can be changed.
func TestLibraryTopsStay(t *testing.T) {
	d, _, sub := libraryDrive(t)
	b, dav := signIn(t, d, sub, annaID), davAs(t, d, annaID)
	for _, top := range []string{"/movies", "/downloads", "/downloads/Torrents fr"} {
		if _, out := b.json("POST", "/api/delete", map[string]any{"paths": []string{top}}); results(out)[0] != "top" {
			t.Fatalf("delete %s: %v", top, out)
		}
		if code, out := b.json("POST", "/api/rename", map[string]any{"path": top, "name": "x"}); code != 403 {
			t.Fatalf("rename %s: %d %v", top, code, out)
		}
		if _, out := b.json("POST", "/api/move", map[string]any{"paths": []string{top}, "to": "/home"}); results(out)[0] != "top" {
			t.Fatalf("move %s: %v", top, out)
		}
	}
	// A folder with parts takes nothing beside them.
	for call, body := range map[string]map[string]any{"folders": {"path": "/downloads/new"}, "uploads": {"path": "/downloads", "name": "x", "size": 1},
		"copy": {"paths": []string{"/home"}, "to": "/downloads"}} {
		if code, out := b.json("POST", "/api/"+call, body); code != 403 && code != 404 {
			t.Fatalf("%s: %d %v", call, code, out)
		}
	}
	for _, top := range []string{"/dav/Biblioth%C3%A8que", "/dav/Biblioth%C3%A8que/Movies%20fr", "/dav/Biblioth%C3%A8que/Downloads%20fr",
		"/dav/Biblioth%C3%A8que/Downloads%20fr/Torrents%20fr"} {
		if rec := dav("DELETE", top, ""); rec.Code != 403 {
			t.Fatalf("DELETE %s: %d", top, rec.Code)
		}
		if rec := dav("MOVE", top, "", "Destination", "https://example.com/dav/home/x"); rec.Code != 403 {
			t.Fatalf("MOVE %s: %d", top, rec.Code)
		}
	}
	for _, name := range []string{"/dav/new", "/dav/Biblioth%C3%A8que/new", "/dav/Biblioth%C3%A8que/Downloads%20fr/new"} {
		if rec := dav("PUT", name, "x"); rec.Code != 403 {
			t.Fatalf("PUT %s: %d", name, rec.Code)
		}
		if rec := dav("MKCOL", name, ""); rec.Code != 403 {
			t.Fatalf("MKCOL %s: %d", name, rec.Code)
		}
	}
}

func TestLibraryLevels(t *testing.T) {
	d, _, sub := libraryDrive(t)
	anna, bob, dav := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID), davAs(t, d, bobID)
	song := filepath.Join(SharedPath("media"), "music", "a.mp3")
	put(t, song, "la")
	put(t, filepath.Join(HomePath(bobID), "b.txt"), "b")

	if code, out := bob.json("GET", "/api/files?path=/music", nil); code != 200 || out["write"] != false {
		t.Fatalf("bob looks: %d %v", code, out)
	}
	if rec := bob.do("GET", "/api/download?path=/music/a.mp3", nil); rec.Code != 200 || rec.Body.String() != "la" {
		t.Fatalf("bob downloads: %d", rec.Code)
	}
	// View: every change is refused, on the pages and over WebDAV; a copy out of it is not a change.
	for call, body := range map[string]map[string]any{"folders": {"path": "/music/new"}, "rename": {"path": "/music/a.mp3", "name": "b.mp3"},
		"uploads": {"path": "/music", "name": "x", "size": 1}, "copy": {"paths": []string{"/home/b.txt"}, "to": "/music"},
		"move": {"paths": []string{"/home/b.txt"}, "to": "/music"}} {
		if code, out := bob.json("POST", "/api/"+call, body); code != 403 {
			t.Fatalf("%s: %d %v", call, code, out)
		}
	}
	for call, body := range map[string]map[string]any{"delete": {"paths": []string{"/music/a.mp3"}},
		"move": {"paths": []string{"/music/a.mp3"}, "to": "/home"}} {
		if _, out := bob.json("POST", "/api/"+call, body); results(out)[0] != "forbidden" {
			t.Fatalf("%s: %v", call, out)
		}
	}
	if _, out := bob.json("POST", "/api/copy", map[string]any{"paths": []string{"/music/a.mp3"}, "to": "/home"}); results(out)[0] != "" {
		t.Fatalf("a copy out of it: %v", out)
	}
	const music = "/dav/Bibliothek/Music%20de/"
	for _, tc := range [][]string{{"PUT", music + "x"}, {"PUT", music + "a.mp3"}, {"DELETE", music + "a.mp3"}, {"MKCOL", music + "d"},
		{"MOVE", music + "a.mp3", "https://example.com" + music + "b.mp3"}, {"MOVE", music + "a.mp3", "https://example.com/dav/home/b.mp3"},
		{"COPY", "/dav/home/b.txt", "https://example.com" + music + "b.txt"}, {"LOCK", music + "x"}, {"LOCK", music + "a.mp3"}, {"PROPPATCH", music + "a.mp3"}} {
		headers := []string{}
		if len(tc) == 3 {
			headers = []string{"Destination", tc[2]}
		}
		if rec := dav(tc[0], tc[1], "x", headers...); rec.Code != 403 {
			t.Fatalf("%s %s: %d", tc[0], tc[1], rec.Code)
		}
	}
	if raw, _ := os.ReadFile(song); string(raw) != "la" {
		t.Fatalf("the song: %q", raw)
	}
	if rec := dav("PUT", "/dav/Bibliothek/Movies%20de/x.mkv", "film"); rec.Code != 201 {
		t.Fatalf("Can edit over WebDAV: %d", rec.Code)
	}
	// An admin may change it, but not a space whole.
	if code, out := anna.json("POST", "/api/folders", map[string]any{"path": "/music/new"}); code != 201 {
		t.Fatalf("an admin's change: %d %v", code, out)
	}
	put(t, filepath.Join(SharedPath("media"), "loose.txt"), "loose")
	if got := namesIn(t, anna, "/media"); !slices.Contains(got, "loose.txt") || !slices.Contains(got, "music") {
		t.Fatalf("everything in the space: %v", got)
	}
	for call, body := range map[string]map[string]any{"folders": {"path": "/media/new"}, "rename": {"path": "/media/loose.txt", "name": "b"},
		"uploads": {"path": "/media", "name": "x", "size": 1}} {
		if code, out := anna.json("POST", "/api/"+call, body); code != 403 {
			t.Fatalf("%s in a space: %d %v", call, code, out)
		}
	}
	if _, out := anna.json("POST", "/api/delete", map[string]any{"paths": []string{"/media/loose.txt"}}); results(out)[0] != "forbidden" {
		t.Fatalf("delete in a space: %v", out)
	}
}

func TestLibraryUploadEndsWithTheRight(t *testing.T) {
	d, c, sub := libraryDrive(t)
	bob := signIn(t, d, sub, bobID)
	code, out := bob.json("POST", "/api/uploads", map[string]any{"path": "/downloads/Usenet de", "name": "x.bin", "size": 3})
	if code != 201 {
		t.Fatalf("start: %d %v", code, out)
	}
	id := out["id"].(string)
	if _, err := os.Stat(filepath.Join(SharedPath("media"), uploadsDir, id[strings.Index(id, ".")+1:]+".part")); err != nil {
		t.Fatalf("the part is not in the space's own Drive folder: %v", err)
	}
	if rec := bob.do("PUT", "/api/uploads/"+id, strings.NewReader("abc"), "Upload-Offset", "0"); rec.Code != 200 {
		t.Fatalf("piece: %d %s", rec.Code, rec.Body)
	}
	c.Household[2].Level = "view"
	applyConfig(t, d, c)
	if code, _ := bob.json("POST", "/api/uploads/"+id+"/finish", nil); code != 403 {
		t.Fatalf("finish on View: %d", code)
	}
	c.Household[2].Level = "edit"
	applyConfig(t, d, c)
	if code, out := bob.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || out["path"] != "/downloads/Usenet de/x.bin" {
		t.Fatalf("finish: %d %v", code, out)
	}
	if raw, _ := os.ReadFile(filepath.Join(SharedPath("media"), "down", "usenet", "x.bin")); string(raw) != "abc" {
		t.Fatalf("the file: %q", raw)
	}
}

func TestLibraryTrashAndMoves(t *testing.T) {
	d, _, sub := libraryDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	media := SharedPath("media")
	film, song := filepath.Join(media, "media", "movies", "a.mkv"), filepath.Join(media, "music", "a.mp3")
	put(t, film, "film")
	put(t, song, "la")
	was := inode(t, film)

	if _, out := bob.json("POST", "/api/delete", map[string]any{"paths": []string{"/movies/a.mkv"}}); results(out)[0] != "" {
		t.Fatalf("delete: %v", out)
	}
	if entries, _ := os.ReadDir(filepath.Join(media, trashDir)); len(entries) != 2 {
		t.Fatalf("the space's trash: %v", entries)
	}
	if entries, _ := os.ReadDir(filepath.Join(media, "media", "movies")); len(entries) != 0 {
		t.Fatalf("left in the folder: %v", entries)
	}
	if _, out := anna.json("POST", "/api/delete", map[string]any{"paths": []string{"/music/a.mp3"}}); results(out)[0] != "" {
		t.Fatalf("delete: %v", out)
	}
	// Bob's trash has the film; the song's folder he may only look at. Neither can be reached under another folder's name.
	_, out := bob.json("GET", "/api/trash", nil)
	items := out["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["path"] != "/movies/a.mkv" || items[0].(map[string]any)["mine"] != true {
		t.Fatalf("bob's trash: %v", items)
	}
	id := items[0].(map[string]any)["id"].(string)
	entry := id[strings.LastIndex(id, "/")+1:]
	if _, out := anna.json("POST", "/api/trash/restore", map[string]any{"ids": []string{"music/" + entry, "media/" + entry}}); results(out)[0] != "not_found" || results(out)[1] != "not_found" {
		t.Fatalf("restored through another folder: %v", out)
	}
	_, out = anna.json("GET", "/api/trash", nil)
	if n := len(out["items"].([]any)); n != 2 {
		t.Fatalf("anna's trash: %v", out)
	}
	if _, out := bob.json("POST", "/api/trash/restore", map[string]any{"ids": []string{id}}); results(out)[0] != "" {
		t.Fatalf("restore: %v", out)
	}
	if inode(t, film) != was {
		t.Fatal("the restored film is another file")
	}

	// Between two folders of a space a move is a rename; to another space or a Home it is a copy.
	if _, out := bob.json("POST", "/api/move", map[string]any{"paths": []string{"/movies/a.mkv"}, "to": "/downloads/Torrents de"}); results(out)[0] != "" {
		t.Fatalf("move: %v", out)
	}
	moved := filepath.Join(media, "torrents", "a.mkv")
	if inode(t, moved) != was {
		t.Fatal("a move inside a space made a copy")
	}
	dav := davAs(t, d, annaID)
	if rec := dav("MOVE", "/dav/Biblioth%C3%A8que/Downloads%20fr/Torrents%20fr/a.mkv", "", "Destination", "https://example.com/dav/Biblioth%C3%A8que/Movies%20fr/a.mkv"); rec.Code != 201 {
		t.Fatalf("MOVE: %d", rec.Code)
	}
	if inode(t, film) != was {
		t.Fatal("a WebDAV move inside a space made a copy")
	}
	if rec := dav("MOVE", "/dav/Biblioth%C3%A8que/Movies%20fr/a.mkv", "", "Destination", "https://example.com/dav/Biblioth%C3%A8que/Photos%20fr/a.mkv"); rec.Code != 502 {
		t.Fatalf("MOVE between spaces: %d", rec.Code)
	}
	held, err := os.Open(film) // (its inode number is not given to another while it is open)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if _, out := anna.json("POST", "/api/move", map[string]any{"paths": []string{"/movies/a.mkv"}, "to": "/photos"}); results(out)[0] != "" {
		t.Fatalf("move: %v", out)
	}
	if inode(t, filepath.Join(SharedPath("personal"), "photos", "a.mkv")) == was {
		t.Fatal("a move between spaces is the same file")
	}
	if _, err := os.Lstat(film); err == nil {
		t.Fatal("the film is still where it was")
	}
}

func TestLibraryRecentAndThumbnails(t *testing.T) {
	d, c, sub := libraryDrive(t)
	d.proc = testProcesses()
	d.SmbstatusPath = filepath.Join(t.TempDir(), "smbstatus")
	if err := os.WriteFile(d.SmbstatusPath, []byte("#!/bin/sh\necho '{}'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	d.previews.dir, d.previews.wait = t.TempDir(), 20*time.Second
	c.Household[2].Working = false
	applyConfig(t, d, c)
	bob := signIn(t, d, sub, bobID)
	media := SharedPath("media")
	put(t, filepath.Join(media, "media", "movies", "poster.png"), string(picture(t, "png")))
	put(t, filepath.Join(media, "torrents", "deep", "t.bin"), "x")
	walkAll(d)
	paths(t, bob, "recent", "/downloads/Torrents de/deep/t.bin", "/movies/poster.png")
	c.Household[2].Working = true
	applyConfig(t, d, c)
	// (Anna, an admin, sees the space whole too: nothing twice.)
	anna := signIn(t, d, sub, annaID)
	paths(t, anna, "recent", "/movies/poster.png")
	paths(t, anna, "recent?in=/downloads")
	rec := bob.do("GET", "/api/thumbnail?path=/movies/poster.png&size=m", nil)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("thumbnail: %d %s", rec.Code, rec.Body)
	}
	applyConfig(t, d, c)
	if kept, _ := filepath.Glob(filepath.Join(d.previews.dir, "*", "*.jpg")); len(kept) != 1 {
		t.Fatalf("kept after a reload: %v", kept)
	}
	c.Household[0].Members = []string{annaID}
	applyConfig(t, d, c)
	if rec := bob.do("GET", "/api/thumbnail?path=/movies/poster.png&size=m", nil); rec.Code != 404 {
		t.Fatalf("thumbnail of a folder lost: %d", rec.Code)
	}
}

func TestLostAccessInTheLibrary(t *testing.T) {
	ends := func(change func(c *Config)) []int {
		after := withLibrary(testConfig())
		change(after)
		var uids []int
		for uid := range lostAccess(withLibrary(testConfig()), after).People {
			uids = append(uids, uid)
		}
		slices.Sort(uids)
		return uids
	}
	for name, tc := range map[string]struct {
		change func(c *Config)
		want   []int
	}{
		"nothing":        {func(c *Config) {}, nil},
		"off a folder":   {func(c *Config) { c.Household[0].Members = []string{annaID} }, []int{20002}},
		"made View":      {func(c *Config) { c.Household[0].Level = "view" }, []int{20001, 20002}},
		"admins stay":    {func(c *Config) { c.Household[0].Level, c.People[0].Admin = "view", true }, []int{20002}},
		"made Can edit":  {func(c *Config) { c.Household[1].Level = "edit" }, nil},
		"storage gone":   {func(c *Config) { c.Shared[0].Available = setAvailable(false) }, []int{20001, 20002}},
		"a folder more":  {func(c *Config) { c.Household[4].Members = []string{annaID, bobID} }, nil},
		"a folder gone":  {func(c *Config) { c.Household = c.Household[:4] }, []int{20001}},
		"no part of one": {func(c *Config) { c.Household[2].Parts = c.Household[2].Parts[:1] }, []int{20001, 20002}},
	} {
		if got := ends(tc.change); !slices.Equal(got, tc.want) {
			t.Errorf("%s: ends %v, want %v", name, got, tc.want)
		}
	}
	// A space that gets its first folder is no longer served whole.
	if got := lostAccess(testConfig(), withLibrary(testConfig())).People; len(got) != 2 {
		t.Fatalf("a space's first folder ends %v", got)
	}
}

// A folder with parts downloads as one zip, a folder for each.
func TestLibraryPartsZip(t *testing.T) {
	d, _, sub := libraryDrive(t)
	put(t, filepath.Join(SharedPath("media"), "torrents", "t.bin"), "x")
	b := signIn(t, d, sub, bobID)
	rec := b.do("GET", "/api/download?path=/downloads", nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Torrents de/t.bin") {
		t.Fatalf("zip: %d", rec.Code)
	}
}

// The household's part of a config of before the levels: its space's people, and the folder's own access.
func TestLibraryOlderConfig(t *testing.T) {
	c := withLibrary(testConfig())
	raw, _ := json.Marshal(c)
	raw = []byte(strings.ReplaceAll(string(raw), `"members":["`+annaID+`","`+bobID+`"]}`, `"x":1}`))
	file := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(file, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	old, err := ReadConfig(file)
	if err != nil {
		t.Fatal(err)
	}
	if old.Household[0].Members != nil {
		t.Fatal("the test's config has members")
	}
	got := map[string]bool{}
	for _, l := range old.LibraryFor(old.People[1]) {
		got[l.ID] = l.View
	}
	if len(got) != 4 || got["movies"] || !got["music"] {
		t.Fatalf("bob's Library: %v", got)
	}
}

// An admin kept from a folder of a space isn't offered the whole of it, which would show that folder.
func TestLibraryWholeForWhoSeesAll(t *testing.T) {
	d, c, sub := libraryDrive(t)
	put(t, filepath.Join(SharedPath("media"), "media/movies/film.mkv"), "film")
	anna := signIn(t, d, sub, annaID)
	if _, whole := places(t, anna)["media"]; !whole || len(namesIn(t, anna, "/media/media/movies")) != 1 {
		t.Fatal("an admin who sees every folder has the space whole")
	}
	c.Household[0].Members = []string{bobID}
	applyConfig(t, d, c)
	if _, whole := places(t, anna)["media"]; whole {
		t.Fatal("still in the places")
	}
	for _, p := range []string{"/movies", "/media", "/media/media/movies"} {
		if code, out := anna.json("GET", "/api/files?path="+p, nil); code != 404 {
			t.Fatalf("%s: %d %v", p, code, out)
		}
	}
	if code, _ := anna.json("GET", "/api/download?path=/media/media/movies/film.mkv", nil); code != 404 {
		t.Fatalf("a download: %d", code)
	}
}

// What was deleted from a space before it had Library folders, and lay beside them, is in the trash of the admin who sees
// the space whole, and in nobody else's.
func TestLibraryTrashFromBeside(t *testing.T) {
	d, c, sub := libraryDrive(t)
	folders := c.Household
	media := SharedPath("media")
	c.Household = nil
	applyConfig(t, d, c)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	put(t, filepath.Join(media, "Holiday/beach.jpg"), "beach")
	put(t, filepath.Join(media, "old.txt"), "old")
	put(t, filepath.Join(media, "media/movies/a.mkv"), "film")
	if _, out := bob.json("POST", "/api/delete", map[string]any{"paths": []string{"/media/Holiday", "/media/old.txt", "/media/media/movies/a.mkv"}}); strings.Join(results(out), "") != "" {
		t.Fatal(out)
	}
	c.Household = folders
	applyConfig(t, d, c)
	trash := func(b *browser) map[string]map[string]any {
		t.Helper()
		_, out := b.json("GET", "/api/trash", nil)
		items := map[string]map[string]any{}
		for _, item := range out["items"].([]any) {
			items[item.(map[string]any)["path"].(string)] = item.(map[string]any)
		}
		return items
	}
	if got := trash(bob); len(got) != 1 || got["/movies/a.mkv"] == nil {
		t.Fatalf("bob's trash: %v", got)
	}
	got := trash(anna)
	holiday, old, film := got["/media/Holiday"], got["/media/old.txt"], got["/movies/a.mkv"]
	if len(got) != 3 || holiday == nil || holiday["mine"] != true || old == nil || film == nil || film["mine"] != false {
		t.Fatalf("anna's trash: %v", got)
	}
	// Each is reached under the folder it is listed in only, and only by her.
	entry := strings.TrimPrefix(film["id"].(string), "movies/")
	if _, out := anna.json("POST", "/api/trash/remove", map[string]any{"ids": []string{"media/" + entry}}); results(out)[0] != "not_found" {
		t.Fatalf("a folder's item through the space: %v", out)
	}
	for _, act := range []string{"restore", "remove"} {
		if _, out := bob.json("POST", "/api/trash/"+act, map[string]any{"ids": []string{holiday["id"].(string)}}); results(out)[0] != "not_found" {
			t.Fatalf("bob: %s: %v", act, out)
		}
	}
	if _, out := anna.json("POST", "/api/trash/restore", map[string]any{"ids": []string{holiday["id"].(string)}}); results(out)[0] != "" || read(t, filepath.Join(media, "Holiday/beach.jpg")) != "beach" {
		t.Fatalf("restore: %v", out)
	}
	if _, out := anna.json("POST", "/api/trash/remove", map[string]any{"all": true}); len(results(out)) != 1 || results(out)[0] != "" {
		t.Fatalf("empty: %v", out)
	}
	if got := trash(anna); len(got) != 1 || got["/movies/a.mkv"] == nil {
		t.Fatalf("left in the trash: %v", got)
	}
}

// A folder that was deleted and is a Library folder now, or has one in it, goes back into the folder that is there.
func TestLibraryTrashFolderNowInTheLibrary(t *testing.T) {
	d, c, sub := libraryDrive(t)
	folders := c.Household
	media := SharedPath("media")
	c.Household = nil
	applyConfig(t, d, c)
	anna := signIn(t, d, sub, annaID)
	put(t, filepath.Join(media, "media/movies/a.mkv"), "film")
	put(t, filepath.Join(media, "media/movies/old/b.mkv"), "old film")
	put(t, filepath.Join(media, "media/note.txt"), "note")
	if _, out := anna.json("POST", "/api/delete", map[string]any{"paths": []string{"/media/media"}}); results(out)[0] != "" {
		t.Fatal(out)
	}
	c.Household = folders
	applyConfig(t, d, c)
	places(t, anna) // (makes the folders' places again)
	put(t, filepath.Join(media, "media/movies/a.mkv"), "new film")
	was := inode(t, filepath.Join(media, "media/movies"))
	_, out := anna.json("GET", "/api/trash", nil)
	items := out["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["path"] != "/media/media" {
		t.Fatalf("the trash: %v", items)
	}
	if _, out := anna.json("POST", "/api/trash/restore", map[string]any{"ids": []string{items[0].(map[string]any)["id"].(string)}}); results(out)[0] != "" {
		t.Fatalf("restore: %v", out)
	}
	for file, text := range map[string]string{"movies/a.mkv": "new film", "movies/a (2).mkv": "film", "movies/old/b.mkv": "old film", "note.txt": "note"} {
		if got := read(t, filepath.Join(media, "media", file)); got != text {
			t.Errorf("%s: %q", file, got)
		}
	}
	if inode(t, filepath.Join(media, "media/movies")) != was {
		t.Error("the place an app has mounted is another folder now")
	}
	if _, out := anna.json("GET", "/api/trash", nil); len(out["items"].([]any)) != 0 {
		t.Fatalf("left in the trash: %v", out)
	}
}

// What was in a Library folder never becomes the admin's to delete for good, though the folder can't be opened now.
func TestLibraryTrashOfFolderGone(t *testing.T) {
	d, _, sub := libraryDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	media := SharedPath("media")
	put(t, filepath.Join(media, "books/a.epub"), "book")
	put(t, filepath.Join(media, "media/movies/a.mkv"), "film")
	if _, out := bob.json("POST", "/api/delete", map[string]any{"paths": []string{"/books/a.epub", "/movies/a.mkv"}}); strings.Join(results(out), "") != "" {
		t.Fatal(out)
	}
	for _, dir := range []string{"books", "media/movies"} {
		if err := os.Remove(filepath.Join(media, dir)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("../music", filepath.Join(media, "media/movies")); err != nil {
		t.Fatal(err)
	}
	if _, out := anna.json("POST", "/api/trash/remove", map[string]any{"all": true}); len(results(out)) != 0 {
		t.Fatalf("anna emptied bob's: %v", out)
	}
	_, out := bob.json("GET", "/api/trash", nil)
	items := out["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["path"] != "/books/a.epub" || items[0].(map[string]any)["place"] != "Books de" {
		t.Fatalf("bob's trash: %v", items)
	}
	paths(t, bob, "recent")
	if _, out := bob.json("POST", "/api/trash/restore", map[string]any{"ids": []string{items[0].(map[string]any)["id"].(string)}}); results(out)[0] != "" || read(t, filepath.Join(media, "books/a.epub")) != "book" {
		t.Fatalf("restore: %v", out)
	}
}

// The last file deleted from a folder no app uses any more takes the folder off the list, and can still be restored.
func TestLibraryUnusedFolderTrash(t *testing.T) {
	d, _, sub := libraryDrive(t)
	bob := signIn(t, d, sub, bobID)
	book := filepath.Join(SharedPath("media"), "books", "a.epub")
	put(t, book, "book")
	if places(t, bob)["books"] == nil {
		t.Fatal("an unused folder with a file is not shown")
	}
	if _, out := bob.json("POST", "/api/delete", map[string]any{"paths": []string{"/books/a.epub"}}); results(out)[0] != "" {
		t.Fatal(out)
	}
	if places(t, bob)["books"] != nil {
		t.Fatal("an empty unused folder is shown")
	}
	if code, _ := bob.json("GET", "/api/files?path=/books", nil); code != 404 {
		t.Fatalf("an empty unused folder opens: %d", code)
	}
	_, out := bob.json("GET", "/api/trash", nil)
	items := out["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["place"] != "Books de" {
		t.Fatalf("the trash: %v", items)
	}
	if _, out := bob.json("POST", "/api/trash/restore", map[string]any{"ids": []string{items[0].(map[string]any)["id"].(string)}}); results(out)[0] != "" || read(t, book) != "book" {
		t.Fatalf("restore: %v", out)
	}
	if places(t, bob)["books"] == nil {
		t.Fatal("not shown again")
	}
}

// A folder with parts is there while one of them is.
func TestLibraryOnePartGone(t *testing.T) {
	d, c, sub := libraryDrive(t)
	put(t, filepath.Join(SharedPath("media"), "torrents/a"), "a")
	if err := os.RemoveAll(filepath.Join(SharedPath("media"), "down")); err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(SharedPath("media"), "down"), "a file where the folder should be")
	applyConfig(t, d, c)
	p := places(t, signIn(t, d, sub, annaID))["downloads"]
	parts, _ := p["parts"].([]any)
	if p["available"] != true || p["unavailable"] == true || len(parts) != 2 ||
		parts[0].(map[string]any)["unavailable"] != nil || parts[1].(map[string]any)["unavailable"] != true {
		t.Fatalf("one part gone: %v", p)
	}
}

// A WebDAV lock holds under the folder's old address too.
func TestLockUnderTheOldName(t *testing.T) {
	d, _, _ := libraryDrive(t)
	put(t, filepath.Join(HomePath(bobID), "x.txt"), "x")
	bob := davAs(t, d, bobID)
	for _, names := range [][2]string{{"/dav/Home/x.txt", "/dav/HOME/x.txt"}, {"/dav/home/x.txt", "/dav/Home/x.txt"}} {
		rec := bob("LOCK", names[0], lockBody)
		token := rec.Header().Get("Lock-Token")
		if rec.Code != 200 || token == "" {
			t.Fatalf("lock %s: %d", names[0], rec.Code)
		}
		if rec := bob("PUT", names[1], "y"); rec.Code != 423 {
			t.Fatalf("a change of %s under a lock on %s: %d", names[1], names[0], rec.Code)
		}
		if rec := bob("PUT", names[1], "y", "If", "("+token+")"); rec.Code >= 300 {
			t.Fatalf("with the lock's token: %d", rec.Code)
		}
		if rec := bob("UNLOCK", names[1], "", "Lock-Token", token); rec.Code != 204 {
			t.Fatalf("unlock: %d", rec.Code)
		}
	}
}

// Drive's own folders are found however a computer writes the accents in their names: a Mac may send a letter and its
// mark apart. They are one place, for a lock too.
func TestLibraryNamesInBothForms(t *testing.T) {
	d, c, _ := libraryDrive(t)
	c.Household[0].Names = map[string]string{"en": "Videos", "fr": "Vid\u00e9os"}
	applyConfig(t, d, c)
	dav := davAs(t, d, annaID) // (she speaks French)
	at := func(form norm.Form, rest string) string {
		return (&url.URL{Path: form.String("/dav/Biblioth\u00e8que/Vid\u00e9os") + rest}).EscapedPath()
	}
	for _, form := range []norm.Form{norm.NFC, norm.NFD} {
		for _, dir := range []string{"/dav/Biblioth\u00e8que", "/dav/Biblioth\u00e8que/Vid\u00e9os"} {
			if rec := dav("PROPFIND", (&url.URL{Path: form.String(dir)}).EscapedPath(), "", "Depth", "1"); rec.Code != 207 {
				t.Fatalf("PROPFIND %+q: %d", form.String(dir), rec.Code)
			}
		}
		if rec := dav("PUT", at(form, "/film.txt"), "made"); rec.Code != 201 && rec.Code != 204 {
			t.Fatalf("PUT in form %d: %d", form, rec.Code)
		}
		if rec := dav("GET", at(form, "/film.txt"), ""); rec.Code != 200 || rec.Body.String() != "made" {
			t.Fatalf("GET in form %d: %d %q", form, rec.Code, rec.Body)
		}
	}
	// Locked by one form, it is locked by the other.
	if rec := dav("LOCK", at(norm.NFC, "/film.txt"), lockBody); rec.Code != 200 {
		t.Fatalf("LOCK: %d", rec.Code)
	}
	if rec := dav("PUT", at(norm.NFD, "/film.txt"), "over it"); rec.Code != http.StatusLocked {
		t.Fatalf("PUT on a locked file by its other form: %d", rec.Code)
	}
	// Two folders that differ only in that: each is found by its own.
	n := &node{made: true, items: []*node{{name: "\u00e9"}, {name: "e\u0301"}}}
	for _, c := range n.items {
		if got := n.child(c.name); got != c {
			t.Fatalf("%+q is %+q", c.name, got.name)
		}
	}
}
