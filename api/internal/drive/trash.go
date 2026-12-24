package drive

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path"
	"slices"
	"sort"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// The trash: what someone deletes on Drive's pages goes to its folder's own trash (Drive's folder at the top of the
// Home or shared folder it was in: a rename, so it is quick and stays on the same volume) and is deleted for good
// after TrashKeep. Each item is the file or folder itself (trash/<id>/item) and a note of where it was (trash/<id>.json).
// What a computer deletes over SMB or WebDAV is gone at once, as on any network drive.

// TrashKeep is how long a deleted item stays in the trash.
const TrashKeep = 30 * 24 * time.Hour

// uploadKeep is how long an upload nobody carries on with keeps its part.
const uploadKeep = 48 * time.Hour

type trashNote struct {
	// Path is where it was in its folder ("Documents/a.pdf").
	Path    string    `json:"path"`
	Dir     bool      `json:"dir"`
	Size    int64     `json:"size"`
	Deleted time.Time `json:"deleted"`
	// By is who deleted it (a person ID), for a shared folder's trash, and in a Home when it was not its owner.
	By string `json:"by,omitempty"`
	// Replaced marks an earlier version of a file an app saved over (open_save.go); the file itself is still there.
	Replaced bool `json:"replaced,omitempty"`
}

// TrashItem is a deleted item as the pages show it.
type TrashItem struct {
	// ID is the folder it was in and its trash entry ("home/3f…").
	ID   string `json:"id"`
	Name string `json:"name"`
	Path string `json:"path"`
	// Place is the name of the Library folder it was in, when that isn't among the person's places now (it is unused and
	// empty).
	Place   string    `json:"place,omitempty"`
	Dir     bool      `json:"dir"`
	Size    int64     `json:"size"`
	Deleted time.Time `json:"deleted"`
	Expires time.Time `json:"expires"`
	// Mine is whether the person may delete it for good: not what someone else deleted from a shared folder, nor what
	// they deleted from another's Home. By is who deleted it, when that was someone else.
	Mine bool   `json:"mine"`
	By   string `json:"by,omitempty"`
	// Replaced is true for an earlier version of a file an app saved over.
	Replaced bool `json:"replaced,omitempty"`
}

const (
	trashDir   = internalDir + "/trash"
	uploadsDir = internalDir + "/uploads"
)

// internalMode is Drive's folder's mode: the person's alone in a Home, the household's in a shared folder.
func (r davRoot) internalMode() os.FileMode {
	if r.dirMode&0o070 != 0 {
		return 0o770 | os.ModeSetgid
	}
	return 0o700
}

// ensureInternal makes Drive's folder (at the top of the root's volume) and one folder in it (trash, uploads), owned as
// the root's files are.
func ensureInternal(r davRoot, sub string) error {
	for _, dir := range []string{internalDir, sub} {
		info, err := r.box().Lstat(dir)
		if err == nil {
			if !info.IsDir() {
				return errors.New("Drive's folder is not a folder")
			}
			continue
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		mode := r.internalMode()
		if err := r.box().Mkdir(dir, mode.Perm()); err != nil && !errors.Is(err, fs.ErrExist) {
			return err
		}
		if err := r.box().Lchown(dir, r.uid, r.gid); err != nil {
			return err
		}
		if err := r.box().Chmod(dir, mode); err != nil {
			return err
		}
	}
	return nil
}

// newID is a trash entry's or an upload's ID: 24 hex digits.
func newID() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// toTrash is the person's delete on Drive's pages: what they shared goes with it, and no later file has the share.
func (f *davFS) toTrash(t target, now time.Time) error {
	return f.shares.taking(t.root, t.rel, func() error { return moveToTrash(t, f.person, now) })
}

// moveToTrash moves an item to its folder's trash.
func moveToTrash(t target, p Person, now time.Time) error {
	info, err := t.root.root.Lstat(t.rel)
	if err != nil {
		return err
	}
	note := trashNote{Path: t.root.stored(t.rel), Dir: info.IsDir(), Size: info.Size(), Deleted: now.UTC()}
	if info.IsDir() {
		note.Size = treeSize(t.root, t.rel)
	}
	if t.root.key != "home" {
		note.By = p.ID
	}
	return trashAs(t.root, t.rel, note)
}

// trashAs moves an item to its folder's trash with a note of its own.
func trashAs(r davRoot, rel string, note trashNote) error {
	if err := ensureInternal(r, trashDir); err != nil {
		return err
	}
	raw, _ := json.Marshal(note)
	entry := path.Join(trashDir, newID())
	if err := writeRootFile(r, entry+".json", raw); err != nil {
		return err
	}
	if err := makeInternalDir(r, entry); err != nil {
		_ = r.box().Remove(entry + ".json")
		return err
	}
	if err := moveBetween(r, rel, r.inBox(), path.Join(entry, "item"), true); err != nil {
		_ = r.box().Remove(entry)
		_ = r.box().Remove(entry + ".json")
		return err
	}
	// (What an old document among someone's saves was is of no use once it is here.)
	if f, mark, err := openItem(r.box(), path.Join(entry, "item")); err == nil {
		if strings.HasPrefix(mark, wasMark) {
			_ = unix.Fremovexattr(int(f.Fd()), shareMark)
		}
		f.Close()
	}
	return nil
}

func makeInternalDir(r davRoot, rel string) error {
	mode := r.internalMode()
	if err := r.box().Mkdir(rel, mode.Perm()); err != nil {
		return err
	}
	if err := r.box().Lchown(rel, r.uid, r.gid); err != nil {
		return err
	}
	return r.box().Chmod(rel, mode)
}

// writeRootFile writes a small file of Drive's in its folder on a root's volume (temporary name, then rename), owned as the root's files.
func writeRootFile(r davRoot, rel string, data []byte) error {
	tmp := rel + ".tmp-" + newID()
	f, err := r.box().OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_ = f.Chown(r.uid, r.gid)
	_ = f.Chmod(r.fileMode)
	if _, err := f.Write(data); err != nil {
		f.Close()
		_ = r.box().Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = r.box().Remove(tmp)
		return err
	}
	if err := r.box().Rename(tmp, rel); err != nil {
		_ = r.box().Remove(tmp)
		return err
	}
	return nil
}

func treeSize(r davRoot, rel string) int64 {
	var total int64
	_ = fs.WalkDir(r.root.FS(), rel, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if entry.Type().IsRegular() {
			if info, err := entry.Info(); err == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return total
}

func readTrashNote(r davRoot, id string) (trashNote, bool) {
	raw, err := r.box().ReadFile(path.Join(trashDir, id+".json"))
	if err != nil {
		return trashNote{}, false
	}
	var note trashNote
	if json.Unmarshal(raw, &note) != nil || note.Path == "" {
		return trashNote{}, false
	}
	return note, true
}

func trashEntries(r davRoot) []string {
	dir, err := r.box().Open(trashDir)
	if err != nil {
		return nil
	}
	defer dir.Close()
	names, _ := dir.Readdirnames(-1)
	var ids []string
	for _, name := range names {
		if id, ok := strings.CutSuffix(name, ".json"); ok && validID(id) {
			ids = append(ids, id)
		}
	}
	return ids
}

func validID(id string) bool {
	if len(id) != 24 {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}

func (d *Drive) handleTrashList(w http.ResponseWriter, r *http.Request) {
	fsys, p := d.openFor(r)
	defer fsys.Close()
	items := []TrashItem{}
	names := map[string]string{}
	if fsys.config != nil {
		for _, other := range fsys.config.People {
			names[other.ID] = other.shownName()
		}
	}
	fsys.openShares()
	roots := fsys.trashRoots()
	keys := slices.Sorted(maps.Keys(roots))
	seen := map[string]bool{} // (a folder shared in a shared folder: one item, once)
	for _, key := range keys {
		root := roots[key]
		if root.view && !root.whole {
			continue // nothing of it is theirs to restore
		}
		for _, id := range trashEntries(root) {
			note, rel, ok := fsys.trashedFrom(root, id)
			if !ok || root.share != "" && (note.By != p.ID || seen[id]) {
				continue
			}
			seen[id] = true
			item := TrashItem{ID: key + "/" + id, Name: path.Base(rel),
				Path: "/" + root.shown + "/" + rel, Dir: note.Dir, Size: note.Size, Deleted: note.Deleted,
				Expires: note.Deleted.Add(TrashKeep), Mine: root.mayRemove(note, p), Replaced: note.Replaced}
			top, _, _ := strings.Cut(root.shown, "/")
			item.Place = fsys.unlisted[top]
			if note.By != "" && note.By != p.ID {
				item.By = names[note.By]
			}
			items = append(items, item)
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Deleted.After(items[j].Deleted) })
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "keep_days": int(TrashKeep / (24 * time.Hour))})
}

// mayRemove is whether a person may delete a trash item for good: in their own Home every one, in a shared folder of the
// household what they deleted themselves (another's stays for them; anyone in the folder may still restore it), and in
// another's Home none. What was beside a space's Library folders is the admin's who sees the space whole: whoever deleted
// it (before the space had such folders) may not see it any more.
func (r davRoot) mayRemove(note trashNote, p Person) bool {
	return r.whole || r.share == "" && (note.By == "" || note.By == p.ID || r.owner == p.ID)
}

// trashRoots are the roots with a trash of the person's: every one they see, and what is left of the lost.
func (f *davFS) trashRoots() map[string]davRoot {
	roots := maps.Clone(f.roots)
	maps.Copy(roots, f.lost)
	return roots
}

// trashedFrom reads a trash item that was in this root (the folders of a space share its trash), and its path there. A
// space seen whole has only what was in none of its Library folders, also of one that can't be opened now.
func (f *davFS) trashedFrom(root davRoot, id string) (trashNote, string, bool) {
	note, ok := readTrashNote(root, id)
	if !ok {
		return trashNote{}, "", false
	}
	rel, ok := root.fromStored(note.Path)
	if ok && root.whole {
		for _, at := range f.config.placesOn(root.volume) {
			if strings.HasPrefix(note.Path, at+"/") {
				return trashNote{}, "", false
			}
		}
	}
	return note, rel, ok
}

// trashTarget finds a trash item by its page ID, in a root whose trash is the person's to restore from.
func trashTarget(fsys *davFS, id string) (davRoot, string, trashNote, error) {
	key, entry, ok := strings.Cut(id, "/")
	root, found := fsys.root(key)
	if !found {
		root, found = fsys.lost[key]
	}
	if ok && fsys.away[key] {
		return davRoot{}, "", trashNote{}, errStorage
	}
	if !ok || !found || !validID(entry) {
		return davRoot{}, "", trashNote{}, errNotFound
	}
	note, _, ok := fsys.trashedFrom(root, entry)
	if !ok || root.share != "" && note.By != fsys.person.ID {
		return davRoot{}, "", trashNote{}, errNotFound
	}
	if root.view && !root.whole {
		return davRoot{}, "", trashNote{}, errForbidden
	}
	return root, entry, note, nil
}

func (d *Drive) handleTrashRestore(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if len(body.IDs) == 0 || len(body.IDs) > 1000 {
		d.fail(w, errBadRequest)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	results := make([]transferResult, 0, len(body.IDs))
	for _, id := range body.IDs {
		res := transferResult{Path: id}
		to, err := restoreOne(fsys, id)
		if err != nil {
			res.Error = fileError(err).Code
		} else {
			res.To = to
		}
		results = append(results, res)
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

// restoreOne puts a trash item back where it was (the folders above it made again if they are gone), under a free
// name if something else has its name now. A folder deleted before it became a Library folder, or before one was in it,
// goes back into the one that is there now.
func restoreOne(fsys *davFS, id string) (string, error) {
	root, entry, note, err := trashTarget(fsys, id)
	if err != nil {
		return "", err
	}
	// The note is Drive's own, but the folder is the household's: check the path as the pages' paths are.
	rel, _ := root.fromStored(note.Path)
	if checkRel(rel) != nil {
		return "", errBadRequest
	}
	if root.root == nil { // (a lost place is made again)
		if root.root, err = openPlace(root.store, root.at, true); err != nil {
			return "", root.fault(err)
		}
		defer root.root.Close()
	}
	if err := makeDirs(root, path.Dir(rel)); err != nil {
		return "", root.fault(err)
	}
	var places []string
	if root.whole {
		places = fsys.config.placesOn(root.volume)
	}
	to, err := putBack(root, path.Join(trashDir, entry, "item"), rel, places)
	if err != nil {
		return "", root.fault(err)
	}
	_ = root.box().Remove(path.Join(trashDir, entry))
	_ = root.box().Remove(path.Join(trashDir, entry+".json"))
	fsys.restored(root, to)
	return target{root: root, rel: to}.display(), nil
}

// putBack moves an item of the trash to rel in its root, under a free name if that is taken, and says where it is. A
// Library folder's place (in places), and a folder that holds one, stays the folder it is, as apps have it mounted: what
// was in the deleted one is put in it. Whatever fails on the way leaves the rest in the trash.
func putBack(root davRoot, item, rel string, places []string) (string, error) {
	leads := slices.ContainsFunc(places, func(at string) bool { return at == rel || strings.HasPrefix(at, rel+"/") })
	if leads && isDir(root.root, rel) && isDir(root.box(), item) {
		dir, err := root.box().Open(item)
		if err != nil {
			return "", err
		}
		names, err := dir.Readdirnames(-1)
		dir.Close()
		if err != nil {
			return "", err
		}
		for _, name := range names {
			if _, err := putBack(root, path.Join(item, name), path.Join(rel, name), places); err != nil {
				return "", err
			}
		}
		return rel, root.box().Remove(item)
	}
	dir := path.Dir(rel)
	for tries := 0; ; tries++ {
		// A name made in between is never overwritten: the next free one is taken.
		to := path.Join(dir, freeName(root, dir, path.Base(rel)))
		if err := moveBetween(root.inBox(), item, root, to, false); !errors.Is(err, errExists) || tries == 4 {
			return to, err
		}
	}
}

func isDir(root *os.Root, rel string) bool {
	info, err := root.Lstat(rel)
	return err == nil && info.IsDir()
}

func (d *Drive) handleTrashRemove(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
		// All empties the whole trash (of every folder the person sees).
		All bool `json:"all"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	if !body.All && (len(body.IDs) == 0 || len(body.IDs) > 1000) {
		d.fail(w, errBadRequest)
		return
	}
	fsys, p := d.openFor(r)
	defer fsys.Close()
	// Gone for good is only for what is the person's to delete (mayRemove), and emptying the trash leaves the rest.
	ids := body.IDs
	if body.All {
		ids = nil
		for key, root := range fsys.trashRoots() {
			if root.view && !root.whole {
				continue
			}
			for _, id := range trashEntries(root) {
				if note, _, ok := fsys.trashedFrom(root, id); ok && root.mayRemove(note, p) {
					ids = append(ids, key+"/"+id)
				}
			}
		}
	}
	results := make([]transferResult, 0, len(ids))
	for _, id := range ids {
		res := transferResult{Path: id}
		root, entry, note, err := trashTarget(fsys, id)
		if err == nil && !root.mayRemove(note, p) {
			err = errForbidden
		}
		if err == nil {
			err = removeTrashEntry(root, entry)
		}
		if err != nil {
			res.Error = fileError(err).Code
		}
		results = append(results, res)
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

func removeTrashEntry(root davRoot, entry string) error {
	if _, err := root.box().Lstat(path.Join(trashDir, entry+".json")); err != nil {
		return err
	}
	if err := root.box().RemoveAll(path.Join(trashDir, entry)); err != nil {
		return err
	}
	return root.box().Remove(path.Join(trashDir, entry+".json"))
}

// purge deletes trash items older than TrashKeep and uploads nobody carried on with for uploadKeep, in every Home
// and shared folder mounted.
func (d *Drive) purge(now time.Time) {
	d.forgetFinished(now)
	c := d.currentConfig()
	if c == nil {
		return
	}
	c = onlyMounted(c)
	var roots []davRoot
	for _, p := range c.People {
		if p.Home {
			if root, err := os.OpenRoot(HomePath(p.ID)); err == nil {
				roots = append(roots, davRoot{root: root})
			}
		}
	}
	for _, s := range c.Shared {
		if root, err := os.OpenRoot(SharedPath(s.Group)); err == nil {
			roots = append(roots, davRoot{root: root})
		}
	}
	for _, root := range roots {
		for _, id := range trashEntries(root) {
			note, ok := readTrashNote(root, id)
			if ok && now.Sub(note.Deleted) < TrashKeep {
				continue
			}
			if !ok {
				// A note that can't be read: go by when it was written.
				info, err := root.root.Lstat(path.Join(trashDir, id+".json"))
				if err != nil || now.Sub(info.ModTime()) < TrashKeep {
					continue
				}
			}
			if err := removeTrashEntry(root, id); err != nil {
				d.log.Warn("a trash item could not be deleted", "error", err)
			}
		}
		purgeUploads(root, now)
		_ = root.root.Close()
	}
}

func (d *Drive) purgeLoop(ctx context.Context) {
	d.purge(time.Now())
	tick := time.NewTicker(time.Hour)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-tick.C:
			d.purge(now)
		}
	}
}
