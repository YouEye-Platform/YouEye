package systemupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// fenceBox is a box whose update stopped at or after its checkpoint and whose recovery runs through the real
// coordinator, executor, runner and fence. systemd is a fake that runs each action's child at once, in this process.
type fenceBox struct {
	t        *testing.T
	b        *stuckBox
	m        CoreManager
	j        CoreJournal
	r        NativeCoreRuntime
	units    map[string]map[string]string
	launched []string
	boot     string
	down     bool // Incus answers nothing
	calls    int  // what the box asked Incus since the last reset
	cut      string
}

func newFenceBox(t *testing.T, activated bool) *fenceBox {
	t.Helper()
	oldPause, oldHold := coreFenceRetryPause, coreHoldPause
	coreFenceRetryPause, coreHoldPause = 0, 0
	t.Cleanup(func() { coreFenceRetryPause, coreHoldPause = oldPause, oldHold })
	recordNotices(t)
	t.Setenv("INVOCATION_ID", strings.Repeat("a", 32))
	m, j := keptJournal(t, "service")
	f := &fenceBox{t: t, b: newStuckBox(t, "", 0), m: m, units: map[string]map[string]string{}, boot: "11111111-1111-1111-1111-111111111111"}
	f.b.begin(j)
	if _, err := f.b.checkpoint(m, j).Quiesce(context.Background(), j); err != nil {
		t.Fatal(err)
	}
	for i := range j.Steps {
		if j.Steps[i].Name == "checkpoint" {
			j.Steps[i].State, j.Steps[i].Evidence = "failed", "fixture"
			if activated {
				j.Steps[i].State = "succeeded"
				j.Steps[i+1].State, j.Steps[i+1].Evidence = "failed", "fixture"
			}
		}
	}
	j.Phase = "needs-recovery"
	if err := m.saveCore(&j); err != nil {
		t.Fatal(err)
	}
	f.j = j
	r, _ := nativeRuntimeFixture(t, m)
	r.Checkpoint = f.b.checkpoint(m, j)
	r.Checkpoint.StatePath = r.Host.config.StatePath
	r.Checkpoint.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		f.calls++
		if f.down && program == "incus" {
			return nil, &coreNativeCommandError{Command: coreNativeCommandName(program, args), ExitCode: 1}
		}
		return f.b.capture(ctx, program, args...)
	}
	r.Cache = CoreArtifactCache{Root: filepath.Join(f.b.data, "cache")}
	r.Services = NativeCoreServices{Checkpoint: r.Checkpoint, Cache: r.Cache}
	r.Runner.BootID = func() (string, error) { return f.boot, nil }
	r.Runner.Capture = f.systemd
	f.r = r
	if err := r.Validate(); err != nil {
		t.Fatal(err)
	}
	f.m.Executor = r.Executor()
	return f
}

func (f *fenceBox) systemd(ctx context.Context, program string, args ...string) ([]byte, error) {
	if program == "systemctl" && args[0] == "show" {
		unit := f.units[args[2]]
		if unit == nil {
			return []byte("Id=" + args[2] + "\nLoadState=not-found\n"), nil
		}
		lines := []string{}
		for k, v := range unit {
			lines = append(lines, k+"="+v)
		}
		return []byte(strings.Join(lines, "\n") + "\n"), nil
	}
	if program != "systemd-run" {
		return nil, fmt.Errorf("unexpected native command %s %v", program, args)
	}
	unit := ""
	for _, arg := range args {
		if name, ok := strings.CutPrefix(arg, "--unit="); ok {
			unit = name
		}
	}
	action := args[slices.Index(args, "--action")+1]
	f.launched = append(f.launched, action)
	f.units[unit] = map[string]string{"Id": unit, "LoadState": "loaded", "ActiveState": "active", "SubState": "running", "Description": coreRunnerDescription(unit), "Transient": "yes", "KillMode": "control-group", "RemainAfterExit": "yes", "Type": "exec", "User": "root", "WorkingDirectory": "", "RootDirectory": "", "RootImage": "", "Restart": "no", "MainPID": strconv.Itoa(os.Getpid()), "InvocationID": strings.Repeat("a", 32)}
	if f.cut == "before" {
		f.units[unit]["ActiveState"], f.units[unit]["MainPID"] = "failed", "0"
		return nil, nil
	}
	if f.cut == "alive" {
		return nil, nil
	}
	result := filepath.Join(f.r.Runner.Root, "runners", unit, "launch.json.result")
	var halfway []byte
	_, _ = f.r.Runner.RunAction(ctx, f.j.RequestID, action, f.j.ManifestSHA256, func(context.Context, CoreJournal, CoreStep) error { return nil }, func(ctx context.Context, j CoreJournal, s CoreStep) (CoreActionObservation, error) {
		halfway, _ = os.ReadFile(result)
		return f.run(ctx, j, s)
	})
	f.units[unit]["ActiveState"], f.units[unit]["MainPID"] = "failed", "0"
	if f.cut == "half-way" { // killed: its last word was never written
		if err := os.WriteFile(result, halfway, 0600); err != nil {
			f.t.Fatal(err)
		}
	}
	return nil, nil
}

// run is what a child does: the fence, the abort and the starts are real; a restore and the health answer are not
// this test's.
func (f *fenceBox) run(ctx context.Context, j CoreJournal, s CoreStep) (CoreActionObservation, error) {
	switch {
	case s.Name == "recovery-fence", s.Name == "recovery-paired-restore" && coreCheckpointUnapplied(j):
		return f.r.execute(ctx, j, s)
	case s.Name == "recovery-health" && coreCheckpointUnapplied(j):
		for _, name := range coreParts {
			if _, err := f.b.capture(ctx, "incus", "start", name); err != nil {
				return CoreActionObservation{}, err
			}
		}
		if err := f.r.Checkpoint.PrepareHealth(ctx, j.RequestID, true, false); err != nil {
			return CoreActionObservation{}, err
		}
	}
	return CoreActionObservation{State: "succeeded", Evidence: "fixture " + s.Name}, nil
}

func (f *fenceBox) recover() CoreJournal {
	f.t.Helper()
	j, _ := f.m.Recover(context.Background(), f.j.RequestID)
	return j
}

func (f *fenceBox) fences() int {
	n := 0
	for _, name := range f.launched {
		if name == "recovery-fence" {
			n++
		}
	}
	return n
}

// A fence that gave up, or whose child was cut off before or half-way through it, is run again by the next recover
// and the box goes back to its installed release. Until now the coordinator only observed it: the box stayed closed
// until someone repaired its receipts on the console. The child itself is never launched a second time.
func TestCoreRecoverRunsAFenceAgainThatDidNotFinish(t *testing.T) {
	for _, activated := range []bool{false, true} {
		for _, how := range []string{"gave up", "cut off half-way", "cut off half-way, then a restart", "cut off before it began", "cut off before it began, then a restart"} {
			t.Run(fmt.Sprintf("%s, activated %v", how, activated), func(t *testing.T) {
				f := newFenceBox(t, activated)
				switch {
				case how == "gave up":
					f.down = true
				case strings.HasPrefix(how, "cut off half-way"):
					f.cut = "half-way"
				default:
					f.cut = "before"
				}
				if j := f.recover(); j.Phase == "rolled-back" || j.RecoverySteps[0].State != "started" || f.fences() != 1 {
					t.Fatalf("fixture: the fence finished: %s %+v %v", j.Phase, j.RecoverySteps, f.launched)
				}
				if f.down {
					// Still nothing answers: tried again, still not finished, nothing lost.
					if j := f.recover(); j.RecoverySteps[0].State != "started" || f.fences() != 1 {
						t.Fatalf("%+v %v", j.RecoverySteps, f.launched)
					}
				}
				f.down, f.cut = false, ""
				if strings.HasSuffix(how, "restart") {
					f.boot, f.units = "22222222-2222-2222-2222-222222222222", map[string]map[string]string{}
				}
				// Incus still works on something when the recovery is asked for again: the fence is not kept waiting.
				j := f.recover()
				if j.Phase != "rolled-back" || f.fences() != 1 {
					t.Fatalf("the box stays closed: %s %+v %v", j.Phase, j.RecoverySteps, f.launched)
				}
				if activated {
					return
				}
				if _, err := f.r.Checkpoint.ReleaseCompleted(context.Background(), f.j.RequestID); err != nil {
					t.Fatal("release:", err)
				}
				for name, row := range f.b.rows {
					if want := map[bool]string{true: "Stopped", false: "Running"}[name == "app-paused"]; row.Status != want || row.Config["user.youeye.core-request"] != "" {
						t.Fatalf("%s after the undo: %s %v", name, row.Status, row.Config)
					}
				}
			})
		}
	}
}

// A lost admission of the fence (the power went while it waited for the app locks) left no launch at all.
func TestCoreRecoverRunsAFenceWhoseAdmissionWasLost(t *testing.T) {
	f := newFenceBox(t, false)
	e := f.r.Executor()
	admit := e.AdmitAction
	e.AdmitAction = func(context.Context, CoreJournal, CoreStep) error { panic("the power went") }
	f.m.Executor = e
	func() {
		defer func() { _ = recover() }()
		f.recover()
	}()
	if j, err := f.m.Read(); err != nil || j.RecoverySteps[0].State != "started" || len(f.launched) != 0 {
		t.Fatalf("fixture: %+v %v", j.RecoverySteps, err)
	}
	// The process that waited is gone.
	path := (NativeCoreExecutor{Root: f.r.Root}).actionPath(CoreStep{Name: "recovery-fence", RequestID: f.j.RequestID + "/recovery-fence"})
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var a nativeCoreAction
	if err := json.Unmarshal(raw, &a); err != nil {
		t.Fatal(err)
	}
	a.ProcessIdentity = "gone"
	if raw, err = json.Marshal(a); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	e.AdmitAction = admit
	f.m.Executor = e
	if j := f.recover(); j.Phase != "rolled-back" {
		t.Fatalf("the box stays closed: %s %+v", j.Phase, j.RecoverySteps)
	}
}

// The step is started before the executor writes its first receipt: the power can go in between, and what is checked
// there can fail once. Nothing was launched, so the next recover starts the fence like a new step, with its own child.
// The same goes for an admission that ended by itself (other work held the platform for too long).
func TestCoreRecoverStartsAFenceThatNeverGotToItsLaunch(t *testing.T) {
	for _, how := range []string{"no receipt", "admission refused"} {
		t.Run(how, func(t *testing.T) {
			f := newFenceBox(t, false)
			e := f.r.Executor()
			if how == "no receipt" {
				authorize, looks := e.AuthorizeRecoveryAction, 0
				e.AuthorizeRecoveryAction = func(ctx context.Context, j CoreJournal) error {
					if len(j.RecoverySteps) > 0 && j.RecoverySteps[0].State == "started" {
						looks++
						return errors.New("the power went")
					}
					return authorize(ctx, j)
				}
				defer func() {
					if looks == 0 {
						t.Error("fixture: never cut")
					}
				}()
			} else {
				e.AdmitAction = func(context.Context, CoreJournal, CoreStep) error { return errors.New("other work goes on") }
			}
			f.m.Executor = e
			f.recover()
			path := (NativeCoreExecutor{Root: f.r.Root}).actionPath(CoreStep{Name: "recovery-fence", RequestID: f.j.RequestID + "/recovery-fence"})
			_, err := os.Stat(path)
			if j, readErr := f.m.Read(); readErr != nil || j.RecoverySteps[0].State != "started" || len(f.launched) != 0 || os.IsNotExist(err) != (how == "no receipt") {
				t.Fatalf("fixture: %+v %v %v %v", j.RecoverySteps, readErr, f.launched, err)
			}
			f.m.Executor = f.r.Executor()
			if j := f.recover(); j.Phase != "rolled-back" || f.fences() != 1 {
				t.Fatalf("the box stays closed: %s %+v %v", j.Phase, j.RecoverySteps, f.launched)
			}
		})
	}
}

// The fence says why the apps' records are refused: one it cannot accept is not one that changed.
func TestCoreRecoveryFenceSaysWhichAppRecordItRefuses(t *testing.T) {
	f := newFenceBox(t, false)
	path := filepath.Join(f.b.data, "app-memos", "install.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var meta map[string]any
	if err := json.Unmarshal(raw, &meta); err != nil {
		t.Fatal(err)
	}
	meta["lifecycleOperation"] = map[string]string{"state": "applying"}
	changed, _ := json.Marshal(meta)
	record, err := f.r.Checkpoint.Read(f.j)
	if err != nil {
		t.Fatal(err)
	}
	for content, want := range map[string]string{string(changed): "inventory changed: the last start or stop of memos has not finished", string(raw) + " ": "inventory changed"} {
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		if err := f.r.Checkpoint.verifyAppInventory(record.Inventory, "inventory changed"); err == nil || err.Error() != want {
			t.Fatalf("%v, want %s", err, want)
		}
	}
}

// A fence whose child still runs is neither launched nor run a second time, and Incus is not asked anything.
func TestCoreRecoverLeavesARunningFenceAlone(t *testing.T) {
	f := newFenceBox(t, false)
	f.cut = "alive"
	f.recover()
	f.calls = 0
	for range 2 {
		if j := f.recover(); j.Phase != "recovering" || j.RecoverySteps[0].State != "started" || f.fences() != 1 || f.calls != 0 {
			t.Fatalf("%s %+v, %d fences, %d calls", j.Phase, j.RecoverySteps, f.fences(), f.calls)
		}
	}
	// Its main process ended and something it started still runs: no permission either.
	for unit := range f.units {
		f.units[unit]["ActiveState"], f.units[unit]["MainPID"] = "failed", "0"
		path := filepath.Join(f.r.Runner.CgroupRoot, "system.slice", unit)
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(path, "cgroup.events"), []byte("populated 1\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if j := f.recover(); j.RecoverySteps[0].State != "started" || f.calls != 0 {
		t.Fatalf("a fence ran beside what its child left: %+v, %d calls", j.RecoverySteps, f.calls)
	}
}

// The fence is there to end what keeps Incus busy: running it again does not first wait for Incus to be idle.
func TestCoreRecoverDoesNotWaitForIncusBeforeTheFence(t *testing.T) {
	old := coreProviderSettleWait
	coreProviderSettleWait = 0
	t.Cleanup(func() { coreProviderSettleWait = old })
	f := newFenceBox(t, false)
	f.down = true
	f.recover()
	f.down = false
	// app-memos is being stopped by Incus until it is stopped by force.
	row := f.b.rows["app-memos"]
	row.Status = "Running"
	f.b.stuck, f.b.fails = "app-memos", -1
	f.b.operations = func() string {
		if f.b.forced == 0 {
			return `{"running":[{"id":"stop","class":"task","status_code":103}]}`
		}
		return `{}`
	}
	if j := f.recover(); j.Phase != "rolled-back" || f.b.forced != 1 {
		t.Fatalf("%s %+v, %d forced stops", j.Phase, j.RecoverySteps, f.b.forced)
	}
}

// The watchdog runs a fence that did not finish three times. When the update never changed anything it goes on every
// half hour; after an activation it stops there, as for any other recovery step.
func TestCoreWatchdogGoesOnWithTheFenceOfAnUpdateThatChangedNothing(t *testing.T) {
	for _, activated := range []bool{false, true} {
		t.Run(fmt.Sprintf("activated %v", activated), func(t *testing.T) {
			m, j, w, starts := lostContinuationFixture(t)
			j.Steps = append([]CoreStep(nil), j.Steps...)
			past := false
			for i := range j.Steps {
				if past {
					j.Steps[i].State, j.Steps[i].Evidence = "pending", ""
				}
				if j.Steps[i].Name == "checkpoint" {
					past = true
					j.Steps[i].State, j.Steps[i].Evidence = "failed", "fixture"
					if activated {
						j.Steps[i].State = "succeeded"
						j.Steps[i+1].State, j.Steps[i+1].Evidence = "failed", "fixture"
						break
					}
				}
			}
			for i, name := range coreRecoveryNames(j) {
				j.RecoverySteps = append(j.RecoverySteps, CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: map[bool]string{true: "started", false: "pending"}[i == 0]})
			}
			j.Phase = "recovering"
			if coreCheckpointUnapplied(j) == activated {
				t.Fatal("fixture")
			}
			delivered := map[string]bool{}
			w.ChildGone = func(context.Context, CoreJournal, CoreStep) bool { return true }
			w.Delivered = func(_, command string) bool { return delivered[command] }
			w.Forget = func(_ context.Context, _, command string) error { delete(delivered, command); return nil }
			start := w.Start
			w.Start = func(ctx context.Context, request, command string) (CoreControlObservation, error) {
				if delivered[command] {
					return CoreControlObservation{}, errors.New("delivered twice")
				}
				delivered[command] = true
				return start(ctx, request, command)
			}
			rewriteJournal(t, &m, j, 10*time.Minute)
			watchdogQuiet(t, w, starts, "the first look", 10*time.Minute)
			at := 10 * time.Minute
			next := func(wait time.Duration, attempt int) {
				t.Helper()
				watchdogQuiet(t, w, starts, "too early", at+wait-time.Second)
				at += wait
				watchdogAt(w, at)
				if command, err := w.Check(context.Background()); err != nil || command == "" || len(starts.calls) != attempt {
					t.Fatalf("attempt %d at %s: %q %v", attempt, at, command, err)
				}
				// The fence did not finish again: the journal is rewritten.
				rewriteJournal(t, &m, j, at+time.Minute)
				at += time.Minute
				watchdogQuiet(t, w, starts, "the rewritten state", at)
			}
			for attempt := 1; attempt <= coreWatchdogAttempts; attempt++ {
				next(w.Idle, attempt)
			}
			if activated {
				watchdogQuiet(t, w, starts, "after the last attempt", at+coreWatchdogSlow, at+48*time.Hour)
				return
			}
			next(coreWatchdogSlow, coreWatchdogAttempts+1)
			next(coreWatchdogSlow, coreWatchdogAttempts+2)
		})
	}
}
