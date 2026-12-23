package drive

import (
	"bufio"
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// SambaPaths are the files Drive writes for Samba and the folders Samba keeps its state in.
type SambaPaths struct {
	// Conf is the smb.conf Drive writes (smbd -s).
	Conf string
	// Passdb is the smbpasswd file (passdb backend = smbpasswd:…): one line per device login, its NT hash.
	Passdb string
	// Passwd and Group are the system's user and group files: the image's own entries plus one user per device login.
	Passwd, Group string
	// State holds Samba's lasting state (its secrets and the machine SID); Run its locks, sockets and pid file.
	State, Run string
	// Port is the SMB port smbd listens on (445; tests use another).
	Port int
	// Apps is where the apps folder is mounted (apps_fuse.go); empty when it is not, and there is no apps share.
	Apps string
	// Views is where each login's view is (views.go), and Free the program smbd asks for a folder's free space; empty
	// when the views could not be mounted, and there is no share of the box's name.
	Views, Free string
	// Older is where each login's view as it was is mounted (versions_fuse.go); empty when it is not, and the box's share
	// has no Previous Versions.
	Older string
	// Share is the box's share, and OldShare the name it had before the box was renamed ("" for none).
	Share, OldShare string
}

// shareName is the SMB share of a shared folder: its group, unless that is a name SMB or Drive keeps for itself; then
// "_shared" is added, which no group name can hold, so it never meets another group's share.
func shareName(group string) string {
	switch group {
	case "home", "homes", "global", "printers", "print", "ipc", "admin":
		return group + "_shared"
	}
	return group
}

// activeDevices are the devices of people in the config, in login order. A removed person is not in the config, so
// their devices sign in nowhere (they are kept until the removal finishes, in case the person is restored).
func activeDevices(c *Config, devices []Device) []activeDevice {
	var out []activeDevice
	for _, d := range devices {
		if p, ok := c.Person(d.PersonID); ok {
			out = append(out, activeDevice{Device: d, Person: p})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Login < out[j].Login })
	return out
}

type activeDevice struct {
	Device
	Person Person
}

// RenderSmbConf is Drive's smb.conf: a standalone server on SMB 3 only, signing required, no NetBIOS, no guests and
// no printers. There is one share, named after the box, and its path is each login's own view (views.go). Files are
// written as the login's own user, with the mode of the folder they are in: a Home stays its person's alone, and in a
// household folder (2775, its group the household's, which every login is in) people and apps can change each other's
// files (what an app keeps to itself with a mode of its own, once household_access.go has seen it). The names computers
// connected to before stay, unlisted: the box's previous name, `home` and the apps folder.
func RenderSmbConf(c *Config, devices []Device, paths SambaPaths) string {
	var b strings.Builder
	w := func(format string, args ...any) { fmt.Fprintf(&b, format+"\n", args...) }
	w("# Written by YouEye Drive; it is rewritten on every change.")
	w("[global]")
	w("   server role = standalone server")
	w("   server string = YouEye Drive")
	w("   netbios name = YOUEYE-DRIVE")
	w("   disable netbios = yes")
	w("   smb ports = %d", paths.Port)
	w("   server min protocol = SMB3_00")
	w("   server signing = mandatory")
	w("   server smb encrypt = desired")
	w("   ntlm auth = ntlmv2-only")
	w("   security = user")
	w("   passdb backend = smbpasswd:%s", paths.Passdb)
	w("   map to guest = never")
	w("   restrict anonymous = 2")
	w("   guest account = nobody")
	w("   usershare max shares = 0")
	w("   load printers = no")
	w("   printing = bsd")
	w("   printcap name = /dev/null")
	w("   disable spoolss = yes")
	w("   unix password sync = no")
	w("   pam password change = no")
	w("   obey pam restrictions = no")
	w("   dns proxy = no")
	w("   follow symlinks = no")
	w("   wide links = no")
	w("   allow insecure wide links = no")
	// Drive's own folder at the top of each Home and shared folder (the trash, uploads under way) is hidden and
	// can't be reached; Drive's pages refuse the name everywhere, so a folder of that name elsewhere is never a person's
	// (an app's at most), and it goes with the folder it is in when a computer deletes that folder. A share's top is
	// never deleted over SMB, so Drive's own folder stays.
	// The volume's own snapshot folder is not shown either: older versions are Previous Versions (shadow_copy2, from
	// Drive's own mounts of them), and the folder would show other snapshots by name.
	w("   veto files = /%s/%s/", internalDir, snapshotDir)
	w("   delete veto files = yes")
	// Not inherit acls: with it Samba creates files with every mode bit (the archive bit shows as x); without it the
	// kernel still applies each folder's inherited ACL, under the share's create mask.
	w("   inherit acls = no")
	w("   vfs objects = fruit streams_xattr")
	w("   fruit:metadata = stream")
	w("   fruit:model = MacSamba")
	w("   fruit:nfs_aces = no")
	w("   fruit:veto_appledouble = no")
	w("   fruit:wipe_intentionally_left_blank_rfork = yes")
	w("   fruit:delete_empty_adfiles = yes")
	// One line per message (with smbd's pid), so Drive can read who signed in from smbd's output; successful
	// sign-ins are auth_audit level 3.
	w("   log level = 1 auth_audit:3")
	w("   debug syslog format = always")
	w("   log file = %s/log/%%m", paths.Run)
	w("   max log size = 1000")
	w("   idmap config * : backend = tdb")
	w("   idmap config * : range = 3000000-3999999")
	w("   lock directory = %s/lock", paths.Run)
	w("   pid directory = %s", paths.Run)
	w("   ncalrpc dir = %s/ncalrpc", paths.Run)
	w("   cache directory = %s/cache", paths.State)
	w("   state directory = %s/state", paths.State)
	w("   private dir = %s/private", paths.State)
	w("   binddns dir = %s/bind-dns", paths.State)
	active := activeDevices(c, devices)
	for _, person := range c.People {
		if person.TimeMachineLimit > 0 {
			w("   include = %s/timemachine/%%U.conf", paths.Run)
			break
		}
	}

	var logins, homeLogins []string
	for _, d := range active {
		logins = append(logins, d.Login)
		if d.Person.Home {
			homeLogins = append(homeLogins, d.Login)
		}
	}
	unlisted := func() {
		if paths.Views != "" {
			w("   browseable = no")
		}
	}
	if paths.Views != "" {
		names := []string{paths.Share}
		if paths.OldShare != "" {
			names = append(names, paths.OldShare)
		}
		for i, name := range names {
			w("")
			w("[%s]", name)
			w("   comment = Your files on this box")
			w("   path = %s/%%U", paths.Views)
			w("   read only = no")
			w("   inherit permissions = yes")
			// (Else the archive bit, which Samba keeps with a file's other attributes too, makes every new file executable.)
			w("   map archive = no")
			w("   dfree command = %s", paths.Free)
			w("   dfree cache time = 10")
			w("   valid users = %s", userList(logins))
			if paths.Older != "" {
				// What each login has of older versions: written for every one by WriteSamba, read as it signs in.
				w("   include = %s/%%U.conf", versionsConfDir(paths))
			}
			if i > 0 {
				w("   browseable = no")
			}
		}
	}
	w("")
	w("[home]")
	w("   comment = Your own files")
	w("   path = %%H")
	w("   read only = no")
	w("   create mask = 0600")
	w("   directory mask = 0700")
	w("   valid users = %s", userList(homeLogins))
	w("   include = %s/%%U.home.conf", versionsConfDir(paths))
	unlisted()
	if paths.Apps != "" {
		var logins []string
		for _, d := range active {
			if c.hasAppFiles(d.PersonID) {
				logins = append(logins, d.Login)
			}
		}
		// The apps' own files, from the filesystem Drive mounts: each login's folder is its person's alone, and the
		// filesystem refuses changes to an app that takes none. It keeps no extended attributes, so nothing is stored
		// in them (no DOS attributes, streams or Mac metadata), and its locks are Samba's alone.
		w("")
		w("[%s]", appsRootName(c))
		w("   comment = Your apps' files")
		w("   path = %s/%%U", paths.Apps)
		w("   read only = no")
		w("   vfs objects =")
		w("   ea support = no")
		w("   store dos attributes = no")
		w("   map archive = no")
		w("   map hidden = no")
		w("   map system = no")
		w("   nt acl support = no")
		w("   posix locking = no")
		w("   kernel share modes = no")
		w("   create mask = 0644")
		w("   directory mask = 0755")
		w("   veto files = /._*/.DS_Store/Thumbs.db/desktop.ini/")
		w("   delete veto files = yes")
		w("   valid users = %s", userList(logins))
		unlisted()
	}
	return b.String()
}

// versionsConfDir holds the logins' Previous Versions (renderVersions).
func versionsConfDir(paths SambaPaths) string { return paths.Run + "/versions" }

// writeVersions is a share's Previous Versions: a folder of Drive's snapshots, by the time in their names (UTC), newest
// first.
func writeVersions(b *strings.Builder, snapshots string) {
	fmt.Fprintf(b, "   vfs objects = fruit streams_xattr shadow_copy2\n")
	fmt.Fprintf(b, "   shadow:snapdir = %s\n", snapshots)
	fmt.Fprintf(b, "   shadow:format = drive-%%Y%%m%%d-%%H%%M\n")
	fmt.Fprintf(b, "   shadow:localtime = no\n")
	fmt.Fprintf(b, "   shadow:sort = desc\n")
}

// renderVersions is what the shares include for each login, by file name: "<login>.conf" in the box's share (the
// login's whole view as it was) and "<login>.home.conf" in the home share (its Home's own snapshots). A file is empty
// for one that keeps none. Those without a login are what smbd reads before anyone signs in.
func renderVersions(c *Config, devices []Device, paths SambaPaths) map[string]string {
	out := map[string]string{".conf": "", ".home.conf": ""}
	for _, d := range activeDevices(c, devices) {
		login := smbUser(d.Login)
		var view, home strings.Builder
		if paths.Older != "" && paths.Views != "" && c.keepsVersions(d.Person) {
			writeVersions(&view, filepath.Join(paths.Older, login))
			// The share is the login's folder in the views' filesystem: a path in it is the same path in a snapshot.
			fmt.Fprintf(&view, "   shadow:mountpoint = %s\n", filepath.Join(paths.Views, login))
		}
		if d.Person.Home && d.Person.Versions != "" {
			writeVersions(&home, versionsDir(d.Person.Versions))
		}
		out[login+".conf"], out[login+".home.conf"] = view.String(), home.String()
	}
	return out
}

// userList is a `valid users` value: the logins, or a name nobody has when there are none (an empty list would let
// every user in).
func userList(logins []string) string {
	if len(logins) == 0 {
		return "nobody-at-all"
	}
	quoted := make([]string, len(logins))
	for i, l := range logins {
		quoted[i] = `"` + l + `"`
	}
	return strings.Join(quoted, " ")
}

// RenderSmbpasswd is Samba's smbpasswd file: each active device's login, uid and NT hash (no LanMan hash).
func RenderSmbpasswd(c *Config, devices []Device) string {
	var b strings.Builder
	for _, d := range activeDevices(c, devices) {
		fmt.Fprintf(&b, "%s:%d:%s:%s:[U          ]:LCT-%08X:\n", d.Login, d.Person.UID, strings.Repeat("X", 32),
			d.NTHash, uint32(d.CreatedAt.Unix()))
	}
	return b.String()
}

// managedID says whether a passwd or group line is one Drive writes (the household and everything in the people's
// range), so the image's own lines are kept as they are.
func managedID(id int) bool {
	return id == HouseholdUID || (id >= PersonUIDMin && id <= PersonUIDMax)
}

// RenderPasswd is the image's passwd file without any line Drive manages, then the household and one line per active
// device login (its person's uid and group, their Home as its home folder: Samba's %H).
func RenderPasswd(base string, c *Config, devices []Device) string {
	var b strings.Builder
	writeBase(&b, base, 2)
	fmt.Fprintf(&b, "household:x:%d:%d:Household:/nonexistent:/usr/sbin/nologin\n", HouseholdUID, HouseholdGID)
	for _, d := range activeDevices(c, devices) {
		home := "/nonexistent"
		if d.Person.Home {
			home = HomePath(d.PersonID)
		}
		fmt.Fprintf(&b, "%s:x:%d:%d:%s:%s:/usr/sbin/nologin\n", d.Login, d.Person.UID, d.Person.UID, gecos(d.Name), home)
	}
	return b.String()
}

// RenderGroup is the image's group file without Drive's lines, then the household, which every device login is in (so
// what one saves in a household folder the others and the apps can change), and one group per person.
func RenderGroup(base string, c *Config, devices []Device) string {
	var b strings.Builder
	writeBase(&b, base, 2)
	var logins []string
	for _, d := range activeDevices(c, devices) {
		logins = append(logins, d.Login)
	}
	fmt.Fprintf(&b, "household:x:%d:%s\n", HouseholdGID, strings.Join(logins, ","))
	people := append([]Person{}, c.People...)
	sort.Slice(people, func(i, j int) bool { return people[i].UID < people[j].UID })
	for _, p := range people {
		fmt.Fprintf(&b, "drive-%d:x:%d:\n", p.UID, p.UID)
	}
	return b.String()
}

// writeBase copies base's lines, leaving out those whose id field (the third) Drive manages.
func writeBase(b *strings.Builder, base string, idField int) {
	scanner := bufio.NewScanner(strings.NewReader(base))
	for scanner.Scan() {
		line := scanner.Text()
		fields := strings.Split(line, ":")
		if len(fields) > idField {
			var id int
			if _, err := fmt.Sscanf(fields[idField], "%d", &id); err == nil && managedID(id) {
				continue
			}
			if fields[0] == "household" {
				continue
			}
		}
		if strings.TrimSpace(line) != "" {
			b.WriteString(line + "\n")
		}
	}
}

func gecos(name string) string {
	return strings.Map(func(r rune) rune {
		if r == ':' || r == ',' || r == '\n' || r == '\r' {
			return ' '
		}
		return r
	}, name)
}

// WriteSamba writes Samba's files for the config and devices. It returns whether smb.conf changed (smbd then reloads
// it); the passdb and the user files are read at each sign-in.
func WriteSamba(paths SambaPaths, c *Config, devices []Device) (bool, error) {
	for _, dir := range []string{paths.Run + "/lock", paths.Run + "/log", paths.Run + "/ncalrpc", paths.State + "/cache", paths.State + "/state",
		paths.State + "/private", paths.State + "/bind-dns", versionsConfDir(paths)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return false, err
		}
	}
	// A Home or shared folder that is not mounted is no share: Samba would show the empty folder it leaves behind.
	c = onlyMounted(c)
	// The live files are the base: Drive's own lines (the household, every id in the people's range) are left out and
	// written again, so they are never stacked, and a new image's own lines (the container is replaced at each Control
	// Panel update) are kept as that image has them.
	passwdBase, err := readBase(paths.Passwd)
	if err != nil {
		return false, err
	}
	groupBase, err := readBase(paths.Group)
	if err != nil {
		return false, err
	}
	if err := writeIfChanged(paths.Group, []byte(RenderGroup(groupBase, c, devices)), 0o644); err != nil {
		return false, err
	}
	if err := writeIfChanged(paths.Passwd, []byte(RenderPasswd(passwdBase, c, devices)), 0o644); err != nil {
		return false, err
	}
	if err := writeIfChanged(paths.Passdb, []byte(RenderSmbpasswd(c, devices)), 0o600); err != nil {
		return false, err
	}
	changed, err := writeBackupShares(paths, c, devices)
	if err != nil {
		return false, err
	}
	// The logins' version files go first: a login's is read when it signs in, so it must be there before the
	// passdb lets it in.
	versionsChanged, err := writeVersionFiles(paths, c, devices)
	if err != nil {
		return false, err
	}
	conf := []byte(RenderSmbConf(c, devices, paths))
	old, _ := os.ReadFile(paths.Conf)
	if bytes.Equal(old, conf) {
		// smbd reads a login's version file again when it changed, as it does smb.conf.
		return changed || versionsChanged, nil
	}
	return true, writeFileSync(paths.Conf, conf, 0o644)
}

// writeVersionFiles writes each login's version file and removes those of logins that are gone; changed is whether
// any file is new or different.
func writeVersionFiles(paths SambaPaths, c *Config, devices []Device) (changed bool, err error) {
	dir := versionsConfDir(paths)
	want := renderVersions(c, devices, paths)
	for name, content := range want {
		file := filepath.Join(dir, name)
		if old, err := os.ReadFile(file); err == nil && string(old) == content {
			continue
		}
		if err := writeFileSync(file, []byte(content), 0o644); err != nil {
			return changed, err
		}
		changed = true
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return changed, err
	}
	for _, e := range entries {
		if _, ok := want[e.Name()]; !ok {
			_ = os.Remove(filepath.Join(dir, e.Name()))
			changed = true
		}
	}
	return changed, nil
}

func readBase(live string) (string, error) {
	raw, err := os.ReadFile(live)
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	return string(raw), nil
}

func writeIfChanged(path string, data []byte, mode os.FileMode) error {
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, data) {
		return nil
	}
	return writeFileSync(path, data, mode)
}
