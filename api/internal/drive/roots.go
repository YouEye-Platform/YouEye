package drive

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
	"golang.org/x/text/unicode/norm"
)

// davRoot is one folder a person sees as a whole (their Home, a Library folder or one of its parts, a shared folder),
// opened as an os.Root so no name or link inside it reaches outside it. Files and folders made through it get its
// owner: the person for their Home, the household for every other.
type davRoot struct {
	root     *os.Root
	uid, gid int
	// fileMode and dirMode are what new files and folders get.
	fileMode, dirMode os.FileMode
	// key names the root in the IDs of its trash items and uploads ("home", "downloads~torrents"), and shown is its
	// path on the pages ("home", "downloads/Torrents").
	key, shown string
	// store is the top of the volume the root is on, where Drive's own folder is (nil: the root itself), and at its
	// place in it ("" for the top).
	store *os.Root
	at    string
	// versions is the folder with the older versions of the volume the root is on ("" when it keeps none, and for what
	// others share with the person: those are the owner's).
	versions string
	// volume is the volume's folder on disk: its free space, and what two roots a rename can go between have in common.
	volume string
	// view: the person may look at what is in it and change nothing.
	view bool
	// whole: a space beside its Library folders, for an admin who sees them all. Looking is all they may do in it, but
	// what was deleted from it is theirs to restore or delete for good: nobody else has it.
	whole bool
	// owner is whose Home it is in ("" for the household's), and share the share it is, for one shared with the person.
	owner, share string
	// sole is the file a share is, whose folder the root is then: nothing else in it is the person's to see.
	sole os.FileInfo
	// quiet roots are left out of Recent: files that come and go, a space shown whole beside its folders, and what others
	// share.
	quiet bool
}

// box is where the root's Drive folder is: the top of its volume. A Library folder never holds one, so the apps that
// index it never see the trash or a half-sent file.
func (r davRoot) box() *os.Root {
	if r.store != nil {
		return r.store
	}
	return r.root
}

// inBox is the root as its volume's top, for what is in Drive's own folder.
func (r davRoot) inBox() davRoot {
	r.root, r.at = r.box(), ""
	return r
}

// stored is a path in the root as a path in its volume.
func (r davRoot) stored(rel string) string { return path.Join(r.at, rel) }

// place is a path in the root as it is on disk: the same for everyone who sees what is there, whatever their pages call it.
func (r davRoot) place(rel string) string { return path.Join(r.volume, r.stored(rel)) }

// fromStored is a path in the volume as a path in the root; false for one that is not inside it.
func (r davRoot) fromStored(p string) (string, bool) {
	if r.at == "" {
		return p, p != "" && p != "."
	}
	return strings.CutPrefix(p, r.at+"/")
}

// sameVolume is whether a file goes from one root to the other by a rename.
func (r davRoot) sameVolume(other davRoot) bool {
	if r.share != "" || other.share != "" {
		return r.key == other.key // (what comes into or leaves another's Home is a copy, with its new owner's rights)
	}
	return r.key == other.key || r.volume != "" && r.volume == other.volume
}

// node is a folder of what a person sees: a root, the apps folder, or a folder Drive makes itself that only holds
// others (the top, a folder with parts), which nobody can change.
type node struct {
	name string
	// key is the root it is (in davFS.roots).
	key string
	// made is a folder of Drive's own, with these in it.
	made  bool
	items []*node
	// gone: its storage is not connected (or not mounted). It is listed, and everything in it answers errStorage.
	gone bool
	// apps is the apps folder (apps_dav.go).
	apps bool
	// closed is a folder of Drive's own that only leads on: with-me and with-me/<share id> on the pages, whose one item
	// answers to any name (its owner may have renamed it since the page was opened).
	closed bool
	// sharing is a folder for a computer that is there only with something in it: Shared with me, and each owner's.
	sharing bool
	// open looks for a shared item, when a path first gets to it (ready). missing: nothing is served for it. sole is the
	// name of a shared file in its root.
	open    func(*node)
	missing bool
	sole    string
	// owner is whose a shared file is, and saves what answers for new names beside it, in its owner's folder and for the
	// file itself (saves.go). held: the person renamed it away to save it, and its name waits for the new file.
	owner string
	saves *node
	held  bool
	// hidden is another name for something listed elsewhere: it answers, in any case, and is not listed.
	hidden bool
}

// ready is the node, looked for first if it is a shared item; nil for one that is not served.
func (n *node) ready() *node {
	if open := n.open; open != nil {
		n.open = nil
		open(n)
	}
	if n.missing {
		return nil
	}
	return n
}

// there is whether the folder it is in lists it.
func (n *node) there() bool {
	if n.hidden || n.ready() == nil || n.held {
		return false
	}
	// (Someone who is saving the one file in it still has the folder.)
	return !n.sharing || slices.ContainsFunc(n.items, func(c *node) bool { return c.there() || c.held })
}

// child is what a folder of Drive's own has by a name, however the accents in it are written (a Mac may send a letter and
// its mark apart).
func (n *node) child(name string) *node {
	if n.closed && n.name != WithMeRoot {
		return n.items[0]
	}
	for _, c := range n.items {
		if !c.hidden && c.name == name {
			return c
		}
	}
	name = norm.NFC.String(name)
	for _, c := range n.items {
		if !c.hidden && norm.NFC.String(c.name) == name {
			return c
		}
	}
	for _, c := range n.items {
		if c.hidden && strings.EqualFold(norm.NFC.String(c.name), name) {
			return c
		}
	}
	return nil
}

// spelled is a path with the names of Drive's own folders in it written as they are listed.
func (n *node) spelled(name string) string {
	out, rest := "/", strings.TrimPrefix(name, "/")
	for n != nil && n.made && rest != "" {
		first, below, _ := strings.Cut(rest, "/")
		if n = n.child(first); n == nil || norm.NFC.String(n.name) != norm.NFC.String(first) {
			break
		}
		out, rest = path.Join(out, n.name), below
		n = n.ready()
	}
	return path.Join(out, rest)
}

func (n *node) add(c *node) {
	if c != nil {
		n.items = append(n.items, c)
	}
}

// find goes down from n along a clean path ("/a/b", "/" for n itself): the node it ends at or goes on inside, and the
// path in that. nil when a folder of Drive's own has nothing of that name.
func (n *node) find(name string) (*node, string) {
	rest := strings.TrimPrefix(name, "/")
	for n.made && rest != "" {
		var first string
		all := rest
		first, rest, _ = strings.Cut(rest, "/")
		c := n.child(first)
		if c == nil && n.saves != nil {
			c, rest = n.saves, all // (a name of the person's own, beside what is shared)
		}
		if n = c; n != nil {
			n = n.ready()
		}
		if n == nil {
			return nil, ""
		}
	}
	return n, rest
}

// anyGone is whether something in it is not connected.
func (n *node) anyGone() bool {
	if n.ready() == nil {
		return false
	}
	if n.gone {
		return true
	}
	for _, c := range n.items {
		if !c.hidden && c.anyGone() {
			return true
		}
	}
	return false
}

// davFS is what a person sees: their folders as the pages have them (pages) and as their computers do (dav), over the
// same roots.
type davFS struct {
	config *Config
	person Person
	roots  map[string]davRoot
	// files are the folders of files shared with the person, by their shares' keys; opening is what came of each share
	// looked for (with_me.go).
	files   map[string]davRoot
	opening map[string]string
	// saving is set for a MOVE that is a step of a save: its rename replaces what is there in one step.
	saving bool
	// away are the keys of roots whose storage is not connected.
	away map[string]bool
	// unlisted are the names of Library folders that are not shown (unused and empty), by their folder on the pages:
	// what was deleted from one is still in the trash.
	unlisted map[string]string
	// lost are the roots of unused Library folders (or parts) whose place is gone from the disk, by key: only their
	// trash is left. (They have no root until something is restored.)
	lost map[string]davRoot
	// pages is the top as the pages' paths name it: Home, each Library folder by its id, the shared folders.
	pages *node
	// dav is the top as a computer sees it: Home, Library, Shared with me and Apps, in the person's language.
	dav *node
	// apps is the person's apps folder (apps_dav.go); none for Drive's pages, which reach it their own way (apps_web.go).
	apps     *appView
	appsName string
	// listing is set for a request that lists folders (PROPFIND): an app's folder that can't be read now is empty there.
	listing bool
	// locking is set for a LOCK, which makes an empty file at a name it finds nothing at: a file that is there after all
	// (its folder could not be read for a moment, or it came since) is never emptied.
	locking bool

	// shares are people's shares (nil where nobody changes anything: a listing of the places).
	shares *shareStore
	// drive hears of each change, for its index and people's stars (nil where nobody changes anything).
	drive *Drive

	opened []*os.Root
	// deleted is what the request deleted last: its place in its Home, and the share it was.
	deleted struct{ share, at string }
	// over: the request is a WebDAV move or copy, which deletes only what it goes over.
	over bool
}

// renamed is told of every rename Drive makes in what a person sees: what is shared there stays shared, and starred.
// step: a computer asked for it, maybe as a step of a program's save.
func (f *davFS) renamed(from davRoot, fromRel string, to davRoot, toRel string, step bool) {
	if from.owner != "" && from.owner == to.owner {
		if step {
			f.shares.renamedBy(from.owner, from.stored(fromRel), to.stored(toRel))
		}
		f.shares.moved(from.owner, from.stored(fromRel), to.stored(toRel), step)
	}
	f.carried(from, fromRel, to, toRel)
}

// carried is told of what went from one place to another, by a rename or as a copy whose original is gone.
func (f *davFS) carried(from davRoot, fromRel string, to davRoot, toRel string) {
	if f.drive == nil {
		return
	}
	was, now := from.stored(fromRel), to.stored(toRel)
	f.drive.stars.moved(starKey(from.volume, was), starKey(to.volume, now))
	f.drive.index.moved(from.volume, was, to.volume, now)
}

// touched is told of every other change at a path: what is there now is new, changed or gone.
func (f *davFS) touched(r davRoot, rel string) {
	if f.drive != nil {
		f.drive.index.patch(r.volume, r.stored(rel))
	}
}

// restored is told of what came back from the trash, or from an older version.
func (f *davFS) restored(r davRoot, rel string) {
	if f.drive != nil {
		f.drive.index.restored(r.volume, r.stored(rel))
	}
}

// gone is told of what a computer deleted. (What the pages delete waits in the trash, and keeps its star.)
func (f *davFS) gone(r davRoot, rel string) {
	f.touched(r, rel)
	if f.drive != nil {
		f.drive.stars.gone(r, rel)
	}
}

func (f *davFS) Close() {
	for _, r := range f.opened {
		_ = r.Close()
	}
	f.opened = nil
}

// openDavFS opens the roots for a person. A Home not made yet is left out; a root the config has that is unavailable or
// not mounted is gone. Close releases them.
func openDavFS(c *Config, p Person) *davFS {
	f := &davFS{config: c, person: p, roots: map[string]davRoot{}, away: map[string]bool{}, unlisted: map[string]string{}, lost: map[string]davRoot{}, pages: &node{made: true}, dav: &node{made: true}}
	if c == nil {
		return f
	}
	lang := pageLanguage(p, c.Web)
	mounted := mountPoints()
	open := func(dir string, available bool) *os.Root {
		if !available || !mounted(dir) {
			return nil
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			return nil
		}
		f.opened = append(f.opened, root)
		return root
	}
	leaf := func(name string, r davRoot) *node {
		n := &node{name: name, key: r.key, gone: r.root == nil}
		if n.gone {
			f.away[r.key] = true
		} else {
			f.roots[r.key] = r
		}
		return n
	}
	if p.Home || !p.available() {
		n := leaf("home", davRoot{root: open(HomePath(p.ID), p.Home && p.available()), uid: p.UID, gid: p.UID,
			fileMode: 0o600, dirMode: 0o700, key: "home", shown: "home", volume: HomePath(p.ID), owner: p.ID,
			versions: versionsDir(p.Versions)})
		f.pages.add(n)
		f.dav.add(&node{name: word("home", lang), key: n.key, gone: n.gone})
		f.dav.add(&node{name: "home", key: n.key, gone: n.gone, hidden: true})
	}

	// The household's folders: the Library by name for a computer, by id on the pages.
	spaces := map[string]*os.Root{}
	space := func(s SharedFolder) *os.Root {
		root, ok := spaces[s.Group]
		if !ok {
			root = open(SharedPath(s.Group), s.available())
			spaces[s.Group] = root
		}
		return root
	}
	household := func(s SharedFolder) davRoot {
		return davRoot{uid: HouseholdUID, gid: HouseholdGID, fileMode: 0o664, dirMode: 0o775 | os.ModeSetgid,
			volume: SharedPath(s.Group), store: space(s), versions: versionsDir(s.Versions)}
	}
	library := &node{name: word("library", lang), made: true}
	for _, l := range c.LibraryFor(p) {
		s, _ := c.shared(l.Space)
		base := household(s)
		base.key, base.shown, base.view, base.quiet = l.Root, l.Root, l.View, l.Working
		n, there := f.libraryNode(l, base, lang, leaf)
		if !there {
			continue
		}
		f.pages.add(n)
		library.add(&node{name: l.Name, key: n.key, gone: n.gone, made: n.made, items: n.items})
	}
	for _, s := range c.SharedFor(p.ID) {
		r := household(s)
		r.root, r.key, r.shown = r.store, shareName(s.Group), shareName(s.Group)
		if c.hasFolders(s.Group) {
			if c.seesWhole(p, s.Group) {
				// What lies beside its folders stays in reach of an admin who sees them all: to look at, on the pages only.
				r.view, r.whole, r.quiet = true, true, true
				f.pages.add(leaf(r.shown, r))
			}
			continue
		}
		n := leaf(r.shown, r)
		f.pages.add(n)
		library.add(&node{name: s.shownName(lang), key: n.key, gone: n.gone})
		f.dav.add(&node{name: r.shown, key: n.key, gone: n.gone, hidden: true})
	}
	uniqueNodes(library.items)
	if len(library.items) > 0 {
		f.dav.add(library)
	}
	return f
}

// libraryNode opens a Library folder: a root, or a folder of Drive's own with a root for each part. there is false for
// one that is not shown (nothing uses it any more and it is empty).
func (f *davFS) libraryNode(l LibraryFolder, base davRoot, lang string, leaf func(string, davRoot) *node) (n *node, there bool) {
	unused := l.State == "unused"
	holds := false
	open := func(r davRoot, name, at string) *node {
		r.at = at
		if r.store != nil {
			root, err := openPlace(r.store, at, !unused)
			switch {
			case err == nil:
				f.opened = append(f.opened, root)
				r.root = root
				placeTrouble.clear(l.Space + "/" + at)
				holds = holds || unused && countItems(root, ".") > 0
			case unused && errors.Is(err, os.ErrNotExist):
				f.lost[r.key] = r
				return nil
			default:
				placeTrouble.note(l.Space+"/"+at, err)
			}
		}
		return leaf(name, r)
	}
	if len(l.Parts) == 0 {
		n = open(base, l.Root, l.At)
	} else {
		n = &node{name: l.Root, made: true}
		var names []string
		for _, part := range l.Parts {
			names = append(names, inLanguage(part.Names, lang, part.ID))
		}
		names = numberedNames(names)
		for i, part := range l.Parts {
			r := base
			r.key, r.shown = l.Root+"~"+part.ID, l.Root+"/"+names[i]
			n.add(open(r, names[i], part.At))
		}
	}
	if n == nil || unused && !holds {
		// Not used and empty, or its storage is away and nobody can say: nothing to show. (Its root stays, for what was
		// deleted from it: that can be restored.)
		for _, k := range append([]*node{n}, partsOf(n)...) {
			if k != nil {
				delete(f.away, k.key)
			}
		}
		f.unlisted[l.Root] = l.Name
		return nil, false
	}
	return n, true
}

func partsOf(n *node) []*node {
	if n == nil {
		return nil
	}
	return n.items
}

// openPlace opens a folder's place in its space, part by part and never through a link (an app may write in the space:
// a link there would lead elsewhere). make makes what is missing, as the household's.
func openPlace(space *os.Root, at string, make bool) (*os.Root, error) {
	top, err := space.Open(".")
	if err != nil {
		return nil, err
	}
	defer top.Close()
	dir, err := openBeneath(top, at)
	if errors.Is(err, os.ErrNotExist) && make {
		if err = makePlace(top, at); err == nil {
			dir, err = openBeneath(top, at)
		}
	}
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	return os.OpenRoot(fmt.Sprintf("/proc/self/fd/%d", dir.Fd()))
}

// openBeneath opens a folder under dir, refusing a link anywhere in the path.
func openBeneath(dir *os.File, rel string) (*os.File, error) {
	fd, err := unix.Openat2(int(dir.Fd()), rel, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: rel, Err: err}
	}
	return os.NewFile(uintptr(fd), rel), nil
}

func makePlace(top *os.File, at string) error {
	dir := top
	for _, part := range strings.Split(at, "/") {
		err := unix.Mkdirat(int(dir.Fd()), part, 0o775)
		made := err == nil
		if err != nil && !errors.Is(err, unix.EEXIST) {
			return &os.PathError{Op: "mkdir", Path: at, Err: err}
		}
		next, err := openBeneath(dir, part)
		if err != nil {
			return err
		}
		defer next.Close()
		if made {
			if err := next.Chown(HouseholdUID, HouseholdGID); err != nil {
				return err
			}
			if err := next.Chmod(0o775 | os.ModeSetgid); err != nil {
				return err
			}
		}
		dir = next
	}
	return nil
}

// linkFromBox gives a file in Drive's own folder a name in the root, never one that is taken.
func linkFromBox(r davRoot, boxed, to string) error { return linkBetween(r.inBox(), boxed, r, to) }

// linkBetween gives a file a second name, in another root on the same volume too.
func linkBetween(from davRoot, fromRel string, to davRoot, toRel string) error {
	if from.root == to.root {
		return from.root.Link(fromRel, toRel)
	}
	src, err := from.root.Open(path.Dir(fromRel))
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := to.root.Open(path.Dir(toRel))
	if err != nil {
		return err
	}
	defer dst.Close()
	if err := unix.Linkat(int(src.Fd()), path.Base(fromRel), int(dst.Fd()), path.Base(toRel), 0); err != nil {
		return &os.LinkError{Op: "link", Old: fromRel, New: toRel, Err: err}
	}
	return nil
}

// troubles logs a folder that can't be served once, until it can be again.
type troubles struct {
	mu   sync.Mutex
	log  *slog.Logger
	seen map[string]bool
}

var placeTrouble troubles

func (t *troubles) note(place string, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.seen[place] {
		return
	}
	if t.seen == nil {
		t.seen = map[string]bool{}
	}
	t.seen[place] = true
	if t.log == nil {
		return
	}
	if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
		t.log.Error("a Library folder is not served: a link or a file is where the folder should be", "folder", place)
		return
	}
	t.log.Error("a Library folder is not served", "folder", place, "error", err)
}

func (t *troubles) clear(place string) {
	t.mu.Lock()
	delete(t.seen, place)
	t.mu.Unlock()
}

// moveBetween renames a file or folder from one root to another on the same volume (also from or to Drive's own
// folder), keeping it the same file. Unless over is set, nothing already there is replaced: errExists.
func moveBetween(from davRoot, fromRel string, to davRoot, toRel string, over bool) error {
	if from.root == to.root {
		if over {
			return from.root.Rename(fromRel, toRel)
		}
		return renameNoReplace(from, fromRel, toRel)
	}
	src, err := from.root.Open(path.Dir(fromRel))
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := to.root.Open(path.Dir(toRel))
	if err != nil {
		return err
	}
	defer dst.Close()
	sfd, dfd := int(src.Fd()), int(dst.Fd())
	name, as := path.Base(fromRel), path.Base(toRel)
	fail := func(err error) error { return &os.LinkError{Op: "rename", Old: fromRel, New: toRel, Err: err} }
	if over {
		if err := unix.Renameat(sfd, name, dfd, as); err != nil {
			return fail(err)
		}
		return nil
	}
	info, err := from.root.Lstat(fromRel)
	if err != nil {
		return err
	}
	if exists(to, toRel) {
		return errExists
	}
	if info.Mode().IsRegular() {
		if err := unix.Linkat(sfd, name, dfd, as, 0); err == nil {
			return from.root.Remove(fromRel)
		} else if errors.Is(err, unix.EEXIST) {
			return errExists
		}
		// A volume that refuses links: the look above stands for it.
	}
	if err := unix.Renameat(sfd, name, dfd, as); err != nil {
		return fail(err)
	}
	return nil
}
