package drive

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"flag"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/net/webdav"
)

// Drive is the running service: its config, the device store, Samba and the two HTTP servers.
type Drive struct {
	StateDir      string
	Samba         SambaPaths
	SmbdPath      string
	SmbstatusPath string

	log   *slog.Logger
	proc  *Processes
	smbd  *Smbd
	store *Store
	index nameIndex
	stars starStore
	// sidebar is each person's order of the sidebar (sidebar.go).
	sidebar sidebarStore

	// applyMu keeps one writer of Samba's files at a time (a reload and a device change may come together).
	applyMu sync.Mutex
	mu      sync.RWMutex
	config  *Config
	token   []byte

	auth    authCache
	locks   sync.Map // person ID → webdav.LockSystem
	signIns signIns
	// toEnd are the SMB connections that could not be ended yet, under endMu.
	endMu sync.Mutex
	toEnd sessionEnds

	// WebAssets is the folder of Drive's pages (index.html, assets/).
	WebAssets string
	previews  previewCache
	keys      webKeys
	checks    sessionChecks
	headers   headerCache
	uploading sync.Map // upload ID → true while a request works on it (takeUpload)
	cancelled sync.Map // upload ID → true: cancelled while a piece still held it; deleted when it lets go (letGo)
	finished  sync.Map // "<place>.<upload ID>" → finishedUpload, for a page whose finish answer was lost
	sends     appSends // uploads on their way to an app (apps_send.go)

	// apps reads apps' own files (apps.go), made on first use.
	appsOnce sync.Once
	apps     *appsService
	// appsAt and withMeAt are where the apps folder and Shared with me are mounted for SMB (none in tests); appsMounted
	// and withMeMounted are the mounts, once they are up.
	appsAt, withMeAt           string
	appsMounted, withMeMounted *fuseMount
	// olderAt and olderMounted are the same for the views as they were (versions_fuse.go), and older what they are made of.
	olderAt      string
	olderMounted *fuseMount
	older        olderViews
	// attrs are what computers keep beside the apps' files (apps_attrs.go).
	attrs fileAttrs
	// writers are the apps' files computers have open for writing (apps_fuse.go).
	writers openWriters
	// views are what computers see over SMB (none in most tests); boxShareFile the file with the box's share's name, and
	// share that name now (read by the pages without applyMu).
	views        *smbViews
	viewsSaid    string
	boxShareFile string
	share        atomic.Pointer[string]
	// shares are what people share from their Homes (shares.go).
	shares *shareStore
	// inShares are the files computers have open in Shared with me (with_me_fuse.go), and viewsDue asks for the views to
	// be looked at now.
	inShares openInShares
	viewsDue chan struct{}
	// opens are the files open in apps, and discoveries what the office apps say they open (open.go, discovery.go).
	opens       openStore
	discoveries discoveryCache
}

// appsService is Drive's way to the apps' own files.
func (d *Drive) appsService() *appsService {
	d.appsOnce.Do(func() {
		if d.apps == nil {
			d.apps = newAppsService(d.StateDir)
			if d.log != nil {
				d.apps.log = d.log
			}
		}
		d.apps.writers, d.apps.attrs = &d.writers, &d.attrs
	})
	return d.apps
}

// Main is the `drive` mode of youeye-api: youeye-drive's start command.
func Main(ctx context.Context, args []string) error {
	if len(args) == 3 && args[0] == "thumbnail" {
		// A huge picture that takes the container's last memory stops this worker, never Drive or its SMB server.
		_ = os.WriteFile("/proc/self/oom_score_adj", []byte("1000"), 0)
		workLimit = time.AfterFunc(previewLimit, func() { _ = syscall.Kill(0, syscall.SIGKILL) })
		err := renderPreview(os.Stdin, os.Stdout, args[1], args[2])
		if errors.Is(err, noThumbnail) {
			os.Exit(exitNoPicture)
		}
		return err
	}
	flags := flag.NewFlagSet("drive", flag.ContinueOnError)
	state := flags.String("state", "/var/lib/youeye-drive", "Drive's own folder (config.json, the device store, Samba's state)")
	run := flags.String("run", "/run/youeye-drive", "a folder for Samba's runtime files")
	etc := flags.String("etc", "/etc", "the folder of the system's passwd and group files")
	davListen := flags.String("dav", ":8090", "WebDAV listen address (Caddy sends /dav here)")
	controlListen := flags.String("control", ":8091", "the Control Panel's API listen address")
	webListen := flags.String("web", ":8092", "the pages' listen address (Caddy sends drive.<domain> here)")
	wopiListen := flags.String("wopi", ":8093", "the office apps' listen address (WOPI; each reaches it at its own network's gateway)")
	webAssets := flags.String("web-assets", "/opt/app/.youeye-runtime/drive-web", "the folder of the pages' built files")
	smbPort := flags.Int("smb-port", 445, "SMB port")
	smbd := flags.String("smbd", "/usr/sbin/smbd", "Samba's smbd")
	smbstatus := flags.String("smbstatus", "/usr/bin/smbstatus", "Samba's smbstatus")
	if err := flags.Parse(args); err != nil {
		return err
	}
	// The container's memory is Samba's and the thumbnail workers' too: near this, Go collects more often instead of
	// growing (a computer that looks through a whole app over SMB leaves much to collect). It refuses nothing.
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(320 << 20)
	}
	// Files people make are open to their group: the household's, through each shared folder's inherited ACLs.
	syscall.Umask(0o002)
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	d := &Drive{
		StateDir: *state,
		previews: previewCache{dir: "/var/cache/youeye-drive", volume: true, wait: previewWait},
		Samba: SambaPaths{
			Conf: filepath.Join(*run, "smb.conf"), Passdb: filepath.Join(*run, "smbpasswd"),
			Passwd: filepath.Join(*etc, "passwd"), Group: filepath.Join(*etc, "group"),
			State: filepath.Join(*state, "samba"), Run: filepath.Join(*run, "samba"), Port: *smbPort,
		},
		SmbdPath: *smbd, SmbstatusPath: *smbstatus, log: log, WebAssets: *webAssets,
	}
	for _, dir := range []string{*state, *run} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	// smbd's children go through this folder to a view as the person who signed in; what is private in it has its own mode.
	if err := os.Chmod(*run, 0o711); err != nil {
		return err
	}
	placeTrouble.log = log
	store, err := OpenStore(filepath.Join(*state, "devices.json"))
	if err != nil {
		return err
	}
	d.store = store
	defer store.Flush()
	d.shares = openShares(filepath.Join(*state, "shares.json"), log)
	d.viewsDue = make(chan struct{}, 1)
	// The apps folder and Shared with me for SMB (apps_fuse.go, with_me_fuse.go), before Samba's files are written: the
	// apps share is there only when it is mounted. A container without /dev/fuse yet (the Control Panel adds it to a
	// running one) gets them mounted when it comes (keepFoldersMounted).
	d.writers.until = ctx
	d.appsAt, d.withMeAt, d.olderAt = AppsMount, WithMeMount, OlderMount
	if err := d.mountFoldersNow(); err != nil {
		log.Warn("SMB has no apps folder, no Shared with me and no Previous Versions until they are mounted", "error", err)
	}
	defer d.unmountFolders()
	d.boxShareFile = filepath.Join(*state, "share.json")
	if d.views, err = mountViews(filepath.Join(*run, viewsName)); err != nil {
		log.Error("the computers' views could not be mounted; SMB has Homes and the apps folder only", "error", err)
	} else {
		defer d.views.stop()
		if d.Samba.Free, err = linkFreeCommand(*run); err != nil {
			return err
		}
		d.Samba.Views = d.views.at
	}
	if err := d.Reload(); err != nil {
		// A config Drive can't apply leaves it running with no one signed in; the Control Panel sees why in /status
		// and in its reload's answer.
		log.Error("config not applied", "error", err)
		d.setConfig(&Config{Schema: ConfigSchema})
		d.applyMu.Lock()
		err := d.writeSamba(d.currentConfig(), nil)
		d.applyMu.Unlock()
		if err != nil {
			return err
		}
	}
	d.proc = NewProcesses()
	d.smbd = &Smbd{Path: d.SmbdPath, Conf: d.Samba.Conf, Log: log, Proc: d.proc, Line: d.signedIn}
	var wg sync.WaitGroup
	wg.Add(9)
	go func() { defer wg.Done(); d.index.run(ctx) }()
	go func() { defer wg.Done(); d.smbd.Run(ctx) }()
	go func() { defer wg.Done(); d.keepFoldersMounted(ctx) }()
	go func() { defer wg.Done(); d.keepViews(ctx) }()
	go func() { defer wg.Done(); d.watchSessions(ctx) }()
	go func() { defer wg.Done(); d.purgeLoop(ctx) }()
	go func() { defer wg.Done(); d.keepSaves(ctx) }()
	go func() { defer wg.Done(); d.watchShares(ctx) }()
	go func() { defer wg.Done(); d.keepAccess(ctx) }()

	servers := []*http.Server{
		{Addr: *davListen, Handler: http.HandlerFunc(d.serveDAV), ReadHeaderTimeout: 20 * time.Second, IdleTimeout: 2 * time.Minute},
		{Addr: *controlListen, Handler: d.controlHandler(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: time.Minute, WriteTimeout: time.Minute},
		// No read or write deadline: an upload piece on a slow phone and a folder's zip take as long as they take.
		{Addr: *webListen, Handler: d.webHandler(), ReadHeaderTimeout: 20 * time.Second, IdleTimeout: 2 * time.Minute},
		{Addr: *wopiListen, Handler: d.wopiHandler(), ReadHeaderTimeout: 20 * time.Second, IdleTimeout: 2 * time.Minute},
	}
	errs := make(chan error, len(servers))
	for _, srv := range servers {
		listener, err := net.Listen("tcp", srv.Addr)
		if err != nil {
			return err
		}
		go func() { errs <- srv.Serve(listener) }()
	}
	log.Info("drive running", "dav", *davListen, "control", *controlListen, "web", *webListen, "wopi", *wopiListen, "smb", *smbPort)
	select {
	case <-ctx.Done():
	case err = <-errs:
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, srv := range servers {
		_ = srv.Shutdown(shutdown)
	}
	d.sends.stop(2 * time.Second)
	wg.Wait()
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func (d *Drive) currentConfig() *Config {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.config
}

func (d *Drive) setConfig(c *Config) {
	d.mu.Lock()
	d.config = c
	d.mu.Unlock()
	d.index.configure(c, d.log)
	// A new config may change the dashboard's address, the key or who may use Drive: headers are asked for again.
	d.headers.clear()
}

// tokenMatches checks the Control Panel's token; a token that does not match is read from its file again first (the
// Control Panel writes a new one before it makes a new container, and may have written it after Drive started).
func (d *Drive) tokenMatches(presented string) bool {
	d.mu.RLock()
	token := d.token
	d.mu.RUnlock()
	if len(token) >= 32 && subtle.ConstantTimeCompare([]byte(presented), token) == 1 {
		return true
	}
	raw, err := os.ReadFile(filepath.Join(d.StateDir, "control-token"))
	if err != nil {
		return false
	}
	token = []byte(strings.TrimSpace(string(raw)))
	d.mu.Lock()
	d.token = token
	d.mu.Unlock()
	return len(token) >= 32 && subtle.ConstantTimeCompare([]byte(presented), token) == 1
}

// Reload reads config.json and the Control Panel's token again and applies them: each mounted Home's top folder is
// its person's alone (a Home restored under another uid gets its files given to the person's uid first), Samba's files are rewritten (smbd reads a changed smb.conf again), signed-in WebDAV devices are
// checked again, and SMB connections of devices that no longer sign in anywhere (their person was removed) end.
func (d *Drive) Reload() error {
	ends, err := d.reload()
	if err != nil || d.proc == nil {
		return err
	}
	// Answered once they have ended: the Control Panel takes a folder's disk away next, which an open file would hold.
	ctx, cancel := context.WithTimeout(context.Background(), endLimit)
	defer cancel()
	return d.endSessions(ctx, ends)
}

// endLimit bounds the wait for SMB connections to end at a reload.
const endLimit = 10 * time.Second

func (d *Drive) reload() (sessionEnds, error) {
	var none sessionEnds
	d.applyMu.Lock()
	defer d.applyMu.Unlock()
	token, err := os.ReadFile(filepath.Join(d.StateDir, "control-token"))
	if err == nil {
		d.mu.Lock()
		d.token = []byte(strings.TrimSpace(string(token)))
		d.mu.Unlock()
	}
	c, err := ReadConfig(filepath.Join(d.StateDir, "config.json"))
	if err != nil {
		return none, err
	}
	if c.Web != nil {
		c.Web.SiteName = boxName(c.Web.SiteName)
	}
	mounted := mountPoints()
	for i, p := range c.People {
		if p.TimeMachineLimit > 0 {
			if err := prepareBackupDisk(p); err != nil {
				d.log.Warn("a Time Machine disk is not served", "person", p.Username, "error", err)
				c.People[i].TimeMachineLimit = 0
			}
		}
		if !p.Home || !p.available() {
			continue
		}
		home := HomePath(p.ID)
		info, err := os.Lstat(home)
		if err != nil || !info.IsDir() || !mounted(home) {
			d.log.Warn("a Home the config lists is not mounted", "person", p.Username)
			continue
		}
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			if old := int(st.Uid); old != p.UID && old >= PersonUIDMin && old <= PersonUIDMax {
				changed, skipped, err := reownHome(home, old, p.UID)
				if err != nil && changed == 0 && skipped == 0 {
					// The Home itself can't be opened: its top stays its old owner's, so the next reload tries again.
					// One Home must not cost everyone else Drive.
					d.log.Warn("a Home's files could not be given to its owner's uid; tried again at the next reload",
						"person", p.Username, "from", old, "to", p.UID, "error", err)
					continue
				}
				if skipped > 0 {
					// Entries that can't be read or changed (damaged) keep their old owner; the rest is the person's.
					d.log.Warn("some of a Home's files could not be given to its owner's uid",
						"person", p.Username, "from", old, "to", p.UID, "entries", changed, "skipped", skipped, "error", err)
				} else {
					d.log.Info("a Home's files were given to its owner's uid", "person", p.Username, "from", old, "to", p.UID, "entries", changed)
				}
			}
		}
		if err := os.Lchown(home, p.UID, p.UID); err != nil {
			d.log.Warn("a Home's top folder could not be given to its owner", "person", p.Username, "error", err)
			continue
		}
		if err := os.Chmod(home, 0o700); err != nil {
			d.log.Warn("a Home's top folder could not be made its owner's alone", "person", p.Username, "error", err)
		}
	}
	// People gone for good lose their device passwords. A config with no one in it (a box not set up yet, or a
	// Control Panel that could not read the people) deletes nothing.
	keep := map[string]bool{}
	if len(c.People) > 0 {
		for _, p := range c.People {
			keep[p.ID] = true
		}
		for _, id := range c.Keep {
			keep[id] = true
		}
		forgotten, err := d.store.Forget(keep)
		if err != nil && !errors.Is(err, ErrNotSaved) {
			return none, err
		}
		if err != nil {
			// Out of the store all the same (nothing signs in with them): the config is applied, saved later.
			d.log.Warn("device passwords of people no longer on the box are removed but not saved yet", "error", err)
		}
		if len(forgotten) > 0 {
			d.log.Info("device passwords of people no longer on the box deleted", "count", len(forgotten))
		}
	}
	if err := d.stars.reload(d.StateDir, keep); err != nil {
		d.log.Warn("Drive could not load or save stars", "error", err)
	}
	if err := d.sidebar.reload(d.StateDir, keep); err != nil {
		d.log.Warn("Drive could not load or save the sidebar's orders", "error", err)
	}
	before := d.currentConfig()
	if err := d.writeSamba(c, d.store.All()); err != nil {
		return none, err
	}
	if d.shares != nil && d.shares.touched == nil {
		d.shares.touched = d.index.patch
	}
	d.setConfig(c)
	d.shares.reload(c)
	d.shares.tell() // (a Home that came or went)
	d.endShared()
	d.previews.configure(c)
	d.auth.clear()
	// Someone who may no longer see an app loses its folder now: its key and listings are forgotten.
	d.appsService().reload(c)
	d.sends.reload(c, d.appsService())
	// Someone who is gone, or may no longer open an app, loses the files they have open in it now.
	d.reloadOpens(c)
	// The views first, then the connections: someone whose connection ended signs in again at once, and must find the
	// folders as they are now.
	d.showViews(c, d.store.All())
	if before == nil {
		return none, nil
	}
	return lostAccess(before, c), nil
}

// writeSamba writes Samba's files, and has smbd read a changed smb.conf again. The caller holds applyMu.
func (d *Drive) writeSamba(c *Config, devices []Device) error {
	if d.Samba.Views != "" {
		names, err := boxShares(d.boxShareFile, c)
		if err != nil {
			d.log.Warn("the box's share", "error", err)
		}
		d.Samba.Share, d.Samba.OldShare = names.Name, names.Previous
	}
	changed, err := WriteSamba(d.Samba, c, devices)
	if err != nil {
		return err
	}
	share := d.Samba.Share
	d.share.Store(&share)
	if changed && d.smbd != nil {
		d.smbd.Reload()
	}
	return nil
}

// showViews brings the computers' views in step; what fails is logged once and tried again (keepViews). The caller
// holds applyMu.
func (d *Drive) showViews(c *Config, devices []Device) {
	said := ""
	if err := d.applyViews(c, devices); err != nil {
		if said = err.Error(); said != d.viewsSaid {
			d.log.Error("a computer's view of Drive is not as it should be", "error", err)
		}
	}
	d.viewsSaid = said
}

// keepViews looks at the views once a minute: an app may have put another folder in a Library folder's place, or files
// in one nothing uses.
func (d *Drive) keepViews(ctx context.Context) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-d.viewsDue:
		}
		d.applyMu.Lock()
		d.showViews(d.currentConfig(), d.store.All())
		d.applyMu.Unlock()
	}
}

// lostAccess is the people whose SMB connections must end when the config changes from before to after: removed
// people, and people who lost their Home or a folder of the household's, or may now only look at one (smbd checks who may use a share when a client opens it,
// not again while it stays open).
func lostAccess(before, after *Config) sessionEnds {
	e := sessionEnds{People: map[int]bool{}}
	for _, old := range before.People {
		now, ok := after.Person(old.ID)
		if !ok || now.UID != old.UID || (old.Home && !now.Home) ||
			(old.available() && !now.available()) || (old.TimeMachineLimit > 0 && now.TimeMachineLimit == 0) {
			e.People[old.UID] = true
			continue
		}
		if lessThan(after.reach(now), before.reach(old)) {
			e.People[old.UID] = true
		}
	}
	return e
}

// reach is what a person can open among the household's folders (by where they are): 2 to change, 1 to look at.
func (c *Config) reach(p Person) map[string]int {
	out := map[string]int{}
	for _, s := range c.SharedFor(p.ID) {
		if s.available() && !c.hasFolders(s.Group) {
			out[s.Group] = 2
		}
	}
	for _, l := range c.LibraryFor(p) {
		s, _ := c.shared(l.Space)
		if !s.available() {
			continue
		}
		level := 2
		if l.View {
			level = 1
		}
		places := []string{l.At}
		for _, part := range l.Parts {
			places = append(places, part.At)
		}
		for _, at := range places {
			if at != "" {
				out[l.Space+"/"+at] = level
			}
		}
	}
	return out
}

func lessThan(now, before map[string]int) bool {
	for place, level := range before {
		if now[place] < level {
			return true
		}
	}
	return false
}

// authCache remembers device passwords checked in the last minutes, so a WebDAV client (which sends its password with
// every request) costs one argon2 check, not one per request. It is cleared whenever devices or the config change.
type authCache struct {
	mu      sync.Mutex
	entries map[[32]byte]cacheEntry
	// checks bounds the argon2 checks running at once (each takes 19 MiB).
	checks chan struct{}
	once   sync.Once
}

type cacheEntry struct {
	login   string
	expires time.Time
}

const authCacheFor = 10 * time.Minute

func (a *authCache) init() {
	a.once.Do(func() { a.checks = make(chan struct{}, 2) })
}

func (a *authCache) clear() {
	a.mu.Lock()
	a.entries = nil
	a.mu.Unlock()
}

func cacheKey(login, password string) [32]byte {
	return sha256.Sum256([]byte(login + "\x00" + password))
}

// signIn checks a login and password: the device, its person in the config, and the password's hash.
func (d *Drive) signIn(ctx context.Context, login, password string) (Device, Person, bool) {
	c := d.currentConfig()
	// Logins are lower case; one typed in another case is the same device (as Samba takes it).
	login = strings.ToLower(login)
	device, ok := d.store.ByLogin(login)
	if !ok || c == nil {
		return Device{}, Person{}, false
	}
	person, ok := c.Person(device.PersonID)
	if !ok {
		return Device{}, Person{}, false
	}
	key := cacheKey(login, password)
	d.auth.mu.Lock()
	entry, hit := d.auth.entries[key]
	d.auth.mu.Unlock()
	if hit && entry.login == login && time.Now().Before(entry.expires) {
		return device, person, true
	}
	d.auth.init()
	select {
	case d.auth.checks <- struct{}{}:
	case <-ctx.Done():
		return Device{}, Person{}, false
	}
	match, err := CheckPassword(device.Hash, password)
	<-d.auth.checks
	if err != nil || !match {
		return Device{}, Person{}, false
	}
	d.auth.mu.Lock()
	if d.auth.entries == nil {
		d.auth.entries = map[[32]byte]cacheEntry{}
	}
	if len(d.auth.entries) > 1000 {
		d.auth.entries = map[[32]byte]cacheEntry{}
	}
	d.auth.entries[key] = cacheEntry{login: login, expires: time.Now().Add(authCacheFor)}
	d.auth.mu.Unlock()
	return device, person, true
}

// DAVPrefix is where Caddy sends WebDAV: https://<domain>/dav/.
const DAVPrefix = "/dav"

// serveDAV is WebDAV for a device signed in with basic auth: its person's Home and their shared folders.
func (d *Drive) serveDAV(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != DAVPrefix && !strings.HasPrefix(r.URL.Path, DAVPrefix+"/") {
		http.NotFound(w, r)
		return
	}
	login, password, ok := r.BasicAuth()
	var device Device
	var person Person
	if ok {
		device, person, ok = d.signIn(r.Context(), login, password)
	}
	if !ok {
		if login != "" {
			// A wrong password waits a moment, so guessing is slow; the password itself is too long to guess anyway.
			time.Sleep(time.Second)
		}
		w.Header().Set("WWW-Authenticate", `Basic realm="YouEye Drive", charset="UTF-8"`)
		http.Error(w, "Sign in with a device password from Settings.", http.StatusUnauthorized)
		return
	}
	d.store.Touch(device.Login, time.Now())
	c := d.currentConfig()
	fsys := d.filesFor(c, person).withApps(d, c, person)
	defer fsys.Close()
	if fsys.storageRefused(r) {
		http.Error(w, storageMissing, http.StatusServiceUnavailable)
		return
	}
	if fsys.changeRefused(r) {
		http.Error(w, http.StatusText(http.StatusForbidden), http.StatusForbidden)
		return
	}
	if r.Method == "MOVE" || r.Method == "COPY" {
		if status := fsys.copyMoveRefused(r); status != 0 {
			http.Error(w, http.StatusText(status), status)
			return
		}
	}
	locks, _ := d.locks.LoadOrStore(person.ID, webdav.NewMemLS())
	watched := &refusals{FileSystem: fsys}
	switch r.Method {
	case "COPY", "MOVE":
		fsys.over = true
		if u, err := url.Parse(r.Header.Get("Destination")); err == nil {
			watched.dav, watched.dest = fsys, path.Clean("/"+strings.TrimPrefix(u.Path, DAVPrefix))
			_, watched.fromApp = fsys.appsRel(strings.TrimPrefix(r.URL.Path, DAVPrefix))
			defer watched.settle(false)
		}
	case "LOCK":
		fsys.locking = true
	case "GET":
		if rel, ok := fsys.appsRel(strings.TrimPrefix(r.URL.Path, DAVPrefix)); ok && r.Header.Get("If-Range") != "" {
			// Whether the file is still the one a download began with is asked of the app, not of a listing in memory.
			fsys.apps.fresh(rel)
			if it, err := fsys.apps.Stat(r.Context(), rel); err != nil || it.Modified.IsZero() {
				r.Header.Del("Range") // no date from the app: nothing says it is the same file, so all of it is given
			}
		}
	case "PROPFIND":
		fsys.listing = true
		if r.Header.Get("Depth") != "0" {
			if err := fsys.appsListable(r.Context(), strings.TrimPrefix(r.URL.Path, DAVPrefix)); err != nil {
				status := appsStatus(err)
				http.Error(w, http.StatusText(status), status)
				return
			}
		}
	}
	switch r.Method {
	case "PUT", "DELETE", "MKCOL", "MOVE", "COPY", "LOCK", "PROPPATCH":
		w = &denied{ResponseWriter: w, fs: watched}
	}
	handler := &webdav.Handler{Prefix: DAVPrefix, FileSystem: watched, LockSystem: listedLocks{locks.(webdav.LockSystem), fsys},
		Logger: func(r *http.Request, err error) {
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				d.log.Info("webdav", "method", r.Method, "error", err)
			}
		}}
	handler.ServeHTTP(w, r)
}

// controlHandler is Drive's API for the Control Panel (and only for it: the container's network ACL lets only the
// Control Panel reach this port, and every call carries the token the Control Panel wrote beside the config).
func (d *Drive) controlHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/v1/status", d.handleStatus)
	mux.HandleFunc("POST /internal/v1/reload", d.handleReload)
	mux.HandleFunc("GET /internal/v1/people/{person}/devices", d.handleListDevices)
	mux.HandleFunc("POST /internal/v1/people/{person}/devices", d.handleAddDevice)
	mux.HandleFunc("DELETE /internal/v1/people/{person}/devices/{device}", d.handleRevokeDevice)
	mux.HandleFunc("DELETE /internal/v1/people/{person}/devices", d.handleRevokeDevice)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		presented, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || !d.tokenMatches(presented) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}
