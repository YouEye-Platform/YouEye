package systemupdate

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func pairedRestoreFixture(t *testing.T) (NativeCoreCheckpoint, CoreJournal, *int) {
	t.Helper()
	p, j, _, _ := databaseCheckpointFixture(t)
	if _, err := p.CaptureDatabases(context.Background(), j); err != nil {
		t.Fatal(err)
	}
	j = activatePairedRecoveryFixture(t, p, j)
	p.RestoreStream = func(context.Context, io.Reader, string, ...string) error { return nil }
	if _, err := p.RestoreDatabases(context.Background(), j); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(p.DataRoot, ".zfs", "snapshot", coreCheckpointSnapshot(j.RequestID), "ui-data")
	if err := os.MkdirAll(source, 0700); err != nil {
		t.Fatal(err)
	}
	for path, value := range map[string]string{
		filepath.Join(source, "image.png"):                    "original-image",
		filepath.Join(p.DataRoot, "ui-data", "image.png"):     "changed-image",
		filepath.Join(p.DataRoot, "control", ".bridge_token"): "current-authority",
		filepath.Join(p.DataRoot, "config", "config.yaml"):    "current-owner-source",
	} {
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	native := p.Capture
	roots := 0
	p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "rsync" {
			return captureCoreNative(ctx, program, args...)
		}
		if program == "incus" && len(args) > 1 && args[0] == "snapshot" {
			roots++
			return nil, fmt.Errorf("a core part was restored from a snapshot")
		}
		return native(ctx, program, args...)
	}
	return p, j, &roots
}

// The core parts are replaced, never snapshotted: their old containers come back in the recovery fence
// (restoreCoreParts), so the paired restore restores no root.
func TestCorePairedRestoreKeepsCurrentAuthorityAndRestoresNoRoot(t *testing.T) {
	p, j, roots := pairedRestoreFixture(t)
	record, err := p.RestoreFiles(context.Background(), j)
	if err != nil || record.Phase != "files-restored" {
		t.Fatal(record.Phase, err)
	}
	for path, want := range map[string]string{
		filepath.Join(p.DataRoot, "ui-data", "image.png"):     "original-image",
		filepath.Join(p.DataRoot, "control", ".bridge_token"): "current-authority",
		filepath.Join(p.DataRoot, "config", "config.yaml"):    "current-owner-source",
	} {
		raw, err := os.ReadFile(path)
		if err != nil || string(raw) != want {
			t.Fatal("incorrect paired data/authority", err)
		}
	}
	record, err = p.RestoreRoots(context.Background(), j)
	if err != nil || record.Phase != "paired-restored" || *roots != 0 {
		t.Fatal(record.Phase, *roots, err)
	}
	if _, err := p.RestoreRoots(context.Background(), j); err != nil || *roots != 0 {
		t.Fatal("paired restore did not reconcile", *roots, err)
	}
}

func TestCorePortableCopyReconcilesLostAcknowledgement(t *testing.T) {
	p, j, _ := pairedRestoreFixture(t)
	native := p.Capture
	lost := true
	p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		raw, err := native(ctx, program, args...)
		if program == "rsync" && lost {
			lost = false
			return nil, fmt.Errorf("copy acknowledgement lost")
		}
		return raw, err
	}
	if _, err := p.RestoreFiles(context.Background(), j); err == nil {
		t.Fatal("lost copy acknowledgement accepted")
	}
	if _, err := p.RestoreFiles(context.Background(), j); err != nil {
		t.Fatal("exact idempotent data copy did not reconcile", err)
	}
}

func TestCorePortableRecoveryRefusesLinksAndChangedRestoredData(t *testing.T) {
	p, j, _ := pairedRestoreFixture(t)
	path := filepath.Join(p.DataRoot, "ui-data", "image.png")
	if _, err := p.RestoreFiles(context.Background(), j); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("later-owner-data"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := p.RestoreFiles(context.Background(), j); err == nil {
		t.Fatal("overwrote newer data after verified restore")
	}
	p, j, _ = pairedRestoreFixture(t)
	source := filepath.Join(p.DataRoot, ".zfs", "snapshot", coreCheckpointSnapshot(j.RequestID), "ui-data", "external")
	if err := os.Symlink("/outside-fixture", source); err != nil {
		t.Fatal(err)
	}
	if _, err := p.RestoreFiles(context.Background(), j); err == nil || !strings.Contains(err.Error(), "unsupported core data") {
		t.Fatal("unsafe snapshot tree admitted", err)
	}
}

// A paired restore continued after an error in its files stage (an explicit recover) resumes there: the databases
// stage, which accepts only its own phases, is not entered again, and the files and roots finish.
func TestCorePairedRestoreContinuesAtTheFilesStage(t *testing.T) {
	p, j, roots := pairedRestoreFixture(t)
	native := p.Capture
	failed := false
	p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "rsync" && !failed {
			failed = true
			return nil, fmt.Errorf("no room for the copy")
		}
		return native(ctx, program, args...)
	}
	r := NativeCoreRuntime{Checkpoint: p}
	step := CoreStep{Name: "recovery-paired-restore"}
	if _, err := r.execute(context.Background(), j, step); err == nil {
		t.Fatal("the failed copy passed")
	}
	if record, err := p.Read(j); err != nil || record.Phase != "restoring-files" {
		t.Fatal("the files stage did not record its start", record.Phase, err)
	}
	if _, err := r.execute(context.Background(), j, step); err != nil {
		t.Fatal("the continued paired restore did not resume at its files stage", err)
	}
	record, err := p.Read(j)
	if err != nil || record.Phase != "paired-restored" || *roots != 0 {
		t.Fatal(record.Phase, *roots, err)
	}
	raw, err := os.ReadFile(filepath.Join(p.DataRoot, "ui-data", "image.png"))
	if err != nil || string(raw) != "original-image" {
		t.Fatal("the files were not restored", err)
	}
}
