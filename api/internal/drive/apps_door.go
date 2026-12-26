package drive

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// An app's own files (its manifest's `drive:`, docs/app-manifest.md "Files in Drive") are read in the app itself with
// the person's own key for it. Drive never keeps a key on disk: it asks the Control Panel's door (config.Door, the
// file drive-door-token beside the config) for the key and the app's declaration, with the person's values filled in,
// when someone opens the app's folder, and keeps the answer in memory for doorKeep.

// doorKeep is how long a door's answer is used before Drive asks again; a reload that no longer lets the person see
// the app drops it at once.
const doorKeep = 5 * time.Minute

// doorStateKeep is how long a state without a key (add_key, refused, ...) is used before Drive asks again: short, so
// a key added in Keys and access shows soon.
const doorStateKeep = 30 * time.Second

// newAskSlot is one question's slot (key's own make flag hides the builtin there).
func newAskSlot() chan struct{} { return make(chan struct{}, 1) }

// doorRetryKeep is how long a busy or unreachable answer is used: just long enough for the requests that waited on it.
const doorRetryKeep = 5 * time.Second

// DoorTokenFile is Drive's key for the Control Panel's door, beside the config.
const DoorTokenFile = "drive-door-token"

// driveDecl is an app's `drive:` as the door hands it over (the person's values filled in; {id}, {dir} and ${file.*}
// are Drive's to fill in).
type driveDecl struct {
	Auth   string      `json:"auth"`
	Name   string      `json:"name,omitempty"`
	View   string      `json:"view,omitempty"`
	WebDAV *webdavDecl `json:"webdav,omitempty"`
	Tree   []treeDecl  `json:"tree,omitempty"`
}

type webdavDecl struct {
	Path  string `json:"path"`
	User  string `json:"user,omitempty"`
	Write bool   `json:"write,omitempty"`
	Open  string `json:"open,omitempty"`
}

type treeDecl struct {
	Folder string      `json:"folder"`
	Each   *listDecl   `json:"each,omitempty"`
	Files  listDecl    `json:"files"`
	Upload *uploadDecl `json:"upload,omitempty"`
}

// listDecl is a list in the app's API: a folder list (each, tag_names) or a files list.
type listDecl struct {
	Path    string            `json:"path"`
	Method  string            `json:"method,omitempty"`
	Query   map[string]string `json:"query,omitempty"`
	Body    map[string]any    `json:"body,omitempty"`
	Items   string            `json:"items"`
	ID      string            `json:"id"`
	Name    string            `json:"name"`
	Changed string            `json:"changed,omitempty"`
	Next    string            `json:"next,omitempty"`
	Page    *pageDecl         `json:"page,omitempty"`
	Open    string            `json:"open,omitempty"`

	Title          string            `json:"title,omitempty"`
	Size           string            `json:"size,omitempty"`
	Taken          string            `json:"taken,omitempty"`
	Type           string            `json:"type,omitempty"`
	Tags           string            `json:"tags,omitempty"`
	TagNames       *listDecl         `json:"tag_names,omitempty"`
	Stat           *statDecl         `json:"stat,omitempty"`
	Download       string            `json:"download,omitempty"`
	DownloadQuery  map[string]string `json:"download_query,omitempty"`
	Thumbnail      string            `json:"thumbnail,omitempty"`
	ThumbnailQuery map[string]string `json:"thumbnail_query,omitempty"`
	Delete         *deleteDecl       `json:"delete,omitempty"`
}

type pageDecl struct {
	Param string `json:"param"`
	Start *int   `json:"start,omitempty"`
	In    string `json:"in,omitempty"`
}

type statDecl struct {
	Path string `json:"path"`
	Size string `json:"size"`
}

type deleteDecl struct {
	Method string         `json:"method,omitempty"`
	Path   string         `json:"path"`
	Body   map[string]any `json:"body,omitempty"`
}

type uploadDecl struct {
	Path   string            `json:"path"`
	Method string            `json:"method,omitempty"`
	Field  string            `json:"field"`
	Form   map[string]string `json:"form,omitempty"`
	Types  []string          `json:"types,omitempty"`
}

// appKey is the door's answer for a person and an app.
type appKey struct {
	base   *url.URL
	header [2]string
	sha    string
	decl   driveDecl
}

// appState is why an app's folder can't be read now, as the pages show it: no_key (opening it makes one), add_key
// (the person adds it in Keys and access, or opens the app once), refused (the app no longer takes it), busy (the app
// or YouEye is busy: later), not_installed (gone), unreachable (the app does not answer).
type appState struct {
	Reason string
	Hint   string
}

func (e *appState) Error() string { return "app: " + e.Reason }

func stateErr(reason string) *appState { return &appState{Reason: reason} }

type doorEntry struct {
	key   *appKey
	state *appState
	at    time.Time
}

// doorClient asks the Control Panel's door and keeps its answers in memory.
type doorClient struct {
	client    *http.Client
	tokenPath string
	now       func() time.Time

	mu    sync.Mutex
	cache map[string]doorEntry // person + "/" + app
	// asking keeps one question per person and app at a time (a folder of a hundred files opened over SMB asks once):
	// a slot of one, waited for only as long as the caller's own limit.
	asking map[string]chan struct{}
	// gen counts reloads: an answer asked for before a reload is used once and not kept (the reload may have taken
	// the app away from the person).
	gen uint64
	// starts are the last answers to when an office app was started, by app.
	starts map[string]*appStart
}

func newDoorClient(stateDir string) *doorClient {
	return &doorClient{
		client: &http.Client{
			Timeout: 30 * time.Second,
			Transport: &http.Transport{Proxy: nil, DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
				MaxIdleConns: 4, IdleConnTimeout: time.Minute},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		tokenPath: filepath.Join(stateDir, DoorTokenFile),
		now:       time.Now,
		cache:     map[string]doorEntry{},
		asking:    map[string]chan struct{}{},
		starts:    map[string]*appStart{},
	}
}

func doorCacheKey(person, app string) string { return person + "/" + app }

// key is the person's key for the app: from memory, or from the door (make: a key the app makes is made now).
func (c *doorClient) key(ctx context.Context, door, app, person string, make bool) (*appKey, error) {
	k := doorCacheKey(person, app)
	c.mu.Lock()
	slot := c.asking[k]
	if slot == nil {
		slot = newAskSlot()
		c.asking[k] = slot
	}
	c.mu.Unlock()
	select {
	case slot <- struct{}{}:
	case <-ctx.Done():
		// Someone else is asking the door for this key and this request's time is up.
		return nil, stateErr("busy")
	}
	defer func() { <-slot }()
	if e, ok := c.cached(k, make); ok {
		if e.key != nil {
			return e.key, nil
		}
		return nil, e.state
	}
	c.mu.Lock()
	gen := c.gen
	c.mu.Unlock()
	key, state, err := c.ask(ctx, door, app, person, make)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	if c.gen == gen {
		c.cache[k] = doorEntry{key: key, state: state, at: c.now()}
	}
	c.mu.Unlock()
	if key != nil {
		return key, nil
	}
	return nil, state
}

// cached is a usable answer: a key for doorKeep, a state for doorStateKeep (no_key only when Drive is not about to
// make the key).
func (c *doorClient) cached(k string, make bool) (doorEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.cache[k]
	if !ok {
		return doorEntry{}, false
	}
	age := c.now().Sub(e.at)
	if e.key != nil {
		return e, age < doorKeep
	}
	if make && e.state.Reason == "no_key" {
		return doorEntry{}, false
	}
	if e.state.Reason == "busy" || e.state.Reason == "unreachable" {
		// Kept a few seconds only, so the requests that waited for this answer don't each ask again in turn.
		return e, age < doorRetryKeep
	}
	return e, age < doorStateKeep
}

func (c *doorClient) token() (string, error) {
	raw, err := os.ReadFile(c.tokenPath)
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(raw))
	if len(token) < 32 {
		return "", errors.New("the door's key is too short")
	}
	return token, nil
}

func (c *doorClient) post(ctx context.Context, door, route string, body any, into any) error {
	if door == "" {
		return errors.New("the config names no door")
	}
	token, err := c.token()
	if err != nil {
		return fmt.Errorf("the door's key can't be read: %w", err)
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, door+"/api/internal/drive/"+route, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("the door answered %d", resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(into)
}

// ask asks the door. A door that can't be reached is "busy" (YouEye restarting): no error, the folder says so.
func (c *doorClient) ask(ctx context.Context, door, app, person string, make bool) (*appKey, *appState, error) {
	var answer struct {
		Base   string `json:"base"`
		Header struct {
			Name  string `json:"name"`
			Value string `json:"value"`
		} `json:"header"`
		KeySHA string    `json:"key_sha256"`
		Drive  driveDecl `json:"drive"`
		Reason string    `json:"reason"`
		Hint   string    `json:"hint"`
	}
	if err := c.post(ctx, door, "key", map[string]any{"app": app, "person": person, "make": make}, &answer); err != nil {
		if ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
		return nil, &appState{Reason: "busy"}, nil
	}
	if answer.Reason != "" {
		switch answer.Reason {
		case "no_key", "add_key", "refused", "busy", "not_installed":
		default:
			answer.Reason = "busy"
		}
		return nil, &appState{Reason: answer.Reason, Hint: answer.Hint}, nil
	}
	base, err := appBase(answer.Base)
	if err != nil || !headerName.MatchString(answer.Header.Name) || answer.Header.Value == "" ||
		strings.ContainsAny(answer.Header.Value, "\r\n") || !shaPattern.MatchString(answer.KeySHA) {
		return nil, &appState{Reason: "busy"}, nil
	}
	if err := answer.Drive.check(); err != nil {
		return nil, &appState{Reason: "not_installed", Hint: err.Error()}, nil
	}
	return &appKey{base: base, header: [2]string{answer.Header.Name, answer.Header.Value}, sha: answer.KeySHA,
		decl: answer.Drive}, nil, nil
}

// startedWait is how long Drive waits for the door to say when an office app was started, and startedKeep how long it
// uses the answer (also that there was none).
const (
	startedWait = 3 * time.Second
	startedKeep = 5 * time.Second
)

// appStart is when an office app was last started, as the door said it. mu is held while it is asked, so the pages of
// one document ask once.
type appStart struct {
	mu   sync.Mutex
	at   time.Time // (zero: not known)
	read time.Time
}

// started is when an office app was last started; the zero time when that is not known: no door, no answer, or none
// that makes sense.
func (c *doorClient) started(ctx context.Context, door, app string) time.Time {
	c.mu.Lock()
	s := c.starts[app]
	if s == nil {
		s = &appStart{}
		c.starts[app] = s
	}
	c.mu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.read.IsZero() && c.now().Sub(s.read).Abs() < startedKeep {
		return s.at
	}
	// (For everyone who waits here: not cut short by the first one's app hanging up.)
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), startedWait)
	defer cancel()
	var answer struct {
		Started string `json:"started"`
	}
	s.at = time.Time{}
	if c.post(ctx, door, "app-started", map[string]any{"app": app}, &answer) == nil {
		if at, err := time.Parse(time.RFC3339Nano, answer.Started); err == nil && !at.After(c.now()) {
			s.at = at
		}
	}
	s.read = c.now()
	return s.at
}

// refused tells the door the app refused the key (it checks it, and makes a new one or marks it refused), and forgets
// the answer.
func (c *doorClient) refused(ctx context.Context, door, app, person, sha string) {
	var answer map[string]any
	if err := c.post(ctx, door, "key-refused", map[string]any{"app": app, "person": person, "key_sha256": sha}, &answer); err != nil {
		_ = err // the next ask finds out again
	}
	c.forget(person, app)
}

func (c *doorClient) forget(person, app string) {
	c.mu.Lock()
	delete(c.cache, doorCacheKey(person, app))
	c.mu.Unlock()
}

// keep drops every answer a config no longer allows (the person removed, the app gone, or no longer theirs).
func (c *doorClient) keep(cfg *Config) {
	allowed := map[string]bool{}
	for _, a := range cfg.Apps {
		if a.Files == nil {
			continue
		}
		for _, p := range a.Files.People {
			if _, ok := cfg.Person(p); ok {
				allowed[doorCacheKey(p, a.ID)] = true
			}
		}
	}
	c.mu.Lock()
	c.gen++
	for k := range c.cache {
		if !allowed[k] {
			delete(c.cache, k)
		}
	}
	for k := range c.asking {
		if !allowed[k] {
			delete(c.asking, k)
		}
	}
	c.mu.Unlock()
}

// appBase is an app's address as the door gives it: http://<IPv4>:<port>, nothing else.
func appBase(s string) (*url.URL, error) {
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "http" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("not a plain http address")
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil || ip.To4() == nil || u.Port() == "" {
		return nil, errors.New("not an IPv4 address and port")
	}
	return &url.URL{Scheme: "http", Host: u.Host}, nil
}

// check refuses a declaration Drive could not read safely (the Control Panel checked it already; this is Drive's own
// look at what it sends to the app).
func (d *driveDecl) check() error {
	if (d.WebDAV == nil) == (len(d.Tree) == 0) || len(d.Tree) > 8 {
		return errors.New("one of webdav or tree")
	}
	if d.WebDAV != nil {
		if !appPath(d.WebDAV.Path) {
			return errors.New("webdav.path is not a path on the app")
		}
		if d.WebDAV.Open != "" && !appLink(d.WebDAV.Open) {
			return errors.New("webdav.open is not a page of the app")
		}
	}
	seen := map[string]bool{}
	for _, t := range d.Tree {
		if !validName(t.Folder) || seen[strings.ToLower(t.Folder)] {
			return fmt.Errorf("tree folder %q is invalid", t.Folder)
		}
		seen[strings.ToLower(t.Folder)] = true
		if t.Each != nil {
			if err := t.Each.check(false); err != nil {
				return fmt.Errorf("%s each: %w", t.Folder, err)
			}
		}
		if err := t.Files.check(true); err != nil {
			return fmt.Errorf("%s files: %w", t.Folder, err)
		}
		if t.Upload != nil && (t.Each != nil || !appPath(t.Upload.Path) || t.Upload.Field == "") {
			return fmt.Errorf("%s upload is invalid", t.Folder)
		}
	}
	return nil
}

func (l *listDecl) check(files bool) error {
	if !appPath(l.Path) || l.Items == "" || l.ID == "" || l.Name == "" {
		return errors.New("a list needs a path on the app, items, id and name")
	}
	if l.Method != "" && l.Method != http.MethodGet && l.Method != http.MethodPost {
		return errors.New("a list is read with GET or POST")
	}
	if l.Open != "" && !appLink(l.Open) {
		return errors.New("open is not a page of the app")
	}
	if !files {
		return nil
	}
	if !appPath(l.Download) {
		return errors.New("download is not a path on the app")
	}
	for _, p := range []string{l.Thumbnail} {
		if p != "" && !appPath(p) {
			return errors.New("thumbnail is not a path on the app")
		}
	}
	if l.Stat != nil && !appPath(l.Stat.Path) {
		return errors.New("stat is not a path on the app")
	}
	if l.Delete != nil && !appPath(l.Delete.Path) {
		return errors.New("delete is not a path on the app")
	}
	if l.TagNames != nil {
		if err := l.TagNames.check(false); err != nil {
			return fmt.Errorf("tag_names: %w", err)
		}
	}
	return nil
}

// appPath is a path on the app: absolute, with no scheme or host, "..", "//", query or fragment ({id} and {dir}
// places allowed).
func appPath(p string) bool {
	if !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") || len(p) > 2048 || strings.ContainsAny(p, "?#\\\x00\r\n ") {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == ".." || part == "." {
			return false
		}
	}
	return path.Clean(p) == p || path.Clean(p)+"/" == p
}

// appLink is a page of the app: a path, and maybe a query.
func appLink(p string) bool {
	at := strings.IndexByte(p, '?')
	if at < 0 {
		return appPath(p)
	}
	return appPath(p[:at]) && !strings.ContainsAny(p[at+1:], "#\\\x00\r\n ")
}
