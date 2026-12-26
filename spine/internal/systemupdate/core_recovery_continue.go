package systemupdate

import (
	"context"
	"errors"
	"fmt"
	"os"
	"reflect"
)

var (
	errCoreRecoveryServices = errors.New("recovered service verification unavailable")
	errCoreRecoveryPower    = errors.New("recovered platform power verification unavailable")
	errCoreRecoveryHealth   = errors.New("recovered authenticated health unavailable")
)

// ContinueRecoveryHealth is reachable only through explicit Recover. Keep the
// original native launch/result immutable; subordinate intents decide which
// operations may begin, and attempted operations can only be observed.
func (e NativeCoreExecutor) ContinueRecoveryHealth(ctx context.Context, j CoreJournal, s CoreStep) (CoreActionObservation, error) {
	if e.ContinueRecoveryHealthAction == nil {
		return e.Observe(ctx, j, s)
	}
	unknown := CoreActionObservation{State: "unknown", Stage: "execute", EffectState: "started", Evidence: "recovery health remains incomplete; retain the same request and checkpoints"}
	if s.Name == "recovery-paired-restore" {
		unknown.Evidence = "paired restore remains incomplete; retain the same request and checkpoints"
	}
	if s.Name == "recovery-fence" {
		unknown.Evidence = "recovery fence remains incomplete; retain the same request and checkpoints"
	}
	if err := validateRecoveryHealthContinuation(j, s); err != nil {
		return unknown, err
	}
	unlock, err := e.lockAction(s)
	if err != nil {
		return unknown, err
	}
	defer unlock()
	a, err := e.read(j, s)
	if s.Name == "recovery-fence" && (errors.Is(err, os.ErrNotExist) || (err == nil && a.Result.State == "retryable")) {
		// No child was ever launched: the receipt is written before the launch, and one that says "retryable" is the
		// executor's own word that the admission ended first. The coordinator starts it like a new step.
		return CoreActionObservation{State: "retryable", Stage: "admission", EffectState: "not-started", Evidence: coreAdmissionWords(s.Name).ended}, nil
	}
	if err != nil {
		return unknown, err
	}
	if a.Result.State == "succeeded" || a.Result.State == "failed" {
		return a.Result, nil
	}
	if a.Active {
		if identity, err := nativeProcessIdentity(a.PID); err == nil && identity == a.ProcessIdentity {
			return CoreActionObservation{State: "running", Evidence: "owned recovery executor remains active"}, nil
		}
	}
	if err := e.AuthorizeRecovery(ctx, j); err != nil {
		return unknown, err
	}
	identity, err := nativeProcessIdentity(os.Getpid())
	if err != nil {
		return unknown, err
	}
	a.PID, a.ProcessIdentity, a.Active = os.Getpid(), identity, true
	a.Result = CoreActionObservation{State: "running", Stage: "execute", EffectState: "started", Evidence: "explicit recovery continuation owns the pending substeps"}
	if err := e.save(s, a); err != nil {
		return unknown, err
	}
	result, effectErr := e.ContinueRecoveryHealthAction(ctx, j, s)
	a.Active = false
	if effectErr != nil || validateNativeResult(result) != nil {
		result = unknown
		result.Code = coreNativeFailureCode(effectErr)
	}
	a.Result = result
	if err := e.save(s, a); err != nil {
		return unknown, err
	}
	return result, effectErr
}

func validateRecoveryHealthContinuation(j CoreJournal, s CoreStep) error {
	if err := validateNativeIdentity(j, s); err != nil {
		return err
	}
	if j.Phase != "recovering" || !coreRecoveryContinued(s.Name) || s.State != "started" {
		return fmt.Errorf("exact started recovery continuation required")
	}
	at := -1
	for i, step := range j.RecoverySteps {
		if step == s {
			at = i
			break
		}
	}
	if at < 0 || (s.Name == "recovery-health" && at != len(j.RecoverySteps)-1) {
		return fmt.Errorf("exact started recovery continuation required")
	}
	for _, previous := range j.RecoverySteps[:at] {
		if previous.State != "succeeded" || previous.Evidence == "" {
			return fmt.Errorf("recovery predecessors have not completed")
		}
	}
	for _, later := range j.RecoverySteps[at+1:] {
		if later.State != "pending" {
			return fmt.Errorf("a later recovery step has begun")
		}
	}
	return nil
}

// coreRecoveryContinued names the recovery steps an explicit Recover may continue after their child ended without a
// result it could trust: recovery-health, and recovery-paired-restore. Each restore inside the paired restore keeps its
// own durable intent (a database's, a file set's, a root's RestoreState), so continuing it runs only what never began
// and refuses one that may have begun; without this a refusal before any restore (a check that a newer Spine no
// longer makes, a passing fault) held the box in needs-recovery for good.
//
// So does recovery-fence. It restores nothing: it settles children, gives the core parts their old containers back,
// holds and stops the writers, and finds each of these done when it runs again. One that gave up (an Incus busy for a
// quarter of an hour) or whose child was cut off half-way used to keep the box closed until someone repaired its
// receipts by hand on the console.
func coreRecoveryContinued(name string) bool {
	return name == "recovery-fence" || name == "recovery-health" || name == "recovery-paired-restore"
}

func (r NativeCoreRuntime) continueRecoveryHealth(ctx context.Context, j CoreJournal, s CoreStep) (CoreActionObservation, error) {
	// An API recover runs this inside its request: a client that gives up must not cut a restore or a start in half
	// (a database left "requested" is refused for good). Each restore and start keeps its own time limit.
	ctx = context.WithoutCancel(ctx)
	if err := r.Validate(); err != nil {
		return CoreActionObservation{}, err
	}
	current, err := (CoreManager{Root: r.Root}).Read()
	if err != nil || !reflect.DeepEqual(current, j) {
		return CoreActionObservation{}, fmt.Errorf("recovery continuation coordinator changed")
	}
	if err := validateRecoveryHealthContinuation(current, s); err != nil {
		return CoreActionObservation{}, err
	}
	observation, err := r.Runner.Observe(ctx, current, s)
	if err != nil || observation.State != "unknown" {
		return observation, err
	}
	// The outer action lease is held by NativeCoreExecutor. Hold both original
	// runner leases until health finishes; no second child launch is permitted.
	unlock, err := r.Runner.lockSettledRecoveryHealth(ctx, current, s)
	if err != nil {
		return CoreActionObservation{}, err
	}
	defer unlock()
	if err := r.authorizeRecovery(ctx, current); err != nil {
		return CoreActionObservation{}, err
	}
	if s.Name == "recovery-fence" {
		// Before Incus is asked whether it settled: a container it is still stopping is what the fence is there to
		// end, and it waits for Incus itself once its writers are closed.
		return r.execute(ctx, current, s)
	}
	if err := r.Checkpoint.requireProviderSettled(ctx); err != nil {
		return CoreActionObservation{}, err
	}
	if s.Name == "recovery-paired-restore" {
		// RestoreDatabases, RestoreFiles and RestoreRoots recheck the recovery's authority and keep a durable intent
		// per database, file set and root: what never began runs, what may have begun is refused.
		return r.execute(ctx, current, s)
	}
	// RecoverServices and PrepareHealth each recheck exact machine, checkpoint,
	// reservation and held container identities. Their durable per-start records
	// allow only never-attempted starts; no migration or restore is invoked here.
	launch, err := r.Runner.read(current, s)
	if err != nil {
		return CoreActionObservation{}, err
	}
	boot, err := r.Runner.boot()
	if err != nil {
		return CoreActionObservation{}, err
	}
	if launch.BootID != boot {
		r.Checkpoint.recoveryPreviousBoot, r.Checkpoint.recoveryCurrentBoot = launch.BootID, boot
	}
	r.Checkpoint.allowDNSRepairStart = true
	r.Services.Checkpoint = r.Checkpoint
	return r.execute(ctx, current, s)
}

// This proves settlement without stopping any process or changing its receipt.
// A live/unknown unit or descendant is not permission to continue.
func (r CoreSystemdRunner) lockSettledRecoveryHealth(ctx context.Context, j CoreJournal, s CoreStep) (func(), error) {
	if err := validateRecoveryHealthContinuation(j, s); err != nil {
		return nil, err
	}
	launchUnlock, err := lockCoreRunner(r.path(j, s) + ".lock")
	if err != nil {
		return nil, err
	}
	childUnlock, err := lockCoreRunner(r.path(j, s) + ".child-lock")
	if err != nil {
		launchUnlock()
		return nil, err
	}
	unlock := func() { childUnlock(); launchUnlock() }
	settled := false
	defer func() {
		if !settled {
			unlock()
		}
	}()
	// A fence is run again without its child's evidence too: one cut off before it wrote any, or never launched (the
	// power went during its admission), has done nothing a new run does not find or do again. That it is gone is
	// proven below all the same.
	fence := s.Name == "recovery-fence"
	launch, err := r.read(j, s)
	launched := !errors.Is(err, os.ErrNotExist)
	if !launched && fence {
		launch, err = r.expected(j, s)
	}
	if err != nil {
		return nil, err
	}
	result, err := r.readResult(j, s, launch)
	if err != nil && !(fence && errors.Is(err, os.ErrNotExist)) {
		return nil, err // missing child evidence cannot authorize continuation
	}
	evidence := err == nil
	unit, err := r.observeUnit(ctx, launch)
	if err != nil {
		return nil, err
	}
	if unit["LoadState"] != "not-found" {
		boot, err := r.boot()
		if err != nil || !launched || boot != launch.BootID || (evidence && unit["InvocationID"] != result.InvocationID) || (unit["ActiveState"] != "inactive" && unit["ActiveState"] != "failed") || unit["MainPID"] != "0" {
			return nil, fmt.Errorf("original recovery child has not settled under its exact invocation")
		}
		if group := unit["ControlGroup"]; group != "" && group != "/system.slice/"+launch.Unit {
			return nil, fmt.Errorf("recovery child control group changed")
		}
	}
	if err := r.requireEmptyCgroup(launch.Unit, true); err != nil {
		return nil, err
	}
	settled = true
	return unlock, nil
}
