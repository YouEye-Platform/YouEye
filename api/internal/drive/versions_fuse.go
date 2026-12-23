package drive

import (
	"context"
	"errors"
	"io"
	"os"
	"path"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// Previous Versions over SMB. A login's view (views.go) is made of folders of several volumes, each with its own
// snapshots, and Samba's shadow_copy2 takes one folder of snapshots for a share, each of which must look like the share
// did. So Drive serves that as a filesystem of its own, to be read only: OlderMount/<login>/<snapshot>/<the view as it
// was>, with Home, Library and each folder at the name it has in the view now. It is looked up in the snapshots Spine
// mounted (versions.go) at every request and keeps nothing of them open but a file someone reads. A person's uid alone
// (or root) gets in, and a snapshot holds only the folders its person sees now.

// OlderMount is where Drive mounts it for Samba.
const OlderMount = "/drive/older"

func (d *Drive) mountOlder(at string) (*fuseMount, error) {
	return mountFuse(at, "youeye-older", &olderRoot{d: d})
}

// keepsVersions is whether any folder a computer of the person's sees keeps older versions.
func (c *Config) keepsVersions(p Person) bool {
	if p.Home && p.Versions != "" {
		return true
	}
	for _, s := range c.SharedFor(p.ID) {
		if s.Versions != "" && !c.hasFolders(s.Group) {
			return true
		}
	}
	for _, l := range c.LibraryFor(p) {
		if s, ok := c.shared(l.Space); ok && s.Versions != "" {
			return true
		}
	}
	return false
}

// olderViews are people's folders as their computers see them, for olderFor. (Its roots are closed: only where each is
// on its volume, and where the volume's snapshots are, is used.)
type olderViews struct {
	mu     sync.Mutex
	config *Config
	at     time.Time
	people map[string]*davFS
}

// olderFresh is how long they are kept: a Library folder nothing uses comes and goes with its files.
const olderFresh = 10 * time.Second

func (d *Drive) olderFor(c *Config, p Person) *davFS {
	v := &d.older
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.config != c || time.Since(v.at) > olderFresh {
		v.config, v.at, v.people = c, time.Now(), map[string]*davFS{}
	}
	f, ok := v.people[p.ID]
	if !ok {
		f = openDavFS(c, p)
		f.Close()
		v.people[p.ID] = f
	}
	return f
}

// olderIn finds a path of a view as it was in a snapshot: its folder there (to be closed) and the path in that, or a
// folder of Drive's own.
func (f *davFS) olderIn(snapshot, rel string) (r davRoot, in string, n *node, err error) {
	n, in = f.dav.find(path.Clean("/" + rel))
	if n == nil || n.hidden {
		return davRoot{}, "", nil, os.ErrNotExist
	}
	if n.made {
		return davRoot{}, "", n, nil
	}
	root, ok := f.roots[n.key]
	if !ok {
		return davRoot{}, "", nil, os.ErrNotExist
	}
	if in == "" {
		in = "."
	}
	if first, _, _ := strings.Cut(in, "/"); hiddenTop(first) {
		return davRoot{}, "", nil, os.ErrNotExist
	}
	if r, err = root.openVersion(snapshot); err != nil {
		return davRoot{}, "", nil, os.ErrNotExist
	}
	return r, in, n, nil
}

// olderSnapshots are the snapshots of every folder in a view.
func (f *davFS) olderSnapshots() []string {
	seen := map[string]bool{}
	var names []string
	done := map[string]bool{}
	for _, r := range f.roots {
		if r.whole || done[r.versions] {
			continue
		}
		done[r.versions] = true
		found, _ := r.snapshots()
		for _, name := range found {
			if !seen[name] {
				seen[name] = true
				names = append(names, name)
			}
		}
	}
	return names
}

// olderEntry is a file or folder as it was (info nil for a folder of Drive's own).
type olderEntry struct {
	name  string
	dir   bool
	info  os.FileInfo
	scope string
}

func (f *davFS) olderAt(snapshot, rel string) (olderEntry, error) {
	r, in, n, err := f.olderIn(snapshot, rel)
	if err != nil {
		return olderEntry{}, err
	}
	if n.made {
		// (A folder of Drive's own was there when anything in it was: a snapshot is of one volume or several.)
		for _, c := range n.items {
			if !c.hidden {
				if _, err := f.olderAt(snapshot, path.Join(rel, c.name)); err == nil {
					return olderEntry{name: path.Base(rel), dir: true}, nil
				}
			}
		}
		return olderEntry{}, os.ErrNotExist
	}
	defer r.root.Close()
	info, err := r.root.Lstat(in)
	if err != nil {
		return olderEntry{}, err
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return olderEntry{}, os.ErrNotExist
	}
	return olderEntry{name: path.Base(rel), dir: info.IsDir(), info: info, scope: snapshot + "/" + n.key}, nil
}

func (f *davFS) olderList(snapshot, rel string) ([]olderEntry, error) {
	r, in, n, err := f.olderIn(snapshot, rel)
	if err != nil {
		return nil, err
	}
	var out []olderEntry
	if n.made {
		for _, c := range n.items {
			if c.hidden {
				continue
			}
			if e, err := f.olderAt(snapshot, path.Join(rel, c.name)); err == nil {
				out = append(out, e)
			}
		}
		return out, nil
	}
	defer r.root.Close()
	dir, err := r.root.Open(in)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	infos, err := dir.Readdir(-1)
	if err != nil && len(infos) == 0 && !errors.Is(err, io.EOF) {
		return nil, err
	}
	for _, info := range infos {
		if in == "." && hiddenTop(info.Name()) || !info.IsDir() && !info.Mode().IsRegular() {
			continue
		}
		out = append(out, olderEntry{name: info.Name(), dir: info.IsDir(), info: info, scope: snapshot + "/" + n.key})
	}
	return out, nil
}

// olderOpen opens a file or folder as it was, never through a link.
func (f *davFS) olderOpen(snapshot, rel string) (*os.File, error) {
	r, in, n, err := f.olderIn(snapshot, rel)
	if err != nil {
		return nil, err
	}
	if n.made {
		return nil, syscall.EISDIR
	}
	defer r.root.Close()
	return r.root.OpenFile(in, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
}

// olderRoot is the mount's top: a folder for each device login.
type olderRoot struct {
	fs.Inode
	d *Drive
}

var (
	_ fs.NodeLookuper  = (*olderRoot)(nil)
	_ fs.NodeReaddirer = (*olderRoot)(nil)
	_ fs.NodeGetattrer = (*olderRoot)(nil)
)

func (r *olderRoot) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	out.Mode = syscall.S_IFDIR | 0o755
	out.Nlink, out.Ino = 2, 1
	return 0
}

func (r *olderRoot) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	_, p, ok := r.d.smbLogin(name)
	if !ok {
		return nil, syscall.ENOENT
	}
	ino := inodeFor(name, "", true)
	fillShared(&out.Attr, nil, true, false, p.UID, ino)
	return r.NewInode(ctx, &olderFuse{d: r.d, login: name}, fs.StableAttr{Mode: syscall.S_IFDIR, Ino: ino}), 0
}

// Readdir lists nobody's login: Samba asks for each by name.
func (r *olderRoot) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	return fs.NewListDirStream(nil), 0
}

// olderFuse is a login's folder (its snapshots), or something in one of them. Nothing in it can be changed.
type olderFuse struct {
	fs.Inode
	d     *Drive
	login string
}

var (
	_ fs.NodeLookuper      = (*olderFuse)(nil)
	_ fs.NodeReaddirer     = (*olderFuse)(nil)
	_ fs.NodeOpendirer     = (*olderFuse)(nil)
	_ fs.NodeGetattrer     = (*olderFuse)(nil)
	_ fs.NodeSetattrer     = (*olderFuse)(nil)
	_ fs.NodeOpener        = (*olderFuse)(nil)
	_ fs.NodeStatfser      = (*olderFuse)(nil)
	_ fs.NodeGetxattrer    = (*olderFuse)(nil)
	_ fs.NodeListxattrer   = (*olderFuse)(nil)
	_ fs.NodeCreater       = (*olderFuse)(nil)
	_ fs.NodeMkdirer       = (*olderFuse)(nil)
	_ fs.NodeMknoder       = (*olderFuse)(nil)
	_ fs.NodeUnlinker      = (*olderFuse)(nil)
	_ fs.NodeRmdirer       = (*olderFuse)(nil)
	_ fs.NodeRenamer       = (*olderFuse)(nil)
	_ fs.NodeLinker        = (*olderFuse)(nil)
	_ fs.NodeSymlinker     = (*olderFuse)(nil)
	_ fs.NodeSetxattrer    = (*olderFuse)(nil)
	_ fs.NodeRemovexattrer = (*olderFuse)(nil)
)

// Every change is refused by name: what a filesystem leaves out the library may answer as done.

func (n *olderFuse) Create(ctx context.Context, name string, flags, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	return nil, nil, 0, syscall.EROFS
}

func (n *olderFuse) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return nil, syscall.EROFS
}

func (n *olderFuse) Mknod(ctx context.Context, name string, mode, dev uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return nil, syscall.EROFS
}

func (n *olderFuse) Unlink(ctx context.Context, name string) syscall.Errno { return syscall.EROFS }

func (n *olderFuse) Rmdir(ctx context.Context, name string) syscall.Errno { return syscall.EROFS }

func (n *olderFuse) Rename(ctx context.Context, name string, to fs.InodeEmbedder, as string, flags uint32) syscall.Errno {
	return syscall.EROFS
}

func (n *olderFuse) Link(ctx context.Context, target fs.InodeEmbedder, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return nil, syscall.EROFS
}

func (n *olderFuse) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return nil, syscall.EROFS
}

func (n *olderFuse) Setxattr(ctx context.Context, attr string, data []byte, flags uint32) syscall.Errno {
	return syscall.EROFS
}

func (n *olderFuse) Removexattr(ctx context.Context, attr string) syscall.Errno { return syscall.EROFS }

// split is the node's snapshot ("" for the login's folder) and the path in it.
func (n *olderFuse) split(child string) (snapshot, rel string) {
	_, rest, _ := strings.Cut(path.Join(n.Path(nil), child), "/")
	snapshot, rel, _ = strings.Cut(rest, "/")
	return snapshot, rel
}

// olderDo does work on what the person sees now.
func olderDo[T any](ctx context.Context, n *olderFuse, work func(f *davFS) (T, error)) (T, Person, syscall.Errno) {
	var none T
	c, p, ok := n.d.smbLogin(n.login)
	if !ok {
		return none, p, syscall.ENOENT
	}
	if !callerMay(ctx, p.UID) {
		return none, p, syscall.EACCES
	}
	value, errno := within(func() (T, syscall.Errno) {
		value, err := work(n.d.olderFor(c, p))
		return value, fuseErrno(err)
	})
	return value, p, errno
}

// look is what is at a path: a snapshot itself is a folder of Drive's own.
func (n *olderFuse) look(f *davFS, snapshot, rel string) (olderEntry, error) {
	if snapshot == "" {
		return olderEntry{dir: true}, nil
	}
	if rel != "" {
		return f.olderAt(snapshot, rel)
	}
	for _, name := range f.olderSnapshots() {
		if name == snapshot {
			return olderEntry{name: name, dir: true}, nil
		}
	}
	return olderEntry{}, os.ErrNotExist
}

func (n *olderFuse) ino(e olderEntry, snapshot, rel string) uint64 {
	if e.info == nil {
		return inodeFor(n.login, path.Join(snapshot, rel), true)
	}
	return sharedIno(n.login, e.scope, diskIno(e.info))
}

func (n *olderFuse) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	snapshot, rel := n.split("")
	e, p, errno := olderDo(ctx, n, func(f *davFS) (olderEntry, error) { return n.look(f, snapshot, rel) })
	if errno == 0 {
		fillShared(&out.Attr, e.info, e.dir, false, p.UID, n.StableAttr().Ino)
	}
	return errno
}

func (n *olderFuse) Setattr(ctx context.Context, f fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	return syscall.EROFS
}

func (n *olderFuse) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	snapshot, rel := n.split(name)
	e, p, errno := olderDo(ctx, n, func(f *davFS) (olderEntry, error) { return n.look(f, snapshot, rel) })
	if errno != 0 {
		return nil, errno
	}
	ino := n.ino(e, snapshot, rel)
	fillShared(&out.Attr, e.info, e.dir, false, p.UID, ino)
	mode := uint32(syscall.S_IFREG)
	if e.dir {
		mode = syscall.S_IFDIR
	}
	return n.NewInode(ctx, &olderFuse{d: n.d, login: n.login}, fs.StableAttr{Mode: mode, Ino: ino}), 0
}

func (n *olderFuse) Opendir(ctx context.Context) syscall.Errno {
	_, _, errno := olderDo(ctx, n, func(f *davFS) (nothing, error) { return nothing{}, nil })
	return errno
}

func (n *olderFuse) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	snapshot, rel := n.split("")
	items, _, errno := olderDo(ctx, n, func(f *davFS) ([]olderEntry, error) {
		if snapshot != "" {
			return f.olderList(snapshot, rel)
		}
		var out []olderEntry
		for _, name := range f.olderSnapshots() {
			out = append(out, olderEntry{name: name, dir: true})
		}
		return out, nil
	})
	if errno != 0 {
		return nil, errno
	}
	entries := make([]fuse.DirEntry, 0, len(items))
	for _, e := range items {
		mode := uint32(syscall.S_IFREG)
		if e.dir {
			mode = syscall.S_IFDIR
		}
		in, at := n.split(e.name)
		entries = append(entries, fuse.DirEntry{Name: e.name, Mode: mode, Ino: n.ino(e, in, at)})
	}
	return fs.NewListDirStream(entries), 0
}

func (n *olderFuse) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	if flags&syscall.O_ACCMODE != syscall.O_RDONLY || flags&syscall.O_TRUNC != 0 {
		return nil, 0, syscall.EROFS
	}
	snapshot, rel := n.split("")
	file, _, errno := olderDo(ctx, n, func(f *davFS) (*os.File, error) {
		file, err := f.olderOpen(snapshot, rel)
		if err != nil {
			return nil, err
		}
		if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
			file.Close()
			return nil, os.ErrNotExist
		}
		return file, nil
	})
	if errno != 0 {
		return nil, 0, errno
	}
	return &olderHandle{file: file}, 0, 0
}

// Statfs is an empty disk: nothing can be put here.
func (n *olderFuse) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	out.FromStatfsT(&syscall.Statfs_t{Bsize: 4096, Namelen: 255})
	return 0
}

// attr reads what a computer kept beside the file then (with_me_fuse.go).
func (n *olderFuse) attr(ctx context.Context, read func(fd int, into []byte) (int, error)) ([]byte, syscall.Errno) {
	snapshot, rel := n.split("")
	value, _, errno := olderDo(ctx, n, func(f *davFS) ([]byte, error) {
		e, err := n.look(f, snapshot, rel)
		if err != nil {
			return nil, err
		}
		if e.info == nil {
			return nil, syscall.ENODATA
		}
		file, err := f.olderOpen(snapshot, rel)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		value := make([]byte, attrValueMax)
		err = onFile(file, func(fd int) error {
			size, err := read(fd, value)
			value = value[:max(size, 0)]
			return err
		})
		return value, err
	})
	return value, errno
}

func (n *olderFuse) Getxattr(ctx context.Context, name string, dest []byte) (uint32, syscall.Errno) {
	if !keptAttr(name) {
		return 0, syscall.ENODATA
	}
	value, errno := n.attr(ctx, func(fd int, into []byte) (int, error) { return unix.Fgetxattr(fd, name, into) })
	if errno != 0 {
		return 0, errno
	}
	if len(value) > len(dest) {
		return uint32(len(value)), syscall.ERANGE
	}
	return uint32(copy(dest, value)), 0
}

func (n *olderFuse) Listxattr(ctx context.Context, dest []byte) (uint32, syscall.Errno) {
	all, errno := n.attr(ctx, unix.Flistxattr)
	if errno == syscall.ENODATA {
		return 0, 0
	}
	if errno != 0 {
		return 0, errno
	}
	var names []byte
	for _, name := range strings.Split(string(all), "\x00") {
		if keptAttr(name) {
			names = append(append(names, name...), 0)
		}
	}
	if len(names) > len(dest) {
		return uint32(len(names)), syscall.ERANGE
	}
	return uint32(copy(dest, names)), 0
}

// olderHandle is an open file.
type olderHandle struct {
	file *os.File
}

var (
	_ fs.FileReader   = (*olderHandle)(nil)
	_ fs.FileReleaser = (*olderHandle)(nil)
)

func (h *olderHandle) Read(ctx context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	size := len(dest)
	data, errno := within(func() ([]byte, syscall.Errno) {
		data := make([]byte, size) // (the request's own buffer is another's once it ended)
		n, err := h.file.ReadAt(data, off)
		if errors.Is(err, io.EOF) {
			err = nil
		}
		return data[:n], fuseErrno(err)
	})
	if errno != 0 {
		return nil, errno
	}
	return fuse.ReadResultData(data), 0
}

func (h *olderHandle) Release(ctx context.Context) syscall.Errno {
	go h.file.Close() // (a close may wait for a disk)
	return 0
}
