package cmd

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// Bounded evidence. The logs a diagnostics report reads must exist, and must not fill State or Data:
//   - the core containers run one process from their images and have no journal: what they print is their Incus
//     console log (below); the host's journal keeps within its image's limits (the System image's own file);
//   - an archived journal file goes once its newest entry is 14 days old (pruneJournalArchives, daily). Not
//     journald's MaxRetentionSec: that deletes an archived file whole once its *first* entry is 14 days old, and a
//     box updated from an older release has one file that ran for weeks: the first rotation under the new limits
//     would have deleted everything from before the update with it;
//   - Incus's own logs under /var/log/incus (State: /var/log is bound there) keep a size cap per file and per
//     container: Incus never rotates a running container's console.log or lxc.log.

const (
	// An archived journal file whose newest entry is older than this is removed.
	journalArchiveMaxAge = 14 * 24 * time.Hour
	hostJournalRoot      = "/var/log/journal"

	incusLogRoot = "/var/log/incus"
	// A log file over incusLogFileCap keeps its last incusLogKeep bytes (from a line start).
	incusLogFileCap = 8 << 20
	incusLogKeep    = 2 << 20
	// A container's directory over incusLogDirCap loses its rotated files (*.old, *.1) first, oldest first.
	incusLogDirCap = 16 << 20
)

// pruneJournalArchives removes the archived journal files under root (<root>/<machine-id>/<name>@<…>.journal, and
// the .journal~ files journald set aside) whose newest entry is older than maxAge: journald writes an archived file
// no more, so its modification time is its newest entry. The active files (system.journal, user-N.journal) stay.
func pruneJournalArchives(root string, maxAge time.Duration, now time.Time) (int, error) {
	dirs, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	removed := 0
	var firstErr error
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		files, err := os.ReadDir(filepath.Join(root, d.Name()))
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		for _, f := range files {
			name := f.Name()
			if !f.Type().IsRegular() || !strings.Contains(name, "@") ||
				!(strings.HasSuffix(name, ".journal") || strings.HasSuffix(name, ".journal~")) {
				continue
			}
			info, err := f.Info()
			if err != nil || !info.ModTime().Before(now.Add(-maxAge)) {
				continue
			}
			if err := os.Remove(filepath.Join(root, d.Name(), name)); err != nil {
				if firstErr == nil {
					firstErr = err
				}
				continue
			}
			removed++
		}
	}
	return removed, firstErr
}

// capIncusLogs applies the caps under root (/var/log/incus): root's own files and each container's directory.
// It returns how many bytes it freed.
func capIncusLogs(root string, fileCap, keep, dirCap int64) (int64, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	var freed int64
	var firstErr error
	note := func(n int64, err error) {
		freed += n
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	note(capLogDir(root, fileCap, keep, 0))
	for _, e := range entries {
		if e.IsDir() {
			note(capLogDir(filepath.Join(root, e.Name()), fileCap, keep, dirCap))
		}
	}
	return freed, firstErr
}

func isRotatedLog(name string) bool {
	return strings.HasSuffix(name, ".old") || strings.HasSuffix(name, ".1") || strings.HasSuffix(name, ".gz")
}

// capLogDir keeps the tail of each regular file over fileCap and, when dirCap > 0 and the files still add up to more,
// removes rotated files oldest first.
func capLogDir(dir string, fileCap, keep, dirCap int64) (int64, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, err
	}
	var freed, total int64
	var firstErr error
	type rotated struct {
		path string
		size int64
		mod  time.Time
	}
	var old []rotated
	for _, e := range entries {
		if !e.Type().IsRegular() {
			continue
		}
		path := filepath.Join(dir, e.Name())
		info, err := e.Info()
		if err != nil {
			continue
		}
		size := info.Size()
		if size > fileCap {
			n, err := keepLogTail(path, keep)
			if err != nil && firstErr == nil {
				firstErr = err
			}
			freed += n
			size -= n
		}
		total += size
		if isRotatedLog(e.Name()) {
			old = append(old, rotated{path, size, info.ModTime()})
		}
	}
	if dirCap > 0 && total > dirCap {
		sort.Slice(old, func(i, j int) bool { return old[i].mod.Before(old[j].mod) })
		for _, r := range old {
			if total <= dirCap {
				break
			}
			if err := os.Remove(r.path); err != nil {
				if firstErr == nil {
					firstErr = err
				}
				continue
			}
			total -= r.size
			freed += r.size
		}
	}
	return freed, firstErr
}

// keepLogTail cuts path to its last keep bytes (from the first line start in them), in place: the writers (liblxc,
// Incus) append, so they go on at the new end. It returns the bytes freed.
func keepLogTail(path string, keep int64) (int64, error) {
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, err
	}
	size := info.Size()
	if size <= keep {
		return 0, nil
	}
	tail := make([]byte, keep)
	if _, err := f.ReadAt(tail, size-keep); err != nil && err != io.EOF {
		return 0, err
	}
	if i := bytes.IndexByte(tail, '\n'); i >= 0 && i < len(tail)-1 {
		tail = tail[i+1:]
	}
	mark := []byte(fmt.Sprintf("[… %d bytes removed by YouEye's log cap at %s …]\n", size-int64(len(tail)), time.Now().UTC().Format(time.RFC3339)))
	if err := f.Truncate(0); err != nil {
		return 0, err
	}
	if _, err := f.WriteAt(append(mark, tail...), 0); err != nil {
		return 0, err
	}
	return size - int64(len(mark)+len(tail)), nil
}

func runLogRetention() {
	if removed, err := pruneJournalArchives(hostJournalRoot, journalArchiveMaxAge, time.Now()); err != nil {
		util.LogError("old host journal files not all removed: " + err.Error())
	} else if removed > 0 {
		util.LogSuccess(fmt.Sprintf("Removed %d host journal files older than 14 days", removed))
	}
	freed, err := capIncusLogs(incusLogRoot, incusLogFileCap, incusLogKeep, incusLogDirCap)
	if err != nil {
		util.LogError("Incus log cap incomplete: " + err.Error())
	}
	if freed > 0 {
		util.LogSuccess(fmt.Sprintf("Incus logs capped: %d bytes freed", freed))
	}
}
