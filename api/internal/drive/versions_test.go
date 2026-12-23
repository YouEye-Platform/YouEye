package drive

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	fuseFS "github.com/hanwen/go-fuse/v2/fs"
	"golang.org/x/sys/unix"
)

func TestConfigVersionsPlaces(t *testing.T) {
	c := testConfig()
	c.People[0].Versions = "default/ye-home-" + c.People[0].ID
	c.Shared[0].Versions = "usb.pool_2/ye-shared-media"
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(c *Config){
		"home names a shared volume": func(c *Config) { c.People[0].Versions = "default/ye-shared-media" },
		"shared names a home":        func(c *Config) { c.Shared[0].Versions = "default/ye-home-x" },
		"leaves the folder":          func(c *Config) { c.People[0].Versions = "../ye-home-x" },
		"no pool":                    func(c *Config) { c.People[0].Versions = "ye-home-x" },
		"deeper":                     func(c *Config) { c.Shared[0].Versions = "default/ye-shared-media/drive-20261220-1000" },
		"another volume":             func(c *Config) { c.Shared[0].Versions = "default/apps-media" },
		"dots in the pool":           func(c *Config) { c.Shared[0].Versions = "a..b/ye-shared-media" },
	} {
		c := testConfig()
		change(c)
		if err := c.Validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// versionsDrive is webDrive with Anna's Home and the media folder keeping versions, and snapshots of both.
func versionsDrive(t *testing.T) (*Drive, *Config, *string, map[string]string) {
	t.Helper()
	d, c, sub := webDrive(t)
	anna := c.People[0]
	c.People[0].Versions = "default/ye-home-" + anna.ID
	c.Shared[0].Versions = "default/ye-shared-media"
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	snaps := map[string]string{
		"home":  filepath.Join(VersionsPath(), c.People[0].Versions),
		"media": filepath.Join(VersionsPath(), c.Shared[0].Versions),
	}
	old := time.Date(2026, 12, 19, 8, 0, 0, 0, time.UTC)
	newer := time.Date(2026, 12, 21, 8, 30, 0, 0, time.UTC)
	write := func(rel, content string, at time.Time) {
		file := filepath.Join(snaps["home"], rel)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(file, at, at)
	}
	// a.txt is "one" in the two snapshots of the 20th and "two" in that of the 21st; Docs is in the first two only.
	write("drive-20261220-1000/a.txt", "one", old)
	write("drive-20261220-1000/Docs/b.txt", "bee", old)
	write("drive-20261220-1000/"+internalDir+"/trash/x.json", "{}", old)
	write("drive-20261220-1100/a.txt", "one", old)
	write("drive-20261220-1100/Docs/b.txt", "bee", old)
	write("drive-20261221-0900/a.txt", "two", newer)
	_ = os.Symlink("/etc", filepath.Join(snaps["home"], "drive-20261221-0900", "etc-link"))
	// Not Drive's: never listed.
	_ = os.MkdirAll(filepath.Join(snaps["home"], "backup-1"), 0o755)
	if err := os.MkdirAll(filepath.Join(snaps["media"], "drive-20261221-0900", "Films"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(snaps["media"], "drive-20261221-0900", "Films", "a.mkv"), []byte("film"), 0o644)
	_ = os.WriteFile(filepath.Join(HomePath(anna.ID), "a.txt"), []byte("three"), 0o600)
	return d, c, sub, snaps
}

func versionsAt(t *testing.T, b *browser, p string) []map[string]any {
	t.Helper()
	code, out := b.json("GET", "/api/versions?path="+url.QueryEscape(p), nil)
	if code != 200 {
		t.Fatalf("versions of %s: %d %v", p, code, out)
	}
	var got []map[string]any
	for _, v := range out["versions"].([]any) {
		got = append(got, v.(map[string]any))
	}
	return got
}

func TestWebVersions(t *testing.T) {
	d, c, sub, _ := versionsDrive(t)
	anna, bob := c.People[0], c.People[1]
	b := signIn(t, d, sub, anna.ID)

	// The pages know which places keep versions.
	_, me := b.json("GET", "/api/me", nil)
	kept := map[string]bool{}
	for _, p := range me["places"].([]any) {
		place := p.(map[string]any)
		kept[place["root"].(string)] = place["versions"] == true
	}
	if !kept["home"] || !kept["media"] || kept["home_shared"] {
		t.Fatalf("places that keep versions: %v", kept)
	}

	// A file's versions differ from each other and from the file now; the newest snapshot stands for the same ones.
	versions := versionsAt(t, b, "/home/a.txt")
	if len(versions) != 2 || versions[0]["at"] != "drive-20261221-0900" || versions[1]["at"] != "drive-20261220-1100" ||
		versions[0]["size"] != float64(3) || versions[0]["time"] != "2026-12-21T09:00:00Z" {
		t.Fatalf("versions of a.txt: %v", versions)
	}
	// A folder's are every snapshot that has it; a file deleted since still has its versions.
	if v := versionsAt(t, b, "/home/Docs"); len(v) != 2 || v[0]["dir"] != true {
		t.Fatalf("versions of Docs: %v", v)
	}
	if v := versionsAt(t, b, "/home/Docs/b.txt"); len(v) != 1 || v[0]["at"] != "drive-20261220-1100" {
		t.Fatalf("versions of a deleted file: %v", v)
	}
	// The file as it is now is not an older version of itself.
	now := time.Date(2026, 12, 21, 8, 30, 0, 0, time.UTC)
	_ = os.WriteFile(filepath.Join(HomePath(anna.ID), "a.txt"), []byte("two"), 0o600)
	_ = os.Chtimes(filepath.Join(HomePath(anna.ID), "a.txt"), now, now)
	if v := versionsAt(t, b, "/home/a.txt"); len(v) != 1 || v[0]["at"] != "drive-20261220-1100" {
		t.Fatalf("versions of an unchanged file: %v", v)
	}
	// A folder now where a file was: the file's versions are not the folder's.
	_ = os.Remove(filepath.Join(HomePath(anna.ID), "a.txt"))
	_ = os.Mkdir(filepath.Join(HomePath(anna.ID), "a.txt"), 0o700)
	if v := versionsAt(t, b, "/home/a.txt"); len(v) != 0 {
		t.Fatalf("versions of a folder that was a file: %v", v)
	}
	_ = os.Remove(filepath.Join(HomePath(anna.ID), "a.txt"))
	_ = os.WriteFile(filepath.Join(HomePath(anna.ID), "a.txt"), []byte("three"), 0o600)

	// See as it was: Drive's own folder and links are not shown.
	code, out := b.json("GET", "/api/versions/files?path=/home&at=drive-20261220-1000", nil)
	if code != 200 || out["time"] != "2026-12-20T10:00:00Z" {
		t.Fatalf("files as they were: %d %v", code, out)
	}
	var names []string
	for _, e := range out["entries"].([]any) {
		names = append(names, e.(map[string]any)["name"].(string))
	}
	if strings.Join(names, ",") != "Docs,a.txt" {
		t.Fatalf("files as they were: %v", names)
	}
	if rec := b.do("GET", "/api/versions/download?path=/home/a.txt&at=drive-20261221-0900", nil); rec.Code != 200 || rec.Body.String() != "two" ||
		!strings.Contains(rec.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("download: %d %q", rec.Code, rec.Body)
	}
	if rec := b.do("GET", "/api/versions/download?path=/home/Docs&at=drive-20261220-1000", nil); rec.Code != 200 ||
		rec.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("folder download: %d", rec.Code)
	}

	// Nothing leaves the snapshot or reaches what the pages never show; an unknown or made-up time is not found.
	for _, bad := range []string{
		"/api/versions/download?path=/home/etc-link/passwd&at=drive-20261221-0900",
		"/api/versions/download?path=/home/" + internalDir + "/trash/x.json&at=drive-20261220-1000",
		"/api/versions/files?path=/home/" + internalDir + "&at=drive-20261220-1000",
		"/api/versions/files?path=/home&at=../drive-20261220-1000",
		"/api/versions/files?path=/home&at=backup-1",
		"/api/versions/files?path=/home&at=drive-20261222-0000",
		"/api/versions/files?path=/home/../../versions&at=drive-20261220-1000",
	} {
		if rec := b.do("GET", bad, nil); rec.Code < 400 || strings.Contains(rec.Body.String(), "root:") {
			t.Fatalf("%s: %d %s", bad, rec.Code, rec.Body)
		}
	}

	// Bring a file back: the file there now goes to the trash.
	code, out = b.json("POST", "/api/versions/restore", map[string]string{"path": "/home/a.txt", "at": "drive-20261221-0900"})
	if code != 200 || out["path"] != "/home/a.txt" || out["replaced"] != true {
		t.Fatalf("restore a file: %d %v", code, out)
	}
	file := filepath.Join(HomePath(anna.ID), "a.txt")
	if raw, _ := os.ReadFile(file); string(raw) != "two" {
		t.Fatalf("restored file holds %q", raw)
	}
	if info, _ := os.Stat(file); info.Mode().Perm() != 0o600 {
		t.Fatalf("restored file mode %v", info.Mode())
	} else if uid, _ := owner(info); uid != anna.UID {
		t.Fatalf("restored file owner %d", uid)
	}
	_, trash := b.json("GET", "/api/trash", nil)
	items := trash["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["path"] != "/home/a.txt" {
		t.Fatalf("trash after a restore: %v", trash)
	}
	// Bring a folder back: beside the one there now, under a free name.
	_ = os.MkdirAll(filepath.Join(HomePath(anna.ID), "Docs"), 0o700)
	_ = os.WriteFile(filepath.Join(HomePath(anna.ID), "Docs", "new.txt"), []byte("new"), 0o600)
	code, out = b.json("POST", "/api/versions/restore", map[string]string{"path": "/home/Docs", "at": "drive-20261220-1000"})
	if code != 200 || out["path"] != "/home/Docs (2)" || out["replaced"] != false {
		t.Fatalf("restore a folder: %d %v", code, out)
	}
	if raw, _ := os.ReadFile(filepath.Join(HomePath(anna.ID), "Docs (2)", "b.txt")); string(raw) != "bee" {
		t.Fatalf("restored folder: %q", raw)
	}
	if _, err := os.Stat(filepath.Join(HomePath(anna.ID), "Docs", "new.txt")); err != nil {
		t.Fatal("the folder there now lost a file")
	}
	// A file whose folder is gone comes back with the folder made again.
	_ = os.RemoveAll(filepath.Join(HomePath(anna.ID), "Docs"))
	code, out = b.json("POST", "/api/versions/restore", map[string]string{"path": "/home/Docs/b.txt", "at": "drive-20261220-1100"})
	if code != 200 || out["path"] != "/home/Docs/b.txt" || out["replaced"] != false {
		t.Fatalf("restore into a folder that is gone: %d %v", code, out)
	}
	// Nothing of the copies is left in Drive's folder.
	if left, _ := os.ReadDir(filepath.Join(HomePath(anna.ID), uploadsDir)); len(left) != 0 {
		t.Fatalf("left in uploads: %v", left)
	}
	for _, body := range []map[string]string{
		{"path": "/home", "at": "drive-20261220-1000"},
		{"path": "/home/nothing.txt", "at": "drive-20261220-1000"},
		{"path": "/home/a.txt", "at": "drive-2026"},
	} {
		if code, _ := b.json("POST", "/api/versions/restore", body); code < 400 {
			t.Fatalf("restore %v: %d", body, code)
		}
	}

	// A shared folder's versions are its members'.
	if v := versionsAt(t, b, "/media/Films/a.mkv"); len(v) != 1 {
		t.Fatalf("media versions: %v", v)
	}
	bobs := signIn(t, d, sub, bob.ID)
	if v := versionsAt(t, bobs, "/media/Films/a.mkv"); len(v) != 1 {
		t.Fatalf("media versions for Bob: %v", v)
	}
	// Bob's Home keeps none; he never reaches Anna's, nor a folder he is not a member of.
	if code, out := bobs.json("GET", "/api/versions?path=/home/a.txt", nil); code != http.StatusNotFound || out["error"] != "no_versions" {
		t.Fatalf("Bob's Home versions: %d %v", code, out)
	}
	if code, _ := bobs.json("GET", "/api/versions?path=/home_shared/x", nil); code != http.StatusNotFound {
		t.Fatalf("Bob sees versions of a folder he is not a member of: %d", code)
	}
	if code, _ := bobs.json("GET", "/api/versions/files?path=/home&at=drive-20261220-1000", nil); code != http.StatusNotFound {
		t.Fatalf("Bob lists a snapshot of his own Home, which keeps none: %d", code)
	}
}

// The volume's own snapshot folder is never reached: not on the pages, not over WebDAV, not over SMB.
func TestSnapshotFolderHidden(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := c.People[0]
	zfs := filepath.Join(HomePath(anna.ID), snapshotDir, "snapshot", "drive-20261220-1000")
	if err := os.MkdirAll(zfs, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(zfs, "a.txt"), []byte("old"), 0o600)
	b := signIn(t, d, sub, anna.ID)
	for _, p := range []string{"/api/files?path=/home/.zfs", "/api/files?path=/home/.zfs/snapshot",
		"/api/download?path=/home/.zfs/snapshot/drive-20261220-1000/a.txt"} {
		if rec := b.do("GET", p, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("%s: %d", p, rec.Code)
		}
	}
	if code, _ := b.json("POST", "/api/folders", map[string]string{"path": "/home/.zfs/x"}); code != http.StatusNotFound {
		t.Fatalf("a folder in .zfs: %d", code)
	}
	fsys := openDavFS(d.currentConfig(), anna)
	defer fsys.Close()
	for _, name := range []string{"/home/.zfs", "/home/.zfs/snapshot/drive-20261220-1000/a.txt"} {
		if _, err := fsys.Stat(context.Background(), name); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("WebDAV stat %s: %v", name, err)
		}
		if _, err := fsys.OpenFile(context.Background(), name, os.O_RDONLY, 0); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("WebDAV open %s: %v", name, err)
		}
	}
	dir, err := fsys.OpenFile(context.Background(), "/home", os.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	infos, _ := dir.Readdir(-1)
	for _, info := range infos {
		if hiddenTop(info.Name()) {
			t.Fatalf("WebDAV lists %s", info.Name())
		}
	}
	if conf := RenderSmbConf(c, nil, d.Samba); !strings.Contains(conf, "veto files = /"+internalDir+"/.zfs/") {
		t.Fatal("SMB shows the snapshot folder")
	}
}

func TestRenderSambaVersions(t *testing.T) {
	c := testConfig()
	c.People[0].Versions = "default/ye-home-" + c.People[0].ID
	devices := []Device{
		{ID: "a", PersonID: c.People[0].ID, Name: "Mac", Login: "anna~1", NTHash: NTHash("x")},
		{ID: "b", PersonID: c.People[1].ID, Name: "PC", Login: "bob.k~2", NTHash: NTHash("y")},
	}
	paths := SambaPaths{Run: "/run/x", State: "/var/x", Passdb: "/run/x/smbpasswd", Port: 445, Views: "/run/x/views", Older: "/drive/older",
		Share: "YouEye", OldShare: "Before"}
	conf := RenderSmbConf(c, devices, paths)
	section := func(name string) string {
		s := conf[strings.Index(conf, "["+name+"]"):]
		if end := strings.Index(s[1:], "\n["); end > 0 {
			s = s[:end+1]
		}
		return s
	}
	for name, file := range map[string]string{"home": "%U.home.conf", "YouEye": "%U.conf", "Before": "%U.conf"} {
		if s := section(name); !strings.Contains(s, "\n   include = /run/x/versions/"+file+"\n") || strings.Contains(s, "shadow:") {
			t.Errorf("share %s: %s", name, s)
		}
	}
	files := renderVersions(c, devices, paths)
	for name, want := range map[string][]string{
		// Named as smbd substitutes %U.
		"anna_1.conf": {"vfs objects = fruit streams_xattr shadow_copy2", "shadow:snapdir = /drive/older/anna_1", "shadow:mountpoint = /run/x/views/anna_1",
			"shadow:format = drive-%Y%m%d-%H%M", "shadow:localtime = no", "shadow:sort = desc"},
		"anna_1.home.conf": {"vfs objects = fruit streams_xattr shadow_copy2", "shadow:snapdir = /drive/versions/default/ye-home-" + c.People[0].ID},
	} {
		for _, line := range want {
			if !strings.Contains(files[name], "   "+line+"\n") {
				t.Errorf("%s lacks %q: %s", name, line, files[name])
			}
		}
	}
	for _, name := range []string{".conf", ".home.conf", "bob.k_2.conf", "bob.k_2.home.conf"} {
		if content, ok := files[name]; !ok || content != "" {
			t.Errorf("%s: %v %q", name, ok, content)
		}
	}
	if len(files) != 6 {
		t.Errorf("files: %v", files)
	}
	// A space that keeps versions gives them to each who sees a folder of it.
	c.Shared[0].Versions = "default/ye-shared-media"
	if files := renderVersions(c, devices, paths); !strings.Contains(files["bob.k_2.conf"], "shadow:snapdir = /drive/older/bob.k_2\n") || files["bob.k_2.home.conf"] != "" {
		t.Errorf("Bob's: %v", files)
	}
	// Without the filesystem of views as they were there is nothing to point Samba at.
	paths.Older = ""
	if files := renderVersions(c, devices, paths); files["anna_1.conf"] != "" || files["anna_1.home.conf"] == "" {
		t.Errorf("not mounted: %v", files)
	}
	if s := RenderSmbConf(c, devices, paths); strings.Contains(s, "/%U.conf") {
		t.Error("not mounted, and the share asks for versions")
	}
}

func TestKeepsVersions(t *testing.T) {
	c := withLibrary(testConfig())
	if c.keepsVersions(c.People[0]) || c.keepsVersions(c.People[1]) {
		t.Fatal("nothing keeps versions yet")
	}
	c.Shared[len(c.Shared)-1].Versions = "default/ye-shared-personal"
	if !c.keepsVersions(c.People[0]) || c.keepsVersions(c.People[1]) {
		t.Fatal("the private space is Anna's alone")
	}
	c.Shared[0].Versions = "default/ye-shared-media"
	if !c.keepsVersions(c.People[1]) {
		t.Fatal("Bob sees folders of media")
	}
}

func TestWriteSambaVersions(t *testing.T) {
	d, c, _ := testDrive(t)
	devices := []Device{
		{ID: "a", PersonID: c.People[0].ID, Name: "Mac", Login: "anna~1", NTHash: NTHash("x")},
		{ID: "b", PersonID: c.People[1].ID, Name: "PC", Login: "bob.k~2", NTHash: NTHash("y")},
	}
	if _, err := WriteSamba(d.Samba, c, devices); err != nil {
		t.Fatal(err)
	}
	dir := versionsConfDir(d.Samba)
	names := func() string {
		entries, _ := os.ReadDir(dir)
		var out []string
		for _, e := range entries {
			out = append(out, e.Name())
		}
		return strings.Join(out, ",")
	}
	if got := names(); got != ".conf,.home.conf,anna_1.conf,anna_1.home.conf,bob.k_2.conf,bob.k_2.home.conf" {
		t.Fatalf("version files: %s", got)
	}
	if changed, err := WriteSamba(d.Samba, c, devices); err != nil || changed {
		t.Fatalf("again: %v %v", changed, err)
	}
	// Anna's Home starts keeping versions: only her files change, and smbd is told to read it again.
	c.People[0].Versions = "default/ye-home-" + c.People[0].ID
	if changed, err := WriteSamba(d.Samba, c, devices); err != nil || !changed {
		t.Fatalf("versions on: %v %v", changed, err)
	}
	if raw, _ := os.ReadFile(filepath.Join(dir, "anna_1.home.conf")); !strings.Contains(string(raw), "shadow_copy2") {
		t.Fatalf("anna's file: %s", raw)
	}
	// Bob's device goes: so does its file, and smbd is told.
	if changed, err := WriteSamba(d.Samba, c, devices[:1]); err != nil || !changed {
		t.Fatalf("a device went: %v %v", changed, err)
	}
	if got := names(); got != ".conf,.home.conf,anna_1.conf,anna_1.home.conf" {
		t.Fatalf("version files after a device went: %s", got)
	}
}

// libraryVersions is libraryDrive with media and Anna's Home keeping versions, and one snapshot of each.
func libraryVersions(t *testing.T) (*Drive, *Config, *string) {
	t.Helper()
	d, c, sub := libraryDrive(t)
	c.People[0].Versions = "default/ye-home-" + annaID
	c.Shared[0].Versions = "default/ye-shared-media"
	applyConfig(t, d, c)
	media := filepath.Join(VersionsPath(), c.Shared[0].Versions, "drive-20261221-0900")
	put(t, media+"/media/movies/Heat/heat.mkv", "heat, before")
	put(t, media+"/music/song.flac", "song")
	put(t, media+"/torrents/x.iso", "iso")
	put(t, media+"/elsewhere/secret.txt", "secret")
	put(t, filepath.Join(VersionsPath(), c.People[0].Versions, "drive-20261221-1000", "Docs", "a.txt"), "a, before")
	put(t, SharedPath("media")+"/media/movies/Heat/heat.mkv", "heat, now")
	put(t, SharedPath("media")+"/music/song.flac", "another song")
	put(t, SharedPath("media")+"/torrents/y.iso", "y")
	return d, c, sub
}

// A Library folder's versions are those of its place in its space, and what one may only look at is not brought back.
func TestLibraryVersions(t *testing.T) {
	d, _, sub := libraryVersions(t)
	b := signIn(t, d, sub, annaID)
	in := places(t, b)
	for root, want := range map[string]bool{"home": true, "movies": true, "music": true, "photos": false} {
		p, ok := in[root]
		if !ok || (p["versions"] == true) != want {
			t.Errorf("%s: %v", root, p)
		}
	}
	if v := versionsAt(t, b, "/movies/Heat/heat.mkv"); len(v) != 1 || v[0]["at"] != "drive-20261221-0900" {
		t.Fatalf("versions of a movie: %v", v)
	}
	if rec := b.do("GET", "/api/versions/download?path=/movies/Heat/heat.mkv&at=drive-20261221-0900", nil); rec.Body.String() != "heat, before" {
		t.Fatalf("a movie as it was: %d %q", rec.Code, rec.Body)
	}
	if v := versionsAt(t, b, "/downloads/Torrents fr/x.iso"); len(v) != 1 {
		t.Fatalf("versions in a part: %v", v)
	}
	for path, want := range map[string]string{"/downloads": "no_versions", "/photos": "no_versions"} {
		if code, out := b.json("GET", "/api/versions?path="+path, nil); code != 404 || out["error"] != want {
			t.Errorf("%s: %d %v", path, code, out)
		}
	}
	restore := func(path string) (int, map[string]any) {
		return b.json("POST", "/api/versions/restore", map[string]string{"path": path, "at": "drive-20261221-0900"})
	}
	if code, out := restore("/movies/Heat/heat.mkv"); code != 200 || out["path"] != "/movies/Heat/heat.mkv" {
		t.Fatalf("restore a movie: %d %v", code, out)
	}
	if raw, _ := os.ReadFile(SharedPath("media") + "/media/movies/Heat/heat.mkv"); string(raw) != "heat, before" {
		t.Fatalf("the movie: %q", raw)
	}
	bob := signIn(t, d, sub, bobID)
	if v := versionsAt(t, bob, "/music/song.flac"); len(v) != 1 {
		t.Fatalf("versions in a folder to look at: %v", v)
	}
	if code, out := bob.json("POST", "/api/versions/restore", map[string]string{"path": "/music/song.flac", "at": "drive-20261221-0900"}); code != http.StatusForbidden {
		t.Fatalf("restore in a folder to look at: %d %v", code, out)
	}
	if raw, _ := os.ReadFile(SharedPath("media") + "/music/song.flac"); string(raw) != "another song" {
		t.Fatalf("the song: %q", raw)
	}
}

// A shared file brought back as it was is still shared, and the one it replaced, in the trash, is not.
func TestRestoreKeepsShare(t *testing.T) {
	d, c, sub, _ := versionsDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	id := share(t, anna, "/home/a.txt", "none", map[string]string{bobID: "edit"})
	if code, out := anna.json("POST", "/api/versions/restore", map[string]string{"path": "/home/a.txt", "at": "drive-20261221-0900"}); code != 200 {
		t.Fatalf("restore: %d %v", code, out)
	}
	_, his := sharesOf(t, bob)
	if len(his) != 1 {
		t.Fatalf("Bob's: %v", his)
	}
	again, _ := sharesOf(t, anna)
	if len(again) != 1 || again["a.txt"]["id"] != id || again["a.txt"]["path"] != "/home/a.txt" {
		t.Fatalf("shares after: %v", again)
	}
	fsys := openDavFS(d.currentConfig(), c.People[0])
	defer fsys.Close()
	fsys.shares = d.shares
	if got := fsys.sharedFileAt(fsys.roots["home"], "a.txt"); got != id {
		t.Fatalf("the restored file's mark: %q", got)
	}
	err := filepath.WalkDir(filepath.Join(HomePath(annaID), internalDir), func(file string, _ os.DirEntry, err error) error {
		if err == nil && markOf(file) != "" {
			t.Errorf("%s is still marked as shared", file)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	// Bob has no versions of what is shared with him.
	if code, _ := bob.json("GET", "/api/versions?path="+url.QueryEscape(his["a.txt"]["path"].(string)), nil); code != http.StatusNotFound {
		t.Fatalf("versions of what is shared with Bob: %d", code)
	}
}

// Previous Versions: a login's view as it was, to be read by its person alone.
func TestOlderTree(t *testing.T) {
	top := func(d *Drive) fuseFS.InodeEmbedder { return &olderRoot{d: d} }
	onTreesOf(t, top, (*Drive).mountOlder, func(t *testing.T, mounted bool, tree func(d *Drive) tree) {
		d, c, _ := libraryVersions(t)
		home := filepath.Join(VersionsPath(), c.People[0].Versions, "drive-20261221-1000")
		if err := errors.Join(os.Symlink("/etc/passwd", home+"/link"), os.MkdirAll(home+"/"+internalDir+"/trash", 0o755),
			unix.Setxattr(home+"/Docs/a.txt", "user.DosStream.note:$DATA", []byte("beside"), 0),
			unix.Setxattr(home+"/Docs/a.txt", "user.other", []byte("no"), 0)); err != nil {
			t.Fatal(err)
		}
		login := func(p Person) string {
			dev, _, err := d.store.Add(p, "Laptop")
			if err != nil {
				t.Fatal(err)
			}
			return "/" + smbUser(dev.Login)
		}
		anna, bob := login(c.People[0]), login(c.People[1])
		all := tree(d)
		mine, his := all.as(c.People[0].UID), all.as(c.People[1].UID)
		list := func(at interface {
			list(string) ([]string, syscall.Errno)
		}, dir string, want ...string) {
			t.Helper()
			got, errno := at.list(dir)
			mustDo(t, "list "+dir, errno)
			if strings.Join(got, ",") != strings.Join(want, ",") {
				t.Fatalf("%s holds %q, want %q", dir, got, want)
			}
		}
		f := openDavFS(d.currentConfig(), c.People[0])
		f.Close()
		homeName, library := f.dav.items[0].name, ""
		for _, n := range f.dav.items {
			if n.made && !n.hidden && library == "" {
				library = n.name
			}
		}
		const early, late = "/drive-20261221-0900", "/drive-20261221-1000"
		list(all.as(0), "/")
		list(mine, anna, early[1:], late[1:])
		list(his, bob, early[1:])
		// Each snapshot holds the places it is of, at their names in the view.
		list(mine, anna+late, homeName)
		list(mine, anna+late+"/"+homeName, "Docs")
		list(mine, anna+early, library)
		names, _ := mine.list(anna + early + "/" + library)
		if len(names) != 3 {
			t.Fatalf("the Library as it was: %q", names)
		}
		var movies, downloads string
		for _, l := range c.LibraryFor(c.People[0]) {
			switch l.Root {
			case "movies":
				movies = anna + early + "/" + library + "/" + l.Name
			case "downloads":
				downloads = anna + early + "/" + library + "/" + l.Name
			}
		}
		list(mine, movies, "Heat")
		if got := contentOf(t, mine, movies+"/Heat/heat.mkv"); got != "heat, before" {
			t.Fatalf("the movie as it was: %q", got)
		}
		if parts, _ := mine.list(downloads); len(parts) != 1 {
			t.Fatalf("the parts as they were: %q", parts)
		}
		note := anna + late + "/" + homeName + "/Docs/a.txt"
		if got := contentOf(t, mine, note); got != "a, before" {
			t.Fatalf("a file of the Home as it was: %q", got)
		}
		if got, errno := mine.attr(note, "user.DosStream.note:$DATA"); errno != 0 || got != "beside" {
			t.Fatalf("what a computer kept beside it: %q %v", got, errno)
		}
		if got, _ := mine.attrs(note); strings.Join(got, ",") != "user.DosStream.note:$DATA" {
			t.Fatalf("attributes: %q", got)
		}
		// Nobody else gets in, and what is not in the view is not in it as it was.
		_, errno := his.list(anna)
		mustDo(t, "Bob in Anna's", errno, syscall.EACCES)
		for _, name := range []string{"/nobody_1", anna + "/drive-20261220-0900", anna + "/backup-1", anna + late + "/" + homeName + "/link",
			anna + late + "/" + homeName + "/" + internalDir, anna + early + "/" + homeName, anna + early + "/elsewhere",
			anna + early + "/" + library + "/elsewhere", bob + late} {
			who := mine
			if strings.HasPrefix(name, bob) {
				who = his
			}
			_, errno := who.stat(name)
			mustDo(t, "stat "+name, errno, syscall.ENOENT)
		}
		// Nothing in it changes.
		refused := []syscall.Errno{syscall.EROFS, syscall.ENOSYS, syscall.EACCES, syscall.EPERM, syscall.ENOTSUP}
		_, errno = mine.open(note, os.O_WRONLY)
		mustDo(t, "write", errno, refused...)
		_, errno = mine.open(path.Dir(note)+"/new.txt", os.O_WRONLY|os.O_CREATE)
		mustDo(t, "create", errno, refused...)
		mustDo(t, "remove", mine.remove(note, false), refused...)
		mustDo(t, "mkdir", mine.mkdir(path.Dir(note)+"/new"), refused...)
		mustDo(t, "rename", mine.rename(note, path.Dir(note)+"/b.txt", 0), refused...)
		mustDo(t, "truncate", mine.truncate(note, 0), refused...)
		mustDo(t, "setxattr", mine.setAttr(note, "user.DosStream.x:$DATA", "x"), refused...)
		// A change of who sees what holds at once, and a snapshot that went is gone.
		c.Shared[0].Versions = ""
		applyConfig(t, d, c)
		if _, errno := his.stat(bob + early); errno != syscall.ENOENT {
			t.Fatalf("a space that stopped keeping versions: %v", errno)
		}
		if err := os.RemoveAll(home); err != nil {
			t.Fatal(err)
		}
		_, errno = mine.stat(note)
		mustDo(t, "a snapshot that went", errno, syscall.ENOENT)
	})
}
