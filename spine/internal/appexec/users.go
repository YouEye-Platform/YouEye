package appexec

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// maxAccountFile caps /etc/passwd and /etc/group read from a sidecar.
const maxAccountFile = 1 << 20

var accountName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$`)

// Identity is who a command runs as, the way Docker resolves an exec's `User`.
type Identity struct {
	UID  uint32
	GID  uint32
	Home string
}

type passwdEntry struct {
	name string
	uid  uint32
	gid  uint32
	home string
}

// ValidUser reports whether spec has a shape Docker accepts for `User`: empty, `user`, `uid`, `user:group`, `uid:gid`.
func ValidUser(spec string) bool {
	if spec == "" {
		return true
	}
	user, group, hasGroup := strings.Cut(spec, ":")
	if !accountName.MatchString(user) {
		return false
	}
	return !hasGroup || accountName.MatchString(group)
}

// ResolveUser resolves an exec's `User` in the sidecar, as Docker does: a name (or a uid) from its /etc/passwd, with
// that entry's primary group and home; `:group` from its /etc/group. An empty `User` is the image's user (`oci.uid`,
// `oci.gid`), else root. A uid with no passwd entry runs with gid 0 and HOME=/.
func ResolveUser(ctx context.Context, runtime Runtime, instance Instance, spec string) (Identity, error) {
	if !ValidUser(spec) {
		return Identity{}, fmt.Errorf("invalid user %q", spec)
	}
	user, group, hasGroup := strings.Cut(spec, ":")
	if spec == "" {
		user = defaultID(instance.Config["oci.uid"])
		if gid := instance.Config["oci.gid"]; gid != "" {
			group, hasGroup = defaultID(gid), true
		}
	}

	passwd, err := runtime.ReadFile(ctx, instance.Name, "/etc/passwd", maxAccountFile)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return Identity{}, err
	}
	entries := parsePasswd(passwd)

	identity := Identity{Home: "/"}
	if uid, numeric := parseID(user); numeric {
		identity.UID = uid
		for _, entry := range entries {
			if entry.uid == uid {
				identity.GID, identity.Home = entry.gid, entry.home
				break
			}
		}
	} else {
		found := false
		for _, entry := range entries {
			if entry.name == user {
				identity = Identity{UID: entry.uid, GID: entry.gid, Home: entry.home}
				found = true
				break
			}
		}
		if !found {
			return Identity{}, fmt.Errorf("unable to find user %s: no matching entries in passwd file", user)
		}
	}
	if identity.Home == "" {
		identity.Home = "/"
	}

	if hasGroup {
		if gid, numeric := parseID(group); numeric {
			identity.GID = gid
		} else {
			groups, err := runtime.ReadFile(ctx, instance.Name, "/etc/group", maxAccountFile)
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return Identity{}, err
			}
			gid, ok := lookupGroup(groups, group)
			if !ok {
				return Identity{}, fmt.Errorf("unable to find group %s: no matching entries in group file", group)
			}
			identity.GID = gid
		}
	}
	return identity, nil
}

func defaultID(value string) string {
	if value == "" {
		return "0"
	}
	return value
}

func parseID(value string) (uint32, bool) {
	if value == "" || strings.TrimLeft(value, "0123456789") != "" {
		return 0, false
	}
	id, err := strconv.ParseUint(value, 10, 32)
	if err != nil {
		return 0, false
	}
	return uint32(id), true
}

func parsePasswd(data []byte) []passwdEntry {
	var entries []passwdEntry
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 4096), maxAccountFile)
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), ":")
		if len(fields) < 7 || strings.HasPrefix(fields[0], "#") {
			continue
		}
		uid, okUID := parseID(fields[2])
		gid, okGID := parseID(fields[3])
		if !okUID || !okGID {
			continue
		}
		entries = append(entries, passwdEntry{name: fields[0], uid: uid, gid: gid, home: fields[5]})
	}
	return entries
}

func lookupGroup(data []byte, name string) (uint32, bool) {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 4096), maxAccountFile)
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), ":")
		if len(fields) < 3 || fields[0] != name {
			continue
		}
		if gid, ok := parseID(fields[2]); ok {
			return gid, true
		}
	}
	return 0, false
}
