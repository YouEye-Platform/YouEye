package drive

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
)

// lchownInHome changes one entry's owner inside a Home (a test makes it fail for one entry).
var lchownInHome = func(root *os.Root, name string, uid, gid int) error { return root.Lchown(name, uid, gid) }

// homeFS is the file system the walk lists a Home through (a test makes a listing fail).
var homeFS = func(root *os.Root) fs.FS { return root.FS() }

// reownHome gives a Home's files to its person's uid when the Home came back from a backup under another uid (a
// restore gives the copy the uid the person has on this box now, so no two people ever share one). Only entries
// owned by the old uid change, and only its own group goes with it. The walk runs inside the Home (os.Root), so a
// link can't lead it out; the Home's top folder is changed last by the caller, so a cut-off walk runs again at the
// next reload. An entry that can't be read or changed (a damaged file) is passed over, and so is a folder that can't
// be listed: it returns how many entries changed, how many were passed over, and the first such error.
func reownHome(home string, oldUID, newUID int) (changed, skipped int, first error) {
	root, err := os.OpenRoot(home)
	if err != nil {
		return 0, 0, err
	}
	defer root.Close()
	skip := func(err error) {
		skipped++
		if first == nil {
			first = err
		}
	}
	_ = fs.WalkDir(homeFS(root), ".", func(rel string, entry fs.DirEntry, err error) error {
		if err != nil {
			if rel == "." {
				// The Home itself can't be listed: nothing is changed, and the caller leaves its top as it is, so the
				// next reload tries again.
				first = err
				return fs.SkipAll
			}
			if !errors.Is(err, fs.ErrNotExist) {
				skip(err)
			}
			// A folder that can't be listed is passed over with its contents; the walk goes on.
			return nil
		}
		if rel == "." {
			return nil
		}
		info, err := root.Lstat(rel)
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				skip(err)
			}
			return nil
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok {
			return nil
		}
		uid, gid := int(st.Uid), int(st.Gid)
		if uid != oldUID && gid != oldUID {
			return nil
		}
		if uid == oldUID {
			uid = newUID
		}
		if gid == oldUID {
			gid = newUID
		}
		if err := lchownInHome(root, rel, uid, gid); err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				skip(err)
			}
			return nil
		}
		changed++
		return nil
	})
	return changed, skipped, first
}
