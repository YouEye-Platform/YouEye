package drive

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"
)

// Apps that open files. An app's manifest says it does (`opens:`), and the Control Panel lists it here with the people
// who may open the app. There are two kinds, and no code for any one app: an office app Drive serves over WOPI
// (wopi.go), and an app that takes a link to the file, or its content by messages from the page that frames it
// (open_links.go). Either gets the one file a person opened, while it is open.

// Handler is an app that opens files.
type Handler struct {
	App  string `json:"app"`
	Name string `json:"name"`
	Icon string `json:"icon,omitempty"`
	// IconDark is its picture for dark mode, or "tile" (as AppFolders.IconDark).
	IconDark string `json:"icon_dark,omitempty"`
	// Origin is the app's own address (https://office.example.com).
	Origin string `json:"origin"`
	// People are the people (IDs) who may open the app now.
	People []string `json:"people"`
	// Wopi is set for an office app, Files for an app that says itself which types it opens. An app may have both.
	Wopi  *WopiHandler  `json:"wopi,omitempty"`
	Files []FileHandler `json:"files,omitempty"`
}

// WopiHandler is how Drive and an office app reach each other on the app's own network.
type WopiHandler struct {
	// Discovery is where the app says what it opens (http://<its address>:<port>/hosting/discovery).
	Discovery string `json:"discovery"`
	// Gateway is the address of the app's network at which it reaches Drive (at WopiDoorPort).
	Gateway string `json:"gateway"`
	// Clients is the app's own part of that network: its calls come from there.
	Clients string `json:"clients"`
}

// FileHandler is one `opens.files` entry of an app's manifest.
type FileHandler struct {
	Types []string `json:"types"`
	Name  string   `json:"name,omitempty"`
	// URL is a path and query on the app's address, with ${open.read}, ${open.save}, ${open.name} and ${open.type}.
	URL   string `json:"url"`
	Write bool   `json:"write,omitempty"`
	// By is "link" (the default) or "message": the page then exchanges the messages of Message with the app's frame.
	By      string          `json:"by,omitempty"`
	Message json.RawMessage `json:"message,omitempty"`
}

// WopiDoorPort is the port at an app network's gateway where office apps reach Drive (reserved-ports.ts, DRIVE_WOPI_PORT).
const WopiDoorPort = 3004

var (
	fileTypePattern    = regexp.MustCompile(`^[a-z0-9][a-z0-9_+-]{0,31}$`)
	openVariable       = regexp.MustCompile(`\$\{open\.(read|save|name|type)\}`)
	maxHandlerMessages = 32 << 10
)

func (h *Handler) validate(people map[string]bool) error {
	if !groupPattern.MatchString(h.App) || h.Name == "" || !printable(h.Name, 64) || !validIcon(h.Icon) || !validIconDark(h.IconDark) {
		return errors.New("its id, name or icon is invalid")
	}
	if !originHTTPS(h.Origin) || !plainHost.MatchString(strings.TrimSuffix(strings.TrimPrefix(h.Origin, "https://"), "/")) {
		return errors.New("its address is not an https origin")
	}
	for _, id := range h.People {
		if !people[id] {
			return errors.New("it names someone who is not a person here")
		}
	}
	if h.Wopi == nil && len(h.Files) == 0 {
		return errors.New("it opens nothing")
	}
	if h.Wopi != nil {
		if err := h.Wopi.validate(); err != nil {
			return err
		}
	}
	if len(h.Files) > 8 {
		return errors.New("it has too many file entries")
	}
	for _, f := range h.Files {
		if err := f.validate(); err != nil {
			return err
		}
	}
	return nil
}

// plainHost is a host name with an optional port: nothing that could end a Content-Security-Policy's source early.
var plainHost = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$`)

func (w *WopiHandler) validate() error {
	u, err := url.Parse(w.Discovery)
	if err != nil || u.Scheme != "http" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || !strings.HasPrefix(u.Path, "/") {
		return errors.New("its discovery is not a plain http address")
	}
	if at, err := netip.ParseAddrPort(u.Host); err != nil || !at.Addr().Is4() {
		return errors.New("its discovery is not at an address of its network")
	}
	if gw, err := netip.ParseAddr(w.Gateway); err != nil || !gw.Is4() {
		return errors.New("its gateway is not an address")
	}
	if net, err := netip.ParsePrefix(w.Clients); err != nil || !net.Addr().Is4() || net.Bits() < 16 {
		return errors.New("its own addresses are not a network")
	}
	return nil
}

func (f *FileHandler) validate() error {
	if len(f.Types) == 0 || len(f.Types) > 32 {
		return errors.New("a file entry has no types, or too many")
	}
	for _, t := range f.Types {
		if !fileTypePattern.MatchString(t) {
			return fmt.Errorf("file type %q is invalid", t)
		}
	}
	if !printable(f.Name, 64) || len(f.URL) > 2048 || !printable(f.URL, 2048) ||
		!strings.HasPrefix(f.URL, "/") || strings.HasPrefix(f.URL, "//") || strings.ContainsAny(f.URL, "\\#") {
		return errors.New("a file entry's name or address is invalid")
	}
	if strings.Contains(openVariable.ReplaceAllString(f.URL, ""), "${") {
		return errors.New("a file entry's address has a variable Drive does not know")
	}
	switch f.By {
	case "", "link":
	case "message":
		// (Measured as the manifest's check does: the config file itself is indented.)
		var compact bytes.Buffer
		if len(f.Message) == 0 || json.Compact(&compact, f.Message) != nil || compact.Len() > maxHandlerMessages {
			return errors.New("a file entry's messages are missing or too long")
		}
	default:
		return fmt.Errorf("a file entry opens files by %q, which Drive does not know", f.By)
	}
	return nil
}

func (h *Handler) origin() string { return strings.TrimSuffix(h.Origin, "/") }

// has is whether a person may open the app.
func (h *Handler) has(personID string) bool { return slices.Contains(h.People, personID) }

// fileEntry is the app's own entry for a file type.
func (h *Handler) fileEntry(kind string) *FileHandler {
	for i := range h.Files {
		if slices.Contains(h.Files[i].Types, kind) {
			return &h.Files[i]
		}
	}
	return nil
}

// handler is the app with this id that opens files, for a person who may open it.
func (c *Config) handler(app, personID string) *Handler {
	if c == nil {
		return nil
	}
	for i := range c.Handlers {
		if c.Handlers[i].App == app && c.Handlers[i].has(personID) {
			return &c.Handlers[i]
		}
	}
	return nil
}

// handlerOrigins are the addresses of the apps that open files for a person.
func (c *Config) handlerOrigins(personID string) []string {
	if c == nil {
		return nil
	}
	var out []string
	for i := range c.Handlers {
		if c.Handlers[i].has(personID) {
			out = append(out, c.Handlers[i].origin())
		}
	}
	return out
}

// fileType is a file name's ending, lowercase and without the dot ("" when it has none).
func fileType(name string) string {
	kind := strings.ToLower(strings.TrimPrefix(path.Ext(name), "."))
	if !fileTypePattern.MatchString(kind) {
		return ""
	}
	return kind
}
