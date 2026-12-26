package drive

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

// internalDir is Drive's own folder at the top of each Home and shared folder: the trash and uploads under way. It is
// on the same volume (a move to the trash is a rename and counts against the same limit), and hidden everywhere:
// Drive's pages, WebDAV and SMB never show it or let anyone reach it.
const internalDir = ".youeye-drive"

// snapshotDir is the folder ZFS answers at the top of each volume (its snapshots by name, even while it is hidden).
// Nobody reaches it through Drive: the older versions are shown through Drive's own mounts of them.
const snapshotDir = ".zfs"

// hiddenTop is a name at a root's top that Drive never shows or lets anyone reach.
func hiddenTop(name string) bool { return name == internalDir || name == snapshotDir }

func withPerson(ctx context.Context, p requestPerson) context.Context {
	return context.WithValue(ctx, personKey, p)
}

func personOf(r *http.Request) requestPerson {
	p, _ := r.Context().Value(personKey).(requestPerson)
	return p
}

// apiError is an answer the pages show: a code they translate, and English for a log.
type apiError struct {
	Status int
	Code   string
}

func (e *apiError) Error() string { return e.Code }

var (
	errNotFound   = &apiError{http.StatusNotFound, "not_found"}
	errExists     = &apiError{http.StatusConflict, "exists"}
	errBadName    = &apiError{http.StatusBadRequest, "bad_name"}
	errBadRequest = &apiError{http.StatusBadRequest, "bad_request"}
	errTop        = &apiError{http.StatusForbidden, "top"}
	errFull       = &apiError{http.StatusInsufficientStorage, "full"}
	errForbidden  = &apiError{http.StatusForbidden, "forbidden"}
	errIntoItself = &apiError{http.StatusBadRequest, "into_itself"}
	// errStorage: the folder's storage is not connected (storageMissing says it in words).
	errStorage = &apiError{http.StatusServiceUnavailable, "storage_missing"}
)

// fileError maps a file system error to what the pages show.
func fileError(err error) *apiError {
	var ae *apiError
	var st *appState
	var unsure *unsureError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &unsure):
		return errAppUnsure
	case errors.As(err, &ae):
		return ae
	case errors.As(err, &st):
		return appStateError(st)
	case errors.Is(err, errAppRedirect):
		return &apiError{http.StatusBadGateway, "app_failed"}
	case errors.Is(err, context.DeadlineExceeded):
		return &apiError{http.StatusBadGateway, "app_unreachable"}
	case errors.Is(err, fs.ErrNotExist):
		return errNotFound
	case errors.Is(err, fs.ErrExist):
		return errExists
	case errors.Is(err, syscall.ENOSPC), errors.Is(err, syscall.EDQUOT):
		return errFull
	case errors.Is(err, fs.ErrPermission):
		return errForbidden
	case errors.Is(err, syscall.ENAMETOOLONG), errors.Is(err, syscall.EINVAL):
		return errBadName
	}
	return &apiError{http.StatusInternalServerError, "failed"}
}

func (d *Drive) fail(w http.ResponseWriter, err error) {
	e := fileError(err)
	if e.Status >= 500 && e.Status != http.StatusInsufficientStorage && e != errStorage && e != errAway {
		d.log.Warn("drive pages", "error", err)
	}
	writeJSON(w, e.Status, map[string]string{"error": e.Code})
}

// validName is a name for a file or folder: what SMB and the usual file systems take, and not Drive's own folder.
func validName(name string) bool {
	if name == "" || name == "." || name == ".." || len(name) > 255 || !utf8.ValidString(name) ||
		strings.ContainsAny(name, "/\x00") || name == internalDir {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// target is a path the pages name ("/home/Documents/a.pdf"): its root and the path
// inside it ("." for the root itself).
type target struct {
	root davRoot
	rel  string
	// made is a folder Drive makes itself (a Library folder of several parts): root is empty.
	made *node
	// sole is a file shared by itself, which is all of its root there is.
	sole bool
}

// top is whether it is a root itself: nobody renames, moves or deletes one.
func (t target) top() bool { return t.made != nil || t.rel == "." || t.sole }

func (t target) display() string {
	switch {
	case t.made != nil:
		return "/" + t.made.name
	case t.rel == ".":
		return "/" + t.root.shown
	}
	return "/" + t.root.shown + "/" + t.rel
}

// parts are what a folder Drive makes holds.
func (t target) parts(fsys *davFS) []target {
	var out []target
	for _, n := range t.made.items {
		if r, ok := fsys.roots[n.key]; ok {
			out = append(out, target{root: r, rel: "."})
		}
	}
	return out
}

// resolve finds a page path in the person's folders. Every name in it must be one the pages may show: Drive's own
// folder is never reachable, and ".." can't be written (the path is cleaned and must stay what it was).
func resolve(fsys *davFS, name string) (target, error) {
	t, err := lookAt(fsys, name)
	if err == nil && t.made != nil {
		return target{}, errTop
	}
	return t, err
}

// resolveChange is resolve for something that is to be changed, or changed in.
func resolveChange(fsys *davFS, name string) (target, error) {
	t, err := resolve(fsys, name)
	if err == nil && t.root.view {
		return target{}, errForbidden
	}
	return t, err
}

// lookAt is resolve for reading: it also finds the folders Drive makes itself.
func lookAt(fsys *davFS, name string) (target, error) {
	if name == "" || !strings.HasPrefix(name, "/") || strings.Contains(name, "\x00") || len(name) > 4096 {
		return target{}, errBadRequest
	}
	clean := path.Clean(name)
	if clean != strings.TrimSuffix(name, "/") && clean != name {
		return target{}, errBadRequest
	}
	n, rel := fsys.pages.find(clean)
	switch {
	case n == nil && strings.HasPrefix(clean, "/"+WithMeRoot+"/"):
		return target{}, errNotShared
	case n != nil && n.held:
		return target{}, errNotShared
	case n == nil || n == fsys.pages || n.closed:
		return target{}, errNotFound
	case n.gone:
		return target{}, errStorage
	case n.made:
		return target{made: n, rel: "."}, nil
	}
	r := fsys.rootOf(n)
	if n.sole != "" {
		if rel != "" {
			return target{}, errNotFound
		}
		return target{root: r, rel: n.sole, sole: true}, nil
	}
	if rel == "" {
		return target{root: r, rel: "."}, nil
	}
	if err := checkRel(rel); err != nil {
		return target{}, err
	}
	return target{root: r, rel: rel}, nil
}

// checkRel refuses a path in a root the pages may not name.
func checkRel(rel string) error {
	if first, _, _ := strings.Cut(rel, "/"); hiddenTop(first) {
		return errNotFound
	}
	for _, part := range strings.Split(rel, "/") {
		if !validName(part) {
			return errBadName
		}
	}
	return nil
}

// Entry is one file or folder in a listing.
type Entry struct {
	Name     string    `json:"name"`
	Dir      bool      `json:"dir"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
	// Items is how many things a folder holds (up to itemsMax; more shows as itemsMax).
	Items *int `json:"items,omitempty"`
	// Thumb says a small picture of it can be had: "image" or "audio" (made here, preview.go), or "app" (the app's own,
	// /api/download?thumbnail=1).
	Thumb string `json:"thumb,omitempty"`

	// In the apps folder (apps_web.go): the app's id, its view and how it stands (its folder at the top), and what
	// the app says of a file: its type, title, when it was taken, its tags, its page in the app, and whether files may be put in it (a folder) or it may be deleted (a file).
	App   string     `json:"app,omitempty"`
	View  string     `json:"view,omitempty"`
	State string     `json:"state,omitempty"`
	Type  string     `json:"type,omitempty"`
	Title string     `json:"title,omitempty"`
	Taken *time.Time `json:"taken,omitempty"`
	Tags  []string   `json:"tags,omitempty"`
	Open  string     `json:"open,omitempty"`
	Write bool       `json:"write,omitempty"`
	// ID is what the app knows the item by. The pages send it back with the item's path (appView.byID): a name may be
	// another item's by then.
	ID string `json:"id,omitempty"`
}

var itemsMax = 10000

// shown is whether the pages list a name: not hidden ones (".DS_Store", Drive's own folder), as Finder and Files, nor
// what programs leave behind (leftBehind). SMB and WebDAV show them.
func shown(name string) bool { return !strings.HasPrefix(name, ".") && !leftBehind(name) }

// leftBehind is a file a computer keeps for itself in a folder: the Finder's and Windows' own, and the lock file Office
// makes beside an open document.
func leftBehind(name string) bool { return litterName(name) || strings.HasPrefix(name, "~$") }

// filesFor is what a person sees, for something that may change it.
func (d *Drive) filesFor(c *Config, p Person) *davFS {
	f := openDavFS(c, p).withShares(d.shares)
	f.drive = d
	return f
}

func (d *Drive) openFor(r *http.Request) (*davFS, Person) {
	p := personOf(r).person
	return d.filesFor(d.currentConfig(), p), p
}

func (d *Drive) handleList(w http.ResponseWriter, r *http.Request) {
	only := r.URL.Query().Get("folders") == "1"
	if v, rel, ok, err := d.appsPlace(r, r.URL.Query().Get("path")); ok {
		if err != nil {
			d.fail(w, err)
			return
		}
		if only {
			d.appsFolders(w, r, v, rel)
			return
		}
		d.appsList(w, r, v, rel)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	t, err := lookAt(fsys, r.URL.Query().Get("path"))
	if err != nil {
		d.fail(w, err)
		return
	}
	if only {
		names, err := folderNames(fsys, t)
		if err != nil {
			d.fail(w, err)
			return
		}
		writeFolders(w, t.display(), names)
		return
	}
	var entries []Entry
	if t.made != nil {
		entries = partEntries(t.parts(fsys))
	} else if entries, err = listDir(t); err != nil {
		d.fail(w, err)
		return
	}
	// write is whether anything in this folder may be changed: not where the person may only look, nor beside the parts
	// of a folder that has them.
	writeJSON(w, http.StatusOK, map[string]any{"path": t.display(), "entries": entries, "write": t.made == nil && !t.root.view})
}

// partEntries are a folder's parts as its listing.
func partEntries(parts []target) []Entry {
	entries := []Entry{}
	for _, p := range parts {
		info, err := p.root.root.Stat(".")
		if err != nil {
			continue
		}
		n := countItems(p.root.root, ".")
		entries = append(entries, Entry{Name: path.Base(p.root.shown), Dir: true, Modified: info.ModTime().UTC(), Items: &n})
	}
	return entries
}

func listDir(t target) ([]Entry, error) {
	info, err := t.root.root.Stat(t.rel)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errNotFound
	}
	dir, err := t.root.root.Open(t.rel)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	items, err := dir.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	entries := make([]Entry, 0, len(items))
	for _, item := range items {
		if !shown(item.Name()) || !utf8.ValidString(item.Name()) {
			continue
		}
		// Links and special files are not shown (SMB doesn't follow links either).
		if item.Type()&(fs.ModeSymlink|fs.ModeDevice|fs.ModeNamedPipe|fs.ModeSocket|fs.ModeCharDevice|fs.ModeIrregular) != 0 {
			continue
		}
		fi, err := item.Info()
		if err != nil {
			continue
		}
		e := Entry{Name: item.Name(), Dir: fi.IsDir(), Size: fi.Size(), Modified: fi.ModTime().UTC()}
		if e.Dir {
			e.Size = 0
			n := countItems(t.root.root, path.Join(t.rel, item.Name()))
			e.Items = &n
		} else {
			e.Thumb = thumbKind(strings.ToLower(path.Ext(e.Name)))
		}
		entries = append(entries, e)
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Dir != entries[j].Dir {
			return entries[i].Dir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	return entries, nil
}

func countItems(root *os.Root, rel string) int {
	f, err := root.Open(rel)
	if err != nil {
		return 0
	}
	defer f.Close()
	names, _ := f.Readdirnames(itemsMax)
	n := 0
	for _, name := range names {
		if shown(name) {
			n++
		}
	}
	return n
}

func decodeBody(w http.ResponseWriter, r *http.Request, into any) bool {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(into); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad_request"})
		return false
	}
	return true
}

func (d *Drive) handleMkdir(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if v, rel, ok, err := d.appsPlace(r, body.Path); ok {
		if err != nil {
			d.fail(w, err)
			return
		}
		d.appsMkdir(w, r, v, rel)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	t, err := resolveChange(fsys, body.Path)
	if err == nil && t.top() {
		err = errTop
	}
	if err == nil {
		err = t.root.fault(makeDir(t.root, t.rel))
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	fsys.touched(t.root, t.rel)
	writeJSON(w, http.StatusCreated, map[string]string{"path": t.display()})
}

// makeDir makes one folder with its root's owner and mode.
func makeDir(r davRoot, rel string) error {
	if err := r.root.Mkdir(rel, r.dirMode.Perm()); err != nil {
		return err
	}
	if err := r.root.Lchown(rel, r.uid, r.gid); err != nil {
		return err
	}
	return r.root.Chmod(rel, r.dirMode)
}

// makeDirs makes a folder and the folders above it that are missing, each with its root's owner and mode.
func makeDirs(r davRoot, rel string) error {
	if rel == "." || rel == "" {
		return nil
	}
	info, err := r.root.Lstat(rel)
	if err == nil {
		if !info.IsDir() {
			return errExists
		}
		return nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := makeDirs(r, path.Dir(rel)); err != nil {
		return err
	}
	if err := makeDir(r, rel); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	return nil
}

func exists(r davRoot, rel string) bool {
	_, err := r.root.Lstat(rel)
	return err == nil
}

// renameNoReplace moves from to to inside one root, never over something already there (the volumes tell "a.txt"
// from "A.txt", so a name that differs only in case is another file). It is one step, so a stop of Drive leaves the
// item under one name. A name that is the same file (renamed by case on a volume that doesn't tell them apart) is
// renamed.
func renameNoReplace(r davRoot, from, to string) error {
	info, err := r.root.Lstat(from)
	if err != nil {
		return err
	}
	if there, err := r.root.Lstat(to); err == nil {
		if os.SameFile(info, there) {
			return r.root.Rename(from, to)
		}
		return errExists
	}
	switch err := renameIfFree(r.root, from, to); {
	case errors.Is(err, fs.ErrExist):
		return errExists
	case !errors.Is(err, unix.EINVAL) && !errors.Is(err, unix.ENOSYS) && !errors.Is(err, unix.EOPNOTSUPP):
		return err
	}
	// A volume that can't do that (a Home's can): a file goes by link then remove, a folder after the look above.
	if info.Mode().IsRegular() {
		if err := r.root.Link(from, to); err == nil {
			if err := r.root.Remove(from); err != nil {
				_ = r.root.Remove(to)
				return err
			}
			return nil
		} else if errors.Is(err, fs.ErrExist) {
			return errExists
		}
		// A volume that refuses links: the look above stands for it.
	}
	return r.root.Rename(from, to)
}

// renameIfFree is the kernel's own rename that refuses a name something has.
func renameIfFree(root *os.Root, from, to string) error {
	src, err := root.Open(path.Dir(from))
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := root.Open(path.Dir(to))
	if err != nil {
		return err
	}
	defer dst.Close()
	return onFile(src, func(srcDir int) error {
		return onFile(dst, func(dstDir int) error {
			err := unix.Renameat2(srcDir, path.Base(from), dstDir, path.Base(to), unix.RENAME_NOREPLACE)
			return os.NewSyscallError("renameat2", err)
		})
	})
}

func (d *Drive) handleRename(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
		Name string `json:"name"`
		ID   string `json:"id"` // (of an app's item: Entry.ID)
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if v, rel, ok, err := d.appsPlace(r, body.Path); ok {
		if err != nil {
			d.fail(w, err)
			return
		}
		if rel, err = v.byID(r.Context(), rel, body.ID); err != nil {
			d.fail(w, err)
			return
		}
		d.appsRename(w, r, v, rel, body.Name)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	t, err := resolveChange(fsys, body.Path)
	if err == nil && t.top() {
		err = errTop
	}
	if err == nil && !validName(body.Name) {
		err = errBadName
	}
	if err == nil {
		if _, err = t.root.root.Lstat(t.rel); err == nil {
			if to := path.Join(path.Dir(t.rel), body.Name); to != t.rel {
				if err = d.goneFrom(t.root.place(t.rel), func() (bool, error) {
					err := renameNoReplace(t.root, t.rel, to)
					return err == nil, err
				}); err == nil {
					fsys.renamed(t.root, t.rel, t.root, to, false)
				}
			}
		}
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"path": path.Join(path.Dir(t.display()), body.Name)})
}

type transferBody struct {
	Paths []string `json:"paths"`
	To    string   `json:"to"`
	// IDs are the apps' items among the paths, by their path (Entry.ID).
	IDs map[string]string `json:"ids"`
}

// transferResult is each item of a move or copy: where it went, or why not.
type transferResult struct {
	Path  string `json:"path"`
	To    string `json:"to,omitempty"`
	Error string `json:"error,omitempty"`
}

func (d *Drive) handleMove(w http.ResponseWriter, r *http.Request) { d.transfer(w, r, true) }
func (d *Drive) handleCopy(w http.ResponseWriter, r *http.Request) { d.transfer(w, r, false) }

// transfer moves or copies items into a folder. A move on one volume (inside a Home, between two folders
// of one household space) is a rename; between two volumes it is a copy, then the source is deleted once the copy is
// whole. A name already in the
// folder gets a number ("Report (2).pdf"), so nothing is overwritten.
func (d *Drive) transfer(w http.ResponseWriter, r *http.Request, move bool) {
	var body transferBody
	if !decodeBody(w, r, &body) {
		return
	}
	if len(body.Paths) == 0 || len(body.Paths) > 1000 {
		d.fail(w, errBadRequest)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	if d.touchesApps(r, body) {
		results := make([]transferResult, 0, len(body.Paths))
		for _, p := range body.Paths {
			res := transferResult{Path: p}
			if to, err := d.appsTransferOne(r.Context(), r, fsys, p, body.IDs[p], body.To, move); err != nil {
				res.Error = fileError(err).Code
			} else {
				res.To = to
			}
			results = append(results, res)
		}
		writeJSON(w, http.StatusOK, map[string]any{"results": results})
		return
	}
	dest, err := resolveChange(fsys, body.To)
	if err == nil {
		var info os.FileInfo
		if info, err = dest.root.root.Stat(dest.rel); err == nil && !info.IsDir() {
			err = errNotFound
		}
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	results := make([]transferResult, 0, len(body.Paths))
	for _, p := range body.Paths {
		res := transferResult{Path: p}
		to, err := "", error(nil)
		if src, srcErr := resolve(fsys, p); move && srcErr == nil && !src.top() {
			err = d.goneFrom(src.root.place(src.rel), func() (bool, error) {
				to, err = transferOne(fsys, p, dest, true)
				return err == nil && to != src.display(), err
			})
		} else {
			to, err = transferOne(fsys, p, dest, move)
		}
		if err != nil {
			res.Error = fileError(err).Code
		} else {
			res.To = to
		}
		results = append(results, res)
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

func transferOne(fsys *davFS, p string, dest target, move bool) (string, error) {
	find := resolve
	if move {
		find = resolveChange
	}
	src, err := find(fsys, p)
	if err != nil {
		return "", err
	}
	if src.top() && (move || src.root.share == "") {
		return "", errTop // (what is shared with someone they may keep a copy of)
	}
	info, err := src.root.root.Lstat(src.rel)
	if err != nil {
		return "", err
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return "", errForbidden
	}
	// One place may be reached by two roots (a folder shared in a shared folder): compared as they are on the volume.
	same := src.root.key == dest.root.key || src.root.volume != "" && src.root.volume == dest.root.volume
	from, into := src.root.stored(src.rel), dest.root.stored(dest.rel)
	if same && info.IsDir() && (into == from || strings.HasPrefix(into+"/", from+"/")) {
		return "", errIntoItself
	}
	if same && move && path.Dir(from) == path.Clean(into) {
		// Already there.
		return src.display(), nil
	}
	own := path.Base(src.display())
	name := freeName(dest.root, dest.rel, own)
	to := path.Join(dest.rel, name)
	if move && src.root.sameVolume(dest.root) {
		// A name someone made in between is never overwritten: the next free one is taken.
		var err error
		for range 5 {
			if err = moveBetween(src.root, src.rel, dest.root, to, false); !errors.Is(err, errExists) {
				break
			}
			to = path.Join(dest.rel, freeName(dest.root, dest.rel, own))
		}
		if err == nil {
			fsys.renamed(src.root, src.rel, dest.root, to, false)
		}
		return target{root: dest.root, rel: to}.display(), err
	}
	// A name someone made in between (another person's copy into the same shared folder, SMB, WebDAV) is never
	// touched: the copy takes the next free one, and after a failure removes only what it made itself.
	for try := 0; ; try++ {
		made := false
		err := copyTree(src.root, src.rel, dest.root, to, &made)
		if err == nil {
			break
		}
		if made {
			_ = dest.root.root.RemoveAll(to)
		} else if errors.Is(err, fs.ErrExist) && try < 5 {
			to = path.Join(dest.rel, freeName(dest.root, dest.rel, own))
			continue
		}
		return "", dest.root.fault(err)
	}
	shown := target{root: dest.root, rel: to}.display()
	if move && src.root.share != "" {
		// What leaves another's Home waits in their trash, as if it was deleted there.
		err = src.root.fault(fsys.toTrash(src, time.Now()))
	} else if move {
		err = fsys.shares.taking(src.root, src.rel, func() error { return src.root.root.RemoveAll(src.rel) })
	}
	if move && err == nil {
		fsys.carried(src.root, src.rel, dest.root, to)
	} else {
		fsys.touched(dest.root, to)
	}
	if move && err != nil {
		fsys.touched(src.root, src.rel) // (part of it may be gone)
	}
	return shown, err
}

// freeName is name, or name with a number before its extension, whichever is not in the folder yet.
func freeName(r davRoot, dir, name string) string {
	if !exists(r, path.Join(dir, name)) {
		return name
	}
	for i := 2; i < 10000; i++ {
		if candidate := numbered(name, i, false); !exists(r, path.Join(dir, candidate)) {
			return candidate
		}
	}
	stem, ext := nameParts(name)
	return fmt.Sprintf("%s (%d)%s", truncateName(stem, 255-len(ext)-24), time.Now().UnixNano(), ext)
}

// nameParts is a name before its extension, and the extension. What follows the last dot of a sentence is none.
func nameParts(name string) (stem, ext string) {
	ext = path.Ext(name)
	if ext == name || len(ext) > 64 {
		return name, ""
	}
	return strings.TrimSuffix(name, ext), ext
}

// numbered is a name with a number: before its extension, or after the whole of it.
func numbered(name string, i int, whole bool) string {
	stem, ext := nameParts(name)
	if whole {
		stem, ext = name, ""
	}
	if out := fmt.Sprintf("%s (%d)%s", stem, i, ext); len(out) <= 255 {
		return out
	}
	return fmt.Sprintf("%s (%d)%s", truncateName(stem, 255-len(ext)-8), i, ext)
}

func truncateName(s string, max int) string {
	for len(s) > max && s != "" {
		_, size := utf8.DecodeLastRuneInString(s)
		s = s[:len(s)-size]
	}
	return s
}

// copyTree copies a file or a folder (links and special files are left out) into another place, with the owner and
// modes of the root it is copied into; modification times are kept. made (when not nil) is set once the copy's top
// is made: a failure before that made nothing, and what is at that name is someone else's.
func copyTree(from davRoot, fromRel string, to davRoot, toRel string, made *bool) error {
	info, err := from.root.Lstat(fromRel)
	if err != nil {
		return err
	}
	switch {
	case info.Mode().IsRegular():
		return copyFile(from, fromRel, to, toRel, info, made)
	case info.IsDir():
		if err := makeDir(to, toRel); err != nil {
			if !errors.Is(err, fs.ErrExist) && made != nil {
				// Mkdir made it and only the owner or mode failed.
				*made = exists(to, toRel)
			}
			return err
		}
		if made != nil {
			*made = true
		}
		dir, err := from.root.Open(fromRel)
		if err != nil {
			return err
		}
		items, err := dir.ReadDir(-1)
		dir.Close()
		if err != nil {
			return err
		}
		for _, item := range items {
			// Only a root's top holds Drive's own folder, and a copy never starts there: a folder of that name
			// deeper down (an app's) is copied like any other, so a move between roots loses nothing.
			if err := copyTree(from, path.Join(fromRel, item.Name()), to, path.Join(toRel, item.Name()), nil); err != nil {
				return err
			}
		}
		_ = to.root.Chtimes(toRel, info.ModTime(), info.ModTime())
		return nil
	}
	return nil
}

func copyFile(from davRoot, fromRel string, to davRoot, toRel string, info os.FileInfo, made *bool) error {
	in, err := from.open(fromRel)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := to.root.OpenFile(toRel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, to.fileMode)
	if err != nil {
		return err
	}
	if made != nil {
		*made = true
	}
	if err := out.Chown(to.uid, to.gid); err != nil {
		out.Close()
		return err
	}
	if err := out.Chmod(to.fileMode); err != nil {
		out.Close()
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return to.root.Chtimes(toRel, info.ModTime(), info.ModTime())
}

func (d *Drive) handleDelete(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Paths []string          `json:"paths"`
		IDs   map[string]string `json:"ids"` // (as transferBody's)
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if len(body.Paths) == 0 || len(body.Paths) > 1000 {
		d.fail(w, errBadRequest)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	results := make([]transferResult, 0, len(body.Paths))
	for _, name := range body.Paths {
		res := transferResult{Path: name}
		if v, rel, ok, err := d.appsPlace(r, name); ok {
			if err == nil {
				rel, err = v.byID(r.Context(), rel, body.IDs[name])
			}
			if err == nil {
				err = d.appsDelete(r.Context(), v, rel)
			}
			if err != nil {
				res.Error = fileError(err).Code
			}
			results = append(results, res)
			continue
		}
		t, err := resolveChange(fsys, name)
		if err == nil && t.top() {
			err = errTop
		}
		if err == nil {
			err = d.goneFrom(t.root.place(t.rel), func() (bool, error) {
				err := t.root.fault(fsys.toTrash(t, time.Now()))
				return err == nil, err
			})
			fsys.touched(t.root, t.rel)
		}
		if err != nil {
			res.Error = fileError(err).Code
		}
		results = append(results, res)
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

// Only inert formats may open inline. Text (including Markdown) is always served as plain text.
const plainText = "text/plain; charset=utf-8"

var safeInline = map[string]string{
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp",
	".avif": "image/avif", ".bmp": "image/bmp",
	".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
	".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac",
	".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav",
	".txt": plainText, ".md": plainText, ".log": plainText, ".csv": plainText,
}

func contentDisposition(kind, name string) string {
	ascii := strings.Map(func(r rune) rune {
		if r < 0x20 || r > 0x7e || r == '"' || r == '\\' {
			return '_'
		}
		return r
	}, name)
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, kind, ascii, url.PathEscape(name))
}

func (d *Drive) handleDownload(w http.ResponseWriter, r *http.Request) {
	if v, rel, ok, err := d.appsPlace(r, r.URL.Query().Get("path")); ok {
		if err == nil {
			rel, err = v.byID(r.Context(), rel, r.URL.Query().Get("id"))
		}
		if err != nil {
			d.fail(w, err)
			return
		}
		d.appsDownload(w, r, v, rel)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	t, err := lookAt(fsys, r.URL.Query().Get("path"))
	if err != nil {
		d.fail(w, err)
		return
	}
	d.serveTarget(w, r, fsys, t)
}

// serveTarget sends a file, or a folder as a zip (made as it is sent).
func (d *Drive) serveTarget(w http.ResponseWriter, r *http.Request, fsys *davFS, t target) {
	name := path.Base(t.display())
	var err error
	var info os.FileInfo = topInfo{}
	if t.made == nil {
		if info, err = t.root.root.Stat(t.rel); err != nil {
			d.fail(w, err)
			return
		}
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox")
	if info.IsDir() {
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", contentDisposition("attachment", name+".zip"))
		if r.Method == http.MethodHead {
			// The zip is made as it is sent: a HEAD gets its headers, not a read of the whole folder.
			return
		}
		zw := zip.NewWriter(w)
		var err error
		if t.made == nil {
			err = zipTree(zw, t, "")
		} else {
			for _, p := range t.parts(fsys) {
				if err = zipTree(zw, p, path.Base(p.root.shown)+"/"); err != nil {
					break
				}
			}
		}
		if err == nil {
			err = zw.Close()
		}
		if err != nil {
			d.log.Info("a folder download ended early", "error", err)
		}
		return
	}
	if !info.Mode().IsRegular() {
		d.fail(w, errNotFound)
		return
	}
	f, err := t.root.open(t.rel)
	if err != nil {
		d.fail(w, err)
		return
	}
	defer f.Close()
	kind := "attachment"
	contentType := "application/octet-stream"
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
	http.ServeContent(w, r, "", info.ModTime(), f)
}

// zipTree streams a folder into a zip, under a prefix (stored, not compressed: photos and videos don't shrink, and it
// starts at once).
func zipTree(zw *zip.Writer, t target, prefix string) error {
	base := t.rel
	return fs.WalkDir(t.root.root.FS(), base, func(p string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if hiddenTop(entry.Name()) && path.Dir(p) == "." {
			return fs.SkipDir
		}
		rel := strings.TrimPrefix(strings.TrimPrefix(p, base), "/")
		if base == "." {
			rel = p
		}
		if p == base || rel == "" || rel == "." {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return nil
		}
		if entry.IsDir() {
			_, err := zw.CreateHeader(&zip.FileHeader{Name: prefix + rel + "/", Method: zip.Store, Modified: info.ModTime()})
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		f, err := t.root.root.Open(p)
		if err != nil {
			return nil
		}
		defer f.Close()
		h := &zip.FileHeader{Name: prefix + rel, Method: zip.Store, Modified: info.ModTime()}
		h.SetMode(0o644)
		out, err := zw.CreateHeader(h)
		if err != nil {
			return err
		}
		_, err = io.Copy(out, f)
		return err
	})
}

// statSpace is a mounted volume's space: used, its size (a Home's limit), and what is free, in bytes.
func statSpace(dir string) (used, size, free int64, ok bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0, 0, 0, false
	}
	bs := int64(st.Bsize)
	size = int64(st.Blocks) * bs
	free = int64(st.Bavail) * bs
	used = (int64(st.Blocks) - int64(st.Bfree)) * bs
	return used, size, free, true
}
