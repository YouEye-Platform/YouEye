package systemupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
)

// settledFixture drives a host update to phase: staged, pending-reboot,
// trial, healthy, failed or rolled-back.
func settledFixture(t *testing.T, phase string) *managerFixture {
	t.Helper()
	ctx := context.Background()
	f := newManagerFixture(t)
	if phase == PhaseFailed {
		f.manager.config.WriteRoot = func(context.Context, string, Artifact, string) error { return context.Canceled }
		if _, err := f.manager.Stage(ctx, f.sourceOptions()); !errors.Is(err, context.Canceled) {
			t.Fatalf("stage err=%v", err)
		}
		return f
	}
	if _, err := f.manager.Stage(ctx, f.sourceOptions()); err != nil {
		t.Fatal(err)
	}
	if phase == PhaseStaged {
		return f
	}
	if _, err := f.manager.Activate(ctx, false); err != nil {
		t.Fatal(err)
	}
	switch phase {
	case PhasePending:
		return f
	case PhaseRollback:
		if err := os.WriteFile(f.manager.config.BootIDPath, []byte("fallback-boot"), 0600); err != nil {
			t.Fatal(err)
		}
		if result, err := f.manager.Reconcile(ctx, ReconcileOptions{}); err != nil || result.Status.State != PhaseRollback {
			t.Fatalf("rollback=%+v err=%v", result, err)
		}
		return f
	}
	f.bootTarget(t)
	if result, err := f.manager.Reconcile(ctx, ReconcileOptions{}); err != nil || result.Status.State != PhaseTrial {
		t.Fatalf("trial=%+v err=%v", result, err)
	}
	if phase == PhaseTrial {
		return f
	}
	if _, err := appliance.CommitHealthySlot(f.manager.config.StatePath, testApplianceManifest("0.6.0-dev.27", targetCommit), "root=PARTLABEL=YE-SYSTEM-B ro"); err != nil {
		t.Fatal(err)
	}
	if status, err := f.manager.MarkHealthy(ctx); err != nil || status.State != PhaseHealthy {
		t.Fatalf("healthy=%+v err=%v", status, err)
	}
	return f
}

func (f *managerFixture) journal(t *testing.T) Journal {
	t.Helper()
	j, err := loadJournal(f.manager.config.JournalPath)
	if err != nil {
		t.Fatal(err)
	}
	return j
}

// leftovers puts what ten days of updates leave on a box beside the
// fixture's own update: six old update folders on Data and boot backups of
// eight versions on each slot on State, plus things the pruning must not
// touch. It returns the target of a link that must survive.
func (f *managerFixture) leftovers(t *testing.T) string {
	t.Helper()
	write := func(path, content string) {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cache := f.manager.config.CacheDir
	for i := 0; i < 6; i++ {
		dir := filepath.Join(cache, fmt.Sprintf("update-%024x", i+1))
		write(filepath.Join(dir, "system-root.img.zst"), "old root")
		write(filepath.Join(dir, "system-update-manifest.json"), "{}")
	}
	current := filepath.Join(cache, f.journal(t).TransactionID)
	write(filepath.Join(current, "system-root.img.zst.part"), "half a root")
	write(filepath.Join(cache, "incoming", "system-update-manifest.json"), "{}")
	write(filepath.Join(cache, "update-not-a-transaction", "file"), "kept")
	outside := filepath.Join(f.dir, "elsewhere")
	write(filepath.Join(outside, "system-root.img.zst"), "not ours")
	if err := os.Symlink(outside, filepath.Join(cache, fmt.Sprintf("update-%024x", 99))); err != nil {
		t.Fatal(err)
	}
	boot := f.manager.bootBackupDir()
	for _, slot := range []string{"a", "b"} {
		for v := 20; v <= 27; v++ {
			dir := filepath.Join(boot, slot, fmt.Sprintf("0.6.0-dev.%d", v))
			write(filepath.Join(dir, "system.efi"), "uki")
			write(filepath.Join(dir, "manifest.json"), "{}")
		}
	}
	write(filepath.Join(boot, "a", "notes.txt"), "kept")
	write(filepath.Join(boot, "c", "0.6.0-dev.20", "system.efi"), "kept")
	if err := os.Symlink(outside, filepath.Join(boot, "b", "0.6.0-dev.19")); err != nil {
		t.Fatal(err)
	}
	return outside
}

func listDir(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	return names
}

func expectNames(t *testing.T, what string, got, want []string) {
	t.Helper()
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s = %v, want %v", what, got, want)
	}
}

// Every folder and backup the leftovers made, before any pruning.
func allUpdateFolders(transaction string) []string {
	names := []string{transaction, "incoming", "update-not-a-transaction", fmt.Sprintf("update-%024x", 99)}
	for i := 0; i < 6; i++ {
		names = append(names, fmt.Sprintf("update-%024x", i+1))
	}
	return names
}

func allBootVersions(slot string) []string {
	names := []string{}
	for v := 20; v <= 27; v++ {
		names = append(names, fmt.Sprintf("0.6.0-dev.%d", v))
	}
	if slot == "a" {
		names = append(names, "notes.txt")
	} else {
		names = append(names, "0.6.0-dev.19")
	}
	return names
}

func TestPruneSettledHealthyKeepsOnlyTheJournalsManifest(t *testing.T) {
	f := settledFixture(t, PhaseHealthy)
	outside := f.leftovers(t)
	transaction := f.journal(t).TransactionID

	got := f.manager.PruneSettled()
	if got.UpdateFolders != 7 || got.BootBackups != 14 || len(got.Left) != 0 {
		t.Fatalf("pruned %+v, want 6 folders removed and 1 emptied, 14 boot backups", got)
	}
	cache := f.manager.config.CacheDir
	expectNames(t, "update folders", listDir(t, cache), []string{transaction, "incoming", "update-not-a-transaction", fmt.Sprintf("update-%024x", 99)})
	expectNames(t, "the healthy update's folder", listDir(t, filepath.Join(cache, transaction)), []string{"system-update-manifest.json"})
	// The state names B 0.6.0-dev.27 (current) and A 0.6.0-dev.26 (previous):
	// exactly what Recovery reads.
	boot := f.manager.bootBackupDir()
	expectNames(t, "slot a backups", listDir(t, filepath.Join(boot, "a")), []string{"0.6.0-dev.26", "notes.txt"})
	expectNames(t, "slot b backups", listDir(t, filepath.Join(boot, "b")), []string{"0.6.0-dev.27", "0.6.0-dev.19"})
	expectNames(t, "a slot it does not know", listDir(t, filepath.Join(boot, "c")), []string{"0.6.0-dev.20"})
	expectNames(t, "a link's target", listDir(t, outside), []string{"system-root.img.zst"})

	// The healthy update still reads as before, and its proof is still there.
	status, err := f.manager.Status()
	if err != nil || status.State != PhaseHealthy || status.TransactionID != transaction {
		t.Fatalf("status=%+v err=%v", status, err)
	}
	if _, err := f.manager.loadTransactionManifest(f.journal(t)); err != nil {
		t.Fatalf("the healthy update's manifest cannot be read after pruning: %v", err)
	}
	// A second run finds nothing more.
	if again := f.manager.PruneSettled(); again.UpdateFolders != 0 || again.BootBackups != 0 {
		t.Fatalf("second run pruned %+v", again)
	}
}

func TestPruneSettledHealthyKeepsTheCoreRelease(t *testing.T) {
	f := settledFixture(t, PhaseHealthy)
	dir := filepath.Join(f.manager.config.CacheDir, f.journal(t).TransactionID)
	if err := os.WriteFile(filepath.Join(dir, "core-release.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	f.manager.PruneSettled()
	expectNames(t, "the healthy update's folder", listDir(t, dir), []string{"core-release.json", "system-update-manifest.json"})
}

func TestPruneSettledFailedOrRolledBackKeepsItsFolderWhole(t *testing.T) {
	for _, phase := range []string{PhaseFailed, PhaseRollback} {
		t.Run(phase, func(t *testing.T) {
			f := settledFixture(t, phase)
			f.leftovers(t)
			transaction := f.journal(t).TransactionID
			dir := filepath.Join(f.manager.config.CacheDir, transaction)
			before := listDir(t, dir)

			got := f.manager.PruneSettled()
			if got.UpdateFolders != 6 || len(got.Left) != 0 {
				t.Fatalf("pruned %+v, want the 6 other folders", got)
			}
			expectNames(t, "the retried update's folder", listDir(t, dir), before)
			if !reflect.DeepEqual(before, []string{"system-a.efi", "system-b.efi", "system-root.img.zst", "system-root.img.zst.part", "system-update-manifest.json", "youeye-system-updater-linux-amd64"}) {
				t.Fatalf("the fixture's folder holds %v", before)
			}
			// A failed stage leaves B 0.6.0-dev.27 named as the candidate in the
			// state (Recovery reads it only in a trial, but it stays while the
			// state names it); a rollback clears it: only A 0.6.0-dev.26 stays.
			boot := f.manager.bootBackupDir()
			slotB := []string{"0.6.0-dev.19"}
			if phase == PhaseFailed {
				slotB = append(slotB, "0.6.0-dev.27")
			}
			expectNames(t, "slot a backups", listDir(t, filepath.Join(boot, "a")), []string{"0.6.0-dev.26", "notes.txt"})
			expectNames(t, "slot b backups", listDir(t, filepath.Join(boot, "b")), slotB)
		})
	}
}

func TestPruneSettledKeepsTheCandidateTheStateNames(t *testing.T) {
	f := settledFixture(t, PhaseRollback)
	f.leftovers(t)
	// A state that names a candidate in its trial beside a settled journal:
	// Recovery would boot slot B from the candidate's backup.
	state, err := appliance.LoadState(f.manager.config.StatePath)
	if err != nil {
		t.Fatal(err)
	}
	state.Slots.Candidate, state.Slots.CandidateImageVersion = "B", "0.6.0-dev.27"
	state.Transaction = appliance.TransactionState{ID: "update-test", ManifestSHA256: strings.Repeat("a", 64), Stage: PhaseTrial, ActiveSlot: "A", TargetImageVersion: "0.6.0-dev.27"}
	if err := appliance.WriteStateAtomic(f.manager.config.StatePath, state); err != nil {
		t.Fatal(err)
	}
	got := f.manager.PruneSettled()
	if got.BootBackups != 14 {
		t.Fatalf("pruned %+v", got)
	}
	boot := f.manager.bootBackupDir()
	expectNames(t, "slot a backups", listDir(t, filepath.Join(boot, "a")), []string{"0.6.0-dev.26", "notes.txt"})
	expectNames(t, "slot b backups", listDir(t, filepath.Join(boot, "b")), []string{"0.6.0-dev.27", "0.6.0-dev.19"})
}

func TestPruneSettledRemovesNothingWhileAnUpdateIsUnderWay(t *testing.T) {
	for _, phase := range []string{PhaseStaged, PhasePending, PhaseTrial} {
		t.Run(phase, func(t *testing.T) {
			f := settledFixture(t, phase)
			f.leftovers(t)
			transaction := f.journal(t).TransactionID
			if got := f.manager.PruneSettled(); got.UpdateFolders != 0 || got.BootBackups != 0 {
				t.Fatalf("pruned %+v during %s", got, phase)
			}
			expectNames(t, "update folders", listDir(t, f.manager.config.CacheDir), allUpdateFolders(transaction))
			for _, slot := range []string{"a", "b"} {
				expectNames(t, "slot "+slot+" backups", listDir(t, filepath.Join(f.manager.bootBackupDir(), slot)), allBootVersions(slot))
			}
		})
	}
}

func TestPruneSettledLeavesEverythingWhenTheLockIsBusy(t *testing.T) {
	f := settledFixture(t, PhaseHealthy)
	f.leftovers(t)
	transaction := f.journal(t).TransactionID
	unlock, err := f.manager.lock()
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	got := (&Manager{config: f.manager.config}).PruneSettled()
	if got.UpdateFolders != 0 || got.BootBackups != 0 || len(got.Left) != 1 || !strings.Contains(got.Left[0], "at work") {
		t.Fatalf("pruned %+v under a busy lock", got)
	}
	expectNames(t, "update folders", listDir(t, f.manager.config.CacheDir), allUpdateFolders(transaction))
}

func TestPruneSettledWithoutAJournalOrStateRemovesNothing(t *testing.T) {
	t.Run("no journal", func(t *testing.T) {
		f := settledFixture(t, PhaseHealthy)
		f.leftovers(t)
		transaction := f.journal(t).TransactionID
		if err := os.Remove(f.manager.config.JournalPath); err != nil {
			t.Fatal(err)
		}
		if got := f.manager.PruneSettled(); got.UpdateFolders != 0 || got.BootBackups != 0 || len(got.Left) != 0 {
			t.Fatalf("pruned %+v without a journal", got)
		}
		expectNames(t, "update folders", listDir(t, f.manager.config.CacheDir), allUpdateFolders(transaction))
	})
	t.Run("unreadable journal", func(t *testing.T) {
		f := settledFixture(t, PhaseHealthy)
		f.leftovers(t)
		transaction := f.journal(t).TransactionID
		if err := os.WriteFile(f.manager.config.JournalPath, []byte("{"), 0600); err != nil {
			t.Fatal(err)
		}
		if got := f.manager.PruneSettled(); got.UpdateFolders != 0 || got.BootBackups != 0 || len(got.Left) != 1 {
			t.Fatalf("pruned %+v with an unreadable journal", got)
		}
		expectNames(t, "update folders", listDir(t, f.manager.config.CacheDir), allUpdateFolders(transaction))
	})
	t.Run("unreadable appliance state", func(t *testing.T) {
		f := settledFixture(t, PhaseHealthy)
		f.leftovers(t)
		if err := os.WriteFile(f.manager.config.StatePath, []byte(`{"schema_version":1}`), 0600); err != nil {
			t.Fatal(err)
		}
		got := f.manager.PruneSettled()
		if got.BootBackups != 0 || len(got.Left) != 1 || !strings.Contains(got.Left[0], "appliance state") {
			t.Fatalf("pruned %+v with an unreadable state", got)
		}
		for _, slot := range []string{"a", "b"} {
			expectNames(t, "slot "+slot+" backups", listDir(t, filepath.Join(f.manager.bootBackupDir(), slot)), allBootVersions(slot))
		}
	})
}

// The coordinator's pruning removes the host leftovers in its last hold and
// says so in its result, the CLI's JSON and its log line.
func TestCorePruneRemovesHostLeftovers(t *testing.T) {
	w := newPruneWorld(t)
	f := settledFixture(t, PhaseHealthy)
	f.manager.config.CoreStatePath = w.m.Root
	f.leftovers(t)
	w.r.Host = f.manager
	// Spine payloads: the selection names one, one runs, one is old.
	spines := t.TempDir()
	named, runningDigest, old := strings.Repeat("1", 64), strings.Repeat("2", 64), strings.Repeat("3", 64)
	for _, digest := range []string{named, runningDigest, old} {
		if err := os.MkdirAll(filepath.Join(spines, digest), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(spines, digest, "youeye"), []byte(digest), 0500); err != nil {
			t.Fatal(err)
		}
		long := time.Now().Add(-3 * time.Hour)
		for _, path := range []string{filepath.Join(spines, digest, "youeye"), filepath.Join(spines, digest)} {
			if err := os.Chtimes(path, long, long); err != nil {
				t.Fatal(err)
			}
		}
	}
	record := `{"schema":"youeye.spine-selection.v1","slots":{"A":{"current":{"sha256":"` + named + `","version":"0.6.20","helper_contract":1,"disk_layout":1}}}}`
	if err := os.WriteFile(filepath.Join(spines, "selection.json"), []byte(record), 0600); err != nil {
		t.Fatal(err)
	}
	w.r.SpineRoot, w.r.SpineRunning = spines, func() []string { return []string{runningDigest} }
	got := w.r.PruneFinished(context.Background())
	if got.SystemUpdateFolders != 7 || got.BootBackups != 14 || got.SpineBinaries != 1 || got.Skipped != "" {
		t.Fatalf("pruned %+v", got)
	}
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{`"system_update_folders":7`, `"boot_backups":14`, `"spine_binaries":1`} {
		if !strings.Contains(string(raw), key) {
			t.Fatalf("JSON %s has no %s", raw, key)
		}
	}
	if line := got.String(); !strings.Contains(line, "7 System update folder(s), 14 boot backup(s), 1 Spine payload(s)") {
		t.Fatalf("log line %q", line)
	}
	if _, err := os.Stat(filepath.Join(spines, old)); !os.IsNotExist(err) {
		t.Fatalf("the old Spine payload is still there: %v", err)
	}
	// While the coordinator is at work, nothing of the host is looked at.
	f2 := settledFixture(t, PhaseHealthy)
	f2.manager.config.CoreStatePath = w.m.Root
	f2.leftovers(t)
	w.r.Host = f2.manager
	w.update(1, "prepared")
	if got := w.r.PruneFinished(context.Background()); got.SystemUpdateFolders != 0 || got.BootBackups != 0 || got.Skipped == "" {
		t.Fatalf("pruned %+v while a request is unfinished", got)
	}
}
