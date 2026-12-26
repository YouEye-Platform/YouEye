package drive

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const testOrigin = "https://drive.example.com"

// fakeIdentity is the stand-in YouEye ID's sessions: each sign-in makes a new one (sid-1, sid-2…), owned by the
// person who signed in; ended ones are refused by its session check, and down answers every check with 503.
type fakeIdentity struct {
	mu     sync.Mutex
	owner  map[string]string // session → person
	ended  map[string]bool
	down   bool
	checks int
	last   string // the newest session
}

func (f *fakeIdentity) end(sid string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ended[sid] = true
}

func (f *fakeIdentity) setDown(down bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.down = down
}

// fakeIDToken is an ID token as the stand-in gives one (only its payload is read).
func fakeIDToken(sub, sid string) string {
	payload, _ := json.Marshal(map[string]string{"sub": sub, "sid": sid})
	return "eyJhbGciOiJIUzI1NiJ9." + base64.RawURLEncoding.EncodeToString(payload) + ".c2ln"
}

// webDrive is a Drive with its pages on, a stand-in YouEye ID (whoever signs in is `sub`), and the pages' files.
func webDrive(t *testing.T) (*Drive, *Config, *string) {
	d, c, sub, _ := webDriveWithIdentity(t)
	return d, c, sub
}

func webDriveWithIdentity(t *testing.T) (*Drive, *Config, *string, *fakeIdentity) {
	t.Helper()
	d, c, root := testDrive(t)
	sub := new(string)
	fake := &fakeIdentity{owner: map[string]string{}, ended: map[string]bool{}}
	identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fake.mu.Lock()
		defer fake.mu.Unlock()
		switch r.URL.Path {
		case "/application/o/token":
			_ = r.ParseForm()
			if r.Form.Get("client_secret") != strings.Repeat("s", 40) || r.Form.Get("code") != "good-code" ||
				r.Form.Get("code_verifier") == "" || r.Form.Get("redirect_uri") != testOrigin+"/auth/callback" {
				http.Error(w, "no", http.StatusBadRequest)
				return
			}
			fake.last = fmt.Sprintf("sid-%d", len(fake.owner)+1)
			fake.owner[fake.last] = *sub
			writeJSON(w, 200, map[string]string{"access_token": "at-" + *sub, "id_token": fakeIDToken(*sub, fake.last)})
		case "/application/o/userinfo":
			if r.Header.Get("Authorization") != "Bearer at-"+*sub {
				http.Error(w, "no", http.StatusUnauthorized)
				return
			}
			writeJSON(w, 200, map[string]string{"sub": *sub, "sid": fake.last, "preferred_username": "x"})
		case "/identity/session/check":
			fake.checks++
			if fake.down {
				http.Error(w, "down", http.StatusServiceUnavailable)
				return
			}
			h := r.Header
			sid := h.Get("X-YouEye-Expected-Sid")
			issued, err := strconv.ParseInt(h.Get("X-YouEye-Session-Issued-At"), 10, 64)
			if h.Get("X-YouEye-Client-Id") != "youeye-drive" || h.Get("X-YouEye-Client-Secret") != strings.Repeat("s", 40) ||
				err != nil || issued <= 0 || issued > time.Now().Unix()+30 ||
				fake.owner[sid] == "" || fake.owner[sid] != h.Get("X-YouEye-Expected-Sub") || fake.ended[sid] {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(identity.Close)
	c.Web = &WebConfig{Origin: testOrigin, Domain: "example.com", Dashboard: "https://home.example.com",
		SiteName: "The Millers", IdentityURL: "https://id.example.com", IdentityInternalURL: identity.URL,
		ClientID: "youeye-drive", Language: "de"}
	c.People[0].Language = "fr"
	c.People[0].Admin = true
	c.Apps[0].Icon = "https://home.example.com/icons/jellyfin.png"
	c.Apps[0].IconDark = "tile"
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.StateDir, "identity-client-secret"), []byte(strings.Repeat("s", 40)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	d.WebAssets = filepath.Join(root, "web")
	_ = os.MkdirAll(filepath.Join(d.WebAssets, "assets"), 0o755)
	_ = os.WriteFile(filepath.Join(d.WebAssets, "index.html"), []byte("<!doctype html><div id=root></div>"), 0o644)
	_ = os.WriteFile(filepath.Join(d.WebAssets, "assets", "app-1.js"), []byte("console.log(1)"), 0o644)
	return d, c, sub, fake
}

// browser is one person's browser on Drive's pages.
type browser struct {
	t       *testing.T
	h       http.Handler
	cookies map[string]string
	csrf    string
}

func (b *browser) do(method, target string, body io.Reader, headers ...string) *httptest.ResponseRecorder {
	b.t.Helper()
	req := httptest.NewRequest(method, testOrigin+target, body)
	for name, value := range b.cookies {
		req.AddCookie(&http.Cookie{Name: name, Value: value})
	}
	if method != "GET" && method != "HEAD" {
		req.Header.Set("Origin", testOrigin)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if b.csrf != "" {
			req.Header.Set("X-Drive-CSRF", b.csrf)
		}
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	b.h.ServeHTTP(rec, req)
	for _, c := range rec.Result().Cookies() {
		if c.MaxAge < 0 {
			delete(b.cookies, c.Name)
		} else {
			b.cookies[c.Name] = c.Value
		}
	}
	return rec
}

func (b *browser) json(method, target string, body any) (int, map[string]any) {
	b.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	rec := b.do(method, target, reader)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

// signIn goes through YouEye ID as person and loads the pages' first answer.
func signIn(t *testing.T, d *Drive, sub *string, person string) *browser {
	t.Helper()
	b := &browser{t: t, h: d.webHandler(), cookies: map[string]string{}}
	rec := b.do("GET", "/auth/sign-in?next=/files/home", nil)
	if rec.Code != http.StatusFound {
		t.Fatalf("sign-in: %d", rec.Code)
	}
	to, _ := url.Parse(rec.Header().Get("Location"))
	q := to.Query()
	if to.Host != "id.example.com" || q.Get("client_id") != "youeye-drive" || q.Get("code_challenge_method") != "S256" ||
		q.Get("redirect_uri") != testOrigin+"/auth/callback" {
		t.Fatalf("sign-in went to %s", to)
	}
	*sub = person
	rec = b.do("GET", "/auth/callback?code=good-code&state="+url.QueryEscape(q.Get("state")), nil)
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/files/home" {
		t.Fatalf("callback: %d %s %s", rec.Code, rec.Header().Get("Location"), rec.Body)
	}
	code, me := b.json("GET", "/api/me", nil)
	if code != 200 {
		t.Fatalf("me: %d %v", code, me)
	}
	b.csrf = me["csrf"].(string)
	return b
}

func TestWebSignIn(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := c.People[0]
	h := d.webHandler()

	// Not signed in: the API says so, a page sends to sign in.
	b := &browser{t: t, h: h, cookies: map[string]string{}}
	if code, out := b.json("GET", "/api/files?path=/home", nil); code != 401 || out["error"] != "sign_in" {
		t.Fatalf("no session: %d %v", code, out)
	}
	if rec := b.do("GET", "/files/home?x=1", nil); rec.Code != http.StatusFound ||
		rec.Header().Get("Location") != "/auth/sign-in?next="+url.QueryEscape("/files/home?x=1") {
		t.Fatalf("page without session: %d %s", rec.Code, rec.Header().Get("Location"))
	}
	// The built files load without a session.
	if rec := b.do("GET", "/assets/app-1.js", nil); rec.Code != 200 || !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("asset: %d", rec.Code)
	}
	if rec := b.do("GET", "/assets/../index.html", nil); rec.Code == 200 && rec.Body.String() != "" && !strings.Contains(rec.Header().Get("Location"), "sign-in") {
		t.Fatalf("asset path escape: %d", rec.Code)
	}

	// A callback with a wrong state starts again; a code YouEye ID refuses fails plainly.
	if rec := b.do("GET", "/auth/callback?code=good-code&state=forged", nil); rec.Code != http.StatusFound ||
		rec.Header().Get("Location") != "/auth/sign-in" {
		t.Fatalf("forged state: %d %s", rec.Code, rec.Header().Get("Location"))
	}
	rec := b.do("GET", "/auth/sign-in", nil)
	to, _ := url.Parse(rec.Header().Get("Location"))
	*sub = anna.ID
	if rec := b.do("GET", "/auth/callback?code=bad-code&state="+url.QueryEscape(to.Query().Get("state")), nil); rec.Code != http.StatusBadGateway {
		t.Fatalf("refused code: %d", rec.Code)
	}
	if _, ok := b.cookies[sessionCookie]; ok {
		t.Fatal("a refused code gave a session")
	}

	// Someone YouEye ID signs in who is not in Drive's config (not set up yet) gets no session.
	stranger := &browser{t: t, h: h, cookies: map[string]string{}}
	rec = stranger.do("GET", "/auth/sign-in", nil)
	to, _ = url.Parse(rec.Header().Get("Location"))
	*sub = "33333333-3333-4333-8333-333333333333"
	if rec := stranger.do("GET", "/auth/callback?code=good-code&state="+url.QueryEscape(to.Query().Get("state")), nil); rec.Code != http.StatusForbidden {
		t.Fatalf("person not in Drive: %d", rec.Code)
	}
	if _, ok := stranger.cookies[sessionCookie]; ok {
		t.Fatal("someone not in Drive got a session")
	}

	b = signIn(t, d, sub, anna.ID)
	code, me := b.json("GET", "/api/me", nil)
	if code != 200 || me["language"] != "fr" || me["person"].(map[string]any)["admin"] != true || me["site_name"] != "The Millers" {
		t.Fatalf("me: %v", me)
	}
	connect := me["connect"].(map[string]any)
	if connect["smb"] != "smb://example.com/home" || connect["windows"] != `\\example.com\home` ||
		connect["webdav"] != "https://example.com/dav/" || connect["login"] != "anna~" {
		t.Fatalf("connect: %v", connect)
	}
	places := me["places"].([]any)
	if len(places) != 4 || places[0].(map[string]any)["root"] != "home" {
		t.Fatalf("places: %v", places)
	}
	var media map[string]any
	for _, p := range places {
		if p.(map[string]any)["root"] == "media" {
			media = p.(map[string]any)
		}
	}
	if media == nil || len(media["members"].([]any)) != 2 || media["apps"].([]any)[0] != "jellyfin" {
		t.Fatalf("media: %v", media)
	}
	apps := me["apps"].([]any)
	if len(apps) != 1 || apps[0].(map[string]any)["icon"] != "https://home.example.com/icons/jellyfin.png" ||
		apps[0].(map[string]any)["icon_dark"] != "tile" {
		t.Fatalf("apps: %v", apps)
	}
	// Bob is not in the folder named home: he has his Home and media only, and his language is the box's.
	bob := signIn(t, d, sub, c.People[1].ID)
	_, bobMe := bob.json("GET", "/api/me", nil)
	if len(bobMe["places"].([]any)) != 3 || bobMe["language"] != "de" {
		t.Fatalf("bob's me: %v", bobMe)
	}

	// A change needs the CSRF token and a request from Drive's own pages.
	csrf := b.csrf
	b.csrf = ""
	if code, _ := b.json("POST", "/api/folders", map[string]string{"path": "/home/x"}); code != 403 {
		t.Fatalf("no CSRF: %d", code)
	}
	b.csrf = csrf
	if rec := b.do("POST", "/api/folders", strings.NewReader(`{"path":"/home/x"}`), "Sec-Fetch-Site", "cross-site"); rec.Code != 403 {
		t.Fatalf("cross-site: %d", rec.Code)
	}
	if rec := b.do("POST", "/api/folders", strings.NewReader(`{"path":"/home/x"}`), "Origin", "https://evil.example"); rec.Code != 403 {
		t.Fatalf("other origin: %d", rec.Code)
	}
	if code, _ := b.json("POST", "/api/folders", map[string]string{"path": "/home/x"}); code != 201 {
		t.Fatalf("mkdir: %d", code)
	}

	// The page is served with its CSP once signed in.
	if rec := b.do("GET", "/files/home", nil); rec.Code != 200 || !strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-src 'self' https://home.example.com") {
		t.Fatalf("page: %d %v", rec.Code, rec.Header())
	}

	// The dashboard's tile reads the space with CORS for the dashboard only.
	rec = b.do("GET", "/api/usage", nil, "Origin", "https://home.example.com")
	if rec.Code != 200 || rec.Header().Get("Access-Control-Allow-Origin") != "https://home.example.com" ||
		rec.Header().Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatalf("usage: %d %v", rec.Code, rec.Header())
	}
	if rec := b.do("GET", "/api/usage", nil, "Origin", "https://evil.example"); rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("usage answered another origin with CORS")
	}

	// Drive's own sign-out ends the session.
	code, out := b.json("POST", "/auth/sign-out", nil)
	if code != 200 || !strings.HasPrefix(out["redirect"].(string), "https://id.example.com/application/o/youeye-drive/end-session/") {
		t.Fatalf("sign-out: %d %v", code, out)
	}
	if code, _ := b.json("GET", "/api/me", nil); code != 401 {
		t.Fatalf("after sign-out: %d", code)
	}

	// A person removed from the config is out at once.
	bob2 := signIn(t, d, sub, c.People[1].ID)
	c.People = c.People[:1]
	for i := range c.Shared {
		c.Shared[i].Members = []string{anna.ID}
	}
	raw, _ := json.Marshal(c)
	_ = os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600)
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	if code, _ := bob2.json("GET", "/api/me", nil); code != 401 {
		t.Fatalf("removed person: %d", code)
	}
}

// A Drive session lasts only as long as the YouEye ID session it was made from: signing out on the dashboard, a
// password reset or "sign out everywhere" ends it within seconds, so the next person at the same browser never gets
// the last one's Home.
func TestWebSessionFollowsYouEyeID(t *testing.T) {
	d, c, sub, identity := webDriveWithIdentity(t)
	anna, bob := c.People[0], c.People[1]

	b := signIn(t, d, sub, anna.ID)
	annaSession := identity.last
	if identity.checks == 0 {
		t.Fatal("Drive did not check the session with YouEye ID")
	}
	// Within a few seconds the answer is remembered: no check for every request.
	before := identity.checks
	for range 5 {
		if code, _ := b.json("GET", "/api/me", nil); code != 200 {
			t.Fatalf("me: %d", code)
		}
	}
	if identity.checks > before+1 {
		t.Fatalf("checked %d times for 5 requests in a row", identity.checks-before)
	}

	// Anna signs out on the dashboard (her YouEye ID session ends): her Drive cookie is no longer a session.
	identity.end(annaSession)
	forgetSessionChecks(d)
	if code, out := b.json("GET", "/api/me", nil); code != 401 || out["error"] != "sign_in" {
		t.Fatalf("after YouEye ID's sign-out: %d %v", code, out)
	}
	if code, _ := b.json("GET", "/api/files?path=/home", nil); code != 401 {
		t.Fatalf("files after YouEye ID's sign-out: %d", code)
	}
	if rec := b.do("GET", "/api/usage", nil, "Origin", "https://home.example.com"); rec.Code != 401 {
		t.Fatalf("usage after YouEye ID's sign-out: %d", rec.Code)
	}
	if rec := b.do("GET", "/files/home", nil); rec.Code != http.StatusFound || !strings.HasPrefix(rec.Header().Get("Location"), "/auth/sign-in") {
		t.Fatalf("page after YouEye ID's sign-out: %d %s", rec.Code, rec.Header().Get("Location"))
	}
	// Her Drive sign-out then has nothing left to end at YouEye ID: back to the dashboard.
	if code, out := b.json("POST", "/auth/sign-out", nil); code != 200 || out["redirect"] != "https://home.example.com" {
		t.Fatalf("sign-out of an ended session: %d %v", code, out)
	}

	// Ben signs in at the same browser: his own session, his own Home.
	b2 := signIn(t, d, sub, bob.ID)
	if _, me := b2.json("GET", "/api/me", nil); me["person"].(map[string]any)["id"] != bob.ID {
		t.Fatalf("me after the next sign-in: %v", me)
	}

	// YouEye ID can't be reached: a session checked a moment ago goes on for the few seconds the answer is kept,
	// then is refused until YouEye ID answers again. That is another answer than an ended session's: the pages stay
	// where they are and try again, since a sign-in would not answer either.
	identity.setDown(true)
	if code, _ := b2.json("GET", "/api/me", nil); code != 200 {
		t.Fatalf("within the kept answer: %d", code)
	}
	forgetSessionChecks(d)
	for _, ask := range [][2]string{{"GET", "/api/me"}, {"GET", "/api/header"}, {"GET", "/api/files?path=/home"}, {"GET", "/api/usage"},
		{"POST", "/api/folders"}, {"POST", "/api/open/x/alive"}, {"PUT", "/api/uploads/x?offset=0"}} {
		if code, out := b2.json(ask[0], ask[1], nil); code != 503 || out["error"] != "identity_down" {
			t.Fatalf("%s with YouEye ID down past the kept answer: %d %v", ask, code, out)
		}
	}
	if rec := b2.do("GET", "/files/home", nil); rec.Code != 200 || !strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("the page with YouEye ID down: %d %v", rec.Code, rec.Header())
	}
	// A browser with no session of its own is still told to sign in.
	if code, out := (&browser{t: t, h: b2.h}).json("GET", "/api/me", nil); code != 401 || out["error"] != "sign_in" {
		t.Fatalf("without a session, YouEye ID down: %d %v", code, out)
	}
	identity.setDown(false)
	if code, _ := b2.json("GET", "/api/me", nil); code != 200 {
		t.Fatalf("YouEye ID back: %d", code)
	}

	// Drive's own sign-out of a live session gives YouEye ID the ID token, so it signs out without asking again.
	code, out := b2.json("POST", "/auth/sign-out", nil)
	to, _ := url.Parse(fmt.Sprint(out["redirect"]))
	if code != 200 || to == nil || to.Host != "id.example.com" || to.Path != "/application/o/youeye-drive/end-session/" ||
		to.Query().Get("id_token_hint") != fakeIDToken(bob.ID, identity.last) ||
		to.Query().Get("post_logout_redirect_uri") != "https://home.example.com" {
		t.Fatalf("sign-out: %d %v", code, out)
	}
	if code, _ := b2.json("GET", "/api/me", nil); code != 401 {
		t.Fatalf("after sign-out: %d", code)
	}
}

func TestLocalNext(t *testing.T) {
	for next, want := range map[string]string{
		"/files/home": "/files/home", "": "/", "//evil.example/x": "/", "/\\evil.example": "/", "https://evil.example": "/",
		"/auth/sign-in": "/", "/api/me": "/", "/files?x=1": "/files?x=1",
	} {
		if got := localNext(next); got != want {
			t.Errorf("localNext(%q) = %q, want %q", next, got, want)
		}
	}
}

func list(t *testing.T, b *browser, p string) []string {
	t.Helper()
	code, out := b.json("GET", "/api/files?path="+url.QueryEscape(p), nil)
	if code != 200 {
		t.Fatalf("list %s: %d %v", p, code, out)
	}
	var names []string
	for _, e := range out["entries"].([]any) {
		names = append(names, e.(map[string]any)["name"].(string))
	}
	return names
}

func TestWebFiles(t *testing.T) {
	d, c, sub := webDrive(t)
	anna, bob := c.People[0], c.People[1]
	b := signIn(t, d, sub, anna.ID)
	home := HomePath(anna.ID)
	_ = os.WriteFile(filepath.Join(home, "a.txt"), []byte("hello"), 0o600)
	_ = os.WriteFile(filepath.Join(home, "page.html"), []byte("<script>alert(1)</script>"), 0o600)
	_ = os.WriteFile(filepath.Join(home, ".DS_Store"), []byte("x"), 0o600)
	_ = os.Symlink("/etc", filepath.Join(home, "etc-link"))

	for _, dir := range []string{"/home/Docs", "/home/x"} {
		if code, _ := b.json("POST", "/api/folders", map[string]string{"path": dir}); code != 201 {
			t.Fatalf("mkdir: %d", code)
		}
	}
	info, _ := os.Stat(filepath.Join(home, "Docs"))
	if uid, _ := owner(info); uid != anna.UID || info.Mode().Perm() != 0o700 {
		t.Fatalf("folder owner %d mode %v", uid, info.Mode())
	}
	if code, out := b.json("POST", "/api/folders", map[string]string{"path": "/home/Docs"}); code != 409 || out["error"] != "exists" {
		t.Fatalf("mkdir twice: %d %v", code, out)
	}
	for _, bad := range []string{"/home/" + internalDir, "/home/" + internalDir + "/x", "/home/../x", "/home/a/../../x", "home/x", "/nowhere/x", "/home"} {
		if code, _ := b.json("POST", "/api/folders", map[string]string{"path": bad}); code < 400 {
			t.Fatalf("mkdir %q: %d", bad, code)
		}
	}
	if got := strings.Join(list(t, b, "/home"), ","); got != "Docs,x,a.txt,page.html" {
		t.Fatalf("list: %s", got)
	}

	// Rename; a taken name is refused.
	if code, out := b.json("POST", "/api/rename", map[string]string{"path": "/home/a.txt", "name": "b.txt"}); code != 200 || out["path"] != "/home/b.txt" {
		t.Fatalf("rename: %d %v", code, out)
	}
	if code, _ := b.json("POST", "/api/rename", map[string]string{"path": "/home/b.txt", "name": "page.html"}); code != 409 {
		t.Fatalf("rename onto a name: %d", code)
	}
	if code, _ := b.json("POST", "/api/rename", map[string]string{"path": "/home/b.txt", "name": "x/y"}); code != 400 {
		t.Fatalf("rename with a slash: %d", code)
	}

	// Move into a folder; into itself is refused; across to a shared folder it is copied with the household's owner.
	code, out := b.json("POST", "/api/move", map[string]any{"paths": []string{"/home/b.txt"}, "to": "/home/Docs"})
	if code != 200 || out["results"].([]any)[0].(map[string]any)["to"] != "/home/Docs/b.txt" {
		t.Fatalf("move: %d %v", code, out)
	}
	_, out = b.json("POST", "/api/move", map[string]any{"paths": []string{"/home/Docs"}, "to": "/home/Docs"})
	if out["results"].([]any)[0].(map[string]any)["error"] != "into_itself" {
		t.Fatalf("move into itself: %v", out)
	}
	_, out = b.json("POST", "/api/copy", map[string]any{"paths": []string{"/home/Docs"}, "to": "/media"})
	if out["results"].([]any)[0].(map[string]any)["to"] != "/media/Docs" {
		t.Fatalf("copy to shared: %v", out)
	}
	info, err := os.Stat(filepath.Join(SharedPath("media"), "Docs", "b.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if uid, gid := owner(info); uid != HouseholdUID || gid != HouseholdGID || info.Mode().Perm() != 0o664 {
		t.Fatalf("copied file owner %d:%d mode %v", uid, gid, info.Mode())
	}
	// A second copy gets a free name.
	_, out = b.json("POST", "/api/copy", map[string]any{"paths": []string{"/home/Docs"}, "to": "/media"})
	if out["results"].([]any)[0].(map[string]any)["to"] != "/media/Docs (2)" {
		t.Fatalf("second copy: %v", out)
	}
	_, out = b.json("POST", "/api/move", map[string]any{"paths": []string{"/home/page.html"}, "to": "/media"})
	if out["results"].([]any)[0].(map[string]any)["to"] != "/media/page.html" {
		t.Fatalf("move to shared: %v", out)
	}
	if _, err := os.Stat(filepath.Join(home, "page.html")); !os.IsNotExist(err) {
		t.Fatal("a move across left the source")
	}

	// Downloads: an attachment, never a page of Drive's; a picture inline; a folder as a zip.
	rec := b.do("GET", "/api/download?path="+url.QueryEscape("/media/page.html"), nil)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "application/octet-stream" ||
		!strings.HasPrefix(rec.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("download html: %d %v", rec.Code, rec.Header())
	}
	rec = b.do("GET", "/api/download?inline=1&path="+url.QueryEscape("/media/page.html"), nil)
	if strings.HasPrefix(rec.Header().Get("Content-Disposition"), "inline") {
		t.Fatal("html shown inline")
	}
	_ = os.WriteFile(filepath.Join(home, "Docs", "p.png"), []byte("\x89PNG"), 0o600)
	rec = b.do("GET", "/api/download?inline=1&path="+url.QueryEscape("/home/Docs/p.png"), nil)
	if rec.Header().Get("Content-Type") != "image/png" || !strings.HasPrefix(rec.Header().Get("Content-Disposition"), "inline") {
		t.Fatalf("picture inline: %v", rec.Header())
	}
	rec = b.do("GET", "/api/download?path="+url.QueryEscape("/home/Docs"), nil)
	zr, err := zip.NewReader(bytes.NewReader(rec.Body.Bytes()), int64(rec.Body.Len()))
	if err != nil {
		t.Fatalf("zip: %v", err)
	}
	var zipped []string
	for _, f := range zr.File {
		zipped = append(zipped, f.Name)
	}
	if strings.Join(zipped, ",") != "b.txt,p.png" {
		t.Fatalf("zip holds %v", zipped)
	}
	if rec := b.do("GET", "/api/download?path="+url.QueryEscape("/home/etc-link/passwd"), nil); rec.Code == 200 {
		t.Fatal("a link out of the Home was followed")
	}

	// Delete goes to the trash, hidden everywhere; restore puts it back; remove deletes it for good.
	_, out = b.json("POST", "/api/delete", map[string]any{"paths": []string{"/home/Docs", "/media/page.html"}})
	for _, r := range out["results"].([]any) {
		if r.(map[string]any)["error"] != nil {
			t.Fatalf("delete: %v", out)
		}
	}
	if got := strings.Join(list(t, b, "/home"), ","); got != "x" {
		t.Fatalf("after delete: %s", got)
	}
	if code, _ := b.json("GET", "/api/files?path="+url.QueryEscape("/home/"+internalDir), nil); code != 404 {
		t.Fatalf("Drive's folder listed: %d", code)
	}
	info, _ = os.Stat(filepath.Join(home, internalDir))
	if uid, _ := owner(info); uid != anna.UID || info.Mode().Perm() != 0o700 {
		t.Fatalf("Drive's folder in a Home: %d %v", uid, info.Mode())
	}
	code, out = b.json("GET", "/api/trash", nil)
	items := out["items"].([]any)
	if code != 200 || len(items) != 2 {
		t.Fatalf("trash: %v", out)
	}
	var docsID, pageID string
	for _, it := range items {
		m := it.(map[string]any)
		switch m["path"] {
		case "/home/Docs":
			docsID = m["id"].(string)
			if m["dir"] != true || m["size"].(float64) != 9 {
				t.Fatalf("trash item: %v", m)
			}
		case "/media/page.html":
			pageID = m["id"].(string)
		}
	}
	// Bob sees the shared folder's trash (marked not his) and not Anna's Home's.
	bb := signIn(t, d, sub, bob.ID)
	_, bobTrash := bb.json("GET", "/api/trash", nil)
	if bt := bobTrash["items"].([]any); len(bt) != 1 || bt[0].(map[string]any)["mine"] != false {
		t.Fatalf("bob's trash: %v", bobTrash)
	}
	_, out = bb.json("POST", "/api/trash/remove", map[string]any{"ids": []string{docsID}})
	if out["results"].([]any)[0].(map[string]any)["error"] != "not_found" {
		t.Fatalf("bob removed Anna's trash item: %v", out)
	}
	// Bob can't see Anna's Home at all: his "home" is his own.
	if got := list(t, bb, "/home"); len(got) != 0 {
		t.Fatalf("bob's home lists %v", got)
	}

	// The folder it was in is made again on restore; a name taken meanwhile gets a number.
	_ = os.WriteFile(filepath.Join(home, "Docs"), []byte("now a file"), 0o600)
	_, out = b.json("POST", "/api/trash/restore", map[string]any{"ids": []string{docsID}})
	if out["results"].([]any)[0].(map[string]any)["to"] != "/home/Docs (2)" {
		t.Fatalf("restore: %v", out)
	}
	if _, err := os.Stat(filepath.Join(home, "Docs (2)", "b.txt")); err != nil {
		t.Fatal(err)
	}
	_, out = b.json("POST", "/api/trash/remove", map[string]any{"ids": []string{pageID}})
	if out["results"].([]any)[0].(map[string]any)["error"] != nil {
		t.Fatalf("remove: %v", out)
	}
	if _, out = b.json("GET", "/api/trash", nil); len(out["items"].([]any)) != 0 {
		t.Fatalf("trash after: %v", out)
	}

	// Old trash is deleted by the purge.
	_, _ = b.json("POST", "/api/delete", map[string]any{"paths": []string{"/home/x"}})
	d.purge(time.Now().Add(TrashKeep - time.Hour))
	if _, out = b.json("GET", "/api/trash", nil); len(out["items"].([]any)) != 1 {
		t.Fatalf("purged too soon: %v", out)
	}
	d.purge(time.Now().Add(TrashKeep + time.Hour))
	if _, out = b.json("GET", "/api/trash", nil); len(out["items"].([]any)) != 0 {
		t.Fatalf("not purged: %v", out)
	}

	// WebDAV and SMB never show Drive's folder either.
	conf, _ := os.ReadFile(d.Samba.Conf)
	if !strings.Contains(string(conf), "veto files = /"+internalDir+"/") {
		t.Fatal("smb.conf hides nothing")
	}
	fsys := openDavFS(d.currentConfig(), anna)
	defer fsys.Close()
	f, err := fsys.OpenFile(t.Context(), "/home", os.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	infos, _ := f.Readdir(0)
	f.Close()
	for _, i := range infos {
		if i.Name() == internalDir {
			t.Fatal("WebDAV lists Drive's folder")
		}
	}
	if _, err := fsys.Stat(t.Context(), "/home/"+internalDir+"/trash"); !os.IsNotExist(err) {
		t.Fatalf("WebDAV reaches Drive's folder: %v", err)
	}
}

func TestWebUpload(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := c.People[0]
	b := signIn(t, d, sub, anna.ID)
	data := bytes.Repeat([]byte("0123456789"), 1000)
	modified := time.Date(2024, 5, 1, 12, 0, 0, 0, time.UTC)
	code, out := b.json("POST", "/api/uploads", map[string]any{"path": "/home", "name": "big.bin", "size": len(data), "modified": modified.UnixMilli()})
	if code != 201 {
		t.Fatalf("start: %d %v", code, out)
	}
	id := out["id"].(string)
	put := func(offset int, chunk []byte) *httptest.ResponseRecorder {
		return b.do("PUT", "/api/uploads/"+id, bytes.NewReader(chunk), "Upload-Offset", strconv.Itoa(offset))
	}
	if rec := put(0, data[:4000]); rec.Code != 200 {
		t.Fatalf("piece 1: %d %s", rec.Code, rec.Body)
	}
	// A piece sent again after a break: Drive says where it is.
	rec := put(0, data[:4000])
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), `"offset":4000`) {
		t.Fatalf("piece again: %d %s", rec.Code, rec.Body)
	}
	if code, out := b.json("GET", "/api/uploads/"+id, nil); code != 200 || out["offset"].(float64) != 4000 {
		t.Fatalf("status: %d %v", code, out)
	}
	// Finishing early is refused; more than the size is refused.
	if code, _ := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 409 {
		t.Fatalf("early finish: %d", code)
	}
	if rec := put(4000, append(append([]byte{}, data[4000:]...), 'x')); rec.Code != 400 {
		t.Fatalf("too much: %d", rec.Code)
	}
	if rec := put(4000, data[4000:]); rec.Code != 200 {
		t.Fatalf("piece 2: %d %s", rec.Code, rec.Body)
	}
	// Someone else can't touch it.
	bob := signIn(t, d, sub, c.People[1].ID)
	if code, _ := bob.json("GET", "/api/uploads/"+id, nil); code != 404 {
		t.Fatalf("bob sees Anna's upload: %d", code)
	}
	_ = os.WriteFile(filepath.Join(HomePath(anna.ID), "big.bin"), []byte("old"), 0o600)
	code, out = b.json("POST", "/api/uploads/"+id+"/finish", nil)
	if code != 200 || out["path"] != "/home/big (2).bin" {
		t.Fatalf("finish: %d %v", code, out)
	}
	file := filepath.Join(HomePath(anna.ID), "big (2).bin")
	got, _ := os.ReadFile(file)
	info, _ := os.Stat(file)
	if !bytes.Equal(got, data) || !info.ModTime().Equal(modified) {
		t.Fatalf("uploaded file: %d bytes, %v", len(got), info.ModTime())
	}
	if uid, _ := owner(info); uid != anna.UID || info.Mode().Perm() != 0o600 {
		t.Fatalf("uploaded owner %d mode %v", uid, info.Mode())
	}
	// No part is left; only the finished note, for an hour (finishedFor).
	if entries, _ := os.ReadDir(filepath.Join(HomePath(anna.ID), uploadsDir)); len(entries) != 1 || !strings.HasSuffix(entries[0].Name(), ".json") {
		t.Fatalf("upload left %v", entries)
	}

	// An upload nobody carries on with goes after uploadKeep; a cancelled one at once.
	_, out = b.json("POST", "/api/uploads", map[string]any{"path": "/media", "name": "v.mp4", "size": 10})
	stale := out["id"].(string)
	_, out = b.json("POST", "/api/uploads", map[string]any{"path": "/media", "name": "w.mp4", "size": 10})
	cancelled := out["id"].(string)
	if rec := b.do("DELETE", "/api/uploads/"+cancelled, nil); rec.Code != 204 {
		t.Fatalf("cancel: %d", rec.Code)
	}
	d.purge(time.Now().Add(uploadKeep + time.Hour))
	if code, _ := b.json("GET", "/api/uploads/"+stale, nil); code != 404 {
		t.Fatalf("stale upload kept: %d", code)
	}
	if code, out := b.json("POST", "/api/uploads", map[string]any{"path": "/home", "name": internalDir, "size": 1}); code != 400 {
		t.Fatalf("upload as Drive's folder: %d %v", code, out)
	}
	if code, out := b.json("POST", "/api/uploads", map[string]any{"path": "/home", "name": "huge", "size": int64(1) << 50}); code < 400 {
		t.Fatalf("upload past the space: %d %v", code, out)
	}
}

func TestWebDevicePassword(t *testing.T) {
	d, c, sub := webDrive(t)
	b := signIn(t, d, sub, c.People[0].ID)
	code, out := b.json("POST", "/api/devices", map[string]string{"name": "Anna's iPhone"})
	if code != 201 || out["password"] == "" || !strings.HasPrefix(out["device"].(map[string]any)["login"].(string), "anna~") {
		t.Fatalf("new device: %d %v", code, out)
	}
	pdb, _ := os.ReadFile(d.Samba.Passdb)
	if !strings.Contains(string(pdb), out["device"].(map[string]any)["login"].(string)+":") {
		t.Fatal("device not in Samba")
	}
	if code, out := b.json("GET", "/api/devices", nil); code != 200 || len(out["devices"].([]any)) != 1 {
		t.Fatalf("devices: %d %v", code, out)
	}
	bob := signIn(t, d, sub, c.People[1].ID)
	if _, out := bob.json("GET", "/api/devices", nil); len(out["devices"].([]any)) != 0 {
		t.Fatal(fmt.Sprintf("bob sees Anna's devices: %v", out))
	}
}

// An admin of the box is like anyone else on Drive's pages: their own Home and the shared folders they are in, never
// another person's Home, whatever the path or the call.
func TestWebAdminSeesOnlyOwnFiles(t *testing.T) {
	d, c, sub := webDrive(t)
	anna, bob := c.People[0], c.People[1]
	if !anna.Admin {
		t.Fatal("the test needs Anna to be an admin")
	}
	_ = os.WriteFile(filepath.Join(HomePath(bob.ID), "bob-private.txt"), []byte("bob's"), 0o600)
	_ = os.MkdirAll(filepath.Join(HomePath(bob.ID), "Taxes"), 0o700)
	b := signIn(t, d, sub, anna.ID)

	_, me := b.json("GET", "/api/me", nil)
	homes := 0
	for _, place := range me["places"].([]any) {
		kind := place.(map[string]any)["kind"]
		if kind == "home" {
			homes++
		} else if kind != "shared" && kind != "with-me" {
			t.Fatalf("the admin's places hold %v", place)
		}
	}
	if homes != 1 {
		t.Fatalf("the admin sees %d Homes", homes)
	}
	if got := list(t, b, "/home"); len(got) != 0 {
		t.Fatalf("the admin's own Home lists %v", got)
	}
	for _, p := range []string{"/" + bob.ID, "/home/../" + bob.ID, "/home/../../" + bob.ID + "/bob-private.txt",
		"/" + bob.Username, "/ye-home-" + bob.ID, "/home/%2e%2e/" + bob.ID} {
		if code, out := b.json("GET", "/api/files?path="+url.QueryEscape(p), nil); code < 400 {
			t.Fatalf("the admin listed %q: %d %v", p, code, out)
		}
		if rec := b.do("GET", "/api/download?path="+url.QueryEscape(p+"/bob-private.txt"), nil); rec.Code < 400 ||
			strings.Contains(rec.Body.String(), "bob's") {
			t.Fatalf("the admin downloaded from %q: %d", p, rec.Code)
		}
	}
	// Changes don't reach it either.
	if _, out := b.json("POST", "/api/move", map[string]any{"paths": []string{"/" + bob.ID + "/bob-private.txt"}, "to": "/home"}); out["results"] != nil {
		if r := out["results"].([]any)[0].(map[string]any); r["error"] == nil {
			t.Fatalf("the admin moved Bob's file: %v", out)
		}
	}
	if code, out := b.json("POST", "/api/delete", map[string]any{"paths": []string{"/" + bob.ID + "/Taxes"}}); code < 400 {
		if r := out["results"].([]any)[0].(map[string]any); r["error"] == nil {
			t.Fatalf("the admin deleted Bob's folder: %v", out)
		}
	}
	if _, err := os.Stat(filepath.Join(HomePath(bob.ID), "Taxes")); err != nil {
		t.Fatalf("Bob's folder: %v", err)
	}
	if _, err := os.Stat(filepath.Join(HomePath(bob.ID), "bob-private.txt")); err != nil {
		t.Fatalf("Bob's file: %v", err)
	}
	// Bob's trash and uploads are his own.
	_, trash := b.json("GET", "/api/trash", nil)
	if items := trash["items"].([]any); len(items) != 0 {
		t.Fatalf("the admin's trash holds %v", items)
	}
}

// A rename never replaces what is there (a folder onto an empty folder included); only the case of a name may change.
// Someone in a shared folder can't delete for good what another member put in its trash, nor empty it away.
func TestWebNoReplaceAndOthersTrash(t *testing.T) {
	d, c, sub := webDrive(t)
	anna, bob := c.People[0], c.People[1]
	b := signIn(t, d, sub, anna.ID)
	home := HomePath(anna.ID)
	for _, dir := range []string{"/home/E", "/home/F"} {
		if code, _ := b.json("POST", "/api/folders", map[string]string{"path": dir}); code != 201 {
			t.Fatalf("mkdir %s: %d", dir, code)
		}
	}
	_ = os.WriteFile(filepath.Join(home, "F", "keep.txt"), []byte("x"), 0o600)
	if code, out := b.json("POST", "/api/rename", map[string]string{"path": "/home/F", "name": "E"}); code != 409 || out["error"] != "exists" {
		t.Fatalf("folder renamed onto an empty folder: %d %v", code, out)
	}
	if _, err := os.Stat(filepath.Join(home, "F", "keep.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(home, "E")); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(home, "a.txt"), []byte("a"), 0o600)
	if code, out := b.json("POST", "/api/rename", map[string]string{"path": "/home/a.txt", "name": "A.txt"}); code != 200 || out["path"] != "/home/A.txt" {
		t.Fatalf("case-only rename: %d %v", code, out)
	}
	// A move into a folder holding the same name gets a free one, never replaces it.
	_ = os.WriteFile(filepath.Join(home, "E", "A.txt"), []byte("old"), 0o600)
	_, out := b.json("POST", "/api/move", map[string]any{"paths": []string{"/home/A.txt"}, "to": "/home/E"})
	if out["results"].([]any)[0].(map[string]any)["to"] != "/home/E/A (2).txt" {
		t.Fatalf("move onto a name: %v", out)
	}
	if got, _ := os.ReadFile(filepath.Join(home, "E", "A.txt")); string(got) != "old" {
		t.Fatalf("move replaced a file: %q", got)
	}

	// Anna deletes a file in a shared folder; Bob sees it in the trash but can't remove it, and emptying his trash
	// leaves it for her.
	_ = os.WriteFile(filepath.Join(SharedPath("media"), "film.mkv"), []byte("f"), 0o664)
	_, out = b.json("POST", "/api/delete", map[string]any{"paths": []string{"/media/film.mkv"}})
	if out["results"].([]any)[0].(map[string]any)["error"] != nil {
		t.Fatalf("delete: %v", out)
	}
	_, out = b.json("GET", "/api/trash", nil)
	id := out["items"].([]any)[0].(map[string]any)["id"].(string)
	bb := signIn(t, d, sub, bob.ID)
	_, out = bb.json("POST", "/api/trash/remove", map[string]any{"ids": []string{id}})
	if out["results"].([]any)[0].(map[string]any)["error"] != "forbidden" {
		t.Fatalf("bob removed Anna's item: %v", out)
	}
	if code, out := bb.json("POST", "/api/trash/remove", map[string]any{"all": true}); code != 200 || len(out["results"].([]any)) != 0 {
		t.Fatalf("bob emptied the trash: %d %v", code, out)
	}
	if _, out = b.json("GET", "/api/trash", nil); len(out["items"].([]any)) != 1 {
		t.Fatalf("Anna's item gone: %v", out)
	}
	// Bob may still put it back.
	if _, out = bb.json("POST", "/api/trash/restore", map[string]any{"ids": []string{id}}); out["results"].([]any)[0].(map[string]any)["to"] != "/media/film.mkv" {
		t.Fatalf("bob restores: %v", out)
	}
}

// A piece or a finish while another request still works on the upload is answered busy, and nothing is written.
func TestWebUploadBusy(t *testing.T) {
	d, c, sub := webDrive(t)
	b := signIn(t, d, sub, c.People[0].ID)
	code, out := b.json("POST", "/api/uploads", map[string]any{"path": "/home", "name": "x.bin", "size": 3})
	if code != 201 {
		t.Fatalf("start: %d %v", code, out)
	}
	id := out["id"].(string)
	_, entry, _ := strings.Cut(id, ".")
	d.uploading.Store(entry, true)
	if rec := b.do("PUT", "/api/uploads/"+id, bytes.NewReader([]byte("abc")), "Upload-Offset", "0"); rec.Code != 409 || !strings.Contains(rec.Body.String(), `"busy"`) {
		t.Fatalf("piece while busy: %d %s", rec.Code, rec.Body)
	}
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 409 || out["error"] != "busy" {
		t.Fatalf("finish while busy: %d %v", code, out)
	}
	if _, out := b.json("GET", "/api/uploads/"+id, nil); out["offset"].(float64) != 0 {
		t.Fatalf("written while busy: %v", out)
	}
	d.uploading.Delete(entry)
	if rec := b.do("PUT", "/api/uploads/"+id, bytes.NewReader([]byte("abc")), "Upload-Offset", "0"); rec.Code != 200 {
		t.Fatalf("piece: %d %s", rec.Code, rec.Body)
	}
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 {
		t.Fatalf("finish: %d %v", code, out)
	}
}

// A finish whose answer was lost is asked again: the page gets the file's path, never a second copy.
func TestWebUploadFinishAnswerLost(t *testing.T) {
	d, c, sub := webDrive(t)
	b := signIn(t, d, sub, c.People[0].ID)
	_, out := b.json("POST", "/api/uploads", map[string]any{"path": "/home", "name": "v.mp4", "size": 3})
	id := out["id"].(string)
	if rec := b.do("PUT", "/api/uploads/"+id, bytes.NewReader([]byte("abc")), "Upload-Offset", "0"); rec.Code != 200 {
		t.Fatalf("piece: %d", rec.Code)
	}
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || out["path"] != "/home/v.mp4" {
		t.Fatalf("finish: %d %v", code, out)
	}
	if code, out := b.json("GET", "/api/uploads/"+id, nil); code != 200 || out["path"] != "/home/v.mp4" || out["offset"].(float64) != 3 {
		t.Fatalf("status after finish: %d %v", code, out)
	}
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || out["path"] != "/home/v.mp4" {
		t.Fatalf("finish again: %d %v", code, out)
	}
	if entries, _ := os.ReadDir(HomePath(c.People[0].ID)); len(entries) != 2 { // v.mp4 and Drive's folder
		t.Fatalf("home holds %d entries", len(entries))
	}
	// Drive restarted since (what it remembers in memory is gone): the note still answers, and a piece is refused.
	d.finished.Clear()
	if code, out := b.json("GET", "/api/uploads/"+id, nil); code != 200 || out["path"] != "/home/v.mp4" {
		t.Fatalf("status after a restart: %d %v", code, out)
	}
	if code, out := b.json("POST", "/api/uploads/"+id+"/finish", nil); code != 200 || out["path"] != "/home/v.mp4" {
		t.Fatalf("finish after a restart: %d %v", code, out)
	}
	if rec := b.do("PUT", "/api/uploads/"+id, bytes.NewReader([]byte("abc")), "Upload-Offset", "0"); rec.Code != 404 {
		t.Fatalf("a piece after the finish: %d", rec.Code)
	}
	if entries, _ := os.ReadDir(HomePath(c.People[0].ID)); len(entries) != 2 {
		t.Fatalf("home holds %d entries after a restart", len(entries))
	}
	// Someone else asking for that id learns nothing; an hour on it is forgotten.
	bob := signIn(t, d, sub, c.People[1].ID)
	if code, _ := bob.json("GET", "/api/uploads/"+id, nil); code != 404 {
		t.Fatalf("bob sees the finished upload: %d", code)
	}
	d.purge(time.Now().Add(finishedKeep + time.Minute))
	if code, _ := b.json("GET", "/api/uploads/"+id, nil); code != 404 {
		t.Fatalf("remembered too long: %d", code)
	}
	if entries, _ := os.ReadDir(filepath.Join(HomePath(c.People[0].ID), uploadsDir)); len(entries) != 0 {
		t.Fatalf("the finished note stayed: %v", entries)
	}
}

// A cancel while a piece still holds the upload (its connection not seen to end yet) deletes the part as soon as the
// piece lets go, not at the purge a day later.
func TestWebUploadCancelWhileBusy(t *testing.T) {
	d, c, sub := webDrive(t)
	b := signIn(t, d, sub, c.People[0].ID)
	before := cancelWait
	cancelWait = 200 * time.Millisecond
	t.Cleanup(func() { cancelWait = before })
	_, out := b.json("POST", "/api/uploads", map[string]any{"path": "/home", "name": "big.bin", "size": 6})
	id := out["id"].(string)
	_, entry, _ := strings.Cut(id, ".")
	if rec := b.do("PUT", "/api/uploads/"+id, bytes.NewReader([]byte("abc")), "Upload-Offset", "0"); rec.Code != 200 {
		t.Fatalf("piece: %d", rec.Code)
	}
	fsys := openDavFS(d.currentConfig(), c.People[0])
	defer fsys.Close()
	home := fsys.roots["home"]
	part := path.Join(uploadsDir, entry+".part")
	d.uploading.Store(entry, true) // a piece still arriving
	if rec := b.do("DELETE", "/api/uploads/"+id, nil); rec.Code != 202 {
		t.Fatalf("cancel while busy: %d %s", rec.Code, rec.Body)
	}
	if _, err := home.root.Stat(part); err != nil {
		t.Fatalf("the part went while the piece held it: %v", err)
	}
	d.letGo(home, entry) // the piece ends
	if _, err := home.root.Stat(part); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("the part stayed after the piece let go: %v", err)
	}
	if code, _ := b.json("GET", "/api/uploads/"+id, nil); code != 404 {
		t.Fatalf("status after the cancel: %d", code)
	}
	// A cancel when nothing holds it deletes at once.
	_, out = b.json("POST", "/api/uploads", map[string]any{"path": "/home", "name": "small.bin", "size": 6})
	if rec := b.do("DELETE", "/api/uploads/"+out["id"].(string), nil); rec.Code != 204 {
		t.Fatalf("cancel: %d", rec.Code)
	}
}

// A name made by someone else between the free-name check and the copy is never removed by the copy's cleanup.
func TestCopyTreeNeverRemovesAnotherName(t *testing.T) {
	d, c, _ := webDrive(t)
	fsys := openDavFS(d.currentConfig(), c.People[0])
	defer fsys.Close()
	home := fsys.roots["home"]
	write := func(name, text string) {
		f, err := home.root.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = f.WriteString(text)
		f.Close()
	}
	write("a.txt", "mine")
	if err := home.root.Mkdir("dir", 0o700); err != nil {
		t.Fatal(err)
	}
	write("dir/inside.txt", "mine")
	if err := home.root.Mkdir("dst", 0o700); err != nil {
		t.Fatal(err)
	}
	write("dst/a.txt", "theirs")
	if err := home.root.Mkdir("dst/dir", 0o700); err != nil {
		t.Fatal(err)
	}
	write("dst/dir/theirs.txt", "theirs")
	for _, name := range []string{"a.txt", "dir"} {
		made := false
		err := copyTree(home, name, home, "dst/"+name, &made)
		if !errors.Is(err, fs.ErrExist) || made {
			t.Fatalf("%s: err %v, made %v", name, err, made)
		}
	}
	for _, name := range []string{"dst/a.txt", "dst/dir/theirs.txt"} {
		if f, err := home.root.Open(name); err != nil {
			t.Fatalf("%s is gone: %v", name, err)
		} else if b, _ := io.ReadAll(f); string(b) != "theirs" {
			t.Fatalf("%s changed: %q", name, b)
		} else {
			f.Close()
		}
	}
	// A copy that made its folder and then failed inside it says so, so only its own folder is cleaned up.
	made := false
	if err := copyTree(home, "dir", home, "dst/new", &made); err != nil || !made {
		t.Fatalf("copy: %v %v", err, made)
	}
}

func TestOwnPageLinksOnTheirOwnLines(t *testing.T) {
	d := &Drive{}
	rec := httptest.NewRecorder()
	d.page(rec, http.StatusForbidden, pageNoAccess, &WebConfig{Dashboard: "https://example.org/"})
	body := rec.Body.String()
	if rec.Code != http.StatusForbidden || !strings.Contains(body, htmlEscape(pageNoAccess)) {
		t.Fatalf("page: %d %q", rec.Code, body)
	}
	if strings.Contains(body, "·") {
		t.Fatalf("links joined with a middle dot: %q", body)
	}
	for _, link := range []string{`<p><a href="/auth/sign-in">Try again</a></p>`, `<p><a href="https://example.org/">Back to Home</a></p>`} {
		if !strings.Contains(body, link) {
			t.Fatalf("missing %s in %q", link, body)
		}
	}
}

// The sign-in's own pages name the box as its people know it, never the product.
func TestOwnPageNamesTheBox(t *testing.T) {
	d := &Drive{}
	rec := httptest.NewRecorder()
	d.page(rec, http.StatusForbidden, pageSignInFailed, &WebConfig{Dashboard: "https://example.org/", SiteName: "The <Millers>"})
	body := rec.Body.String()
	if !strings.Contains(body, `<a href="https://example.org/">Back to The &lt;Millers&gt;</a>`) {
		t.Fatalf("the way back does not name the box: %q", body)
	}
	for _, page := range []string{body, func() string { r := httptest.NewRecorder(); d.notReady(r); return r.Body.String() }()} {
		if strings.Contains(page, "YouEye") {
			t.Fatalf("a page names the product: %q", page)
		}
	}
}
