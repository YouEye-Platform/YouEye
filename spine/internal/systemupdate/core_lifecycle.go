package systemupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"time"
)

const CoreAppLifecycleRoot = "/var/lib/youeye/state/app-updates"

type CoreLifecycleReservation struct {
	Schema         string `json:"schema"`
	RequestID      string `json:"request_id"`
	ManifestSHA256 string `json:"manifest_sha256"`
}

// CoreLifecycleBarrier shares a kernel flock with CP's app/backup/container
// admission. The exclusive lock waits for ordinary work to settle; the durable
// reservation then keeps new work excluded across process loss and reboot.
type CoreLifecycleBarrier struct{ Root string }

// coreLifecycleSettleWait bounds how long a System action that follows admission waits for the lifecycle locks.
// The reservation keeps ordinary work out, but every refused attempt still holds the admission gate and the
// lifecycle lock in shared mode for the moment it takes to read the reservation (the Control Panel's app prober
// does that for every installed app every 30 seconds), and a YouEye Names call holds the lifecycle lock shared
// through one try of one network call, at most its 20 s timeout (it gives way to a waiting update and to a
// reservation, and holds nothing between tries or while it waits for a certificate). A single non-waiting attempt
// loses to any of them.
var coreLifecycleSettleWait = 60 * time.Second

// errCoreLifecycleUnsettled: the bounded wait ended before the lifecycle locks could be taken and the
// reservation confirmed. Nothing was written under the lock by that attempt.
var errCoreLifecycleUnsettled = errors.New("other app or platform work kept the lifecycle lock busy")

func (b CoreLifecycleBarrier) lock() (func(), error) {
	return b.lockMode(syscall.LOCK_EX)
}

func (b CoreLifecycleBarrier) lockMode(mode int) (func(), error) {
	return b.lockFile(context.Background(), "core-lifecycle.flock", mode, false)
}

// The admission gate is held only while acquiring the lifecycle lease. An
// exclusive waiter closes it before draining existing readers, so background
// reconciliation cannot continually overtake a System checkpoint.
func (b CoreLifecycleBarrier) lockFile(ctx context.Context, name string, mode int, wait bool) (func(), error) {
	if !filepath.IsAbs(b.Root) {
		return nil, fmt.Errorf("absolute app lifecycle root required")
	}
	if err := os.MkdirAll(b.Root, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(b.Root)
	if err != nil {
		return nil, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || info.Mode().Perm() != 0700 || int(stat.Uid) != os.Geteuid() {
		return nil, fmt.Errorf("unsafe app lifecycle directory")
	}
	fd, err := syscall.Open(filepath.Join(b.Root, name), syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0600)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), "core-lifecycle.flock")
	info, err = f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	stat, ok = info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Size() != 0 || stat.Nlink != 1 || int(stat.Uid) != os.Geteuid() {
		f.Close()
		return nil, fmt.Errorf("unsafe app lifecycle lock")
	}
	for {
		if err := ctx.Err(); err != nil {
			f.Close()
			return nil, err
		}
		err = syscall.Flock(fd, mode|syscall.LOCK_NB)
		if err == nil {
			break
		}
		if !wait || (!errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN)) {
			f.Close()
			return nil, fmt.Errorf("active app lifecycle work must settle before System activation: %w", err)
		}
		timer := time.NewTimer(25 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			f.Close()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	current, err := os.Lstat(filepath.Join(b.Root, name))
	if err != nil || !os.SameFile(info, current) {
		f.Close()
		return nil, fmt.Errorf("app lifecycle lock changed during admission")
	}
	return func() { _ = syscall.Flock(fd, syscall.LOCK_UN); _ = f.Close() }, nil
}

// ErrCoreLifecycleHeld: ordinary work was refused because a System update, a
// recovery or an independent copy holds the platform. That is the reservation
// doing its work, not a fault; callers that retry (the host-IP check) say so
// instead of reporting an error.
var ErrCoreLifecycleHeld = errors.New("the platform lifecycle is held")

// coreLifecycleHeld is ErrCoreLifecycleHeld under the refusal's own words.
type coreLifecycleHeld string

func (e coreLifecycleHeld) Error() string        { return string(e) }
func (e coreLifecycleHeld) Is(target error) bool { return target == ErrCoreLifecycleHeld }

// AdmitOrdinary is the native counterpart of CP's shared admission. Hold the
// returned lease through the entire asynchronous operation, including cleanup.
func (b CoreLifecycleBarrier) AdmitOrdinary() (func(), error) {
	gate, err := b.lockFile(context.Background(), "core-admission.flock", syscall.LOCK_SH, false)
	if err != nil {
		return nil, err
	}
	defer gate()
	release, err := b.lockMode(syscall.LOCK_SH)
	if err != nil {
		return nil, err
	}
	_, copyErr := b.ReadCopy()
	if !errors.Is(copyErr, os.ErrNotExist) {
		release()
		return nil, coreLifecycleHeld("independent copy owns the platform lifecycle")
	}
	_, err = b.Read()
	if err == nil {
		release()
		return nil, coreLifecycleHeld("System update or recovery owns the platform lifecycle")
	}
	if !errors.Is(err, os.ErrNotExist) {
		// An unreadable reservation refuses work in the same words, and is a fault.
		release()
		return nil, fmt.Errorf("System update or recovery owns the platform lifecycle")
	}
	return release, nil
}

// OrdinaryAdmissionWait is how long AdmitOrdinaryWait keeps trying. It is longer than the 60 seconds for which a
// System update's admission (BeginContext) or settle wait (BeginAdmitted) holds the admission gate while it waits
// for the lifecycle lock.
const OrdinaryAdmissionWait = 90 * time.Second

// ordinaryAdmissionPoll is the pause between two attempts of AdmitOrdinaryWait.
var ordinaryAdmissionPoll = time.Second

// AdmitOrdinaryWait is AdmitOrdinary for a step of an operation that is already running (the archive steps of a
// Control Panel backup or restore). The Control Panel holds the lifecycle lock shared for that operation, so a
// System update asked for meanwhile holds the admission gate exclusively while it waits for that lock, and gives
// up after 60 seconds without a reservation. A step refused in that window would fail the whole operation midway.
// So when the only refusal is a busy lock, this tries again every second, for at most wait or until ctx ends, and
// holds no lock between attempts. A reservation (System update, recovery, independent copy) refuses as soon as it
// is read, as does any fault. It is read only once both locks were got, so while its owner still holds the gate or
// the lifecycle lock exclusively the step sees a busy lock and keeps trying: the refusal can come up to wait
// later, or, when wait runs out first, as the busy lock's error.
func (b CoreLifecycleBarrier) AdmitOrdinaryWait(ctx context.Context, wait time.Duration) (func(), error) {
	deadline := time.Now().Add(wait)
	for {
		release, err := b.AdmitOrdinary()
		if err == nil || (!errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN)) {
			return release, err
		}
		if !time.Now().Add(ordinaryAdmissionPoll).Before(deadline) {
			return nil, err
		}
		timer := time.NewTimer(ordinaryAdmissionPoll)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, fmt.Errorf("%w: %w", err, ctx.Err())
		case <-timer.C:
		}
	}
}

func (b CoreLifecycleBarrier) Read() (CoreLifecycleReservation, error) {
	var r CoreLifecycleReservation
	raw, err := ReadCoreState(filepath.Join(b.Root, "core-reservation.json"), 4096)
	if err != nil {
		return r, err
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return r, err
	}
	if r.Schema != "youeye.core-lifecycle.v1" || !coreRequestPattern.MatchString(r.RequestID) || !validSHA256(r.ManifestSHA256) {
		return r, fmt.Errorf("invalid System lifecycle reservation")
	}
	return r, nil
}

func (b CoreLifecycleBarrier) Begin(j CoreJournal) error {
	return b.begin(context.Background(), j, false, nil)
}

// BeginContext bounds native admission even if its caller has no deadline.
// Authorization is repeated under exclusive admission, immediately before the
// durable reservation. Cancellation never clears another owner's reservation.
func (b CoreLifecycleBarrier) BeginContext(ctx context.Context, j CoreJournal, authorize func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	return b.begin(ctx, j, true, authorize)
}

// BeginAdmitted is Begin for the child of an action whose coordinator already took the reservation at admission
// (checkpoint, recovery-fence): it confirms that reservation under the exclusive locks, waiting a bounded time
// for them instead of failing on the first busy attempt. When the wait ends first it returns
// errCoreLifecycleUnsettled; this call has then written nothing (begin writes the reservation as its last
// statement, after its last context check).
func (b CoreLifecycleBarrier) BeginAdmitted(ctx context.Context, j CoreJournal) error {
	ctx, cancel := context.WithTimeout(ctx, coreLifecycleSettleWait)
	defer cancel()
	err := b.begin(ctx, j, true, nil)
	if err != nil && (errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)) {
		return fmt.Errorf("%w for %s: %w", errCoreLifecycleUnsettled, coreLifecycleSettleWait, err)
	}
	return err
}

func (b CoreLifecycleBarrier) begin(ctx context.Context, j CoreJournal, wait bool, authorize func(context.Context) error) error {
	if !coreRequestPattern.MatchString(j.RequestID) || !validSHA256(j.ManifestSHA256) {
		return fmt.Errorf("exact core lifecycle identity required")
	}
	gate, err := b.lockFile(ctx, "core-admission.flock", syscall.LOCK_EX, wait)
	if err != nil {
		return err
	}
	defer gate()
	unlock, err := b.lockFile(ctx, "core-lifecycle.flock", syscall.LOCK_EX, wait)
	if err != nil {
		return err
	}
	defer unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if authorize != nil {
		if err := authorize(ctx); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := b.ReadCopy(); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("independent copy owns the platform lifecycle")
	}
	want := CoreLifecycleReservation{Schema: "youeye.core-lifecycle.v1", RequestID: j.RequestID, ManifestSHA256: j.ManifestSHA256}
	old, err := b.Read()
	if err == nil {
		if old != want {
			return fmt.Errorf("another System transaction owns the platform lifecycle")
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := b.checkQuiescent(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	raw, err := json.Marshal(want)
	if err != nil {
		return err
	}
	return atomicWrite(filepath.Join(b.Root, "core-reservation.json"), raw, 0600)
}

func (b CoreLifecycleBarrier) checkNativeMaintenance() error {
	// Browser setup/restore holds shared admission while live. A process loss
	// leaves this protected operation marker until that exact work settles.
	if _, err := ReadCoreState(filepath.Join(b.Root, "setup-operation.json"), 4096); err == nil {
		return fmt.Errorf("unfinished setup or restore must be reconciled before System activation")
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("setup lifecycle state is unreadable: %w", err)
	}

	// Interrupted container changes remain owned after their process disappears.
	dir := filepath.Join(filepath.Dir(b.Root), "container-maintenance", "operations")
	entries, err := os.ReadDir(dir)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := ReadCoreState(filepath.Join(dir, entry.Name()), 1<<20)
		if err != nil {
			return err
		}
		var r struct {
			Schema      string `json:"schema"`
			State       string `json:"state"`
			CompletedAt string `json:"completedAt"`
		}
		if json.Unmarshal(raw, &r) != nil || r.Schema != "youeye.container-maintenance/1" || r.State != "completed" || r.CompletedAt == "" {
			return fmt.Errorf("unfinished container maintenance must be reconciled before System activation")
		}
	}
	// The native backup pipeline holds shared admission while live. Its durable
	// nonterminal/failed status must also be reconciled after process loss.
	raw, err := ReadCoreState(filepath.Join(filepath.Dir(filepath.Dir(b.Root)), "backup-status.json"), 1<<20)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var status struct {
		Status string `json:"status"`
	}
	if json.Unmarshal(raw, &status) != nil || (status.Status != "idle" && status.Status != "completed") {
		return fmt.Errorf("native backup requires settlement before System activation")
	}
	return nil
}

// ReleaseCommitted accepts only the coordinator's exact independently read
// committed receipt. No PID expiry or force flag can release a reservation.
func (b CoreLifecycleBarrier) ReleaseCommitted(m CoreManager, requestID string) error {
	return b.releaseCompleted(m, requestID, false)
}

// ReleaseRecovered never clears the hold merely because rollback was requested.
// Native paired restore, host recovery and authenticated health must all pass,
// and the exact previous machine receipt must remain installed.
func (b CoreLifecycleBarrier) ReleaseRecovered(m CoreManager, requestID string) error {
	return b.releaseCompleted(m, requestID, true)
}

func (b CoreLifecycleBarrier) releaseCompleted(m CoreManager, requestID string, recovered bool) error {
	// Wait out ordinary readers, as ReleaseRefusedCheckpoint does: the Control Panel runs again by now, and each
	// of its refused attempts holds the lock for a moment. A failure here would leave the finished request's
	// reservation in place, with app work refused until someone resumes the request.
	ctx, cancel := context.WithTimeout(context.Background(), coreLifecycleSettleWait)
	defer cancel()
	unlock, err := b.lockFile(ctx, "core-lifecycle.flock", syscall.LOCK_EX, true)
	if err != nil {
		return err
	}
	defer unlock()
	r, err := b.Read()
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	j, err := m.Read()
	if err != nil {
		return err
	}
	receipt, err := m.ReadReceipt()
	if err != nil {
		return err
	}
	complete := j.Phase == "committed" && receipt.ManifestSHA256 == j.ManifestSHA256 && receipt.Machine == j.Previous.Machine
	if recovered {
		complete = j.Phase == "rolled-back" && reflect.DeepEqual(receipt, j.Previous)
	}
	if r.RequestID != requestID || j.RequestID != requestID || r.ManifestSHA256 != j.ManifestSHA256 || !complete {
		return fmt.Errorf("System lifecycle is not verifiably committed")
	}
	if err := os.Remove(filepath.Join(b.Root, "core-reservation.json")); err != nil {
		return err
	}
	return syncDirectory(b.Root)
}

// ReleaseRefusedCheckpoint releases the hold of a request whose checkpoint had no effect: refused in its read-only
// preflight (failed), or never launched because its admission did not end in a launch (started). The caller (native
// cancellation) has verified that and that no checkpoint record exists; this checks the coordinator's published
// cancel intent, the checkpoint step and the unchanged installed receipt under the lifecycle lock. Only this
// request's own reservation is removed; a missing one is already released.
func (b CoreLifecycleBarrier) ReleaseRefusedCheckpoint(ctx context.Context, m CoreManager, requestID string) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	// Wait out ordinary readers: they only check the reservation and leave.
	unlock, err := b.lockFile(ctx, "core-lifecycle.flock", syscall.LOCK_EX, true)
	if err != nil {
		return err
	}
	defer unlock()
	r, err := b.Read()
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	j, err := m.Read()
	if err != nil {
		return err
	}
	receipt, err := m.ReadReceipt()
	if err != nil {
		return err
	}
	refused := false
	for _, step := range j.Steps {
		refused = refused || (step.Name == "checkpoint" && (step.State == "failed" || step.State == "started"))
	}
	if r.RequestID != requestID || j.RequestID != requestID || r.ManifestSHA256 != j.ManifestSHA256 || j.Phase != "cancelling" || !refused || !corePreparationOnly(j) || !reflect.DeepEqual(receipt, j.Previous) {
		return fmt.Errorf("System lifecycle is not a verified refused checkpoint")
	}
	if err := os.Remove(filepath.Join(b.Root, "core-reservation.json")); err != nil {
		return err
	}
	return syncDirectory(b.Root)
}

// LastAppUpdateFinished is when the latest finished app update in the Control Panel's records finished (its last
// write: a commit, a verified rollback or the cleanup after them), and which app it was. A zero time: none finished.
// The nightly System job waits a while after it (an app's containers still start after its update committed).
func (b CoreLifecycleBarrier) LastAppUpdateFinished() (time.Time, string, error) {
	var latest time.Time
	app := ""
	entries, err := os.ReadDir(filepath.Join(b.Root, "operations"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return latest, app, err
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := ReadCoreState(filepath.Join(b.Root, "operations", entry.Name()), 4<<20)
		if err != nil {
			return latest, app, err
		}
		var record struct {
			AppID     string `json:"appId"`
			UpdatedAt string `json:"updatedAt"`
			Commit    *struct {
				VerifiedAt string `json:"verifiedAt"`
			} `json:"commit"`
			RollbackVerifiedAt string `json:"rollbackVerifiedAt"`
		}
		if err := json.Unmarshal(raw, &record); err != nil {
			return latest, app, err
		}
		times := []string{record.UpdatedAt, record.RollbackVerifiedAt}
		if record.Commit != nil {
			times = append(times, record.Commit.VerifiedAt)
		}
		for _, value := range times {
			if at, err := time.Parse(time.RFC3339Nano, value); err == nil && at.After(latest) {
				latest, app = at, record.AppID
			}
		}
	}
	return latest, app, nil
}

// CoreProviderSettledNow reports whether Incus runs no operation at this moment (errCoreProviderUnsettled when one
// runs), without waiting.
func CoreProviderSettledNow(ctx context.Context) error {
	return NativeCoreCheckpoint{}.providerSettledOnce(ctx)
}

// IsCoreProviderUnsettled: the error says that an Incus operation runs (not that Incus could not be asked).
func IsCoreProviderUnsettled(err error) bool { return errors.Is(err, errCoreProviderUnsettled) }

// Quiescent reports, without taking any lock, what would make a System checkpoint refuse now: setup or restore,
// container maintenance or an app update that has not settled, or a backup whose status is not settled. The nightly
// System job asks it before it starts, so that a night with such work waits instead of failing a checkpoint.
func (b CoreLifecycleBarrier) Quiescent() error { return b.checkQuiescent() }

func (b CoreLifecycleBarrier) checkQuiescent() error {
	if err := b.checkNativeMaintenance(); err != nil {
		return err
	}
	// No app process may be active now. An app update whose data is still in flight (not committed, not a verified
	// rollback) reserves its data, even after a crash released every OS lock. A committed or verified rolled-back
	// update has settled data: only its reopen and cleanup remain, which the Control Panel finishes at its next start,
	// so it must not block the System update that may be needed to finish it (a stuck reopen on 0.6.8 and earlier).
	entries, err := os.ReadDir(filepath.Join(b.Root, "operations"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := ReadCoreState(filepath.Join(b.Root, "operations", entry.Name()), 4<<20)
		if err != nil {
			return err
		}
		var record struct {
			Schema          string `json:"schema"`
			Phase           string `json:"phase"`
			CleanupComplete bool   `json:"cleanupComplete"`
			Commit          *struct {
				VerifiedAt string `json:"verifiedAt"`
			} `json:"commit"`
			RollbackVerifiedAt string `json:"rollbackVerifiedAt"`
			RemovalRequestedAt string `json:"removalRequestedAt"`
			EndedByRemovalAt   string `json:"endedByRemovalAt"`
		}
		if err := json.Unmarshal(raw, &record); err != nil {
			return err
		}
		settled := (record.Commit != nil && record.Commit.VerifiedAt != "") || record.RollbackVerifiedAt != ""
		// A removal can supersede even a committed or rolled-back update.
		// Its own writes stay in flight until the removal receipt closes.
		if record.RemovalRequestedAt != "" || record.EndedByRemovalAt != "" {
			settled = record.CleanupComplete && record.Phase == "cleanup" && record.EndedByRemovalAt != ""
		}
		if record.Schema != "youeye.app-update.v1" || !settled {
			return fmt.Errorf("unfinished app update must complete recovery before System activation")
		}
	}
	return nil
}
