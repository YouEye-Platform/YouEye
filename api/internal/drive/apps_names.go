package drive

import (
	lru "container/list"
	"context"
	"fmt"
	"path"
	"sort"
	"strings"
	"time"
)

// An app may have many items of one name, and Drive tells them apart by a number. A person, a computer or a program acts
// on the name it was shown, often long after, so a name must go on meaning the same item: Drive remembers which item
// has which name past the listing, also while items come and go. (The pages send the item's id too: byID.)

// nameHeldFor is how long the name of an item that is gone from the app goes to no other item.
const nameHeldFor = time.Hour

// namesKeep is how long a folder nobody looks into any more has its names remembered.
const namesKeep = 24 * time.Hour

// namesFolders and namesMost are how many folders, and how many names in all of them, are remembered: those looked into
// last. A computer that looks through a whole app (Properties, a search, a backup) would make it all of them otherwise.
const (
	namesFolders = 4096
	namesMost    = 200000
)

// appNames are the names of one folder's items.
type appNames struct {
	shown map[string]shownName // by the item's ref
	// held are names (in lower case) of items that are gone or renamed.
	held map[string]heldName
	used time.Time
	// at is its place in appsService.namesUsed, and count how many names it had when they were counted last.
	at    *lru.Element
	count int
	kind  naming
}

// naming is what the names in a folder are.
type naming int

const (
	// namedOnce are the apps' own folders.
	namedOnce naming = iota
	// titled are the titles of items the app knows by an id: the name of one that is gone is held for a while.
	titled
	// fileNames are the names the app itself knows its files by: a new file of a name is the same one to everybody.
	fileNames
)

type shownName struct {
	own  string // the item's own name in the app, made safe
	dir  bool
	name string
}

type heldName struct {
	ref   string
	was   shownName
	until time.Time
}

// nameItems gives every item of a folder its name (giveNames); one that had a name here keeps it.
func (s *appsService) nameItems(key string, items []appItem, less func(a, b string) bool, kind naming) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	was := s.names[key]
	if was == nil {
		was = &appNames{held: map[string]heldName{}, at: s.namesUsed.PushFront(key)}
		s.names[key] = was
	}
	s.namesUsed.MoveToFront(was.at)
	was.used, was.kind = now, kind
	for name, h := range was.held {
		if !now.Before(h.until) {
			delete(was.held, name)
		}
	}
	if kind == titled {
		// (Held first, so that what came in the same moment doesn't get it.)
		left := make(map[string]bool, len(items))
		for _, it := range items {
			left[it.ref] = was.keeps(it)
		}
		for ref, old := range was.shown {
			if !left[ref] {
				was.held[strings.ToLower(old.name)] = heldName{ref: ref, was: old, until: now.Add(nameHeldFor)}
			}
		}
	}
	was.shown = giveNames(items, less, was)
	s.namesCount += len(was.shown) + len(was.held) - was.count
	was.count = len(was.shown) + len(was.held)
	// (The one looked into longest ago is last; this folder's own names stay.)
	for last := s.namesUsed.Back(); last != was.at; last = s.namesUsed.Back() {
		k := last.Value.(string)
		n := s.names[k]
		if len(s.names) <= namesFolders && s.namesCount <= namesMost && now.Sub(n.used) <= namesKeep {
			break
		}
		s.namesUsed.Remove(last)
		s.namesCount -= n.count
		delete(s.names, k)
	}
}

// ownName lets an item of a folder go by its own name again, without the number it was told apart by: a person gives it
// that name.
func (s *appsService) ownName(key, ref string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := s.names[key]
	if n == nil {
		return
	}
	it, ok := n.shown[ref]
	if !ok {
		return
	}
	for other, o := range n.shown {
		if other != ref && strings.ToLower(o.name) == strings.ToLower(it.own) {
			// (One came with that name meanwhile: the next listing tells them apart.)
			delete(n.shown, ref)
			return
		}
	}
	// Said here, not left to the next listing: one that was on its way before the change still has what was there then.
	it.name = it.own
	n.shown[ref] = it
}

// keeps is whether an item is there as before, so its name stays.
func (n *appNames) keeps(it appItem) bool {
	old, ok := n.shown[it.ref]
	return ok && old.own == n.safe(it.Name, it.ref) && old.dir == it.Dir
}

func (n *appNames) safe(name, fallback string) string {
	return safeAppName(name, fallback, n.kind == fileNames)
}

// letGo gives a name held in an app's folders back: the person puts something new there.
func (s *appsService) letGo(person, app, name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prefix := listKey(person, app, "")
	for k, n := range s.names {
		if strings.HasPrefix(k, prefix) {
			delete(n.held, strings.ToLower(n.safe(name, name)))
		}
	}
}

// uniqueNames makes every item's name safe and unique in its folder (as SMB sees them: case does not tell names
// apart): equal names get " (2)", " (3)" before their extension, in the order of their refs (ids), so the same
// listing gives the same names each time.
func uniqueNames(items []appItem, less func(a, b string) bool) { giveNames(items, less, &appNames{}) }

// giveNames is uniqueNames for a folder whose items had names before. It answers the names now.
func giveNames(items []appItem, less func(a, b string) bool, was *appNames) map[string]shownName {
	shown := make(map[string]shownName, len(items))
	order := make([]int, 0, len(items))
	// A numbered name never takes the name another item has as its own, wherever it comes in the order.
	own, used := map[string]bool{}, map[string]bool{}
	for i := range items {
		it := &items[i]
		keeps := was.keeps(*it)
		it.Name = was.safe(it.Name, it.ref)
		own[strings.ToLower(it.Name)] = true
		if keeps {
			old := was.shown[it.ref]
			it.Name = old.name
			used[strings.ToLower(old.name)] = true
			shown[it.ref] = old
			continue
		}
		order = append(order, i)
	}
	// (One that comes back has the name still held for it.)
	back := make(map[string]heldName, len(was.held))
	for _, h := range was.held {
		if other, ok := back[h.ref]; !ok || h.until.After(other.until) {
			back[h.ref] = h
		}
	}
	// The next number to try for a name, so that a folder of one name is not counted through again for each item.
	next := map[string]int{}
	sort.SliceStable(order, func(a, b int) bool { return less(items[order[a]].ref, items[order[b]].ref) })
	for _, i := range order {
		name, ref := items[i].Name, items[i].ref
		taken := func(key string) bool {
			h, held := was.held[key]
			return used[key] || held && h.ref != ref
		}
		given := name
		if h, ok := back[ref]; ok && h.was.own == name && h.was.dir == items[i].Dir && !used[strings.ToLower(h.was.name)] {
			given = h.was.name
		} else if taken(strings.ToLower(name)) {
			stem, ext := nameParts(name)
			if items[i].Dir {
				stem, ext = name, ""
			}
			stem = truncateName(stem, 255-len(ext)-12)
			series := strings.ToLower(stem + "/" + ext)
			for n := max(next[series], 2); ; n++ {
				given = fmt.Sprintf("%s (%d)%s", stem, n, ext)
				if key := strings.ToLower(given); !taken(key) && !own[key] {
					next[series] = n + 1
					break
				}
			}
		}
		used[strings.ToLower(given)] = true
		shown[ref] = shownName{own: name, dir: items[i].Dir, name: given}
		items[i].Name = given
	}
	return shown
}

// byID is where the item a page names by its path and its id is now: under the name it has now in the same folder, or
// nowhere (errNotFound), never another item that has the name. Without an id the path alone counts.
func (v *appView) byID(ctx context.Context, rel, id string) (string, error) {
	rel = strings.Trim(rel, "/")
	if id == "" || rel == "" {
		return rel, nil
	}
	dir := path.Dir(rel)
	if dir == "." {
		dir = ""
	}
	items, err := v.List(noSizes(ctx), dir)
	if err != nil {
		return "", err
	}
	for _, it := range items {
		if it.ref == id {
			return path.Join(dir, it.Name), nil
		}
	}
	return "", errNotFound
}
