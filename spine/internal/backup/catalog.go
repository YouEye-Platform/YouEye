package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// The drive's list of recovery points (YOUEYE-RECOVERY.json) is what the Control Panel shows and what a new box's
// setup restore offers. The repository beside it holds the points themselves, each snapshot with the set's own record
// (backup-set.json). The list is written so that a power cut or a pulled drive leaves the old list or the new one,
// never an empty file; and when it is lost anyway (an older Spine, a damaged drive), it is read back from the
// repository with the recovery key instead of starting over with only the newest point.

const recoveryCatalogSchema = "youeye.recovery.catalog.v1"

// ErrWrongRecoveryKey: the recovery key does not open the drive's repository (restic's exit code 12).
var ErrWrongRecoveryKey = errors.New("the recovery key does not open the backups on this drive")

// maxSetRecordBytes bounds one set record read from the repository (a real one is a few kilobytes).
const maxSetRecordBytes = 1 << 20

// catalogMu keeps one catalog change (read, rebuild, write) whole against another in this Spine.
var catalogMu sync.Mutex

var (
	// syncFile, syncDirectory and syncFilesystem make a write durable; a test records or fails them.
	syncFile      = func(file *os.File) error { return file.Sync() }
	syncDirectory = func(path string) error {
		directory, err := os.Open(path)
		if err != nil {
			return err
		}
		syncErr := directory.Sync()
		return errors.Join(syncErr, directory.Close())
	}
	syncFilesystem = func(path string) error {
		fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		if err != nil {
			return err
		}
		syncErr := unix.Syncfs(fd)
		return errors.Join(syncErr, unix.Close(fd))
	}
)

type catalogState int

const (
	catalogReadable catalogState = iota
	// catalogAbsent: no list on the drive (a new drive, or one whose list was lost before it was first written).
	catalogAbsent
	// catalogDamaged: a list that can't be read as one (empty or cut off by a power cut, or not ours).
	catalogDamaged
)

func catalogPath(mountpoint string) string {
	return filepath.Join(mountpoint, "YOUEYE-RECOVERY.json")
}

func repositoryPath(mountpoint string) string {
	return filepath.Join(mountpoint, ".youeye", "repository")
}

func repositoryExists(repository string) bool {
	_, err := os.Stat(filepath.Join(repository, "config"))
	return err == nil
}

// snapshotFiles lists the IDs of the repository's snapshots by their files, without the recovery key, sorted.
// ok is false when the repository's snapshot folder can't be read (a failing drive).
func snapshotFiles(repository string) (ids []string, ok bool) {
	entries, err := os.ReadDir(filepath.Join(repository, "snapshots"))
	if err != nil {
		return nil, errors.Is(err, fs.ErrNotExist)
	}
	ids = []string{}
	for _, entry := range entries {
		if entry.Type().IsRegular() && resticSnapshotID(entry.Name()) {
			ids = append(ids, entry.Name())
		}
	}
	sort.Strings(ids)
	return ids, true
}

// storesRunning counts the stores running on each drive (by mountpoint): between a store's snapshot and its list
// the repository holds one more snapshot than the list, which is not a list to read back.
var (
	storesRunningMu sync.Mutex
	storesRunning   = map[string]int{}
)

func markStoreRunning(mountpoint string) func() {
	storesRunningMu.Lock()
	storesRunning[mountpoint]++
	storesRunningMu.Unlock()
	return func() {
		storesRunningMu.Lock()
		if storesRunning[mountpoint]--; storesRunning[mountpoint] <= 0 {
			delete(storesRunning, mountpoint)
		}
		storesRunningMu.Unlock()
	}
}

func storeRunning(mountpoint string) bool {
	storesRunningMu.Lock()
	defer storesRunningMu.Unlock()
	return storesRunning[mountpoint] > 0
}

func emptyCatalog() recoveryCatalog {
	return recoveryCatalog{Schema: recoveryCatalogSchema, Backups: []RecoveryPoint{}}
}

// readCatalogState reads the drive's list and says whether it could. A list it can't read is returned empty, and
// never written back as it is: a backup or a rebuild reads the points back from the repository first.
func readCatalogState(mountpoint string) (recoveryCatalog, catalogState) {
	raw, err := os.ReadFile(catalogPath(mountpoint))
	if errors.Is(err, fs.ErrNotExist) {
		return emptyCatalog(), catalogAbsent
	}
	var parsed recoveryCatalog
	if err != nil || json.Unmarshal(raw, &parsed) != nil || parsed.Schema != recoveryCatalogSchema {
		return emptyCatalog(), catalogDamaged
	}
	if parsed.Backups == nil {
		parsed.Backups = []RecoveryPoint{}
	}
	return parsed, catalogReadable
}

func readCatalog(mountpoint string) recoveryCatalog {
	catalog, _ := readCatalogState(mountpoint)
	return catalog
}

func catalogBackupIDs(mountpoint string) []string {
	catalog := readCatalog(mountpoint)
	ids := make([]string, 0, len(catalog.Backups))
	for _, point := range catalog.Backups {
		ids = append(ids, point.BackupID)
	}
	return ids
}

// RecoveryPoints returns the drive's list and whether it is whole. A list that is lost or can't be read while the
// repository holds snapshots, or one that lacks some of them (shortened by an older Spine, or a set whose own store
// stopped after its snapshot), is not: its points are read back from the repository with the recovery key
// (RebuildRecoveryCatalog), and until then the screens say so instead of looking empty or short. A drive with no
// snapshots has no points to read back, whatever its list.
func RecoveryPoints(mediaID string) ([]RecoveryPoint, bool, error) {
	media, err := MountMedia(mediaID)
	if err != nil {
		return nil, false, err
	}
	catalog, state := readCatalogState(media.Mountpoint)
	repository := repositoryPath(media.Mountpoint)
	if !repositoryExists(repository) {
		return catalog.Backups, true, nil
	}
	files, ok := snapshotFiles(repository)
	return catalog.Backups, catalogWhole(catalog, state, files, ok, storeRunning(media.Mountpoint)), nil
}

// catalogWhole: the list holds every point the repository has. files are the repository's snapshot files (ok false
// when they can't be read: only a readable list is then whole); a store running on the drive lists its own new
// snapshot when it ends.
func catalogWhole(catalog recoveryCatalog, state catalogState, files []string, ok, storing bool) bool {
	if !ok {
		return state == catalogReadable
	}
	if len(files) == 0 {
		return true
	}
	if state != catalogReadable {
		return false
	}
	if storing {
		return true
	}
	if catalog.RepositorySnapshots == nil {
		// A list from an older Spine: it holds a point per snapshot unless it was shortened.
		return len(files) <= len(catalog.Backups)
	}
	seen := make(map[string]bool, len(catalog.RepositorySnapshots))
	for _, id := range catalog.RepositorySnapshots {
		seen[id] = true
	}
	for _, id := range files {
		if !seen[id] {
			return false
		}
	}
	return true
}

// writeCatalog replaces the drive's list durably: the new list is written to a temporary file and synced, renamed
// over the old one, and the drive's top folder synced, so a power cut leaves the old list or the new one.
func writeCatalog(mountpoint string, catalog recoveryCatalog) error {
	catalog.Schema = recoveryCatalogSchema
	catalog.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	sort.SliceStable(catalog.Backups, func(i, j int) bool { return catalog.Backups[i].CreatedAt > catalog.Backups[j].CreatedAt })
	raw, err := json.MarshalIndent(catalog, "", "  ")
	if err != nil {
		return err
	}
	temporary := catalogPath(mountpoint) + fmt.Sprintf(".%d.tmp", os.Getpid())
	file, err := os.OpenFile(temporary, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("write the drive's list of recovery points: %w", err)
	}
	_, writeErr := file.Write(append(raw, '\n'))
	syncErr := syncFile(file)
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		_ = os.Remove(temporary)
		return fmt.Errorf("write the drive's list of recovery points: %w", err)
	}
	if err := os.Rename(temporary, catalogPath(mountpoint)); err != nil {
		_ = os.Remove(temporary)
		return fmt.Errorf("write the drive's list of recovery points: %w", err)
	}
	if err := syncDirectory(mountpoint); err != nil {
		return fmt.Errorf("write the drive's list of recovery points: %w", err)
	}
	return nil
}

// flushMedia writes everything of the drive's filesystem out (syncfs), so what the person is told is on the drive is.
func flushMedia(mountpoint string) error {
	if err := syncFilesystem(mountpoint); err != nil {
		return fmt.Errorf("flush the backup drive: %w", err)
	}
	return nil
}

// keepDamagedCatalog moves a list that can't be read aside (YOUEYE-RECOVERY.json.damaged-<time>), for a person to
// look at; nothing reads it again.
func keepDamagedCatalog(mountpoint string) (string, error) {
	base := catalogPath(mountpoint) + ".damaged-" + time.Now().UTC().Format("20060102T150405Z")
	target := base
	for n := 2; ; n++ {
		if _, err := os.Lstat(target); errors.Is(err, fs.ErrNotExist) {
			break
		}
		target = fmt.Sprintf("%s-%d", base, n)
	}
	if err := os.Rename(catalogPath(mountpoint), target); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil
		}
		return "", fmt.Errorf("keep the damaged list of recovery points aside: %w", err)
	}
	if err := syncDirectory(mountpoint); err != nil {
		return "", fmt.Errorf("keep the damaged list of recovery points aside: %w", err)
	}
	return target, nil
}

// repositorySnapshot is one YouEye recovery point in the drive's repository.
type repositorySnapshot struct {
	ID       string
	Time     time.Time
	BackupID string
	Reason   string
	// Older are the IDs of earlier snapshots of the same set (one that was stored again).
	Older []string
}

// repositorySnapshots lists the repository's YouEye recovery points, the newest snapshot of each backup ID.
func repositorySnapshots(ctx context.Context, repository, passphrase string) ([]repositorySnapshot, error) {
	output, err := stepOutput(ctx, resticCommand(ctx, repository, passphrase, "snapshots", "--retry-lock", waitForLock, "--json", "--tag", "youeye-v1"), true)
	if err != nil {
		if wrongRecoveryKey(err) {
			return nil, ErrWrongRecoveryKey
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) && len(exit.Stderr) > 0 {
			return nil, fmt.Errorf("list encrypted recovery points: %w: %s", err, lastWords(exit.Stderr))
		}
		return nil, fmt.Errorf("list encrypted recovery points: %w", err)
	}
	var snapshots []struct {
		ID   string    `json:"id"`
		Time time.Time `json:"time"`
		Tags []string  `json:"tags"`
	}
	if err := json.Unmarshal(output, &snapshots); err != nil {
		return nil, fmt.Errorf("decode recovery-point inventory: %w", err)
	}
	newest := make(map[string]repositorySnapshot)
	for _, snapshot := range snapshots {
		found := repositorySnapshot{ID: snapshot.ID, Time: snapshot.Time.UTC(), Reason: "manual"}
		for _, tag := range snapshot.Tags {
			switch {
			case strings.HasPrefix(tag, "backup-id:") && validBackupID(strings.TrimPrefix(tag, "backup-id:")):
				found.BackupID = strings.TrimPrefix(tag, "backup-id:")
			case tag == "reason:scheduled":
				found.Reason = "scheduled"
			}
		}
		if found.BackupID == "" || !resticSnapshotID(found.ID) {
			continue
		}
		if existing, ok := newest[found.BackupID]; ok {
			if !found.Time.After(existing.Time) {
				found, existing = existing, found
			}
			found.Older = append(append(found.Older, existing.Older...), existing.ID)
		}
		newest[found.BackupID] = found
	}
	list := make([]repositorySnapshot, 0, len(newest))
	for _, snapshot := range newest {
		list = append(list, snapshot)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].BackupID < list[j].BackupID })
	return list, nil
}

func resticSnapshotID(id string) bool {
	if len(id) != 64 {
		return false
	}
	for _, c := range id {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// wrongRecoveryKey: restic ended with its "wrong password or no key found" code.
func wrongRecoveryKey(err error) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == 12
}

// boundedBuffer keeps at most limit bytes and fails the write that goes over.
type boundedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if b.Len()+len(p) > b.limit {
		return 0, fmt.Errorf("more than %d bytes", b.limit)
	}
	return b.Buffer.Write(p)
}

// setRecord is what a point is rebuilt from: the fields of the set's own record (backup-set.json, written by the
// Control Panel) that the store request copies into the list.
type setRecord struct {
	ID            string                `json:"id"`
	CreatedAt     string                `json:"createdAt"`
	Apps          []string              `json:"apps"`
	SharedFolders []string              `json:"sharedFolders"`
	HomeFolders   []string              `json:"homeFolders"`
	SizeBytes     int64                 `json:"sizeBytes"`
	Source        *BackupSourceIdentity `json:"source"`
}

// rebuildRecoveryPoint makes a snapshot's list entry from the set record it holds. A snapshot whose record can't be
// read is still listed, with what the snapshot itself says (its time and reason), so no point is hidden; one the
// drive failed to read (not one whose record holds less) is marked to be read again. Only the end of the step stops it.
func rebuildRecoveryPoint(ctx context.Context, repository, passphrase string, snapshot repositorySnapshot, rebuiltAt string) (RecoveryPoint, error) {
	point := RecoveryPoint{
		BackupID: snapshot.BackupID, CreatedAt: snapshot.Time.Format(time.RFC3339Nano), Apps: []string{},
		Reason: snapshot.Reason, RebuiltAt: rebuiltAt,
	}
	output := &boundedBuffer{limit: maxSetRecordBytes}
	cmd := resticCommand(ctx, repository, passphrase, "dump", snapshot.ID, "/"+snapshot.BackupID+"/backup-set.json", "--retry-lock", waitForLock)
	cmd.Stdout = output
	if _, err := stepOutput(ctx, cmd, false); err != nil {
		if ended := stepEnded(ctx); ended != nil {
			return point, ended
		}
		point.RecordUnread = true
		return point, nil
	}
	var record setRecord
	if json.Unmarshal(output.Bytes(), &record) != nil || record.ID != snapshot.BackupID {
		return point, nil
	}
	if _, err := time.Parse(time.RFC3339Nano, record.CreatedAt); err == nil && len(record.CreatedAt) <= 64 {
		point.CreatedAt = record.CreatedAt
	}
	for _, app := range record.Apps {
		if incusNamePattern.MatchString(app) && len(point.Apps) < 1000 {
			point.Apps = append(point.Apps, app)
		}
	}
	if record.SharedFolders != nil {
		point.SharedFolders = []string{}
		for _, group := range record.SharedFolders {
			if incusNamePattern.MatchString(group) && len(point.SharedFolders) < 64 {
				point.SharedFolders = append(point.SharedFolders, group)
			}
		}
	}
	// A set record lists its Homes (empty when none); a point lists them only when it holds one, as a store does.
	for _, person := range record.HomeFolders {
		if personPattern.MatchString(person) && len(point.HomeFolders) < 1000 {
			point.HomeFolders = append(point.HomeFolders, person)
		}
	}
	if record.SizeBytes > 0 {
		point.SizeBytes = record.SizeBytes
	}
	if record.Source != nil && validateBackupSource(*record.Source) == nil {
		point.Source = record.Source
	}
	return point, nil
}

// alignCatalog brings a list in line with the repository: a point whose snapshot is gone (retention) is dropped,
// and every snapshot the list lacks, except skip (the point being stored), is rebuilt from its set. In a list an
// older Spine wrote (no HomeFoldersListed), each point's Homes are read back from its set. A point rebuilt
// earlier without its set's record because the drive failed that read is read again. verifiedAt is the time the
// repository was last checked, or empty when it was not checked now; rebuilt points take it.
func alignCatalog(ctx context.Context, repository, passphrase string, catalog *recoveryCatalog, snapshots []repositorySnapshot, skip, verifiedAt string) error {
	held := make(map[string]repositorySnapshot, len(snapshots))
	for _, snapshot := range snapshots {
		held[snapshot.BackupID] = snapshot
	}
	kept := make([]RecoveryPoint, 0, len(catalog.Backups)+len(snapshots))
	listed := make(map[string]bool, len(catalog.Backups))
	rebuiltAt := time.Now().UTC().Format(time.RFC3339)
	for _, point := range catalog.Backups {
		snapshot, ok := held[point.BackupID]
		if !ok || listed[point.BackupID] {
			continue
		}
		if point.RecordUnread && point.BackupID != skip {
			again, err := rebuildRecoveryPoint(ctx, repository, passphrase, snapshot, rebuiltAt)
			if err != nil {
				return fmt.Errorf("read recovery point %s back from the drive: %w", snapshot.BackupID, err)
			}
			switch {
			case again.RecordUnread:
			case point.Source != nil:
				// Only its Homes were not known.
				point.HomeFolders, point.RecordUnread = again.HomeFolders, false
			default:
				again.VerifiedAt = point.VerifiedAt
				point = again
			}
		}
		if !catalog.HomeFoldersListed && !point.RecordUnread && len(point.HomeFolders) == 0 && point.BackupID != skip {
			// A list an older Spine wrote lost its points' Homes: read them back from the set. A read that fails
			// leaves the point as it is, to be read again: until then nobody knows all it holds.
			again, err := rebuildRecoveryPoint(ctx, repository, passphrase, snapshot, rebuiltAt)
			if ended := stepEnded(ctx); ended != nil {
				return ended
			}
			point.HomeFolders, point.RecordUnread = again.HomeFolders, err != nil || again.RecordUnread
		}
		if point.RebuiltAt != "" && point.VerifiedAt == "" {
			point.VerifiedAt = verifiedAt
		}
		listed[point.BackupID] = true
		kept = append(kept, point)
	}
	for _, snapshot := range snapshots {
		if listed[snapshot.BackupID] || snapshot.BackupID == skip {
			continue
		}
		point, err := rebuildRecoveryPoint(ctx, repository, passphrase, snapshot, rebuiltAt)
		if err != nil {
			return fmt.Errorf("read recovery point %s back from the drive: %w", snapshot.BackupID, err)
		}
		point.VerifiedAt = verifiedAt
		listed[snapshot.BackupID] = true
		kept = append(kept, point)
	}
	catalog.Backups = kept
	catalog.HomeFoldersListed = true
	return nil
}

// RebuildRecoveryCatalog reads the drive's recovery points back from its repository with the recovery key and
// writes the list again: the points the list holds stay as they are, the ones it lacks (all of them, when it was
// lost or can't be read) are rebuilt from the set each snapshot holds, and a list that can't be read is kept aside.
// It returns the new list.
func RebuildRecoveryCatalog(ctx context.Context, mediaID, passphrase string) ([]RecoveryPoint, error) {
	if len(passphrase) < 12 {
		return nil, fmt.Errorf("backup passphrase is required")
	}
	ctx, cancel := stepContext(ctx)
	defer cancel()
	media, err := MountMedia(mediaID)
	if err != nil {
		return nil, err
	}
	repository := repositoryPath(media.Mountpoint)
	catalogMu.Lock()
	defer catalogMu.Unlock()
	catalog, state := readCatalogState(media.Mountpoint)
	if !repositoryExists(repository) {
		// No repository: there are no points to read back. A damaged list is kept aside, and the drive is empty.
		if state == catalogDamaged {
			if _, err := keepDamagedCatalog(media.Mountpoint); err != nil {
				return nil, err
			}
			return []RecoveryPoint{}, flushMedia(media.Mountpoint)
		}
		return catalog.Backups, nil
	}
	unlockRepository(ctx, repository, passphrase)
	// The snapshot files are read before the snapshots are listed: one written in between is then not counted as
	// listed (a later prompt, never a short list that reads as whole).
	files, filesOK := snapshotFiles(repository)
	snapshots, err := repositorySnapshots(ctx, repository, passphrase)
	if err != nil {
		return nil, err
	}
	if state != catalogReadable {
		catalog = emptyCatalog()
	}
	if err := alignCatalog(ctx, repository, passphrase, &catalog, snapshots, "", ""); err != nil {
		return nil, err
	}
	catalog.RepositorySnapshots = nil
	if filesOK {
		catalog.RepositorySnapshots = files
	}
	if state == catalogDamaged {
		if _, err := keepDamagedCatalog(media.Mountpoint); err != nil {
			return nil, err
		}
	}
	if err := writeCatalog(media.Mountpoint, catalog); err != nil {
		return nil, err
	}
	if err := flushMedia(media.Mountpoint); err != nil {
		return nil, err
	}
	return catalog.Backups, nil
}
