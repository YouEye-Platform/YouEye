package drive

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

// Saving from an app: the whole new file is written beside the uploads first and then takes the old one's name, so
// nobody ever sees half a file. The version before is kept in the trash when it is not one an app saved while the file
// was open (the first save, or a change made elsewhere in between): an app saves every few minutes, and the trash
// keeps the version worth going back to. One with nothing in it, empty or as Drive made it (documents.go), is none.

var (
	errTooLarge = &apiError{http.StatusRequestEntityTooLarge, "too_large"}
	errStale    = &apiError{http.StatusPreconditionFailed, "changed"}
	errInOffice = &apiError{http.StatusConflict, "open_in_office"}
	errMoving   = &apiError{http.StatusServiceUnavailable, "busy"}
	// errAway is a file open in an app that is away for now: what waits to be saved is sent again later.
	errAway = &apiError{http.StatusServiceUnavailable, "busy"}
	// errTokenOver is a token that ended, or whose person lost the file or the app, while its save was on the way.
	errTokenOver = &apiError{http.StatusNotFound, "not_found"}
)

// fileVersion is a file's version: its time and size.
func fileVersion(info fs.FileInfo) string {
	return strconv.FormatInt(info.ModTime().UnixNano(), 16) + "-" + strconv.FormatInt(info.Size(), 16)
}

// lockedError is a save under another lock than the one the file has.
type lockedError struct{ held string }

func (e *lockedError) Error() string { return "the document is locked by another editor" }

// saveOpened writes body over an open file. match, when not nil, is asked whether the version there now is the one the
// app changed; lock is the lock an office app says it holds. It answers the file as saved.
//
// The body can take long, so everything that allows the save is asked before it and again when the file is about to
// take its place: the token, the person's rights to the file and the app, and the lock.
func (d *Drive) saveOpened(s openSession, token string, p Person, body io.Reader, size int64, lock string,
	match func(version string) bool) (fs.FileInfo, error) {
	if err := d.lockedFor(s, lock); err != nil {
		return nil, err
	}
	fsys, t, info, err := d.openedFile(s, p)
	if err != nil {
		return nil, err
	}
	defer fsys.Close()
	if !s.Write || !mayChange(fsys, s.Path) {
		return nil, errForbidden
	}
	if match != nil && !match(fileVersion(info)) {
		return nil, errStale
	}
	if _, _, free, ok := statSpace(t.root.volume); ok && size > free {
		return nil, errTooLarge
	}
	if err := ensureInternal(t.root, uploadsDir); err != nil {
		return nil, tooLarge(err)
	}
	part := path.Join(uploadsDir, newID()+".part")
	if err := writePart(t.root.inBox(), part, body); err != nil {
		_ = t.root.box().Remove(part)
		return nil, tooLarge(err)
	}

	d.opens.saving.Lock()
	defer d.opens.saving.Unlock()
	info, err = d.replaceOpened(s, token, lock, t, part, match)
	if err != nil {
		_ = t.root.box().Remove(part)
		return nil, err
	}
	fsys.touched(t.root, t.rel)
	d.withOpens(func(store *openStore, _ time.Time) bool {
		open := store.Sessions[tokenHash(token)]
		if open == nil {
			return false
		}
		open.Saved = fileVersion(info)
		return true
	})
	return info, nil
}

// replaceOpened puts the whole new file in the open one's place (opens.saving held).
func (d *Drive) replaceOpened(s openSession, token, lock string, t target, part string,
	match func(version string) bool) (fs.FileInfo, error) {
	now, _, p, ok := d.openedBy(token)
	if !ok && now.Kind == openMessage {
		return nil, errAway
	}
	if !ok || now.Path != s.Path {
		return nil, errTokenOver
	}
	if d.beingMoved(s) {
		return nil, errMoving
	}
	if err := d.lockedFor(s, lock); err != nil {
		return nil, err
	}
	fsys, at, info, err := d.openedFile(s, p)
	if err != nil {
		return nil, err
	}
	defer fsys.Close()
	if !mayChange(fsys, s.Path) {
		return nil, errForbidden
	}
	// The same folder on the same disk as before the body: the new file waits there.
	if file, err := d.fileID(at); err != nil || file != s.File {
		return nil, errors.Join(errNotFound, err)
	}
	if match != nil && !match(fileVersion(info)) {
		return nil, errStale
	}
	kept := ""
	if !d.savedWhileOpen(s, fileVersion(info)) && !stillBlank(at, info) {
		if kept, err = keepReplaced(at, p, info, time.Now()); err != nil {
			return nil, tooLarge(err)
		}
	}
	share := ""
	if at.sole {
		share = at.root.share
		err = d.shares.replace(fsys.config, p.ID, share, part)
	} else {
		share = fsys.sharedFileAt(at.root, at.rel)
		err = moveBetween(at.root.inBox(), part, at.root, at.rel, true)
	}
	if err != nil {
		if kept != "" {
			_ = removeTrashEntry(at.root, kept)
		}
		return nil, err
	}
	if share != "" {
		if !at.sole {
			fsys.shares.goOn(at.root.box(), share, at.root.stored(at.rel))
		}
		// The share goes on with the new version, and is the one's in the trash no more.
		if kept != "" && fsys.sharedFileAt(at.root, at.rel) == share {
			if old, _, err := openItem(at.root.box(), path.Join(trashDir, kept, "item")); err == nil {
				_ = unix.Fremovexattr(int(old.Fd()), shareMark)
				old.Close()
			}
		}
	}
	return at.root.root.Lstat(at.rel)
}

// lockedFor is why a save has to wait for an office app's lock: another lock than its own, or any lock for an app that
// takes no part in them (its save would be lost under the office app's next one).
func (d *Drive) lockedFor(s openSession, lock string) error {
	held, _ := d.lockOf(s.File)
	switch {
	case held == "" || s.Kind == openWopi && held == lock:
		return nil
	case s.Kind == openWopi:
		return &lockedError{held}
	}
	return errInOffice
}

// pacedBody is a request's body, given up on when nothing more of it comes for a minute.
func pacedBody(w http.ResponseWriter, r *http.Request) io.Reader {
	return pieceReader{r: r.Body, rc: http.NewResponseController(w)}
}

// tooLarge is a full folder as an app is told of it: the file is over the limit.
func tooLarge(err error) error {
	if e := fileError(err); e == errFull || e == errOwnerFull {
		return errTooLarge
	}
	return err
}

// writePart writes a whole file with its root's owner and mode, on the disk before it takes a name.
func writePart(r davRoot, rel string, body io.Reader) error {
	f, err := r.root.OpenFile(rel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, r.fileMode)
	if err != nil {
		return err
	}
	err = f.Chown(r.uid, r.gid)
	if err == nil {
		err = f.Chmod(r.fileMode)
	}
	if err == nil {
		_, err = io.Copy(f, body)
	}
	if err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

// savedWhileOpen is whether a version of a file is one this session saved, or, for an office app, one that the same app
// saved for someone else who has the document open: they edit it together. Any other version is somebody's own work.
func (d *Drive) savedWhileOpen(s openSession, version string) bool {
	found := false
	d.withOpens(func(store *openStore, now time.Time) bool {
		for _, open := range store.Sessions {
			together := s.Kind == openWopi && open.Kind == openWopi && open.App == s.App && open.Ended.IsZero() && open.works(now)
			if open.File == s.File && open.Saved == version && (open.ID == s.ID || together) {
				found = true
			}
		}
		return false
	})
	return found
}

// keepReplaced puts a file's version of now in its folder's trash and leaves the file where it is: a second name for
// it, which the new version's rename then leaves alone. A volume that takes no second names gets a copy. It answers
// the trash entry. (The note comes first, as in moveToTrash: an entry without one would never be deleted.)
func keepReplaced(t target, p Person, info fs.FileInfo, now time.Time) (string, error) {
	if err := ensureInternal(t.root, trashDir); err != nil {
		return "", err
	}
	note := trashNote{Path: t.root.stored(t.rel), Size: info.Size(), Deleted: now.UTC(), Replaced: true}
	if t.root.key != "home" {
		note.By = p.ID
	}
	raw, _ := json.Marshal(note)
	id := newID()
	entry := path.Join(trashDir, id)
	if err := writeRootFile(t.root, entry+".json", raw); err != nil {
		return "", err
	}
	err := makeInternalDir(t.root, entry)
	if err == nil {
		item := path.Join(entry, "item")
		if err = linkBetween(t.root, t.rel, t.root.inBox(), item); err != nil {
			err = copyFile(t.root, t.rel, t.root.inBox(), item, info, nil)
		}
	}
	if err != nil {
		_ = removeTrashEntry(t.root, id)
		return "", err
	}
	return id, nil
}

// goneFrom runs do, which takes a file or a folder from its name, and closes what was open there once it is gone:
// their next save must not land in whatever gets the name next. While do runs, a save there is refused for now
// (errMoving): a move to another disk copies first and deletes after, and would delete what was saved in between. place
// is where it is on disk (davRoot.place): one file has other names on the pages of those it is shared with.
func (d *Drive) goneFrom(place string, do func() (gone bool, err error)) error {
	hold := func(by int) {
		if d.opens.moving == nil {
			d.opens.moving = map[string]int{}
		}
		if d.opens.moving[place] += by; d.opens.moving[place] == 0 {
			delete(d.opens.moving, place)
		}
	}
	d.opens.saving.Lock()
	hold(1)
	d.opens.saving.Unlock()
	gone, err := false, error(nil)
	defer func() {
		d.opens.saving.Lock()
		defer d.opens.saving.Unlock()
		hold(-1)
		if gone {
			d.closeAt(place)
		}
	}()
	gone, err = do()
	return err
}

// beingMoved is whether an open file is being taken away now (opens.saving held).
func (d *Drive) beingMoved(s openSession) bool {
	for place := range d.opens.moving {
		if under(s.Place, place) {
			return true
		}
	}
	return false
}

func (d *Drive) closeAt(place string) {
	d.withOpens(func(store *openStore, _ time.Time) bool {
		closed := false
		for hash, open := range store.Sessions {
			if under(open.Place, place) {
				delete(store.Sessions, hash)
				delete(store.Locks, open.File)
				closed = true
			}
		}
		return closed
	})
}
