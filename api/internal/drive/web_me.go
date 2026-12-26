package drive

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
)

// Place is a top folder on Drive's pages: the person's Home, a folder of the Library, a shared folder of the
// household, or (for an admin, to look at) a whole household space.
type Place struct {
	// Root is its name in the pages' paths ("home", "movies").
	Root string `json:"root"`
	// Kind is home, library, shared or space ("Everything in Media").
	Kind string `json:"kind"`
	// ID and Icon (a Lucide name) are a Library folder's kind and picture.
	ID   string `json:"id,omitempty"`
	Icon string `json:"icon,omitempty"`
	// Name is what people see ("Media"); for Home the pages say Home in the person's language.
	Name       string   `json:"name"`
	UsedBytes  *int64   `json:"used_bytes"`
	LimitBytes *int64   `json:"limit_bytes"`
	FreeBytes  *int64   `json:"free_bytes,omitempty"`
	Members    []Member `json:"members,omitempty"`
	// Apps are the apps that use it (their IDs, in Me.Apps).
	Apps []string `json:"apps,omitempty"`
	// Mounted is false while its volume is not there yet (being set up).
	Mounted bool `json:"mounted"`
	// Versions is true when it keeps older versions (its items' menus offer them).
	Versions bool `json:"versions,omitempty"`
	// Unavailable is true while its storage is not connected (Available says the opposite, for a Library folder).
	Unavailable bool  `json:"unavailable,omitempty"`
	Available   *bool `json:"available,omitempty"`
	// Level is what the person may do: view or edit.
	Level string `json:"level"`
	// Items is how many things others share with the person, for that place (with-me).
	Items *int `json:"items,omitempty"`
	// Parts are the folders a Library folder is made of, when it has several.
	Parts []PlacePart `json:"parts,omitempty"`
}

// PlacePart is one of a Library folder's own folders.
type PlacePart struct {
	ID string `json:"id"`
	// Name is its folder's name under the Library folder's.
	Name string `json:"name"`
	// Unavailable: this part's storage or place is not there now.
	Unavailable bool `json:"unavailable,omitempty"`
}

// Member is someone a shared folder is shared with.
type Member struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Me   bool   `json:"me,omitempty"`
}

// MeApp is an app that uses folders the person sees.
type MeApp struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Icon     string   `json:"icon,omitempty"`
	IconDark string   `json:"icon_dark,omitempty"`
	URL      string   `json:"url,omitempty"`
	Roots    []string `json:"roots"`
	// Files is the app's own files' folder under the apps folder (Me.AppsRoot), when the person may see them.
	Files *MeAppFiles `json:"files,omitempty"`
}

// MeAppFiles is an app's own files as the pages show them.
type MeAppFiles struct {
	// Folder is the app's folder's name under the apps folder.
	Folder string `json:"folder"`
	Kind   string `json:"kind"`
	View   string `json:"view"`
	Write  bool   `json:"write"`
	// Upload is whether new files can be put somewhere in it (what "Send to <app>" offers).
	Upload bool `json:"upload"`
}

// Me is what Drive's pages load first.
type Me struct {
	Person struct {
		ID       string `json:"id"`
		Username string `json:"username"`
		Name     string `json:"name"`
		Admin    bool   `json:"admin"`
	} `json:"person"`
	Language  string  `json:"language"`
	CSRF      string  `json:"csrf"`
	SiteName  string  `json:"site_name,omitempty"`
	Dashboard string  `json:"dashboard"`
	Places    []Place `json:"places"`
	Apps      []MeApp `json:"apps"`
	// AppsRoot is the apps folder's name in paths, when the person sees any app's own files.
	AppsRoot string `json:"apps_root,omitempty"`
	Connect  struct {
		Domain string `json:"domain"`
		// SMB is everything's address for Finder and Files ("smb://<domain>/<box>"); Windows is "\\<domain>\<box>".
		SMB     string `json:"smb"`
		Windows string `json:"windows"`
		WebDAV  string `json:"webdav"`
		// Login is the start of every device login ("anna~"); each device has its own number.
		Login string `json:"login"`
		// TimeMachine: the person has a Time Machine disk Drive serves now.
		TimeMachine bool `json:"time_machine,omitempty"`
	} `json:"connect"`
	// Sidebar is the person's own order of the sidebar (two empty lists: the usual one).
	Sidebar   sidebarOrder `json:"sidebar"`
	TrashDays int          `json:"trash_days"`
	// MaxPiece is the largest upload piece Drive takes.
	MaxPiece int64 `json:"max_piece"`
	// Header is the dashboard's header for the person (theme, name, picture, unread count); null when the dashboard
	// can't be asked now, and the pages show their own.
	Header *Header `json:"header"`
}

var languages = map[string]bool{"en": true, "ru": true, "es": true, "de": true, "fr": true}

// pageLanguage is the language the pages speak: the person's, else the box's, else English.
func pageLanguage(p Person, web *WebConfig) string {
	box := ""
	if web != nil {
		box = web.Language
	}
	for _, l := range []string{p.Language, box} {
		base, _, _ := strings.Cut(strings.ToLower(l), "-")
		if languages[base] {
			return base
		}
	}
	return "en"
}

func (d *Drive) handleMe(w http.ResponseWriter, r *http.Request) {
	rp := personOf(r)
	p := rp.person
	c := d.currentConfig()
	if c == nil || c.Web == nil {
		// The pages were turned off between the session check and here (a config just reloaded).
		d.notReady(w)
		return
	}
	web := c.Web
	var me Me
	me.Person.ID, me.Person.Username, me.Person.Name, me.Person.Admin = p.ID, p.Username, p.Name, p.Admin
	if me.Person.Name == "" {
		me.Person.Name = p.Username
	}
	me.Language = pageLanguage(p, web)
	me.CSRF = rp.session.CSRF
	me.Sidebar = d.sidebar.of(p.ID)
	me.SiteName, me.Dashboard = web.SiteName, web.Dashboard
	me.TrashDays = int(TrashKeep / (24 * time.Hour))
	me.MaxPiece = MaxUploadPiece
	me.Connect.Domain = web.Domain
	me.Connect.SMB = "smb://" + web.Domain + "/" + d.shareName()
	me.Connect.Windows = `\\` + web.Domain + `\` + d.shareName()
	me.Connect.WebDAV = "https://" + web.Domain + DAVPrefix + "/"
	me.Connect.Login = p.Username + "~"
	me.Connect.TimeMachine = p.TimeMachineLimit > 0

	names := map[string]string{}
	for _, person := range c.People {
		names[person.ID] = person.Name
		if names[person.ID] == "" {
			names[person.ID] = person.Username
		}
	}
	usedBy := map[string][]string{}
	for _, a := range c.Apps {
		for _, g := range a.Folders {
			usedBy[g] = append(usedBy[g], a.ID)
		}
	}
	mounted := mountPoints()
	if p.Home || !p.available() {
		home := Place{Root: "home", Kind: "home", Name: "Home", Level: "edit", Unavailable: !p.available(), Versions: p.Versions != ""}
		if u := homeUsage(p); u.UsedBytes != nil {
			home.UsedBytes, home.LimitBytes, home.FreeBytes, home.Mounted = u.UsedBytes, u.LimitBytes, u.FreeBytes, true
		}
		me.Places = append(me.Places, home)
	}
	// What others share with them: a place that is always there, also with nothing in it.
	fsys := openDavFS(c, p).withShares(d.shares)
	defer fsys.Close()
	shared := fsys.sharedCount()
	me.Places = append(me.Places, Place{Root: WithMeRoot, Kind: WithMeRoot, Name: word(WithMeRoot, me.Language), Mounted: true, Level: "view", Items: &shared})
	members := func(ids []string) []Member {
		var out []Member
		for _, m := range ids {
			if name, ok := names[m]; ok {
				out = append(out, Member{ID: m, Name: name, Me: m == p.ID})
			}
		}
		sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
		return out
	}
	// The apps that work in each folder the person sees.
	worksIn := map[string][]string{}
	for _, l := range c.LibraryFor(p) {
		n := fsys.pages.child(l.Root)
		if n == nil {
			continue // (not used by any app, and empty)
		}
		s, _ := c.shared(l.Space)
		// (One with parts is there while one of them is.)
		there := !n.gone && (len(n.items) == 0 || slices.ContainsFunc(n.items, func(part *node) bool { return !part.gone }))
		place := Place{Root: l.Root, Kind: "library", ID: l.ID, Icon: l.Icon, Name: l.Name, Level: "edit",
			Mounted: there, Unavailable: !there, Available: &there, Versions: s.Versions != ""}
		if l.View {
			place.Level = "view"
		}
		for _, u := range l.UsedBy {
			place.Apps = append(place.Apps, u.App)
			worksIn[u.App] = append(worksIn[u.App], l.Root)
		}
		for _, part := range n.items {
			_, id, _ := strings.Cut(part.key, "~")
			place.Parts = append(place.Parts, PlacePart{ID: id, Name: part.name, Unavailable: part.gone})
		}
		if l.Members == nil {
			l.Members = s.Members
		}
		place.Members = members(l.Members)
		me.Places = append(me.Places, place)
	}
	visible := map[string]string{}
	for _, s := range c.SharedFor(p.ID) {
		whole := c.hasFolders(s.Group)
		if whole && !c.seesWhole(p, s.Group) {
			continue
		}
		place := Place{Root: shareName(s.Group), Kind: "shared", Name: inLanguage(s.Names, me.Language, s.Name), Level: "edit", UsedBytes: s.UsedBytes, LimitBytes: s.LimitBytes,
			Apps: usedBy[s.Group], Unavailable: !s.available(), Versions: s.Versions != ""}
		if place.Name == "" {
			place.Name = s.Group
		}
		if whole {
			place.Kind, place.Level = "space", "view"
		}
		if s.available() && mounted(SharedPath(s.Group)) {
			place.Mounted = true
			if used, size, free, ok := statSpace(SharedPath(s.Group)); ok {
				// The volume's own numbers are the truth; the Control Panel's are from its last look.
				place.UsedBytes, place.FreeBytes = &used, &free
				if s.LimitBytes != nil {
					place.LimitBytes = &size
				}
			}
		}
		place.Members = members(s.Members)
		if !whole {
			visible[s.Group] = place.Root
		}
		me.Places = append(me.Places, place)
	}
	me.Apps = []MeApp{}
	view := d.appsService().appsFor(c, p)
	if !view.empty() {
		me.AppsRoot = appsRootName(c)
	}
	folders := map[string]string{}
	for name, a := range view.apps {
		folders[a.ID] = name
	}
	for _, a := range c.Apps {
		app := MeApp{ID: a.ID, Name: a.Name, Icon: a.Icon, IconDark: a.IconDark, URL: a.URL, Roots: append([]string{}, worksIn[a.ID]...)}
		for _, g := range a.Folders {
			if root, ok := visible[g]; ok {
				app.Roots = append(app.Roots, root)
			}
		}
		if folder, ok := folders[a.ID]; ok {
			app.Files = &MeAppFiles{Folder: folder, Kind: a.Files.Kind, View: a.Files.View, Write: a.Files.Write,
				Upload: a.Files.TakesFiles()}
		}
		if len(app.Roots) > 0 || app.Files != nil {
			me.Apps = append(me.Apps, app)
		}
	}
	sort.Slice(me.Apps, func(i, j int) bool { return strings.ToLower(me.Apps[i].Name) < strings.ToLower(me.Apps[j].Name) })
	// A page that opens shows the look and name of now (one picked in another app a moment ago included); the page's
	// own re-read of the space used (?header=kept) takes the copy, so it never waits for the dashboard.
	fresh := time.Duration(0)
	if r.URL.Query().Get("header") == "kept" {
		fresh = headerFresh
	}
	me.Header = d.header(r.Context(), p, web, fresh)
	if me.Header != nil {
		// The box's name as the dashboard has it now, none included (a rename, or a name taken away, reaches Drive's
		// config only at the keeper's next pass).
		me.SiteName = me.Header.SiteName
	}
	if me.Places == nil {
		me.Places = []Place{}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, me)
}

func (d *Drive) handleMyDevices(w http.ResponseWriter, r *http.Request) {
	p := personOf(r).person
	devices := d.store.List(p.ID)
	out := make([]PublicDevice, 0, len(devices))
	for _, dev := range devices {
		out = append(out, dev.Public())
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": out})
}

// handleMyNewDevice makes a device password for the signed-in person ("Make a password for this device"), shown once.
func (d *Drive) handleMyNewDevice(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	p := personOf(r).person
	// Someone whose Home's storage is not connected has a Home: their devices still reach the shared folders.
	if !p.Home && p.available() {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "not_ready"})
		return
	}
	device, password, err := d.store.Add(p, body.Name)
	if errors.Is(err, ErrTooManyDevices) {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "too_many"})
		return
	}
	if errors.Is(err, ErrDeviceName) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad_name"})
		return
	}
	if err != nil {
		d.log.Error("device password not made", "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed"})
		return
	}
	if err := d.applyDevices(); err != nil {
		d.log.Error("device password not yet in Samba", "error", err)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, map[string]any{"device": device.Public(), "password": password})
}

// handlePage serves the pages' files. Every address that is not a file is the app's own (it reads the path), so it
// gets index.html; someone not signed in is sent to sign in first.
func (d *Drive) handlePage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	web := d.webConfig()
	if web == nil {
		d.notReady(w)
		return
	}
	clean := path.Clean("/" + r.URL.Path)
	if clean == "/manifest.webmanifest" {
		d.serveManifest(w, web)
		return
	}
	if strings.HasPrefix(clean, "/assets/") || clean == "/favicon.svg" || strings.HasPrefix(clean, "/fonts/") ||
		strings.HasPrefix(clean, "/icons/") || clean == "/sw.js" || clean == "/offline.html" {
		file := filepath.Join(d.WebAssets, filepath.FromSlash(strings.TrimPrefix(clean, "/")))
		info, err := os.Stat(file)
		if err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
		switch {
		case strings.HasPrefix(clean, "/assets/") || strings.HasPrefix(clean, "/fonts/"):
			// Built file names carry their content hash.
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		case clean == "/sw.js":
			// The browser asks for a new worker on every visit, so a new build's reaches the installed app at once.
			w.Header().Set("Cache-Control", "no-cache")
		default:
			// The icons, the favicon and the offline page keep their names from build to build.
			w.Header().Set("Cache-Control", "public, max-age=3600")
		}
		http.ServeFile(w, r, file)
		return
	}
	// (With YouEye ID out of reach the page itself still opens: it holds nothing of anyone's, and says so with a Try again.)
	_, person, state := d.webSignedIn(r)
	if state == sessionEnded {
		http.Redirect(w, r, "/auth/sign-in?next="+url.QueryEscape(r.URL.RequestURI()), http.StatusFound)
		return
	}
	index, err := os.ReadFile(filepath.Join(d.WebAssets, "index.html"))
	if err != nil {
		d.page(w, http.StatusServiceUnavailable, pageOff, web)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	frames := "'self'"
	if dash := originOf(web.Dashboard); dash != "" {
		frames += " " + dash
	}
	// The apps that open files show in a frame here; an office app is opened by a form sent into it.
	forms := "'self'"
	opens := d.currentConfig().handlerOrigins(person.ID)
	for _, origin := range opens {
		frames += " " + origin
		forms += " " + origin
	}
	// An app behind the YouEye sign-in sends a first visit through YouEye ID and back; the rules hold on the way too.
	if id := originOf(web.IdentityURL); id != "" && len(opens) > 0 {
		frames += " " + id
	}
	h.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' https: data: blob:; style-src 'self' 'unsafe-inline'; "+
		"font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-src "+frames+"; frame-ancestors 'none'; "+
		"base-uri 'none'; form-action "+forms+"; object-src 'none'")
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(index)
}

// serveManifest is the installed app's manifest: Drive, by the box's own name (never "YouEye"), opening at Drive's Home,
// in the page's own light colour so the splash shows no flash. The browser asks for it without the sign-in cookie, so
// it holds nothing of anyone's.
func (d *Drive) serveManifest(w http.ResponseWriter, web *WebConfig) {
	name := "Drive"
	if site := strings.TrimSpace(web.SiteName); site != "" {
		name = "Drive — " + site
	}
	type icon struct {
		Src     string `json:"src"`
		Sizes   string `json:"sizes"`
		Type    string `json:"type"`
		Purpose string `json:"purpose,omitempty"`
	}
	manifest := map[string]any{
		"id": "/", "name": name, "short_name": "Drive", "start_url": "/", "scope": "/",
		"display": "standalone", "orientation": "any", "theme_color": "#ffffff", "background_color": "#ffffff",
		"icons": []icon{
			{Src: "/icons/icon-192.png", Sizes: "192x192", Type: "image/png"},
			{Src: "/icons/icon-512.png", Sizes: "512x512", Type: "image/png"},
			{Src: "/icons/maskable-512.png", Sizes: "512x512", Type: "image/png", Purpose: "maskable"},
		},
	}
	if web.Language != "" {
		manifest["lang"] = web.Language
	}
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Type", "application/manifest+json")
	_ = json.NewEncoder(w).Encode(manifest)
}

// originOf is an address's origin ("https://home.example.com"), or "" when it is not an https address.
func originOf(address string) string {
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}
