package backup

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/youeye-platform/YouEye/spine/internal/driveversions"
)

// SharedFolderRestoreRequest puts a shared folder's copy from a backup in place of the live folder. The Control
// Panel has decrypted the copy into StagingDir (a shared folder's own archive, or an older app archive that held
// it) and stopped every app that mounts the folder.
type SharedFolderRestoreRequest struct {
	StagingDir string `json:"staging_dir"`
	Pool       string `json:"pool"`
	Group      string `json:"group"`
	// ShareID and DataOwnerID are the box's current identity of the share; the restored folder gets them, never
	// the backup's. Empty: the folder gets none (the next install of an app on it binds them).
	ShareID     string `json:"share_id,omitempty"`
	DataOwnerID string `json:"data_owner_id,omitempty"`
}

// VolumeRestoreResult is what a restore of a shared folder or a Home did.
type VolumeRestoreResult struct {
	Status string `json:"status"`
	Volume string `json:"volume"`
	// Replaced says a live volume was there and is now the backup's copy.
	Replaced bool `json:"replaced"`
	// Instances are the stopped instances whose disk device was taken off for the swap and put back.
	Instances []string `json:"instances"`
	// Leftover is the replaced live volume when it could not be deleted after the swap (it holds the old files).
	Leftover string `json:"leftover,omitempty"`
}

type SharedFolderRestoreResult = VolumeRestoreResult

// replacedSharedFolderPrefix names a live shared folder (or Home) while its restored copy takes its name. Unlike the
// one-use import name, no run deletes a volume of this name on sight: it holds the household's files until the
// restored copy is in place.
const replacedSharedFolderPrefix = "ye-replaced-"

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type sharedDevice struct {
	Instance string            `json:"instance"`
	Name     string            `json:"name"`
	Config   map[string]string `json:"config"`
}

type incusVolumeState struct {
	Config map[string]string `json:"config"`
	UsedBy []string          `json:"used_by"`
}

type incusInstanceState struct {
	Status  string                       `json:"status"`
	Devices map[string]map[string]string `json:"devices"`
}

func incusQuery(ctx context.Context, path string, into any) (absent bool, err error) {
	output, err := stepOutput(ctx, stepCommand(ctx, "incus", "query", path), false)
	if err != nil {
		if stepEnded(ctx) == nil && strings.Contains(strings.ToLower(string(output)), "not found") {
			return true, nil
		}
		if ended := stepEnded(ctx); ended != nil {
			return false, ended
		}
		return false, fmt.Errorf("incus query %s: %s", path, strings.TrimSpace(string(output)))
	}
	if json.Unmarshal(output, into) != nil {
		return false, fmt.Errorf("incus query %s answered something unreadable", path)
	}
	return false, nil
}

func randomSuffix() (string, error) {
	random := make([]byte, 8)
	if _, err := rand.Read(random); err != nil {
		return "", fmt.Errorf("generate a one-use name: %w", err)
	}
	return fmt.Sprintf("%x", random), nil
}

// sharedFolderArchive finds the folder's volume in the staging's recovery document, whatever pool it was in.
func sharedFolderArchive(stagingDir, volumeName string) (string, error) {
	return volumeArchive(stagingDir, volumeName, "shared folder")
}

// volumeArchive finds a volume's copy in the staging's recovery document, whatever pool it was in.
func volumeArchive(stagingDir, volumeName, what string) (string, error) {
	encoded, err := os.ReadFile(filepath.Join(stagingDir, "incus", "recovery.json"))
	if err != nil || len(encoded) > 1024*1024 {
		return "", fmt.Errorf("the backup holds no copy of this %s", what)
	}
	var document incusRecoveryDocument
	if json.Unmarshal(encoded, &document) != nil || document.Schema != "youeye.backup.incus.v1" {
		return "", fmt.Errorf("invalid Incus recovery document")
	}
	for _, volume := range document.Volumes {
		if volume.Name == volumeName {
			return recoveryFile(stagingDir, volume.File)
		}
	}
	return "", fmt.Errorf("the backup holds no copy of this %s", what)
}

// RestoreSharedFolder imports the folder's copy under a one-use name, gives it the box's share identity, and swaps
// it in for the live folder: the stopped instances that mount it lose their disk device for the swap and get it
// back after, and the live folder is deleted only once the restored one reads back under its name. Until then any
// failure puts everything back as it was: the live folder under its name, the devices on the instances, and no
// imported copy. Its incus commands end with ctx or at StepCeiling; the undoing shares stepCleanupTotal.
func RestoreSharedFolder(ctx context.Context, request SharedFolderRestoreRequest) (*SharedFolderRestoreResult, error) {
	ctx, cancel := stepContext(ctx)
	defer cancel()
	stagingDir := filepath.Clean(request.StagingDir)
	if !pathWithin(backupStagingRoot, stagingDir) {
		return nil, fmt.Errorf("staging directory is outside the protected backup workspace")
	}
	volumeName := "ye-shared-" + request.Group
	if !incusNamePattern.MatchString(request.Pool) || !incusNamePattern.MatchString(request.Group) || len(volumeName) > 63 {
		return nil, fmt.Errorf("invalid shared folder")
	}
	for _, value := range []string{request.ShareID, request.DataOwnerID} {
		if value != "" && !uuidPattern.MatchString(value) {
			return nil, fmt.Errorf("invalid share identity")
		}
	}
	archive, err := sharedFolderArchive(stagingDir, volumeName)
	if err != nil {
		return nil, err
	}
	return sharedFolderKind.swap(ctx, folderSwap{
		pool: request.Pool, subject: request.Group, archive: archive,
		checkLive: func(live map[string]string) error {
			if live["user.youeye.kind"] != "shared" || live["user.youeye.storage_group"] != request.Group {
				return fmt.Errorf("%s is not a YouEye shared folder", volumeName)
			}
			return nil
		},
		// The box's identity of the share, never the backup's. The household access marker goes: the copy may lack
		// the ACLs it stands for, so the Control Panel gives the restored folder household access again. Household
		// access the owner took off stays off ("removed"): the Control Panel takes it off the restored copy too.
		identity: func(live map[string]string) []folderSetting {
			access := ""
			if live != nil && live["user.youeye.household_access"] == "removed" {
				access = "removed"
			}
			return []folderSetting{
				{"user.youeye.kind", "shared"},
				{"user.youeye.storage_group", request.Group},
				{"user.youeye.share_id", request.ShareID},
				{"user.youeye.data_owner_id", request.DataOwnerID},
				{"user.youeye.household_access", access},
			}
		},
		readsBack: func(restored map[string]string) bool {
			return restored["user.youeye.kind"] == "shared" && restored["user.youeye.storage_group"] == request.Group &&
				restored["user.youeye.share_id"] == request.ShareID && restored["user.youeye.data_owner_id"] == request.DataOwnerID
		},
	})
}

// folderSetting is one config key the restored copy gets before the swap; an empty value unsets the key.
type folderSetting struct{ key, value string }

// folderSwap is one restore's plan: which copy takes which live volume's place, and what the copy must be.
type folderSwap struct {
	pool, subject, archive string
	// checkLive refuses a live volume that is not this kind's own.
	checkLive func(live map[string]string) error
	// checkImport refuses an imported copy that is not the one asked for (nil: no check).
	checkImport func(imported map[string]string) error
	// identity is what the copy gets from the box before the swap, in order; live is nil when there is no live volume.
	identity func(live map[string]string) []folderSetting
	// readsBack says the restored volume, under the live name, is the one this restore made.
	readsBack func(restored map[string]string) bool
}

// swap puts the copy in place of the live volume (see RestoreSharedFolder). The caller has checked the request and
// found the copy; ctx is the step's.
func (kind *folderKind) swap(ctx context.Context, plan folderSwap) (result *VolumeRestoreResult, returnErr error) {
	volumeName := kind.prefix + plan.subject
	if !incusKnows(ctx, "storage", "show", plan.pool) {
		if err := stepEnded(ctx); err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("storage pool %s is unavailable", plan.pool)
	}

	// Drive's older versions of the volume are mounted for Drive: a mounted snapshot keeps the volume from being
	// renamed and deleted (by the swap, or by putting right one a stopped Spine left halfway), so they are let go before
	// anything changes, and none is mounted again until the swap is over. They go with the replaced volume; the
	// restored one starts its versions again.
	done, err := releaseDriveVersions(ctx, plan.pool, volumeName)
	if err != nil {
		return nil, err
	}
	defer done()

	// A swap of this volume that a stopped Spine left halfway is put right first.
	sharedRestoreMu.Lock()
	defer sharedRestoreMu.Unlock()
	if err := kind.recover(ctx, plan.subject); err != nil {
		return nil, err
	}

	// Before anything changes: the live volume, and the instances that mount it, all stopped.
	var live incusVolumeState
	absent, err := incusQuery(ctx, "/1.0/storage-pools/"+plan.pool+"/volumes/custom/"+volumeName, &live)
	if err != nil {
		return nil, err
	}
	devices := []sharedDevice{}
	instances := []string{}
	if !absent {
		if err := plan.checkLive(live.Config); err != nil {
			return nil, err
		}
		for _, user := range live.UsedBy {
			path := strings.SplitN(user, "?", 2)[0]
			name, ok := strings.CutPrefix(path, "/1.0/instances/")
			if !ok || !incusNamePattern.MatchString(name) {
				if ok && strings.Contains(name, "/snapshots/") {
					continue // a snapshot keeps naming the volume; after the swap that is the restored one
				}
				return nil, fmt.Errorf("%s is used by %s, which a restore cannot stop", volumeName, user)
			}
			if containsString(instances, name) {
				continue
			}
			var instance incusInstanceState
			if gone, err := incusQuery(ctx, "/1.0/instances/"+name, &instance); err != nil || gone {
				if err == nil {
					err = fmt.Errorf("instance %s that mounts %s was not found", name, volumeName)
				}
				return nil, err
			}
			if instance.Status != "Stopped" {
				return nil, fmt.Errorf("%s still runs (%s); stop %s first", name, strings.ToLower(instance.Status), kind.users)
			}
			found := false
			for device, config := range instance.Devices {
				if config["type"] == "disk" && mountsVolume(config, plan.pool, volumeName) {
					devices = append(devices, sharedDevice{Instance: name, Name: device, Config: config})
					found = true
				}
			}
			if !found {
				return nil, fmt.Errorf("%s mounts %s through a profile; a restore cannot take it off", name, volumeName)
			}
			instances = append(instances, name)
		}
		sort.Strings(instances)
		sort.Slice(devices, func(i, j int) bool {
			return devices[i].Instance+"/"+devices[i].Name < devices[j].Instance+"/"+devices[j].Name
		})
	}

	removeLeftoverRestoreVolumes(ctx, []string{plan.pool})
	temporaryName, err := temporaryIncusVolumeName()
	if err != nil {
		return nil, err
	}
	suffix, err := randomSuffix()
	if err != nil {
		return nil, err
	}
	journal := kind.journal(plan.pool, plan.subject)
	journal.Replaced, journal.Temporary, journal.Devices = replacedSharedFolderPrefix+suffix, temporaryName, devices

	// What has changed so far, undone on a failure. Once the record is written, the undoing is the same as a later
	// Spine's (putRight); when it can't finish, the record stays and the next restore of this volume, or the next
	// start of Spine, finishes it.
	imported, journaled, renamed := false, false, false
	defer func() {
		if returnErr == nil {
			return
		}
		cleanupCtx, cancel := context.WithTimeout(context.Background(), stepCleanupTotal)
		defer cancel()
		if journaled {
			if err := kind.putRight(cleanupCtx, journal); err != nil {
				returnErr = kind.kept(returnErr, journal.Replaced, err)
				return
			}
			if err := kind.removeJournal(plan.subject); err != nil {
				returnErr = fmt.Errorf("%w; the %s was put back, but its restore record stays: %v", returnErr, kind.what, err)
			}
			return
		}
		// No live volume was there (or nothing it has was touched yet): only the import goes, under whichever name.
		cleanup := &stepCleanup{}
		defer cleanup.done()
		if imported && !cleanup.succeeds("incus", "storage", "volume", "delete", plan.pool, temporaryName) &&
			absent && renamed && !cleanup.succeeds("incus", "storage", "volume", "show", plan.pool, temporaryName) {
			cleanup.run("incus", "storage", "volume", "delete", plan.pool, volumeName)
		}
	}()

	imported = true // a stopped import may still end in incusd: the one-use name is deleted either way
	if err := runIncus(ctx, "storage", "volume", "import", plan.pool, plan.archive, temporaryName); err != nil {
		return nil, err
	}
	if plan.checkImport != nil {
		var copied incusVolumeState
		if gone, err := incusQuery(ctx, "/1.0/storage-pools/"+plan.pool+"/volumes/custom/"+temporaryName, &copied); err != nil || gone {
			if err == nil {
				err = fmt.Errorf("the imported %s did not read back", kind.what)
			}
			return nil, err
		}
		if err := plan.checkImport(copied.Config); err != nil {
			return nil, err
		}
	}
	var liveConfig map[string]string
	if !absent {
		liveConfig = live.Config
		if liveConfig == nil {
			liveConfig = map[string]string{}
		}
	}
	for _, setting := range plan.identity(liveConfig) {
		args := []string{"storage", "volume", "set", plan.pool, temporaryName, setting.key + "=" + setting.value}
		if setting.value == "" {
			args = []string{"storage", "volume", "unset", plan.pool, temporaryName, setting.key}
		}
		if err := runIncus(ctx, args...); err != nil {
			return nil, err
		}
	}

	if !absent {
		if err := kind.writeJournal(journal); err != nil {
			return nil, err
		}
		journaled = true
	}
	for _, device := range devices {
		if err := runIncus(ctx, "config", "device", "remove", device.Instance, device.Name); err != nil {
			return nil, err
		}
	}
	if !absent {
		// A stopped rename may have ended in incusd: the undoing looks at what is there.
		if err := runIncus(ctx, "storage", "volume", "rename", plan.pool, volumeName, journal.Replaced); err != nil {
			return nil, err
		}
	}
	if err := removeStaleCustomVolumeMountpoint(incusStoragePoolsRoot, plan.pool, volumeName); err != nil {
		return nil, err
	}
	renamed = true
	if err := runIncus(ctx, "storage", "volume", "rename", plan.pool, temporaryName, volumeName); err != nil {
		return nil, err
	}
	var restored incusVolumeState
	if gone, err := incusQuery(ctx, "/1.0/storage-pools/"+plan.pool+"/volumes/custom/"+volumeName, &restored); err != nil || gone ||
		!plan.readsBack(restored.Config) {
		if err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("the restored %s did not read back", kind.what)
	}
	for _, device := range devices {
		if err := runIncus(ctx, append([]string{"config", "device", "add", device.Instance, device.Name, "disk"}, deviceArgs(device.Config)...)...); err != nil {
			return nil, err
		}
		var instance incusInstanceState
		if gone, err := incusQuery(ctx, "/1.0/instances/"+device.Instance, &instance); err != nil || gone ||
			instance.Devices[device.Name]["source"] != device.Config["source"] || instance.Devices[device.Name]["pool"] != plan.pool {
			if err != nil {
				return nil, err
			}
			return nil, fmt.Errorf("the %s's device on %s did not read back", kind.what, device.Instance)
		}
	}

	result = &VolumeRestoreResult{Status: "restored", Volume: volumeName, Replaced: !absent, Instances: instances}
	if absent {
		return result, nil
	}
	// The restored volume is in place and mounted again: from here the swap is finished, never undone, and only now
	// does the old one go. When that fails, the record stays and a later run deletes it.
	journal.Placed = true
	if err := kind.writeJournal(journal); err != nil {
		journal.Placed = false // the record on disk still says undo
		return nil, err
	}
	if _, err := runStep(ctx, "incus", "storage", "volume", "delete", plan.pool, journal.Replaced); err != nil {
		result.Leftover = journal.Replaced
		return result, nil
	}
	if err := kind.removeJournal(plan.subject); err != nil {
		result.Leftover = journal.Replaced
	}
	return result, nil
}

// releaseDriveVersions lets go of Drive's version mounts of a volume (tests replace it).
var releaseDriveVersions = driveversions.ReleaseVolume

// SharedFolderKeptError says a failed restore could not put the live folder back yet: its files are whole under
// Replaced, and the next restore of the folder or the next start of Spine puts them back.
type SharedFolderKeptError struct {
	Cause    error
	Replaced string
	Detail   error
}

func (e *SharedFolderKeptError) Error() string {
	return fmt.Sprintf("%v; the live shared folder could not be put back yet (%v): its files are kept whole as %s and put back at the next restore of the folder or the next start of the system service",
		e.Cause, e.Detail, e.Replaced)
}

func (e *SharedFolderKeptError) Unwrap() error { return e.Cause }

// mountsVolume says whether a disk device mounts the volume, whole (`ye-shared-media`) or one folder in it
// (`ye-shared-media/media/movies`: a household folder).
func mountsVolume(config map[string]string, pool, volumeName string) bool {
	source, _, _ := strings.Cut(config["source"], "/")
	return config["pool"] == pool && source == volumeName
}

// deviceArgs gives a disk device's settings as `key=value` arguments, in a fixed order, without its type.
func deviceArgs(config map[string]string) []string {
	keys := make([]string, 0, len(config))
	for key := range config {
		if key != "type" {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	args := make([]string, 0, len(keys))
	for _, key := range keys {
		args = append(args, key+"="+config[key])
	}
	return args
}
