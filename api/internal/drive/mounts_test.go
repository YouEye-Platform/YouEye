package drive

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func setAvailable(v bool) *bool { return &v }

// applyConfig writes the config and has Drive take it, as the Control Panel does.
func applyConfig(t *testing.T, d *Drive, c *Config) {
	t.Helper()
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
}

func TestParseMountInfo(t *testing.T) {
	found := parseMountInfo(`620 610 0:52 / / rw,relatime - zfs default/containers/youeye-drive rw,xattr
700 620 0:60 / /drive/shared/media rw,relatime shared:12 - zfs default/custom/default_ye-shared-media rw
701 620 0:61 /a\040b /drive/home/with\040space rw - ext4 /dev/sda1 rw

garbage`)
	for dir, want := range map[string]bool{"/": true, "/drive/shared/media": true, "/drive/home/with space": true,
		"/drive/shared": false, "/drive/shared/photos": false, "": false} {
		if found[dir] != want {
			t.Errorf("%q mounted: %v, want %v", dir, found[dir], want)
		}
	}
}

// A shared folder and a Home whose storage is not connected answer 503 with the reason everywhere, never an empty
// listing or "not found"; they stay listed at the top, and the rest is served as before.
func TestStorageNotConnected(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := c.People[0]
	b := signIn(t, d, sub, anna.ID)
	_, made := control(t, d.controlHandler(), "POST", "/internal/v1/people/"+anna.ID+"/devices", `{"name":"Mac"}`)
	login, password := made["device"].(map[string]any)["login"].(string), made["password"].(string)
	dav := func(method, target string, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, nil)
		req.SetBasicAuth(login, password)
		for i := 0; i+1 < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		d.serveDAV(rec, req)
		return rec
	}
	if err := os.WriteFile(filepath.Join(HomePath(anna.ID), "a.txt"), []byte("a"), 0o600); err != nil {
		t.Fatal(err)
	}

	// The media drive is unplugged; its empty folder is still in the container.
	c.Shared[0].Pool, c.Shared[0].Available = "usb", setAvailable(false)
	applyConfig(t, d, c)
	if code, out := b.json("GET", "/api/files?path=/media", nil); code != 503 || out["error"] != "storage_missing" {
		t.Fatalf("list: %d %v", code, out)
	}
	if code, out := b.json("POST", "/api/uploads", map[string]any{"path": "/media", "name": "x", "size": 1}); code != 503 || out["error"] != "storage_missing" {
		t.Fatalf("upload: %d %v", code, out)
	}
	if code, out := b.json("GET", "/api/uploads/media."+strings.Repeat("a", 32), nil); code != 503 {
		t.Fatalf("upload carried on: %d %v", code, out)
	}
	if code, _ := b.json("GET", "/api/files?path=/nothing", nil); code != 404 {
		t.Fatalf("a folder that never was: %d", code)
	}
	if code, _ := b.json("GET", "/api/files?path=/home", nil); code != 200 {
		t.Fatalf("Home beside it: %d", code)
	}
	for _, target := range []string{"/dav/media", "/dav/media/", "/dav/media/films/x.mkv"} {
		for _, method := range []string{"PROPFIND", "GET", "PUT", "DELETE"} {
			rec := dav(method, target, "Depth", "1")
			if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "storage isn't connected") {
				t.Fatalf("%s %s: %d %s", method, target, rec.Code, rec.Body)
			}
		}
	}
	if rec := dav("COPY", "/dav/home/a.txt", "Destination", "https://example.com/dav/media/a.txt"); rec.Code != 503 {
		t.Fatalf("copy into it: %d", rec.Code)
	}
	if rec := dav("PROPFIND", "/dav/Biblioth%C3%A8que/", "Depth", "1"); rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "/dav/Biblioth%C3%A8que/media") {
		t.Fatalf("the top no longer lists it: %d %s", rec.Code, rec.Body)
	}
	if rec := dav("PROPFIND", "/dav/"); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("everything at once: %d %s", rec.Code, rec.Body)
	}
	_, me := b.json("GET", "/api/me", nil)
	if len(me["places"].([]any)) != 4 {
		t.Fatalf("places: %v", me["places"])
	}
	for _, p := range me["places"].([]any) {
		if p := p.(map[string]any); p["root"] == "media" && (p["mounted"] != false || p["unavailable"] != true) {
			t.Fatalf("the place: %v", p)
		}
	}
	// Nor is it in the person's view over SMB, where an empty folder would look like lost files.
	fsys := openDavFS(d.currentConfig(), c.People[0])
	var opened []func()
	var seen []string
	for _, e := range d.viewEntries(fsys, &opened) {
		seen = append(seen, e.path)
	}
	for _, done := range append(opened, fsys.Close) {
		done()
	}
	if got := strings.Join(seen, ","); strings.Contains(got, "media") || !strings.Contains(got, "Bibliothèque/home") {
		t.Fatalf("the view: %s", got)
	}

	// The Home's storage goes: the person keeps their devices and the shared folders.
	c.People[0].Home, c.People[0].HomePool, c.People[0].HomeAvailable = false, "usb", setAvailable(false)
	c.Shared[0].Available = setAvailable(true)
	applyConfig(t, d, c)
	if code, out := b.json("GET", "/api/files?path=/home", nil); code != 503 || out["error"] != "storage_missing" {
		t.Fatalf("Home: %d %v", code, out)
	}
	if rec := dav("PROPFIND", "/dav/home", "Depth", "1"); rec.Code != 503 {
		t.Fatalf("Home over WebDAV: %d", rec.Code)
	}
	if code, _ := b.json("GET", "/api/files?path=/media", nil); code != 200 {
		t.Fatalf("media is back: %d", code)
	}
	if code, _ := b.json("POST", "/api/devices", map[string]any{"name": "Phone"}); code != 201 {
		t.Fatalf("a device while the Home is away: %d", code)
	}
	conf, _ := os.ReadFile(d.Samba.Conf)
	home, _, _ := strings.Cut(string(conf[strings.Index(string(conf), "[home]"):]), "\n\n")
	if strings.Contains(home, login) || !strings.Contains(home, "nobody-at-all") {
		t.Fatalf("Samba's home share: %s", home)
	}
}

// A root whose folder is there but not mounted is not served, whatever the config says: what is written there would be
// lost with the container, and what is listed there is not the person's.
func TestUnmountedRootNotServed(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := c.People[0]
	b := signIn(t, d, sub, anna.ID)
	for _, dir := range []string{SharedPath("media"), HomePath(anna.ID)} {
		unmountedInTests[dir] = true
		t.Cleanup(func() { delete(unmountedInTests, dir) })
	}
	if err := os.Chown(HomePath(anna.ID), 0, 0); err != nil {
		t.Fatal(err)
	}
	applyConfig(t, d, c)
	if after, err := os.Stat(HomePath(anna.ID)); err != nil {
		t.Fatal(err)
	} else if uid, _ := owner(after); uid != 0 {
		t.Fatalf("an unmounted Home's folder was given to uid %d", uid)
	}
	for _, root := range []string{"/home", "/media"} {
		if code, out := b.json("GET", "/api/files?path="+root, nil); code != 503 || out["error"] != "storage_missing" {
			t.Fatalf("%s: %d %v", root, code, out)
		}
	}
	_, usage := b.json("GET", "/api/usage", nil)
	if usage["used_bytes"] != nil {
		t.Fatalf("usage of an unmounted Home: %v", usage)
	}
	conf, _ := os.ReadFile(d.Samba.Conf)
	if strings.Contains(string(conf), "[media]") {
		t.Fatal("Samba serves an unmounted folder")
	}
	// Mounted again: served after the next reload (Samba) and at once (the pages).
	delete(unmountedInTests, SharedPath("media"))
	if code, _ := b.json("GET", "/api/files?path=/media", nil); code != 200 {
		t.Fatalf("mounted again: %d", code)
	}
}

func TestLostAccessWhenStorageGoes(t *testing.T) {
	config := func(home, media *bool) *Config {
		c := testConfig()
		c.People[0].HomeAvailable, c.Shared[0].Available = home, media
		return c
	}
	off := setAvailable(false)
	if got := lostAccess(config(nil, nil), config(nil, off)).People; len(got) != 2 {
		t.Fatalf("the media drive unplugged ends %v", got)
	}
	if got := lostAccess(config(nil, nil), config(off, nil)).People; len(got) != 1 || !got[20001] {
		t.Fatalf("one Home's drive unplugged ends %v", got)
	}
	if got := lostAccess(config(off, off), config(off, off)).People; len(got) != 0 {
		t.Fatalf("nothing changed, yet %v end", got)
	}
}

// Drive's config of before the storage and household fields loads, and so does one with them (and with fields a later
// Control Panel adds).
func TestConfigOldAndNew(t *testing.T) {
	const anna = `"id":"11111111-1111-4111-8111-111111111111","username":"anna","uid":20001,"home":true`
	read := func(text string) *Config {
		t.Helper()
		file := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		c, err := ReadConfig(file)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	old := read(`{"schema":"youeye.drive.config.v1","people":[{` + anna + `}],"shared":[{"group":"media","members":[]}]}`)
	if !old.People[0].available() || !old.Shared[0].available() || len(old.Household) != 0 {
		t.Fatalf("an older config: %+v", old)
	}
	now := read(`{"schema":"youeye.drive.config.v1",
		"people":[{` + anna + `,"home_pool":"default","home_available":true}],
		"shared":[{"group":"media","members":[],"pool":"usb","available":false,"names":{"en":"Media","ru":"Медиа"}},
			{"group":"personal","members":[],"names":{"en":"Personal"},"private":true,"later":{"x":1}}],
		"household":[{"id":"movies","names":{"en":"Movies"},"icon":"film","space":"media","at":"media/movies","access":"edit",
				"usedBy":[{"app":"radarr","name":"Radarr","access":"whole"}],"state":"in-use"},
			{"id":"downloads","names":{"en":"Downloads"},"icon":"download","space":"media","access":"read","working":true,
				"parts":[{"id":"torrents","names":{"en":"Torrents"},"at":"torrents"}],"usedBy":[],"state":"unused","later":true}]}`)
	if now.Shared[0].available() || now.Shared[0].Names["ru"] != "Медиа" || !now.Shared[1].Private {
		t.Fatalf("shared: %+v", now.Shared)
	}
	if len(now.Household) != 2 || now.Household[0].UsedBy[0].Access != "whole" || now.Household[1].Parts[0].At != "torrents" ||
		!now.Household[1].Working || now.Household[1].State != "unused" {
		t.Fatalf("household: %+v", now.Household)
	}
}
