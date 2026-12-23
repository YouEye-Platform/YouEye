package drive

import (
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// aclOf writes an ACL as the kernel stores it: tag, rights and id, three numbers for each entry.
func aclOf(numbers ...uint32) []byte {
	out := binary.LittleEndian.AppendUint32(nil, 2)
	for i := 0; i < len(numbers); i += 3 {
		out = binary.LittleEndian.AppendUint16(out, uint16(numbers[i]))
		out = binary.LittleEndian.AppendUint16(out, uint16(numbers[i+1]))
		out = binary.LittleEndian.AppendUint32(out, numbers[i+2])
	}
	return out
}

const noID = 0xffffffff

// householdPlace is a folder as the household access pass leaves it: what is made in it inherits the household's entry.
func householdPlace(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(dir, HouseholdUID, HouseholdGID); err != nil {
		t.Skip("needs root: ", err)
	}
	acl := aclOf(1, 7, noID, aclOwnerGroup, 5, noID, aclGroup, 7, HouseholdGID, aclMask, 7, noID, 0x20, 5, noID)
	for _, name := range []string{"system.posix_acl_default", accessACL} {
		if err := unix.Setxattr(dir, name, acl, 0); err != nil {
			t.Skip("no ACLs here: ", err)
		}
	}
	if err := os.Chmod(dir, 0o775|os.ModeSetgid); err != nil {
		t.Fatal(err)
	}
	for at := filepath.Dir(dir); at != "/" && at != os.TempDir(); at = filepath.Dir(at) {
		if err := os.Chmod(at, 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

// asPerson runs a script as a user whose groups are its own and the household's, as smbd does for a person.
func asPerson(t *testing.T, uid uint32, dir, script string) error {
	t.Helper()
	id := strconv.Itoa(int(uid))
	out, err := testProcesses().Output(t.Context(), 10*time.Second, "/usr/bin/env", "-C", dir, "setpriv", "--reuid", id, "--regid", id,
		"--groups", strconv.Itoa(HouseholdGID), "/bin/sh", "-ec", script)
	if err != nil {
		t.Logf("as %d: %s", uid, strings.TrimSpace(string(out)))
	}
	return err
}

// What an app makes with a mode of its own can be changed by everyone at home who may change the folder.
func TestOpenMasks(t *testing.T) {
	d, c, _ := libraryDrive(t)
	movies := filepath.Join(SharedPath("media"), "media/movies")
	householdPlace(t, movies)
	const app = "umask 000; mkdir -m 0755 show show/one; for f in show/a show/one/b; do echo x > $f; chmod 0644 $f; done; echo x > shut; chmod 0600 shut; mkdir -m 0700 keys; echo x > keys/key; chmod 0600 keys/key"
	if err := asPerson(t, HouseholdUID, movies, app); err != nil {
		t.Fatal(err)
	}
	const change = "echo y >> show/a; mv show/a show/c; rm show/one/b; rmdir show/one; cat shut; echo y > shut"
	if asPerson(t, 20005, movies, "echo y >> show/a") == nil || asPerson(t, 20005, movies, "mv show/a show/c") == nil {
		t.Fatal("nothing to put right here: a person can change the app's file")
	}
	// Outside the folder, and without the household's entry, everything stays as it is; a link is not followed.
	beside := filepath.Join(SharedPath("media"), "media/beside")
	put(t, beside, "x")
	private := filepath.Join(movies, "taken-off")
	put(t, private, "x")
	for file, mode := range map[string]os.FileMode{beside: 0o640, private: 0o640} {
		_ = unix.Removexattr(file, accessACL)
		if err := os.Chmod(file, mode); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("../beside", filepath.Join(movies, "link")); err != nil {
		t.Fatal(err)
	}

	if n, done := d.openMasks(t.Context()); n != 5 || !done {
		t.Fatalf("%d opened, done %v", n, done)
	}
	if err := asPerson(t, 20005, movies, change); err != nil {
		t.Fatal("a person still can't change what the app made")
	}
	if asPerson(t, 20005, movies, "true") != nil || asPerson(t, 20005, movies, "echo y > taken-off") == nil {
		t.Fatal("a file without the household's entry was opened")
	}
	for _, file := range []string{beside, private} {
		if info, _ := os.Stat(file); info.Mode().Perm() != 0o640 {
			t.Fatalf("%s: %v", file, info.Mode())
		}
	}
	if info, _ := os.Stat(filepath.Join(movies, "keys")); info.Mode().Perm() != 0o700 {
		t.Fatalf("a folder an app keeps to itself: %v", info.Mode())
	}
	if info, _ := os.Stat(filepath.Join(movies, "keys/key")); info.Mode().Perm() != 0o600 {
		t.Fatalf("a file in a folder an app keeps to itself: %v", info.Mode())
	}
	if n, _ := d.openMasks(t.Context()); n != 0 {
		t.Fatalf("%d opened again", n)
	}

	// A space without Library folders is looked through whole.
	c.Household = nil
	applyConfig(t, d, c)
	if err := asPerson(t, HouseholdUID, movies, "echo x > late; chmod 0644 late"); err != nil {
		t.Fatal(err)
	}
	if n, _ := d.openMasks(t.Context()); n != 1 {
		t.Fatalf("%d opened in the space", n)
	}
	// (The whole place can be a folder an app keeps to itself.)
	if err := os.Chmod(SharedPath("media"), 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(filepath.Join(movies, "late"), 0o644)
	if n, _ := d.openMasks(t.Context()); n != 0 {
		t.Fatalf("%d opened in a space that is an app's own", n)
	}
	ctx, stop := context.WithCancel(t.Context())
	stop()
	if _, done := d.openMasks(ctx); done {
		t.Fatal("a look that was ended says it is done")
	}
}

// Only the household gains: whoever the narrower mask held back is held back by an entry of their own then.
func TestWidenMask(t *testing.T) {
	got, ok := widenMask(aclOf(1, 6, noID, aclUser, 6, 33, aclOwnerGroup, 7, noID, aclGroup, 7, HouseholdGID, aclGroup, 6, 2000, aclMask, 4, noID, 0x20, 4, noID), 6)
	want := aclOf(1, 6, noID, aclUser, 4, 33, aclOwnerGroup, 4, noID, aclGroup, 7, HouseholdGID, aclGroup, 4, 2000, aclMask, 6, noID, 0x20, 4, noID)
	if !ok || string(got) != string(want) {
		t.Fatalf("%v %v", ok, got)
	}
	for name, acl := range map[string][]byte{
		"wide enough":   aclOf(1, 6, noID, aclOwnerGroup, 4, noID, aclGroup, 6, HouseholdGID, aclMask, 6, noID, 0x20, 4, noID),
		"no entry":      aclOf(1, 6, noID, aclOwnerGroup, 4, noID, aclGroup, 6, 2000, aclMask, 4, noID, 0x20, 4, noID),
		"gives less":    aclOf(1, 6, noID, aclOwnerGroup, 4, noID, aclGroup, 4, HouseholdGID, aclMask, 4, noID, 0x20, 4, noID),
		"no mask":       aclOf(1, 6, noID, aclOwnerGroup, 4, noID, 0x20, 4, noID),
		"cut off":       aclOf(1, 6, noID)[:9],
		"empty":         nil,
		"other version": {3, 0, 0, 0},
	} {
		if _, ok := widenMask(acl, 6); ok {
			t.Errorf("%s: changed", name)
		}
	}
}

// It looks when a computer signs in, and not while none is connected.
func TestKeepAccess(t *testing.T) {
	d, _, _ := libraryDrive(t)
	movies := filepath.Join(SharedPath("media"), "media/movies")
	householdPlace(t, movies)
	if err := asPerson(t, HouseholdUID, movies, "echo x > a; chmod 0644 a"); err != nil {
		t.Fatal(err)
	}
	mode := func() os.FileMode {
		info, err := os.Stat(filepath.Join(movies, "a"))
		if err != nil {
			t.Fatal(err)
		}
		return info.Mode().Perm()
	}
	done := make(chan struct{})
	ctx, stop := context.WithCancel(t.Context())
	defer func() { stop(); <-done }()
	go func() { defer close(done); d.keepAccess(ctx) }()
	time.Sleep(50 * time.Millisecond)
	if mode() != 0o644 {
		t.Fatal("it looked with no computer connected")
	}
	d.signIns.add(4242, "anna~1", time.Now())
	for until := time.Now().Add(5 * time.Second); mode() != 0o664; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(until) {
			t.Fatal("it did not look when a computer signed in")
		}
	}
}
