package sharedaccess

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

// Household folder places: a folder kind (Movies) is a place in its space's volume (media/movies), mounted alone into
// the apps that declare it. Incus mounts a subpath only where it is a folder, and makes a missing one itself as root
// 0711; so the Control Panel asks Spine to make each place first, with the household's mode and access, never
// through a link.

// placeMode is a place's mode: the household group writes, new folders keep the group (setgid).
const placeMode = 0o2775

// incusMadeMode is the mode Incus gives a subpath it made at a start because it was missing.
const incusMadeMode = 0o711

// maxPlaces is the most places one request makes.
const maxPlaces = 64

// PlaceError is a place that can't be made: one of its parts is a link or not a folder. Nothing was made.
type PlaceError struct {
	Place string
	Part  string
	What  string
}

func (e *PlaceError) Error() string {
	return fmt.Sprintf("%s in %s is %s, not a folder", e.Part, e.Place, e.What)
}

// checkPlace refuses a place that is not a plain relative path inside the volume (the Control Panel's rules:
// docs/market-format.md "Household folders").
func checkPlace(place string) error {
	if place == "" || len(place) > 200 || strings.HasPrefix(place, "/") || strings.Contains(place, "\\") || !utf8.ValidString(place) {
		return &RequestError{Message: fmt.Sprintf("not a place in a shared folder: %q", place)}
	}
	for _, part := range strings.Split(place, "/") {
		if part == "" || part == "." || part == ".." || strings.HasPrefix(part, ".") || len(part) > 255 {
			return &RequestError{Message: fmt.Sprintf("not a place in a shared folder: %q", place)}
		}
		for _, r := range part {
			if r < 0x20 || r == 0x7f {
				return &RequestError{Message: fmt.Sprintf("not a place in a shared folder: %q", place)}
			}
		}
	}
	return nil
}

// beneath opens name in the folder dirFd without following any link (RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS).
func beneath(dirFd int, name string, flags int) (int, error) {
	return unix.Openat2(dirFd, name, &unix.OpenHow{
		Flags:   uint64(flags | unix.O_CLOEXEC | unix.O_NOFOLLOW),
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_XDEV,
	})
}

// what names what is at name in dirFd when it isn't a folder.
func what(dirFd int, name string) string {
	var st unix.Stat_t
	if unix.Fstatat(dirFd, name, &st, unix.AT_SYMLINK_NOFOLLOW) != nil {
		return "not readable"
	}
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFLNK:
		return "a link"
	case unix.S_IFDIR:
		return "a folder on another file system"
	default:
		return "a file"
	}
}

// checkExisting walks the parts of place that exist: each must be a folder reached without a link.
func checkExisting(rootFd int, place string) error {
	dirFd, err := unix.Dup(rootFd)
	if err != nil {
		return err
	}
	defer func() { unix.Close(dirFd) }()
	for _, part := range strings.Split(place, "/") {
		next, err := beneath(dirFd, part, unix.O_PATH|unix.O_DIRECTORY)
		if errors.Is(err, unix.ENOENT) {
			return nil
		}
		if err != nil {
			if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.EXDEV) {
				return &PlaceError{Place: place, Part: part, What: what(dirFd, part)}
			}
			return fmt.Errorf("%s in %s could not be opened: %w", part, place, err)
		}
		unix.Close(dirFd)
		dirFd = next
	}
	return nil
}

// householdAccess is a place's own ACL: owner, group and the household write, others read.
func householdAccess() acl {
	return acl{
		{tag: tagUserObj, perm: permRWX, id: undefinedID},
		{tag: tagGroupObj, perm: permRWX, id: undefinedID},
		{tag: tagGroup, perm: permRWX, id: HouseholdGID},
		{tag: tagMask, perm: permRWX, id: undefinedID},
		{tag: tagOther, perm: permRead | permExecute, id: undefinedID},
	}
}

// settle gives the open folder fd a place's owner, group, mode and ACLs. The mode comes last: a folder left half done
// (a power cut) still looks like one Incus made and is settled the next time.
func settle(fd int) error {
	if err := unix.Fchown(fd, 0, HouseholdGID); err != nil {
		return err
	}
	path := procPath(fd)
	if err := unix.Setxattr(path, xattrDefault, householdDefault(placeMode&0o777).encode(), 0); err != nil {
		return err
	}
	if err := unix.Setxattr(path, xattrAccess, householdAccess().encode(), 0); err != nil {
		return err
	}
	// The ACL's mask is the mode's group bits; setting it last keeps the setgid bit the chmod gave.
	return unix.Fchmod(fd, placeMode)
}

// incusMade is a folder Incus made at a start because the place was missing: root's, 0711 (setgid too inside a
// place, whose group it takes), holding only folders. MakePlaces makes its own the same way before it settles them.
func incusMade(fd int, st *unix.Stat_t) bool {
	if st.Uid != 0 || st.Mode&0o5777 != incusMadeMode {
		return false
	}
	dup, err := unix.Openat(fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return false
	}
	dir := os.NewFile(uintptr(dup), "place")
	defer dir.Close()
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			return false
		}
	}
	return true
}

// makePlace opens or makes each part of place; it reports whether it made or repaired any.
func makePlace(rootFd int, place string) (bool, error) {
	dirFd, err := unix.Dup(rootFd)
	if err != nil {
		return false, err
	}
	defer func() { unix.Close(dirFd) }()
	changed := false
	for _, part := range strings.Split(place, "/") {
		next, err := beneath(dirFd, part, unix.O_RDONLY|unix.O_DIRECTORY)
		if errors.Is(err, unix.ENOENT) {
			if err := unix.Mkdirat(dirFd, part, incusMadeMode); err != nil && !errors.Is(err, unix.EEXIST) {
				return changed, fmt.Errorf("%s in %s could not be made: %w", part, place, err)
			}
			if next, err = beneath(dirFd, part, unix.O_RDONLY|unix.O_DIRECTORY); err != nil {
				return changed, &PlaceError{Place: place, Part: part, What: what(dirFd, part)}
			}
			if err := settle(next); err != nil {
				unix.Close(next)
				return changed, fmt.Errorf("%s in %s could not be given the household's access: %w", part, place, err)
			}
			changed = true
		} else if err != nil {
			if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.EXDEV) {
				return changed, &PlaceError{Place: place, Part: part, What: what(dirFd, part)}
			}
			return changed, fmt.Errorf("%s in %s could not be opened: %w", part, place, err)
		} else {
			var st unix.Stat_t
			if err := unix.Fstat(next, &st); err != nil {
				unix.Close(next)
				return changed, err
			}
			if incusMade(next, &st) {
				if err := settle(next); err != nil {
					unix.Close(next)
					return changed, fmt.Errorf("%s in %s could not be given the household's access: %w", part, place, err)
				}
				changed = true
			}
		}
		unix.Close(dirFd)
		dirFd = next
	}
	return changed, nil
}

// placesRoot is where the volume is for the call: Incus's own mount, or a private mount under /run that release
// lets go of.
func (m *Manager) placesRoot(ctx context.Context, pool, volume string) (string, func(), error) {
	mount, err := m.mountedRoot(ctx, pool, volume)
	if err != nil {
		return "", nil, err
	}
	if mount.root != "" {
		return mount.root, func() {}, nil
	}
	if m.host.MountVolume == nil {
		return "", nil, errors.New("the shared folder is not mounted now")
	}
	raw, err := m.host.Query(ctx, "/1.0/storage-pools/"+pool)
	if err != nil {
		return "", nil, fmt.Errorf("the storage pool %s could not be read: %w", pool, err)
	}
	var poolInfo struct {
		Driver string            `json:"driver"`
		Config map[string]string `json:"config"`
	}
	if err := json.Unmarshal(raw, &poolInfo); err != nil {
		return "", nil, fmt.Errorf("the storage pool %s could not be read: %w", pool, err)
	}
	return m.host.MountVolume(poolInfo.Driver, poolInfo.Config, volume)
}

// MakePlaces makes each place in a shared folder's volume (`media/movies`): each part opened without following a
// link, or made 2775 with the household group and its default ACL; a folder Incus made because it was missing (root
// 0711) is given the same. A part that is a link or not a folder refuses the request (PlaceError) before anything is
// made. Returns the places it made or repaired.
func (m *Manager) MakePlaces(ctx context.Context, pool, volume string, places []string) ([]string, error) {
	if err := validate(pool, volume); err != nil {
		return nil, err
	}
	if len(places) == 0 || len(places) > maxPlaces {
		return nil, &RequestError{Message: fmt.Sprintf("give 1 to %d places", maxPlaces)}
	}
	for _, place := range places {
		if err := checkPlace(place); err != nil {
			return nil, err
		}
	}
	root, release, err := m.placesRoot(ctx, pool, volume)
	if err != nil {
		return nil, err
	}
	defer release()
	rootFd, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, fmt.Errorf("the shared folder could not be opened: %w", err)
	}
	defer unix.Close(rootFd)
	// Every place is checked before any is made: a refusal makes nothing.
	for _, place := range places {
		if err := checkExisting(rootFd, place); err != nil {
			return nil, err
		}
	}
	made := []string{}
	for _, place := range places {
		changed, err := makePlace(rootFd, place)
		if err != nil {
			return made, err
		}
		if changed {
			made = append(made, place)
		}
	}
	return made, nil
}

// mountPrivately mounts a ZFS volume Incus has not mounted at a private folder under /run, for one call.
func mountPrivately(driver string, config map[string]string, volume string) (string, func(), error) {
	if driver != "zfs" || config["zfs.pool_name"] == "" {
		return "", nil, fmt.Errorf("the shared folder is not mounted now (a %s pool)", driver)
	}
	if err := os.MkdirAll("/run/youeye-places", 0o700); err != nil {
		return "", nil, err
	}
	random := make([]byte, 8)
	_, _ = rand.Read(random)
	target := filepath.Join("/run/youeye-places", volume+"-"+hex.EncodeToString(random))
	if err := os.Mkdir(target, 0o700); err != nil {
		return "", nil, err
	}
	dataset := config["zfs.pool_name"] + "/custom/default_" + volume
	if err := unix.Mount(dataset, target, "zfs", unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, ""); err != nil {
		_ = os.Remove(target)
		return "", nil, fmt.Errorf("the shared folder could not be mounted: %w", err)
	}
	return target, func() {
		if err := unix.Unmount(target, 0); err != nil {
			_ = unix.Unmount(target, unix.MNT_DETACH)
		}
		_ = os.Remove(target)
	}, nil
}
