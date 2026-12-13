package sharedaccess

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"

	"golang.org/x/sys/unix"
)

// counts are a pass's numbers while it runs.
type counts struct {
	seen    atomic.Int64
	changed atomic.Int64
	errors  atomic.Int64
	mu      sync.Mutex
	first   string
}

func (c *counts) fail(name string, err error) {
	c.errors.Add(1)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.first == "" {
		c.first = fmt.Sprintf("%s: %v", name, err)
	}
}

func (c *counts) firstError() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.first
}

// errNoACLs: the folder's file system has no POSIX ACLs.
var errNoACLs = errors.New("the folder's file system does not support ACLs")

// walk gives (or with remove, takes back) household access to the folder at root and everything in it. It never
// follows a symbolic link (every name is opened relative to its folder, without following one; the ACLs are then
// read and written through the open file), stays on root's file system, skips anything but folders and regular
// files, and ignores what disappears meanwhile. A folder gets its default ACL before its entries are read, so a file
// made there meanwhile inherits it. Run on a goroutine of its own: it lowers its thread's CPU and I/O priority.
func walk(ctx context.Context, root string, remove bool, c *counts) error {
	lowerPriority()
	// Through a private copy of the folder's mount (a detached bind mount, gone when the walk closes it): the files
	// the walk holds open keep only that copy busy, so Incus can still unmount the folder when its last app stops.
	// Where the kernel refuses one (no CAP_SYS_ADMIN, as in unprivileged tests), the folder itself.
	base := unix.AT_FDCWD
	path := root
	if tree, err := unix.OpenTree(unix.AT_FDCWD, root, unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC|unix.AT_SYMLINK_NOFOLLOW); err == nil {
		defer unix.Close(tree)
		base, path = tree, "."
	}
	fd, err := unix.Openat(base, path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open %s: %w", root, err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		return fmt.Errorf("stat %s: %w", root, err)
	}
	c.seen.Add(1)
	if err := apply(fd, &st, remove, c); err != nil {
		unix.Close(fd)
		if errors.Is(err, unix.EOPNOTSUPP) {
			return errNoACLs
		}
		return fmt.Errorf("%s: %w", root, err)
	}
	return descend(ctx, fd, ".", st.Dev, remove, c, 0)
}

// maxDepth bounds how deep the walk goes: it holds one open folder per level, and an app could make a tree deep
// enough to use up Spine's file descriptors. Deeper folders are counted as errors (the pass is "failed").
const maxDepth = 512

// descend works through the folder open as dirFd (which it closes), depth first.
func descend(ctx context.Context, dirFd int, name string, dev uint64, remove bool, c *counts, depth int) error {
	dir := os.NewFile(uintptr(dirFd), name)
	defer dir.Close()
	if depth >= maxDepth {
		c.fail(name, fmt.Errorf("more than %d folders deep: not walked further", maxDepth))
		return nil
	}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := dir.ReadDir(512)
		for _, item := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			if item.Type()&os.ModeSymlink != 0 {
				continue
			}
			child := name + "/" + item.Name()
			if err := visit(ctx, dirFd, item.Name(), child, item.IsDir(), dev, remove, c, depth); err != nil {
				return err
			}
		}
		if errors.Is(err, io.EOF) || (err == nil && len(entries) == 0) {
			return nil
		}
		if err != nil {
			if errors.Is(err, unix.ENOENT) { // the folder itself went away
				return nil
			}
			c.fail(name, err)
			return nil
		}
	}
}

// visit opens one entry of dirFd without following a link and works on it; only a context error stops the walk.
func visit(ctx context.Context, dirFd int, base, name string, isDir bool, dev uint64, remove bool, c *counts, depth int) error {
	flags := unix.O_PATH | unix.O_NOFOLLOW | unix.O_CLOEXEC
	if isDir {
		flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC | unix.O_NONBLOCK
	}
	fd, err := unix.Openat(dirFd, base, flags, 0)
	if err != nil {
		switch {
		case errors.Is(err, unix.ENOENT):
		case isDir && (errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR)):
			// It was replaced by a link or a file since the folder was read: the next pass sees it.
		default:
			c.fail(name, err)
		}
		return nil
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		c.fail(name, err)
		return nil
	}
	kind := st.Mode & unix.S_IFMT
	if st.Dev != dev || (kind != unix.S_IFDIR && kind != unix.S_IFREG) || (kind == unix.S_IFDIR) != isDir {
		// Another file system mounted here, a link, a device or a pipe, or a type changed since the read.
		unix.Close(fd)
		return nil
	}
	c.seen.Add(1)
	if err := apply(fd, &st, remove, c); err != nil && !errors.Is(err, unix.ENOENT) {
		c.fail(name, err)
	}
	if kind != unix.S_IFDIR {
		unix.Close(fd)
		return nil
	}
	return descend(ctx, fd, name, dev, remove, c, depth+1)
}

// procPath names the open file fd: its extended attributes and mode are read and written through it, so the very
// file that was opened is changed even if its name now leads elsewhere.
func procPath(fd int) string { return "/proc/self/fd/" + strconv.Itoa(fd) }

func getXattr(path, name string) ([]byte, bool, error) {
	buf := make([]byte, 256)
	for {
		size, err := unix.Getxattr(path, name, buf)
		switch {
		case errors.Is(err, unix.ENODATA):
			return nil, false, nil
		case errors.Is(err, unix.ERANGE):
			need, sizeErr := unix.Getxattr(path, name, nil)
			if sizeErr != nil {
				return nil, false, sizeErr
			}
			buf = make([]byte, need+64)
			continue
		case err != nil:
			return nil, false, err
		}
		return append([]byte{}, buf[:size]...), true, nil
	}
}

func removeXattr(path, name string) error {
	if err := unix.Removexattr(path, name); err != nil && !errors.Is(err, unix.ENODATA) {
		return err
	}
	return nil
}

// apply gives (or takes back) household access on one open file or folder.
func apply(fd int, st *unix.Stat_t, remove bool, c *counts) error {
	path := procPath(fd)
	isDir := st.Mode&unix.S_IFMT == unix.S_IFDIR
	accessRaw, hasAccess, err := getXattr(path, xattrAccess)
	if err != nil {
		return err
	}
	var defaultRaw []byte
	hasDefault := false
	if isDir {
		if defaultRaw, hasDefault, err = getXattr(path, xattrDefault); err != nil {
			return err
		}
	}
	var changed bool
	if remove {
		changed, err = takeBack(path, st, isDir, accessRaw, hasAccess, defaultRaw, hasDefault)
	} else {
		changed, err = give(path, st, isDir, accessRaw, hasAccess, defaultRaw, hasDefault)
	}
	if changed {
		c.changed.Add(1)
	}
	return err
}

func give(path string, st *unix.Stat_t, isDir bool, accessRaw []byte, hasAccess bool, defaultRaw []byte, hasDefault bool) (bool, error) {
	access := fromMode(st.Mode)
	if hasAccess {
		parsed, err := parseACL(accessRaw)
		if err != nil {
			return false, err
		}
		access = parsed
	}
	want := uint16(permRW)
	if isDir {
		want = permRWX
	}
	needAccess := !access.grants(want)
	var dflt acl
	needDefault := false
	if isDir {
		if hasDefault {
			parsed, err := parseACL(defaultRaw)
			if err != nil {
				return false, err
			}
			dflt = parsed
		}
		needDefault = !hasDefault || !dflt.grants(permRWX)
	}
	if !needAccess && !needDefault {
		return false, nil
	}
	// A file with ACLs of its own keeps them, once, before anything is changed. An ACL that has the household entry
	// already is the pass's own (an earlier pass, or inherited from a folder's default ACL; an app's chmod since may
	// have narrowed its mask): never kept as the file's own, or taking access off would give it back.
	_, householdAccess := access.perm(tagGroup, HouseholdGID)
	ownAccess := hasAccess && !householdAccess
	ownDefault := false
	if hasDefault {
		_, inherited := dflt.perm(tagGroup, HouseholdGID)
		ownDefault = !inherited
	}
	if ownAccess || ownDefault {
		if _, kept, err := getXattr(path, xattrBefore); err != nil {
			return false, err
		} else if !kept {
			record := before{}
			if ownAccess {
				record.access = accessRaw
			}
			if ownDefault {
				record.dflt = defaultRaw
			}
			if err := unix.Setxattr(path, xattrBefore, record.encode(), 0); err != nil {
				return false, err
			}
		}
	}
	if needDefault {
		next := householdDefault(access.effectiveMode())
		if hasDefault {
			next = dflt.withHousehold(permRWX)
		}
		if err := unix.Setxattr(path, xattrDefault, next.encode(), 0); err != nil {
			return false, err
		}
	}
	if needAccess {
		if err := unix.Setxattr(path, xattrAccess, access.withHousehold(want).encode(), 0); err != nil {
			return false, err
		}
	}
	return true, nil
}

func takeBack(path string, st *unix.Stat_t, isDir bool, accessRaw []byte, hasAccess bool, defaultRaw []byte, hasDefault bool) (bool, error) {
	recordRaw, hasRecord, err := getXattr(path, xattrBefore)
	if err != nil {
		return false, err
	}
	var record before
	if hasRecord {
		if record, err = parseBefore(recordRaw); err != nil {
			return false, err
		}
	}
	var beforeAccess, beforeDefault acl
	if record.access != nil {
		if beforeAccess, err = parseACL(record.access); err != nil {
			return false, err
		}
	}
	if record.dflt != nil {
		if beforeDefault, err = parseACL(record.dflt); err != nil {
			return false, err
		}
	}
	changed := false
	if isDir && hasDefault {
		current, err := parseACL(defaultRaw)
		if err != nil {
			return false, err
		}
		if _, ours := current.perm(tagGroup, HouseholdGID); ours || hasRecord {
			next := current.withoutHousehold(beforeDefault)
			if record.dflt != nil && bytes.Equal(defaultRaw, beforeDefault.withHousehold(permRWX).encode()) {
				// Unchanged since the pass: exactly what it was.
				next = beforeDefault
			}
			if record.dflt == nil && !next.hasNamed() {
				// The default ACL was the pass's own.
				err = removeXattr(path, xattrDefault)
			} else if !bytes.Equal(next.encode(), defaultRaw) {
				err = unix.Setxattr(path, xattrDefault, next.encode(), 0)
			}
			if err != nil {
				return false, err
			}
			changed = true
		}
	}
	if hasAccess {
		current, err := parseACL(accessRaw)
		if err != nil {
			return false, err
		}
		if _, ours := current.perm(tagGroup, HouseholdGID); ours || hasRecord {
			next := current.withoutHousehold(beforeAccess)
			want := uint16(permRW)
			if isDir {
				want = permRWX
			}
			if record.access != nil && bytes.Equal(accessRaw, beforeAccess.withHousehold(want).encode()) {
				// Unchanged since the pass: exactly what it was.
				next = beforeAccess
			}
			if next.minimal() {
				// No ACL is left: the mode bits are the whole of it. Written as a three-entry ACL, which the kernel
				// turns into the mode and no xattr in one step (a crash can't leave the mask in the group bits).
				if err := unix.Setxattr(path, xattrAccess, next.encode(), 0); err != nil {
					return false, err
				}
			} else if !bytes.Equal(next.encode(), accessRaw) {
				if err := unix.Setxattr(path, xattrAccess, next.encode(), 0); err != nil {
					return false, err
				}
			}
			changed = true
		}
	}
	if hasRecord {
		if err := removeXattr(path, xattrBefore); err != nil {
			return false, err
		}
		changed = true
	}
	return changed, nil
}

// lowerPriority gives the calling goroutine's thread the lowest CPU priority and idle I/O priority. The goroutine
// keeps the thread to itself and never gives it back, so the thread ends with it and no other goroutine runs on it.
func lowerPriority() {
	runtime.LockOSThread()
	tid := unix.Gettid()
	_ = unix.Setpriority(unix.PRIO_PROCESS, tid, 19)
	const ioprioWhoProcess, ioprioClassIdle, ioprioClassShift = 1, 3, 13
	_, _, _ = unix.Syscall(unix.SYS_IOPRIO_SET, ioprioWhoProcess, uintptr(tid), ioprioClassIdle<<ioprioClassShift)
}
