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
//   - youeye-control and youeye-ui keep their journals 14 days within 128 MB (a journald drop-in, written at every
//     start of the API service and daily, so a box gets it with the Spine update);
//   - Incus's own logs under /var/log/incus (State: /var/log is bound there) keep a size cap per file and per
//     container: Incus never rotates a running container's console.log or lxc.log.

const (
	containerJournalDropIn = "/etc/systemd/journald.conf.d/50-youeye-limits.conf"
	containerJournalLimits = "[Journal]\nSystemMaxUse=128M\nMaxRetentionSec=14day\n"

	incusLogRoot = "/var/log/incus"
	// A log file over incusLogFileCap keeps its last incusLogKeep bytes (from a line start).
	incusLogFileCap = 8 << 20
	incusLogKeep    = 2 << 20
	// A container's directory over incusLogDirCap loses its rotated files (*.old, *.1) first, oldest first.
	incusLogDirCap = 16 << 20
)

var journalLimitedContainers = []string{"youeye-control", "youeye-ui"}

// ensureContainerJournalLimits writes the journald drop-in into each running container that lacks it (or has
// another) and restarts its journald. A stopped container is skipped: the next run gets it.
func ensureContainerJournalLimits(run func(input string, args ...string) ([]byte, error)) {
	script := `set -e
target="$1"
mkdir -p "$(dirname "$target")"
tmp="$target.tmp"
cat > "$tmp"
if cmp -s "$tmp" "$target" 2>/dev/null; then rm -f "$tmp"; echo unchanged; exit 0; fi
chmod 0644 "$tmp"; mv "$tmp" "$target"
systemctl restart systemd-journald
echo applied`
	for _, name := range journalLimitedContainers {
		state, err := run("", "list", name, "--format", "csv", "--columns", "s")
		if err != nil || strings.TrimSpace(string(state)) != "RUNNING" {
			continue
		}
		out, err := run(containerJournalLimits, "exec", name, "--", "sh", "-c", script, "sh", containerJournalDropIn)
		switch {
		case err != nil:
			util.LogError(fmt.Sprintf("journal limits not applied in %s: %v: %s", name, err, strings.TrimSpace(string(out))))
		case strings.Contains(string(out), "applied"):
			util.LogSuccess(fmt.Sprintf("Journal of %s limited to 128 MB and 14 days", name))
		}
	}
}

func incusRun(input string, args ...string) ([]byte, error) {
	return runWithTimeoutInput(60*time.Second, input, "incus", args...)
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
	ensureContainerJournalLimits(incusRun)
	freed, err := capIncusLogs(incusLogRoot, incusLogFileCap, incusLogKeep, incusLogDirCap)
	if err != nil {
		util.LogError("Incus log cap incomplete: " + err.Error())
	}
	if freed > 0 {
		util.LogSuccess(fmt.Sprintf("Incus logs capped: %d bytes freed", freed))
	}
}
