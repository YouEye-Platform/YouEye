// Package mcp serves the Model Context Protocol over Streamable HTTP: one POST endpoint that takes a JSON-RPC
// message and answers with JSON. youeye-api keeps no session: every request carries its own credential, checked
// before the message is read, and the tools a caller sees are made for that caller.
package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/youeye-platform/YouEye/api/internal/auth"
)

// Protocol versions youeye-api speaks, newest first.
var Versions = []string{"2025-06-18", "2025-03-26"}

// Annotations are the tool hints of MCP (readOnlyHint, destructiveHint, idempotentHint, openWorldHint).
type Annotations struct {
	ReadOnly    *bool
	Destructive *bool
	Idempotent  *bool
	OpenWorld   *bool
}

// True and False are for Annotations.
var (
	True  = ptr(true)
	False = ptr(false)
)

func ptr(b bool) *bool { return &b }

// ReadOnly are the annotations of a tool that only reads the person's own things on this box.
func ReadOnly() Annotations {
	return Annotations{ReadOnly: True, Destructive: False, Idempotent: True, OpenWorld: False}
}

// Activity is one line of an agent's activity (Settings → Keys and access → AI agents).
type Activity struct {
	Tool    string `json:"tool"`
	App     string `json:"app,omitempty"`
	Action  string `json:"action,omitempty"`
	Outcome string `json:"outcome"`
	Detail  string `json:"detail,omitempty"`
	// Entries are the person's timeline entries the call returned (which ones, never what they say).
	Entries []ActivityEntry `json:"entries,omitempty"`
}

// ActivityEntry is one timeline entry a call returned, as its activity line names it: the entry, its part of the
// timeline (history, future, imported) and when it was added. YouEye ID keeps the first MaxActivityEntries of a line.
type ActivityEntry struct {
	ID    string `json:"id"`
	Part  string `json:"part"`
	Added string `json:"added,omitempty"`
}

// MaxActivityEntries is the most entries one activity line names.
const MaxActivityEntries = 50

// Outcomes of an Activity.
const (
	OutcomeOK      = "ok"
	OutcomeError   = "error"
	OutcomeRefused = "refused"
)

// Call is one tools/call: who calls, and where its activity goes.
type Call struct {
	Caller *auth.Caller
	// Want is the tool a tools/call names ("" for tools/list): a source may make only the tools that could have that
	// name, so one slow source does not hold back a call to another's tool.
	Want string
	// Audit records an activity line; the server records one for every call itself, so a tool adds one only for
	// what it does beyond that (an app it reached, an action it took).
	Audit func(ctx context.Context, activity Activity)
	// note is what the tool said of the call (Note, NoteEntries), added to the call's own activity line.
	note Activity
}

// NoteEntries names the timeline entries the call returned on its activity line (the first MaxActivityEntries).
func (c *Call) NoteEntries(entries []ActivityEntry) {
	if c == nil {
		return
	}
	if len(entries) > MaxActivityEntries {
		entries = entries[:MaxActivityEntries]
	}
	c.note.Entries = append([]ActivityEntry(nil), entries...)
}

// Note sets the app, the action and a plain line of what the call did on its activity line ("updated Jellyfin").
func (c *Call) Note(app, action, detail string) {
	if c == nil {
		return
	}
	c.note = Activity{App: clip(app, 64), Action: clip(action, 64), Detail: clip(detail, 300), Entries: c.note.Entries}
}

func clip(text string, max int) string {
	text = strings.TrimSpace(text)
	if len(text) <= max {
		return text
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

// Line is a name someone chose (a box's, a person's, an app's) as one printable line of at most max characters: line
// breaks, control characters and the marks that turn the writing direction go, so it cannot pass for text of ours.
func Line(text string, max int) string {
	text = strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return ' '
		}
		if !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, strings.ToValidUTF8(text, ""))), " ")
	if runes := []rune(text); len(runes) > max {
		return strings.TrimSpace(string(runes[:max-1])) + "…"
	}
	return text
}

// Content is one item of a tool result.
type Content struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
	// Raw, when set, is the whole item as JSON, sent as it is (an item an app's own MCP server answered: an image,
	// a resource). It must be a JSON object.
	Raw json.RawMessage `json:"-"`
}

// MarshalJSON writes Raw when it is set, else the type and the text.
func (c Content) MarshalJSON() ([]byte, error) {
	if len(c.Raw) > 0 {
		return c.Raw, nil
	}
	type plain Content
	return json.Marshal(plain(c))
}

// Result is a tool's answer. IsError results are shown to the model as a failed call it can read.
type Result struct {
	Content    []Content
	Structured any
	IsError    bool
	// Detail is a short line for the activity of a failed call ("Immich answered 500"); the model never sees it.
	Detail string
	// Refused marks an IsError result the box refused (not allowed, not found, a wrong argument): its activity line
	// says refused, not failed.
	Refused bool
}

// Text is a result of one text.
func Text(text string) *Result { return &Result{Content: []Content{{Type: "text", Text: text}}} }

// JSON is a result whose structured content is value, with the same JSON as its text (for clients that read only
// text).
func JSON(value any) (*Result, error) {
	raw, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return &Result{Content: []Content{{Type: "text", Text: string(raw)}}, Structured: value}, nil
}

// Errorf is a failed result the model reads (a wrong argument, something not found): not a protocol error.
func Errorf(format string, args ...any) *Result {
	return &Result{Content: []Content{{Type: "text", Text: fmt.Sprintf(format, args...)}}, IsError: true}
}

// Handler runs a tool. args is the arguments object as sent ({} when none).
type Handler func(ctx context.Context, call *Call, args json.RawMessage) (*Result, error)

// Tool is one tool.
type Tool struct {
	Name        string
	Title       string
	Description string
	// InputSchema is a JSON Schema of type object.
	InputSchema json.RawMessage
	// OutputSchema is optional; when set, the result's Structured value follows it.
	OutputSchema json.RawMessage
	Annotations  Annotations
	// Scope is what the grant must hold for the caller to see the tool; empty: any caller.
	Scope string
	// App is the id of the app the tool acts in, and Access what it does there (auth.AppRead or auth.AppChange):
	// the activity line of every call carries them. Empty for youeye-api's own tools.
	App     string
	Access  string
	Handler Handler
}

// Source makes the tools of one caller.
type Source interface {
	Tools(ctx context.Context, call *Call) ([]Tool, error)
}

// Static is a Source of fixed tools.
type Static []Tool

// Tools returns them.
func (s Static) Tools(context.Context, *Call) ([]Tool, error) { return s, nil }

// Server answers MCP messages.
type Server struct {
	Name    string
	Version string
	// Instructions is the text initialize answers for this caller, how the server introduces itself (nil or "": none).
	// It decides how long it may take: initialize waits for it.
	Instructions func(ctx context.Context, call *Call) string
	Log          *slog.Logger
	sources      []Source
}

// Add adds a source of tools.
func (s *Server) Add(source Source) { s.sources = append(s.sources, source) }

// JSON-RPC error codes.
const (
	CodeParse          = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternal       = -32603
)

// Request is a JSON-RPC message from the client (a request when ID is set, else a notification).
type Request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// IsNotification says whether the message expects no answer.
func (r *Request) IsNotification() bool { return len(r.ID) == 0 }

// Response is a JSON-RPC answer.
type Response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *Error          `json:"error,omitempty"`
}

// Error is a JSON-RPC error.
type Error struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func failure(id json.RawMessage, code int, message string) *Response {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	return &Response{JSONRPC: "2.0", ID: id, Error: &Error{Code: code, Message: message}}
}

func success(id json.RawMessage, result any) *Response {
	return &Response{JSONRPC: "2.0", ID: id, Result: result}
}

// validID says whether a JSON-RPC id is a string or a number (MCP: never null).
func validID(id json.RawMessage) bool {
	var v any
	if err := json.Unmarshal(id, &v); err != nil {
		return false
	}
	switch v.(type) {
	case string, float64:
		return true
	}
	return false
}

// Handle answers one message. It returns nil for a notification or a response from the client.
func (s *Server) Handle(ctx context.Context, call *Call, raw []byte) *Response {
	trimmed := strings.TrimSpace(string(raw))
	if strings.HasPrefix(trimmed, "[") {
		return failure(nil, CodeInvalidRequest, "batches are not supported")
	}
	var probe map[string]json.RawMessage
	if err := json.Unmarshal(raw, &probe); err != nil {
		return failure(nil, CodeParse, "the message is not JSON")
	}
	if _, isMethod := probe["method"]; !isMethod {
		// A response to a request of ours: youeye-api sends none, so there is nothing to match it to.
		if _, ok := probe["id"]; ok {
			return nil
		}
		return failure(nil, CodeInvalidRequest, "not a JSON-RPC request")
	}
	var request Request
	if err := json.Unmarshal(raw, &request); err != nil || request.JSONRPC != "2.0" || request.Method == "" {
		return failure(request.ID, CodeInvalidRequest, "not a JSON-RPC 2.0 request")
	}
	if request.IsNotification() {
		return nil
	}
	if !validID(request.ID) {
		return failure(nil, CodeInvalidRequest, "the id must be a string or a number")
	}
	switch request.Method {
	case "initialize":
		return s.initialize(ctx, call, &request)
	case "ping":
		return success(request.ID, struct{}{})
	case "tools/list":
		return s.list(ctx, call, &request)
	case "tools/call":
		return s.call(ctx, call, &request)
	case "resources/list":
		return success(request.ID, map[string]any{"resources": []any{}})
	case "resources/templates/list":
		return success(request.ID, map[string]any{"resourceTemplates": []any{}})
	case "prompts/list":
		return success(request.ID, map[string]any{"prompts": []any{}})
	}
	return failure(request.ID, CodeMethodNotFound, "unknown method "+request.Method)
}

// Negotiate picks the protocol version for a client's asked one: the same when youeye-api speaks it, else its newest.
func Negotiate(asked string) string {
	if slices.Contains(Versions, asked) {
		return asked
	}
	return Versions[0]
}

func (s *Server) initialize(ctx context.Context, call *Call, request *Request) *Response {
	var params struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if len(request.Params) > 0 {
		if err := json.Unmarshal(request.Params, &params); err != nil {
			return failure(request.ID, CodeInvalidParams, "initialize params are not an object")
		}
	}
	result := map[string]any{
		"protocolVersion": Negotiate(params.ProtocolVersion),
		"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
		"serverInfo":      map[string]any{"name": s.Name, "version": s.Version},
	}
	if s.Instructions != nil {
		if text := s.Instructions(ctx, call); text != "" {
			result["instructions"] = text
		}
	}
	return success(request.ID, result)
}

// tools gathers the caller's tools, without the ones the grant lacks the scope for, sorted by name. A name two
// sources share keeps the first one.
func (s *Server) tools(ctx context.Context, call *Call) ([]Tool, error) {
	seen := map[string]bool{}
	var out []Tool
	for _, source := range s.sources {
		tools, err := source.Tools(ctx, call)
		if err != nil {
			return nil, err
		}
		for _, tool := range tools {
			if tool.Name == "" || tool.Handler == nil || seen[tool.Name] {
				continue
			}
			if tool.Scope != "" && !call.Caller.Has(tool.Scope) {
				continue
			}
			seen[tool.Name] = true
			out = append(out, tool)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

var emptyObjectSchema = json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`)

func describe(tool Tool) map[string]any {
	schema := tool.InputSchema
	if len(schema) == 0 {
		schema = emptyObjectSchema
	}
	out := map[string]any{"name": tool.Name, "description": tool.Description, "inputSchema": schema}
	if tool.Title != "" {
		out["title"] = tool.Title
	}
	if len(tool.OutputSchema) > 0 {
		out["outputSchema"] = tool.OutputSchema
	}
	annotations := map[string]any{}
	if tool.Title != "" {
		annotations["title"] = tool.Title
	}
	for name, value := range map[string]*bool{"readOnlyHint": tool.Annotations.ReadOnly,
		"destructiveHint": tool.Annotations.Destructive, "idempotentHint": tool.Annotations.Idempotent,
		"openWorldHint": tool.Annotations.OpenWorld} {
		if value != nil {
			annotations[name] = *value
		}
	}
	if len(annotations) > 0 {
		out["annotations"] = annotations
	}
	return out
}

func (s *Server) list(ctx context.Context, call *Call, request *Request) *Response {
	tools, err := s.tools(ctx, call)
	if err != nil {
		s.logError("list tools", err)
		return failure(request.ID, CodeInternal, "the tools could not be listed")
	}
	described := make([]map[string]any, 0, len(tools))
	for _, tool := range tools {
		described = append(described, describe(tool))
	}
	return success(request.ID, map[string]any{"tools": described})
}

func (s *Server) call(ctx context.Context, call *Call, request *Request) *Response {
	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	// Every tools/call writes an activity line, a refused or broken one too.
	if err := json.Unmarshal(request.Params, &params); err != nil || params.Name == "" {
		s.audit(ctx, call, Activity{Tool: "tools/call", Outcome: OutcomeRefused, Detail: "no tool name"})
		return failure(request.ID, CodeInvalidParams, "tools/call needs a tool name")
	}
	args := params.Arguments
	if len(args) == 0 || string(args) == "null" {
		args = json.RawMessage("{}")
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(args, &object); err != nil {
		s.audit(ctx, call, Activity{Tool: params.Name, Outcome: OutcomeRefused, Detail: "the arguments were not an object"})
		return failure(request.ID, CodeInvalidParams, "the arguments must be an object")
	}
	wanted := *call
	wanted.Want = params.Name
	tools, err := s.tools(ctx, &wanted)
	if err != nil {
		s.logError("list tools", err)
		s.audit(ctx, call, Activity{Tool: params.Name, Outcome: OutcomeError, Detail: "the tools could not be listed"})
		return failure(request.ID, CodeInternal, "the tools could not be listed")
	}
	index := slices.IndexFunc(tools, func(t Tool) bool { return t.Name == params.Name })
	if index < 0 {
		s.audit(ctx, call, Activity{Tool: params.Name, Outcome: OutcomeRefused, Detail: "no such tool for this agent"})
		return failure(request.ID, CodeInvalidParams, "unknown tool "+params.Name)
	}
	tool := tools[index]
	result, err := tool.Handler(ctx, call, args)
	// An app's tool names its app and access; a tool that said what it did (Note) adds or overrides them.
	line := Activity{Tool: params.Name, App: tool.App, Action: tool.Access}
	if call != nil {
		if call.note.App != "" {
			line.App = call.note.App
		}
		if call.note.Action != "" {
			line.Action = call.note.Action
		}
		line.Detail = call.note.Detail
		line.Entries = call.note.Entries
	}
	switch {
	case err != nil:
		s.logError("tool "+params.Name, err)
		line.Outcome = OutcomeError
		result = Errorf("%s failed on the box. Try again in a moment.", params.Name)
	case result == nil:
		result = Text("")
		line.Outcome = OutcomeOK
	case result.IsError && result.Refused:
		line.Outcome = OutcomeRefused
		if result.Detail != "" {
			line.Detail = result.Detail
		}
	case result.IsError:
		line.Outcome = OutcomeError
		if result.Detail != "" {
			line.Detail = result.Detail
		}
	default:
		line.Outcome = OutcomeOK
	}
	s.audit(ctx, call, line)
	out := map[string]any{"content": result.Content, "isError": result.IsError}
	if result.Content == nil {
		out["content"] = []Content{}
	}
	if result.Structured != nil {
		out["structuredContent"] = result.Structured
	}
	return success(request.ID, out)
}

func (s *Server) audit(ctx context.Context, call *Call, activity Activity) {
	if call != nil && call.Audit != nil {
		call.Audit(ctx, activity)
	}
}

func (s *Server) logError(what string, err error) {
	if s.Log != nil && !errors.Is(err, context.Canceled) {
		s.Log.Error(what, "error", err)
	}
}
