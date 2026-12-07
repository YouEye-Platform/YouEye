package supportreport

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
)

// Schema names the report's manifest format. It only ever grows: new files and new fields are added, nothing is
// renamed or removed, so every older reader still reads it.
const (
	Schema          = "youeye.support-report.v1"
	RedactionSchema = "youeye.support-report.redaction.v1"

	// DefaultTotalCap bounds the report's content (before compression), so the .tar.gz is always smaller.
	DefaultTotalCap int64 = 20 << 20
	// DefaultSectionCap is a section's cap when it names none.
	DefaultSectionCap int64 = 1 << 20
)

// Kinds of section content.
const (
	KindJSON = "json"
	KindText = "text"
)

// Section is one file of the report and how to collect it.
type Section struct {
	Path  string // inside the archive, e.g. "logs/host-youeye-warnings.txt"
	Title string // what it holds, in plain words (shown in the preview)
	Kind  string // KindJSON or KindText
	Cap   int64  // the most this file may hold after redaction
	// KeepTail keeps the end of a text that is too long (logs: the newest lines); otherwise its beginning.
	KeepTail bool
	// Collect returns the raw content. It should bound what it reads (Limit); the builder bounds it again.
	Collect func(ctx context.Context) ([]byte, error)
}

// Options tune a build.
type Options struct {
	TotalCap       int64
	SectionTimeout time.Duration
	Parallel       int
	Generator      string // "cli" or "api"
	SpineVersion   string
	Now            func() time.Time
	// Teach tells the redactor the box's own identities (accounts, emails, its domain, its Names address) before any
	// file is redacted. It runs once, after collection.
	Teach func(ctx context.Context, r *Redactor)
	// Redactor replaces the per-report redactor (tests).
	Redactor *Redactor
}

// FileInfo describes one file in the manifest.
type FileInfo struct {
	Path          string `json:"path"`
	Title         string `json:"title"`
	Bytes         int64  `json:"bytes"`
	OriginalBytes int64  `json:"original_bytes"`
	Truncated     bool   `json:"truncated"`
	Error         string `json:"error,omitempty"`
	DurationMS    int64  `json:"duration_ms"`
}

// Manifest is manifest.json, the report's table of contents.
type Manifest struct {
	Schema       string     `json:"schema"`
	GeneratedAt  string     `json:"generated_at"`
	Generator    string     `json:"generator"`
	SpineVersion string     `json:"spine_version,omitempty"`
	TotalCap     int64      `json:"total_cap_bytes"`
	TotalBytes   int64      `json:"total_bytes"`
	Truncated    bool       `json:"truncated"`
	DurationMS   int64      `json:"duration_ms"`
	Files        []FileInfo `json:"files"`
	Notes        []string   `json:"notes"`
}

// Redaction is redaction.json: what was removed, counted, never the values.
type Redaction struct {
	Schema     string         `json:"schema"`
	Replaced   map[string]int `json:"replaced"`
	KnownTerms map[string]int `json:"known_terms"`
	Rules      []string       `json:"rules"`
}

// File is one redacted file of a built report.
type File struct {
	Path string
	Data []byte
}

// Report is a built report, held in memory until written.
type Report struct {
	Manifest  Manifest
	Redaction Redaction
	Files     []File
}

// RedactionRules describes, for redaction.json and the preview, what the report hides.
var RedactionRules = []string{
	"Passwords, tokens, keys, cookies, certificates and private keys are removed (fields by name, and in free text: PEM blocks, JWTs, Bearer/Basic credentials, hqk_/ghp_-style tokens, name=value secrets, secret options such as --password x, every cookie value, session ids, OAuth code/state values, user:password@ in URLs).",
	"Usernames (also a name typed at a failed sign-in), emails, people's names, SSH public keys and their comments, the box's domain, its Names address and other host names become <kind:hash> tokens. The hash is salted with a random value that exists only while the report is built, so a token is the same across one report's files and cannot be matched across reports or reversed.",
	"IP addresses keep only their class (private, public, link-local, cgnat) and a hash; loopback addresses stay. MAC addresses, disk serials (also inside /dev/disk/by-id names) and machine ids are hashed.",
	"App logs, app data, DNS queries, files and mail are never collected.",
}

type collected struct {
	sec      Section
	raw      []byte
	err      error
	duration time.Duration
}

// Build collects every section, teaches the redactor, redacts, and applies the caps. It never fails because one
// section failed: that file holds the (redacted) error instead.
func Build(ctx context.Context, sections []Section, opt Options) (*Report, error) {
	if opt.TotalCap <= 0 {
		opt.TotalCap = DefaultTotalCap
	}
	if opt.SectionTimeout <= 0 {
		opt.SectionTimeout = 25 * time.Second
	}
	if opt.Parallel <= 0 {
		opt.Parallel = 4
	}
	if opt.Now == nil {
		opt.Now = time.Now
	}
	red := opt.Redactor
	if red == nil {
		red = NewRedactor()
	}
	started := opt.Now()
	seen := map[string]bool{}
	for _, sec := range sections {
		if sec.Path == "" || seen[sec.Path] || sec.Path == "manifest.json" || sec.Path == "redaction.json" {
			return nil, fmt.Errorf("support report: invalid or repeated section path %q", sec.Path)
		}
		seen[sec.Path] = true
	}

	results := make([]collected, len(sections))
	sem := make(chan struct{}, opt.Parallel)
	var wg sync.WaitGroup
	for i, sec := range sections {
		wg.Add(1)
		go func(i int, sec Section) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[i] = collectOne(ctx, sec, opt.SectionTimeout)
		}(i, sec)
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	// Learn every identity first, so a value met in one file is hidden in all of them.
	if opt.Teach != nil {
		opt.Teach(ctx, red)
	}
	decoded := make([]any, len(results))
	for i, res := range results {
		if res.sec.Kind == KindJSON && res.err == nil && len(res.raw) > 0 {
			if v, err := decodeJSON(res.raw); err == nil {
				decoded[i] = v
				red.Learn(v)
			}
		}
	}

	rep := &Report{Manifest: Manifest{
		Schema: Schema, GeneratedAt: started.UTC().Format(time.RFC3339), Generator: opt.Generator,
		SpineVersion: opt.SpineVersion, TotalCap: opt.TotalCap, Notes: []string{},
	}}
	// Room for manifest.json, redaction.json and README.txt.
	budget := opt.TotalCap - 64<<10
	for i, res := range results {
		data, original := redactOne(red, res, decoded[i])
		limit := res.sec.Cap
		if limit <= 0 {
			limit = DefaultSectionCap
		}
		if limit > budget {
			limit = budget
		}
		truncated := false
		if int64(len(data)) > limit {
			data = cut(data, limit, res.sec)
			truncated = true
		}
		if int64(len(data)) > budget {
			data = data[:0]
			truncated = true
		}
		budget -= int64(len(data))
		info := FileInfo{
			Path: res.sec.Path, Title: res.sec.Title, Bytes: int64(len(data)), OriginalBytes: original,
			Truncated: truncated, DurationMS: res.duration.Milliseconds(),
		}
		if res.err != nil {
			info.Error = red.Text(res.err.Error())
		}
		if truncated {
			rep.Manifest.Truncated = true
		}
		rep.Manifest.TotalBytes += info.Bytes
		rep.Manifest.Files = append(rep.Manifest.Files, info)
		rep.Files = append(rep.Files, File{Path: res.sec.Path, Data: data})
	}
	if rep.Manifest.Truncated {
		rep.Manifest.Notes = append(rep.Manifest.Notes, "Some files were cut to stay within the report's size caps; each cut file says where.")
	}
	rep.Manifest.DurationMS = opt.Now().Sub(started).Milliseconds()
	rep.Redaction = Redaction{Schema: RedactionSchema, Replaced: red.Counts(), KnownTerms: red.TermCounts(), Rules: RedactionRules}
	return rep, nil
}

func collectOne(ctx context.Context, sec Section, timeout time.Duration) (res collected) {
	res.sec = sec
	start := time.Now()
	defer func() {
		res.duration = time.Since(start)
		if p := recover(); p != nil {
			res.err = fmt.Errorf("collector failed: %v", p)
		}
	}()
	sctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if sec.Collect == nil {
		res.err = fmt.Errorf("no collector")
		return res
	}
	limit := sec.Cap
	if limit <= 0 {
		limit = DefaultSectionCap
	}
	raw, err := sec.Collect(sctx)
	// Redaction rarely grows text; four times the cap is ample and bounds memory.
	if int64(len(raw)) > 4*limit {
		if sec.KeepTail {
			raw = raw[int64(len(raw))-4*limit:]
		} else {
			raw = raw[:4*limit]
		}
	}
	res.raw, res.err = raw, err
	if err == nil && sctx.Err() != nil {
		res.err = fmt.Errorf("timed out after %s", timeout)
	}
	return res
}

func decodeJSON(raw []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	return v, nil
}

func redactOne(red *Redactor, res collected, decoded any) ([]byte, int64) {
	original := int64(len(res.raw))
	if res.sec.Kind == KindJSON {
		if decoded == nil && len(res.raw) > 0 {
			// Not valid JSON: keep it as (redacted) text inside a JSON wrapper.
			decoded = map[string]any{"unparsed_text": string(res.raw)}
		}
		if decoded == nil {
			decoded = map[string]any{}
		}
		if res.err != nil {
			decoded = map[string]any{"error": res.err.Error(), "partial": decoded}
		}
		out, err := json.MarshalIndent(red.JSON(decoded), "", "  ")
		if err != nil {
			out = []byte(`{"error":"could not encode this section"}`)
		}
		return append(out, '\n'), original
	}
	text := string(res.raw)
	if res.err != nil {
		text += "\n[collector error: " + res.err.Error() + "]\n"
	}
	return []byte(red.Text(text)), original
}

// cut shortens data to limit bytes with a visible mark. Text keeps whole lines; logs keep their newest end. JSON that
// is too long becomes a small JSON object that says so and keeps the beginning as text.
func cut(data []byte, limit int64, sec Section) []byte {
	removed := int64(len(data)) - limit
	if sec.Kind == KindJSON {
		head := int(limit) - 256
		if head < 0 {
			head = 0
		}
		v := map[string]any{
			"truncated":      true,
			"note":           fmt.Sprintf("cut by the report's size cap: %d of %d bytes kept", head, len(data)),
			"original_bytes": len(data),
			"head":           string(data[:head]),
		}
		out, _ := json.MarshalIndent(v, "", "  ")
		if int64(len(out)) > limit {
			out = []byte(`{"truncated":true}`)
		}
		return out
	}
	mark := []byte(fmt.Sprintf("\n[… %d bytes cut here by the report's size cap …]\n", removed))
	room := limit - int64(len(mark))
	if room <= 0 {
		return mark[:min64(int64(len(mark)), limit)]
	}
	if sec.KeepTail {
		keep := data[int64(len(data))-room:]
		if i := bytes.IndexByte(keep, '\n'); i >= 0 && i < len(keep)-1 {
			keep = keep[i+1:]
		}
		return append(mark[1:], keep...)
	}
	keep := data[:room]
	if i := bytes.LastIndexByte(keep, '\n'); i > 0 {
		keep = keep[:i+1]
	}
	return append(keep, mark...)
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

const readme = `YouEye diagnostics report

This file was made on your box when you asked for it. Nothing was sent anywhere.
It holds what YouEye needs to find the cause of a problem: versions, update and install records, boot steps, disk,
Incus and network state, health checks, and warnings and errors from the system's logs.

Before anything was written, personal data and secrets were removed:
%s

manifest.json lists every file, its size, and whether it was cut to fit the size cap.
redaction.json counts what was removed (never the values).
`

// WriteTarGz writes the report as a .tar.gz: README.txt, manifest.json, redaction.json, then the files.
func (rep *Report) WriteTarGz(w io.Writer) error {
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	mod, err := time.Parse(time.RFC3339, rep.Manifest.GeneratedAt)
	if err != nil {
		mod = time.Now()
	}
	add := func(name string, data []byte) error {
		hdr := &tar.Header{Name: "youeye-report/" + name, Mode: 0o644, Size: int64(len(data)), ModTime: mod, Typeflag: tar.TypeReg}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}
	manifest, _ := json.MarshalIndent(rep.Manifest, "", "  ")
	redaction, _ := json.MarshalIndent(rep.Redaction, "", "  ")
	rules := "  - " + strings.Join(RedactionRules, "\n  - ")
	if err := add("README.txt", []byte(fmt.Sprintf(readme, rules))); err != nil {
		return err
	}
	if err := add("manifest.json", append(manifest, '\n')); err != nil {
		return err
	}
	if err := add("redaction.json", append(redaction, '\n')); err != nil {
		return err
	}
	for _, f := range rep.Files {
		if err := add(f.Path, f.Data); err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	return gz.Close()
}

// PreviewFile is one file as the preview shows it.
type PreviewFile struct {
	FileInfo
	Preview          string `json:"preview"`
	PreviewTruncated bool   `json:"preview_truncated"`
}

// Preview is what the Control Panel and `youeye support report --preview` show before a download.
type Preview struct {
	Manifest  Manifest      `json:"manifest"`
	Redaction Redaction     `json:"redaction"`
	Files     []PreviewFile `json:"files"`
}

// Preview returns the report's files with the first perFile bytes of each (whole lines).
func (rep *Report) Preview(perFile int) Preview {
	p := Preview{Manifest: rep.Manifest, Redaction: rep.Redaction}
	byPath := map[string]FileInfo{}
	for _, fi := range rep.Manifest.Files {
		byPath[fi.Path] = fi
	}
	for _, f := range rep.Files {
		pf := PreviewFile{FileInfo: byPath[f.Path]}
		data := f.Data
		if perFile > 0 && len(data) > perFile {
			data = data[:perFile]
			if i := bytes.LastIndexByte(data, '\n'); i > 0 {
				data = data[:i+1]
			}
			pf.PreviewTruncated = true
		}
		pf.Preview = strings.ToValidUTF8(string(data), "?")
		p.Files = append(p.Files, pf)
	}
	return p
}
