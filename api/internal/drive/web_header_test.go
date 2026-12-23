package drive

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// fakeDashboard is the stand-in dashboard: it answers the header and the unread count for anyone on `allowed` who
// comes with Drive's key, and counts the calls.
type fakeDashboard struct {
	mu      sync.Mutex
	key     string
	allowed map[string]bool
	down    bool
	unread  int
	calls   map[string]int
	theme   string
	avatar  string
	site    string
}

func (f *fakeDashboard) count(path string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[path]
}

func (f *fakeDashboard) set(change func(*fakeDashboard)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change(f)
}

func (f *fakeDashboard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls[r.URL.Path]++
	if f.down {
		http.Error(w, "down", http.StatusBadGateway)
		return
	}
	if r.Header.Get("X-YouEye-App") != "drive" || r.Header.Get("Authorization") != "Bearer "+f.key ||
		!f.allowed[r.Header.Get("X-YouEye-User")] {
		http.Error(w, "no", http.StatusForbidden)
		return
	}
	switch r.URL.Path {
	case "/api/v1/header/config":
		writeJSON(w, 200, map[string]any{
			"branding":      map[string]any{"site_name": f.site},
			"user":          map[string]any{"name": "Anna Miller", "username": "anna", "avatar_url": f.avatar},
			"notifications": map[string]any{"unread_count": f.unread},
			"theme":         map[string]any{"mode": "dark", "cssVariables": f.theme},
			"navigation":    map[string]any{"apps": []any{map[string]any{"id": "never"}}},
		})
	case "/api/v1/notifications":
		writeJSON(w, 200, map[string]any{"unread_count": f.unread})
	default:
		http.NotFound(w, r)
	}
}

func headerDrive(t *testing.T) (*Drive, *Config, *string, *fakeDashboard) {
	t.Helper()
	d, c, sub := webDrive(t)
	key := strings.Repeat("ab", 32)
	fake := &fakeDashboard{key: key, allowed: map[string]bool{c.People[0].ID: true}, calls: map[string]int{}, unread: 3,
		theme:  "--background: oklch(1 0 0); --primary: #3b5bdb; --radius: 0.5rem; --evil: url(https://x/); --x: red}body{ [dark] --background: oklch(0.2 0 0)",
		avatar: "https://home.example.com/user-assets/anna.png", site: "The Millers' Box"}
	dash := httptest.NewServer(fake)
	t.Cleanup(dash.Close)
	c.Web.DashboardInternalURL, c.Web.HeaderKey = dash.URL, key
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	return d, c, sub, fake
}

func TestHeaderFromTheDashboard(t *testing.T) {
	d, c, sub, fake := headerDrive(t)
	b := signIn(t, d, sub, c.People[0].ID)
	_, me := b.json("GET", "/api/me", nil)
	header, _ := me["header"].(map[string]any)
	if header == nil {
		t.Fatalf("no header in /api/me: %v", me)
	}
	theme := header["theme"].(map[string]any)
	light := theme["light"].(map[string]any)
	if theme["mode"] != "dark" || light["--background"] != "oklch(1 0 0)" || light["--primary"] != "#3b5bdb" || light["--radius"] != "0.5rem" {
		t.Fatalf("theme: %v", theme)
	}
	// Anything that is not a plain colour or length is left out.
	if _, ok := light["--evil"]; ok {
		t.Fatalf("a url() reached the theme: %v", light)
	}
	if _, ok := light["--x"]; ok {
		t.Fatalf("a value that ends the declaration reached the theme: %v", light)
	}
	if dark := theme["dark"].(map[string]any); dark["--background"] != "oklch(0.2 0 0)" {
		t.Fatalf("dark theme: %v", dark)
	}
	user := header["user"].(map[string]any)
	if user["name"] != "Anna Miller" || user["avatar_url"] != "https://home.example.com/user-assets/anna.png" || header["unread"] != float64(3) {
		t.Fatalf("header: %v", header)
	}
	// The box's name as the dashboard has it now.
	if me["site_name"] != "The Millers' Box" {
		t.Fatalf("site name: %v", me["site_name"])
	}
	if strings.Contains(b.do("GET", "/api/me", nil).Body.String(), "never") {
		t.Fatal("the dashboard's app list reached the pages")
	}
	// Each page that opens asks again, as a native app's page does (a look picked elsewhere a moment ago shows); the
	// minute's refresh uses the copy.
	if n := fake.count("/api/v1/header/config"); n != 3 {
		t.Fatalf("header asked %d times by three pages", n)
	}
	b.json("GET", "/api/header", nil)
	if n := fake.count("/api/v1/header/config"); n != 3 {
		t.Fatalf("the refresh asked for the header again (%d)", n)
	}

	// The minute's refresh asks only for the unread count.
	fake.set(func(f *fakeDashboard) { f.unread = 5 })
	d.headers.mu.Lock()
	d.headers.entry(c.People[0].ID).unreadAt = d.headers.entry(c.People[0].ID).unreadAt.Add(-unreadFresh)
	d.headers.mu.Unlock()
	code, out := b.json("GET", "/api/header", nil)
	if code != 200 || out["header"].(map[string]any)["unread"] != float64(5) || fake.count("/api/v1/notifications") != 1 {
		t.Fatalf("refresh: %d %v", code, out)
	}

	// A picture from anywhere but the dashboard is left out.
	fake.set(func(f *fakeDashboard) { f.avatar = "https://elsewhere.example/a.png" })
	d.headers.clear()
	_, me = b.json("GET", "/api/me", nil)
	if _, ok := me["header"].(map[string]any)["user"].(map[string]any)["avatar_url"]; ok {
		t.Fatalf("a picture from elsewhere: %v", me["header"])
	}
}

func TestHeaderWhenTheDashboardDoesNotAnswer(t *testing.T) {
	d, c, sub, fake := headerDrive(t)
	b := signIn(t, d, sub, c.People[0].ID)
	// The header kept stands in while the dashboard is down (an update restarting it).
	fake.set(func(f *fakeDashboard) { f.down = true })
	d.headers.mu.Lock()
	d.headers.entry(c.People[0].ID).at = d.headers.entry(c.People[0].ID).at.Add(-headerFresh)
	d.headers.mu.Unlock()
	if _, me := b.json("GET", "/api/me", nil); me["header"] == nil {
		t.Fatalf("the kept header was not used: %v", me)
	}
	// With none kept, the pages get none (and show their own), and pages opened right after don't wait again.
	d.headers.clear()
	_, me := b.json("GET", "/api/me", nil)
	if me["header"] != nil || me["site_name"] != "The Millers" {
		t.Fatalf("no dashboard: %v", me)
	}
	before := fake.count("/api/v1/header/config")
	b.json("GET", "/api/me", nil)
	if fake.count("/api/v1/header/config") != before {
		t.Fatal("asked again right after a failure")
	}
	// Someone the dashboard refuses (off its list) gets no header.
	d.headers.clear()
	fake.set(func(f *fakeDashboard) { f.down = false; f.allowed = map[string]bool{} })
	if _, me := b.json("GET", "/api/me", nil); me["header"] != nil {
		t.Fatalf("a refused person got a header: %v", me)
	}
}

// A box with no name of its own is "YouEye" to the dashboard and the Control Panel: Drive never calls it that.
func TestHeaderNeverCallsTheBoxYouEye(t *testing.T) {
	d, c, sub, fake := headerDrive(t)
	fake.set(func(f *fakeDashboard) { f.site = "YouEye" })
	c.Web.SiteName = " youeye "
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	b := signIn(t, d, sub, c.People[0].ID)
	rec := b.do("GET", "/api/me", nil)
	var me map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &me)
	if _, ok := me["site_name"]; ok || me["header"] == nil || strings.Contains(rec.Body.String(), "YouEye") {
		t.Fatalf("/api/me: %s", rec.Body)
	}
	if body := b.do("GET", "/manifest.webmanifest", nil).Body.String(); !strings.Contains(body, `"name":"Drive"`) {
		t.Fatalf("manifest: %s", body)
	}
	// A name just taken away in the dashboard wins over the one Drive's config still has (until the keeper's next pass).
	c.Web.SiteName = "The Old Name"
	raw, _ = json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	if body := b.do("GET", "/api/me", nil).Body.String(); strings.Contains(body, "Old Name") || strings.Contains(body, "YouEye") {
		t.Fatalf("/api/me after the name was taken away: %s", body)
	}
}

// A look picked in the account menu makes the kept header old, so the next refresh asks again; while the dashboard is
// down the pages go on with the last header and don't wait for it each time.
func TestHeaderForgetAndOutage(t *testing.T) {
	d, c, sub, fake := headerDrive(t)
	b := signIn(t, d, sub, c.People[0].ID) // its /api/me asked once
	b.json("GET", "/api/header", nil)
	if n := fake.count("/api/v1/header/config"); n != 1 {
		t.Fatalf("header asked %d times", n)
	}
	// The page's own re-read of the space used takes the copy.
	if _, me := b.json("GET", "/api/me?header=kept", nil); me["header"] == nil {
		t.Fatalf("no header in the kept re-read: %v", me)
	}
	if n := fake.count("/api/v1/header/config"); n != 1 {
		t.Fatalf("the space re-read asked for the header (%d)", n)
	}
	if rec := b.do("POST", "/api/header/forget", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("forget: %d %s", rec.Code, rec.Body)
	}
	b.json("GET", "/api/header", nil)
	if n := fake.count("/api/v1/header/config"); n != 2 {
		t.Fatalf("after forget, header asked %d times", n)
	}

	fake.set(func(f *fakeDashboard) { f.down = true })
	for i := 0; i < 3; i++ {
		d.headers.mu.Lock()
		e := d.headers.entry(c.People[0].ID)
		e.unreadAt = e.unreadAt.Add(-unreadFresh)
		d.headers.mu.Unlock()
		if code, out := b.json("GET", "/api/header", nil); code != 200 || out["header"] == nil {
			t.Fatalf("refresh while down: %d %v", code, out)
		}
	}
	if n := fake.count("/api/v1/notifications"); n != 1 {
		t.Fatalf("the unread count was asked %d times while the dashboard was down", n)
	}
	// A page opened while it is down shows the last header at once, without waiting for the dashboard again.
	asked := fake.count("/api/v1/header/config")
	if _, me := b.json("GET", "/api/me", nil); me["header"] == nil {
		t.Fatalf("no header while the dashboard is down: %v", me)
	}
	if n := fake.count("/api/v1/header/config"); n != asked {
		t.Fatalf("a page asked the dashboard that just failed (%d → %d)", asked, n)
	}
	// A look picked while it is down: the pages go on with the last header, and don't wait for the dashboard again.
	b.do("POST", "/api/header/forget", nil)
	if _, me := b.json("GET", "/api/me", nil); me["header"] == nil {
		t.Fatalf("no header after a look picked while the dashboard is down: %v", me)
	}
	if n := fake.count("/api/v1/header/config"); n != asked {
		t.Fatalf("a page waited for the dashboard that just failed (%d → %d)", asked, n)
	}
}

func TestHeaderKeyAndAddressComeTogether(t *testing.T) {
	web := WebConfig{Origin: testOrigin, Domain: "example.com", Dashboard: "https://home.example.com", IdentityURL: "https://id.example.com",
		IdentityInternalURL: "http://10.0.0.18:3001", ClientID: "youeye-drive"}
	ok := web
	ok.DashboardInternalURL, ok.HeaderKey = "http://10.0.0.15:3000", strings.Repeat("a", 64)
	if err := ok.validate(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*WebConfig){
		"key alone":     func(w *WebConfig) { w.HeaderKey = strings.Repeat("a", 64) },
		"address alone": func(w *WebConfig) { w.DashboardInternalURL = "http://10.0.0.15:3000" },
		"short key":     func(w *WebConfig) { w.DashboardInternalURL, w.HeaderKey = "http://10.0.0.15:3000", "abc" },
		"a path": func(w *WebConfig) {
			w.DashboardInternalURL, w.HeaderKey = "http://10.0.0.15:3000/x", strings.Repeat("a", 64)
		},
	} {
		w := web
		change(&w)
		if w.validate() == nil {
			t.Fatalf("%s: taken", name)
		}
	}
	// A config without either (before the header) is still taken.
	if err := web.validate(); err != nil {
		t.Fatal(err)
	}
}

// The installed app: the manifest names the box (never "YouEye"), its icons, worker and offline page are served
// without a sign-in, and the page's CSP allows the manifest and the worker from Drive itself only.
func TestWebInstalledApp(t *testing.T) {
	d, c, sub := webDrive(t)
	for _, file := range []string{"icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png", "icons/apple-180.png", "icons/drive.svg", "sw.js", "offline.html"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(d.WebAssets, file)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d.WebAssets, file), []byte(file), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	anyone := &browser{t: t, h: d.webHandler(), cookies: map[string]string{}}
	manifest := func() map[string]any {
		rec := anyone.do("GET", "/manifest.webmanifest", nil)
		if rec.Code != 200 || rec.Header().Get("Content-Type") != "application/manifest+json" || rec.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("manifest: %d %v", rec.Code, rec.Header())
		}
		if strings.Contains(rec.Body.String(), "YouEye") {
			t.Fatalf("the manifest says YouEye: %s", rec.Body)
		}
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	m := manifest()
	if m["name"] != "Drive — The Millers" || m["short_name"] != "Drive" || m["id"] != "/" || m["start_url"] != "/" || m["scope"] != "/" ||
		m["display"] != "standalone" || m["theme_color"] != "#ffffff" || m["background_color"] != "#ffffff" || m["lang"] != "de" {
		t.Fatalf("manifest: %v", m)
	}
	icons, _ := json.Marshal(m["icons"])
	if string(icons) != `[{"sizes":"192x192","src":"/icons/icon-192.png","type":"image/png"},{"sizes":"512x512","src":"/icons/icon-512.png","type":"image/png"},`+
		`{"purpose":"maskable","sizes":"512x512","src":"/icons/maskable-512.png","type":"image/png"}]` {
		t.Fatalf("icons: %s", icons)
	}
	// No box name: Drive alone.
	c.Web.SiteName = ""
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	if m := manifest(); m["name"] != "Drive" {
		t.Fatalf("no box name: %v", m["name"])
	}

	for target, cache := range map[string]string{"/icons/icon-192.png": "public, max-age=3600", "/icons/drive.svg": "public, max-age=3600",
		"/offline.html": "public, max-age=3600", "/sw.js": "no-cache"} {
		rec := anyone.do("GET", target, nil)
		if rec.Code != 200 || rec.Body.String() != strings.TrimPrefix(target, "/") || rec.Header().Get("Cache-Control") != cache {
			t.Fatalf("%s: %d %q %v", target, rec.Code, rec.Body, rec.Header())
		}
	}
	if rec := anyone.do("GET", "/sw.js", nil); !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/javascript") {
		t.Fatalf("the worker's type: %v", rec.Header())
	}
	// Not a file: no listing of the icons, and nothing outside them through /icons/ without a sign-in.
	for _, target := range []string{"/icons/", "/icons/missing.png", "/icons/../index.html"} {
		if rec := anyone.do("GET", target, nil); rec.Code == 200 {
			t.Fatalf("%s: %d %q", target, rec.Code, rec.Body)
		}
	}

	b := signIn(t, d, sub, c.People[0].ID)
	csp := b.do("GET", "/files/home", nil).Header().Get("Content-Security-Policy")
	for _, want := range []string{"default-src 'self'", "manifest-src 'self'", "worker-src 'self'", "frame-ancestors 'none'"} {
		if !strings.Contains(csp, want) {
			t.Fatalf("CSP %q lacks %q", csp, want)
		}
	}
}
