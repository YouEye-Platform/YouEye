package drive

import (
	"archive/zip"
	"context"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Drive's pages in the apps folder: the same calls as for Home and the shared folders (list, download, new folder,
// rename, move and copy, delete, uploads), answered from the app. Copies between an app and Home or a shared folder
// are "Save a copy to Home" and "Send to <app>".

// appsPlace is a page path in the apps folder: the person's apps and the path under the apps folder. ok is false for
// a path elsewhere.
func (d *Drive) appsPlace(r *http.Request, name string) (v *appView, rel string, ok bool, err error) {
	c := d.currentConfig()
	root := "/" + appsRootName(c)
	if name != root && !strings.HasPrefix(name, root+"/") {
		return nil, "", false, nil
	}
	v = d.appsService().appsFor(c, personOf(r).person)
	if v.empty() {
		return nil, "", true, errNotFound
	}
	if strings.Contains(name, "\x00") || len(name) > 4096 {
		return nil, "", true, errBadRequest
	}
	clean := path.Clean(name)
	if clean != strings.TrimSuffix(name, "/") && clean != name {
		return nil, "", true, errBadRequest
	}
	rel = strings.TrimPrefix(strings.TrimPrefix(clean, root), "/")
	for _, part := range strings.Split(rel, "/") {
		if rel != "" && !validName(part) {
			return nil, "", true, errBadName
		}
	}
	return v, rel, true, nil
}

func appsDisplay(c *Config, rel string) string {
	if rel == "" {
		return "/" + appsRootName(c)
	}
	return "/" + appsRootName(c) + "/" + rel
}

// appEntry is an app's file or folder in a listing: an Entry, and what the app says of it.
func appEntry(v *appView, rel string, it appItem) Entry {
	e := Entry{Name: it.Name, Dir: it.Dir, Size: it.Size, Modified: it.Modified.UTC(), Type: it.Type, Title: it.Title,
		Tags: it.Tags, Write: it.Write, ID: it.ref}
	if it.Thumb && !it.Dir {
		e.Thumb = "app"
	}
	if e.Dir {
		e.Size = 0
	}
	if !it.Taken.IsZero() {
		taken := it.Taken.UTC()
		e.Taken = &taken
	}
	if a, _, err := v.split(path.Join(rel, it.Name)); err == nil {
		e.Open = appLinkFor(a, it.Open)
	}
	return e
}

// appsStateWait is how long the apps folder's listing waits for the apps' states.
var appsStateWait = 5 * time.Second

func (d *Drive) appsList(w http.ResponseWriter, r *http.Request, v *appView, rel string) {
	c := d.currentConfig()
	ctx := r.Context()
	if rel == "" {
		// The apps folder: each app with how it stands (asked of the door without making a key).
		top := v.top()
		entries := make([]Entry, len(top))
		ctx, cancel := context.WithTimeout(ctx, appsStateWait)
		defer cancel()
		var wg sync.WaitGroup
		for i, it := range top {
			a := v.apps[it.Name]
			entries[i] = Entry{Name: it.Name, Dir: true, ID: a.ID, App: a.ID, View: a.Files.View, Write: a.Files.Write, Open: a.URL}
			wg.Add(1)
			go func() {
				defer wg.Done()
				entries[i].State = v.state(ctx, a)
			}()
		}
		wg.Wait()
		writeJSON(w, http.StatusOK, map[string]any{"path": appsDisplay(c, ""), "entries": entries})
		return
	}
	l, err := v.Listing(ctx, rel)
	if err != nil {
		d.fail(w, err)
		return
	}
	a, inner, _ := v.split(rel)
	entries := make([]Entry, 0, len(l.items))
	for _, it := range l.items {
		if a.Files.Kind == "webdav" && leftBehind(it.Name) {
			continue
		}
		if inner == "" && a.Files.Kind == "tree" {
			// A tree's own top folders are fixed: the pages offer no delete on them. (Whether one takes files is said by
			// its own listing's app.upload.)
			it.Write = false
		}
		entries = append(entries, appEntry(v, rel, it))
	}
	// upload is whether files may be put in this folder: any folder of a writable WebDAV app, a tree's folder that
	// takes uploads.
	upload := false
	if a.Files.Write {
		if inner == "" {
			upload = a.Files.Kind == "webdav"
		} else if it, err := v.Stat(ctx, rel); err == nil {
			upload = it.Dir && it.Write
		}
	}
	place := map[string]any{"id": a.ID, "view": a.Files.View, "kind": a.Files.Kind, "write": a.Files.Write, "upload": upload}
	if l.more {
		// The app has more here than Drive reads: the page says the rest is in the app.
		place["more"] = true
	}
	if l.unread {
		// The app could not tell of some of them: the page says so.
		place["unread"] = true
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": appsDisplay(c, rel), "entries": entries, "app": place})
}

func (d *Drive) appsDownload(w http.ResponseWriter, r *http.Request, v *appView, rel string) {
	ctx := r.Context()
	if r.URL.Query().Get("thumbnail") == "1" {
		resp, err := v.Thumbnail(ctx, rel)
		if err != nil {
			d.fail(w, err)
			return
		}
		defer resp.Body.Close()
		ct := resp.Header.Get("Content-Type")
		if _, ok := safeInlineType(ct); !ok {
			d.fail(w, errNotFound)
			return
		}
		w.Header().Set("Content-Type", ct)
		w.Header().Set("Cache-Control", "private, max-age=300")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
		_, _ = io.Copy(w, io.LimitReader(resp.Body, 32<<20))
		return
	}
	if r.Header.Get("If-Range") != "" {
		// The rest of a download that broke off: whether the file is still the same is asked of the app itself.
		v.fresh(rel)
	}
	it, err := v.Stat(ctx, rel)
	if err != nil {
		d.fail(w, err)
		return
	}
	name := it.Name
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox")
	if it.Dir || rel == "" {
		if rel == "" || !strings.Contains(rel, "/") {
			name = strings.TrimSuffix(path.Base(appsDisplay(d.currentConfig(), rel)), "/")
		}
		// The folder itself is read first, so an app that isn't ready is told as such, not as a broken download.
		if l, err := v.Listing(ctx, rel); err != nil {
			d.fail(w, err)
			return
		} else if err := l.whole(); err != nil {
			d.fail(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", contentDisposition("attachment", name+".zip"))
		if r.Method == http.MethodHead {
			return
		}
		if err := zipApp(ctx, w, v, rel); err != nil {
			d.log.Info("an app folder's download ended early", "error", describe(err))
			// The connection is cut, so the browser says the download failed.
			panic(http.ErrAbortHandler)
		}
		return
	}
	from, to, ranged := parseRange(r.Header.Get("Range"))
	if since := r.Header.Get("If-Range"); since != "" {
		// (Only the date is ever given to a browser, so nothing else can match.)
		if t, err := http.ParseTime(since); err != nil || it.Modified.IsZero() || !t.Equal(it.Modified.UTC().Truncate(time.Second)) {
			from, ranged = 0, false
		}
	}
	if it.Size < 0 {
		// A size neither the app's list nor an earlier download gave: the whole file, never a part. This download tells
		// it, so the next request (a player's) can ask for parts.
		from, ranged = 0, false
	}
	body, it, err := v.Open(ctx, rel, from)
	if err == nil && ranged && !it.told {
		// A part needs the file's size to say what it is, and only the download knows it for sure.
		body.Close()
		from, ranged = 0, false
		body, it, err = v.Open(ctx, rel, 0)
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	defer body.Close()
	size := int64(-1)
	if it.told {
		size = it.Size
	}
	kind, contentType := "attachment", "application/octet-stream"
	if r.URL.Query().Get("inline") == "1" {
		if ct, ok := safeInline[strings.ToLower(filepath.Ext(name))]; ok {
			kind, contentType = "inline", ct
		}
	} else if ct := mime.TypeByExtension(strings.ToLower(filepath.Ext(name))); ct != "" && !strings.Contains(ct, "html") &&
		!strings.Contains(ct, "javascript") && !strings.Contains(ct, "xml") && !strings.HasPrefix(ct, "image/svg") {
		contentType = ct
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", contentDisposition(kind, name))
	if size >= 0 {
		w.Header().Set("Accept-Ranges", "bytes")
	}
	if !it.Modified.IsZero() {
		w.Header().Set("Last-Modified", it.Modified.UTC().Format(http.TimeFormat))
	}
	var reader io.Reader = body
	switch {
	case ranged && size > 0:
		if from >= size {
			w.Header().Set("Content-Range", "bytes */"+strconv.FormatInt(size, 10))
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		if to < 0 || to >= size {
			to = size - 1
		}
		reader = io.LimitReader(body, to-from+1)
		w.Header().Set("Content-Range", "bytes "+strconv.FormatInt(from, 10)+"-"+strconv.FormatInt(to, 10)+"/"+strconv.FormatInt(size, 10))
		w.Header().Set("Content-Length", strconv.FormatInt(to-from+1, 10))
		w.WriteHeader(http.StatusPartialContent)
	case !ranged && size > 0:
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	}
	if r.Method == http.MethodHead {
		return
	}
	if _, err := io.Copy(w, reader); err != nil {
		// Cut off: the browser hears it from the broken connection, never a short file as a whole one.
		panic(http.ErrAbortHandler)
	}
}

// parseRange reads one "bytes=a-" or "bytes=a-b" range (to is -1 for "to the end"); anything else is the whole file.
func parseRange(h string) (from, to int64, ok bool) {
	spec, found := strings.CutPrefix(h, "bytes=")
	if !found || strings.Contains(spec, ",") {
		return 0, -1, false
	}
	a, b, found := strings.Cut(spec, "-")
	if !found || a == "" {
		return 0, -1, false
	}
	from, err := strconv.ParseInt(a, 10, 64)
	if err != nil || from < 0 {
		return 0, -1, false
	}
	to = -1
	if b != "" {
		if to, err = strconv.ParseInt(b, 10, 64); err != nil || to < from {
			return 0, -1, false
		}
	}
	return from, to, true
}

func safeInlineType(ct string) (string, bool) {
	ct, _, _ = strings.Cut(ct, ";")
	ct = strings.TrimSpace(strings.ToLower(ct))
	for _, t := range safeInline {
		if t == ct {
			return ct, true
		}
	}
	return "", false
}

// errAppTooMany is a folder with more in it than Drive reads (itemsMax): no copy of it would be whole.
var errAppTooMany = &apiError{http.StatusUnprocessableEntity, "app_too_many"}

// errAppUnread is a folder with something in it that the app could not tell Drive about: no copy of it would be whole.
var errAppUnread = &apiError{http.StatusUnprocessableEntity, "app_unread"}

// whole is why a listing is not all of its folder (nil: it is).
func (l appList) whole() error {
	if l.more {
		return errAppTooMany
	}
	if l.unread {
		return errAppUnread
	}
	return nil
}

// errAppUnsure is a file sent whole to an app that never said whether it kept it: the person looks there before they
// send it again.
var errAppUnsure = &apiError{http.StatusConflict, "app_unsure"}

// zipApp streams an app's folder as a zip. Anything that can't be read whole ends it with an error: a zip that opens
// has everything in it.
func zipApp(ctx context.Context, w io.Writer, v *appView, rel string) error {
	zw := zip.NewWriter(w)
	var walk func(dir, inZip string) error
	walk = func(dir, inZip string) error {
		l, err := v.Listing(ctx, dir)
		if err != nil {
			return err
		}
		if err := l.whole(); err != nil {
			return err
		}
		for _, it := range l.items {
			p, z := path.Join(dir, it.Name), path.Join(inZip, it.Name)
			if it.Dir {
				if _, err := zw.CreateHeader(&zip.FileHeader{Name: z + "/", Method: zip.Store, Modified: it.Modified}); err != nil {
					return err
				}
				if err := walk(p, z); err != nil {
					return err
				}
				continue
			}
			body, opened, err := v.Open(ctx, p, 0)
			if err != nil {
				return err
			}
			whole, err := v.whole(p, opened, body)
			if err != nil {
				body.Close()
				return err
			}
			h := &zip.FileHeader{Name: z, Method: zip.Store, Modified: it.Modified}
			h.SetMode(0o644)
			out, err := zw.CreateHeader(h)
			if err == nil {
				_, err = io.Copy(out, whole)
			}
			body.Close()
			if err != nil {
				return err
			}
		}
		return nil
	}
	if err := walk(rel, ""); err != nil {
		return err
	}
	return zw.Close()
}

func (d *Drive) appsMkdir(w http.ResponseWriter, r *http.Request, v *appView, rel string) {
	if !strings.Contains(rel, "/") {
		d.fail(w, errTop)
		return
	}
	if err := v.Mkdir(r.Context(), rel); err != nil {
		d.fail(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"path": appsDisplay(d.currentConfig(), rel)})
}

func (d *Drive) appsRename(w http.ResponseWriter, r *http.Request, v *appView, rel, name string) {
	if !strings.Contains(rel, "/") {
		d.fail(w, errTop)
		return
	}
	if !validName(name) {
		d.fail(w, errBadName)
		return
	}
	to := path.Join(path.Dir(rel), name)
	if to != rel {
		if err := v.Move(r.Context(), rel, to, false); err != nil {
			d.fail(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]string{"path": appsDisplay(d.currentConfig(), to)})
}

// errAppFolder: a folder is not sent between an app and Home or a shared folder (files are, one by one).
var errAppFolder = &apiError{http.StatusBadRequest, "app_folder"}

// appsTransferOne moves or copies one item where an app is the source, the destination or both. Inside one app it is
// the app's own move or copy (WebDAV); between an app and Home or a shared folder it is a copy of a file. id is the
// source's, when it is an app's (Entry.ID).
func (d *Drive) appsTransferOne(ctx context.Context, r *http.Request, fsys *davFS, src, id, dest string, move bool) (string, error) {
	c := d.currentConfig()
	sv, srel, sApp, err := d.appsPlace(r, src)
	if err == nil && sApp {
		srel, err = sv.byID(ctx, srel, id)
	}
	if err != nil {
		return "", err
	}
	dv, drel, dApp, err := d.appsPlace(r, dest)
	if err != nil {
		return "", err
	}
	switch {
	case sApp && dApp:
		if !strings.Contains(srel, "/") {
			return "", errTop
		}
		a, _, _ := sv.split(srel)
		b, _, err := dv.split(drel)
		if err != nil {
			return "", err
		}
		if a.ID != b.ID {
			return "", errCrossApp
		}
		if move && path.Dir(srel) == drel {
			return appsDisplay(c, srel), nil
		}
		items, err := dv.List(ctx, drel)
		if err != nil {
			return "", err
		}
		to := path.Join(drel, freeAppName(items, path.Base(srel)))
		if err := sv.Move(ctx, srel, to, !move); err != nil {
			return "", err
		}
		return appsDisplay(c, to), nil
	case sApp:
		if move {
			return "", errCrossApp
		}
		it, err := sv.Stat(ctx, srel)
		if err != nil {
			return "", err
		}
		if it.Dir {
			return "", errAppFolder
		}
		t, err := resolveChange(fsys, dest)
		if err != nil {
			return "", err
		}
		body, it, err := sv.Open(ctx, srel, 0)
		if err != nil {
			return "", err
		}
		defer body.Close()
		whole, err := sv.whole(srel, it, body)
		if err != nil {
			return "", err
		}
		return saveFromApp(fsys, t, it, whole)
	default:
		if move {
			return "", errCrossApp
		}
		t, err := resolve(fsys, src)
		if err != nil {
			return "", err
		}
		if t.top() && t.root.share == "" {
			return "", errTop // (what is shared with someone they may keep a copy of)
		}
		info, err := t.root.root.Lstat(t.rel)
		if err != nil {
			return "", err
		}
		if info.IsDir() {
			return "", errAppFolder
		}
		if !info.Mode().IsRegular() {
			return "", errForbidden
		}
		f, err := t.root.open(t.rel)
		if err != nil {
			return "", err
		}
		defer f.Close()
		name, err := dv.Put(ctx, drel, path.Base(t.display()), f, info.Size(), info.ModTime(), true)
		if err != nil {
			return "", err
		}
		return appsDisplay(c, path.Join(drel, name)), nil
	}
}

// saveFromApp writes an app's file into a folder of Home or a shared folder, under a free name.
func saveFromApp(fsys *davFS, dest target, it appItem, body io.Reader) (string, error) {
	info, err := dest.root.root.Stat(dest.rel)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errNotFound
	}
	name := it.Name
	if strings.HasPrefix(name, ".") {
		name = "_" + name // (the pages show an app's ".config", but hide one in Home)
	}
	var out *os.File
	var to string
	for range 5 {
		to = path.Join(dest.rel, freeName(dest.root, dest.rel, name))
		out, err = dest.root.root.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, dest.root.fileMode)
		if err == nil || !errors.Is(err, fs.ErrExist) {
			break
		}
	}
	if err != nil {
		return "", err
	}
	if err = out.Chown(dest.root.uid, dest.root.gid); err == nil {
		if err = out.Chmod(dest.root.fileMode); err == nil {
			_, err = io.Copy(out, body)
		}
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = dest.root.root.Remove(to)
		return "", err
	}
	if !it.Modified.IsZero() {
		_ = dest.root.root.Chtimes(to, it.Modified, it.Modified)
	}
	fsys.touched(dest.root, to)
	return target{root: dest.root, rel: to}.display(), nil
}

func (d *Drive) appsDelete(ctx context.Context, v *appView, rel string) error {
	if !strings.Contains(rel, "/") {
		return errTop
	}
	return v.Delete(ctx, rel)
}

// touchesApps is whether a move or copy has an app's folder on either side.
func (d *Drive) touchesApps(r *http.Request, body transferBody) bool {
	if _, _, ok, _ := d.appsPlace(r, body.To); ok {
		return true
	}
	for _, p := range body.Paths {
		if _, _, ok, _ := d.appsPlace(r, p); ok {
			return true
		}
	}
	return false
}

// errNoHome: an upload to an app waits in the person's Home, and they have none mounted.
var errNoHome = &apiError{http.StatusConflict, "no_home"}

// appsUploadAllowed is the first look at an upload into an app's folder (the app has the last word at the finish).
func appsUploadAllowed(v *appView, rel, name string, size int64) error {
	if !validName(name) {
		return errBadName
	}
	if size < 0 || size > MaxUploadSize {
		return errBadRequest
	}
	a, _, err := v.split(rel)
	if err != nil {
		return err
	}
	if !a.Files.Write {
		return errAppReadOnly
	}
	return nil
}
