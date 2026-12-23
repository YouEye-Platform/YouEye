package drive

import (
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"golang.org/x/sys/unix"
)

// What a computer sees over SMB. Samba serves files from disk, so Drive makes each device login a folder of its own,
// its view: Home, Library with the folders its person may use, Shared with me and Apps, by their names in the person's
// language. The view's own folders are on a small filesystem in memory and are root's, so nobody changes them; what is
// in them is bound in from the folder each stands for (opened without following a link). A folder its person may only
// look at is bound read-only, so View holds however a file is opened. The one share's path is <views>/%U.

// freeDir holds, beside the views, a link for each login to the folder whose free space the top of its view shows.
const freeDir = ".free"

// smbViews are the views, mounted at `at`.
type smbViews struct {
	at string
}

// viewEntry is a folder of a view: bound from dir, or one of the view's own when dir is nil. Parents come first.
type viewEntry struct {
	path string
	dir  *os.File
	// view: bound read-only.
	view bool
}

// loginView is what one device login sees. gid is its person's group, the only one that may enter the view.
type loginView struct {
	gid     int
	entries []viewEntry
	// free is the folder whose free space the view's top shows ("" for none).
	free string
}

// mountViews mounts the views' filesystem (one an earlier run left is taken off first).
func mountViews(at string) (*smbViews, error) {
	_ = unix.Unmount(at, unix.MNT_DETACH)
	if err := os.MkdirAll(at, 0o711); err != nil {
		return nil, err
	}
	if err := unix.Mount("youeye-views", at, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, "mode=0711,size=16m"); err != nil {
		return nil, &os.PathError{Op: "mount", Path: at, Err: err}
	}
	// What is bound in here goes nowhere else.
	_ = unix.Mount("", at, "", unix.MS_PRIVATE, "")
	if err := os.Mkdir(filepath.Join(at, freeDir), 0o711); err != nil {
		_ = unix.Unmount(at, unix.MNT_DETACH)
		return nil, err
	}
	return &smbViews{at: at}, nil
}

func (v *smbViews) stop() { _ = unix.Unmount(v.at, unix.MNT_DETACH) }

// apply makes the views those of want (by Samba's name of each login), and takes every other away. What a view already
// has right stays as it is, so open files go on. A folder that becomes View is taken away and bound again read-only: a
// file open for writing would hold off a change of the mount it is on. (That file, open on the mount taken away, is
// closed with its connection: Drive ends the connections of whoever lost something right after.)
func (v *smbViews) apply(want map[string]loginView) error {
	bound, err := v.bound()
	if err != nil {
		return err
	}
	logins, err := os.ReadDir(v.at)
	if err != nil {
		return err
	}
	var problems []error
	for _, l := range logins {
		if _, ok := want[l.Name()]; !ok && l.Name() != freeDir {
			problems = append(problems, v.clear(l.Name(), nil, bound), os.Remove(filepath.Join(v.at, l.Name())))
			_ = os.Remove(filepath.Join(v.at, freeDir, l.Name()))
		}
	}
	for _, login := range slices.Sorted(maps.Keys(want)) {
		problems = append(problems, v.applyLogin(login, want[login], bound))
	}
	return errors.Join(problems...)
}

func (v *smbViews) applyLogin(login string, want loginView, bound map[string]bool) error {
	top := filepath.Join(v.at, login)
	if err := os.Mkdir(top, 0o550); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	if err := errors.Join(os.Chown(top, 0, want.gid), os.Chmod(top, 0o550)); err != nil {
		return err
	}
	entries := map[string]viewEntry{}
	for _, e := range want.entries {
		entries[e.path] = e
	}
	problems := []error{v.clear(login, entries, bound)}
	for _, e := range want.entries {
		at := filepath.Join(top, e.path)
		if e.dir != nil && bound[at] {
			continue // (clear left it: it is the right one)
		}
		if err := os.Mkdir(at, 0o555); err != nil && !errors.Is(err, os.ErrExist) {
			problems = append(problems, err)
			continue
		}
		if e.dir != nil {
			if err := bindFolder(e.dir, at, e.view); err != nil {
				// Never the empty folder it would be bound on, which would look like lost files.
				problems = append(problems, fmt.Errorf("%s: %w", e.path, err), unix.Rmdir(at))
			}
		}
	}
	return errors.Join(append(problems, v.showFree(login, want.free))...)
}

// showFree points the login's free-space link at a folder.
func (v *smbViews) showFree(login, folder string) error {
	link := filepath.Join(v.at, freeDir, login)
	if now, err := os.Readlink(link); err == nil && now == folder {
		return nil
	}
	if err := os.Remove(link); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if folder == "" {
		return nil
	}
	return os.Symlink(folder, link)
}

// clear takes away what a login's view has and entries don't. Only the view's own empty folders are ever removed (with
// rmdir), and what is bound is never gone into: neither what the list of mounts has, nor anything on another disk.
func (v *smbViews) clear(login string, entries map[string]viewEntry, bound map[string]bool) error {
	top := filepath.Join(v.at, login)
	var own unix.Stat_t
	if err := unix.Stat(v.at, &own); err != nil {
		return &os.PathError{Op: "stat", Path: v.at, Err: err}
	}
	var problems []error
	var walk func(rel string)
	walk = func(rel string) {
		items, err := os.ReadDir(filepath.Join(top, rel))
		if err != nil {
			problems = append(problems, err)
			return
		}
		for _, item := range items {
			child := path.Join(rel, item.Name())
			at := filepath.Join(top, child)
			e, wanted := entries[child]
			other := bound[at] // (not asked anything first: a disk that is gone answers nothing, and must go too)
			if !other {
				var st unix.Stat_t
				if err := unix.Lstat(at, &st); err != nil {
					problems = append(problems, &os.PathError{Op: "stat", Path: child, Err: err})
					continue
				}
				other = st.Dev != own.Dev
			}
			if other {
				if wanted && e.dir != nil && sameBind(at, e) {
					continue
				}
				if err := unix.Unmount(at, unix.MNT_DETACH); err != nil {
					problems = append(problems, &os.PathError{Op: "unmount", Path: child, Err: err})
					continue
				}
				delete(bound, at)
			} else {
				walk(child)
			}
			if !wanted || e.dir != nil {
				if err := unix.Rmdir(at); err != nil {
					problems = append(problems, &os.PathError{Op: "rmdir", Path: child, Err: err})
				}
			}
		}
	}
	walk("")
	return errors.Join(problems...)
}

// bound is every folder bound into the views.
func (v *smbViews) bound() (map[string]bool, error) {
	raw, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	found := parseMountInfo(string(raw))
	for at := range found {
		if !strings.HasPrefix(at, v.at+"/") {
			delete(found, at)
		}
	}
	return found, nil
}

// sameBind is whether what is bound at `at` is the entry's folder, read-only as it should be (or because its disk is).
func sameBind(at string, e viewEntry) bool {
	now, err := os.Stat(at)
	if err != nil {
		return false
	}
	should, err := e.dir.Stat()
	if err != nil || !os.SameFile(now, should) {
		return false
	}
	var st, disk unix.Statfs_t
	if unix.Statfs(at, &st) != nil || unix.Fstatfs(int(e.dir.Fd()), &disk) != nil {
		return false
	}
	readOnly := st.Flags&unix.ST_RDONLY != 0
	return readOnly == e.view || readOnly && disk.Flags&unix.ST_RDONLY != 0
}

// bindFolder binds an open folder at `at`; read-only from its first moment when view is set.
func bindFolder(dir *os.File, at string, view bool) error {
	tree, err := unix.OpenTree(int(dir.Fd()), "", unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC|unix.AT_EMPTY_PATH)
	if err != nil {
		return os.NewSyscallError("open_tree", err)
	}
	defer unix.Close(tree)
	attr := unix.MountAttr{Attr_set: unix.MOUNT_ATTR_NOSUID | unix.MOUNT_ATTR_NODEV, Propagation: unix.MS_PRIVATE}
	if view {
		attr.Attr_set |= unix.MOUNT_ATTR_RDONLY
	}
	if err := unix.MountSetattr(tree, "", unix.AT_EMPTY_PATH, &attr); err != nil {
		return os.NewSyscallError("mount_setattr", err)
	}
	return os.NewSyscallError("move_mount", unix.MoveMount(tree, "", unix.AT_FDCWD, at, unix.MOVE_MOUNT_F_EMPTY_PATH))
}

// applyViews brings the views in step with the config and the devices. The caller holds applyMu.
func (d *Drive) applyViews(c *Config, devices []Device) error {
	if d.views == nil || c == nil {
		return nil
	}
	want := map[string]loginView{}
	var opened []func()
	defer func() {
		for _, done := range opened {
			done()
		}
	}()
	perPerson := map[string]loginView{}
	for _, dev := range activeDevices(c, devices) {
		login := smbUser(dev.Login)
		if _, twice := want[login]; twice {
			// Two logins Samba writes the same way would share a view: neither gets one (as the apps folder does).
			want[login] = loginView{gid: 0}
			continue
		}
		mine, ok := perPerson[dev.PersonID]
		if !ok {
			fsys := openDavFS(c, dev.Person)
			opened = append(opened, fsys.Close)
			mine = loginView{gid: dev.Person.UID, entries: d.viewEntries(fsys, &opened)}
			if home, ok := fsys.roots["home"]; ok {
				mine.free = home.volume
			}
			perPerson[dev.PersonID] = mine
		}
		view := loginView{gid: mine.gid, entries: append([]viewEntry{}, mine.entries...), free: mine.free}
		served := func(m *fuseMount, name string) {
			dir, err := os.Open(filepath.Join(m.at, login))
			if err != nil {
				d.log.Warn("a folder could not be added to a person's view", "folder", name, "person", dev.Person.Username, "error", err)
				return
			}
			opened = append(opened, func() { dir.Close() })
			view.entries = append(view.entries, viewEntry{path: word(name, pageLanguage(dev.Person, c.Web)), dir: dir})
		}
		if d.withMeMounted != nil && len(d.shares.with(c, dev.PersonID)) > 0 {
			served(d.withMeMounted, "with-me")
		}
		if d.appsMounted != nil && c.hasAppFiles(dev.PersonID) {
			served(d.appsMounted, "apps")
		}
		if view.free == "" {
			// Without a Home, the first folder there is: a top with no room at all would refuse every copy.
			for _, e := range view.entries {
				if e.dir != nil {
					view.free = filepath.Join(d.views.at, login, e.path)
					break
				}
			}
		}
		want[login] = view
	}
	return d.views.apply(want)
}

// viewEntries is a person's folders as a computer sees them, without those whose storage is away and without a folder
// that would be empty.
func (d *Drive) viewEntries(fsys *davFS, opened *[]func()) []viewEntry {
	var walk func(n *node, rel string) []viewEntry
	walk = func(n *node, rel string) []viewEntry {
		if n.hidden || n.gone {
			return nil
		}
		if !n.made {
			root, ok := fsys.roots[n.key]
			if !ok {
				return nil
			}
			dir, err := root.root.Open(".")
			if err != nil {
				d.log.Warn("a folder could not be opened for the computers' view", "folder", n.key, "error", err)
				return nil
			}
			*opened = append(*opened, func() { dir.Close() })
			return []viewEntry{{path: rel, dir: dir, view: root.view}}
		}
		var in []viewEntry
		for _, c := range n.items {
			in = append(in, walk(c, path.Join(rel, c.name))...)
		}
		if rel == "" || len(in) == 0 {
			return in
		}
		return append([]viewEntry{{path: rel}}, in...)
	}
	return walk(fsys.dav, "")
}

// FreeCommand is the name youeye-api runs under when smbd asks it for a folder's size and free space (smb.conf's
// `dfree command`, which takes a program and no arguments of its own): a link of this name beside the views.
const FreeCommand = "youeye-drive-free"

// PrintFree answers smbd: the size and free space, in blocks, of the folder it asks about, and the block's size. The
// view's own folders are in memory and tiny, and Windows and the Finder ask at the top before they copy: they get the
// person's Home's. Everything else answers for itself.
func PrintFree(command string, args []string, out io.Writer) error {
	dir := "."
	if len(args) > 0 && args[0] != "" {
		dir = args[0]
	}
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return err
	}
	if st.Type == unix.TMPFS_MAGIC {
		views := filepath.Join(filepath.Dir(command), viewsName)
		at, err := filepath.Abs(dir)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(views, at)
		if err != nil {
			return err
		}
		login, _, _ := strings.Cut(rel, "/")
		if err := unix.Statfs(filepath.Join(views, freeDir, login), &st); err != nil {
			return err
		}
	}
	_, err := fmt.Fprintf(out, "%d %d %d\n", st.Blocks, st.Bavail, st.Bsize)
	return err
}

const viewsName = "views"

// linkFreeCommand makes the link smbd runs PrintFree by.
func linkFreeCommand(run string) (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	link := filepath.Join(run, FreeCommand)
	if now, err := os.Readlink(link); err == nil && now == self {
		return link, nil
	}
	_ = os.Remove(link)
	return link, os.Symlink(self, link)
}
