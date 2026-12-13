package systemupdate

import (
	"context"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"syscall"
)

// CheckCompleteCapacity observes one combined staging/checkpoint/recovery budget
// before maintenance. All pools and Data must each cover it: their advertised
// free bytes may share backing storage and cannot be added together. Capture
// methods still recheck after writer closure; this is not a space reservation.
func (p NativeCoreCheckpoint) CheckCompleteCapacity(ctx context.Context, inventory CoreCheckpointInventory) (int64, error) {
	// The core parts' new containers are clones of images loaded before (verify-members): a margin covers them.
	var extra int64 = 256 << 20
	databases, err := p.inspectDatabaseSizes(ctx)
	if err != nil {
		return 0, err
	}
	for _, db := range databases {
		extra += db.SizeBytes*4 + (128 << 20)
	}
	// Current UI files, including schema receipts, must fit a portable paired
	// restore without deleting the live tree first. Other authority files are
	// preserved in place and roots have their own full-copy allowance below.
	portable, err := coreDataTreeBytes(filepath.Join(p.DataRoot, "ui-data"))
	if err != nil {
		return 0, err
	}
	if portable > (math.MaxInt64-extra)/2 {
		return 0, fmt.Errorf("core data budget overflow")
	}
	extra += portable * 2
	required := extra
	available := p.AvailableDataBytes
	if available == nil {
		available = filesystemAvailableBytes
	}
	free, err := available(p.DataRoot)
	if err != nil {
		return 0, err
	}
	if free < uint64(required) {
		return 0, fmt.Errorf("insufficient combined Data checkpoint/staging/recovery capacity")
	}
	return required, nil
}

func coreDataTreeBytes(root string) (int64, error) {
	info, err := os.Lstat(root)
	if os.IsNotExist(err) {
		return 0, nil
	}
	if err != nil || !info.IsDir() {
		return 0, fmt.Errorf("portable core data root is not a plain directory")
	}
	original, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, fmt.Errorf("portable core data identity unavailable")
	}
	var total int64
	count := 0
	err = filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		count++
		if count > 500000 {
			return fmt.Errorf("portable core data exceeds entry bound")
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Dev != original.Dev || (!info.IsDir() && !info.Mode().IsRegular()) || info.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 {
			return fmt.Errorf("unsupported portable core data or nested mount")
		}
		size := int64(4096)
		if info.Size() > size {
			size = info.Size()
		}
		if size > 64<<30 || total > (64<<30)-size {
			return fmt.Errorf("portable core data exceeds byte bound")
		}
		total += size
		return nil
	})
	return total, err
}

// coreCheckpointPreflightRefused marks a checkpoint that ended in its read-only preflight. It is set only below,
// before Quiesce is called, so it proves that no ingress gate, power hold, stop or snapshot was made.
const coreCheckpointPreflightRefused = "checkpoint_preflight_refused"

// coreCheckpointPreflightFailure turns a refused checkpoint preflight into a definite failure with no effect. The
// preflight only reads; the lifecycle reservation taken at admission is its one effect. "unknown" here would hold
// the box in needs-recovery for good (an unknown step is never re-run), and paired recovery would run the same
// refused inspection in its fence. The coordinator instead ends the request through verified cancellation, which
// also releases the reservation (CoreManager.Cancel, NativeCoreRuntime's CancelPreparationAction).
func coreCheckpointPreflightFailure(err error) CoreActionObservation {
	msg := err.Error()
	if len(msg) > 1024 {
		msg = msg[:1024] + "…"
	}
	return CoreActionObservation{State: "failed", Stage: "execute", Code: coreCheckpointPreflightRefused, EffectState: "not-started",
		Evidence: "checkpoint preflight refused before any writer was stopped: " + msg}
}

// coreCheckpointQuiesceFailure: the checkpoint stopped at a native command after it began closing writers (the
// ingress gate, a hold, a stop). The child knows the cause, so the step ends failed, not uncertain: the coordinator
// recovers at once, and the recovery fence closes the rest (it may run the command again) before the box reopens on
// the installed release. The evidence names the command; what it printed is in the journal.
func coreCheckpointQuiesceFailure(err error) CoreActionObservation {
	msg := err.Error()
	if len(msg) > 1024 {
		msg = msg[:1024] + "…"
	}
	return CoreActionObservation{State: "failed", Stage: "execute", Code: "native_action_failed", EffectState: "started",
		Evidence: "checkpoint stopped while closing writers: " + msg + "; recovery closes the rest and reopens the installed release"}
}

// PreflightCheckpoint runs after lifecycle admission but before closing ingress
// or stopping writers. It checks the target cache/member authority, that
// verify-members loaded the parts' images (its image record), and the capacity
// for the paired checkpoint. What the installed parts run is never judged here:
// they are about to be replaced or kept as they are.
func (s NativeCoreServices) PreflightCheckpoint(ctx context.Context, request string) (CoreCheckpointInventory, int64, error) {
	var empty CoreCheckpointInventory
	m := CoreManager{Root: s.Checkpoint.Root}
	j, err := m.Read()
	if err != nil || j.RequestID != request || j.Phase != "applying" {
		return empty, 0, fmt.Errorf("active native checkpoint required")
	}
	active := false
	for _, step := range j.Steps {
		if step.Name == "checkpoint" && step.State == "started" {
			active = true
		}
	}
	if !active {
		return empty, 0, fmt.Errorf("coordinator has not requested checkpoint")
	}
	receipt, err := m.ReadReceipt()
	if err != nil || !reflect.DeepEqual(receipt, j.Previous) {
		return empty, 0, fmt.Errorf("checkpoint baseline changed")
	}
	if _, _, err = m.Selection(j.ManifestSHA256); err != nil {
		return empty, 0, err
	}
	inventory, err := s.Checkpoint.Inspect(ctx, j)
	if err != nil {
		return empty, 0, err
	}
	// The parts' images were loaded in verify-members: a missing record means it did not finish.
	if _, err = readCoreImageRecord(s.Checkpoint.Root, j); err != nil {
		return empty, 0, err
	}
	required, err := s.Checkpoint.CheckCompleteCapacity(ctx, inventory)
	return inventory, required, err
}
