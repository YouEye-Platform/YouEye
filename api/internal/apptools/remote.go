package apptools

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

// Limits of an app's own MCP server.
const (
	clientProtocol = "2025-06-18"
	maxListPages   = 5
	maxRemoteTools = 64
	listTTL        = 60 * time.Second
	failedTTL      = 30 * time.Second
)

// remoteTool is one tool an app's MCP server lists.
type remoteTool struct {
	Name         string          `json:"name"`
	Title        string          `json:"title"`
	Description  string          `json:"description"`
	InputSchema  json.RawMessage `json:"inputSchema"`
	OutputSchema json.RawMessage `json:"outputSchema"`
	Annotations  struct {
		Title           string `json:"title"`
		ReadOnlyHint    *bool  `json:"readOnlyHint"`
		DestructiveHint *bool  `json:"destructiveHint"`
		IdempotentHint  *bool  `json:"idempotentHint"`
		OpenWorldHint   *bool  `json:"openWorldHint"`
	} `json:"annotations"`
}

type cachedList struct {
	tools   []remoteTool
	expires time.Time
}

// listCache keeps each (person, app, key) tool list for a minute, a failed one for half a minute.
type listCache struct {
	mu      sync.Mutex
	entries map[string]cachedList
}

func (c *listCache) get(key string, now time.Time) ([]remoteTool, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok || !now.Before(entry.expires) {
		return nil, false
	}
	return entry.tools, true
}

func (c *listCache) put(key string, tools []remoteTool, expires, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.entries) >= 256 {
		for k, entry := range c.entries {
			if !now.Before(entry.expires) {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= 256 {
			// All still live (many people and apps at once): start again rather than grow without end.
			c.entries = map[string]cachedList{}
		}
	}
	c.entries[key] = cachedList{tools: tools, expires: expires}
}

// remoteTools are the tools of app's own MCP server the caller's access allows (want as in builtinTools). A server that
// fails offers none.
func (s *Source) remoteTools(ctx context.Context, caller *auth.Caller, app App, want string) []mcp.Tool {
	endpoint, ok := baseURL(app.MCP.URL)
	if !ok {
		s.warn(app.ID, "app MCP server skipped: its address is not usable")
		return nil
	}
	var cacheKey string
	var key header
	if app.Auth.Provision == "identity" {
		// A token is signed for each call; the person and the app name the list.
		cacheKey = fingerprint(caller.Subject, app.ID, "identity", endpoint)
	} else {
		var refusal *mcp.Result
		var err error
		key, refusal, err = s.credential(ctx, caller, app)
		if err != nil {
			s.warn(app.ID, "app key could not be read", "error", err)
			return nil
		}
		if refusal != nil {
			if len(app.Tools) > 0 {
				// The app's own tools are listed and say what to do when called.
				return nil
			}
			return []mcp.Tool{needsKeyTool(app, refusal)}
		}
		cacheKey = fingerprint(caller.Subject, app.ID, key.name, key.value, endpoint)
	}
	list, hit := s.lists.get(cacheKey, s.now())
	if !hit {
		var err error
		list, err = s.listRemote(ctx, caller, app, endpoint, key)
		now := s.now()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			s.warn(app.ID, "the app's MCP server could not list its tools", "error", err)
			s.lists.put(cacheKey, nil, now.Add(failedTTL), now)
			return nil
		}
		s.lists.put(cacheKey, list, now.Add(listTTL), now)
	}
	var out []mcp.Tool
	for _, t := range list {
		readOnly := t.Annotations.ReadOnlyHint != nil && *t.Annotations.ReadOnlyHint
		if !readOnly && app.Access != auth.AppChange {
			if name := app.ID + "__" + t.Name; name == want {
				out = append(out, readOnlyTool(name, app))
			}
			continue
		}
		access := auth.AppChange
		if readOnly {
			access = auth.AppRead
		}
		title := t.Title
		if title == "" {
			title = t.Annotations.Title
		}
		if title == "" {
			title = appName(app) + ": " + strings.ReplaceAll(t.Name, "_", " ")
		}
		remoteName := t.Name
		out = append(out, mcp.Tool{
			Name: app.ID + "__" + t.Name, Title: title, Description: t.Description,
			InputSchema: t.InputSchema, OutputSchema: t.OutputSchema,
			Annotations: mcp.Annotations{ReadOnly: t.Annotations.ReadOnlyHint, Destructive: t.Annotations.DestructiveHint,
				Idempotent: t.Annotations.IdempotentHint, OpenWorld: t.Annotations.OpenWorldHint},
			App: app.ID, Access: access,
			Handler: func(ctx context.Context, call *mcp.Call, args json.RawMessage) (*mcp.Result, error) {
				return s.callRemote(ctx, call.Caller, app, endpoint, remoteName, args)
			},
		})
	}
	return out
}

// listRemote asks the app's MCP server for its tools (at most 5 pages, at most 64 tools).
func (s *Source) listRemote(ctx context.Context, caller *auth.Caller, app App, endpoint string, key header) ([]remoteTool, error) {
	if app.Auth.Provision == "identity" {
		var refusal *mcp.Result
		var err error
		key, refusal, err = s.credential(ctx, caller, app)
		if err != nil {
			return nil, err
		}
		if refusal != nil {
			return nil, errors.New("no token for the app")
		}
	}
	session, err := s.open(ctx, endpoint, key)
	if err != nil {
		return nil, err
	}
	defer session.close(ctx)
	var out []remoteTool
	cursor := ""
	for page := 0; page < maxListPages && len(out) < maxRemoteTools; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		raw, err := session.request(ctx, "tools/list", params)
		if err != nil {
			return nil, err
		}
		var result struct {
			Tools      []json.RawMessage `json:"tools"`
			NextCursor string            `json:"nextCursor"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			return nil, fmt.Errorf("tools/list answer: %w", err)
		}
		for _, item := range result.Tools {
			if len(out) >= maxRemoteTools {
				break
			}
			var t remoteTool
			if json.Unmarshal(item, &t) != nil {
				continue
			}
			if name := app.ID + "__" + t.Name; t.Name == "" || !toolName.MatchString(name) {
				s.warn(app.ID, "app MCP tool skipped: its name is over 64 characters or not plain", "tool", snippet([]byte(t.Name), 80))
				continue
			}
			if !isObject(t.InputSchema) {
				s.warn(app.ID, "app MCP tool skipped: no input schema", "tool", t.Name)
				continue
			}
			if len(t.OutputSchema) > 0 && !isObject(t.OutputSchema) {
				t.OutputSchema = nil
			}
			out = append(out, t)
		}
		cursor = result.NextCursor
		if cursor == "" {
			break
		}
	}
	return out, nil
}

// callRemote forwards one tools/call to the app's MCP server, as the person.
func (s *Source) callRemote(ctx context.Context, caller *auth.Caller, app App, endpoint, tool string, args json.RawMessage) (*mcp.Result, error) {
	name := appName(app)
	key, refusal, err := s.credential(ctx, caller, app)
	if refusal != nil || err != nil {
		return refusal, err
	}
	session, err := s.open(ctx, endpoint, key)
	if err != nil {
		return s.remoteFailure(app, err)
	}
	defer session.close(ctx)
	raw, err := session.request(ctx, "tools/call", map[string]any{"name": tool, "arguments": args})
	if err != nil {
		return s.remoteFailure(app, err)
	}
	var result struct {
		Content    []json.RawMessage `json:"content"`
		Structured json.RawMessage   `json:"structuredContent"`
		IsError    bool              `json:"isError"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return failed(name+" answered unreadable JSON", "%s answered something that is not a tool result.", name), nil
	}
	out := &mcp.Result{Content: []mcp.Content{}, IsError: result.IsError}
	for _, item := range result.Content {
		var probe struct {
			Type string `json:"type"`
		}
		if !isObject(item) || json.Unmarshal(item, &probe) != nil || probe.Type == "" {
			continue
		}
		var compact bytes.Buffer
		if json.Compact(&compact, item) != nil {
			continue
		}
		out.Content = append(out.Content, mcp.Content{Type: probe.Type, Raw: compact.Bytes()})
	}
	if isObject(result.Structured) {
		out.Structured = result.Structured
	}
	if out.IsError {
		out.Detail = name + " answered an error"
	}
	return out, nil
}

// remoteFailure is a failed call's result; a network failure stays a Go error ("failed on the box").
func (s *Source) remoteFailure(app App, err error) (*mcp.Result, error) {
	name := appName(app)
	var status *statusError
	var rpc *rpcError
	switch {
	case errors.As(err, &status):
		switch {
		case status.code >= 300 && status.code < 400:
			return redirected(name, status.code), nil
		case status.code == http.StatusUnauthorized || status.code == http.StatusForbidden:
			return refusedKey(app, status.code), nil
		}
		return failed(fmt.Sprintf("%s answered %d", name, status.code), "%s answered %d: %s", name, status.code, status.snippet), nil
	case errors.As(err, &rpc):
		return failed(name+" answered an error", "%s answered an error: %s", name, snippet([]byte(rpc.Message), maxSnippet)), nil
	case errors.Is(err, errProtocol):
		return failed(name+" answered unreadable JSON", "%s's agent tools answered something YouEye cannot read: %v", name, err), nil
	}
	return nil, err
}

func isObject(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && trimmed[0] == '{' && json.Valid(trimmed)
}

// statusError is an HTTP answer other than 2xx from an app's MCP server.
type statusError struct {
	code    int
	snippet string
}

func (e *statusError) Error() string { return fmt.Sprintf("answered %d: %s", e.code, e.snippet) }

// rpcError is a JSON-RPC error from an app's MCP server.
type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *rpcError) Error() string { return fmt.Sprintf("JSON-RPC error %d: %s", e.Code, e.Message) }

var errProtocol = errors.New("not an MCP answer")

// session is one Streamable HTTP session with an app's MCP server.
type session struct {
	s        *Source
	endpoint string
	key      header
	id       string
	version  string
	next     int
}

// open initializes a session.
func (s *Source) open(ctx context.Context, endpoint string, key header) (*session, error) {
	c := &session{s: s, endpoint: endpoint, key: key}
	raw, err := c.request(ctx, "initialize", map[string]any{
		"protocolVersion": clientProtocol,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "youeye-api", "version": s.version},
	})
	if err != nil {
		return nil, err
	}
	var result struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if json.Unmarshal(raw, &result) != nil {
		return nil, fmt.Errorf("initialize answer: %w", errProtocol)
	}
	c.version = clientProtocol
	if result.ProtocolVersion != "" && !strings.ContainsAny(result.ProtocolVersion, "\r\n") {
		c.version = result.ProtocolVersion
	}
	if err := c.notify(ctx, "notifications/initialized"); err != nil {
		c.close(ctx)
		return nil, err
	}
	return c, nil
}

func (c *session) post(ctx context.Context, message any) (*http.Response, error) {
	raw, err := json.Marshal(message)
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json, text/event-stream")
	request.Header.Set("User-Agent", "youeye-api/"+c.s.version)
	request.Header.Set(c.key.name, c.key.value)
	if c.version != "" {
		request.Header.Set("MCP-Protocol-Version", c.version)
	}
	if c.id != "" {
		request.Header.Set("Mcp-Session-Id", c.id)
	}
	return c.s.http.Do(request)
}

// request sends one request and waits for its answer, in JSON or in an event stream.
func (c *session) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.next++
	id := strconv.Itoa(c.next)
	response, err := c.post(ctx, map[string]any{"jsonrpc": "2.0", "id": c.next, "method": method, "params": params})
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		data, _, _ := read(response.Body)
		return nil, &statusError{code: response.StatusCode, snippet: snippet(data, maxSnippet)}
	}
	if method == "initialize" {
		if sid := response.Header.Get("Mcp-Session-Id"); sid != "" && !strings.ContainsAny(sid, "\r\n") {
			c.id = sid
		}
	}
	media, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	var message *rpcMessage
	switch media {
	case "text/event-stream":
		message, err = readEvents(response, id)
	case "application/json":
		var data []byte
		data, _, err = read(response.Body)
		if err == nil {
			message, err = match(data, id)
		}
	default:
		return nil, fmt.Errorf("answered %q: %w", media, errProtocol)
	}
	if err != nil {
		return nil, err
	}
	if message.Error != nil {
		return nil, message.Error
	}
	if len(message.Result) == 0 {
		return nil, fmt.Errorf("an answer without a result: %w", errProtocol)
	}
	return message.Result, nil
}

// notify sends a notification; its answer carries nothing.
func (c *session) notify(ctx context.Context, method string) error {
	response, err := c.post(ctx, map[string]any{"jsonrpc": "2.0", "method": method})
	if err != nil {
		return err
	}
	_, _, _ = read(response.Body)
	return response.Body.Close()
}

// close ends the session on the app's server, best effort.
func (c *session) close(ctx context.Context) {
	if c.id == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodDelete, c.endpoint, nil)
	if err != nil {
		return
	}
	request.Header.Set(c.key.name, c.key.value)
	request.Header.Set("Mcp-Session-Id", c.id)
	request.Header.Set("MCP-Protocol-Version", c.version)
	if response, err := c.s.http.Do(request); err == nil {
		_, _, _ = read(response.Body)
		response.Body.Close()
	}
}

type rpcMessage struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
	Error  *rpcError       `json:"error"`
}

// match finds the answer to request id in a JSON message or a batch.
func match(data []byte, id string) (*rpcMessage, error) {
	trimmed := bytes.TrimSpace(data)
	var messages []json.RawMessage
	if len(trimmed) > 0 && trimmed[0] == '[' {
		if json.Unmarshal(trimmed, &messages) != nil {
			return nil, errProtocol
		}
	} else {
		messages = []json.RawMessage{trimmed}
	}
	for _, raw := range messages {
		var m rpcMessage
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		// Some servers answer a numeric id as a string.
		if m.Method == "" && strings.Trim(strings.TrimSpace(string(m.ID)), `"`) == id {
			return &m, nil
		}
	}
	return nil, fmt.Errorf("no answer to request %s: %w", id, errProtocol)
}

// readEvents reads an event stream until the answer to request id (other messages are skipped).
func readEvents(response *http.Response, id string) (*rpcMessage, error) {
	scanner := bufio.NewScanner(&capped{r: response.Body, left: maxAnswer})
	scanner.Buffer(make([]byte, 0, 64<<10), maxAnswer)
	var data []string
	for {
		more := scanner.Scan()
		line := scanner.Text()
		if !more || line == "" {
			if len(data) > 0 {
				if m, err := match([]byte(strings.Join(data, "\n")), id); err == nil {
					return m, nil
				}
				data = data[:0]
			}
			if !more {
				break
			}
			continue
		}
		if value, ok := strings.CutPrefix(line, "data:"); ok {
			data = append(data, strings.TrimPrefix(value, " "))
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("the event stream ended without an answer: %w", errProtocol)
}

// capped reads at most left bytes, then fails.
type capped struct {
	r    interface{ Read([]byte) (int, error) }
	left int
}

func (c *capped) Read(p []byte) (int, error) {
	if c.left <= 0 {
		return 0, fmt.Errorf("the answer is over 4 MiB: %w", errProtocol)
	}
	if len(p) > c.left {
		p = p[:c.left]
	}
	n, err := c.r.Read(p)
	c.left -= n
	return n, err
}

// needsKeyTool stands in for the tools of an app's MCP server while the person has no usable key there: the agent sees
// the app is there, and calling it says what the person does.
func needsKeyTool(app App, refusal *mcp.Result) mcp.Tool {
	readOnly := true
	name := appName(app)
	return mcp.Tool{
		Name:        app.ID + "__needs_key",
		Title:       name + ": needs a key",
		Description: name + "'s tools need this person's own key for " + name + ". Call this to learn what they need to do.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
		Annotations: mcp.Annotations{ReadOnly: &readOnly},
		App:         app.ID, Access: auth.AppRead,
		Handler: func(context.Context, *mcp.Call, json.RawMessage) (*mcp.Result, error) {
			return refusal, nil
		},
	}
}
