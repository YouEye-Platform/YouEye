package drive

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

// An office app says what it opens in its WOPI discovery: for each file type the address of its viewer and its editor,
// and (some apps) the keys it signs its calls with. Drive asks it on the app's own network, as the browser would reach
// it (the app builds its addresses from that), and puts the app's public address in front of every one of them.

const (
	discoveryFresh = time.Hour
	// discoveryRetry is how long a failure waits before the app is asked again, and how old an answer must be before a
	// file type it does not have is worth asking for again.
	discoveryRetry = 15 * time.Second
	discoveryMax   = 8 << 20
)

// discovery is an office app's answer: the addresses by file type and action, and its proof keys.
type discovery struct {
	// actions are "edit", "view" and the phone's "mobileedit" and "mobileview" (lower case), by file type.
	actions map[string]map[string]string
	proof   []*rsa.PublicKey
}

type discoveryEntry struct {
	mu       sync.Mutex
	from     string // the address and origin it was asked with
	at       time.Time
	failedAt time.Time
	answer   *discovery
	err      error
	// asking is closed when the question on its way now has ended; nil: there is none. giveUp ends it.
	asking chan struct{}
	giveUp context.CancelFunc
}

// errStillAsking is an app that has not answered yet when whoever asks can wait no longer.
var errStillAsking = errors.New("the app has not answered yet")

type discoveryCache struct {
	mu sync.Mutex
	m  map[string]*discoveryEntry
}

// keep forgets the answers of apps that are no longer there.
func (c *discoveryCache) keep(handlers []Handler) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := map[string]bool{}
	for _, h := range handlers {
		now[h.App] = h.Wopi != nil
	}
	for app := range c.m {
		if !now[app] {
			delete(c.m, app)
		}
	}
}

// get is the app's discovery: the kept answer while it is newer than fresh, else a new one. An app that does not
// answer (it is starting, or being updated) keeps its last answer. The question is asked once for everyone who waits
// for it, and goes on when they stop waiting (ctx): an app that hangs holds nobody longer than they want.
func (c *discoveryCache) get(ctx context.Context, h *Handler, fresh time.Duration) (*discovery, error) {
	c.mu.Lock()
	if c.m == nil {
		c.m = map[string]*discoveryEntry{}
	}
	e := c.m[h.App]
	if e == nil {
		e = &discoveryEntry{}
		c.m[h.App] = e
	}
	c.mu.Unlock()

	e.mu.Lock()
	defer e.mu.Unlock()
	if from := h.Wopi.Discovery + " " + h.origin(); e.from != from {
		// A question still on its way to the old address is nobody's any more: who waits for it waits for the new one.
		if e.asking != nil {
			e.giveUp()
		}
		e.from, e.answer, e.err, e.at, e.failedAt, e.asking = from, nil, nil, time.Time{}, time.Time{}, nil
	}
	if e.answer != nil && time.Since(e.at) < fresh {
		return e.answer, nil
	}
	if e.asking == nil && time.Since(e.failedAt) >= discoveryRetry {
		var asks context.Context
		e.asking = make(chan struct{})
		asks, e.giveUp = context.WithCancel(context.Background())
		go e.ask(asks, e.giveUp, h, e.asking)
	}
	for e.asking != nil && ctx.Err() == nil {
		asking := e.asking
		e.mu.Unlock()
		select {
		case <-asking:
		case <-ctx.Done():
		}
		e.mu.Lock()
	}
	if e.answer != nil {
		return e.answer, nil
	}
	if e.err == nil {
		return nil, errStillAsking
	}
	return nil, e.err
}

// ask asks the app and keeps what it says, unless the app has another address by then.
func (e *discoveryEntry) ask(ctx context.Context, done context.CancelFunc, h *Handler, asking chan struct{}) {
	defer close(asking)
	defer done()
	answer, err := askDiscovery(ctx, h)
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.asking != asking {
		return
	}
	e.asking = nil
	if err != nil {
		e.err, e.failedAt = err, time.Now()
		return
	}
	e.answer, e.err, e.at, e.failedAt = answer, nil, time.Now(), time.Time{}
}

var discoveryClient = &http.Client{
	Timeout:       10 * time.Second,
	Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func askDiscovery(ctx context.Context, h *Handler) (*discovery, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.Wopi.Discovery, nil)
	if err != nil {
		return nil, err
	}
	req.Host = strings.TrimPrefix(h.origin(), "https://")
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Accept", "application/xml, text/xml")
	res, err := discoveryClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("the discovery answered %d", res.StatusCode)
	}
	return parseDiscovery(io.LimitReader(res.Body, discoveryMax))
}

func parseDiscovery(r io.Reader) (*discovery, error) {
	var doc struct {
		XMLName xml.Name `xml:"wopi-discovery"`
		Zones   []struct {
			Name string `xml:"name,attr"`
			Apps []struct {
				Actions []struct {
					Name   string `xml:"name,attr"`
					Ext    string `xml:"ext,attr"`
					URLSrc string `xml:"urlsrc,attr"`
				} `xml:"action"`
			} `xml:"app"`
		} `xml:"net-zone"`
		Proof struct {
			Modulus     string `xml:"modulus,attr"`
			Exponent    string `xml:"exponent,attr"`
			OldModulus  string `xml:"oldmodulus,attr"`
			OldExponent string `xml:"oldexponent,attr"`
		} `xml:"proof-key"`
	}
	if err := xml.NewDecoder(r).Decode(&doc); err != nil {
		return nil, fmt.Errorf("the discovery is not readable: %w", err)
	}
	out := &discovery{actions: map[string]map[string]string{}}
	for _, zone := range doc.Zones {
		for _, app := range zone.Apps {
			for _, a := range app.Actions {
				kind, name := strings.ToLower(a.Ext), strings.ToLower(a.Name)
				if !fileTypePattern.MatchString(kind) || a.URLSrc == "" {
					continue
				}
				switch name {
				case "edit", "view", "mobileedit", "mobileview":
				default:
					continue
				}
				if out.actions[kind] == nil {
					out.actions[kind] = map[string]string{}
				}
				if out.actions[kind][name] == "" {
					out.actions[kind][name] = a.URLSrc
				}
			}
		}
	}
	if len(out.actions) == 0 {
		return nil, errors.New("the discovery names no file types")
	}
	for _, key := range [][2]string{{doc.Proof.Modulus, doc.Proof.Exponent}, {doc.Proof.OldModulus, doc.Proof.OldExponent}} {
		if key[0] == "" {
			continue
		}
		modulus, err := base64.StdEncoding.DecodeString(key[0])
		exponent, err2 := base64.StdEncoding.DecodeString(key[1])
		if err != nil || err2 != nil || len(modulus) < 128 || len(exponent) == 0 || len(exponent) > 4 {
			return nil, errors.New("the discovery's proof key is not readable")
		}
		out.proof = append(out.proof, &rsa.PublicKey{N: new(big.Int).SetBytes(modulus), E: int(new(big.Int).SetBytes(exponent).Int64())})
	}
	return out, nil
}

// address is the app's page for a file type: its editor when write is asked for and it has one, else its viewer (or
// its editor, which shows a file it may not save read-only). edits is whether it is the editor.
func (v *discovery) address(kind string, write, mobile bool) (urlsrc string, edits bool) {
	actions := v.actions[kind]
	edit, view := actions["edit"], actions["view"]
	if mobile {
		if a := actions["mobileedit"]; a != "" {
			edit = a
		}
		if a := actions["mobileview"]; a != "" {
			view = a
		}
	}
	if write && edit != "" {
		return edit, true
	}
	if view != "" {
		return view, false
	}
	return edit, false
}

// edits is whether the app can change files of a type.
func (v *discovery) edits(kind string) bool { return v.actions[kind]["edit"] != "" }

// urlsrcPlaceholder is an optional part of a discovery address: <ui=UI_LLCC&>.
var urlsrcPlaceholder = regexp.MustCompile(`<([^<>=]+)=([^<>&]*)&?>`)

// fillURLSrc makes the address a page's form goes to: the optional parts Drive knows filled in and the others left
// out, WOPISrc added when the address has no place for it, and the app's public address in front.
func fillURLSrc(urlsrc, origin, wopiSrc, language string) (string, error) {
	named, spoke := false, false
	filled := urlsrcPlaceholder.ReplaceAllStringFunc(urlsrc, func(part string) string {
		m := urlsrcPlaceholder.FindStringSubmatch(part)
		switch m[2] {
		case "WOPI_SOURCE":
			named = true
			return url.QueryEscape(m[1]) + "=" + url.QueryEscape(wopiSrc) + "&"
		case "UI_LLCC", "DC_LLCC":
			spoke = true
			return url.QueryEscape(m[1]) + "=" + url.QueryEscape(language) + "&"
		}
		return ""
	})
	u, err := url.Parse(filled)
	if err != nil || u.Host == "" || u.Opaque != "" {
		return "", errors.New("the discovery's address is not readable")
	}
	var query []string
	for _, part := range strings.Split(u.RawQuery, "&") {
		if part != "" {
			query = append(query, part)
		}
	}
	if !named {
		query = append(query, "WOPISrc="+url.QueryEscape(wopiSrc))
	}
	if !spoke {
		query = append(query, "lang="+url.QueryEscape(language))
	}
	return origin + "/" + strings.TrimPrefix(u.EscapedPath(), "/") + "?" + strings.Join(query, "&"), nil
}
