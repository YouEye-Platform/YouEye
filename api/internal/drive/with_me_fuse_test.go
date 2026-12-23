package drive

import (
	"context"
	"errors"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// tree is a mounted folder of Drive's own, used as one uid: through the kernel where there is /dev/fuse (mountedTree),
// else by the server's own calls (calledTree).
type tree interface {
	as(uid int) tree
	stat(name string) (fuse.Attr, syscall.Errno)
	list(name string) ([]string, syscall.Errno)
	open(name string, flag int) (treeFile, syscall.Errno)
	mkdir(name string) syscall.Errno
	remove(name string, dir bool) syscall.Errno
	rename(from, to string, flags uint32) syscall.Errno
	truncate(name string, size int64) syscall.Errno
	chtime(name string, at time.Time) syscall.Errno
	setAttr(name, attr, value string) syscall.Errno
	attr(name, attr string) (string, syscall.Errno)
	attrs(name string) ([]string, syscall.Errno)
	removeAttr(name, attr string) syscall.Errno
	link(from, to string, symbolic bool) syscall.Errno
}

type treeFile interface {
	read() (string, syscall.Errno)
	write(content string) syscall.Errno
	close()
}

// calledTree calls the server as the kernel would.
type calledTree struct {
	raw  fuse.RawFileSystem
	root *fs.Inode
	uid  int
}

func (c calledTree) as(uid int) tree { c.uid = uid; return c }

func (c calledTree) header(id uint64) fuse.InHeader {
	return fuse.InHeader{NodeId: id, Caller: fuse.Caller{Owner: fuse.Owner{Uid: uint32(c.uid), Gid: uint32(c.uid)}}}
}

// find looks up a path, one name at a time.
func (c calledTree) find(name string) (uint64, fuse.Attr, syscall.Errno) {
	id, attr := uint64(1), fuse.Attr{Mode: syscall.S_IFDIR}
	for _, part := range strings.Split(strings.Trim(name, "/"), "/") {
		if part == "" {
			continue
		}
		var out fuse.EntryOut
		h := c.header(id)
		if st := c.raw.Lookup(nil, &h, part, &out); st != 0 {
			return 0, attr, syscall.Errno(st)
		} else if out.NodeId == 0 {
			return 0, attr, syscall.ENOENT // (an answer the kernel may keep)
		}
		id, attr = out.NodeId, out.Attr
	}
	return id, attr, 0
}

func (c calledTree) dir(name string) (uint64, string, syscall.Errno) {
	id, _, errno := c.find(path.Dir(name))
	return id, path.Base(name), errno
}

func (c calledTree) stat(name string) (fuse.Attr, syscall.Errno) {
	id, looked, errno := c.find(name)
	if errno != 0 {
		return looked, errno
	}
	var out fuse.AttrOut
	if st := c.raw.GetAttr(nil, &fuse.GetAttrIn{InHeader: c.header(id)}, &out); st != 0 {
		return out.Attr, syscall.Errno(st)
	}
	if out.Ino != looked.Ino || out.Mode != looked.Mode {
		panic("a lookup and a stat of " + name + " differ")
	}
	return out.Attr, 0
}

func (c calledTree) list(name string) ([]string, syscall.Errno) {
	if _, _, errno := c.find(name); errno != 0 {
		return nil, errno
	}
	n := c.root
	for _, part := range strings.Split(strings.Trim(name, "/"), "/") {
		if part != "" {
			n = n.GetChild(part)
		}
	}
	ctx := fuse.NewContext(context.Background(), &fuse.Caller{Owner: fuse.Owner{Uid: uint32(c.uid)}})
	stream, errno := n.Operations().(fs.NodeReaddirer).Readdir(ctx)
	if errno != 0 {
		return nil, errno
	}
	var names []string
	for stream.HasNext() {
		e, _ := stream.Next()
		if e.Ino < 2 {
			panic("an inode number of " + e.Name)
		}
		names = append(names, e.Name)
	}
	slices.Sort(names)
	return names, 0
}

type calledFile struct {
	c      calledTree
	id, fh uint64
}

func (c calledTree) open(name string, flag int) (treeFile, syscall.Errno) {
	id, _, errno := c.find(name)
	if errno == syscall.ENOENT && flag&os.O_CREATE != 0 {
		dir, base, errno := c.dir(name)
		if errno != 0 {
			return nil, errno
		}
		var out fuse.CreateOut
		st := c.raw.Create(nil, &fuse.CreateIn{InHeader: c.header(dir), Flags: uint32(flag), Mode: 0o666}, base, &out)
		return calledFile{c, out.NodeId, out.Fh}, syscall.Errno(st)
	} else if errno != 0 {
		return nil, errno
	} else if flag&os.O_EXCL != 0 {
		return nil, syscall.EEXIST
	}
	var out fuse.OpenOut
	st := c.raw.Open(nil, &fuse.OpenIn{InHeader: c.header(id), Flags: uint32(flag)}, &out)
	return calledFile{c, id, out.Fh}, syscall.Errno(st)
}

func (f calledFile) read() (string, syscall.Errno) {
	buf := make([]byte, 1<<16)
	res, st := f.c.raw.Read(nil, &fuse.ReadIn{InHeader: f.c.header(f.id), Fh: f.fh, Size: uint32(len(buf))}, buf)
	if st != 0 {
		return "", syscall.Errno(st)
	}
	raw, _ := res.Bytes(buf)
	return string(raw), 0
}

func (f calledFile) write(content string) syscall.Errno {
	_, st := f.c.raw.Write(nil, &fuse.WriteIn{InHeader: f.c.header(f.id), Fh: f.fh, Size: uint32(len(content))}, []byte(content))
	return syscall.Errno(st)
}

func (f calledFile) close() {
	f.c.raw.Release(nil, &fuse.ReleaseIn{InHeader: f.c.header(f.id), Fh: f.fh})
}

func (c calledTree) mkdir(name string) syscall.Errno {
	dir, base, errno := c.dir(name)
	if errno != 0 {
		return errno
	}
	return syscall.Errno(c.raw.Mkdir(nil, &fuse.MkdirIn{InHeader: c.header(dir)}, base, &fuse.EntryOut{}))
}

func (c calledTree) remove(name string, dir bool) syscall.Errno {
	if _, _, errno := c.find(name); errno != 0 {
		return errno
	}
	id, base, _ := c.dir(name)
	h := c.header(id)
	if dir {
		return syscall.Errno(c.raw.Rmdir(nil, &h, base))
	}
	return syscall.Errno(c.raw.Unlink(nil, &h, base))
}

func (c calledTree) rename(from, to string, flags uint32) syscall.Errno {
	if _, _, errno := c.find(from); errno != 0 {
		return errno
	}
	_, _, _ = c.find(to)
	src, base, _ := c.dir(from)
	dst, as, errno := c.dir(to)
	if errno != 0 {
		return errno
	}
	return syscall.Errno(c.raw.Rename(nil, &fuse.RenameIn{InHeader: c.header(src), Newdir: dst, Flags: flags}, base, as))
}

func (c calledTree) set(name string, in fuse.SetAttrInCommon) syscall.Errno {
	id, _, errno := c.find(name)
	if errno != 0 {
		return errno
	}
	in.InHeader = c.header(id)
	return syscall.Errno(c.raw.SetAttr(nil, &fuse.SetAttrIn{SetAttrInCommon: in}, &fuse.AttrOut{}))
}

func (c calledTree) truncate(name string, size int64) syscall.Errno {
	return c.set(name, fuse.SetAttrInCommon{Valid: fuse.FATTR_SIZE, Size: uint64(size)})
}

func (c calledTree) chtime(name string, at time.Time) syscall.Errno {
	return c.set(name, fuse.SetAttrInCommon{Valid: fuse.FATTR_MTIME, Mtime: uint64(at.Unix())})
}

func (c calledTree) setAttr(name, attr, value string) syscall.Errno {
	id, _, errno := c.find(name)
	if errno != 0 {
		return errno
	}
	return syscall.Errno(c.raw.SetXAttr(nil, &fuse.SetXAttrIn{InHeader: c.header(id), Size: uint32(len(value))}, attr, []byte(value)))
}

func (c calledTree) attr(name, attr string) (string, syscall.Errno) {
	id, _, errno := c.find(name)
	if errno != 0 {
		return "", errno
	}
	h, value := c.header(id), make([]byte, 1<<16)
	n, st := c.raw.GetXAttr(nil, &h, attr, value)
	if st != 0 {
		return "", syscall.Errno(st)
	}
	return string(value[:n]), 0
}

func (c calledTree) attrs(name string) ([]string, syscall.Errno) {
	id, _, errno := c.find(name)
	if errno != 0 {
		return nil, errno
	}
	h, all := c.header(id), make([]byte, 1<<16)
	n, st := c.raw.ListXAttr(nil, &h, all)
	return strings.FieldsFunc(string(all[:n]), func(r rune) bool { return r == 0 }), syscall.Errno(st)
}

func (c calledTree) removeAttr(name, attr string) syscall.Errno {
	id, _, errno := c.find(name)
	if errno != 0 {
		return errno
	}
	h := c.header(id)
	return syscall.Errno(c.raw.RemoveXAttr(nil, &h, attr))
}

func (c calledTree) link(from, to string, symbolic bool) syscall.Errno {
	id, _, errno := c.find(from)
	if errno != 0 {
		return errno
	}
	dir, base, _ := c.dir(to)
	h := c.header(dir)
	if symbolic {
		return syscall.Errno(c.raw.Symlink(nil, &h, from, base, &fuse.EntryOut{}))
	}
	return syscall.Errno(c.raw.Link(nil, &fuse.LinkIn{InHeader: h, Oldnodeid: id}, base, &fuse.EntryOut{}))
}

// mountedTree is the tree at a folder, through the kernel.
type mountedTree struct {
	at  string
	uid int
}

func (m mountedTree) as(uid int) tree { m.uid = uid; return m }

// do runs a call as the uid.
func (m mountedTree) do(call func() error) syscall.Errno {
	result := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		_ = syscall.Setfsuid(m.uid)
		defer syscall.Setfsuid(0)
		result <- call()
	}()
	err := <-result
	var errno syscall.Errno
	if err != nil && !errors.As(err, &errno) {
		return syscall.EIO
	}
	return errno
}

func (m mountedTree) path(name string) string { return filepath.Join(m.at, name) }

func (m mountedTree) stat(name string) (out fuse.Attr, errno syscall.Errno) {
	return out, m.do(func() error {
		var st syscall.Stat_t
		if err := syscall.Lstat(m.path(name), &st); err != nil {
			return err
		}
		out.FromStat(&st)
		return nil
	})
}

func (m mountedTree) list(name string) (names []string, errno syscall.Errno) {
	return names, m.do(func() error {
		entries, err := os.ReadDir(m.path(name))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		return err
	})
}

type mountedFile struct {
	m    mountedTree
	file *os.File
}

func (m mountedTree) open(name string, flag int) (treeFile, syscall.Errno) {
	f := &mountedFile{m: m}
	return f, m.do(func() (err error) {
		f.file, err = os.OpenFile(m.path(name), flag, 0o666)
		return err
	})
}

func (f *mountedFile) read() (content string, errno syscall.Errno) {
	return content, f.m.do(func() error {
		buf := make([]byte, 1<<16)
		n, err := f.file.ReadAt(buf, 0)
		content = string(buf[:n])
		if n > 0 || err != nil && err.Error() == "EOF" {
			return nil
		}
		return err
	})
}

func (f *mountedFile) write(content string) syscall.Errno {
	return f.m.do(func() error { _, err := f.file.WriteAt([]byte(content), 0); return err })
}

func (f *mountedFile) close() { f.file.Close() }

func (m mountedTree) mkdir(name string) syscall.Errno {
	return m.do(func() error { return syscall.Mkdir(m.path(name), 0o777) })
}

func (m mountedTree) remove(name string, dir bool) syscall.Errno {
	return m.do(func() error {
		if dir {
			return syscall.Rmdir(m.path(name))
		}
		return syscall.Unlink(m.path(name))
	})
}

func (m mountedTree) rename(from, to string, flags uint32) syscall.Errno {
	return m.do(func() error {
		return unix.Renameat2(unix.AT_FDCWD, m.path(from), unix.AT_FDCWD, m.path(to), uint(flags))
	})
}

func (m mountedTree) truncate(name string, size int64) syscall.Errno {
	return m.do(func() error { return syscall.Truncate(m.path(name), size) })
}

func (m mountedTree) chtime(name string, at time.Time) syscall.Errno {
	return m.do(func() error { return os.Chtimes(m.path(name), time.Time{}, at) })
}

func (m mountedTree) setAttr(name, attr, value string) syscall.Errno {
	return m.do(func() error { return unix.Setxattr(m.path(name), attr, []byte(value), 0) })
}

func (m mountedTree) attr(name, attr string) (value string, errno syscall.Errno) {
	return value, m.do(func() error {
		buf := make([]byte, 1<<16)
		n, err := unix.Getxattr(m.path(name), attr, buf)
		value = string(buf[:max(n, 0)])
		return err
	})
}

func (m mountedTree) attrs(name string) (names []string, errno syscall.Errno) {
	return names, m.do(func() error {
		buf := make([]byte, 1<<16)
		n, err := unix.Listxattr(m.path(name), buf)
		names = strings.FieldsFunc(string(buf[:max(n, 0)]), func(r rune) bool { return r == 0 })
		return err
	})
}

func (m mountedTree) removeAttr(name, attr string) syscall.Errno {
	return m.do(func() error { return unix.Removexattr(m.path(name), attr) })
}

func (m mountedTree) link(from, to string, symbolic bool) syscall.Errno {
	return m.do(func() error {
		if symbolic {
			return syscall.Symlink(m.path(from), m.path(to))
		}
		return syscall.Link(m.path(from), m.path(to))
	})
}

// onTrees runs a test on Shared with me as the server is called, and mounted where it can be.
func onTrees(t *testing.T, run func(t *testing.T, mounted bool, tree func(d *Drive) tree)) {
	onTreesOf(t, func(d *Drive) fs.InodeEmbedder { return &withMeRoot{d: d} }, (*Drive).mountWithMe, run)
}

func onTreesOf(t *testing.T, top func(d *Drive) fs.InodeEmbedder, mount func(d *Drive, at string) (*fuseMount, error),
	run func(t *testing.T, mounted bool, tree func(d *Drive) tree)) {
	t.Run("called", func(t *testing.T) {
		run(t, false, func(d *Drive) tree {
			root := top(d)
			raw := fs.NewNodeFS(root, fuseOptions("test"))
			return calledTree{raw: raw, root: root.EmbeddedInode(), uid: 20002}
		})
	})
	t.Run("mounted", func(t *testing.T) {
		if _, err := os.Stat("/dev/fuse"); err != nil || os.Geteuid() != 0 {
			t.Skip("no /dev/fuse here (or not root)")
		}
		run(t, true, func(d *Drive) tree {
			// (Not in the test's own folder, which only root may enter.)
			at, err := os.MkdirTemp("", "with-me")
			if err != nil {
				t.Fatal(err)
			}
			m, err := mount(d, at)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { m.stop(); _ = os.Remove(at) })
			return mountedTree{at: at, uid: 20002}
		})
	})
}

// sharedTree is a folder of Anna's shared to edit, one to look at, a file of each, and Bob's login.
func sharedTree(t *testing.T) (d *Drive, c *Config, sub *string, anna *browser, home, login string) {
	t.Helper()
	d, c, sub = webDrive(t)
	anna = signIn(t, d, sub, annaID)
	home = HomePath(annaID)
	for name, content := range map[string]string{"Trip/plan.txt": "the plan", "Trip/Photos/a.jpg": "a", "Old/a.txt": "old",
		"Papers/Budget.docx": "budget", "Papers/Read.txt": "read", "Papers/Secret.txt": "secret"} {
		put(t, home+"/"+name, content)
	}
	if err := errors.Join(os.Symlink("/etc/passwd", home+"/Trip/link"), os.Symlink(".", home+"/Trip/loop"), unix.Mkfifo(home+"/Trip/pipe", 0o600),
		filepath.WalkDir(home, func(p string, _ os.DirEntry, err error) error { return errors.Join(err, os.Lchown(p, 20001, 20001)) }),
		os.Chmod(home+"/Papers/Budget.docx", 0o640), os.Chmod(home+"/Trip/plan.txt", 0o604)); err != nil {
		t.Fatal(err)
	}
	share(t, anna, "/home/Trip", "edit", nil)
	share(t, anna, "/home/Old", "view", nil)
	share(t, anna, "/home/Papers/Budget.docx", "none", map[string]string{bobID: "edit"})
	share(t, anna, "/home/Papers/Read.txt", "none", map[string]string{bobID: "view"})
	dev, _, err := d.store.Add(c.People[1], "Laptop")
	if err != nil {
		t.Fatal(err)
	}
	return d, c, sub, anna, home, "/" + smbUser(dev.Login)
}

func mustDo(t *testing.T, what string, got syscall.Errno, want ...syscall.Errno) {
	t.Helper()
	if len(want) == 0 && got != 0 || len(want) > 0 && !slices.Contains(want, got) {
		t.Fatalf("%s: %v (%d), want %v", what, got, int(got), want)
	}
}

func save(t *testing.T, tr tree, name, content string) {
	t.Helper()
	f, errno := tr.open(name, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	mustDo(t, "open "+name, errno)
	mustDo(t, "write "+name, f.write(content))
	f.close()
}

func contentOf(t *testing.T, tr tree, name string) string {
	t.Helper()
	f, errno := tr.open(name, os.O_RDONLY)
	mustDo(t, "open "+name, errno)
	defer f.close()
	content, errno := f.read()
	mustDo(t, "read "+name, errno)
	return content
}

func TestWithMeTree(t *testing.T) {
	onTrees(t, func(t *testing.T, mounted bool, treeOf func(d *Drive) tree) {
		d, _, _, _, home, login := sharedTree(t)
		bob := treeOf(d)
		anna := login + "/Anna"

		// What there is, and whose it looks like.
		for dir, want := range map[string]string{"/": login[1:], login: "Anna", anna: "Budget.docx Old Read.txt Trip", anna + "/Trip": "Photos plan.txt", anna + "/Old": "a.txt"} {
			if names, errno := bob.list(dir); errno != 0 || strings.Join(names, " ") != want {
				t.Fatalf("%s: %q %v, want %q", dir, names, errno, want)
			}
		}
		inos := map[uint64]string{}
		for name, mode := range map[string]uint32{login: 0o40500, anna: 0o40700, anna + "/Trip": 0o40700, anna + "/Trip/plan.txt": 0o100600,
			anna + "/Trip/Photos/a.jpg": 0o100600, anna + "/Old": 0o40500, anna + "/Old/a.txt": 0o100400, anna + "/Budget.docx": 0o100600, anna + "/Read.txt": 0o100400} {
			a, errno := bob.stat(name)
			if errno != 0 || a.Mode != mode || a.Uid != 20002 || a.Gid != 20002 || a.Ino < 2 || inos[a.Ino] != "" {
				t.Fatalf("%s: %o of %d, inode %d (%s), %v", name, a.Mode, a.Uid, a.Ino, inos[a.Ino], errno)
			}
			inos[a.Ino] = name
			if again, _ := bob.stat(name); again.Ino != a.Ino {
				t.Fatalf("%s: another inode number", name)
			}
		}
		if a, _ := bob.stat(anna + "/Trip/plan.txt"); a.Size != 8 {
			t.Fatalf("size %d", a.Size)
		}
		// Neither a link, nor a pipe, nor what lies beside a shared file, nor Drive's own folder.
		for _, name := range []string{"/Trip/link", "/Trip/loop", "/Trip/pipe", "/Secret.txt", "/Papers", "/.youeye-drive", "/Trip/.youeye-drive"} {
			_, errno := bob.stat(anna + name)
			mustDo(t, name, errno, syscall.ENOENT)
		}

		// Someone else's uid gets nothing; root, as smbd at times, gets what Bob does.
		cleo := bob.as(20003)
		for _, name := range []string{anna, anna + "/Trip", anna + "/Trip/plan.txt"} {
			_, errno := cleo.stat(name)
			mustDo(t, "another uid at "+name, errno, syscall.EACCES)
		}
		_, errno := cleo.list(login)
		mustDo(t, "another uid lists", errno, syscall.EACCES)
		if names, _ := cleo.list("/"); len(names) != 0 {
			t.Fatalf("another uid sees the logins %q", names)
		}
		if got := contentOf(t, bob.as(0), anna+"/Trip/plan.txt"); got != "the plan" {
			t.Fatalf("root reads %q", got)
		}

		// In a folder to edit: new things are the owner's, with a Home's modes.
		save(t, bob, anna+"/Trip/new.txt", "new")
		mustDo(t, "mkdir", bob.mkdir(anna+"/Trip/More"))
		save(t, bob, anna+"/Trip/More/b.txt", "b")
		ownedBy(t, home+"/Trip/new.txt", 20001, 0o600)
		ownedBy(t, home+"/Trip/More", 20001, 0o700)
		ownedBy(t, home+"/Trip/More/b.txt", 20001, 0o600)
		before, _ := bob.stat(anna + "/Trip/new.txt")
		mustDo(t, "rename", bob.rename(anna+"/Trip/new.txt", anna+"/Trip/More/c.txt", 0))
		if after, _ := bob.stat(anna + "/Trip/More/c.txt"); after.Ino != before.Ino || read(t, home+"/Trip/More/c.txt") != "new" {
			t.Fatal("a renamed file is another one")
		}
		mustDo(t, "rename onto a name that is taken", bob.rename(anna+"/Trip/More/c.txt", anna+"/Trip/More/b.txt", unixRenameNoReplace), syscall.EEXIST)
		mustDo(t, "rename over", bob.rename(anna+"/Trip/More/c.txt", anna+"/Trip/More/b.txt", 0))
		if got := contentOf(t, bob, anna+"/Trip/More/b.txt"); got != "new" {
			t.Fatalf("renamed over: %q", got)
		}
		_, errno = bob.open(anna+"/Trip/More/b.txt", os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		mustDo(t, "create what is there", errno, syscall.EEXIST)
		mustDo(t, "rmdir with a file in it", bob.remove(anna+"/Trip/More", true), syscall.ENOTEMPTY)
		mustDo(t, "unlink a folder", bob.remove(anna+"/Trip/More", false), syscall.EISDIR)
		mustDo(t, "unlink", bob.remove(anna+"/Trip/More/b.txt", false))
		mustDo(t, "rmdir", bob.remove(anna+"/Trip/More", true))
		mustDo(t, "truncate", bob.truncate(anna+"/Trip/plan.txt", 3))
		day := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
		mustDo(t, "a date", bob.chtime(anna+"/Trip/plan.txt", day))
		if info, _ := os.Stat(home + "/Trip/plan.txt"); read(t, home+"/Trip/plan.txt") != "the" || !info.ModTime().Equal(day) {
			t.Fatalf("size and date: %q %v", read(t, home+"/Trip/plan.txt"), info.ModTime())
		}
		ownedBy(t, home+"/Trip/plan.txt", 20001, 0o604)

		// What may not be done anywhere in it. (Root is asked: the kernel itself already refuses Bob, by the modes.)
		for _, link := range []bool{true, false} {
			mustDo(t, "a link", bob.link(anna+"/Trip/plan.txt", anna+"/Trip/l", link), syscall.ENOTSUP, syscall.EPERM)
		}
		root := bob.as(0)
		mustDo(t, "a move between two shares", root.rename(anna+"/Trip/plan.txt", anna+"/plan.txt", 0), syscall.EXDEV)
		for what, errno := range map[string]syscall.Errno{
			"a shared folder goes":   root.remove(anna+"/Trip", true),
			"a shared file goes":     root.remove(anna+"/Budget.docx", false),
			"a shared folder's name": root.rename(anna+"/Trip", anna+"/Trip2", 0),
		} {
			mustDo(t, what, errno, syscall.EACCES)
		}
		for what, errno := range map[string]syscall.Errno{
			"mkdir at the top":     root.mkdir(login + "/x"),
			"an owner's folder":    root.rename(anna, login+"/x", 0),
			"mkdir on View":        root.mkdir(anna + "/Old/x"),
			"unlink on View":       root.remove(anna+"/Old/a.txt", false),
			"rename on View":       root.rename(anna+"/Old/a.txt", anna+"/Old/b.txt", 0),
			"out of View":          root.rename(anna+"/Old/a.txt", anna+"/Trip/a.txt", 0),
			"into View":            root.rename(anna+"/Trip/plan.txt", anna+"/Old/a.txt", 0),
			"truncate on View":     root.truncate(anna+"/Old/a.txt", 0),
			"a date on View":       root.chtime(anna+"/Read.txt", day),
			"attributes on View":   root.setAttr(anna+"/Read.txt", "user.DOSATTRIB", "x"),
			"no attribute on View": root.removeAttr(anna+"/Old", "user.DOSATTRIB"),
			"a View file goes":     root.remove(anna+"/Read.txt", false),
			"a View file's name":   root.rename(anna+"/Read.txt", anna+"/x", 0),
		} {
			mustDo(t, what, errno, syscall.EROFS)
		}
		for _, name := range []string{"/Read.txt", "/Old/a.txt"} {
			for _, flag := range []int{os.O_WRONLY, os.O_RDWR, os.O_RDONLY | os.O_TRUNC} {
				_, errno := root.open(anna+name, flag)
				mustDo(t, "open to write "+name, errno, syscall.EROFS)
			}
		}
		_, errno = root.open(anna+"/Old/new.txt", os.O_WRONLY|os.O_CREATE)
		mustDo(t, "create on View", errno, syscall.EROFS)
		if read(t, home+"/Old/a.txt") != "old" || read(t, home+"/Papers/Read.txt") != "read" {
			t.Fatal("something changed")
		}
	})
}

func TestWithMeAttributes(t *testing.T) {
	onTrees(t, func(t *testing.T, mounted bool, treeOf func(d *Drive) tree) {
		d, _, _, _, home, login := sharedTree(t)
		bob := treeOf(d)
		file, onDisk := login+"/Anna/Budget.docx", home+"/Papers/Budget.docx"
		id := markOf(onDisk)
		if err := unix.Setxattr(onDisk, "user.other", []byte("theirs"), 0); err != nil {
			t.Fatal(err)
		}
		mustDo(t, "a stream", bob.setAttr(file, "user.DosStream.Mac:$DATA", "finder"))
		mustDo(t, "DOS attributes", bob.setAttr(file, "user.DOSATTRIB", "dos"))
		value := make([]byte, 64)
		if n, err := unix.Getxattr(onDisk, "user.DosStream.Mac:$DATA", value); err != nil || string(value[:n]) != "finder" {
			t.Fatalf("on the owner's file: %q %v", value[:max(n, 0)], err)
		}
		if got, errno := bob.attr(file, "user.DosStream.Mac:$DATA"); errno != 0 || got != "finder" {
			t.Fatalf("read again: %q %v", got, errno)
		}
		if names, errno := bob.attrs(file); errno != 0 || len(names) != 2 || slices.Contains(names, shareMark) || slices.Contains(names, "user.other") {
			t.Fatalf("listed: %q %v", names, errno)
		}
		mustDo(t, "a stream goes", bob.removeAttr(file, "user.DosStream.Mac:$DATA"))
		for _, name := range []string{shareMark, "user.other"} {
			_, errno := bob.attr(file, name)
			mustDo(t, "read "+name, errno, syscall.ENODATA)
			mustDo(t, "remove "+name, bob.removeAttr(file, name), syscall.ENODATA)
			mustDo(t, "set "+name, bob.setAttr(file, name, "mine"), syscall.EOPNOTSUPP)
		}
		if markOf(onDisk) != id || id == "" {
			t.Fatalf("the mark is %q", markOf(onDisk))
		}
		_, errno := bob.attr(login+"/Anna", "user.DOSATTRIB")
		mustDo(t, "of a folder of Drive's own", errno, syscall.ENODATA)
		mustDo(t, "on a folder", bob.setAttr(login+"/Anna/Trip", "user.DOSATTRIB", "dir"))
	})
}

// TestWithMeSaves: a program that saves by renaming, over SMB.
func TestWithMeSaves(t *testing.T) {
	onTrees(t, func(t *testing.T, mounted bool, treeOf func(d *Drive) tree) {
		d, _, _, _, home, login := sharedTree(t)
		bob := treeOf(d)
		dir, doc := login+"/Anna/", home+"/Papers/Budget.docx"
		id := markOf(doc)
		save(t, bob, dir+"~WRD1.tmp", "from Word")
		if names, _ := bob.list(login + "/Anna"); !slices.Contains(names, "~WRD1.tmp") {
			t.Fatalf("no draft: %q", names)
		}
		draft, _ := bob.stat(dir + "~WRD1.tmp")
		mustDo(t, "the old one away", bob.rename(dir+"Budget.docx", dir+"~WRL2.tmp", 0))
		_, errno := bob.stat(dir + "Budget.docx")
		mustDo(t, "its name meanwhile", errno, syscall.ENOENT)
		mustDo(t, "the old one goes too soon", bob.remove(dir+"~WRL2.tmp", false), syscall.EACCES)
		mustDo(t, "the new one in", bob.rename(dir+"~WRD1.tmp", dir+"Budget.docx", unixRenameNoReplace))
		mustDo(t, "the old one goes", bob.remove(dir+"~WRL2.tmp", false))
		if now, _ := bob.stat(dir + "Budget.docx"); now.Ino != draft.Ino || now.Mode != 0o100600 {
			t.Fatalf("the new one is %o, inode %d, was %d", now.Mode, now.Ino, draft.Ino)
		}
		if read(t, doc) != "from Word" || markOf(doc) != id || len(savesOf(t)) != 0 {
			t.Fatalf("%q, the mark %q, left %v", read(t, doc), markOf(doc), savesOf(t))
		}
		ownedBy(t, doc, 20001, 0o640)

		// A new file made under the name while the old one is away.
		mustDo(t, "away again", bob.rename(dir+"Budget.docx", dir+"Budget.bak", 0))
		save(t, bob, dir+"Budget.docx", "written anew")
		mustDo(t, "the backup goes", bob.remove(dir+"Budget.bak", false))
		if read(t, doc) != "written anew" || markOf(doc) != id || len(savesOf(t)) != 0 {
			t.Fatalf("%q, the mark %q, left %v", read(t, doc), markOf(doc), savesOf(t))
		}
		ownedBy(t, doc, 20001, 0o640)
		// In place, emptied first.
		save(t, bob, dir+"Budget.docx", "x")
		if read(t, doc) != "x" || markOf(doc) != id {
			t.Fatalf("in place: %q", read(t, doc))
		}
		// The new one stays empty and the old one is emptied: its owner has it in the trash.
		mustDo(t, "away once more", bob.rename(dir+"Budget.docx", dir+"Budget.bak", 0))
		save(t, bob, dir+"Budget.docx", "")
		save(t, bob, dir+"Budget.bak", "something else")
		if got := trashedText(t); !slices.Equal(got, []string{"x"}) || read(t, doc) != "" {
			t.Fatalf("the trash has %q, the document %q", got, read(t, doc))
		}
	})
}

// TestWithMeEnds: what is open ends with the share, at the next read or write.
func TestWithMeEnds(t *testing.T) {
	onTrees(t, func(t *testing.T, mounted bool, treeOf func(d *Drive) tree) {
		d, c, _, anna, home, login := sharedTree(t)
		bob := treeOf(d)
		dir := login + "/Anna/"
		open := func(name string, flag int) treeFile {
			t.Helper()
			f, errno := bob.open(dir+name, flag)
			mustDo(t, "open "+name, errno)
			t.Cleanup(f.close)
			return f
		}
		can := func(what string, f treeFile, read, write syscall.Errno) {
			t.Helper()
			_, errno := f.read()
			mustDo(t, what+": read", errno, read)
			mustDo(t, what+": write", f.write("w"), write)
		}
		plan, budget := open("Trip/plan.txt", os.O_RDWR), open("Budget.docx", os.O_RDWR)
		draft := open("draft.tmp", os.O_RDWR|os.O_CREATE)
		can("Edit", plan, 0, 0)
		can("Edit, a file", budget, 0, 0)
		can("a save", draft, 0, 0)

		// The draft takes the document's place, open as it is: it is the shared document from then on.
		mustDo(t, "saved", bob.rename(dir+"draft.tmp", dir+"Budget.docx", 0))
		can("the document that was a draft", draft, 0, 0)
		share(t, anna, "/home/Papers/Secret.txt", "none", map[string]string{bobID: "edit"})
		share(t, anna, "/home/Trip", "view", nil)
		share(t, anna, "/home/Papers/Budget.docx", "none", map[string]string{bobID: "view"})
		can("View", plan, 0, syscall.EROFS)
		can("View, a draft that is the document", draft, 0, syscall.EROFS)

		mine, _ := sharesOf(t, anna)
		stop := func(name string) {
			t.Helper()
			if code, out := anna.json("DELETE", "/api/shares/"+mine[name]["id"].(string), nil); code != 204 {
				t.Fatalf("stop: %d %v", code, out)
			}
		}
		stop("Trip")
		stop("Budget.docx")
		can("stopped", plan, syscall.EACCES, syscall.EACCES)
		can("stopped, the old document", budget, syscall.EACCES, syscall.EACCES)
		can("stopped, a draft that is the document", draft, syscall.EACCES, syscall.EACCES)
		_, errno := bob.open(dir+"Trip/plan.txt", os.O_RDONLY)
		if mounted && errno == 0 {
			t.Fatal("opened after the end")
		} else if !mounted {
			mustDo(t, "opened again", errno, syscall.ENOENT)
		}

		// A file its owner takes out of the shared folder is no longer Bob's, open or not.
		share(t, anna, "/home/Trip", "edit", nil)
		time.Sleep(map[bool]time.Duration{true: 1100 * time.Millisecond}[mounted]) // (the kernel's names)
		photo := open("Trip/Photos/a.jpg", os.O_RDWR)
		if err := os.Rename(home+"/Trip/Photos", home+"/Trip/Pictures"); err != nil {
			t.Fatal(err)
		}
		can("its folder has another name", photo, 0, 0)
		if err := os.Rename(home+"/Trip/Pictures", home+"/Pictures"); err != nil {
			t.Fatal(err)
		}
		can("moved out", photo, syscall.EACCES, syscall.EACCES)

		// Nor when the owner's Home is taken away: Drive holds none of its files open then.
		secret := open("Secret.txt", os.O_RDWR)
		c.People[0].HomeAvailable = new(bool)
		applyConfig(t, d, c)
		can("a Home away", secret, syscall.EACCES, syscall.EACCES)
		held := 0
		fds, _ := filepath.Glob("/proc/self/fd/*")
		for _, fd := range fds {
			if at, err := os.Readlink(fd); err == nil && under(at, home) {
				held++
			}
		}
		if held != 0 {
			t.Fatalf("%d of its files are still open", held)
		}
	})
}

// A disk that does not answer holds a request no longer than the limit.
func TestWithin(t *testing.T) {
	old := fuseLimit
	fuseLimit = 50 * time.Millisecond
	defer func() { fuseLimit = old }()
	free := make(chan bool)
	defer close(free)
	if _, errno := within(func() (int, syscall.Errno) { <-free; return 1, 0 }); errno != syscall.ETIMEDOUT {
		t.Fatalf("a stuck disk: %v", errno)
	}
	if n, errno := within(func() (int, syscall.Errno) { return 1, 0 }); errno != 0 || n != 1 {
		t.Fatalf("one that answers: %d %v", n, errno)
	}
}

// Two people's files with one number on two disks are two files.
func TestSharedIno(t *testing.T) {
	seen := map[uint64]bool{}
	for _, login := range []string{"bob_1", "bob_2"} {
		for _, scope := range []string{annaID, shareKey + "a", shareKey + "b"} {
			for ino := uint64(0); ino < 1000; ino++ {
				n := sharedIno(login, scope, ino)
				if n < 2 || seen[n] {
					t.Fatalf("%s %s %d: %d", login, scope, ino, n)
				}
				seen[n] = true
			}
		}
	}
}

// TestViewWithShares: Shared with me is in a login's view while someone shares something with its person.
func TestViewWithShares(t *testing.T) {
	d, _, _, anna, _, login := sharedTree(t)
	withViews(t, d)
	d.withMeMounted = &fuseMount{at: t.TempDir()}
	put(t, filepath.Join(d.withMeMounted.at, login, "Anna", "a.txt"), "a")
	d.viewsDue = make(chan struct{}, 1)
	look := func() []string {
		d.applyMu.Lock()
		defer d.applyMu.Unlock()
		d.showViews(d.currentConfig(), d.store.All())
		return inDir(t, filepath.Join(d.views.at, login))
	}
	name := word("with-me", "de")
	if got := look(); !slices.Contains(got, name) || !slices.Contains(inDir(t, filepath.Join(d.views.at, login, name)), "Anna") {
		t.Fatalf("the view: %q", got)
	}
	mine, _ := sharesOf(t, anna)
	for _, s := range mine {
		if code, _ := anna.json("DELETE", "/api/shares/"+s["id"].(string), nil); code != 204 {
			t.Fatal(code)
		}
	}
	select {
	case <-d.viewsDue:
	default:
		t.Fatal("nobody was told")
	}
	if got := look(); slices.Contains(got, name) {
		t.Fatalf("with nothing shared: %q", got)
	}
}
