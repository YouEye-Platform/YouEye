package drive

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Drive's own pages (https://drive.<domain>): the file manager people use in a browser, signed in with YouEye ID as
// a native app is (the Control Panel registers Drive's client and writes its secret beside the config). The pages
// themselves are static files (built with the Control Panel's image); everything they show comes from the JSON API
// here, and every answer is about the signed-in person's own Home and the shared folders they are in. Nothing here
// shows anyone else's Home: an admin signed in sees their own files, as everyone does.

// The cookies Drive's pages use. __Host-: only on Drive's own address, over HTTPS, for the whole site.
const (
	sessionCookie = "__Host-ye-drive-session"
	signInCookie  = "__Host-ye-drive-sign-in"
	// idTokenCookie keeps YouEye ID's ID token for the sign-out (its id_token_hint), sent only to the sign-out.
	idTokenCookie = "__Secure-ye-drive-id-token"
	idTokenPath   = "/auth/sign-out"
)

const (
	sessionFor = 12 * time.Hour
	signInFor  = 10 * time.Minute
)

// webSession is what Drive's session cookie carries (signed with Drive's own key; nothing secret in it).
type webSession struct {
	Person string `json:"p"`
	// Issued and Expires are Unix seconds.
	Issued  int64  `json:"i"`
	Expires int64  `json:"e"`
	CSRF    string `json:"c"`
	// SID is the YouEye ID session it was made from: it lasts only while that one does (identitySessionLive).
	SID string `json:"s,omitempty"`
}

// signInState is what the sign-in cookie carries between the redirect to YouEye ID and its answer.
type signInState struct {
	State    string `json:"s"`
	Verifier string `json:"v"`
	Next     string `json:"n"`
	Expires  int64  `json:"e"`
}

// webKeys is Drive's key for its cookies: made once, kept in the state folder (0600), so a restart keeps people
// signed in.
type webKeys struct {
	mu  sync.Mutex
	key []byte
}

func (d *Drive) cookieKey() ([]byte, error) {
	d.keys.mu.Lock()
	defer d.keys.mu.Unlock()
	if len(d.keys.key) == 32 {
		return d.keys.key, nil
	}
	file := filepath.Join(d.StateDir, "web-session-key")
	raw, err := os.ReadFile(file)
	if err == nil {
		if key, err := hex.DecodeString(strings.TrimSpace(string(raw))); err == nil && len(key) == 32 {
			d.keys.key = key
			return key, nil
		}
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := writeFileAtomic(file, []byte(hex.EncodeToString(key)+"\n"), 0o600); err != nil {
		return nil, err
	}
	d.keys.key = key
	return key, nil
}

func writeFileAtomic(file string, data []byte, mode os.FileMode) error {
	tmp := fmt.Sprintf("%s.tmp-%d", file, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Rename(tmp, file); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (d *Drive) seal(value any) (string, error) {
	key, err := d.cookieKey()
	if err != nil {
		return "", err
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	body := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(body))
	return body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

func (d *Drive) open(sealed string, into any) bool {
	key, err := d.cookieKey()
	if err != nil {
		return false
	}
	body, sig, ok := strings.Cut(sealed, ".")
	if !ok || len(sealed) > 4096 {
		return false
	}
	got, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(body))
	if !hmac.Equal(got, mac.Sum(nil)) {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(body)
	return err == nil && json.Unmarshal(raw, into) == nil
}

func randomToken(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// cookieSession is the request's Drive cookie as Drive made it, unexpired; whether it is still a session is
// webSignedIn's to say.
func (d *Drive) cookieSession(r *http.Request) (webSession, bool) {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil {
		return webSession{}, false
	}
	var s webSession
	if !d.open(cookie.Value, &s) || s.Person == "" || time.Now().Unix() >= s.Expires {
		return webSession{}, false
	}
	return s, true
}

// webSignedIn is the person of a request's session, with the state of it. sessionLive is a valid, unexpired session of
// someone who may use Drive now (in the config), whose YouEye ID session is still live. Signing out on the dashboard or
// in any app, a password reset and "sign out everywhere" end the YouEye ID session, and with it this one within a few
// seconds (sessionEnded, as is no session at all). sessionUnknown is one YouEye ID can't be asked about now: nothing is
// given, but the person need not sign in again.
func (d *Drive) webSignedIn(r *http.Request) (webSession, Person, sessionState) {
	s, ok := d.cookieSession(r)
	if !ok {
		return webSession{}, Person{}, sessionEnded
	}
	c := d.currentConfig()
	if c == nil || c.Web == nil {
		return webSession{}, Person{}, sessionEnded
	}
	p, ok := c.Person(s.Person)
	if !ok {
		return webSession{}, Person{}, sessionEnded
	}
	return s, p, d.identitySessionLive(r.Context(), c.Web, s)
}

// notSignedIn answers a call without a live session: 401 is for one that is over, and the pages go to the sign-in.
// While YouEye ID can't be asked, a sign-in would not answer either: 503, and the pages stay and try again.
func notSignedIn(w http.ResponseWriter, state sessionState) {
	if state == sessionUnknown {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "identity_down"})
		return
	}
	writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "sign_in"})
}

type sessionState int

const (
	// sessionUnknown: YouEye ID could not be asked (down, or an answer that is neither yes nor no).
	sessionUnknown sessionState = iota
	sessionLive
	sessionEnded
)

// sessionCheckFor is how long YouEye ID's answer about a session is kept: Drive's pages make many requests at once,
// and asking for each would load YouEye ID for nothing. A session ended elsewhere is over here within this time.
const sessionCheckFor = 5 * time.Second

// sessionChecks keeps YouEye ID's last yes or no for each session (person, YouEye ID session, issue time).
type sessionChecks struct {
	mu      sync.Mutex
	answers map[string]sessionCheck
}

type sessionCheck struct {
	state sessionState
	at    time.Time
}

// identitySessionLive asks YouEye ID whether the session's YouEye ID session is still live and the person may still
// use Drive (the session check native apps use, with Drive's client credentials). A yes or no is kept for
// sessionCheckFor; a check that can't be made is never taken for a yes, so with YouEye ID down a session goes on only
// until its last answer is that old, then Drive gives nothing until YouEye ID answers again (notSignedIn).
func (d *Drive) identitySessionLive(ctx context.Context, web *WebConfig, s webSession) sessionState {
	if s.SID == "" || s.Issued <= 0 {
		// A session from before Drive kept the YouEye ID session can't be checked: sign in again.
		return sessionEnded
	}
	key := s.Person + "\x00" + s.SID + "\x00" + strconv.FormatInt(s.Issued, 10)
	now := time.Now()
	d.checks.mu.Lock()
	if kept, ok := d.checks.answers[key]; ok && now.Sub(kept.at) < sessionCheckFor && now.Sub(kept.at) >= 0 {
		d.checks.mu.Unlock()
		return kept.state
	}
	d.checks.mu.Unlock()

	state := d.askSessionCheck(ctx, web, s)
	if state == sessionUnknown {
		return state
	}
	d.checks.mu.Lock()
	defer d.checks.mu.Unlock()
	if d.checks.answers == nil {
		d.checks.answers = map[string]sessionCheck{}
	}
	if len(d.checks.answers) > 1000 {
		for k, kept := range d.checks.answers {
			if now.Sub(kept.at) >= sessionCheckFor || now.Sub(kept.at) < 0 {
				delete(d.checks.answers, k)
			}
		}
	}
	d.checks.answers[key] = sessionCheck{state: state, at: now}
	return state
}

func (d *Drive) askSessionCheck(ctx context.Context, web *WebConfig, s webSession) sessionState {
	secret, err := d.clientSecret()
	if err != nil {
		d.log.Warn("Drive can't check a session with YouEye ID", "error", err)
		return sessionUnknown
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		strings.TrimSuffix(web.IdentityInternalURL, "/")+"/identity/session/check", nil)
	if err != nil {
		return sessionUnknown
	}
	req.Header.Set("X-YouEye-Client-Id", web.ClientID)
	req.Header.Set("X-YouEye-Client-Secret", secret)
	req.Header.Set("X-YouEye-Expected-Sub", s.Person)
	req.Header.Set("X-YouEye-Expected-Sid", s.SID)
	req.Header.Set("X-YouEye-Session-Issued-At", strconv.FormatInt(s.Issued, 10))
	res, err := identityClient.Do(req)
	if err != nil {
		if ctx.Err() == nil {
			d.log.Warn("Drive can't check a session with YouEye ID", "error", err)
		}
		return sessionUnknown
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
	res.Body.Close()
	switch res.StatusCode {
	case http.StatusNoContent:
		return sessionLive
	case http.StatusUnauthorized:
		return sessionEnded
	default:
		d.log.Warn("YouEye ID's session check answered oddly", "status", res.StatusCode)
		return sessionUnknown
	}
}

func (d *Drive) webConfig() *WebConfig {
	c := d.currentConfig()
	if c == nil {
		return nil
	}
	return c.Web
}

// webHandler is Drive's pages and their API.
func (d *Drive) webHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /auth/sign-in", d.handleSignIn)
	mux.HandleFunc("GET /auth/callback", d.handleCallback)
	mux.HandleFunc("POST /auth/sign-out", d.handleSignOut)
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /api/usage", d.handleUsage)
	mux.HandleFunc("OPTIONS /api/usage", d.handleUsage)
	api := http.NewServeMux()
	api.HandleFunc("GET /api/me", d.handleMe)
	api.HandleFunc("GET /api/header", d.handleHeader)
	api.HandleFunc("GET /api/files", d.handleList)
	api.HandleFunc("GET /api/search", d.handleSearch)
	api.HandleFunc("GET /api/recent", d.handleRecent)
	api.HandleFunc("GET /api/stars", d.handleStars)
	api.HandleFunc("POST /api/stars", d.handleStar)
	api.HandleFunc("GET /api/download", d.handleDownload)
	api.HandleFunc("GET /api/thumbnail", d.handleThumbnail)
	api.HandleFunc("POST /api/folders", d.handleMkdir)
	api.HandleFunc("POST /api/documents", d.handleDocument)
	api.HandleFunc("POST /api/rename", d.handleRename)
	api.HandleFunc("POST /api/move", d.handleMove)
	api.HandleFunc("POST /api/copy", d.handleCopy)
	api.HandleFunc("POST /api/delete", d.handleDelete)
	api.HandleFunc("GET /api/trash", d.handleTrashList)
	api.HandleFunc("POST /api/trash/restore", d.handleTrashRestore)
	api.HandleFunc("POST /api/trash/remove", d.handleTrashRemove)
	api.HandleFunc("GET /api/versions", d.handleVersions)
	api.HandleFunc("GET /api/versions/files", d.handleVersionFiles)
	api.HandleFunc("GET /api/versions/download", d.handleVersionDownload)
	api.HandleFunc("POST /api/versions/restore", d.handleVersionRestore)
	api.HandleFunc("POST /api/uploads", d.handleUploadStart)
	api.HandleFunc("GET /api/uploads/{id}", d.handleUploadStatus)
	api.HandleFunc("PUT /api/uploads/{id}", d.handleUploadChunk)
	api.HandleFunc("POST /api/uploads/{id}/finish", d.handleUploadFinish)
	api.HandleFunc("DELETE /api/uploads/{id}", d.handleUploadCancel)
	api.HandleFunc("GET /api/shares", d.handleShares)
	api.HandleFunc("POST /api/shares", d.handleShare)
	api.HandleFunc("DELETE /api/shares/{id}", d.handleUnshare)
	api.HandleFunc("GET /api/devices", d.handleMyDevices)
	api.HandleFunc("POST /api/devices", d.handleMyNewDevice)
	mux.Handle("/api/", d.requireSession(api))
	// A look picked, or the sidebar put in another order, changes no file: it leaves everyone's Recent as it is.
	mux.Handle("POST /api/header/forget", d.requireSession(http.HandlerFunc(d.handleHeaderForget)))
	mux.Handle("PUT /api/sidebar", d.requireSession(http.HandlerFunc(d.handleSidebar)))
	// Opening a file in an app changes none either; what the app saves drops Recent's answers itself (saveOpened).
	opens := http.NewServeMux()
	opens.HandleFunc("GET /api/open", d.handleOpeners)
	opens.HandleFunc("POST /api/open", d.handleOpen)
	opens.HandleFunc("PUT /api/open/default", d.handleOpenDefault)
	opens.HandleFunc("POST /api/open/{id}/alive", d.handleOpenAlive)
	opens.HandleFunc("POST /api/open/{id}/end", d.handleOpenEnd)
	mux.Handle("/api/open", d.requireSession(opens))
	mux.Handle("/api/open/", d.requireSession(opens))
	mux.HandleFunc("/open/{token}/file", d.handleOpenLink)
	mux.HandleFunc("/", d.handlePage)
	return securityHeaders(mux)
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

type ctxKey int

const personKey ctxKey = 1

type requestPerson struct {
	session webSession
	person  Person
}

// requireSession lets only a signed-in person through; a change (anything but GET or HEAD) also needs the session's
// CSRF token in X-Drive-CSRF and, when the browser says, a request from Drive's own pages.
func (d *Drive) requireSession(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s, p, state := d.webSignedIn(r)
		if state != sessionLive || d.webConfig() == nil {
			notSignedIn(w, state)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			presented := r.Header.Get("X-Drive-CSRF")
			if presented == "" || subtle.ConstantTimeCompare([]byte(presented), []byte(s.CSRF)) != 1 || !sameOrigin(r, d.webConfig().Origin) {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "csrf"})
				return
			}
		}
		next.ServeHTTP(w, r.WithContext(withPerson(r.Context(), requestPerson{session: s, person: p})))
	})
}

// sameOrigin is false only when the browser says the request came from another site.
func sameOrigin(r *http.Request, origin string) bool {
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
		return false
	}
	if o := r.Header.Get("Origin"); o != "" && strings.TrimSuffix(o, "/") != strings.TrimSuffix(origin, "/") {
		return false
	}
	return true
}

// localNext is a path on Drive's own site to go to after signing in ("/" when it is anything else).
func localNext(next string) string {
	if next == "" || !strings.HasPrefix(next, "/") || strings.HasPrefix(next, "//") || strings.HasPrefix(next, "/\\") ||
		strings.ContainsAny(next, "\r\n\\") || len(next) > 2048 {
		return "/"
	}
	u, err := url.Parse(next)
	if err != nil || u.Scheme != "" || u.Host != "" || strings.HasPrefix(u.Path, "/auth/") || strings.HasPrefix(u.Path, "/api/") {
		return "/"
	}
	return next
}

func pkceChallenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func setCookie(w http.ResponseWriter, name, value string, maxAge time.Duration) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", Secure: true, HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: int(maxAge.Seconds())})
}

func clearCookie(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: "", Path: "/", Secure: true, HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: -1})
}

// handleSignIn sends the browser to YouEye ID (authorization code with PKCE).
func (d *Drive) handleSignIn(w http.ResponseWriter, r *http.Request) {
	web := d.webConfig()
	if web == nil {
		d.notReady(w)
		return
	}
	st := signInState{State: randomToken(24), Verifier: randomToken(48), Next: localNext(r.URL.Query().Get("next")),
		Expires: time.Now().Add(signInFor).Unix()}
	sealed, err := d.seal(st)
	if err != nil {
		http.Error(w, "Drive can't sign you in right now.", http.StatusInternalServerError)
		return
	}
	setCookie(w, signInCookie, sealed, signInFor)
	q := url.Values{
		"response_type":         {"code"},
		"client_id":             {web.ClientID},
		"redirect_uri":          {strings.TrimSuffix(web.Origin, "/") + "/auth/callback"},
		"scope":                 {"openid profile email groups"},
		"state":                 {st.State},
		"code_challenge":        {pkceChallenge(st.Verifier)},
		"code_challenge_method": {"S256"},
	}
	http.Redirect(w, r, strings.TrimSuffix(web.IdentityURL, "/")+"/application/o/authorize/?"+q.Encode(), http.StatusFound)
}

// identityClient reaches YouEye ID on the box's own network; it never follows a redirect.
var identityClient = &http.Client{
	Timeout:       15 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

type identityUser struct {
	Sub      string `json:"sub"`
	SID      string `json:"sid"`
	Username string `json:"preferred_username"`
	// IDToken is the token answer's ID token (not from userinfo): the sign-out's id_token_hint.
	IDToken string `json:"-"`
}

func (d *Drive) clientSecret() (string, error) {
	raw, err := os.ReadFile(filepath.Join(d.StateDir, "identity-client-secret"))
	if err != nil {
		return "", err
	}
	secret := strings.TrimSpace(string(raw))
	if len(secret) < 32 {
		return "", errors.New("the client secret is too short")
	}
	return secret, nil
}

// exchange turns YouEye ID's code into the person it signed in (the token endpoint, then userinfo, both on the box's
// own network with Drive's client secret).
func (d *Drive) exchange(r *http.Request, web *WebConfig, code, verifier string) (identityUser, error) {
	secret, err := d.clientSecret()
	if err != nil {
		return identityUser{}, err
	}
	base := strings.TrimSuffix(web.IdentityInternalURL, "/")
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {strings.TrimSuffix(web.Origin, "/") + "/auth/callback"},
		"client_id":     {web.ClientID},
		"client_secret": {secret},
		"code_verifier": {verifier},
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, base+"/application/o/token", strings.NewReader(form.Encode()))
	if err != nil {
		return identityUser{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	res, err := identityClient.Do(req)
	if err != nil {
		return identityUser{}, err
	}
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return identityUser{}, fmt.Errorf("YouEye ID answered %d to the code", res.StatusCode)
	}
	var token struct {
		AccessToken string `json:"access_token"`
		IDToken     string `json:"id_token"`
	}
	if err := json.Unmarshal(raw, &token); err != nil || token.AccessToken == "" {
		return identityUser{}, errors.New("YouEye ID gave no access token")
	}
	req, err = http.NewRequestWithContext(r.Context(), http.MethodGet, base+"/application/o/userinfo", nil)
	if err != nil {
		return identityUser{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token.AccessToken)
	req.Header.Set("Accept", "application/json")
	res, err = identityClient.Do(req)
	if err != nil {
		return identityUser{}, err
	}
	raw, _ = io.ReadAll(io.LimitReader(res.Body, 1<<20))
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return identityUser{}, fmt.Errorf("YouEye ID answered %d for the person", res.StatusCode)
	}
	var user identityUser
	if err := json.Unmarshal(raw, &user); err != nil || user.Sub == "" {
		return identityUser{}, errors.New("YouEye ID did not say who signed in")
	}
	user.IDToken = token.IDToken
	return user, nil
}

// handleCallback is YouEye ID's answer: the code is exchanged, and someone who may use Drive gets a session.
func (d *Drive) handleCallback(w http.ResponseWriter, r *http.Request) {
	web := d.webConfig()
	if web == nil {
		d.notReady(w)
		return
	}
	var st signInState
	cookie, err := r.Cookie(signInCookie)
	q := r.URL.Query()
	if err != nil || !d.open(cookie.Value, &st) || time.Now().Unix() >= st.Expires ||
		subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(st.State)) != 1 {
		// A stale or foreign answer: start again (a bookmark of the callback, or a second tab).
		http.Redirect(w, r, "/auth/sign-in", http.StatusFound)
		return
	}
	clearCookie(w, signInCookie)
	if q.Get("error") != "" || q.Get("code") == "" {
		d.page(w, http.StatusForbidden, pageNoAccess, web)
		return
	}
	user, err := d.exchange(r, web, q.Get("code"), st.Verifier)
	if err != nil {
		d.log.Warn("a sign-in to Drive's pages failed", "error", err)
		d.page(w, http.StatusBadGateway, pageSignInFailed, web)
		return
	}
	if _, ok := d.currentConfig().Person(user.Sub); !ok {
		d.page(w, http.StatusForbidden, pageNotReady, web)
		return
	}
	if user.SID == "" {
		// Without its YouEye ID session Drive could not tell when the person signs out elsewhere.
		d.log.Warn("a sign-in to Drive's pages failed", "error", "YouEye ID gave no session")
		d.page(w, http.StatusBadGateway, pageSignInFailed, web)
		return
	}
	now := time.Now()
	sealed, err := d.seal(webSession{Person: user.Sub, Issued: now.Unix(), Expires: now.Add(sessionFor).Unix(),
		CSRF: randomToken(24), SID: user.SID})
	if err != nil {
		http.Error(w, "Drive can't sign you in right now.", http.StatusInternalServerError)
		return
	}
	setCookie(w, sessionCookie, sealed, sessionFor)
	if idTokenSID(user.IDToken) == user.SID && len(user.IDToken) < 3500 {
		http.SetCookie(w, &http.Cookie{Name: idTokenCookie, Value: user.IDToken, Path: idTokenPath, Secure: true,
			HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: int(sessionFor.Seconds())})
	} else {
		http.SetCookie(w, &http.Cookie{Name: idTokenCookie, Value: "", Path: idTokenPath, Secure: true,
			HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1})
	}
	http.Redirect(w, r, st.Next, http.StatusFound)
}

// idTokenSID is the sid claim of an ID token ("" when it has none). Only read, never trusted: YouEye ID checks the
// token itself when it comes back as id_token_hint.
func idTokenSID(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return ""
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var claims struct {
		SID string `json:"sid"`
	}
	if json.Unmarshal(raw, &claims) != nil {
		return ""
	}
	return claims.SID
}

// handleSignOut ends Drive's session and answers where the browser goes to sign out of YouEye ID too: YouEye ID's
// end-session with the kept ID token as id_token_hint while that session is live (it signs out without asking), the
// dashboard when it has already ended (nothing left to end there).
func (d *Drive) handleSignOut(w http.ResponseWriter, r *http.Request) {
	web := d.webConfig()
	s, ok := d.cookieSession(r)
	if ok && web != nil && (subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Drive-CSRF")), []byte(s.CSRF)) != 1 || !sameOrigin(r, web.Origin)) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "csrf"})
		return
	}
	clearCookie(w, sessionCookie)
	http.SetCookie(w, &http.Cookie{Name: idTokenCookie, Value: "", Path: idTokenPath, Secure: true, HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: -1})
	redirect := "/"
	if web != nil {
		state := sessionUnknown
		if ok {
			state = d.identitySessionLive(r.Context(), web, s)
		}
		if state == sessionEnded {
			writeJSON(w, http.StatusOK, map[string]string{"redirect": web.Dashboard})
			return
		}
		q := url.Values{"post_logout_redirect_uri": {web.Dashboard}}
		if hint, err := r.Cookie(idTokenCookie); err == nil && state == sessionLive && idTokenSID(hint.Value) == s.SID {
			q.Set("id_token_hint", hint.Value)
		}
		redirect = strings.TrimSuffix(web.IdentityURL, "/") + "/application/o/" + url.PathEscape(web.ClientID) +
			"/end-session/?" + q.Encode()
	}
	writeJSON(w, http.StatusOK, map[string]string{"redirect": redirect})
}

// handleUsage answers the dashboard's Drive tile (another page of the box, so CORS for the dashboard only): how much
// of their Home the signed-in person uses. 401 without a Drive session (the tile then only opens Drive).
func (d *Drive) handleUsage(w http.ResponseWriter, r *http.Request) {
	web := d.webConfig()
	if web != nil {
		dashboard, _ := url.Parse(web.Dashboard)
		if origin := r.Header.Get("Origin"); dashboard != nil && origin == dashboard.Scheme+"://"+dashboard.Host {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Vary", "Origin")
		}
	}
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "GET")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	_, p, state := d.webSignedIn(r)
	if state != sessionLive || web == nil {
		notSignedIn(w, state)
		return
	}
	writeJSON(w, http.StatusOK, homeUsage(p))
}

// Usage is a Home's space: used and the limit (its volume's size), in bytes; nulls when it is not mounted.
type Usage struct {
	UsedBytes  *int64 `json:"used_bytes"`
	LimitBytes *int64 `json:"limit_bytes"`
	FreeBytes  *int64 `json:"free_bytes"`
}

func homeUsage(p Person) Usage {
	if !p.Home || !p.available() || !mountPoints()(HomePath(p.ID)) {
		return Usage{}
	}
	used, size, free, ok := statSpace(HomePath(p.ID))
	if !ok {
		return Usage{}
	}
	return Usage{UsedBytes: &used, LimitBytes: &size, FreeBytes: &free}
}

// Pages Drive answers itself (before its own pages can load): kept plain, in the person's browser language is not
// known yet, so in English with the way back to the dashboard.
const (
	pageNoAccess     = "You can't use Drive on this box. Ask an admin of the box."
	pageNotReady     = "Drive is being set up for you. Try again in a few minutes."
	pageSignInFailed = "Drive couldn't sign you in. Try again in a moment."
	pageOff          = "Drive's pages are not set up on this box yet."
)

func (d *Drive) notReady(w http.ResponseWriter) {
	d.page(w, http.StatusServiceUnavailable, pageOff, nil)
}

func (d *Drive) page(w http.ResponseWriter, status int, message string, web *WebConfig) {
	back := ""
	if web != nil {
		// The way back names the box as its people know it (its name on the dashboard), never the product.
		home := "Home"
		if web.SiteName != "" {
			home = web.SiteName
		}
		back = fmt.Sprintf(`<p><a href="/auth/sign-in">Try again</a></p><p><a href="%s">Back to %s</a></p>`, htmlEscape(web.Dashboard),
			htmlEscape(home))
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
	w.WriteHeader(status)
	fmt.Fprintf(w, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Drive</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1d1d1f;background:#fafafa}a{color:#3b5bdb}@media(prefers-color-scheme:dark){body{color:#eee;background:#161616}a{color:#91a7ff}}</style></head>
<body><h1>Drive</h1><p>%s</p>%s</body></html>`, htmlEscape(message), back)
}

func htmlEscape(s string) string {
	var b bytes.Buffer
	for _, r := range s {
		switch r {
		case '<':
			b.WriteString("&lt;")
		case '>':
			b.WriteString("&gt;")
		case '&':
			b.WriteString("&amp;")
		case '"':
			b.WriteString("&#34;")
		case '\'':
			b.WriteString("&#39;")
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}
