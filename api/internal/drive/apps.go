package drive

import (
	lru "container/list"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// The apps folder: an app's own files (config apps[].files) beside Home and the shared folders, one folder per app
// the person may open, in Drive's pages, over WebDAV and over SMB. What is in an app's folder is read in the app with
// the person's own key (apps_door.go), as the app's `drive:` declares: WebDAV (apps_webdav.go) or folders made from its
// JSON lists (apps_tree.go). Nothing of it is kept on disk; listings are kept in memory for listKeep.

// AppsRoot is the apps folder's name; AppsRootTaken is its name when a shared folder is already called that.
const (
	AppsRoot      = "apps"
	AppsRootTaken = "apps_files"
)

// listKeep is how long a listing of an app's folder is used before Drive asks the app again (a change made through
// Drive drops it at once).
const listKeep = 60 * time.Second

// listDoubt is how old a listing must be before a download that contradicts it makes Drive drop it: an app whose list
// tells another size than its downloads is not asked for the whole list again at each file.
const listDoubt = 5 * time.Second

// appsRootName is the apps folder's name in a config.
func appsRootName(c *Config) string {
	for _, s := range c.Shared {
		if shareName(s.Group) == AppsRoot {
			return AppsRootTaken
		}
	}
	return AppsRoot
}

// appItem is a file or folder in an app.
type appItem struct {
	Name     string
	Dir      bool
	Size     int64
	Modified time.Time
	// ref is what the app knows it by: its real name (WebDAV), or its id (a list).
	ref string
	// What the pages show of it, where the app says it.
	Type  string
	Title string
	Taken time.Time
	Tags  []string
	// Open is its page in the app (a path and query on the app's web address).
	Open string
	// Thumb is whether the app has a thumbnail of it.
	Thumb bool
	// Write is whether files may be put in it (a folder) or it may be deleted (a file).
	Write bool
	// list is the listing it comes from (its key in the app).
	list string
	// dated is whether Modified is when the app says the file last changed (not when a photo was taken, or nothing).
	dated bool
	// told is whether Size is what the app's download itself told (openRange), not only its list.
	told bool
	// unmarked is a download that says neither its length nor its end: its end may be a break.
	unmarked bool
}

// appList is what an app's folder holds.
type appList struct {
	items []appItem
	// more is whether the app has more there than Drive reads (itemsMax).
	more bool
	// until is when it is asked for again: listKeep after it came, unless what it was made with ends before.
	until time.Time
	// size asks the app for one file's size, where its list does not give them (-1 in items; askSizes).
	size func(ctx context.Context, ref string) (int64, bool)
}

// appsService is Drive's one way to the apps: the door, the HTTP client and the listings in memory.
type appsService struct {
	door   *doorClient
	client *http.Client
	now    func() time.Time
	log    *slog.Logger

	mu    sync.Mutex
	lists map[string]appListing // person/app/inner → listing (keepList, dropList)
	// listsUsed are their keys, the one used last first; listsCount is how many items they hold.
	listsUsed  *lru.List
	listsCount int
	// fetches are the listings being fetched now: everyone who wants one waits for the same.
	fetches map[string]*appFetch
	// sizes are file sizes a download told and its list did not, or told differently (person/app/listing, ref).
	sizes map[string]appSize
	// gens counts the changes of a person's app (person/app/), and reloads the config's: a listing fetched before
	// either is not kept (genOf adds them up).
	gens    map[string]uint64
	reloads uint64
	// asking holds the calls for sizes to a person's app (person/app/) to statAtOnce, however many folders are open.
	asking map[string]chan struct{}
	// names are the names given in each folder (apps_names.go), by its listing's key; a person's apps by the person.
	names map[string]*appNames
	// namesUsed are their keys, the folder looked into last first; namesCount is how many names they hold.
	namesUsed  *lru.List
	namesCount int
}

// genOf is a person's app's change count (s.mu held): it goes up at a change of that app and at every reload.
func (s *appsService) genOf(prefix string) uint64 { return s.gens[prefix] + s.reloads }

// appSize is the size a download (or the app, asked for it) told of a file its list gives listed for (-1: none).
type appSize struct {
	size, listed int64
	until        time.Time
}

type appListing struct {
	appList
	at   time.Time
	used *lru.Element // its place in appsService.listsUsed
}

// appFetch is one listing being fetched, for everyone who waits for it.
type appFetch struct {
	gen    uint64
	done   chan struct{} // closed once list and err are there
	list   appList
	err    error
	wait   int // how many wait; the last one to leave ends it, unless only sizes are missing
	cancel context.CancelFunc
	// there is closed once the list is there and only sizes are asked for (sizing): that ends by itself, and is kept
	// for the next one. Who can't wait for the end takes the list as it is (asFar): part, copied at partAt.
	there  chan struct{}
	sizing bool
	begun  time.Time
	// ends is when the asking for sizes ends: statBudget after it began, or after someone came to wait for it again.
	// cut is whether files were left unasked then, with nobody waiting.
	ends   time.Time
	cut    bool
	part   []appItem
	partAt time.Time
}

// patience is how long a request with a time limit (the filesystem's, fuseLimit) waits for the sizes of a listing
// begun at begun: two thirds of the time it has left, so that a big folder opens over SMB at the first try, and no
// longer than one that came at the start, so that only the first look into it waits. Without a limit (the pages,
// WebDAV) it waits for all of them, and one that needs none (noSizes) for nothing.
func patience(ctx context.Context, begun time.Time) (time.Duration, bool) {
	if ctx.Value(noSizesKey{}) != nil {
		return 0, true
	}
	end, ok := ctx.Deadline()
	if !ok {
		return 0, false
	}
	return max(0, min(time.Until(end)*2/3, fuseLimit*2/3-time.Since(begun))), true
}

type noSizesKey struct{}

// noSizes is a request that only needs to know which file it is, such as a download (which tells the size itself).
func noSizes(ctx context.Context) context.Context { return context.WithValue(ctx, noSizesKey{}, true) }

// partKeep is how long a copy of a listing whose sizes are still being told is used for everyone who can't wait.
const partKeep = time.Second

// asFar is a listing with the sizes told so far.
func (s *appsService) asFar(f *appFetch) appList {
	s.mu.Lock()
	defer s.mu.Unlock()
	f.wait--
	out := f.list
	if f.sizing {
		if f.part == nil || time.Since(f.partAt) > partKeep {
			f.part, f.partAt = append([]appItem(nil), f.list.items...), time.Now()
		}
		out.items = f.part
	}
	return out
}

func newAppsService(stateDir string) *appsService {
	return &appsService{door: newDoorClient(stateDir), client: newAppClient(), now: time.Now, log: slog.Default(),
		lists: map[string]appListing{}, listsUsed: lru.New(), fetches: map[string]*appFetch{}, sizes: map[string]appSize{}, gens: map[string]uint64{},
		asking: map[string]chan struct{}{}, names: map[string]*appNames{}, namesUsed: lru.New()}
}

func listKey(person, app, inner string) string { return person + "/" + app + "/" + inner }

// listed is a listing from memory, or fetched now (and kept). It is fetched once for everyone who wants it at the same
// time; each waits only as long as its own request does (patience: for the sizes, not that long). When nobody waits any
// more the fetch ends, but not while only sizes are missing: they are there for the next one.
func (s *appsService) listed(ctx context.Context, person, app, inner string, fetch func(ctx context.Context) (appList, error)) (appList, error) {
	if err := ctx.Err(); err != nil {
		return appList{}, err
	}
	k, prefix := listKey(person, app, inner), person+"/"+app+"/"
	s.mu.Lock()
	if l, ok := s.lists[k]; ok && s.now().Before(l.until) {
		s.listsUsed.MoveToFront(l.used)
		s.mu.Unlock()
		return l.appList, nil
	}
	gen := s.genOf(prefix)
	f := s.fetches[k]
	if f == nil || f.gen != gen {
		// (One begun before a change in the app is not for a request that came after it.)
		fctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
		f = &appFetch{gen: gen, done: make(chan struct{}), there: make(chan struct{}), begun: time.Now(), cancel: cancel}
		s.fetches[k] = f
		go s.fetchListing(fctx, f, k, prefix, inner, fetch)
	}
	if f.wait++; f.wait == 1 && f.sizing {
		f.ends = time.Now().Add(statBudget)
	}
	s.mu.Unlock()
	var enough <-chan time.Time
	if d, ok := patience(ctx, f.begun); ok {
		t := time.NewTimer(d)
		defer t.Stop()
		enough = t.C
	}
	var there chan struct{} // (nil, never chosen, until it waited enough)
	for ctx.Err() == nil {
		select {
		case <-f.done:
			return f.list, f.err
		case <-enough:
			there = f.there
		case <-there:
			return s.asFar(f), nil
		case <-ctx.Done():
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if f.wait--; f.wait == 0 && !f.sizing {
		f.cancel()
		if s.fetches[k] == f {
			delete(s.fetches, k)
		}
	}
	return appList{}, ctx.Err()
}

// fetchListing fetches a listing and keeps it, unless the app changed (through Drive) or the person's access did
// meanwhile: then it is used by those who wait, not kept.
func (s *appsService) fetchListing(ctx context.Context, f *appFetch, k, prefix, inner string, fetch func(ctx context.Context) (appList, error)) {
	defer f.cancel()
	list, err := fetch(ctx)
	for i := range list.items {
		list.items[i].list = inner
	}
	if err == nil && list.size != nil {
		if !s.askSizes(ctx, f, k, prefix, list) {
			err = context.Canceled
		}
		list = f.list // (whole now: nobody writes to it any more)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if list.until.IsZero() {
		list.until = s.now().Add(listKeep)
	}
	defer close(f.done) // (kept first: who waited finds it in memory)
	f.list, f.err, f.sizing, f.part = list, err, false, nil
	if s.fetches[k] == f {
		delete(s.fetches, k)
	}
	if err != nil || s.genOf(prefix) != f.gen {
		return
	}
	// (Also one whose time is over already, or whose asking was cut: the next one takes its sizes and asks the rest.)
	if f.cut {
		list.until = time.Time{}
	}
	s.keepList(k, list)
}

// listsStay is how long a listing nobody uses any more stays in memory: past listKeep only its sizes are taken
// (knownSizes), so someone who looks into a folder once a day doesn't wait for all of them each time. listsMost and
// listedMost are how many listings, and how many items in all of them, stay: those used last. A computer that looks
// through a whole app (Properties, a search, a backup) would make it all of them otherwise.
const (
	listsStay  = 48 * time.Hour
	listsMost  = 4096
	listedMost = 200000
)

// keepList keeps a listing, and drops the ones used longest ago when there are too many (s.mu held).
func (s *appsService) keepList(k string, list appList) {
	s.dropList(k)
	kept := s.listsUsed.PushFront(k)
	s.lists[k] = appListing{appList: list, at: s.now(), used: kept}
	s.listsCount += len(list.items)
	for last := s.listsUsed.Back(); last != kept; last = s.listsUsed.Back() {
		key := last.Value.(string)
		if len(s.lists) <= listsMost && s.listsCount <= listedMost && s.now().Sub(s.lists[key].at) <= listsStay {
			break
		}
		s.dropList(key)
	}
}

// dropList drops a listing (s.mu held).
func (s *appsService) dropList(k string) {
	if l, ok := s.lists[k]; ok {
		s.listsUsed.Remove(l.used)
		s.listsCount -= len(l.items)
		delete(s.lists, k)
	}
}

// statAtOnce is how many files' sizes Drive asks a person's app at a time, for lists without sizes; statBudget is how
// long it asks for one listing. The files after that show no size, and are the first to be asked for the next time.
const statAtOnce = 4

var statBudget = time.Minute

// askSizes asks for the sizes a fetched list does not have, for those who wait and for the listing in memory; false
// when nobody waited for it. When the app or the person's access changes, it goes on only for those who wait, and a
// listing nobody waits for makes room for one that someone does. A size that can't be had stays unknown: a download's
// answer tells it (openRange).
func (s *appsService) askSizes(ctx context.Context, f *appFetch, k, prefix string, list appList) bool {
	size := list.size
	list.size = nil
	s.mu.Lock()
	if f.wait == 0 {
		s.mu.Unlock()
		return false
	}
	ask := s.knownSizes(f, k, prefix, list.items)
	f.list, f.sizing, f.ends = list, true, time.Now().Add(statBudget)
	close(f.there)
	slots := s.asking[prefix]
	if slots == nil {
		slots = make(chan struct{}, statAtOnce)
		s.asking[prefix] = slots
	}
	s.mu.Unlock()
	next := 0 // in ask (s.mu held)
	one := func() bool {
		slots <- struct{}{} // (each is held for one call, appCallLimit at most)
		s.mu.Lock()
		left := time.Until(f.ends)
		if next >= len(ask) || left <= 0 || (f.wait == 0 && s.genOf(prefix) != f.gen) {
			s.mu.Unlock()
			<-slots
			return false
		}
		if f.wait == 0 && s.othersWait(f, prefix) {
			s.mu.Unlock()
			<-slots
			time.Sleep(sizeYield)
			return true
		}
		file := ask[next]
		next++
		s.mu.Unlock()
		defer func() { <-slots }()
		ctx, cancel := context.WithTimeout(ctx, left)
		defer cancel()
		if told, ok := size(ctx, file.ref); ok {
			s.mu.Lock()
			f.list.items[file.at].Size = told
			s.mu.Unlock()
		}
		return true
	}
	var wg sync.WaitGroup
	for range min(statAtOnce, len(ask)) {
		wg.Go(func() {
			for one() {
			}
		})
	}
	wg.Wait()
	s.mu.Lock()
	defer s.mu.Unlock()
	f.cut = next < len(ask) && f.wait == 0
	return true
}

// sizeYield is how long a listing nobody waits for steps back for one that someone does.
const sizeYield = 50 * time.Millisecond

// othersWait is whether someone waits for the sizes of another listing of the person's app (s.mu held).
func (s *appsService) othersWait(f *appFetch, prefix string) bool {
	for k, g := range s.fetches {
		if g != f && g.sizing && g.wait > 0 && strings.HasPrefix(k, prefix) {
			return true
		}
	}
	return false
}

// unsizedFile is a file to ask the size of: its place in the listing, and what the app knows it by.
type unsizedFile struct {
	at  int
	ref string
}

// knownSizes puts the sizes known from the listing before into items, and is what is left to ask (s.mu held). A file
// the app has not changed since has its size; one of an app that doesn't say when a file changed has it until it is
// told anew, so that none comes and goes.
func (s *appsService) knownSizes(f *appFetch, k, prefix string, items []appItem) []unsizedFile {
	known := map[string]appItem{}
	if s.genOf(prefix) == f.gen {
		for _, it := range s.lists[k].items {
			if learnt, ok := s.sizes[k+"\x00"+it.ref]; ok && learnt.listed == it.Size && s.now().Before(learnt.until) {
				it.Size = learnt.size
			}
			if it.Size >= 0 {
				known[it.ref] = it
			}
		}
	}
	var ask, again []unsizedFile
	for i, it := range items {
		if it.Dir || it.Size >= 0 {
			continue
		}
		was, ok := known[it.ref]
		switch {
		case !ok || was.dated != it.dated || (it.dated && !was.Modified.Equal(it.Modified)):
			ask = append(ask, unsizedFile{i, it.ref})
		case it.dated:
			items[i].Size = was.Size
		default:
			items[i].Size = was.Size
			again = append(again, unsizedFile{i, it.ref})
		}
	}
	return append(ask, again...)
}

// forgetApp drops a person's listings of an app (after a change, or a new key).
func (s *appsService) forgetApp(person, app string) {
	prefix := person + "/" + app + "/"
	s.mu.Lock()
	s.gens[prefix]++
	for k := range s.lists {
		if strings.HasPrefix(k, prefix) {
			s.dropList(k)
		}
	}
	for k := range s.sizes {
		if strings.HasPrefix(k, prefix) {
			delete(s.sizes, k)
		}
	}
	s.mu.Unlock()
}

// reload drops what a new config no longer allows: the door's answers and the listings of anyone who can't see the
// app now.
func (s *appsService) reload(c *Config) {
	s.door.keep(c)
	allowed := map[string]bool{}
	for _, a := range c.Apps {
		for _, p := range c.People {
			if a.Files.Has(p.ID) {
				allowed[p.ID+"/"+a.ID+"/"] = true
			}
		}
	}
	s.mu.Lock()
	for k := range s.lists {
		if !allowed[appPrefix(k)] {
			s.dropList(k)
		}
	}
	for k := range s.sizes {
		if !allowed[appPrefix(k)] {
			delete(s.sizes, k)
		}
	}
	// A fetch in flight across a reload is used once and not kept (it may be for someone who lost the app).
	s.reloads++
	s.mu.Unlock()
}

// appPrefix is a cache key's person/app/.
func appPrefix(k string) string {
	person, rest, _ := strings.Cut(k, "/")
	app, _, _ := strings.Cut(rest, "/")
	return person + "/" + app + "/"
}

func sizeKey(person, app string, it appItem) string {
	return listKey(person, app, it.list) + "\x00" + it.ref
}

// sizesToldOf puts the sizes downloads told into a listing (the listing in memory stays as it is).
func (v *appView) sizesToldOf(a AppFolders, items []appItem) []appItem {
	v.s.mu.Lock()
	defer v.s.mu.Unlock()
	if len(v.s.sizes) == 0 {
		return items
	}
	copied := false
	for i, it := range items {
		if it.Dir {
			continue
		}
		known, ok := v.s.sizes[sizeKey(v.person.ID, a.ID, it)]
		if !ok || known.listed != it.Size || !v.s.now().Before(known.until) {
			continue
		}
		if !copied {
			items, copied = append([]appItem(nil), items...), true
		}
		items[i].Size = known.size
	}
	return items
}

// gen is a person's app's change count now (learnSize keeps nothing from before a change).
func (v *appView) gen(a AppFolders) uint64 {
	v.s.mu.Lock()
	defer v.s.mu.Unlock()
	return v.s.genOf(v.person.ID + "/" + a.ID + "/")
}

// learnSize is what a download told of it, a file whose list told another size, or none: the size is kept for
// listKeep, and a listing it contradicts is dropped (the file changed in the app), unless the app changed since gen.
func (v *appView) learnSize(a AppFolders, it appItem, gen uint64, size int64) {
	if size < 0 {
		return
	}
	key := sizeKey(v.person.ID, a.ID, it)
	v.s.mu.Lock()
	defer v.s.mu.Unlock()
	if v.s.genOf(v.person.ID+"/"+a.ID+"/") != gen {
		return
	}
	if size == it.Size {
		if v.s.sizes[key].listed == it.Size {
			delete(v.s.sizes, key)
		}
		return
	}
	if len(v.s.sizes) > 16384 {
		for key, s := range v.s.sizes {
			if !v.s.now().Before(s.until) {
				delete(v.s.sizes, key)
			}
		}
		if len(v.s.sizes) > 16384 {
			// All fresh: they are learnt again as needed.
			clear(v.s.sizes)
		}
	}
	v.s.sizes[key] = appSize{size: size, listed: it.Size, until: v.s.now().Add(listKeep)}
	if it.Size >= 0 {
		v.s.doubt(listKey(v.person.ID, a.ID, it.list), true)
	}
}

// doubt ends a listing a download contradicts, if it is older than listDoubt (s.mu held): it is fetched again. When the
// file's size is known now, the listing stays for the sizes the next one takes from it (knownSizes).
func (s *appsService) doubt(key string, known bool) {
	if l, ok := s.lists[key]; ok && s.now().Sub(l.at) >= listDoubt {
		if l.until = (time.Time{}); known {
			s.lists[key] = l
		} else {
			s.dropList(key)
		}
	}
}

// notAsListed drops the listing of a file whose download, which tells no size, went on past the size listed or ended
// before it.
func (v *appView) notAsListed(rel string, it appItem) {
	if a, _, err := v.split(rel); err == nil {
		v.dropListing(a, it)
	}
}

func (v *appView) dropListing(a AppFolders, it appItem) {
	v.s.mu.Lock()
	defer v.s.mu.Unlock()
	v.s.doubt(listKey(v.person.ID, a.ID, it.list), false)
}

// appView is one person's apps folder.
type appView struct {
	s      *appsService
	door   string
	person Person
	// apps by their folder's name.
	apps  map[string]AppFolders
	names []string
}

// appsFor is a person's apps folder: the apps whose files they may see, each under a name of its own.
func (s *appsService) appsFor(c *Config, p Person) *appView {
	v := &appView{s: s, door: c.Door, person: p, apps: map[string]AppFolders{}}
	var mine []AppFolders
	for _, a := range c.Apps {
		if a.Files.Has(p.ID) {
			mine = append(mine, a)
		}
	}
	sort.Slice(mine, func(i, j int) bool { return mine[i].ID < mine[j].ID })
	items := make([]appItem, len(mine))
	for i, a := range mine {
		items[i] = appItem{Name: a.Files.Name, ref: a.ID, Dir: true}
	}
	s.nameItems(p.ID, items, func(a, b string) bool { return a < b }, false)
	for i, a := range mine {
		v.apps[items[i].Name] = a
		v.names = append(v.names, items[i].Name)
	}
	sort.Slice(v.names, func(i, j int) bool { return strings.ToLower(v.names[i]) < strings.ToLower(v.names[j]) })
	return v
}

// empty is whether the person sees no app's files (the apps folder is then not shown at all).
func (v *appView) empty() bool { return v == nil || len(v.apps) == 0 }

// appSource is what is inside one app's folder (inner is the path under it, "" for the folder itself).
type appSource interface {
	list(ctx context.Context, inner string) (appList, error)
	stat(ctx context.Context, inner string) (appItem, error)
	// open reads a file from offset to its end.
	open(ctx context.Context, inner string, offset int64) (io.ReadCloser, appItem, error)
	thumbnail(ctx context.Context, inner string) (*http.Response, error)
	// put sends a file to the folder dir under name; the name it got.
	put(ctx context.Context, dir, name string, src io.ReaderAt, size int64, o putOptions) (string, error)
	mkdir(ctx context.Context, inner string) error
	// over: replace a file already at to (a rename over SMB, as rename(2) does).
	move(ctx context.Context, from, to string, copy, over bool) error
	remove(ctx context.Context, inner string) error
}

// putOptions is how a file is sent to an app.
type putOptions struct {
	// modified is the file's own time.
	modified time.Time
	// free takes another free name when the name is in use (else what is there is written over).
	free bool
	// fresh is a file at a name that had none: one that came there since is not written over (errExists).
	fresh bool
	// again is the name an earlier try sent this file under without hearing how it ended: the app may have it.
	again string
	// naming hears the name the file is about to be sent under.
	naming func(name string)
}

// unsureError is a send whose whole file went to the app, and no answer said whether the app kept it.
type unsureError struct{ err error }

func (e *unsureError) Error() string { return "the app may have the file: " + e.err.Error() }
func (e *unsureError) Unwrap() error { return e.err }

// split is an app and the path inside its folder.
func (v *appView) split(rel string) (AppFolders, string, error) {
	rel = strings.Trim(rel, "/")
	name, inner, _ := strings.Cut(rel, "/")
	a, ok := v.apps[name]
	if !ok {
		a, ok = v.apps[norm.NFC.String(name)] // as listed, however its accents are written
	}
	if !ok {
		return AppFolders{}, "", errNotFound
	}
	if inner != "" && path.Clean(inner) != inner {
		return AppFolders{}, "", errBadRequest
	}
	for _, part := range strings.Split(inner, "/") {
		if inner != "" && !validName(part) {
			return AppFolders{}, "", errBadName
		}
	}
	return a, inner, nil
}

// source is the app's folder, with the person's key (made now if the app makes keys and none was made yet).
func (v *appView) source(ctx context.Context, a AppFolders) (appSource, error) {
	key, err := v.s.door.key(ctx, v.door, a.ID, v.person.ID, true)
	if err != nil {
		return nil, err
	}
	if a.Files.Kind == "webdav" && key.decl.WebDAV != nil {
		return &webdavSource{view: v, app: a, decl: *key.decl.WebDAV}, nil
	}
	if a.Files.Kind == "tree" && len(key.decl.Tree) > 0 {
		return &treeSource{view: v, app: a, decl: key.decl.Tree}, nil
	}
	return nil, stateErr("not_installed")
}

// state is how an app's folder stands for the person without making anything: "" (it opens), or a reason.
func (v *appView) state(ctx context.Context, a AppFolders) string {
	_, err := v.s.door.key(ctx, v.door, a.ID, v.person.ID, false)
	var st *appState
	if errors.As(err, &st) {
		return st.Reason
	}
	if err != nil {
		return "busy"
	}
	return ""
}

func (v *appView) top() []appItem {
	out := make([]appItem, 0, len(v.names))
	for _, name := range v.names {
		out = append(out, appItem{Name: name, Dir: true, ref: v.apps[name].ID, Write: v.apps[name].Files.Write})
	}
	return out
}

// List is what is in a folder under the apps folder ("" for the apps folder itself).
func (v *appView) List(ctx context.Context, rel string) ([]appItem, error) {
	l, err := v.Listing(ctx, rel)
	return l.items, err
}

// Listing is List, with whether the app has more there than Drive reads.
func (v *appView) Listing(ctx context.Context, rel string) (appList, error) {
	if strings.Trim(rel, "/") == "" {
		return appList{items: v.top()}, nil
	}
	a, inner, err := v.split(rel)
	if err != nil {
		return appList{}, err
	}
	src, err := v.source(ctx, a)
	if err != nil {
		return appList{}, err
	}
	l, err := src.list(ctx, inner)
	if err != nil {
		return appList{}, err
	}
	l.items = v.sizesToldOf(a, l.items)
	return l, nil
}

// Stat is one file or folder under the apps folder.
func (v *appView) Stat(ctx context.Context, rel string) (appItem, error) {
	if strings.Trim(rel, "/") == "" {
		return appItem{Name: "", Dir: true}, nil
	}
	a, inner, err := v.split(rel)
	if err != nil {
		return appItem{}, err
	}
	if inner == "" {
		// The app's folder itself: no call to the app (a listing of the apps folder stays quick).
		for _, it := range v.top() {
			if it.ref == a.ID {
				return it, nil
			}
		}
		return appItem{}, errNotFound
	}
	src, err := v.source(ctx, a)
	if err != nil {
		return appItem{}, err
	}
	it, err := src.stat(ctx, inner)
	if err != nil {
		return appItem{}, err
	}
	return v.sizesToldOf(a, []appItem{it})[0], nil
}

// Open reads a file from offset. The item's Size is the file's by the download's own answer where that tells it (told),
// whatever the app's list said.
func (v *appView) Open(ctx context.Context, rel string, offset int64) (io.ReadCloser, appItem, error) {
	a, inner, err := v.split(rel)
	if err != nil {
		return nil, appItem{}, err
	}
	if inner == "" {
		return nil, appItem{}, errNotFound
	}
	src, err := v.source(ctx, a)
	if err != nil {
		return nil, appItem{}, err
	}
	return src.open(ctx, inner, offset)
}

// shownAs is rel by the names Drive shows: an item may also be asked for by its own name in the app (findReal), and the
// two are then one place. What isn't there keeps its name.
func (v *appView) shownAs(ctx context.Context, rel string) (string, error) {
	app, inner, _ := strings.Cut(strings.Trim(rel, "/"), "/")
	out, parts := app, strings.Split(inner, "/")
	for i, part := range parts {
		it, err := v.Stat(ctx, out+"/"+part)
		if errors.Is(err, errNotFound) {
			return path.Join(out, path.Join(parts[i:]...)), nil
		}
		if err != nil {
			return "", err
		}
		out += "/" + it.Name
	}
	return out, nil
}

// Thumbnail is the app's own small picture of a file.
func (v *appView) Thumbnail(ctx context.Context, rel string) (*http.Response, error) {
	a, inner, err := v.split(rel)
	if err != nil {
		return nil, err
	}
	src, err := v.source(ctx, a)
	if err != nil {
		return nil, err
	}
	return src.thumbnail(ctx, inner)
}

// changing is the app and its source for a change at rel: refused at once for an app nobody may change.
func (v *appView) changing(ctx context.Context, rel string) (AppFolders, string, appSource, error) {
	a, inner, err := v.split(rel)
	if err != nil {
		return AppFolders{}, "", nil, err
	}
	if !a.Files.Write {
		return AppFolders{}, "", nil, errAppReadOnly
	}
	src, err := v.source(ctx, a)
	if err != nil {
		return AppFolders{}, "", nil, err
	}
	return a, inner, src, nil
}

// fresh drops the listings of the app rel is in, so what is asked next is what the app has now.
func (v *appView) fresh(rel string) {
	if a, _, err := v.split(rel); err == nil {
		v.s.forgetApp(v.person.ID, a.ID)
	}
}

// Put sends a file into the folder dir (free: under a free name when name is taken; else over what is there).
func (v *appView) Put(ctx context.Context, dir, name string, src io.ReaderAt, size int64, modified time.Time, free bool) (string, error) {
	return v.Send(ctx, dir, name, src, size, putOptions{modified: modified, free: free})
}

// Send is Put with every option.
func (v *appView) Send(ctx context.Context, dir, name string, src io.ReaderAt, size int64, o putOptions) (string, error) {
	if !validName(name) {
		return "", errBadName
	}
	a, inner, s, err := v.changing(ctx, dir)
	if err != nil {
		return "", err
	}
	defer v.s.forgetApp(v.person.ID, a.ID)
	return s.put(ctx, inner, name, src, size, o)
}

// Mkdir makes a folder.
func (v *appView) Mkdir(ctx context.Context, rel string) error {
	a, inner, s, err := v.changing(ctx, rel)
	if err != nil {
		return err
	}
	if inner == "" {
		return errTop
	}
	defer v.s.forgetApp(v.person.ID, a.ID)
	return s.mkdir(ctx, inner)
}

// Move moves (or copies) inside one app's folder.
func (v *appView) Move(ctx context.Context, from, to string, copy bool) error {
	return v.move(ctx, from, to, copy, false)
}

// MoveOver moves a file inside an app onto a name that may be taken, replacing that file in one step in the app (an
// editor's save over SMB: write a new file, rename it over the old one).
func (v *appView) MoveOver(ctx context.Context, from, to string) error {
	return v.move(ctx, from, to, false, true)
}

func (v *appView) move(ctx context.Context, from, to string, copy, over bool) error {
	a, fromInner, s, err := v.changing(ctx, from)
	if err != nil {
		return err
	}
	b, toInner, err := v.split(to)
	if err != nil {
		return err
	}
	if a.ID != b.ID {
		return errCrossApp
	}
	if fromInner == "" || toInner == "" {
		return errTop
	}
	defer v.s.forgetApp(v.person.ID, a.ID)
	return s.move(ctx, fromInner, toInner, copy, over)
}

// Delete deletes a file or folder (into the app's own trash, where it has one).
func (v *appView) Delete(ctx context.Context, rel string) error {
	a, inner, s, err := v.changing(ctx, rel)
	if err != nil {
		return err
	}
	if inner == "" {
		return errTop
	}
	defer v.s.forgetApp(v.person.ID, a.ID)
	return s.remove(ctx, inner)
}

// Rmdir deletes a folder with nothing in it, as rmdir(2) does: looked at afresh in the app, never by a listing in memory
// (someone may just have put a file there). ENOTEMPTY when it holds something.
func (v *appView) Rmdir(ctx context.Context, rel string) error {
	a, inner, s, err := v.changing(ctx, rel)
	if err != nil {
		return err
	}
	if inner == "" {
		return errTop
	}
	v.s.forgetApp(v.person.ID, a.ID)
	defer v.s.forgetApp(v.person.ID, a.ID)
	it, err := s.stat(ctx, inner)
	if err != nil {
		return err
	}
	if !it.Dir {
		return syscall.ENOTDIR
	}
	l, err := s.list(ctx, inner)
	if err != nil {
		return err
	}
	if len(l.items) > 0 || l.more {
		return syscall.ENOTEMPTY
	}
	return s.remove(ctx, inner)
}

var errCrossApp = &apiError{http.StatusBadRequest, "cross_app"}

// find is a name in a listing.
func find(items []appItem, name string) (appItem, bool) {
	for _, it := range items {
		if it.Name == name {
			return it, true
		}
	}
	return appItem{}, false
}

// findReal is find, and an item by its own name in the app when Drive shows it under another one: a program that just
// made ".draft" finds it by that name, though the folder lists it as "_.draft". An accented letter is the same one
// written as one character or as a letter and its mark (a Mac's names; Nextcloud keeps every name in the first form).
// The names shown come first, in either form.
func findReal(items []appItem, name string) (appItem, bool) {
	if it, ok := findShown(items, name); ok {
		return it, true
	}
	for _, it := range items {
		if it.ref == name {
			return it, true
		}
	}
	if isASCII(name) {
		return appItem{}, false
	}
	name = norm.NFC.String(name)
	for _, it := range items {
		if norm.NFC.String(it.ref) == name {
			return it, true
		}
	}
	return appItem{}, false
}

// findShown is find, however the name's accents are written (those Drive shows are composed: safeAppName). For an app
// whose items have ids of their own, which are no names.
func findShown(items []appItem, name string) (appItem, bool) {
	if it, ok := find(items, name); ok || isASCII(name) {
		return it, ok
	}
	return find(items, norm.NFC.String(name))
}

func isASCII(s string) bool {
	for i := range len(s) {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// safeAppName is a name from an app as Drive shows it: no "/", NUL or control characters, a leading "." shown as
// "_." (it is not hidden), trailing dots and spaces trimmed, at most 255 bytes; fallback when nothing is left.
func safeAppName(s, fallback string) string {
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "_")
	}
	s = norm.NFC.String(s) // as a Mac asks for it over SMB, however the app keeps it
	s = strings.Map(func(r rune) rune {
		switch {
		case r == '/' || r == '\\':
			return '_'
		case r < 0x20 || r == 0x7f:
			return -1
		}
		return r
	}, s)
	s = strings.TrimRight(strings.TrimSpace(s), ". ")
	if strings.HasPrefix(s, ".") {
		s = "_" + s
	}
	s = truncateName(s, 255)
	if s == "" || s == internalDir || !validName(s) {
		if fallback != "" && fallback != s {
			return safeAppName(fallback, "")
		}
		return "_"
	}
	return s
}

// idLess orders ids: numbers by value, before other ids, which go by their text.
func idLess(a, b string) bool {
	x, errA := strconv.ParseUint(a, 10, 64)
	y, errB := strconv.ParseUint(b, 10, 64)
	switch {
	case errA == nil && errB == nil:
		return x < y
	case errA == nil:
		return true
	case errB == nil:
		return false
	}
	return a < b
}

// sortItems puts folders first, then by name.
func sortItems(items []appItem) {
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].Dir != items[j].Dir {
			return items[i].Dir
		}
		return strings.ToLower(items[i].Name) < strings.ToLower(items[j].Name)
	})
}

// appLinkFor is an item's page in the app on its web address (config URL), or "".
func appLinkFor(a AppFolders, open string) string {
	if a.URL == "" || open == "" {
		return ""
	}
	return strings.TrimSuffix(a.URL, "/") + open
}

// appStateError is how the pages hear of an app's folder that can't be read now: app_no_key, app_add_key,
// app_refused (409: the person can do something), app_busy (503), app_unreachable (502), app_gone (404).
func appStateError(st *appState) *apiError {
	switch st.Reason {
	case "no_key", "add_key", "refused":
		return &apiError{http.StatusConflict, "app_" + st.Reason}
	case "busy":
		return &apiError{http.StatusServiceUnavailable, "app_busy"}
	case "unreachable":
		return &apiError{http.StatusBadGateway, "app_unreachable"}
	}
	return &apiError{http.StatusNotFound, "app_gone"}
}
