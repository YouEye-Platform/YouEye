package drive

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func backupPath(person string) string { return filepath.Join(MountRoot, "timemachine", person) }

// Do not serve an empty mount point on the container's root disk. A Time
// Machine disk is always a separate file system from its parent.
func prepareBackupDisk(p Person) error {
	dir := backupPath(p.ID)
	var root, disk syscall.Stat_t
	if err := syscall.Stat(filepath.Dir(dir), &root); err != nil {
		return err
	}
	if err := syscall.Lstat(dir, &disk); err != nil {
		return err
	}
	if disk.Mode&syscall.S_IFMT != syscall.S_IFDIR || disk.Dev == root.Dev {
		return fmt.Errorf("backup disk is not mounted")
	}
	if old := int(disk.Uid); old != p.UID && old >= PersonUIDMin && old <= PersonUIDMax {
		if _, _, err := reownHome(dir, old, p.UID); err != nil {
			return err
		}
	}
	if err := os.Lchown(dir, p.UID, p.UID); err != nil {
		return err
	}
	return os.Chmod(dir, 0700)
}

// RenderTimeMachine returns the share in each device's %U include. Check
// the actual login as well, even if the client requested a different name.
// fsLimited: the disk's own file system ends at the limit. A Mac then sees
// what is really free (also when the box has less than the limit) and deletes
// old backups in time. With a maximum size Samba would report the limit less
// the backups, however full the box is, so that is only for a disk with no
// size of its own.
func RenderTimeMachine(p Person, login string, fsLimited bool) string {
	if p.TimeMachineLimit <= 0 {
		return ""
	}
	size := ""
	if !fsLimited {
		size = fmt.Sprintf("   fruit:time machine max size = %d\n", p.TimeMachineLimit)
	}
	return fmt.Sprintf(`[Time Machine]
   path = %s
   valid users = %s
   access based share enum = yes
   read only = no
   create mask = 0600
   directory mask = 0700
   fruit:time machine = yes
%s   durable handles = yes
   kernel oplocks = no
   kernel share modes = no
   posix locking = no
`, backupPath(p.ID), userList([]string{login}), size)
}

// backupDiskLimited tells whether the disk's file system is no bigger than its
// limit (a ZFS refquota shows as its size; 1 % is left for rounding).
func backupDiskLimited(p Person) bool {
	var fs syscall.Statfs_t
	if err := syscall.Statfs(backupPath(p.ID), &fs); err != nil {
		return false
	}
	return sizeWithinLimit(int64(fs.Blocks)*fs.Bsize, p.TimeMachineLimit)
}

func sizeWithinLimit(size, limit int64) bool {
	return size <= limit+limit/100
}

// Samba lowercases %U and substitutes an underscore for the login's tilde.
// Reconcile the whole directory, including logins removed since last start.
func writeBackupShares(paths SambaPaths, c *Config, devices []Device) (bool, error) {
	dir := filepath.Join(paths.Run, "timemachine")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return false, err
	}
	wanted := map[string]bool{}
	changed := false
	for _, d := range activeDevices(c, devices) {
		share := RenderTimeMachine(d.Person, d.Login, d.Person.TimeMachineLimit > 0 && backupDiskLimited(d.Person))
		if share == "" {
			continue
		}
		name := strings.ReplaceAll(strings.ToLower(d.Login), "~", "_") + ".conf"
		if filepath.Base(name) != name {
			return false, fmt.Errorf("invalid device login")
		}
		wanted[name] = true
		file := filepath.Join(dir, name)
		if data, err := os.ReadFile(file); err == nil && bytes.Equal(data, []byte(share)) {
			continue
		}
		if err := writeFileSync(file, []byte(share), 0600); err != nil {
			return false, err
		}
		changed = true
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if !wanted[entry.Name()] && strings.HasSuffix(entry.Name(), ".conf") {
			if err := os.Remove(filepath.Join(dir, entry.Name())); err != nil {
				return false, err
			}
			changed = true
		}
	}
	return changed, nil
}
