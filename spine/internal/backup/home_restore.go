package backup

import (
	"context"
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
)

// personPattern is a YouEye ID person's id as a Home names it (`ye-home-<person>`).
var personPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,54}$`)

// HomeFolderRestoreRequest puts a person's Home from a backup in place of their live Home. The Control Panel has
// decrypted the copy into StagingDir (the Home's own archive) and stopped Drive, the only instance that mounts it.
type HomeFolderRestoreRequest struct {
	StagingDir string `json:"staging_dir"`
	Pool       string `json:"pool"`
	Person     string `json:"person"`
	// DriveUID is the owner uid the restored Home gets: the Control Panel picks the person's uid on this box (the
	// backup's when no other Home has it), and Drive gives the copy's files to it when it differs from the backup's.
	// Required: a Home without one is never mounted.
	DriveUID string `json:"drive_uid"`
}

type HomeFolderRestoreResult = VolumeRestoreResult

// RestoreHomeFolder swaps a Home's copy in for the live Home as RestoreSharedFolder does for a shared folder. The
// restored Home keeps the backup's own settings (its person, username and limit); its owner uid is the request's,
// and whether it is deleted with its person comes from the live Home (unset when there was none), as the admin chose
// it since. A copy
// that is not this person's Home is refused, and nothing changes.
func RestoreHomeFolder(ctx context.Context, request HomeFolderRestoreRequest) (*HomeFolderRestoreResult, error) {
	ctx, cancel := stepContext(ctx)
	defer cancel()
	stagingDir := filepath.Clean(request.StagingDir)
	if !pathWithin(backupStagingRoot, stagingDir) {
		return nil, fmt.Errorf("staging directory is outside the protected backup workspace")
	}
	volumeName := "ye-home-" + request.Person
	if !incusNamePattern.MatchString(request.Pool) || !personPattern.MatchString(request.Person) {
		return nil, fmt.Errorf("invalid Home")
	}
	if uid, err := strconv.Atoi(request.DriveUID); err != nil || uid < 20000 || uid > 59999 || strconv.Itoa(uid) != request.DriveUID {
		return nil, fmt.Errorf("invalid Home owner")
	}
	archive, err := volumeArchive(stagingDir, volumeName, "Home")
	if err != nil {
		return nil, err
	}
	isHome := func(config map[string]string) bool {
		return config["user.youeye.kind"] == "home" && config["user.youeye.person"] == request.Person
	}
	deleteWithPerson := ""
	return homeFolderKind.swap(ctx, folderSwap{
		pool: request.Pool, subject: request.Person, archive: archive,
		checkLive: func(live map[string]string) error {
			if live["user.youeye.kind"] != "home" || live["user.youeye.person"] != request.Person {
				return fmt.Errorf("%s is not a YouEye Home", volumeName)
			}
			return nil
		},
		checkImport: func(imported map[string]string) error {
			if !isHome(imported) {
				return fmt.Errorf("the backup's copy is not this person's Home")
			}
			return nil
		},
		identity: func(live map[string]string) []folderSetting {
			if live != nil && live["user.youeye.delete_with_person"] == "true" {
				deleteWithPerson = "true"
			}
			return []folderSetting{{"user.youeye.delete_with_person", deleteWithPerson}, {"user.youeye.drive_uid", request.DriveUID}}
		},
		readsBack: func(restored map[string]string) bool {
			return isHome(restored) && restored["user.youeye.delete_with_person"] == deleteWithPerson &&
				restored["user.youeye.drive_uid"] == request.DriveUID
		},
	})
}

// HomeFolderKeptError says a failed restore could not put the live Home back yet: its files are whole under
// Replaced, and the next restore of the Home or the next start of Spine puts them back.
type HomeFolderKeptError struct {
	Cause    error
	Replaced string
	Detail   error
}

func (e *HomeFolderKeptError) Error() string {
	return fmt.Sprintf("%v; the live Home could not be put back yet (%v): its files are kept whole as %s and put back at the next restore of the Home or the next start of the system service",
		e.Cause, e.Detail, e.Replaced)
}

func (e *HomeFolderKeptError) Unwrap() error { return e.Cause }
