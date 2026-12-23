package cmd

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"

	"gopkg.in/yaml.v3"
)

// appLogsDataRoot holds each app's private folder (app-<id>/), with the secrets YouEye generated for it (secrets/),
// the values the owner typed for it (inputs/) and its install record (install.json).
var appLogsDataRoot = "/var/lib/youeye"

// appLogsPSQL asks a platform database (youeye_ui for the app's declared inputs, youeye_id for its sign-in client),
// briefly: the logs are read even when the database does not answer.
var appLogsPSQL = func(ctx context.Context, database, query string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return supportPSQLQuery(ctx, database, query)
}

// The most an app's stored values may take: files in a folder, bytes of one file, lines of one value, and all the
// forms looked for together.
const (
	storedValueFiles = 200
	storedValueBytes = 64 << 10
	storedValueLines = 50
	storedValueForms = 4000
	storedValueTotal = 2 << 20
	// A stored value shorter than this is not looked for (it would match ordinary text).
	storedValueMin = 6
)

var (
	storedValueAppID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	storedValueName  = regexp.MustCompile(`^[A-Za-z0-9._-]{1,100}$`)
)

// errClientSecretUnread: the app has a sign-in client whose secret could not be read, so its logs cannot be shown
// with that secret removed.
var errClientSecretUnread = errors.New("the app's sign-in secret could not be read from YouEye ID to remove it from the logs; try again in a moment")

// appStoredValues reads the values an app's logs must never show, whatever shape the app prints them in: its
// sign-in client's secret, the secrets YouEye generated for it (secrets/) and the owner's values for the inputs its
// installed manifest marks secret (inputs/; plain ones such as a folder or an address stay readable; when the
// manifest cannot be read, every input counts as secret). Only regular files are read (no links), each at most
// 64 KiB; a value of several lines is looked for whole and line by line. A file that cannot be read gives nothing
// (the shape passes still run); a sign-in client whose secret cannot be read is an error, since that secret has no
// other copy here.
func appStoredValues(ctx context.Context, appID string) ([]string, error) {
	if !storedValueAppID.MatchString(appID) {
		return nil, nil
	}
	var values storedValueSet
	app := filepath.Join(appLogsDataRoot, "app-"+appID)
	// The client secret first, so the limits below never leave it out.
	secret, err := appClientSecret(ctx, app)
	if err != nil {
		return nil, err
	}
	values.add(secret)
	plain := appPlainInputs(ctx, appID)
	for _, folder := range []string{"secrets", "inputs"} {
		dir := filepath.Join(app, folder)
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		if len(entries) > storedValueFiles {
			entries = entries[:storedValueFiles]
		}
		for _, entry := range entries {
			if !entry.Type().IsRegular() || (folder == "inputs" && plain[entry.Name()]) {
				continue
			}
			if value, ok := readStoredValue(filepath.Join(dir, entry.Name())); ok {
				values.add(value)
			}
		}
	}
	return values.forms(), nil
}

// lastLine: psql's answer without what it wrote before it (a server WARNING shares the output).
func lastLine(out string) string {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}

// appPlainInputs: the names of the inputs the app's installed manifest does not mark secret (nil when unknown). It
// reads the frozen copy the Control Panel registered at install or update (the app's own YAML document), never the
// manifest an app may serve itself.
func appPlainInputs(ctx context.Context, appID string) map[string]bool {
	out, err := appLogsPSQL(ctx, "youeye_ui", `SELECT to_json(manifest::jsonb->'frozen'->>'manifest') FROM apps WHERE id='`+appID+`'`)
	if err != nil {
		return nil
	}
	var document string
	if json.Unmarshal([]byte(lastLine(out)), &document) != nil || document == "" {
		return nil
	}
	var app struct {
		Inputs map[string]struct {
			Secret bool `yaml:"secret"`
		} `yaml:"inputs"`
	}
	if yaml.Unmarshal([]byte(document), &app) != nil {
		return nil
	}
	plain := map[string]bool{}
	for name, input := range app.Inputs {
		if !input.Secret {
			plain[name] = true
		}
	}
	return plain
}

// appClientSecret: the secret of the app's sign-in client at YouEye ID (install.json's client), "" when it has none;
// an error when it has one and YouEye ID does not answer (asked twice).
func appClientSecret(ctx context.Context, app string) (string, error) {
	record := filepath.Join(app, "install.json")
	raw, ok := readStoredValue(record)
	if !ok {
		if _, err := os.Lstat(record); errors.Is(err, os.ErrNotExist) {
			return "", nil // no install record: no sign-in client
		}
		return "", errClientSecretUnread // a record that cannot be read may name one
	}
	var meta struct {
		ClientID string `json:"ssoClientId"`
		Slug     string `json:"ssoSlug"`
	}
	if json.Unmarshal([]byte(raw), &meta) != nil {
		return "", errClientSecretUnread
	}
	client := meta.ClientID
	if client == "" {
		client = meta.Slug
	}
	if client == "" {
		return "", nil
	}
	if !storedValueName.MatchString(client) {
		return "", errClientSecretUnread
	}
	query := `SELECT to_json(coalesce(client_secret, '')) FROM identity_clients WHERE client_id='` + client + `'`
	for try := 0; try < 2; try++ {
		out, err := appLogsPSQL(ctx, "youeye_id", query)
		if err != nil {
			continue
		}
		if strings.TrimSpace(out) == "" {
			return "", nil // no such client (any more)
		}
		var secret string
		if json.Unmarshal([]byte(lastLine(out)), &secret) == nil {
			return secret, nil
		}
	}
	return "", errClientSecretUnread
}

func readStoredValue(path string) (string, bool) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", false
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	data, err := io.ReadAll(io.LimitReader(file, storedValueBytes+1))
	if err != nil || len(data) > storedValueBytes {
		return "", false
	}
	return string(data), true
}

// storedValueSet collects the forms of the stored values an app may print: as stored, and as written into an
// address, a query or a JSON string, or encoded whole as base64.
type storedValueSet struct {
	seen  map[string]bool
	list  []string
	total int
}

func (s *storedValueSet) put(form string) {
	if len(form) < storedValueMin || s.seen[form] || len(s.list) >= storedValueForms || s.total+len(form) > storedValueTotal {
		return
	}
	if s.seen == nil {
		s.seen = map[string]bool{}
	}
	s.seen[form] = true
	s.list = append(s.list, form)
	s.total += len(form)
}

func (s *storedValueSet) add(value string) {
	value = strings.TrimSpace(value)
	if len(value) < storedValueMin {
		return
	}
	s.addForms(value)
	if strings.Contains(value, "\n") {
		for i, line := range strings.Split(value, "\n") {
			if i >= storedValueLines {
				break
			}
			if line = strings.TrimSpace(line); len(line) >= storedValueMin {
				s.addForms(line)
			}
		}
	}
}

func (s *storedValueSet) addForms(value string) {
	s.put(value)
	escaped := []string{url.QueryEscape(value), url.PathEscape(value)}
	// postgres://user:<value>@host: the user-info form escapes ":" but keeps "+".
	if user := url.UserPassword("u", value).String(); strings.HasPrefix(user, "u:") {
		escaped = append(escaped, user[len("u:"):])
	}
	for _, form := range escaped {
		s.put(form)
		s.put(lowerPercentHex(form))
	}
	// Inside a JSON string, also with "/" written as "\/" (PHP), and as base64 on its own (a config blob).
	if quoted, err := json.Marshal(value); err == nil {
		form := string(quoted[1 : len(quoted)-1])
		s.put(form)
		s.put(strings.ReplaceAll(form, "/", `\/`))
	}
	s.put(base64.StdEncoding.EncodeToString([]byte(value)))
	s.put(base64.RawURLEncoding.EncodeToString([]byte(value)))
}

// forms: longest first (a value that holds another is removed whole).
func (s *storedValueSet) forms() []string {
	sort.SliceStable(s.list, func(i, j int) bool { return len(s.list[i]) > len(s.list[j]) })
	return s.list
}

var percentHex = regexp.MustCompile(`%[0-9A-F]{2}`)

func lowerPercentHex(form string) string {
	return percentHex.ReplaceAllStringFunc(form, strings.ToLower)
}

// removeStoredValues replaces every place a stored value appears in text with the removed-secret marker, before any
// shape pass (so none of them takes a part of a value and leaves the rest). Values that overlap in the text are
// removed as one stretch, so none leaves a part of another.
func removeStoredValues(text string, values []string) string {
	if len(values) == 0 || len(text) < storedValueMin {
		return text
	}
	spans, ok := storedValueSpansOnePass(text, values)
	if !ok {
		spans = storedValueSpansEach(text, values)
	}
	if len(spans) == 0 {
		return text
	}
	var out strings.Builder
	pos, start, end := 0, spans[0][0], spans[0][1]
	for _, span := range spans[1:] {
		if span[0] <= end {
			end = max(end, span[1])
			continue
		}
		out.WriteString(text[pos:start])
		out.WriteString(removedSecret)
		pos, start, end = end, span[0], span[1]
	}
	out.WriteString(text[pos:start])
	out.WriteString(removedSecret)
	out.WriteString(text[end:])
	return out.String()
}

// storedValueSpansOnePass finds the values in one pass over the text, each place looked up by its first bytes (every
// form is at least storedValueMin long; longest first, so the first match at a place is the longest). The spans come
// in order. A value that repeats its own start (a run of one letter) can make each place costly: past a budget of
// bytes compared whole it gives up (false), and the values are looked for one by one instead.
func storedValueSpansOnePass(text string, values []string) ([][2]int, bool) {
	byStart := make(map[string][]string, len(values))
	for _, value := range values {
		if len(value) >= storedValueMin {
			byStart[value[:storedValueMin]] = append(byStart[value[:storedValueMin]], value)
		}
	}
	budget := 64*len(text) + storedValueTotal
	var spans [][2]int
	for i := 0; i+storedValueMin <= len(text); i++ {
		for _, value := range byStart[text[i:i+storedValueMin]] {
			// Its last bytes first (cheap); only a value whose both ends fit is compared whole, and counted.
			if i+len(value) > len(text) || text[i+len(value)-storedValueMin:i+len(value)] != value[len(value)-storedValueMin:] {
				continue
			}
			if budget -= len(value); budget < 0 {
				return nil, false
			}
			if text[i:i+len(value)] == value {
				spans = append(spans, [2]int{i, i + len(value)})
				break
			}
		}
	}
	return spans, true
}

// storedValueSpansEach looks for each value on its own (strings.Index, linear in the text whatever the value).
func storedValueSpansEach(text string, values []string) [][2]int {
	var spans [][2]int
	for _, value := range values {
		for from := 0; from < len(text); {
			at := strings.Index(text[from:], value)
			if at < 0 {
				break
			}
			spans = append(spans, [2]int{from + at, from + at + len(value)})
			from += at + 1
		}
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i][0] < spans[j][0] })
	return spans
}
