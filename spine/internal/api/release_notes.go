package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

// Release notes (docs/release-notes.md): Spine fetches the notes.json of the
// channel the box follows, like the channel index, and answers the Control
// Panel from a copy refreshed with the index's TTL, jitter and back-off. The
// last good copy is kept on Data, so the history survives restarts and
// release host outages. The update journal's release_notes field is a
// different, older thing and is not used for this.

// DefaultReleaseNotesPath is where the last good release notes are kept.
const DefaultReleaseNotesPath = "/var/lib/youeye/state/release-notes.json"

// releaseNotesCopySchema names the file at DefaultReleaseNotesPath. Readers
// ignore unknown keys.
const releaseNotesCopySchema = "youeye.release-notes-copy.v1"

// releaseNotesFetchTimeout bounds one fetch of the release notes.
const releaseNotesFetchTimeout = time.Minute

// releaseNotesWait is how long a request with nothing to show yet waits for
// the first fetch (the Control Panel gives up after 15 s). A request that has
// an answer never waits: the fetch runs in the background.
var releaseNotesWait = 10 * time.Second

type releaseNotesCopyFile struct {
	Schema     string          `json:"schema"`
	Repository string          `json:"repository"`
	Channel    string          `json:"channel"`
	FetchedAt  time.Time       `json:"fetched_at"`
	URL        string          `json:"url"`
	ETag       string          `json:"etag,omitempty"`
	Document   json.RawMessage `json:"document"`
}

type releaseNotesCache struct {
	mu     sync.Mutex
	loaded bool // the copy on Data was read
	key    string
	// checked is when the host last answered (notes, not modified, or no
	// notes); zero until it has. expires is when to ask again.
	checked time.Time
	expires time.Time
	// fetched is when the kept copy was downloaded (zero: no copy).
	fetched time.Time
	copy    releasecache.ReleaseNotesCopy
	notes   releasecache.ReleaseNotes
	// After a failure the host is not asked again until retry (30 s,
	// doubling up to 10 minutes).
	failures int
	retry    time.Time
	lastErr  error
	// refreshing is closed when the running fetch ends; nil when none runs.
	refreshing chan struct{}
}

// fetchReleaseNotes reads the release notes of the box's channel; tests
// replace it.
var fetchReleaseNotes = func(ctx context.Context, repository, channel string, previous releasecache.ReleaseNotesCopy) (releasecache.ReleaseNotes, releasecache.ReleaseNotesCopy, error) {
	return releasecache.FetchReleaseNotes(releasecache.LiveDiscovery(ctx), systemupdate.ReleaseHTTPClient(), repository, channel, previous)
}

func (s *Server) releaseNotesFile() string {
	if s.releaseNotesPath != "" {
		return s.releaseNotesPath
	}
	return DefaultReleaseNotesPath
}

// loadReleaseNotesCopy reads the copy kept on Data. A missing, unreadable or
// invalid copy is no copy.
func (s *Server) loadReleaseNotesCopy(c *releaseNotesCache) {
	raw, err := os.ReadFile(s.releaseNotesFile())
	if err != nil {
		return
	}
	var kept releaseNotesCopyFile
	if json.Unmarshal(raw, &kept) != nil || kept.Schema != releaseNotesCopySchema {
		return
	}
	notes, err := releasecache.ParseReleaseNotes(kept.Document)
	if err != nil || notes.Channel != kept.Channel {
		return
	}
	c.key = kept.Repository + "\x00" + kept.Channel
	c.fetched, c.notes = kept.FetchedAt, notes
	c.copy = releasecache.ReleaseNotesCopy{URL: kept.URL, ETag: kept.ETag, Raw: []byte(kept.Document)}
}

func (s *Server) saveReleaseNotesCopy(repository, channel string, c *releaseNotesCache) error {
	raw, err := json.Marshal(releaseNotesCopyFile{Schema: releaseNotesCopySchema, Repository: repository, Channel: channel,
		FetchedAt: c.fetched.UTC(), URL: c.copy.URL, ETag: c.copy.ETag, Document: json.RawMessage(c.copy.Raw)})
	if err != nil {
		return err
	}
	return writeFileAtomic(s.releaseNotesFile(), raw, 0o644)
}

func (s *Server) dropReleaseNotesCopy(c *releaseNotesCache) {
	c.fetched, c.copy, c.notes = time.Time{}, releasecache.ReleaseNotesCopy{}, releasecache.ReleaseNotes{}
	if err := os.Remove(s.releaseNotesFile()); err != nil && !errors.Is(err, os.ErrNotExist) {
		logging.LineAt(slog.LevelWarn, "release-notes", "", "remove the kept copy: %v", err)
	}
}

// handleReleaseNotes answers the release notes of the box's channel (GET
// only), never with an error status: the notes (from the kept copy while the
// host fails or is slow), no lines when the channel has none (a 404 also drops
// the kept copy), or no lines with "unavailable" when the host has not answered
// yet and there is no copy.
func (s *Server) handleReleaseNotes(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	policy, err := systemupdate.LoadReleasePolicy(s.releasePolicyPath())
	if err != nil {
		jsonResponse(w, map[string]any{"lines": []releasecache.ReleaseNotesLine{}, "unavailable": true})
		return
	}
	key := policy.Repository + "\x00" + policy.Channel
	c := &s.releaseNotes
	c.mu.Lock()
	if !c.loaded {
		c.loaded = true
		s.loadReleaseNotesCopy(c)
	}
	if c.key != key {
		// Another channel or repository: the copy belongs to the old one, and
		// a fetch still running for it is ignored when it ends.
		if c.key != "" {
			s.dropReleaseNotesCopy(c)
		}
		c.key, c.checked, c.expires, c.failures, c.retry, c.lastErr, c.refreshing = key, time.Time{}, time.Time{}, 0, time.Time{}, nil, nil
	}
	now := time.Now()
	backingOff := c.lastErr != nil && now.Before(c.retry)
	if (c.checked.IsZero() || !now.Before(c.expires)) && !backingOff && c.refreshing == nil {
		// The fetch runs on its own (it outlives a caller that gives up), one at a time.
		c.refreshing = make(chan struct{})
		go s.refreshReleaseNotes(c, key, policy.Repository, policy.Channel, c.copy, c.refreshing)
	}
	if done := c.refreshing; done != nil && c.fetched.IsZero() && c.checked.IsZero() {
		// Nothing to show yet: wait a little for the host's first answer.
		c.mu.Unlock()
		timer := time.NewTimer(releaseNotesWait)
		select {
		case <-done:
		case <-timer.C:
		case <-r.Context().Done():
		}
		timer.Stop()
		c.mu.Lock()
	}
	answer := map[string]any{"repository": policy.Repository, "channel": policy.Channel, "lines": []releasecache.ReleaseNotesLine{}}
	switch {
	case c.key != key:
		// The channel changed while this request waited.
		answer["unavailable"] = true
	case !c.fetched.IsZero():
		answer["lines"], answer["published_at"], answer["fetched_at"] = c.notes.Lines, c.notes.PublishedAt, c.fetched.UTC().Format(time.RFC3339)
	case c.checked.IsZero():
		answer["unavailable"] = true
	}
	c.mu.Unlock()
	jsonResponse(w, answer)
}

// refreshReleaseNotes fetches the notes of one channel and records the
// outcome, measured from when the fetch ended. done is closed at the end.
func (s *Server) refreshReleaseNotes(c *releaseNotesCache, key, repository, channel string, previous releasecache.ReleaseNotesCopy, done chan struct{}) {
	ctx, cancel := context.WithTimeout(context.Background(), releaseNotesFetchTimeout)
	notes, kept, err := fetchReleaseNotes(ctx, repository, channel, previous)
	cancel()
	c.mu.Lock()
	defer c.mu.Unlock()
	defer close(done)
	if c.refreshing == done {
		c.refreshing = nil
	}
	if c.key != key {
		return // the box follows another channel now
	}
	now := time.Now()
	switch {
	case err == nil:
		changed := string(kept.Raw) != string(c.copy.Raw) || kept.URL != c.copy.URL || kept.ETag != c.copy.ETag
		if changed || c.fetched.IsZero() {
			c.fetched = now
		}
		c.copy, c.notes = kept, notes
		c.checked, c.expires, c.failures, c.lastErr = now, releasecache.NextChannelIndexCheck(now), 0, nil
		if changed {
			if err := s.saveReleaseNotesCopy(repository, channel, c); err != nil {
				logging.LineAt(slog.LevelWarn, "release-notes", "", "keep a copy: %v", err)
			}
		}
	case errors.Is(err, releasecache.ErrNotFound):
		s.dropReleaseNotesCopy(c)
		c.checked, c.expires, c.failures, c.lastErr = now, releasecache.NextChannelIndexCheck(now), 0, nil
	default:
		c.failures++
		delay := 30 * time.Second << min(c.failures-1, 5)
		if delay > 10*time.Minute {
			delay = 10 * time.Minute
		}
		c.lastErr, c.retry = err, now.Add(delay)
		logging.LineAt(slog.LevelWarn, "release-notes", "", "%v", err)
	}
}

// writeFileAtomic replaces path with data through a synced temporary file.
func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	directory := filepath.Dir(path)
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return err
	}
	file, err := os.CreateTemp(directory, ".release-notes-*")
	if err != nil {
		return err
	}
	temporary := file.Name()
	defer os.Remove(temporary)
	if err := file.Chmod(mode); err != nil {
		file.Close()
		return err
	}
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(temporary, path)
}
