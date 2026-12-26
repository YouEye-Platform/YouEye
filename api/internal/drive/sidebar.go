package drive

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

// The sidebar's order: each person puts the sidebar's entries, and the Library's folders under it, in an order of their
// own. Drive keeps what they chose; what each name stands for is the pages' to know, so an entry an older order does not
// have shows in its usual place, and one that is gone is passed over.

const (
	sidebarSchema = "youeye.drive.sidebar.v1"
	// sidebarMax is how many entries an order has at most, and sidebarName how long a name in it is.
	sidebarMax  = 500
	sidebarName = 200
)

// sidebarOrder is one person's order: of the sidebar's own entries, and of the Library's folders.
type sidebarOrder struct {
	Entries []string `json:"entries"`
	Library []string `json:"library"`
}

func (o sidebarOrder) usual() bool { return len(o.Entries) == 0 && len(o.Library) == 0 }

func (o sidebarOrder) valid() bool {
	for _, names := range [][]string{o.Entries, o.Library} {
		if len(names) > sidebarMax {
			return false
		}
		seen := map[string]bool{}
		for _, name := range names {
			if name == "" || len(name) > sidebarName || seen[name] {
				return false
			}
			seen[name] = true
		}
	}
	return true
}

type sidebarFile struct {
	Schema string                  `json:"schema"`
	People map[string]sidebarOrder `json:"people"`
}

type sidebarStore struct {
	mu     sync.Mutex
	file   string
	people map[string]sidebarOrder
	dirty  bool
}

// reload reads the orders once, and deletes those of people who are gone (none when keep is empty: a box not set up yet,
// or people nobody could read). A file that is there and makes no sense is the usual order for everybody, and gives way
// to the next one somebody makes.
func (s *sidebarStore) reload(state string, keep map[string]bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var broken error
	if s.file == "" {
		file := filepath.Join(state, "sidebar.json")
		data := sidebarFile{}
		raw, err := readNoFollow(file)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err // (nothing is written over it)
		}
		if err == nil {
			if broken = json.Unmarshal(raw, &data); broken == nil && data.Schema != sidebarSchema {
				broken = errors.New("the sidebar's orders have another schema")
			}
		}
		if data.People == nil || broken != nil {
			data.People = map[string]sidebarOrder{}
		}
		for id, order := range data.People {
			if !order.valid() {
				delete(data.People, id)
			}
		}
		s.file, s.people = file, data.People
	}
	for id := range s.people {
		if len(keep) > 0 && !keep[id] {
			delete(s.people, id)
			s.dirty = true
		}
	}
	return errors.Join(broken, s.save())
}

func (s *sidebarStore) save() error {
	if !s.dirty {
		return nil
	}
	raw, err := json.Marshal(sidebarFile{Schema: sidebarSchema, People: s.people})
	if err == nil {
		err = writeFileAtomic(s.file, raw, 0o600)
	}
	s.dirty = err != nil
	return err
}

// of is a person's order, empty for the usual one.
func (s *sidebarStore) of(person string) sidebarOrder {
	s.mu.Lock()
	defer s.mu.Unlock()
	o := s.people[person]
	return sidebarOrder{Entries: append([]string{}, o.Entries...), Library: append([]string{}, o.Library...)}
}

// set keeps a person's order once it is on disk; the usual one is kept by keeping nothing.
func (s *sidebarStore) set(person string, order sidebarOrder) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.file == "" {
		return errors.New("the sidebar's orders can't be read")
	}
	before, had := s.people[person]
	if order.usual() {
		if !had {
			return nil
		}
		delete(s.people, person)
	} else {
		if had && slices.Equal(before.Entries, order.Entries) && slices.Equal(before.Library, order.Library) {
			return nil
		}
		s.people[person] = order
	}
	s.dirty = true
	err := s.save()
	if err != nil {
		if delete(s.people, person); had {
			s.people[person] = before
		}
	}
	return err
}

// handleSidebar keeps the person's order of the sidebar; two empty lists are the usual one.
func (d *Drive) handleSidebar(w http.ResponseWriter, r *http.Request) {
	var order sidebarOrder
	if !decodeBody(w, r, &order) {
		return
	}
	if !order.valid() {
		d.fail(w, errBadRequest)
		return
	}
	// Under the reload's lock: someone just deleted from the box gets no new entry.
	d.applyMu.Lock()
	defer d.applyMu.Unlock()
	p := personOf(r).person
	if _, here := d.currentConfig().Person(p.ID); !here {
		d.fail(w, errForbidden)
		return
	}
	if err := d.sidebar.set(p.ID, order); err != nil {
		d.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
