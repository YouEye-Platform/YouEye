package drive

import (
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// Starred: the files and folders a person comes back to. A star is on a place on a volume, not on a page path: names
// of places follow the language, and one folder may be reached as a Library folder, in its space, or as something
// shared. It follows what Drive itself renames and moves, whoever does it, and stays when its item is deleted.

const (
	starsSchema = "youeye.drive.stars.v1"
	starsMax    = 1000
	// starBack is how long a star that followed a rename may go back to the old name (gone).
	starBack = 10 * time.Minute
)

var errStarLimit = &apiError{http.StatusConflict, "star_limit"}

// star is what is kept of a starred item beside where it is: the place the person starred it in, and what they saw last.
type star struct {
	Root  string `json:"root"`
	Path  string `json:"path"`
	Place string `json:"place"`

	// was is where it was before the last rename, and moved when that was.
	was   string
	moved time.Time
}

type starsFile struct {
	Schema string `json:"schema"`
	// People are each person's stars, by where the item is (starKey).
	People map[string]map[string]star `json:"people"`
}

type starStore struct {
	mu     sync.Mutex
	file   string
	people map[string]map[string]star
	dirty  bool
}

// starKey is where something is on a volume, as the file has it: "home/<person>/<path>", "shared/<space>/<path>".
func starKey(volume, stored string) string {
	return path.Join(strings.TrimPrefix(volume, MountRoot+"/"), stored)
}

// reload reads the stars once, and deletes those of people who are gone (none when keep is empty: a box not set up yet,
// or people nobody could read).
func (s *starStore) reload(state string, keep map[string]bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.file == "" {
		file := filepath.Join(state, "stars.json")
		data := starsFile{Schema: starsSchema}
		raw, err := readNoFollow(file)
		if err == nil {
			if err = json.Unmarshal(raw, &data); err == nil && data.Schema != starsSchema {
				err = errors.New("the stars have another schema")
			}
		} else if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
		if err != nil {
			return err // (nothing is written over them)
		}
		if data.People == nil {
			data.People = map[string]map[string]star{}
		}
		s.file, s.people = file, data.People
	}
	for id := range s.people {
		if len(keep) > 0 && !keep[id] {
			delete(s.people, id)
			s.dirty = true
		}
	}
	return s.save()
}

func (s *starStore) save() error {
	if !s.dirty {
		return nil
	}
	raw, err := json.Marshal(starsFile{Schema: starsSchema, People: s.people})
	if err == nil {
		err = writeFileAtomic(s.file, raw, 0o600)
	}
	s.dirty = err != nil
	return err
}

// of are a person's stars.
func (s *starStore) of(person string) (map[string]star, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.file == "" {
		return nil, errors.New("the stars can't be read")
	}
	return maps.Clone(s.people[person]), nil
}

// change replaces a person's stars by what edit makes of a copy of them, once that is on disk.
func (s *starStore) change(person string, edit func(map[string]star)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.file == "" {
		return errors.New("the stars can't be read")
	}
	before := s.people[person]
	next := maps.Clone(before)
	if next == nil {
		next = map[string]star{}
	}
	edit(next)
	if len(next) > starsMax && len(next) > len(before) {
		return errStarLimit
	}
	s.people[person], s.dirty = next, true
	if err := s.save(); err != nil {
		s.people[person] = before
		return err
	}
	return nil
}

// saw notes where a person sees each of their stars now, for when they no longer do. It is written with the next change.
func (s *starStore) saw(person string, places []searchPlace) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, on := range s.people[person] {
		if place, stored, ok := on.placeOf(places, key); ok && (on.Path != place.show(stored) || on.Place != place.label) {
			on.Path, on.Place = place.show(stored), place.label
			s.people[person][key] = on
			s.dirty = true
		}
	}
}

// moved takes every star on an item, and on what is in it, along to where it went.
func (s *starStore) moved(from, to string) {
	s.follow(func(key string, _ star) (string, bool) {
		return to + strings.TrimPrefix(key, from), under(key, from)
	})
}

// gone is told of a file a computer deleted. A program that saves by renaming the old file away, writing a new one under
// its name and deleting the old one has only saved it: the star goes back to the name.
func (s *starStore) gone(r davRoot, rel string) {
	at := starKey(r.volume, r.stored(rel))
	back := map[string]bool{}
	s.mu.Lock()
	for _, stars := range s.people {
		if on, ok := stars[at]; ok && on.was != "" && time.Since(on.moved) <= starBack {
			back[on.was] = false
		}
	}
	s.mu.Unlock()
	for was := range back { // (the disk is asked without the lock: it may never answer)
		if in, same := strings.CutPrefix(was, starKey(r.volume, "")+"/"); same {
			_, err := r.box().Lstat(in)
			back[was] = err == nil
		}
	}
	if len(back) > 0 {
		s.follow(func(key string, on star) (string, bool) { return on.was, key == at && back[on.was] })
	}
}

func (s *starStore) follow(where func(key string, on star) (string, bool)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for _, stars := range s.people {
		next := map[string]star{}
		for key, on := range stars {
			if to, ok := where(key, on); ok && to != key {
				on.was, on.moved = key, now
				next[to] = on
				delete(stars, key)
				s.dirty = true
			}
		}
		maps.Copy(stars, next)
	}
	// (A write that fails is made up for by the next: the stars in memory are right.)
	_ = s.save()
}

// placeOf is the place a person sees a starred item in: the one they starred it in while it still holds it, else the
// innermost that does.
func (on star) placeOf(places []searchPlace, key string) (place searchPlace, stored string, found bool) {
	for _, p := range places {
		in, ok := strings.CutPrefix(key, starKey(p.volume, "")+"/")
		if !ok || !p.holds(p.volume, in) {
			continue
		}
		if !found || p.key == on.Root || place.key != on.Root && len(p.at) > len(place.at) {
			place, stored, found = p, in, true
		}
	}
	return place, stored, found
}

// look is a starred item as it is now. It is looked for on the disk: the index may not know yet. Without the disk it is as
// the index has it.
func (on star) look(f *davFS, x *nameIndex, places []searchPlace, key string, disk bool) searchItem {
	place, stored, ok := on.placeOf(places, key)
	if !ok {
		return searchItem{Entry: Entry{Name: path.Base(on.Path)}, Path: on.Path, Place: on.Place, Folder: path.Dir(on.Path), Missing: true}
	}
	item := place.found(stored)
	if !disk {
		e, known, sure := x.known(place.volume, stored)
		if sure && !known {
			item.Missing = true
			return item
		}
		if known {
			item.Dir, item.Modified = e.dir, time.UnixMilli(e.modified).UTC()
			if !e.dir {
				item.Size = e.size
			}
		}
	} else if st, ok := f.visible(place, stored); ok {
		item.stat(st)
	} else {
		item.Missing = true
		return item
	}
	for _, p := range places {
		if in, ok := strings.CutPrefix(key, starKey(p.volume, "")+"/"); ok && p.key != place.key && p.holds(p.volume, in) {
			item.Also = append(item.Also, p.show(in))
		}
	}
	return item
}

func (d *Drive) handleStars(w http.ResponseWriter, r *http.Request) {
	fsys, p := d.openFor(r)
	defer fsys.Close()
	stars, err := d.stars.of(p.ID)
	if err != nil {
		d.fail(w, err)
		return
	}
	places := searchPlaces(fsys, true)
	d.stars.saw(p.ID, places)
	// (Each disk is asked for its own: one that hangs leaves the others' stars as they are.)
	on := map[string][]string{}
	for key, star := range stars {
		if place, _, ok := star.placeOf(places, key); ok {
			on[place.volume] = append(on[place.volume], key)
		}
	}
	var mu sync.Mutex
	looked := map[string]searchItem{}
	silent := d.index.askAll(slices.Collect(maps.Keys(on)), func(volume string) {
		for _, key := range on[volume] {
			item := stars[key].look(fsys, &d.index, places, key, true)
			mu.Lock()
			looked[key] = item
			mu.Unlock()
		}
	})
	mu.Lock()
	items := maps.Clone(looked) // (a silent disk may still answer, after us)
	mu.Unlock()
	entries := make([]searchItem, 0, len(stars))
	at := map[string]int{}
	for _, key := range slices.Sorted(maps.Keys(stars)) {
		item, ok := items[key]
		if !ok {
			item = stars[key].look(fsys, &d.index, places, key, false)
		}
		if i, twice := at[item.Path]; twice {
			// (One that is gone was last seen where another is now.)
			if entries[i].Missing {
				entries[i] = item
			}
			continue
		}
		at[item.Path] = len(entries)
		entries = append(entries, item)
	}
	writeJSON(w, http.StatusOK, searchResults{Entries: entries, Partial: len(silent) > 0})
}

func (d *Drive) handleStar(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path    string `json:"path"`
		Starred *bool  `json:"starred"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if body.Starred == nil {
		d.fail(w, errBadRequest)
		return
	}
	fsys, p := d.openFor(r)
	defer fsys.Close()
	if err := d.changeStar(fsys, p, body.Path, *body.Starred); err != nil {
		d.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, body)
}

func (d *Drive) changeStar(f *davFS, p Person, full string, on bool) error {
	places := searchPlaces(f, true)
	key, now := "", star{}
	t, err := resolve(f, full)
	switch {
	case err == nil && t.top() && t.root.share == "":
		err = errTop
	case err == nil:
		stored := t.root.stored(t.rel)
		if i := slices.IndexFunc(places, func(p searchPlace) bool { return p.key == t.root.key && p.holds(t.root.volume, stored) }); i < 0 {
			err = errNotFound
		} else if _, there := f.visible(places[i], stored); on && !there {
			err = errNotFound
		} else {
			key = starKey(t.root.volume, stored)
			now = star{Root: t.root.key, Path: places[i].show(stored), Place: places[i].label}
		}
	}
	if err != nil && on {
		return err
	}
	// Nobody's stars are written after their person was taken out of the config (reload).
	d.applyMu.Lock()
	defer d.applyMu.Unlock()
	if _, here := d.currentConfig().Person(p.ID); !here {
		return errForbidden
	}
	return d.stars.change(p.ID, func(stars map[string]star) {
		// One that was last seen at this path goes too: it is missing, or it is this one.
		for other, o := range stars {
			if place, stored, ok := o.placeOf(places, other); ok && place.show(stored) == full || !ok && o.Path == full {
				delete(stars, other)
			}
		}
		if on {
			stars[key] = now
		} else {
			delete(stars, key)
		}
	})
}
