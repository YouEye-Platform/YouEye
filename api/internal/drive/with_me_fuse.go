package drive

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"os"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// Shared with me over SMB. What is shared lies in its owner's Home, which no one else's uid may enter, so Drive serves
// it as a filesystem of its own: /drive/with-me/<login>/<owner>/<item>, bound into the login's view as Shared with me
// (views.go). It is what WebDAV shows, through the same code (with_me.go, saves.go), looked up again at every request.
// Everything in it looks like the person's own (their uid; no write bit where they may only look), while each change is
// made as Drive and what is new belongs to the owner. A request from any uid but the person's (or root's) is refused,
// and every request ends within fuseLimit, also when the owner's disk does not answer.

// WithMeMount is where Drive mounts Shared with me for Samba.
const WithMeMount = "/drive/with-me"

func (d *Drive) mountWithMe(at string) (*fuseMount, error) {
	return mountFuse(at, "youeye-with-me", &withMeRoot{d: d})
}

// computerShares is what others share with a person, alone, as a computer sees it: its top is Shared with me itself.
func (d *Drive) computerShares(c *Config, p Person) *davFS {
	f := &davFS{config: c, person: p, drive: d, roots: map[string]davRoot{}, away: map[string]bool{}, pages: &node{made: true}, dav: &node{made: true}}
	if f.withShares(d.shares); len(f.dav.items) > 0 {
		f.dav = f.dav.items[0]
	}
	return f
}

// sharedEntry is a file or folder in it.
type sharedEntry struct {
	name string
	dir  bool
	// write: the person may change it.
	write bool
	// info is what is on disk (nil for a folder of Drive's own); scope and its inode number there tell it from all else.
	info  os.FileInfo
	scope string
}

// at looks up a path. What is neither a file nor a folder (a link its owner has there) does not exist.
func (f *davFS) at(rel string) (sharedEntry, error) {
	r, in, n, err := f.split(rel)
	if errors.Is(err, errStorage) {
		return sharedEntry{}, os.ErrNotExist // (as in a view: a folder whose storage is away is not there)
	} else if err != nil {
		return sharedEntry{}, err
	}
	if n.made {
		return sharedEntry{name: path.Base(rel), dir: true, write: n.saves != nil}, nil
	}
	info, err := r.root.Lstat(in)
	if err != nil {
		return sharedEntry{}, err
	}
	e, ok := f.entry(n, path.Base(rel), info)
	if !ok {
		return e, os.ErrNotExist
	}
	return e, nil
}

// entry is what a node's file or folder looks like; false for one that is neither.
func (f *davFS) entry(n *node, name string, info os.FileInfo) (sharedEntry, bool) {
	e := sharedEntry{name: name, dir: info.IsDir(), write: n.saved() || !f.rootOf(n).view, info: info, scope: n.key}
	if n.sole != "" || n.saved() {
		e.scope = n.owner // (a kept file that takes a shared one's place stays the file it is)
	}
	return e, e.dir || info.Mode().IsRegular()
}

// in lists a folder.
func (f *davFS) in(rel string) ([]sharedEntry, error) {
	e, err := f.at(rel)
	if err != nil {
		return nil, err
	}
	if !e.dir {
		return nil, syscall.ENOTDIR
	}
	n, _ := f.dav.find(path.Clean("/" + rel))
	var out []sharedEntry
	add := func(n *node, infos []os.FileInfo) {
		for _, info := range infos {
			if e, ok := f.entry(n, info.Name(), info); ok {
				out = append(out, e)
			}
		}
	}
	if n.made {
		for _, c := range n.items {
			if !c.there() || c.gone {
				continue
			}
			if e, err := f.at(path.Join(rel, c.name)); err == nil {
				out = append(out, e)
			}
		}
		if n.saves != nil {
			add(n.saves, f.savesList(n))
		}
		return out, nil
	}
	dir, err := f.OpenFile(context.Background(), rel, os.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	infos, err := dir.Readdir(-1)
	if err != nil && len(infos) == 0 && !errors.Is(err, io.EOF) {
		return nil, err
	}
	add(n, infos)
	return out, nil
}

// onlyLook is whether a path is something the person may look at and not change.
func (f *davFS) onlyLook(rel string) bool {
	n, _ := f.dav.find(path.Clean("/" + rel))
	switch {
	case n == nil, n.gone, n.held, n.saved():
		return false
	case n.made:
		return n.saves == nil
	}
	return f.rootOf(n).view
}

// removeOne deletes a file, or an empty folder.
func (f *davFS) removeOne(rel string, dir bool) error {
	e, err := f.at(rel)
	switch {
	case err != nil:
		return err
	case dir && !e.dir:
		return syscall.ENOTDIR
	case !dir && e.dir:
		return syscall.EISDIR
	}
	r, in, n, err := f.split(rel)
	if err != nil {
		return err
	}
	if n.saved() {
		return f.removeSaved(n, r, in, r.root.Remove)
	}
	if r, in, err = f.change(rel); err != nil {
		return err
	}
	if err := r.root.Remove(in); err != nil {
		return err
	}
	f.gone(r, in)
	return nil
}

// openAt opens a file for a computer. What it is a file of says how long it may be used (openInShare).
func (f *davFS) openAt(rel string, flag int) (*openInShare, error) {
	opened, err := f.OpenFile(context.Background(), rel, flag, 0)
	if err != nil {
		return nil, err
	}
	if w, ok := opened.(*changedFile); ok {
		opened = w.File // (it is written through the handle: sharedHandle says when)
	}
	var file *os.File
	switch o := opened.(type) {
	case *os.File:
		file = o
	case *namedFile:
		file = o.File
	default:
		opened.Close()
		return nil, syscall.EISDIR
	}
	info, err := file.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = syscall.EISDIR
	}
	n, _ := f.dav.find(path.Clean("/" + rel))
	if err == nil && n == nil {
		err = os.ErrNotExist
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	h := &openInShare{person: f.person.ID, owner: n.owner, file: file, scope: n.owner}
	h.changed.Store(flag&(os.O_TRUNC|os.O_CREATE) != 0)
	switch {
	case n.saved():
	case n.sole != "":
		h.share = strings.TrimPrefix(n.key, shareKey)
	default:
		r := f.rootOf(n)
		h.share, h.owner, h.scope = r.share, r.owner, n.key
		if h.folder, err = r.root.Open("."); err != nil {
			file.Close()
			return nil, err
		}
	}
	return h, nil
}

// openInShare is a file a computer has open. Each use looks at the share again, and at where the file is now: one that
// left the shared folder is no longer the person's to use, and one of their saves that took a shared file's place is
// from then on that file.
type openInShare struct {
	d             *Drive
	person, owner string
	// share is the share it was opened in ("" for one of the person's saves), and folder the shared folder, for one.
	share  string
	folder *os.File
	file   *os.File
	scope  string
	// changed is set once it was written through this handle.
	changed atomic.Bool
}

// index has the index of the owner's Home take in the file as it is now, if this handle changed it.
func (h *openInShare) index(home string) {
	if !h.changed.Load() {
		return
	}
	if at, ok := h.d.index.placeOf(home, h.file); ok {
		h.d.index.patch(home, at)
	}
}

func (h *openInShare) close() {
	h.file.Close()
	if h.folder != nil {
		h.folder.Close()
	}
}

// may is whether the person may read (or change) the file now.
func (h *openInShare) may(change bool) syscall.Errno {
	at, err := whereIs(h.file)
	if err != nil {
		return syscall.EACCES
	}
	id := h.share
	if h.folder != nil {
		if folder, err := whereIs(h.folder); err != nil || !under(at, folder) {
			return syscall.EACCES
		}
	} else {
		saves := path.Join(HomePath(h.owner), savesDir)
		mine := under(at, path.Join(saves, h.person))
		if under(at, saves) || id == "" {
			id = markOn(h.file) // (someone who saves the shared file may have renamed it away: it is still shared)
		} else if under(at, path.Join(HomePath(h.owner), internalDir)) {
			return syscall.EACCES // in the trash
		}
		if id == "" && !mine {
			return syscall.EACCES
		}
	}
	level := h.d.shares.levelNow(h.d.currentConfig(), h.owner, h.person, id)
	switch {
	case level == "", id == "" && level != levelEdit:
		return syscall.EACCES
	case change && level != levelEdit:
		return syscall.EROFS
	}
	return 0
}

// levelNow is what a person may do with a share of an owner's who is here; with the most they may with any file of the
// owner's for no share's id.
func (s *shareStore) levelNow(c *Config, owner, person, id string) string {
	if c == nil {
		return ""
	}
	o, ok := c.Person(owner)
	if _, here := c.Person(person); !ok || !here || !o.Home || !o.available() {
		return ""
	}
	if id != "" {
		share, _ := s.get(id)
		if share.Owner != owner {
			return ""
		}
		return share.level(person)
	}
	if len(s.list(func(share Share) bool {
		return share.Owner == owner && share.Kind == "file" && share.level(person) == levelEdit
	})) > 0 {
		return levelEdit
	}
	return ""
}

// whereIs is where an open file is now.
func whereIs(file *os.File) (string, error) {
	var at string
	return at, onFile(file, func(fd int) (err error) {
		at, err = os.Readlink(fmt.Sprintf("/proc/self/fd/%d", fd))
		return err
	})
}

// anyMark is the mark an open file carries, also one that says what it was.
func anyMark(file *os.File) string {
	var mark string
	_ = onFile(file, func(fd int) error {
		value := make([]byte, 64)
		n, err := unix.Fgetxattr(fd, shareMark, value)
		if err == nil {
			mark = string(value[:n])
		}
		return err
	})
	return mark
}

// markOn is the share an open file carries the mark of.
func markOn(file *os.File) string {
	if mark := anyMark(file); !strings.HasPrefix(mark, wasMark) {
		return mark
	}
	return "" // (it was shared; another file is, now)
}

// onFile does something with a file's descriptor, which stays open meanwhile.
func onFile(file *os.File, do func(fd int) error) error {
	raw, err := file.SyscallConn()
	if err != nil {
		return err
	}
	var failed error
	if err := raw.Control(func(fd uintptr) { failed = do(int(fd)) }); err != nil {
		return err
	}
	return failed
}

// openInShares are the files computers have open in Shared with me.
type openInShares struct {
	mu    sync.Mutex
	files map[*openInShare]bool
}

func (o *openInShares) add(h *openInShare) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.files == nil {
		o.files = map[*openInShare]bool{}
	}
	o.files[h] = true
}

func (o *openInShares) drop(h *openInShare) {
	o.mu.Lock()
	delete(o.files, h)
	o.mu.Unlock()
}

// endShared closes what computers have open and may no longer read, so nothing holds a Home that is taken away. (Their
// next request would be refused anyway.)
func (d *Drive) endShared() {
	d.inShares.mu.Lock()
	var open []*openInShare
	for h := range d.inShares.files {
		open = append(open, h)
	}
	d.inShares.mu.Unlock()
	for _, h := range open {
		if h.may(false) != 0 {
			h.close()
		}
	}
}

// sharingChanged follows a change of what someone shares: files open for longer than they may be are closed, and
// Shared with me comes into a view or leaves it.
func (d *Drive) sharingChanged() {
	d.endShared()
	select {
	case d.viewsDue <- struct{}{}:
	default: // (asked for already, or nothing keeps views)
	}
}

// within does a file system's work and gives up on it at fuseLimit: a disk that stopped answering holds no one longer.
func within[T any](work func() (T, syscall.Errno)) (T, syscall.Errno) {
	type answer struct {
		value T
		errno syscall.Errno
	}
	done := make(chan answer, 1)
	go func() {
		value, errno := work()
		done <- answer{value, errno}
	}()
	limit := time.NewTimer(fuseLimit)
	defer limit.Stop()
	select {
	case a := <-done:
		return a.value, a.errno
	case <-limit.C:
		var none T
		return none, syscall.ETIMEDOUT
	}
}

type nothing struct{}

// sharedIno is a stable inode number for a file by its own number in its scope: a file keeps it when it is renamed, and
// files in two Homes with the same number never share one.
func sharedIno(login, scope string, ino uint64) uint64 {
	h := fnv.New64a()
	_, _ = io.WriteString(h, login+"\x00"+scope+"\x00")
	_ = binary.Write(h, binary.LittleEndian, ino)
	if n := h.Sum64(); n > 1 {
		return n
	}
	return 2
}

func diskIno(info os.FileInfo) uint64 {
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		return st.Ino
	}
	return 0
}

// fillShared is an entry's attributes, as the person's own.
func fillShared(out *fuse.Attr, info os.FileInfo, dir, write bool, uid int, ino uint64) {
	out.Mode, out.Nlink = syscall.S_IFREG|0o400, 1
	if dir {
		out.Mode, out.Nlink = syscall.S_IFDIR|0o500, 2
	}
	if write {
		out.Mode |= 0o200
	}
	out.Ino, out.Uid, out.Gid, out.Blksize = ino, uint32(uid), uint32(uid), 4096
	at, mt, ct := appsSince, appsSince, appsSince
	if info != nil {
		mt, ct, at = info.ModTime(), info.ModTime(), info.ModTime()
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			out.Blocks = uint64(st.Blocks)
			at, ct = time.Unix(st.Atim.Unix()), time.Unix(st.Ctim.Unix())
		}
		if !dir {
			out.Size = uint64(info.Size())
		}
	}
	out.SetTimes(&at, &mt, &ct)
}

// withMeRoot is the mount's top: a folder for each device login whose person is shown something.
type withMeRoot struct {
	fs.Inode
	d *Drive
}

var (
	_ fs.NodeLookuper  = (*withMeRoot)(nil)
	_ fs.NodeReaddirer = (*withMeRoot)(nil)
	_ fs.NodeGetattrer = (*withMeRoot)(nil)
)

func (r *withMeRoot) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	out.Mode = syscall.S_IFDIR | 0o755
	out.Nlink, out.Ino = 2, 1
	return 0
}

func (r *withMeRoot) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	c, p, ok := r.d.smbLogin(name)
	if !ok || len(r.d.shares.with(c, p.ID)) == 0 {
		return nil, syscall.ENOENT
	}
	ino := inodeFor(name, "", true)
	fillShared(&out.Attr, nil, true, false, p.UID, ino)
	return r.NewInode(ctx, &sharedFuse{d: r.d, login: name}, fs.StableAttr{Mode: syscall.S_IFDIR, Ino: ino}), 0
}

func (r *withMeRoot) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	c := r.d.currentConfig()
	var entries []fuse.DirEntry
	if c != nil && r.d.store != nil {
		for _, dev := range activeDevices(c, r.d.store.All()) {
			// Each person sees only their own logins' folders listed (root sees all).
			if callerMay(ctx, dev.Person.UID) && len(r.d.shares.with(c, dev.PersonID)) > 0 {
				name := smbUser(dev.Login)
				entries = append(entries, fuse.DirEntry{Name: name, Mode: syscall.S_IFDIR, Ino: inodeFor(name, "", true)})
			}
		}
	}
	return fs.NewListDirStream(entries), 0
}

// sharedFuse is a login's Shared with me (its top) or something in it. Its path comes from the tree each time, so a
// rename moves it.
type sharedFuse struct {
	fs.Inode
	d     *Drive
	login string
}

var (
	_ fs.NodeLookuper      = (*sharedFuse)(nil)
	_ fs.NodeReaddirer     = (*sharedFuse)(nil)
	_ fs.NodeOpendirer     = (*sharedFuse)(nil)
	_ fs.NodeGetattrer     = (*sharedFuse)(nil)
	_ fs.NodeSetattrer     = (*sharedFuse)(nil)
	_ fs.NodeOpener        = (*sharedFuse)(nil)
	_ fs.NodeCreater       = (*sharedFuse)(nil)
	_ fs.NodeMkdirer       = (*sharedFuse)(nil)
	_ fs.NodeUnlinker      = (*sharedFuse)(nil)
	_ fs.NodeRmdirer       = (*sharedFuse)(nil)
	_ fs.NodeRenamer       = (*sharedFuse)(nil)
	_ fs.NodeStatfser      = (*sharedFuse)(nil)
	_ fs.NodeGetxattrer    = (*sharedFuse)(nil)
	_ fs.NodeSetxattrer    = (*sharedFuse)(nil)
	_ fs.NodeListxattrer   = (*sharedFuse)(nil)
	_ fs.NodeRemovexattrer = (*sharedFuse)(nil)
	// (No symlink, link or mknod: the server refuses them.)
)

func (n *sharedFuse) rel() string {
	_, rest, _ := strings.Cut(n.Path(nil), "/")
	return rest
}

func (n *sharedFuse) child(name string) string { return path.Join(n.rel(), name) }

// person is whose tree it is, if the request may use it.
func (n *sharedFuse) person(ctx context.Context) (*Config, Person, syscall.Errno) {
	c, p, ok := n.d.smbLogin(n.login)
	if !ok {
		return nil, p, syscall.ENOENT
	}
	if !callerMay(ctx, p.UID) {
		return nil, p, syscall.EACCES
	}
	return c, p, 0
}

// sharesDo does work on what is shared with the person now, looked up anew.
func sharesDo[T any](ctx context.Context, n *sharedFuse, work func(f *davFS) (T, error)) (T, Person, syscall.Errno) {
	c, p, errno := n.person(ctx)
	if errno != 0 {
		var none T
		return none, p, errno
	}
	value, errno := within(func() (T, syscall.Errno) {
		f := n.d.computerShares(c, p)
		defer f.Close()
		value, err := work(f)
		return value, fuseErrno(err)
	})
	return value, p, errno
}

// changeDo is sharesDo for a change of names in folders: refused as read-only where the person may only look.
func changeDo[T any](ctx context.Context, n *sharedFuse, rels []string, work func(f *davFS) (T, error)) (T, Person, syscall.Errno) {
	return sharesDo(ctx, n, func(f *davFS) (T, error) {
		for _, rel := range rels {
			if f.onlyLook(path.Dir(rel)) || f.onlyLook(rel) {
				var none T
				return none, syscall.EROFS
			}
		}
		return work(f)
	})
}

func (n *sharedFuse) ino(e sharedEntry, rel string) uint64 {
	if e.info == nil {
		return inodeFor(n.login, rel, true)
	}
	return sharedIno(n.login, e.scope, diskIno(e.info))
}

func (n *sharedFuse) newChild(ctx context.Context, rel string, e sharedEntry, p Person, out *fuse.EntryOut) *fs.Inode {
	ino := n.ino(e, rel)
	fillShared(&out.Attr, e.info, e.dir, e.write, p.UID, ino)
	mode := uint32(syscall.S_IFREG)
	if e.dir {
		mode = syscall.S_IFDIR
	}
	return n.NewInode(ctx, &sharedFuse{d: n.d, login: n.login}, fs.StableAttr{Mode: mode, Ino: ino})
}

func (n *sharedFuse) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	if h, ok := f.(*sharedHandle); ok {
		return h.attr(out, n.StableAttr().Ino)
	}
	rel := n.rel()
	e, p, errno := sharesDo(ctx, n, func(f *davFS) (sharedEntry, error) { return f.at(rel) })
	if errno == 0 {
		fillShared(&out.Attr, e.info, e.dir, e.write, p.UID, n.StableAttr().Ino)
	}
	return errno
}

func (n *sharedFuse) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	rel := n.child(name)
	e, p, errno := sharesDo(ctx, n, func(f *davFS) (sharedEntry, error) { return f.at(rel) })
	if errno != 0 {
		return nil, errno
	}
	return n.newChild(ctx, rel, e, p, out), 0
}

func (n *sharedFuse) Opendir(ctx context.Context) syscall.Errno {
	_, _, errno := n.person(ctx)
	return errno
}

func (n *sharedFuse) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	rel := n.rel()
	items, _, errno := sharesDo(ctx, n, func(f *davFS) ([]sharedEntry, error) { return f.in(rel) })
	if errno != 0 {
		return nil, errno
	}
	entries := make([]fuse.DirEntry, 0, len(items))
	for _, e := range items {
		mode := uint32(syscall.S_IFREG)
		if e.dir {
			mode = syscall.S_IFDIR
		}
		entries = append(entries, fuse.DirEntry{Name: e.name, Mode: mode, Ino: n.ino(e, path.Join(rel, e.name))})
	}
	return fs.NewListDirStream(entries), 0
}

func (n *sharedFuse) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	rel := n.rel()
	// (The kernel says where each write goes, for a file opened to append too.)
	flag := int(flags) & (syscall.O_ACCMODE | os.O_TRUNC)
	h, p, errno := sharesDo(ctx, n, func(f *davFS) (*openInShare, error) {
		e, err := f.at(rel)
		switch {
		case err != nil:
			return nil, err
		case e.dir:
			return nil, syscall.EISDIR
		case flag != os.O_RDONLY && !e.write:
			return nil, syscall.EROFS
		}
		return f.openAt(rel, flag)
	})
	if errno != 0 {
		return nil, 0, errno
	}
	// A client reads up to the size it is shown, and the file may have changed since the kernel last asked.
	_ = n.NotifyContent(-1, 0)
	return n.opened(h, p), fuse.FOPEN_DIRECT_IO, 0
}

// opened keeps a file that was opened for as long as the computer has it. Its bytes are never kept by the kernel
// (FOPEN_DIRECT_IO): each read comes here, and is refused once the person may no longer see the file.
func (n *sharedFuse) opened(h *openInShare, p Person) *sharedHandle {
	h.d = n.d
	n.d.inShares.add(h)
	return &sharedHandle{h: h, uid: p.UID}
}

func (n *sharedFuse) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	type made struct {
		h *openInShare
		e sharedEntry
	}
	rel := n.child(name)
	flag := int(flags)&(syscall.O_ACCMODE|os.O_TRUNC|os.O_EXCL) | os.O_CREATE
	m, p, errno := changeDo(ctx, n, []string{rel}, func(f *davFS) (made, error) {
		h, err := f.openAt(rel, flag)
		if err != nil {
			return made{}, err
		}
		info, err := h.file.Stat()
		if err != nil {
			h.close()
			return made{}, err
		}
		h.d = n.d
		h.index(HomePath(h.owner))
		return made{h, sharedEntry{name: name, write: true, info: info, scope: h.scope}}, nil
	})
	if errno != 0 {
		return nil, nil, 0, errno
	}
	return n.newChild(ctx, rel, m.e, p, out), n.opened(m.h, p), fuse.FOPEN_DIRECT_IO, 0
}

func (n *sharedFuse) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	rel := n.child(name)
	e, p, errno := changeDo(ctx, n, []string{rel}, func(f *davFS) (sharedEntry, error) {
		if err := f.Mkdir(context.Background(), rel, 0); err != nil {
			return sharedEntry{}, err
		}
		return f.at(rel)
	})
	if errno != 0 {
		return nil, errno
	}
	return n.newChild(ctx, rel, e, p, out), 0
}

func (n *sharedFuse) Unlink(ctx context.Context, name string) syscall.Errno {
	return n.remove(ctx, name, false)
}

func (n *sharedFuse) Rmdir(ctx context.Context, name string) syscall.Errno {
	return n.remove(ctx, name, true)
}

func (n *sharedFuse) remove(ctx context.Context, name string, dir bool) syscall.Errno {
	rel := n.child(name)
	_, _, errno := changeDo(ctx, n, []string{rel}, func(f *davFS) (nothing, error) { return nothing{}, f.removeOne(rel, dir) })
	return errno
}

func (n *sharedFuse) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	to, ok := newParent.(*sharedFuse)
	if !ok || to.login != n.login {
		return syscall.EXDEV
	}
	if flags&^unixRenameNoReplace != 0 {
		return syscall.EINVAL
	}
	from, dest := n.child(name), to.child(newName)
	_, _, errno := changeDo(ctx, n, []string{from, dest}, func(f *davFS) (nothing, error) {
		over := flags&unixRenameNoReplace == 0
		if !over {
			if _, err := f.at(dest); err == nil {
				return nothing{}, os.ErrExist
			}
			src, in := f.dav.find(path.Clean("/" + from))
			if dst, inDst := f.dav.find(path.Clean("/" + dest)); !saveStep(src, in, dst, inDst) {
				return nothing{}, f.moveTo(from, dest, false)
			}
		}
		return nothing{}, f.Rename(context.Background(), from, dest)
	})
	return errno
}

// Setattr changes a file's size and dates. Its mode and owner are what the share makes them: asking for others changes
// nothing.
func (n *sharedFuse) Setattr(ctx context.Context, fh fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	size, resize := in.GetSize()
	times := []unix.Timespec{{Nsec: unix.UTIME_OMIT}, {Nsec: unix.UTIME_OMIT}}
	dated := false
	for i, get := range []func() (time.Time, bool){in.GetATime, in.GetMTime} {
		if t, ok := get(); ok {
			spec, err := unix.TimeToTimespec(t)
			if err != nil {
				return syscall.EINVAL
			}
			times[i], dated = spec, true
		}
	}
	set := func(file *os.File, person, owner string) error {
		if resize {
			cut := func() error { return file.Truncate(int64(size)) }
			if owner != "" {
				cut = func() error { return n.d.shares.cut(n.d.currentConfig(), person, owner, file, int64(size)) }
			}
			if err := cut(); err != nil {
				return err
			}
		}
		if !dated {
			return nil
		}
		return onFile(file, func(fd int) error {
			return unix.UtimesNanoAt(unix.AT_FDCWD, fmt.Sprintf("/proc/self/fd/%d", fd), times, 0)
		})
	}
	if h, ok := fh.(*sharedHandle); ok {
		_, errno := within(func() (nothing, syscall.Errno) {
			if errno := h.h.may(true); errno != 0 {
				return nothing{}, errno
			}
			h.h.changed.Store(true)
			return nothing{}, fuseErrno(set(h.h.file, h.h.person, h.h.owner))
		})
		if errno != 0 {
			return errno
		}
		return h.attr(out, n.StableAttr().Ino)
	}
	rel := n.rel()
	_, _, errno := sharesDo(ctx, n, func(f *davFS) (nothing, error) {
		e, err := f.at(rel)
		switch {
		case err != nil:
			return nothing{}, err
		case !e.write:
			return nothing{}, syscall.EROFS
		case !resize && !dated || e.info == nil:
			return nothing{}, nil
		case resize && e.dir:
			return nothing{}, syscall.EISDIR
		}
		file, err := f.openItself(rel, resize)
		if err != nil {
			return nothing{}, err
		}
		defer file.Close()
		owner := ""
		at, _ := f.dav.find(path.Clean("/" + rel))
		if at != nil {
			owner = at.owner
		}
		err = set(file, f.person.ID, owner)
		if at != nil && !e.dir {
			volume := f.rootOf(at).volume
			if in, ok := n.d.index.placeOf(volume, file); ok {
				n.d.index.patch(volume, in)
			}
		}
		return nothing{}, err
	})
	if errno != 0 {
		return errno
	}
	return n.Getattr(ctx, nil, out)
}

// openItself opens a file or folder (for writing its size, or only to change what is kept with it): the one a look just
// found, never through a link.
func (f *davFS) openItself(rel string, write bool) (*os.File, error) {
	r, in, n, err := f.split(rel)
	if err != nil {
		return nil, err
	}
	flag := os.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK
	if write {
		flag |= os.O_WRONLY
	}
	if n.sole != "" {
		return r.openSole(in, flag)
	}
	return r.root.OpenFile(in, flag, 0)
}

// Statfs is the disk what is new here is on: the owner's Home's.
func (n *sharedFuse) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	rel := n.rel()
	st, _, errno := sharesDo(ctx, n, func(f *davFS) (syscall.Statfs_t, error) {
		var st syscall.Statfs_t
		at := ""
		if first, _ := f.dav.find(path.Clean("/" + rel)); first != nil && rel != "" {
			for _, c := range append([]*node{first}, first.items...) {
				if at == "" && c.ready() != nil && !c.gone && !c.made {
					at = f.rootOf(c).volume
				}
			}
		}
		if at == "" && f.person.Home {
			at = HomePath(f.person.ID)
		}
		if at == "" || syscall.Statfs(at, &st) != nil {
			st = syscall.Statfs_t{Bsize: 4096, Namelen: 255}
		}
		return st, nil
	})
	if errno == 0 {
		out.FromStatfsT(&st)
	}
	return errno
}

// What a computer keeps beside a file goes to the owner's file, as in a Home: Windows' attributes and streams (the
// Mac's metadata is in those). Every other extended attribute, the share's mark among them, is not there for it.

// attrDo opens an item to read or change those.
func attrDo[T any](ctx context.Context, n *sharedFuse, change bool, work func(fd int) (T, error)) (T, syscall.Errno) {
	rel := n.rel()
	value, _, errno := sharesDo(ctx, n, func(f *davFS) (value T, err error) {
		e, err := f.at(rel)
		switch {
		case err != nil:
			return value, err
		case change && !e.write:
			return value, syscall.EROFS
		case e.info == nil && change:
			return value, syscall.EOPNOTSUPP
		case e.info == nil:
			return value, syscall.ENODATA
		}
		file, err := f.openItself(rel, false)
		if err != nil {
			return value, err
		}
		defer file.Close()
		err = onFile(file, func(fd int) (err error) {
			value, err = work(fd)
			return err
		})
		return value, err
	})
	return value, errno
}

func (n *sharedFuse) Getxattr(ctx context.Context, name string, dest []byte) (uint32, syscall.Errno) {
	if !keptAttr(name) {
		_, _, errno := n.person(ctx)
		if errno == 0 {
			errno = syscall.ENODATA
		}
		return 0, errno
	}
	value, errno := attrDo(ctx, n, false, func(fd int) ([]byte, error) {
		value := make([]byte, attrValueMax)
		size, err := unix.Fgetxattr(fd, name, value)
		return value[:max(size, 0)], err
	})
	if errno != 0 {
		return 0, errno
	}
	if len(value) > len(dest) {
		return uint32(len(value)), syscall.ERANGE
	}
	return uint32(copy(dest, value)), 0
}

func (n *sharedFuse) Setxattr(ctx context.Context, name string, data []byte, flags uint32) syscall.Errno {
	data = append([]byte{}, data...) // (the request's own, which may end first)
	_, errno := attrDo(ctx, n, true, func(fd int) (nothing, error) {
		if !keptAttr(name) {
			return nothing{}, syscall.EOPNOTSUPP
		}
		return nothing{}, unix.Fsetxattr(fd, name, data, int(flags))
	})
	return errno
}

func (n *sharedFuse) Listxattr(ctx context.Context, dest []byte) (uint32, syscall.Errno) {
	names, errno := attrDo(ctx, n, false, func(fd int) ([]byte, error) {
		all := make([]byte, attrValueMax)
		size, err := unix.Flistxattr(fd, all)
		if err != nil {
			return nil, err
		}
		var shown []byte
		for _, name := range strings.Split(string(all[:size]), "\x00") {
			if keptAttr(name) {
				shown = append(append(shown, name...), 0)
			}
		}
		return shown, nil
	})
	switch {
	case errno == syscall.ENODATA:
		return 0, 0
	case errno != 0:
		return 0, errno
	case len(names) > len(dest):
		return uint32(len(names)), syscall.ERANGE
	}
	return uint32(copy(dest, names)), 0
}

func (n *sharedFuse) Removexattr(ctx context.Context, name string) syscall.Errno {
	_, errno := attrDo(ctx, n, true, func(fd int) (nothing, error) {
		if !keptAttr(name) {
			return nothing{}, syscall.ENODATA
		}
		return nothing{}, unix.Fremovexattr(fd, name)
	})
	return errno
}

// sharedHandle is an open file, for the server.
type sharedHandle struct {
	h   *openInShare
	uid int
}

var (
	_ fs.FileReader   = (*sharedHandle)(nil)
	_ fs.FileWriter   = (*sharedHandle)(nil)
	_ fs.FileFsyncer  = (*sharedHandle)(nil)
	_ fs.FileReleaser = (*sharedHandle)(nil)
)

func (h *sharedHandle) Read(ctx context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	size := len(dest)
	data, errno := within(func() ([]byte, syscall.Errno) {
		if errno := h.h.may(false); errno != 0 {
			return nil, errno
		}
		data := make([]byte, size) // (the request's own buffer is another's once it ended)
		n, err := h.h.file.ReadAt(data, off)
		if errors.Is(err, io.EOF) {
			err = nil
		}
		return data[:n], h.h.errno(err)
	})
	if errno != 0 {
		return nil, errno
	}
	return fuse.ReadResultData(data), 0
}

func (h *sharedHandle) Write(ctx context.Context, data []byte, off int64) (uint32, syscall.Errno) {
	data = append([]byte{}, data...)
	return within(func() (uint32, syscall.Errno) {
		if errno := h.h.may(true); errno != 0 {
			return 0, errno
		}
		h.h.changed.Store(true)
		n, err := h.h.file.WriteAt(data, off)
		return uint32(n), h.h.errno(err)
	})
}

// errno is a file's error; one closed meanwhile, since its person may no longer use it, is refused.
func (h *openInShare) errno(err error) syscall.Errno {
	if errors.Is(err, os.ErrClosed) {
		return syscall.EACCES
	}
	return fuseErrno(err)
}

func (h *sharedHandle) Fsync(ctx context.Context, flags uint32) syscall.Errno {
	_, errno := within(func() (nothing, syscall.Errno) { return nothing{}, h.h.errno(h.h.file.Sync()) })
	return errno
}

func (h *sharedHandle) Release(ctx context.Context) syscall.Errno {
	h.h.d.inShares.drop(h.h)
	home := HomePath(h.h.owner)
	go func() { // (it may wait for a disk)
		h.h.index(home)
		h.h.close()
	}()
	return 0
}

func (h *sharedHandle) attr(out *fuse.AttrOut, ino uint64) syscall.Errno {
	type now struct {
		info  os.FileInfo
		write bool
	}
	a, errno := within(func() (now, syscall.Errno) {
		if errno := h.h.may(false); errno != 0 {
			return now{}, errno
		}
		info, err := h.h.file.Stat()
		return now{info, h.h.may(true) == 0}, h.h.errno(err)
	})
	if errno == 0 {
		fillShared(&out.Attr, a.info, false, a.write, h.uid, ino)
	}
	return errno
}
