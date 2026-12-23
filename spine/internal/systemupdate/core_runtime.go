package systemupdate

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
)

// NativeCoreRuntime binds the durable coordinator to the actual appliance
// lifecycle. Policy and health are supplied by the appliance command layer;
// none may be omitted. There is no success fallback for an unwired capability.
type NativeCoreRuntime struct {
	Root                string
	Host                *Manager
	Cache               CoreArtifactCache
	Services            NativeCoreServices
	Checkpoint          NativeCoreCheckpoint
	Runner              CoreSystemdRunner
	AuthorizeTarget     func(context.Context, CoreJournal, bool) error
	AuthorizePrevious   func(context.Context, CoreJournal) error
	HostHealth          func(context.Context, CoreJournal) (string, error)
	AuthenticatedHealth func(context.Context, CoreJournal, bool) (string, error)
	RecoverHost         func(context.Context, CoreJournal, bool) (CoreActionObservation, error)
	// SpineTrial runs the target release's Spine on the booted slot as a trial
	// and commits it when healthy. SelectSpine makes it the current Spine of a
	// slot written by an image update. RestoreSpine returns the booted slot to
	// the previous Spine during recovery. Required when the release changes Spine.
	SpineTrial   func(context.Context, CoreJournal) (string, error)
	SelectSpine  func(context.Context, CoreJournal, string) error
	RestoreSpine func(context.Context, CoreJournal) error
	// SettleSpine runs before an image update is committed, with the slot the
	// update was staged from: it removes the Spines that slot may fall back to
	// and that cannot read what the committed release writes.
	SettleSpine func(context.Context, CoreJournal, string) error
	// SpineRoot holds the selected Spine payloads and their selection record
	// (spineselect.DefaultRoot); PruneFinished removes the payloads the record
	// does not name. Empty: none are removed. SpineRunning returns the digests
	// of the Spines running now, which stay whatever the record says.
	SpineRoot    string
	SpineRunning func() []string
	// RemoveOffline removes an offline installer's files once the installed
	// release (its document's digest) is another one
	// (releasecache.RemoveOfflineAfterUpdate). Nil: they stay.
	RemoveOffline func(installedSHA256 string) (bool, error)
	// Parts makes the core containers from the release's images (core_parts.go).
	Parts CoreParts
	// containerPID observes a running core container for the wait before
	// verify-members. Nil means Incus (nativeCoreContainerPID); tests set it.
	containerPID func(context.Context, string) (int, error)
	// IdentityReadyTimeout bounds the wait for YouEye ID in its container (0: 3 min).
	IdentityReadyTimeout time.Duration
}

// settlePreviousSlotSpine calls SettleSpine for the slot this image update was
// staged from, once the new slot actually runs. Only a release that needs
// reader 2 or later asks for it: until its receipt exists every Spine on the
// box reads State, and nothing is taken from a slot.
//
// The slot it names always holds an image whose seed reads the release: the
// update was staged there by the release the box ran, which is at least the
// target's minimum_release, on that release's own image. A slot that still
// holds an older image is the one this update wrote over, never this one.
//
// It runs before the commitment, not after: a lost acknowledgement lets
// observation alone finish the commit-host step. Running again changes nothing.
func (r NativeCoreRuntime) settlePreviousSlotSpine(ctx context.Context, j CoreJournal) error {
	if r.SettleSpine == nil || j.Target.MinimumReader < 2 {
		return nil
	}
	host, err := loadJournal(r.Host.config.JournalPath)
	if err != nil || host.CoreManifestSHA256 != j.ManifestSHA256 {
		return nil // CommitCoreHost refuses this request
	}
	_, _, slot, err := r.Host.current()
	if err != nil || slot != host.CandidateSlot {
		return nil // not on the new slot: CommitCoreHost refuses
	}
	return r.SettleSpine(ctx, j, host.ActiveSlot)
}

func (r NativeCoreRuntime) Validate() error {
	if !filepath.IsAbs(r.Root) || r.Host == nil || r.Host.config.CoreStatePath != r.Root || r.Checkpoint.Root != r.Root || r.Services.Checkpoint.Root != r.Root || r.Runner.Root != r.Root || r.Services.Cache.Root != r.Cache.Root || !filepath.IsAbs(r.Cache.Root) || !filepath.IsAbs(r.Checkpoint.DataRoot) || r.AuthorizeTarget == nil || r.AuthorizePrevious == nil || r.HostHealth == nil || r.AuthenticatedHealth == nil || r.RecoverHost == nil {
		return fmt.Errorf("complete native core policy, lifecycle and health implementation required")
	}
	cacheRelative, err := filepath.Rel(r.Checkpoint.DataRoot, r.Cache.Root)
	if err != nil || cacheRelative == "." || cacheRelative == ".." || strings.HasPrefix(cacheRelative, ".."+string(filepath.Separator)) || r.Checkpoint.StatePath != r.Host.config.StatePath || r.Services.Checkpoint.DataRoot != r.Checkpoint.DataRoot || r.Services.Checkpoint.StatePath != r.Checkpoint.StatePath {
		return fmt.Errorf("core services must share exact installed state and Data-backed cache")
	}
	return nil
}

func (r NativeCoreRuntime) Executor() NativeCoreExecutor {
	var e NativeCoreExecutor
	e = NativeCoreExecutor{Root: r.Root,
		AuthorizeAction: func(ctx context.Context, j CoreJournal, activation bool) error {
			if err := r.Validate(); err != nil {
				return err
			}
			return r.AuthorizeTarget(ctx, j, activation)
		},
		AuthorizeRecoveryAction: func(ctx context.Context, j CoreJournal) error {
			if err := r.Validate(); err != nil {
				return err
			}
			return r.authorizeRecovery(ctx, j)
		},
		AuthorizeLiveFenceAction:     r.Runner.AuthorizeLiveFence,
		ContinueRecoveryHealthAction: r.continueRecoveryHealth,
		AdmitAction: func(ctx context.Context, j CoreJournal, s CoreStep) error {
			if s.Name == "verify-members" {
				// The walk of the installed trees refuses a container that is not
				// running. Right after a boot the core containers are still starting:
				// wait for them here, before the action is launched, where a wait that
				// ends first leaves the request retryable. Nothing is reserved.
				observe := r.containerPID
				if observe == nil {
					observe = nativeCoreContainerPID
				}
				return waitCoreContainersRunning(ctx, observe)
			}
			barrier := CoreLifecycleBarrier{Root: filepath.Join(r.Checkpoint.DataRoot, "state", "app-updates")}
			return barrier.BeginContext(ctx, j, func(ctx context.Context) error {
				current, err := (CoreManager{Root: r.Root}).Read()
				if err != nil || current.RequestID != j.RequestID || current.ManifestSHA256 != j.ManifestSHA256 || current.Phase != j.Phase {
					return fmt.Errorf("native admission coordinator changed")
				}
				if s.Name == "recovery-fence" {
					return r.authorizeRecovery(ctx, current)
				}
				// Start intent is already durable, but no child has launched.
				// Recheck selection freshness using the pre-checkpoint policy
				// view; never rewrite the actual graph or bypass current trust.
				current.Steps = append([]CoreStep(nil), current.Steps...)
				for i := range current.Steps {
					if current.Steps[i].Name == "checkpoint" {
						current.Steps[i].State, current.Steps[i].Evidence = "pending", ""
					}
				}
				return r.AuthorizeTarget(ctx, current, current.ActivationRequested)
			})
		},
		CancelPreparationAction: func(ctx context.Context, j CoreJournal) error {
			if err := r.Validate(); err != nil {
				return err
			}
			if err := r.AuthorizePrevious(ctx, j); err != nil {
				return err
			}
			refused := false
			for _, step := range j.Steps {
				refused = refused || (step.Name == "checkpoint" && step.State != "pending")
			}
			if refused {
				// Recheck under cancel intent; nothing can start a checkpoint record now.
				if err := e.VerifyCheckpointRefusal(ctx, j); err != nil {
					return err
				}
			}
			if err := r.Runner.SettlePreparationChildren(ctx, j.RequestID); err != nil {
				return err
			}
			for _, step := range j.Steps {
				if step.Name == "stage-host" && step.State != "pending" {
					if err := r.Host.CancelCoreHost(ctx, j.RequestID); err != nil {
						return err
					}
				}
			}
			if refused {
				// Last: CP admits app work again once this hold is gone.
				barrier := CoreLifecycleBarrier{Root: filepath.Join(r.Checkpoint.DataRoot, "state", "app-updates")}
				return barrier.ReleaseRefusedCheckpoint(ctx, CoreManager{Root: r.Root}, j.RequestID)
			}
			return nil
		},
		VerifyCheckpointRefusalAction: func(ctx context.Context, j CoreJournal) error {
			if err := r.Validate(); err != nil {
				return err
			}
			return r.Checkpoint.requireNoCheckpointRecord(j)
		},
		ExecuteAction: r.Runner.Start, ReconcileAction: r.Observe,
	}
	return e
}

func (r NativeCoreRuntime) RunAction(ctx context.Context, request, name, digest string) (CoreActionObservation, error) {
	if err := r.Validate(); err != nil {
		return CoreActionObservation{}, err
	}
	return r.Runner.RunAction(ctx, request, name, digest, func(ctx context.Context, j CoreJournal, s CoreStep) error {
		if strings.HasPrefix(s.Name, "recovery-") {
			return r.authorizeRecovery(ctx, j)
		}
		return r.AuthorizeTarget(ctx, j, j.ActivationRequested)
	}, r.execute)
}

func coreActionPassed(evidence string, err error) (CoreActionObservation, error) {
	if err != nil {
		return CoreActionObservation{State: "unknown"}, err
	}
	if evidence == "" {
		return CoreActionObservation{State: "unknown"}, fmt.Errorf("native action lacks acceptance evidence")
	}
	return CoreActionObservation{State: "succeeded", Evidence: evidence}, nil
}

func (r NativeCoreRuntime) execute(ctx context.Context, j CoreJournal, s CoreStep) (CoreActionObservation, error) {
	m := CoreManager{Root: r.Root}
	switch s.Name {
	case "verify-members":
		selection, _, err := m.Selection(j.ManifestSHA256)
		if err != nil {
			return CoreActionObservation{}, err
		}
		_, digest, err := r.Cache.StageUpdate(ctx, selection, j.Previous.Release)
		if err != nil || digest != j.ManifestSHA256 {
			return CoreActionObservation{}, fmt.Errorf("complete selected members did not verify")
		}
		current, _, _, err := r.Host.current()
		if err != nil {
			return CoreActionObservation{}, err
		}
		// The running image is the installed release's image, and the image
		// of the target is on record before anything is staged: every later
		// step of this request (and the boot of a new slot) binds by it.
		if err = r.ensureImageBinding(ctx, j.Previous.ManifestSHA256); err != nil {
			return CoreActionObservation{}, err
		}
		if err = r.imageBinder().Bind(j.Previous.Release, current); err != nil {
			return CoreActionObservation{}, err
		}
		if err = r.ensureImageBinding(ctx, j.ManifestSHA256); err != nil {
			return CoreActionObservation{}, err
		}
		// Every image the request needs is loaded now, before anything is stopped: a release file that is no
		// image refuses the update while the box is untouched.
		record, err := r.loadCoreImages(ctx, j)
		if err != nil {
			return CoreActionObservation{}, err
		}
		return coreActionPassed(coreImagesEvidence(record), nil)
	case "stage-host":
		selection, _, err := m.Selection(j.ManifestSHA256)
		if err != nil {
			return CoreActionObservation{}, err
		}
		options, err := r.Host.CoreHostOptions(selection)
		if err != nil {
			return CoreActionObservation{}, err
		}
		status, err := r.Host.Stage(ctx, options)
		if err != nil {
			return CoreActionObservation{}, fmt.Errorf("selected host stage has no complete receipt: %w", err)
		}
		if status.State != PhaseStaged {
			return CoreActionObservation{}, fmt.Errorf("selected host stage has no complete receipt (state %s)", status.State)
		}
		// The slot written by an image update boots the release's Spine, even
		// when the Spine itself did not change: the slot's own record (or its
		// seed) may be older.
		if j.RestartRequired {
			if r.SelectSpine == nil {
				return CoreActionObservation{}, fmt.Errorf("Spine selection is unavailable")
			}
			if err := r.SelectSpine(ctx, j, status.CandidateSlot); err != nil {
				return CoreActionObservation{}, err
			}
		}
		return coreActionPassed("inactive host and boot artifacts staged under exact core membership", nil)
	case "checkpoint":
		barrier := CoreLifecycleBarrier{Root: filepath.Join(r.Checkpoint.DataRoot, "state", "app-updates")}
		if err := barrier.BeginAdmitted(ctx, j); err != nil {
			if errors.Is(err, errCoreLifecycleUnsettled) {
				// The locks stayed busy for the whole wait. Nothing was read, stopped or written by this
				// child, so this is a refusal before any effect, like a refused preflight: the coordinator
				// ends the request by verified cancellation instead of leaving it uncertain.
				return coreCheckpointPreflightFailure(err), nil
			}
			return CoreActionObservation{}, err
		}
		if _, _, err := r.Services.PreflightCheckpoint(ctx, j.RequestID); err != nil {
			return coreCheckpointPreflightFailure(err), nil
		}
		record, refused, err := r.quiesceCheckpoint(ctx, j)
		if refused != nil {
			return *refused, nil
		}
		if err != nil {
			return CoreActionObservation{}, err
		}
		if _, err = r.Checkpoint.CheckCompleteCapacity(ctx, record.Inventory); err != nil {
			return CoreActionObservation{}, err
		}
		if _, err = r.Checkpoint.CaptureFiles(ctx, j); err != nil {
			return CoreActionObservation{}, err
		}
		if _, err = r.Checkpoint.CaptureDatabases(ctx, j); err != nil {
			return CoreActionObservation{}, err
		}
		return coreActionPassed("paired file snapshots and protected SQL archives captured after writer closure", nil)
	case "activate-host":
		status, err := r.Host.Activate(ctx, false)
		if err != nil || status.State != PhasePending {
			return CoreActionObservation{}, errors.New(coreHostActivationFailed)
		}
		// The runner's child intent is already durable. A reboot may prevent a
		// terminal acknowledgement; Observe accepts only actual selected boot.
		undo := r.Checkpoint.LetRunningAppsFinish(ctx)
		if _, err = r.Runner.capture(ctx, "systemctl", "reboot"); err != nil {
			undo(ctx)
			return CoreActionObservation{}, err
		}
		return CoreActionObservation{State: "unknown", Evidence: "counted host boot requested; awaiting actual boot observation"}, nil
	case "host-health":
		// HostHealth and commit-host bind the running image from State or the
		// cache. Neither may be all that stands between a booted new image and
		// its commitment: a missing record is fetched again here.
		if err := r.ensureTargetImageBinding(ctx, j); err != nil {
			return CoreActionObservation{}, err
		}
		return coreActionPassed(r.HostHealth(ctx, j))
	case "apply-spine":
		if r.SpineTrial == nil {
			return CoreActionObservation{}, fmt.Errorf("Spine trial is unavailable")
		}
		return coreActionPassed(r.SpineTrial(ctx, j))
	case "apply-cp", "apply-ui":
		if refused, ok := r.offTrialHost(j, "not-started"); ok {
			return refused, nil
		}
		role := strings.TrimPrefix(s.Name, "apply-")
		// Held since the checkpoint: the part's new container is made from the loaded image beside the old one.
		if err := r.applyCorePart(ctx, j, role); err != nil {
			return CoreActionObservation{}, err
		}
		observation, err := r.waitSchema(ctx, j, role)
		if err != nil || role != "cp" || observation.State != "succeeded" {
			return observation, err
		}
		// The new Control Panel's schema is done: YouEye ID runs the same image.
		if err := r.applyIdentity(ctx, j); err != nil {
			return CoreActionObservation{}, err
		}
		return observation, nil
	case "move-postgres":
		if refused, ok := r.offTrialHost(j, "not-started"); ok {
			return refused, nil
		}
		// The new Control Panel moves the system database; this follows it.
		return r.Services.MovePostgres(ctx, j, true)
	case "authenticated-health":
		if refused, ok := r.offTrialHost(j, "not-started"); ok {
			return refused, nil
		}
		if j.MetadataOnly {
			// A promotion installs nothing; its one effect is that the Control Panel
			// records the promoted document. The health checks below then run
			// against a Control Panel that reads it.
			if err := r.Services.RecordPromotedSelection(ctx, j.RequestID); err != nil {
				return CoreActionObservation{}, err
			}
		}
		if err := r.Checkpoint.PrepareHealth(ctx, j.RequestID, false, false); err != nil {
			return CoreActionObservation{}, err
		}
		if j.NoOp || j.MetadataOnly {
			// No step of this request stopped, started or waited for a service, so
			// its one check may meet a box that is still starting. See
			// waitCoreSettledHealth.
			return coreActionPassed(waitCoreSettledHealth(ctx, func(ctx context.Context) (string, error) {
				return r.AuthenticatedHealth(ctx, j, false)
			}))
		}
		return coreActionPassed(r.AuthenticatedHealth(ctx, j, false))
	case "commit-host":
		if err := r.settlePreviousSlotSpine(ctx, j); err != nil {
			return CoreActionObservation{}, err
		}
		return r.Host.CommitCoreHost(ctx, j.RequestID, false)
	case "recovery-fence":
		return coreActionPassed(r.fenceWithRetries(ctx, j))
	case "recovery-postgres":
		// Before the paired restore: its archives belong to the old cluster.
		return coreActionPassed(r.Checkpoint.RecoverPostgres(ctx, j))
	case "recovery-paired-restore":
		if coreCheckpointUnapplied(j) {
			_, err := r.Checkpoint.AbortCheckpoint(ctx, j.RequestID)
			return coreActionPassed("activation never started; current data preserved and incomplete checkpoint aborted", err)
		}
		// A continued paired restore (an explicit recover after an error) picks up at the record's stage: a stage
		// that finished is not entered again, since each one accepts only its own and the earlier stage's phases.
		record, err := r.Checkpoint.Read(j)
		if err != nil {
			return CoreActionObservation{}, err
		}
		databases := record.Phase == "captured" || record.Phase == "restoring-databases" || record.Phase == "databases-restored"
		files := databases || record.Phase == "restoring-files" || record.Phase == "files-restored"
		if databases {
			if _, err := r.Checkpoint.RestoreDatabases(ctx, j); err != nil {
				return CoreActionObservation{}, err
			}
		}
		if files {
			if _, err := r.Checkpoint.RestoreFiles(ctx, j); err != nil {
				return CoreActionObservation{}, err
			}
		}
		// The old core containers came back in the recovery fence; their release files come back in recovery-health.
		if _, err := r.Checkpoint.RestoreRoots(ctx, j); err != nil {
			return CoreActionObservation{}, err
		}
		return coreActionPassed("paired databases and portable files restored with current authority preserved", nil)
	case "recovery-host":
		return r.RecoverHost(ctx, j, false)
	case "recovery-health":
		if j.SpineChanged && !j.RestartRequired && r.RestoreSpine != nil {
			if err := r.RestoreSpine(ctx, j); err != nil {
				return CoreActionObservation{}, errors.Join(errCoreRecoveryServices, err)
			}
		}
		if _, err := r.recoverCoreParts(ctx, j); err != nil {
			return CoreActionObservation{}, errors.Join(errCoreRecoveryServices, err)
		}
		if err := r.Checkpoint.PrepareHealth(ctx, j.RequestID, true, false); err != nil {
			return CoreActionObservation{}, errors.Join(errCoreRecoveryPower, err)
		}
		evidence, err := r.AuthenticatedHealth(ctx, j, true)
		if err != nil {
			return CoreActionObservation{}, errors.Join(errCoreRecoveryHealth, err)
		}
		return coreActionPassed(evidence, nil)
	}
	return CoreActionObservation{}, fmt.Errorf("unsupported exact native action")
}

func (r NativeCoreRuntime) waitSchema(ctx context.Context, j CoreJournal, role string) (CoreActionObservation, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	// systemctl start proves process launch, not that HTTP is listening. Wait
	// only on positively classified GET readiness failures before the first
	// schema POST. Reauthorize and revalidate the full identity on every probe.
	observation, err := waitCoreSchemaReadiness(ctx, func(probe context.Context) (CoreActionObservation, error) {
		if err := r.AuthorizeTarget(probe, j, j.ActivationRequested); err != nil {
			return CoreActionObservation{State: "unknown"}, err
		}
		return r.Services.Schema(probe, j.RequestID, role, true)
	}, time.Second)
	if err != nil {
		return observation, err
	}
	for observation.State != "succeeded" && observation.State != "failed" {
		timer := time.NewTimer(time.Second)
		select {
		case <-ctx.Done():
			timer.Stop()
			return CoreActionObservation{State: "unknown"}, ctx.Err()
		case <-timer.C:
		}
		// Polling never posts migrations again, including after a lost response.
		if err = r.AuthorizeTarget(ctx, j, j.ActivationRequested); err != nil {
			return CoreActionObservation{State: "unknown"}, err
		}
		observation, err = r.Services.Schema(ctx, j.RequestID, role, false)
		if err != nil {
			return observation, err
		}
	}
	return observation, nil
}

func waitCoreSchemaReadiness(ctx context.Context, probe func(context.Context) (CoreActionObservation, error), interval time.Duration) (CoreActionObservation, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	for {
		observation, err := probe(ctx)
		if !errors.Is(err, errCoreSchemaNotReady) {
			return observation, err
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return CoreActionObservation{State: "unknown"}, ctx.Err()
		case <-timer.C:
		}
	}
}

// Observe first reconciles the owned child. A lost child may be accepted only
// from exact subordinate completion evidence; it never invokes execute again.
func (r NativeCoreRuntime) Observe(ctx context.Context, j CoreJournal, s CoreStep) (CoreActionObservation, error) {
	if err := r.Validate(); err != nil {
		return CoreActionObservation{}, err
	}
	observation, err := r.Runner.Observe(ctx, j, s)
	if err != nil || observation.State != "unknown" {
		return observation, err
	}
	if (j.Phase == "needs-recovery" || j.Phase == "recovering") && !strings.HasPrefix(s.Name, "recovery-") {
		// An interrupted apply may have no service-stage receipt at all. Its
		// forward probes require applying and cannot authorize recovery. Keep
		// the outcome unknown until the native fence settles the owned action;
		// previous-release authority and the durable host-commit guard still
		// apply, even if the owner's current target selection has changed.
		return observation, r.authorizeRecovery(ctx, j)
	}
	if strings.HasPrefix(s.Name, "recovery-") {
		err = r.authorizeRecovery(ctx, j)
	} else {
		err = r.AuthorizeTarget(ctx, j, j.ActivationRequested)
	}
	if err != nil {
		return observation, err
	}
	switch s.Name {
	case "apply-cp", "apply-ui", "move-postgres", "authenticated-health":
		// Begun on the trial boot, observed on the previous slot: nothing more of it runs there.
		if refused, ok := r.offTrialHost(j, "started"); ok {
			return refused, nil
		}
	}
	switch s.Name {
	case "apply-cp", "apply-ui":
		role := strings.TrimPrefix(s.Name, "apply-")
		observation, err := r.Services.Schema(ctx, j.RequestID, role, false)
		if err != nil || role != "cp" || observation.State != "succeeded" {
			return observation, err
		}
		// Interrupted after the new Control Panel's schema: YouEye ID's container before the step counts.
		if err := r.applyIdentity(ctx, j); err != nil {
			return CoreActionObservation{}, err
		}
		return observation, nil
	case "move-postgres":
		// Never starts the move: only its durable record and the Control
		// Panel's word that it still runs it.
		return r.Services.MovePostgres(ctx, j, false)
	case "activate-host":
		result, err := r.Host.Reconcile(ctx, ReconcileOptions{})
		if err != nil {
			return observation, err
		}
		host, err := loadJournal(r.Host.config.JournalPath)
		if err != nil || host.CoreManifestSHA256 != j.ManifestSHA256 {
			return observation, fmt.Errorf("host activation belongs to another core selection")
		}
		if result.Status.State == PhaseRollback {
			return CoreActionObservation{State: "failed", Evidence: "selected host returned to previous slot before core commitment"}, nil
		}
		if result.Status.State != PhaseTrial {
			return observation, nil
		}
		current, _, _, err := r.Host.current()
		if err != nil {
			return observation, err
		}
		// First check after the reboot. The Spine that staged this release
		// may have left no image record (one up to 0.6.11 keeps none), and the
		// cache may be gone: fetch the appliance member again before binding.
		if err = r.ensureTargetImageBinding(ctx, j); err != nil {
			return observation, err
		}
		if err = r.imageBinder().Bind(j.Target, current); err != nil {
			return observation, err
		}
		return coreActionPassed("actual selected immutable host resumed in counted trial boot", nil)
	case "authenticated-health":
		if err = r.Checkpoint.PrepareHealth(ctx, j.RequestID, false, true); err != nil {
			return observation, err
		}
		return coreActionPassed(r.AuthenticatedHealth(ctx, j, false))
	case "recovery-health":
		if _, err = r.recoverCoreParts(ctx, j); err != nil {
			return observation, err
		}
		if err = r.Checkpoint.PrepareHealth(ctx, j.RequestID, true, true); err != nil {
			return observation, err
		}
		return coreActionPassed(r.AuthenticatedHealth(ctx, j, true))
	case "commit-host":
		return r.Host.CommitCoreHost(ctx, j.RequestID, true)
	case "recovery-host":
		return r.RecoverHost(ctx, j, true)
	}
	return observation, nil
}

// offTrialHost fails an image update's part step anywhere but on the boot it belongs to: its new host. A box that
// came back on the previous slot after its host health passed (power lost, tries used up) would otherwise run the
// new Control Panel and its migrations on the old host and learn otherwise only at commit-host; the failed step
// sends it to recovery. effect says whether the step may have begun (on the trial boot, before the power went).
func (r NativeCoreRuntime) offTrialHost(j CoreJournal, effect string) (CoreActionObservation, bool) {
	err := r.requireTrialHost(j)
	if err == nil {
		return CoreActionObservation{}, false
	}
	return CoreActionObservation{State: "failed", Stage: "execute", Code: "native_action_failed", EffectState: effect,
		Evidence: "the update's parts run only on its new host's trial boot: " + err.Error()}, true
}

// requireTrialHost is offTrialHost's check: nil when the request needs no new host or the box runs it.
func (r NativeCoreRuntime) requireTrialHost(j CoreJournal) error {
	if !j.RestartRequired {
		return nil
	}
	host, err := loadJournal(r.Host.config.JournalPath)
	if err != nil || host.CoreManifestSHA256 != j.ManifestSHA256 {
		return fmt.Errorf("host activation belongs to another core selection")
	}
	current, _, slot, err := r.Host.current()
	if err != nil {
		return err
	}
	if slot != host.CandidateSlot || current.ImageVersion != host.TargetImage {
		return fmt.Errorf("selected host is not actually running")
	}
	return nil
}

// A host commit can outlive a lost child/shared-receipt acknowledgement. Never
// rewind databases after that commit; finish the same core commitment instead.
func (r NativeCoreRuntime) authorizeRecovery(ctx context.Context, j CoreJournal) error {
	if err := r.AuthorizePrevious(ctx, j); err != nil {
		return err
	}
	if !j.RestartRequired {
		return nil
	}
	host, err := loadJournal(r.Host.config.JournalPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if host.CoreManifestSHA256 == j.ManifestSHA256 && host.Phase == PhaseHealthy {
		return fmt.Errorf("host already committed; reconcile the shared core receipt")
	}
	if host.CoreManifestSHA256 == j.ManifestSHA256 {
		current, state, slot, err := r.Host.current()
		if err != nil {
			return err
		}
		if slot == host.CandidateSlot && current.ImageVersion == host.TargetImage && state.Slots.Current == slot && state.Slots.CurrentImageVersion == current.ImageVersion && state.Slots.Candidate == "" && state.Transaction == (appliance.TransactionState{}) {
			return fmt.Errorf("host slot promotion is durable; reconcile commitment instead of restoring data")
		}
	}
	return nil
}

// coreFenceAttempts: how often the recovery fence is tried in its one child before it gives up. A fence that ends
// uncertain is never run again (RunAction refuses a replay), and the box then stays closed with its Control Panel
// stopped. A native command that failed (a container still starting when it was stopped) or Incus still busy is
// tried again after Incus settled; the last try stops by force a writer that does not stop by itself. If even that
// try cannot stop a writer of a checkpoint that never activated, the fence passes with it left as it is
// (coreFenceLeftOpenEvidence): the recovery then aborts the checkpoint without a restore, starts what the
// checkpoint stopped and opens the box on its installed release. An activated checkpoint still needs closed writers.
var coreFenceAttempts = 3

// coreFenceRetryPause is the pause before Incus is asked again between tries.
var coreFenceRetryPause = 10 * time.Second

func (r NativeCoreRuntime) fenceWithRetries(ctx context.Context, j CoreJournal) (string, error) {
	for attempt := 1; ; attempt++ {
		checkpoint := r.Checkpoint
		checkpoint.forceStop = attempt >= coreFenceAttempts
		checkpoint.leaveWritersOpen = attempt >= coreFenceAttempts
		evidence, err := checkpoint.Fence(ctx, j.RequestID, r.Runner)
		if err == nil {
			if attempt > 1 && !strings.HasPrefix(evidence, coreFenceLeftOpenEvidence) {
				evidence += fmt.Sprintf("; closed on try %d of %d", attempt, coreFenceAttempts)
			}
			return evidence, nil
		}
		if !coreFenceRetryable(err) || attempt >= coreFenceAttempts || ctx.Err() != nil {
			if attempt > 1 {
				return "", fmt.Errorf("recovery fence gave up after %d tries: %w", attempt, err)
			}
			return "", err
		}
		coreCheckpointNotice(slog.LevelWarn, fmt.Sprintf("the recovery fence stopped (%v); waiting for Incus, then try %d of %d", err, attempt+1, coreFenceAttempts))
		timer := time.NewTimer(coreFenceRetryPause)
		select {
		case <-ctx.Done():
			timer.Stop()
			return "", err
		case <-timer.C:
		}
		// Unsettled after its own bound: the next try says so itself.
		_ = r.Checkpoint.requireProviderSettled(ctx)
	}
}

// quiesceCheckpoint closes the writers once the preflight passed. A known outcome comes back as the step's result:
// Incus still busy after coreCheckpointProviderWait, or a Quiesce that stopped before its first effect, is a refused
// preflight (the request ends by cancellation, nothing was stopped); a native command that failed after the first
// effect is a failed step whose evidence names the command (the recovery fence closes the rest and the recovery
// reopens the box). Any other error stays the action's error.
func (r NativeCoreRuntime) quiesceCheckpoint(ctx context.Context, j CoreJournal) (NativeCoreCheckpointRecord, *CoreActionObservation, error) {
	known := func(observation CoreActionObservation) (NativeCoreCheckpointRecord, *CoreActionObservation, error) {
		return NativeCoreCheckpointRecord{}, &observation, nil
	}
	// Nothing is stopped while Incus still works on something (an app update's containers that are still
	// starting, Spine's own boot work): a stop then fails, or races it.
	if err := r.Checkpoint.requireProviderSettledWithin(ctx, coreCheckpointProviderWait); err != nil {
		return known(coreCheckpointPreflightFailure(err))
	}
	record, err := r.Checkpoint.Quiesce(ctx, j)
	if errors.Is(err, errCoreCheckpointUnapplied) {
		// Quiesce stopped before its first effect: only its record was written, and it is gone again. The same
		// refusal as a preflight's: the request ends by cancellation, and the box is as it was.
		return known(coreCheckpointPreflightFailure(err))
	}
	var command *coreNativeCommandError
	if errors.As(err, &command) {
		return known(coreCheckpointQuiesceFailure(err))
	}
	return record, nil, err
}
