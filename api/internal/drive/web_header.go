package drive

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// The header Drive's pages show is the one every app on the box shows: the person's theme, their name and picture,
// the box's name and their unread count, as the dashboard has them. Drive's server asks the dashboard for it on the
// box's network with the key the Control Panel gave it (X-YouEye-App: drive); the dashboard answers only for a
// person who may use Drive, and never with their apps. Without an answer the pages show their own plain header.

// Header is what Drive's pages get of the dashboard's header.
type Header struct {
	// SiteName is the box's name as the dashboard shows it now.
	SiteName string     `json:"site_name,omitempty"`
	User     HeaderUser `json:"user"`
	Unread   int        `json:"unread"`
	Theme    Theme      `json:"theme"`
}

// HeaderUser is the person as the dashboard shows them.
type HeaderUser struct {
	Name      string `json:"name"`
	Username  string `json:"username"`
	AvatarURL string `json:"avatar_url,omitempty"`
}

// Theme is the person's theme: light, dark or system, and the colours of each (CSS custom properties).
type Theme struct {
	Mode  string            `json:"mode"`
	Light map[string]string `json:"light,omitempty"`
	Dark  map[string]string `json:"dark,omitempty"`
}

const (
	// headerFresh is how long the pages' refresh (each minute) uses a person's header before it is asked for again (a
	// page that opens always asks, as the native apps do at each page); headerStale how long an old one
	// still stands in while the dashboard does not answer (an update restarting it), and headerRetry how long a
	// failure waits before the next try (so pages opened while it is down don't each wait for the timeout).
	headerFresh = 60 * time.Second
	headerStale = 10 * time.Minute
	headerRetry = 10 * time.Second
	unreadFresh = 10 * time.Second
)

type headerEntry struct {
	header   *Header
	at       time.Time
	failedAt time.Time
	unreadAt time.Time
}

// headerCache keeps each person's last header (person ID → entry); cleared when the config changes.
type headerCache struct {
	mu      sync.Mutex
	entries map[string]*headerEntry
}

func (c *headerCache) clear() {
	c.mu.Lock()
	c.entries = nil
	c.mu.Unlock()
}

func (c *headerCache) entry(person string) *headerEntry {
	if c.entries == nil {
		c.entries = map[string]*headerEntry{}
	}
	e := c.entries[person]
	if e == nil {
		e = &headerEntry{}
		c.entries[person] = e
	}
	return e
}

// dashboardClient reaches the dashboard on the box's own network; it never follows a redirect, and a page waits for
// it a short time only.
var dashboardClient = &http.Client{
	Timeout:       3 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// errNoHeader is a box whose pages have no way to the dashboard yet (a config from before the header).
var errNoHeader = errors.New("Drive has no way to the dashboard's header")

// dashboardGet asks the dashboard for a person (their YouEye ID subject) with Drive's key.
func dashboardGet(ctx context.Context, web *WebConfig, subject, path string, into any) error {
	if web.DashboardInternalURL == "" || web.HeaderKey == "" {
		return errNoHeader
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSuffix(web.DashboardInternalURL, "/")+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-YouEye-App", "drive")
	req.Header.Set("X-YouEye-User", subject)
	req.Header.Set("Authorization", "Bearer "+web.HeaderKey)
	req.Header.Set("Accept", "application/json")
	res, err := dashboardClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 512<<10))
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("the dashboard answered %d", res.StatusCode)
	}
	return json.Unmarshal(raw, into)
}

// dashboardHeader is the dashboard's answer to GET /api/v1/header/config, as far as Drive reads it.
type dashboardHeader struct {
	Branding struct {
		SiteName string `json:"site_name"`
	} `json:"branding"`
	User struct {
		Name      string `json:"name"`
		Username  string `json:"username"`
		AvatarURL string `json:"avatar_url"`
	} `json:"user"`
	Notifications struct {
		UnreadCount int `json:"unread_count"`
	} `json:"notifications"`
	Theme struct {
		Mode         string `json:"mode"`
		CSSVariables string `json:"cssVariables"`
	} `json:"theme"`
}

// headerFrom keeps of the dashboard's answer only what the pages may show: printable names, a picture from the
// dashboard itself, and colours that are colours.
func headerFrom(answer dashboardHeader, web *WebConfig) *Header {
	h := &Header{Unread: answer.Notifications.UnreadCount}
	if h.Unread < 0 {
		h.Unread = 0
	}
	if printable(answer.Branding.SiteName, 64) {
		h.SiteName = boxName(answer.Branding.SiteName)
	}
	if printable(answer.User.Name, 128) {
		h.User.Name = strings.TrimSpace(answer.User.Name)
	}
	if printable(answer.User.Username, 64) {
		h.User.Username = answer.User.Username
	}
	if dash := originOf(web.Dashboard); dash != "" && originOf(answer.User.AvatarURL) == dash && len(answer.User.AvatarURL) <= 2048 {
		h.User.AvatarURL = answer.User.AvatarURL
	}
	switch answer.Theme.Mode {
	case "light", "dark":
		h.Theme.Mode = answer.Theme.Mode
	default:
		h.Theme.Mode = "system"
	}
	h.Theme.Light, h.Theme.Dark = themeVariables(answer.Theme.CSSVariables)
	return h
}

var (
	cssNamePattern = regexp.MustCompile(`^--[a-z][a-z0-9-]{0,47}$`)
	// A colour (#rgb…, oklch(), rgb(), hsl() with numbers), a length or a plain number: never a url(), an
	// expression or anything that ends the declaration.
	cssValuePattern = regexp.MustCompile(`^(#[0-9a-fA-F]{3,8}|(oklch|oklab|lch|lab|rgb|rgba|hsl|hsla)\([0-9.%\s,/+-]{1,80}\)|-?[0-9.]{1,12}(rem|px|em|%)?)$`)
)

// themeVariables reads the dashboard's compact theme ("--a: v; --b: w [dark] --a: x; …") into its light and dark
// colours, keeping only well-formed custom properties.
func themeVariables(compact string) (map[string]string, map[string]string) {
	if len(compact) > 16<<10 {
		return nil, nil
	}
	lightPart, darkPart, _ := strings.Cut(compact, "[dark]")
	read := func(part string) map[string]string {
		out := map[string]string{}
		for _, decl := range strings.Split(part, ";") {
			name, value, ok := strings.Cut(decl, ":")
			name, value = strings.TrimSpace(name), strings.TrimSpace(value)
			if ok && cssNamePattern.MatchString(name) && cssValuePattern.MatchString(value) && len(out) < 96 {
				out[name] = value
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	}
	return read(lightPart), read(darkPart)
}

// header is a person's header: the one kept while younger than fresh, else the dashboard's answer now; an older one
// while the dashboard does not answer; nil when there is none.
func (d *Drive) header(ctx context.Context, p Person, web *WebConfig, fresh time.Duration) *Header {
	now := time.Now()
	d.headers.mu.Lock()
	e := d.headers.entry(p.ID)
	cached, at, failedAt := e.header, e.at, e.failedAt
	d.headers.mu.Unlock()
	if cached != nil && now.Sub(at) < fresh {
		return cached
	}
	if now.Sub(failedAt) < headerRetry {
		if cached != nil && now.Sub(at) < headerStale {
			return cached
		}
		return nil
	}
	var answer dashboardHeader
	err := dashboardGet(ctx, web, p.ID, "/api/v1/header/config", &answer)
	d.headers.mu.Lock()
	defer d.headers.mu.Unlock()
	e = d.headers.entry(p.ID)
	if err != nil {
		if !errors.Is(err, errNoHeader) {
			d.log.Warn("Drive's pages could not read the header from the dashboard", "error", err)
		}
		e.failedAt = now
		if e.header != nil && now.Sub(e.at) < headerStale {
			return e.header
		}
		return nil
	}
	e.header, e.at, e.unreadAt, e.failedAt = headerFrom(answer, web), now, now, time.Time{}
	return e.header
}

// boxName is a name Drive may call the box by: never "YouEye", which the dashboard and the Control Panel give a box
// that has no name of its own yet (the product is not the box); then Drive says "Drive" or "Home" alone.
func boxName(name string) string {
	name = strings.TrimSpace(name)
	if strings.EqualFold(name, "YouEye") {
		return ""
	}
	return name
}

// forget drops a person's header, so the next page asks the dashboard again (a look just picked in the account menu,
// already saved there, is not undone by the minute's copy). The copy is only made old, and a failure just now is kept:
// while the dashboard is down the pages go on with the last header and don't wait for it again before headerRetry.
func (c *headerCache) forget(person string) {
	c.mu.Lock()
	if e := c.entries[person]; e != nil && e.header != nil {
		e.at = time.Now().Add(-headerFresh)
	}
	c.mu.Unlock()
}

// handleHeaderForget is the account menu's "the look changed": the next header comes from the dashboard.
func (d *Drive) handleHeaderForget(w http.ResponseWriter, r *http.Request) {
	d.headers.forget(personOf(r).person.ID)
	w.WriteHeader(http.StatusNoContent)
}

// handleHeader is the pages' refresh of the header (each minute, for the unread count): the header, with the unread
// count asked for again when it is older than a few seconds.
func (d *Drive) handleHeader(w http.ResponseWriter, r *http.Request) {
	p := personOf(r).person
	web := d.webConfig()
	if web == nil {
		d.notReady(w)
		return
	}
	h := d.header(r.Context(), p, web, headerFresh)
	if h != nil {
		d.headers.mu.Lock()
		e := d.headers.entry(p.ID)
		// Not while the dashboard is down: each refresh would wait for the timeout.
		stale := time.Since(e.unreadAt) >= unreadFresh && time.Since(e.failedAt) >= headerRetry
		d.headers.mu.Unlock()
		if stale {
			var unread struct {
				UnreadCount *int `json:"unread_count"`
			}
			err := dashboardGet(r.Context(), web, p.ID, "/api/v1/notifications", &unread)
			if err != nil {
				d.headers.mu.Lock()
				d.headers.entry(p.ID).failedAt = time.Now()
				d.headers.mu.Unlock()
			}
			if err == nil && unread.UnreadCount != nil {
				d.headers.mu.Lock()
				e := d.headers.entry(p.ID)
				if e.header != nil {
					copied := *e.header
					copied.Unread = max(*unread.UnreadCount, 0)
					e.header, e.unreadAt = &copied, time.Now()
					h = e.header
				}
				d.headers.mu.Unlock()
			}
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"header": h})
}
