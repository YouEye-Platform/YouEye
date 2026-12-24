package drive

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/net/webdav"
)

// The apps folder over WebDAV (and, through the same files, over SMB): a top folder beside Home and the shared
// folders, read from the apps as Drive's pages read them. A file written there waits in the person's Home's Drive
// folder (their limit counts it) and is sent to the app when it is closed; an app that refuses it makes the close fail.

// appsRel is a WebDAV name's path under the apps folder; ok is false for a name elsewhere.
func (f *davFS) appsRel(name string) (string, bool) {
	if f.apps.empty() {
		return "", false
	}
	n, rest := f.dav.find(path.Clean("/" + name))
	if n == nil || !n.apps {
		return "", false
	}
	return rest, true
}

// osError is an apps error as a file system's.
func osError(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, errNotFound):
		return os.ErrNotExist
	case errors.Is(err, errExists):
		return os.ErrExist
	case errors.Is(err, errForbidden), errors.Is(err, errAppReadOnly), errors.Is(err, errTop), errors.Is(err, errCrossApp),
		errors.Is(err, errAppRefusedFile):
		return os.ErrPermission
	}
	return err
}

func (f *davFS) appsMkdir(ctx context.Context, rel string) error {
	if !strings.Contains(rel, "/") {
		if _, err := f.appsStat(ctx, rel); err == nil {
			return os.ErrExist
		}
		return os.ErrPermission // the apps folder holds the apps, nothing else
	}
	return osError(f.apps.Mkdir(ctx, rel))
}

func (f *davFS) appsRemove(ctx context.Context, rel string) error {
	if !strings.Contains(rel, "/") {
		return os.ErrPermission
	}
	return osError(f.apps.Delete(ctx, rel))
}

// appsRename moves inside an app; over: onto a file that is there, replaced by the app in one step.
func (f *davFS) appsRename(ctx context.Context, from, to string, over bool) error {
	if !strings.Contains(from, "/") || !strings.Contains(to, "/") {
		return os.ErrPermission
	}
	if over {
		return osError(f.apps.MoveOver(ctx, from, to))
	}
	return osError(f.apps.Move(ctx, from, to, false))
}

func (f *davFS) appsStat(ctx context.Context, rel string) (os.FileInfo, error) {
	if rel == "" {
		return appInfo{item: appItem{Name: f.appsName, Dir: true}}, nil
	}
	it, err := f.apps.Stat(ctx, rel)
	if err != nil {
		return nil, osError(err)
	}
	return appInfo{item: it}, nil
}

func (f *davFS) appsOpen(ctx context.Context, rel string, flag int) (webdav.File, error) {
	writing := flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0
	if !writing {
		info, err := f.appsStat(ctx, rel)
		if err != nil {
			return nil, err
		}
		if info.IsDir() {
			return &appDir{ctx: ctx, view: f.apps, rel: rel, info: info, shown: f.listing}, nil
		}
		return &appReader{ctx: ctx, view: f.apps, rel: rel, info: info.(appInfo), size: -1}, nil
	}
	if !strings.Contains(rel, "/") {
		return nil, os.ErrPermission
	}
	w, err := openAppWriter(ctx, f.apps, f.roots["home"], f.roots["home"].root != nil, rel, flag)
	if err != nil {
		return nil, err
	}
	return w, nil
}

// appInfo is an app's file or folder as a file's information.
type appInfo struct{ item appItem }

func (i appInfo) Name() string { return i.item.Name }
func (i appInfo) Size() int64  { return max(i.item.Size, 0) }
func (i appInfo) Mode() os.FileMode {
	if i.item.Dir {
		if i.item.Write {
			return fs.ModeDir | 0o755
		}
		return fs.ModeDir | 0o555
	}
	if i.item.Write {
		return 0o644
	}
	return 0o444
}
func (i appInfo) ModTime() time.Time { return i.item.Modified }
func (i appInfo) IsDir() bool        { return i.item.Dir }
func (i appInfo) Sys() any           { return nil }

// ContentType is the type the app says, or the name's: nothing is read from the app for it.
func (i appInfo) ContentType(context.Context) (string, error) {
	if i.item.Type != "" && !strings.ContainsAny(i.item.Type, "\r\n") {
		return i.item.Type, nil
	}
	if t := mime.TypeByExtension(strings.ToLower(filepath.Ext(i.item.Name))); t != "" {
		return t, nil
	}
	return "application/octet-stream", nil
}

// appDir is a folder of the apps folder opened: its listing, nothing to read or write.
type appDir struct {
	ctx  context.Context
	view *appView
	rel  string
	info os.FileInfo
	// shown is a listing for someone to look at (PROPFIND): a folder that can't be read now is an empty one there, so
	// an app that isn't ready never hides the rest of a deep listing. (A listing of that folder itself says the error:
	// appsListable.) Anything else, a folder's copy, fails.
	shown bool
	items []os.FileInfo
	read  bool
	pos   int
}

func (d *appDir) Close() error                   { return nil }
func (d *appDir) Read([]byte) (int, error)       { return 0, io.EOF }
func (d *appDir) Seek(int64, int) (int64, error) { return 0, nil }
func (d *appDir) Write([]byte) (int, error)      { return 0, os.ErrPermission }
func (d *appDir) Stat() (os.FileInfo, error)     { return d.info, nil }
func (d *appDir) Readdir(count int) ([]os.FileInfo, error) {
	if !d.read {
		l, err := d.view.Listing(d.ctx, d.rel)
		if err == nil && !d.shown {
			err = l.whole()
		}
		if err != nil && (!d.shown || d.ctx.Err() != nil) {
			return nil, osError(err)
		}
		for _, it := range l.items {
			d.items = append(d.items, appInfo{item: it})
		}
		d.read = true
	}
	rest := d.items[d.pos:]
	if count <= 0 {
		d.pos = len(d.items)
		return rest, nil
	}
	if len(rest) == 0 {
		return nil, io.EOF
	}
	n := min(count, len(rest))
	d.pos += n
	return rest[:n], nil
}

// appsListable is why a listing asked of a folder of an app can't be given now (nil: it can, or it is no app's). A
// client that syncs would take an empty answer for a folder whose files were all deleted.
func (f *davFS) appsListable(ctx context.Context, name string) error {
	rel, ok := f.appsRel(name)
	if !ok || rel == "" {
		return nil
	}
	if it, err := f.apps.Stat(ctx, rel); errors.Is(err, errNotFound) || err == nil && !it.Dir {
		return nil // the handler answers
	} else if err != nil {
		return err
	}
	_, err := f.apps.List(ctx, rel)
	return err
}

// appsStatus is a WebDAV answer for an app that can't be asked.
func appsStatus(err error) int {
	status := fileError(err).Status
	if status == http.StatusConflict {
		status = http.StatusForbidden // no key of the person's: nothing trying again changes
	}
	return status
}

// appReader is an app's file opened for reading: read from the app as it is read, from where it is read (a seek
// starts a new download at that offset).
type appReader struct {
	ctx  context.Context
	view *appView
	rel  string
	info appInfo
	body io.ReadCloser
	// at is where body is in the file; pos where the next read is (a seek moves pos only).
	at  int64
	pos int64
	// size is the file's as a seek to its end gave it (-1: none asked): the answer to a GET promises that many bytes.
	// told is whether a download told it; else it is the list's.
	size int64
	told bool
}

// open starts a download at pos. One that tells another size than was promised is of a file that changed meanwhile.
func (r *appReader) open(pos int64) error {
	if r.body != nil {
		r.body.Close()
		r.body = nil
	}
	body, it, err := r.view.Open(r.ctx, r.rel, pos)
	if err != nil {
		return osError(err)
	}
	if r.size >= 0 && it.told && it.Size != r.size {
		body.Close()
		return errStreamCut
	}
	r.body, r.at, r.info.item = body, pos, it
	return nil
}

func (r *appReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if r.size >= 0 && r.pos >= r.size {
		return 0, io.EOF
	}
	if r.body == nil || r.at != r.pos {
		if err := r.open(r.pos); err != nil {
			return 0, err
		}
		if r.size < 0 && r.pos == 0 && r.info.item.unmarked {
			// (A copy asks for no size first. Its end is checked against the list's size then, below.)
			if err := r.promise(); err != nil {
				return 0, err
			}
			return r.Read(p)
		}
	}
	if left := r.size - r.pos; r.size >= 0 && int64(len(p)) > left {
		p = p[:left]
	}
	n, err := r.body.Read(p)
	r.pos += int64(n)
	r.at = r.pos
	if r.size < 0 {
		return n, err
	}
	switch {
	case err == io.EOF && r.pos < r.size:
		r.view.notAsListed(r.rel, r.info.item)
		return n, io.ErrUnexpectedEOF
	case err == nil && r.pos == r.size && !r.told:
		// The list's size, which the download did not tell: a file that goes on is not given as a whole one.
		if goesOn(r.body) {
			r.view.notAsListed(r.rel, r.info.item)
			return 0, errStreamCut
		}
	}
	return n, err
}

// goesOn is whether a body has more to read.
func goesOn(body io.Reader) bool {
	n, _ := io.ReadFull(body, make([]byte, 1))
	return n > 0
}

// nothingComes is whether a body ends right where it is, as a whole one does: one that breaks says nothing of the rest.
func nothingComes(body io.Reader) bool {
	n, err := io.ReadFull(body, make([]byte, 1))
	return n == 0 && err == io.EOF
}

// whole is an app's file read to be kept as a file of its own (a copy, a zip): one that says neither its length nor its
// end has to have the size the app's list gives, so that a part never passes for it.
func (v *appView) whole(rel string, it appItem, body io.Reader) (io.Reader, error) {
	switch {
	case !it.unmarked:
		return body, nil
	case it.Size < 0:
		return nil, errAppNoSize
	}
	return &listedBody{Reader: body, left: it.Size, more: func() { v.notAsListed(rel, it) }}, nil
}

// listedBody is a download that is an error when more than left bytes of it come (unmarkedBody sees to fewer).
type listedBody struct {
	io.Reader
	left int64
	more func()
}

func (b *listedBody) Read(p []byte) (int, error) {
	n, err := b.Reader.Read(p)
	if b.left -= int64(n); b.left < 0 {
		b.more()
		return n, errStreamCut
	}
	return n, err
}

// learnSize finds the file's size: what the start of its download tells (kept open for the read that follows; a GET
// seeks to the end for the size, then back to the start), else what the app's list says.
func (r *appReader) learnSize() error {
	if r.size >= 0 {
		return nil
	}
	if err := r.open(0); err != nil {
		return err
	}
	return r.promise()
}

// promise takes the size of the download that was just opened at the file's start as the file's.
func (r *appReader) promise() error {
	it := r.info.item
	if it.Size < 0 {
		// No size anywhere: an error, never an empty file a sync client would keep.
		return errAppNoSize
	}
	if it.Size == 0 && !it.told && !nothingComes(r.body) {
		// (Read checks a file with a size at its end; an empty one is never read.)
		r.view.notAsListed(r.rel, it)
		return errStreamCut
	}
	r.size, r.told = it.Size, it.told
	return nil
}

// errAppNoSize is a file whose size neither the app's list nor its download tells.
var errAppNoSize = &apiError{http.StatusUnprocessableEntity, "app_no_size"}

func (r *appReader) Seek(offset int64, whence int) (int64, error) {
	var pos int64
	switch whence {
	case io.SeekStart:
		pos = offset
	case io.SeekCurrent:
		pos = r.pos + offset
	case io.SeekEnd:
		if err := r.learnSize(); err != nil {
			return 0, err
		}
		pos = r.size + offset
	}
	if pos < 0 {
		return 0, os.ErrInvalid
	}
	r.pos = pos
	return pos, nil
}

func (r *appReader) Close() error {
	if r.body != nil {
		return r.body.Close()
	}
	return nil
}
func (r *appReader) Readdir(int) ([]os.FileInfo, error) { return nil, os.ErrInvalid }
func (r *appReader) Stat() (os.FileInfo, error)         { return r.info, nil }
func (r *appReader) Write([]byte) (int, error)          { return 0, os.ErrPermission }

// appWriter is an app's file opened for writing: written to a staging file in the person's Home's Drive folder, and
// sent to the app when it is closed (only when something was written or it was made new). Once a write failed or fell
// short, or what it was copied from ended early, nothing is sent: the app keeps the file it has.
type appWriter struct {
	ctx     context.Context
	view    *appView
	home    davRoot
	rel     string
	staging *os.File
	part    string
	// pending is an app's file not copied into the staging file yet: it is at the first read or write (fetch).
	pending bool
	// size is a pending file's, once asked (-1 before).
	size int64
	// atEnd puts the first write at the file's end (O_APPEND).
	atEnd bool
	dirty bool
	// fresh is a name the app had nothing at when it was opened: what came there since is not written over.
	fresh bool
	// keeps is a file in an app that has no way to replace one (a tree app: a file sent under its name is a second one):
	// it is read, never changed.
	keeps bool
	// adds is a file in such an app: it goes there once, whole, when it is closed.
	adds bool
	// empty is what such an app knows the file by when there is nothing in it yet (a client that makes a new file first,
	// and writes it then): the whole one takes its place.
	empty string
	// gaps is what is not written yet of a size its client set before it wrote the file (Windows does, over SMB), or
	// before a part it wrote ahead of others.
	gaps   []span
	failed error
}

// span is a part of a file, from a byte to before another.
type span struct{ from, to int64 }

// fillGaps notes that a part was written.
func (w *appWriter) fillGaps(from, to int64) {
	var left []span
	for _, g := range w.gaps {
		if g.from < from {
			left = append(left, span{g.from, min(g.to, from)})
		}
		if g.to > to {
			left = append(left, span{max(g.from, to), g.to})
		}
	}
	w.gaps = left
}

// openAppWriter opens rel for writing: a new or emptied file starts empty; any other open starts with the app's
// file as it is, downloaded once something is read or written (a client that opens a file only to set its times
// downloads nothing).
func openAppWriter(ctx context.Context, v *appView, home davRoot, hasHome bool, rel string, flag int) (*appWriter, error) {
	if !hasHome {
		return nil, os.ErrPermission
	}
	a, _, err := v.split(rel)
	if err != nil {
		return nil, osError(err)
	}
	if !a.Files.Write {
		return nil, os.ErrPermission
	}
	existing, statErr := v.Stat(ctx, rel)
	switch {
	case statErr == nil && existing.Dir:
		return nil, os.ErrPermission
	case statErr == nil && flag&os.O_EXCL != 0:
		return nil, os.ErrExist
	case statErr != nil && !errors.Is(statErr, errNotFound):
		return nil, osError(statErr)
	case statErr != nil && flag&os.O_CREATE == 0:
		return nil, os.ErrNotExist
	}
	adds, empty := a.Files.Kind == "tree", ""
	if adds && statErr == nil && v.nothingIn(ctx, rel, existing) {
		empty = existing.ref
	}
	keeps := adds && statErr == nil && empty == ""
	if keeps && flag&os.O_TRUNC != 0 {
		return nil, os.ErrPermission
	}
	if err := ensureInternal(home, uploadsDir); err != nil {
		return nil, err
	}
	part := path.Join(uploadsDir, newID()+".part")
	f, err := home.root.OpenFile(part, os.O_RDWR|os.O_CREATE|os.O_EXCL, home.fileMode)
	if err != nil {
		return nil, err
	}
	_ = f.Chown(home.uid, home.gid)
	return &appWriter{ctx: ctx, view: v, home: home, rel: rel, staging: f, part: part, size: -1,
		pending: statErr == nil && flag&os.O_TRUNC == 0, atEnd: flag&os.O_APPEND != 0,
		dirty: statErr != nil || flag&os.O_TRUNC != 0, fresh: statErr != nil, keeps: keeps, adds: adds, empty: empty}, nil
}

// nothingIn is whether a file listed as empty, or without a size, has nothing in it: seen in its download, whole.
func (v *appView) nothingIn(ctx context.Context, rel string, listed appItem) bool {
	if listed.Size > 0 {
		return false
	}
	body, it, err := v.Open(ctx, rel, 0)
	if err != nil {
		return false
	}
	defer body.Close()
	return it.ref == listed.ref && it.Size <= 0 && !it.unmarked && nothingComes(body)
}

// fetch copies the app's file into the staging file, if that is still to do.
func (w *appWriter) fetch() error {
	if !w.pending {
		return nil
	}
	body, it, err := w.view.Open(w.ctx, w.rel, 0)
	if err == nil {
		// (What is copied in here goes back to the app with the change.)
		var whole io.Reader
		if whole, err = w.view.whole(w.rel, it, body); err == nil {
			_, err = io.Copy(w.staging, whole)
		}
		body.Close()
	}
	whence := io.SeekStart
	if w.atEnd {
		whence = io.SeekEnd
	}
	if err == nil {
		_, err = w.staging.Seek(0, whence)
	}
	if err != nil {
		// Asked again at the next read or write.
		_ = w.staging.Truncate(0)
		_, _ = w.staging.Seek(0, io.SeekStart)
		return osError(err)
	}
	w.pending = false
	return nil
}

// changed readies the file for a change.
func (w *appWriter) changed() error {
	if w.failed != nil {
		return w.failed
	}
	if w.keeps {
		return os.ErrPermission
	}
	if err := w.fetch(); err != nil {
		w.fail(err)
		return err
	}
	w.dirty = true
	return nil
}

// fail notes that the file is not whole: it is never sent.
func (w *appWriter) fail(err error) {
	if w.failed == nil {
		w.failed = err
	}
}

// wrote is a write's outcome.
func (w *appWriter) wrote(n, want int, err error) (int, error) {
	if err == nil && n < want {
		err = io.ErrShortWrite
	}
	if err != nil {
		w.fail(err)
	}
	return n, err
}

func (w *appWriter) Write(p []byte) (int, error) {
	if err := w.changed(); err != nil {
		return 0, err
	}
	n, err := w.staging.Write(p)
	return w.wrote(n, len(p), err)
}

// WriteAt is a write at an offset (SMB writes where it likes).
func (w *appWriter) WriteAt(p []byte, off int64) (int, error) {
	if err := w.changed(); err != nil {
		return 0, err
	}
	if info, err := w.staging.Stat(); err == nil && off > info.Size() {
		w.gaps = append(w.gaps, span{info.Size(), off})
	}
	n, err := w.staging.WriteAt(p, off)
	w.fillGaps(off, off+int64(n))
	return w.wrote(n, len(p), err)
}

// ReadFrom writes all of r; when r ends early (a client gone in the middle of its upload, a copy whose source was cut
// off) the file is not whole.
func (w *appWriter) ReadFrom(r io.Reader) (int64, error) {
	if err := w.changed(); err != nil {
		return 0, err
	}
	n, err := io.Copy(w.staging, r)
	if err != nil {
		w.fail(err)
	}
	return n, err
}

func (w *appWriter) Read(p []byte) (int, error) {
	if err := w.fetch(); err != nil {
		return 0, err
	}
	return w.staging.Read(p)
}

func (w *appWriter) ReadAt(p []byte, off int64) (int, error) {
	if err := w.fetch(); err != nil {
		return 0, err
	}
	return w.staging.ReadAt(p, off)
}

func (w *appWriter) Seek(offset int64, whence int) (int64, error) {
	if err := w.fetch(); err != nil {
		return 0, err
	}
	return w.staging.Seek(offset, whence)
}
func (w *appWriter) Readdir(int) ([]os.FileInfo, error) { return nil, os.ErrInvalid }

// Truncate sets the file's size (to 0: what the app has is not needed).
func (w *appWriter) Truncate(size int64) error {
	if size == 0 && w.failed == nil && !w.keeps {
		w.pending = false
	}
	if err := w.changed(); err != nil {
		return err
	}
	info, err := w.staging.Stat()
	if err == nil {
		err = w.staging.Truncate(size)
	}
	if err != nil {
		w.fail(err)
		return err
	}
	if had := info.Size(); size > had {
		w.gaps = append(w.gaps, span{had, size})
	} else {
		w.fillGaps(size, had)
	}
	return nil
}

// Stat is the file as it is written so far; one not copied in yet has the size its download tells (SMB appends at the
// size it is shown).
func (w *appWriter) Stat() (os.FileInfo, error) {
	if w.pending && w.size < 0 {
		body, it, err := w.view.Open(w.ctx, w.rel, 0)
		if err != nil {
			return nil, osError(err)
		}
		body.Close()
		if it.told {
			w.size = it.Size
		} else if err := w.fetch(); err != nil {
			return nil, err
		}
	}
	info, err := w.staging.Stat()
	if err != nil {
		return nil, err
	}
	it := appItem{Name: path.Base(w.rel), Size: info.Size(), Modified: info.ModTime(), Write: true}
	if w.pending {
		it.Size = w.size
	}
	return appInfo{item: it}, nil
}

// Flush sends what was written to the app now (SMB flushes before it closes); nothing is sent twice.
func (w *appWriter) Flush() error {
	if !w.dirty || w.failed != nil {
		return w.failed
	}
	if len(w.gaps) > 0 {
		return errNotWritten
	}
	info, err := w.staging.Stat()
	if err != nil {
		return err
	}
	if w.empty != "" {
		if info.Size() == 0 {
			w.dirty = false
			return nil // as it is there
		}
		// Taken away first, so the whole one gets its name. An app that deletes nothing keeps both.
		ctx := noSizes(w.ctx)
		if it, err := w.view.Stat(ctx, w.rel); err == nil && it.ref == w.empty && it.Write && w.view.nothingIn(w.ctx, w.rel, it) {
			if w.view.delete(w.ctx, w.rel) == nil { // (the file open here is this one)
				// Listed without it before the whole one is there: its name is free from then on (letGo).
				_, _ = w.view.Stat(ctx, w.rel)
			}
		}
		w.empty = ""
	}
	dir, name := path.Split(w.rel)
	_, err = w.view.Send(w.ctx, strings.TrimSuffix(dir, "/"), name, w.staging, info.Size(),
		putOptions{modified: time.Now(), fresh: w.fresh})
	if err != nil {
		w.failed = osError(err)
		return w.failed
	}
	w.dirty, w.fresh = false, false
	return nil
}

// errNotWritten is a file closed before all of the size its client gave it was written (the client went away).
var errNotWritten = errors.New("the file was not written to its end")

func (w *appWriter) Close() error {
	err := w.Flush()
	w.discard()
	return err
}

func (w *appWriter) discard() {
	w.staging.Close()
	_ = w.home.root.Remove(w.part)
}
