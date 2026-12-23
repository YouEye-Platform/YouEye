package drive

import (
	"net/http"
	"path"
	"slices"
	"strings"
	"time"
)

// Sharing on Drive's pages: what a person shares, what is shared with them, and the change of either.

// SharePerson is someone at home, with what a share lets them do.
type SharePerson struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Level string `json:"level,omitempty"`
}

// MyShare is a share of the person's own.
type MyShare struct {
	ID string `json:"id"`
	// Path is the item's on the pages, as last known.
	Path     string        `json:"path"`
	Name     string        `json:"name"`
	Kind     string        `json:"kind"`
	Everyone string        `json:"everyone"`
	People   []SharePerson `json:"people"`
	// State is served, not_found (moved out of the Home, or deleted), twice (a copy carries its mark too), or unavailable.
	State string `json:"state"`
	// Replaced: not found, and something else has its name now (a program that saves a new file in the old one's place).
	Replaced bool      `json:"replaced,omitempty"`
	Changed  time.Time `json:"changed"`
}

// SharedWithMe is an item someone else shares with the person.
type SharedWithMe struct {
	ID    string      `json:"id"`
	Path  string      `json:"path"`
	Name  string      `json:"name"`
	Kind  string      `json:"kind"`
	Owner SharePerson `json:"owner"`
	Level string      `json:"level"`
	// State is served or unavailable (the owner's storage is not connected).
	State    string     `json:"state"`
	Changed  time.Time  `json:"changed"`
	Size     int64      `json:"size"`
	Modified *time.Time `json:"modified,omitempty"`
	Items    *int       `json:"items,omitempty"`
	Thumb    string     `json:"thumb,omitempty"`
}

func (p Person) shownName() string {
	if p.Name != "" {
		return p.Name
	}
	return p.Username
}

func byName(a, b SharePerson) int {
	if n := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); n != 0 {
		return n
	}
	return strings.Compare(a.ID, b.ID)
}

func myShare(c *Config, share Share, state string) MyShare {
	out := MyShare{ID: share.ID, Path: "/home/" + share.Path, Name: share.name(), Kind: share.Kind, Everyone: share.Everyone,
		People: []SharePerson{}, State: state, Changed: share.Changed}
	for id, level := range share.People {
		if p, ok := c.Person(id); ok {
			out.People = append(out.People, SharePerson{ID: id, Name: p.shownName(), Level: level})
		}
	}
	slices.SortFunc(out.People, byName)
	return out
}

func (d *Drive) handleShares(w http.ResponseWriter, r *http.Request) {
	c, p := d.currentConfig(), personOf(r).person
	mine, withMe, people := []MyShare{}, []SharedWithMe{}, []SharePerson{}
	for _, share := range d.shares.of(p.ID) {
		item, state := d.shares.openShare(c, share, true)
		item.close()
		if now, ok := d.shares.get(share.ID); ok { // (where the search found it)
			if now.Away != nil && state == shareNotFound {
				state = shareServed // someone is saving it: it is back in a moment
			}
			one := myShare(c, now, state)
			one.Replaced = state == shareNotFound && somethingAt(c, now)
			mine = append(mine, one)
		}
	}
	for _, share := range d.shares.with(c, p.ID) {
		item, state := d.shares.openShare(c, share, true)
		if state != shareServed && state != shareUnavailable {
			continue
		}
		if now, ok := d.shares.get(share.ID); ok {
			share = now
		}
		withMe = append(withMe, sharedWithMe(c, share, p, item, state))
		item.close()
	}
	for _, other := range c.People {
		if other.ID != p.ID {
			people = append(people, SharePerson{ID: other.ID, Name: other.shownName()})
		}
	}
	slices.SortFunc(people, byName)
	slices.SortFunc(mine, func(a, b MyShare) int { return b.Changed.Compare(a.Changed) })
	slices.SortFunc(withMe, func(a, b SharedWithMe) int { return b.Changed.Compare(a.Changed) })
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"mine": mine, "with_me": withMe, "people": people})
}

func sharedWithMe(c *Config, share Share, p Person, item *sharedItem, state string) SharedWithMe {
	owner, _ := c.Person(share.Owner)
	out := SharedWithMe{ID: share.ID, Path: "/" + WithMeRoot + "/" + share.ID + "/" + share.name(), Name: share.name(), Kind: share.Kind,
		Owner: SharePerson{ID: owner.ID, Name: owner.shownName()}, Level: share.level(p.ID), State: state, Changed: share.Changed}
	if item != nil {
		modified := item.info.ModTime().UTC()
		out.Modified = &modified
		if share.Kind == "folder" {
			n := countItems(item.dir, ".")
			out.Items = &n
		} else {
			out.Size = item.info.Size()
			out.Thumb = thumbKind(strings.ToLower(path.Ext(share.name())))
		}
	}
	return out
}

func (d *Drive) handleShare(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path     string            `json:"path"`
		Everyone string            `json:"everyone"`
		People   map[string]string `json:"people"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	fsys, p := d.openFor(r)
	defer fsys.Close()
	t, err := resolve(fsys, body.Path)
	switch {
	case err != nil:
	case t.root.key != "home":
		err = errForbidden // only what is in the person's own Home is theirs to share
	case t.top():
		err = errTop
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	c := d.currentConfig()
	share, err := d.shares.make(c, p, t.rel, body.Everyone, body.People)
	if err != nil {
		d.fail(w, err)
		return
	}
	d.sharingChanged()
	writeJSON(w, http.StatusOK, myShare(c, share, shareServed))
}

func (d *Drive) handleUnshare(w http.ResponseWriter, r *http.Request) {
	if err := d.shares.stop(d.currentConfig(), personOf(r).person, r.PathValue("id")); err != nil {
		d.fail(w, err)
		return
	}
	d.sharingChanged()
	w.WriteHeader(http.StatusNoContent)
}
