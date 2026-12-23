package drive

import (
	"context"
	"errors"
	"hash/maphash"
	"io"
	"log/slog"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	"golang.org/x/sys/unix"
	"golang.org/x/text/unicode/norm"
)

const indexLimit = 1_000_000
const walkInterval = 10 * time.Minute

// mountInterval is how soon a volume that is not mounted is looked at again.
const mountInterval = time.Minute

// stuckAfter is how long a walk may hear nothing from its disk before the next volume's begins beside it.
var stuckAfter = 30 * time.Second

// patchWait is how long a change waits for the index to take in what is there; a big folder is read on after it.
var patchWait = 500 * time.Millisecond

// A request waits askWait for a volume to say what is on its disk, and asks nothing of one that asksMost others still
// wait for: a disk that hangs is answered without, however often it is asked.
var askWait = 3 * time.Second

const asksMost = 4

// foldName is a name as searches compare it: without capitals and accents, ß as the ss its capitals are written with, and
// the Greek σ of a word's end as any other. The pages' filter of one folder does the same (drive-web/src/search.ts).
func foldName(s string) string {
	return strings.ReplaceAll(strings.Map(func(r rune) rune {
		switch {
		case r == 'ς':
			return 'σ'
		case unicode.Is(unicode.M, r):
			return -1
		}
		return r
	}, norm.NFD.String(strings.ToLower(s))), "ß", "ss")
}

// Slot zero represents the root. The hash chains and parent links use slot
// numbers so the GC needn't trace a million pointers. Names share one arena.
type indexEntry struct {
	modified, seen                   int64 // Unix milliseconds
	size                             int64 // bytes; of a folder how many entries are in it (drop)
	parent, next, offset, generation uint32
	serial                           uint32
	folded                           uint16
	length                           uint8
	dir                              bool
}
type nameTree struct {
	entries            []indexEntry
	names              []byte
	buckets            []uint32
	seed               maphash.Seed
	free               uint32
	count, waste       int
	generation, serial uint32
}

func (t *nameTree) name(e indexEntry) []byte {
	return t.names[e.offset : e.offset+uint32(e.length)]
}
func (t *nameTree) key(e indexEntry) []byte {
	if e.folded == 0 {
		return t.name(e)
	}
	start := e.offset + uint32(e.length)
	return t.names[start : start+uint32(e.folded)]
}
func (t *nameTree) bucket(parent uint32, name string) uint32 {
	return (uint32(maphash.String(t.seed, name)) ^ parent*2654435761) & uint32(len(t.buckets)-1)
}
func (t *nameTree) child(parent uint32, name string) uint32 {
	if t.count == 0 {
		return 0
	}
	for i := t.buckets[t.bucket(parent, name)]; i != 0; {
		e := t.entries[i]
		if e.parent == parent && string(t.name(e)) == name {
			return i
		}
		i = e.next
	}
	return 0
}

// path is an entry's path in its volume.
func (t *nameTree) path(id uint32) string {
	var names []string
	for ; id != 0; id = t.entries[id].parent {
		names = append(names, string(t.name(t.entries[id])))
	}
	slices.Reverse(names)
	return strings.Join(names, "/")
}
func (t *nameTree) lookup(rel string) uint32 {
	var id uint32
	for rel != "" && rel != "." {
		var name string
		name, rel, _ = strings.Cut(rel, "/")
		id = t.child(id, name)
		if id == 0 {
			return 0
		}
	}
	return id
}
func (t *nameTree) link(i uint32) {
	e := &t.entries[i]
	b := t.bucket(e.parent, string(t.name(*e)))
	e.next, t.buckets[b] = t.buckets[b], i
}
func (t *nameTree) add(parent uint32, name string, dir bool, size, modified, seen int64) uint32 {
	if len(t.entries) == 0 {
		t.seed = maphash.MakeSeed()
		t.entries = append(t.entries, indexEntry{})
	}
	if t.count >= len(t.buckets) {
		t.buckets = make([]uint32, max(16, len(t.buckets)*2))
		for i, e := range t.entries {
			if e.length != 0 {
				t.link(uint32(i))
			}
		}
	}
	i := t.free
	if i == 0 {
		i = uint32(len(t.entries))
		t.entries = append(t.entries, indexEntry{})
	} else {
		t.free = t.entries[i].next
	}
	t.serial++
	e := indexEntry{serial: t.serial, parent: parent, dir: dir, size: size, modified: modified, seen: seen, generation: t.generation}
	t.put(&e, name)
	t.entries[i] = e
	t.link(i)
	t.entries[parent].size++
	t.count++
	return i
}
func (t *nameTree) drop(i uint32) {
	e := t.entries[i]
	t.unlink(i)
	t.entries[e.parent].size--
	t.waste += int(e.length) + int(e.folded)
	t.entries[i] = indexEntry{next: t.free}
	t.free = i
	t.count--
}

// unlink takes an entry out of its chain, and leaves its slot as it is.
func (t *nameTree) unlink(i uint32) {
	e := t.entries[i]
	link := &t.buckets[t.bucket(e.parent, string(t.name(e)))]
	for *link != i {
		link = &t.entries[*link].next
	}
	*link = e.next
}

// relink gives an entry another place or name. What is in it hangs on its slot, and goes along.
func (t *nameTree) relink(i, parent uint32, name string) {
	t.unlink(i)
	e := &t.entries[i]
	t.waste += int(e.length) + int(e.folded)
	t.entries[e.parent].size--
	t.entries[parent].size++
	e.parent = parent
	t.put(e, name)
	t.link(i)
}

// put writes an entry's name in the arena.
func (t *nameTree) put(e *indexEntry, name string) {
	e.offset, e.length, e.folded = uint32(len(t.names)), uint8(len(name)), 0
	t.names = append(t.names, name...)
	if folded := foldName(name); folded != name {
		t.names = append(t.names, folded...)
		e.folded = uint16(len(folded))
	}
}
func (t *nameTree) below(i, ancestor uint32) bool {
	for i != 0 && i != ancestor {
		i = t.entries[i].parent
	}
	return i == ancestor
}
func (t *nameTree) remove(i uint32) {
	if t.entries[i].dir && t.entries[i].size > 0 {
		// Slots can be reused in any order. Find descendants before unlinking.
		var ids []uint32
		for j, e := range t.entries {
			if e.length != 0 && t.below(e.parent, i) {
				ids = append(ids, uint32(j))
			}
		}
		for _, id := range ids {
			t.drop(id)
		}
	}
	t.drop(i)
}
func (t *nameTree) compact() {
	if t.count == 0 {
		*t = nameTree{generation: t.generation, serial: t.serial}
		return
	}
	if t.waste < 4096 || t.waste*3 < len(t.names) {
		return
	}
	names := make([]byte, 0, len(t.names)-t.waste)
	for i, e := range t.entries {
		if e.length == 0 {
			continue
		}
		t.entries[i].offset = uint32(len(names))
		names = append(names, t.names[e.offset:e.offset+uint32(e.length)+uint32(e.folded)]...)
	}
	t.names, t.waste = names, 0
}

// A walk may still hold a directory descriptor after a replacement at
// the same path. A slot number alone can refer to the replacement.
func (t *nameTree) currentDir(id, serial uint32) bool {
	return id == 0 || (int(id) < len(t.entries) && t.entries[id].dir && t.entries[id].serial == serial)
}

// Return sparse backing arrays to the heap after a large removal. Copy
// parents first even when the free list has reused lower slots for children.
func (t *nameTree) shrink() {
	if len(t.entries) < 4096 || 3*t.count >= len(t.entries) {
		return
	}
	next := nameTree{generation: t.generation, serial: t.serial}
	remap := make([]uint32, len(t.entries))
	var copyEntry func(uint32) uint32
	copyEntry = func(i uint32) uint32 {
		if i == 0 || remap[i] != 0 {
			return remap[i]
		}
		e := t.entries[i]
		size := e.size
		if e.dir {
			size = 0 // (it is counted again)
		}
		remap[i] = next.add(copyEntry(e.parent), string(t.name(e)), e.dir, size, e.modified, e.seen)
		return remap[i]
	}
	for i, e := range t.entries {
		if e.length != 0 {
			copyEntry(uint32(i))
		}
	}
	*t = next
}

// indexRoot is the index of one volume: a Home, or a household space. What a person sees of it (all of it, a Library
// folder, a shared item) is looked up at each query (search.go), so nothing in here says who may see what.
type indexRoot struct {
	folder string
	// beat is when its walk last heard from the disk (Unix milliseconds).
	beat atomic.Int64

	// mu guards the tree and what follows. Nothing asks a disk while it holds it: one that never answers holds up what
	// is read from it, and nothing else.
	mu sync.RWMutex
	nameTree
	// ready: its first walk is done. walking: one is under way. dropped: it is no longer in the config.
	ready, walking, dropped bool
	// changes counts the changes the index was told of. What was read from the disk before one is read again (take).
	changes uint64
	// patches are the changes being taken in now, and late those of them nobody waits for any more.
	patches, late int
	// asks are the requests that went on without an answer from the disk, while it still owes them one.
	asks int

	// (guarded by nameIndex.mu) due is when it is walked next. away: its storage is not connected. busy: a walk has it.
	due        time.Time
	away, busy bool
}

type nameIndex struct {
	// mu guards roots. Whoever holds an indexRoot's never asks for it.
	mu     sync.RWMutex
	roots  map[string]*indexRoot
	wake   chan struct{}
	limit  int
	total  atomic.Int64
	warned atomic.Bool
	log    *slog.Logger
}

func (x *nameIndex) configure(c *Config, log *slog.Logger) {
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.wake == nil {
		x.wake = make(chan struct{}, 1)
		x.limit = indexLimit
		x.log = log
	}
	next := map[string]*indexRoot{}
	put := func(folder string, available bool) {
		r := x.roots[folder]
		if r == nil {
			r = &indexRoot{folder: folder}
		}
		if r.away && available {
			r.due = time.Time{}
		}
		r.away = !available // (what is known of it stays for when it is back)
		next[folder] = r
	}
	for _, p := range c.People {
		if p.Home {
			put(HomePath(p.ID), p.available())
		}
	}
	for _, s := range c.Shared {
		put(SharedPath(s.Group), s.available())
	}
	for folder, r := range x.roots {
		if next[folder] == nil {
			r.mu.Lock()
			r.dropped = true
			x.total.Add(-int64(r.count))
			r.mu.Unlock()
		}
	}
	x.roots = next
	x.nudge()
}

// nudge has run look again at what is due.
func (x *nameIndex) nudge() {
	select {
	case x.wake <- struct{}{}:
	default:
	}
}

func (x *nameIndex) root(volume string) *indexRoot {
	x.mu.RLock()
	defer x.mu.RUnlock()
	return x.roots[volume]
}

// run walks the volumes, one at a time. One whose disk no longer answers holds up no other.
func (x *nameIndex) run(ctx context.Context) {
	var walks sync.WaitGroup
	for ctx.Err() == nil {
		r, delay := x.next()
		if r != nil {
			walks.Add(1)
			go func() {
				defer walks.Done()
				x.walk(ctx, r)
				x.mu.Lock()
				r.busy = false
				x.mu.Unlock()
				x.nudge()
			}()
			continue
		}
		select {
		case <-ctx.Done():
		case <-time.After(delay):
		case <-x.wake:
		}
	}
	ended := make(chan struct{})
	go func() { walks.Wait(); close(ended) }()
	select {
	case <-ended:
	case <-time.After(2 * time.Second):
	}
}

// next is the volume to walk now, or how long there is none.
func (x *nameIndex) next() (*indexRoot, time.Duration) {
	x.mu.Lock()
	defer x.mu.Unlock()
	now := time.Now()
	var next *indexRoot
	for _, r := range x.roots {
		if r.busy {
			if quiet := now.Sub(time.UnixMilli(r.beat.Load())); quiet < stuckAfter {
				return nil, stuckAfter - quiet
			}
			continue
		}
		if !r.away && (next == nil || r.due.Before(next.due)) {
			next = r
		}
	}
	if next == nil {
		return nil, walkInterval
	}
	if delay := next.due.Sub(now); delay > 0 {
		return nil, delay
	}
	next.busy = true
	next.beat.Store(now.UnixMilli())
	return next, 0
}

func (x *nameIndex) walk(ctx context.Context, r *indexRoot) {
	again := walkInterval
	defer func() {
		x.mu.Lock()
		r.due = time.Now().Add(again)
		x.mu.Unlock()
	}()
	// An unmounted volume leaves an empty folder: what is known of it stays for when it is back.
	if !mountPoints()(r.folder) {
		again = mountInterval
		return
	}
	r.mu.Lock()
	r.generation++
	r.walking = true
	s := &reading{x: x, r: r, ctx: ctx, old: !r.ready, all: r.count > 0}
	r.mu.Unlock()
	err := s.volume()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.walking = false
	if r.dropped || ctx.Err() != nil {
		return
	}
	if err == nil {
		err = s.failed
		// Writes during the walk mark their ancestors in this generation too.
		for i, e := range r.entries {
			if e.length != 0 && e.generation != r.generation && !s.keeps(e.parent) {
				r.drop(uint32(i))
				x.total.Add(-1)
			}
		}
		r.compact()
		if r.patches == 0 { // (a patch knows folders by their slots)
			r.shrink()
		}
		r.ready = true
	}
	if err != nil {
		x.log.Warn("Drive could not read all of a folder for its index", "error", err)
	}
}

// Each component is opened relative to an already checked directory. Never
// follow a link, even if an entry changes between reading and opening it.
func openChild(dir *os.File, name string, dev uint64) (*os.File, error) {
	fd, err := unix.Openat(int(dir.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	child := os.NewFile(uintptr(fd), name)
	var st unix.Stat_t
	if err = unix.Fstat(fd, &st); err != nil || st.Dev != dev {
		child.Close()
		if err == nil {
			err = unix.EXDEV
		}
		return nil, err
	}
	return child, nil
}

// statAt asks the disk about a name in a folder (a variable for the tests: a disk that fails, or never answers).
var statAt = unix.Fstatat

// visibleStat looks at a name in a folder, never through a link. ok: it is there, on the same file system, and the pages
// would list it. err: the disk did not say.
func visibleStat(dir *os.File, name string, dev uint64) (st unix.Stat_t, ok bool, err error) {
	if !shown(name) || !validName(name) {
		return st, false, nil
	}
	if err = statAt(int(dir.Fd()), name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		if errors.Is(err, unix.ENOENT) {
			err = nil
		}
		return st, false, err
	}
	kind := st.Mode & unix.S_IFMT
	return st, st.Dev == dev && (kind == unix.S_IFREG || kind == unix.S_IFDIR), nil
}

func folderStat(st unix.Stat_t) bool { return st.Mode&unix.S_IFMT == unix.S_IFDIR }

// openVolume opens the top of a volume anew: a request may still hold one that another has replaced.
func openVolume(folder string) (*os.File, uint64, error) {
	fd, err := unix.Open(folder, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_DIRECTORY, 0)
	if err != nil {
		return nil, 0, err
	}
	dir := os.NewFile(uintptr(fd), folder)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		dir.Close()
		return nil, 0, err
	}
	return dir, st.Dev, nil
}

// notThere is whether a folder could not be opened or read because it is gone, or is no folder of this volume now.
func notThere(err error) bool {
	return errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV)
}

var errIndexFull = errors.New("Drive index full")

// reading takes a volume, or what is at one path of it, from the disk into the index.
type reading struct {
	x   *nameIndex
	r   *indexRoot
	ctx context.Context
	dev uint64
	// old: what it finds is not new, so its own date says when it came.
	old bool
	// all: a full index still goes on, so that what is in it already is met.
	all bool
	// met are the entries met, by slot, for a folder that was in the index before (nil: nobody asks).
	met map[uint32]uint32
	// kept are the folders that were not read, by slot: what is known of them stays. failed is why one could not be, the
	// first time.
	kept   map[uint32]uint32
	failed error
}

func (s *reading) keep(id, serial uint32, err error) {
	if s.failed == nil {
		s.failed = err
	}
	s.stay(id, serial)
}

func (s *reading) stay(id, serial uint32) {
	if s.kept == nil {
		s.kept = map[uint32]uint32{}
	}
	s.kept[id] = serial
}

// keeps is whether a folder, or one above it, was not read.
func (s *reading) keeps(id uint32) bool {
	for ; len(s.kept) > 0 && id != 0; id = s.r.entries[id].parent {
		if serial, ok := s.kept[id]; ok && s.r.currentDir(id, serial) {
			return true
		}
	}
	return false
}

// record puts an entry in the index as the disk has it. 0: there is no more room.
func (s *reading) record(parent uint32, name string, st unix.Stat_t) uint32 {
	r, x := s.r, s.x
	id := r.child(parent, name)
	dir := folderStat(st)
	modified := time.Unix(st.Mtim.Sec, st.Mtim.Nsec).UnixMilli()
	now := time.Now().UnixMilli()
	if id != 0 {
		e := &r.entries[id]
		if e.dir == dir {
			if !dir {
				if !s.old && (e.modified != modified || e.size != st.Size) {
					e.seen = now // (another version, whatever its date)
				}
				e.size = st.Size
			}
			e.modified, e.generation = modified, r.generation
			return id
		}
		x.erase(r, id)
	}
	if x.total.Load() >= int64(x.limit) {
		if x.warned.CompareAndSwap(false, true) {
			x.log.Warn("Drive search index is full", "limit", x.limit)
		}
		return 0
	}
	seen := now
	if s.old {
		seen = min(seen, modified) // (a file dated in the future has not come later than now)
	}
	size := st.Size
	if dir {
		size = 0
	}
	x.total.Add(1)
	return r.add(parent, name, dir, size, modified, seen)
}

// erase takes an entry out, with all that is in it.
func (x *nameIndex) erase(r *indexRoot, id uint32) {
	before := r.count
	r.remove(id)
	r.compact()
	x.total.Add(int64(r.count - before))
}

// taken is a folder that was taken in: its slot, and which folder it was on the disk.
type taken struct {
	id, serial uint32
	inode      uint64
}

// take takes in one name of an open folder. The disk is asked without the lock: when the index was told of a change
// meanwhile, the answer may be older than it, and the disk is asked again. inside is a folder to go on into (nil: it is none). An error
// ends the reading of this one, and all but errFolderGone of the rest.
func (s *reading) take(dir *os.File, parent, serial uint32, name string) (inside *taken, err error) {
	r := s.r
	for {
		if s.ctx.Err() != nil {
			return nil, s.ctx.Err()
		}
		r.mu.RLock()
		before := r.changes
		r.mu.RUnlock()
		st, ok, err := visibleStat(dir, name, s.dev)
		r.beat.Store(time.Now().UnixMilli())
		r.mu.Lock()
		if r.dropped || !r.currentDir(parent, serial) {
			r.mu.Unlock()
			return nil, errFolderGone
		}
		if r.changes != before {
			r.mu.Unlock()
			continue
		}
		defer r.mu.Unlock()
		if err != nil {
			if id := r.child(parent, name); id != 0 {
				r.entries[id].generation = r.generation
				s.keep(id, r.entries[id].serial, err)
			}
			return nil, nil
		}
		if !ok {
			return nil, nil
		}
		// A patch can span the start of a scheduled walk. Keep its
		// ancestors alive with it, even if the walk has passed this path.
		for i := parent; i != 0 && r.entries[i].generation != r.generation; i = r.entries[i].parent {
			r.entries[i].generation = r.generation
		}
		id := s.record(parent, name, st)
		if id == 0 {
			if s.all {
				return nil, nil
			}
			return nil, errIndexFull
		}
		if s.met != nil {
			s.met[id] = r.entries[id].serial
		}
		if !r.entries[id].dir {
			return nil, nil
		}
		return &taken{id, r.entries[id].serial, st.Ino}, nil
	}
}

// other is told of a folder that was taken in and is not at its name any more: it was renamed, or it is gone, before it
// could be opened. What the index has of a folder read before stays for whoever tells of the rename, or for the next
// reading. Of one that was not, nothing is known: it is read where it is now, or once that is told.
func (s *reading) other(parent uint32, name string, folder *taken) {
	r := s.r
	r.mu.Lock()
	if r.dropped || !r.currentDir(folder.id, folder.serial) {
		r.mu.Unlock()
		return
	}
	e, now := r.entries[folder.id], ""
	switch {
	case r.ready && e.size > 0:
		s.stay(folder.id, folder.serial)
	case e.parent != parent || string(r.name(e)) != name:
		now = r.path(folder.id)
	default:
		s.x.erase(r, folder.id)
	}
	r.mu.Unlock()
	if now != "" {
		s.x.take(r.folder, now, s.old)
	}
}

// errFolderGone ends the reading of one folder: the index no longer has it.
var errFolderGone = errors.New("the folder is no longer in the index")

// folder reads an open folder, and what is in it. The index is asked about it again at each name: a rename or delete
// meanwhile must not put anything beneath a slot another folder may have by now.
func (s *reading) folder(dir *os.File, parent, serial uint32) error {
	for {
		names, readErr := dir.Readdirnames(128)
		for _, name := range names {
			inside, err := s.take(dir, parent, serial, name)
			if errors.Is(err, errFolderGone) {
				return nil
			}
			if err != nil {
				return err
			}
			if inside == nil {
				continue
			}
			child, err := openChild(dir, name, s.dev)
			if err != nil {
				if notThere(err) {
					s.other(parent, name, inside)
				} else {
					s.keep(inside.id, inside.serial, err)
				}
				continue
			}
			var st unix.Stat_t
			if err := unix.Fstat(int(child.Fd()), &st); err != nil || st.Ino != inside.inode {
				child.Close()
				s.other(parent, name, inside)
				continue
			}
			err = s.folder(child, inside.id, inside.serial)
			child.Close()
			if err != nil {
				return err
			}
		}
		switch {
		case readErr == nil:
		case readErr == io.EOF || parent != 0 && notThere(readErr):
			return nil
		case parent != 0:
			s.keep(parent, serial, readErr)
			return nil
		default:
			return readErr
		}
	}
}

// volume reads all of the volume.
func (s *reading) volume() error {
	dir, dev, err := openVolume(s.r.folder)
	if err != nil {
		return err
	}
	defer dir.Close()
	s.dev = dev
	return s.ended(s.folder(dir, 0, 0))
}

func (s *reading) ended(err error) error {
	if errors.Is(err, errIndexFull) {
		return nil
	}
	return err
}

// at takes in what is at a path, and the folders above it. dir is the folder there, open, if it is one, and known
// whether the index had anything in it.
func (s *reading) at(rel string) (dir *os.File, id, serial uint32, known bool, err error) {
	names := strings.Split(rel, "/")
	r := s.r
	for {
		r.mu.RLock()
		before := r.changes
		r.mu.RUnlock()
		var sts []unix.Stat_t
		dir, dev, err := openVolume(r.folder)
		if err != nil {
			return nil, 0, 0, false, err
		}
		s.dev = dev
		for _, name := range names {
			st, ok, err := visibleStat(dir, name, dev)
			if err != nil {
				dir.Close()
				return nil, 0, 0, false, err
			}
			if !ok {
				break
			}
			if !folderStat(st) {
				sts = append(sts, st)
				break
			}
			child, err := openChild(dir, name, dev)
			if err != nil {
				if notThere(err) {
					break
				}
				dir.Close()
				return nil, 0, 0, false, err
			}
			sts = append(sts, st)
			dir.Close()
			dir = child
		}
		r.mu.Lock()
		if r.changes != before && !r.dropped {
			r.mu.Unlock()
			dir.Close()
			continue
		}
		there := s.put(names, sts, &id, &known)
		if there {
			serial = r.entries[id].serial
			there = r.entries[id].dir
		}
		r.mu.Unlock()
		if !there {
			dir.Close()
			return nil, 0, 0, false, nil
		}
		return dir, id, serial, known, nil
	}
}

// put records what was found of a path: all of it, or as far as it goes, and then what the index has there is gone.
func (s *reading) put(names []string, sts []unix.Stat_t, id *uint32, known *bool) bool {
	r := s.r
	if r.dropped {
		return false
	}
	var parent uint32
	for i, st := range sts {
		if i == len(names)-1 {
			was := r.child(parent, names[i])
			*known = was != 0 && r.entries[was].dir && r.entries[was].size > 0
		}
		if parent = s.record(parent, names[i], st); parent == 0 {
			return false
		}
	}
	if len(sts) < len(names) {
		if gone := r.child(parent, names[len(sts)]); gone != 0 {
			s.x.erase(r, gone)
		}
		return false
	}
	*id = parent
	return true
}

// path reads what is at a path. What the index has of a folder there stays as it is, with when it came, unless the
// disk says otherwise.
func (s *reading) path(rel string) error {
	dir, id, serial, known, err := s.at(rel)
	if dir == nil {
		return err
	}
	defer dir.Close()
	if known {
		s.met = map[uint32]uint32{}
	}
	if err := s.folder(dir, id, serial); err != nil {
		return s.ended(err)
	}
	if known {
		for _, rel := range s.missed(id, serial) {
			dir, _, _, _, err := s.at(rel)
			if err != nil && s.failed == nil {
				s.failed = err
			}
			if dir != nil {
				dir.Close()
			}
		}
	}
	return s.failed
}

// missed are the paths of what the index has in a folder and the reading of it did not meet: not there any more, or
// come since.
func (s *reading) missed(top, serial uint32) []string {
	r := s.r
	r.mu.RLock()
	defer r.mu.RUnlock()
	met := func(id uint32) bool {
		serial, ok := s.met[id]
		return ok && int(id) < len(r.entries) && r.entries[id].serial == serial
	}
	if !r.currentDir(top, serial) {
		return nil
	}
	var paths []string
	for i, e := range r.entries {
		if e.length != 0 && !met(uint32(i)) && (e.parent == top || e.parent != 0 && met(e.parent)) && !s.keeps(e.parent) {
			paths = append(paths, r.path(uint32(i)))
		}
	}
	return paths
}

// patch takes in what is at a path of a volume now, after one of Drive's own changes there.
func (x *nameIndex) patch(volume, rel string) { x.take(volume, rel, false) }

// restored is patch for what was in Drive before: its own dates say when it came.
func (x *nameIndex) restored(volume, rel string) { x.take(volume, rel, true) }

func (x *nameIndex) take(volume, rel string, old bool) {
	r := x.root(volume)
	if r == nil || rel == "" || rel == "." {
		return
	}
	r.mu.Lock()
	r.changes++
	r.patches++
	r.mu.Unlock()
	r.within(patchWait, &r.late, func() {
		s := &reading{x: x, r: r, ctx: context.Background(), old: old}
		if err := s.path(rel); err != nil {
			x.log.Warn("Drive could not index a change", "error", err)
		}
		r.mu.Lock()
		r.patches--
		r.mu.Unlock()
	})
}

// within does what asks the disk, and waits for it only so long. false: it goes on alone, and owed counts it until its end.
func (r *indexRoot) within(wait time.Duration, owed *int, do func()) bool {
	ended, waited, late := make(chan struct{}), true, false
	go func() {
		defer close(ended)
		do()
		r.mu.Lock()
		defer r.mu.Unlock()
		if waited = false; late {
			*owed--
		}
	}()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ended:
		return true
	case <-timer.C:
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if waited {
		late = true
		*owed++
	}
	return !late
}

// ask is within for a request that only looks. It asks nothing of a disk that owes too many an answer.
func (r *indexRoot) ask(do func()) bool {
	r.mu.RLock()
	hangs := r.asks >= asksMost
	r.mu.RUnlock()
	return !hangs && r.within(askWait, &r.asks, do)
}

// askAll asks the disks of some volumes at once. silent are the volumes that did not answer in time: what look does on them
// may still go on.
func (x *nameIndex) askAll(volumes []string, look func(volume string)) (silent []string) {
	var mu sync.Mutex
	var asked sync.WaitGroup
	for _, volume := range volumes {
		asked.Go(func() {
			if r := x.root(volume); r != nil && r.ask(func() { look(volume) }) {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			silent = append(silent, volume)
		})
	}
	asked.Wait()
	return silent
}

// known is what the index has at a path of a volume. sure: it would have what is there.
func (x *nameIndex) known(volume, rel string) (e indexEntry, ok, sure bool) {
	r := x.root(volume)
	if r == nil {
		return e, false, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	if id := r.lookup(rel); id != 0 {
		return r.entries[id], true, true
	}
	return e, false, r.ready
}

// placeOf is where an open file is in a volume now.
func (x *nameIndex) placeOf(volume string, file *os.File) (string, bool) {
	at, err := whereIs(file)
	if err != nil {
		return "", false
	}
	return strings.CutPrefix(at, volume+"/")
}

// moved follows a rename. On one volume the entries stay the ones they are, with the time each was first seen: a
// folder given another name does not fill Recent with what is in it.
func (x *nameIndex) moved(volume, from, toVolume, toRel string) {
	old := false
	if to := x.root(toVolume); to != nil {
		if volume == toVolume && to.follow(x, from, toRel) {
			return
		}
		// Until the first walk is over, what the index does not know is no news.
		to.mu.RLock()
		old = !to.ready
		to.mu.RUnlock()
	}
	x.patch(volume, from)
	x.take(toVolume, toRel, old)
}

// follow gives an entry its new place. false: the disk must be asked.
func (r *indexRoot) follow(x *nameIndex, from, to string) bool {
	for _, name := range strings.Split(to, "/") {
		if !shown(name) || !validName(name) {
			return false
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	above, name := path.Split(to)
	above = strings.TrimSuffix(above, "/")
	id, parent := r.lookup(from), r.lookup(above)
	if r.dropped || id == 0 || above != "" && (parent == 0 || !r.entries[parent].dir) || r.below(parent, id) {
		return false
	}
	r.changes++
	whole := true
	if there := r.child(parent, name); there != 0 && there != id {
		if r.below(id, there) {
			return false
		}
		// A folder never goes over one with something in it: that was put there after the rename.
		whole = !r.entries[there].dir || r.entries[there].size == 0
		x.erase(r, there)
	}
	r.relink(id, parent, name)
	if r.walking {
		// The walk may be past the new place, or have been at neither: it must not take what is here for gone.
		for i := parent; i != 0; i = r.entries[i].parent {
			r.entries[i].generation = r.generation
		}
		for i, e := range r.entries {
			if e.length != 0 && r.below(uint32(i), id) {
				r.entries[i].generation = r.generation
			}
		}
	}
	r.compact()
	return whole
}
