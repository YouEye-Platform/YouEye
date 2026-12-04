package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// A swap of a live shared folder is written down before it changes anything the folder's apps see, so a Spine that
// stops halfway (a crash, a restart, power lost) leaves a record that the next Spine puts right: the household's
// files are never left under a one-use name, and the apps get their disk device back. One record per folder, under
// the backup workspace.
const sharedRestoreJournalSchema = "youeye.backup.shared-restore.v1"

type sharedRestoreJournal struct {
	Schema string `json:"schema"`
	Pool   string `json:"pool"`
	Group  string `json:"group"`
	// Replaced is the name the live folder has while the restored copy takes its name; Temporary the import's.
	Replaced  string         `json:"replaced"`
	Temporary string         `json:"temporary"`
	Devices   []sharedDevice `json:"devices"`
	// Placed says the restored copy read back under the folder's name: from then on the swap is finished, not undone.
	Placed bool `json:"placed"`
}

// sharedRestoreMu keeps a swap and the putting right of an interrupted one apart.
var sharedRestoreMu sync.Mutex

func sharedRestoreJournalDir() string {
	return filepath.Join(backupRoot, ".shared-restore")
}

func sharedRestoreJournalPath(group string) string {
	return filepath.Join(sharedRestoreJournalDir(), group+".json")
}

func writeSharedRestoreJournal(journal sharedRestoreJournal) error {
	journal.Schema = sharedRestoreJournalSchema
	encoded, err := json.Marshal(journal)
	if err != nil {
		return err
	}
	directory := sharedRestoreJournalDir()
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return fmt.Errorf("record the shared folder restore: %w", err)
	}
	target := sharedRestoreJournalPath(journal.Group)
	temporary := target + ".tmp"
	file, err := os.OpenFile(temporary, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("record the shared folder restore: %w", err)
	}
	_, writeErr := file.Write(encoded)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		_ = os.Remove(temporary)
		return fmt.Errorf("record the shared folder restore: %w", err)
	}
	if err := os.Rename(temporary, target); err != nil {
		_ = os.Remove(temporary)
		return fmt.Errorf("record the shared folder restore: %w", err)
	}
	if dir, err := os.Open(directory); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}

func readSharedRestoreJournal(group string) (sharedRestoreJournal, error) {
	var journal sharedRestoreJournal
	encoded, err := os.ReadFile(sharedRestoreJournalPath(group))
	if err != nil {
		return journal, err
	}
	if len(encoded) > 1024*1024 || json.Unmarshal(encoded, &journal) != nil || journal.Schema != sharedRestoreJournalSchema ||
		journal.Group != group || !incusNamePattern.MatchString(journal.Pool) ||
		!strings.HasPrefix(journal.Replaced, replacedSharedFolderPrefix) || !incusNamePattern.MatchString(journal.Replaced) ||
		(journal.Temporary != "" && (!strings.HasPrefix(journal.Temporary, "ye-restore-") || !incusNamePattern.MatchString(journal.Temporary))) {
		return journal, fmt.Errorf("unreadable record")
	}
	for _, device := range journal.Devices {
		if !incusNamePattern.MatchString(device.Instance) || device.Name == "" || strings.ContainsAny(device.Name, "/ ") {
			return journal, fmt.Errorf("unreadable record")
		}
	}
	return journal, nil
}

func removeSharedRestoreJournal(group string) error {
	if err := os.Remove(sharedRestoreJournalPath(group)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// RecoverSharedFolderRestores puts right every shared folder swap a stopped Spine left halfway: one whose restored
// copy had read back is finished (the apps' devices on it, the replaced folder deleted); any other is undone (the
// live folder back under its name, its devices back, the import deleted). A record stays until its swap is right.
func RecoverSharedFolderRestores(ctx context.Context) error {
	sharedRestoreMu.Lock()
	defer sharedRestoreMu.Unlock()
	return recoverSharedRestores(ctx, "")
}

// recoverSharedRestores puts right the recorded swaps (of one folder, when group is set). The caller holds
// sharedRestoreMu.
func recoverSharedRestores(ctx context.Context, group string) error {
	entries, err := os.ReadDir(sharedRestoreJournalDir())
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read the shared folder restore records: %w", err)
	}
	failed := []string{}
	for _, entry := range entries {
		name, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok || !incusNamePattern.MatchString(name) || (group != "" && name != group) {
			continue
		}
		journal, err := readSharedRestoreJournal(name)
		if err == nil {
			err = putSharedRestoreRight(ctx, journal)
		}
		if err == nil {
			err = removeSharedRestoreJournal(name)
		}
		if err != nil {
			failed = append(failed, fmt.Sprintf("%s (%v)", name, err))
		}
	}
	if len(failed) > 0 {
		return fmt.Errorf("an interrupted restore of the shared folder %s could not be put right yet", strings.Join(failed, ", "))
	}
	return nil
}

// putSharedRestoreRight finishes or undoes one recorded swap, from what Incus has now: each step looks first, so it
// can run again after it stopped anywhere.
func putSharedRestoreRight(ctx context.Context, journal sharedRestoreJournal) error {
	volumeName := "ye-shared-" + journal.Group
	look := func(name string) (bool, error) {
		known, absent := incusLooks(ctx, "storage", "volume", "show", journal.Pool, name)
		if !known && !absent {
			if err := stepEnded(ctx); err != nil {
				return false, err
			}
			return false, fmt.Errorf("incus did not say whether %s is there", name)
		}
		return known, nil
	}
	live, err := look(volumeName)
	if err != nil {
		return err
	}
	replaced, err := look(journal.Replaced)
	if err != nil {
		return err
	}
	if journal.Placed && live {
		// Finished: the apps mount the restored folder, and only then does the old one go.
		if err := ensureSharedDevices(ctx, journal, volumeName); err != nil {
			return err
		}
		if replaced {
			return runIncus(ctx, "storage", "volume", "delete", journal.Pool, journal.Replaced)
		}
		return nil
	}
	if replaced {
		if live {
			// The restored copy took the name but never read back: its devices come off, and it goes.
			if err := removeSharedDevices(ctx, journal, volumeName); err != nil {
				return err
			}
			parked, err := temporaryIncusVolumeName()
			if err != nil {
				return err
			}
			if err := runIncus(ctx, "storage", "volume", "rename", journal.Pool, volumeName, parked); err != nil {
				return err
			}
		}
		if err := removeStaleCustomVolumeMountpoint(incusStoragePoolsRoot, journal.Pool, volumeName); err != nil {
			return err
		}
		if err := runIncus(ctx, "storage", "volume", "rename", journal.Pool, journal.Replaced, volumeName); err != nil {
			return err
		}
	} else if !live {
		return fmt.Errorf("neither %s nor %s is on %s", volumeName, journal.Replaced, journal.Pool)
	}
	if err := ensureSharedDevices(ctx, journal, volumeName); err != nil {
		return err
	}
	// The import, under its one-use name or parked above: no run keeps one.
	removeLeftoverRestoreVolumes(ctx, []string{journal.Pool})
	return nil
}

// removeSharedDevices takes off the recorded devices that mount the folder now.
func removeSharedDevices(ctx context.Context, journal sharedRestoreJournal, volumeName string) error {
	for _, device := range journal.Devices {
		var instance incusInstanceState
		gone, err := incusQuery(ctx, "/1.0/instances/"+device.Instance, &instance)
		if err != nil {
			return err
		}
		if current, has := instance.Devices[device.Name]; !gone && has && current["source"] == volumeName && current["pool"] == journal.Pool {
			if err := runIncus(ctx, "config", "device", "remove", device.Instance, device.Name); err != nil {
				return err
			}
		}
	}
	return nil
}

// ensureSharedDevices gives each recorded instance its device on the folder back, with the settings it had. An
// instance removed meanwhile is skipped; a device of the same name that mounts something else is refused.
func ensureSharedDevices(ctx context.Context, journal sharedRestoreJournal, volumeName string) error {
	for _, device := range journal.Devices {
		var instance incusInstanceState
		gone, err := incusQuery(ctx, "/1.0/instances/"+device.Instance, &instance)
		if err != nil {
			return err
		}
		if gone {
			continue
		}
		if current, has := instance.Devices[device.Name]; has {
			if current["source"] == volumeName && current["pool"] == journal.Pool {
				continue
			}
			return fmt.Errorf("%s has another device named %s", device.Instance, device.Name)
		}
		if err := runIncus(ctx, append([]string{"config", "device", "add", device.Instance, device.Name, "disk"}, deviceArgs(device.Config)...)...); err != nil {
			return err
		}
	}
	return nil
}
