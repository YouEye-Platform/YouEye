package logging

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
)

// Levels a journal reader can filter on. Spine's output reaches the journal through systemd's stdout and
// stderr streams, which give every line the unit's level (info) unless the line starts with a syslog priority such as
// "<4>". So `journalctl -p warning` and the diagnostics report saw none of Spine's warnings. Under the journal these
// helpers put the priority in front; on a terminal they print the line as before.

// streamIsJournal reports whether f is the journal stream systemd gave the unit: JOURNAL_STREAM holds its
// "device:inode", and a child process inherits the variable while its stdout may be a pipe its parent parses, so the
// variable alone is not enough (systemd.exec(5)).
var streamIsJournal = func(f *os.File) bool {
	stream := os.Getenv("JOURNAL_STREAM")
	if stream == "" {
		return false
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &st); err != nil {
		return false
	}
	return stream == fmt.Sprintf("%d:%d", st.Dev, st.Ino)
}

// UnderJournal reports whether stdout or stderr is the unit's journal stream.
func UnderJournal() bool { return streamIsJournal(os.Stdout) || streamIsJournal(os.Stderr) }

// Prefix is the syslog priority prefix for level when stdout is the journal stream, else "".
func Prefix(level slog.Level) string { return PrefixFor(os.Stdout, level) }

// PrefixFor is Prefix for the stream f.
func PrefixFor(f *os.File, level slog.Level) string {
	if !streamIsJournal(f) {
		return ""
	}
	switch {
	case level >= slog.LevelError:
		return "<3>"
	case level >= slog.LevelWarn:
		return "<4>"
	case level >= slog.LevelInfo:
		return "<6>"
	default:
		return "<7>"
	}
}

// NewOpID names one operation (a boot convergence, a deployment, a request): kind and 8 random hex digits. Every line
// the operation logs carries it as op=…, so its lines can be found together (journalctl | grep op=deploy-1a2b3c4d).
func NewOpID(kind string) string {
	raw := make([]byte, 4)
	if _, err := rand.Read(raw); err != nil {
		return kind
	}
	return kind + "-" + hex.EncodeToString(raw)
}

var processOp atomic.Value

// SetProcessOp names the operation this whole process runs (`youeye boot first-deploy`, a core update step), so its
// final error line carries it.
func SetProcessOp(op string) { processOp.Store(op) }

// ProcessOp is the operation SetProcessOp named, or "".
func ProcessOp() string {
	if v, ok := processOp.Load().(string); ok {
		return v
	}
	return ""
}

// LevelOf reads a line's level from the words it starts with or holds: "ERROR"/"✗" is an error; "WARNING",
// "Warning:", "failed", "refused", "cannot", "could not" and "did not" are warnings; anything else is info.
func LevelOf(msg string) slog.Level {
	m := strings.TrimSpace(msg)
	upper := strings.ToUpper(m)
	switch {
	case strings.HasPrefix(upper, "ERROR"), strings.HasPrefix(m, "✗"), strings.HasPrefix(upper, "FATAL"):
		return slog.LevelError
	case strings.HasPrefix(upper, "WARN"):
		return slog.LevelWarn
	}
	lower := strings.ToLower(m)
	for _, w := range []string{"failed", "refused", "cannot ", "could not", "did not ", "not reachable", "timed out", "timeout"} {
		if strings.Contains(lower, w) {
			return slog.LevelWarn
		}
	}
	return slog.LevelInfo
}

// out is where Linef writes: stdout at the time of the call (a test may swap it).
var out = func() io.Writer { return os.Stdout }
var outMu sync.Mutex

// Linef prints "[component] message" (and " op=<op>" when op is set) with the line's level (LevelOf) as its journal
// priority. It is the one way Spine's long-running paths (boot convergence, Control Panel restarts, core updates,
// first deployment) write a line.
func Linef(component, op, format string, args ...any) {
	LineAt(LevelOf(fmt.Sprintf(format, args...)), component, op, format, args...)
}

// LineAt is Linef with the level given.
func LineAt(level slog.Level, component, op, format string, args ...any) {
	LineTo(out(), level, component, op, format, args...)
}

// Notef is Linef on stderr: for notices of commands whose stdout is their answer (JSON a caller parses).
func Notef(component, op, format string, args ...any) {
	LineTo(os.Stderr, LevelOf(fmt.Sprintf(format, args...)), component, op, format, args...)
}

// LineTo writes one Linef line to w.
func LineTo(w io.Writer, level slog.Level, component, op, format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	var b strings.Builder
	prefix := ""
	if f, ok := w.(*os.File); ok {
		prefix = PrefixFor(f, level)
	} else if captured {
		prefix = PrefixFor(nil, level)
	}
	for i, line := range strings.Split(strings.TrimRight(msg, "\n"), "\n") {
		b.WriteString(prefix)
		if component != "" {
			b.WriteString("[" + component + "] ")
		}
		b.WriteString(line)
		if i == 0 && op != "" {
			b.WriteString(" op=" + op)
		}
		b.WriteByte('\n')
	}
	outMu.Lock()
	defer outMu.Unlock()
	_, _ = io.WriteString(w, b.String())
}

// journalHandler is slog's handler under the journal: "<P>message key=value …", one line per record (the journal
// adds the time and the unit).
type journalHandler struct {
	w     io.Writer
	level slog.Leveler
	attrs []slog.Attr
	group string
}

func (h *journalHandler) Enabled(_ context.Context, l slog.Level) bool { return l >= h.level.Level() }

func (h *journalHandler) Handle(_ context.Context, r slog.Record) error {
	var b strings.Builder
	if f, ok := h.w.(*os.File); ok {
		b.WriteString(PrefixFor(f, r.Level))
	} else {
		b.WriteString(PrefixFor(nil, r.Level))
	}
	b.WriteString(strings.ReplaceAll(r.Message, "\n", " "))
	write := func(a slog.Attr) {
		if a.Equal(slog.Attr{}) {
			return
		}
		key := a.Key
		if h.group != "" {
			key = h.group + "." + key
		}
		v := a.Value.Resolve().String()
		if strings.ContainsAny(v, " \t\n\"=") {
			v = fmt.Sprintf("%q", v)
		}
		b.WriteString(" " + key + "=" + v)
	}
	for _, a := range h.attrs {
		write(a)
	}
	r.Attrs(func(a slog.Attr) bool { write(a); return true })
	b.WriteByte('\n')
	outMu.Lock()
	defer outMu.Unlock()
	_, err := io.WriteString(h.w, b.String())
	return err
}

func (h *journalHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	n := *h
	n.attrs = append(append([]slog.Attr{}, h.attrs...), attrs...)
	return &n
}

func (h *journalHandler) WithGroup(name string) slog.Handler {
	n := *h
	if n.group != "" {
		name = n.group + "." + name
	}
	n.group = name
	return &n
}

// CaptureLines sends Linef's lines to w as if under the journal, until the returned func is called (for tests in
// other packages).
func CaptureLines(w io.Writer) (restore func()) {
	oldJ, oldOut, oldC := streamIsJournal, out, captured
	streamIsJournal = func(*os.File) bool { return true }
	out = func() io.Writer { return w }
	captured = true
	return func() { streamIsJournal, out, captured = oldJ, oldOut, oldC }
}

// captured: a test sends the lines to a buffer as if it were the journal stream.
var captured bool
