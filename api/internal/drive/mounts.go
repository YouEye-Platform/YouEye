package drive

import (
	"os"
	"strings"
)

// storageMissing is what the pages and WebDAV answer (with 503) for a Home or shared folder whose storage is not
// connected: never an empty listing, which a person reads as lost files and a sync client as files to delete.
const storageMissing = "This folder's storage isn't connected."

// mountPoints is the folders something is mounted on in this container. An unmounted volume leaves its folder behind,
// so a folder that is there says nothing (a variable for tests, where the volumes are plain folders).
var mountPoints = func() func(dir string) bool {
	raw, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		// Without the list nothing can be told apart from an empty folder left behind: nothing is served.
		return func(string) bool { return false }
	}
	found := parseMountInfo(string(raw))
	return func(dir string) bool { return found[dir] }
}

// parseMountInfo is the mount points of a mountinfo file (its fifth field, with its octal escapes undone).
func parseMountInfo(raw string) map[string]bool {
	found := map[string]bool{}
	for _, line := range strings.Split(raw, "\n") {
		// (Not strings.Fields: the kernel escapes the space, not the other white space a name may have.)
		fields := strings.Split(line, " ")
		if len(fields) < 5 {
			continue
		}
		found[mountUnescape.Replace(fields[4])] = true
	}
	return found
}

var mountUnescape = strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)

// onlyMounted is the config with the folders that can be served now: a Home or shared folder that is unavailable or not
// mounted is out of it. Samba gets this one, so it never serves the empty folder an unmounted volume leaves.
func onlyMounted(c *Config) *Config {
	mounted := mountPoints()
	out := *c
	out.People = append([]Person{}, c.People...)
	for i, p := range out.People {
		out.People[i].Home = p.Home && p.available() && mounted(HomePath(p.ID))
	}
	out.Shared = nil
	for _, s := range c.Shared {
		if s.available() && mounted(SharedPath(s.Group)) {
			out.Shared = append(out.Shared, s)
		}
	}
	return &out
}
