package drive

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Uploads from Drive's pages go in pieces, so a big file (a 4 GB video) survives a phone that sleeps or a network
// that drops: the page starts an upload, sends pieces at the offset Drive says it has, asks where it stands after a
// break, and finishes it. A piece is written to a part file in Drive's folder on the volume it goes to (the same volume,
// so the limit counts it and the finish is a rename). Parts nobody carries on with are deleted after uploadKeep.

// MaxUploadPiece is the most one PUT may carry.
const MaxUploadPiece = 64 << 20

// MaxUploadSize is the largest file the pages upload (the volumes are smaller anyway).
const MaxUploadSize int64 = 1 << 42

type uploadNote struct {
	Person   string    `json:"person"`
	Dir      string    `json:"dir"`
	Name     string    `json:"name"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified,omitzero"`
	Started  time.Time `json:"started"`
	// Finished is where the file went (as the page shows it) once it is in place: the note stays for finishedKeep
	// with no part beside it, so a page that asks again after a lost answer or a restart of Drive gets the path.
	Finished string `json:"finished,omitempty"`
	// Target is the folder under the apps folder the file goes to (apps_web.go): the part waits in the person's Home
	// and is sent to the app at the finish.
	Target string `json:"target,omitempty"`
	// SentAs is the name the file was last sent to the app under, from before it is sent until the app is known not to
	// have it; Unsure is a file the app may have and Drive can't look for: it is not sent again (apps_send.go).
	SentAs string `json:"sentAs,omitempty"`
	Unsure bool   `json:"unsure,omitempty"`
	// Replace is a new version of a file shared with the person: it takes the place of that file (saves.go).
	Replace bool `json:"replace,omitempty"`
	// Root is the root it was started in: one Home's uploads are beside each other whichever share they are for, and an
	// upload is finished only where its start was allowed.
	Root string `json:"root,omitempty"`
}

// startedIn is whether an upload was started in a root. (Notes from before shares have none.)
func (n uploadNote) startedIn(root davRoot) bool {
	return (n.Root == root.key || n.Root == "" && root.share == "") && n.Replace == (root.sole != nil)
}

// UploadState is where an upload stands.
type UploadState struct {
	ID     string `json:"id"`
	Offset int64  `json:"offset"`
	Size   int64  `json:"size"`
	// Path is where the file went, once the upload is finished.
	Path string `json:"path,omitempty"`
}

// finishedUpload is an upload put in place: a page that asks again after its finish answer was lost (the network,
// a proxy's 502) gets the file's path instead of "not found", so it never sends the whole file a second time.
type finishedUpload struct {
	Person string
	Path   string
	Size   int64
	At     time.Time
}

// finishedKeep is how long a finished upload is remembered for that page.
const finishedKeep = time.Hour

// finishedFor is the finished upload id of person p, if it finished in the last finishedKeep: from memory, or from
// its note when Drive has restarted since.
func (d *Drive) finishedFor(fsys *davFS, p Person, id string) (finishedUpload, bool) {
	if v, ok := d.finished.Load(id); ok {
		f := v.(finishedUpload)
		if f.Person != p.ID || time.Since(f.At) > finishedKeep {
			return finishedUpload{}, false
		}
		return f, true
	}
	key, entry, ok := strings.Cut(id, ".")
	root, found := fsys.uploadRoot(key)
	if !ok || !found || !validID(entry) {
		return finishedUpload{}, false
	}
	name := path.Join(uploadsDir, entry+".json")
	info, err := root.box().Lstat(name)
	if err != nil || time.Since(info.ModTime()) > finishedKeep {
		return finishedUpload{}, false
	}
	raw, err := root.box().ReadFile(name)
	var note uploadNote
	if err != nil || json.Unmarshal(raw, &note) != nil || note.Person != p.ID || !note.startedIn(root) || note.Finished == "" {
		return finishedUpload{}, false
	}
	return finishedUpload{Person: p.ID, Path: note.Finished, Size: note.Size, At: info.ModTime()}, true
}

// forgetFinished drops finished uploads older than finishedKeep (the hourly purge).
func (d *Drive) forgetFinished(now time.Time) {
	d.finished.Range(func(key, v any) bool {
		if now.Sub(v.(finishedUpload).At) > finishedKeep {
			d.finished.Delete(key)
		}
		return true
	})
}

// pieceReader renews the connection's read deadline as a piece arrives, so a half-open connection (a phone that
// slept, a Wi-Fi change) ends the request within a minute and lets go of the upload, instead of holding it.
type pieceReader struct {
	r  io.Reader
	rc *http.ResponseController
}

const pieceIdle = time.Minute

func (p pieceReader) Read(b []byte) (int, error) {
	_ = p.rc.SetReadDeadline(time.Now().Add(pieceIdle))
	return p.r.Read(b)
}

func (d *Drive) handleUploadStart(w http.ResponseWriter, r *http.Request) {
	var body struct {
		// Path is the folder it goes in.
		Path string `json:"path"`
		Name string `json:"name"`
		Size int64  `json:"size"`
		// Modified is the file's own time (milliseconds), kept on the uploaded file.
		Modified int64 `json:"modified"`
		// Replace: Path is a file shared with the person, and this is its new version.
		Replace bool `json:"replace"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	fsys, p := d.openFor(r)
	defer fsys.Close()
	if v, rel, ok, err := d.appsPlace(r, body.Path); ok {
		if err == nil {
			err = appsUploadAllowed(v, rel, body.Name, body.Size)
		}
		if err != nil {
			d.fail(w, err)
			return
		}
		home, found := fsys.roots["home"]
		if !found {
			// The part waits in the person's Home: none mounted, nothing to send from.
			d.fail(w, errNoHome)
			return
		}
		dest := target{root: home, rel: "."}
		d.startUpload(w, fsys, p, dest, uploadNote{Person: p.ID, Name: body.Name, Size: body.Size, Target: rel}, body.Modified)
		return
	}
	dest, err := resolveChange(fsys, body.Path)
	if err == nil && !validName(body.Name) {
		err = errBadName
	}
	if err == nil && (body.Size < 0 || body.Size > MaxUploadSize) {
		err = errBadRequest
	}
	if err == nil && body.Replace && !dest.sole {
		err = errBadRequest
	}
	if err == nil && !body.Replace {
		var info os.FileInfo
		if info, err = dest.root.root.Stat(dest.rel); err == nil && !info.IsDir() {
			err = errNotFound
		}
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	note := uploadNote{Person: p.ID, Dir: dest.rel, Name: body.Name, Size: body.Size, Replace: body.Replace}
	d.startUpload(w, fsys, p, dest, note, body.Modified)
}

// startUpload makes an upload's part and note in Drive's folder of dest's root.
func (d *Drive) startUpload(w http.ResponseWriter, fsys *davFS, p Person, dest target, note uploadNote, modified int64) {
	if _, _, free, ok := statSpace(dest.root.volume); ok && free < note.Size {
		d.fail(w, dest.root.fault(errFull))
		return
	}
	if err := ensureInternal(dest.root, uploadsDir); err != nil {
		d.fail(w, dest.root.fault(err))
		return
	}
	note.Started, note.Root = time.Now().UTC(), dest.root.key
	if modified > 0 {
		note.Modified = time.UnixMilli(modified).UTC()
	}
	id := newID()
	raw, _ := json.Marshal(note)
	part := path.Join(uploadsDir, id+".part")
	f, err := dest.root.box().OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, dest.root.fileMode)
	if err == nil {
		if err = f.Chown(dest.root.uid, dest.root.gid); err == nil {
			err = f.Chmod(dest.root.fileMode)
		}
		if cerr := f.Close(); err == nil {
			err = cerr
		}
	}
	if err == nil {
		err = writeRootFile(dest.root, path.Join(uploadsDir, id+".json"), raw)
	}
	if err != nil {
		_ = dest.root.box().Remove(part)
		d.fail(w, dest.root.fault(err))
		return
	}
	writeJSON(w, http.StatusCreated, UploadState{ID: dest.root.key + "." + id, Size: note.Size})
}

// upload finds an upload of the signed-in person's by its page ID ("home.3f…").
func (d *Drive) upload(fsys *davFS, p Person, id string) (davRoot, string, uploadNote, error) {
	key, entry, ok := strings.Cut(id, ".")
	root, found := fsys.uploadRoot(key)
	if ok && fsys.away[key] {
		return davRoot{}, "", uploadNote{}, errStorage
	}
	if !ok || !found || !validID(entry) {
		return davRoot{}, "", uploadNote{}, errNotFound
	}
	if root.view {
		return davRoot{}, "", uploadNote{}, errForbidden // it was theirs to change when the upload began
	}
	raw, err := root.box().ReadFile(path.Join(uploadsDir, entry+".json"))
	if err != nil {
		return davRoot{}, "", uploadNote{}, errNotFound
	}
	var note uploadNote
	if json.Unmarshal(raw, &note) != nil || note.Person != p.ID || !note.startedIn(root) || note.Finished != "" {
		// A finished upload is not carried on with (finishedFor answers for it).
		// Someone else's upload into a shared folder is not this person's to see or carry on either.
		return davRoot{}, "", uploadNote{}, errNotFound
	}
	return root, entry, note, nil
}

func partSize(root davRoot, entry string) (int64, error) {
	info, err := root.box().Lstat(path.Join(uploadsDir, entry+".part"))
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

func (d *Drive) handleUploadStatus(w http.ResponseWriter, r *http.Request) {
	fsys, p := d.openFor(r)
	defer fsys.Close()
	root, entry, note, err := d.upload(fsys, p, r.PathValue("id"))
	var offset int64
	if err == nil && note.Unsure {
		offset = note.Size // the page has nothing more to send: its finish says how it stands
	} else if err == nil {
		offset, err = partSize(root, entry)
	}
	if errors.Is(err, errNotFound) || errors.Is(err, fs.ErrNotExist) {
		// (Without its part, though its note does not say so: a full Home had no room for that.)
		if f, ok := d.finishedFor(fsys, p, r.PathValue("id")); ok {
			writeJSON(w, http.StatusOK, UploadState{ID: r.PathValue("id"), Offset: f.Size, Size: f.Size, Path: f.Path})
			return
		}
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, UploadState{ID: r.PathValue("id"), Offset: offset, Size: note.Size})
}

// takeUpload marks an upload as being worked on (a piece written, its finish, its cancel), one at a time: a page that
// sent a piece again after a break while the first still arrives, or finishes while it does, is answered 409 busy
// and tries again. The mark is the request's own until it lets go (`d.uploading.Delete`).
func (d *Drive) takeUpload(w http.ResponseWriter, entry string) bool {
	if _, busy := d.uploading.LoadOrStore(entry, true); busy {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "busy"})
		return false
	}
	return true
}

// cancelWait is how long a cancel waits for the piece the page has just stopped to end.
var cancelWait = 5 * time.Second

// letGo ends a request's work on an upload. An upload cancelled while this request held it is deleted now, so its
// part never waits a day for the purge, however long the piece took to end.
func (d *Drive) letGo(root davRoot, entry string) {
	if _, cancelled := d.cancelled.LoadAndDelete(entry); cancelled {
		removeUpload(root, entry)
	}
	d.uploading.Delete(entry)
	// A cancel that came between the check and the release left the work to this request: take it back and do it.
	if _, late := d.cancelled.Load(entry); late {
		if _, busy := d.uploading.LoadOrStore(entry, true); !busy {
			d.cancelled.Delete(entry)
			removeUpload(root, entry)
			d.uploading.Delete(entry)
		}
	}
}

func removeUpload(root davRoot, entry string) {
	_ = root.box().Remove(path.Join(uploadsDir, entry+".part"))
	_ = root.box().Remove(path.Join(uploadsDir, entry+".json"))
}

// handleUploadChunk writes one piece at Upload-Offset, which must be where the part ends now (409 with the right
// offset when not: a piece sent twice after a break, or one lost). A piece cut off is kept as far as it came.
func (d *Drive) handleUploadChunk(w http.ResponseWriter, r *http.Request) {
	fsys, p := d.openFor(r)
	defer fsys.Close()
	root, entry, note, err := d.upload(fsys, p, r.PathValue("id"))
	if err != nil {
		d.fail(w, err)
		return
	}
	if !d.takeUpload(w, entry) {
		return
	}
	defer d.letGo(root, entry)
	offset, err := strconv.ParseInt(r.Header.Get("Upload-Offset"), 10, 64)
	if err != nil || offset < 0 {
		d.fail(w, errBadRequest)
		return
	}
	part := path.Join(uploadsDir, entry+".part")
	f, err := root.box().OpenFile(part, os.O_WRONLY, 0)
	if err != nil {
		d.fail(w, err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		d.fail(w, err)
		return
	}
	if info.Size() != offset {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "offset", "offset": info.Size()})
		return
	}
	room := note.Size - offset
	if r.ContentLength > room || r.ContentLength > MaxUploadPiece {
		d.fail(w, errBadRequest)
		return
	}
	limit := min(room, MaxUploadPiece)
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		d.fail(w, err)
		return
	}
	rc := http.NewResponseController(w)
	n, err := io.Copy(f, io.LimitReader(pieceReader{r: r.Body, rc: rc}, limit+1))
	// The answer is written after the body: no deadline for it beyond the server's own.
	_ = rc.SetReadDeadline(time.Time{})
	if n > limit {
		// More than the file's size: drop the piece.
		_ = f.Truncate(offset)
		d.fail(w, errBadRequest)
		return
	}
	if err != nil {
		// A piece cut off (the network, the browser): what arrived stays, the page asks where it stands.
		if fe := fileError(err); fe == errFull {
			_ = f.Truncate(offset)
			d.fail(w, root.fault(errFull))
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "cut", "offset": offset + n})
		return
	}
	_ = root.box().Chtimes(path.Join(uploadsDir, entry+".json"), time.Now(), time.Now())
	writeJSON(w, http.StatusOK, UploadState{ID: r.PathValue("id"), Offset: offset + n, Size: note.Size})
}

// handleUploadFinish puts a whole part in its folder, under a free name ("Video (2).mp4" when the name is taken).
func (d *Drive) handleUploadFinish(w http.ResponseWriter, r *http.Request) {
	fsys, p := d.openFor(r)
	defer fsys.Close()
	root, entry, note, err := d.upload(fsys, p, r.PathValue("id"))
	if err == errNotFound {
		// Finished already: the page did not get the first answer, or sent its finish twice.
		if f, ok := d.finishedFor(fsys, p, r.PathValue("id")); ok {
			writeJSON(w, http.StatusOK, map[string]string{"path": f.Path})
			return
		}
	}
	if err == nil && note.Target != "" {
		d.finishAppUpload(w, r, fsys, p, root, entry)
		return
	}
	if err == nil {
		if !d.takeUpload(w, entry) {
			return
		}
		defer d.letGo(root, entry)
	}
	var size int64
	if err == nil {
		size, err = partSize(root, entry)
	}
	if err == nil && size != note.Size {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "offset", "offset": size})
		return
	}
	part := path.Join(uploadsDir, entry+".part")
	if err == nil && note.Replace {
		if !note.Modified.IsZero() {
			_ = root.box().Chtimes(part, note.Modified, note.Modified)
		}
		if err = d.shares.replace(fsys.config, p.ID, root.share, part); err != nil {
			d.fail(w, root.fault(err))
			return
		}
		shown := target{root: root, rel: root.sole.Name()}.display()
		d.finished.Store(r.PathValue("id"), finishedUpload{Person: p.ID, Path: shown, Size: note.Size, At: time.Now()})
		note.Finished = shown
		if raw, err := json.Marshal(note); err == nil {
			_ = writeRootFile(root, path.Join(uploadsDir, entry+".json"), raw)
		}
		writeJSON(w, http.StatusOK, map[string]string{"path": shown})
		return
	}
	var dir string
	if err == nil {
		// The folder may have been renamed or deleted since the upload started; it is made again where it was.
		if dir = note.Dir; dir != "." {
			err = checkRel(dir)
		}
		if err == nil {
			err = root.fault(makeDirs(root, dir))
		}
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	if !note.Modified.IsZero() {
		_ = root.box().Chtimes(part, note.Modified, note.Modified)
	}
	var to string
	for range 5 {
		to = path.Join(dir, freeName(root, dir, note.Name))
		// Link then remove: a name someone made in between is never overwritten.
		if err = linkFromBox(root, part, to); err == nil || !errors.Is(err, fs.ErrExist) {
			break
		}
	}
	if err != nil {
		d.fail(w, root.fault(err))
		return
	}
	shown := target{root: root, rel: to}.display()
	// Remembered before the part goes, so no request in between finds neither; the note says it too, for a page that
	// asks again after Drive restarted.
	d.finished.Store(r.PathValue("id"), finishedUpload{Person: p.ID, Path: shown, Size: note.Size, At: time.Now()})
	fsys.touched(root, to)
	note.Finished = shown
	if raw, err := json.Marshal(note); err == nil {
		_ = writeRootFile(root, path.Join(uploadsDir, entry+".json"), raw)
	}
	_ = root.box().Remove(part)
	writeJSON(w, http.StatusOK, map[string]string{"path": shown})
}

func (d *Drive) handleUploadCancel(w http.ResponseWriter, r *http.Request) {
	fsys, p := d.openFor(r)
	defer fsys.Close()
	root, entry, _, err := d.upload(fsys, p, r.PathValue("id"))
	if err != nil {
		d.fail(w, err)
		return
	}
	// (Its file on the way to an app stops with it.)
	d.sends.cancel(entry)
	// A page that cancels stops its piece first; that piece's request ends a moment later.
	for waited := time.Duration(0); waited < cancelWait; waited += 100 * time.Millisecond {
		if _, busy := d.uploading.Load(entry); !busy {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if _, busy := d.uploading.LoadOrStore(entry, true); busy {
		// The piece still holds it (its connection not yet seen to end): it deletes the upload when it lets go.
		d.cancelled.Store(entry, true)
		if _, busy := d.uploading.LoadOrStore(entry, true); busy {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		d.cancelled.Delete(entry)
	}
	removeUpload(root, entry)
	// letGo, so a second cancel that came meanwhile (and got 202) leaves no mark behind.
	d.letGo(root, entry)
	w.WriteHeader(http.StatusNoContent)
}

// purgeUploads deletes uploads not carried on with for uploadKeep (and stray files in the uploads folder).
func purgeUploads(root davRoot, now time.Time) {
	dir, err := root.box().Open(uploadsDir)
	if err != nil {
		return
	}
	entries, _ := dir.ReadDir(-1)
	dir.Close()
	latest := map[string]time.Time{}
	parts := map[string]bool{}
	entries = slices.DeleteFunc(entries, func(e os.DirEntry) bool { return e.Name() == path.Base(savesDir) }) // (purgeSaves)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".part") {
			parts[strings.TrimSuffix(e.Name(), ".part")] = true
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		id := strings.TrimSuffix(strings.TrimSuffix(e.Name(), ".json"), ".part")
		if t, ok := latest[id]; !ok || info.ModTime().After(t) {
			latest[id] = info.ModTime()
		}
	}
	for _, e := range entries {
		id := strings.TrimSuffix(strings.TrimSuffix(e.Name(), ".json"), ".part")
		// A note with no part is a finished upload's: kept only for finishedKeep.
		finished := strings.HasSuffix(e.Name(), ".json") && !parts[id]
		if finished {
			// One an app may have, and did not say so, stays as long as any other: the page must not send it again.
			var note uploadNote
			if raw, err := root.box().ReadFile(path.Join(uploadsDir, e.Name())); err == nil && json.Unmarshal(raw, &note) == nil && note.Unsure {
				finished = false
			}
		}
		if now.Sub(latest[id]) > uploadKeep || finished && now.Sub(latest[id]) > finishedKeep {
			_ = root.box().RemoveAll(path.Join(uploadsDir, e.Name()))
		}
	}
}
