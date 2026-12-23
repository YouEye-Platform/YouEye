package controlapi

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	DefaultCPURL = "http://localhost:3000"
	CLITokenPath = "/var/lib/youeye/config/cli-token"
)

// ErrSSETerminalFailure reports that a Control Panel stream completed with a
// terminal error event. The event handler has already rendered the bounded,
// operator-facing diagnostics; this error deliberately carries no response
// payload so callers can return a truthful non-zero status without repeating
// potentially sensitive details.
var ErrSSETerminalFailure = errors.New("control panel operation failed")

// StreamLostError reports that the Control Panel accepted a streamed request and began answering, but the stream broke
// off (a dropped connection, an unexpected EOF) before it ended. The operation itself may still be running: the
// caller can follow it through the operation's status instead of reporting it as failed.
type StreamLostError struct{ Err error }

func (e *StreamLostError) Error() string {
	return "lost the Control Panel's progress stream: " + e.Err.Error()
}
func (e *StreamLostError) Unwrap() error { return e.Err }

// SSEEvent represents a server-sent event from the Control Panel.
type SSEEvent struct {
	Step       int    `json:"step,omitempty"`
	TotalSteps int    `json:"totalSteps,omitempty"`
	Status     string `json:"status,omitempty"`
	Stage      string `json:"stage,omitempty"`
	Message    string `json:"message,omitempty"`
	Detail     string `json:"detail,omitempty"`
	Progress   int    `json:"progress,omitempty"`
	AppID      string `json:"appId,omitempty"`
	Version    string `json:"version,omitempty"`
	// OperationID is the update operation the event belongs to (Market app updates, once it exists).
	OperationID string `json:"operationId,omitempty"`
	// UpdateStage is the stage a Market app update is in (download, stopping, restore-point, new-image, starting,
	// health-check, done); Message is then that stage's fixed text. Shown marks the updater's own fixed words (a
	// download's percent, a database move's steps), which are printed as they are.
	UpdateStage string `json:"updateStage,omitempty"`
	Shown       bool   `json:"shown,omitempty"`
	// JobID is the app queue's job the stream follows (an install's "queued" events).
	JobID string `json:"jobId,omitempty"`
}

// RequestTimeout bounds an ordinary Control Panel request, which the Control Panel answers at once.
// LongRequestTimeout bounds a request the Control Panel answers only when its work is done (Post with long set:
// orphan cleanup, uninstall, start and stop, update recovery). Both are variables so tests can shorten them.
var (
	RequestTimeout     = 2 * time.Minute
	LongRequestTimeout = 30 * time.Minute
)

// Client talks to the Control Panel HTTP API using a CLI token.
type Client struct {
	baseURL    string
	token      string
	httpClient *http.Client
	// longClient shares httpClient's transport, with LongRequestTimeout; pingClient, with a short bound.
	longClient *http.Client
	pingClient *http.Client

	// restartWait: how a request that finds the Control Panel restarting waits for it (nil: it does not).
	restartWait *RestartWait
	mu          sync.Mutex
	said        bool
}

// RestartWait is how the client waits for a Control Panel that does not answer because it is restarting or starting
// (Spine restarts it once app work has ended, for a new address or new YouEye ID clients; after a boot it starts some
// seconds after Spine). A request that gets no answer, or 502/503 from in front of it, waits up to Limit for it to
// answer again and is sent again; Say is called once per client, the first time it waits.
type RestartWait struct {
	Limit time.Duration
	Poll  time.Duration
	// Coming reports that the Control Panel is restarting or starting (a restart waits or runs, its container is
	// starting, the box has just started). When it says no, a Control Panel that does not answer fails as before.
	Coming func() bool
	// Owed reports that a restart is asked for and not made yet (Spine holds it until app work has ended): a request
	// that is not sent twice waits for it first (AwaitOwedRestart), so the restart does not cut it off. nil: never.
	Owed  func() bool
	Say   func()
	Sleep func(time.Duration)
}

// RestartWaitLine is what the CLI prints once when it waits for the Control Panel.
const RestartWaitLine = "The Control Panel is restarting; waiting up to 3 minutes..."

// SetRestartWait makes the client wait for a restarting Control Panel (nil: never).
func (c *Client) SetRestartWait(w *RestartWait) { c.restartWait = w }

// restartRetries bounds how often one request is sent again after a wait.
const restartRetries = 2

func (w *RestartWait) pause() {
	poll := w.Poll
	if poll <= 0 {
		poll = 2 * time.Second
	}
	if w.Sleep != nil {
		w.Sleep(poll)
		return
	}
	time.Sleep(poll)
}

// AwaitOwedRestart waits, before a request that is not sent twice (an address change), for a Control Panel restart
// that is asked for and not made yet: up to Limit for it to be made, then for the Control Panel to answer again. It
// reports whether no restart is owed any more; when one still is at the limit, the caller sends all the same (the
// Control Panel refuses a change while its restart is owed, before anything moves).
func (c *Client) AwaitOwedRestart() bool {
	w := c.restartWait
	if w == nil || w.Owed == nil || !w.Owed() {
		return true
	}
	c.sayWaiting()
	limit := w.Limit
	if limit <= 0 {
		limit = 3 * time.Minute
	}
	deadline := time.Now().Add(limit)
	for w.Owed() {
		if !time.Now().Before(deadline) {
			return false
		}
		w.pause()
	}
	if !c.ping() {
		c.awaitRestart(true)
	}
	return true
}

// sayWaiting calls Say the first time this client waits.
func (c *Client) sayWaiting() {
	c.mu.Lock()
	say := !c.said
	c.said = true
	c.mu.Unlock()
	if say && c.restartWait != nil && c.restartWait.Say != nil {
		c.restartWait.Say()
	}
}

// AwaitRestart waits for a Control Panel that does not answer while it restarts or starts, and reports whether it
// answers now. Without a RestartWait, or when nothing says it is coming, it does not wait.
func (c *Client) AwaitRestart() bool { return c.awaitRestart(true) }

// awaitRestart: upIsRetry says whether a Control Panel that answers at the first look is worth the request again (a
// dropped connection: yes; its own 503: no, that was its answer).
func (c *Client) awaitRestart(upIsRetry bool) bool {
	w := c.restartWait
	if w == nil {
		return false
	}
	if c.ping() {
		return upIsRetry
	}
	coming := w.Coming == nil || w.Coming()
	if !coming {
		// The moment between a restart's stop and its start: look once more.
		w.pause()
		if c.ping() {
			return upIsRetry
		}
		if !w.Coming() {
			return false
		}
	}
	c.sayWaiting()
	limit := w.Limit
	if limit <= 0 {
		limit = 3 * time.Minute
	}
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		w.pause()
		if c.ping() {
			return true
		}
	}
	return false
}

// restartGap reports whether a request's failure looks like a Control Panel that is not there (a refused or dropped
// connection before any answer), as opposed to a timeout or an answer of its own.
func restartGap(err error) bool {
	if err == nil {
		return false
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return false
	}
	return notReached(err) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, io.EOF) ||
		errors.Is(err, io.ErrUnexpectedEOF)
}

// notReached: the request never got to the Control Panel whole: the connection was refused, or closed before the
// request was written (a broken pipe, or net/http's unexported "server closed idle connection", which it returns
// only when the connection closed before the request went out).
func notReached(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EPIPE) ||
		strings.Contains(err.Error(), "http: server closed idle connection")
}

// proxyGap reports whether a 502 or 503 came from in front of the Control Panel rather than from it: the Control
// Panel answers its refusals as JSON with an error.
func proxyGap(status int, body []byte) bool {
	if status != http.StatusBadGateway && status != http.StatusServiceUnavailable {
		return false
	}
	var answer map[string]interface{}
	if json.Unmarshal(body, &answer) == nil {
		if _, own := answer["error"]; own {
			return false
		}
	}
	return true
}

// HTTPError is a Control Panel answer that is not a success. Error keeps the raw form; Field reads a text field of
// the JSON body (the Control Panel answers refusals as {error, code, ...}).
type HTTPError struct {
	StatusCode int
	Body       []byte
	// Resent: the answer is to the request sent again after the Control Panel restarted (an install: see PostSSEJob).
	Resent bool
}

func (e *HTTPError) Error() string {
	return fmt.Sprintf("control panel returned %d: %s", e.StatusCode, string(e.Body))
}

// Field is the text value of a top-level field of the JSON body, or "" when there is none.
func (e *HTTPError) Field(name string) string {
	var body map[string]interface{}
	if json.Unmarshal(e.Body, &body) != nil {
		return ""
	}
	value, _ := body[name].(string)
	return value
}

func NewClient() *Client {
	c := NewClientAt(DefaultCPURL, "")
	if data, err := os.ReadFile(CLITokenPath); err == nil {
		c.token = strings.TrimSpace(string(data))
	}
	return c
}

// NewClientAt is a client for the Control Panel at baseURL with this CLI token (tests use a local server).
func NewClientAt(baseURL, token string) *Client {
	transport := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}
	return &Client{
		baseURL:    strings.TrimRight(baseURL, "/"),
		token:      token,
		httpClient: &http.Client{Timeout: RequestTimeout, Transport: transport},
		longClient: &http.Client{Timeout: LongRequestTimeout, Transport: transport},
		pingClient: &http.Client{Timeout: 5 * time.Second, Transport: transport},
	}
}

// Available reports whether the Control Panel answers now (no wait).
func (c *Client) Available() bool { return c.ping() }

func (c *Client) ping() bool {
	req, _ := http.NewRequest("GET", c.baseURL+"/api/ping", nil)
	req.Header.Set("X-CLI-Token", c.token)
	resp, err := c.pingClient.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == 200
}

func (c *Client) HasToken() bool {
	return c.token != ""
}

func (c *Client) doRequest(method, path string, body []byte) (*http.Response, error) {
	return c.doRequestWith(c.httpClient, method, path, body)
}

func (c *Client) doRequestWith(client *http.Client, method, path string, body []byte) (*http.Response, error) {
	return c.do(client, method, path, body, nil, method == http.MethodGet || method == http.MethodHead)
}

// RestartedError: the connection broke off (the Control Panel may have restarted) while it took a request that is not sent twice (it changes something,
// and a dropped connection does not say whether it was done). The Control Panel answers again.
type RestartedError struct{ Err error }

func (e *RestartedError) Error() string {
	return "the connection to the Control Panel broke off while it took this request (it may have restarted), so it may or may not have been done: check, then run the command again if it was not"
}
func (e *RestartedError) Unwrap() error { return e.Err }

// do sends a request with the CLI's headers. A Control Panel that is not there while it restarts is waited for. The
// request is sent again (restartRetries times at most) when the connection was refused (nothing of it reached the
// Control Panel), or when it is repeatable (a read, or an install, which the Control Panel's queue answers once: a
// second one is told the job of the first). A request that changes something and whose connection was dropped, or
// answered 502/503 from in front of the Control Panel, may have been done before the restart: it is not sent twice,
// and the caller gets a RestartedError once the Control Panel answers again.
func (c *Client) do(client *http.Client, method, path string, body []byte, header http.Header, repeatable bool) (*http.Response, error) {
	resp, _, err := c.sendCounted(client, method, path, body, header, repeatable)
	return resp, err
}

// sendCounted is do that also says whether the answer is to a request sent again after an earlier try that may have
// reached the Control Panel (a refused connection never did: that answer is to the only request it got).
func (c *Client) sendCounted(client *http.Client, method, path string, body []byte, header http.Header, repeatable bool) (*http.Response, bool, error) {
	mayHaveReached := false
	for attempt := 0; ; attempt++ {
		var reader io.Reader
		if body != nil {
			reader = bytes.NewReader(body)
		}
		req, err := http.NewRequest(method, c.baseURL+path, reader)
		if err != nil {
			return nil, false, err
		}
		req.Header.Set("X-CLI-Token", c.token)
		// CSRF routes pre-check that the header EXISTS before the CLI-token bypass
		// in verifyCSRFToken can apply — send a placeholder; the CLI token is the
		// real credential.
		req.Header.Set("X-CSRF-Token", "cli")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for name, values := range header {
			for _, value := range values {
				req.Header.Set(name, value)
			}
		}
		resp, err := client.Do(req)
		retry := attempt < restartRetries && c.restartWait != nil
		if err != nil {
			if retry && restartGap(err) {
				if repeatable || notReached(err) {
					if c.awaitRestart(true) {
						mayHaveReached = mayHaveReached || !notReached(err)
						continue
					}
				} else if c.awaitRestart(true) {
					return nil, false, &RestartedError{Err: err}
				}
			}
			var netErr net.Error
			if errors.As(err, &netErr) && netErr.Timeout() {
				return nil, false, &TimeoutError{Limit: client.Timeout, Err: err}
			}
			return nil, false, err
		}
		if retry && (resp.StatusCode == http.StatusBadGateway || resp.StatusCode == http.StatusServiceUnavailable) {
			data, readErr := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
			resp.Body.Close()
			if readErr == nil && proxyGap(resp.StatusCode, data) && c.awaitRestart(false) {
				if !repeatable {
					return nil, false, &RestartedError{Err: fmt.Errorf("HTTP %d from in front of the Control Panel", resp.StatusCode)}
				}
				mayHaveReached = true
				continue
			}
			resp.Body = io.NopCloser(bytes.NewReader(data))
		}
		return resp, mayHaveReached, nil
	}
}

// TimeoutError: the Control Panel took the request but did not answer within Limit. The work may still be running.
type TimeoutError struct {
	Limit time.Duration
	Err   error
}

func (e *TimeoutError) Error() string {
	return fmt.Sprintf("the Control Panel did not answer within %s; the operation may still be running", e.Limit)
}
func (e *TimeoutError) Unwrap() error { return e.Err }

// unreachable wraps a failed request; a timeout keeps its own message (the Control Panel was reached).
func unreachable(err error) error {
	var timeout *TimeoutError
	if errors.As(err, &timeout) {
		return err
	}
	return fmt.Errorf("control panel unreachable: %w", err)
}

// Get returns parsed JSON from a Control Panel API GET endpoint.
func (c *Client) Get(path string) (map[string]interface{}, error) {
	resp, err := c.doRequest("GET", path, nil)
	if err != nil {
		return nil, unreachable(err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == 401 {
		return nil, fmt.Errorf("unauthorized -- CLI token missing or invalid (run 'spine deploy' or check %s)", CLITokenPath)
	}
	if resp.StatusCode != 200 {
		return nil, &HTTPError{StatusCode: resp.StatusCode, Body: data}
	}

	var result map[string]interface{}
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, fmt.Errorf("invalid response: %w", err)
	}
	return result, nil
}

// GetArray returns a JSON array from a Control Panel API GET endpoint.
func (c *Client) GetArray(path string) ([]interface{}, error) {
	resp, err := c.doRequest("GET", path, nil)
	if err != nil {
		return nil, unreachable(err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == 401 {
		return nil, fmt.Errorf("unauthorized -- CLI token missing or invalid")
	}
	if resp.StatusCode != 200 {
		return nil, &HTTPError{StatusCode: resp.StatusCode, Body: data}
	}

	var result []interface{}
	if err := json.Unmarshal(data, &result); err != nil {
		var obj map[string]interface{}
		if err2 := json.Unmarshal(data, &obj); err2 == nil {
			for _, key := range []string{"apps", "users", "routes", "items", "data", "results", "services", "containers", "records", "languages"} {
				if arr, ok := obj[key]; ok {
					if a, ok := arr.([]interface{}); ok {
						return a, nil
					}
				}
			}
			return []interface{}{obj}, nil
		}
		return nil, fmt.Errorf("invalid response: %w", err)
	}
	return result, nil
}

// Post sends a POST to the Control Panel API.
func (c *Client) Post(path string, payload interface{}) (map[string]interface{}, error) {
	return c.post(c.httpClient, path, payload)
}

// PostLong is Post for a route that answers only when its work is done, bounded by LongRequestTimeout instead of
// RequestTimeout.
func (c *Client) PostLong(path string, payload interface{}) (map[string]interface{}, error) {
	return c.post(c.longClient, path, payload)
}

func (c *Client) post(client *http.Client, path string, payload interface{}) (map[string]interface{}, error) {
	body, err := jsonBody(payload)
	if err != nil {
		return nil, err
	}
	resp, err := c.doRequestWith(client, "POST", path, body)
	if err != nil {
		return nil, unreachable(err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == 401 {
		return nil, fmt.Errorf("unauthorized -- CLI token missing or invalid")
	}
	if resp.StatusCode != 200 && resp.StatusCode != 201 {
		return nil, &HTTPError{StatusCode: resp.StatusCode, Body: data}
	}

	var result map[string]interface{}
	if err := json.Unmarshal(data, &result); err != nil {
		return map[string]interface{}{"message": string(data)}, nil
	}
	return result, nil
}

// PostFile sends size bytes of body as the raw request body (application/octet-stream, Content-Length set) and reads
// a JSON answer, bounded by LongRequestTimeout: an app file of up to a GiB and the Control Panel's check of it.
func (c *Client) PostFile(path string, body io.Reader, size int64) (map[string]interface{}, error) {
	req, err := http.NewRequest("POST", c.baseURL+path, body)
	if err != nil {
		return nil, err
	}
	req.ContentLength = size
	req.Header.Set("X-CLI-Token", c.token)
	req.Header.Set("X-CSRF-Token", "cli")
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := c.longClient.Do(req)
	if err != nil {
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			return nil, &TimeoutError{Limit: c.longClient.Timeout, Err: err}
		}
		return nil, unreachable(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == 401 {
		return nil, fmt.Errorf("unauthorized -- CLI token missing or invalid")
	}
	if resp.StatusCode != 200 && resp.StatusCode != 201 {
		return nil, &HTTPError{StatusCode: resp.StatusCode, Body: data}
	}
	var result map[string]interface{}
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, fmt.Errorf("the Control Panel answered with something other than JSON: %s", strings.TrimSpace(string(data)))
	}
	return result, nil
}

// Put sends a PUT to the Control Panel API.
func (c *Client) Put(path string, payload interface{}) (map[string]interface{}, error) {
	return c.send("PUT", path, payload)
}

// Patch sends a PATCH to the Control Panel API.
func (c *Client) Patch(path string, payload interface{}) (map[string]interface{}, error) {
	return c.send("PATCH", path, payload)
}

// PatchLong is Patch for a route that answers only when its work is done, bounded by LongRequestTimeout.
func (c *Client) PatchLong(path string, payload interface{}) (map[string]interface{}, error) {
	return c.sendWith(c.longClient, "PATCH", path, payload)
}

func (c *Client) send(method, path string, payload interface{}) (map[string]interface{}, error) {
	return c.sendWith(c.httpClient, method, path, payload)
}

func (c *Client) sendWith(client *http.Client, method, path string, payload interface{}) (map[string]interface{}, error) {
	body, err := jsonBody(payload)
	if err != nil {
		return nil, err
	}
	resp, err := c.doRequestWith(client, method, path, body)
	if err != nil {
		return nil, unreachable(err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 {
		return nil, &HTTPError{StatusCode: resp.StatusCode, Body: data}
	}

	var result map[string]interface{}
	if err := json.Unmarshal(data, &result); err != nil {
		return map[string]interface{}{"message": string(data)}, nil
	}
	return result, nil
}

// Delete sends a DELETE to the Control Panel API.
func (c *Client) Delete(path string) (map[string]interface{}, error) {
	resp, err := c.doRequest("DELETE", path, nil)
	if err != nil {
		return nil, unreachable(err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 {
		return nil, &HTTPError{StatusCode: resp.StatusCode, Body: data}
	}

	var result map[string]interface{}
	if err := json.Unmarshal(data, &result); err != nil {
		return map[string]interface{}{"message": string(data)}, nil
	}
	return result, nil
}

// PostSSEJSON sends a POST and streams raw SSE `data:` payloads (JSON strings)
// to the handler. Use this for endpoints whose events don't fit the numeric
// SSEEvent shape (e.g. the reconfigure engine's string step keys).
//
// Unlike the default client, this uses NO overall timeout — a server URL
// change restarts every installed app and can legitimately run for many
// minutes; only the response headers are deadline-bound.
func (c *Client) PostSSEJSON(path string, payload interface{}, handler func(raw string)) error {
	resp, err := c.openStream(path, payload, false)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		handler(strings.TrimPrefix(line, "data: "))
	}
	return scanner.Err()
}

// PostSSE sends a POST and streams SSE events, calling handler for each event.
func (c *Client) PostSSE(path string, payload interface{}, handler func(event SSEEvent)) error {
	resp, err := c.openStream(path, payload, false)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return streamEvents(resp, handler)
}

// PostSSEJob is PostSSE for an install: it also returns the app queue's job the stream follows (the X-App-Job header
// of an install's stream; "" when there is none), so a caller whose stream breaks off can follow the job. An install
// is sent again after a Control Panel restart: if the first one reached the queue, the second is answered 409
// install-queued with that job.
func (c *Client) PostSSEJob(path string, payload interface{}, handler func(event SSEEvent)) (string, error) {
	resp, err := c.openStream(path, payload, true)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	return resp.Header.Get("X-App-Job"), streamEvents(resp, handler)
}

// streamEvents reads an SSE answer; a stream that breaks off before its last event is a StreamLostError.
func streamEvents(resp *http.Response, handler func(event SSEEvent)) error {
	err := scanSSEEvents(resp.Body, handler)
	if err != nil && !errors.Is(err, ErrSSETerminalFailure) {
		return &StreamLostError{Err: err}
	}
	return err
}

// openStream sends a POST whose answer is a stream. It has NO overall timeout (a server URL change restarts every
// installed app and can run for many minutes); only the response headers are deadline-bound. A refusal is an
// HTTPError; the caller reads the stream. repeatable: see do.
func (c *Client) openStream(path string, payload interface{}, repeatable bool) (*http.Response, error) {
	body, err := jsonBody(payload)
	if err != nil {
		return nil, err
	}
	streamClient := &http.Client{Transport: &http.Transport{
		TLSClientConfig:       &tls.Config{InsecureSkipVerify: true},
		ResponseHeaderTimeout: 2 * time.Minute,
	}}
	resp, resent, err := c.sendCounted(streamClient, "POST", path, body, http.Header{"Accept": {"text/event-stream"}}, repeatable)
	if err != nil {
		return nil, fmt.Errorf("control panel unreachable: %w", err)
	}
	if resp.StatusCode == 401 {
		resp.Body.Close()
		return nil, fmt.Errorf("unauthorized -- CLI token missing or invalid")
	}
	if resp.StatusCode != 200 && resp.StatusCode != 201 {
		data, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return nil, &HTTPError{StatusCode: resp.StatusCode, Body: data, Resent: resent}
	}
	return resp, nil
}

// jsonBody is a request's JSON body (nil for none).
func jsonBody(payload interface{}) ([]byte, error) {
	if payload == nil {
		return nil, nil
	}
	return json.Marshal(payload)
}

func scanSSEEvents(reader io.Reader, handler func(event SSEEvent)) error {
	scanner := bufio.NewScanner(reader)
	terminalFailure := false
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		jsonStr := strings.TrimPrefix(line, "data: ")
		if jsonStr == "[DONE]" {
			if terminalFailure {
				return ErrSSETerminalFailure
			}
			return nil
		}
		var event SSEEvent
		if err := json.Unmarshal([]byte(jsonStr), &event); err != nil {
			event = SSEEvent{Message: jsonStr}
		}
		status := strings.ToLower(strings.TrimSpace(event.Status))
		if status == "" {
			status = strings.ToLower(strings.TrimSpace(event.Stage))
		}
		if status == "error" || status == "failed" {
			terminalFailure = true
		}
		handler(event)
	}
	if err := scanner.Err(); err != nil {
		// Preserve transport/scanner errors when both the stream and transport
		// fail. The terminal event was still delivered to the handler above.
		return err
	}
	if terminalFailure {
		return ErrSSETerminalFailure
	}
	return nil
}
