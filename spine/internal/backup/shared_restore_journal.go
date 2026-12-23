package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
)

// A swap of a live shared folder (or Home) is written down before it changes anything the instances on it see, so a
// Spine that stops halfway (a crash, a restart, power lost) leaves a record that the next Spine puts right: the
// household's files are never left under a one-use name, and the instances get their disk device back. One record
// per folder, under the backup workspace; shared folders and Homes each have their own folder of records.
const sharedRestoreJournalSchema = "youeye.backup.shared-restore.v1"
const homeRestoreJournalSchema = "youeye.backup.home-restore.v1"

type sharedRestoreJournal struct {
	Schema string `json:"schema"`
	Pool   string `json:"pool"`
	// Group names a shared folder's record, Person a Home's; never both.
	Group  string `json:"group,omitempty"`
	Person string `json:"person,omitempty"`
	// Replaced is the name the live folder has while the restored copy takes its name; Temporary the import's.
	Replaced  string         `json:"replaced"`
	Temporary string         `json:"temporary"`
	Devices   []sharedDevice `json:"devices"`
	// Placed says the restored copy read back under the folder's name: from then on the swap is finished, not undone.
	Placed bool `json:"placed"`
}

// folderKind is what a restore swaps in: a shared folder (`ye-shared-<group>`, mounted by apps and Drive) or a
// person's Home (`ye-home-<person>`, mounted only by Drive). Both swap the same way; each kind keeps its own records.
type folderKind struct {
	prefix string
	// what names the kind in messages; users says what is stopped for its restore.
	what, users string
	journalDir  string
	schema      string
	home        bool
}

var sharedFolderKind = &folderKind{prefix: "ye-shared-", what: "shared folder", users: "the apps on the shared folder",
	journalDir: ".shared-restore", schema: sharedRestoreJournalSchema}

var homeFolderKind = &folderKind{prefix: "ye-home-", what: "Home", users: "Drive",
	journalDir: ".home-restore", schema: homeRestoreJournalSchema, home: true}

// sharedRestoreMu keeps a swap and the putting right of an interrupted one apart (of either kind).
var sharedRestoreMu sync.Mutex

func (kind *folderKind) subject(journal sharedRestoreJournal) string {
	if kind.home {
		return journal.Person
	}
	return journal.Group
}

// journal is a new record of this kind for one folder.
func (kind *folderKind) journal(pool, subject string) sharedRestoreJournal {
	if kind.home {
		return sharedRestoreJournal{Pool: pool, Person: subject}
	}
	return sharedRestoreJournal{Pool: pool, Group: subject}
}

func (kind *folderKind) kept(cause error, replaced string, detail error) error {
	if kind.home {
		return &HomeFolderKeptError{Cause: cause, Replaced: replaced, Detail: detail}
	}
	return &SharedFolderKeptError{Cause: cause, Replaced: replaced, Detail: detail}
}

func (kind *folderKind) dir() string {
	return filepath.Join(backupRoot, kind.journalDir)
}

func (kind *folderKind) journalPath(subject string) string {
	return filepath.Join(kind.dir(), subject+".json")
}

func sharedRestoreJournalPath(group string) string {
	return sharedFolderKind.journalPath(group)
}

func writeSharedRestoreJournal(journal sharedRestoreJournal) error {
	return sharedFolderKind.writeJournal(journal)
}

func (kind *folderKind) writeJournal(journal sharedRestoreJournal) error {
	journal.Schema = kind.schema
	encoded, err := json.Marshal(journal)
	if err != nil {
		return err
	}
	directory := kind.dir()
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return fmt.Errorf("record the %s restore: %w", kind.what, err)
	}
	target := kind.journalPath(kind.subject(journal))
	temporary := target + ".tmp"
	file, err := os.OpenFile(temporary, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("record the %s restore: %w", kind.what, err)
	}
	_, writeErr := file.Write(encoded)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		_ = os.Remove(temporary)
		return fmt.Errorf("record the %s restore: %w", kind.what, err)
	}
	if err := os.Rename(temporary, target); err != nil {
		_ = os.Remove(temporary)
		return fmt.Errorf("record the %s restore: %w", kind.what, err)
	}
	if dir, err := os.Open(directory); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}

func (kind *folderKind) readJournal(subject string) (sharedRestoreJournal, error) {
	var journal sharedRestoreJournal
	encoded, err := os.ReadFile(kind.journalPath(subject))
	if err != nil {
		return journal, err
	}
	if len(encoded) > 1024*1024 || json.Unmarshal(encoded, &journal) != nil || journal.Schema != kind.schema ||
		kind.subject(journal) != subject || (kind.home && journal.Group != "") || (!kind.home && journal.Person != "") ||
		!incusNamePattern.MatchString(journal.Pool) ||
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

func (kind *folderKind) removeJournal(subject string) error {
	if err := os.Remove(kind.journalPath(subject)); err != nil && !errors.Is(err, fs.ErrNotExist) {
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
	return sharedFolderKind.recover(ctx, "")
}

// RecoverHomeFolderRestores does the same for the Homes: Drive gets its device on each Home back, and no Home is left
// under a one-use name. A Home's import cut off before its swap was recorded (Spine stopped mid-import) leaves only a
// one-use volume marked as a Home, which the Control Panel counts as a Home held aside: those go too, in every pool.
// Only a Home's restore makes such a volume, and it holds sharedRestoreMu; a server restore's one-use imports (app
// volumes, not marked as a Home) are never touched here.
func RecoverHomeFolderRestores(ctx context.Context) error {
	sharedRestoreMu.Lock()
	defer sharedRestoreMu.Unlock()
	if err := homeFolderKind.recover(ctx, ""); err != nil {
		return err
	}
	var pools []string
	if _, err := incusQuery(ctx, "/1.0/storage-pools", &pools); err != nil {
		return err
	}
	names := make([]string, 0, len(pools))
	for _, pool := range pools {
		if name := path.Base(pool); incusNamePattern.MatchString(name) {
			names = append(names, name)
		}
	}
	removeLeftoverHomeImports(ctx, names)
	return nil
}

// removeLeftoverHomeImports deletes the one-use volumes (ye-restore-<16 hex>) marked as a Home in the pools.
func removeLeftoverHomeImports(ctx context.Context, pools []string) {
	for _, pool := range pools {
		listCtx, cancel := context.WithTimeout(ctx, stepCleanupLimit)
		output, err := stepOutput(listCtx, stepCommand(listCtx, "incus", "storage", "volume", "list", pool, "--format", "json"), true)
		cancel()
		var volumes []struct {
			Name string `json:"name"`
			Type string `json:"type"`
		}
		if err != nil || json.Unmarshal(output, &volumes) != nil {
			continue
		}
		for _, volume := range volumes {
			if volume.Type != "custom" || !temporaryIncusVolumePattern.MatchString(volume.Name) {
				continue
			}
			var found struct {
				Config map[string]string `json:"config"`
			}
			queryCtx, cancel := context.WithTimeout(ctx, stepCleanupLimit)
			absent, err := incusQuery(queryCtx, "/1.0/storage-pools/"+pool+"/volumes/custom/"+volume.Name, &found)
			cancel()
			if err != nil || absent || found.Config["user.youeye.kind"] != "home" {
				continue
			}
			deleteCtx, cancel := context.WithTimeout(ctx, stepCleanupLimit)
			_, _ = runStep(deleteCtx, "incus", "storage", "volume", "delete", pool, volume.Name)
			cancel()
		}
	}
}

// recover puts right this kind's recorded swaps (of one folder, when subject is set). The caller holds
// sharedRestoreMu.
func (kind *folderKind) recover(ctx context.Context, subject string) error {
	entries, err := os.ReadDir(kind.dir())
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read the %s restore records: %w", kind.what, err)
	}
	failed := []string{}
	for _, entry := range entries {
		name, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok || !incusNamePattern.MatchString(name) || (subject != "" && name != subject) {
			continue
		}
		journal, err := kind.readJournal(name)
		if err == nil {
			err = kind.putRight(ctx, journal)
		}
		if err == nil {
			err = kind.removeJournal(name)
		}
		if err != nil {
			failed = append(failed, fmt.Sprintf("%s (%v)", name, err))
		}
	}
	if len(failed) > 0 {
		return fmt.Errorf("an interrupted restore of the %s %s could not be put right yet", kind.what, strings.Join(failed, ", "))
	}
	return nil
}

// putRight finishes or undoes one recorded swap, from what Incus has now: each step looks first, so it can run again
// after it stopped anywhere.
func (kind *folderKind) putRight(ctx context.Context, journal sharedRestoreJournal) error {
	volumeName := kind.prefix + kind.subject(journal)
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
		// Finished: the instances mount the restored folder, and only then does the old one go.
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
		if current, has := instance.Devices[device.Name]; !gone && has && mountsVolume(current, journal.Pool, volumeName) {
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
			if mountsVolume(current, journal.Pool, volumeName) {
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
