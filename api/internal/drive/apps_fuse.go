package drive

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"maps"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// The apps folder over SMB. Samba serves files from disk, so Drive mounts the apps folder as a FUSE filesystem in
// its own container: /drive/apps/<login>/ is a device login's apps folder (its person's uid alone, 0700), with the same
// app folders Drive's pages and WebDAV show, read and written through the same code (apps.go). It is bound into the
// login's view as Apps (views.go), and the older `apps` share's path is /drive/apps/%U, so each device sees its own. Every request from a uid that is not the person's (or root's:
// smbd makes some calls as root) is refused, and every request ends within fuseLimit.

// AppsMount is where Drive mounts the apps folder for Samba.
const AppsMount = "/drive/apps"

// fuseLimit bounds every filesystem request: a stuck app never holds smbd (or a container stop) for long.
var fuseLimit = 30 * time.Second

// unixRenameNoReplace is renameat2's RENAME_NOREPLACE.
const unixRenameNoReplace = 1

// smbUser is a login as Samba writes it in a share's path (%U): trimmed of spaces, lower case, then every byte that is
// not an ASCII letter or digit, '.', '-', '_' or a space as '_' (so anna~3 is anna_3, and a letter written in two bytes
// is two '_').
func smbUser(login string) string {
	raw := []byte(strings.ToLower(strings.Trim(login, " ")))
	for i, c := range raw {
		switch {
		case c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '.', c == '-', c == '_', c == ' ':
		default:
			raw[i] = '_'
		}
	}
	return string(raw)
}

// smbLogin is the person of the device login whose Samba name is name; false when no device (or more than one) has it.
func (d *Drive) smbLogin(name string) (*Config, Person, bool) {
	c := d.currentConfig()
	if c == nil || d.store == nil || name == "" {
		return nil, Person{}, false
	}
	var found *Device
	for _, dev := range d.store.All() {
		if smbUser(dev.Login) == name {
			if found != nil {
				return nil, Person{}, false
			}
			found = &dev
		}
	}
	if found == nil {
		return nil, Person{}, false
	}
	p, ok := c.Person(found.PersonID)
	return c, p, ok
}

// appsLogin is the apps folder of a device login by its Samba name, and its person; false when there is none, or the
// person sees no app's files.
func (d *Drive) appsLogin(name string) (*appView, Person, bool) {
	c, p, ok := d.smbLogin(name)
	if !ok {
		return nil, Person{}, false
	}
	v := d.appsService().appsFor(c, p)
	if v.empty() {
		return nil, Person{}, false
	}
	return v, p, true
}

// appsLogins are the Samba names of the device logins whose person sees an app's files.
func (d *Drive) appsLogins() []string {
	c := d.currentConfig()
	if c == nil || d.store == nil {
		return nil
	}
	var out []string
	for _, a := range activeDevices(c, d.store.All()) {
		if c.hasAppFiles(a.PersonID) {
			out = append(out, smbUser(a.Login))
		}
	}
	return out
}

// fuseMount is a folder Drive serves itself, mounted: the apps folder, or Shared with me.
type fuseMount struct {
	at     string
	server *fuse.Server
}

// mountFuse mounts a folder of Drive's own at at (a mount an earlier run left is taken off first). It fails when the
// container has no /dev/fuse.
func mountFuse(at, name string, root fs.InodeEmbedder) (*fuseMount, error) {
	if _, err := os.Stat("/dev/fuse"); err != nil {
		return nil, err
	}
	_ = syscall.Unmount(at, syscall.MNT_DETACH)
	if err := os.MkdirAll(at, 0o755); err != nil {
		return nil, err
	}
	if err := os.Chmod(at, 0o755); err != nil {
		return nil, err
	}
	// smbd must not hold the mount's device: the mount would outlive Drive, and whoever asks it something would wait
	// for ever, beyond any signal.
	var server *fuse.Server
	if err := notPassedOn("/dev/fuse", func() (err error) {
		server, err = fs.Mount(at, root, fuseOptions(name))
		return err
	}); err != nil {
		if server != nil {
			_ = server.Unmount()
		}
		return nil, err
	}
	return &fuseMount{at: at, server: server}, nil
}

func fuseOptions(name string) *fs.Options {
	second, none := time.Second, time.Duration(0)
	return &fs.Options{
		EntryTimeout: &second, AttrTimeout: &second, NegativeTimeout: &none,
		MountOptions: fuse.MountOptions{AllowOther: true, DirectMount: true, DirectMountStrict: true, Options: []string{"default_permissions"},
			FsName: name, Name: name, MaxReadAhead: 1 << 20, IgnoreSecurityLabels: true,
			// An open that empties a file says so in the open itself: else the kernel sets the size to 0 first, by name,
			// and the app (or the owner of a shared file) would have an empty one before anything new is written.
			ExtraCapabilities: fuse.CAP_ATOMIC_O_TRUNC},
	}
}

func (d *Drive) mountApps(at string) (*fuseMount, error) {
	return mountFuse(at, "youeye-apps", &fuseRoot{d: d})
}

// mountFoldersNow mounts the apps folder, Shared with me and the views as they were where they are not mounted yet, and
// then gives Samba and computers' views what is new.
func (d *Drive) mountFoldersNow() error {
	d.applyMu.Lock()
	defer d.applyMu.Unlock()
	var problems []error
	mounted := false
	mount := func(at, what string, now **fuseMount, do func(string) (*fuseMount, error)) {
		if at == "" || *now != nil {
			return
		}
		m, err := do(at)
		if err != nil {
			problems = append(problems, fmt.Errorf("%s: %w", what, err))
			return
		}
		*now, mounted = m, true
		d.log.Info("mounted for SMB", "folder", what, "at", at)
	}
	mount(d.appsAt, "the apps folder", &d.appsMounted, d.mountApps)
	mount(d.withMeAt, "Shared with me", &d.withMeMounted, d.mountWithMe)
	mount(d.olderAt, "Previous Versions", &d.olderMounted, d.mountOlder)
	if !mounted {
		return errors.Join(problems...)
	}
	if d.appsMounted != nil {
		d.Samba.Apps = d.appsAt
	}
	if d.olderMounted != nil {
		d.Samba.Older = d.olderAt
	}
	if c := d.currentConfig(); c != nil {
		problems = append(problems, d.writeSamba(c, d.store.All()))
		d.showViews(c, d.store.All())
	}
	return errors.Join(problems...)
}

// keepFoldersMounted mounts them once /dev/fuse comes (the Control Panel adds it to a running container).
func (d *Drive) keepFoldersMounted(ctx context.Context) {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	var said string
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		d.applyMu.Lock()
		mounted := d.appsMounted != nil && d.withMeMounted != nil && d.olderMounted != nil
		d.applyMu.Unlock()
		if mounted {
			return
		}
		if _, err := os.Stat("/dev/fuse"); err == nil {
			if err := d.mountFoldersNow(); err != nil && err.Error() != said {
				// Said once per new reason, not every half minute.
				said = err.Error()
				d.log.Warn("a folder could not be mounted for SMB", "error", err)
			}
		}
	}
}

// unmountFolders takes them off at the end.
func (d *Drive) unmountFolders() {
	d.applyMu.Lock()
	mounts := []*fuseMount{d.appsMounted, d.withMeMounted, d.olderMounted}
	d.appsMounted, d.withMeMounted, d.olderMounted = nil, nil, nil
	d.applyMu.Unlock()
	for _, m := range mounts {
		if m != nil {
			m.stop()
		}
	}
}

// stop takes the folder off (lazily: a request still under way ends at its limit, or with the process).
func (m *fuseMount) stop() {
	done := make(chan struct{})
	go func() { _ = syscall.Unmount(m.at, syscall.MNT_DETACH); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
	}
}

// fuseErrno is an apps error as a file system's.
func fuseErrno(err error) syscall.Errno {
	var st *appState
	var errno syscall.Errno
	switch {
	case err == nil:
		return 0
	case errors.As(err, &errno):
		return errno
	case errors.Is(err, errNotFound), errors.Is(err, os.ErrNotExist):
		return syscall.ENOENT
	case errors.Is(err, errExists), errors.Is(err, os.ErrExist):
		return syscall.EEXIST
	case errors.Is(err, errCrossApp), errors.Is(err, errCrossRoot):
		return syscall.EXDEV
	case errors.Is(err, errFull), errors.Is(err, errOwnerFull):
		return syscall.ENOSPC
	case errors.Is(err, errBadName), errors.Is(err, errBadRequest), errors.Is(err, os.ErrInvalid):
		return syscall.EINVAL
	case errors.Is(err, errForbidden), errors.Is(err, errAppReadOnly), errors.Is(err, errTop), errors.Is(err, errAppRefusedFile),
		errors.Is(err, os.ErrPermission):
		return syscall.EACCES
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return syscall.ETIMEDOUT
	case errors.As(err, &st):
		switch st.Reason {
		case "busy", "unreachable":
			return syscall.EIO
		case "gone", "not_installed":
			return syscall.ENOENT
		}
		return syscall.EACCES
	}
	return syscall.EIO
}

// limited is a request's context, ended at fuseLimit.
func limited(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, fuseLimit)
}

// callerMay says whether the request comes from uid (or root).
func callerMay(ctx context.Context, uid int) bool {
	c, ok := fuse.FromContext(ctx)
	return ok && (c.Uid == 0 || int(c.Uid) == uid)
}

// inodeFor is a stable inode number for a path under the mount (0 and 1 are never given: the kernel's and the top's).
func inodeFor(login, rel string, dir bool) uint64 {
	h := fnv.New64a()
	_, _ = io.WriteString(h, login+"\x00"+rel)
	if dir {
		_, _ = h.Write([]byte{1})
	}
	ino := h.Sum64()
	if ino < 2 {
		ino += 2
	}
	return ino
}

// appsSince is the date shown for an app's folder that has none.
var appsSince = time.Now()

func fillAttr(out *fuse.Attr, it appItem, uid int, ino uint64) {
	info := appInfo{item: it}
	out.Mode = uint32(info.Mode().Perm())
	if it.Dir {
		out.Mode |= syscall.S_IFDIR
		out.Nlink = 2
	} else {
		out.Mode |= syscall.S_IFREG
		out.Nlink = 1
		out.Size = uint64(max(it.Size, 0))
		out.Blocks = (out.Size + 511) / 512
	}
	out.Ino = ino
	out.Uid, out.Gid = uint32(uid), uint32(uid)
	t := it.Modified
	if t.IsZero() {
		if t = time.Unix(0, 0); it.Dir {
			t = appsSince // a folder with no date of its own, instead of 1970 in a file window
		}
	}
	out.SetTimes(&t, &t, &t)
	out.Blksize = 4096
}

// fuseRoot is the mount's top: one folder per device login whose person sees an app's files.
type fuseRoot struct {
	fs.Inode
	d *Drive
}

var (
	_ fs.NodeLookuper  = (*fuseRoot)(nil)
	_ fs.NodeReaddirer = (*fuseRoot)(nil)
	_ fs.NodeGetattrer = (*fuseRoot)(nil)
)

func (r *fuseRoot) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	out.Mode = syscall.S_IFDIR | 0o755
	out.Nlink, out.Ino = 2, 1
	return 0
}

func (r *fuseRoot) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	_, p, ok := r.d.appsLogin(name)
	if !ok {
		return nil, syscall.ENOENT
	}
	ino := inodeFor(name, "", true)
	fillAttr(&out.Attr, appItem{Name: name, Dir: true}, p.UID, ino)
	out.Mode = syscall.S_IFDIR | 0o700
	node := &fuseNode{d: r.d, login: name}
	return r.NewInode(ctx, node, fs.StableAttr{Mode: syscall.S_IFDIR, Ino: ino}), 0
}

func (r *fuseRoot) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	c, _ := fuse.FromContext(ctx)
	var entries []fuse.DirEntry
	for _, name := range r.d.appsLogins() {
		// Each person sees only their own logins' folders listed (root sees all).
		if _, p, ok := r.d.appsLogin(name); ok && (c == nil || c.Uid == 0 || int(c.Uid) == p.UID) {
			entries = append(entries, fuse.DirEntry{Name: name, Mode: syscall.S_IFDIR, Ino: inodeFor(name, "", true)})
		}
	}
	return fs.NewListDirStream(entries), 0
}

// fuseNode is a login's apps folder (its top) or a file or folder in it. Its path comes from the tree each time, so a
// rename moves it.
type fuseNode struct {
	fs.Inode
	d     *Drive
	login string
}

var (
	_ fs.NodeLookuper  = (*fuseNode)(nil)
	_ fs.NodeReaddirer = (*fuseNode)(nil)
	_ fs.NodeOpendirer = (*fuseNode)(nil)
	_ fs.NodeGetattrer = (*fuseNode)(nil)
	_ fs.NodeSetattrer = (*fuseNode)(nil)
	_ fs.NodeOpener    = (*fuseNode)(nil)
	_ fs.NodeCreater   = (*fuseNode)(nil)
	_ fs.NodeMkdirer   = (*fuseNode)(nil)
	_ fs.NodeUnlinker  = (*fuseNode)(nil)
	_ fs.NodeRmdirer   = (*fuseNode)(nil)
	_ fs.NodeRenamer   = (*fuseNode)(nil)
	_ fs.NodeStatfser  = (*fuseNode)(nil)
)

// rel is the node's path in the login's apps folder ("" for the folder itself).
func (n *fuseNode) rel() string {
	p := n.Path(nil)
	_, rest, _ := strings.Cut(p, "/")
	if p == n.login {
		return ""
	}
	return rest
}

// view is the login's apps folder now, if the request may use it.
func (n *fuseNode) view(ctx context.Context) (*appView, Person, syscall.Errno) {
	v, p, ok := n.d.appsLogin(n.login)
	if !ok {
		return nil, Person{}, syscall.ENOENT
	}
	if !callerMay(ctx, p.UID) {
		return nil, Person{}, syscall.EACCES
	}
	return v, p, 0
}

func (n *fuseNode) child(rel, name string) string {
	if rel == "" {
		return name
	}
	return rel + "/" + name
}

func (n *fuseNode) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	if h, ok := f.(*fuseWriter); ok {
		return h.attr(ctx, out, n.StableAttr().Ino)
	}
	ctx, cancel := limited(ctx)
	defer cancel()
	v, p, errno := n.view(ctx)
	if errno != 0 {
		return errno
	}
	rel := n.rel()
	if rel == "" {
		fillAttr(&out.Attr, appItem{Dir: true}, p.UID, n.StableAttr().Ino)
		out.Mode = syscall.S_IFDIR | 0o700
		return 0
	}
	it, err := v.Stat(ctx, rel)
	if errors.Is(err, errNotFound) {
		if unsent, ok := n.d.writers.unsent(attrsKey(p.ID, rel)); ok {
			it, err = unsent, nil
		}
	}
	if err != nil {
		return fuseErrno(err)
	}
	if !it.Dir && it.Size < 0 {
		// Asked again each time: opening the file learns its size (a listing never downloads every file to find out).
		out.SetTimeout(0)
	}
	fillAttr(&out.Attr, it, p.UID, n.StableAttr().Ino)
	return 0
}

func (n *fuseNode) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	ctx, cancel := limited(ctx)
	defer cancel()
	v, p, errno := n.view(ctx)
	if errno != 0 {
		return nil, errno
	}
	if litterName(name) {
		return nil, syscall.ENOENT
	}
	rel := n.child(n.rel(), name)
	it, err := v.Stat(ctx, rel)
	if errors.Is(err, errNotFound) {
		// Being written, and not in the app yet: Samba looks a file up by its name before it deletes it.
		if unsent, ok := n.d.writers.unsent(attrsKey(p.ID, rel)); ok {
			it, err = unsent, nil
		}
	}
	if err != nil {
		return nil, fuseErrno(err)
	}
	if !it.Dir && it.Size < 0 {
		// SMB clients read a file up to the size it shows: a size the app's list did not give is learnt when the file is
		// opened, so the kernel asks again then rather than keep this one.
		out.SetEntryTimeout(0)
		out.SetAttrTimeout(0)
	}
	return n.newChild(ctx, rel, it, p, out), 0
}

func (n *fuseNode) newChild(ctx context.Context, rel string, it appItem, p Person, out *fuse.EntryOut) *fs.Inode {
	ino := inodeFor(n.login, rel, it.Dir)
	fillAttr(&out.Attr, it, p.UID, ino)
	mode := uint32(syscall.S_IFREG)
	if it.Dir {
		mode = syscall.S_IFDIR
	}
	return n.NewInode(ctx, &fuseNode{d: n.d, login: n.login}, fs.StableAttr{Mode: mode, Ino: ino})
}

func (n *fuseNode) Opendir(ctx context.Context) syscall.Errno {
	_, _, errno := n.view(ctx)
	return errno
}

func (n *fuseNode) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	ctx, cancel := limited(ctx)
	defer cancel()
	v, _, errno := n.view(ctx)
	if errno != 0 {
		return nil, errno
	}
	rel := n.rel()
	items, err := v.List(ctx, rel)
	if err != nil {
		return nil, fuseErrno(err)
	}
	entries := make([]fuse.DirEntry, 0, len(items))
	for _, it := range items {
		if litterName(it.Name) {
			continue
		}
		mode := uint32(syscall.S_IFREG)
		if it.Dir {
			mode = syscall.S_IFDIR
		}
		entries = append(entries, fuse.DirEntry{Name: it.Name, Mode: mode, Ino: inodeFor(n.login, n.child(rel, it.Name), it.Dir)})
	}
	return fs.NewListDirStream(entries), 0
}

// isUnsent: rel is a new file someone is still writing, so nothing can be opened of it yet.
func (n *fuseNode) isUnsent(p Person, rel string) bool {
	_, ok := n.d.writers.unsent(attrsKey(p.ID, rel))
	return ok
}

// writer opens rel for writing (flags as open(2)'s).
func (n *fuseNode) writer(ctx context.Context, v *appView, p Person, rel string, flags int) (*fuseWriter, syscall.Errno) {
	if !strings.Contains(rel, "/") {
		return nil, syscall.EACCES
	}
	home, ok := personHome(p)
	if !ok {
		return nil, syscall.EACCES
	}
	w, err := openAppWriter(ctx, v, home, true, rel, flags)
	if err != nil {
		_ = home.root.Close()
		if errors.Is(err, os.ErrNotExist) && n.isUnsent(p, rel) {
			return nil, syscall.EBUSY
		}
		return nil, fuseErrno(err)
	}
	h := &fuseWriter{w: w, uid: p.UID, login: n.login, open: &n.d.writers}
	if c, ok := fuse.FromContext(ctx); ok {
		h.pid = int(c.Pid)
	}
	h.unsent.Store(w.fresh)
	h.open.add(h, attrsKey(p.ID, rel))
	return h, 0
}

func (n *fuseNode) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	ctx, cancel := limited(ctx)
	defer cancel()
	v, p, errno := n.view(ctx)
	if errno != 0 {
		return nil, 0, errno
	}
	rel := n.rel()
	if int(flags)&(os.O_WRONLY|os.O_RDWR|os.O_TRUNC|os.O_APPEND) != 0 {
		// (An existing file is copied from the app at the first read or write.)
		w, errno := n.writer(ctx, v, p, rel, int(flags)&^os.O_CREATE)
		if errno != 0 {
			return nil, 0, errno
		}
		return w, fuse.FOPEN_DIRECT_IO, 0
	}
	it, err := v.Stat(ctx, rel)
	if errors.Is(err, errNotFound) && n.isUnsent(p, rel) {
		return nil, 0, syscall.EBUSY
	}
	if err != nil {
		return nil, 0, fuseErrno(err)
	}
	if it.Dir {
		return nil, 0, syscall.EISDIR
	}
	reader, err := openFuseReader(ctx, v, rel)
	if err != nil {
		return nil, 0, fuseErrno(err)
	}
	// A client reads up to the size it is shown: the one the kernel has is from the list, the download may just have
	// told another.
	_ = n.NotifyContent(-1, 0)
	return reader, fuse.FOPEN_DIRECT_IO, 0
}

func (n *fuseNode) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	ctx, cancel := limited(ctx)
	defer cancel()
	v, p, errno := n.view(ctx)
	if errno != 0 {
		return nil, nil, 0, errno
	}
	if litterName(name) {
		return nil, nil, 0, syscall.EACCES
	}
	rel := n.child(n.rel(), name)
	w, errno := n.writer(ctx, v, p, rel, int(flags)|os.O_CREATE)
	if errno != 0 {
		return nil, nil, 0, errno
	}
	node := n.newChild(ctx, rel, appItem{Name: name, Write: true, Modified: time.Now()}, p, out)
	return node, w, fuse.FOPEN_DIRECT_IO, 0
}

func (n *fuseNode) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	ctx, cancel := limited(ctx)
	defer cancel()
	v, p, errno := n.view(ctx)
	if errno != 0 {
		return nil, errno
	}
	rel := n.child(n.rel(), name)
	if !strings.Contains(rel, "/") || litterName(name) {
		return nil, syscall.EACCES
	}
	if err := v.Mkdir(ctx, rel); err != nil {
		return nil, fuseErrno(err)
	}
	return n.newChild(ctx, rel, appItem{Name: name, Dir: true, Write: true, Modified: time.Now()}, p, out), 0
}

func (n *fuseNode) Unlink(ctx context.Context, name string) syscall.Errno {
	return n.remove(ctx, name, func(ctx context.Context, v *appView, rel string, open heldWriters) error {
		if open.unsent(n.login) {
			return nil // all there is of it is being written here (the app may have another of that name by now)
		}
		it, err := v.Stat(ctx, rel)
		if err == nil && it.Dir {
			return syscall.EISDIR
		}
		if err == nil {
			err = v.Delete(ctx, rel)
		}
		if errors.Is(err, errNotFound) && open.unsent("") {
			return nil
		}
		return err
	})
}

// Rmdir deletes an empty folder only: a client deletes a folder's files itself, one by one, and what it did not see
// stays. A folder with nothing but the Finder's and Windows' own files in it is empty to the person, so those go first.
func (n *fuseNode) Rmdir(ctx context.Context, name string) syscall.Errno {
	return n.remove(ctx, name, func(ctx context.Context, v *appView, rel string, open heldWriters) error {
		if open.unsent("") {
			return syscall.ENOTEMPTY // a new file in it is still being written
		}
		err := v.Rmdir(ctx, rel)
		if !errors.Is(err, syscall.ENOTEMPTY) {
			return err
		}
		in, listErr := v.Listing(ctx, rel)
		if listErr != nil {
			return listErr
		}
		if in.more || slices.ContainsFunc(in.items, func(it appItem) bool { return it.Dir || !litterName(it.Name) }) {
			return err
		}
		for _, it := range in.items {
			if err := v.Delete(ctx, rel+"/"+it.Name); err != nil {
				return err
			}
		}
		return v.Rmdir(ctx, rel)
	})
}

func (n *fuseNode) remove(ctx context.Context, name string, del func(ctx context.Context, v *appView, rel string, open heldWriters) error) syscall.Errno {
	ctx, cancel := limited(ctx)
	defer cancel()
	v, p, errno := n.view(ctx)
	if errno != 0 {
		return errno
	}
	rel := n.child(n.rel(), name)
	if !strings.Contains(rel, "/") {
		return syscall.EACCES
	}
	key := attrsKey(p.ID, rel)
	// A file deleted while it is open for writing is gone: Samba deletes such a file before it closes it, and what was
	// written must not make it again.
	open, free := n.d.writers.hold(key)
	defer open.letGo()
	if !free {
		return syscall.EBUSY
	}
	if err := del(ctx, v, rel, open); err != nil {
		return fuseErrno(err)
	}
	open.gone(n.login, key)
	n.d.attrs.forget(key)
	return 0
}

func (n *fuseNode) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	ctx, cancel := limited(ctx)
	defer cancel()
	v, p, errno := n.view(ctx)
	if errno != 0 {
		return errno
	}
	to, ok := newParent.(*fuseNode)
	if !ok || to.login != n.login || flags&fs.RENAME_EXCHANGE != 0 {
		return syscall.EXDEV
	}
	from, dest := n.child(n.rel(), name), to.child(to.rel(), newName)
	if !strings.Contains(from, "/") || !strings.Contains(dest, "/") || litterName(newName) {
		return syscall.EACCES
	}
	fromKey, destKey := attrsKey(p.ID, from), attrsKey(p.ID, dest)
	// A file still open for writing keeps being that file: what is written to it goes to the new name.
	open, free := n.d.writers.hold(fromKey)
	defer open.letGo()
	if !free {
		return syscall.EBUSY
	}
	// One open at the new name is of the file this one replaces: it is gone then.
	var replaced heldWriters
	if destKey != fromKey && !strings.HasPrefix(destKey, fromKey+"/") && !strings.HasPrefix(fromKey, destKey+"/") {
		replaced, free = n.d.writers.hold(destKey)
		defer replaced.letGo()
		if !free {
			return syscall.EBUSY
		}
	}
	var err error
	if flags&unixRenameNoReplace != 0 {
		err = v.Move(ctx, from, dest, false)
	} else {
		// rename(2) replaces a file at the new name: editors save that way (a new file renamed over the old one).
		err = v.MoveOver(ctx, from, dest)
	}
	if err != nil {
		return fuseErrno(err)
	}
	replaced.gone(n.login, destKey)
	open.moved(from, dest)
	n.d.attrs.moved(fromKey, destKey)
	return 0
}

// Setattr changes a file's size (through a file open for writing, or by opening one); times and modes stay as the app
// keeps them, and asking for them changes nothing.
func (n *fuseNode) Setattr(ctx context.Context, f fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	size, resize := in.GetSize()
	if resize {
		if w, ok := f.(*fuseWriter); ok {
			w.mu.Lock()
			w.w.ctx = ctx
			err := w.w.Truncate(int64(size))
			w.mu.Unlock()
			if err != nil {
				return fuseErrno(err)
			}
			return w.attr(ctx, out, n.StableAttr().Ino)
		}
		// A truncate by name copies the file in and sends it back: as long as it moves, as at a close.
		limit, cancel := limited(ctx)
		v, p, errno := n.view(limit)
		cancel()
		if errno != 0 {
			return errno
		}
		limit, cancel = limited(ctx)
		w, errno := n.writer(limit, v, p, n.rel(), os.O_RDWR)
		cancel()
		if errno != 0 {
			return errno
		}
		w.w.ctx = ctx
		err := w.w.Truncate(int64(size))
		if err == nil {
			w.w.gaps = nil // the size is all that was asked: nothing more is written
			err = w.w.Flush()
		}
		w.release()
		if err != nil {
			return fuseErrno(err)
		}
	}
	return n.Getattr(ctx, f, out)
}

// Statfs is the person's Home's disk (writes wait there).
func (n *fuseNode) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	_, p, errno := n.view(ctx)
	if errno != 0 {
		return errno
	}
	var st syscall.Statfs_t
	if !p.Home || syscall.Statfs(HomePath(p.ID), &st) != nil {
		out.Bsize, out.NameLen = 4096, 255
		return 0
	}
	out.FromStatfsT(&st)
	return 0
}

// fuseReader is an app's file open for reading.
type fuseReader struct{ streams *appStreams }

var (
	_ fs.FileReader   = (*fuseReader)(nil)
	_ fs.FileReleaser = (*fuseReader)(nil)
)

// newFuseReader reads a file already open: ref is what the app knows it by ("": any), and only that file is read on.
func newFuseReader(v *appView, rel, ref string, size int64) *fuseReader {
	return &fuseReader{streams: &appStreams{size: size, open: func(ctx context.Context, offset int64) (io.ReadCloser, error) {
		body, it, err := v.Open(ctx, rel, offset)
		if err == nil && (it.told && size > 0 && it.Size != size || ref != "" && it.ref != ref) {
			// The file changed in the app since it was opened, or another one has its name: those bytes are not the rest
			// of the old ones.
			body.Close()
			return nil, errStreamCut
		}
		return body, err
	}}}
}

// openFuseReader opens an app's file for reading, with the size its download tells (else the list's), and that
// download as the first of its streams. A size nobody tells is an error, never an empty file an SMB client would
// read and keep.
func openFuseReader(ctx context.Context, v *appView, rel string) (*fuseReader, error) {
	// The download outlives the request that opens the file, and ends with it only while it has not begun.
	dctx, end := context.WithCancel(context.Background())
	stop := context.AfterFunc(ctx, end)
	body, it, err := v.Open(dctx, rel, 0)
	if !stop() {
		if err == nil {
			body.Close()
		}
		return nil, ctx.Err()
	}
	if err == nil && it.Size < 0 {
		err = errAppNoSize
	} else if err == nil && it.Size == 0 && !it.told && !nothingComes(body) {
		v.notAsListed(rel, it)
		err = errStreamCut
	}
	if err != nil {
		if body != nil {
			body.Close()
		}
		end()
		return nil, err
	}
	r := newFuseReader(v, rel, it.ref, it.Size)
	if !it.told {
		r.streams.doubt = func() { v.notAsListed(rel, it) }
	}
	r.streams.prime(dctx, end, body)
	return r, nil
}

func (r *fuseReader) Read(ctx context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	n, err := r.streams.readAt(ctx, dest, off, fuseLimit)
	if err != nil {
		return nil, fuseErrno(err)
	}
	return fuse.ReadResultData(dest[:n]), 0
}

func (r *fuseReader) Release(ctx context.Context) syscall.Errno {
	r.streams.close()
	return 0
}

// fuseWriter is an app's file open for writing: written to its staging file in the person's Home, sent to the app at
// each flush (a close) when something changed.
type fuseWriter struct {
	mu  sync.Mutex
	w   *appWriter
	uid int
	// login is the device login it is open through (fuseNode).
	login string
	open  *openWriters
	// unsent is a new file the app has nothing of yet.
	unsent atomic.Bool
	// gone is a file deleted since it was opened: what is written to it goes nowhere.
	gone bool
	// lost is one deleted from another computer, or with its folder: a program still writing it must hear that it is not
	// saved.
	lost bool
	// pid is smbd's process for the connection it is open on. until ends when Drive stops or ends that connection (end):
	// smbd then closes the file in the middle, which looks like a client that is done.
	pid   int
	until context.Context
	end   context.CancelFunc
}

// stopHeard is how long a close waits before it counts as the client's own: Drive hears of its container's stop a
// millisecond or so after smbd can have closed the file for it, later on a busy box.
const stopHeard = 100 * time.Millisecond

// openWriters are the files open for writing over SMB, by person and name (attrsKey).
type openWriters struct {
	mu   sync.Mutex
	keys map[*fuseWriter]string
	// until ends when Drive stops (nil: never).
	until context.Context
	// ended are smbd's processes whose connection Drive ended (cut), each with when it started (processStart).
	ended map[int]string
}

func (o *openWriters) add(h *fuseWriter, key string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.keys == nil {
		o.keys = map[*fuseWriter]string{}
	}
	o.keys[h] = key
	until := o.until
	if until == nil {
		until = context.Background()
	}
	h.until, h.end = context.WithCancel(until)
	// smbd ends only after the request it is in, which may be the one that opens (and empties) this file.
	if o.over(h.pid) {
		h.end()
	}
}

// cut is called before Drive ends a computer's connection (smbd's process pid): what is open on it for writing, or
// opens before that process is gone, is not sent when smbd closes it.
func (o *openWriters) cut(pid int) {
	o.mu.Lock()
	defer o.mu.Unlock()
	maps.DeleteFunc(o.ended, func(pid int, _ string) bool { return !o.over(pid) })
	if o.ended == nil {
		o.ended = map[int]string{}
	}
	o.ended[pid] = processStart(pid)
	for h := range o.keys {
		if h.pid == pid {
			h.end()
		}
	}
}

// over is whether Drive ended the connection of the process with this pid (o.mu held): that process, also when it is
// gone by now, not a later one the pid was given to.
func (o *openWriters) over(pid int) bool {
	started, ok := o.ended[pid]
	now := processStart(pid)
	return ok && (now == started || now == "")
}

// unsent is the new file being written at key that the app has nothing of yet, as it is so far.
func (o *openWriters) unsent(key string) (appItem, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for h, k := range o.keys {
		if k != key || !h.unsent.Load() {
			continue
		}
		if info, err := h.w.staging.Stat(); err == nil {
			return appItem{Name: path.Base(key), Size: info.Size(), Modified: info.ModTime(), Write: true}, true
		}
	}
	return appItem{}, false
}

func (o *openWriters) remove(h *fuseWriter) {
	if o == nil {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	delete(o.keys, h)
}

// heldWriters are files open for writing that nothing is read from, written to or sent of until they are let go.
type heldWriters struct {
	open  *openWriters
	files []*fuseWriter
}

// hold holds the files open for writing at key and in it. false: one of them is being written or sent just now.
func (o *openWriters) hold(key string) (heldWriters, bool) {
	held := heldWriters{open: o}
	o.mu.Lock()
	defer o.mu.Unlock()
	for h, k := range o.keys {
		if k != key && !strings.HasPrefix(k, key+"/") {
			continue
		}
		if !h.mu.TryLock() {
			return held, false
		}
		held.files = append(held.files, h)
	}
	return held, true
}

// moved gives them their names after a rename of from, a file or a folder they are in, to dest.
func (w heldWriters) moved(from, dest string) {
	w.open.mu.Lock()
	defer w.open.mu.Unlock()
	for _, h := range w.files {
		person, _, _ := strings.Cut(w.open.keys[h], "\x00")
		h.w.rel = dest + strings.TrimPrefix(h.w.rel, from)
		w.open.keys[h] = attrsKey(person, h.w.rel)
	}
}

// unsent: one of them is a new file the app has nothing of yet, open through login ("": any).
func (w heldWriters) unsent(login string) bool {
	return slices.ContainsFunc(w.files, func(h *fuseWriter) bool { return h.unsent.Load() && (login == "" || h.login == login) })
}

// gone notes that what is at key was deleted through login: nothing more of them goes to the app, and their names are
// free.
func (w heldWriters) gone(login, key string) {
	w.open.mu.Lock()
	keys := maps.Clone(w.open.keys)
	w.open.mu.Unlock()
	for _, h := range w.files {
		h.gone, h.lost = true, h.login != login || keys[h] != key
		h.unsent.Store(false)
		w.open.remove(h)
	}
}

func (w heldWriters) letGo() {
	for _, h := range w.files {
		h.mu.Unlock()
	}
}

var (
	_ fs.FileReader   = (*fuseWriter)(nil)
	_ fs.FileWriter   = (*fuseWriter)(nil)
	_ fs.FileFlusher  = (*fuseWriter)(nil)
	_ fs.FileFsyncer  = (*fuseWriter)(nil)
	_ fs.FileReleaser = (*fuseWriter)(nil)
)

func (h *fuseWriter) Read(ctx context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.w.ctx = ctx
	n, err := h.w.ReadAt(dest, off)
	if err != nil && err != io.EOF {
		return nil, fuseErrno(err)
	}
	return fuse.ReadResultData(dest[:n]), 0
}

func (h *fuseWriter) Write(ctx context.Context, data []byte, off int64) (uint32, syscall.Errno) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.lost {
		return 0, syscall.EIO
	}
	h.w.ctx = ctx
	n, err := h.w.WriteAt(data, off)
	if err != nil {
		return uint32(n), fuseErrno(err)
	}
	return uint32(n), 0
}

// Flush sends the file to the app when it changed. It is not cut at fuseLimit: a big file takes as long as it takes
// while it moves, and the call to the app ends when nothing is sent for a minute (send in apps_http.go).
func (h *fuseWriter) Flush(ctx context.Context) syscall.Errno {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.lost && h.w.dirty {
		return syscall.EIO
	}
	if h.gone {
		return 0
	}
	if h.until != nil {
		if h.w.dirty {
			// A stop reaches all of the container's processes at once, and smbd may close the file before Drive has heard.
			select {
			case <-h.until.Done():
				return syscall.EIO // not to its end, as far as Drive can tell: what the app has stays
			case <-time.After(stopHeard):
			}
		}
		// A send that has begun ends with it too: the app takes no file cut off on the way.
		sending, cancel := context.WithCancel(ctx)
		defer cancel()
		defer context.AfterFunc(h.until, cancel)()
		ctx = sending
	}
	h.w.ctx = ctx
	err := h.w.Flush()
	if err == nil && !h.w.dirty {
		h.unsent.Store(false)
	}
	return fuseErrno(err)
}

// Fsync sends it too, but not in the middle of a file (the rest is still to come), nor an empty one: a Linux client's
// kernel syncs right after it emptied a file it is about to write. Such a file goes to the app when it is closed, and so
// does every one of an app that would keep each part sent as a file of its own (adds).
func (h *fuseWriter) Fsync(ctx context.Context, flags uint32) syscall.Errno {
	h.mu.Lock()
	info, err := h.w.staging.Stat()
	early := h.w.failed == nil && !h.gone && (h.w.adds || len(h.w.gaps) > 0 || err == nil && info.Size() == 0)
	h.mu.Unlock()
	if early {
		return 0
	}
	return h.Flush(ctx)
}

func (h *fuseWriter) Release(ctx context.Context) syscall.Errno {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.release()
	return 0
}

func (h *fuseWriter) release() {
	h.open.remove(h)
	if h.end != nil {
		h.end()
	}
	h.w.discard()
	_ = h.w.home.root.Close()
}

// attr is the file as it is written so far.
func (h *fuseWriter) attr(ctx context.Context, out *fuse.AttrOut, ino uint64) syscall.Errno {
	h.mu.Lock()
	h.w.ctx = ctx
	info, err := h.w.Stat()
	rel := h.w.rel
	h.mu.Unlock()
	if err != nil {
		return fuseErrno(err)
	}
	fillAttr(&out.Attr, appItem{Name: path.Base(rel), Size: info.Size(), Modified: info.ModTime(), Write: true}, h.uid, ino)
	return 0
}
