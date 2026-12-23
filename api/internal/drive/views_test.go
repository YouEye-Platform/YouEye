package drive

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// withViews gives a test's Drive the computers' views, where the test may mount.
func withViews(t *testing.T, d *Drive) {
	t.Helper()
	run := t.TempDir()
	v, err := mountViews(filepath.Join(run, viewsName))
	if err != nil {
		t.Skipf("no mounts here: %v", err)
	}
	t.Cleanup(v.stop)
	free, err := linkFreeCommand(run)
	if err != nil {
		t.Fatal(err)
	}
	d.views, d.boxShareFile = v, filepath.Join(d.StateDir, "share.json")
	d.Samba.Views, d.Samba.Free = v.at, free
}

// viewOf is a new device's view of a person's.
func viewOf(t *testing.T, d *Drive, person string) string {
	t.Helper()
	_, made := control(t, d.controlHandler(), "POST", "/internal/v1/people/"+person+"/devices", `{"name":"Mac"}`)
	return filepath.Join(d.views.at, smbUser(made["device"].(map[string]any)["login"].(string)))
}

func inDir(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	got := []string{}
	for _, e := range entries {
		got = append(got, e.Name())
	}
	slices.Sort(got)
	return got
}

// as runs f as a person's uid, with the household's group.
func as(uid int, f func() error) error {
	done := make(chan error)
	go func() {
		// (Not unlocked: the thread, which is no longer root's, ends with the goroutine.)
		runtime.LockOSThread()
		if _, _, errno := syscall.RawSyscall(syscall.SYS_SETGROUPS, 0, 0, 0); errno != 0 {
			done <- errno
			return
		}
		if err := errors.Join(rawID(syscall.SYS_SETGID, uid), rawID(syscall.SYS_SETUID, uid)); err != nil {
			done <- err
			return
		}
		done <- f()
	}()
	return <-done
}

func rawID(call uintptr, id int) error {
	if _, _, errno := syscall.RawSyscall(call, uintptr(id), 0, 0); errno != 0 {
		return errno
	}
	return nil
}

func TestViews(t *testing.T) {
	d, c, sub := libraryDrive(t)
	withViews(t, d)
	// People are to reach the test's own folder.
	for dir := filepath.Dir(d.views.at); dir != "/" && dir != "/tmp"; dir = filepath.Dir(dir) {
		if err := os.Chmod(dir, 0o711); err != nil {
			t.Fatal(err)
		}
	}
	put(t, filepath.Join(SharedPath("media"), "media/movies/film.mkv"), "film")
	put(t, filepath.Join(SharedPath("media"), "music/song.mp3"), "song")
	put(t, filepath.Join(SharedPath("personal"), "photos/a.jpg"), "a")
	put(t, filepath.Join(HomePath(annaID), "notes.txt"), "notes")
	applyConfig(t, d, c)
	anna, bob := viewOf(t, d, annaID), viewOf(t, d, bobID)

	// One address, named after the box, for the pages and for Settings.
	_, me := signIn(t, d, sub, annaID).json("GET", "/api/me", nil)
	if at := me["connect"].(map[string]any); at["smb"] != "smb://example.com/The-Millers" || at["windows"] != `\\example.com\The-Millers` {
		t.Fatalf("connect: %v", at)
	}
	if _, out := control(t, d.controlHandler(), "GET", "/internal/v1/people/"+annaID+"/devices", ""); out["share"] != "The-Millers" {
		t.Fatalf("the share Settings shows: %v", out)
	}

	// The parts by their names in each one's language; one with nothing in it (Shared with me, Apps) is left out.
	if got := inDir(t, anna); !slices.Equal(got, []string{"Bibliothèque", "Home"}) {
		t.Fatalf("anna's view: %q", got)
	}
	if got := inDir(t, bob); !slices.Equal(got, []string{"Bibliothek", "Home"}) {
		t.Fatalf("bob's view: %q", got)
	}
	hers, his := filepath.Join(anna, "Bibliothèque"), filepath.Join(bob, "Bibliothek")
	if got := inDir(t, hers); !slices.Contains(got, "Photos fr") || !slices.Contains(got, "Movies fr") {
		t.Fatalf("anna's library: %q", got)
	}
	// Bob is not in the private space.
	if got := inDir(t, his); slices.Contains(got, "Photos de") || !slices.Contains(got, "Music de") {
		t.Fatalf("bob's library: %q", got)
	}
	if raw, err := os.ReadFile(filepath.Join(anna, "Home", "notes.txt")); err != nil || string(raw) != "notes" {
		t.Fatalf("anna's home: %q %v", raw, err)
	}
	// View is read-only for anyone, root too; Edit is not.
	if err := os.WriteFile(filepath.Join(his, "Music de", "new.mp3"), nil, 0o664); !errors.Is(err, syscall.EROFS) {
		t.Fatalf("a write into a View folder: %v", err)
	}
	if err := os.WriteFile(filepath.Join(his, "Movies de", "new.mkv"), nil, 0o664); err != nil {
		t.Fatal(err)
	}
	// The view's own folders are no one's to change, and a folder in it is not renamed or deleted from outside.
	if err := as(20001, func() error { return os.Mkdir(filepath.Join(anna, "Mine"), 0o755) }); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("a new folder at the top: %v", err)
	}
	if err := as(20001, func() error { return os.Rename(filepath.Join(anna, "Home"), filepath.Join(anna, "X")) }); err == nil {
		t.Fatal("Home was renamed")
	}
	for _, top := range []string{filepath.Join(anna, "Home"), filepath.Join(hers, "Movies fr")} {
		if err := syscall.Rmdir(top); err != syscall.EBUSY {
			t.Fatalf("rmdir %s: %v", top, err)
		}
	}
	if err := as(20002, func() error { _, err := os.ReadDir(anna); return err }); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("bob in anna's view: %v", err)
	}
	if err := as(20002, func() error { _, err := os.ReadDir(d.views.at); return err }); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("who has a view is listed: %v", err)
	}
	if err := as(20001, func() error { _, err := os.ReadDir(anna); return err }); err != nil {
		t.Fatalf("anna in her own view: %v", err)
	}

	// The top's free space is the Home's, a folder's its own.
	free := func(dir string) string {
		var out strings.Builder
		if err := PrintFree(d.Samba.Free, []string{dir}, &out); err != nil {
			t.Fatal(err)
		}
		return strings.Fields(out.String())[0]
	}
	size := func(dir string) string {
		var st unix.Statfs_t
		if err := unix.Statfs(dir, &st); err != nil {
			t.Fatal(err)
		}
		return fmt.Sprint(st.Blocks)
	}
	if err := unix.Mount("small", filepath.Join(SharedPath("media"), "music"), "tmpfs", 0, "size=1m"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = unix.Unmount(filepath.Join(SharedPath("media"), "music"), unix.MNT_DETACH) })
	applyConfig(t, d, c)
	if got := inDir(t, filepath.Join(his, "Music de")); len(got) != 0 {
		t.Fatalf("a folder replaced by another shows the old one's files: %q", got)
	}
	for dir, want := range map[string]string{anna: HomePath(annaID), hers: HomePath(annaID), filepath.Join(anna, "Home"): HomePath(annaID)} {
		if free(dir) != size(want) {
			t.Errorf("free space at %s: %s, want %s's %s", dir, free(dir), want, size(want))
		}
	}

	// Movies becomes one Bob may look at, while he has a file in it open for writing; Music is Anna's alone.
	open, err := os.OpenFile(filepath.Join(his, "Movies de", "film.mkv"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer open.Close()
	kept := inode(t, filepath.Join(bob, "Home"))
	c.Household[0].Level = "view"
	c.Household[1].Members = []string{annaID}
	applyConfig(t, d, c)
	if err := os.WriteFile(filepath.Join(his, "Movies de", "more.mkv"), nil, 0o664); !errors.Is(err, syscall.EROFS) {
		t.Fatalf("Movies after Edit became View: %v", err)
	}
	if err := os.WriteFile(filepath.Join(hers, "Movies fr", "more.mkv"), nil, 0o664); err != nil {
		t.Fatalf("Movies for Anna: %v", err)
	}
	if got := inDir(t, his); slices.Contains(got, "Music de") {
		t.Fatalf("bob still has Music: %q", got)
	}
	if inode(t, filepath.Join(bob, "Home")) != kept {
		t.Fatal("Bob's Home was bound again")
	}

	// An app puts a link in a folder's place: it leads nowhere, and the folder is out of the view. (A link in a folder
	// is not followed by Samba: "follow symlinks = no".)
	if err := os.RemoveAll(filepath.Join(SharedPath("media"), "media/movies")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc", filepath.Join(SharedPath("media"), "media/movies")); err != nil {
		t.Fatal(err)
	}
	applyConfig(t, d, c)
	if got := inDir(t, hers); slices.Contains(got, "Movies fr") {
		t.Fatalf("a link is in the view: %q", got)
	}

	// A revoked device's view goes, and nothing in the folders with it.
	if err := os.MkdirAll(filepath.Join(HomePath(bobID), "Docs"), 0o700); err != nil {
		t.Fatal(err)
	}
	if code, _ := control(t, d.controlHandler(), "DELETE", "/internal/v1/people/"+bobID+"/devices", ""); code != 200 {
		t.Fatalf("revoke: %d", code)
	}
	if _, err := os.Lstat(bob); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a revoked device's view: %v", err)
	}
	if got := inDir(t, HomePath(bobID)); !slices.Contains(got, "Docs") {
		t.Fatalf("bob's home: %q", got)
	}
}

// TestViewWithApps: the apps folder is Apps in the view of whoever sees an app's files.
func TestViewWithApps(t *testing.T) {
	d, c, _, _ := appsDrive(t)
	withViews(t, d)
	d.appsMounted = &fuseMount{at: t.TempDir()}
	_, made := control(t, d.controlHandler(), "POST", "/internal/v1/people/"+annaID+"/devices", `{"name":"Mac"}`)
	login := smbUser(made["device"].(map[string]any)["login"].(string))
	put(t, filepath.Join(d.appsMounted.at, login, "Cloud", "a.txt"), "a")
	applyConfig(t, d, c)
	view := filepath.Join(d.views.at, login)
	if raw, err := os.ReadFile(filepath.Join(view, "Apps", "Cloud", "a.txt")); err != nil || string(raw) != "a" {
		t.Fatalf("%q in %q: %v", raw, inDir(t, view), err)
	}
	for i := range c.Apps {
		c.Apps[i].Files = nil
	}
	applyConfig(t, d, c)
	if got := inDir(t, view); slices.Contains(got, "Apps") {
		t.Fatalf("with no app's files: %q", got)
	}
}

// Any white space may be in a folder's name: its bind is found again, and nothing in it is touched.
// A folder whose disk is gone (nothing on it answers) leaves the view, and a good one takes its place.
func TestViewsDeadDisk(t *testing.T) {
	d, c, _ := libraryDrive(t)
	withViews(t, d)
	applyConfig(t, d, c)
	at := filepath.Join(viewOf(t, d, annaID), "Home")
	dead := func() {
		t.Helper()
		if err := unix.Unmount(at, unix.MNT_DETACH); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(os.Args[0], "-test.run", "^TestStaysAWhile$")
		cmd.Env = append(os.Environ(), "STAY=1")
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		err := unix.Mount(fmt.Sprintf("/proc/%d/fd", cmd.Process.Pid), at, "", unix.MS_BIND, "")
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(at); err == nil {
			t.Fatal("it still answers")
		}
	}
	put(t, HomePath(annaID)+"/there.txt", "x")
	dead()
	applyConfig(t, d, c)
	if _, err := os.Stat(at + "/there.txt"); err != nil {
		t.Fatalf("the Home is not back: %v, %q", err, d.viewsSaid)
	}
	dead()
	c.People[0].Home = false
	applyConfig(t, d, c)
	if bound, err := d.views.bound(); err != nil || bound[at] {
		t.Fatalf("still bound: %v, %q", err, d.viewsSaid)
	}
}

// TestStaysAWhile is not a test: a process for TestViewsDeadDisk.
func TestStaysAWhile(t *testing.T) {
	if os.Getenv("STAY") != "" {
		time.Sleep(time.Minute)
	}
}

func TestViewsOddSpace(t *testing.T) {
	d, c, _ := libraryDrive(t)
	withViews(t, d)
	c.Shared = append(c.Shared, SharedFolder{Group: "family", Name: "Nos\u00a0photos\u3000x y", Members: []string{annaID}})
	keep := filepath.Join(SharedPath("family"), "Empty album", "inner")
	if err := os.MkdirAll(keep, 0o775); err != nil {
		t.Fatal(err)
	}
	applyConfig(t, d, c)
	view := viewOf(t, d, annaID)
	for range 3 {
		applyConfig(t, d, c)
	}
	mounts := 0
	raw, _ := os.ReadFile("/proc/self/mountinfo")
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.Contains(line, view) && strings.Contains(line, "Nos") {
			mounts++
		}
	}
	if _, err := os.Stat(keep); err != nil || mounts != 1 || d.viewsSaid != "" {
		t.Fatalf("%v, %d mounts, %q", err, mounts, d.viewsSaid)
	}
	// Even when the list of mounts lacks it, what is on another disk is not gone into.
	disk := filepath.Join(d.views.at, "x~1", "Disk")
	if err := os.MkdirAll(disk, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mount("disk", disk, "tmpfs", 0, "size=1m"); err != nil {
		t.Fatal(err)
	}
	held, err := os.Open(disk)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if err := os.MkdirAll(filepath.Join(disk, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := d.views.clear("x~1", nil, map[string]bool{}); err != nil {
		t.Fatal(err)
	}
	if left, _ := held.Readdirnames(-1); !slices.Equal(left, []string{"empty"}) {
		t.Fatalf("left on the other disk: %v", left)
	}
}

// A disk that is read-only itself doesn't make each look bind its folders again.
func TestViewsReadOnlyDisk(t *testing.T) {
	d, c, _ := libraryDrive(t)
	withViews(t, d)
	home := HomePath(annaID)
	if err := unix.Mount("disk", home, "tmpfs", 0, "size=1m"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = unix.Unmount(home, unix.MNT_DETACH) })
	applyConfig(t, d, c)
	at := filepath.Join(viewOf(t, d, annaID), "Home")
	mount := func() uint64 {
		var st unix.Statx_t
		if err := unix.Statx(unix.AT_FDCWD, at, 0, 0x4000 /* STATX_MNT_ID_UNIQUE */, &st); err != nil {
			t.Fatal(err)
		}
		return st.Mnt_id
	}
	if err := unix.Mount("", home, "", unix.MS_REMOUNT|unix.MS_RDONLY, "size=1m"); err != nil {
		t.Fatal(err)
	}
	was := mount()
	applyConfig(t, d, c)
	if mount() != was {
		t.Fatal("bound again")
	}
}
