package drive

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Every call to an app ends within appCallLimit; a download's answer must start within it and ends when nothing
// arrives for appIdle. No redirect is followed: an app's answer elsewhere is an error.
var (
	appCallLimit = 30 * time.Second
	appIdle      = 60 * time.Second
	// appStoreLimit is how long an app may take to answer once it has a whole file: it still puts a big one in place.
	appStoreLimit = 5 * time.Minute
)

// maxAppJSON is the largest JSON answer Drive reads from an app (one page of a list).
const maxAppJSON = 32 << 20

var (
	headerName = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
	shaPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

var (
	errAppRedirect = errors.New("the app answered with another address")
	errAppReadOnly = &apiError{http.StatusForbidden, "read_only"}
)

// appClient is how Drive calls apps: straight to the address the door gave, nothing in between.
func newAppClient() *http.Client {
	return &http.Client{
		Transport: &http.Transport{Proxy: nil, DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
			MaxIdleConnsPerHost: 4, IdleConnTimeout: time.Minute, DisableCompression: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// appCall is one call to an app, made by build with the person's key (again, after a refused key was made anew).
type appCall struct {
	method string
	// path is the path and query on the app ("/api/x?a=b").
	path    string
	header  http.Header
	body    func() (io.Reader, error)
	length  int64
	stream  bool // a download: no overall limit, an idle one instead
	upload  bool // a file sent to the app: appStoreLimit for its answer
	dav     bool // a file put over WebDAV (newItemError)
	refusal bool // 401 and 403 mean the key was refused (not on a change the app may forbid for other reasons)
	// optional is a lookup the answer can do without (a document list's tag names): its 401 and 403 are its own
	// answer, never told to the door, so a role that may not read it keeps its key.
	optional bool
}

// call sends c to the app with the person's key. A 401 (or a 403 where refusal is set) is told to the door once: it
// checks the key and makes a new one or marks it refused; with a new key the call is made once more.
func (s *appsService) call(ctx context.Context, door string, p Person, app AppFolders, c appCall) (*http.Response, *appKey, error) {
	key, err := s.door.key(ctx, door, app.ID, p.ID, true)
	if err != nil {
		return nil, nil, err
	}
	for try := 0; ; try++ {
		resp, err := s.send(ctx, key, c)
		if err != nil {
			return nil, key, err
		}
		refused := !c.optional &&
			(resp.StatusCode == http.StatusUnauthorized || (c.refusal && resp.StatusCode == http.StatusForbidden))
		if !refused || try > 0 {
			if refused {
				drain(resp)
				if resp.StatusCode == http.StatusUnauthorized {
					return nil, key, stateErr("refused")
				}
				return nil, key, errForbidden
			}
			return resp, key, nil
		}
		drain(resp)
		s.door.refused(ctx, door, app.ID, p.ID, key.sha)
		next, err := s.door.key(ctx, door, app.ID, p.ID, true)
		if err != nil {
			s.forgetApp(p.ID, app.ID)
			return nil, nil, err
		}
		if next.sha == key.sha {
			// The key works by the app's own check: this answer is about this file, not the key.
			if resp.StatusCode == http.StatusUnauthorized {
				return nil, key, stateErr("refused")
			}
			return nil, key, errForbidden
		}
		s.forgetApp(p.ID, app.ID) // (another key may see other files)
		key = next
	}
}

func drain(resp *http.Response) {
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	resp.Body.Close()
}

// send makes one call. The context ends it at appCallLimit; a stream's limit moves on with each read (idleBody).
func (s *appsService) send(parent context.Context, key *appKey, c appCall) (*http.Response, error) {
	ctx, cancel := context.WithCancel(parent)
	limit := time.AfterFunc(appCallLimit, cancel)
	// The path is written encoded already (each item id and name escaped); it stays on the app's own address.
	u, err := url.Parse(key.base.String() + c.path)
	if err != nil || u.Host != key.base.Host || u.Scheme != key.base.Scheme {
		limit.Stop()
		cancel()
		return nil, errBadRequest
	}
	answer := appCallLimit
	if c.upload {
		answer = appStoreLimit
	}
	var body io.Reader
	if c.body != nil {
		if body, err = c.body(); err != nil {
			limit.Stop()
			cancel()
			return nil, err
		}
		// A body may take longer than the call's limit to send (a big upload): while it moves the call goes on, and it
		// ends when nothing is sent for appIdle; once it is all sent the app has its limit to answer.
		body = &sendingBody{r: body, timer: limit, answer: answer}
	}
	req, err := http.NewRequestWithContext(ctx, c.method, u.String(), body)
	if err != nil {
		limit.Stop()
		cancel()
		return nil, err
	}
	if c.body != nil {
		// A fresh body for a retry on a kept connection that closed before anything was sent (Go's transport only
		// retries a request that can give its body again).
		req.GetBody = func() (io.ReadCloser, error) {
			again, err := c.body()
			if err != nil {
				return nil, err
			}
			return io.NopCloser(&sendingBody{r: again, timer: limit, answer: answer}), nil
		}
	}
	if c.length > 0 || (c.body != nil && c.length == 0) {
		req.ContentLength = c.length
	}
	for k, v := range c.header {
		req.Header[k] = v
	}
	req.Header.Set(key.header[0], key.header[1])
	req.Header.Set("User-Agent", "YouEye-Drive")
	resp, err := s.client.Do(req)
	if err != nil {
		limit.Stop()
		cancel()
		if parent.Err() == nil && ctx.Err() != nil {
			return nil, stateErr("unreachable")
		}
		var ne net.Error
		if errors.As(err, &ne) || errors.Is(err, io.ErrUnexpectedEOF) || strings.Contains(err.Error(), "connection refused") {
			return nil, stateErr("unreachable")
		}
		return nil, err
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 && resp.StatusCode != http.StatusNotModified {
		drain(resp)
		limit.Stop()
		cancel()
		return nil, errAppRedirect
	}
	if c.stream {
		limit.Reset(appIdle)
	}
	resp.Body = &idleBody{ReadCloser: resp.Body, timer: limit, cancel: cancel, stream: c.stream}
	return resp, nil
}

// sendingBody is a request body that moves the call's limit on as it is read: appIdle while it is sent, the call's
// limit again once it is all sent.
type sendingBody struct {
	r      io.Reader
	timer  *time.Timer
	answer time.Duration
}

func (b *sendingBody) Read(p []byte) (int, error) {
	n, err := b.r.Read(p)
	if err == io.EOF {
		b.timer.Reset(b.answer)
	} else if n > 0 {
		b.timer.Reset(appIdle)
	}
	return n, err
}

// idleBody ends the call when nothing arrives for appIdle (a stream), or at the call's limit (anything else).
type idleBody struct {
	io.ReadCloser
	timer  *time.Timer
	cancel context.CancelFunc
	stream bool
	once   sync.Once
}

func (b *idleBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if b.stream && n > 0 {
		b.timer.Reset(appIdle)
	}
	return n, err
}

func (b *idleBody) Close() error {
	err := b.ReadCloser.Close()
	b.once.Do(func() { b.timer.Stop(); b.cancel() })
	return err
}

// upload sends a file to an app. An error that leaves it open whether the app has the file (all of it was sent, and
// no answer came or the app failed on it) is an unsureError.
func (s *appsService) upload(ctx context.Context, v *appView, app AppFolders, c appCall) error {
	var whole atomic.Bool
	body := c.body
	c.body = func() (io.Reader, error) {
		whole.Store(false) // sent anew: what an earlier try sent was refused, or never left
		r, err := body()
		if err != nil {
			return nil, err
		}
		return &wholeBody{r: r, left: c.length, whole: &whole}, nil
	}
	resp, key, err := s.call(ctx, v.door, v.person, app, c)
	unsure := err != nil && key != nil // (no key: the door's error, not the app's)
	if err == nil {
		defer drain(resp)
		if err = statusError(resp); c.dav {
			err = newItemError(resp)
		}
		unsure = resp.StatusCode >= 500 && resp.StatusCode != http.StatusServiceUnavailable && resp.StatusCode != http.StatusInsufficientStorage
	} else if errors.Is(err, errForbidden) || describe(err) == "refused" {
		unsure = false // the app's own answer
	}
	if err != nil && unsure && whole.Load() {
		return &unsureError{err}
	}
	return err
}

// wholeBody notes when all of a body was handed over.
type wholeBody struct {
	r     io.Reader
	left  int64
	whole *atomic.Bool
}

func (b *wholeBody) Read(p []byte) (int, error) {
	n, err := b.r.Read(p)
	if b.left -= int64(n); b.left <= 0 {
		b.whole.Store(true)
	}
	return n, err
}

// statusError is what an app's answer means for Drive.
func statusError(resp *http.Response) error {
	switch code := resp.StatusCode; {
	case code >= 200 && code < 300:
		return nil
	case code == http.StatusNotFound || code == http.StatusGone:
		return errNotFound
	case code == http.StatusConflict || code == http.StatusPreconditionFailed:
		return errExists
	case code == http.StatusForbidden || code == http.StatusLocked || code == http.StatusMethodNotAllowed:
		return errForbidden
	case code == http.StatusInsufficientStorage || code == http.StatusRequestEntityTooLarge:
		return errFull
	case code == http.StatusUnsupportedMediaType || code == http.StatusBadRequest || code == http.StatusUnprocessableEntity:
		return errAppRefusedFile
	case code == http.StatusServiceUnavailable || code == http.StatusTooManyRequests:
		return stateErr("busy")
	}
	return &apiError{http.StatusBadGateway, "app_failed"}
}

var errAppRefusedFile = &apiError{http.StatusUnprocessableEntity, "app_refused_file"}

// readJSON reads an app's JSON answer (numbers kept as they are written).
func readJSON(resp *http.Response) (any, error) {
	defer resp.Body.Close()
	if err := statusError(resp); err != nil {
		drain(resp)
		return nil, err
	}
	dec := json.NewDecoder(io.LimitReader(resp.Body, maxAppJSON))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, &apiError{http.StatusBadGateway, "app_failed"}
	}
	return v, nil
}

// pick is a field of an app's answer: "$" for the answer itself, or a dotted path ("assets.items", "results.0.id").
func pick(v any, field string) (any, bool) {
	if field == "" {
		return nil, false
	}
	if field == "$" {
		return v, true
	}
	for _, part := range strings.Split(field, ".") {
		switch t := v.(type) {
		case map[string]any:
			next, ok := t[part]
			if !ok {
				return nil, false
			}
			v = next
		case []any:
			i, err := strconv.Atoi(part)
			if err != nil || i < 0 || i >= len(t) {
				return nil, false
			}
			v = t[i]
		default:
			return nil, false
		}
	}
	return v, true
}

// text is a field as text: a string, a number as written, or true/false.
func text(v any) (string, bool) {
	switch t := v.(type) {
	case string:
		return t, true
	case json.Number:
		return t.String(), true
	case bool:
		return strconv.FormatBool(t), true
	}
	return "", false
}

func pickText(v any, field string) string {
	if x, ok := pick(v, field); ok {
		s, _ := text(x)
		return s
	}
	return ""
}

func pickInt(v any, field string) (int64, bool) {
	x, ok := pick(v, field)
	if !ok {
		return 0, false
	}
	switch t := x.(type) {
	case json.Number:
		if n, err := t.Int64(); err == nil {
			return n, n >= 0
		}
		if f, err := t.Float64(); err == nil && f >= 0 {
			return int64(f), true
		}
	case string:
		if n, err := strconv.ParseInt(t, 10, 64); err == nil {
			return n, n >= 0
		}
	}
	return 0, false
}

var timeLayouts = []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", "2006-01-02 15:04:05.999999999Z07:00",
	"2006-01-02 15:04:05", "2006-01-02", time.RFC1123, time.RFC1123Z}

// pickTime is a field as a time: RFC 3339 and the usual variants, or seconds (milliseconds) since 1970.
func pickTime(v any, field string) time.Time {
	x, ok := pick(v, field)
	if !ok {
		return time.Time{}
	}
	switch t := x.(type) {
	case string:
		return parseTime(t)
	case json.Number:
		if n, err := t.Int64(); err == nil && n > 0 {
			if n > 1e12 {
				return time.UnixMilli(n).UTC()
			}
			return time.Unix(n, 0).UTC()
		}
	}
	return time.Time{}
}

func parseTime(s string) time.Time {
	for _, layout := range timeLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC()
		}
	}
	return time.Time{}
}

// validItemID is an item's id Drive puts in a path: no "/", "\", "..", control characters, at most 200 bytes.
func validItemID(id string) bool {
	if id == "" || len(id) > 200 || id == "." || strings.Contains(id, "..") || strings.ContainsAny(id, "/\\?#%") {
		return false
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// fillPath puts an item's id (and a folder's path, {dir}) into a declared path, encoded.
func fillPath(p, id, dir string) string {
	p = strings.ReplaceAll(p, "{id}", url.PathEscape(id))
	return strings.ReplaceAll(p, "{dir}", url.QueryEscape(dir))
}

// fillQuery is a declared query with {id} in its values, encoded as a query.
func fillQuery(q map[string]string, id string, extra url.Values) string {
	v := url.Values{}
	for k, val := range q {
		v.Set(k, strings.ReplaceAll(val, "{id}", id))
	}
	for k, vals := range extra {
		v[k] = vals
	}
	return v.Encode()
}

// fillBody is a declared JSON body with {id} in its strings.
func fillBody(body map[string]any, id string) map[string]any {
	var walk func(any) any
	walk = func(v any) any {
		switch t := v.(type) {
		case string:
			return strings.ReplaceAll(t, "{id}", id)
		case []any:
			out := make([]any, len(t))
			for i, x := range t {
				out[i] = walk(x)
			}
			return out
		case map[string]any:
			out := make(map[string]any, len(t))
			for k, x := range t {
				out[k] = walk(x)
			}
			return out
		}
		return v
	}
	out := make(map[string]any, len(body))
	for k, v := range body {
		out[k] = walk(v)
	}
	return out
}

func withQuery(p, query string) string {
	if query == "" {
		return p
	}
	return p + "?" + query
}

func jsonBody(v any) (func() (io.Reader, error), int64, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, 0, err
	}
	return func() (io.Reader, error) { return strings.NewReader(string(raw)), nil }, int64(len(raw)), nil
}

func describe(err error) string {
	var st *appState
	if errors.As(err, &st) {
		return st.Reason
	}
	return fmt.Sprint(err)
}
