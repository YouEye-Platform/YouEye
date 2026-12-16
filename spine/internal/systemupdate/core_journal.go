package systemupdate

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
)

const CoreJournalSchema = "youeye.core-update.journal.v1"

var coreRequestPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

type CoreReceipt struct {
	Machine        CoreMachineIdentity      `json:"machine"`
	Evidence       string                   `json:"evidence"`
	ManifestSHA256 string                   `json:"manifest_sha256"`
	Release        releasecache.CoreRelease `json:"release"`
	AcceptedAt     string                   `json:"accepted_at"`
}

type CoreStep struct {
	Name      string `json:"name"`
	RequestID string `json:"request_id"`
	State     string `json:"state"`
	Evidence  string `json:"evidence,omitempty"`
}

type CoreJournal struct {
	MetadataOnly    bool                     `json:"metadata_only,omitempty"`
	RecoverySteps   []CoreStep               `json:"recovery_steps,omitempty"`
	NoOp            bool                     `json:"no_op,omitempty"`
	Schema          string                   `json:"schema"`
	RequestID       string                   `json:"request_id"`
	ManifestSHA256  string                   `json:"manifest_sha256"`
	Target          releasecache.CoreRelease `json:"target"`
	Previous        CoreReceipt              `json:"previous"`
	Phase           string                   `json:"phase"`
	RestartRequired bool                     `json:"restart_required"`
	// SpineChanged: the release selects another Spine. Without a host change
	// it is applied as a trial without reboot (apply-spine); with one, the new
	// slot boots with it.
	SpineChanged bool `json:"spine_changed,omitempty"`
	// PostgresMove: the graph has move-postgres after apply-cp (the target
	// release's Control Panel moves the system database to its newest
	// PostgreSQL major, or keeps it) and recovery-postgres before
	// recovery-paired-restore. Set at staging by every Spine that has the step,
	// for service and host requests; a journal without it keeps the graph it
	// was staged with. Every later Spine must read it and keep both steps.
	PostgresMove        bool       `json:"postgres_move,omitempty"`
	ActivationRequested bool       `json:"activation_requested"`
	Steps               []CoreStep `json:"steps"`
	Error               string     `json:"error,omitempty"`
	UpdatedAt           string     `json:"updated_at"`
}

// CoreActionObservation must come from the action's durable owner journal.
// Unknown is not absent and can never justify repeating a migration or effect.
type CoreActionObservation struct {
	State       string // absent, running, succeeded, failed, unknown
	Evidence    string
	Stage       string `json:",omitempty"`
	Code        string `json:",omitempty"`
	EffectState string `json:",omitempty"` // not-started, started; absent means unknown
}

// CoreExecutor connects the host journal to existing host/CP/UI lifecycles.
// Authorize verifies scoped signatures, current source policy/revocation,
// compatibility and exact hardware before every advance. The activation flag
// additionally enforces freshness policy for a staged release awaiting restart.
// Start/Observe bind the stable action RequestID to exact frozen inputs. They
// must not re-resolve latest, manufacture receipt evidence or replay effects.
type CoreExecutor interface {
	Authorize(context.Context, CoreJournal, bool) error
	Start(context.Context, CoreJournal, CoreStep) (CoreActionObservation, error)
	Observe(context.Context, CoreJournal, CoreStep) (CoreActionObservation, error)
}

type CorePreparationCanceller interface {
	CancelPreparation(context.Context, CoreJournal) error
}

// CoreCheckpointRefusalVerifier proves that a checkpoint step touched no writer, ingress or snapshot: a failed one
// ended in its read-only preflight, and a started one never got past its admission (the lifecycle locks stayed
// busy, or the coordinator was lost while it waited), so no child was launched. Only then may the request end by
// cancellation instead of recovery.
type CoreCheckpointRefusalVerifier interface {
	VerifyCheckpointRefusal(context.Context, CoreJournal) error
}

// corePreparationOnly: no step past preparation has started, except the checkpoint itself (recorded "failed", or
// "started" when its admission never ended in a launch). Cancellation publishes "cancelling" over such a checkpoint
// only after CoreCheckpointRefusalVerifier passed, so native cancellation guards (which all require that phase)
// use this instead of rejecting every non-pending checkpoint.
func corePreparationOnly(j CoreJournal) bool {
	if len(j.RecoverySteps) > 0 {
		return false
	}
	for _, step := range j.Steps {
		if step.State == "pending" || step.Name == "verify-members" || step.Name == "stage-host" || (step.Name == "checkpoint" && (step.State == "failed" || step.State == "started")) {
			continue
		}
		return false
	}
	return true
}

type CoreManager struct {
	Root     string
	Executor CoreExecutor
	Now      func() time.Time
	// YieldAfterSpine makes Advance return once it has recorded apply-spine as
	// succeeded, before it starts the next step. The journal is the same as if
	// the coordinator had been lost at that point; the next Advance (by this or
	// another process) continues with the next step. The continuation command
	// uses the pause to hand the rest of the request to the new Spine.
	YieldAfterSpine bool
}

func (m CoreManager) now() string {
	if m.Now != nil {
		return m.Now().UTC().Format(time.RFC3339Nano)
	}
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func (m CoreManager) lockCore() (func(), error) {
	unlock, err := m.lockCoreRaw()
	if err != nil {
		return nil, err
	}
	if err := m.requireNoCopy(); err != nil {
		unlock()
		return nil, err
	}
	return unlock, nil
}

// requireNoCopy: no independent copy owns the platform or this installation.
// Called with the coordinator lock held.
func (m CoreManager) requireNoCopy() error {
	if m.Root == CoreStatePath {
		if _, err := (CoreLifecycleBarrier{Root: CoreAppLifecycleRoot}).ReadCopy(); !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("independent copy owns the platform lifecycle")
		}
	}
	copy, err := m.readCopy()
	if (err == nil && copy.Phase != "committed") || (err != nil && !errors.Is(err, os.ErrNotExist)) {
		return fmt.Errorf("independent copy preparation owns this installation")
	}
	return nil
}
func (m CoreManager) lockCoreRaw() (func(), error) {
	_, unlock, err := m.lockCoreFile(false)
	return unlock, err
}

// corePruningMark is what the coordinator lock file holds while its holder is
// PruneFinished. The file is empty at every other time.
const corePruningMark = "pruning\n"

// ErrCorePruning: the coordinator lock is held by PruneFinished, which removes
// one finished request per hold. The caller can try again in a moment.
var ErrCorePruning = errors.New("old checkpoints of finished System updates are being removed; try again in a minute")

// A holder that is the pruning writes its mark right after it has taken the
// lock. Whoever finds the lock busy and the file still empty in that moment
// looks again, coreLockLooks times in all, coreLockLookPause apart, before it
// says "already running".
var (
	coreLockLooks     = 6
	coreLockLookPause = 10 * time.Millisecond
)

// pruneYieldPath is the file that asks a running PruneFinished to stop after
// the request it is removing: whoever wanted the coordinator lock and found
// the pruning holding it leaves it there (lockCoreFile). The pruning looks for
// it between two holds. Its content means nothing.
func (m CoreManager) pruneYieldPath() string { return filepath.Join(m.Root, "lock.wanted") }

// pruneYieldAsked: somebody waits for the coordinator lock.
func (m CoreManager) pruneYieldAsked() bool {
	_, err := os.Lstat(m.pruneYieldPath())
	return err == nil
}

// lockCoreFile takes the coordinator lock without waiting. forPrune is the
// pruning asking: it never asks itself to yield.
func (m CoreManager) lockCoreFile(forPrune bool) (*os.File, func(), error) {
	if !filepath.IsAbs(m.Root) {
		return nil, nil, fmt.Errorf("core updater requires an absolute protected state directory")
	}
	if err := os.MkdirAll(m.Root, 0700); err != nil {
		return nil, nil, err
	}
	f, err := os.OpenFile(filepath.Join(m.Root, "lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, nil, err
	}
	for look := 1; ; look++ {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			break
		}
		// Say what holds it when that is the pruning: "already running" sent the
		// owner looking for an update that does not exist.
		mark := make([]byte, len(corePruningMark))
		n, _ := f.ReadAt(mark, 0)
		if string(mark[:n]) == corePruningMark {
			f.Close()
			if !forPrune {
				// The pruning stops after the request it is at, so the next try gets in.
				_ = atomicWrite(m.pruneYieldPath(), []byte("wanted\n"), 0600)
			}
			return nil, nil, fmt.Errorf("core update cannot start yet: %w", ErrCorePruning)
		}
		// No mark: a coordinator, or the pruning between taking the lock and
		// writing its mark. Until 0.6.15 the second was answered "already running".
		if look >= coreLockLooks {
			f.Close()
			return nil, nil, fmt.Errorf("core update is already running: %w", err)
		}
		time.Sleep(coreLockLookPause)
	}
	if !forPrune {
		// A pruning that was killed left its mark: this holder is not pruning.
		if info, err := f.Stat(); err == nil && info.Size() != 0 {
			_ = f.Truncate(0)
		}
		// Whoever asked the pruning to yield has the lock now, or gave up.
		_ = os.Remove(m.pruneYieldPath())
	}
	return f, func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN); _ = f.Close() }, nil
}

// lockCoreForPrune is lockCore for PruneFinished: while it is held, everyone
// who finds the lock busy is told that it is the pruning (ErrCorePruning) and
// leaves a request to yield. first is the first hold of a run: it forgets a
// request to yield that an earlier run left (nobody can have asked this run
// yet: the mark is written after it).
func (m CoreManager) lockCoreForPrune(first bool) (func(), error) {
	f, unlock, err := m.lockCoreFile(true)
	if err != nil {
		return nil, err
	}
	if first {
		_ = os.Remove(m.pruneYieldPath())
	}
	// The mark comes first: the moment in which the lock is held without it is
	// as short as it can be.
	if _, err := f.WriteAt([]byte(corePruningMark), 0); err != nil {
		_ = f.Truncate(0)
		unlock()
		return nil, err
	}
	release := func() { _ = f.Truncate(0); unlock() }
	if err := m.requireNoCopy(); err != nil {
		release()
		return nil, err
	}
	return release, nil
}

func (m CoreManager) saveCore(j *CoreJournal) error {
	j.UpdatedAt = m.now()
	raw, err := json.Marshal(j)
	if err != nil {
		return err
	}
	return atomicWrite(filepath.Join(m.Root, "journal.json"), append(raw, '\n'), 0600)
}

func (m CoreManager) Read() (CoreJournal, error) {
	return m.readCoreJournal(filepath.Join(m.Root, "journal.json"))
}

func (m CoreManager) requestPath(requestID string) string {
	return filepath.Join(m.Root, "requests", fmt.Sprintf("%x.json", sha256.Sum256([]byte(requestID))))
}

// ReadRequest preserves idempotency across later completed transactions. An
// earlier acknowledged request must never become a fresh migration attempt.
func (m CoreManager) ReadRequest(requestID string) (CoreJournal, error) {
	if !coreRequestPattern.MatchString(requestID) {
		return CoreJournal{}, fmt.Errorf("invalid core request ID")
	}
	current, err := m.Read()
	if err == nil && current.RequestID == requestID {
		return current, nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return current, err
	}
	retained, err := m.readCoreJournal(m.requestPath(requestID))
	if err == nil && retained.RequestID != requestID {
		return retained, fmt.Errorf("retained core request identity differs")
	}
	return retained, err
}

func (m CoreManager) readCoreJournal(path string) (CoreJournal, error) {
	var j CoreJournal
	raw, err := ReadCoreState(path, 4<<20)
	if err != nil {
		return j, err
	}
	if err := json.Unmarshal(raw, &j); err != nil {
		return j, err
	}
	if j.Schema != CoreJournalSchema || !coreRequestPattern.MatchString(j.RequestID) || !validSHA256(j.ManifestSHA256) {
		return j, fmt.Errorf("invalid core update journal")
	}
	if err := j.Target.Validate(); err != nil {
		return j, err
	}
	if err := validateCoreSteps(j); err != nil {
		return j, err
	}
	frozen, err := ReadCoreState(filepath.Join(m.Root, "targets", j.ManifestSHA256+".json"), 1<<20)
	if err != nil {
		return j, fmt.Errorf("existing core journal has unavailable frozen input: %v", err)
	}
	target, digest, err := releasecache.ParseCoreRelease(frozen)
	if err != nil || digest != j.ManifestSHA256 || !reflect.DeepEqual(target, j.Target) {
		return j, fmt.Errorf("frozen core target differs from journal")
	}
	return j, nil
}

func coreStepNames(restart, spine bool) []string {
	return coreStepNamesWith(restart, spine, false)
}

// coreStepNamesWith is the apply graph. postgres puts move-postgres right
// after apply-cp: the target release's Control Panel, just started and its
// schema done, moves the system database while every other writer is still
// held by the checkpoint.
func coreStepNamesWith(restart, spine, postgres bool) []string {
	names := []string{"verify-members"}
	if restart {
		names = append(names, "stage-host")
	}
	// Capture paired state only when activation is requested, not days before
	// a staged host restart while the owner is still changing live data.
	names = append(names, "checkpoint")
	if restart {
		names = append(names, "activate-host", "host-health")
	} else if spine {
		names = append(names, "apply-spine")
	}
	names = append(names, "apply-cp")
	if postgres {
		names = append(names, "move-postgres")
	}
	names = append(names, "apply-ui", "authenticated-health")
	if restart {
		names = append(names, "commit-host")
	}
	return names
}

func coreJournalStepNames(j CoreJournal) []string {
	if j.NoOp || j.MetadataOnly {
		return []string{"verify-members", "authenticated-health"}
	}
	return coreStepNamesWith(j.RestartRequired, j.SpineChanged, j.PostgresMove)
}

// A promoted assembly may change its release/source/channel identity, but not
// any signed payload, dependency or reader/schema requirement. Original member
// identities remain intact. Authority is independently rechecked at each step.
// sameCorePayloads: the same files and compatibility, wherever the files live
// (a promoted document of the same build names other releases for them).
func sameCorePayloads(previous, target releasecache.CoreRelease) bool {
	return previous.PayloadSHA256() == target.PayloadSHA256()
}

// CoreRequestMovesPostgres says whether a request from the installed release
// to target has the move-postgres step: the target's Control Panel then moves
// the system database to its newest PostgreSQL, or keeps it when that is not
// due. A request that installs nothing (the same document, or a promotion with
// the same payloads) has no step. The update check reports it, so the offer
// says the database moves only when it can.
func CoreRequestMovesPostgres(installed CoreReceipt, target releasecache.CoreRelease, digest string) bool {
	return installed.ManifestSHA256 != digest && !sameCorePayloads(installed.Release, target)
}

func validateCoreSteps(j CoreJournal) error {
	names := coreJournalStepNames(j)
	if j.NoOp && (j.ManifestSHA256 != j.Previous.ManifestSHA256 || !reflect.DeepEqual(j.Target, j.Previous.Release) || j.RestartRequired) {
		return fmt.Errorf("invalid no-op core selection")
	}
	if j.MetadataOnly && (j.NoOp || j.ManifestSHA256 == j.Previous.ManifestSHA256 || j.RestartRequired || !sameCorePayloads(j.Previous.Release, j.Target)) {
		return fmt.Errorf("invalid metadata-only core selection")
	}
	if j.PostgresMove && (j.NoOp || j.MetadataOnly) {
		return fmt.Errorf("a core selection that installs nothing cannot move the database")
	}
	if len(names) != len(j.Steps) {
		return fmt.Errorf("core journal step graph changed")
	}
	unfinished := false
	for i, step := range j.Steps {
		if step.Name != names[i] || step.RequestID != j.RequestID+"/"+names[i] {
			return fmt.Errorf("core action identity differs from frozen graph")
		}
		if unfinished && step.State != "pending" {
			return fmt.Errorf("core action advanced before its dependency")
		}
		switch step.State {
		case "succeeded":
			if step.Evidence == "" {
				return fmt.Errorf("core action lacks acceptance evidence")
			}
		case "pending", "started", "failed":
			unfinished = true
		default:
			return fmt.Errorf("unknown core action state")
		}
	}
	switch j.Phase {
	case "prepared", "applying", "needs-recovery", "cancelling", "cancelled", "recovering", "rolled-back":
	case "awaiting-restart":
		if !j.RestartRequired || j.ActivationRequested {
			return fmt.Errorf("invalid pending restart state")
		}
	case "committed":
		if unfinished {
			return fmt.Errorf("committed core has unfinished actions")
		}
	default:
		return fmt.Errorf("unknown core journal phase")
	}
	return validateCoreRecovery(j)
}

func (m CoreManager) ReadReceipt() (CoreReceipt, error) {
	var receipt CoreReceipt
	raw, err := ReadCoreState(filepath.Join(m.Root, "committed.json"), 2<<20)
	if err != nil {
		return receipt, err
	}
	if err := json.Unmarshal(raw, &receipt); err != nil {
		return receipt, err
	}
	if !validSHA256(receipt.ManifestSHA256) || receipt.AcceptedAt == "" || receipt.Evidence == "" || receipt.Machine.Validate() != nil {
		return receipt, fmt.Errorf("invalid committed core receipt")
	}
	if err := receipt.Release.Validate(); err != nil {
		return receipt, err
	}
	frozen, err := ReadCoreState(filepath.Join(m.Root, "targets", receipt.ManifestSHA256+".json"), 1<<20)
	if err != nil {
		return receipt, fmt.Errorf("existing core receipt has unavailable frozen input: %v", err)
	}
	r, digest, err := releasecache.ParseCoreRelease(frozen)
	if err != nil || digest != receipt.ManifestSHA256 || !reflect.DeepEqual(r, receipt.Release) {
		return receipt, fmt.Errorf("committed core receipt differs from retained selection")
	}
	return receipt, nil
}

// Prepare accepts a signature-verified manifest, then revalidates it through
// the real scoped executor. It never changes the committed release receipt.
func (m CoreManager) Prepare(ctx context.Context, requestID string, raw []byte, expectedSHA256 string) (CoreJournal, error) {
	if m.Executor == nil {
		return CoreJournal{}, fmt.Errorf("native lifecycle executor required")
	}
	unlock, err := m.lockCore()
	if err != nil {
		return CoreJournal{}, err
	}
	defer unlock()
	if !coreRequestPattern.MatchString(requestID) {
		return CoreJournal{}, fmt.Errorf("stable update request ID required")
	}
	target, digest, err := releasecache.ParseCoreRelease(raw)
	if err != nil {
		return CoreJournal{}, err
	}
	if !validSHA256(expectedSHA256) || expectedSHA256 != digest {
		return CoreJournal{}, fmt.Errorf("exact core manifest digest mismatch")
	}
	retained, retainedErr := m.ReadRequest(requestID)
	if retainedErr == nil {
		if retained.ManifestSHA256 != digest {
			return retained, fmt.Errorf("request ID is permanently bound to another manifest")
		}
		return retained, nil
	}
	if !errors.Is(retainedErr, os.ErrNotExist) {
		return retained, retainedErr
	}
	old, err := m.Read()
	if err == nil {
		if old.RequestID == requestID {
			if old.ManifestSHA256 != digest {
				return old, fmt.Errorf("request ID is bound to another manifest")
			}
			return old, nil
		}
		if old.Phase != "committed" && old.Phase != "cancelled" && old.Phase != "rolled-back" {
			return old, fmt.Errorf("another unfinished core update owns the lifecycle")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return old, err
	}
	// A change of the box's network setting moves the address the update
	// binds to: it is kept or undone first (checked again under its lock when
	// the journal is written).
	if err := networkchange.Pending(NetworkChangeRoot); err != nil {
		return CoreJournal{}, err
	}
	previous, err := m.ReadReceipt()
	if err != nil {
		return CoreJournal{}, fmt.Errorf("installed core receipt required: %w", err)
	}
	// Line, then sequence; never the names. An equal key is the same build
	// (the floor below then requires the same payload).
	if previous.ManifestSHA256 != digest && releasecache.CompareReleases(target.Key(), previous.Release.Key()) < 0 {
		return CoreJournal{}, fmt.Errorf("YouEye %s is older than the installed %s; a box never downgrades", target.Version, previous.Release.Version)
	}
	j := CoreJournal{Schema: CoreJournalSchema, RequestID: requestID, ManifestSHA256: digest, Target: target, Previous: previous, Phase: "prepared", NoOp: previous.ManifestSHA256 == digest}
	j.MetadataOnly = !j.NoOp && sameCorePayloads(previous.Release, target)
	j.PostgresMove = CoreRequestMovesPostgres(previous, target, digest)
	// Spine is not a host part: it lives on State per slot and changes without a reboot.
	if before, ok := previous.Release.Member("spine"); ok {
		if after, ok := target.Member("spine"); ok {
			j.SpineChanged = before.Artifact.SHA256 != after.Artifact.SHA256
		}
	}
	for _, role := range []string{"appliance", "system-root", "system-a-uki", "system-b-uki", "system-updater", "internal-recovery", "recovery-uki"} {
		var before, after releasecache.CoreMember
		for _, v := range previous.Release.Members {
			if v.Role == role {
				before = v
			}
		}
		for _, v := range target.Members {
			if v.Role == role {
				after = v
			}
		}
		if before.Artifact.SHA256 != after.Artifact.SHA256 {
			j.RestartRequired = true
		}
	}
	for _, name := range coreJournalStepNames(j) {
		j.Steps = append(j.Steps, CoreStep{Name: name, RequestID: requestID + "/" + name, State: "pending"})
	}
	if err := m.Executor.Authorize(ctx, j, false); err != nil {
		return j, err
	}
	if err := atomicWrite(filepath.Join(m.Root, "targets", digest+".json"), raw, 0600); err != nil {
		return j, err
	}
	if err := m.retainSequence(previous.Release, previous.ManifestSHA256, false); err != nil {
		return j, err
	}
	// Check the target against the floor, but raise the floor only when the
	// release commits: a cancelled or rolled-back request never blocks a later,
	// lower release.
	if err := m.checkSequence(target, digest, !j.NoOp); err != nil {
		return j, err
	}
	if old.RequestID != "" {
		retainedRaw, err := json.Marshal(old)
		if err != nil {
			return j, err
		}
		if err = atomicWrite(m.requestPath(old.RequestID), append(retainedRaw, '\n'), 0600); err != nil {
			return j, err
		}
	}
	release, err := networkchange.Hold(NetworkChangeRoot)
	if err != nil {
		return j, err
	}
	defer release()
	return j, m.saveCore(&j)
}

// NetworkChangeRoot is where a change of the box's network setting keeps its
// record (tests point it elsewhere).
var NetworkChangeRoot = networkchange.DefaultRoot

// Advance reconciles each uncertain effect before considering a retry. A
// positively absent action may start; running or unknown actions remain pending.
// Host staging returns awaiting-restart without retaining any builder resource.
func (m CoreManager) Advance(ctx context.Context, requestID string, activate bool) (CoreJournal, error) {
	if m.Executor == nil {
		return CoreJournal{}, fmt.Errorf("native lifecycle executor required")
	}
	unlock, err := m.lockCore()
	if err != nil {
		return CoreJournal{}, err
	}
	defer unlock()
	j, err := m.Read()
	if err != nil {
		return j, err
	}
	if j.RequestID != requestID {
		return j, fmt.Errorf("exact core update request ID required")
	}
	if j.Phase == "committed" || j.Phase == "cancelled" {
		return j, nil
	}
	if j.Phase == "cancelling" {
		return j, fmt.Errorf("preparation cancellation owns this request")
	}
	if len(j.RecoverySteps) > 0 {
		return j, fmt.Errorf("core recovery owns this request; its original apply graph cannot resume")
	}
	if err := m.Executor.Authorize(ctx, j, activate || j.ActivationRequested); err != nil {
		return j, err
	}
	if activate {
		j.ActivationRequested = true
	}
	if j.Phase == "needs-recovery" {
		j.Phase = "applying"
		if err = m.saveCore(&j); err != nil {
			return j, err
		}
	}
	for i := range j.Steps {
		step := &j.Steps[i]
		if step.State == "succeeded" {
			continue
		}
		if j.RestartRequired && (step.Name == "checkpoint" || step.Name == "activate-host") && !j.ActivationRequested {
			j.Phase = "awaiting-restart"
			return j, m.saveCore(&j)
		}
		if err := ctx.Err(); err != nil {
			return j, err
		}
		observation := CoreActionObservation{State: "absent"}
		if step.State != "pending" {
			observation, err = m.Executor.Observe(ctx, j, *step)
			if err != nil {
				return j, err
			}
		}
		// Once the coordinator recorded start intent, missing subordinate
		// evidence is unknown. It cannot authorize a second migration/effect.
		if observation.State == "absent" && step.State != "pending" {
			observation = CoreActionObservation{State: "unknown", Evidence: "started action has no retained receipt"}
		}
		if observation.State == "absent" || observation.State == "retryable" {
			if step.State == "failed" {
				return j, fmt.Errorf("failed action requires explicit recovery, not a new attempt")
			}
			if err := m.Executor.Authorize(ctx, j, j.ActivationRequested); err != nil {
				return j, err
			}
			step.State = "started"
			j.Phase = "applying"
			j.Error = ""
			if err := m.saveCore(&j); err != nil {
				return j, err
			}
			observation, err = m.Executor.Start(ctx, j, *step)
			if err != nil {
				j.Error = "Action acknowledgement unavailable; reconcile the same recorded request"
				_ = m.saveCore(&j)
				return j, err
			}
		}
		switch observation.State {
		case "succeeded":
			if observation.Evidence == "" {
				return j, fmt.Errorf("%s completed without acceptance evidence", step.Name)
			}
			step.State = "succeeded"
			step.Evidence = observation.Evidence
			if err := m.saveCore(&j); err != nil {
				return j, err
			}
			if m.YieldAfterSpine && step.Name == "apply-spine" {
				return j, nil
			}
		case "failed":
			step.State = "failed"
			step.Evidence = observation.Evidence
			if step.Name == "checkpoint" && observation.Code == coreCheckpointPreflightRefused {
				if m.verifyCheckpointRefusal(ctx, j) == nil {
					// The preflight refused before any writer was touched: there is nothing to
					// recover, and paired recovery would repeat the same refused inspection.
					// End the request on the installed release and release its lifecycle hold.
					j.Error = coreCheckpointRefusedError
					return m.cancelLocked(ctx, j)
				}
				// Without verified proof (for example a checkpoint record exists), recover.
			}
			j.Phase = "needs-recovery"
			j.Error = "Recorded lifecycle action failed; retain paired checkpoint and prior release"
			return j, m.saveCore(&j)
		case "running", "unknown", "retryable":
			step.Evidence = observation.Evidence
			if observation.State == "retryable" {
				j.Error = "Lifecycle admission ended before checkpoint effects; settle ordinary work and resume this request"
				if observation.Code == "admission_rejected" {
					j.Error = "Lifecycle admission is blocked before checkpoint effects; reconcile unfinished app, container or backup work and current policy, then resume this request"
				}
				if step.Name == "verify-members" {
					j.Error = coreContainersNotRunningError
				}
			}
			j.Phase = "applying"
			return j, m.saveCore(&j)
		default:
			return j, fmt.Errorf("unsupported action observation %q", observation.State)
		}
	}
	if err := m.Executor.Authorize(ctx, j, j.ActivationRequested); err != nil {
		return j, err
	}
	// Detect a lost commit acknowledgement by reading the protected receipt.
	current, err := m.ReadReceipt()
	if err != nil {
		return j, err
	}
	if current.ManifestSHA256 != j.Previous.ManifestSHA256 && current.ManifestSHA256 != j.ManifestSHA256 {
		return j, fmt.Errorf("committed release changed outside this transaction")
	}
	if current.ManifestSHA256 == j.ManifestSHA256 && !reflect.DeepEqual(current.Release, j.Target) {
		return j, fmt.Errorf("committed manifest identity differs")
	}
	if current.ManifestSHA256 != j.ManifestSHA256 {
		receipt := CoreReceipt{ManifestSHA256: j.ManifestSHA256, Release: j.Target, AcceptedAt: m.now(), Machine: j.Previous.Machine, Evidence: "core-request:" + j.RequestID}
		raw, err := json.Marshal(receipt)
		if err != nil {
			return j, err
		}
		if err := atomicWrite(filepath.Join(m.Root, "committed.json"), append(raw, '\n'), 0600); err != nil {
			return j, err
		}
	}
	if err := m.retainSequence(j.Target, j.ManifestSHA256, false); err != nil {
		return j, err
	}
	j.Phase = "committed"
	j.Error = ""
	return j, m.saveCore(&j)
}

// CoreSpineJustApplied reports that the pass between the two reads recorded
// apply-spine as succeeded and that nothing after it has started: the one
// point where the coordinator of a service update may be replaced by the new
// Spine. It is false for a journal that already had the step succeeded (a
// resumed request), so a continuation hands over at most once.
func CoreSpineJustApplied(before, after CoreJournal) bool {
	if before.RequestID != after.RequestID || before.ManifestSHA256 != after.ManifestSHA256 || after.Phase != "applying" || len(after.RecoverySteps) > 0 || len(before.Steps) != len(after.Steps) {
		return false
	}
	for i, step := range after.Steps {
		if step.Name != "apply-spine" {
			continue
		}
		if step.State != "succeeded" || before.Steps[i].Name != "apply-spine" || before.Steps[i].State == "succeeded" {
			return false
		}
		for _, later := range after.Steps[i+1:] {
			if later.State != "pending" {
				return false
			}
		}
		return true
	}
	return false
}

// Cancel is permitted only before an effectful checkpoint/lifecycle step.
// Once effects exist, explicit recovery must reconcile their actual outcomes.
// A checkpoint whose read-only preflight refused has no such effects, and
// neither has one whose admission never ended in a launch (the lifecycle lock
// stayed busy for the whole wait: the step is "started", the request waits for
// "Retry update", and before 0.6.15 nothing but a console `recover` could end
// it). Both are cancellable once the executor verifies them.
func (m CoreManager) Cancel(ctx context.Context, requestID string) (CoreJournal, error) {
	unlock, err := m.lockCore()
	if err != nil {
		return CoreJournal{}, err
	}
	defer unlock()
	j, err := m.Read()
	if err != nil {
		return j, err
	}
	if j.RequestID != requestID {
		return j, fmt.Errorf("exact core request required")
	}
	if j.Phase == "cancelled" {
		return j, nil
	}
	if j.Phase == "committed" || j.Phase == "rolled-back" || len(j.RecoverySteps) > 0 {
		return j, fmt.Errorf("completed or recovering core request cannot be cancelled")
	}
	return m.cancelLocked(ctx, j)
}

// verifyCheckpointRefusal requires a checkpoint recorded failed or started, nothing started after it, no recovery
// graph, and the executor's positive proof that it had no effect (see CoreCheckpointRefusalVerifier).
func (m CoreManager) verifyCheckpointRefusal(ctx context.Context, j CoreJournal) error {
	verifier, ok := m.Executor.(CoreCheckpointRefusalVerifier)
	if !ok || !corePreparationOnly(j) {
		return fmt.Errorf("core update requires lifecycle recovery before cancellation")
	}
	return verifier.VerifyCheckpointRefusal(ctx, j)
}

const coreCheckpointRefusedError = "System update stopped before any service was touched: the checkpoint preflight refused (see the checkpoint step). The installed release is unchanged."

// cancelLocked runs under the core lock after the caller has checked the phase.
func (m CoreManager) cancelLocked(ctx context.Context, j CoreJournal) (CoreJournal, error) {
	// Activation intent may precede host staging. Only actual checkpoint or
	// later action intent requires paired recovery; retain the owner's original
	// intent in the journal rather than clearing it to make cancellation pass.
	hasEffects := false
	for _, step := range j.Steps {
		if step.State == "pending" {
			continue
		}
		if step.Name == "checkpoint" {
			// Failed or started. Verified before cancel intent is published: once
			// "cancelling", Advance and Recover refuse, so an unverified checkpoint must
			// never reach that phase. Observing a started step first settles the record
			// of a coordinator that was lost at admission (NativeCoreExecutor.observe).
			if step.State == "started" && m.Executor != nil {
				_, _ = m.Executor.Observe(ctx, j, step)
			}
			if err := m.verifyCheckpointRefusal(ctx, j); err != nil {
				return j, fmt.Errorf("core update requires lifecycle recovery before cancellation: %w", err)
			}
		} else if step.Name != "verify-members" && step.Name != "stage-host" {
			return j, fmt.Errorf("core update requires lifecycle recovery before cancellation")
		}
		hasEffects = true
	}
	if hasEffects {
		canceller, ok := m.Executor.(CorePreparationCanceller)
		if !ok {
			return j, fmt.Errorf("native preparation cancellation required")
		}
		// Publish exclusive cancellation intent before stopping any owned child.
		// A lost response can retry cleanup but cannot resume the apply graph.
		j.Phase = "cancelling"
		if err := m.saveCore(&j); err != nil {
			return j, err
		}
		if err := canceller.CancelPreparation(ctx, j); err != nil {
			return j, err
		}
	}
	j.Phase = "cancelled"
	return j, m.saveCore(&j)
}
