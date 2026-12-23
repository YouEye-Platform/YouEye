package drive

import (
	"bytes"
	"container/heap"
	"errors"
	"maps"
	"net/http"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

// Search and Recent, from the index (index.go). The index knows volumes and no people: what a person may see of one is
// worked out from the config and the shares of the moment, at every request.

const (
	searchMax    = 200
	searchWords  = 10
	recentMax    = 100
	recentWindow = 30 * 24 * time.Hour
	// hitsMax is how many hits are looked for on the disk to answer the best of them.
	hitsMax = 60_000
)

// searchItem is a file or folder found, recent or starred.
type searchItem struct {
	Entry
	// Path is its page path, Place the name of the place it is in (Home, a Library folder, Shared with me) and Folder the
	// page path of the folder it is in.
	Path   string `json:"path"`
	Place  string `json:"place"`
	Folder string `json:"folder"`
	// Changed is when it last changed or arrived, in Recent.
	Changed *time.Time `json:"changed,omitempty"`
	// Also are the other page paths the person sees a starred item at.
	Also []string `json:"also,omitempty"`
	// Missing: a star's item is not there now, or no longer the person's to see.
	Missing bool `json:"missing,omitempty"`
	// ReadOnly: the person may only look at it. Top: it is a shared item itself, which nobody but its owner renames,
	// moves or deletes.
	ReadOnly bool `json:"read_only,omitempty"`
	Top      bool `json:"top,omitempty"`
}

type searchResults struct {
	Entries []searchItem `json:"entries"`
	// Partial: not everything of the person's is in the index yet, or a disk did not answer in time.
	Partial bool `json:"partial"`
	More    bool `json:"more"`
}

// searchPlace is one place a person sees, as a part of a volume.
type searchPlace struct {
	// key is its root's. page is the page path of its top, and label its name.
	key, page, label string
	// volume is the volume it is on, and at its top there ("" for the whole volume).
	volume, at string
	// item: a shared item, which is found itself. A Home or a Library folder is not: only what is in it.
	item, quiet, view bool
}

// holds is whether a path in the volume is something of the place.
func (p searchPlace) holds(volume, stored string) bool {
	switch {
	case volume != p.volume:
		return false
	case stored == p.at:
		return p.item
	}
	return p.at == "" || strings.HasPrefix(stored, p.at+"/")
}

// show is the page path of what is at a path in the volume.
func (p searchPlace) show(stored string) string {
	return path.Join(p.page, strings.TrimPrefix(stored, p.at))
}

func (p searchPlace) found(stored string) searchItem {
	full := p.show(stored)
	item := searchItem{Entry: Entry{Name: path.Base(full)}, Path: full, Place: p.label, Folder: path.Dir(full),
		ReadOnly: p.view, Top: p.item && stored == p.at}
	if item.Top {
		item.Folder = "/" + WithMeRoot
	}
	return item
}

// searchPlaces are the places a person sees now, with what others share when shares is set. A place whose storage is
// away is none.
func searchPlaces(f *davFS, shares bool) []searchPlace {
	c := f.config
	if c == nil {
		return nil
	}
	lang := pageLanguage(f.person, c.Web)
	labels := map[string]string{"home": word("home", lang)}
	for _, l := range c.LibraryFor(f.person) {
		labels[l.Root] = l.Name
	}
	for _, s := range c.SharedFor(f.person.ID) {
		labels[shareName(s.Group)] = inLanguage(s.Names, lang, s.Name)
	}
	var places []searchPlace
	for key, r := range f.roots {
		if r.share != "" {
			continue
		}
		top, _, _ := strings.Cut(r.shown, "/")
		label := labels[top]
		if label == "" {
			label = top
		}
		places = append(places, searchPlace{key: key, page: "/" + r.shown, label: label, volume: r.volume, at: r.at, quiet: r.quiet, view: r.view})
	}
	if shares {
		for _, share := range f.shares.with(c, f.person.ID) {
			if now, state := f.openShared(share); state == shareServed {
				places = append(places, f.sharedPlace(now))
			}
		}
	}
	slices.SortFunc(places, func(a, b searchPlace) int { return strings.Compare(a.key, b.key) })
	return places
}

// sharedPlace is a share of the person's that was opened.
func (f *davFS) sharedPlace(share Share) searchPlace {
	key := shareKey + share.ID
	r, ok := f.files[key]
	if !ok {
		r = f.roots[key]
	}
	return searchPlace{key: key, page: "/" + path.Join(WithMeRoot, share.ID, share.name()), label: word("with-me", pageLanguage(f.person, f.config.Web)),
		volume: r.volume, at: share.Path, item: true, quiet: r.quiet, view: r.view}
}

// scope is a place to look through, or a folder in it.
type scope struct {
	searchPlace
	// inside is the folder in the volume whose contents are asked for (narrowed); else all of the place is.
	inside   string
	narrowed bool
}

// searchScopes are the places a request asks for: all of the person's, or what is in one folder (in, a page path).
func searchScopes(f *davFS, in string) ([]scope, error) {
	in = strings.TrimSuffix(in, "/")
	var scopes []scope
	if in == "" || in == "/"+WithMeRoot {
		for _, p := range searchPlaces(f, true) {
			if in == "" || p.item {
				scopes = append(scopes, scope{searchPlace: p, inside: p.at})
			}
		}
		return scopes, nil
	}
	t, err := lookAt(f, in)
	var ae *apiError
	if errors.As(err, &ae) && ae.Status == http.StatusNotFound {
		return nil, nil // (a folder that is gone, or no longer the person's, has nothing in it)
	}
	if err != nil {
		return nil, err
	}
	targets := []target{t}
	if t.made != nil {
		targets = t.parts(f)
	}
	places := searchPlaces(f, false)
	if id := t.root.share; id != "" {
		share, _ := f.shares.get(id)
		places = []searchPlace{f.sharedPlace(share)}
	}
	for _, t := range targets {
		inside := t.root.stored(t.rel)
		if inside == "." {
			inside = ""
		}
		for _, p := range places {
			if p.key == t.root.key {
				scopes = append(scopes, scope{searchPlace: p, inside: inside, narrowed: true})
			}
		}
	}
	return scopes, nil
}

// match is one hit: where an entry of a volume's index is, and the place the person sees it in.
type match struct {
	place      *scope
	stored     string
	id         uint32
	exact, dir bool
	when       int64
}

// better says which of two hits comes first.
func better(a, b match) bool {
	if a.exact != b.exact {
		return a.exact
	}
	if a.dir != b.dir {
		return a.dir
	}
	if a.when != b.when {
		return a.when > b.when
	}
	if a.place.key != b.place.key {
		return a.place.key < b.place.key
	}
	return a.id < b.id
}

func inOrder(a, b match) int {
	switch {
	case better(a, b):
		return -1
	case better(b, a):
		return 1
	}
	return 0
}

// matches are the best hits so far, the worst of them on top: a common word needs no list of every file.
type matches []match

func (m matches) Len() int           { return len(m) }
func (m matches) Less(i, j int) bool { return better(m[j], m[i]) }
func (m matches) Swap(i, j int)      { m[i], m[j] = m[j], m[i] }
func (m *matches) Push(x any)        { *m = append(*m, x.(match)) }
func (m *matches) Pop() any          { i := len(*m) - 1; v := (*m)[i]; *m = (*m)[:i]; return v }

// keep adds a hit if it is among the best, and answers whether one was left out.
func (m *matches) keep(hit match, most int) bool {
	if len(*m) < most {
		heap.Push(m, hit)
		return false
	}
	if better(hit, (*m)[0]) {
		(*m)[0] = hit
		heap.Fix(m, 0)
	}
	return true
}

// tops are the places on one volume, by the entries they begin at.
type tops map[uint32]*scope

// placeOf is the place an entry is seen in: the nearest above it. nil: the person sees it in none.
func (t tops) placeOf(tree *nameTree, id uint32) *scope {
	if place := t[id]; place != nil {
		if place.item && !place.narrowed {
			return place
		}
		return nil // (the top of a Library folder, which is in the list of places, or the folder that is looked through)
	}
	for id != 0 {
		id = tree.entries[id].parent
		if place := t[id]; place != nil {
			return place
		}
	}
	return nil
}

// asked is what a request asks of the index: of each entry whether it is wanted, how good a hit it is, and when it
// changed.
type asked func(*nameTree, indexEntry) (yes, exact bool, when int64)

// find looks through the index for the best hits, one volume at a time.
func (x *nameIndex) find(scopes []scope, most int, recent bool, ask asked) (hits matches, partial, more bool) {
	volumes := map[string][]*scope{}
	for i := range scopes {
		s := &scopes[i]
		volumes[s.volume] = append(volumes[s.volume], s)
	}
	for volume, of := range volumes {
		r := x.root(volume)
		if r == nil {
			partial = true
			continue
		}
		some, notAll, left := r.find(of, most, recent, ask)
		hits = append(hits, some...)
		partial, more = partial || notAll, more || left
	}
	slices.SortFunc(hits, inOrder)
	if len(hits) > most {
		hits, more = hits[:most], true
	}
	return hits, partial, more
}

func (r *indexRoot) find(scopes []*scope, most int, recent bool, ask asked) (hits matches, partial, more bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	places, quiet := tops{}, tops{}
	for _, s := range scopes {
		top := r.lookup(s.inside)
		there := top != 0 || s.inside == ""
		if recent && s.quiet {
			// What is in a quiet place is left out also where another place of the person's holds it.
			if there {
				quiet[top] = s
			}
			continue
		}
		// What was shared a moment ago from a computer is not indexed yet; what has a hidden name never is.
		partial = partial || !r.ready || r.late > 0 || !there && s.item && !hiddenPath(s.inside)
		if there {
			places[top] = s
		}
	}
	if len(places) == 0 {
		return nil, partial, false
	}
	maps.Copy(places, quiet)
	tree := &r.nameTree
	for i, e := range tree.entries {
		if e.length == 0 {
			continue
		}
		yes, exact, when := ask(tree, e)
		if !yes {
			continue
		}
		place := places.placeOf(tree, uint32(i))
		if place == nil || recent && place.quiet {
			continue
		}
		if hits.keep(match{place: place, id: uint32(i), exact: exact, dir: e.dir, when: when}, most) {
			more = true
		}
	}
	for i := range hits {
		hits[i].stored = tree.path(hits[i].id)
	}
	return hits, partial, more
}

// hitPath is where a hit is on the box.
type hitPath struct{ volume, stored string }

func (m match) at() hitPath { return hitPath{m.place.volume, m.stored} }

// onDisk asks the disk about hits: found has those it answered for, as they are now, or nil for one that is not there.
// What a computer moved or renamed a moment ago is still where it was in the index, where it may be nobody else's to know
// of: an item shared since, or shared under the name another had. silent are the volumes whose disk did not answer for
// all of theirs in time.
func (f *davFS) onDisk(x *nameIndex, hits []match, recent bool) (found map[hitPath]*searchItem, silent []string) {
	type folder struct {
		place  *scope
		stored string
	}
	volumes := map[string]map[folder][]match{}
	for _, hit := range hits {
		in := volumes[hit.place.volume]
		if in == nil {
			in = map[folder][]match{}
			volumes[hit.place.volume] = in
		}
		dir := folder{hit.place, path.Dir(hit.stored)}
		in[dir] = append(in[dir], hit)
	}
	var mu sync.Mutex
	answers := map[hitPath]*searchItem{}
	silent = x.askAll(slices.Collect(maps.Keys(volumes)), func(volume string) {
		for at, of := range volumes[volume] {
			f.inFolder(at.place, at.stored, of, recent, func(hit match, item *searchItem) {
				mu.Lock()
				defer mu.Unlock()
				answers[hit.at()] = item
			})
		}
	})
	// (A silent disk may still answer, after us.)
	mu.Lock()
	defer mu.Unlock()
	return maps.Clone(answers), silent
}

// inFolder looks for hits that are all in one folder, and tells of each as the disk answers.
func (f *davFS) inFolder(place *scope, stored string, hits []match, recent bool, tell func(match, *searchItem)) {
	dir, dev, err := f.openFolder(place.searchPlace, stored)
	if err == nil {
		defer dir.Close()
	}
	for _, hit := range hits {
		var item *searchItem
		if err == nil {
			if st, ok, err := visibleStat(dir, path.Base(hit.stored), dev); err == nil && ok && folderStat(st) == hit.dir {
				found := place.found(hit.stored)
				found.stat(st)
				if recent {
					changed := time.UnixMilli(hit.when).UTC()
					found.Changed = &changed
				}
				item = &found
			}
		}
		tell(hit, item)
	}
}

// results are the best hits that are on the disk. When a folder was moved away over SMB, many of the best in the index may
// be gone: then more are asked for.
func (f *davFS) results(x *nameIndex, scopes []scope, most int, recent bool, ask asked) searchResults {
	looked := map[hitPath]*searchItem{}
	var there []match // (what is there on the disks that went silent)
	silent := false
	for want := most + most/4; ; {
		hits, partial, more := x.find(scopes, want, recent, ask)
		found, mute := f.onDisk(x, slices.DeleteFunc(slices.Clone(hits), func(hit match) bool { _, ok := looked[hit.at()]; return ok }), recent)
		maps.Copy(looked, found)
		gone := func(hit match) bool { return looked[hit.at()] == nil }
		if len(mute) > 0 {
			// (What else there is of theirs isn't known, and must not stand in the way of the others'.)
			silent = true
			theirs := slices.DeleteFunc(slices.Clone(hits), func(hit match) bool { return !slices.Contains(mute, hit.place.volume) || gone(hit) })
			there = append(there, theirs...)
			scopes = slices.DeleteFunc(slices.Clone(scopes), func(s scope) bool { return slices.Contains(mute, s.volume) })
			continue
		}
		hits = append(slices.DeleteFunc(hits, gone), there...)
		if len(hits) < most && more {
			if want < hitsMax {
				want *= 8
				continue
			}
			partial = true
		}
		slices.SortFunc(hits, inOrder)
		if len(hits) > most {
			hits, more = hits[:most], true
		}
		items := make([]searchItem, len(hits))
		for i, hit := range hits {
			items[i] = *looked[hit.at()]
		}
		return searchResults{Entries: items, Partial: partial || silent, More: more}
	}
}

// stat fills in what the disk says of an item.
func (item *searchItem) stat(st unix.Stat_t) {
	item.Dir, item.Modified = folderStat(st), time.Unix(st.Mtim.Sec, st.Mtim.Nsec).UTC()
	if !item.Dir {
		item.Size, item.Thumb = st.Size, thumbKind(strings.ToLower(path.Ext(item.Name)))
	}
}

// openFolder opens a folder of a volume a place is on, never through a link.
func (f *davFS) openFolder(place searchPlace, stored string) (*os.File, uint64, error) {
	root, found := f.roots[place.key]
	if !found {
		root = f.files[place.key]
	}
	if root.box() == nil {
		return nil, 0, errNotFound
	}
	dir, err := root.box().Open(".")
	if err != nil {
		return nil, 0, err
	}
	var top unix.Stat_t
	if err := unix.Fstat(int(dir.Fd()), &top); err != nil {
		dir.Close()
		return nil, 0, err
	}
	if stored == "." || stored == "" {
		return dir, top.Dev, nil
	}
	for _, name := range strings.Split(stored, "/") {
		if !shown(name) || !validName(name) {
			dir.Close()
			return nil, 0, errNotFound
		}
		child, err := openChild(dir, name, top.Dev)
		dir.Close()
		if err != nil {
			return nil, 0, err
		}
		dir = child
	}
	return dir, top.Dev, nil
}

// visible looks at something of a place on the disk. false: it is not there, or it is hidden.
func (f *davFS) visible(place searchPlace, stored string) (st unix.Stat_t, ok bool) {
	dir, dev, err := f.openFolder(place, path.Dir(stored))
	if err != nil {
		return st, false
	}
	defer dir.Close()
	st, ok, err = visibleStat(dir, path.Base(stored), dev)
	return st, ok && err == nil
}

func hiddenPath(rel string) bool {
	return slices.ContainsFunc(strings.Split(rel, "/"), func(name string) bool { return !shown(name) || !validName(name) })
}

func (d *Drive) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	folded := foldName(q)
	var words [][]byte
	for _, word := range strings.Fields(folded) {
		words = append(words, []byte(word))
	}
	if !utf8.ValidString(q) || utf8.RuneCountInString(q) > 200 || len(words) == 0 || len(words) > searchWords {
		d.fail(w, errBadRequest)
		return
	}
	d.answerFrom(w, r, searchMax, false, func(tree *nameTree, e indexEntry) (bool, bool, int64) {
		name := tree.key(e)
		for _, word := range words {
			if !bytes.Contains(name, word) {
				return false, false, 0
			}
		}
		return true, string(name) == folded, e.modified
	})
}

// handleRecent answers the files that changed or arrived in the last 30 days, newest first. What arrives with an old
// date (a photo from a phone, a copy) counts from when Drive first saw it.
func (d *Drive) handleRecent(w http.ResponseWriter, r *http.Request) {
	now := time.Now()
	since := now.Add(-recentWindow).UnixMilli()
	d.answerFrom(w, r, recentMax, true, func(_ *nameTree, e indexEntry) (bool, bool, int64) {
		when := max(e.modified, e.seen)
		if e.modified > now.Add(time.Hour).UnixMilli() {
			when = e.seen // (a clock that was wrong: such a file would be the newest for years)
		}
		return !e.dir && when >= since, false, when
	})
}

func (d *Drive) answerFrom(w http.ResponseWriter, r *http.Request, most int, recent bool, ask asked) {
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	scopes, err := searchScopes(fsys, r.URL.Query().Get("in"))
	if err != nil {
		d.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, fsys.results(&d.index, scopes, most, recent, ask))
}
