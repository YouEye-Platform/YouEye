package apptools

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

var (
	inputName   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	placeholder = regexp.MustCompile(`\{([^{}]*)\}`)
	digits      = regexp.MustCompile(`^-?[0-9]+$`)
)

// builtinTools are the tools of app's manifest the caller's access allows. want is the tool a call names ("" for a
// list): one that needs more access is there too then, and says so.
func (s *Source) builtinTools(app App, want string) []mcp.Tool {
	if len(app.Tools) == 0 {
		return nil
	}
	base, ok := baseURL(app.URL)
	if !ok {
		s.warn(app.ID, "app tools skipped: the app's address is not usable")
		return nil
	}
	var out []mcp.Tool
	for _, spec := range app.Tools {
		if spec.Access != auth.AppRead && spec.Access != auth.AppChange {
			s.warn(app.ID, "app tool skipped: unknown access", "tool", spec.Name)
			continue
		}
		if spec.Access == auth.AppRead && changes[spec.Method] {
			// PUT, PATCH and DELETE change things, whatever the manifest says: never with read access.
			s.warn(app.ID, "app tool skipped: a read tool with a method that changes things", "tool", spec.Name, "method", spec.Method)
			continue
		}
		name := app.ID + "__" + spec.Name
		if spec.Access == auth.AppChange && app.Access != auth.AppChange {
			if name == want {
				out = append(out, readOnlyTool(name, app))
			}
			continue
		}
		if len(name) > maxToolName || !toolName.MatchString(name) {
			s.warn(app.ID, "app tool skipped: its name is over 64 characters or not plain", "tool", spec.Name)
			continue
		}
		schema, err := inputSchema(spec)
		if err != nil {
			s.warn(app.ID, "app tool skipped", "tool", spec.Name, "error", err)
			continue
		}
		annotations := mcp.ReadOnly()
		if spec.Access == auth.AppChange {
			annotations = mcp.Annotations{ReadOnly: mcp.False, OpenWorld: mcp.False}
		}
		out = append(out, mcp.Tool{
			Name:        name,
			Title:       appName(app) + ": " + strings.ReplaceAll(spec.Name, "_", " "),
			Description: spec.Description,
			InputSchema: schema,
			Annotations: annotations,
			App:         app.ID,
			Access:      spec.Access,
			Handler: func(ctx context.Context, call *mcp.Call, args json.RawMessage) (*mcp.Result, error) {
				return s.callBuiltin(ctx, call.Caller, app, base, spec, args)
			},
		})
	}
	return out
}

// changes are the methods that change things (POST also searches, so it is left to the tool's access).
var changes = map[string]bool{http.MethodPut: true, http.MethodPatch: true, http.MethodDelete: true}

var methods = map[string]bool{http.MethodGet: false, http.MethodHead: false, http.MethodPost: true,
	http.MethodPut: true, http.MethodPatch: true, http.MethodDelete: true}

// inputSchema is the JSON Schema of a tool's inputs; it also checks the tool is one youeye-api can call.
func inputSchema(spec ToolSpec) (json.RawMessage, error) {
	if _, ok := methods[spec.Method]; !ok {
		return nil, fmt.Errorf("method %q", spec.Method)
	}
	if !strings.HasPrefix(spec.Path, "/") || strings.ContainsAny(spec.Path, "?#") {
		return nil, fmt.Errorf("path %q", spec.Path)
	}
	for _, m := range placeholder.FindAllStringSubmatch(spec.Path, -1) {
		if input, ok := spec.Input[m[1]]; !ok || input.In != "path" {
			return nil, fmt.Errorf("path place {%s} has no path input", m[1])
		}
	}
	properties := map[string]any{}
	required := []string{}
	for name, input := range spec.Input {
		if !inputName.MatchString(name) {
			return nil, fmt.Errorf("input name %q", name)
		}
		switch input.Type {
		case "string", "integer", "number", "boolean":
		default:
			return nil, fmt.Errorf("input %s: type %q", name, input.Type)
		}
		switch input.In {
		case "path":
			if !strings.Contains(spec.Path, "{"+name+"}") {
				return nil, fmt.Errorf("path input %s is not in the path", name)
			}
		case "query":
		case "body":
			if !methods[spec.Method] {
				return nil, fmt.Errorf("body input %s on %s", name, spec.Method)
			}
		default:
			return nil, fmt.Errorf("input %s: in %q", name, input.In)
		}
		property := map[string]any{"type": input.Type}
		if input.Description != "" {
			property["description"] = input.Description
		}
		properties[name] = property
		if mustGive(input) {
			required = append(required, name)
		}
	}
	sort.Strings(required)
	schema := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	}
	return json.Marshal(schema)
}

// mustGive says whether an input must be given: a path input always is.
func mustGive(input Input) bool { return input.Required || input.In == "path" }

// value is one checked argument: its text for a path or a query, its JSON for a body.
type value struct {
	text string
	json any
}

// arguments checks the agent's arguments against the tool's inputs exactly; the message says what to fix.
func arguments(spec ToolSpec, args json.RawMessage) (map[string]value, string) {
	names := make([]string, 0, len(spec.Input))
	for name := range spec.Input {
		names = append(names, name)
	}
	sort.Strings(names)
	takes := "This tool takes no arguments."
	if len(names) > 0 {
		takes = "This tool takes: " + strings.Join(names, ", ") + "."
	}
	decoder := json.NewDecoder(bytes.NewReader(args))
	decoder.UseNumber()
	var given map[string]any
	if err := decoder.Decode(&given); err != nil {
		return nil, "The arguments must be a JSON object. " + takes
	}
	out := map[string]value{}
	for name, raw := range given {
		input, ok := spec.Input[name]
		if !ok {
			return nil, fmt.Sprintf("Unknown argument %q. %s", name, takes)
		}
		if raw == nil && !mustGive(input) {
			continue
		}
		v, ok := convert(input.Type, raw)
		if !ok {
			return nil, fmt.Sprintf("Argument %q must be %s.", name, article(input.Type))
		}
		if input.In == "path" && v.text == "" {
			return nil, fmt.Sprintf("Argument %q must not be empty.", name)
		}
		if input.In == "path" && (v.text == "." || v.text == "..") {
			// Escaping leaves dots as they are: an app or a proxy would read them as a step up the path.
			return nil, fmt.Sprintf("Argument %q must not be %q.", name, v.text)
		}
		out[name] = v
	}
	for _, name := range names {
		if _, ok := out[name]; !ok && mustGive(spec.Input[name]) {
			return nil, fmt.Sprintf("Missing argument %q (%s). %s", name, spec.Input[name].Description, takes)
		}
	}
	return out, ""
}

func article(kind string) string {
	switch kind {
	case "integer":
		return "an integer (a whole number)"
	case "boolean":
		return "true or false"
	}
	return "a " + kind
}

// convert checks one argument's JSON type exactly.
func convert(kind string, raw any) (value, bool) {
	switch kind {
	case "string":
		s, ok := raw.(string)
		return value{s, s}, ok
	case "boolean":
		b, ok := raw.(bool)
		return value{strconv.FormatBool(b), b}, ok
	case "integer", "number":
		n, ok := raw.(json.Number)
		if !ok {
			return value{}, false
		}
		text := string(n)
		if !(kind == "integer" && digits.MatchString(text)) {
			f, err := strconv.ParseFloat(text, 64)
			if err != nil || math.IsInf(f, 0) || math.IsNaN(f) || (kind == "integer" && f != math.Trunc(f)) {
				return value{}, false
			}
			text = strconv.FormatFloat(f, 'f', -1, 64)
		}
		return value{text, json.Number(text)}, true
	}
	return value{}, false
}

// callBuiltin calls one manifest tool in the app as the person.
func (s *Source) callBuiltin(ctx context.Context, caller *auth.Caller, app App, base string, spec ToolSpec, args json.RawMessage) (*mcp.Result, error) {
	values, problem := arguments(spec, args)
	if problem != "" {
		return failed("wrong arguments", "%s", problem), nil
	}
	path := placeholder.ReplaceAllStringFunc(spec.Path, func(m string) string {
		return url.PathEscape(values[m[1:len(m)-1]].text)
	})
	query := url.Values{}
	var body map[string]any
	if methods[spec.Method] && (len(spec.Body) > 0 || hasBodyInput(spec)) {
		body = map[string]any{}
	}
	for input, v := range values {
		switch spec.Input[input].In {
		case "query":
			query.Set(input, v.text)
		case "body":
			body[input] = v.json
		}
	}
	// The manifest's fixed values win over an argument of the same name.
	for k, v := range spec.Query {
		query.Set(k, v)
	}
	for k, v := range spec.Body {
		if body != nil {
			body[k] = v
		}
	}
	target := base + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(raw)
	}
	key, refusal, err := s.credential(ctx, caller, app)
	if refusal != nil || err != nil {
		return refusal, err
	}
	var request *http.Request
	if reader != nil {
		request, err = http.NewRequestWithContext(ctx, spec.Method, target, reader)
	} else {
		request, err = http.NewRequestWithContext(ctx, spec.Method, target, nil)
	}
	if err != nil {
		return nil, err
	}
	if reader != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	request.Header.Set("Accept", "application/json, */*;q=0.8")
	request.Header.Set("User-Agent", "youeye-api/"+s.version)
	request.Header.Set(key.name, key.value)
	response, err := s.http.Do(request)
	if err != nil {
		return nil, fmt.Errorf("%s %s: %w", app.ID, spec.Name, err)
	}
	defer response.Body.Close()
	data, cut, err := read(response.Body)
	if err != nil {
		return nil, fmt.Errorf("%s %s: %w", app.ID, spec.Name, err)
	}
	return answer(app, response, data, cut), nil
}

func hasBodyInput(spec ToolSpec) bool {
	for _, input := range spec.Input {
		if input.In == "body" {
			return true
		}
	}
	return false
}

// answer turns the app's HTTP answer into the tool's result.
func answer(app App, response *http.Response, data []byte, cut bool) *mcp.Result {
	name := appName(app)
	status := response.StatusCode
	switch {
	case status >= 200 && status < 300:
		return text(name, response, data, cut)
	case status >= 300 && status < 400:
		return redirected(name, status)
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return refusedKey(app, status)
	case status == http.StatusNotFound:
		return failed(fmt.Sprintf("%s answered 404", name), "%s found nothing there (404): %s", name, snippet(data, 200))
	}
	return failed(fmt.Sprintf("%s answered %d", name, status), "%s answered %d: %s", name, status, snippet(data, maxSnippet))
}

// text is a 2xx body as the model reads it: compact JSON, or the text, cut at 100 KiB.
func text(name string, response *http.Response, data []byte, cut bool) *mcp.Result {
	if len(bytes.TrimSpace(data)) == 0 {
		return mcp.Text(fmt.Sprintf("%s answered %d with nothing more.", name, response.StatusCode))
	}
	if !cut && json.Valid(data) {
		var compact bytes.Buffer
		if json.Compact(&compact, data) == nil {
			data = compact.Bytes()
		}
	}
	if !utf8.Valid(data) && !cut {
		return mcp.Text(fmt.Sprintf("%s answered %d bytes of %s, which is not text.", name, len(data),
			strings.TrimSpace(response.Header.Get("Content-Type"))))
	}
	if !cut && len(data) <= maxText {
		return mcp.Text(string(data))
	}
	size := fmt.Sprintf("%d bytes", len(data))
	if cut {
		size = "over 4 MiB"
	}
	end := maxText
	for end > 0 && !utf8.RuneStart(data[end]) {
		end--
	}
	body := strings.ToValidUTF8(string(data[:end]), "?")
	return mcp.Text(body + fmt.Sprintf("\n[Cut here: %s answered %s and only the first 100 KiB are shown. "+
		"Ask for less: use the tool's filters, a smaller page or a narrower search.]", name, size))
}
