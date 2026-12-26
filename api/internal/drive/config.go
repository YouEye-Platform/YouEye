// Package drive is youeye-api's `drive` mode, the service in the youeye-drive container: the household's files
// (each person's Home, the shared folders) over SMB (Samba's smbd, which it configures and runs) and WebDAV (served
// here), signed in with device passwords that Drive makes and keeps itself.
//
// The Control Panel makes the container, mounts the volumes and writes config.json (who the people are, which shared
// folders there are and who may use them); Drive never reads YouEye ID or the Control Panel's data. The Control Panel
// reaches Drive's own API (device passwords, reload) on a port only it may reach, with a token it wrote beside the
// config. Nothing here lists or reads a person's files for anyone but that person: admins set limits and members in
// Settings, and never see what is in a Home.
package drive

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// ConfigSchema is config.json's schema. Fields are only ever added (everything stays v1).
const ConfigSchema = "youeye.drive.config.v1"

// HouseholdUID and HouseholdGID are the household's user and group (1000): the owner shared folders' files get, the
// group every app's household access (POSIX ACLs on each shared folder) gives read and write to.
const (
	HouseholdUID = 1000
	HouseholdGID = 1000
)

// A person's own uid (their Home's owner, and every device login of theirs) is in this range; the Control Panel picks
// it and keeps it on the Home volume.
const (
	PersonUIDMin = 20000
	PersonUIDMax = 59999
)

var (
	personIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,54}$`)
	usernamePattern = regexp.MustCompile(`^[a-z][a-z0-9._-]{2,31}$`)
	groupPattern    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,52}$`)
	languagePattern = regexp.MustCompile(`^[a-z]{2}(-[A-Za-z0-9]{2,8})?$`)
	domainPattern   = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)
	clientIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	// versionsPattern is a place of older versions: an Incus pool and a Home's or shared folder's volume.
	versionsPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}/ye-(home|shared)-[a-z0-9][a-z0-9-]{0,54}$`)
)

// Person is someone of the household who may use Drive.
type Person struct {
	// ID is the person's YouEye ID (stable; their Home is ye-home-<id>).
	ID       string `json:"id"`
	Username string `json:"username"`
	Name     string `json:"name,omitempty"`
	// UID owns their Home and is what their device logins run as.
	UID int `json:"uid"`
	// Home is true once their Home volume is mounted at HomePath(ID).
	Home bool `json:"home"`
	// HomePool is the storage location their Home is on, and HomeAvailable false while that is not connected (absent:
	// available, as every config before these fields).
	HomePool      string `json:"home_pool,omitempty"`
	HomeAvailable *bool  `json:"home_available,omitempty"`
	// TimeMachineLimit is nonzero only with a separate, mounted backup disk.
	TimeMachineLimit int64 `json:"time_machine_limit,omitempty"`
	// Language is the language Drive's pages speak to them (en, ru, es, de, fr); the box's when empty.
	Language string `json:"language,omitempty"`
	// Admin is true for the box's admins: Drive's pages offer them the way to Settings → Drive. It gives no access to
	// anyone's files.
	Admin bool `json:"admin,omitempty"`
	// Versions is where their Home's older versions are (`<pool>/<volume>` under VersionsPath()); none: no versions
	// to show.
	Versions string `json:"versions,omitempty"`
}

// SharedFolder is a household folder (the volume ye-shared-<group>) mounted at SharedPath(Group).
type SharedFolder struct {
	Group string `json:"group"`
	// Name is what people see ("Media"); the group when empty.
	Name string `json:"name,omitempty"`
	// Members are the people (IDs) who may use it.
	Members []string `json:"members"`
	// Pool is the storage location it is on, and Available false while that is not connected (absent: available).
	Pool      string `json:"pool,omitempty"`
	Available *bool  `json:"available,omitempty"`
	// Names are a household space's names by language ("en": "Media"), and Private marks one whose folders are personal
	// (photos, documents). A plain shared folder has neither.
	Names   map[string]string `json:"names,omitempty"`
	Private bool              `json:"private,omitempty"`
	// UsedBytes is how much it holds, as the Control Panel last read it from its volume (Drive's pages show it).
	UsedBytes *int64 `json:"used_bytes,omitempty"`
	// LimitBytes is its volume's limit, if the admin set one.
	LimitBytes *int64 `json:"limit_bytes,omitempty"`
	// Versions is where its older versions are (`<pool>/<volume>` under VersionsPath()); none: no versions to show.
	Versions string `json:"versions,omitempty"`
}

func (p Person) available() bool       { return p.HomeAvailable == nil || *p.HomeAvailable }
func (s SharedFolder) available() bool { return s.Available == nil || *s.Available }

// AppFolders are the shared folders an app uses, so Drive's pages can show them under the app (Apps). An app's own
// private data is never mounted in Drive.
type AppFolders struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Folders []string `json:"folders"`
	// Icon is the app's icon as the dashboard shows it: a picture (a data: URL), an icon name (Lucide's), or an https
	// address.
	Icon string `json:"icon,omitempty"`
	// IconDark is its picture for dark mode, or "tile": the light one stands on a light tile there.
	IconDark string `json:"icon_dark,omitempty"`
	// URL is the app's own address, where an app that keeps each person's files apart opens them.
	URL string `json:"url,omitempty"`
	// Files are the app's own files (its manifest's `drive:`), shown under Drive's apps folder to the people who may
	// open the app, read in the app with each person's own key (apps.go). An app may have these and no folders.
	Files *AppFiles `json:"files,omitempty"`
}

// AppFiles is what the config says of an app's own files; how to read them (and the key) Drive asks the Control
// Panel's door for when someone opens them.
type AppFiles struct {
	// Name is the app's folder's name in Drive.
	Name string `json:"name"`
	// Kind is webdav (the app serves WebDAV) or tree (folders made from its JSON lists).
	Kind string `json:"kind"`
	// View is how the pages show it: files, photos or documents.
	View string `json:"view"`
	// Write is whether anything in it may be changed from Drive.
	Write bool `json:"write"`
	// Upload is whether a new file may be put anywhere in it (a tree may take deletes only). A config from before this
	// field has none: a WebDAV app that may be changed takes files anyway (TakesFiles).
	Upload bool `json:"upload,omitempty"`
	// People are the people (IDs) who may open the app now.
	People []string `json:"people"`
}

// TakesFiles is whether a person can put a new file somewhere in the app's folder.
func (f *AppFiles) TakesFiles() bool {
	return f != nil && f.Write && (f.Upload || f.Kind == "webdav")
}

// Has is whether a person may see the app's files.
func (f *AppFiles) Has(personID string) bool {
	if f == nil {
		return false
	}
	for _, id := range f.People {
		if id == personID {
			return true
		}
	}
	return false
}

// HouseholdFolder is a folder of a household space (Movies in Media), as the Control Panel recorded it when the first
// app declared it: a folder of Drive's Library.
type HouseholdFolder struct {
	// ID is its kind ("movies"), Names its names by language, Icon a Lucide icon name.
	ID    string            `json:"id"`
	Names map[string]string `json:"names"`
	Icon  string            `json:"icon"`
	// Space is the shared folder it is in; At its place inside it, or Parts its places when it has several.
	Space string          `json:"space"`
	At    string          `json:"at,omitempty"`
	Parts []HouseholdPart `json:"parts,omitempty"`
	// Access is what the household's people may do in it by default: "read" or "edit". Working marks a folder of files
	// on their way (downloads).
	Access  string `json:"access"`
	Working bool   `json:"working,omitempty"`
	// UsedBy are the installed apps that use it, and State "in-use" or "unused" (none does any more).
	UsedBy []HouseholdUse `json:"usedBy"`
	State  string         `json:"state"`
	// Members are the people (IDs) who see it (absent, in a config from before this field: its space's), and Level what
	// they may do: "view" or "edit" (absent: as Access says). An admin among them may always change it.
	Members []string `json:"members"`
	Level   string   `json:"level,omitempty"`
}

// HouseholdPart is one place of a folder that has several (Torrents in Downloads).
type HouseholdPart struct {
	ID    string            `json:"id"`
	Names map[string]string `json:"names"`
	At    string            `json:"at"`
}

// HouseholdUse is an app that uses a household folder: "read", "write", or "whole" (it sees the whole space).
type HouseholdUse struct {
	App    string `json:"app"`
	Name   string `json:"name"`
	Access string `json:"access"`
}

// Config is what the Control Panel writes to config.json.
type Config struct {
	Schema string         `json:"schema"`
	People []Person       `json:"people"`
	Shared []SharedFolder `json:"shared"`
	Apps   []AppFolders   `json:"apps,omitempty"`
	// Handlers are the installed apps that open files (their manifest's `opens:`), as an admin left them switched on in
	// Settings → Drive (open.go).
	Handlers []Handler `json:"handlers,omitempty"`
	// Household are the folders of the household spaces.
	Household []HouseholdFolder `json:"household,omitempty"`
	// Keep are people who can't use Drive now (disabled, or removed and still restorable) whose device passwords Drive
	// keeps for when they are back. A device password of anyone neither here nor in People is deleted.
	Keep []string `json:"keep,omitempty"`
	// Web is what Drive's own pages need (their address, YouEye ID, the dashboard); none: the pages are off.
	Web *WebConfig `json:"web,omitempty"`
	// Door is the Control Panel's door (http://<address>:<port>), when an app has files or is an office app.
	Door string `json:"door,omitempty"`
}

// WebConfig is Drive's pages: where they are, how they sign people in (YouEye ID, as a native app does), and the
// addresses they link to. The client secret is not here: it is the file identity-client-secret beside the config.
type WebConfig struct {
	// Origin is the pages' own address: https://drive.<domain>.
	Origin string `json:"origin"`
	// Domain is the box's web address (its YouEye Name or home address), which computers use for SMB and WebDAV.
	Domain string `json:"domain"`
	// Dashboard is YouEye's own pages (the header links back there, and the app launcher comes from there).
	Dashboard string `json:"dashboard"`
	// SiteName is the box's name as the dashboard shows it ("The Millers").
	SiteName string `json:"site_name,omitempty"`
	// IdentityURL is YouEye ID for the browser (sign-in and sign-out); IdentityInternalURL is where Drive itself
	// reaches it (the code exchange and the person's details), on the box's own network.
	IdentityURL         string `json:"identity_url"`
	IdentityInternalURL string `json:"identity_internal_url"`
	// ClientID is Drive's client at YouEye ID.
	ClientID string `json:"client_id"`
	// Language is the box's language, for people who chose none.
	Language string `json:"language,omitempty"`
	// DashboardInternalURL is where Drive's server reaches the dashboard on the box's network, and HeaderKey the key it
	// shows there (X-YouEye-App: drive) to read a person's header: their theme, name and unread count. Both or neither.
	DashboardInternalURL string `json:"dashboard_internal_url,omitempty"`
	HeaderKey            string `json:"header_key,omitempty"`
}

// MountRoot is where the Control Panel mounts the volumes in the container (a variable for tests).
var MountRoot = "/drive"

// HomePath is where a person's Home is mounted.
func HomePath(personID string) string { return filepath.Join(MountRoot, "home", personID) }

// SharedPath is where a shared folder is mounted.
func SharedPath(group string) string { return filepath.Join(MountRoot, "shared", group) }

// VersionsPath is where Spine mounts the older versions (docs/drive.md "Older versions"): each Drive snapshot of a
// volume, read-only, at VersionsPath()/<pool>/<volume>/<snapshot>.
func VersionsPath() string { return filepath.Join(MountRoot, "versions") }

// versionsDir is the folder with a volume's older versions, from its place in the config ("" for none).
func versionsDir(place string) string {
	if place == "" {
		return ""
	}
	return filepath.Join(VersionsPath(), place)
}

// validVersions is no versions, or a Home's (kind "home") or shared folder's (kind "shared") place of them.
func validVersions(place, kind string) bool {
	if place == "" {
		return true
	}
	m := versionsPattern.FindStringSubmatch(place)
	return m != nil && m[1] == kind && !strings.Contains(place, "..")
}

// Validate refuses a config Drive cannot apply safely (a name that would reach outside its folder, a uid outside the
// people's range, a person or folder twice).
func (c *Config) Validate() error {
	if c.Schema != ConfigSchema {
		return fmt.Errorf("config schema is %q, not %s", c.Schema, ConfigSchema)
	}
	ids, names, uids := map[string]bool{}, map[string]bool{}, map[int]bool{}
	for _, p := range c.People {
		if !personIDPattern.MatchString(p.ID) || !usernamePattern.MatchString(p.Username) {
			return fmt.Errorf("person %q has an invalid id or username", p.ID)
		}
		if p.UID < PersonUIDMin || p.UID > PersonUIDMax {
			return fmt.Errorf("person %s has uid %d outside %d-%d", p.Username, p.UID, PersonUIDMin, PersonUIDMax)
		}
		if ids[p.ID] || names[p.Username] || uids[p.UID] {
			return fmt.Errorf("person %s is listed twice or shares a uid", p.Username)
		}
		if !printable(p.Name, 128) {
			return fmt.Errorf("person %s has a name Drive can't show", p.Username)
		}
		if p.Language != "" && !languagePattern.MatchString(p.Language) {
			return fmt.Errorf("person %s has an invalid language", p.Username)
		}
		if !validVersions(p.Versions, "home") {
			return fmt.Errorf("person %s has an invalid place of older versions", p.Username)
		}
		ids[p.ID], names[p.Username], uids[p.UID] = true, true, true
	}
	groups := map[string]bool{}
	for _, s := range c.Shared {
		if !groupPattern.MatchString(s.Group) || groups[s.Group] {
			return fmt.Errorf("shared folder %q is invalid or listed twice", s.Group)
		}
		if !printable(s.Name, 64) {
			return fmt.Errorf("shared folder %s has a name Drive can't show", s.Group)
		}
		if !validVersions(s.Versions, "shared") {
			return fmt.Errorf("shared folder %s has an invalid place of older versions", s.Group)
		}
		groups[s.Group] = true
		for _, m := range s.Members {
			if !ids[m] {
				return fmt.Errorf("shared folder %s names a member who is not a person here", s.Group)
			}
		}
	}
	folders := map[string]bool{}
	for _, f := range c.Household {
		if folders[f.ID] {
			return fmt.Errorf("household folder %q is listed twice", f.ID)
		}
		folders[f.ID] = true
		if err := f.validate(groups, ids); err != nil {
			return fmt.Errorf("household folder %q: %w", f.ID, err)
		}
	}
	for _, id := range c.Keep {
		if !personIDPattern.MatchString(id) || ids[id] {
			return fmt.Errorf("kept person %q is invalid or also a person here", id)
		}
	}
	for _, a := range c.Apps {
		if !groupPattern.MatchString(a.ID) || !printable(a.Name, 64) || !validIcon(a.Icon) || !validIconDark(a.IconDark) || !optionalHTTPS(a.URL) {
			return fmt.Errorf("app %q is invalid", a.ID)
		}
		for _, f := range a.Folders {
			if !groups[f] {
				return fmt.Errorf("app %s names shared folder %s, which is not in the config", a.ID, f)
			}
		}
		if a.Files != nil {
			if err := a.Files.validate(ids); err != nil {
				return fmt.Errorf("app %s: %w", a.ID, err)
			}
		}
	}
	handlers := map[string]bool{}
	for _, h := range c.Handlers {
		if handlers[h.App] {
			return fmt.Errorf("app %s is listed twice among the apps that open files", h.App)
		}
		handlers[h.App] = true
		if err := h.validate(ids); err != nil {
			return fmt.Errorf("app %q that opens files: %w", h.App, err)
		}
	}
	if c.Door != "" && !doorPattern.MatchString(c.Door) {
		return errors.New("the door is not a plain http address")
	}
	if c.Web != nil {
		if err := c.Web.validate(); err != nil {
			return fmt.Errorf("web: %w", err)
		}
	}
	return nil
}

var doorPattern = regexp.MustCompile(`^http://[0-9]{1,3}(\.[0-9]{1,3}){3}:[0-9]{1,5}$`)

func (f *AppFiles) validate(people map[string]bool) error {
	if !printable(f.Name, 64) || !validName(f.Name) {
		return errors.New("its files' folder name is invalid")
	}
	if f.Kind != "webdav" && f.Kind != "tree" {
		return fmt.Errorf("its files' kind %q is unknown", f.Kind)
	}
	if f.View != "files" && f.View != "photos" && f.View != "documents" {
		return fmt.Errorf("its files' view %q is unknown", f.View)
	}
	for _, id := range f.People {
		if !people[id] {
			return errors.New("its files name someone who is not a person here")
		}
	}
	return nil
}

// validate refuses a folder that could be served from anywhere but its place in its space, or to someone unknown.
func (f HouseholdFolder) validate(spaces, people map[string]bool) error {
	if !groupPattern.MatchString(f.ID) {
		return errors.New("its id is invalid")
	}
	if !spaces[f.Space] {
		return fmt.Errorf("its space %q is not in the config", f.Space)
	}
	if err := validNames(f.Names); err != nil {
		return err
	}
	if f.Icon != "" && !iconNamePattern.MatchString(f.Icon) {
		return errors.New("its icon is invalid")
	}
	if (f.At == "") == (len(f.Parts) == 0) {
		return errors.New("it has a place or parts, one of the two")
	}
	if f.At != "" && !validPlace(f.At) {
		return fmt.Errorf("its place %q is invalid", f.At)
	}
	parts := map[string]bool{}
	for _, p := range f.Parts {
		if !groupPattern.MatchString(p.ID) || parts[p.ID] || !validPlace(p.At) {
			return fmt.Errorf("its part %q is invalid or listed twice", p.ID)
		}
		parts[p.ID] = true
		if err := validNames(p.Names); err != nil {
			return err
		}
	}
	if f.Access != "read" && f.Access != "edit" || f.Level != "" && f.Level != "view" && f.Level != "edit" {
		return errors.New("its access is unknown")
	}
	if f.State != "in-use" && f.State != "unused" {
		return errors.New("its state is unknown")
	}
	for _, u := range f.UsedBy {
		if !groupPattern.MatchString(u.App) || !printable(u.Name, 64) {
			return errors.New("an app that uses it is invalid")
		}
	}
	for _, m := range f.Members {
		if !people[m] {
			return errors.New("it names a member who is not a person here")
		}
	}
	return nil
}

func validNames(names map[string]string) error {
	if names["en"] == "" {
		return errors.New("it has no name")
	}
	for lang, n := range names {
		if !languagePattern.MatchString(lang) || !folderName(n) {
			return errors.New("a name of it can't be a folder's")
		}
	}
	return nil
}

// validPlace is a folder's place in its space: relative, with no ".", ".." or hidden part (Drive's own folder is one).
func validPlace(at string) bool {
	if len(at) > 1024 {
		return false
	}
	for _, part := range strings.Split(at, "/") {
		if !validName(part) || strings.HasPrefix(part, ".") || strings.Contains(part, `\`) {
			return false
		}
	}
	return true
}

func (w *WebConfig) validate() error {
	if !originHTTPS(w.Origin) || !originHTTPS(w.IdentityURL) || !optionalHTTPS(w.Dashboard) || w.Dashboard == "" {
		return errors.New("an address is not https")
	}
	internal, err := url.Parse(w.IdentityInternalURL)
	if err != nil || (internal.Scheme != "http" && internal.Scheme != "https") || internal.Host == "" || internal.User != nil ||
		(internal.Path != "" && internal.Path != "/") || internal.RawQuery != "" {
		return errors.New("identity_internal_url is not a plain http address")
	}
	if !domainPattern.MatchString(w.Domain) {
		return errors.New("the domain is invalid")
	}
	if !clientIDPattern.MatchString(w.ClientID) {
		return errors.New("the client id is invalid")
	}
	if !printable(w.SiteName, 64) || (w.Language != "" && !languagePattern.MatchString(w.Language)) {
		return errors.New("the site name or language is invalid")
	}
	if (w.DashboardInternalURL == "") != (w.HeaderKey == "") {
		return errors.New("dashboard_internal_url and header_key come together")
	}
	if w.DashboardInternalURL != "" {
		u, err := url.Parse(w.DashboardInternalURL)
		if err != nil || u.Scheme != "http" || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" {
			return errors.New("dashboard_internal_url is not a plain http address")
		}
		if !headerKeyPattern.MatchString(w.HeaderKey) {
			return errors.New("header_key is invalid")
		}
	}
	return nil
}

var headerKeyPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

var (
	iconNamePattern = regexp.MustCompile(`^[a-z0-9-]{1,60}$`)
	iconDataPattern = regexp.MustCompile(`^data:image/(png|svg\+xml|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$`)
)

// MaxIconData is the longest picture an app's icon may be in the config (its data: URL).
const MaxIconData = 128 << 10

// validIcon is no icon, an icon name, a picture (shown in an <img>, where an SVG runs nothing) or an https address.
func validIcon(s string) bool {
	switch {
	case s == "", iconNamePattern.MatchString(s):
		return true
	case strings.HasPrefix(s, "data:"):
		return len(s) <= MaxIconData && iconDataPattern.MatchString(s)
	}
	return optionalHTTPS(s)
}

// validIconDark is nothing, "tile" or a picture.
func validIconDark(s string) bool {
	return s == "tile" || (validIcon(s) && !iconNamePattern.MatchString(s))
}

// originHTTPS is an https origin (no path beyond "/", no user, query or fragment).
func originHTTPS(s string) bool {
	u, err := url.Parse(s)
	return err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil && (u.Path == "" || u.Path == "/") &&
		u.RawQuery == "" && u.Fragment == ""
}

// optionalHTTPS is empty or an https address with no user.
func optionalHTTPS(s string) bool {
	if s == "" {
		return true
	}
	u, err := url.Parse(s)
	return err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil && len(s) <= 2048
}

// Person finds a person by ID.
func (c *Config) Person(id string) (Person, bool) {
	for _, p := range c.People {
		if p.ID == id {
			return p, true
		}
	}
	return Person{}, false
}

// hasAppFiles is whether the person sees any app's own files.
func (c *Config) hasAppFiles(personID string) bool {
	for _, a := range c.Apps {
		if a.Files.Has(personID) {
			return true
		}
	}
	return false
}

// SharedFor is the shared folders a person may use, by group.
func (c *Config) SharedFor(personID string) []SharedFolder {
	var out []SharedFolder
	for _, s := range c.Shared {
		for _, m := range s.Members {
			if m == personID {
				out = append(out, s)
				break
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Group < out[j].Group })
	return out
}

// LibraryFolder is a household folder as one person has it.
type LibraryFolder struct {
	HouseholdFolder
	// Root is its folder on the pages, and Name what the person sees.
	Root, Name string
	// View: they may look at what is in it and change nothing.
	View bool
}

// LibraryFor is the household's folders a person sees, by id.
func (c *Config) LibraryFor(p Person) []LibraryFolder {
	taken := map[string]bool{"home": true, AppsRoot: true, WithMeRoot: true, appsRootName(c): true}
	for _, s := range c.Shared {
		taken[shareName(s.Group)] = true
	}
	folders := append([]HouseholdFolder{}, c.Household...)
	sort.Slice(folders, func(i, j int) bool { return folders[i].ID < folders[j].ID })
	lang := pageLanguage(p, c.Web)
	var out []LibraryFolder
	var names []string
	for _, f := range folders {
		root := f.ID
		for taken[root] {
			root += "_folder"
		}
		taken[root] = true
		members := f.Members
		if members == nil {
			s, _ := c.shared(f.Space)
			members = s.Members
		}
		if !slices.Contains(members, p.ID) {
			continue
		}
		level := f.Level
		if level == "" && f.Access == "read" {
			level = "view"
		}
		out = append(out, LibraryFolder{HouseholdFolder: f, Root: root, View: level == "view" && !p.Admin})
		names = append(names, inLanguage(f.Names, lang, f.ID))
	}
	for i, n := range numberedNames(names) {
		out[i].Name = n
	}
	return out
}

// hasFolders is whether a space has Library folders: it is then served as those, not as a folder of its own.
func (c *Config) hasFolders(space string) bool {
	return slices.ContainsFunc(c.Household, func(f HouseholdFolder) bool { return f.Space == space })
}

// seesWhole is whether someone in a space with Library folders is offered everything in it as well: an admin who sees
// each of its folders (one kept from a folder would read it there).
func (c *Config) seesWhole(p Person, space string) bool {
	folders := 0
	for _, f := range c.Household {
		if f.Space == space {
			folders++
		}
	}
	for _, l := range c.LibraryFor(p) {
		if l.Space == space {
			folders--
		}
	}
	return p.Admin && folders == 0
}

func (c *Config) shared(group string) (SharedFolder, bool) {
	for _, s := range c.Shared {
		if s.Group == group {
			return s, true
		}
	}
	return SharedFolder{}, false
}

// shownName is a shared folder's name in a language, as a folder can have it.
func (s SharedFolder) shownName(lang string) string {
	return asFolderName(inLanguage(s.Names, lang, s.Name), s.Group)
}

// WithMeRoot is the pages' folder of what others share with the person: "with-me/<share id>/<name>".
const WithMeRoot = "with-me"

// ReadConfig reads config.json; a missing file is an empty config (Drive runs, with no one signed in).
func ReadConfig(path string) (*Config, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return &Config{Schema: ConfigSchema}, nil
	}
	if err != nil {
		return nil, err
	}
	var c Config
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, fmt.Errorf("config.json is unreadable: %w", err)
	}
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return &c, nil
}

func printable(s string, max int) bool {
	if len(s) > max*4 {
		return false
	}
	n := 0
	for _, r := range s {
		n++
		if r < 0x20 || r == 0x7f || r == '�' || n > max {
			return false
		}
	}
	return true
}
