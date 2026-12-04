package releasecache

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// A release notes file (youeye.release-notes.v1) says what changed for box
// owners, one entry per line (X.Y.Z), in every language it was translated
// into. It is published per channel beside the channel's index.json; boxes
// before it never read it, so the release format is unchanged. The format is
// described in docs/release-notes.md; testdata/release-notes.json is shared
// with the Control Panel (control-panel/src/lib/releases/release-notes.ts).
const ReleaseNotesSchema = "youeye.release-notes.v1"

// Limits of a release notes file. Text is counted in characters (runes).
const (
	ReleaseNotesLimit         = 1 << 20
	releaseNotesSummaryLimit  = 400
	releaseNotesEntryLimit    = 300
	releaseNotesEntriesPerKey = 50
	releaseNotesInternalLimit = 100000
)

// ReleaseNotes is read leniently, like the channel index: unknown keys and
// languages are ignored, an invalid line is skipped (Skipped says why), and
// only another schema name (or a file that is no JSON object) makes the file
// unreadable. Lines are ordered newest line first, whatever their order in
// the file.
type ReleaseNotes struct {
	Schema      string             `json:"schema"`
	Channel     string             `json:"channel"`
	PublishedAt string             `json:"published_at"`
	Lines       []ReleaseNotesLine `json:"lines"`
	Skipped     []string           `json:"-"`
}

// ReleaseNotesLine is the notes of one line on one channel. Version and
// Sequence name the newest release of the line on that channel. Notes is
// keyed by language code and always holds "en".
type ReleaseNotesLine struct {
	Line          string               `json:"line"`
	Version       string               `json:"version"`
	Sequence      int64                `json:"sequence"`
	PublishedAt   string               `json:"published_at"`
	InternalCount int                  `json:"internal_count"`
	Notes         map[string]LineNotes `json:"notes"`
}

// LineNotes is one line's notes in one language: plain text, never markup.
type LineNotes struct {
	Summary  string   `json:"summary"`
	New      []string `json:"new"`
	Improved []string `json:"improved"`
	Fixed    []string `json:"fixed"`
}

// A language code: a language (en, pt), optionally a script (zh-Hant) and a
// region (pt-BR, es-419), as the interface languages in shared/languages.json.
var releaseNotesLanguage = regexp.MustCompile(`^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$`)

// ValidReleaseNotesLanguage reports whether code is a language code a release
// notes file may use.
func ValidReleaseNotesLanguage(code string) bool {
	return releaseNotesLanguage.MatchString(code)
}

// ErrInvalidReleaseNotes marks a release notes file that was served but
// cannot be read at all.
var ErrInvalidReleaseNotes = errors.New("invalid release notes")

// ParseReleaseNotes reads a release notes file.
func ParseReleaseNotes(raw []byte) (ReleaseNotes, error) {
	var notes ReleaseNotes
	if len(raw) == 0 || len(raw) > ReleaseNotesLimit {
		return notes, fmt.Errorf("release notes size is invalid")
	}
	var document struct {
		Schema      string            `json:"schema"`
		Channel     string            `json:"channel"`
		PublishedAt string            `json:"published_at"`
		Lines       []json.RawMessage `json:"lines"`
	}
	if err := json.Unmarshal(raw, &document); err != nil {
		return notes, fmt.Errorf("decode release notes: %w", err)
	}
	if document.Schema != ReleaseNotesSchema {
		return notes, fmt.Errorf("unsupported release notes schema")
	}
	if !ValidChannel(document.Channel) {
		return notes, fmt.Errorf("release notes name no known channel")
	}
	published, ok := normalTime(document.PublishedAt)
	if !ok {
		return notes, fmt.Errorf("release notes have no valid published_at")
	}
	notes = ReleaseNotes{Schema: document.Schema, Channel: document.Channel, PublishedAt: published, Lines: []ReleaseNotesLine{}}
	seen := map[string]bool{}
	for i, rawLine := range document.Lines {
		line, skipped, err := parseReleaseNotesLine(rawLine)
		if err == nil && seen[line.Line] {
			err = fmt.Errorf("line %s is listed twice", line.Line)
		}
		if err != nil {
			notes.Skipped = append(notes.Skipped, fmt.Sprintf("entry %d: %v", i+1, err))
			continue
		}
		seen[line.Line] = true
		for _, language := range skipped {
			notes.Skipped = append(notes.Skipped, fmt.Sprintf("line %s: language %q is not valid", line.Line, language))
		}
		notes.Lines = append(notes.Lines, line)
	}
	sort.SliceStable(notes.Lines, func(i, j int) bool { return CompareLines(notes.Lines[i].Line, notes.Lines[j].Line) > 0 })
	return notes, nil
}

// parseReleaseNotesLine validates one line's entry. An invalid language other
// than "en" is dropped and named in skipped; anything wrong with the line
// itself, or with its English notes, fails the line.
func parseReleaseNotesLine(raw json.RawMessage) (line ReleaseNotesLine, skipped []string, err error) {
	var fields struct {
		Line          string                     `json:"line"`
		Version       string                     `json:"version"`
		Sequence      int64                      `json:"sequence"`
		PublishedAt   string                     `json:"published_at"`
		InternalCount *int                       `json:"internal_count"`
		Notes         map[string]json.RawMessage `json:"notes"`
	}
	if err := json.Unmarshal(raw, &fields); err != nil {
		return line, nil, fmt.Errorf("not readable")
	}
	lineOf, ok := LineOfVersion(fields.Version)
	if !ok || lineOf != fields.Line {
		return line, nil, fmt.Errorf("line %q and version %q do not match", fields.Line, fields.Version)
	}
	if fields.Sequence <= 0 || fields.Sequence > 9007199254740991 {
		return line, nil, fmt.Errorf("line %s has no valid sequence", fields.Line)
	}
	published, ok := normalTime(fields.PublishedAt)
	if !ok {
		return line, nil, fmt.Errorf("line %s has no valid published_at", fields.Line)
	}
	internal := 0
	if fields.InternalCount != nil {
		internal = *fields.InternalCount
	}
	if internal < 0 || internal > releaseNotesInternalLimit {
		return line, nil, fmt.Errorf("line %s has an invalid internal_count", fields.Line)
	}
	line = ReleaseNotesLine{Line: fields.Line, Version: fields.Version, Sequence: fields.Sequence, PublishedAt: published,
		InternalCount: internal, Notes: map[string]LineNotes{}}
	for language, rawNotes := range fields.Notes {
		notes, err := parseLineNotes(rawNotes)
		switch {
		case err == nil && ValidReleaseNotesLanguage(language):
			line.Notes[language] = notes
		case language == "en":
			return ReleaseNotesLine{}, nil, fmt.Errorf("line %s: English notes are not valid: %v", fields.Line, err)
		default:
			skipped = append(skipped, language)
		}
	}
	if _, ok := line.Notes["en"]; !ok {
		return ReleaseNotesLine{}, nil, fmt.Errorf("line %s has no English notes", fields.Line)
	}
	sort.Strings(skipped)
	return line, skipped, nil
}

func parseLineNotes(raw json.RawMessage) (LineNotes, error) {
	// Only an object is a language's notes: json.Unmarshal reads null as
	// "nothing to do", which would keep an empty language the Control Panel's
	// reader refuses.
	if trimmed := bytes.TrimSpace(raw); len(trimmed) == 0 || trimmed[0] != '{' {
		return LineNotes{}, fmt.Errorf("not readable")
	}
	var notes LineNotes
	if err := json.Unmarshal(raw, &notes); err != nil {
		return LineNotes{}, fmt.Errorf("not readable")
	}
	if !validNotesText(notes.Summary, releaseNotesSummaryLimit, true) {
		return LineNotes{}, fmt.Errorf("summary is not plain text of at most %d characters", releaseNotesSummaryLimit)
	}
	for _, kind := range []struct {
		name    string
		entries *[]string
	}{{"new", &notes.New}, {"improved", &notes.Improved}, {"fixed", &notes.Fixed}} {
		if len(*kind.entries) > releaseNotesEntriesPerKey {
			return LineNotes{}, fmt.Errorf("%s has more than %d entries", kind.name, releaseNotesEntriesPerKey)
		}
		for _, entry := range *kind.entries {
			if !validNotesText(entry, releaseNotesEntryLimit, false) {
				return LineNotes{}, fmt.Errorf("a %s entry is not plain text of 1 to %d characters", kind.name, releaseNotesEntryLimit)
			}
		}
		if *kind.entries == nil {
			*kind.entries = []string{}
		}
	}
	return notes, nil
}

// normalTime reads an RFC 3339 time and writes it back in UTC with a dot
// fraction, the one form every other reader (the Control Panel's) accepts.
func normalTime(value string) (string, bool) {
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return "", false
	}
	return parsed.UTC().Format(time.RFC3339Nano), true
}

// validNotesText: valid UTF-8, no control characters (one paragraph, no
// line breaks), not only spaces, at most limit characters.
func validNotesText(value string, limit int, mayBeEmpty bool) bool {
	if value == "" {
		return mayBeEmpty
	}
	if !utf8.ValidString(value) || utf8.RuneCountInString(value) > limit || strings.TrimSpace(value) == "" {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// ReleaseNotesURLs lists where the release notes of channel are published for
// a box following repository, in the order to try: beside the channel's
// index, with the official copy on releases.youeye.me first for the official
// public channels (as ChannelIndexURLs).
func ReleaseNotesURLs(repository, channel string) []string {
	urls := []string{}
	if repository == OfficialRepository && (channel == "beta" || channel == "stable") {
		urls = append(urls, OfficialIndexHost+"/v1/notes/"+channel+".json")
	}
	return append(urls, repository+"/releases/download/channel-"+channel+"/notes.json")
}

// ReleaseNotesCopy is the last good release notes file and where it came
// from: the address and its ETag, so the next fetch asks "changed since?".
type ReleaseNotesCopy struct {
	URL  string
	ETag string
	Raw  []byte
}

// FetchReleaseNotes downloads and reads the release notes of
// repository/channel. It tries each address in order. The address of
// previous is asked with If-None-Match when previous has an ETag, and a 304
// answers previous. The error wraps ErrNotFound only when every address
// answered 404 (the channel has no notes); an unreadable file wraps
// ErrInvalidReleaseNotes.
func FetchReleaseNotes(ctx context.Context, client *http.Client, repository, channel string, previous ReleaseNotesCopy) (ReleaseNotes, ReleaseNotesCopy, error) {
	return fetchReleaseNotesFrom(ctx, client, ReleaseNotesURLs(repository, channel), channel, previous)
}

func fetchReleaseNotesFrom(ctx context.Context, client *http.Client, targets []string, channel string, previous ReleaseNotesCopy) (ReleaseNotes, ReleaseNotesCopy, error) {
	if !ValidChannel(channel) {
		return ReleaseNotes{}, ReleaseNotesCopy{}, fmt.Errorf("unknown channel %q", channel)
	}
	var lastErr error
	notFound := 0
	for _, target := range targets {
		etag := ""
		if previous.URL == target && len(previous.Raw) > 0 {
			etag = previous.ETag
		}
		raw, newETag, notModified, err := download(ctx, client, target, ReleaseNotesLimit, etag)
		if err != nil {
			if errors.Is(err, ErrNotFound) {
				notFound++
			} else {
				lastErr = err
			}
			continue
		}
		if notModified {
			raw = previous.Raw
			if newETag == "" {
				newETag = previous.ETag
			}
		}
		notes, err := ParseReleaseNotes(raw)
		if err == nil && notes.Channel != channel {
			err = fmt.Errorf("release notes at %s are for channel %s", target, notes.Channel)
		}
		if err != nil {
			lastErr = fmt.Errorf("%w at %s: %v", ErrInvalidReleaseNotes, target, err)
			continue
		}
		return notes, ReleaseNotesCopy{URL: target, ETag: newETag, Raw: raw}, nil
	}
	if lastErr == nil && notFound > 0 {
		return ReleaseNotes{}, ReleaseNotesCopy{}, fmt.Errorf("%w: channel %s has no release notes", ErrNotFound, channel)
	}
	if lastErr == nil {
		lastErr = errors.New("no address for the release notes")
	}
	return ReleaseNotes{}, ReleaseNotesCopy{}, lastErr
}
