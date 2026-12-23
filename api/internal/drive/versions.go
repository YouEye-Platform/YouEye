package drive

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path"
	"regexp"
	"sort"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Older versions (docs/drive.md "Older versions"): the Control Panel takes a snapshot of each Home and shared folder
// that keeps versions every hour (`drive-YYYYMMDD-HHMM`, UTC), and Spine mounts each one read-only under
// VersionsPath(). The pages list a file's or folder's versions, download one, show a folder as it was and bring an
// item back; Samba shows the same snapshots as Windows' Previous Versions. A person reaches only the versions of the
// folders they see now (their Home, the shared folders they are a member of), and each snapshot is opened as an
// os.Root, so no name or link in it reaches outside it.

// versionPattern is a Drive snapshot's name, which is when it was taken (UTC).
var versionPattern = regexp.MustCompile(`^drive-[0-9]{8}-[0-9]{4}$`)

const versionLayout = "drive-20060102-1504"

// versionTime is when a Drive snapshot was taken, from its name.
func versionTime(name string) (time.Time, bool) {
	if !versionPattern.MatchString(name) {
		return time.Time{}, false
	}
	t, err := time.ParseInLocation(versionLayout, name, time.UTC)
	return t, err == nil
}

var (
	errNoVersions = &apiError{http.StatusNotFound, "no_versions"}
	errNoVersion  = &apiError{http.StatusNotFound, "no_version"}
)

// snapshots are the Drive snapshots mounted for the volume a root is on, newest first.
func (r davRoot) snapshots() ([]string, error) {
	if r.versions == "" {
		return nil, errNoVersions
	}
	items, err := os.ReadDir(r.versions)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, item := range items {
		if _, ok := versionTime(item.Name()); ok && item.IsDir() {
			names = append(names, item.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	return names, nil
}

// openVersion opens a root as it was in one snapshot of its volume (a Library folder at its place there, never through
// a link), to look at only. errNoVersion when the snapshot does not have it.
func (r davRoot) openVersion(at string) (davRoot, error) {
	if r.versions == "" {
		return davRoot{}, errNoVersions
	}
	if _, ok := versionTime(at); !ok {
		return davRoot{}, errNoVersion
	}
	// (Not allowed: its folder is there, closed, while Spine is about to mount it.)
	gone := func(err error) error {
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
			return errNoVersion
		}
		return err
	}
	versions, err := os.OpenRoot(r.versions)
	if err != nil {
		return davRoot{}, gone(err)
	}
	defer versions.Close()
	root, err := versions.OpenRoot(at)
	if err != nil {
		return davRoot{}, gone(err)
	}
	if r.at != "" {
		place, err := openPlace(root, r.at, false)
		root.Close()
		if err != nil {
			return davRoot{}, gone(err)
		}
		root = place
	}
	r.root, r.store, r.view = root, nil, true
	return r, nil
}

// Version is one older version of a file or folder as the pages show it.
type Version struct {
	// At is the snapshot it is in (what the pages send back to download or bring it back).
	At string `json:"at"`
	// Time is when the snapshot was taken.
	Time     time.Time `json:"time"`
	Dir      bool      `json:"dir"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

// handleVersions lists a file's or folder's older versions, newest first. A file's are those that differ from each
// other and from the file as it is now (by size and modification time): a file nobody changed for a week has one
// version, not 48 the same. A folder's are every snapshot that has it (what is inside may have changed). The item
// need not be there now: a file deleted since still has its versions. A name that was a folder once and is a file now
// (or the other way) shows what it is now.
func (d *Drive) handleVersions(w http.ResponseWriter, r *http.Request) {
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	t, err := keptTarget(fsys, r.URL.Query().Get("path"))
	if err != nil {
		d.fail(w, err)
		return
	}
	names, err := t.root.snapshots()
	if err != nil {
		d.fail(w, err)
		return
	}
	var current os.FileInfo
	kind := "" // what the item is: as it is now, else as it was last
	kindOf := func(info os.FileInfo) string {
		if info.IsDir() {
			return "dir"
		}
		return "file"
	}
	if info, err := t.root.root.Lstat(t.rel); err == nil && (info.IsDir() || info.Mode().IsRegular()) {
		current, kind = info, kindOf(info)
	}
	versions := []Version{}
	for _, name := range names {
		was, err := t.root.openVersion(name)
		if err != nil {
			continue
		}
		info, err := was.root.Lstat(t.rel)
		was.root.Close()
		if err != nil || (!info.IsDir() && !info.Mode().IsRegular()) {
			continue
		}
		if kind == "" {
			kind = kindOf(info)
		} else if kind != kindOf(info) {
			continue
		}
		taken, _ := versionTime(name)
		v := Version{At: name, Time: taken, Dir: info.IsDir(), Modified: info.ModTime().UTC()}
		if !v.Dir {
			v.Size = info.Size()
			if current != nil && current.Size() == v.Size && current.ModTime().Equal(info.ModTime()) {
				continue
			}
			if n := len(versions); n > 0 && versions[n-1].Size == v.Size && versions[n-1].Modified.Equal(v.Modified) {
				// The same as the newer snapshot's, which stands for them all.
				continue
			}
		}
		versions = append(versions, v)
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": t.display(), "versions": versions})
}

// keptTarget is a page path that may have older versions. A folder Drive makes itself (one of several parts) has none:
// each of its parts does.
func keptTarget(fsys *davFS, name string) (target, error) {
	t, err := lookAt(fsys, name)
	if err == nil && (t.made != nil || t.root.versions == "") {
		return target{}, errNoVersions
	}
	return t, err
}

// versionTarget is a page path in one snapshot (the `at` the pages send).
func (d *Drive) versionTarget(fsys *davFS, name, at string) (target, func(), error) {
	t, err := keptTarget(fsys, name)
	if err != nil {
		return target{}, nil, err
	}
	was, err := t.root.openVersion(at)
	if err != nil {
		return target{}, nil, err
	}
	return target{root: was, rel: t.rel}, func() { was.root.Close() }, nil
}

// handleVersionFiles lists a folder as it was in a snapshot (See as it was).
func (d *Drive) handleVersionFiles(w http.ResponseWriter, r *http.Request) {
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	q := r.URL.Query()
	t, done, err := d.versionTarget(fsys, q.Get("path"), q.Get("at"))
	if err != nil {
		d.fail(w, err)
		return
	}
	defer done()
	entries, err := listDir(t)
	if err != nil {
		d.fail(w, err)
		return
	}
	taken, _ := versionTime(q.Get("at"))
	writeJSON(w, http.StatusOK, map[string]any{"path": t.display(), "at": q.Get("at"), "time": taken, "entries": entries})
}

// handleVersionDownload downloads a file (or a folder, as a zip) as it was in a snapshot.
func (d *Drive) handleVersionDownload(w http.ResponseWriter, r *http.Request) {
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	q := r.URL.Query()
	t, done, err := d.versionTarget(fsys, q.Get("path"), q.Get("at"))
	if err != nil {
		d.fail(w, err)
		return
	}
	defer done()
	d.serveTarget(w, r, fsys, t)
}

// handleVersionRestore brings an item back as it was in a snapshot:
//   - a file goes back to its place, and the file there now goes to the trash (where it can be brought back in turn);
//   - a folder comes back beside the one there now, under a free name ("Photos (2)"), so nothing in either is lost;
//   - an item that is not there now comes back to its place (the folders above it made again if they are gone).
//
// The copy is made in Drive's own folder first and moved into place once it is whole, so a full disk or a failure
// leaves the file as it was.
func (d *Drive) handleVersionRestore(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
		At   string `json:"at"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	fsys, p := d.openFor(r)
	defer fsys.Close()
	from, done, err := d.versionTarget(fsys, body.Path, body.At)
	if err != nil {
		d.fail(w, err)
		return
	}
	defer done()
	to, replaced, err := restoreVersion(fsys, from, p, time.Now())
	if err != nil {
		d.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": to, "replaced": replaced})
}

// restoreVersion brings an item back; replaced says that the file that was in its place went to the trash.
func restoreVersion(fsys *davFS, from target, p Person, now time.Time) (to string, replaced bool, err error) {
	if from.top() {
		return "", false, errTop
	}
	info, err := from.root.root.Lstat(from.rel)
	if err != nil {
		return "", false, err
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return "", false, errNotFound
	}
	live, err := resolveChange(fsys, from.display())
	if err != nil {
		return "", false, err
	}
	root := live.root
	dir := path.Dir(live.rel)
	if err := ensureInternal(root, uploadsDir); err != nil {
		return "", false, root.fault(err)
	}
	// The copy is made in a folder of its own, which keeps the time it was made (the copy gets the item's own times):
	// the hourly sweep of Drive's folder leaves it alone while it is new, and takes what a failure left.
	work := path.Join(uploadsDir, "restore-"+newID())
	if err := makeInternalDir(root, work); err != nil {
		return "", false, root.fault(err)
	}
	defer func() { _ = root.box().RemoveAll(work) }()
	part := path.Join(work, "item")
	if err := copyTree(from.root, from.rel, root.inBox(), part, nil); err != nil {
		return "", false, root.fault(err)
	}
	if err := makeDirs(root, dir); err != nil {
		return "", false, root.fault(err)
	}
	share := ""
	if current, err := root.root.Lstat(live.rel); err == nil && !info.IsDir() && !current.IsDir() {
		// The file there now goes to the trash; a name taken again in between gets the next free one below. When it is
		// shared, the share goes on with the version brought back, and is the trashed one's no more.
		if share = fsys.sharedFileAt(root, live.rel); share != "" {
			if old, err := root.root.Open(live.rel); err == nil {
				defer func() {
					if share != "" {
						_ = onFile(old, func(fd int) error { return unix.Fremovexattr(fd, shareMark) })
					}
					old.Close()
				}()
			}
		}
		replaced = true
	}
	put := func() error {
		if replaced {
			if err := moveToTrash(live, p, now); err != nil {
				share, replaced = "", false
				return err
			}
			fsys.touched(root, live.rel)
		}
		var err error
		for range 5 {
			to = path.Join(dir, freeName(root, dir, path.Base(live.rel)))
			if err = moveBetween(root.inBox(), part, root, to, false); !errors.Is(err, errExists) {
				break
			}
		}
		return err
	}
	if fsys.drive != nil {
		// An app that has the file open keeps it, and saves nothing between the two steps. (Its next save keeps the version
		// brought back in the trash, as any it did not make.)
		err = fsys.drive.goneFrom(root.place(live.rel), func() (bool, error) { return false, put() })
	} else {
		err = put()
	}
	if err != nil || to != live.rel {
		share = "" // (it goes back to its share from the trash)
	} else if share != "" {
		if fsys.shares.goOn(root.box(), share, root.stored(to)); fsys.sharedFileAt(root, to) != share {
			share = ""
		}
	}
	if err != nil {
		return "", false, root.fault(err)
	}
	fsys.restored(root, to)
	return target{root: root, rel: to}.display(), replaced, nil
}
