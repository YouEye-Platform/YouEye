// Package apptools are the tools of the person's own apps: what an app's manifest offers (api.tools), called over
// the app's HTTP API, and the tools of the app's own MCP server. Each call carries the person's own key for the app
// (from the vault, or a token YouEye ID signs for the app's sign-in), so the agent works in the app as that person.
// YouEye ID decides which apps a grant reaches (agents.apps); a change tool is offered only with change access.
package apptools

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

// Limits of a call to an app.
const (
	requestTimeout = 30 * time.Second
	maxAnswer      = 4 << 20
	maxText        = 100 << 10
	maxSnippet     = 500
	maxToolName    = 64
)

var (
	toolName   = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	headerName = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
)

// Options are what the tools need.
type Options struct {
	Catalog Catalog
	Vault   Vault
	Log     *slog.Logger
	// Version is youeye-api's, sent to the apps' MCP servers.
	Version string
	// Transport reaches the apps; default: direct, never through a proxy.
	Transport http.RoundTripper
}

// Source is the apps' tools as an mcp.Source.
type Source struct {
	catalog Catalog
	vault   Vault
	log     *slog.Logger
	version string
	http    *http.Client
	now     func() time.Time

	lists listCache

	logMu  sync.Mutex
	logged map[string]time.Time
}

// New makes the source.
func New(o Options) *Source {
	transport := o.Transport
	if transport == nil {
		direct := http.DefaultTransport.(*http.Transport).Clone()
		// The person's key goes to the app's own address and nowhere else.
		direct.Proxy = nil
		transport = direct
	}
	version := o.Version
	if version == "" {
		version = "dev"
	}
	return &Source{
		catalog: o.Catalog, vault: o.Vault, log: o.Log, version: version, now: time.Now,
		http: &http.Client{
			Timeout: requestTimeout, Transport: transport,
			// A key must never travel to another address: a redirect is answered as it is.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		lists:  listCache{entries: map[string]cachedList{}},
		logged: map[string]time.Time{},
	}
}

// Tools are the tools of every app the caller's grant reaches now.
func (s *Source) Tools(ctx context.Context, call *mcp.Call) ([]mcp.Tool, error) {
	if call == nil || call.Caller == nil {
		return nil, nil
	}
	// A call to an app the person did not allow says so, to an agent that may see their apps.
	hint := call.Want != "" && call.Caller.Has(auth.ScopeAppsRead)
	if len(call.Caller.Apps) == 0 && !hint {
		return nil, nil
	}
	query := Query{}
	if call.Want != "" {
		// A call: only the app its name begins with (`<app>__<tool>`); the box's own tools have no app.
		app, _, ok := strings.Cut(call.Want, "__")
		if !ok || !appID.MatchString(app) {
			return nil, nil
		}
		query.App = app
		query.Others = hint && call.Caller.Apps[app] == ""
		if call.Caller.Apps[app] == "" && !hint {
			return nil, nil
		}
	}
	apps, err := s.catalog.Apps(ctx, call.Caller, query)
	if err != nil {
		// The box's own tools stay: only the apps' are missing until YouEye ID answers again.
		if ctx.Err() == nil {
			s.warn("", "the apps agents may use could not be read from YouEye ID", "error", err)
		}
		if granted := call.Caller.Apps[query.App]; granted == auth.AppRead || granted == auth.AppChange {
			// A call to a tool of an app the grant holds says so (try again), not that the tool does not exist.
			return []mcp.Tool{{
				Name: call.Want, App: query.App, Access: auth.AppRead,
				Handler: func(context.Context, *mcp.Call, json.RawMessage) (*mcp.Result, error) {
					result := mcp.Errorf("YouEye could not check which apps this agent may use just now. Try again in a minute.")
					result.Detail = "YouEye ID did not answer which apps the agent may use"
					return result, nil
				},
			}}, nil
		}
		return nil, nil
	}
	var out []mcp.Tool
	var remote []App
	for _, app := range apps {
		if query.App != "" && app.ID != query.App {
			continue
		}
		access, ok := grantAccess(call.Caller, app)
		if !ok {
			if query.Others && app.Access == "" {
				out = append(out, notAllowedTool(call.Want, app))
			}
			continue
		}
		app.Access = access
		out = append(out, s.builtinTools(app, call.Want)...)
		if app.MCP != nil && app.MCP.URL != "" {
			remote = append(remote, app)
		}
	}
	// The apps' own MCP servers are asked side by side: one slow app must not hold back the others.
	lists := make([][]mcp.Tool, len(remote))
	var wg sync.WaitGroup
	for i, app := range remote {
		wg.Add(1)
		go func() {
			defer wg.Done()
			lists[i] = s.remoteTools(ctx, call.Caller, app, call.Want)
		}()
	}
	wg.Wait()
	for _, list := range lists {
		out = append(out, list...)
	}
	// An app's manifest and its own server may name a tool alike: one the caller may use goes before a stand-in for it
	// (refusedTool), which has no input schema.
	slices.SortStableFunc(out, func(a, b mcp.Tool) int { return min(len(b.InputSchema), 1) - min(len(a.InputSchema), 1) })
	return out, nil
}

// notAllowedTool stands in for a tool of an app the person did not allow this agent to use: the call is refused and
// says where the person can allow it. Only for an agent that may see the person's apps.
func notAllowedTool(name string, app App) mcp.Tool {
	return refusedTool(name, app, "", "not allowed to use "+mcp.Line(appName(app), 60),
		"This person has not allowed you to use %s. If you need it, ask them to allow it in YouEye: %s. Don't look for another way in.")
}

// readOnlyTool stands in for a tool that changes things in an app the person lets this agent only read.
func readOnlyTool(name string, app App) mcp.Tool {
	return refusedTool(name, app, auth.AppChange, "may only read in "+mcp.Line(appName(app), 60),
		"This person lets you only read in %s, and this tool changes things. If you need it, ask them to allow changes in YouEye: %s.")
}

// refusedTool is a tool whose call is refused with text, which names the app and where the person changes the access.
func refusedTool(name string, app App, access, detail, text string) mcp.Tool {
	return mcp.Tool{
		Name: name, App: app.ID, Access: access,
		Handler: func(_ context.Context, call *mcp.Call, _ json.RawMessage) (*mcp.Result, error) {
			result := failed(detail, text, mcp.Line(appName(app), 60), call.Caller.AccessPlace())
			result.Refused = true
			return result, nil
		},
	}
}

// grantAccess is the access the caller has in app: change only when both the grant and YouEye ID's answer say so.
func grantAccess(caller *auth.Caller, app App) (string, bool) {
	if !appID.MatchString(app.ID) {
		return "", false
	}
	granted := caller.Apps[app.ID]
	if granted != auth.AppRead && granted != auth.AppChange {
		return "", false
	}
	if granted == auth.AppChange && app.Access == auth.AppChange {
		return auth.AppChange, true
	}
	return auth.AppRead, true
}

func appName(app App) string {
	if app.Name != "" {
		return app.Name
	}
	return app.ID
}

// header is the person's key for app as the request header the app reads.
type header struct{ name, value string }

// credential is the header with the person's key for app, or a failed result telling the agent why there is none.
func (s *Source) credential(ctx context.Context, caller *auth.Caller, app App) (header, *mcp.Result, error) {
	name := appName(app)
	var key string
	switch app.Auth.Provision {
	case "setup", "manual":
		var err error
		key, err = s.vault.Key(app.ID, caller.Subject, app.Auth.ID)
		switch {
		case errors.Is(err, ErrNoKey):
			return header{}, failed(name+" has no key", "This person has no %s key yet. Ask them to open Settings → Keys and access "+
				"on their YouEye box and press Make key (or Add key) for %s, then try again.", name, name), nil
		case errors.Is(err, ErrKeyRefused):
			return header{}, failed(name+" refused the key", "%s refused this person's key. Ask them to open Settings → Keys and "+
				"access on their YouEye box and press Make key (or Add key) for %s to set a new one, then try again.", name, name), nil
		case err != nil:
			return header{}, nil, err
		}
	case "identity":
		apps, err := s.catalog.Apps(ctx, caller, Query{App: app.ID, Token: true})
		if err != nil {
			return header{}, nil, err
		}
		for _, a := range apps {
			if a.ID == app.ID && a.Token != "" {
				key = a.Token
			}
		}
		if key == "" || strings.ContainsAny(key, "\r\n") {
			return header{}, failed("no sign-in for "+name, "YouEye could not sign this person in to %s right now. Try again "+
				"in a moment; if it keeps failing, ask them to check in Settings that they may use %s.", name, name), nil
		}
		return header{"Authorization", "Bearer " + key}, nil, nil
	default:
		return header{}, failed("unknown key kind", "%s takes its keys in a way this YouEye does not know yet (%q). "+
			"The box needs an update for this app's tools.", name, app.Auth.Provision), nil
	}
	h, ok := schemeHeader(app.Auth.Scheme, caller.Username, key)
	if !ok {
		return header{}, failed("unknown key scheme", "%s takes its keys in a way this YouEye does not know yet (%q). "+
			"The box needs an update for this app's tools.", name, app.Auth.Scheme), nil
	}
	return h, nil, nil
}

// schemeHeader puts key in the header an auth scheme names.
func schemeHeader(scheme, username, key string) (header, bool) {
	switch {
	case scheme == "bearer":
		return header{"Authorization", "Bearer " + key}, true
	case scheme == "token":
		return header{"Authorization", "Token " + key}, true
	case scheme == "basic":
		return header{"Authorization", "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+key))}, true
	case strings.HasPrefix(scheme, "header:"):
		name := strings.TrimPrefix(scheme, "header:")
		if !headerName.MatchString(name) {
			return header{}, false
		}
		return header{http.CanonicalHeaderKey(name), key}, true
	}
	return header{}, false
}

// fingerprint names a credential in a cache key without holding it.
func fingerprint(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:12])
}

// failed is a result the model reads, with its activity detail.
func failed(detail, format string, args ...any) *mcp.Result {
	r := mcp.Errorf(format, args...)
	r.Detail = detail
	return r
}

// refusedKey is the answer to a 401 or 403 from the app. An app signed in to with YouEye ID (provision identity) has
// no key of the person's in Settings → Keys and access, so its refusal says what the person can do instead.
func refusedKey(app App, status int) *mcp.Result {
	name := appName(app)
	if app.Auth.Provision == "identity" {
		return failed(name+" refused the YouEye sign-in", "%s refused this person's YouEye sign-in (%d): they may have no "+
			"access to %s now. Ask them to open %s from their YouEye dashboard once, then try again.", name, status, name, name)
	}
	return failed(name+" refused the key", "%s refused this person's key (%d). Ask them to open Settings → Keys and access "+
		"on their YouEye box and press Make a new one (or Replace) for %s, then try again.", name, status, name)
}

// redirected is the answer to a 3xx: the key is not sent on.
func redirected(name string, status int) *mcp.Result {
	return failed(name+" answered a redirect", "%s answered with a redirect (%d). YouEye does not follow it, so the "+
		"person's key stays with %s; this tool cannot be used as it is.", name, status, name)
}

// baseURL checks an app address: http or https, a host, no user, query or fragment. It ends without a slash.
func baseURL(raw string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil ||
		u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	return strings.TrimRight(raw, "/"), true
}

// read reads an answer up to maxAnswer; cut says there was more.
func read(body io.Reader) (data []byte, cut bool, err error) {
	data, err = io.ReadAll(io.LimitReader(body, maxAnswer+1))
	if len(data) > maxAnswer {
		return data[:maxAnswer], true, err
	}
	return data, false, err
}

// snippet is the start of an answer, on one line, at most n characters.
func snippet(data []byte, n int) string {
	text := strings.Join(strings.Fields(strings.ToValidUTF8(string(data), "?")), " ")
	if runes := []rune(text); len(runes) > n {
		return string(runes[:n]) + "…"
	}
	return text
}

// warn logs a problem with an app at most once a minute per app and kind.
func (s *Source) warn(app, what string, args ...any) {
	if s.log == nil {
		return
	}
	key := app + "\x00" + what
	s.logMu.Lock()
	last, seen := s.logged[key]
	now := s.now()
	if seen && now.Sub(last) < time.Minute {
		s.logMu.Unlock()
		return
	}
	s.logged[key] = now
	s.logMu.Unlock()
	s.log.Warn(what, append([]any{"app", app}, args...)...)
}
