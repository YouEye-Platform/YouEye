package drive

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/netip"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Drive as a WOPI host: office apps read and save the document a person opened through this API, server to server. An
// office app reaches it only at its own network's gateway (the Control Panel puts a doorway there, and Drive's network
// rules let only these apps in), with the token the person's page gave it, from its own addresses. A token is good for
// one file; nothing here lists files, makes new ones or renames any.

const (
	wopiFiles    = "/wopi/files/"
	maxLockBytes = 1024
	// proofFor is how old a signed call may be (WOPI's own rule).
	proofFor = 20 * time.Minute
)

// wopiSource is the address an office app reaches a file at.
func wopiSource(h *Handler, file string) string {
	return "http://" + net.JoinHostPort(h.Wopi.Gateway, strconv.Itoa(WopiDoorPort)) + wopiFiles + file
}

func (d *Drive) wopiHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /wopi/{$}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"service": "drive"})
	})
	mux.HandleFunc("GET /wopi/files/{file}", d.wopiCall(d.wopiCheckFileInfo))
	mux.HandleFunc("POST /wopi/files/{file}", d.wopiCall(d.wopiOverride))
	mux.HandleFunc("GET /wopi/files/{file}/contents", d.wopiCall(d.wopiGetFile))
	mux.HandleFunc("POST /wopi/files/{file}/contents", d.wopiCall(d.wopiPutFile))
	return mux
}

// wopiRequest is a call Drive has checked: whose token it brings, for which file.
type wopiRequest struct {
	session openSession
	token   string
	person  Person
	web     *WebConfig
}

// wopiCall lets through only a call from the app the token was given to, for the token's file, signed by the app when
// it says it signs its calls. Every refusal of a token looks the same.
func (d *Drive) wopiCall(next func(http.ResponseWriter, *http.Request, wopiRequest)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		token := r.URL.Query().Get("access_token")
		if token == "" {
			token, _ = strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		}
		s, h, p, ok := d.openedBy(token)
		web := d.webConfig()
		if !ok || web == nil || s.Kind != openWopi || h.Wopi == nil || s.File != r.PathValue("file") || !h.Wopi.from(r.RemoteAddr) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if !d.wopiProven(r, h, token) {
			d.log.Warn("an office app's call was not signed with its key", "app", h.App)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		d.appAsked(token, s)
		next(w, r, wopiRequest{session: s, token: token, person: p, web: web})
	}
}

// from is whether an address is one of the app's own.
func (w *WopiHandler) from(remote string) bool {
	at, err := netip.ParseAddrPort(remote)
	if err != nil {
		return false
	}
	own, err := netip.ParsePrefix(w.Clients)
	return err == nil && own.Contains(at.Addr().Unmap())
}

// wopiProven checks the call's proof when the app's discovery has keys. An app that made new keys (it was set up again)
// is asked for them once.
func (d *Drive) wopiProven(r *http.Request, h *Handler, token string) bool {
	for _, fresh := range []time.Duration{discoveryFresh, discoveryRetry} {
		found, err := d.discoveries.get(r.Context(), h, fresh)
		if err != nil {
			// The token was given for a page of its discovery: without that, nothing says whether it signs.
			return false
		}
		if len(found.proof) == 0 || provenBy(r, found.proof, token, time.Now()) {
			return true
		}
	}
	return false
}

// provenBy checks X-WOPI-Proof as WOPI has it: the token, the called address in capitals and the time, signed with the
// app's key of now or the one before.
func provenBy(r *http.Request, keys []*rsa.PublicKey, token string, now time.Time) bool {
	ticks, err := strconv.ParseInt(r.Header.Get("X-WOPI-TimeStamp"), 10, 64)
	if err != nil {
		return false
	}
	// The time is in 100 ns since the year 1.
	const unixTicks = 621355968000000000
	at := time.Unix((ticks-unixTicks)/10_000_000, 0)
	if age := now.Sub(at); age > proofFor || age < -proofFor {
		return false
	}
	called := strings.ToUpper("http://" + r.Host + r.RequestURI)
	var signed []byte
	for _, part := range [][]byte{[]byte(token), []byte(called), binary.BigEndian.AppendUint64(nil, uint64(ticks))} {
		signed = binary.BigEndian.AppendUint32(signed, uint32(len(part)))
		signed = append(signed, part...)
	}
	digest := sha256.Sum256(signed)
	matches := func(key *rsa.PublicKey, header string) bool {
		sig, err := base64.StdEncoding.DecodeString(r.Header.Get(header))
		return err == nil && len(sig) > 0 && rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], sig) == nil
	}
	if matches(keys[0], "X-WOPI-Proof") || matches(keys[0], "X-WOPI-ProofOld") {
		return true
	}
	return len(keys) > 1 && matches(keys[1], "X-WOPI-Proof")
}

// wopiFail answers an error as WOPI has it.
func (d *Drive) wopiFail(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	switch e := fileError(err); {
	case isGone(err):
		status = http.StatusNotFound
	case e == errTooLarge:
		status = http.StatusRequestEntityTooLarge
	case e == errStorage || e == errMoving:
		status = http.StatusServiceUnavailable
	default:
		d.log.Warn("an office app's call failed", "error", err)
	}
	w.WriteHeader(status)
}

// wopiTime is a time as office apps read it (ISO 8601 with seven digits, UTC).
func wopiTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.0000000Z") }

func (d *Drive) wopiCheckFileInfo(w http.ResponseWriter, _ *http.Request, q wopiRequest) {
	fsys, t, info, err := d.openedFile(q.session, q.person)
	if err != nil {
		d.wopiFail(w, err)
		return
	}
	defer fsys.Close()
	write := q.session.Write && mayChange(fsys, q.session.Path)
	name := path.Base(t.rel)
	owner := "household"
	if t.root.owner != "" {
		owner = t.root.owner
	}
	friendly := q.person.Name
	if friendly == "" {
		friendly = q.person.Username
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"BaseFileName":               name,
		"FileExtension":              path.Ext(name),
		"Size":                       info.Size(),
		"Version":                    fileVersion(info),
		"LastModifiedTime":           wopiTime(info.ModTime()),
		"OwnerId":                    owner,
		"UserId":                     q.person.ID,
		"UserFriendlyName":           friendly,
		"UserCanWrite":               write,
		"ReadOnly":                   !write,
		"UserCanNotWriteRelative":    true,
		"UserCanRename":              false,
		"SupportsUpdate":             true,
		"SupportsLocks":              true,
		"SupportsGetLock":            true,
		"SupportsExtendedLockLength": true,
		"PostMessageOrigin":          strings.TrimSuffix(q.web.Origin, "/"),
	})
}

func (d *Drive) wopiGetFile(w http.ResponseWriter, r *http.Request, q wopiRequest) {
	fsys, t, _, err := d.openedFile(q.session, q.person)
	if err != nil {
		d.wopiFail(w, err)
		return
	}
	defer fsys.Close()
	f, err := t.root.open(t.rel)
	if err != nil {
		d.wopiFail(w, err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = fs.ErrNotExist
	}
	if err != nil {
		d.wopiFail(w, err)
		return
	}
	if most, err := strconv.ParseInt(r.Header.Get("X-WOPI-MaxExpectedSize"), 10, 64); err == nil && info.Size() > most {
		w.WriteHeader(http.StatusPreconditionFailed)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-WOPI-ItemVersion", fileVersion(info))
	http.ServeContent(w, r, "", time.Time{}, f)
}

// wopiPutFile saves the document. An app that holds the file's lock, or finds none (its own ran out while the computer
// slept), saves; one with another lock than the file's is told which it is.
func (d *Drive) wopiPutFile(w http.ResponseWriter, r *http.Request, q wopiRequest) {
	if override := r.Header.Get("X-WOPI-Override"); override != "PUT" {
		w.WriteHeader(http.StatusNotImplemented)
		return
	}
	if !q.session.Write {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	lock := r.Header.Get("X-WOPI-Lock")
	d.withOpens(func(s *openStore, now time.Time) bool {
		if held := s.Locks[q.session.File].Lock; held != "" && held == lock {
			s.heard[q.session.File] = heardLock{lock, now}
		}
		return false
	})
	info, err := d.saveOpened(q.session, q.token, q.person, pacedBody(w, r), r.ContentLength, lock, nil)
	if err != nil {
		if locked := (*lockedError)(nil); errors.As(err, &locked) {
			lockConflict(w, locked.held, "The document is locked by another editor")
			return
		}
		if err == errTokenOver || fileError(err) == errForbidden {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		d.wopiFail(w, err)
		return
	}
	w.Header().Set("X-WOPI-ItemVersion", fileVersion(info))
	writeJSON(w, http.StatusOK, map[string]string{"LastModifiedTime": wopiTime(info.ModTime())})
}

// lockOf is the lock a file has now. It is the document's, which people edit together in one office app, and lasts only
// while one of them may still change the file: once nobody may (their share ended, or is to look at only), nothing can
// be saved under it, and it would only keep others from saving.
func (d *Drive) lockOf(file string) (string, bool) {
	var lock openLock
	var by []openSession
	d.withOpens(func(s *openStore, now time.Time) bool {
		l, ok := s.Locks[file]
		if !ok || !now.Before(l.Expires) {
			return false
		}
		lock = l
		for _, open := range s.Sessions {
			if open.File == file && open.Kind == openWopi && open.Write && (l.App == "" || open.App == l.App) && !open.over(now) {
				by = append(by, *open)
			}
		}
		return false
	})
	if lock.Lock == "" || slices.ContainsFunc(by, d.mayStillSave) {
		return lock.Lock, lock.Lock != ""
	}
	d.withOpens(func(s *openStore, _ time.Time) bool {
		if s.Locks[file] != lock {
			return false // (locked anew meanwhile)
		}
		delete(s.Locks, file)
		return true
	})
	return "", false
}

// restarted is whether an app that asks for a file's lock under a name of its own has forgotten the one it had, and
// nobody holds that: a System update takes Drive and the app away together, so the app can't give its lock back. started
// is when the app was last started (zero: not known): a lock nobody used since then is forgotten, however many people
// have the file open, as one they all had together. Any other lock is when the file is open in this page alone, in this
// app, and nobody named the lock since Drive runs: an app that kept running may have let go of the file while Drive was
// away. (One that still has it names its lock when the page opens the file there again.)
func (s *openStore) restarted(by openSession, started, now time.Time) bool {
	held, ok := s.Locks[by.File]
	if !ok || held.App != by.App {
		return false
	}
	heard := s.heard[by.File]
	if heard.lock != held.Lock {
		heard = heardLock{}
	}
	if !started.IsZero() && held.Expires.Add(-lockFor).Before(started) && heard.at.Before(started) {
		return true
	}
	if heard.lock != "" {
		return false
	}
	for _, open := range s.Sessions {
		if open.File == by.File && open.Write && open.ID != by.ID && !open.over(now) {
			return false
		}
	}
	return true
}

// lockedByApp is whether an open file's own app has it locked under another name than lock.
func (d *Drive) lockedByApp(by openSession, lock string) (locked bool) {
	if held, _ := d.lockOf(by.File); held == "" || held == lock {
		return false
	}
	d.withOpens(func(s *openStore, _ time.Time) bool { locked = s.Locks[by.File].App == by.App; return false })
	return locked
}

// mayStillSave is whether the person of an open file may still change it, and use the app. (An app that is away for now
// comes back to what it had open, and so does a disk. So does a file whose name alone is missing, in a folder that is
// there: another program may be putting a new version in its place. One that is gone for good keeps its lock until that
// ends by itself.)
func (d *Drive) mayStillSave(s openSession) bool {
	c := d.currentConfig()
	p, here := c.Person(s.Person)
	if !here || c.handler(s.App, s.Person) == nil && !c.away(s.App) {
		return false
	}
	fsys := d.filesFor(c, p)
	defer fsys.Close()
	t, _, err := openable(fsys, s.Path)
	if errors.Is(err, fs.ErrNotExist) {
		var folder fs.FileInfo
		if t, err = resolve(fsys, s.Path); err == nil && (t.sole || t.top()) {
			return false
		}
		if err == nil {
			folder, err = t.root.root.Lstat(path.Dir(t.rel))
		}
		if err == nil && !folder.IsDir() {
			return false
		}
	}
	if err != nil {
		return fileError(err) == errStorage
	}
	file, err := d.fileID(t)
	return err == nil && file == s.File && mayChange(fsys, s.Path)
}

// lockConflict is WOPI's 409: the lock the file has now ("" for none), and why.
func lockConflict(w http.ResponseWriter, held, why string) {
	w.Header().Set("X-WOPI-Lock", held)
	w.Header().Set("X-WOPI-LockFailureReason", why)
	w.WriteHeader(http.StatusConflict)
}

// wopiOverride is WOPI's calls on a file that are told apart by X-WOPI-Override. Drive has the locks; the rest (a copy
// beside the file, a rename, a delete) it does not offer.
func (d *Drive) wopiOverride(w http.ResponseWriter, r *http.Request, q wopiRequest) {
	override := r.Header.Get("X-WOPI-Override")
	switch override {
	case "LOCK", "UNLOCK", "REFRESH_LOCK", "GET_LOCK":
	default:
		w.WriteHeader(http.StatusNotImplemented)
		return
	}
	fsys, _, info, err := d.openedFile(q.session, q.person)
	if err != nil {
		d.wopiFail(w, err)
		return
	}
	may := q.session.Write && mayChange(fsys, q.session.Path)
	fsys.Close()
	if override == "GET_LOCK" {
		held, _ := d.lockOf(q.session.File)
		w.Header().Set("X-WOPI-Lock", held)
		w.WriteHeader(http.StatusOK)
		return
	}
	if !may {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	lock, old := r.Header.Get("X-WOPI-Lock"), r.Header.Get("X-WOPI-OldLock")
	if lock == "" || len(lock) > maxLockBytes || len(old) > maxLockBytes {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	var started time.Time
	if override == "LOCK" && old == "" && d.lockedByApp(q.session, lock) {
		// About to be refused: is it a lock the app forgot? (Asked before the save lock is taken: it may take seconds.)
		started = d.appsService().door.started(r.Context(), d.currentConfig().Door, q.session.App)
	}
	why := ""
	// (Not while a save is taking its place under the lock of before.)
	d.opens.saving.Lock()
	defer d.opens.saving.Unlock()
	held, _ := d.lockOf(q.session.File)
	d.withOpens(func(s *openStore, now time.Time) bool {
		if override == "LOCK" && old == "" && held != lock && s.restarted(q.session, started, now) {
			held = "" // (the app forgot the lock it had)
		}
		expected := lock
		if override == "LOCK" && old != "" {
			expected = old // (unlock and lock again in one call)
		}
		if held != expected && (held != "" || override != "LOCK" || old != "") {
			why = fmt.Sprintf("%s with another lock than the document's", override)
			return false
		}
		if override == "UNLOCK" {
			delete(s.Locks, q.session.File)
		} else {
			s.Locks[q.session.File] = openLock{Lock: lock, Expires: now.Add(lockFor), App: q.session.App}
			s.heard[q.session.File] = heardLock{lock, now}
		}
		return true
	})
	if why != "" {
		lockConflict(w, held, why)
		return
	}
	w.Header().Set("X-WOPI-ItemVersion", fileVersion(info))
	w.WriteHeader(http.StatusOK)
}
