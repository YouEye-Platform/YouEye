package supportreport

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// limitBuffer keeps at most limit bytes of what is written to it: the first ones, or the last ones with keepTail.
// Writes never fail, so a command keeps running to its end and its exit status is still seen. With keepTail the
// buffer grows to twice the limit and then moves its newest limit bytes to the front, so each byte is copied a bounded
// number of times however much a command prints (a 200 MB journal through a 12 MB tail).
type limitBuffer struct {
	limit    int
	keepTail bool
	buf      []byte
	dropped  int64
}

func (b *limitBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if b.limit <= 0 {
		b.dropped += int64(n)
		return n, nil
	}
	if b.keepTail {
		if len(p) >= b.limit {
			// This write alone fills the tail: what came before it is all dropped.
			b.dropped += int64(len(b.buf) + len(p) - b.limit)
			b.buf = append(b.buf[:0], p[len(p)-b.limit:]...)
			return n, nil
		}
		if len(b.buf)+len(p) > 2*b.limit {
			keep := b.limit - len(p)
			b.dropped += int64(len(b.buf) - keep)
			b.buf = b.buf[:copy(b.buf, b.buf[len(b.buf)-keep:])]
		}
		if b.buf == nil {
			b.buf = make([]byte, 0, min(2*b.limit, 64<<10))
		}
		b.buf = append(b.buf, p...)
		return n, nil
	}
	room := b.limit - len(b.buf)
	if room > len(p) {
		room = len(p)
	}
	if room > 0 {
		b.buf = append(b.buf, p[:room]...)
	}
	b.dropped += int64(len(p) - max(room, 0))
	return n, nil
}

// Bytes returns what the buffer keeps: at most limit bytes, the newest ones with keepTail.
func (b *limitBuffer) Bytes() []byte {
	if b.keepTail && len(b.buf) > b.limit {
		over := len(b.buf) - b.limit
		b.dropped += int64(over)
		b.buf = b.buf[:copy(b.buf, b.buf[over:])]
	}
	return b.buf
}

// Command runs a program and returns its combined output, at most limit bytes (its newest end with keepTail). A
// program that is missing, fails or times out still returns what it printed, with the error.
func Command(ctx context.Context, limit int, keepTail bool, input []byte, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	buf := &limitBuffer{limit: limit, keepTail: keepTail}
	cmd.Stdout = buf
	cmd.Stderr = buf
	if input != nil {
		cmd.Stdin = bytes.NewReader(input)
	}
	cmd.WaitDelay = 2 * time.Second
	err := cmd.Run()
	if err != nil {
		if ctx.Err() != nil {
			err = fmt.Errorf("%s: timed out", name)
		} else {
			err = fmt.Errorf("%s: %w", name, err)
		}
	}
	return buf.Bytes(), err
}

// Commands runs several programs and joins their output under "$ name args" headings. Each command gets its own
// share of limit. A failing command is noted and the next one still runs.
func Commands(ctx context.Context, limit int, cmds ...[]string) ([]byte, error) {
	var out bytes.Buffer
	per := limit
	if len(cmds) > 0 {
		per = limit / len(cmds)
	}
	for _, c := range cmds {
		if len(c) == 0 {
			continue
		}
		fmt.Fprintf(&out, "$ %s\n", strings.Join(c, " "))
		data, err := Command(ctx, per, false, nil, c[0], c[1:]...)
		out.Write(data)
		if len(data) > 0 && data[len(data)-1] != '\n' {
			out.WriteByte('\n')
		}
		if err != nil {
			fmt.Fprintf(&out, "[%v]\n", err)
		}
		out.WriteByte('\n')
		if ctx.Err() != nil {
			return out.Bytes(), ctx.Err()
		}
	}
	return out.Bytes(), nil
}

// ReadFile reads at most limit bytes of a file.
func ReadFile(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}

// JSONFiles reads named JSON files into one object keyed by path; a missing file is noted, not an error. A file that
// is not JSON is kept as text (it is redacted as text later).
func JSONFiles(perFile int64, paths ...string) map[string]any {
	out := map[string]any{}
	for _, p := range paths {
		out[p] = readJSONValue(p, perFile)
	}
	return out
}

func readJSONValue(path string, limit int64) any {
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]any{"missing": true}
		}
		return map[string]any{"error": err.Error()}
	}
	if !info.Mode().IsRegular() {
		return map[string]any{"error": "not a regular file"}
	}
	if info.Size() > limit {
		return map[string]any{"skipped": "too large", "bytes": info.Size(), "modified": info.ModTime().UTC().Format(time.RFC3339)}
	}
	raw, err := ReadFile(path, limit)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	if v, err := decodeJSON(raw); err == nil {
		return v
	}
	return map[string]any{"text": string(raw)}
}

// NewestJSONFiles reads the newest max regular files of a directory (not recursive) whose names end in suffix, each
// at most perFile bytes, newest first, with their modification times.
func NewestJSONFiles(dir, suffix string, max int, perFile int64) map[string]any {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]any{"directory": dir, "missing": true}
		}
		return map[string]any{"directory": dir, "error": err.Error()}
	}
	type item struct {
		name string
		mod  time.Time
	}
	var items []item
	for _, e := range entries {
		if !e.Type().IsRegular() || !strings.HasSuffix(e.Name(), suffix) {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		items = append(items, item{e.Name(), info.ModTime()})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].mod.After(items[j].mod) })
	total := len(items)
	if len(items) > max {
		items = items[:max]
	}
	files := make([]any, 0, len(items))
	for _, it := range items {
		files = append(files, map[string]any{
			"name": it.name, "modified": it.mod.UTC().Format(time.RFC3339),
			"content": readJSONValue(filepath.Join(dir, it.name), perFile),
		})
	}
	return map[string]any{"directory": dir, "count": total, "shown": len(files), "files": files}
}

// Marshal encodes a collector's value; collectors return JSON bytes.
func Marshal(v any) ([]byte, error) {
	return json.Marshal(v)
}
