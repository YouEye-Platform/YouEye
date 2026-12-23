package drive

import (
	"net/http"
	"os"
	"path"
	"slices"
	"strings"
)

// Shared with me: what others share from their Homes, beside a person's own Home and the Library. A shared folder is one
// more root, opened at the folder itself, so nothing in it (a link the owner left there) leads to the rest of their Home.
// A shared file has its folder opened with only the file's own name, and is never among the roots: nothing that goes
// through them meets what lies beside it. Both are opened for one request, when its path gets there, and only while the
// share is one of the person's: Stop sharing, or another level, counts from the next request.

// shareKey begins the key of a shared item's root; the share's id follows.
const shareKey = WithMeRoot + "~"

var (
	errNotShared = &apiError{http.StatusNotFound, "not_shared"}
	// errOwnerFull: the Home the shared item is in has no room.
	errOwnerFull = &apiError{http.StatusInsufficientStorage, "owner_full"}
)

// fault is an error of a change in the root, as its person is told of it: the room that ran out may be another's.
func (r davRoot) fault(err error) error {
	if r.share != "" && err != nil && fileError(err) == errFull {
		return errOwnerFull
	}
	return err
}

// withShares adds what others share with the person: on the pages under with-me/<share id>, for a computer in a folder
// for each owner.
func (f *davFS) withShares(s *shareStore) *davFS {
	f.shares = s
	if f.config == nil {
		return f
	}
	all := s.with(f.config, f.person.ID)
	if len(all) == 0 {
		return f
	}
	pages := &node{name: WithMeRoot, made: true, closed: true}
	byOwner := map[string][]Share{}
	for _, share := range all {
		pages.add(&node{name: share.ID, made: true, closed: true, items: []*node{f.sharedNode(share, share.name())}})
		byOwner[share.Owner] = append(byOwner[share.Owner], share)
	}
	f.pages.add(pages)

	// People of one name get their number over everyone in Drive, whether they share something or not, so the folder of
	// one never becomes another's when someone starts or stops sharing. (A share's own number is in its record.)
	people := slices.SortedFunc(slices.Values(f.config.People), func(a, b Person) int { return strings.Compare(a.ID, b.ID) })
	names := make([]string, len(people))
	for i, p := range people {
		names[i] = asFolderName(p.shownName(), "Home")
	}
	withMe := &node{name: word("with-me", pageLanguage(f.person, f.config.Web)), made: true, sharing: true}
	for i, name := range numberedNames(names) {
		owner := people[i].ID
		items := byOwner[owner]
		if len(items) == 0 {
			continue
		}
		from := &node{name: name, made: true, sharing: true, saves: f.savesNode(owner, items)}
		for _, share := range items {
			n := f.sharedNode(share, share.shown())
			if share.Kind == "file" {
				n.owner, n.saves = owner, from.saves
			}
			from.add(n)
		}
		withMe.add(from)
	}
	f.dav.add(withMe)
	return f
}

func (f *davFS) sharedNode(share Share, name string) *node {
	return &node{name: name, key: shareKey + share.ID, open: func(n *node) {
		now, state := f.openShared(share)
		n.gone, n.missing = state == shareUnavailable, state != shareServed && state != shareUnavailable
		if n.missing && now.Away != nil && now.Away.By == f.person.ID && now.level(f.person.ID) == levelEdit {
			n.missing, n.held = false, true
		}
		if now.Kind == "file" {
			n.sole = now.name()
		}
	}}
}

// openShared opens a share of the person's, once for a request.
func (f *davFS) openShared(share Share) (Share, string) {
	key := shareKey + share.ID
	if state, ok := f.opening[key]; ok {
		if now, ok := f.shares.get(share.ID); ok {
			share = now
		}
		return share, state
	}
	if f.opening == nil {
		f.opening = map[string]string{}
	}
	item, state := f.shares.openShare(f.config, share, true)
	if now, ok := f.shares.get(share.ID); ok {
		share = now // (where a search found it)
	}
	level := share.level(f.person.ID)
	if item != nil && level == "" {
		item.close()
		item, state = nil, shareNotFound
	}
	f.opening[key] = state
	if state == shareUnavailable {
		f.away[key] = true
	}
	if item == nil {
		return share, state
	}
	f.opened = append(f.opened, item.home, item.dir)
	r := davRoot{root: item.dir, uid: item.owner.UID, gid: item.owner.UID, fileMode: 0o600, dirMode: 0o700, key: key,
		store: item.home, at: share.Path, volume: HomePath(share.Owner), view: level != levelEdit, quiet: true,
		owner: share.Owner, share: share.ID, shown: path.Join(WithMeRoot, share.ID, share.name())}
	if share.Kind == "folder" {
		f.roots[key] = r
		return share, state
	}
	r.shown = path.Join(WithMeRoot, share.ID)
	if r.at = path.Dir(share.Path); r.at == "." {
		r.at = ""
	}
	r.sole = item.info
	f.keep(key, r)
	return share, state
}

// root is the root with a key, for what names it by that (a trash item, an upload): a shared folder is opened now. A
// shared file is none.
func (f *davFS) root(key string) (davRoot, bool) {
	if r, ok := f.roots[key]; ok {
		return r, true
	}
	id, ok := strings.CutPrefix(key, shareKey)
	if !ok || f.config == nil || f.shares == nil {
		return davRoot{}, false
	}
	share, ok := f.shares.get(id)
	if _, here := f.config.Person(share.Owner); !ok || !here || share.level(f.person.ID) == "" {
		return davRoot{}, false
	}
	f.openShared(share)
	r, ok := f.roots[key]
	return r, ok
}

// uploadRoot is root, and a shared file's for a new version of it.
func (f *davFS) uploadRoot(key string) (davRoot, bool) {
	if r, ok := f.root(key); ok {
		return r, true
	}
	r, ok := f.files[key]
	return r, ok && strings.HasPrefix(key, shareKey)
}

// rootOf is the root a node is (for a shared file, its folder).
func (f *davFS) rootOf(n *node) davRoot {
	if n.sole != "" || n.saved() {
		return f.files[n.key]
	}
	return f.roots[n.key]
}

// openShares opens every folder shared with the person, for what looks at all of them (the trash).
func (f *davFS) openShares() {
	if f.config == nil {
		return
	}
	for _, share := range f.shares.with(f.config, f.person.ID) {
		if share.Kind == "folder" {
			f.openShared(share)
		}
	}
}

// sharedCount is how many items others share with the person.
func (f *davFS) sharedCount() int {
	count := 0
	if f.config != nil {
		for _, share := range f.shares.with(f.config, f.person.ID) {
			if _, state := f.openShared(share); state == shareServed || state == shareUnavailable {
				count++
			}
		}
	}
	return count
}

// open opens what is at a path in the root to read it: for a shared file, only that file.
func (r davRoot) open(rel string) (*os.File, error) {
	if r.sole != nil {
		return r.openSole(rel, os.O_RDONLY)
	}
	return r.root.Open(rel)
}

// openSole opens a shared file, for a change in place too. It must still be the file the share was looked up as: nothing is
// made or emptied that merely has its name.
func (r davRoot) openSole(name string, flag int) (*os.File, error) {
	file, err := r.root.OpenFile(name, flag&^(os.O_CREATE|os.O_EXCL|os.O_TRUNC), 0)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err == nil && !os.SameFile(info, r.sole) {
		err = &os.PathError{Op: "open", Path: name, Err: os.ErrNotExist}
	}
	if err == nil && flag&os.O_TRUNC != 0 {
		err = file.Truncate(0)
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}
