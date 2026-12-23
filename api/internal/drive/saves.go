package drive

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Saving onto a shared file. Programs save by writing a new file beside the document and renaming it over it; some
// first rename the old one away and delete it at the end. Beside a shared file there is only its owner's folder, which
// is not the recipient's to see. So someone who may edit one of an owner's shared files may make new names in that
// owner's folder of Shared with me: they are kept in the owner's Home, in Drive's own folder (saves/<person>), for that
// person alone, and go when nothing has used them for savesKeep. A rename from there onto a shared file replaces it in
// its folder in one step, and the share goes on with the new file. A shared file renamed there is put away: its name is
// held for the next file, and the old one goes back when none comes within awayKeep. Once a new one came, the old one is
// a file of theirs, with a mark that says what it was: it is the owner's document, so where a save may have gone wrong it
// ends in the owner's trash and never just goes (rescue, cut).

const (
	savesDir = uploadsDir + "/saves"
	// savesKey begins the key of a person's saves in an owner's Home; the owner's id follows.
	savesKey = "saves~"
	// savesKeep is how long a kept file stays after its last change, and awayKeep how long the name of a shared file
	// that was renamed away is held.
	savesKeep = time.Hour
	awayKeep  = 10 * time.Minute
	// wasMark is before the share's id in the mark of a file that was a shared one until another took its place.
	wasMark = "was-"
)

// ShareAway is a shared file renamed away by someone who saves it: who did, where it is among their saves, and since when.
type ShareAway struct {
	By string    `json:"by"`
	As string    `json:"as"`
	At time.Time `json:"at"`
}

func (s Share) awayFile() string { return path.Join(savesDir, s.Away.By, s.Away.As) }

// under is whether a path is another or inside it.
func under(name, dir string) bool { return name == dir || strings.HasPrefix(name, dir+"/") }

// savesNode is what answers for new names in an owner's folder; nil when none of the owner's files are the person's to
// edit.
func (f *davFS) savesNode(owner string, shares []Share) *node {
	for _, share := range shares {
		if share.Kind != "file" || share.level(f.person.ID) != levelEdit {
			continue
		}
		return &node{key: savesKey + owner, owner: owner, open: func(n *node) {
			o, home := openHome(f.config, owner)
			if home == nil {
				n.gone = true
				return
			}
			f.opened = append(f.opened, home)
			at := path.Join(savesDir, f.person.ID)
			r := davRoot{uid: o.UID, gid: o.UID, fileMode: 0o600, dirMode: 0o700, key: n.key, store: home, at: at,
				volume: HomePath(owner), owner: owner, share: "saves", quiet: true}
			if root, err := home.OpenRoot(at); err == nil {
				f.opened = append(f.opened, root)
				r.root = root
			}
			f.keep(n.key, r)
		}}
	}
	return nil
}

func (f *davFS) keep(key string, r davRoot) {
	if f.files == nil {
		f.files = map[string]davRoot{}
	}
	f.files[key] = r
}

// makeSaves makes a person's folder for their saves in an owner's Home.
func (f *davFS) makeSaves(r davRoot) (davRoot, error) {
	if r.root != nil {
		return r, nil
	}
	if err := ensureInternal(r, uploadsDir); err != nil {
		return r, r.fault(err)
	}
	for _, dir := range []string{savesDir, r.at} {
		if err := makeInternalDir(r, dir); err != nil && !errors.Is(err, fs.ErrExist) {
			return r, r.fault(err)
		}
	}
	root, err := r.store.OpenRoot(r.at)
	if err != nil {
		return r, err
	}
	f.opened = append(f.opened, root)
	r.root = root
	f.files[r.key] = r
	return r, nil
}

// savesList are the names a person has in an owner's folder beside the shared items.
func (f *davFS) savesList(n *node) []os.FileInfo {
	saves := n.saves.ready()
	if saves == nil || saves.gone {
		return nil
	}
	r := f.files[saves.key]
	if r.root == nil {
		return nil
	}
	dir, err := r.root.Open(".")
	if err != nil {
		return nil
	}
	defer dir.Close()
	infos, _ := dir.Readdir(-1)
	kept := infos[:0]
	for _, info := range infos {
		if n.child(info.Name()) == nil {
			kept = append(kept, info)
		}
	}
	return kept
}

// saved is whether a node is the person's saves in an owner's folder.
func (n *node) saved() bool { return strings.HasPrefix(n.key, savesKey) }

// saveStep is whether a rename is a step of a save: between an owner's shared files and the person's saves beside them.
func saveStep(src *node, srcRel string, dst *node, dstRel string) bool {
	return src != nil && dst != nil && src.owner != "" && src.owner == dst.owner && (src.saved() || dst.saved()) &&
		(src.saved() || srcRel == "") && (dst.saved() || dstRel == "")
}

// renameSaves does a rename in which the person's saves take part.
func (f *davFS) renameSaves(src *node, srcRel string, dst *node, dstRel string) error {
	by := f.person.ID
	id := func(n *node) string { return strings.TrimPrefix(n.key, shareKey) }
	switch {
	case src.key == dst.key && src.saved(): // from one name to another
		r := f.files[src.key]
		if r.root == nil {
			return os.ErrNotExist
		}
		return f.shares.renameSaved(r, by, srcRel, dstRel, func() error { return moveBetween(r, srcRel, r, dstRel, true) })
	case src.saved(): // onto a shared file, or the name one had
		r := f.files[src.key]
		if r.root == nil {
			return os.ErrNotExist
		}
		return r.fault(f.shares.replace(f.config, by, id(dst), r.stored(srcRel)))
	case src.held:
		return os.ErrNotExist
	}
	r, err := f.makeSaves(f.files[dst.key])
	if err != nil {
		return err
	}
	return r.fault(f.shares.putAway(f.config, by, id(src), dstRel))
}

// removeSaved deletes one of the person's saves, never an owner's file that was put away there.
func (f *davFS) removeSaved(n *node, r davRoot, rel string, remove func(string) error) error {
	return f.shares.changeSaved(r, f.person.ID, rel, func() error { return remove(rel) })
}

// createHeld makes a new file under the name of a shared file that was put away: it is the shared file from now on.
func (f *davFS) createHeld(n *node, flag int) (*os.File, error) {
	saves := n.saves.ready()
	if saves == nil || saves.gone {
		return nil, os.ErrPermission
	}
	r, err := f.makeSaves(f.files[saves.key])
	if err != nil {
		return nil, err
	}
	name := newID() + ".new"
	file, err := r.openFile(name, flag&^os.O_TRUNC|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return nil, r.fault(err)
	}
	if err := f.shares.replace(f.config, f.person.ID, strings.TrimPrefix(n.key, shareKey), r.stored(name)); err != nil {
		file.Close()
		_ = r.root.Remove(name)
		return nil, r.fault(err)
	}
	return file, nil
}

// awayIn are the shares whose files a person put away at a place among their saves in an owner's Home, or under it;
// "" is all of them.
func (s *shareStore) awayIn(owner, by, rel string) []Share {
	return s.list(func(share Share) bool {
		return share.Owner == owner && share.Away != nil && share.Away.By == by && (rel == "" || under(share.Away.As, rel))
	})
}

// homeRoot is an owner's Home as a root, for what Drive does in it for others.
func homeRoot(home *os.Root, owner Person) davRoot {
	return davRoot{root: home, uid: owner.UID, gid: owner.UID, fileMode: 0o600, dirMode: 0o700, owner: owner.ID}
}

// changeSaved deletes one of a person's saves in an owner's Home (r is any root in it), unless it is, or holds, a file
// the owner is to have back.
func (s *shareStore) changeSaved(r davRoot, by, rel string, change func() error) error {
	defer s.lock(r.owner)()
	if len(s.awayIn(r.owner, by, rel)) > 0 {
		return os.ErrPermission
	}
	if err := s.rescue(r, by, rel, false); err != nil {
		return err
	}
	return change()
}

// rescue moves the owner's old documents out of the way of a change that ends what is at a place among a person's
// saves: to the owner's trash, as what was deleted where the shared file is. Unless all is set, one goes with the change
// when the file that took its place has something in it: that is how a program ends a save. The caller holds the owner's
// lock.
func (s *shareStore) rescue(r davRoot, by, rel string, all bool) error {
	home := r.inBox()
	for _, at := range filesIn(home.root, path.Join(savesDir, by, rel)) {
		f, mark, err := openItem(home.root, at)
		if err != nil || mark == "" {
			if err == nil {
				f.Close()
			}
			continue
		}
		info, err := f.Stat()
		f.Close()
		if err != nil {
			return err
		}
		id, was := strings.CutPrefix(mark, wasMark)
		share, now := s.current(home, id)
		if info.Size() == 0 || was && !all && now > 0 {
			continue
		}
		if there, err := home.root.Lstat(share.Path); !was && now >= 0 && err == nil && os.SameFile(there, info) {
			continue // (Drive stopped while it put the new one in place: only the name here goes)
		}
		if !was { // (a mark that stays: until it is in the trash, it says what this is)
			if err := unix.Lsetxattr(path.Join(home.root.Name(), at), shareMark, []byte(wasMark+id), 0); err != nil {
				return os.NewSyscallError("lsetxattr", err)
			}
		}
		if err := trashAs(home, at, oldNote(share, path.Base(at), info.Size(), by)); err != nil {
			return err
		}
	}
	return nil
}

// filesIn are the files at a place, or under it.
func filesIn(root *os.Root, at string) []string {
	var files []string
	_ = fs.WalkDir(root.FS(), at, func(at string, entry fs.DirEntry, err error) error {
		if err == nil && entry.Type().IsRegular() {
			files = append(files, at)
		}
		return nil
	})
	return files
}

// endOld moves the old documents of a share to the owner's trash that are among the saves of someone who may not see
// it any more. The caller holds the owner's lock.
func (s *shareStore) endOld(home davRoot, share Share) {
	for _, at := range filesIn(home.root, savesDir) {
		by, _, _ := strings.Cut(strings.TrimPrefix(at, savesDir+"/"), "/")
		if share.level(by) != "" {
			continue
		}
		f, mark, err := openItem(home.root, at)
		if err != nil {
			continue
		}
		info, err := f.Stat()
		f.Close()
		if err != nil || mark != wasMark+share.ID {
			continue
		}
		if err := trashAs(home, at, oldNote(share, path.Base(at), info.Size(), by)); err != nil {
			s.log.Warn("an old version of a file that is not shared any more stays among someone's saves for now", "share", share.ID, "error", err)
		}
	}
}

// current is a share of the owner of a Home, by its id, and the size its document has now, in its place or away: -1
// when neither is it.
func (s *shareStore) current(home davRoot, id string) (Share, int64) {
	share, ok := s.get(id)
	if !ok || share.Owner != home.owner {
		return Share{}, -1
	}
	at := share.Path
	if share.Away != nil && len(marked(home.root, id, []string{at})) == 0 {
		at = share.awayFile()
	}
	if len(marked(home.root, id, []string{at})) == 0 {
		return share, -1
	}
	info, err := home.root.Lstat(at)
	if err != nil {
		return share, -1
	}
	return share, info.Size()
}

func oldNote(share Share, name string, size int64, by string) trashNote {
	note := trashNote{Path: name, Size: size, Deleted: time.Now().UTC(), By: by}
	if share.ID != "" {
		note.Path = share.Path
	}
	return note
}

// cut sets the size of an open file among a person's saves. When it is an old document of the owner's, and what took its
// place has nothing in it, a copy of it goes to the owner's trash first; without that (a full Home) it is not cut.
func (s *shareStore) cut(c *Config, by, owner string, file *os.File, size int64) error {
	saved := func() bool {
		at, err := whereIs(file)
		return err == nil && under(at, path.Join(HomePath(owner), savesDir))
	}
	mark := anyMark(file)
	if info, err := file.Stat(); err != nil || mark == "" || info.Size() <= size || !saved() {
		return file.Truncate(size)
	}
	defer s.lock(owner)() // (until it is cut: nobody makes it the document again meanwhile)
	if !saved() {
		return os.ErrPermission // (someone did, while this waited)
	}
	p, home := openHome(c, owner)
	if home == nil {
		return errStorage
	}
	defer home.Close()
	if err := s.keepOld(homeRoot(home, p), by, file); err != nil {
		return err
	}
	return file.Truncate(size)
}

// keepOld puts a copy of an open old document among a person's saves in the owner's trash, unless what took its place
// has something in it. The caller holds the owner's lock.
func (s *shareStore) keepOld(r davRoot, by string, file *os.File) error {
	info, err := file.Stat()
	if err != nil {
		return err
	}
	id, was := strings.CutPrefix(anyMark(file), wasMark)
	share, now := s.current(r, id)
	if now > 0 || info.Size() == 0 {
		return nil
	}
	if !was && share.ID != "" { // (the shared file, away, unless Drive stopped before it said that a new one came)
		if there, err := r.root.Lstat(share.Path); err != nil || now < 0 || os.SameFile(there, info) {
			return nil
		}
	}
	var old *os.File
	if err := onFile(file, func(fd int) (err error) { // (it may be open for writing only)
		old, err = os.Open(fmt.Sprintf("/proc/self/fd/%d", fd))
		return err
	}); err != nil {
		return err
	}
	defer old.Close()
	at := path.Join(savesDir, by, newID()+".old")
	kept, err := r.openFile(at, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	_, err = io.Copy(kept, old)
	if err = errors.Join(err, kept.Close()); err == nil {
		err = trashAs(r, at, oldNote(share, path.Base(file.Name()), info.Size(), by))
	}
	if err != nil {
		_ = r.root.Remove(at)
	}
	return err
}

// renameSaved renames one of a person's saves; a file put away is followed.
func (s *shareStore) renameSaved(r davRoot, by, from, to string, rename func() error) error {
	defer s.lock(r.owner)()
	if from == to {
		return nil
	}
	if len(s.awayIn(r.owner, by, to)) > 0 {
		return os.ErrPermission
	}
	moves := s.awayIn(r.owner, by, from)
	if len(moves) > 0 && checkRel(to) != nil {
		return os.ErrPermission // (the record of where it is could not be read again)
	}
	if err := s.rescue(r, by, to, false); err != nil {
		return err
	}
	place := func(from, to string) error {
		for _, share := range moves {
			if _, err := s.edit(share.ID, func(now *Share) {
				if now.Away != nil && under(now.Away.As, from) {
					away := *now.Away
					away.As = to + strings.TrimPrefix(away.As, from)
					now.Away = &away
				}
			}); err != nil {
				return err
			}
		}
		return nil
	}
	if err := place(from, to); err != nil {
		return err
	}
	if err := rename(); err != nil {
		_ = place(to, from)
		return err
	}
	return nil
}

// editable is a share a person may edit now, looked up with the lock held.
func (s *shareStore) editable(c *Config, by, id string) (Share, *os.Root, Person, error) {
	share, ok := s.get(id)
	if !ok || share.Kind != "file" || share.level(by) != levelEdit {
		return share, nil, Person{}, os.ErrPermission
	}
	owner, home := openHome(c, share.Owner)
	if home == nil {
		return share, nil, owner, errStorage
	}
	return share, home, owner, nil
}

// putAway renames a shared file to a name among a person's saves. Where it went is on disk before it goes, so nothing
// makes the owner lose it.
func (s *shareStore) putAway(c *Config, by, id, as string) error {
	if checkRel(as) != nil {
		return os.ErrPermission // (the record of where it is could not be read again)
	}
	defer s.lockShare(id)()
	share, home, owner, err := s.editable(c, by, id)
	if err != nil {
		return err
	}
	defer home.Close()
	item, state := openMarked(owner, home, share)
	if state != shareServed {
		return os.ErrNotExist
	}
	defer item.dir.Close()
	if share.Away != nil { // (Drive stopped before it said that a new one came)
		if err := s.came(home, share); err != nil {
			return err
		}
	}
	if len(s.awayIn(share.Owner, by, as)) > 0 {
		return os.ErrPermission
	}
	if err := s.rescue(homeRoot(home, owner), by, as, false); err != nil {
		return err
	}
	share.Away = &ShareAway{By: by, As: as, At: time.Now().UTC()}
	if _, err := s.edit(id, func(now *Share) { now.Away = share.Away }); err != nil {
		return err
	}
	if err := home.Rename(share.Path, share.awayFile()); err != nil {
		_, _ = s.edit(id, func(now *Share) { now.Away = nil })
		return err
	}
	s.touch(share)
	return nil
}

// touch tells of a shared file that came to its place, or left it.
func (s *shareStore) touch(share Share) {
	if s.touched != nil {
		s.touched(HomePath(share.Owner), share.Path)
	}
}

// replace puts a new file, at src in the owner's Home, in the place of a shared one: with its owner, its mode and its
// mark, in one step.
func (s *shareStore) replace(c *Config, by, id, src string) error {
	defer s.lockShare(id)()
	share, home, owner, err := s.editable(c, by, id)
	if err != nil {
		return err
	}
	defer home.Close()
	var old os.FileInfo
	item, state := openMarked(owner, home, share)
	back := false
	switch {
	case state == shareServed:
		old = item.info
		defer item.dir.Close()
		if share.Away != nil { // (Drive stopped before it said that a new one came)
			if err := s.came(home, share); err != nil {
				return err
			}
			share.Away = nil
		}
	case share.Away != nil && share.Away.By == by:
		if back = share.awayFile() == src; !back {
			if old, err = home.Lstat(share.awayFile()); err != nil {
				return os.ErrNotExist
			}
		}
	default:
		return os.ErrNotExist
	}
	if back {
		return s.giveBack(home, owner, share)
	}
	for _, other := range s.awayIn(share.Owner, by, "") {
		if under(other.awayFile(), src) {
			return os.ErrPermission // (another file its owner is to have back)
		}
	}
	f, had, err := openItem(home, src)
	if err != nil {
		return err
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil {
		return err
	} else if !info.Mode().IsRegular() {
		return os.ErrPermission
	}
	if err := f.Chown(owner.UID, owner.UID); err != nil {
		return err
	}
	if err := f.Chmod(old.Mode().Perm()); err != nil {
		return err
	}
	if err := unix.Fsetxattr(int(f.Fd()), shareMark, []byte(share.ID), 0); err != nil {
		return os.NewSyscallError("fsetxattr", err)
	}
	unmark := func() { // (an old document that could not come back stays one)
		if had != "" {
			_ = unix.Fsetxattr(int(f.Fd()), shareMark, []byte(had), 0)
		} else {
			_ = unix.Fremovexattr(int(f.Fd()), shareMark)
		}
	}
	if share.Away == nil {
		if err := home.Rename(src, share.Path); err != nil {
			unmark()
			return err
		}
		s.touch(share)
		return nil
	}
	if share, err = s.putAt(home, owner, share, src); err != nil {
		unmark()
		return err
	}
	return s.came(home, share)
}

// putAt gives a file in Drive's own folder the place of a shared one that is away. Something its owner made there
// meanwhile stays: the shared one gets a number then.
func (s *shareStore) putAt(home *os.Root, owner Person, share Share, src string) (Share, error) {
	r := homeRoot(home, owner)
	dir := path.Dir(share.Path)
	if err := makeDirs(r, dir); err != nil {
		return share, err
	}
	to := share.Path
	var err error
	for range 5 {
		if err = renameNoReplace(r, src, to); !errors.Is(err, errExists) {
			break
		}
		to = path.Join(dir, freeName(r, dir, share.name()))
	}
	if err != nil {
		return share, err
	}
	if to == share.Path {
		s.touch(share)
		return share, nil
	}
	share.Path = to
	defer s.touch(share)
	if _, err := s.edit(share.ID, func(now *Share) { now.Path = to }); err != nil {
		s.log.Warn("where a shared file went is not saved; it is found again by its mark", "error", err)
	}
	return share, nil
}

// giveBack puts a file that is away back in its place.
func (s *shareStore) giveBack(home *os.Root, owner Person, share Share) error {
	if item, state := openMarked(owner, home, share); state == shareServed {
		_ = item.dir.Close()
		return s.came(home, share) // (a new one took its place; Drive stopped before it said so)
	}
	src := share.awayFile()
	f, mark, err := openItem(home, src)
	if err == nil {
		f.Close()
	}
	if err != nil || mark != share.ID {
		// (Drive stopped while its person renamed it among their saves.)
		dir := path.Join(savesDir, share.Away.By)
		found := findMarks(path.Join(home.Name(), dir))[share.ID]
		if len(found) == 0 {
			return s.back(share.ID) // nothing is there to give back
		}
		src = path.Join(dir, found[0])
	}
	if _, err := s.putAt(home, owner, share, src); err != nil {
		return err
	}
	return s.back(share.ID)
}

// back says that a share's file is not away any more.
func (s *shareStore) back(id string) error {
	_, err := s.edit(id, func(now *Share) { now.Away = nil })
	return err
}

// came ends the time a shared file was away: its place has a file with the mark. The old one, if it is still among the
// saves, is the person's who saved to use or delete, and marked as what it was.
func (s *shareStore) came(home *os.Root, share Share) error {
	away := share.awayFile()
	if f, mark, err := openItem(home, away); err == nil {
		old, err := f.Stat()
		there, thereErr := home.Lstat(share.Path)
		switch {
		case mark != share.ID || err != nil || thereErr != nil:
		case os.SameFile(old, there):
			_ = home.Remove(away) // (Drive stopped while it gave the file back: it has two names)
		default:
			_ = unix.Fsetxattr(int(f.Fd()), shareMark, []byte(wasMark+share.ID), 0)
		}
		f.Close()
	}
	return s.back(share.ID)
}

// settle gives back a shared file whose time away is over, or whose person may no longer edit it.
func (s *shareStore) settle(c *Config, id string, now time.Time) {
	defer s.lockShare(id)()
	share, ok := s.get(id)
	if !ok || share.Away == nil || !share.overdue(c, now) {
		return
	}
	if err := s.settleNow(c, share); err != nil && !errors.Is(err, errStorage) {
		s.log.Warn("a shared file renamed away could not be put back yet", "share", share.ID, "error", err)
	}
}

func (s Share) overdue(c *Config, now time.Time) bool {
	_, here := c.Person(s.Away.By)
	return !here || s.level(s.Away.By) != levelEdit || now.Sub(s.Away.At) >= awayKeep || now.Before(s.Away.At.Add(-time.Minute))
}

func (s *shareStore) settleNow(c *Config, share Share) error {
	owner, home := openHome(c, share.Owner)
	if home == nil {
		return errStorage
	}
	defer home.Close()
	return s.giveBack(home, owner, share)
}

// keepSaves gives back shared files that were not replaced, and deletes saves nothing uses, once a minute.
func (d *Drive) keepSaves(ctx context.Context) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		d.tidySaves(time.Now())
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (d *Drive) tidySaves(now time.Time) {
	c := d.currentConfig()
	if c == nil || d.shares == nil {
		return
	}
	for _, share := range d.shares.list(func(s Share) bool { return s.Away != nil }) {
		d.shares.settle(c, share.ID, now)
	}
	for _, p := range c.People {
		if _, home := openHome(c, p.ID); home != nil {
			d.shares.purgeSaves(home, p, now)
			_ = home.Close()
		}
	}
}

// purgeSaves deletes the saves in a Home that nothing changed for savesKeep. An old document of the owner's among them
// goes to the owner's trash.
func (s *shareStore) purgeSaves(home *os.Root, owner Person, now time.Time) {
	list := func(dir string) []string {
		f, err := home.Open(dir)
		if err != nil {
			return nil
		}
		defer f.Close()
		names, _ := f.Readdirnames(-1)
		return names
	}
	for _, by := range list(savesDir) {
		dir := path.Join(savesDir, by)
		for _, name := range list(dir) {
			at := path.Join(dir, name)
			if now.Sub(lastUsed(home, at)) < savesKeep {
				continue
			}
			if err := func() error {
				defer s.lock(owner.ID)()
				if len(s.awayIn(owner.ID, by, name)) > 0 || now.Sub(lastUsed(home, at)) < savesKeep {
					return nil
				}
				if err := s.rescue(homeRoot(home, owner), by, name, true); err != nil {
					return err
				}
				return home.RemoveAll(at)
			}(); err != nil {
				s.log.Warn("a file kept for a save is not cleared away yet", "person", owner.Username, "error", err)
			}
		}
		if now.Sub(lastUsed(home, dir)) >= savesKeep {
			_ = home.Remove(dir) // (only an empty one goes)
		}
	}
}

// lastUsed is when something in a file or folder last changed: its content, or its name.
func lastUsed(home *os.Root, at string) time.Time {
	var last time.Time
	_ = fs.WalkDir(home.FS(), at, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return nil
		}
		for _, t := range []time.Time{info.ModTime(), changeTime(info)} {
			if t.After(last) {
				last = t
			}
		}
		return nil
	})
	return last
}

func changeTime(info os.FileInfo) time.Time {
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		return time.Unix(st.Ctim.Unix())
	}
	return info.ModTime()
}
