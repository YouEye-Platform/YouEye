package systemupdate

import (
	"archive/tar"
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Package tests never write the host's /run, and leave nothing behind.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "youeye-core-restart-stops-test-")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	coreRestartStopsPath = filepath.Join(dir, "core-restart-stops.json")
	code := m.Run()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

// noticeRecorder collects the journal lines of the checkpoint (coreCheckpointNotice) for one test.
type noticeRecorder struct {
	mu    sync.Mutex
	lines []string
}

func recordNotices(t *testing.T) *noticeRecorder {
	t.Helper()
	r := &noticeRecorder{}
	old := coreCheckpointNotice
	coreCheckpointNotice = func(level slog.Level, line string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.lines = append(r.lines, level.String()+" "+line)
	}
	t.Cleanup(func() { coreCheckpointNotice = old })
	return r
}

func (r *noticeRecorder) text() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return strings.Join(r.lines, "\n")
}

// A native command that fails names itself (program and subcommand) in its error, which reaches the step's evidence
// and the status answer, and writes its whole command line, exit status and a bounded tail of what it printed to the
// journal only.
func TestCoreNativeCommandFailureNamesTheCommandInTheJournalOnly(t *testing.T) {
	bin := t.TempDir()
	script := "#!/bin/sh\nprintf '%s\\n' 'Error: Failed to stop instance: The instance is busy running an operation (detail-from-incus)' >&2\nexit 1\n"
	if err := os.WriteFile(filepath.Join(bin, "incus"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	notices := recordNotices(t)
	_, err := captureCoreNative(context.Background(), "incus", "stop", "app-photos", "--timeout=60")
	var command *coreNativeCommandError
	if !errors.As(err, &command) || !errors.Is(err, errCoreNativeCommand) || command.Command != "incus stop" || command.ExitCode != 1 {
		t.Fatalf("the error does not name the command: %#v %v", command, err)
	}
	if strings.Contains(err.Error(), "detail-from-incus") || strings.Contains(err.Error(), "app-photos") {
		t.Fatalf("the error carries what the command printed or its arguments: %v", err)
	}
	evidence := coreCheckpointQuiesceFailure(err).Evidence
	if !strings.Contains(evidence, `"incus stop"`) || strings.Contains(evidence, "detail-from-incus") {
		t.Fatalf("evidence: %s", evidence)
	}
	journal := notices.text()
	for _, want := range []string{"WARN native command failed: incus stop app-photos --timeout=60 (exit status 1)", "The instance is busy running an operation (detail-from-incus)"} {
		if !strings.Contains(journal, want) {
			t.Fatalf("journal lacks %q:\n%s", want, journal)
		}
	}

	// What it printed is bounded: the end is kept.
	long := "#!/bin/sh\ni=0\nwhile [ $i -lt 400 ]; do printf 'noise line %d of a chatty failure\\n' $i >&2; i=$((i+1)); done\nprintf '%s\\n' 'Error: the-real-cause' >&2\nexit 3\n"
	if err := os.WriteFile(filepath.Join(bin, "incus"), []byte(long), 0700); err != nil {
		t.Fatal(err)
	}
	notices.lines = nil
	if _, err = captureCoreNative(context.Background(), "incus", "config", "set", "app-photos", "boot.autostart", "false"); !errors.As(err, &command) || command.Command != "incus config set" || command.ExitCode != 3 {
		t.Fatalf("%#v %v", command, err)
	}
	journal = notices.text()
	if !strings.Contains(journal, "Error: the-real-cause") || strings.Contains(journal, "noise line 0 ") || len(journal) > coreNativeStderrLimit+1024 {
		t.Fatalf("journal line is not the bounded tail (%d bytes)", len(journal))
	}

	// A program that cannot run says so, without an exit status.
	if _, err = captureCoreNative(context.Background(), "zfs", "list"); !errors.As(err, &command) || command.Command != "zfs" || command.ExitCode != -1 || !strings.Contains(err.Error(), "did not finish") {
		t.Fatalf("%#v %v", command, err)
	}
}

func TestCoreNativeCommandName(t *testing.T) {
	for _, tc := range []struct {
		program string
		args    []string
		want    string
	}{
		{"incus", []string{"stop", "app-x", "--timeout=60"}, "incus stop"},
		{"incus", []string{"--force-local", "stop", "app-x"}, "incus stop"},
		{"incus", []string{"config", "set", "app-x", "boot.autostart", "false"}, "incus config set"},
		{"incus", []string{"snapshot", "create", "app-x", "s"}, "incus snapshot create"},
		{"incus", []string{"exec", "youeye-postgres", "--", "psql"}, "incus exec"},
		{"zfs", []string{"snapshot", "pool/data@x"}, "zfs"},
	} {
		if got := coreNativeCommandName(tc.program, tc.args); got != tc.want {
			t.Fatalf("%s %v: %q, want %q", tc.program, tc.args, got, tc.want)
		}
	}
}

// stuckBox is a keptBox with one container that does not stop by Incus's stop: the stop fails `fails` times (every
// time when fails < 0), and the forced stop stops it unless forceFails. A second one (stuck2) never stops by
// Incus's stop, and its forced stop is the first one's.
type stuckBox struct {
	*keptBox
	stuck      string
	stuck2     string
	fails      int
	forceFails bool
	forceState string // with forceFails: the state the failed forced stop leaves (default: still running)
	forceBlind bool   // with forceFails: the next look at its state after the failed forced stop fails
	blind      string // the container whose next state look fails
	stopTries  int
	forced     int
	operations func() string // the Incus operations answer; nil: none running
	calls      []string
}

func newStuckBox(t *testing.T, stuck string, fails int) *stuckBox {
	return &stuckBox{keptBox: newKeptBox(t), stuck: stuck, fails: fails}
}

func (b *stuckBox) checkpoint(m CoreManager, j CoreJournal) NativeCoreCheckpoint {
	p := b.keptBox.checkpoint(m, j)
	p.Capture = b.capture
	return p
}

func (b *stuckBox) capture(ctx context.Context, program string, args ...string) ([]byte, error) {
	if program == "incus" && len(args) > 0 {
		b.calls = append(b.calls, strings.Join(args[:min(2, len(args))], " "))
	}
	if program == "incus" && len(args) > 1 && args[0] == "query" && b.blind != "" && args[1] == "/1.0/instances/"+b.blind {
		b.blind = ""
		return nil, &coreNativeCommandError{Command: "incus query", ExitCode: 1}
	}
	if program == "incus" && len(args) > 1 && args[0] == "query" && args[1] == "/1.0/operations?recursion=1" && b.operations != nil {
		return []byte(coreProviderResponse(b.operations())), nil
	}
	if program == "incus" && len(args) > 1 && args[0] == "stop" && (args[1] == b.stuck || (b.stuck2 != "" && args[1] == b.stuck2)) {
		if len(args) > 2 && args[2] == "--force" {
			b.forced++
			if b.forceFails {
				if b.forceState != "" {
					row := b.rows[args[1]]
					row.Status = b.forceState
					b.rows[args[1]] = row
				}
				if b.forceBlind {
					b.blind = args[1]
				}
				return nil, &coreNativeCommandError{Command: "incus stop", ExitCode: 1}
			}
			if row := b.rows[args[1]]; row.Status != "Stopped" {
				row.Status = "Running" // a forced stop stops a container in Error too
			}
			return b.keptBox.capture(ctx, program, "stop", args[1])
		}
		if args[1] == b.stuck2 {
			return nil, &coreNativeCommandError{Command: "incus stop", ExitCode: 1}
		}
		b.stopTries++
		if b.fails < 0 || b.stopTries <= b.fails {
			return nil, &coreNativeCommandError{Command: "incus stop", ExitCode: 1}
		}
	}
	return b.keptBox.capture(ctx, program, args...)
}

func (b *stuckBox) touched() bool {
	for name := range keptExpectation() {
		if b.stops[name] != 0 || b.configs[name] != 0 || b.holds[name] != 0 {
			return true
		}
	}
	return false
}

// A checkpoint that stops before its first effect is a refused preflight: Incus still busy after the wait, or a
// Quiesce check that fails while its record is only "prepared". The record it wrote is gone, nothing was touched,
// and the coordinator then ends the request by cancellation.
func TestCoreCheckpointRefusesBeforeItsFirstEffect(t *testing.T) {
	old := coreCheckpointProviderWait
	coreCheckpointProviderWait = 0
	t.Cleanup(func() { coreCheckpointProviderWait = old })
	for _, tc := range []struct {
		name  string
		setup func(*stuckBox, CoreJournal)
		want  string
	}{
		{"Incus still busy", func(b *stuckBox, _ CoreJournal) {
			b.operations = func() string {
				return `{"running":[{"id":"app-start","class":"task","status_code":103}]}`
			}
		}, "native provider operation remains unsettled"},
		{"no reservation", func(*stuckBox, CoreJournal) {}, "the checkpoint stopped before it changed anything"},
		{"a container changed", func(b *stuckBox, j CoreJournal) {
			b.begin(j)
			b.rows["app-photos"].Config["volatile.uuid"] = "replaced"
		}, "the checkpoint stopped before it changed anything"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, j := keptJournal(t, "service")
			b := newStuckBox(t, "", 0)
			if tc.name == "Incus still busy" {
				b.begin(j)
			}
			p := b.checkpoint(m, j)
			if tc.name == "a container changed" {
				// The container changes between the inventory and the identity check.
				inspect := p.Capture
				lists := 0
				p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
					if program == "incus" && args[0] == "list" {
						lists++
						if lists == 2 {
							tc.setup(b, j)
						}
					}
					return inspect(ctx, program, args...)
				}
				b.begin(j)
			} else if tc.name == "Incus still busy" {
				tc.setup(b, j)
			}
			r := NativeCoreRuntime{Checkpoint: p}
			_, refused, err := r.quiesceCheckpoint(context.Background(), j)
			if err != nil || refused == nil || refused.Code != coreCheckpointPreflightRefused || refused.EffectState != "not-started" || !strings.Contains(refused.Evidence, tc.want) {
				t.Fatalf("not a refused preflight: %+v %v", refused, err)
			}
			if err := validateNativeResult(*refused); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(filepath.Dir(p.recordPath(j.RequestID))); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("the checkpoint's record is left: %v", err)
			}
			if b.touched() {
				t.Fatal("a refused checkpoint touched a container", b.stops, b.configs, b.holds)
			}
		})
	}
}

func (b *stuckBox) begin(j CoreJournal) {
	b.t.Helper()
	if err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Begin(j); err != nil {
		b.t.Fatal(err)
	}
}

// A record this call did not write (an earlier try's) stays, and the failure stays the plain error: recovery decides.
func TestCoreCheckpointKeepsARecordItDidNotWrite(t *testing.T) {
	m, j := keptJournal(t, "service")
	b := newStuckBox(t, "", 0)
	b.begin(j)
	p := b.checkpoint(m, j)
	inventory, err := p.Inspect(context.Background(), j)
	if err != nil {
		t.Fatal(err)
	}
	if err = p.saveRecord(NativeCoreCheckpointRecord{Schema: "youeye.core-checkpoint.v1", Inventory: inventory, Phase: "prepared"}); err != nil {
		t.Fatal(err)
	}
	b.rows["app-photos"].Config["volatile.uuid"] = "replaced"
	_, refused, err := (NativeCoreRuntime{Checkpoint: p}).quiesceCheckpoint(context.Background(), j)
	if err == nil || refused != nil || errors.Is(err, errCoreCheckpointUnapplied) {
		t.Fatalf("an earlier record was taken for this call's: %+v %v", refused, err)
	}
	if _, err := p.Read(j); err != nil {
		t.Fatal("the earlier record is gone", err)
	}
}

// A native command that fails after the first effect (here the first stop) fails the step with a known cause: the
// record stays "quiescing" (recovery fences from it) and the evidence names the command.
func TestCoreCheckpointCommandFailureAfterTheFirstEffectFailsTheStep(t *testing.T) {
	m, j := keptJournal(t, "service")
	b := newStuckBox(t, "youeye-control", -1)
	b.begin(j)
	p := b.checkpoint(m, j)
	_, failed, err := (NativeCoreRuntime{Checkpoint: p}).quiesceCheckpoint(context.Background(), j)
	if err != nil || failed == nil || failed.State != "failed" || failed.Code != "native_action_failed" || failed.EffectState != "started" || !strings.Contains(failed.Evidence, `native command "incus stop" failed (exit status 1)`) {
		t.Fatalf("%+v %v", failed, err)
	}
	if err := validateNativeResult(*failed); err != nil {
		t.Fatal(err)
	}
	record, err := p.Read(j)
	if err != nil || record.Phase != "quiescing" {
		t.Fatal("the record of a checkpoint that closed writers is gone or moved on", record.Phase, err)
	}
	if b.forced != 0 {
		t.Fatal("the checkpoint stopped a container by force")
	}
	// Any other failure stays the action's error (unknown outcome, recovery after the grace).
	other := newStuckBox(t, "", 0)
	other.begin(j)
	q := other.checkpoint(m, j)
	q.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "incus" && args[0] == "stop" {
			return nil, errors.New("fixture: not a native command failure")
		}
		return other.capture(ctx, program, args...)
	}
	if _, failed, err = (NativeCoreRuntime{Checkpoint: q}).quiesceCheckpoint(context.Background(), j); err == nil || failed != nil {
		t.Fatalf("%+v %v", failed, err)
	}
}

// After a checkpoint that stopped at a writer which did not stop, the recovery fence tries again (waiting for Incus
// between tries); an app's writer is stopped by force on every try, YouEye's own on the last. The rest of the recovery then reopens the box on the
// installed release: the checkpoint is aborted without a restore, and the platform starts again.
func TestCoreRecoveryFenceRetriesAWriterThatDidNotStop(t *testing.T) {
	oldPause := coreFenceRetryPause
	coreFenceRetryPause = 0
	t.Cleanup(func() { coreFenceRetryPause = oldPause })
	leftOpenEvidence := coreFenceLeftOpenEvidence + `: native command "incus stop" failed (exit status 1)`
	for _, tc := range []struct {
		name       string
		fails      int
		forceFails bool
		activated  bool
		forceState string
		forced     int
		evidence   string
		stuck      string // default app-memos
		stuck2     string // a second app container that never stops
		startState string // the stuck writer's state when the fence starts (an earlier try left it so)
		forceBlind bool   // the look after the failed forced stop fails (the container goes down after all)
	}{
		// A container of YouEye's own is given two tries to stop by itself; an app's is stopped by force on each.
		{name: "a core part stops on the second try", stuck: "youeye-ui", fails: 1, evidence: "closed on try 2 of 3"},
		{name: "a core part stopped by force on the last try", stuck: "youeye-ui", fails: -1, forced: 1, evidence: "closed on try 3 of 3"},
		{name: "an app stopped by force on the first try", fails: -1, forced: 1, evidence: "exact stopped writers"},
		// A stuck box's case: the checkpoint never activated, so the box opens again with the writer left as it is.
		{name: "does not stop at all", fails: -1, forceFails: true, forced: 3, evidence: leftOpenEvidence},
		{name: "left in an error state", fails: -1, forceFails: true, forceState: "Error", forced: 3, evidence: leftOpenEvidence},
		// An earlier try of the fence left it in Error: one more writer to stop on the next try, not a changed box.
		{name: "already in an error state", fails: -1, forceFails: true, forceState: "Error", startState: "Error", forced: 3, evidence: leftOpenEvidence},
		{name: "already in an error state, stopped by force", fails: -1, startState: "Error", forced: 1, evidence: "exact stopped writers"},
		{name: "two writers do not stop", fails: -1, forceFails: true, stuck2: "app-legacy", forced: 4, evidence: leftOpenEvidence},
		// A core part is left open only while it runs: the steps after the fence start and check it.
		{name: "a core part does not stop", fails: -1, forceFails: true, stuck: "youeye-ui", forced: 1, evidence: leftOpenEvidence},
		{name: "a core part left in an error state", fails: -1, forceFails: true, forceState: "Error", stuck: "youeye-ui", forced: 1},
		// The failed forced stop's look fails while the container goes down: the fence then sees it stopped.
		{name: "a core part that stopped after all", fails: -1, forceFails: true, forceState: "Stopped", forceBlind: true, stuck: "youeye-ui", forced: 1, evidence: leftOpenEvidence},
		// After activation a restore may follow: it needs closed writers, so the fence still gives up.
		{name: "does not stop after activation", fails: -1, forceFails: true, activated: true, forced: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			notices := recordNotices(t)
			m, j := keptJournal(t, "service")
			stuck := cmp.Or(tc.stuck, "app-memos")
			b := newStuckBox(t, stuck, -1)
			b.stuck2 = tc.stuck2
			b.begin(j)
			p := b.checkpoint(m, j)
			b.forceFails = true // the checkpoint could not stop it by force either
			if _, err := p.Quiesce(ctx, j); err == nil {
				t.Fatal("fixture: the stuck container stopped")
			}
			// The step failed; the coordinator recovers.
			b.stopTries, b.forced, b.fails, b.forceFails, b.forceState, b.forceBlind = 0, 0, tc.fails, tc.forceFails, tc.forceState, tc.forceBlind
			if tc.startState != "" {
				b.rows[stuck].Status = tc.startState
			}
			for i := range j.Steps {
				if j.Steps[i].Name == "checkpoint" {
					j.Steps[i].State, j.Steps[i].Evidence = "failed", "fixture"
				}
			}
			if tc.activated {
				for i := range j.Steps {
					if j.Steps[i].Name == "checkpoint" {
						j.Steps[i].State = "succeeded"
						j.Steps[i+1].State, j.Steps[i+1].Evidence = "failed", "fixture"
					}
				}
			}
			j.Phase = "recovering"
			for _, name := range coreRecoveryNames(j) {
				j.RecoverySteps = append(j.RecoverySteps, CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: "pending"})
			}
			keptSteps(j.RecoverySteps, "recovery-fence")
			if err := m.saveCore(&j); err != nil {
				t.Fatal(err)
			}
			runner := CoreSystemdRunner{Root: p.Root, Executable: "/usr/local/bin/youeye", CgroupRoot: t.TempDir(), BootID: func() (string, error) { return "fixture-boot", nil }, Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
				return []byte("Id=" + args[2] + "\nLoadState=not-found\n"), nil
			}}
			r := NativeCoreRuntime{Checkpoint: p, Runner: runner}
			evidence, err := r.fenceWithRetries(ctx, j)
			if b.forced != tc.forced {
				t.Fatalf("forced stops: %d, want %d (%v)", b.forced, tc.forced, err)
			}
			if tc.evidence == "" {
				if err == nil || !strings.Contains(err.Error(), "recovery fence gave up after 3 tries") || b.stopTries != 3 {
					t.Fatalf("a fence that cannot close the writer passed: %q %v (tries %d)", evidence, err, b.stopTries)

				}
				return
			}
			if err != nil || !strings.Contains(evidence, tc.evidence) {
				t.Fatalf("fence: %q %v", evidence, err)
			}
			if tc.forced > 0 && !strings.Contains(notices.text(), stuck+" did not stop") {
				t.Fatalf("the forced stop is not in the journal:\n%s", notices.text())
			}
			leftOpen := tc.forceFails
			want := "Stopped"
			if leftOpen {
				want = cmp.Or(tc.forceState, "Running")
			}
			if strings.HasPrefix(evidence, coreFenceLeftOpenEvidence) && strings.Contains(evidence, "closed on try") {
				t.Fatalf("an open fence says it closed: %q", evidence)
			}
			if b.rows[stuck].Status != want {
				t.Fatalf("the stuck writer is %s after the fence", b.rows[stuck].Status)
			}
			// Tries count the first writer's stops (a second one fails before it on the first tries).
			if leftOpen && (!strings.Contains(notices.text(), "the box opens again on the installed release") || (tc.stuck2 == "" && b.stopTries != 3)) {
				t.Fatalf("the open fence is not in the journal (tries %d):\n%s", b.stopTries, notices.text())
			}
			// Named in the order tried (the inventory's): app-legacy before app-memos.
			if tc.stuck2 != "" && (!strings.Contains(notices.text(), "could not stop "+tc.stuck2+", "+stuck+" (") || b.rows[tc.stuck2].Status != "Running") {
				t.Fatalf("not both writers are named, or the second was stopped (%s):\n%s", b.rows[tc.stuck2].Status, notices.text())
			}
			if isCorePart(stuck) {
				return // the steps after the fence start and check the core parts; the rest is the app's case
			}

			// The rest of the recovery: abort without a restore, start what ran, reopen.
			fenced := func(next string) {
				keptSteps(j.RecoverySteps, next)
				for i := range j.RecoverySteps {
					if j.RecoverySteps[i].Name == "recovery-fence" {
						j.RecoverySteps[i].Evidence = evidence
					}
				}
			}
			// Without this request's open fence a writer that still runs (or sits in Error) is refused.
			withEvidence := func(next, fence string) {
				fenced(next)
				for i := range j.RecoverySteps {
					if j.RecoverySteps[i].Name == "recovery-fence" {
						j.RecoverySteps[i].Evidence = fence
					}
				}
				if err := m.saveCore(&j); err != nil {
					t.Fatal(err)
				}
			}
			if leftOpen {
				withEvidence("recovery-paired-restore", "owned native children, fixture")
				if record, err := p.AbortCheckpoint(ctx, j.RequestID); err == nil {
					t.Fatal("the abort passed a writer left open without the open fence's evidence", record.Phase)
				}
			}
			withEvidence("recovery-paired-restore", evidence)
			if record, err := p.AbortCheckpoint(ctx, j.RequestID); err != nil || record.Phase != "aborted-unapplied" {
				t.Fatal("abort:", record.Phase, err)
			}
			if leftOpen {
				// Only this request's own open fence lets the abort pass writers that still run.
				other := j
				other.RecoverySteps = append([]CoreStep(nil), j.RecoverySteps...)
				other.RecoverySteps[0].Evidence = "owned native children, fixture"
				if coreFenceLeftOpen(other) || !coreFenceLeftOpen(j) {
					t.Fatal("coreFenceLeftOpen reads the wrong fence")
				}
			}
			fenced("recovery-health")
			if err := m.saveCore(&j); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui"} { // recoverCoreParts starts them
				if _, err := b.capture(ctx, "incus", "start", name); err != nil {
					t.Fatal(err)
				}
			}
			if leftOpen {
				withEvidence("recovery-health", "owned native children, fixture")
				if err := p.PrepareHealth(ctx, j.RequestID, true, false); err == nil {
					t.Fatal("health passed a writer left open without the open fence's evidence")
				}
				withEvidence("recovery-health", evidence)
			}
			if err := p.PrepareHealth(ctx, j.RequestID, true, false); err != nil {
				t.Fatal("health:", err)
			}
			if leftOpen {
				// A writer left running is recorded as observed, never started or stopped again.
				record, err := p.Read(j)
				if err != nil {
					t.Fatal(err)
				}
				for _, name := range []string{stuck, tc.stuck2} {
					if name == "" || b.rows[name].Status != "Running" {
						continue
					}
					observed := false
					for _, start := range record.RecoveryPowerRestores {
						observed = observed || (start.Name == name && start.State == "observed-running")
					}
					if !observed || b.starts[name] != 0 || b.stops[name] != 0 {
						t.Fatalf("%s: not observed as running (%+v), or started (%d) or stopped (%d)", name, record.RecoveryPowerRestores, b.starts[name], b.stops[name])
					}
				}
			}
			for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui", "app-memos", tc.stuck2} {
				if name == "" {
					continue
				}
				if name == "app-memos" && leftOpen && tc.forceState != "" {
					if b.rows[name].Status != tc.forceState || !strings.Contains(notices.text(), "app-memos is Error after the recovery fence could not stop it") {
						t.Fatalf("app-memos: %s\n%s", b.rows[name].Status, notices.text())
					}
					continue
				}
				if b.rows[name].Status != "Running" {
					t.Fatalf("%s was not started again: %s", name, b.rows[name].Status)
				}
			}
			for i := range j.RecoverySteps {
				j.RecoverySteps[i].State = "succeeded"
				if j.RecoverySteps[i].Name != "recovery-fence" {
					j.RecoverySteps[i].Evidence = "fixture"
				}
			}
			j.Phase = "rolled-back"
			if err := m.saveCore(&j); err != nil {
				t.Fatal(err)
			}
			if _, err := p.ReleaseCompleted(ctx, j.RequestID); err != nil {
				t.Fatal("release:", err)
			}
			for name, row := range b.rows {
				if row.Config["user.youeye.core-request"] != "" {
					t.Fatalf("%s still carries the hold", name)
				}
			}
			if _, err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Read(); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("the box stays closed: %v", err)
			}
		})
	}
}

// Only a native command's failure, an Incus still busy or a lifecycle lock still held is tried again; a changed box
// fails at once, as before.
func TestCoreRecoveryFenceDoesNotRetryAChangedBox(t *testing.T) {
	oldPause := coreFenceRetryPause
	coreFenceRetryPause = 0
	t.Cleanup(func() { coreFenceRetryPause = oldPause })
	m, j := keptJournal(t, "service")
	b := newStuckBox(t, "", 0)
	b.begin(j)
	p := b.checkpoint(m, j)
	j.Phase = "recovering"
	for _, name := range coreRecoveryNames(j) {
		j.RecoverySteps = append(j.RecoverySteps, CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: "pending"})
	}
	keptSteps(j.RecoverySteps, "recovery-fence")
	if err := m.saveCore(&j); err != nil {
		t.Fatal(err)
	}
	runner := CoreSystemdRunner{Root: p.Root, Executable: "/usr/local/bin/youeye", CgroupRoot: t.TempDir(), BootID: func() (string, error) { return "fixture-boot", nil }, Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
		return []byte("Id=" + args[2] + "\nLoadState=not-found\n"), nil
	}}
	p.MachineObservation = func() (CoreMachineIdentity, error) { return CoreMachineIdentity{}, nil }
	lists := 0
	inner := p.Capture
	p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "incus" && args[0] == "list" {
			lists++
		}
		return inner(ctx, program, args...)
	}
	_, err := (NativeCoreRuntime{Checkpoint: p, Runner: runner}).fenceWithRetries(context.Background(), j)
	if err == nil || strings.Contains(err.Error(), "gave up") || !strings.Contains(err.Error(), "recovery machine changed") {
		t.Fatalf("%v", err)
	}
}

// An OCI app under LXC's init gets its own stop signal before Incus's stop (which would cut it off a second after
// SIGTERM); a container whose image runs its own init, or a system container, goes straight to Incus's stop.
func TestCoreWriterStopLetsAnOCIAppFinishFirst(t *testing.T) {
	oldSettle, oldSteady := coreAppStopSettle, coreAppStopSteady
	coreAppStopSettle, coreAppStopSteady = 0, 0
	t.Cleanup(func() { coreAppStopSettle, coreAppStopSteady = oldSettle, oldSteady })
	for _, tc := range []struct {
		name       string
		config     map[string]string
		wantSignal string
	}{
		{"OCI app under LXC's init", map[string]string{"volatile.container.oci": "true", "oci.entrypoint": "docker-entrypoint.sh postgres"}, "TERM"},
		{"OCI app with its own init", map[string]string{"volatile.container.oci": "true", "oci.entrypoint": "/sbin/init"}, ""},
		{"system container", map[string]string{}, ""},
		{"OCI core part Incus restarts", map[string]string{"volatile.container.oci": "true", "oci.entrypoint": "/opt/app/node /opt/app/server.js", "boot.autorestart": "true"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := newStuckBox(t, "", 0)
			row := b.rows["app-photos-db"]
			for k, v := range tc.config {
				row.Config[k] = v
			}
			var order []string
			p := NativeCoreCheckpoint{Capture: func(ctx context.Context, program string, args ...string) ([]byte, error) {
				if program == "incus" && args[0] == "exec" {
					joined := strings.Join(args, " ")
					if args[1] != "app-photos-db" || !strings.Contains(joined, "-- sh -c") || !strings.HasSuffix(joined, "youeye-app-stop "+tc.wantSignal+" 60") {
						t.Fatalf("not the app stop: %s", joined)
					}
					order = append(order, "app stop")
					row.Status = "Stopped" // the app exited, the container with it
					return nil, nil
				}
				if program == "incus" && args[0] == "stop" {
					order = append(order, "incus stop")
				}
				return b.capture(ctx, program, args...)
			}}
			if err := p.stopWriter(context.Background(), "app-photos-db"); err != nil {
				t.Fatal(err)
			}
			want := "incus stop"
			if tc.wantSignal != "" {
				want = "app stop"
			}
			if strings.Join(order, ",") != want || row.Status != "Stopped" {
				t.Fatalf("stops: %v, status %s", order, row.Status)
			}
		})
	}
}

// A stop that Incus reports failed while the container did stop counts as stopped; a container still running after
// it is stopped by force when it is an app's; one of YouEye's own is an error, forced only on the recovery fence's
// last try.
func TestCoreWriterStopDecidesByTheContainersState(t *testing.T) {
	notices := recordNotices(t)
	b := newStuckBox(t, "youeye-ui", -1)
	p := NativeCoreCheckpoint{Capture: b.capture}
	if err := p.stopWriter(context.Background(), "youeye-ui"); err == nil || b.forced != 0 {
		t.Fatal("a running container counted as stopped, or was forced outside the last try", err, b.forced)
	}
	p.forceStop = true
	if err := p.stopWriter(context.Background(), "youeye-ui"); err != nil || b.forced != 1 || b.rows["youeye-ui"].Status != "Stopped" {
		t.Fatal(err, b.forced)
	}
	b = newStuckBox(t, "app-photos", -1)
	p = NativeCoreCheckpoint{Capture: b.capture}
	if err := p.stopWriter(context.Background(), "app-photos"); err != nil || b.forced != 1 || b.rows["app-photos"].Status != "Stopped" {
		t.Fatal("an app that ignores its stop was not stopped by force", err, b.forced)
	}
	if strings.Count(notices.text(), "app-photos did not stop") != 1 {
		t.Fatalf("the forced stop is not one journal line:\n%s", notices.text())
	}
	b.rows["app-photos"].Status = "Running"
	p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "incus" && args[0] == "stop" {
			b.rows["app-photos"].Status = "Stopped" // on its way down already
			return nil, &coreNativeCommandError{Command: "incus stop", ExitCode: 1}
		}
		return b.capture(ctx, program, args...)
	}
	if err := p.stopWriter(context.Background(), "app-photos"); err != nil {
		t.Fatal("a stopped container counted as a failed stop", err)
	}
}

// Before an update's own restart of the host, the running PostgreSQL (an OCI container under LXC's init) is stopped
// by its own fast shutdown with up to 120 s, and started again when the restart is not requested after all.
func TestCoreRestartLetsRunningAppsFinish(t *testing.T) {
	oldSettle, oldSteady := coreAppStopSettle, coreAppStopSteady
	coreAppStopSettle, coreAppStopSteady = 0, 0
	t.Cleanup(func() { coreAppStopSettle, coreAppStopSteady = oldSettle, oldSteady })
	b := newStuckBox(t, "", 0)
	for name, row := range b.rows {
		if name != "youeye-postgres" {
			row.Status = "Stopped" // the checkpoint stopped the writers
		}
	}
	b.rows["youeye-postgres"].Config["volatile.container.oci"] = "true"
	b.rows["youeye-postgres"].Config["oci.entrypoint"] = "docker-entrypoint.sh postgres"
	other := "" // a system container still running: Incus's stop at shutdown is its stop
	for name, row := range b.rows {
		if name != "youeye-postgres" && row.Config["volatile.container.oci"] != "true" && row.Config["image.type"] != "oci" {
			other = name
			row.Status = "Running"
			break
		}
	}
	if other == "" {
		t.Fatal("fixture: no system container")
	}
	stops := []string{}
	p := NativeCoreCheckpoint{Capture: func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "incus" && args[0] == "exec" && strings.Contains(strings.Join(args, " "), "youeye-app-stop") {
			stops = append(stops, args[1]+" "+args[len(args)-2]+" "+args[len(args)-1])
			b.rows[args[1]].Status = "Stopped"
			return nil, nil
		}
		return b.capture(ctx, program, args...)
	}}
	oldPath := coreRestartStopsPath
	coreRestartStopsPath = filepath.Join(t.TempDir(), "core-restart-stops.json")
	t.Cleanup(func() { coreRestartStopsPath = oldPath })
	undo := p.LetRunningAppsFinish(context.Background())
	if strings.Join(stops, ",") != "youeye-postgres TERM 120" || b.rows["youeye-postgres"].Status != "Stopped" {
		t.Fatalf("app stops: %v", stops)
	}
	if record := readCoreRestartStops(); !record["youeye-postgres"] || record[other] {
		t.Fatalf("the record names what the restart's stops stopped: %v", record)
	}
	undo(context.Background())
	if b.rows["youeye-postgres"].Status != "Running" || b.starts["youeye-postgres"] != 1 {
		t.Fatal("PostgreSQL was not started again")
	}
	if _, err := os.Stat(coreRestartStopsPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the record outlived the undo", err)
	}
}

// The stop signal and entry point come from the image's OCI config (its STOPSIGNAL), as the Control Panel reads them.
func TestCoreImageStopFacts(t *testing.T) {
	dir := t.TempDir()
	old := coreIncusImages
	coreIncusImages = dir
	t.Cleanup(func() { coreIncusImages = old })
	write := func(fingerprint, config string, compress bool) {
		var buf bytes.Buffer
		tw := tar.NewWriter(&buf)
		for _, f := range []struct{ name, body string }{{"metadata.yaml", "architecture: x86_64\n"}, {"config.json", config}} {
			if err := tw.WriteHeader(&tar.Header{Name: f.name, Mode: 0600, Size: int64(len(f.body))}); err != nil {
				t.Fatal(err)
			}
			if _, err := tw.Write([]byte(f.body)); err != nil {
				t.Fatal(err)
			}
		}
		if err := tw.Close(); err != nil {
			t.Fatal(err)
		}
		raw := buf.Bytes()
		if compress {
			var z bytes.Buffer
			zw := gzip.NewWriter(&z)
			_, _ = zw.Write(raw)
			_ = zw.Close()
			raw = z.Bytes()
		}
		if err := os.WriteFile(filepath.Join(dir, fingerprint), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("aaaaaaaaaaaa", `{"annotations":{"org.opencontainers.image.stopSignal":"SIGINT"},"process":{"args":["docker-entrypoint.sh","postgres"]}}`, true)
	write("bbbbbbbbbbbb", `{"process":{"args":["/sbin/init"]}}`, false)
	for _, tc := range []struct{ fingerprint, signal, entrypoint string }{
		{"aaaaaaaaaaaa", "INT", "docker-entrypoint.sh"},
		{"bbbbbbbbbbbb", "TERM", "/sbin/init"},
		{"cccccccccccc", "TERM", ""},
		{"../escape", "TERM", ""},
	} {
		if signal, entrypoint := coreImageStopFacts(tc.fingerprint); signal != tc.signal || entrypoint != tc.entrypoint {
			t.Fatalf("%s: %s %q", tc.fingerprint, signal, entrypoint)
		}
	}
	for in, want := range map[string]string{"SIGINT": "INT", "int": "INT", "2": "INT", "15": "TERM", "SIGRTMIN+3": "", "": "", "99": ""} {
		if got := coreNormalStopSignal(in); got != want {
			t.Fatalf("%q: %q, want %q", in, got, want)
		}
	}
}

// A restore that stops names the SQLSTATE and the kind of object in the journal and the step's error, never SQL.
func TestCoreRestoreFailureReason(t *testing.T) {
	for _, tc := range []struct{ stderr, want string }{
		{"psql:<stdin>:1234: ERROR:  42501: permission denied for table accounts\nLOCATION:  aclcheck_error, aclchk.c:2800\nSTATEMENT:  INSERT INTO accounts VALUES ('secret-value');\n", "SQLSTATE 42501 (table)"},
		{"ERROR:  23505: duplicate key value violates unique constraint \"accounts_pkey\"\nDETAIL:  Key (id)=(secret-value) already exists.\n", "SQLSTATE 23505 (constraint)"},
		{"ERROR:  42P07: relation \"secret_table\" already exists\n", "SQLSTATE 42P07 (relation)"},
		{"pg_restore: error: could not read input file: end of file\n", "pg_restore stopped before any SQL ran"},
		{"", "no SQL error was reported"},
	} {
		got := coreRestoreFailureReason(tc.stderr)
		if got != tc.want {
			t.Fatalf("%q: %q, want %q", tc.stderr, got, tc.want)
		}
		if strings.Contains(got, "secret") {
			t.Fatalf("the reason carries data: %q", got)
		}
	}
}

// A failed command's journal line never carries the secrets the box's database credentials travel in: environment
// values given to a command, a `config set` of an environment key, and the same values when the command prints them.
func TestCoreNativeCommandFailureKeepsSecretsOutOfTheJournal(t *testing.T) {
	bin := t.TempDir()
	// The fake prints its arguments back, as a tool may in an error.
	// It also prints a PGOPTIONS secret bare, with and without its base64 padding.
	script := "#!/bin/sh\nprintf 'Error: invalid value: %s\\n' \"$*\" >&2\nfor a in \"$@\"; do case \"$a\" in *copy_password=*) v=\"${a##*copy_password=}\"; printf 'bare %s, unpadded %s\\n' \"$v\" \"${v%%=*}\" >&2 ;; esac; done\nexit 1\n"
	if err := os.WriteFile(filepath.Join(bin, "incus"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	notices := recordNotices(t)
	secrets := []string{"s3cr3t-config-value==", "s3cr3t-pgpassword", "c2VjcmV0LWNvcHk=", "c2VjcmV0LWNvcHk", "s3cr3t-in-a-url", "s3cr3t-setenv"}
	for _, args := range [][]string{
		{"config", "set", "youeye-postgres", "environment.POSTGRES_PASSWORD", secrets[0]},
		{"exec", "youeye-postgres", "--env", "PGPASSWORD=" + secrets[1], "--", "psql", "-tAc", "SELECT 1"},
		{"exec", "youeye-postgres", "--env", "PGOPTIONS=-c youeye.copy_password=" + secrets[2], "--", "psql", "-tAc", "SELECT 1"},
		{"exec", "youeye-postgres", "--env=PGPASSWORD=" + secrets[1], "--", "true"},
		{"config", "set", "app-x", "environment.DATABASE_URL=postgres://app:" + secrets[4] + "@db/app", "limits.cpu=2"},
		{"config", "set", "--target=x", "app-x", "environment.DATABASE_URL", "postgres://app:" + secrets[4] + "@db/app"},
		{"profile", "set", "default", "environment.SESSION_KEY", secrets[0]},
		{"launch", "img", "app-x", "-c", "environment.DATABASE_URL=postgres://app:" + secrets[4] + "@db/app"},
		{"exec", "app-x", "--setenv", "PGPASSWORD=" + secrets[5], "--", "true"},
		{"exec", "app-x", "--", "grep", "-e", "kept-pattern", "/etc/hosts"},
		{"config", "set", "--project", "default", "youeye-postgres", "environment.POSTGRES_PASSWORD", "-" + secrets[5]},
		{"config", "set", "core.trust_password", secrets[5] + "-trust"},
	} {
		if _, err := captureCoreNative(context.Background(), "incus", args...); err == nil {
			t.Fatal("fixture: the command passed")
		}
	}
	journal := notices.text()
	for _, secret := range secrets {
		if strings.Contains(journal, secret) {
			t.Fatalf("a secret reached the journal:\n%s", journal)
		}
	}
	for _, want := range []string{"incus config set youeye-postgres environment.POSTGRES_PASSWORD … (exit status 1)", "--env PGPASSWORD=…", "--env PGOPTIONS=…", "--env=PGPASSWORD=…", "-tAc SELECT 1",
		"environment.DATABASE_URL=… limits.cpu=2", "--target=x app-x environment.DATABASE_URL …", "-c environment.DATABASE_URL=…", "--setenv PGPASSWORD=…", "grep -e kept-pattern",
		"default youeye-postgres environment.POSTGRES_PASSWORD … (exit", "core.trust_password … (exit"} {
		if !strings.Contains(journal, want) {
			t.Fatalf("journal lacks %q:\n%s", want, journal)
		}
	}
}

// An expected failure (an app's stop that ends with its container, a state look while Incus stops it) stays out of
// the journal, and a command's own time limit is the one given.
func TestCoreNativeQuietRunAndItsTimeLimit(t *testing.T) {
	bin := t.TempDir()
	script := "#!/bin/sh\ncase \" $* \" in *\" exec \"*) exit 137 ;; esac\nexec sleep 5\n"
	if err := os.WriteFile(filepath.Join(bin, "incus"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	notices := recordNotices(t)
	_, err := runCoreNative(context.Background(), time.Minute, true, "incus", "exec", "app-x", "--", "sh", "-c", "kill 1")
	var command *coreNativeCommandError
	if !errors.As(err, &command) || command.ExitCode != 137 || notices.text() != "" {
		t.Fatalf("%v %q", err, notices.text())
	}
	started := time.Now()
	if _, err = runCoreNative(context.Background(), 200*time.Millisecond, false, "incus", "query", "/1.0/instances/app-x"); !errors.As(err, &command) || command.ExitCode != -1 || time.Since(started) > 3*time.Second {
		t.Fatalf("the time limit was not the one given: %v after %s", err, time.Since(started))
	}
	if !strings.Contains(notices.text(), "(time limit reached)") {
		t.Fatalf("journal: %q", notices.text())
	}
}

// The update stopped the shared PostgreSQL for a restart of the host that did not happen (the record in /run is
// still there): the recovery fence starts it again and goes on. Without the record it is still refused.
func TestCorePostgresStoppedForARestartThatDidNotHappen(t *testing.T) {
	old := coreRestartStopsPath
	coreRestartStopsPath = filepath.Join(t.TempDir(), "core-restart-stops.json")
	t.Cleanup(func() { coreRestartStopsPath = old })
	if err := writeCoreRestartStops(map[string]bool{"youeye-postgres": true, "app-x": true}); err != nil {
		t.Fatal(err)
	}
	r := newPostgresStoppedRecovery(t, nil, map[string]string{"data": "17"}, oldPostgresFingerprint)
	if _, err := r.p.Fence(context.Background(), r.j.RequestID, r.runner); err != nil {
		t.Fatal("fence:", err)
	}
	if r.status != "Running" {
		t.Fatal("PostgreSQL was not started again")
	}
	if stops := readCoreRestartStops(); stops["youeye-postgres"] || !stops["app-x"] {
		t.Fatalf("record after the start: %v", stops)
	}
}

// A kept tail of the error output that begins inside a value starts at its first full line: the cut value no longer
// matches the scrub.
func TestCoreNativeCommandFailureTailStartsAtALine(t *testing.T) {
	notices := recordNotices(t)
	secret := "s3cr3t-cut-in-two"
	stderr := secret[6:] + "\n" + strings.Repeat("x", coreNativeStderrLimit-len(secret[6:])-len("\nlast line")-1) + "\nlast line"
	if len(stderr) != coreNativeStderrLimit {
		t.Fatalf("fixture: %d bytes", len(stderr))
	}
	_ = coreNativeCommandFailed(context.Background(), errors.New("exit status 1"), "incus", []string{"exec", "app-x", "--env", "PGPASSWORD=" + secret, "--", "true"}, stderr)
	if journal := notices.text(); strings.Contains(journal, secret[6:]) || !strings.Contains(journal, "last line") {
		t.Fatalf("journal: %q", journal)
	}
	// One long line (a JSON error) keeps its cause from its first full word on.
	notices = recordNotices(t)
	stderr = secret[6:] + " " + strings.Repeat("y", coreNativeStderrLimit-len(secret[6:])-len(" the cause\n")-1) + " the cause\n"
	_ = coreNativeCommandFailed(context.Background(), errors.New("exit status 1"), "incus", []string{"exec", "app-x", "--env", "PGPASSWORD=" + secret, "--", "true"}, stderr)
	if journal := notices.text(); strings.Contains(journal, secret[6:]) || !strings.Contains(journal, "the cause") {
		t.Fatalf("journal: %q", journal)
	}
}

// The undo starts a container whose state can't be read all the same, and keeps in the record one it could not
// start, for the recovery fence's next try.
func TestCoreRestartUndoStartsWhatItCannotSee(t *testing.T) {
	oldPath := coreRestartStopsPath
	coreRestartStopsPath = filepath.Join(t.TempDir(), "core-restart-stops.json")
	t.Cleanup(func() { coreRestartStopsPath = oldPath })
	recordNotices(t)
	for _, startFails := range []bool{false, true} {
		if err := writeCoreRestartStops(map[string]bool{"youeye-postgres": true}); err != nil {
			t.Fatal(err)
		}
		starts := 0
		p := NativeCoreCheckpoint{Capture: func(ctx context.Context, program string, args ...string) ([]byte, error) {
			if args[0] == "start" {
				starts++
				if startFails {
					return nil, &coreNativeCommandError{Command: "incus start", ExitCode: 1}
				}
				return nil, nil
			}
			return nil, &coreNativeCommandError{Command: "incus query", ExitCode: 1} // Incus is busy
		}}
		p.startRestartStopped(context.Background(), []string{"youeye-postgres"})
		if starts != 1 || readCoreRestartStops()["youeye-postgres"] != startFails {
			t.Fatalf("start fails %v: %d starts, record %v", startFails, starts, readCoreRestartStops())
		}
	}
	if !coreConfigTrue("1") || !coreConfigTrue("On") || coreConfigTrue("false") || coreConfigTrue("") {
		t.Fatal("Incus booleans")
	}
}

// A container whose app was told to stop but that could not be seen stopped in time (its state unreadable, its
// PostgreSQL still finishing) stays in the record, and the undo starts it.
func TestCoreRestartKeepsAContainerItCouldNotSeeStopped(t *testing.T) {
	oldSettle, oldSteady := coreAppStopSettle, coreAppStopSteady
	coreAppStopSettle, coreAppStopSteady = 0, 0
	t.Cleanup(func() { coreAppStopSettle, coreAppStopSteady = oldSettle, oldSteady })
	oldPath := coreRestartStopsPath
	coreRestartStopsPath = filepath.Join(t.TempDir(), "core-restart-stops.json")
	t.Cleanup(func() { coreRestartStopsPath = oldPath })
	b := newStuckBox(t, "", 0)
	for name, row := range b.rows {
		if name != "youeye-postgres" {
			row.Status = "Stopped"
		}
	}
	b.rows["youeye-postgres"].Config["volatile.container.oci"] = "true"
	b.rows["youeye-postgres"].Config["oci.entrypoint"] = "docker-entrypoint.sh postgres"
	blind := false // Incus answers no state while the container goes down
	p := NativeCoreCheckpoint{Capture: func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "incus" && args[0] == "exec" && strings.Contains(strings.Join(args, " "), "youeye-app-stop") {
			b.rows[args[1]].Status = "Stopped"
			blind = true
			return nil, nil
		}
		if blind && args[0] == "query" && args[1] == "/1.0/instances/youeye-postgres" {
			return nil, &coreNativeCommandError{Command: "incus query", ExitCode: 1}
		}
		if args[0] == "start" {
			blind = false
		}
		return b.capture(ctx, program, args...)
	}}
	undo := p.LetRunningAppsFinish(context.Background())
	if !readCoreRestartStops()["youeye-postgres"] {
		t.Fatal("a container not seen stopped left the record")
	}
	undo(context.Background())
	if b.rows["youeye-postgres"].Status != "Running" || b.starts["youeye-postgres"] != 1 || readCoreRestartStops()["youeye-postgres"] {
		t.Fatalf("undo: %s, %d starts, record %v", b.rows["youeye-postgres"].Status, b.starts["youeye-postgres"], readCoreRestartStops())
	}
}
