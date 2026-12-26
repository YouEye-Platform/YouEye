package drive

import (
	"bytes"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/youeye-platform/YouEye/api/internal/blank"
)

func document(b *browser, folder, name, kind string) (int, map[string]any) {
	b.t.Helper()
	return b.json("POST", "/api/documents", map[string]string{"folder": folder, "name": name, "type": kind})
}

func blankOf(t *testing.T, kind, language string) string {
	t.Helper()
	raw, ok := blank.Make(kind, language)
	if !ok {
		t.Fatalf("no blank %s", kind)
	}
	return string(raw)
}

func TestNewDocuments(t *testing.T) {
	d, _, sub := libraryDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	for _, kind := range blank.Types() {
		code, out := document(anna, "/home", "Plan", kind)
		if code != 201 || out["path"] != "/home/Plan."+kind {
			t.Fatalf("%s: %d %v", kind, code, out)
		}
		if got := readFile(t, home+"/Plan."+kind); got != blankOf(t, kind, "fr") {
			t.Fatalf("%s: %d bytes, not the French one", kind, len(got))
		}
	}
	// The owner and the mode of any file made there.
	postOK(t, anna, "uploads/"+postOK(t, anna, "uploads", map[string]any{"path": "/home", "name": "other.txt", "size": 0})["id"].(string)+"/finish", nil)
	made, _ := os.Stat(home + "/Plan.docx")
	other, _ := os.Stat(home + "/other.txt")
	if mu, mg := owner(made); made.Mode() != other.Mode() || func() bool { ou, og := owner(other); return mu != ou || mg != og }() {
		t.Fatalf("a document's rights %v, a sent file's %v", made.Mode(), other.Mode())
	}
	if left, _ := filepath.Glob(home + "/" + uploadsDir + "/*.part"); len(left) != 0 {
		t.Fatalf("left behind: %v", left)
	}
	// The ending is put back; a text file may have any text ending.
	for name, want := range map[string]string{"Letter.odt": "Letter.odt.docx", "Fees.DOCX": "Fees.DOCX", "v1.2": "v1.2.docx", "dot.": "dot.docx"} {
		if code, out := document(anna, "/home", name, "docx"); code != 201 && name != "dot." || code == 201 && out["path"] != "/home/"+want {
			t.Fatalf("%s: %d %v", name, code, out)
		}
	}
	if code, out := document(anna, "/home", "notes.md", "txt"); code != 201 || out["path"] != "/home/notes.md" {
		t.Fatalf("notes.md: %d %v", code, out)
	}

	// In a Library folder, a folder in it, one shared to edit, and one of several parts' own folders.
	if err := os.MkdirAll(SharedPath("media")+"/media/movies/Lists", 0o777); err != nil {
		t.Fatal(err)
	}
	put(t, home+"/Trip/a.txt", "a")
	put(t, home+"/Look/a.txt", "a")
	trip := "/with-me/" + share(t, anna, "/home/Trip", "", map[string]string{bobID: "edit"}) + "/Trip"
	look := "/with-me/" + share(t, anna, "/home/Look", "", map[string]string{bobID: "view"}) + "/Look"
	for _, folder := range []string{"/movies", "/movies/Lists", trip} {
		if code, out := document(bob, folder, "New", "txt"); code != 201 || out["path"] != folder+"/New.txt" {
			t.Fatalf("%s: %d %v", folder, code, out)
		}
	}
	if info, err := os.Stat(home + "/Trip/New.txt"); err != nil {
		t.Fatal(err)
	} else if uid, _ := owner(info); uid != func() int { u, _ := owner(made); return u }() {
		t.Fatalf("a new file in a shared folder is not its owner's: %d", uid)
	}
	for _, c := range []struct {
		folder, name, kind string
		code               int
		want               string
	}{
		{"/home", "Plan.docx", "docx", 409, "exists"},
		{"/home", "Plan", "docx", 409, "exists"},
		{"/home", "Plan", "pdf", 400, "bad_request"},
		{"/home", "a/b", "docx", 400, "bad_name"},
		{"/home", "", "docx", 400, "bad_name"},
		{"/home", strings.Repeat("a", 300), "docx", 400, "bad_name"},
		{"/home/nowhere", "Plan", "docx", 404, "not_found"},
		{"/home/other.txt", "Plan", "docx", 404, "not_found"},
		{"", "Plan", "docx", 404, "not_found"},
		{"/", "Plan", "docx", 0, ""},
		{"/music", "Plan", "docx", 403, "forbidden"},
		{look, "Plan", "docx", 403, "forbidden"},
		{"/downloads", "Plan", "docx", 0, ""},
		{"/with-me", "Plan", "docx", 0, ""},
	} {
		b := bob
		if strings.HasPrefix(c.folder, "/home") {
			b = anna
		}
		code, out := document(b, c.folder, c.name, c.kind)
		if code == 201 || c.code != 0 && code != c.code || c.want != "" && out["error"] != c.want {
			t.Fatalf("%s in %q: %d %v", c.name, c.folder, code, out)
		}
		// What mkdir says of the same place is what it says.
		if c.code == 0 {
			if as, said := b.json("POST", "/api/folders", map[string]string{"path": strings.TrimSuffix(c.folder, "/") + "/Plan.docx"}); as != code || said["error"] != out["error"] {
				t.Fatalf("%s: %d %v, a folder there: %d %v", c.folder, code, out, as, said)
			}
		}
	}
	unmountedInTests[HomePath(bobID)] = true
	defer delete(unmountedInTests, HomePath(bobID))
	if code, out := document(bob, "/home", "Plan", "docx"); code != 503 || out["error"] != "storage_missing" {
		t.Fatalf("no storage: %d %v", code, out)
	}
	if rec := anna.do("POST", "/api/documents", strings.NewReader(`{"folder":"/home","name":"x","type":"txt"}`), "X-Drive-CSRF", ""); rec.Code != 403 {
		t.Fatalf("without the page's word: %d", rec.Code)
	}
}

func TestNewDocumentInAnApp(t *testing.T) {
	d, _, _, sub := appsDrive(t)
	b := signIn(t, d, sub, annaID)
	_, me := b.json("GET", "/api/me", nil)
	apps := "/" + me["apps_root"].(string)
	for _, folder := range []string{apps, apps + "/Cloud"} {
		if code, out := document(b, folder, "Plan", "docx"); code != 403 || out["error"] != "forbidden" {
			t.Fatalf("in %s: %d %v", folder, code, out)
		}
	}
}

// Two at once with one name: one file, and the other is told.
func TestNewDocumentsAtOnce(t *testing.T) {
	d, _, sub := webDrive(t)
	b := signIn(t, d, sub, annaID)
	for round := range 10 {
		codes := make([]int, 4)
		var wg sync.WaitGroup
		for i := range codes {
			wg.Add(1)
			go func() {
				defer wg.Done()
				codes[i], _ = document(b, "/home", "Plan "+strconv.Itoa(round), "docx")
			}()
		}
		wg.Wait()
		slices.Sort(codes)
		if !slices.Equal(codes, []int{201, 409, 409, 409}) {
			t.Fatalf("answers: %v", codes)
		}
	}
}

// A blank that is saved over leaves nothing in the trash, whoever saves it and after Drive starts again. Anything else
// does.
func TestBlankLeavesNoTrash(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	c.People[1].Language = "de"
	apply(t, d, c)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	save := func(b *browser, file, app, text string) {
		t.Helper()
		o := openIn(t, b, file, app)
		if rec := b.do("PUT", linkOf(t, o, "from"), strings.NewReader(text), fromDiagrams...); rec.Code != 204 {
			t.Fatalf("save %s: %d %s", file, rec.Code, rec.Body)
		}
	}
	document(anna, "/media", "Empty", "txt")
	d.opens, d.stars = openStore{}, starStore{} // (Drive starts again)
	apply(t, d, c)
	save(anna, "/media/Empty.txt", "diagrams", "one")
	if got := earlierVersions(t, anna); len(got) != 0 {
		t.Fatalf("an empty file in the trash: %v", got)
	}
	save(anna, "/media/Empty.txt", "diagrams", "three")
	if got := earlierVersions(t, anna); !slices.Equal(got, []int{3}) {
		t.Fatalf("the next opening kept %v", got)
	}

	// An office app, and the other person: the document is in the first one's language.
	app := wopiClient{t: t, d: d, from: officeAddr}
	office := func(b *browser, file, text string) {
		t.Helper()
		o := openIn(t, b, file, "office")
		src := wopiSrc(t, o).String()
		app.call("POST", src, o.Token, "", "X-WOPI-Override", "LOCK", "X-WOPI-Lock", "it")
		if rec := app.call("POST", src+"/contents", o.Token, text, "X-WOPI-Override", "PUT", "X-WOPI-Lock", "it"); rec.Code != 200 {
			t.Fatalf("save %s: %d %s", file, rec.Code, rec.Body)
		}
		app.call("POST", src, o.Token, "", "X-WOPI-Override", "UNLOCK", "X-WOPI-Lock", "it")
	}
	before := len(earlierVersions(t, anna))
	document(anna, "/media", "Letter", "docx")
	office(bob, "/media/Letter.docx", "written")
	if got := earlierVersions(t, anna); len(got) != before || readFile(t, SharedPath("media")+"/Letter.docx") != "written" {
		t.Fatalf("a blank in the trash: %v", got)
	}
	// One byte of somebody's own, and it is kept.
	raw := []byte(blankOf(t, "docx", "en"))
	raw[len(raw)/2] ^= 1
	if err := os.WriteFile(SharedPath("media")+"/Mine.docx", raw, 0o666); err != nil {
		t.Fatal(err)
	}
	office(bob, "/media/Mine.docx", "written")
	if got := earlierVersions(t, anna); len(got) != before+1 || !slices.Contains(got, len(raw)) {
		t.Fatalf("a changed document: %v", got)
	}
}

func editText(t *testing.T, b *browser, file string) (Opened, int, string) {
	t.Helper()
	code, out := b.json("POST", "/api/open", map[string]any{"path": file, "text": true})
	s := func(key string) string { v, _ := out[key].(string); return v }
	write, _ := out["write"].(bool)
	return Opened{ID: s("id"), Kind: s("kind"), File: s("file"), URL: s("url"), Write: write}, code, s("error")
}

func TestTextEditor(t *testing.T) {
	d, c, sub := libraryDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	file := HomePath(annaID) + "/notes.md"
	placeFile(t, file, "one")
	o, code, _ := editText(t, anna, "/home/notes.md")
	if code != 200 || o.Kind != "text" || !o.Write || !strings.HasPrefix(o.File, "/open/") || o.URL != "" {
		t.Fatalf("opened: %d %+v", code, o)
	}
	rec := anna.do("GET", o.File, nil)
	tag := rec.Header().Get("ETag")
	if rec.Code != 200 || rec.Body.String() != "one" || tag == "" {
		t.Fatalf("read: %d %s", rec.Code, rec.Body)
	}
	save := func(text string, want int) {
		t.Helper()
		rec := anna.do("PUT", o.File, strings.NewReader(text), "If-Match", tag)
		if rec.Code != want {
			t.Fatalf("save %q: %d %s", text, rec.Code, rec.Body)
		}
		if want == http.StatusNoContent {
			tag = rec.Header().Get("ETag")
		}
	}
	save("two two", 204)
	save("three", 204)
	if got := earlierVersions(t, anna); !slices.Equal(got, []int{3}) || readFile(t, file) != "three" {
		t.Fatalf("once per opening: %v", got)
	}
	// Drive starts again, and a config without any app is read: it is open all the same.
	d.opens = openStore{}
	apply(t, d, c)
	save("four", 204)
	// Changed somewhere else: nothing is written over it.
	placeFile(t, file, "from the computer")
	save("five", 412)
	if readFile(t, file) != "from the computer" {
		t.Fatal("written over")
	}
	// No other site may use the link.
	if rec := anna.do("GET", o.File, nil, "Origin", diagramOrigin); rec.Code != 403 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("from an app: %d", rec.Code)
	}
	anna.json("POST", "/api/open/"+o.ID+"/end", nil)
	if rec := anna.do("GET", o.File, nil); rec.Code != 404 {
		t.Fatalf("after closing: %d", rec.Code)
	}

	// What it does not open.
	put(t, SharedPath("media")+"/music/list.txt", "a song")
	placeFile(t, HomePath(annaID)+"/a.docx", "x")
	if err := os.WriteFile(HomePath(annaID)+"/long.log", bytes.Repeat([]byte("a"), textMax+1), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		b          *browser
		file, want string
	}{{bob, "/music/list.txt", "forbidden"}, {anna, "/home/a.docx", "type_not_opened"}, {anna, "/home/long.log", "too_large"}, {anna, "/home/none.txt", "not_found"}, {bob, "/home/notes.md", "not_found"}} {
		if _, code, said := editText(t, c.b, c.file); code == 200 || said != c.want {
			t.Fatalf("%s: %d %s", c.file, code, said)
		}
	}
	// Somebody who may only look from now on saves nothing more.
	put(t, SharedPath("media")+"/media/movies/list.txt", "a film")
	o, _, _ = editText(t, bob, "/movies/list.txt")
	c.Household[0].Access, c.Household[0].UsedBy = "read", nil
	apply(t, d, c)
	if rec := bob.do("PUT", o.File, strings.NewReader("mine")); rec.Code != 403 || readFile(t, SharedPath("media")+"/media/movies/list.txt") != "a film" {
		t.Fatalf("a save without the right: %d", rec.Code)
	}
	// Someone who is gone.
	c.People = c.People[:1]
	c.Shared[0].Members = []string{annaID}
	for i := range c.Household {
		c.Household[i].Members = nil
	}
	apply(t, d, c)
	if rec := bob.do("GET", o.File, nil); rec.Code != 404 {
		t.Fatalf("of someone who is gone: %d", rec.Code)
	}
}

// A text file an office app has locked is not opened to be changed, and one it locks meanwhile is not saved.
func TestTextEditorAndOfficeLock(t *testing.T) {
	d, c, sub, office := openDrive(t)
	office.extra = `<action name="edit" ext="csv" urlsrc="http://10.76.0.194/calc/edit?&lt;ui=UI_LLCC&amp;&gt;&lt;wopisrc=WOPI_SOURCE&amp;&gt;&amp;"/>`
	apply(t, d, c)
	b := signIn(t, d, sub, annaID)
	file := HomePath(annaID) + "/table.csv"
	placeFile(t, file, "a,b")
	o, code, _ := editText(t, b, "/home/table.csv")
	if code != 200 {
		t.Fatal(code)
	}
	theirs := openIn(t, b, "/home/table.csv", "office")
	app := wopiClient{t: t, d: d, from: officeAddr}
	app.call("POST", wopiSrc(t, theirs).String(), theirs.Token, "", "X-WOPI-Override", "LOCK", "X-WOPI-Lock", "it")
	if rec := b.do("PUT", o.File, strings.NewReader("c")); rec.Code != 409 || !strings.Contains(rec.Body.String(), "open_in_office") || readFile(t, file) != "a,b" {
		t.Fatalf("a save under a lock: %d %s", rec.Code, rec.Body)
	}
	if _, code, said := editText(t, b, "/home/table.csv"); code != 409 || said != "open_in_office" {
		t.Fatalf("opened under a lock: %d %s", code, said)
	}
}

// The sidebar's branches: the same folders as the full list, and nothing in them is looked at.
func TestFoldersOnly(t *testing.T) {
	folders := func(b *browser, at string) []string {
		t.Helper()
		code, out := b.json("GET", "/api/files?folders=1&path="+strings.ReplaceAll(at, " ", "%20"), nil)
		if code != 200 || out["path"] == "" {
			t.Fatalf("%s: %d %v", at, code, out)
		}
		names := []string{}
		for _, f := range out["folders"].([]any) {
			f := f.(map[string]any)
			if len(f) != 1 {
				t.Fatalf("more than a name: %v", f)
			}
			names = append(names, f["name"].(string))
		}
		return names
	}
	full := func(b *browser, at string) []string {
		t.Helper()
		_, out := b.json("GET", "/api/files?path="+strings.ReplaceAll(at, " ", "%20"), nil)
		names := []string{}
		for _, e := range out["entries"].([]any) {
			if e := e.(map[string]any); e["dir"] == true {
				names = append(names, e["name"].(string))
			}
		}
		return names
	}
	d, c, sub := libraryDrive(t)
	anna := signIn(t, d, sub, annaID)
	home := HomePath(annaID)
	for _, dir := range []string{"b", "A", ".hidden", "Trip/in"} {
		if err := os.MkdirAll(home+"/"+dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	placeFile(t, home+"/file.txt", "x")
	if err := os.Symlink(home+"/b", home+"/link"); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"/torrents/Linux", "/down/usenet", "/media/movies/Old"} {
		if err := os.MkdirAll(SharedPath("media")+dir, 0o777); err != nil {
			t.Fatal(err)
		}
	}
	for at, want := range map[string]int{"/home": 3, "/home/Trip": 1, "/home/b": 0, "/downloads": 2, "/downloads/Torrents fr": 1, "/movies": 1} {
		if got := folders(anna, at); !slices.Equal(got, full(anna, at)) || len(got) != want {
			t.Fatalf("%s: %q, the full list has %q", at, got, full(anna, at))
		}
	}
	// The parts of a Library folder stand as the box names them, not by name.
	slices.Reverse(c.Household[2].Parts)
	applyConfig(t, d, c)
	if got := folders(anna, "/downloads"); !slices.Equal(got, []string{"Usenet fr", "Torrents fr"}) || !slices.Equal(got, full(anna, "/downloads")) {
		t.Fatalf("%q, the full list has %q", got, full(anna, "/downloads"))
	}
	for at, want := range map[string]string{"/home/file.txt": "not_found", "/home/none": "not_found", "/home/link": "", "/nowhere": "not_found"} {
		if code, out := anna.json("GET", "/api/files?folders=1&path="+at, nil); code == 200 || want != "" && out["error"] != want {
			t.Fatalf("%s: %d %v", at, code, out)
		}
	}
	// A folder nobody can open is a name like any other: it is not opened. (Root opens everything, so this only shows
	// that it is listed.)
	if err := os.Chmod(home+"/b", 0); err != nil {
		t.Fatal(err)
	}
	if got := folders(anna, "/home"); !slices.Contains(got, "b") {
		t.Fatalf("%q", got)
	}

	d, _, _, sub = appsDrive(t)
	anna = signIn(t, d, sub, annaID)
	_, me := anna.json("GET", "/api/me", nil)
	apps := "/" + me["apps_root"].(string)
	for _, at := range []string{apps, apps + "/Cloud"} {
		if got := folders(anna, at); !slices.Equal(got, full(anna, at)) || len(got) == 0 {
			t.Fatalf("%s: %q, the full list has %q", at, got, full(anna, at))
		}
	}
}
