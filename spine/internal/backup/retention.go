package backup

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/autoupdate"
)

// The drive keeps the automatic backups of the last 7 days, 4 weeks and 6 months that have one, in the box's time
// zone. restic's own keep rules can't choose them: a scheduled set holds only the apps that were due that night, so
// the newest set of a week may lack the app that is backed up weekly. Spine chooses by what each point holds.
const (
	keepDays   = 7
	keepWeeks  = 4
	keepMonths = 6
)

// datedPoint is a listed recovery point with its snapshot's time.
type datedPoint struct {
	RecoveryPoint
	At time.Time
}

// holdings names everything a point can restore. Every point holds the core.
func (point datedPoint) holdings() []string {
	held := []string{"core"}
	for _, app := range point.Apps {
		held = append(held, "app:"+app)
	}
	for _, group := range point.SharedFolders {
		held = append(held, "shared:"+group)
	}
	for _, person := range point.HomeFolders {
		held = append(held, "home:"+person)
	}
	return held
}

// keptPoints chooses which of the drive's automatic backups stay, by backup ID. In each period it takes the point
// that holds the most (of equals the newest), then the one that holds the most of what is still missing, until
// everything that was backed up in the period is in a point that stays. A point whose contents are not known stays.
func keptPoints(points []datedPoint, zone *time.Location) map[string]bool {
	kept := map[string]bool{}
	known := []datedPoint{}
	for _, point := range points {
		if point.RecordUnread || point.Source == nil {
			kept[point.BackupID] = true
			continue
		}
		known = append(known, point)
	}
	for _, rule := range []struct {
		periods int
		of      func(time.Time) string
	}{
		{keepDays, func(at time.Time) string { return at.Format("2006-01-02") }},
		{keepWeeks, func(at time.Time) string {
			year, week := at.ISOWeek()
			return fmt.Sprintf("%04d-%02d", year, week)
		}},
		{keepMonths, func(at time.Time) string { return at.Format("2006-01") }},
	} {
		periods := map[string][]datedPoint{}
		for _, point := range known {
			period := rule.of(point.At.In(zone))
			periods[period] = append(periods[period], point)
		}
		for range min(rule.periods, len(periods)) {
			newest := ""
			for period := range periods {
				newest = max(newest, period)
			}
			keepWhatCovers(periods[newest], kept)
			delete(periods, newest)
		}
	}
	return kept
}

func keepWhatCovers(points []datedPoint, kept map[string]bool) {
	missing := map[string]bool{}
	for _, point := range points {
		for _, held := range point.holdings() {
			missing[held] = true
		}
	}
	for len(missing) > 0 {
		var best datedPoint
		most := 0
		for _, point := range points {
			covers := 0
			for _, held := range point.holdings() {
				if missing[held] {
					covers++
				}
			}
			newer := point.At.After(best.At) || point.At.Equal(best.At) && point.BackupID > best.BackupID
			if covers > most || covers == most && covers > 0 && newer {
				best, most = point, covers
			}
		}
		kept[best.BackupID] = true
		for _, held := range best.holdings() {
			delete(missing, held)
		}
	}
}

// boxZone is the household's time zone (youeye.yaml; the system clock itself is UTC).
func boxZone() *time.Location {
	settings, _, err := autoupdate.Read(autoupdate.ConfigPath)
	if err != nil {
		return time.UTC
	}
	zone, err := autoupdate.Location(settings.Zone)
	if err != nil {
		return time.UTC
	}
	return zone
}

// removeOldPoints removes the automatic backups the drive no longer keeps, from the repository and from the drive's
// list, and gives their room back. It runs before a scheduled set is written, so that a drive that is full gets room
// for it. Nothing is removed from a repository that does not pass its check. Points made by hand, and the set being
// stored, are never looked at.
func removeOldPoints(ctx context.Context, mountpoint, repository, passphrase, storing string) error {
	if err := forgetOldPoints(ctx, mountpoint, repository, passphrase, storing); err != nil {
		return err
	}
	if !roomIsOwed(mountpoint) {
		return nil
	}
	return giveRoomBack(ctx, mountpoint, repository, passphrase)
}

// roomOwedPath is an empty file on the drive from before the first point goes until the room of all that went is
// given back, and while a set is written: a prune, or a backup, that was cut off or failed is then cleaned up by the
// next scheduled store, whatever is old that night.
func roomOwedPath(mountpoint string) string { return filepath.Join(mountpoint, ".youeye-room-owed") }

func oweRoom(mountpoint string) {
	if err := os.WriteFile(roomOwedPath(mountpoint), nil, 0o600); err == nil {
		_ = syncDirectory(mountpoint)
	}
}

func roomIsOwed(mountpoint string) bool {
	_, err := os.Lstat(roomOwedPath(mountpoint))
	return err == nil
}

// giveRoomBack deletes what no point uses. It can take long on a slow drive, when the list is already right. Nothing
// is packed anew: that needs room, which a full drive does not have, and sets share no data.
func giveRoomBack(ctx context.Context, mountpoint, repository, passphrase string) error {
	if output, err := stepOutput(ctx, resticCommand(ctx, repository, passphrase, "prune", "--max-repack-size", "0"), false); err != nil {
		return fmt.Errorf("%w: %s", err, lastWords(output))
	}
	if err := os.Remove(roomOwedPath(mountpoint)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// lastWords is the end of what restic said, where the reason is: the owner reads it in one line of Settings.
func lastWords(output []byte) string {
	words := strings.Join(strings.Fields(string(output)), " ")
	if runes := []rune(words); len(runes) > 300 {
		words = "…" + string(runes[len(runes)-300:])
	}
	return words
}

// forgetOldPoints takes the old points out of the repository and out of the list, one right after the other: a list
// that offers a point which is gone would fail the person who restores it.
func forgetOldPoints(ctx context.Context, mountpoint, repository, passphrase, storing string) error {
	catalogMu.Lock()
	defer catalogMu.Unlock()
	catalog, state := readCatalogState(mountpoint)
	files, filesOK := snapshotFiles(repository)
	snapshots, err := repositorySnapshots(ctx, repository, passphrase)
	if err != nil {
		return err
	}
	if state != catalogReadable {
		catalog = emptyCatalog()
	}
	if err := alignCatalog(ctx, repository, passphrase, &catalog, snapshots, storing, ""); err != nil {
		return err
	}
	listed := make(map[string]RecoveryPoint, len(catalog.Backups))
	for _, point := range catalog.Backups {
		listed[point.BackupID] = point
	}
	scheduled := []datedPoint{}
	for _, snapshot := range snapshots {
		if snapshot.Reason == "scheduled" && snapshot.BackupID != storing {
			scheduled = append(scheduled, datedPoint{listed[snapshot.BackupID], snapshot.Time})
		}
	}
	kept := keptPoints(scheduled, boxZone())
	old := []string{}
	for _, snapshot := range snapshots {
		if snapshot.Reason == "scheduled" && snapshot.BackupID != storing && !kept[snapshot.BackupID] {
			old = append(append(old, snapshot.ID), snapshot.Older...)
		}
	}
	if len(old) == 0 && !roomIsOwed(mountpoint) {
		return nil
	}
	if output, err := stepOutput(ctx, resticCommand(ctx, repository, passphrase, "check"), false); err != nil {
		return fmt.Errorf("the drive did not pass its check: %w: %s", err, lastWords(output))
	}
	if len(old) == 0 {
		return nil
	}
	oweRoom(mountpoint)
	output, forgetErr := stepOutput(ctx, resticCommand(ctx, repository, passphrase, append([]string{"forget"}, old...)...), false)
	if forgetErr != nil {
		forgetErr = fmt.Errorf("%w: %s", forgetErr, lastWords(output))
	}
	// A removal that failed midway has removed some: the list says what is left either way.
	if err := listWhatIsLeft(mountpoint, repository, catalog, state, snapshots, files, filesOK, storing); err != nil && forgetErr == nil {
		return err
	}
	return forgetErr
}

// listWhatIsLeft writes an aligned list again without the points whose snapshots are gone. files are the snapshot
// files from before the snapshots were listed: only those count as looked at.
func listWhatIsLeft(mountpoint, repository string, catalog recoveryCatalog, state catalogState, snapshots []repositorySnapshot, files []string, filesOK bool, storing string) error {
	left, ok := snapshotFiles(repository)
	if !ok {
		return fmt.Errorf("the drive's recovery points can't be read")
	}
	there := make(map[string]bool, len(left))
	for _, id := range left {
		there[id] = true
	}
	gone := map[string]bool{}
	unlisted := map[string]bool{}
	for _, snapshot := range snapshots {
		gone[snapshot.BackupID] = !there[snapshot.ID]
		if snapshot.BackupID == storing {
			unlisted[snapshot.ID] = true
		}
	}
	points := []RecoveryPoint{}
	for _, point := range catalog.Backups {
		if point.BackupID == storing {
			unlisted = nil
		}
		if !gone[point.BackupID] {
			points = append(points, point)
		}
	}
	catalog.Backups, catalog.RepositorySnapshots = points, nil
	if filesOK {
		catalog.RepositorySnapshots = []string{}
		for _, id := range files {
			if there[id] && !unlisted[id] {
				catalog.RepositorySnapshots = append(catalog.RepositorySnapshots, id)
			}
		}
	}
	if state == catalogDamaged {
		if _, err := keepDamagedCatalog(mountpoint); err != nil {
			return err
		}
	}
	return writeCatalog(mountpoint, catalog)
}
