package drive

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// Open with: a person opens a file of theirs in an app that opens its type. The app gets a token for that one file,
// good while the page that opened it says every minute that it is still open, and never longer than openFor. Drive
// keeps only the token's hash, in its state folder, so a file stays open (and its changes are saved) when Drive starts
// again. Every use of a token asks again whether the person may use the file and the app.

const (
	openMax = 12 * time.Hour
	// openIdle is how long a token works after the page last said the file is open, and how long an office app may still
	// save after the page closed it: it writes the last changes seconds after the last person left the document.
	openIdle = 5 * time.Minute
	// openPerPerson is how many files a person can have open; the one unused longest is closed for a new one.
	openPerPerson = 100
	// lockFor is how long an office app's lock lasts without being renewed (WOPI's own rule).
	lockFor = 30 * time.Minute
)

const (
	openWopi    = "wopi"
	openByLink  = "link"
	openMessage = "message"
	// openText is a text file open in Drive's own editor: there is no app, and only Drive's page uses the link.
	openText = "text"
)

// openSession is one file open in an app.
type openSession struct {
	// ID is what the page names it by (to keep it open, and to close it). The app never sees it.
	ID     string `json:"id"`
	Person string `json:"person"`
	App    string `json:"app"`
	// Path is the file as the person's pages name it, Place where it is on disk (davRoot.place), and File its id: the last
	// two are the same for everyone who opens it.
	Path  string `json:"path"`
	Place string `json:"place"`
	File  string `json:"file"`
	Kind  string `json:"kind"`
	Write bool   `json:"write,omitempty"`

	Opened time.Time `json:"opened"`
	Alive  time.Time `json:"alive"`
	Ended  time.Time `json:"ended,omitzero"`
	// Saved is the file's version as it was last saved with this token.
	Saved string `json:"saved,omitempty"`
	// Asked is whether the app has used the token: it is there, and opening the file. (Drive's own page reads a file that
	// goes by messages, so it says nothing there.)
	Asked bool `json:"asked,omitempty"`
}

// works is whether the token may be used now.
func (s *openSession) works(now time.Time) bool {
	if now.Sub(s.Opened) >= openMax || now.Before(s.Opened.Add(-time.Hour)) {
		return false
	}
	if !s.Ended.IsZero() {
		return s.Kind == openWopi && now.Sub(s.Ended) < openIdle
	}
	return now.Sub(s.Alive) < openIdle
}

// over is whether nothing can bring the token back (the page can, after a computer slept or Drive was updated).
func (s *openSession) over(now time.Time) bool {
	return now.Sub(s.Opened) >= openMax || !s.Ended.IsZero() && now.Sub(s.Ended) >= openIdle
}

type openLock struct {
	Lock    string    `json:"lock"`
	Expires time.Time `json:"expires"`
	// App is the office app that has it ("": from an older Drive, any).
	App string `json:"app,omitempty"`
}

// openStore is the open files by their token's hash, and the office apps' locks by file.
type openStore struct {
	mu       sync.Mutex
	loaded   bool
	Sessions map[string]*openSession `json:"sessions"`
	Locks    map[string]openLock     `json:"locks,omitempty"`
	// Defaults are each person's app by file type ("ask": the page asks every time).
	defaults map[string]map[string]string
	// saving is held while a saved file takes its place (open_save.go).
	saving sync.Mutex
	// moving are the places being moved away from now (goneFrom), under saving.
	moving map[string]int
	// run names this run of Drive: a page that hears another name knows that Drive was away. heard are the locks an app
	// named in it, by file, and when (wopiOverride).
	run   string
	heard map[string]heardLock
}

type heardLock struct {
	lock string
	at   time.Time
}

// runHeader tells a page Drive's run when it says that a file is still open, and askedHeader ("1") that the app has asked
// for the file.
const (
	runHeader   = "X-Drive-Run"
	askedHeader = "X-Drive-Asked"
)

func (d *Drive) opensFile() string    { return filepath.Join(d.StateDir, "open-files.json") }
func (d *Drive) defaultsFile() string { return filepath.Join(d.StateDir, "open-defaults.json") }

// withOpens runs do with the open files, and saves them when it says they changed.
func (d *Drive) withOpens(do func(s *openStore, now time.Time) bool) {
	s := &d.opens
	s.mu.Lock()
	defer s.mu.Unlock()
	d.loadOpens()
	now := time.Now()
	changed := do(s, now)
	for hash, open := range s.Sessions {
		if open.over(now) {
			delete(s.Sessions, hash)
			changed = true
		}
	}
	for file, lock := range s.Locks {
		if !now.Before(lock.Expires) {
			delete(s.Locks, file)
			changed = true
		}
	}
	maps.DeleteFunc(s.heard, func(file string, _ heardLock) bool { return s.Locks[file].Lock == "" })
	if !changed {
		return
	}
	raw, err := json.Marshal(s)
	if err == nil {
		err = writeFileAtomic(d.opensFile(), raw, 0o600)
	}
	if err != nil {
		// They are open all the same, only a restart would close them.
		d.log.Warn("the files open in apps are not saved", "error", err)
	}
}

// loadOpens reads what an earlier start left (opens.mu held).
func (d *Drive) loadOpens() {
	s := &d.opens
	if s.loaded {
		return
	}
	s.loaded, s.run, s.heard = true, newID(), map[string]heardLock{}
	if raw, err := os.ReadFile(d.opensFile()); err == nil {
		if err := json.Unmarshal(raw, s); err != nil {
			d.log.Warn("the files open in apps are not readable; they are closed", "error", err)
			s.Sessions, s.Locks = nil, nil
		}
	}
	for hash, open := range s.Sessions {
		if open == nil {
			delete(s.Sessions, hash)
		}
	}
	if s.Sessions == nil {
		s.Sessions = map[string]*openSession{}
	}
	if s.Locks == nil {
		s.Locks = map[string]openLock{}
	}
	if raw, err := os.ReadFile(d.defaultsFile()); err == nil {
		if err := json.Unmarshal(raw, &s.defaults); err != nil {
			d.log.Warn("people's default apps are not readable", "error", err)
			s.defaults = nil
		}
	}
	if s.defaults == nil {
		s.defaults = map[string]map[string]string{}
	}
}

func tokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// openedBy is the open file a token is for, if the token works now and the person may still open the app (there is none,
// and no handler, for one open in Drive's own editor). Whether
// they may still use the file is asked when it is reached (openedFile). An open file whose app is away for now
// (Config.away) comes back with ok false, and is empty in every other refusal.
func (d *Drive) openedBy(token string) (openSession, *Handler, Person, bool) {
	if len(token) < 40 || len(token) > 64 {
		return openSession{}, nil, Person{}, false
	}
	var found openSession
	d.withOpens(func(s *openStore, now time.Time) bool {
		if open := s.Sessions[tokenHash(token)]; open != nil && open.works(now) {
			found = *open
		}
		return false
	})
	if found.ID == "" {
		return openSession{}, nil, Person{}, false
	}
	c := d.currentConfig()
	p, here := c.Person(found.Person)
	if found.Kind == openText {
		if !here {
			return openSession{}, nil, Person{}, false
		}
		return found, nil, p, true
	}
	h := c.handler(found.App, found.Person)
	if here && h == nil && c.away(found.App) {
		return found, nil, Person{}, false
	}
	if !here || h == nil {
		return openSession{}, nil, Person{}, false
	}
	return found, h, p, true
}

// away is whether an app opens nothing for anybody now: it is not in the config (it is being updated, or switched
// off), or it admits nobody at all (it is stopped).
func (c *Config) away(app string) bool {
	for _, h := range c.Handlers {
		if h.App == app {
			return len(h.People) == 0
		}
	}
	return true
}

// openedFile finds an open file again in the person's folders as they are now. The caller closes fsys.
func (d *Drive) openedFile(s openSession, p Person) (fsys *davFS, t target, info fs.FileInfo, err error) {
	fsys = d.filesFor(d.currentConfig(), p)
	t, info, err = openable(fsys, s.Path)
	if err != nil {
		fsys.Close()
		return nil, target{}, nil, err
	}
	return fsys, t, info, nil
}

// openable is a file of the person's that an app can open: a plain file the pages show.
func openable(fsys *davFS, name string) (target, fs.FileInfo, error) {
	t, err := resolve(fsys, name)
	if err != nil {
		return target{}, nil, err
	}
	if t.top() && !t.sole {
		return target{}, nil, errTop
	}
	info, err := t.root.root.Lstat(t.rel)
	if err != nil {
		return target{}, nil, err
	}
	if !info.Mode().IsRegular() {
		return target{}, nil, errNotFound
	}
	return t, info, nil
}

// mayChange is whether the person may save the file: not in a folder they may only look at, nor what is shared with them
// to look at.
func mayChange(fsys *davFS, name string) bool {
	t, err := resolveChange(fsys, name)
	return err == nil && (t.sole || !t.top())
}

// fileID is a file's id for office apps: the same for everyone who may use the file, so people in a household folder
// edit one document together, and so do an owner and those they share the file with. It says nothing of the file.
func (d *Drive) fileID(t target) (string, error) {
	key, err := d.cookieKey()
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("file\x00" + t.root.place(t.rel)))
	return hex.EncodeToString(mac.Sum(nil)[:20]), nil
}

// reloadOpens closes what people may no longer use: someone who is gone, or whom an app no longer admits while it
// admits others. An app that is away for now (Config.away) opens nothing, since every use asks again (openedBy), but
// its files stay open for when it is back.
func (d *Drive) reloadOpens(c *Config) {
	d.discoveries.keep(c.Handlers)
	if len(c.People) == 0 {
		return
	}
	d.withOpens(func(s *openStore, _ time.Time) bool {
		changed := false
		for hash, open := range s.Sessions {
			_, here := c.Person(open.Person)
			if !here || open.Kind != openText && c.handler(open.App, open.Person) == nil && !c.away(open.App) {
				delete(s.Sessions, hash)
				changed = true
			}
		}
		kept := map[string]bool{}
		for _, p := range c.People {
			kept[p.ID] = true
		}
		for _, id := range c.Keep {
			kept[id] = true
		}
		dropped := false
		for person := range s.defaults {
			if !kept[person] {
				delete(s.defaults, person)
				dropped = true
			}
		}
		if dropped {
			if err := d.saveDefaults(); err != nil {
				d.log.Warn("people's default apps are not saved", "error", err)
			}
		}
		return changed
	})
}

func (d *Drive) saveDefaults() error {
	raw, err := json.Marshal(d.opens.defaults)
	if err != nil {
		return err
	}
	return writeFileAtomic(d.defaultsFile(), raw, 0o600)
}

// Opener is an app that opens files, as the pages show it.
type Opener struct {
	App      string `json:"app"`
	Name     string `json:"name"`
	Icon     string `json:"icon,omitempty"`
	IconDark string `json:"icon_dark,omitempty"`
	// Types are the file types it opens. It is empty while the app has not said yet (Ready false: it is starting).
	Types map[string]OpenerType `json:"types"`
	Ready bool                  `json:"ready"`
}

// OpenerType is how an app opens a file type: whether it can save changes, and its own name for it, if it has one.
type OpenerType struct {
	Write bool   `json:"write"`
	Name  string `json:"name,omitempty"`
}

// openersWait is how long the list of apps waits for an office app that has not said yet what it opens. The question
// goes on without it, so the next list has the answer.
const openersWait = time.Second

// openerFor is what an app opens now, as far as it says so before ctx ends.
func (d *Drive) openerFor(ctx context.Context, h *Handler) Opener {
	o := Opener{App: h.App, Name: h.Name, Icon: h.Icon, IconDark: h.IconDark, Types: map[string]OpenerType{}, Ready: true}
	if h.Wopi != nil {
		found, err := d.discoveries.get(ctx, h, discoveryFresh)
		if err != nil {
			o.Ready = false
			if !errors.Is(err, errStillAsking) {
				d.log.Info("an office app does not say what it opens", "app", h.App, "error", err)
			}
		} else {
			for kind := range found.actions {
				if urlsrc, _ := found.address(kind, true, false); urlsrc != "" {
					o.Types[kind] = OpenerType{Write: found.edits(kind)}
				}
			}
		}
	}
	// What the app's manifest says itself comes first.
	for i := len(h.Files) - 1; i >= 0; i-- {
		for _, kind := range h.Files[i].Types {
			o.Types[kind] = OpenerType{Write: h.Files[i].Write, Name: h.Files[i].Name}
		}
	}
	return o
}

// handleOpeners says which apps open which files for the person, and which app they picked for each type.
func (d *Drive) handleOpeners(w http.ResponseWriter, r *http.Request) {
	p := personOf(r).person
	c := d.currentConfig()
	var mine []*Handler
	for i := range c.Handlers {
		if c.Handlers[i].has(p.ID) {
			mine = append(mine, &c.Handlers[i])
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), openersWait)
	defer cancel()
	apps := make([]Opener, len(mine))
	var wg sync.WaitGroup
	for i, h := range mine {
		wg.Add(1)
		go func() { defer wg.Done(); apps[i] = d.openerFor(ctx, h) }()
	}
	wg.Wait()
	sort.SliceStable(apps, func(i, j int) bool { return strings.ToLower(apps[i].Name) < strings.ToLower(apps[j].Name) })
	defaults := map[string]string{}
	d.withOpens(func(s *openStore, _ time.Time) bool {
		for kind, app := range s.defaults[p.ID] {
			defaults[kind] = app
		}
		return false
	})
	writeJSON(w, http.StatusOK, map[string]any{"apps": apps, "defaults": defaults})
}

// askEveryTime is the default "app" of someone who wants to be asked.
const askEveryTime = "ask"

// handleOpenDefault keeps the person's app for a file type: an app's id, "ask", or "" for none of the two.
func (d *Drive) handleOpenDefault(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Type string `json:"type"`
		App  string `json:"app"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	p := personOf(r).person
	if !fileTypePattern.MatchString(body.Type) ||
		body.App != "" && body.App != askEveryTime && d.currentConfig().handler(body.App, p.ID) == nil {
		d.fail(w, errBadRequest)
		return
	}
	var err error
	d.withOpens(func(s *openStore, _ time.Time) bool {
		mine := s.defaults[p.ID]
		if mine == nil {
			mine = map[string]string{}
			s.defaults[p.ID] = mine
		}
		if body.App == "" {
			delete(mine, body.Type)
		} else if _, had := mine[body.Type]; !had && len(mine) >= 500 {
			err = errBadRequest
			return false
		} else {
			mine[body.Type] = body.App
		}
		err = d.saveDefaults()
		return false
	})
	if err != nil {
		d.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Opened is what the page needs to show a file in an app.
type Opened struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
	Name string `json:"name"`
	Type string `json:"type"`
	App  string `json:"app"`
	// AppName and Origin are the app's name and its public address (the frame's).
	AppName string `json:"app_name"`
	Origin  string `json:"origin"`
	// URL is what the frame loads. For an office app it is where the page sends its form, with Token and TokenTTL (when
	// the token ends, in milliseconds since 1970).
	URL      string `json:"url"`
	Token    string `json:"token,omitempty"`
	TokenTTL int64  `json:"token_ttl,omitempty"`
	// File is where the page itself reads and saves the file for an app that takes it by messages.
	File    string          `json:"file,omitempty"`
	Message json.RawMessage `json:"message,omitempty"`
	// Write is whether changes are saved.
	Write bool `json:"write"`
	// Run is this run of Drive (runHeader).
	Run string `json:"run"`
}

var (
	errAppGone       = &apiError{http.StatusNotFound, "app_gone"}
	errTypeNotOpened = &apiError{http.StatusUnsupportedMediaType, "type_not_opened"}
	errAppSilent     = &apiError{http.StatusBadGateway, "app_unreachable"}
)

// handleOpen opens a file of the person's in an app, or a text file in Drive's own editor (no app named, Text set).
func (d *Drive) handleOpen(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
		App  string `json:"app"`
		// Mobile asks for the app's pages for phones, when it has its own.
		Mobile bool `json:"mobile"`
		Text   bool `json:"text"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	fsys, p := d.openFor(r)
	defer fsys.Close()
	c := d.currentConfig()
	var h *Handler
	if !body.Text {
		h = c.handler(body.App, p.ID)
	}
	if h == nil && !body.Text || c.Web == nil {
		d.fail(w, errAppGone)
		return
	}
	t, info, err := openable(fsys, body.Path)
	if err != nil {
		d.fail(w, err)
		return
	}
	file, err := d.fileID(t)
	if err != nil {
		d.fail(w, err)
		return
	}
	token := randomToken(32)
	now := time.Now()
	s := &openSession{ID: newID(), Person: p.ID, Path: t.display(), Place: t.root.place(t.rel), File: file, Opened: now, Alive: now,
		Write: mayChange(fsys, body.Path)}
	out := Opened{ID: s.ID, Name: path.Base(t.rel), Type: fileType(t.rel)}
	if h != nil {
		s.App, out.App, out.AppName, out.Origin = h.App, h.App, h.Name, h.origin()
	}
	if body.Text {
		// (Only to change it: Drive's viewer shows it without.)
		s.Kind = openText
		switch {
		case !slices.Contains(textTypes, out.Type):
			err = errTypeNotOpened
		case !s.Write:
			err = errForbidden
		case info.Size() > textMax:
			err = errTooLarge
		default:
			err = d.lockedFor(*s, "")
		}
		if err != nil {
			d.fail(w, err)
			return
		}
		out.File = "/open/" + token + "/file"
	} else if entry := h.fileEntry(out.Type); entry != nil {
		s.Kind = openByLink
		s.Write = s.Write && entry.Write
		link := "/open/" + token + "/file"
		if entry.By == "message" {
			s.Kind = openMessage
			out.File, out.Message = link, entry.Message
		}
		out.URL = h.origin() + fillHandlerURL(entry.URL, strings.TrimSuffix(c.Web.Origin, "/")+link, out.Name, out.Type, s)
	} else {
		if h.Wopi == nil || out.Type == "" {
			d.fail(w, errTypeNotOpened)
			return
		}
		urlsrc, edits, err := d.officeAddress(r.Context(), h, out.Type, s.Write, body.Mobile)
		if err != nil {
			d.fail(w, err)
			return
		}
		s.Kind = openWopi
		s.Write = s.Write && edits
		out.URL, err = fillURLSrc(urlsrc, h.origin(), wopiSource(h, file), pageLanguage(p, c.Web))
		if err != nil {
			d.fail(w, err)
			return
		}
		out.Token, out.TokenTTL = token, now.Add(openMax).UnixMilli()
	}
	out.Kind, out.Write = s.Kind, s.Write
	d.withOpens(func(store *openStore, _ time.Time) bool {
		out.Run = store.run
		var oldest string
		mine := 0
		for hash, open := range store.Sessions {
			if open.Person != p.ID {
				continue
			}
			mine++
			if oldest == "" || open.Alive.Before(store.Sessions[oldest].Alive) {
				oldest = hash
			}
		}
		if mine >= openPerPerson {
			delete(store.Sessions, oldest)
		}
		store.Sessions[tokenHash(token)] = s
		return true
	})
	writeJSON(w, http.StatusOK, out)
}

// officeAddress is an office app's page for a file type. A type the kept discovery does not have is asked for again.
func (d *Drive) officeAddress(ctx context.Context, h *Handler, kind string, write, mobile bool) (string, bool, error) {
	for _, fresh := range []time.Duration{discoveryFresh, discoveryRetry} {
		found, err := d.discoveries.get(ctx, h, fresh)
		if err != nil {
			d.log.Info("an office app does not say what it opens", "app", h.App, "error", err)
			return "", false, errAppSilent
		}
		if urlsrc, edits := found.address(kind, write, mobile); urlsrc != "" {
			return urlsrc, edits, nil
		}
	}
	return "", false, errTypeNotOpened
}

// fillHandlerURL puts the file's links and name into an app's address, each escaped as a query's value.
func fillHandlerURL(template, link, name, kind string, s *openSession) string {
	return openVariable.ReplaceAllStringFunc(template, func(variable string) string {
		value := ""
		switch openVariable.FindStringSubmatch(variable)[1] {
		case "read":
			if s.Kind == openByLink {
				value = link
			}
		case "save":
			if s.Kind == openByLink && s.Write {
				value = link
			}
		case "name":
			value = name
		case "type":
			value = kind
		}
		// (%20 rather than +, which only a form's reader takes for a space.)
		return strings.ReplaceAll(url.QueryEscape(value), "+", "%20")
	})
}

// handleOpenAlive is the page saying that a file is still open. It also brings back a token that was not heard of for
// a while (a computer that slept, a Drive that was updated), until openMax. The answer says whether the app has asked for
// the file yet.
func (d *Drive) handleOpenAlive(w http.ResponseWriter, r *http.Request) {
	d.withOpens(func(s *openStore, _ time.Time) bool { w.Header().Set(runHeader, s.run); return false })
	d.touchOpen(w, r, func(s *openSession, now time.Time) {
		s.Alive = now
		if s.Asked {
			w.Header().Set(askedHeader, "1")
		}
	})
}

// appAsked notes that the app has used a file's token.
func (d *Drive) appAsked(token string, s openSession) {
	if s.Asked {
		return
	}
	d.withOpens(func(o *openStore, _ time.Time) bool {
		open := o.Sessions[tokenHash(token)]
		if open == nil || open.Asked {
			return false
		}
		open.Asked = true
		return true
	})
}

// handleOpenEnd is the page closing a file.
func (d *Drive) handleOpenEnd(w http.ResponseWriter, r *http.Request) {
	d.touchOpen(w, r, func(s *openSession, now time.Time) { s.Ended = now })
}

func (d *Drive) touchOpen(w http.ResponseWriter, r *http.Request, do func(s *openSession, now time.Time)) {
	p := personOf(r).person
	found := false
	d.withOpens(func(s *openStore, now time.Time) bool {
		for _, open := range s.Sessions {
			if open.ID == r.PathValue("id") && open.Person == p.ID && open.Ended.IsZero() && !open.over(now) {
				do(open, now)
				found = true
			}
		}
		return found
	})
	if !found {
		d.fail(w, errNotFound)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// isGone is whether a file an app has open is no longer where it was, or no longer the person's to use.
func isGone(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || err == errNotFound || err == errNotShared || err == errForbidden || err == errTop
}
