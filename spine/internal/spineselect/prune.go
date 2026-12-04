package spineselect

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// PayloadGrace keeps a payload that nothing names yet: `youeye spine adopt`
// stages a payload, then selects it, without the update engine's lock.
const PayloadGrace = time.Hour

// PruneUnselected removes the Spine payloads under root that the selection
// record does not name. It keeps:
//
//   - every digest the raw selection.json holds: both slots, current,
//     previous and trial, entries this Spine cannot read included (another
//     Spine wrote them and may still run them);
//   - keep (the digests of the Spines running now);
//   - a payload directory changed within PayloadGrace;
//   - everything that is not a directory named by a digest (the record,
//     temporary and probe files).
//
// A missing record removes nothing and is no error (the seed runs); a record
// it cannot read removes nothing and is one. It reports how many payloads it
// removed.
func PruneUnselected(root string, now time.Time, keep ...string) (int, error) {
	raw, err := os.ReadFile(filepath.Join(root, selectionFile))
	if os.IsNotExist(err) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var record any
	if json.Unmarshal(raw, &record) != nil {
		return 0, fmt.Errorf("spine selection record is invalid")
	}
	if fields, ok := record.(map[string]any); !ok || fields["schema"] != selectionSchema {
		return 0, fmt.Errorf("spine selection record is invalid")
	}
	named := map[string]bool{}
	for _, digest := range keep {
		named[digest] = true
	}
	// Anywhere in the record, not only under "slots": what a later Spine adds
	// to it is never taken for unused.
	digestsIn(record, named)
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0, err
	}
	removed := 0
	for _, entry := range entries {
		digest := entry.Name()
		if !digestRE.MatchString(digest) || named[digest] || !entry.IsDir() {
			continue
		}
		dir := filepath.Join(root, digest)
		if changedSince(dir, now.Add(-PayloadGrace)) {
			continue
		}
		info, err := os.Lstat(dir)
		if err != nil || !info.IsDir() {
			continue
		}
		if os.RemoveAll(dir) == nil {
			removed++
		}
	}
	return removed, nil
}

// digestsIn adds every string under v that is a digest: the sha256 of each
// entry, whatever shape the rest of the entry has.
func digestsIn(v any, into map[string]bool) {
	switch v := v.(type) {
	case string:
		if digestRE.MatchString(v) {
			into[v] = true
		}
	case []any:
		for _, item := range v {
			digestsIn(item, into)
		}
	case map[string]any:
		for _, item := range v {
			digestsIn(item, into)
		}
	}
}

// changedSince: the payload directory or anything in it was written at or
// after since, or cannot be read.
func changedSince(dir string, since time.Time) bool {
	info, err := os.Lstat(dir)
	if err != nil || !info.ModTime().Before(since) {
		return true
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return true
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil || !info.ModTime().Before(since) {
			return true
		}
	}
	return false
}
