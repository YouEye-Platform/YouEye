package drive

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/webdav"
)

// withApps adds the person's apps folder.
func (f *davFS) withApps(d *Drive, c *Config, p Person) *davFS {
	f.apps = d.appsService().appsFor(c, p)
	if !f.apps.empty() {
		f.appsName = word("apps", pageLanguage(p, c.Web))
		f.dav.add(&node{name: f.appsName, apps: true})
		f.dav.add(&node{name: appsRootName(c), apps: true, hidden: true})
	}
	return f
}

// split resolves a WebDAV name ("/Home/a/b.txt") to its root and the path inside it ("a/b.txt", or "." for the root
// itself). For a folder of Drive's own (the top, Library) the root is empty and n says which.
func (f *davFS) split(name string) (r davRoot, rel string, n *node, err error) {
	n, rel = f.dav.find(path.Clean("/" + name))
	switch {
	case n == nil || n.apps:
		return davRoot{}, "", n, os.ErrNotExist
	case n.made:
		return davRoot{}, ".", n, nil
	case n.gone:
		return davRoot{}, rel, n, errStorage
	}
	r = f.rootOf(n)
	if n.held || n.saved() && r.root == nil {
		return davRoot{}, rel, n, os.ErrNotExist
	}
	if n.sole != "" {
		if rel != "" {
			return davRoot{}, "", nil, os.ErrNotExist
		}
		return r, n.sole, n, nil
	}
	if rel == "" {
		rel = "."
	}
	if first, _, _ := strings.Cut(rel, "/"); hiddenTop(first) {
		// Drive's own folder (the trash, uploads under way) is not a device's to see or change, nor the volume's
		// snapshot folder.
		return davRoot{}, "", n, os.ErrNotExist
	}
	return r, rel, n, nil
}

// change is split for something to be changed: never a root itself, a folder of Drive's own or a name in one, nor
// anything the person may only look at. A shared file is a root: only what is in it changes (openSole).
func (f *davFS) change(name string) (r davRoot, rel string, err error) {
	r, rel, n, err := f.split(name)
	switch {
	case n == nil, n.held:
		return davRoot{}, "", os.ErrPermission
	case n.saved() && !n.gone && rel != "":
		r, err = f.makeSaves(f.files[n.key])
		return r, rel, err
	case err != nil:
		return davRoot{}, "", err
	case n.made || rel == "." || n.sole != "" || r.view:
		return davRoot{}, "", os.ErrPermission
	}
	return r, rel, nil
}

func (f *davFS) Mkdir(ctx context.Context, name string, _ os.FileMode) error {
	if rel, ok := f.appsRel(name); ok {
		return f.appsMkdir(ctx, rel)
	}
	if _, rel, n, err := f.split(name); err == nil && (n.made || rel == ".") {
		return os.ErrExist
	}
	r, rel, err := f.change(name)
	if err != nil {
		return err
	}
	if err := makeDir(r, rel); err != nil {
		return err
	}
	f.touched(r, rel)
	return nil
}

func (f *davFS) OpenFile(ctx context.Context, name string, flag int, _ os.FileMode) (webdav.File, error) {
	if f.locking && flag&os.O_CREATE != 0 {
		flag = flag&^os.O_TRUNC | os.O_EXCL
	}
	if rel, ok := f.appsRel(name); ok {
		file, err := f.appsOpen(ctx, rel, flag)
		if w, ok := file.(*appWriter); ok && f.locking && err == nil {
			if a, _, err := f.apps.split(rel); err == nil && a.Files.Kind != "webdav" {
				w.dirty = false // (an app that only takes uploads gets no empty file: the PUT makes it)
				return file, nil
			}
			// Sent now: the handler does not look at how its close ends, and would say it made the file.
			if err := w.Flush(); err != nil {
				w.discard()
				return nil, err
			}
		}
		return file, err
	}
	if flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0 {
		if r, rel, n, err := f.split(name); n != nil && n.held && rel == "" && flag&os.O_CREATE != 0 {
			file, err := f.createHeld(n, flag)
			if err != nil {
				return nil, err
			}
			return f.watched(&namedFile{File: file, name: n.name}, file, HomePath(n.owner)), nil
		} else if err == nil && n.sole != "" && !r.view {
			if flag&os.O_EXCL != 0 {
				return nil, os.ErrExist
			}
			file, err := r.openSole(rel, flag)
			if err != nil {
				return nil, err
			}
			return f.watched(&namedFile{File: file, name: n.name}, file, r.volume), nil
		}
		r, rel, err := f.change(name)
		if err != nil {
			return nil, err
		}
		cut := ""
		if flag&os.O_TRUNC != 0 {
			if _, _, n, _ := f.split(name); n != nil && n.saved() {
				flag, cut = flag&^os.O_TRUNC, n.owner
			}
		}
		file, err := r.openFile(rel, flag)
		if err != nil {
			return nil, err
		}
		if cut != "" {
			if err := f.shares.cut(f.config, f.person.ID, cut, file, 0); err != nil {
				file.Close()
				return nil, r.fault(err)
			}
		}
		return f.watched(file, file, r.volume), nil
	}
	r, rel, n, err := f.split(name)
	if n != nil && n.gone && (rel == "" || rel == ".") {
		// Its properties in the listing of the folder it is in (nothing else gets here: storageRefused).
		return &topFile{name: n.name}, nil
	}
	if err != nil {
		return nil, err
	}
	if n.made {
		return f.madeDir(n), nil
	}
	file, err := r.open(rel)
	if err != nil {
		return nil, err
	}
	if rel == "." || n.sole != "" {
		return &namedFile{File: file, name: n.name}, nil
	}
	return file, nil
}

// changedFile is a file open to be written: once it is closed, the index takes in what it is then, where it is then.
type changedFile struct {
	webdav.File
	file   *os.File
	volume string
	index  *nameIndex
}

func (f *davFS) watched(file webdav.File, on *os.File, volume string) webdav.File {
	if f.drive == nil {
		return file
	}
	return &changedFile{File: file, file: on, volume: volume, index: &f.drive.index}
}

func (f *changedFile) ReadFrom(r io.Reader) (int64, error) { return f.file.ReadFrom(r) }

func (f *changedFile) Close() error {
	at, there := f.index.placeOf(f.volume, f.file)
	err := f.File.Close()
	if there {
		f.index.patch(f.volume, at)
	}
	return err
}

// openFile opens a file; one it makes is as the root's owner has them.
func (r davRoot) openFile(rel string, flag int) (*os.File, error) {
	created := false
	if flag&os.O_CREATE != 0 {
		if _, err := r.root.Lstat(rel); errors.Is(err, fs.ErrNotExist) {
			created = true
		}
	}
	file, err := r.root.OpenFile(rel, flag, r.fileMode)
	if err != nil {
		return nil, err
	}
	if created {
		if err := file.Chown(r.uid, r.gid); err == nil {
			err = file.Chmod(r.fileMode)
		}
		if err != nil {
			file.Close()
			return nil, err
		}
	}
	return file, nil
}

func (f *davFS) RemoveAll(ctx context.Context, name string) error {
	if rel, ok := f.appsRel(name); ok {
		return f.appsRemove(ctx, rel)
	}
	r, rel, n, err := f.split(name)
	if n != nil && n.saved() {
		if err != nil {
			return err
		}
		return f.removeSaved(n, r, rel, r.root.RemoveAll)
	}
	if r, rel, err = f.change(name); err != nil {
		return err
	}
	// (The WebDAV handler deletes what a move goes over before it renames.)
	f.deleted.share, f.deleted.at = f.sharedFileAt(r, rel), r.stored(rel)
	if f.over {
		err = r.root.RemoveAll(rel)
	} else {
		err = f.taking(r, rel, func() error { return r.root.RemoveAll(rel) })
	}
	if err == nil && !f.over {
		f.gone(r, rel)
	} else {
		f.touched(r, rel)
	}
	return err
}

func (f *davFS) Rename(ctx context.Context, oldName, newName string) error {
	fromApps, inApps := f.appsRel(oldName)
	toApps, toInApps := f.appsRel(newName)
	if inApps && toInApps {
		return f.appsRename(ctx, fromApps, toApps, false)
	}
	if inApps || toInApps {
		return &os.LinkError{Op: "rename", Old: oldName, New: newName, Err: errCrossRoot}
	}
	src, srcRel := f.dav.find(path.Clean("/" + oldName))
	dst, dstRel := f.dav.find(path.Clean("/" + newName))
	if saveStep(src, srcRel, dst, dstRel) {
		return f.renameSaves(src, srcRel, dst, dstRel)
	}
	return f.moveTo(oldName, newName, true)
}

// moveTo renames what is not a step of a save, over what is there when over is set.
func (f *davFS) moveTo(oldName, newName string, over bool) error {
	from, oldRel, err := f.change(oldName)
	if err != nil {
		return err
	}
	to, newRel, err := f.change(newName)
	if err != nil {
		return err
	}
	if !from.sameVolume(to) {
		// A move between two volumes is a copy and a delete; the client does it when told so.
		return &os.LinkError{Op: "rename", Old: oldName, New: newName, Err: errCrossRoot}
	}
	was := f.sharedFileAt(to, newRel)
	if was == "" && f.deleted.at == to.stored(newRel) {
		was = f.deleted.share
	}
	if err := f.taking(from, oldRel, func() error { return moveBetween(from, oldRel, to, newRel, over) }); err != nil {
		return err
	}
	f.renamed(from, oldRel, to, newRel, true)
	if was != "" {
		f.shares.goOn(to.box(), was, to.stored(newRel))
	}
	return nil
}

// taking runs do, which takes a file or folder from its name: an app that has it open keeps it when another file takes
// its place, and loses it with its name (goneFrom).
func (f *davFS) taking(r davRoot, rel string, do func() error) error {
	if f.drive == nil {
		return do()
	}
	return f.drive.goneFrom(r.place(rel), func() (bool, error) { err := do(); return err == nil, err })
}

// sharedFileAt is the share of the file at a place in someone's Home, if it has one of its own.
func (f *davFS) sharedFileAt(r davRoot, rel string) string {
	if r.owner == "" {
		return ""
	}
	at := r.stored(rel)
	for _, share := range f.shares.list(func(s Share) bool { return s.Owner == r.owner && s.Kind == "file" && s.Path == at }) {
		if len(marked(r.box(), share.ID, []string{at})) > 0 {
			return share.ID
		}
	}
	return ""
}

var errCrossRoot = errors.New("not on the same volume")

// copyMoveRefused answers a MOVE or COPY that must not reach the WebDAV handler, which deletes an existing destination
// (Overwrite: T) before it renames or copies:
//   - a move between two volumes (Home, a household space, the apps) gets 502, as the rename would fail after the
//     delete: it tells the client to copy and delete instead;
//   - a move of nothing gets 404;
//   - a move or copy of a folder Drive makes, or onto one or into one, onto a root's top, and a move of a root's top,
//     gets 403; so does any change of what the person may only look at;
//   - a move or copy onto the source itself written another way (a trailing slash, "./"; the handler compares only the
//     raw strings), onto a folder that holds the source, or into the source itself, gets 403 (the delete would take
//     the source with it, or the copy would never end).
//
// 0 lets the handler answer (a bad Destination included).
func (f *davFS) copyMoveRefused(r *http.Request) int {
	u, err := url.Parse(r.Header.Get("Destination"))
	if err != nil || u.Path == "" {
		return 0
	}
	srcName, ok1 := strings.CutPrefix(r.URL.Path, DAVPrefix)
	dstName, ok2 := strings.CutPrefix(u.Path, DAVPrefix)
	if !ok1 || !ok2 {
		return 0
	}
	move := r.Method == "MOVE"
	src, srcRel := f.dav.find(path.Clean("/" + srcName))
	dst, dstRel := f.dav.find(path.Clean("/" + dstName))
	f.saving = move && saveStep(src, srcRel, dst, dstRel)
	switch {
	case src != nil && src.made, dst == nil, dst.made, dstRel == "" && !f.saving, move && src != nil && srcRel == "" && !f.saving:
		return http.StatusForbidden
	case src == nil, src.held, src.saved() && f.rootOf(src).root == nil:
		return http.StatusNotFound
	case !dst.apps && f.rootOf(dst).view, move && !src.apps && f.rootOf(src).view:
		return http.StatusForbidden
	}
	between := func() int {
		if move {
			return http.StatusBadGateway
		}
		return 0
	}
	if src.apps != dst.apps {
		return between()
	}
	if src.apps {
		// Under the apps folder each app is its own top: an app's folder itself is not moved or copied, nor anything
		// onto it, and a move between two apps is a copy and a delete.
		srcApp, srcIn, _ := strings.Cut(srcRel, "/")
		dstApp, dstIn, _ := strings.Cut(dstRel, "/")
		if srcIn == "" || dstIn == "" {
			return http.StatusForbidden
		}
		if srcApp != dstApp {
			return between()
		}
		// One place in the app can have two names here ("note" is "note." there): compared as the app has it.
		if srcRel, err = f.apps.shownAs(r.Context(), srcRel); err == nil {
			dstRel, err = f.apps.shownAs(r.Context(), dstRel)
		}
		if err != nil {
			return appsStatus(err)
		}
	} else {
		from, to := f.rootOf(src), f.rootOf(dst)
		if move {
			if !f.saving && !from.sameVolume(to) {
				return http.StatusBadGateway
			}
			if _, err := from.root.Lstat(path.Join(srcRel, src.sole)); errors.Is(err, fs.ErrNotExist) {
				return http.StatusNotFound // (the handler would find out after it deleted the destination)
			}
		}
		if f.saving && src.key != dst.key {
			return 0
		}
		if src.key != dst.key {
			if from.volume == "" || from.volume != to.volume {
				return 0
			}
			// (One place may be reached by two roots: a folder shared in a shared folder.)
			srcRel, dstRel = from.stored(path.Join(srcRel, src.sole)), to.stored(dstRel)
		}
	}
	if srcRel == "" || srcRel == dstRel || strings.HasPrefix(srcRel, dstRel+"/") || strings.HasPrefix(dstRel, srcRel+"/") {
		return http.StatusForbidden
	}
	return 0
}

// changeRefused is whether a request would change what the person may only look at, or a folder Drive makes: 403 for
// every method that writes, a LOCK included.
func (f *davFS) changeRefused(r *http.Request) bool {
	switch r.Method {
	case "PUT", "DELETE", "MKCOL", "LOCK", "PROPPATCH":
	default:
		return false
	}
	name, ok := strings.CutPrefix(r.URL.Path, DAVPrefix)
	if !ok {
		return false
	}
	n, rel := f.dav.find(path.Clean("/" + name))
	if n == nil || n.apps || n.gone {
		return false
	}
	if n.made || rel == "" {
		return r.Method == "DELETE" || !n.made && f.rootOf(n).view
	}
	return f.rootOf(n).view
}

func (f *davFS) Stat(ctx context.Context, name string) (os.FileInfo, error) {
	if rel, ok := f.appsRel(name); ok {
		return f.appsStat(ctx, rel)
	}
	r, rel, n, err := f.split(name)
	if n != nil && n.gone && (rel == "" || rel == ".") {
		// The folder it is in lists it (nothing else gets here: storageRefused).
		return renamedInfo{FileInfo: topInfo{}, name: n.name}, nil
	}
	if err != nil {
		return nil, err
	}
	if n.made {
		return madeInfo(n), nil
	}
	info, err := r.root.Stat(rel)
	if err != nil {
		return nil, err
	}
	if n.sole != "" && !os.SameFile(info, r.sole) {
		return nil, &os.PathError{Op: "stat", Path: name, Err: os.ErrNotExist}
	}
	if rel == "." || n.sole != "" {
		return renamedInfo{FileInfo: info, name: n.name}, nil
	}
	return info, nil
}

func madeInfo(n *node) os.FileInfo {
	if n.name == "" {
		return topInfo{}
	}
	return renamedInfo{FileInfo: topInfo{}, name: n.name}
}

// storageRefused says whether a WebDAV request names a root whose storage is not connected (its path or its
// Destination). The WebDAV handler would answer it 404 or 405, which a sync client takes for deleted files.
func (f *davFS) storageRefused(r *http.Request) bool {
	names := []string{r.URL.Path}
	if u, err := url.Parse(r.Header.Get("Destination")); err == nil && u.Path != "" {
		names = append(names, u.Path)
	}
	for i, name := range names {
		rel, ok := strings.CutPrefix(name, DAVPrefix)
		if !ok {
			continue
		}
		n, _ := f.dav.find(path.Clean("/" + rel))
		if n == nil {
			continue
		}
		if n.gone {
			return true
		}
		// Everything under a folder of Drive's own in one answer can't be given without saying a missing root is empty.
		if depth := r.Header.Get("Depth"); i == 0 && n.made && n.anyGone() && r.Method == "PROPFIND" && depth != "0" && depth != "1" {
			return true
		}
	}
	return false
}

// madeDir is a folder of Drive's own opened: what is in it.
func (f *davFS) madeDir(n *node) webdav.File {
	var infos []os.FileInfo
	for _, c := range n.items {
		switch {
		case !c.there():
		case c.apps:
			infos = append(infos, appInfo{item: appItem{Name: c.name, Dir: true}})
		case c.made, c.gone:
			// (One that is gone is still there for the person; opening it says why it can't be.)
			infos = append(infos, renamedInfo{FileInfo: topInfo{}, name: c.name})
		default:
			if info, err := f.rootOf(c).root.Stat(path.Join(".", c.sole)); err == nil {
				infos = append(infos, renamedInfo{FileInfo: info, name: c.name})
			}
		}
	}
	if n.saves != nil {
		infos = append(infos, f.savesList(n)...)
	}
	return &topFile{infos: infos, name: n.name}
}

// topInfo is the top folder's information.
type topInfo struct{}

func (topInfo) Name() string       { return "/" }
func (topInfo) Size() int64        { return 0 }
func (topInfo) Mode() os.FileMode  { return os.ModeDir | 0o555 }
func (topInfo) ModTime() time.Time { return time.Time{} }
func (topInfo) IsDir() bool        { return true }
func (topInfo) Sys() any           { return nil }

// renamedInfo is a root folder's information under the name the device sees it by.
type renamedInfo struct {
	os.FileInfo
	name string
}

func (r renamedInfo) Name() string { return r.name }

// namedFile is a root folder opened, which says its own name when asked.
type namedFile struct {
	*os.File
	name string
}

// Readdir leaves Drive's own folder out of a root's listing.
func (n *namedFile) Readdir(count int) ([]os.FileInfo, error) {
	for {
		infos, err := n.File.Readdir(count)
		kept := infos[:0]
		for _, info := range infos {
			if !hiddenTop(info.Name()) {
				kept = append(kept, info)
			}
		}
		// A page that held only Drive's folder is not the end: read the next one.
		if len(kept) > 0 || len(infos) == 0 || count <= 0 || err != nil {
			return kept, err
		}
	}
}

func (n *namedFile) Stat() (os.FileInfo, error) {
	info, err := n.File.Stat()
	if err != nil {
		return nil, err
	}
	return renamedInfo{FileInfo: info, name: n.name}, nil
}

// topFile is a folder of Drive's own opened: a listing of what is in it, nothing to read or write.
type topFile struct {
	infos []os.FileInfo
	read  bool
	// name is its name (empty for the top).
	name string
}

func (t *topFile) Close() error                   { return nil }
func (t *topFile) Read([]byte) (int, error)       { return 0, io.EOF }
func (t *topFile) Seek(int64, int) (int64, error) { return 0, nil }
func (t *topFile) Write([]byte) (int, error)      { return 0, os.ErrPermission }
func (t *topFile) Stat() (os.FileInfo, error) {
	if t.name != "" {
		return renamedInfo{FileInfo: topInfo{}, name: t.name}, nil
	}
	return topInfo{}, nil
}
func (t *topFile) Readdir(count int) ([]os.FileInfo, error) {
	if t.read {
		if count > 0 {
			return nil, io.EOF
		}
		return nil, nil
	}
	t.read = true
	return t.infos, nil
}

// refusals notes a change the file system refused for want of the right to make it, or for want of space. The WebDAV
// handler answers such a change with 404 or 405, which a client takes for a missing file; denied turns that into 403 or
// 507.
type refusals struct {
	webdav.FileSystem
	refused, full bool
	// taken is a new file whose name something else took meanwhile: nothing was written over it.
	taken bool
	// inUse is an app's file a computer is writing at this moment.
	inUse bool

	// dav and dest are set for a COPY or MOVE: dest is where it goes. The handler deletes a destination that is there
	// before it copies or moves. An app's file is not deleted (kept): the copy writes over it once it has come whole, and
	// a move replaces it in the app in one step, so one that fails leaves the app's file as it was.
	dav  *davFS
	dest string
	kept bool

	// fromApp is set for a COPY of an app's file or folder. In Home or a shared folder it is made in Drive's own folder
	// there first (staged, a path in place's root) and goes to its destination, in the place of what is there, once it
	// is whole (settle): an app's download may be cut off on the way.
	fromApp bool
	place   davRoot
	staged  string
	// over is a staged copy onto something that was there when it began: else what came meanwhile is never replaced.
	over bool

	// aside is where a folder of an app (or a file a folder replaces) at the destination waits, in the app beside its
	// old place, until the copy or move is done: then it is deleted, or it goes back to was, its own name there (made:
	// after the part that this copy put in its place).
	aside, was string
	made       bool
}

// setAside gives up the destination in an app for a copy or move that may still fail.
func (f *refusals) setAside(ctx context.Context) error {
	// (Not cut off by a client that goes away: what is renamed has to be known, so that it goes back.)
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*appCallLimit)
	defer cancel()
	rel, _ := f.dav.appsRel(f.dest)
	it, err := f.dav.apps.Stat(ctx, rel)
	if err != nil {
		return f.note(osError(err))
	}
	dir, name := path.Split(rel)
	aside := dir + truncateName(name, 200) + " (replaced " + newID()[:8] + ")"
	if err := f.dav.appsRename(ctx, rel, aside, false); err != nil {
		// Its answer may be lost on the way: then it is there under the new name.
		f.dav.apps.fresh(aside)
		if _, there := f.dav.apps.Stat(ctx, aside); there != nil {
			if !errors.Is(there, errNotFound) {
				f.asideStays(aside, there)
			}
			return f.note(err)
		}
	}
	f.aside, f.was = aside, rel
	if it.ref != "" {
		f.was = dir + it.ref // ("note." is shown as "note")
	}
	return nil
}

// settleApp ends what setAside began, whether the client still waits or not. What can't be deleted or put back stays
// beside its old place, in sight.
func (f *refusals) settleApp(whole bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*appCallLimit)
	defer cancel()
	aside := f.aside
	f.aside = ""
	var err error
	// (A computer may be writing in it just now: a moment later it isn't.)
	free := func(do func() error) error {
		for {
			err := do()
			if !errors.Is(err, errAppInUse) || ctx.Err() != nil {
				return err
			}
			select {
			case <-ctx.Done():
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	if whole {
		err = free(func() error { return f.dav.appsRemove(ctx, aside) })
	} else {
		rel, _ := f.dav.appsRel(f.dest)
		if f.made {
			if err = free(func() error { return f.dav.appsRemove(ctx, rel) }); errors.Is(err, os.ErrNotExist) {
				err = nil
			}
		}
		if err == nil {
			// (A name of the app's own that Drive can't give, or shows for something else: then the shown one.)
			err = free(func() error { return f.dav.appsRename(ctx, aside, f.was, false) })
			if err != nil && f.was != rel {
				err = free(func() error { return f.dav.appsRename(ctx, aside, rel, false) })
			}
		}
	}
	if err != nil {
		f.asideStays(aside, err)
	}
}

func (f *refusals) asideStays(aside string, err error) {
	app, _, _ := strings.Cut(aside, "/")
	f.dav.apps.s.log.Warn("apps: what a copy or move replaces may stay beside its old place, as \"(replaced …)\"", "app", app, "error", err)
}

// stage begins a staged copy at the destination.
func (f *refusals) stage() error {
	root, rel, err := f.dav.change(f.dest)
	if err != nil {
		return f.note(err)
	}
	if info, err := root.root.Stat(path.Dir(rel)); err != nil {
		return f.note(err)
	} else if !info.IsDir() {
		return os.ErrNotExist
	}
	if err := ensureInternal(root, uploadsDir); err != nil {
		return f.note(err)
	}
	f.place, f.staged = root.inBox(), path.Join(uploadsDir, newID()+".copy")
	return nil
}

// stages is whether name is to be made in a staged copy that has not begun (nothing was there before).
func (f *refusals) stages(name string) bool {
	if !f.fromApp || f.staged != "" || !f.replaces(name) {
		return false
	}
	_, inApps := f.dav.appsRel(name)
	return !inApps
}

// under is the path in place's root of a name at or under the destination of a staged copy.
func (f *refusals) under(name string) (string, bool) {
	if f.staged == "" {
		return "", false
	}
	name = path.Clean("/" + name)
	if name == f.dest {
		return f.staged, true
	}
	rest, ok := strings.CutPrefix(name, f.dest+"/")
	return path.Join(f.staged, rest), ok
}

// settle ends a staged copy: a whole one goes to the destination, any other is deleted.
func (f *refusals) settle(whole bool) error {
	if f.aside != "" {
		f.settleApp(whole)
		return nil
	}
	staged, root := f.staged, f.place.root
	if staged == "" {
		return nil
	}
	f.staged = ""
	defer func() { _ = root.RemoveAll(staged) }()
	if !whole {
		return nil
	}
	dest, rel, err := f.dav.change(f.dest)
	if err != nil {
		return f.note(err)
	}
	made, err := root.Lstat(staged)
	if err != nil {
		return f.note(err)
	}
	if !f.over {
		// Nothing was there: what came meanwhile stays (a folder goes at most over an empty one).
		err = moveBetween(f.place, staged, dest, rel, made.IsDir())
		if errors.Is(err, fs.ErrExist) || errors.Is(err, errExists) || errors.Is(err, syscall.ENOTEMPTY) || errors.Is(err, syscall.ENOTDIR) {
			f.taken = true
		}
		if err == nil {
			f.dav.touched(dest, rel)
		}
		return f.note(err)
	}
	defer f.dav.touched(dest, rel)
	there, err := dest.root.Lstat(rel)
	if err != nil || !there.IsDir() && !made.IsDir() {
		return f.note(moveBetween(f.place, staged, dest, rel, true)) // (one file over another in one step)
	}
	aside := path.Join(uploadsDir, newID()+".old")
	if err := moveBetween(dest, rel, f.place, aside, true); err != nil {
		return f.note(err)
	}
	_ = root.Chtimes(aside, time.Now(), time.Now()) // (the purge goes by it)
	if err := moveBetween(f.place, staged, dest, rel, true); err != nil {
		_ = moveBetween(f.place, aside, dest, rel, true)
		return f.note(err)
	}
	_ = root.RemoveAll(aside) // (what is left of it goes with the purge)
	return nil
}

func (f *refusals) Stat(ctx context.Context, name string) (os.FileInfo, error) {
	if rel, ok := f.under(name); ok {
		return f.place.root.Stat(rel)
	}
	return f.FileSystem.Stat(ctx, name)
}

func (f *refusals) note(err error) error {
	switch {
	case errors.Is(err, os.ErrPermission):
		f.refused = true
	case errors.Is(err, errFull), errors.Is(err, syscall.ENOSPC), errors.Is(err, syscall.EDQUOT):
		f.full = true
	case errors.Is(err, errAppInUse):
		f.inUse = true
	}
	return err
}

// replaces is whether name is the destination of this COPY or MOVE.
func (f *refusals) replaces(name string) bool {
	return f.dav != nil && path.Clean("/"+name) == f.dest
}

func (f *refusals) Mkdir(ctx context.Context, name string, perm os.FileMode) error {
	if f.stages(name) {
		if err := f.stage(); err != nil {
			return err
		}
	}
	if rel, ok := f.under(name); ok {
		return f.note(makeDir(f.place, rel))
	}
	if f.kept && f.replaces(name) {
		// A folder in the place of the file: that one goes after all.
		f.kept = false
		if err := f.setAside(ctx); err != nil {
			return err
		}
	}
	err := f.FileSystem.Mkdir(ctx, name, perm)
	f.made = f.made || err == nil && f.replaces(name)
	f.taken = f.taken || f.dav != nil && errors.Is(err, os.ErrExist)
	return f.note(err)
}

func (f *refusals) OpenFile(ctx context.Context, name string, flag int, perm os.FileMode) (webdav.File, error) {
	if flag&os.O_CREATE != 0 && f.stages(name) {
		if err := f.stage(); err != nil {
			return nil, err
		}
	}
	var file webdav.File
	var err error
	if rel, ok := f.under(name); ok {
		file, err = f.place.openFile(rel, flag)
	} else {
		file, err = f.FileSystem.OpenFile(ctx, name, flag, perm)
	}
	if err != nil || flag&os.O_CREATE == 0 {
		f.taken = f.taken || errors.Is(err, os.ErrExist)
		return file, f.note(err)
	}
	return &watchedFile{File: file, fs: f, dest: f.replaces(name)}, nil
}

// watchedFile is a file being written: an app says no when it gets the file, at the close.
type watchedFile struct {
	webdav.File
	fs   *refusals
	dest bool // it is the destination of a COPY
}

func (f *watchedFile) Write(p []byte) (int, error) {
	n, err := f.File.Write(p)
	return n, f.fs.note(err)
}

// ReadFrom is how a whole file is written (io.Copy): an app's file hears of a source that ended early, so it is not
// sent (appWriter.ReadFrom).
func (f *watchedFile) ReadFrom(r io.Reader) (int64, error) {
	n, err := io.Copy(f.File, r)
	return n, f.fs.note(err)
}

func (f *watchedFile) Close() error {
	err := f.File.Close()
	if errors.Is(err, os.ErrExist) || errors.Is(err, os.ErrNotExist) || errors.Is(err, errNotFound) {
		f.fs.taken = true // (or its folder went away in the app meanwhile: both are a conflict)
	}
	f.fs.made = f.fs.made || err == nil && f.dest
	return f.fs.note(err)
}

func (f *refusals) RemoveAll(ctx context.Context, name string) error {
	if f.replaces(name) && f.dav.saving {
		return nil // (the rename does it, in one step)
	}
	if f.replaces(name) {
		if _, inApps := f.dav.appsRel(name); inApps {
			if info, err := f.FileSystem.Stat(ctx, name); err != nil {
				return f.note(err)
			} else if info.IsDir() {
				return f.setAside(ctx)
			}
			f.kept = true
			return nil
		} else if f.fromApp {
			f.over = true
			return f.stage()
		}
	}
	return f.note(f.FileSystem.RemoveAll(ctx, name))
}

func (f *refusals) Rename(ctx context.Context, oldName, newName string) error {
	if f.kept && f.replaces(newName) {
		f.kept = false
		info, err := f.FileSystem.Stat(ctx, oldName)
		if err != nil {
			return f.note(err)
		}
		from, inApps := f.dav.appsRel(oldName)
		to, _ := f.dav.appsRel(newName)
		if inApps && !info.IsDir() {
			return f.note(f.dav.appsRename(ctx, from, to, true))
		}
		if err := f.setAside(ctx); err != nil {
			return err
		}
	}
	return f.note(f.FileSystem.Rename(ctx, oldName, newName))
}

// denied is the answer to a change: 403 (507 without space, 409 when something else took a new file's name, 423 for a
// file being written) in the place of the handler's error when the file system refused it.
type denied struct {
	http.ResponseWriter
	fs       *refusals
	replaced bool
}

func (w *denied) WriteHeader(status int) {
	if w.fs.staged != "" || w.fs.aside != "" {
		// The copy is whole, or it is not: only a whole one takes the place of what was there.
		if err := w.fs.settle(status < 300); err != nil && status < 300 {
			status = http.StatusInternalServerError
		}
	}
	if (w.fs.refused || w.fs.full || w.fs.taken || w.fs.inUse) && (status == http.StatusNotFound ||
		status == http.StatusMethodNotAllowed || status == http.StatusInternalServerError || status == http.StatusForbidden) {
		w.replaced = true
		status = http.StatusForbidden
		switch {
		case w.fs.full:
			status = http.StatusInsufficientStorage
		case w.fs.inUse:
			status = http.StatusLocked
		case w.fs.taken && !w.fs.refused:
			status = http.StatusConflict
		}
		http.Error(w.ResponseWriter, http.StatusText(status), status)
		return
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *denied) Write(p []byte) (int, error) {
	if w.replaced {
		return len(p), nil // the handler's own words for its status
	}
	return w.ResponseWriter.Write(p)
}

// listedLocks keeps WebDAV's locks by the listed names, so a lock holds for a file under its old address too.
type listedLocks struct {
	webdav.LockSystem
	fs *davFS
}

func (l listedLocks) Confirm(now time.Time, name0, name1 string, conditions ...webdav.Condition) (func(), error) {
	if name0 != "" {
		name0 = l.fs.listedName(name0)
	}
	if name1 != "" {
		name1 = l.fs.listedName(name1)
	}
	return l.LockSystem.Confirm(now, name0, name1, conditions...)
}

func (l listedLocks) Create(now time.Time, details webdav.LockDetails) (string, error) {
	details.Root = l.fs.listedName(details.Root)
	return l.LockSystem.Create(now, details)
}

// listedName is the path a listing shows for a path that goes through another name of a folder, or another way to write
// its accents; any other stays.
func (f *davFS) listedName(name string) string {
	n, rel := f.dav.find(path.Clean("/" + name))
	if n == nil || !n.hidden {
		if isASCII(name) {
			return name
		}
		return f.dav.spelled(path.Clean("/" + name))
	}
	var look func(in *node, at string) string
	look = func(in *node, at string) string {
		for _, c := range in.items {
			if c.hidden {
				continue
			}
			here := path.Join(at, c.name)
			if c.apps && n.apps || c.key != "" && c.key == n.key {
				return here
			}
			if c.made {
				if found := look(c, here); found != "" {
					return found
				}
			}
		}
		return ""
	}
	if listed := look(f.dav, "/"); listed != "" {
		return path.Join(listed, rel)
	}
	return name
}
