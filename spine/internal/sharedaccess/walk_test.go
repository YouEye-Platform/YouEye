package sharedaccess

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

// aclFolder is a folder on a file system with POSIX ACLs and trusted xattrs, readable by uid 1000; the test is
// skipped where there is none (not root, or a file system without them).
func aclFolder(t *testing.T) string {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root (run on the builder as root)")
	}
	dir, err := os.MkdirTemp("", "sharedaccess-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	probe := filepath.Join(dir, "probe")
	if err := os.WriteFile(probe, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := unix.Setxattr(probe, xattrAccess, fromMode(0o644).withHousehold(permRW).encode(), 0); err != nil {
		t.Skipf("no POSIX ACLs here: %v", err)
	}
	if err := unix.Setxattr(probe, xattrBefore, []byte{1}, 0); err != nil {
		t.Skipf("no trusted xattrs here: %v", err)
	}
	os.Remove(probe)
	return dir
}

func xattrOf(t *testing.T, path, name string) []byte {
	t.Helper()
	data, ok, err := getXattr(path, name)
	if err != nil {
		t.Fatalf("%s %s: %v", path, name, err)
	}
	if !ok {
		return nil
	}
	return data
}

func aclOf(t *testing.T, path, name string) acl {
	t.Helper()
	data := xattrOf(t, path, name)
	if data == nil {
		return nil
	}
	parsed, err := parseACL(data)
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

func modeOf(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}

type snapshotEntry struct {
	mode         os.FileMode
	access, dflt []byte
	before       []byte
	linkTarget   string
}

// snapshot is every name under root with its mode and extended attributes.
func snapshot(t *testing.T, root string) map[string]snapshotEntry {
	t.Helper()
	out := map[string]snapshotEntry{}
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		entry := snapshotEntry{mode: info.Mode()}
		if info.Mode()&os.ModeSymlink != 0 {
			entry.linkTarget, _ = os.Readlink(path)
		} else {
			entry.access = xattrOf(t, path, xattrAccess)
			entry.before = xattrOf(t, path, xattrBefore)
			if info.IsDir() {
				entry.dflt = xattrOf(t, path, xattrDefault)
			}
		}
		out[strings.TrimPrefix(path, root)] = entry
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func runWalk(t *testing.T, root string, remove bool) *counts {
	t.Helper()
	c := &counts{}
	result := make(chan error, 1)
	go func() { result <- walk(context.Background(), root, remove, c) }()
	if err := <-result; err != nil {
		t.Fatalf("walk: %v", err)
	}
	if c.errors.Load() != 0 {
		t.Fatalf("walk errors: %s", c.firstError())
	}
	return c
}

// asHousehold runs a shell command as uid 1000 (File Browser's user) in dir.
func asHousehold(t *testing.T, dir, script string) error {
	t.Helper()
	cmd := exec.Command("sh", "-c", script)
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000}}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return errors.New(strings.TrimSpace(string(out)))
	}
	return nil
}

func TestHouseholdAccessGivenAndTakenBack(t *testing.T) {
	root := aclFolder(t)
	outside := aclFolder(t)
	syscall.Umask(0o022)
	// What a download app writes as root: 0755 folders and 0644 files.
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(root, "torrents", "t"), 0o755))
	must(os.WriteFile(filepath.Join(root, "torrents", "t", "f"), []byte("x"), 0o644))
	must(os.WriteFile(filepath.Join(root, "script"), []byte("#!/bin/sh\n"), 0o750))
	// A file with an ACL of its own, and a folder with a default ACL of its own.
	own := acl{
		{tag: tagUserObj, perm: permRW, id: undefinedID},
		{tag: tagUser, perm: permRead | permExecute, id: 2000},
		{tag: tagGroupObj, perm: permRead, id: undefinedID},
		{tag: tagMask, perm: permRead | permExecute, id: undefinedID},
		{tag: tagOther, perm: 0, id: undefinedID},
	}
	must(os.WriteFile(filepath.Join(root, "own"), nil, 0o640))
	must(unix.Setxattr(filepath.Join(root, "own"), xattrAccess, own.encode(), 0))
	must(os.Mkdir(filepath.Join(root, "kept"), 0o755))
	ownDefault := acl{
		{tag: tagUserObj, perm: permRWX, id: undefinedID},
		{tag: tagGroupObj, perm: permRead | permExecute, id: undefinedID},
		{tag: tagOther, perm: 0, id: undefinedID},
	}
	must(unix.Setxattr(filepath.Join(root, "kept"), xattrDefault, ownDefault.encode(), 0))
	// One whose mask holds a user back (rwx, but only r-- gets through), and a folder an app keeps private.
	narrow := acl{
		{tag: tagUserObj, perm: permRW, id: undefinedID},
		{tag: tagUser, perm: permRWX, id: 2000},
		{tag: tagGroupObj, perm: permRead, id: undefinedID},
		{tag: tagMask, perm: permRead, id: undefinedID},
		{tag: tagOther, perm: 0, id: undefinedID},
	}
	must(os.WriteFile(filepath.Join(root, "narrow"), nil, 0o640))
	must(unix.Setxattr(filepath.Join(root, "narrow"), xattrAccess, narrow.encode(), 0))
	must(os.Mkdir(filepath.Join(root, "private"), 0o700))
	// What a shared folder is made with: new files in it must not be open to others.
	must(os.Mkdir(filepath.Join(root, "open"), 0o777))
	must(os.Chmod(filepath.Join(root, "open"), 0o777))
	// Links are never followed: one to a file outside, one to a folder outside.
	must(os.WriteFile(filepath.Join(outside, "secret"), nil, 0o600))
	must(os.Symlink(filepath.Join(outside, "secret"), filepath.Join(root, "link-file")))
	must(os.Symlink(outside, filepath.Join(root, "link-dir")))
	// A pipe and a hard link.
	must(unix.Mkfifo(filepath.Join(root, "pipe"), 0o644))
	must(os.Link(filepath.Join(root, "torrents", "t", "f"), filepath.Join(root, "hardlink")))

	beforeRoot := snapshot(t, root)
	beforeOutside := snapshot(t, outside)

	// File Browser's user can't rename or delete the download.
	if err := asHousehold(t, root, "mv torrents/t/f torrents/t/g"); err == nil {
		t.Fatal("uid 1000 renamed root's file before the pass")
	}

	c := runWalk(t, root, false)
	if c.changed.Load() == 0 || c.seen.Load() < 8 {
		t.Fatalf("seen %d, changed %d", c.seen.Load(), c.changed.Load())
	}
	for _, folder := range []string{"", "torrents", "torrents/t"} {
		path := filepath.Join(root, folder)
		if !aclOf(t, path, xattrAccess).grants(permRWX) {
			t.Fatalf("%s: no household rwx: %v", folder, aclOf(t, path, xattrAccess))
		}
		if !bytes.Equal(xattrOf(t, path, xattrDefault), householdDefault(0o755).encode()) {
			t.Fatalf("%s: default ACL %v", folder, aclOf(t, path, xattrDefault))
		}
		if xattrOf(t, path, xattrBefore) != nil {
			t.Fatalf("%s: a record without an ACL of its own", folder)
		}
	}
	file := filepath.Join(root, "torrents", "t", "f")
	if !aclOf(t, file, xattrAccess).grants(permRW) || modeOf(t, file) != 0o664 {
		t.Fatalf("download: %v mode %o (the mask shows in the group bits)", aclOf(t, file, xattrAccess), modeOf(t, file))
	}
	if perm, _ := aclOf(t, file, xattrAccess).perm(tagGroupObj, undefinedID); perm != permRead {
		t.Fatalf("the owning group's entry changed to %o", perm)
	}
	if got := aclOf(t, filepath.Join(root, "own"), xattrAccess); !got.grants(permRW) {
		t.Fatalf("own ACL: %v", got)
	} else if perm, _ := got.perm(tagUser, 2000); perm != permRead|permExecute {
		t.Fatalf("own ACL's user entry changed: %v", got)
	}
	if got := aclOf(t, filepath.Join(root, "narrow"), xattrAccess); !got.grants(permRW) {
		t.Fatalf("narrow ACL: %v", got)
	} else if perm, _ := got.perm(tagUser, 2000); perm != permRead {
		t.Fatalf("the wider mask let user 2000 through further than before: %v", got)
	}
	if got := xattrOf(t, filepath.Join(root, "private"), xattrDefault); !bytes.Equal(got, householdDefault(0o700).encode()) {
		t.Fatalf("a private folder's default ACL opens new files to others: %v", aclOf(t, filepath.Join(root, "private"), xattrDefault))
	}
	if got := xattrOf(t, filepath.Join(root, "open"), xattrDefault); !bytes.Equal(got, householdDefault(0o755).encode()) {
		t.Fatalf("a 0777 folder's default ACL: %v", aclOf(t, filepath.Join(root, "open"), xattrDefault))
	}
	if !bytes.Equal(xattrOf(t, filepath.Join(root, "own"), xattrBefore), (before{access: own.encode()}).encode()) {
		t.Fatal("own ACL not kept for --remove")
	}
	if !aclOf(t, filepath.Join(root, "kept"), xattrDefault).grants(permRWX) {
		t.Fatal("the folder's own default ACL got no household entry")
	}
	for name, entry := range snapshot(t, outside) {
		if !sameEntry(entry, beforeOutside[name]) {
			t.Fatalf("outside %s changed through a link", name)
		}
	}
	if xattrOf(t, filepath.Join(root, "pipe"), xattrAccess) != nil {
		t.Fatal("the pipe was changed")
	}

	// Run again: nothing to do.
	if again := runWalk(t, root, false); again.changed.Load() != 0 {
		t.Fatalf("second pass changed %d", again.changed.Load())
	}

	// An app sets its own permissions after the pass (the *arr apps' "Set Permissions"): the mask narrows. The next
	// pass gives access again, and never keeps its own ACL as the file's.
	must(os.Chmod(file, 0o644))
	must(os.Chmod(filepath.Join(root, "torrents"), 0o755))
	if aclOf(t, file, xattrAccess).grants(permRW) {
		t.Fatal("chmod 644 left the household write")
	}
	if again := runWalk(t, root, false); again.changed.Load() != 2 {
		t.Fatalf("pass after the chmod changed %d, want 2", again.changed.Load())
	}
	for _, path := range []string{file, filepath.Join(root, "torrents")} {
		if xattrOf(t, path, xattrBefore) != nil {
			t.Fatalf("%s: the pass kept its own ACL as the file's", path)
		}
	}
	if !aclOf(t, file, xattrAccess).grants(permRW) || modeOf(t, file) != 0o664 {
		t.Fatalf("after the chmod and a pass: %v mode %o", aclOf(t, file, xattrAccess), modeOf(t, file))
	}

	// What the download app writes now inherits household access: apps create folders 0777 and files 0666 and leave
	// the rest to their umask, which a default ACL replaces. (A file made with a narrower mode of its own, 0644, gets
	// that as its mask: read only for the household until the next pass; docs/market.md says so.)
	must(os.MkdirAll(filepath.Join(root, "torrents", "new"), 0o777))
	must(os.WriteFile(filepath.Join(root, "torrents", "new", "n"), []byte("y"), 0o666))
	if got := aclOf(t, filepath.Join(root, "torrents", "new", "n"), xattrAccess); !got.grants(permRW) {
		t.Fatalf("new file: %v", got)
	}
	if got := aclOf(t, filepath.Join(root, "torrents", "new"), xattrDefault); !got.grants(permRWX) {
		t.Fatalf("new folder's default: %v", got)
	}

	// File Browser's user renames, moves and deletes them now.
	if err := asHousehold(t, root, "mv torrents/t/f torrents/t/g && mv torrents/t/g torrents/new/ && rm torrents/new/g && "+
		"mv torrents/new/n torrents/t/n && rm -r torrents/new && mkdir mine && echo z > mine/m && mv hardlink torrents/t/f"); err != nil {
		t.Fatalf("uid 1000 after the pass: %v", err)
	}
	// Put the tree back as it was (names only), then take household access off.
	must(os.Rename(filepath.Join(root, "torrents", "t", "f"), filepath.Join(root, "hardlink")))
	must(os.Remove(filepath.Join(root, "torrents", "t", "n")))
	must(os.RemoveAll(filepath.Join(root, "mine")))
	must(os.WriteFile(filepath.Join(root, "torrents", "t", "f"), []byte("x"), 0o644))
	must(os.Remove(filepath.Join(root, "torrents", "t", "f")))
	must(os.Link(filepath.Join(root, "hardlink"), filepath.Join(root, "torrents", "t", "f")))

	runWalk(t, root, true)
	after := snapshot(t, root)
	for name, want := range beforeRoot {
		if got, ok := after[name]; !ok || !sameEntry(got, want) {
			t.Fatalf("%q after --remove: %+v, want %+v", name, got, want)
		}
	}
	if len(after) != len(beforeRoot) {
		t.Fatalf("%d names after, %d before", len(after), len(beforeRoot))
	}
	if again := runWalk(t, root, true); again.changed.Load() != 0 {
		t.Fatalf("second --remove changed %d", again.changed.Load())
	}
}

func sameEntry(a, b snapshotEntry) bool {
	return a.mode == b.mode && bytes.Equal(a.access, b.access) && bytes.Equal(a.dflt, b.dflt) &&
		bytes.Equal(a.before, b.before) && a.linkTarget == b.linkTarget
}

func TestRemoveTakesInheritedEntriesOff(t *testing.T) {
	root := aclFolder(t)
	syscall.Umask(0o022)
	runWalk(t, root, false)
	if err := os.WriteFile(filepath.Join(root, "late"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "later"), 0o755); err != nil {
		t.Fatal(err)
	}
	runWalk(t, root, true)
	for _, name := range []string{"late", "later"} {
		path := filepath.Join(root, name)
		if xattrOf(t, path, xattrAccess) != nil || xattrOf(t, path, xattrDefault) != nil {
			t.Fatalf("%s keeps an ACL", name)
		}
	}
	if modeOf(t, filepath.Join(root, "late")) != 0o644 || modeOf(t, filepath.Join(root, "later")) != 0o755 {
		t.Fatalf("modes %o %o", modeOf(t, filepath.Join(root, "late")), modeOf(t, filepath.Join(root, "later")))
	}
}

func TestWalkStaysOnItsFileSystem(t *testing.T) {
	root := aclFolder(t)
	inner := filepath.Join(root, "mnt")
	if err := os.Mkdir(inner, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mount("tmpfs", inner, "tmpfs", 0, "mode=0755"); err != nil {
		t.Skipf("no mount here: %v", err)
	}
	t.Cleanup(func() { unix.Unmount(inner, unix.MNT_DETACH) })
	if err := os.WriteFile(filepath.Join(inner, "f"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	runWalk(t, root, false)
	if xattrOf(t, inner, xattrAccess) != nil || xattrOf(t, filepath.Join(inner, "f"), xattrAccess) != nil {
		t.Fatal("the walk went into another file system")
	}
}

func TestWalkStopsOnCancel(t *testing.T) {
	root := aclFolder(t)
	for i := 0; i < 50; i++ {
		if err := os.Mkdir(filepath.Join(root, "d"+string(rune('a'+i%26))+string(rune('a'+i/26))), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result := make(chan error, 1)
	go func() { result <- walk(ctx, root, false, &counts{}) }()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
}
