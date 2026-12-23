package drive

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path"
	"sync"
	"time"
)

// The last step of an upload into an app's folder: its whole part goes from the person's Home to the app. A big file
// takes longer than a page waits for an answer, and an app must never get it twice, so the send is Drive's own, one per
// upload: the page's finish waits for it a while, is told that it goes on ("busy", sending), and asks again.

// appFinishWait is how long a page's finish waits for the send before it is told to ask again (its calls end at a
// minute).
var appFinishWait = 25 * time.Second

// sendUnheard is how long a send that failed while no page waited is kept for the next finish, which is told of it
// instead of beginning another one.
const sendUnheard = time.Minute

// appSend is one upload's file on its way to an app.
type appSend struct {
	person string
	target string
	cancel context.CancelFunc
	done   chan struct{}
	// The rest is guarded by appSends.mu.
	waiting int       // the finishes waiting for it
	ended   time.Time // when it ended (zero: under way)
	path    string    // where the file is now, as the page shows it
	err     error
}

// appSends are the uploads on their way to an app, by the upload's entry.
type appSends struct {
	mu sync.Mutex
	m  map[string]*appSend
	// sentAs is each upload's note's SentAs, for a Home so full that the note can't be written.
	sentAs map[string]string
}

func (s *appSends) sent(entry, name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if name == "" {
		delete(s.sentAs, entry)
		return
	}
	if s.sentAs == nil {
		s.sentAs = map[string]string{}
	}
	s.sentAs[entry] = name
}

// cancel stops an upload's send, if there is one.
func (s *appSends) cancel(entry string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sentAs, entry)
	if send := s.m[entry]; send != nil {
		send.cancel()
		if !send.ended.IsZero() {
			delete(s.m, entry)
		}
	}
}

// reload stops the sends of people who may no longer use the app or have no Home here now, and forgets old failures.
func (s *appSends) reload(c *Config, apps *appsService) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for entry, send := range s.m {
		if !send.ended.IsZero() {
			if time.Since(send.ended) > sendUnheard {
				delete(s.m, entry)
			}
			continue
		}
		p, ok := c.Person(send.person)
		if !ok || !p.Home || !mayWriteApp(apps.appsFor(c, p), send.target) {
			send.cancel()
		}
	}
}

// mayWriteApp is whether a folder under a person's apps folder is of an app they may change.
func mayWriteApp(v *appView, rel string) bool {
	a, _, err := v.split(rel)
	return err == nil && a.Files.Write
}

// stop ends every send when Drive stops, and waits at most limit for them to note how far they came: one whose file
// the app has not got whole starts again at the page's next finish.
func (s *appSends) stop(limit time.Duration) {
	s.mu.Lock()
	var running []*appSend
	for _, send := range s.m {
		if send.ended.IsZero() {
			send.cancel()
			running = append(running, send)
		}
	}
	s.mu.Unlock()
	timer := time.NewTimer(limit)
	defer timer.Stop()
	for _, send := range running {
		select {
		case <-send.done:
		case <-timer.C:
			return
		}
	}
}

// personHome is the person's Home, where a file waits before it goes to an app. The caller closes its root.
func personHome(p Person) (davRoot, bool) {
	if !p.Home {
		return davRoot{}, false
	}
	root, err := os.OpenRoot(HomePath(p.ID))
	if err != nil {
		return davRoot{}, false
	}
	return davRoot{root: root, uid: p.UID, gid: p.UID, fileMode: 0o600, dirMode: 0o700}, true
}

// finishAppUpload is a page's finish of an upload into an app's folder: it waits for the send there is, or begins it.
func (d *Drive) finishAppUpload(w http.ResponseWriter, r *http.Request, fsys *davFS, p Person, root davRoot, entry string) {
	id := r.PathValue("id")
	d.sends.mu.Lock()
	s := d.sends.m[entry]
	if s != nil && !s.ended.IsZero() && time.Since(s.ended) > sendUnheard {
		delete(d.sends.m, entry)
		s = nil
	}
	if s == nil {
		if !d.takeUpload(w, entry) {
			d.sends.mu.Unlock()
			return
		}
		// Read again now that nobody else works on it: a send may just have ended.
		_, _, note, err := d.upload(fsys, p, id)
		var size int64
		switch {
		case err != nil:
		case note.Unsure:
			err = errAppUnsure
		default:
			size, err = partSize(root, entry)
		}
		if name := d.sends.sentAs[entry]; name != "" {
			note.SentAs = name
		}
		if err == nil && size == note.Size {
			s, err = d.beginSend(p, id, entry, note)
		}
		if s == nil {
			d.sends.mu.Unlock()
			d.letGo(root, entry)
			if f, ok := d.finishedFor(fsys, p, id); ok {
				writeJSON(w, http.StatusOK, map[string]string{"path": f.Path})
			} else if err != nil {
				d.fail(w, err)
			} else {
				writeJSON(w, http.StatusConflict, map[string]any{"error": "offset", "offset": size})
			}
			return
		}
	}
	s.waiting++
	d.sends.mu.Unlock()

	wait := time.NewTimer(appFinishWait)
	defer wait.Stop()
	select {
	case <-s.done:
	case <-wait.C:
	case <-r.Context().Done():
	}
	d.sends.mu.Lock()
	s.waiting--
	ended, shown, err := !s.ended.IsZero(), s.path, s.err
	if ended && r.Context().Err() == nil && d.sends.m[entry] == s {
		delete(d.sends.m, entry) // this page hears of it
	}
	d.sends.mu.Unlock()
	switch {
	case !ended:
		// sending: it goes on, however long it takes; the page asks again without counting these answers as failures.
		writeJSON(w, http.StatusConflict, map[string]any{"error": "busy", "sending": true})
	case err != nil:
		d.fail(w, err)
	default:
		writeJSON(w, http.StatusOK, map[string]string{"path": shown})
	}
}

// beginSend begins an upload's send (sends.mu held, and the upload taken: the send lets go of it).
func (d *Drive) beginSend(p Person, id, entry string, note uploadNote) (*appSend, error) {
	// Its own view of the Home: the request that begins it ends long before.
	home, ok := personHome(p)
	if !ok {
		return nil, errNoHome
	}
	f, err := home.root.Open(path.Join(uploadsDir, entry+".part"))
	if err != nil {
		_ = home.root.Close()
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &appSend{person: p.ID, target: note.Target, cancel: cancel, done: make(chan struct{})}
	if d.sends.m == nil {
		d.sends.m = map[string]*appSend{}
	}
	d.sends.m[entry] = s
	go func() {
		defer cancel()
		defer home.root.Close()
		shown, err := d.sendUpload(ctx, p, home, f, id, entry, note)
		f.Close()
		d.letGo(home, entry)
		d.sends.mu.Lock()
		s.ended, s.path, s.err = time.Now(), shown, err
		if err == nil || ctx.Err() != nil {
			delete(d.sends.m, entry)
		}
		d.sends.mu.Unlock()
		close(s.done)
	}()
	return s, nil
}

// sendUpload sends an upload's part to its app, and notes in the upload's note what the app may have, so that nothing is
// sent a second time that is there already: not after a lost answer, and not after Drive restarted. A refusal leaves the
// part, so the page may finish again; the hourly purge deletes it after uploadKeep.
func (d *Drive) sendUpload(ctx context.Context, p Person, home davRoot, f *os.File, id, entry string, note uploadNote) (string, error) {
	c := d.currentConfig()
	v := d.appsService().appsFor(c, p)
	a, _, err := v.split(note.Target)
	if err != nil {
		return "", err
	}
	save := func() bool {
		raw, err := json.Marshal(note)
		if err == nil {
			err = writeRootFile(home, path.Join(uploadsDir, entry+".json"), raw)
		}
		if err != nil {
			d.log.Warn("an upload's note could not be written", "error", err)
		}
		return err == nil
	}
	sentAs := func(name string) {
		note.SentAs = name
		d.sends.sent(entry, name)
		save()
	}
	// Whether Drive can look in the folder for a file by its name: an app with lists alone names its files itself, and
	// may show them only later.
	looks := a.Files.Kind == "webdav"
	unsure := func(err error) (string, error) {
		d.log.Warn("an app may have an upload and did not say so", "app", a.ID, "error", describe(err))
		// (The part first, and closed: a full Home then has room for the note.)
		f.Close()
		_ = home.root.Remove(path.Join(uploadsDir, entry+".part"))
		note.Unsure = true
		save()
		return "", errAppUnsure
	}
	before := note.SentAs
	if before != "" && !looks {
		return unsure(errors.New("Drive stopped while it was sent"))
	}
	name, err := v.Send(ctx, note.Target, note.Name, f, note.Size, putOptions{modified: note.Modified, free: true, again: before,
		naming: sentAs})
	if err != nil {
		var maybe *unsureError
		if errors.As(err, &maybe) {
			if !looks {
				return unsure(maybe.err)
			}
			// The page finishes again after a while; the file is then looked for before it is sent.
			return "", maybe.err
		}
		if before == "" && note.SentAs != "" {
			sentAs("") // nothing of it is there
		}
		return "", err
	}
	shown := appsDisplay(c, path.Join(note.Target, name))
	d.finished.Store(id, finishedUpload{Person: note.Person, Path: shown, Size: note.Size, At: time.Now()})
	note.Finished, note.SentAs = shown, ""
	d.sends.sent(entry, "")
	saved := save()
	f.Close() // (deleted while it is open, it would keep its room)
	_ = home.root.Remove(path.Join(uploadsDir, entry+".part"))
	if !saved {
		save() // (a full Home has room now that the part is gone)
	}
	return shown, nil
}
