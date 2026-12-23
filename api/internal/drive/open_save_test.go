package drive

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

var fromDiagrams = []string{"Origin", diagramOrigin, "Sec-Fetch-Site", "same-site"}

// whileSending is a body that lets something happen after its first part arrived.
func whileSending(text string, do func()) io.Reader {
	return io.MultiReader(strings.NewReader(text[:1]), &onceRead{do: do}, strings.NewReader(text[1:]))
}

type onceRead struct{ do func() }

func (o *onceRead) Read([]byte) (int, error) { o.do(); return 0, io.EOF }

// earlierVersions is what the trash has of files that were saved over, newest first, by size.
func earlierVersions(t *testing.T, b *browser) []int {
	t.Helper()
	_, trash := b.json("GET", "/api/trash", nil)
	sizes := []int{}
	for _, item := range trash["items"].([]any) {
		if item := item.(map[string]any); item["replaced"] == true {
			sizes = append(sizes, int(item["size"].(float64)))
		}
	}
	return sizes
}

func TestTwoAppsSaveOverEachOther(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	file := filepath.Join(HomePath(anna.ID), "a.txt")
	placeFile(t, file, "1")
	b := signIn(t, d, sub, anna.ID)
	one, two := linkOf(t, openIn(t, b, "/home/a.txt", "diagrams"), "from"), linkOf(t, openIn(t, b, "/home/a.txt", "diagrams"), "from")
	put := func(link, text string) {
		t.Helper()
		if rec := b.do("PUT", link, strings.NewReader(text), fromDiagrams...); rec.Code != 204 {
			t.Fatalf("save %q: %d", text, rec.Code)
		}
	}
	put(one, "22")
	put(one, "333") // its own save: nothing to keep
	put(two, "4444")
	put(one, "55555")
	if got := earlierVersions(t, b); len(got) != 3 || got[0]+got[1]+got[2] != 1+3+4 {
		t.Fatalf("kept %v: the version before, and what each saved over the other", got)
	}
}

func TestTwoPeopleEditTogether(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna, bob := c.People[0], c.People[1]
	const folder = "/media/"
	file := filepath.Join(SharedPath("media"), "Plan.docx")
	placeFile(t, file, "1")
	b := signIn(t, d, sub, anna.ID)
	hers := openIn(t, b, folder+"Plan.docx", "office")
	his := openIn(t, signIn(t, d, sub, bob.ID), folder+"Plan.docx", "office")
	src := wopiSrc(t, hers).String()
	if wopiSrc(t, his).String() != src {
		t.Fatal("two people have two documents")
	}
	app := wopiClient{t: t, d: d, from: officeAddr}
	app.call("POST", src, hers.Token, "", "X-WOPI-Override", "LOCK", "X-WOPI-Lock", "both")
	save := func(token, text string) {
		t.Helper()
		if rec := app.call("POST", src+"/contents", token, text, "X-WOPI-Override", "PUT", "X-WOPI-Lock", "both"); rec.Code != 200 {
			t.Fatalf("save %q: %d", text, rec.Code)
		}
	}
	save(hers.Token, "22")
	save(his.Token, "333")
	save(hers.Token, "4444")
	if got := earlierVersions(t, b); len(got) != 1 || got[0] != 1 {
		t.Fatalf("kept %v: only the version from before they began", got)
	}
	if by := readNote(t, SharedPath("media")).By; by != anna.ID {
		t.Fatalf("the earlier version is %q's", by)
	}
}

func readNote(t *testing.T, root string) (note trashNote) {
	t.Helper()
	notes, _ := filepath.Glob(filepath.Join(root, trashDir, "*.json"))
	if len(notes) != 1 {
		t.Fatalf("notes: %v", notes)
	}
	if err := json.Unmarshal([]byte(readFile(t, notes[0])), &note); err != nil {
		t.Fatal(err)
	}
	return note
}

func TestSaveWhileAnOfficeAppHasTheLock(t *testing.T) {
	d, c, sub, office := openDrive(t)
	office.set(func(f *fakeOffice) { f.extra = `<action name="edit" ext="txt" urlsrc="http://10.76.0.194/text?"/>` })
	anna := c.People[0]
	file := filepath.Join(HomePath(anna.ID), "a.txt")
	placeFile(t, file, "a")
	b := signIn(t, d, sub, anna.ID)
	o := openIn(t, b, "/home/a.txt", "office")
	link := linkOf(t, openIn(t, b, "/home/a.txt", "diagrams"), "from")
	app := wopiClient{t: t, d: d, from: officeAddr}
	src := wopiSrc(t, o).String()
	app.call("POST", src, o.Token, "", "X-WOPI-Override", "LOCK", "X-WOPI-Lock", "one")
	rec := b.do("PUT", link, strings.NewReader("theirs"), fromDiagrams...)
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), "open_in_office") || readFile(t, file) != "a" {
		t.Fatalf("a save under an office app's lock: %d %s", rec.Code, rec.Body)
	}
	app.call("POST", src, o.Token, "", "X-WOPI-Override", "UNLOCK", "X-WOPI-Lock", "one")
	if rec := b.do("PUT", link, strings.NewReader("theirs"), fromDiagrams...); rec.Code != 204 {
		t.Fatalf("after the lock: %d", rec.Code)
	}
	// An office app may save without a lock while the file has none.
	if rec := app.call("POST", src+"/contents", o.Token, "office", "X-WOPI-Override", "PUT"); rec.Code != 200 || readFile(t, file) != "office" {
		t.Fatalf("a save with no lock: %d", rec.Code)
	}
}

// Whatever ends a save's right to the file while its content is on the way ends the save.
func TestRightsEndWhileSaving(t *testing.T) {
	for name, tc := range map[string]struct {
		status int
		link   bool
		do     func(d *Drive, c *Config, b *browser, o Opened, file string)
	}{
		"the app is taken away": {status: 401, do: func(d *Drive, c *Config, _ *browser, _ Opened, _ string) {
			c.Handlers[0].People = nil
			apply(t, d, c)
		}},
		"the folder is taken away": {status: 404, do: func(d *Drive, c *Config, _ *browser, _ Opened, _ string) {
			c.Shared[0].Members = c.Shared[0].Members[1:]
			apply(t, d, c)
		}},
		"another lock": {status: 409, do: func(d *Drive, _ *Config, _ *browser, o Opened, _ string) {
			rec := wopiClient{t: t, d: d, from: officeAddr}.call("POST", wopiSrc(t, o).String(), o.Token, "", "X-WOPI-Override", "LOCK", "X-WOPI-Lock", "two")
			if rec.Code != 200 {
				t.Errorf("lock: %d", rec.Code)
			}
		}},
		"renamed in Drive": {status: 401, do: func(_ *Drive, _ *Config, b *browser, _ Opened, _ string) {
			if code, out := b.json("POST", "/api/rename", map[string]string{"path": "/media/a.docx", "name": "b.docx"}); code != 200 {
				t.Errorf("rename: %d %v", code, out)
			}
		}},
		"the page of a link closes": {status: 404, link: true, do: func(_ *Drive, _ *Config, b *browser, o Opened, _ string) {
			b.json("POST", "/api/open/"+o.ID+"/end", nil)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			d, c, sub, _ := openDrive(t)
			anna := c.People[0]
			for _, ext := range []string{"docx", "txt"} {
				placeFile(t, filepath.Join(SharedPath("media"), "a."+ext), "before")
			}
			b := signIn(t, d, sub, anna.ID)
			file, rec := filepath.Join(SharedPath("media"), "a.docx"), httptest.NewRecorder()
			if tc.link {
				file = filepath.Join(SharedPath("media"), "a.txt")
				o := openIn(t, b, "/media/a.txt", "diagrams")
				rec = b.do("PUT", linkOf(t, o, "from"), whileSending("after", func() { tc.do(d, c, b, o, file) }), fromDiagrams...)
			} else {
				o := openIn(t, b, "/media/a.docx", "office")
				req := httptest.NewRequest("POST", wopiSrc(t, o).String()+"/contents?access_token="+o.Token,
					whileSending("after", func() { tc.do(d, c, b, o, file) }))
				req.RemoteAddr = officeAddr
				req.RequestURI = req.URL.RequestURI()
				req.Header.Set("X-WOPI-Override", "PUT")
				d.wopiHandler().ServeHTTP(rec, req)
			}
			if rec.Code != tc.status {
				t.Fatalf("%d, not %d", rec.Code, tc.status)
			}
			if _, err := os.Stat(file); err != nil {
				file = filepath.Join(filepath.Dir(file), "b.docx")
			}
			if readFile(t, file) != "before" {
				t.Fatal("the save was written")
			}
			for _, dir := range []string{uploadsDir, trashDir} {
				if left, _ := os.ReadDir(filepath.Join(SharedPath("media"), dir)); len(left) != 0 {
					t.Fatalf("left in %s: %v", dir, left)
				}
			}
		})
	}
}

// A file that takes an open one's name is not the open one.
func TestOpenFileMovedInDrive(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	home := HomePath(anna.ID)
	b := signIn(t, d, sub, anna.ID)
	app := wopiClient{t: t, d: d, from: officeAddr}
	fsys := func(gone bool) *davFS {
		f := d.filesFor(c, anna)
		f.over = !gone
		return f
	}
	post := func(address string, body any) {
		t.Helper()
		if code, out := b.json("POST", address, body); code != 200 {
			t.Fatalf("%s: %d %v", address, code, out)
		}
	}
	for name, move := range map[string]func(){
		"renamed":           func() { post("/api/rename", map[string]string{"path": "/home/d/a.docx", "name": "b.docx"}) },
		"its folder":        func() { post("/api/rename", map[string]string{"path": "/home/d", "name": "e"}) },
		"deleted":           func() { post("/api/delete", map[string]any{"paths": []string{"/home/d/a.docx"}}) },
		"moved":             func() { post("/api/move", map[string]any{"paths": []string{"/home/d/a.docx"}, "to": "/home"}) },
		"renamed by WebDAV": func() { _ = fsys(false).Rename(context.Background(), "/home/d/a.docx", "/home/d/b.docx") },
		"deleted by WebDAV": func() { _ = fsys(true).RemoveAll(context.Background(), "/home/d") },
	} {
		_ = os.RemoveAll(filepath.Join(home, "d"))
		_ = os.RemoveAll(filepath.Join(home, "a.docx"))
		_ = os.RemoveAll(filepath.Join(home, "e"))
		_ = os.MkdirAll(filepath.Join(home, "d"), 0o755)
		file := filepath.Join(home, "d", "a.docx")
		placeFile(t, file, "open")
		placeFile(t, filepath.Join(home, "d", "stays.docx"), "stays")
		o := openIn(t, b, "/home/d/a.docx", "office")
		move()
		if _, err := os.Stat(file); err == nil {
			t.Fatalf("%s: still there", name)
		}
		_ = os.MkdirAll(filepath.Join(home, "d"), 0o755)
		placeFile(t, file, "another")
		if rec := app.call("POST", wopiSrc(t, o).String()+"/contents", o.Token, "open, changed", "X-WOPI-Override", "PUT"); rec.Code != 401 {
			t.Errorf("%s: the save answered %d", name, rec.Code)
		}
		if got := readFile(t, file); got != "another" {
			t.Errorf("%s: the other file is now %q", name, got)
		}
	}
	// Another file open beside it stays open, and so does one that a program saves by putting a new file in its place.
	placeFile(t, filepath.Join(home, "x.docx"), "x")
	placeFile(t, filepath.Join(home, "x.docx2"), "other")
	placeFile(t, filepath.Join(home, "new.tmp"), "new")
	o := openIn(t, b, "/home/x.docx", "office")
	post("/api/delete", map[string]any{"paths": []string{"/home/x.docx2"}})
	f := fsys(false)
	_ = f.RemoveAll(context.Background(), "/home/x.docx")
	if err := f.Rename(context.Background(), "/home/new.tmp", "/home/x.docx"); err != nil {
		t.Fatal(err)
	}
	if rec := app.call("GET", wopiSrc(t, o).String()+"/contents", o.Token, ""); rec.Code != 200 || rec.Body.String() != "new" {
		t.Fatalf("a file saved by a program meanwhile: %d %q", rec.Code, rec.Body)
	}
}

// A move to another disk copies and then deletes: a save in between would be deleted with the old file.
func TestSaveWhileTheFileIsMoved(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna, bob := c.People[0], c.People[1]
	for _, p := range []Person{anna, bob} {
		_ = os.MkdirAll(filepath.Join(HomePath(p.ID), "d"), 0o755)
		placeFile(t, filepath.Join(HomePath(p.ID), "d", "a.docx"), "a")
	}
	b := signIn(t, d, sub, anna.ID)
	hers, his := openIn(t, b, "/home/d/a.docx", "office"), openIn(t, signIn(t, d, sub, bob.ID), "/home/d/a.docx", "office")
	app := wopiClient{t: t, d: d, from: officeAddr}
	save := func(o Opened) int {
		return app.call("POST", wopiSrc(t, o).String()+"/contents", o.Token, "saved", "X-WOPI-Override", "PUT").Code
	}
	failed := errors.New("no space there")
	if err := d.goneFrom(filepath.Join(HomePath(anna.ID), "d"), func() (bool, error) {
		if got := save(hers); got != 503 {
			t.Errorf("a save while its folder moves: %d", got)
		}
		if got := save(his); got != 200 {
			t.Errorf("a save in another person's Home: %d", got)
		}
		return false, failed
	}); err != failed {
		t.Fatal(err)
	}
	if got := save(hers); got != 200 {
		t.Fatalf("a save after the move failed: %d", got)
	}
	if code, out := b.json("POST", "/api/move", map[string]any{"paths": []string{"/home/d"}, "to": "/media"}); code != 200 {
		t.Fatalf("move: %d %v", code, out)
	}
	if got := save(hers); got != 401 {
		t.Fatalf("a save after the move: %d", got)
	}
	if got := readFile(t, filepath.Join(SharedPath("media"), "d", "a.docx")); got != "saved" || len(d.opens.moving) != 0 {
		t.Fatalf("moved %q, still held %v", got, d.opens.moving)
	}
}

// A save that fails at its last step leaves nothing in the trash.
func TestSaveFailsAtTheEnd(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.docx"), "a")
	b := signIn(t, d, sub, anna.ID)
	o := openIn(t, b, "/home/a.docx", "office")
	s, _, p, _ := d.openedBy(o.Token)
	fsys := d.filesFor(c, p)
	defer fsys.Close()
	at, err := resolve(fsys, "/home/a.docx")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.replaceOpened(s, o.Token, "", at, filepath.Join(uploadsDir, "gone.part"), nil); err == nil || errors.Is(err, errTokenOver) {
		t.Fatalf("a save of nothing: %v", err)
	}
	if got := earlierVersions(t, b); len(got) != 0 {
		t.Fatalf("kept %v", got)
	}
	if left, _ := os.ReadDir(filepath.Join(HomePath(anna.ID), trashDir)); len(left) != 0 {
		t.Fatalf("left over: %v", left)
	}
}

func TestOnePersonsOpenFilesAreLimited(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.txt"), "a")
	b := signIn(t, d, sub, anna.ID)
	first := linkOf(t, openIn(t, b, "/home/a.txt", "diagrams"), "from")
	second := linkOf(t, openIn(t, b, "/home/a.txt", "diagrams"), "from")
	for range openPerPerson - 1 {
		openIn(t, b, "/home/a.txt", "diagrams")
	}
	if len(d.opens.Sessions) != openPerPerson {
		t.Fatalf("%d open", len(d.opens.Sessions))
	}
	if rec := b.do("GET", first, nil, fromDiagrams...); rec.Code != 404 {
		t.Fatalf("the one unused longest: %d", rec.Code)
	}
	if rec := b.do("GET", second, nil, fromDiagrams...); rec.Code != 200 {
		t.Fatalf("the next: %d", rec.Code)
	}
}

// The three pairs of key and signature an office app's change of keys makes, and a call too old to believe.
func TestWopiProofWhileKeysChange(t *testing.T) {
	now, old := mustKey(t), mustKey(t)
	const token, address = "token", "http://10.76.0.193:3004/wopi/files/f?access_token=token"
	call := func(with, oldWith *rsa.PrivateKey, at time.Time) *http.Request {
		ticks := at.Unix()*10_000_000 + 621355968000000000
		var signed []byte
		for _, part := range [][]byte{[]byte(token), []byte(strings.ToUpper(address)), binary.BigEndian.AppendUint64(nil, uint64(ticks))} {
			signed = append(binary.BigEndian.AppendUint32(signed, uint32(len(part))), part...)
		}
		digest := sha256.Sum256(signed)
		sign := func(k *rsa.PrivateKey) string {
			sig, _ := rsa.SignPKCS1v15(rand.Reader, k, crypto.SHA256, digest[:])
			return base64.StdEncoding.EncodeToString(sig)
		}
		r := httptest.NewRequest("GET", address, nil)
		r.RequestURI = r.URL.RequestURI()
		r.Header.Set("X-WOPI-TimeStamp", strconv.FormatInt(ticks, 10))
		r.Header.Set("X-WOPI-Proof", sign(with))
		r.Header.Set("X-WOPI-ProofOld", sign(oldWith))
		return r
	}
	keys := []*rsa.PublicKey{&now.PublicKey, &old.PublicKey}
	next, past := mustKey(t), mustKey(t)
	for name, tc := range map[string]struct {
		r  *http.Request
		ok bool
	}{
		"both keys known":                          {call(now, old, time.Now()), true},
		"the app has a newer key than Drive knows": {call(next, now, time.Now()), true},
		"Drive knows a newer key than the app has": {call(old, past, time.Now()), true},
		"neither key known":                        {call(next, past, time.Now()), false},
		"signed long ago":                          {call(now, old, time.Now().Add(-proofFor-time.Minute)), false},
		"signed in the future":                     {call(now, old, time.Now().Add(proofFor+time.Minute)), false},
	} {
		if got := provenBy(tc.r, keys, token, time.Now()); got != tc.ok {
			t.Errorf("%s: %v", name, got)
		}
	}
}

func mustKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return key
}
