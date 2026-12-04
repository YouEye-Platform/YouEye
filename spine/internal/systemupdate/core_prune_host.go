package systemupdate

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
)

// SettledPrune says what PruneSettled removed and what it left.
type SettledPrune struct {
	// UpdateFolders: System update folders on Data removed, or emptied of
	// their downloads (the current one, once it is healthy).
	UpdateFolders int
	// BootBackups: version folders of the boot backups on State removed.
	BootBackups int
	// Left: what was not looked at, and why; tried again by the next run.
	Left []string
}

var (
	transactionDirPattern = regexp.MustCompile(`^update-[0-9a-f]{24}$`)
	bootVersionPattern    = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$`)
)

// The files of a healthy update's folder that stay: what the journal's
// transaction is checked against (loadTransactionManifest,
// verifyTransactionManifest). A few kilobytes.
var settledTransactionFiles = map[string]bool{"system-update-manifest.json": true, "core-release.json": true}

// PruneSettled removes what finished host updates left behind, once nothing
// can read it again:
//
//   - System update folders on Data (CacheDir/update-<24 hex>) other than the
//     journal's own transaction: only the journal's transaction is ever read
//     again (a retry of a failed update reuses its downloads). Of the journal's
//     own folder, once it is healthy, the downloaded files go and the manifest
//     and core release stay; in any other phase it is kept whole;
//   - boot backups on State (system-update/boot/<a|b>/<image version>/) whose
//     version appliance-state.json does not name for that slot (current,
//     previous or candidate). Recovery reads exactly those (select_slot_asset in
//     youeye-recovery), and Activate reads the candidate's.
//
// It runs only while the journal is settled (healthy, failed or rolled back)
// and only with the Manager's lock, taken without waiting: a busy lock leaves
// everything for the next run. No journal, an unreadable journal or appliance
// state, a link or a name it does not know: nothing is removed there. Best
// effort: an error never changes an update.
func (m *Manager) PruneSettled() SettledPrune {
	var out SettledPrune
	unlock, err := m.lock()
	if err != nil {
		out.Left = append(out.Left, "old System update folders and boot backups (a System update is at work)")
		return out
	}
	defer unlock()
	journal, err := loadJournal(m.config.JournalPath)
	if errors.Is(err, os.ErrNotExist) {
		return out
	}
	if err != nil {
		out.Left = append(out.Left, "old System update folders and boot backups (the System update journal cannot be read)")
		return out
	}
	switch journal.Phase {
	case PhaseHealthy, PhaseFailed, PhaseRollback:
	default:
		return out // an update is under way: everything may still be read
	}
	if transactionDirPattern.MatchString(journal.TransactionID) {
		out.UpdateFolders = m.pruneUpdateFolders(journal)
	}
	state, err := appliance.LoadState(m.config.StatePath)
	if err != nil {
		out.Left = append(out.Left, "old boot backups (the appliance state cannot be read)")
		return out
	}
	out.BootBackups = m.pruneBootBackups(state)
	return out
}

// pruneUpdateFolders removes the update folders that are not the journal's
// and, when the journal is healthy, the downloads in its own.
func (m *Manager) pruneUpdateFolders(journal Journal) int {
	if !realDirectory(m.config.CacheDir) {
		return 0
	}
	entries, err := os.ReadDir(m.config.CacheDir)
	if err != nil {
		return 0
	}
	removed := 0
	for _, entry := range entries {
		name := entry.Name()
		if !transactionDirPattern.MatchString(name) || !entry.IsDir() {
			continue
		}
		path := filepath.Join(m.config.CacheDir, name)
		if name != journal.TransactionID {
			if removeOwnedTree(path) {
				removed++
			}
			continue
		}
		if journal.Phase != PhaseHealthy {
			continue
		}
		files, err := os.ReadDir(path)
		if err != nil {
			continue
		}
		trimmed := false
		for _, file := range files {
			if settledTransactionFiles[file.Name()] || !file.Type().IsRegular() {
				continue
			}
			if os.Remove(filepath.Join(path, file.Name())) == nil {
				trimmed = true
			}
		}
		if trimmed {
			removed++
		}
	}
	return removed
}

// pruneBootBackups removes the boot backup versions the appliance state does
// not name for their slot.
func (m *Manager) pruneBootBackups(state appliance.StateRecord) int {
	keep := map[string]map[string]bool{"a": {}, "b": {}}
	named := func(slot, version string) {
		if slot == "A" || slot == "B" {
			keep[strings.ToLower(slot)][version] = true
		}
	}
	named(state.Slots.Current, state.Slots.CurrentImageVersion)
	named(state.Slots.Previous, state.Slots.PreviousImageVersion)
	named(state.Slots.Candidate, state.Slots.CandidateImageVersion)
	root := m.bootBackupDir()
	if !realDirectory(root) {
		return 0
	}
	removed := 0
	for _, slot := range []string{"a", "b"} {
		dir := filepath.Join(root, slot)
		if !realDirectory(dir) {
			continue
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			version := entry.Name()
			if keep[slot][version] || !bootVersionPattern.MatchString(version) || !entry.IsDir() {
				continue
			}
			if removeOwnedTree(filepath.Join(dir, version)) {
				removed++
			}
		}
	}
	return removed
}

// bootBackupDir is where installBootAssets keeps a copy of every installed
// UKI and its manifest: system-update/boot beside the journal on State.
func (m *Manager) bootBackupDir() string {
	return filepath.Join(filepath.Dir(m.config.JournalPath), "boot")
}

// realDirectory: path is a directory and not a link to one.
func realDirectory(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir()
}
