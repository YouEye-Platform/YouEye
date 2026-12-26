package drive

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Sharing from a Home. A person shares a folder or a file of their Home with people at home, to view or to edit; it
// stays where it is, theirs, on their limit. Who may see what is in shares.json beside the device store, and the item
// carries the share's id in an extended attribute, the mark: a share is served only while the item at its path has its
// mark, and one the owner moved is found again by it. So a share is never of something that merely has an old name.

const (
	sharesSchema = "youeye.drive.shares.v1"
	// shareMark is the attribute on a shared item. The owner's own computers can see and set it in their Home, as any
	// extended attribute; no one else can, and it says nothing without the record.
	shareMark = "user.youeye.share"
	// sharesMax is how many shares a person may have.
	sharesMax = 500
)

// What bounds the search of a Home for marks, and how long a request waits for it (variables for the tests).
var (
	shareWalkMax   = 200_000
	shareWalkEvery = 5 * time.Minute
	shareWalkWait  = 3 * time.Second
)

// The levels a share gives, and how a share stands.
const (
	levelNone = "none"
	levelView = "view"
	levelEdit = "edit"

	shareServed      = "served"
	shareNotFound    = "not_found"
	shareTwice       = "twice"
	shareUnavailable = "unavailable"
)

var (
	errShareLink   = &apiError{http.StatusBadRequest, "link"}
	errShareNoOne  = &apiError{http.StatusBadRequest, "no_one"}
	errSharePerson = &apiError{http.StatusBadRequest, "no_person"}
	errShareLimit  = &apiError{http.StatusConflict, "too_many_shares"}
)

// Share is one item of one person's Home, and who may see it.
type Share struct {
	ID    string `json:"id"`
	Owner string `json:"owner"`
	// Path is where it is in the owner's Home, as last known; Kind is "folder" or "file".
	Path string `json:"path"`
	Kind string `json:"kind"`
	// Everyone is what everyone in Drive may do (people added later too): "none", "view" or "edit". People are the levels
	// of single people; a person has the higher of the two.
	Everyone string            `json:"everyone"`
	People   map[string]string `json:"people"`
	Created  time.Time         `json:"created"`
	Changed  time.Time         `json:"changed"`
	// Twice: two items carry its mark (a copy made with its attributes), so nobody can say which was shared.
	Twice bool `json:"twice,omitempty"`
	// Away is set while someone who saves the file has renamed it away (saves.go).
	Away *ShareAway `json:"away,omitempty"`
	// Number tells it from its owner's other shares of the same name, in their folder of Shared with me (nameShares).
	Number int `json:"number,omitempty"`
	// Stale is since when an old version of the file may still have its mark: the share went on with a new one, and nobody
	// saw where the old one went (shares_watch.go).
	Stale *time.Time `json:"stale,omitempty"`
}

// level is what a person in Drive may do with a share of someone else's: "view", "edit" or "".
func (s Share) level(person string) string {
	if person == s.Owner {
		return ""
	}
	own := s.People[person]
	switch {
	case own == levelEdit || s.Everyone == levelEdit:
		return levelEdit
	case own == levelView || s.Everyone == levelView:
		return levelView
	}
	return ""
}

func (s Share) name() string { return path.Base(s.Path) }

// shown is its name in its owner's folder of Shared with me: with its number, a file's before the extension.
func (s Share) shown() string {
	if s.Number < 2 {
		return s.name()
	}
	return numbered(s.name(), s.Number, s.Kind == "folder")
}

// endedKeep is how long a name in an owner's folder of Shared with me goes to nothing else once its share ended or its
// item got another name: a program may still have the document open that was there.
const endedKeep = 24 * time.Hour

// endedName is such a name (in small letters) and the share that had it, which may have it back. When the share ended,
// Path is where its item was: what is shared there again has the name back too, but nothing that was shared already.
type endedName struct {
	Owner string    `json:"owner"`
	Name  string    `json:"name"`
	Share string    `json:"share"`
	Path  string    `json:"path,omitempty"`
	At    time.Time `json:"at"`
}

// endedNames adds the names that before had and next has not to those that ended.
func endedNames(ended []endedName, before, next []Share, now time.Time) []endedName {
	names := map[string]string{}
	for _, s := range next {
		names[s.ID] = s.name()
	}
	var out []endedName
	for _, s := range before {
		if name, there := names[s.ID]; !there || name != s.name() {
			e := endedName{Owner: s.Owner, Name: strings.ToLower(s.shown()), Share: s.ID, At: now}
			if !there {
				e.Path = s.Path
			}
			out = append(out, e)
		}
	}
	for _, e := range ended { // (the latest first)
		if len(out) < 2*sharesMax && now.Sub(e.At).Abs() < endedKeep &&
			!slices.ContainsFunc(out, func(o endedName) bool { return o.Owner == e.Owner && o.Name == e.Name }) {
			out = append(out, e)
		}
	}
	return out
}

// nameShares numbers the shares of one owner that have equal names (without case). A share keeps its number while its
// item keeps its name, whatever else is shared or stops being shared, and a name that ended is not another's for
// endedKeep: a program that saves under a name it opened must not meet another file there.
func nameShares(all, before []Share, ended []endedName) {
	was := map[string]string{}
	for _, s := range before {
		was[s.ID] = s.name()
	}
	taken := map[string]bool{}
	key := func(s Share) string { return s.Owner + "\x00" + strings.ToLower(s.shown()) }
	for i, s := range all {
		if name, known := was[s.ID]; s.Number > 0 && (!known || name == s.name()) && !taken[key(s)] {
			taken[key(s)] = true
		} else {
			all[i].Number = 0
		}
	}
	held := func(s Share) bool {
		name := strings.ToLower(s.shown())
		return slices.ContainsFunc(ended, func(e endedName) bool {
			_, known := was[s.ID]
			return e.Owner == s.Owner && e.Name == name && e.Share != s.ID && (known || e.Path != s.Path)
		})
	}
	for i := range all {
		if all[i].Number > 0 {
			continue
		}
		for all[i].Number = 1; taken[key(all[i])] || held(all[i]); {
			all[i].Number++
		}
		taken[key(all[i])] = true
	}
}

func (s Share) valid() bool {
	if !validID(s.ID) || s.Owner == "" || s.Kind != "folder" && s.Kind != "file" || checkRel(s.Path) != nil ||
		s.Everyone != levelNone && s.Everyone != levelView && s.Everyone != levelEdit {
		return false
	}
	if s.Away != nil && (s.Kind != "file" || checkRel(s.Away.As) != nil || !validName(s.Away.By)) {
		return false
	}
	for _, l := range s.People {
		if l != levelView && l != levelEdit {
			return false
		}
	}
	return true
}

type sharesFile struct {
	Schema string  `json:"schema"`
	Shares []Share `json:"shares"`
	// Ended are the names nothing else gets for a while.
	Ended []endedName `json:"ended,omitempty"`
}

// shareStore keeps the shares. A Share in it is never changed in place, so what it hands out may be read freely.
type shareStore struct {
	path string
	log  *slog.Logger
	// touched hears of a shared file that came to a place in a Home, or left it (nil: nobody asks).
	touched func(volume, rel string)

	mu     sync.Mutex
	shares []Share
	ended  []endedName
	walks  map[string]*shareWalk // by owner
	// making has a lock for each owner, held while one of their shares is made or changed, from the look at the item's
	// mark to the record.
	making map[string]*sync.Mutex

	// For the watch over shared files (shares_watch.go). went has the names that shared files were given over SMB or
	// WebDAV, by share. changed says that shares changed.
	went    map[string]string
	changed chan struct{}
	// took are the shared files Drive itself took from their names (taking), by share.
	took map[string]*tookAway
}

// lock takes an owner's lock, and answers what gives it back.
func (s *shareStore) lock(owner string) func() {
	s.mu.Lock()
	l := s.making[owner]
	if l == nil {
		l = &sync.Mutex{}
		s.making[owner] = l
	}
	s.mu.Unlock()
	l.Lock()
	return l.Unlock
}

// lockShare is lock for the owner of a share.
func (s *shareStore) lockShare(id string) func() {
	share, _ := s.get(id) // (whose it is never changes)
	return s.lock(share.Owner)
}

// shareWalk is the latest search of a Home for marks.
type shareWalk struct {
	at   time.Time
	done chan struct{}
	// want are folders it looks for by which they are on the disk, and folders where it found them (once done).
	want    map[dirID]bool
	folders map[dirID]string
}

// openShares reads the shares. A file that can't be read is put aside: Drive runs on without shares, and nothing is
// written over them.
func openShares(file string, log *slog.Logger) *shareStore {
	s := &shareStore{path: file, log: log, walks: map[string]*shareWalk{}, making: map[string]*sync.Mutex{},
		went: map[string]string{}, changed: make(chan struct{}, 1), took: map[string]*tookAway{}}
	raw, err := readNoFollow(file)
	if errors.Is(err, os.ErrNotExist) {
		return s
	}
	var data sharesFile
	if err == nil {
		err = json.Unmarshal(raw, &data)
	}
	if err == nil && data.Schema != sharesSchema {
		err = fmt.Errorf("its schema is %q", data.Schema)
	}
	if err != nil {
		aside := file + ".unreadable"
		log.Error("the shares can't be read; the file is put aside and nothing is shared", "aside", aside, "error", err, "kept", os.Rename(file, aside) == nil)
		return s
	}
	for _, share := range data.Shares {
		if share.valid() {
			s.shares = append(s.shares, share)
		} else {
			log.Warn("a share that makes no sense is left out", "share", share.ID)
		}
	}
	s.ended = data.Ended
	nameShares(s.shares, nil, s.ended)
	return s
}

func readNoFollow(file string) ([]byte, error) {
	f, err := os.OpenFile(file, os.O_RDONLY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

// change replaces the shares by what edit makes of a copy of them, once that is on disk.
func (s *shareStore) change(edit func([]Share) []Share) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := edit(slices.Clone(s.shares))
	if next == nil {
		next = []Share{}
	}
	ended := endedNames(s.ended, s.shares, next, time.Now().UTC())
	nameShares(next, s.shares, ended)
	raw, err := json.MarshalIndent(sharesFile{Schema: sharesSchema, Shares: next, Ended: ended}, "", " ")
	if err != nil {
		return err
	}
	if err := writeFileSync(s.path, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	places := map[string]string{}
	for _, share := range next {
		places[share.ID] = share.Path
	}
	maps.DeleteFunc(s.went, func(id, _ string) bool { return places[id] == "" })
	maps.DeleteFunc(s.took, func(id string, _ *tookAway) bool { return places[id] == "" })
	s.shares, s.ended = next, ended
	s.tell()
	return nil
}

func (s *shareStore) list(keep func(Share) bool) []Share {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Share
	for _, share := range s.shares {
		if keep(share) {
			out = append(out, share)
		}
	}
	return out
}

func (s *shareStore) of(owner string) []Share {
	return s.list(func(share Share) bool { return share.Owner == owner })
}

// with are the shares a person has from the people in Drive now, by id.
func (s *shareStore) with(c *Config, person string) []Share {
	out := s.list(func(share Share) bool {
		_, here := c.Person(share.Owner)
		return here && share.level(person) != ""
	})
	slices.SortFunc(out, func(a, b Share) int { return strings.Compare(a.ID, b.ID) })
	return out
}

func (s *shareStore) get(id string) (Share, bool) {
	found := s.list(func(share Share) bool { return share.ID == id })
	if len(found) == 0 {
		return Share{}, false
	}
	return found[0], true
}

// edit changes a share as it is now, whatever else changed it since the caller looked, and answers what it is then.
func (s *shareStore) edit(id string, with func(*Share)) (Share, error) {
	var now Share
	err := os.ErrNotExist
	if failed := s.change(func(all []Share) []Share {
		if i := slices.IndexFunc(all, func(o Share) bool { return o.ID == id }); i >= 0 {
			with(&all[i])
			now, err = all[i], nil
		}
		return all
	}); failed != nil {
		return Share{}, failed
	}
	return now, err
}

func (s *shareStore) remove(id string) error {
	return s.change(func(all []Share) []Share {
		return slices.DeleteFunc(all, func(o Share) bool { return o.ID == id })
	})
}

// moved follows a rename Drive itself made in a Home: the item, and what is shared inside it. step: it may be one of a
// program's save (renamedBy). A name no share can have
// (a control character in it) is not followed: the share is not found until its item has another.
func (s *shareStore) moved(owner, from, to string, step bool) {
	s.follows(owner, from, to, func(Share) bool { return true }, func(id string) {
		if !step {
			delete(s.went, id)
		}
	})
}

// relocate follows a rename of a folder that a computer made, for the shares in it that are of that folder.
func (s *shareStore) relocate(owner, from, to string, of func(Share) bool) {
	s.follows(owner, from, to, of, func(id string) {
		if at := s.went[id]; at != "" && under(at, from) {
			s.went[id] = to + strings.TrimPrefix(at, from) // (a save may be under way in it)
		}
	})
}

// follows changes the records of an item and of what is shared inside it; then is told of each, under mu.
func (s *shareStore) follows(owner, from, to string, of func(Share) bool, then func(id string)) {
	at := func(share Share) (string, bool) {
		if share.Owner != owner || !under(share.Path, from) {
			return "", false
		}
		at := to + strings.TrimPrefix(share.Path, from)
		return at, checkRel(at) == nil
	}
	if s == nil {
		return
	}
	is := map[string]string{} // (where they are now, asked before the change)
	for _, share := range s.list(func(share Share) bool { _, ok := at(share); return ok }) {
		if of(share) {
			is[share.ID] = share.Path
		}
	}
	if len(is) == 0 {
		return
	}
	if err := s.change(func(all []Share) []Share {
		for i := range all {
			if to, ok := at(all[i]); ok && is[all[i].ID] == all[i].Path {
				all[i].Path = to
				then(all[i].ID)
			}
		}
		return all
	}); err != nil {
		s.log.Warn("where a shared item went is not saved; it is found again by its mark", "error", err)
	}
}

// reload drops what a config leaves without anyone: the shares of owners gone for good, and recipients who are. A
// person who is being removed (in keep) keeps both, unserved, in case they are restored.
func (s *shareStore) reload(c *Config) {
	if s == nil || len(c.People) == 0 {
		return // (a box not set up yet, or people nobody could read)
	}
	known := map[string]bool{}
	for _, p := range c.People {
		known[p.ID] = true
	}
	for _, id := range c.Keep {
		known[id] = true
	}
	now := time.Now()
	for _, share := range s.list(func(share Share) bool { return share.Away != nil }) {
		s.settle(c, share.ID, now) // a file someone who is gone had renamed away goes back first
	}
	stale := func(share Share) bool {
		for id := range share.People {
			if !known[id] {
				return true
			}
		}
		return !known[share.Owner]
	}
	if len(s.list(stale)) == 0 {
		return
	}
	if err := s.change(func(all []Share) []Share {
		var kept []Share
		for _, share := range all {
			if stale(share) {
				people := maps.Clone(share.People)
				maps.DeleteFunc(people, func(id, _ string) bool { return !known[id] })
				share.People = people
				if !known[share.Owner] || len(people) == 0 && share.Everyone == levelNone && share.Away == nil {
					continue
				}
			}
			kept = append(kept, share)
		}
		return kept
	}); err != nil {
		s.log.Warn("the shares of people no longer on the box are not removed yet", "error", err)
	}
}

// sharedItem is a share's item opened: the owner's Home, and the shared folder itself, or a shared file's folder.
type sharedItem struct {
	owner     Person
	home, dir *os.Root
	info      os.FileInfo
}

func (i *sharedItem) close() {
	if i != nil {
		_ = i.home.Close()
		_ = i.dir.Close()
	}
}

// openItem opens an item in a Home, never through a link, and reads its mark.
func openItem(home *os.Root, rel string) (f *os.File, mark string, err error) {
	top, err := home.Open(".")
	if err != nil {
		return nil, "", err
	}
	defer top.Close()
	fd, err := unix.Openat2(int(top.Fd()), rel, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS})
	if err != nil {
		return nil, "", &os.PathError{Op: "open", Path: rel, Err: err}
	}
	f = os.NewFile(uintptr(fd), rel)
	var buf [64]byte
	n, err := unix.Fgetxattr(fd, shareMark, buf[:])
	if err != nil {
		n = 0 // (none, or none a share has)
	}
	return f, string(buf[:n]), nil
}

func itemKind(info os.FileInfo) string {
	switch {
	case info.IsDir():
		return "folder"
	case info.Mode().IsRegular():
		return "file"
	}
	return ""
}

// openHome opens a person's Home when it is here: none for one whose storage is away or that is not mounted.
func openHome(c *Config, id string) (Person, *os.Root) {
	p, ok := c.Person(id)
	if !ok || !p.Home || !p.available() || !mountPoints()(HomePath(id)) {
		return p, nil
	}
	home, err := os.OpenRoot(HomePath(id))
	if err != nil {
		return p, nil
	}
	return p, home
}

// openShare opens a share's item if what is at its path is what was shared. search looks for it in the owner's Home
// when it is not (at most every shareWalkEvery).
func (s *shareStore) openShare(c *Config, share Share, search bool) (*sharedItem, string) {
	if share.Away != nil && share.overdue(c, time.Now()) {
		s.settle(c, share.ID, time.Now())
		if now, ok := s.get(share.ID); ok {
			share = now
		}
	}
	owner, home := openHome(c, share.Owner)
	if home == nil {
		return nil, shareUnavailable
	}
	item, state := openMarked(owner, home, share)
	if state == shareServed {
		return item, state
	}
	if search && share.Away == nil && s.search(owner) {
		if now, ok := s.get(share.ID); ok && (now.Path != share.Path || now.Twice != share.Twice) {
			if item, state = openMarked(owner, home, now); state == shareServed {
				return item, state
			}
		}
	}
	_ = home.Close()
	return nil, state
}

func openMarked(owner Person, home *os.Root, share Share) (*sharedItem, string) {
	if share.Twice {
		return nil, shareTwice
	}
	f, mark, err := openItem(home, share.Path)
	if err != nil {
		return nil, shareNotFound
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || mark != share.ID || itemKind(info) != share.Kind {
		return nil, shareNotFound
	}
	dir := f
	if share.Kind == "file" {
		top, err := home.Open(".")
		if err != nil {
			return nil, shareNotFound
		}
		defer top.Close()
		if dir, err = openBeneath(top, path.Dir(share.Path)); err != nil {
			return nil, shareNotFound
		}
		defer dir.Close()
	}
	root, err := os.OpenRoot(fmt.Sprintf("/proc/self/fd/%d", dir.Fd()))
	if err != nil {
		return nil, shareNotFound
	}
	if share.Kind == "file" {
		if there, err := root.Lstat(share.name()); err != nil || !os.SameFile(there, info) {
			_ = root.Close()
			return nil, shareNotFound
		}
	}
	return &sharedItem{owner: owner, home: home, dir: root, info: info}, shareServed
}

// search looks through a Home for the marks of its owner's shares, unless one did a moment ago. It answers true when
// one ended while it waited: a big Home's goes on, and the next request finds what it found.
func (s *shareStore) search(owner Person) bool {
	w := s.searchFrom(owner, time.Now().Add(-shareWalkEvery), nil)
	if w == nil {
		return false
	}
	// Counted from the search's start: many shares of one big Home wait for it together, not one after the other.
	select {
	case <-w.done:
		return true
	case <-time.After(time.Until(w.at.Add(shareWalkWait))):
		return false
	}
}

// searchFrom starts a search unless the latest began after since, and answers the one under way (nil: none). It looks for
// some folders too (want), and says when it is over if there are any.
func (s *shareStore) searchFrom(owner Person, since time.Time, want map[dirID]bool) *shareWalk {
	s.mu.Lock()
	defer s.mu.Unlock()
	w := s.walks[owner.ID]
	running := false
	if w != nil {
		select {
		case <-w.done:
		default:
			running = true
		}
	}
	if !running {
		if w != nil && w.at.After(since) {
			return nil
		}
		w = &shareWalk{at: time.Now(), done: make(chan struct{}), want: want}
		s.walks[owner.ID] = w
		go func() {
			var found map[string][]string
			found, w.folders = findIn(HomePath(owner.ID), want)
			s.follow(owner.ID, w.at, found)
			close(w.done)
			if len(want) > 0 {
				s.tell()
			}
		}()
	}
	return w
}

// lastWalk is the latest search of a Home, once it is over.
func (s *shareStore) lastWalk(owner string) *shareWalk {
	s.mu.Lock()
	defer s.mu.Unlock()
	w := s.walks[owner]
	if w != nil {
		select {
		case <-w.done:
			return w
		default:
		}
	}
	return nil
}

// findMarks is every marked item in a Home, by mark.
func findMarks(home string) map[string][]string {
	found, _ := findIn(home, nil)
	return found
}

// findIn is findMarks, and where in the Home some folders are. No link is followed, and Drive's own folder is left out.
func findIn(home string, want map[dirID]bool) (map[string][]string, map[dirID]string) {
	found, folders := map[string][]string{}, map[dirID]string{}
	seen := 0
	buf := make([]byte, 64)
	_ = filepath.WalkDir(home, func(at string, entry fs.DirEntry, err error) error {
		if err != nil || at == home {
			return nil
		}
		if seen++; seen > shareWalkMax {
			return fs.SkipAll
		}
		rel := strings.TrimPrefix(at, home+"/")
		if rel == internalDir {
			return fs.SkipDir
		}
		if !entry.IsDir() && !entry.Type().IsRegular() {
			return nil
		}
		if n, err := unix.Lgetxattr(at, shareMark, buf); err == nil {
			found[string(buf[:n])] = append(found[string(buf[:n])], rel)
		}
		var st unix.Stat_t
		if entry.IsDir() && len(want) > 0 && unix.Lstat(at, &st) == nil && want[dirIDOf(&st)] {
			folders[dirIDOf(&st)] = rel
		}
		return nil
	})
	return found, folders
}

// follow takes in what a search begun at a time found, as it is when it ends: an item may have been renamed meanwhile. A file
// that is away is where its record says, so what else has its mark is a copy; the owner's lock keeps a whole save from
// passing between the look and the record.
func (s *shareStore) follow(owner string, begun time.Time, found map[string][]string) {
	defer s.lock(owner)()
	home, err := os.OpenRoot(HomePath(owner))
	if err != nil {
		return
	}
	defer home.Close()
	type place struct {
		was, now string
		twice    bool
		// settled is the Stale that is over (nil: none is).
		settled *time.Time
	}
	news := map[string]place{}
	for _, share := range s.of(owner) {
		if share.Away != nil {
			continue
		}
		at := marked(home, share.ID, append([]string{share.Path}, found[share.ID]...))
		settled := false
		if share.Stale != nil && len(at) > 1 && at[0] == share.Path {
			// The share went on with a new file, and the old one is found now.
			for _, old := range at[1:] {
				s.unmark(home, share.ID, old)
			}
			at, settled = at[:1], true
		}
		now := place{was: share.Path, now: share.Path, twice: len(at) > 1}
		if share.Stale != nil && (settled || begun.After(*share.Stale)) { // (one begun before the save may have passed the old one by)
			now.settled = share.Stale
		}
		if len(at) == 1 && checkRel(at[0]) == nil {
			now.now = at[0]
		}
		if now.now != share.Path || now.twice != share.Twice || now.settled != nil {
			news[share.ID] = now
		}
	}
	if len(news) == 0 {
		return
	}
	s.mu.Lock()
	for id, to := range news {
		if to.now != to.was {
			s.went[id] = to.now // (before the watch hears of it)
		}
	}
	s.mu.Unlock()
	if err := s.change(func(all []Share) []Share {
		for i, share := range all {
			if to, ok := news[share.ID]; ok && share.Path == to.was {
				all[i].Path, all[i].Twice = to.now, to.twice
				if to.settled != nil && share.Stale != nil && share.Stale.Equal(*to.settled) {
					all[i].Stale = nil
				}
			}
		}
		return all
	}); err != nil {
		s.log.Warn("where shared items were found is not saved", "error", err)
	}
}

// marked is which of some paths in a Home are items with a mark, each item once.
func marked(home *os.Root, mark string, paths []string) (at []string) {
	var items []os.FileInfo
	for _, p := range paths {
		f, m, err := openItem(home, p)
		if err != nil {
			continue
		}
		info, err := f.Stat()
		f.Close()
		if err != nil || m != mark || slices.ContainsFunc(items, func(o os.FileInfo) bool { return os.SameFile(o, info) }) {
			continue
		}
		items, at = append(items, info), append(at, p)
	}
	return at
}

// make shares an item of a person's Home, or changes the share it has. Whoever can't use Drive now but may come back is
// not shown to the owner, so a change leaves them as they were.
func (s *shareStore) make(c *Config, p Person, rel, everyone string, people map[string]string) (Share, error) {
	if everyone == "" {
		everyone = levelNone
	}
	share := Share{Owner: p.ID, Path: rel, Everyone: everyone, People: map[string]string{}}
	for id, level := range people {
		if id == p.ID {
			return Share{}, errBadRequest
		}
		if _, ok := c.Person(id); !ok {
			return Share{}, errSharePerson
		}
		if level != levelNone {
			share.People[id] = level
		}
	}
	if everyone == levelNone && len(share.People) == 0 {
		return Share{}, errShareNoOne
	}
	_, home := openHome(c, p.ID)
	if home == nil {
		return Share{}, errStorage
	}
	defer home.Close()

	defer s.lock(p.ID)()
	f, mark, err := openItem(home, rel)
	if errors.Is(err, syscall.ELOOP) {
		return Share{}, errShareLink
	}
	if err != nil {
		return Share{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return Share{}, err
	}
	if share.Kind = itemKind(info); share.Kind == "" {
		return Share{}, errForbidden
	}
	share.Changed = time.Now().UTC().Truncate(time.Second)
	share.Created = share.Changed

	old, has := s.get(mark)
	if has && old.Owner == p.ID && !old.Twice {
		if old.Path != rel {
			// The item moved here, or it is a copy that took the mark along: then the share stays with the other one
			// (also while that one is away).
			if item, state := openMarked(p, home, old); state == shareServed {
				_ = item.dir.Close()
				has = false
			} else if old.Away != nil {
				has = false
			}
		}
		if has {
			share.ID, share.Created, share.Away = old.ID, old.Created, old.Away
			for id, level := range old.People {
				if _, here := c.Person(id); !here && slices.Contains(c.Keep, id) {
					share.People[id] = level
				}
			}
			if !share.valid() {
				return Share{}, errBadRequest
			}
			now, err := s.edit(old.ID, func(now *Share) {
				now.Path, now.Kind, now.Everyone, now.People, now.Changed = rel, share.Kind, share.Everyone, share.People, share.Changed
			})
			if err == nil {
				s.endOld(homeRoot(home, p), now)
			}
			return now, err
		}
	}
	share.ID = newID()
	if !share.valid() {
		return Share{}, errBadRequest
	}
	replaces := has && old.Owner == p.ID // (one of two with a mark, shared again: the old share goes)
	if n := len(s.of(p.ID)); n >= sharesMax && !replaces {
		return Share{}, errShareLimit
	}
	if err := unix.Fsetxattr(int(f.Fd()), shareMark, []byte(share.ID), 0); err != nil {
		return Share{}, os.NewSyscallError("fsetxattr", err)
	}
	err = s.change(func(all []Share) []Share {
		if replaces {
			all = slices.DeleteFunc(all, func(o Share) bool { return o.ID == old.ID })
		}
		return append(all, share)
	})
	if err != nil {
		_ = unix.Fremovexattr(int(f.Fd()), shareMark)
		return Share{}, err
	}
	return share, nil
}

// goOn keeps a share going when a new file was put over the shared one, as programs save: it gets the mark. One that is
// shared itself stays what it is.
func (s *shareStore) goOn(home *os.Root, id, at string) {
	defer s.lockShare(id)()
	if share, ok := s.get(id); !ok || share.Path != at {
		return
	}
	f, mark, err := openItem(home, at)
	if err != nil {
		return
	}
	defer f.Close()
	if _, shared := s.get(mark); shared {
		return
	}
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		return
	}
	if err := unix.Fsetxattr(int(f.Fd()), shareMark, []byte(id), 0); err != nil {
		s.log.Warn("a new version of a shared file is not shared", "share", id, "error", err)
	}
}

// stop ends a share of a person's own. Its item keeps everything but the mark.
func (s *shareStore) stop(c *Config, p Person, id string) error {
	defer s.lock(p.ID)()
	share, ok := s.get(id)
	if !ok || share.Owner != p.ID {
		return errNotFound
	}
	if share.Away != nil {
		if err := s.settleNow(c, share); err != nil {
			return err // (the file goes back first)
		}
		share, _ = s.get(id)
	}
	if err := s.remove(id); err != nil {
		return err
	}
	if _, home := openHome(c, p.ID); home != nil {
		defer home.Close()
		if f, mark, err := openItem(home, share.Path); err == nil {
			if mark == id {
				_ = unix.Fremovexattr(int(f.Fd()), shareMark)
			}
			f.Close()
		}
		share.Everyone, share.People = levelNone, nil
		s.endOld(homeRoot(home, p), share)
	}
	return nil
}

// somethingAt is whether something of a share's kind is at its path.
func somethingAt(c *Config, share Share) bool {
	_, home := openHome(c, share.Owner)
	if home == nil {
		return false
	}
	defer home.Close()
	f, _, err := openItem(home, share.Path)
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	return err == nil && itemKind(info) == share.Kind
}
