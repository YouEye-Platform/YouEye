package drive

import (
	"context"
	"encoding/binary"
	"os"
	"runtime"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

// Over SMB a person is a user of their own, and what an app or someone else made in a household folder is theirs to
// change through the household group's entry in its ACL, which every new file and folder there inherits. An app that
// names a mode of its own when it makes one (0755, 0644) or sets one later narrows the ACL's mask with it, and the entry
// is there but gives less. While a computer is connected Drive looks for such files and opens the mask again. It never
// adds the entry: a folder the box's owner took household access off has none, and stays that way. A folder that gives
// its group nothing at all (0700) is left as it is with everything in it: an app that makes one (a database, a key
// store) keeps it to itself on purpose, and may refuse to start when it is opened.

const (
	accessACL     = "system.posix_acl_access"
	aclUser       = 0x02
	aclOwnerGroup = 0x04
	aclGroup      = 0x08
	aclMask       = 0x10
)

// accessEvery is the least time between two looks. A look that takes long (a large library, a slow disk) is followed by
// twenty times as long without one, half an hour at most.
const (
	accessEvery = time.Minute
	accessRest  = 30 * time.Minute
)

// keepAccess looks through the household's folders when a computer signs in, and again while one is connected.
func (d *Drive) keepAccess(ctx context.Context) {
	runtime.LockOSThread() // (never unlocked: the thread, at the lowest priority from here on, ends with this)
	_ = unix.Setpriority(unix.PRIO_PROCESS, unix.Gettid(), 19)
	next, every := time.Now(), accessEvery
	for {
		select {
		case <-ctx.Done():
			return
		case <-d.signIns.came():
		case <-time.After(every):
		}
		if !pause(ctx, time.Until(next)) {
			return
		}
		if !d.signIns.any() {
			continue
		}
		start := time.Now()
		n, done := d.openMasks(ctx)
		if n > 0 {
			d.log.Info("files in the household's folders that an app had kept to itself can be changed over SMB again", "files", n)
		}
		every = accessEvery
		if done {
			every = min(max(accessEvery, 20*time.Since(start)), accessRest)
		}
		next = time.Now().Add(every)
	}
}

// openMasks looks through every household folder computers see, and says how many files and folders it opened. It ends
// early, not done, when the config changes: a folder's storage may be about to go.
func (d *Drive) openMasks(ctx context.Context) (n int, done bool) {
	c := d.currentConfig()
	if c == nil {
		return 0, true
	}
	going := func() bool { return ctx.Err() == nil && d.currentConfig() == c }
	for _, s := range onlyMounted(c).Shared {
		if !going() {
			break
		}
		space, err := os.OpenRoot(SharedPath(s.Group))
		if err != nil {
			continue
		}
		for _, at := range c.placesIn(s.Group) {
			if !going() {
				break
			}
			if place, err := openPlace(space, at, false); err == nil {
				if top, err := place.Open("."); err == nil {
					n += openMasksIn(top, going)
				}
				_ = place.Close()
			}
		}
		_ = space.Close()
	}
	return n, going()
}

// placesOn are the places of the Library folders of the space that is on a volume.
func (c *Config) placesOn(volume string) []string {
	for _, s := range c.Shared {
		if SharedPath(s.Group) == volume && c.hasFolders(s.Group) {
			return c.placesIn(s.Group)
		}
	}
	return nil
}

// placesIn are the places in a space that computers see: its Library folders', or the space itself when it has none.
func (c *Config) placesIn(space string) []string {
	if !c.hasFolders(space) {
		return []string{"."}
	}
	var places []string
	for _, f := range c.Household {
		if f.Space != space {
			continue
		}
		if len(f.Parts) == 0 {
			places = append(places, f.At)
		}
		for _, part := range f.Parts {
			places = append(places, part.At)
		}
	}
	return places
}

// accessDepth is how deep it looks (one open folder a level: an app could make a tree that takes every descriptor).
const accessDepth = 256

// openMasksIn does it for a folder (which it closes) and what is in it, never through a link and never on another
// filesystem mounted in it.
func openMasksIn(top *os.File, going func() bool) int {
	var st unix.Stat_t
	if err := unix.Fstat(int(top.Fd()), &st); err != nil || st.Mode&0o070 == 0 {
		_ = top.Close()
		return 0
	}
	n := 0
	if openMask(int(top.Fd()), &st) {
		n++
	}
	return n + openMasksUnder(top, st.Dev, going, accessDepth)
}

func openMasksUnder(dir *os.File, dev uint64, going func() bool, depth int) (n int) {
	defer dir.Close()
	for going() {
		names, err := dir.Readdirnames(512)
		for _, name := range names {
			if name == internalDir {
				continue
			}
			if !going() {
				return n
			}
			n += openMaskAt(int(dir.Fd()), name, dev, going, depth)
		}
		if err != nil || len(names) == 0 {
			break // (io.EOF, or a folder that can't be read: the next look sees it again)
		}
	}
	return n
}

func openMaskAt(dir int, name string, dev uint64, going func() bool, depth int) (n int) {
	var st unix.Stat_t
	if err := unix.Fstatat(dir, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil || st.Dev != dev {
		return 0
	}
	folder := st.Mode&unix.S_IFMT == unix.S_IFDIR
	// The mask is the group's part of the mode, so a look is one stat for each file that is right.
	if !folder && (st.Mode&unix.S_IFMT != unix.S_IFREG || st.Mode&0o060 == 0o060) || folder && st.Mode&0o070 == 0 {
		return 0
	}
	flags := unix.O_PATH | unix.O_NOFOLLOW | unix.O_CLOEXEC
	if folder {
		flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	}
	fd, err := unix.Openat(dir, name, flags, 0)
	if err != nil {
		return 0
	}
	file := os.NewFile(uintptr(fd), name)
	if err := unix.Fstat(fd, &st); err != nil || st.Dev != dev { // (another may have its name by now)
		_ = file.Close()
		return 0
	}
	if openMask(fd, &st) {
		n++
	}
	if folder && depth > 0 {
		return n + openMasksUnder(file, dev, going, depth-1)
	}
	_ = file.Close()
	return n
}

// openMask lets the household's entry in an open file's ACL through its mask again, and says whether it had to.
func openMask(fd int, st *unix.Stat_t) bool {
	want := uint16(6)
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFDIR:
		want = 7
	case unix.S_IFREG:
	default:
		return false
	}
	if uint16(st.Mode>>3)&want == want {
		return false
	}
	file := "/proc/self/fd/" + strconv.Itoa(fd)
	acl := make([]byte, 4096)
	size, err := unix.Getxattr(file, accessACL, acl)
	if err != nil {
		return false // (none, or gone)
	}
	next, ok := widenMask(acl[:size], want)
	return ok && unix.Setxattr(file, accessACL, next, 0) == nil
}

// widenMask is an ACL (as the kernel stores it: a version, then a tag, rights and an id for each entry) whose mask lets
// the household group's entry through for want. Every other entry the mask cuts is cut to what the mask let through, so
// only the household gains. false when there is nothing to do: no such entry, one that gives less, or a mask wide enough.
func widenMask(acl []byte, want uint16) ([]byte, bool) {
	const head, entry = 4, 8
	if len(acl) < head || (len(acl)-head)%entry != 0 || binary.LittleEndian.Uint32(acl) != 2 {
		return nil, false
	}
	out := append([]byte{}, acl...)
	household, mask := -1, -1
	each := func(do func(at int, tag uint16)) {
		for at := head; at < len(out); at += entry {
			do(at, binary.LittleEndian.Uint16(out[at:]))
		}
	}
	rights := func(at int) uint16 { return binary.LittleEndian.Uint16(out[at+2:]) }
	each(func(at int, tag uint16) {
		switch {
		case tag == aclMask:
			mask = at
		case tag == aclGroup && binary.LittleEndian.Uint32(out[at+4:]) == HouseholdGID:
			household = at
		}
	})
	if household < 0 || mask < 0 || rights(household)&want != want || rights(mask)&want == want {
		return nil, false
	}
	old := rights(mask)
	each(func(at int, tag uint16) {
		if at != household && (tag == aclUser || tag == aclOwnerGroup || tag == aclGroup) {
			binary.LittleEndian.PutUint16(out[at+2:], rights(at)&old)
		}
	})
	binary.LittleEndian.PutUint16(out[mask+2:], old|want)
	return out, true
}
