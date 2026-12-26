package drive

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const (
	officeOrigin  = "https://office.example.com"
	diagramOrigin = "https://diagrams.example.com"
	officeAddr    = "10.76.0.194:40000"
	otherAppAddr  = "10.76.0.34:40000"
)

// fakeOffice is an office app's discovery.
type fakeOffice struct {
	mu    sync.Mutex
	key   *rsa.PrivateKey // none: it signs nothing
	down  bool
	asked int
	extra string
	host  string
	proto string
}

func (f *fakeOffice) set(do func(*fakeOffice)) { f.mu.Lock(); do(f); f.mu.Unlock() }

func (f *fakeOffice) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked++
	f.host, f.proto = r.Host, r.Header.Get("X-Forwarded-Proto")
	if f.down {
		http.Error(w, "starting", http.StatusBadGateway)
		return
	}
	proof := ""
	if f.key != nil {
		e := base64.StdEncoding.EncodeToString(big.NewInt(int64(f.key.E)).Bytes())
		n := base64.StdEncoding.EncodeToString(f.key.N.Bytes())
		proof = fmt.Sprintf(`<proof-key oldvalue="" oldmodulus="%s" oldexponent="%s" value="" modulus="%s" exponent="%s"/>`, n, e, n, e)
	}
	fmt.Fprintf(w, `<?xml version="1.0" encoding="utf-8"?><wopi-discovery><net-zone name="external-http">
<app name="Word"><action name="view" ext="docx" urlsrc="http://10.76.0.194/word/view?&lt;ui=UI_LLCC&amp;&gt;&lt;thm=THEME_ID&amp;&gt;&lt;wopisrc=WOPI_SOURCE&amp;&gt;&amp;"/>
<action name="edit" ext="docx" urlsrc="http://10.76.0.194/word/edit?&lt;ui=UI_LLCC&amp;&gt;&lt;thm=THEME_ID&amp;&gt;&lt;wopisrc=WOPI_SOURCE&amp;&gt;&amp;"/>
<action name="convert" ext="doc" urlsrc="http://10.76.0.194/convert?"/><action name="view" ext="doc" urlsrc="https://elsewhere.example.org/browser/ab/cool.html?permission=readonly&amp;"/>
<action name="edit" ext="" urlsrc="http://10.76.0.194/none?"/>%s</app></net-zone>%s</wopi-discovery>`, f.extra, proof)
}

// openDrive is a Drive with an office app and an app that opens files itself (by a link and by messages).
func openDrive(t *testing.T) (*Drive, *Config, *string, *fakeOffice) {
	t.Helper()
	d, c, sub := webDrive(t)
	office := &fakeOffice{}
	srv := httptest.NewServer(office)
	t.Cleanup(srv.Close)
	everyone := []string{c.People[0].ID, c.People[1].ID}
	c.Handlers = []Handler{
		{App: "office", Name: "Office", Icon: "file-text", Origin: officeOrigin, People: everyone,
			Wopi: &WopiHandler{Discovery: srv.URL + "/hosting/discovery", Gateway: "10.76.0.193", Clients: "10.76.0.192/27"}},
		{App: "diagrams", Name: "Diagrams", Origin: diagramOrigin, People: everyone[:1], Files: []FileHandler{
			{Types: []string{"txt", "md"}, URL: "/edit?from=${open.read}&to=${open.save}&n=${open.name}&t=${open.type}", Write: true},
			{Types: []string{"svg"}, Name: "Look", URL: "/look?from=${open.read}", By: "link"},
			{Types: []string{"drawio"}, URL: "/?embed=1&n=${open.name}", Write: true, By: "message",
				Message: json.RawMessage(`{"ready":{"event":"init"},"load":{"xml":"${open.text}"}}`)},
		}},
	}
	apply(t, d, c)
	return d, c, sub, office
}

// apply writes the config and reloads Drive.
func apply(t *testing.T, d *Drive, c *Config) {
	t.Helper()
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
}

func placeFile(t *testing.T, name, content string) {
	t.Helper()
	if err := os.WriteFile(name, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, name string) string {
	t.Helper()
	raw, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func openIn(t *testing.T, b *browser, file, app string) Opened {
	t.Helper()
	raw, _ := json.Marshal(map[string]string{"path": file, "app": app})
	rec := b.do("POST", "/api/open", bytes.NewReader(raw))
	if rec.Code != 200 {
		t.Fatalf("open %s in %s: %d %s", file, app, rec.Code, rec.Body)
	}
	var out Opened
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// wopiSrc is the file's address in what the page is told to open.
func wopiSrc(t *testing.T, o Opened) *url.URL {
	t.Helper()
	u, err := url.Parse(o.URL)
	if err != nil {
		t.Fatal(err)
	}
	src := u.Query().Get("wopisrc")
	if src == "" {
		src = u.Query().Get("WOPISrc")
	}
	at, err := url.Parse(src)
	if err != nil || at.Host != "10.76.0.193:3004" {
		t.Fatalf("WOPISrc %q in %s", src, o.URL)
	}
	return at
}

type wopiClient struct {
	t    *testing.T
	d    *Drive
	from string
	key  *rsa.PrivateKey
}

func (c wopiClient) call(method, address, token, body string, headers ...string) *httptest.ResponseRecorder {
	c.t.Helper()
	req := httptest.NewRequest(method, address+"?access_token="+url.QueryEscape(token), strings.NewReader(body))
	req.RemoteAddr = c.from
	req.RequestURI = req.URL.RequestURI() // (as a server gets it: without the host)
	if c.key != nil {
		ticks := time.Now().Unix()*10_000_000 + 621355968000000000
		var signed []byte
		for _, part := range [][]byte{[]byte(token), []byte(strings.ToUpper(address + "?access_token=" + url.QueryEscape(token))),
			binary.BigEndian.AppendUint64(nil, uint64(ticks))} {
			signed = append(binary.BigEndian.AppendUint32(signed, uint32(len(part))), part...)
		}
		digest := sha256.Sum256(signed)
		sig, _ := rsa.SignPKCS1v15(rand.Reader, c.key, crypto.SHA256, digest[:])
		req.Header.Set("X-WOPI-Proof", base64.StdEncoding.EncodeToString(sig))
		req.Header.Set("X-WOPI-TimeStamp", strconv.FormatInt(ticks, 10))
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	c.d.wopiHandler().ServeHTTP(rec, req)
	return rec
}

func TestWopiEditAndSave(t *testing.T) {
	d, c, sub, office := openDrive(t)
	anna := c.People[0]
	file := filepath.Join(HomePath(anna.ID), "Documents", "Letter & co.docx")
	_ = os.MkdirAll(filepath.Dir(file), 0o755)
	placeFile(t, file, "first")
	b := signIn(t, d, sub, anna.ID)

	o := openIn(t, b, "/home/Documents/Letter & co.docx", "office")
	if o.Kind != "wopi" || !o.Write || o.Token == "" || o.Name != "Letter & co.docx" || o.Type != "docx" || o.Origin != officeOrigin ||
		o.TokenTTL < time.Now().Add(11*time.Hour).UnixMilli() {
		t.Fatalf("opened: %+v", o)
	}
	if !strings.HasPrefix(o.URL, officeOrigin+"/word/edit?ui=fr&wopisrc=") || strings.ContainsAny(o.URL, "<>") || strings.HasSuffix(o.URL, "&") {
		t.Fatalf("address: %s", o.URL)
	}
	if office.host != "office.example.com" || office.proto != "https" {
		t.Fatalf("discovery was asked as %q %q", office.host, office.proto)
	}
	src := wopiSrc(t, o).String()
	app := wopiClient{t: t, d: d, from: officeAddr}

	rec := app.call("GET", src, o.Token, "")
	var info map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &info)
	if rec.Code != 200 || info["BaseFileName"] != "Letter & co.docx" || info["Size"] != float64(5) || info["UserCanWrite"] != true ||
		info["UserFriendlyName"] != "Anna" || info["SupportsLocks"] != true || info["SupportsUpdate"] != true ||
		info["UserCanNotWriteRelative"] != true || info["PostMessageOrigin"] != testOrigin || info["OwnerId"] != anna.ID ||
		info["UserId"] != anna.ID || info["Version"] == "" {
		t.Fatalf("CheckFileInfo: %d %v", rec.Code, info)
	}
	if rec := app.call("GET", src+"/contents", o.Token, ""); rec.Code != 200 || rec.Body.String() != "first" ||
		rec.Header().Get("X-WOPI-ItemVersion") != info["Version"] {
		t.Fatalf("GetFile: %d %q", rec.Code, rec.Body)
	}
	if rec := app.call("GET", src+"/contents", o.Token, "", "X-WOPI-MaxExpectedSize", "3"); rec.Code != 412 {
		t.Fatalf("GetFile over the app's size: %d", rec.Code)
	}

	// The lock, then two saves: only the version from before the first is kept.
	if rec := app.call("POST", src, o.Token, "", "X-WOPI-Override", "LOCK", "X-WOPI-Lock", "one"); rec.Code != 200 {
		t.Fatalf("lock: %d", rec.Code)
	}
	for _, text := range []string{"second", "third"} {
		rec := app.call("POST", src+"/contents", o.Token, text, "X-WOPI-Override", "PUT", "X-WOPI-Lock", "one")
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), "LastModifiedTime") {
			t.Fatalf("PutFile: %d %s", rec.Code, rec.Body)
		}
	}
	if got := readFile(t, file); got != "third" {
		t.Fatalf("saved %q", got)
	}
	st, _ := os.Stat(file)
	if uid, gid := owner(st); uid != anna.UID || gid != anna.UID || st.Mode().Perm() != 0o600 {
		t.Fatalf("saved as %d:%d %v", uid, gid, st.Mode())
	}
	_, trash := b.json("GET", "/api/trash", nil)
	items := trash["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["replaced"] != true || items[0].(map[string]any)["size"] != float64(5) {
		t.Fatalf("trash: %v", items)
	}
	// Someone changes the file elsewhere: that version is kept before the app's next save takes its place.
	placeFile(t, file, "elsewhere")
	if rec := app.call("POST", src+"/contents", o.Token, "fourth", "X-WOPI-Override", "PUT", "X-WOPI-Lock", "one"); rec.Code != 200 {
		t.Fatalf("PutFile after a change: %d", rec.Code)
	}
	_, trash = b.json("GET", "/api/trash", nil)
	if items = trash["items"].([]any); len(items) != 2 || items[0].(map[string]any)["size"] != float64(9) {
		t.Fatalf("trash: %v", items)
	}
	_, out := b.json("POST", "/api/trash/restore", map[string]any{"ids": []any{items[0].(map[string]any)["id"]}})
	if got := readFile(t, filepath.Join(filepath.Dir(file), "Letter & co (2).docx")); got != "elsewhere" {
		t.Fatalf("restored %q (%v)", got, out)
	}
	left, _ := os.ReadDir(filepath.Join(HomePath(anna.ID), uploadsDir))
	if len(left) != 0 {
		t.Fatalf("left over: %v", left)
	}

	// The page closes it: the app may still write the last changes, for a few minutes.
	if code, _ := b.json("POST", "/api/open/"+o.ID+"/end", nil); code != 204 {
		t.Fatalf("end: %d", code)
	}
	if rec := app.call("POST", src+"/contents", o.Token, "last", "X-WOPI-Override", "PUT", "X-WOPI-Lock", "one"); rec.Code != 200 {
		t.Fatalf("save after closing: %d", rec.Code)
	}
	age(d, o.Token, func(s *openSession) { s.Ended = s.Ended.Add(-openIdle) })
	if rec := app.call("GET", src, o.Token, ""); rec.Code != 401 {
		t.Fatalf("long after closing: %d", rec.Code)
	}
}

// age changes an open file's times.
func age(d *Drive, token string, do func(*openSession)) {
	d.opens.mu.Lock()
	defer d.opens.mu.Unlock()
	do(d.opens.Sessions[tokenHash(token)])
}

func TestWopiTokenIsForOneFileOneAppAndWhileOpen(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	home := HomePath(anna.ID)
	placeFile(t, filepath.Join(home, "a.docx"), "a")
	placeFile(t, filepath.Join(home, "b.docx"), "b")
	b := signIn(t, d, sub, anna.ID)
	o, other := openIn(t, b, "/home/a.docx", "office"), openIn(t, b, "/home/b.docx", "office")
	src, otherSrc := wopiSrc(t, o).String(), wopiSrc(t, other).String()
	app := wopiClient{t: t, d: d, from: officeAddr}
	if rec := app.call("GET", src, o.Token, ""); rec.Code != 200 {
		t.Fatalf("its file: %d", rec.Code)
	}
	if rec := (wopiClient{t: t, d: d, from: otherAppAddr}).call("GET", src, o.Token, ""); rec.Code != 401 {
		t.Fatalf("from another app: %d", rec.Code)
	}
	if rec := app.call("GET", otherSrc, o.Token, ""); rec.Code != 401 {
		t.Fatalf("for another file: %d", rec.Code)
	}
	if rec := app.call("GET", src, strings.Repeat("x", 43), ""); rec.Code != 401 {
		t.Fatalf("a made-up token: %d", rec.Code)
	}
	if rec := app.call("GET", src, "", "", "Authorization", "Bearer "+o.Token); rec.Code != 200 {
		t.Fatalf("the token as a header: %d", rec.Code)
	}
	// An office app's token is no link to the file.
	if rec := b.do("GET", "/open/"+o.Token+"/file", nil); rec.Code != 404 {
		t.Fatalf("as a link: %d", rec.Code)
	}

	// Drive starts again: what was open still is.
	again := &Drive{StateDir: d.StateDir, store: d.store, log: discardLogger(), Samba: d.Samba}
	if err := again.Reload(); err != nil {
		t.Fatal(err)
	}
	if rec := (wopiClient{t: t, d: again, from: officeAddr}).call("GET", src, o.Token, ""); rec.Code != 200 {
		t.Fatalf("after a restart: %d", rec.Code)
	}
	raw := readFile(t, d.opensFile())
	if strings.Contains(raw, o.Token) {
		t.Fatal("the token itself is on the disk")
	}
	if st, _ := os.Stat(d.opensFile()); st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", st.Mode())
	}

	// The page not heard of: closed, until the page says it is there again (a computer that slept).
	age(d, o.Token, func(s *openSession) { s.Alive = s.Alive.Add(-openIdle) })
	if rec := app.call("GET", src, o.Token, ""); rec.Code != 401 {
		t.Fatalf("a page not heard of: %d", rec.Code)
	}
	if code, _ := b.json("POST", "/api/open/"+o.ID+"/alive", nil); code != 204 {
		t.Fatalf("alive: %d", code)
	}
	if rec := app.call("GET", src, o.Token, ""); rec.Code != 200 {
		t.Fatalf("heard of again: %d", rec.Code)
	}
	// Nobody else keeps it open or closes it, and not without the page's own token against forgery.
	bob := signIn(t, d, sub, c.People[1].ID)
	if code, _ := bob.json("POST", "/api/open/"+o.ID+"/end", nil); code != 404 {
		t.Fatalf("another person's end: %d", code)
	}
	if rec := b.do("POST", "/api/open/"+o.ID+"/end", nil, "X-Drive-CSRF", "no"); rec.Code != 403 {
		t.Fatalf("no CSRF token: %d", rec.Code)
	}
	// Twelve hours at most.
	age(d, o.Token, func(s *openSession) { s.Opened = s.Opened.Add(-openMax) })
	if code, _ := b.json("POST", "/api/open/"+o.ID+"/alive", nil); code != 404 {
		t.Fatalf("alive after the longest time: %d", code)
	}
	if rec := app.call("GET", src, o.Token, ""); rec.Code != 401 {
		t.Fatalf("after the longest time: %d", rec.Code)
	}

	// Moved while open: gone, and nothing is written anywhere.
	if err := os.Rename(filepath.Join(home, "b.docx"), filepath.Join(home, "c.docx")); err != nil {
		t.Fatal(err)
	}
	for _, rec := range []*httptest.ResponseRecorder{app.call("GET", otherSrc, other.Token, ""), app.call("GET", otherSrc+"/contents", other.Token, ""),
		app.call("POST", otherSrc+"/contents", other.Token, "new", "X-WOPI-Override", "PUT")} {
		if rec.Code != 404 {
			t.Fatalf("a moved file: %d", rec.Code)
		}
	}
	if _, err := os.Stat(filepath.Join(home, "b.docx")); err == nil {
		t.Fatal("the save made the file again")
	}
}

func TestOpenEndsWithThePersonsRights(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna, bob := c.People[0], c.People[1]
	placeFile(t, filepath.Join(SharedPath("home"), "plan.docx"), "plan")
	placeFile(t, filepath.Join(SharedPath("media"), "both.docx"), "both")
	b, bobs := signIn(t, d, sub, anna.ID), (*browser)(nil)
	shared, media := shareName("home"), shareName("media")
	o := openIn(t, b, "/"+shared+"/plan.docx", "office")
	hers := openIn(t, b, "/"+media+"/both.docx", "office")
	bobs = signIn(t, d, sub, bob.ID)
	his := openIn(t, bobs, "/"+media+"/both.docx", "office")
	if wopiSrc(t, hers).String() != wopiSrc(t, his).String() {
		t.Fatal("two people have two ids for one file")
	}
	if code, out := bobs.json("POST", "/api/open", map[string]string{"path": "/" + shared + "/plan.docx", "app": "office"}); code != 404 {
		t.Fatalf("a folder he is not in: %d %v", code, out)
	}
	if code, out := bobs.json("POST", "/api/open", map[string]string{"path": "/home/x.txt", "app": "diagrams"}); code != 404 || out["error"] != "app_gone" {
		t.Fatalf("an app he may not open: %d %v", code, out)
	}
	app := wopiClient{t: t, d: d, from: officeAddr}
	if rec := app.call("POST", wopiSrc(t, his).String()+"/contents", his.Token, "his", "X-WOPI-Override", "PUT"); rec.Code != 200 {
		t.Fatalf("save in a household folder: %d", rec.Code)
	}
	st, _ := os.Stat(filepath.Join(SharedPath("media"), "both.docx"))
	if uid, gid := owner(st); uid != HouseholdUID || gid != HouseholdGID || st.Mode().Perm() != 0o664 {
		t.Fatalf("saved as %d:%d %v", uid, gid, st.Mode())
	}

	// Anna leaves the household folder: the document there is out of reach, others stay.
	c.Shared[1].Members = nil
	apply(t, d, c)
	if rec := app.call("GET", wopiSrc(t, o).String(), o.Token, ""); rec.Code != 404 {
		t.Fatalf("a folder she left: %d", rec.Code)
	}
	// The office app is being updated (not in the config): nothing now, and all as before after it.
	apps := c.Handlers
	c.Handlers = apps[1:]
	apply(t, d, c)
	if rec := app.call("GET", wopiSrc(t, hers).String(), hers.Token, ""); rec.Code != 401 {
		t.Fatalf("while the app is away: %d", rec.Code)
	}
	c.Handlers = apps
	apply(t, d, c)
	if rec := app.call("GET", wopiSrc(t, hers).String(), hers.Token, ""); rec.Code != 200 {
		t.Fatalf("after the app is back: %d", rec.Code)
	}
	// Anna may no longer open the app, and then Bob is removed: their tokens are gone for good, each at once.
	open := func(o Opened) bool { return d.opens.Sessions[tokenHash(o.Token)] != nil }
	c.Handlers[0].People = []string{bob.ID}
	apply(t, d, c)
	if open(hers) || !open(his) {
		t.Fatalf("Anna taken out of the app: hers %v, his %v", open(hers), open(his))
	}
	c.People = c.People[:1]
	c.Shared[0].Members = []string{anna.ID}
	c.Handlers[0].People = nil
	apply(t, d, c)
	if open(his) {
		t.Fatal("a token outlived its person")
	}
}

// An app that admits nobody for a moment (it is stopped, or its access is being confirmed) opens nothing then, and
// what was open in it works again after it.
func TestOpenFilesOutliveAnAppWithNobody(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	for _, name := range []string{"a.docx", "a.txt", "a.drawio"} {
		placeFile(t, filepath.Join(HomePath(anna.ID), name), "before")
	}
	b := signIn(t, d, sub, anna.ID)
	office, link, message := openIn(t, b, "/home/a.docx", "office"), openIn(t, b, "/home/a.txt", "diagrams"), openIn(t, b, "/home/a.drawio", "diagrams")
	app := wopiClient{t: t, d: d, from: officeAddr}
	use := func(text string) (codes [4]int) {
		t.Helper()
		codes[0] = app.call("GET", wopiSrc(t, office).String(), office.Token, "").Code
		codes[1] = app.call("POST", wopiSrc(t, office).String()+"/contents", office.Token, text, "X-WOPI-Override", "PUT").Code
		codes[2] = b.do("PUT", linkOf(t, link, "from"), strings.NewReader(text), fromDiagrams...).Code
		codes[3] = b.do("PUT", message.File, strings.NewReader(text)).Code
		return codes
	}
	before := use("one")
	if before[0] != 200 || before[1] != 200 || before[2]/100 != 2 || before[3]/100 != 2 {
		t.Fatalf("while open: %v", before)
	}
	people := [][]string{c.Handlers[0].People, c.Handlers[1].People}
	c.Handlers[0].People, c.Handlers[1].People = nil, nil
	apply(t, d, c)
	// (Drive's own page is told to send its save again later: it would give up at a 404.)
	if codes := use("two"); codes != [4]int{401, 401, 404, 503} {
		t.Fatalf("while the apps admit nobody: %v", codes)
	}
	if got := readFile(t, filepath.Join(HomePath(anna.ID), "a.docx")); got != "one" {
		t.Fatalf("saved while the app admits nobody: %q", got)
	}
	c.Handlers[0].People, c.Handlers[1].People = people[0], people[1]
	apply(t, d, c)
	if after := use("three"); after != before {
		t.Fatalf("after it: %v, not %v", after, before)
	}
	for _, name := range []string{"a.docx", "a.txt", "a.drawio"} {
		if got := readFile(t, filepath.Join(HomePath(anna.ID), name)); got != "three" {
			t.Fatalf("%s after it: %q", name, got)
		}
	}
	for _, o := range []Opened{office, link, message} {
		if code, _ := b.json("POST", "/api/open/"+o.ID+"/alive", nil); code != 204 {
			t.Fatalf("alive after it: %d", code)
		}
	}
}

func TestWopiLocks(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.docx"), "a")
	b := signIn(t, d, sub, anna.ID)
	o := openIn(t, b, "/home/a.docx", "office")
	src := wopiSrc(t, o).String()
	app := wopiClient{t: t, d: d, from: officeAddr}
	do := func(override, lock, old string) *httptest.ResponseRecorder {
		headers := []string{"X-WOPI-Override", override}
		if lock != "" {
			headers = append(headers, "X-WOPI-Lock", lock)
		}
		if old != "" {
			headers = append(headers, "X-WOPI-OldLock", old)
		}
		return app.call("POST", src, o.Token, "", headers...)
	}
	steps := []struct {
		override, lock, old string
		status              int
		held                string
	}{
		{"GET_LOCK", "", "", 200, ""},
		{"UNLOCK", "one", "", 409, ""},
		{"REFRESH_LOCK", "one", "", 409, ""},
		{"LOCK", "", "", 400, ""},
		{"LOCK", strings.Repeat("l", 1025), "", 400, ""},
		{"LOCK", "one", "", 200, ""},
		{"LOCK", "one", "", 200, ""},
		{"GET_LOCK", "", "", 200, "one"},
		{"LOCK", "two", "", 409, "one"},
		{"REFRESH_LOCK", "two", "", 409, "one"},
		{"REFRESH_LOCK", "one", "", 200, ""},
		{"UNLOCK", "two", "", 409, "one"},
		{"LOCK", "two", "other", 409, "one"},
		{"LOCK", "two", "one", 200, ""},
		{"GET_LOCK", "", "", 200, "two"},
		{"UNLOCK", "two", "", 200, ""},
		{"GET_LOCK", "", "", 200, ""},
		{"LOCK", "three", "two", 409, ""},
		{"PUT_RELATIVE", "", "", 501, ""},
		{"RENAME_FILE", "", "", 501, ""},
		{"DELETE", "", "", 501, ""},
	}
	for i, s := range steps {
		if rec := do(s.override, s.lock, s.old); rec.Code != s.status || rec.Header().Get("X-WOPI-Lock") != s.held {
			t.Fatalf("step %d %s %.5s: %d, lock %q", i, s.override, s.lock, rec.Code, rec.Header().Get("X-WOPI-Lock"))
		}
	}
	// A save under another lock changes nothing, and says whose lock it is.
	do("LOCK", "one", "")
	rec := app.call("POST", src+"/contents", o.Token, "x", "X-WOPI-Override", "PUT", "X-WOPI-Lock", "two")
	if rec.Code != 409 || rec.Header().Get("X-WOPI-Lock") != "one" || readFile(t, filepath.Join(HomePath(anna.ID), "a.docx")) != "a" {
		t.Fatalf("a save under another lock: %d", rec.Code)
	}
	// A lock not renewed runs out.
	d.opens.mu.Lock()
	for file, lock := range d.opens.Locks {
		lock.Expires = time.Now().Add(-time.Second)
		d.opens.Locks[file] = lock
	}
	d.opens.mu.Unlock()
	if rec := do("LOCK", "two", ""); rec.Code != 200 {
		t.Fatalf("after the lock ran out: %d", rec.Code)
	}
}

// A System update takes Drive and the office app away together: the app comes back to the same page with a lock of its
// own, and gets the document when it is open nowhere else and nobody has named the old lock since.
func TestWopiLockOfARestartedApp(t *testing.T) {
	const alone, twoPages, stillThere, saved, ended = "alone", "open in two pages", "the lock renewed", "a save under the lock", "a page closed just now"
	for name, code := range map[string]int{alone: 200, twoPages: 409, stillThere: 409, saved: 409, ended: 409} {
		t.Run(name, func(t *testing.T) {
			d, c, sub, _ := openDrive(t)
			anna := c.People[0]
			placeFile(t, filepath.Join(HomePath(anna.ID), "a.docx"), "a")
			b := signIn(t, d, sub, anna.ID)
			o := openIn(t, b, "/home/a.docx", "office")
			src, app := wopiSrc(t, o).String(), wopiClient{t: t, d: d, from: officeAddr}
			do := func(o Opened, override, lock string) int {
				return app.call("POST", src, o.Token, "", "X-WOPI-Override", override, "X-WOPI-Lock", lock).Code
			}
			var other Opened
			if name == twoPages || name == ended {
				other = openIn(t, b, "/home/a.docx", "office")
			}
			alive := func() string {
				rec := b.do("POST", "/api/open/"+o.ID+"/alive", nil)
				if rec.Code != 204 {
					t.Fatalf("alive: %d", rec.Code)
				}
				return rec.Header().Get("X-Drive-Run")
			}
			if run := alive(); run == "" || run != o.Run {
				t.Fatalf("the run is %q, and was %q", run, o.Run)
			}
			if got := do(o, "LOCK", "one"); got != 200 {
				t.Fatal(got)
			}
			if got := do(o, "LOCK", "two"); got != 409 {
				t.Fatalf("another lock in the same run: %d", got)
			}
			if name == ended {
				b.do("POST", "/api/open/"+other.ID+"/end", nil)
			}
			// Drive starts again.
			d.opens.mu.Lock()
			d.opens.loaded, d.opens.Sessions, d.opens.Locks = false, nil, nil
			d.opens.mu.Unlock()
			if run := alive(); run == "" || run == o.Run {
				t.Fatalf("the run after a restart is %q, and was %q", run, o.Run)
			}
			switch name {
			case stillThere:
				do(o, "REFRESH_LOCK", "one")
			case saved:
				app.call("POST", src+"/contents", o.Token, "b", "X-WOPI-Override", "PUT", "X-WOPI-Lock", "one")
			}
			if got := do(o, "REFRESH_LOCK", "two"); got != 409 {
				t.Fatalf("a renewal of a lock it never had: %d", got)
			}
			if got := do(o, "LOCK", "two"); got != code {
				t.Fatalf("the app's new lock: %d, want %d", got, code)
			}
			if code == 200 && (do(o, "LOCK", "three") != 409 || do(o, "REFRESH_LOCK", "two") != 200) {
				t.Fatal("the new lock does not hold")
			}
		})
	}
}

// An office app that starts again has forgotten every lock it had, however many people have the document open: a lock from
// before its start gives way to the one it comes back with, and theirs together goes on.
func TestWopiLockFromBeforeTheAppStarted(t *testing.T) {
	const both, appOnly, vanished, kept, other = "Drive and the app started again", "the app alone started again",
		"the earlier pages are gone without a word", "the app kept running", "the lock is another app's"
	for name, code := range map[string]int{both: 200, appOnly: 200, vanished: 200, kept: 409, other: 409} {
		t.Run(name, func(t *testing.T) {
			d, c, sub, _ := openDrive(t)
			anna, bob := c.People[0], c.People[1]
			another := c.Handlers[0]
			another.App, another.Wopi = "another", &WopiHandler{Discovery: another.Wopi.Discovery, Gateway: "10.76.0.225", Clients: "10.76.0.224/27"}
			c.Handlers = append(c.Handlers, another)
			var mu sync.Mutex
			started := time.Now().Add(-time.Hour)
			appStarts(t, d, c, func(w http.ResponseWriter) {
				mu.Lock()
				defer mu.Unlock()
				writeJSON(w, 200, map[string]any{"started": started.Format(time.RFC3339Nano)})
			})
			placeFile(t, filepath.Join(HomePath(anna.ID), "a.docx"), "a")
			hers := signIn(t, d, sub, anna.ID)
			id := share(t, hers, "/home/a.docx", "none", map[string]string{bob.ID: "edit"})
			his := signIn(t, d, sub, bob.ID)
			first, second := openIn(t, hers, "/home/a.docx", "office"), openIn(t, his, "/with-me/"+id+"/a.docx", "office")
			app := wopiClient{t: t, d: d, from: officeAddr}
			do := func(o Opened, override, lock string) int {
				return app.call("POST", wopiSrc(t, o).String(), o.Token, "", "X-WOPI-Override", override, "X-WOPI-Lock", lock).Code
			}
			save := func(o Opened, lock string) int {
				return app.call("POST", wopiSrc(t, o).String()+"/contents", o.Token, "saved with "+lock, "X-WOPI-Override", "PUT", "X-WOPI-Lock", lock).Code
			}
			if a, b := do(first, "LOCK", "one"), do(second, "LOCK", "one"); a != 200 || b != 200 {
				t.Fatalf("one lock for both: %d, %d", a, b)
			}
			if got := do(second, "LOCK", "two"); got != 409 {
				t.Fatalf("another name while the app runs: %d", got)
			}
			if name != kept {
				mu.Lock()
				started = time.Now()
				mu.Unlock()
			}
			if name == other {
				d.withOpens(func(s *openStore, _ time.Time) bool {
					s.Sessions[tokenHash(first.Token)].App = "another" // (she has it open there)
					for file, lock := range s.Locks {
						lock.App = "another"
						s.Locks[file] = lock
					}
					return true
				})
			}
			if name != appOnly {
				d.opens.mu.Lock()
				d.opens.loaded, d.opens.Sessions, d.opens.Locks = false, nil, nil
				d.opens.mu.Unlock()
			}
			d.appsService().door.now = func() time.Time { return time.Now().Add(startedKeep) } // (the last answer is old)
			page := second
			if name == vanished {
				page = openIn(t, hers, "/home/a.docx", "office")
			}
			if got := do(page, "LOCK", "two"); got != code {
				t.Fatalf("the app's new lock: %d, want %d", got, code)
			}
			if code != 200 {
				if name == kept && save(first, "one") != 200 {
					t.Fatal("a save under the lock that holds was refused")
				}
				return
			}
			if got := do(first, "LOCK", "two"); got != 200 {
				t.Fatalf("the other page's lock: %d", got)
			}
			// A page that wakes up with the lock of before saves nothing over what the others do now.
			if got := save(first, "one"); got != 409 {
				t.Fatalf("a save under the lock of before: %d", got)
			}
			if got := save(page, "two"); got != 200 || readFile(t, filepath.Join(HomePath(anna.ID), "a.docx")) != "saved with two" {
				t.Fatalf("a save under the new lock: %d", got)
			}
			if got := do(first, "LOCK", "three"); got != 409 {
				t.Fatalf("a third name: %d", got)
			}
		})
	}
}

// An office app that kept running while Drive alone was away may have let go of the document, and Drive never heard it: it
// comes back with a lock of a new name, and the file is open in no other page.
func TestWopiLockGivenBackWhileDriveWasAway(t *testing.T) {
	for _, page := range []string{"the same page", "a new page"} {
		t.Run(page, func(t *testing.T) {
			d, c, sub, _ := openDrive(t)
			anna := c.People[0]
			started := time.Now().Add(-time.Hour)
			appStarts(t, d, c, func(w http.ResponseWriter) {
				writeJSON(w, 200, map[string]any{"started": started.Format(time.RFC3339Nano)})
			})
			placeFile(t, filepath.Join(HomePath(anna.ID), "a.docx"), "a")
			b := signIn(t, d, sub, anna.ID)
			o := openIn(t, b, "/home/a.docx", "office")
			app := wopiClient{t: t, d: d, from: officeAddr}
			do := func(o Opened, lock string) int {
				return app.call("POST", wopiSrc(t, o).String(), o.Token, "", "X-WOPI-Override", "LOCK", "X-WOPI-Lock", lock).Code
			}
			if got := do(o, "one"); got != 200 {
				t.Fatal(got)
			}
			if got := do(o, "two"); got != 409 {
				t.Fatalf("another name in the same run: %d", got)
			}
			if page == "a new page" {
				d.withOpens(func(s *openStore, now time.Time) bool {
					s.Sessions[tokenHash(o.Token)].Ended = now.Add(-openIdle - time.Minute) // (closed a while ago)
					return true
				})
			}
			d.opens.mu.Lock()
			d.opens.loaded, d.opens.Sessions, d.opens.Locks = false, nil, nil
			d.opens.mu.Unlock()
			if page == "a new page" {
				o = openIn(t, b, "/home/a.docx", "office")
			}
			if got := do(o, "two"); got != 200 {
				t.Fatalf("the app's new lock: %d", got)
			}
			if got := do(o, "three"); got != 409 {
				t.Fatalf("a third name: %d", got)
			}
		})
	}
}

// When Drive can't learn when the app was started, it goes by what it knows itself; it asks at most every few seconds.
func TestOfficeAppStartNotKnown(t *testing.T) {
	d, c, _, _ := openDrive(t)
	door := d.appsService().door
	ask := func() time.Time { return door.started(t.Context(), d.currentConfig().Door, "office") }
	if at := ask(); !at.IsZero() {
		t.Fatalf("without a door: %v", at)
	}
	var mu sync.Mutex
	var answer func(w http.ResponseWriter)
	asked := 0
	appStarts(t, d, c, func(w http.ResponseWriter) {
		mu.Lock()
		asked++
		say := answer
		mu.Unlock()
		say(w)
	})
	clock := time.Now()
	door.now = func() time.Time { return clock }
	at := clock.Add(-time.Minute).UTC()
	said := func(value any) func(w http.ResponseWriter) {
		return func(w http.ResponseWriter) { writeJSON(w, 200, map[string]any{"started": value}) }
	}
	for name, entry := range map[string]struct {
		say  func(w http.ResponseWriter)
		want time.Time
	}{
		"known":               {said(at.Format(time.RFC3339Nano)), at},
		"null":                {said(nil), time.Time{}},
		"not a time":          {said("yesterday"), time.Time{}},
		"not text":            {said(5), time.Time{}},
		"in the future":       {said(clock.Add(time.Hour).Format(time.RFC3339)), time.Time{}},
		"refused":             {func(w http.ResponseWriter) { writeJSON(w, 404, map[string]string{"code": "not_found"}) }, time.Time{}},
		"no JSON":             {func(w http.ResponseWriter) { fmt.Fprint(w, "<html>") }, time.Time{}},
		"the connection ends": {func(http.ResponseWriter) { panic(http.ErrAbortHandler) }, time.Time{}},
	} {
		mu.Lock()
		answer, asked = entry.say, 0
		mu.Unlock()
		clock = clock.Add(startedKeep)
		for range 3 {
			if got := ask(); !got.Equal(entry.want) {
				t.Fatalf("%s: %v, want %v", name, got, entry.want)
			}
		}
		clock = clock.Add(startedKeep - time.Millisecond)
		ask()
		mu.Lock()
		times := asked
		mu.Unlock()
		if times != 1 {
			t.Fatalf("%s: asked %d times", name, times)
		}
	}
	// A door that takes too long is not waited for.
	mu.Lock()
	answer = func(http.ResponseWriter) { time.Sleep(startedWait + 500*time.Millisecond) }
	mu.Unlock()
	clock = clock.Add(startedKeep)
	before := time.Now()
	if got := ask(); !got.IsZero() || time.Since(before) > startedWait+400*time.Millisecond {
		t.Fatalf("a slow door: %v after %v", got, time.Since(before))
	}
}

// appStarts gives Drive a door that says when the office app was last started.
func appStarts(t *testing.T, d *Drive, c *Config, say func(w http.ResponseWriter)) {
	t.Helper()
	token := strings.Repeat("d", 48)
	if err := os.WriteFile(filepath.Join(d.StateDir, DoorTokenFile), []byte(token+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	door := fakeServer(t, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if json.NewDecoder(r.Body).Decode(&body); r.Method != "POST" || r.URL.Path != "/api/internal/drive/app-started" ||
			r.Header.Get("Authorization") != "Bearer "+token || len(body) != 1 || body["app"] != "office" {
			http.Error(w, "no", http.StatusBadRequest)
			return
		}
		say(w)
	})
	c.Door = door.URL
	apply(t, d, c)
}

// The page learns whether the app has asked for its file yet, so it doesn't take away an app that has, and says so of one
// that hasn't.
func TestOpenSaysWhetherTheAppAsked(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.docx"), "a")
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.txt"), "a")
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.drawio"), "a")
	b := signIn(t, d, sub, anna.ID)
	asked := func(o Opened) bool {
		t.Helper()
		rec := b.do("POST", "/api/open/"+o.ID+"/alive", nil)
		if rec.Code != 204 {
			t.Fatalf("alive: %d", rec.Code)
		}
		return rec.Header().Get("X-Drive-Asked") == "1"
	}
	restart := func() {
		d.opens.mu.Lock()
		d.opens.loaded, d.opens.Sessions, d.opens.Locks = false, nil, nil
		d.opens.mu.Unlock()
	}

	first, second := openIn(t, b, "/home/a.docx", "office"), openIn(t, b, "/home/a.docx", "office")
	src := wopiSrc(t, first).String()
	(wopiClient{t: t, d: d, from: "10.76.0.99:1"}).call("GET", src, first.Token, "")
	(wopiClient{t: t, d: d, from: officeAddr}).call("GET", src, "x"+first.Token[1:], "")
	if asked(first) {
		t.Fatal("asked, with no call of the app's own")
	}
	restart()
	if asked(first) {
		t.Fatal("asked, after a restart of Drive")
	}
	if rec := (wopiClient{t: t, d: d, from: officeAddr}).call("GET", src, first.Token, ""); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	if !asked(first) || asked(second) {
		t.Fatalf("after the app's first call: %v, and the other page: %v", asked(first), asked(second))
	}
	restart()
	if !asked(first) || asked(second) {
		t.Fatalf("after a restart of Drive: %v, and the other page: %v", asked(first), asked(second))
	}

	// By a link: when the app's page reads the file. Drive's own page reads one that goes by messages.
	link, message := openIn(t, b, "/home/a.txt", "diagrams"), openIn(t, b, "/home/a.drawio", "diagrams")
	if asked(link) {
		t.Fatal("the link was not read yet")
	}
	app := &browser{t: t, h: d.webHandler(), cookies: map[string]string{}}
	app.do("OPTIONS", linkOf(t, link, "from"), nil, "Origin", diagramOrigin, "Sec-Fetch-Site", "same-site")
	if asked(link) {
		t.Fatal("the browser's own question is no read")
	}
	if rec := app.do("GET", linkOf(t, link, "from"), nil, "Origin", diagramOrigin, "Sec-Fetch-Site", "same-site"); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	if rec := b.do("GET", message.File, nil); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	if !asked(link) || asked(message) {
		t.Fatalf("after the reads: link %v, messages %v", asked(link), asked(message))
	}
}

func TestWopiProof(t *testing.T) {
	d, c, sub, office := openDrive(t)
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	office.set(func(f *fakeOffice) { f.key = key })
	anna := c.People[0]
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.docx"), "a")
	b := signIn(t, d, sub, anna.ID)
	o := openIn(t, b, "/home/a.docx", "office")
	src := wopiSrc(t, o).String()
	if rec := (wopiClient{t: t, d: d, from: officeAddr, key: key}).call("GET", src, o.Token, ""); rec.Code != 200 {
		t.Fatalf("signed: %d", rec.Code)
	}
	if rec := (wopiClient{t: t, d: d, from: officeAddr}).call("GET", src, o.Token, ""); rec.Code != 500 {
		t.Fatalf("not signed: %d", rec.Code)
	}
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	renewed := wopiClient{t: t, d: d, from: officeAddr, key: other}
	if rec := renewed.call("GET", src, o.Token, ""); rec.Code != 500 {
		t.Fatalf("signed with another key: %d", rec.Code)
	}
	// The app was set up again with a new key: Drive asks it, once its answer is a moment old.
	office.set(func(f *fakeOffice) { f.key = other })
	d.discoveries.m["office"].at = time.Now().Add(-discoveryRetry)
	if rec := renewed.call("GET", src, o.Token, ""); rec.Code != 200 {
		t.Fatalf("signed with the app's new key: %d", rec.Code)
	}
}

func TestSaveOverTheLimit(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	// A small volume of its own, so the folder can be full.
	home := HomePath(anna.ID)
	if err := syscall.Mount("tmpfs", home, "tmpfs", 0, "size=256k,mode=0700"); err != nil {
		t.Skipf("can't mount here: %v", err)
	}
	t.Cleanup(func() { _ = syscall.Unmount(home, syscall.MNT_DETACH) })
	placeFile(t, filepath.Join(home, "a.docx"), "a")
	placeFile(t, filepath.Join(home, "a.txt"), "a")
	b := signIn(t, d, sub, anna.ID)
	big := strings.Repeat("x", 400<<10)
	o := openIn(t, b, "/home/a.docx", "office")
	app := wopiClient{t: t, d: d, from: officeAddr}
	src := wopiSrc(t, o).String() + "/contents"
	if rec := app.call("POST", src, o.Token, big, "X-WOPI-Override", "PUT"); rec.Code != 413 {
		t.Fatalf("PutFile over the limit: %d", rec.Code)
	}
	// The same without a length said beforehand: found out while writing.
	s, _, p, _ := d.openedBy(o.Token)
	if _, err := d.saveOpened(s, o.Token, p, strings.NewReader(big), -1, "", nil); fileError(err) != errTooLarge {
		t.Fatalf("a save that turns out too large: %v", err)
	}
	link := openIn(t, b, "/home/a.txt", "diagrams")
	if rec := b.do("PUT", linkOf(t, link, "from"), strings.NewReader(big), "Origin", diagramOrigin, "Sec-Fetch-Site", "same-site"); rec.Code != 413 {
		t.Fatalf("a link's save over the limit: %d", rec.Code)
	}
	if readFile(t, filepath.Join(home, "a.docx")) != "a" || readFile(t, filepath.Join(home, "a.txt")) != "a" {
		t.Fatal("a refused save changed the file")
	}
	if left, _ := os.ReadDir(filepath.Join(home, uploadsDir)); len(left) != 0 {
		t.Fatalf("left over: %v", left)
	}
}

// linkOf is the path of the link in one of the address's values.
func linkOf(t *testing.T, o Opened, name string) string {
	t.Helper()
	u, err := url.Parse(o.URL)
	if err != nil {
		t.Fatal(err)
	}
	link, err := url.Parse(u.Query().Get(name))
	if err != nil || link.Scheme+"://"+link.Host != testOrigin {
		t.Fatalf("no link %q in %s", name, o.URL)
	}
	return link.Path
}

func TestOpenLinks(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	file := filepath.Join(HomePath(anna.ID), "To do + more.txt")
	placeFile(t, file, "0123456789")
	placeFile(t, filepath.Join(HomePath(anna.ID), "logo.svg"), "<svg/>")
	b := signIn(t, d, sub, anna.ID)
	o := openIn(t, b, "/home/To do + more.txt", "diagrams")
	if o.Kind != "link" || !o.Write || o.Token != "" || !strings.HasPrefix(o.URL, diagramOrigin+"/edit?from=https%3A%2F%2Fdrive.example.com%2Fopen%2F") ||
		!strings.HasSuffix(o.URL, "&n=To%20do%20%2B%20more.txt&t=txt") {
		t.Fatalf("opened: %+v", o)
	}
	link := linkOf(t, o, "from")
	if linkOf(t, o, "to") != link {
		t.Fatal("the save link is another")
	}
	app := &browser{t: t, h: d.webHandler(), cookies: map[string]string{}}
	cross := []string{"Origin", diagramOrigin, "Sec-Fetch-Site", "same-site"}
	rec := app.do("GET", link, nil, cross...)
	tag := rec.Header().Get("ETag")
	if rec.Code != 200 || rec.Body.String() != "0123456789" || rec.Header().Get("Access-Control-Allow-Origin") != diagramOrigin ||
		rec.Header().Get("Access-Control-Allow-Credentials") != "" || tag == "" ||
		!strings.HasPrefix(rec.Header().Get("Content-Disposition"), "attachment") ||
		!strings.Contains(rec.Header().Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("GET: %d %v", rec.Code, rec.Header())
	}
	if rec := app.do("GET", link, nil, append(cross, "Range", "bytes=2-4")...); rec.Code != 206 || rec.Body.String() != "234" {
		t.Fatalf("Range: %d %q", rec.Code, rec.Body)
	}
	if rec := app.do("HEAD", link, nil, cross...); rec.Code != 200 || rec.Body.Len() != 0 || rec.Header().Get("Content-Length") != "10" {
		t.Fatalf("HEAD: %d", rec.Code)
	}
	if rec := app.do("OPTIONS", link, nil, append(cross, "Access-Control-Request-Method", "PUT")...); rec.Code != 204 ||
		!strings.Contains(rec.Header().Get("Access-Control-Allow-Methods"), "PUT") ||
		!strings.Contains(rec.Header().Get("Access-Control-Allow-Headers"), "If-Match") {
		t.Fatalf("preflight: %d %v", rec.Code, rec.Header())
	}
	// Another site gets nothing it can read, in no method.
	for _, method := range []string{"GET", "OPTIONS", "PUT"} {
		rec := app.do(method, link, strings.NewReader("theirs"), "Origin", officeOrigin, "Sec-Fetch-Site", "same-site")
		if rec.Code != 403 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("%s from another app: %d %v", method, rec.Code, rec.Header())
		}
	}
	rec = app.do("PUT", link, strings.NewReader("saved"), append(cross, "If-Match", tag)...)
	if rec.Code != 204 || rec.Header().Get("ETag") == tag || readFile(t, file) != "saved" {
		t.Fatalf("PUT: %d %s", rec.Code, rec.Body)
	}
	if rec := app.do("PUT", link, strings.NewReader("stale"), append(cross, "If-Match", tag)...); rec.Code != 412 || readFile(t, file) != "saved" {
		t.Fatalf("a stale save: %d", rec.Code)
	}
	if rec := app.do("PUT", link, strings.NewReader("again"), append(cross, "If-Match", "W/"+rec.Header().Get("ETag"))...); rec.Code != 204 {
		t.Fatalf("the next save: %d", rec.Code)
	}
	// Its viewer has no save.
	look := openIn(t, b, "/home/logo.svg", "diagrams")
	if look.Write {
		t.Fatalf("a viewer may save: %+v", look)
	}
	if rec := app.do("PUT", linkOf(t, look, "from"), strings.NewReader("x"), cross...); rec.Code != 403 {
		t.Fatalf("a viewer's save: %d", rec.Code)
	}
	// Closed: the link is gone at once.
	b.json("POST", "/api/open/"+o.ID+"/end", nil)
	if rec := app.do("GET", link, nil, cross...); rec.Code != 404 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("after closing: %d", rec.Code)
	}
}

func TestOpenByMessages(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	file := filepath.Join(HomePath(anna.ID), "House.drawio")
	placeFile(t, file, "<mxfile/>")
	b := signIn(t, d, sub, anna.ID)
	o := openIn(t, b, "/home/House.drawio", "diagrams")
	if o.Kind != "message" || o.URL != diagramOrigin+"/?embed=1&n=House.drawio" || !strings.HasPrefix(o.File, "/open/") || o.Token != "" ||
		!strings.Contains(string(o.Message), `"init"`) {
		t.Fatalf("opened: %+v", o)
	}
	if rec := b.do("GET", o.File, nil); rec.Code != 200 || rec.Body.String() != "<mxfile/>" {
		t.Fatalf("the page reads it: %d", rec.Code)
	}
	if rec := b.do("PUT", o.File, strings.NewReader("<new/>")); rec.Code != 204 || readFile(t, file) != "<new/>" {
		t.Fatalf("the page saves it: %d", rec.Code)
	}
	// The app itself is never given the link, and could not use it.
	if rec := b.do("GET", o.File, nil, "Origin", diagramOrigin); rec.Code != 403 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("from the app: %d", rec.Code)
	}
}

// An office app that takes the question and says nothing holds back neither the list nor the other apps, and its answer
// counts once it comes.
func TestOpenersWithAnAppThatHangs(t *testing.T) {
	d, c, sub, office := openDrive(t)
	answer, asked := make(chan struct{}), make(chan struct{}, 10)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked <- struct{}{}
		<-answer
		office.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	open := true
	release := func() {
		if open {
			open = false
			close(answer)
		}
	}
	t.Cleanup(release)
	c.Handlers[0].Wopi.Discovery = srv.URL + "/hosting/discovery"
	apply(t, d, c)
	b := signIn(t, d, sub, c.People[0].ID)
	list := func() (map[string]Opener, time.Duration) {
		t.Helper()
		start := time.Now()
		rec := b.do("GET", "/api/open", nil)
		took := time.Since(start)
		var out struct {
			Apps []Opener `json:"apps"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); rec.Code != 200 || err != nil {
			t.Fatalf("openers: %d %v", rec.Code, err)
		}
		apps := map[string]Opener{}
		for _, a := range out.Apps {
			apps[a.App] = a
		}
		return apps, took
	}
	for range 2 {
		apps, took := list()
		if apps["office"].Ready || !apps["diagrams"].Ready || len(apps["diagrams"].Types) != 4 {
			t.Fatalf("while it hangs: %+v", apps)
		}
		if took > 5*time.Second {
			t.Fatalf("the list took %v", took)
		}
	}
	if len(asked) != 1 {
		t.Fatalf("asked %d times at once", len(asked))
	}
	release()
	for start := time.Now(); ; time.Sleep(10 * time.Millisecond) {
		if apps, _ := list(); apps["office"].Ready && apps["office"].Types["docx"].Write {
			break
		}
		if time.Since(start) > 10*time.Second {
			t.Fatal("its answer never counted")
		}
	}
	if len(asked) != 1 {
		t.Fatalf("asked %d times", len(asked))
	}
}

// An app that gets another address while it hangs at the old one: who waits gets the answer of the new one.
func TestDiscoveryAtAnotherAddress(t *testing.T) {
	office := httptest.NewServer(&fakeOffice{})
	t.Cleanup(office.Close)
	asked := make(chan struct{}, 1)
	hangs := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		asked <- struct{}{}
		<-r.Context().Done()
	}))
	t.Cleanup(hangs.Close)
	at := func(address string) *Handler {
		return &Handler{App: "office", Origin: officeOrigin, Wopi: &WopiHandler{Discovery: address}}
	}
	var cache discoveryCache
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	type result struct {
		found *discovery
		err   error
	}
	first := make(chan result, 1)
	go func() {
		found, err := cache.get(ctx, at(hangs.URL), discoveryFresh)
		first <- result{found, err}
	}()
	<-asked
	if found, err := cache.get(ctx, at(office.URL), discoveryFresh); err != nil || !found.edits("docx") {
		t.Fatalf("the new address: %v", err)
	}
	if got := <-first; got.err != nil || !got.found.edits("docx") || ctx.Err() != nil {
		t.Fatalf("who waited for the old one: %v", got.err)
	}
}

func TestOpeners(t *testing.T) {
	d, c, sub, office := openDrive(t)
	anna, bob := c.People[0], c.People[1]
	b := signIn(t, d, sub, anna.ID)
	get := func(b *browser) (map[string]Opener, map[string]string) {
		t.Helper()
		rec := b.do("GET", "/api/open", nil)
		var out struct {
			Apps     []Opener          `json:"apps"`
			Defaults map[string]string `json:"defaults"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); rec.Code != 200 || err != nil {
			t.Fatalf("openers: %d %v", rec.Code, err)
		}
		apps := map[string]Opener{}
		for _, a := range out.Apps {
			apps[a.App] = a
		}
		return apps, out.Defaults
	}
	office.set(func(f *fakeOffice) { f.down = true })
	apps, _ := get(b)
	if apps["office"].Ready || len(apps["diagrams"].Types) != 4 || !apps["diagrams"].Ready {
		t.Fatalf("while the office app starts: %+v", apps)
	}
	if apps["diagrams"].Types["svg"] != (OpenerType{Name: "Look"}) || !apps["diagrams"].Types["txt"].Write {
		t.Fatalf("diagrams: %+v", apps["diagrams"])
	}
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.docx"), "a")
	placeFile(t, filepath.Join(HomePath(anna.ID), "a.odt"), "a")
	_ = os.Mkdir(filepath.Join(HomePath(anna.ID), "folder.docx"), 0o755)
	_ = os.Symlink("a.docx", filepath.Join(HomePath(anna.ID), "link.docx"))
	if code, out := b.json("POST", "/api/open", map[string]string{"path": "/home/a.docx", "app": "office"}); code != 502 || out["error"] != "app_unreachable" {
		t.Fatalf("while it starts: %d %v", code, out)
	}
	office.set(func(f *fakeOffice) { f.down = false })
	d.discoveries.m["office"].failedAt = time.Time{}
	// (The list does not wait longer than openersWait, however slow this machine is now.)
	for start := time.Now(); time.Since(start) < 10*time.Second; {
		if apps, _ = get(b); apps["office"].Ready {
			break
		}
	}
	if o := apps["office"]; !o.Ready || len(o.Types) != 2 || !o.Types["docx"].Write || o.Types["doc"].Write {
		t.Fatalf("office: %+v", o)
	}
	// It was updated and opens more: a type it did not have is asked for again.
	for name, want := range map[string]string{"/home/a.odt": "type_not_opened", "/home/folder.docx": "not_found", "/home/link.docx": "not_found",
		"/home": "top", "/home/none.docx": "not_found", "/home/.youeye-drive/x.docx": "not_found", "/elsewhere/a.docx": "not_found"} {
		if _, out := b.json("POST", "/api/open", map[string]string{"path": name, "app": "office"}); out["error"] != want {
			t.Fatalf("%s: %v", name, out)
		}
	}
	office.set(func(f *fakeOffice) {
		f.extra = `<action name="edit" ext="odt" urlsrc="https://office.example.com/browser/ab/cool.html?"/>`
	})
	d.discoveries.m["office"].at = time.Now().Add(-discoveryRetry)
	o := openIn(t, b, "/home/a.odt", "office")
	if !strings.HasPrefix(o.URL, officeOrigin+"/browser/ab/cool.html?WOPISrc=http%3A%2F%2F10.76.0.193%3A3004%2Fwopi%2Ffiles%2F") || !strings.HasSuffix(o.URL, "&lang=fr") {
		t.Fatalf("address: %s", o.URL)
	}
	// It does not answer for a while: what it said before still counts.
	office.set(func(f *fakeOffice) { f.down = true })
	d.discoveries.m["office"].at = time.Now().Add(-2 * discoveryFresh)
	if apps, _ = get(b); !apps["office"].Ready {
		t.Fatal("the kept answer is gone")
	}

	// Defaults are each person's own, and survive a restart.
	for _, step := range []struct {
		kind, app string
		status    int
	}{{"docx", "office", 204}, {"txt", "ask", 204}, {"svg", "diagrams", 204}, {"svg", "", 204}, {"docx", "nothing", 400}, {"../x", "ask", 400}} {
		if code, _ := b.json("PUT", "/api/open/default", map[string]string{"type": step.kind, "app": step.app}); code != step.status {
			t.Fatalf("default %+v: %d", step, code)
		}
	}
	if _, defaults := get(b); len(defaults) != 2 || defaults["docx"] != "office" || defaults["txt"] != "ask" {
		t.Fatalf("defaults: %v", defaults)
	}
	again := &Drive{StateDir: d.StateDir, log: discardLogger()}
	again.withOpens(func(s *openStore, _ time.Time) bool {
		if s.defaults[anna.ID]["docx"] != "office" {
			t.Errorf("after a restart: %v", s.defaults)
		}
		return false
	})
	bobs := signIn(t, d, sub, bob.ID)
	apps, defaults := get(bobs)
	if _, ok := apps["diagrams"]; ok || len(apps) != 1 || len(defaults) != 0 {
		t.Fatalf("bob: %v %v", apps, defaults)
	}
	// The page may show and post to the apps that are the person's, and no other.
	csp := bobs.do("GET", "/files/home", nil).Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "frame-src 'self' https://home.example.com "+officeOrigin+" https://id.example.com;") ||
		!strings.Contains(csp, "form-action 'self' "+officeOrigin+";") || strings.Contains(csp, diagramOrigin) {
		t.Fatalf("policy: %s", csp)
	}
}

func TestHandlersValidate(t *testing.T) {
	good := func() *Config {
		c := testConfig()
		c.Handlers = []Handler{{App: "office", Name: "Office", Origin: officeOrigin, People: []string{c.People[0].ID},
			Wopi:  &WopiHandler{Discovery: "http://10.76.0.194:80/hosting/discovery", Gateway: "10.76.0.193", Clients: "10.76.0.192/27"},
			Files: []FileHandler{{Types: []string{"txt"}, URL: "/?f=${open.read}"}}}}
		return c
	}
	if err := good().Validate(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(h *Handler){
		"id":              func(h *Handler) { h.App = "../x" },
		"no name":         func(h *Handler) { h.Name = "" },
		"http":            func(h *Handler) { h.Origin = "http://office.example.com" },
		"policy":          func(h *Handler) { h.Origin = "https://a.example.com;script-src" },
		"stranger":        func(h *Handler) { h.People = []string{"nobody"} },
		"nothing":         func(h *Handler) { h.Wopi, h.Files = nil, nil },
		"discovery name":  func(h *Handler) { h.Wopi.Discovery = "http://office/hosting/discovery" },
		"discovery https": func(h *Handler) { h.Wopi.Discovery = "https://10.76.0.194/hosting/discovery" },
		"gateway":         func(h *Handler) { h.Wopi.Gateway = "gw" },
		"everyone":        func(h *Handler) { h.Wopi.Clients = "0.0.0.0/0" },
		"type":            func(h *Handler) { h.Files[0].Types = []string{"T.XT"} },
		"other host":      func(h *Handler) { h.Files[0].URL = "//evil.example.com/" },
		"variable":        func(h *Handler) { h.Files[0].URL = "/${open.token}" },
		"by":              func(h *Handler) { h.Files[0].By = "mail" },
		"no messages":     func(h *Handler) { h.Files[0].By = "message" },
	} {
		c := good()
		change(&c.Handlers[0])
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	twice := good()
	twice.Handlers = append(twice.Handlers, twice.Handlers[0])
	if twice.Validate() == nil {
		t.Error("an app twice: accepted")
	}
}

// A Control Panel of another release may write more than this Drive knows, and one before file handlers wrote the
// office apps' names: both are read, and what is not known is left out.
func TestConfigOfAnotherRelease(t *testing.T) {
	_, c, _, _ := openDrive(t)
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	var all map[string]any
	if err := json.Unmarshal(raw, &all); err != nil {
		t.Fatal(err)
	}
	all["later"] = map[string]any{"a": 1}
	all["web"].(map[string]any)["office"] = []any{map[string]any{"id": "office", "name": "Office"}}
	all["handlers"].([]any)[0].(map[string]any)["later"] = true
	read := func() *Config {
		t.Helper()
		raw, _ := json.Marshal(all)
		name := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(name, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := ReadConfig(name)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got := read(); len(got.Handlers) != len(c.Handlers) || got.Web == nil {
		t.Fatalf("handlers %d, want %d", len(got.Handlers), len(c.Handlers))
	}
	delete(all, "handlers")
	if got := read(); len(got.Handlers) != 0 || len(got.People) != len(c.People) {
		t.Fatalf("a config without handlers: %d handlers, %d people", len(got.Handlers), len(got.People))
	}
}

// Another program that puts a new version of a document in its place takes the old one away for a moment: the office
// app's lock stays. A folder that is gone, or a link in the file's place, is another matter.
func TestWopiLockWhileReplaced(t *testing.T) {
	d, c, sub, _ := openDrive(t)
	anna := c.People[0]
	dir := filepath.Join(HomePath(anna.ID), "Papers")
	doc := filepath.Join(dir, "a.docx")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	placeFile(t, doc, "a")
	b := signIn(t, d, sub, anna.ID)
	o := openIn(t, b, "/home/Papers/a.docx", "office")
	src := wopiSrc(t, o).String()
	app := wopiClient{t: t, d: d, from: officeAddr}
	do := func(override, lock string) (int, string) {
		rec := app.call("POST", src, o.Token, "", "X-WOPI-Override", override, "X-WOPI-Lock", lock)
		return rec.Code, rec.Header().Get("X-WOPI-Lock")
	}
	save := func(text string) int {
		return app.call("POST", src+"/contents", o.Token, text, "X-WOPI-Override", "PUT", "X-WOPI-Lock", "one").Code
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	if code, _ := do("LOCK", "one"); code != 200 {
		t.Fatalf("locked: %d", code)
	}
	must(os.Rename(doc, doc+".bak"))
	if code := save("too early"); code != 404 {
		t.Fatalf("a save while it is away: %d", code)
	}
	must(os.Rename(doc+".bak", doc))
	if code, held := do("REFRESH_LOCK", "one"); code != 200 || held != "" {
		t.Fatalf("the lock once it is back: %d %q", code, held)
	}
	if code := save("b"); code != 200 || readFile(t, doc) != "b" {
		t.Fatalf("a save once it is back: %d", code)
	}
	// Its folder gone, and back: nobody holds it.
	must(os.Rename(dir, dir+" old"))
	save("too early")
	must(os.Rename(dir+" old", dir))
	if code, held := do("REFRESH_LOCK", "one"); code != 409 || held != "" {
		t.Fatalf("the lock after its folder was gone: %d %q", code, held)
	}
	// Gone for good: the lock ends at its time.
	if code, _ := do("LOCK", "one"); code != 200 {
		t.Fatalf("locked again: %d", code)
	}
	must(os.Remove(doc))
	save("gone")
	var file string
	age(d, o.Token, func(s *openSession) { file = s.File })
	if held, _ := d.lockOf(file); held != "one" {
		t.Fatalf("the lock of a deleted file: %q", held)
	}
	d.opens.mu.Lock()
	lock := d.opens.Locks[file]
	left := time.Until(lock.Expires)
	lock.Expires = time.Now()
	d.opens.Locks[file] = lock
	d.opens.mu.Unlock()
	if left > lockFor {
		t.Fatalf("it lasts %v more", left)
	}
	if held, _ := d.lockOf(file); held != "" {
		t.Fatalf("the lock after its time: %q", held)
	}
}
