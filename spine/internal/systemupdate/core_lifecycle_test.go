package systemupdate

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestCoreLifecycleRequiresSettledWorkAndExactCommit(t *testing.T) {
	m, _, target := coreJournalFixture(t)
	j := prepareCoreFixture(t, m, target)
	b := CoreLifecycleBarrier{Root: t.TempDir()}
	if err := os.Chmod(b.Root, 0700); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(filepath.Join(b.Root, "core-lifecycle.flock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_SH|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err == nil {
		t.Fatal("core checkpoint bypassed active app lifecycle")
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(b.Root, "operations"), 0700); err != nil {
		t.Fatal(err)
	}
	appReceipt := filepath.Join(b.Root, "operations", "fixture.json")
	if err := os.WriteFile(appReceipt, []byte(`{"schema":"youeye.app-update.v1","phase":"recovery_required","cleanupComplete":false}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err == nil {
		t.Fatal("core checkpoint bypassed unfinished app recovery")
	}
	// Data still in flight (applying, not committed) keeps blocking.
	if err := os.WriteFile(appReceipt, []byte(`{"schema":"youeye.app-update.v1","phase":"applying","cleanupComplete":false}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err == nil {
		t.Fatal("core checkpoint bypassed an app update still applying")
	}
	// A committed update stuck at reopen (0.6.8 and earlier) has settled data: it must not block the System update
	// that finishes it.
	if err := os.WriteFile(appReceipt, []byte(`{"schema":"youeye.app-update.v1","phase":"cleanup","cleanupComplete":false,"commit":{"verifiedAt":"fixture"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err != nil {
		t.Fatal("a committed app update awaiting reopen blocked the System update:", err)
	}
	if err := os.Remove(filepath.Join(b.Root, "core-reservation.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(appReceipt, []byte(`{"schema":"youeye.app-update.v1","phase":"cleanup","cleanupComplete":true,"rollbackVerifiedAt":"fixture"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err != nil {
		t.Fatal("same reservation was not idempotent", err)
	}
	other := j
	other.RequestID = "another-request"
	if err := b.Begin(other); err == nil {
		t.Fatal("another transaction adopted reservation")
	}
	if err := b.ReleaseCommitted(m, j.RequestID); err == nil {
		t.Fatal("uncommitted coordinator cleared reservation")
	}
	if _, err := b.Read(); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Advance(context.Background(), j.RequestID, false); err != nil {
		t.Fatal(err)
	}
	if err := b.ReleaseCommitted(m, "another-request"); err == nil {
		t.Fatal("wrong request cleared reservation")
	}
	if err := b.ReleaseCommitted(m, j.RequestID); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Read(); !os.IsNotExist(err) {
		t.Fatal("committed reservation not removed", err)
	}
}

func TestNativeSharedAdmissionAndRetainedMaintenance(t *testing.T) {
	m, _, target := coreJournalFixture(t)
	j := prepareCoreFixture(t, m, target)
	data := t.TempDir()
	b := CoreLifecycleBarrier{Root: filepath.Join(data, "state", "app-updates")}
	release, err := b.AdmitOrdinary()
	if err != nil {
		t.Fatal(err)
	}
	second, err := b.AdmitOrdinary()
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err == nil {
		t.Fatal("native backup lease did not block checkpoint")
	}
	release()
	second()
	maintenance := filepath.Join(data, "state", "container-maintenance", "operations", "owned.json")
	if err := atomicWrite(maintenance, []byte(`{"schema":"youeye.container-maintenance/1","state":"failed"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err == nil {
		t.Fatal("ignored failed container operation")
	}
	if err := atomicWrite(maintenance, []byte(`{"schema":"youeye.container-maintenance/1","state":"completed","completedAt":"verified"}`), 0600); err != nil {
		t.Fatal(err)
	}
	backup := filepath.Join(data, "backup-status.json")
	if err := atomicWrite(backup, []byte(`{"status":"exporting"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err == nil {
		t.Fatal("ignored interrupted native backup")
	}
	if err := atomicWrite(backup, []byte(`{"status":"completed"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err != nil {
		t.Fatal(err)
	}
	if lease, err := b.AdmitOrdinary(); err == nil {
		lease()
		t.Fatal("native backup entered durable core hold")
	}
}

func TestCoreLifecycleRejectsInterruptedSetupOrRestore(t *testing.T) {
	m, _, target := coreJournalFixture(t)
	j := prepareCoreFixture(t, m, target)
	b := CoreLifecycleBarrier{Root: t.TempDir()}
	if err := os.Chmod(b.Root, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(b.Root, "setup-operation.json")
	for _, payload := range []string{`{"schema":"youeye.setup-lifecycle/1","operation":"setup:fixture"}`, `{damaged`, `{}`} {
		if err := os.WriteFile(marker, []byte(payload), 0600); err != nil {
			t.Fatal(err)
		}
		if err := b.Begin(j); err == nil {
			t.Fatal("System checkpoint bypassed retained setup state")
		}
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := b.Begin(j); err != nil {
		t.Fatal("settled setup did not reopen System admission", err)
	}
}

func TestActivationAfterInterruptedAppRemoval(t *testing.T) {
	b := CoreLifecycleBarrier{Root: t.TempDir()}
	if err := os.Chmod(b.Root, 0700); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(b.Root, "operations")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		outcome string
		ready   bool
	}{
		{`"phase":"recovery_required","removalRequestedAt":"fixture","cleanupComplete":false`, false},
		{`"phase":"cleanup","removalRequestedAt":"fixture","commit":{"verifiedAt":"old"},"cleanupComplete":false`, false},
		{`"phase":"cleanup","removalRequestedAt":"fixture","rollbackVerifiedAt":"old","verifiedRemoval":{"keepData":false},"cleanupComplete":false`, false},
		{`"phase":"cleanup","removalRequestedAt":"fixture","verifiedRemoval":{"keepData":true,"missingData":{"volumes":["a"]}},"endedByRemovalAt":"fixture","cleanupComplete":true`, true},
		{`"phase":"recovery_required","verifiedRemoval":{"keepData":true},"cleanupComplete":false`, false},
		{`"phase":"cleanup","verifiedRemoval":{"keepData":true},"endedByRemovalAt":"fixture","cleanupComplete":true`, true},
		{`"phase":"cleanup","verifiedRemoval":{"keepData":false},"endedByRemovalAt":"fixture","cleanupComplete":true`, true},
		{`"phase":"cleanup","endedByRemovalAt":"fixture","cleanupComplete":false`, false},
		{`"phase":"cleanup","endedByRemovalAt":"fixture","cleanupComplete":true`, true},
	} {
		if err := os.WriteFile(filepath.Join(dir, "fixture.json"), []byte(`{"schema":"youeye.app-update.v1",`+test.outcome+`}`), 0600); err != nil {
			t.Fatal(err)
		}
		if err := b.Quiescent(); (err == nil) != test.ready {
			t.Fatalf("outcome %s, expected activation %t, got %v", test.outcome, test.ready, err)
		}
	}
}
