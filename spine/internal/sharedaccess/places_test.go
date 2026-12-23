package sharedaccess

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

// The places route needs root (chown to the household group, ACL xattrs): the Spine suite runs as root on the builder.
func needRoot(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root (chown and ACLs)")
	}
}

// placesBox is a dir pool with ye-shared-media (and an app volume) at their Incus paths.
func placesBox(t *testing.T) (*Manager, string) {
	t.Helper()
	box := &fakeBox{driver: "dir", volumes: map[string]string{
		"ye-shared-media": mediaConfig,
		"ye-shared-fake":  `{"user.youeye.kind":"app","user.youeye.storage_group":"fake"}`,
	}}
	host := box.host(t)
	root := filepath.Join(host.PoolsRoot, "default", "custom", "default_ye-shared-media")
	if err := os.MkdirAll(root, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(host.PoolsRoot, "default", "custom", "default_ye-shared-fake"), 0o777); err != nil {
		t.Fatal(err)
	}
	return NewManager(host), root
}

func placeStat(t *testing.T, path string) (uint32, uint32, uint32) {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Lstat(path, &st); err != nil {
		t.Fatal(err)
	}
	return st.Mode & 0o7777, st.Uid, st.Gid
}

func TestPlacesAreMadeWithTheHouseholdsModeAndACL(t *testing.T) {
	needRoot(t)
	m, root := placesBox(t)
	made, err := m.MakePlaces(context.Background(), "default", "ye-shared-media", []string{"media/movies", "media/tv", "torrents"})
	if err != nil {
		t.Fatal(err)
	}
	if len(made) != 3 {
		t.Fatalf("made %v", made)
	}
	for _, place := range []string{"media", "media/movies", "media/tv", "torrents"} {
		mode, uid, gid := placeStat(t, filepath.Join(root, place))
		if mode != placeMode || uid != 0 || gid != HouseholdGID {
			t.Fatalf("%s: mode %o uid %d gid %d", place, mode, uid, gid)
		}
		raw, ok, err := getXattr(filepath.Join(root, place), xattrDefault)
		if err != nil || !ok {
			t.Fatalf("%s: no default ACL (%v)", place, err)
		}
		dflt, err := parseACL(raw)
		if err != nil {
			t.Fatal(err)
		}
		if perm, ok := dflt.perm(tagGroup, HouseholdGID); !ok || perm != permRWX {
			t.Fatalf("%s: default ACL %v", place, dflt)
		}
		raw, ok, _ = getXattr(filepath.Join(root, place), xattrAccess)
		access, _ := parseACL(raw)
		if perm, has := access.perm(tagGroup, HouseholdGID); !ok || !has || perm != permRWX {
			t.Fatalf("%s: access ACL %v", place, access)
		}
	}
	// Asked again: nothing to make.
	made, err = m.MakePlaces(context.Background(), "default", "ye-shared-media", []string{"media/movies"})
	if err != nil || len(made) != 0 {
		t.Fatalf("made %v, %v", made, err)
	}
}

func TestAnExistingFolderIsKeptAsItIs(t *testing.T) {
	needRoot(t)
	m, root := placesBox(t)
	own := filepath.Join(root, "media", "music")
	if err := os.MkdirAll(own, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(own, "song.flac"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(own, 1234, 1234); err != nil {
		t.Fatal(err)
	}
	made, err := m.MakePlaces(context.Background(), "default", "ye-shared-media", []string{"media/music"})
	if err != nil || len(made) != 0 {
		t.Fatalf("made %v, %v", made, err)
	}
	if mode, uid, gid := placeStat(t, own); mode != 0o755 || uid != 1234 || gid != 1234 {
		t.Fatalf("changed: %o %d %d", mode, uid, gid)
	}
}

func TestAFolderIncusMadeIsRepaired(t *testing.T) {
	needRoot(t)
	m, root := placesBox(t)
	// As Incus makes a missing subpath at a start: root 0711, parents too.
	for _, dir := range []string{"media", "media/books"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o711); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(filepath.Join(root, dir), 0o711); err != nil {
			t.Fatal(err)
		}
	}
	made, err := m.MakePlaces(context.Background(), "default", "ye-shared-media", []string{"media/books"})
	if err != nil || len(made) != 1 {
		t.Fatalf("made %v, %v", made, err)
	}
	for _, dir := range []string{"media", "media/books"} {
		if mode, _, gid := placeStat(t, filepath.Join(root, dir)); mode != placeMode || gid != HouseholdGID {
			t.Fatalf("%s: %o %d", dir, mode, gid)
		}
	}
	// A 0711 folder with a file in it is someone's: kept.
	if err := os.Mkdir(filepath.Join(root, "kept"), 0o711); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(filepath.Join(root, "kept"), 0o711)
	if err := os.WriteFile(filepath.Join(root, "kept", "file"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.MakePlaces(context.Background(), "default", "ye-shared-media", []string{"kept"}); err != nil {
		t.Fatal(err)
	}
	if mode, _, _ := placeStat(t, filepath.Join(root, "kept")); mode != 0o711 {
		t.Fatalf("kept: %o", mode)
	}
}

// A folder MakePlaces made and did not settle (a power cut in between) is settled the next time: 0711, and setgid when
// the folder it is in is a place.
func TestAPlaceLeftHalfMadeIsSettledTheNextTime(t *testing.T) {
	needRoot(t)
	m, root := placesBox(t)
	if _, err := m.MakePlaces(context.Background(), "default", "ye-shared-media", []string{"media"}); err != nil {
		t.Fatal(err)
	}
	half := filepath.Join(root, "media", "movies")
	if err := unix.Mkdir(half, incusMadeMode); err != nil {
		t.Fatal(err)
	}
	if mode, _, _ := placeStat(t, half); mode != 0o2711 && mode != 0o2751 {
		t.Fatalf("a folder made in a place: %o", mode)
	}
	made, err := m.MakePlaces(context.Background(), "default", "ye-shared-media", []string{"media/movies"})
	if err != nil || len(made) != 1 {
		t.Fatalf("made %v, %v", made, err)
	}
	if mode, uid, gid := placeStat(t, half); mode != placeMode || uid != 0 || gid != HouseholdGID {
		t.Fatalf("%o %d %d", mode, uid, gid)
	}
}

func TestALinkOrAFileAtAnyPartIsRefusedAndNothingIsMade(t *testing.T) {
	needRoot(t)
	for _, tc := range []struct {
		name  string
		setup func(root string)
		place string
		part  string
		what  string
	}{
		{"link to /", func(root string) { _ = os.Symlink("/", filepath.Join(root, "media")) }, "media/movies", "media", "a link"},
		{"link inside", func(root string) {
			_ = os.MkdirAll(filepath.Join(root, "real"), 0o755)
			_ = os.MkdirAll(filepath.Join(root, "media"), 0o755)
			_ = os.Symlink("../real", filepath.Join(root, "media", "movies"))
		}, "media/movies", "movies", "a link"},
		{"file", func(root string) {
			_ = os.MkdirAll(filepath.Join(root, "media"), 0o755)
			_ = os.WriteFile(filepath.Join(root, "media", "movies"), nil, 0o644)
		}, "media/movies", "movies", "a file"},
		{"link at the end", func(root string) {
			_ = os.MkdirAll(filepath.Join(root, "media", "tv"), 0o755)
			_ = os.Symlink("/etc", filepath.Join(root, "media", "tv", "shows"))
		}, "media/tv/shows", "shows", "a link"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, root := placesBox(t)
			tc.setup(root)
			// The good place is listed first: it is not made either.
			_, err := m.MakePlaces(context.Background(), "default", "ye-shared-media", []string{"torrents", tc.place})
			var place *PlaceError
			if !errors.As(err, &place) || place.Part != tc.part || place.What != tc.what {
				t.Fatalf("err %v", err)
			}
			if _, err := os.Lstat(filepath.Join(root, "torrents")); !os.IsNotExist(err) {
				t.Fatal("a place was made before the refusal")
			}
			if _, err := os.Lstat("/movies"); err == nil && tc.name == "link to /" {
				t.Fatal("made outside the volume")
			}
		})
	}
}

func TestPlacesRefuseWhatIsNotASharedFolderOrAPlace(t *testing.T) {
	m, _ := placesBox(t)
	for _, request := range []struct {
		volume string
		places []string
	}{
		{"ye-shared-fake", []string{"x"}},
		{"ye-memos-main-data", []string{"x"}},
		{"ye-shared-media", []string{"/abs"}},
		{"ye-shared-media", []string{"a/../b"}},
		{"ye-shared-media", []string{".hidden"}},
		{"ye-shared-media", []string{"a//b"}},
		{"ye-shared-media", nil},
	} {
		_, err := m.MakePlaces(context.Background(), "default", request.volume, request.places)
		var refused *RequestError
		if !errors.As(err, &refused) {
			t.Fatalf("%v: err %v", request, err)
		}
	}
}

func TestAnUnmountedVolumeIsMountedForTheCallAndLetGo(t *testing.T) {
	needRoot(t)
	box := &fakeBox{driver: "zfs", volumes: map[string]string{"ye-shared-personal": `{"user.youeye.kind":"shared","user.youeye.storage_group":"personal"}`}}
	host := box.host(t)
	backing := t.TempDir()
	var mounted, released int
	host.MountVolume = func(driver string, config map[string]string, volume string) (string, func(), error) {
		if driver != "zfs" || volume != "ye-shared-personal" {
			t.Fatalf("mount %s %s", driver, volume)
		}
		target := filepath.Join(t.TempDir(), "mnt")
		if err := os.Mkdir(target, 0o700); err != nil {
			return "", nil, err
		}
		if err := unix.Mount(backing, target, "", unix.MS_BIND, ""); err != nil {
			return "", nil, err
		}
		mounted++
		return target, func() { released++; _ = unix.Unmount(target, 0) }, nil
	}
	m := NewManager(host)
	made, err := m.MakePlaces(context.Background(), "default", "ye-shared-personal", []string{"photos"})
	if err != nil || len(made) != 1 {
		t.Fatalf("made %v, %v", made, err)
	}
	if mounted != 1 || released != 1 {
		t.Fatalf("mounted %d, released %d", mounted, released)
	}
	if mode, _, gid := placeStat(t, filepath.Join(backing, "photos")); mode != placeMode || gid != HouseholdGID {
		t.Fatalf("photos: %o %d", mode, gid)
	}
	// Without a way to mount it, an unmounted volume is refused.
	host.MountVolume = nil
	if _, err := NewManager(host).MakePlaces(context.Background(), "default", "ye-shared-personal", []string{"photos"}); err == nil {
		t.Fatal("an unmounted volume was accepted")
	}
}
