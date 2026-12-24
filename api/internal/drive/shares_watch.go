package drive

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

// An owner's own computer saves into their Home past Drive, over SMB. Programs save by putting a new file in the old
// one's place, and the mark of a shared file (shares.go) goes with the old one. So Drive watches the folders that hold a
// shared file: when it sees the shared file leave its name, renamed or deleted, and a new file of the owner's come there
// within saveWithin, that was a save, and the share goes on with the new file (shareStore.saved). A name alone never
// takes a share: what comes later, or while Drive doesn't look, is another file.
const (
	// saveWithin is how long after a shared file left its place a new one there is its next version.
	saveWithin = time.Minute
	// watchedMax is how many folders are watched at most; the shares in others wait for their owner (Share again).
	watchedMax = 1000

	watchMask = unix.IN_CREATE | unix.IN_DELETE | unix.IN_MOVED_FROM | unix.IN_MOVED_TO | unix.IN_ATTRIB |
		unix.IN_MOVE_SELF | unix.IN_DELETE_SELF | unix.IN_ONLYDIR
)

// shareWatch watches the folders of shared files. One goroutine uses it (run).
type shareWatch struct {
	shares *shareStore
	config func() *Config
	now    func() time.Time
	log    *slog.Logger

	file *os.File // the inotify queue
	fd   int
	// dirs are the watched folders by their watch, and places the shared files in them.
	dirs   map[int]watchedDir
	places map[string]*watchedPlace
	buf    []byte
	warned bool
	// lost are the shares recorded in a watched folder that is no longer where it was (lookForLost).
	lost map[string]bool
}

// watchedDir is a watched folder: whose, where in their Home, and which it is on the disk.
type watchedDir struct {
	owner, at string
	dev, ino  uint64
}

// watchedPlace is where a shared file was when it was last looked at (path in its owner's Home).
type watchedPlace struct {
	id, path string
	wd       int
	// there: the shared file is at the place. left is when it was seen to leave it (zero: it was not).
	there bool
	left  time.Time
	// old is where the one that left is now, if it was renamed in a watched folder; cookie joins the two halves of a
	// rename. deleted: it is gone.
	old     string
	cookie  uint32
	deleted bool
}

func (p *watchedPlace) key() string  { return p.id + "\x00" + p.path }
func (p *watchedPlace) name() string { return path.Base(p.path) }

// waits is whether a new file at the place is the shared one's next version.
func (p *watchedPlace) waits(now time.Time) bool {
	return !p.there && !p.left.IsZero() && now.Sub(p.left).Abs() <= saveWithin
}

func newShareWatch(shares *shareStore, config func() *Config, log *slog.Logger) (*shareWatch, error) {
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		return nil, os.NewSyscallError("inotify_init1", err)
	}
	return &shareWatch{shares: shares, config: config, now: time.Now, log: log, file: os.NewFile(uintptr(fd), "inotify"), fd: fd,
		dirs: map[int]watchedDir{}, places: map[string]*watchedPlace{}, buf: make([]byte, 64<<10), lost: map[string]bool{}}, nil
}

// watchShares watches until Drive stops.
func (d *Drive) watchShares(ctx context.Context) {
	w, err := newShareWatch(d.shares, d.currentConfig, d.log)
	if err != nil {
		d.log.Warn("shared files are not watched: one its owner saves over SMB may have to be shared again", "error", err)
		return
	}
	defer w.file.Close()
	w.run(ctx)
}

func (w *shareWatch) run(ctx context.Context) {
	// The queue is read here alone; the other goroutine only waits for something in it.
	ready, read := make(chan struct{}), make(chan struct{})
	conn, err := w.file.SyscallConn()
	if err != nil {
		w.log.Warn("shared files are not watched", "error", err)
		return
	}
	go func() {
		defer close(ready)
		for conn.Read(func(uintptr) bool { return w.queued() }) == nil {
			select {
			case ready <- struct{}{}:
			case <-ctx.Done():
				return
			}
			select {
			case <-read:
			case <-ctx.Done():
				return
			}
		}
	}()
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	var soon <-chan time.Time
	w.sync()
	for {
		if soon == nil && len(w.lost) > 0 {
			soon = time.After(lostWait)
		}
		select {
		case <-ctx.Done():
			return
		case _, open := <-ready:
			if !open {
				return
			}
			w.drain()
			select {
			case read <- struct{}{}:
			case <-ctx.Done():
				return
			}
		case <-w.shares.changed:
			w.sync()
		case <-soon:
			soon = nil
			w.lookForLost()
		case <-tick.C:
			w.verify()
			w.shares.unmarkOld(w.config())
		}
	}
}

func (w *shareWatch) queued() bool {
	n, err := unix.IoctlGetInt(w.fd, unix.TIOCINQ)
	return err != nil || n > 0
}

// sync watches the folders of the files shared now, and no others. What happened until now is taken in first.
func (w *shareWatch) sync() {
	w.drain()
	c, now := w.config(), w.now()
	if c == nil {
		return
	}
	places := map[string]*watchedPlace{}
	homes := map[string]*os.Root{}
	defer func() {
		for _, home := range homes {
			if home != nil {
				_ = home.Close()
			}
		}
	}()
	for _, share := range w.shares.list(func(s Share) bool { return s.Kind == "file" && !s.Twice }) {
		home, looked := homes[share.Owner]
		if !looked {
			_, home = openHome(c, share.Owner)
			homes[share.Owner] = home
		}
		if home == nil {
			continue
		}
		// It was seen to leave another place just now, and has that name since: a program may be saving there.
		for key, was := range w.places {
			if was.id == share.ID && was.waits(now) && w.shares.wentTo(share.ID, share.Path) {
				places[key] = was
			}
		}
		p := &watchedPlace{id: share.ID, path: share.Path}
		took := w.shares.tookNow(share.ID)
		if was := w.places[p.key()]; was != nil {
			// (It may be back under its name since, by a rename that its record followed only after the watch looked.)
			if p = was; p.there && took == nil {
				places[p.key()] = p
				continue
			}
		} else if p.wd = w.watch(home, share.Owner, path.Dir(share.Path)); p.wd < 0 {
			continue
		}
		places[p.key()] = p
		if len(marked(home, share.ID, []string{share.Path})) > 0 {
			p.there, p.left = true, time.Time{}
			w.shares.cameBack(share.ID, took)
		}
	}
	w.places = places
	used := map[int]bool{}
	for _, p := range places {
		used[p.wd] = true
	}
	for wd := range w.dirs {
		if !used[wd] {
			_, _ = unix.InotifyRmWatch(w.fd, uint32(wd))
			delete(w.dirs, wd)
		}
	}
}

// watch watches a folder of a Home; -1 when it can't be, or is one too many.
func (w *shareWatch) watch(home *os.Root, owner, at string) int {
	top, err := home.Open(".")
	if err != nil {
		return -1
	}
	defer top.Close()
	dir, err := openBeneath(top, at)
	if err != nil {
		return -1
	}
	defer dir.Close()
	var st unix.Stat_t
	if err := unix.Fstat(int(dir.Fd()), &st); err != nil {
		return -1
	}
	for wd, known := range w.dirs {
		if known == (watchedDir{owner, at, uint64(st.Dev), st.Ino}) {
			return wd
		}
	}
	if len(w.dirs) >= watchedMax {
		err = errors.New("too many folders have shared files")
	} else {
		var wd int
		if wd, err = unix.InotifyAddWatch(w.fd, fmt.Sprintf("/proc/self/fd/%d", dir.Fd()), watchMask); err == nil {
			w.dirs[wd] = watchedDir{owner, at, uint64(st.Dev), st.Ino}
			return wd
		}
	}
	if !w.warned {
		w.warned = true
		w.log.Warn("not every shared file's folder is watched: one its owner saves over SMB may have to be shared again", "watched", len(w.dirs), "error", err)
	}
	return -1
}

// lostWait is how long a rename Drive itself makes has to reach the shares' records, before a folder that went is looked
// for.
const lostWait = 2 * time.Second

// verify looks whether the watched folders are where they were. One that isn't was renamed: by Drive, and the shares'
// records say where to, or by a computer, and lookForLost finds it.
func (w *shareWatch) verify() {
	w.drain()
	for wd, dir := range w.dirs {
		var st unix.Stat_t
		err := unix.Lstat(filepath.Join(HomePath(dir.owner), dir.at), &st)
		if err == nil && uint64(st.Dev) == dir.dev && st.Ino == dir.ino {
			continue
		}
		for _, share := range w.shares.of(dir.owner) {
			if under(share.Path, dir.at) {
				w.lost[share.ID] = true
			}
		}
		w.forget(wd)
	}
	w.sync()
}

// lookForLost has the Homes searched once, by the shares' marks, where a watched folder went and a shared file is not
// where its record says. What the search finds comes back as a change of the shares.
func (w *shareWatch) lookForLost() {
	c := w.config()
	if c == nil {
		return
	}
	for id := range w.lost {
		share, ok := w.shares.get(id)
		if !ok || share.Away != nil || share.Twice {
			continue
		}
		owner, home := openHome(c, share.Owner)
		if home == nil {
			continue
		}
		if len(marked(home, id, []string{share.Path})) == 0 {
			w.shares.searchFrom(owner, time.Now().Add(-shareWalkEvery))
		}
		_ = home.Close()
	}
	clear(w.lost)
}

// forget drops a watched folder with its places.
func (w *shareWatch) forget(wd int) {
	_, _ = unix.InotifyRmWatch(w.fd, uint32(wd)) // (gone already with its folder, often)
	delete(w.dirs, wd)
	for key, p := range w.places {
		if p.wd == wd {
			delete(w.places, key)
		}
	}
}

// drain takes in everything the queue holds.
func (w *shareWatch) drain() {
	moved := false
	for {
		n, err := unix.Read(w.fd, w.buf)
		if err == unix.EINTR {
			continue
		}
		if err != nil || n < unix.SizeofInotifyEvent {
			break
		}
		for at := 0; at+unix.SizeofInotifyEvent <= n; {
			head := w.buf[at:]
			wd := int(int32(binary.NativeEndian.Uint32(head)))
			mask, cookie, size := binary.NativeEndian.Uint32(head[4:]), binary.NativeEndian.Uint32(head[8:]), int(binary.NativeEndian.Uint32(head[12:]))
			name, _, _ := bytes.Cut(w.buf[at+unix.SizeofInotifyEvent:at+unix.SizeofInotifyEvent+size], []byte{0})
			at += unix.SizeofInotifyEvent + size
			switch {
			case mask&unix.IN_Q_OVERFLOW != 0:
				// Some of what happened is lost, so nobody knows what a file that comes now is.
				w.places = map[string]*watchedPlace{}
				moved = true
			case mask&(unix.IN_MOVE_SELF|unix.IN_DELETE_SELF) != 0:
				_, known := w.dirs[wd]
				moved = moved || known
			case mask&unix.IN_IGNORED != 0:
				if _, known := w.dirs[wd]; known {
					w.forget(wd)
				}
			case mask&unix.IN_ISDIR == 0 && len(name) > 0:
				w.event(wd, mask, cookie, string(name))
			}
		}
	}
	if moved {
		w.verify()
	}
}

// event takes in what happened to one name in a watched folder.
func (w *shareWatch) event(wd int, mask, cookie uint32, name string) {
	dir, known := w.dirs[wd]
	if !known {
		return
	}
	at, now := path.Join(dir.at, name), w.now()
	leaves, comes := mask&(unix.IN_MOVED_FROM|unix.IN_DELETE) != 0, mask&(unix.IN_MOVED_TO|unix.IN_CREATE) != 0
	// The one that was there last waits for what comes: a shared file moved over another, then saved, goes on alone.
	var last *watchedPlace
	for _, p := range w.places {
		if p.wd == wd && p.name() == name && p.there {
			last = p
		}
	}
	for _, p := range w.places {
		if w.dirs[p.wd].owner != dir.owner {
			continue
		}
		if last != nil && p != last && p.wd == wd && p.name() == name {
			p.left = time.Time{}
		}
		// The one that left goes on, or ends.
		if !p.there && p.old == at && leaves {
			p.old, p.cookie, p.deleted = "", cookie, mask&unix.IN_DELETE != 0
		} else if !p.there && mask&unix.IN_MOVED_TO != 0 && cookie != 0 && cookie == p.cookie {
			p.old = at
		}
		if p.wd != wd || p.name() != name {
			continue
		}
		switch {
		case leaves && p.there:
			p.there, p.left, p.old, p.cookie, p.deleted = false, now, "", cookie, mask&unix.IN_DELETE != 0
		case mask&unix.IN_MOVED_TO != 0 && p.there:
			// Another was renamed over it (or Drive itself put a new one there: that has the mark).
			p.there, p.left, p.old, p.cookie, p.deleted = false, now, "", 0, true
			w.arrived(p, dir)
		case !leaves && !p.there && (comes || p.waits(now)): // (its owner may be set after it is made)
			w.arrived(p, dir)
		}
	}
}

// arrived looks at what is at a place its shared file left.
func (w *shareWatch) arrived(p *watchedPlace, dir watchedDir) {
	c := w.config()
	if c == nil {
		return
	}
	if p.there = w.shares.saved(c, *p, dir, p.waits(w.now())); p.there {
		p.left = time.Time{}
	}
}

// saved gives a share to the file that came to its place, when that is the next version of the shared one (next: it was
// seen to leave just now). It answers whether the shared file is there.
func (s *shareStore) saved(c *Config, p watchedPlace, dir watchedDir, next bool) bool {
	defer s.lockShare(p.id)()
	share, ok := s.get(p.id)
	if !ok || share.Kind != "file" || share.Twice || share.Away != nil {
		return false
	}
	owner, home := openHome(c, share.Owner)
	if home == nil {
		return false
	}
	defer home.Close()
	took := s.tookNow(p.id)
	f, mark, err := openItem(home, p.path)
	if err != nil {
		return false
	}
	defer f.Close()
	if mark == p.id {
		if share.Path != p.path {
			return false
		}
		s.cameBack(p.id, took)
		return true
	}
	if !next || took != nil || share.Path != p.path && !s.wentTo(p.id, share.Path) {
		return false
	}
	var st, in unix.Stat_t
	if unix.Fstat(int(f.Fd()), &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || int(st.Uid) != owner.UID ||
		unix.Lstat(filepath.Join(home.Name(), path.Dir(p.path)), &in) != nil || uint64(in.Dev) != dir.dev || in.Ino != dir.ino {
		return false
	}
	if _, shared := s.get(mark); shared {
		return false
	}
	if err := unix.Fsetxattr(int(f.Fd()), shareMark, []byte(p.id), 0); err != nil {
		s.log.Warn("a new version of a shared file is not shared", "share", p.id, "error", err)
		return false
	}
	if share.Path != p.path {
		if _, err := s.edit(p.id, func(now *Share) { now.Path = p.path }); err != nil {
			s.log.Warn("where a shared file is is not saved; it is found again by its mark", "error", err)
		}
	}
	// The old one is a file like any other now. One that went where nobody looked is found by the next search.
	stale := !p.deleted && !s.unmark(home, p.id, p.old) && !s.unmark(home, p.id, share.Path)
	s.mu.Lock()
	delete(s.went, p.id)
	if stale {
		s.stale[p.id] = time.Now()
	}
	s.mu.Unlock()
	s.touch(Share{Owner: share.Owner, Path: p.path})
	return true
}

// wentTo is whether a program, or someone over SMB, gave the shared file the name it has now (went).
func (s *shareStore) wentTo(id, at string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return at != "" && s.went[id] == at
}

// renamedBy notes a rename that came from a computer over WebDAV: like one over SMB, it may be a step of a save. One
// made on the pages is not.
func (s *shareStore) renamedBy(owner, from, to string) {
	if s == nil || owner == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, share := range s.shares {
		if share.Owner == owner && share.Kind == "file" && share.Path == from {
			s.went[share.ID] = to // (before the watch hears of it)
		}
	}
}

// tookAway is what Drive itself took from its name for good: deleted on the pages, or moved to another volume. No file
// that comes there is its next version, until the shared one is seen at its place again. gone: it has happened.
type tookAway struct{ gone bool }

// taking runs do, which takes an item of a Home from its name for good, and notes the shared files that go with it: the
// item itself by its mark, and those in it by their records.
func (s *shareStore) taking(r davRoot, rel string, do func() error) error {
	if s == nil || r.owner == "" {
		return do()
	}
	at, mark := r.stored(rel), ""
	if f, m, err := openItem(r.root, rel); err == nil {
		mark = m
		f.Close()
	}
	took := &tookAway{}
	s.mu.Lock()
	for _, share := range s.shares {
		if share.Owner == r.owner && share.Kind == "file" && (share.ID == mark || under(share.Path, at)) {
			s.took[share.ID] = took
		}
	}
	s.mu.Unlock()
	err := do()
	s.mu.Lock()
	took.gone = true
	s.mu.Unlock()
	if err != nil {
		s.tell() // (it may be there still)
	}
	return err
}

// tookNow is what Drive took a shared file away by, if it did.
func (s *shareStore) tookNow(id string) *tookAway {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.took[id]
}

// cameBack is told that a shared file was seen at its place, took read before the look: when it had been taken away by
// then, it is back.
func (s *shareStore) cameBack(id string, took *tookAway) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if took != nil && took.gone && s.took[id] == took {
		delete(s.took, id)
	}
}

// tell has the watch look at the shares again.
func (s *shareStore) tell() {
	if s == nil {
		return
	}
	select {
	case s.changed <- struct{}{}:
	default: // (it will, or nobody watches)
	}
}

// unmark takes a share's mark from the old file at a path, if it is there; the shared one keeps it.
func (s *shareStore) unmark(home *os.Root, id, at string) bool {
	share, _ := s.get(id)
	if at == "" || at == share.Path {
		return false
	}
	f, mark, err := openItem(home, at)
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || mark != id {
		return false
	}
	if there, err := home.Lstat(share.Path); err == nil && os.SameFile(there, info) {
		return false // (one file with two names)
	}
	return unix.Fremovexattr(int(f.Fd()), shareMark) == nil
}

// unmarkOld looks for the old files that went where nobody saw it (follow takes their marks).
func (s *shareStore) unmarkOld(c *Config) {
	s.mu.Lock()
	owners := map[string]time.Time{}
	for _, share := range s.shares {
		if at, ok := s.stale[share.ID]; ok && at.After(owners[share.Owner]) {
			owners[share.Owner] = at
		}
	}
	s.mu.Unlock()
	for id, at := range owners {
		if owner, home := openHome(c, id); home != nil {
			_ = home.Close()
			s.searchFrom(owner, at) // (soon: only Drive's memory knows which of the two is the old one)
		}
	}
}
