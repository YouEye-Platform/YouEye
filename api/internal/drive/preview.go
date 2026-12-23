package drive

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const previewQuota = 4 << 30

type previewCache struct {
	dir       string
	mu        sync.Mutex
	roots     map[string]bool
	slots     chan struct{}
	admitted  chan struct{}
	nextSweep time.Time
	volume    bool // dir is a volume of its own; while it isn't mounted, nothing is written in its place
	wait      time.Duration
}

const (
	// A worker stops itself, with its decoder, after this long at work. Waiting for its turn (takeTurn) doesn't count.
	previewLimit = 15 * time.Second
	// The most a request waits for its worker: another one's big picture first, then its own.
	previewWait = 40 * time.Second
	// How long a file without a picture (a song without a cover, a broken photo) isn't tried again, and one whose
	// worker was stopped (out of time or memory), which may well have one.
	previewRetry = time.Hour
	previewPause = 5 * time.Minute
	// The worker's exit status for a file without a picture.
	exitNoPicture = 3
)

type previewResult int

const (
	previewMade previewResult = iota
	previewNone
	previewStopped
	previewBusy
)

// markFailed keeps the file from being tried again for a while. The mark's age says when it ends.
func markFailed(name string, pause time.Duration) {
	mark := name + ".none"
	if os.WriteFile(mark, nil, 0600) == nil {
		at := time.Now().Add(pause - previewRetry)
		_ = os.Chtimes(mark, at, at)
	}
}

func previewFailed(name string) bool {
	info, err := os.Stat(name + ".none")
	return err == nil && time.Since(info.ModTime()) < previewRetry
}

func (c *previewCache) mounted() bool {
	if !c.volume {
		return true
	}
	var dir, parent unix.Stat_t
	return unix.Stat(c.dir, &dir) == nil && unix.Stat(filepath.Dir(c.dir), &parent) == nil && dir.Dev != parent.Dev
}

func previewHash(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }

// configure keeps the caches of the volumes in the config: one for each Home and each household space (its Library
// folders share it), by the file's path there.
func (c *previewCache) configure(cfg *Config) {
	if c.dir == "" {
		return
	}
	roots := map[string]bool{}
	for _, p := range cfg.People {
		if p.Home {
			roots[previewHash(HomePath(p.ID))] = true
		}
	}
	for _, shared := range cfg.Shared {
		roots[previewHash(SharedPath(shared.Group))] = true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.slots == nil {
		c.slots = make(chan struct{}, 2)
		c.admitted = make(chan struct{}, 66)
	}
	c.roots = roots
	items, _ := os.ReadDir(c.dir)
	for _, item := range items {
		if item.IsDir() && len(item.Name()) == 64 && !roots[item.Name()] {
			_ = os.RemoveAll(filepath.Join(c.dir, item.Name()))
		}
	}
}

// os.Root confines a path to a place. Also refuse links *within* that place,
// including links in intermediate directories, in the same open as the file.
func openPreview(t target) (*os.File, error) {
	dir, err := t.root.root.Open(".")
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	fd, err := unix.Openat2(int(dir.Fd()), t.rel, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NONBLOCK,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), t.rel)
	if t.root.sole != nil {
		if info, err := f.Stat(); err != nil || !os.SameFile(info, t.root.sole) {
			f.Close()
			return nil, os.ErrNotExist
		}
	}
	return f, nil
}

func (d *Drive) handleThumbnail(w http.ResponseWriter, r *http.Request) {
	missing := func() { writeJSON(w, 404, map[string]string{"error": "no_thumbnail"}) }
	busy := func() {
		w.Header().Set("Retry-After", "2")
		writeJSON(w, 503, map[string]string{"error": "busy"})
	}
	q := r.URL.Query()
	size := q.Get("size")
	if thumbEdge(size) == 0 {
		d.fail(w, errBadRequest)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	t, err := resolve(fsys, q.Get("path"))
	ext := strings.ToLower(filepath.Ext(t.rel))
	if err != nil || thumbKind(ext) == "" {
		missing()
		return
	}
	f, err := openPreview(t)
	if err != nil {
		missing()
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 200<<20 || ((ext == ".heic" || ext == ".heif") && info.Size() > 64<<20) {
		missing()
		return
	}
	root := previewHash(t.root.volume)
	key := previewHash(fmt.Sprintf("%s\x00%s\x00%d:%d:%s", root, t.root.stored(t.rel), info.Size(), info.ModTime().UnixNano(), size))
	c := &d.previews
	dir := filepath.Join(c.dir, root)
	name := filepath.Join(dir, key+".jpg")
	if c.dir == "" {
		missing()
		return
	}
	if servePreview(w, r, name) {
		return
	}
	if previewFailed(name) {
		missing()
		return
	}
	select {
	case c.admitted <- struct{}{}:
	default:
		busy()
		return
	}
	select {
	case c.slots <- struct{}{}:
	case <-r.Context().Done():
		<-c.admitted
		return
	}
	result := d.makePreview(r.Context(), f, info, root, name, ext, size)
	<-c.slots
	<-c.admitted
	if result == previewBusy {
		busy()
	} else if result != previewMade || !servePreview(w, r, name) {
		missing()
	}
}

// A slow client never holds a worker while reading its answer.
func (d *Drive) makePreview(parent context.Context, f *os.File, info os.FileInfo, root, name, ext, size string) previewResult {
	if _, err := os.Stat(name); err == nil {
		return previewMade
	}
	c := &d.previews
	if previewFailed(name) || !c.mounted() {
		return previewNone
	}
	dir := filepath.Dir(name)
	c.maybeSweep()
	c.mu.Lock()
	var err error
	allowed := c.roots[root]
	if allowed {
		err = os.MkdirAll(dir, 0700)
	}
	c.mu.Unlock()
	if !allowed || err != nil {
		return previewNone
	}
	tmp, err := os.CreateTemp(dir, ".building-")
	if err != nil {
		return previewNone
	}
	defer os.Remove(tmp.Name())
	ctx, cancel := context.WithTimeout(parent, c.wait)
	defer cancel()
	result := d.proc.preview(ctx, f, tmp, "/proc/self/exe", "drive", "thumbnail", ext, size)
	closeErr := tmp.Close()
	switch result {
	case previewNone:
		markFailed(name, previewRetry)
	case previewStopped:
		markFailed(name, previewPause)
	}
	if result != previewMade {
		return result
	}
	after, err := f.Stat()
	if closeErr != nil || err != nil || after.Size() != info.Size() || !after.ModTime().Equal(info.ModTime()) || os.Rename(tmp.Name(), name) != nil {
		return previewNone
	}
	return previewMade
}

func (p *Processes) preview(ctx context.Context, input, output *os.File, path string, args ...string) previewResult {
	pid, done, err := p.start(path, args, input, output, nil, os.Environ(), true)
	if err != nil {
		return previewBusy
	}
	select {
	case status := <-done:
		switch {
		case status.Exited() && status.ExitStatus() == 0:
			return previewMade
		case status.Exited() && status.ExitStatus() == exitNoPicture:
			return previewNone
		}
		return previewStopped
	case <-ctx.Done():
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		<-done
		return previewBusy
	}
}

func servePreview(w http.ResponseWriter, r *http.Request, name string) bool {
	f, err := os.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	// The file's mtime is its last read. Some volumes disable atime updates.
	now := time.Now()
	_ = os.Chtimes(name, now, now)
	w.Header().Set("Vary", "Cookie")
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, f)
	}
	return true
}

func (c *previewCache) maybeSweep() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Now().Before(c.nextSweep) {
		return
	}
	c.nextSweep = time.Now().Add(time.Minute)
	c.sweep(previewQuota)
}

func (c *previewCache) sweep(limit int64) {
	type entry struct {
		name string
		used time.Time
		size int64
	}
	var entries []entry
	var total int64
	_ = filepath.WalkDir(c.dir, func(name string, de os.DirEntry, err error) error {
		if err != nil || !de.Type().IsRegular() {
			return nil
		}
		info, err := de.Info()
		if err != nil {
			return nil
		}
		if strings.HasPrefix(de.Name(), ".building-") && time.Since(info.ModTime()) > time.Minute {
			_ = os.Remove(name)
			return nil
		}
		if strings.HasSuffix(name, ".none") && time.Since(info.ModTime()) > previewRetry {
			_ = os.Remove(name)
			return nil
		}
		if !strings.HasSuffix(name, ".jpg") {
			return nil
		}
		size := info.Size()
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			size = max(size, st.Blocks*512)
		}
		entries = append(entries, entry{name, info.ModTime(), size})
		total += size
		return nil
	})
	if total <= limit*9/10 {
		return
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].used.Before(entries[j].used) })
	for _, e := range entries {
		if total <= limit*7/10 {
			break
		}
		if os.Remove(e.name) == nil {
			total -= e.size
		}
	}
}
