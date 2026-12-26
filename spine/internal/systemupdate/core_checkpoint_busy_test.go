package systemupdate

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const fixtureNIC = "eth-0123456789a"

func (b *stuckBox) connect(name string) {
	b.rows[name].Devices = map[string]map[string]string{"conn-x": {"type": "nic", "name": fixtureNIC, "network": "yebr-x"}}
}

// A container with an interface added while it ran has a DHCP client that no stop ends: it is ended before the app's
// own signal and Incus's stop. A container without one, or one that does not run, is not entered, and a script that
// fails or hangs leaves the stop as it was.
func TestCoreWriterStopEndsConnectionDhcpClientsFirst(t *testing.T) {
	oldSettle, oldSteady, oldLimit := coreAppStopSettle, coreAppStopSteady, coreNICDhcpStopLimit
	coreAppStopSettle, coreAppStopSteady, coreNICDhcpStopLimit = 0, 0, 200*time.Millisecond
	t.Cleanup(func() { coreAppStopSettle, coreAppStopSteady, coreNICDhcpStopLimit = oldSettle, oldSteady, oldLimit })
	for _, tc := range []struct {
		name  string
		nic   bool
		oci   bool
		state string
		dhcp  func(context.Context) ([]byte, error)
		want  string
	}{
		{name: "an OCI app", nic: true, oci: true, want: "dhcp,app stop"},
		{name: "a system container", nic: true, want: "dhcp,incus stop"},
		{name: "no such interface", oci: true, want: "app stop"},
		{name: "a container between states", nic: true, state: "Error", want: "incus stop"},
		{name: "no shell in the image", nic: true, want: "dhcp,incus stop", dhcp: func(context.Context) ([]byte, error) {
			return nil, &coreNativeCommandError{Command: "incus exec", ExitCode: 127}
		}},
		{name: "a script that hangs", nic: true, oci: true, want: "dhcp,app stop", dhcp: func(ctx context.Context) ([]byte, error) {
			<-ctx.Done()
			return nil, &coreNativeCommandError{Command: "incus exec", ExitCode: -1}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			notices := recordNotices(t)
			b := newStuckBox(t, "", 0)
			row := b.rows["app-photos"]
			if tc.nic {
				b.connect("app-photos")
			}
			if tc.oci {
				row.Config["volatile.container.oci"], row.Config["oci.entrypoint"] = "true", "/bin/photos"
			}
			if tc.state != "" {
				row.Status = tc.state
			}
			order := []string{}
			p := NativeCoreCheckpoint{Capture: func(ctx context.Context, program string, args ...string) ([]byte, error) {
				joined := strings.Join(args, " ")
				switch {
				case args[0] == "exec" && strings.Contains(joined, "youeye-app-stop"):
					order = append(order, "app stop")
					row.Status = "Stopped"
					return nil, nil
				case args[0] == "exec":
					if !strings.HasPrefix(joined, "exec app-photos --user 0 --group 0 -- sh -c ") || !strings.Contains(joined, "NICS='"+fixtureNIC+"'") {
						t.Fatalf("not the DHCP stop: %s", joined)
					}
					order = append(order, "dhcp")
					if tc.dhcp != nil {
						return tc.dhcp(ctx)
					}
					return []byte("stopped 1\n"), nil
				case args[0] == "stop":
					order = append(order, "incus stop")
					row.Status = "Stopped"
					return nil, nil
				}
				return b.capture(ctx, program, args...)
			}}
			if err := p.stopWriter(context.Background(), "app-photos"); err != nil {
				t.Fatal(err)
			}
			if got := strings.Join(order, ","); got != tc.want {
				t.Fatalf("%s, want %s", got, tc.want)
			}
			if tc.dhcp == nil && tc.nic && tc.state == "" && !strings.Contains(notices.text(), "app-photos: ended 1 DHCP client(s)") {
				t.Fatalf("not in the journal: %s", notices.text())
			}
		})
	}
}

// Before the update's own restart of the host the clients go first too.
func TestCoreRestartEndsConnectionDhcpClientsFirst(t *testing.T) {
	oldSettle, oldSteady, oldPath := coreAppStopSettle, coreAppStopSteady, coreRestartStopsPath
	coreAppStopSettle, coreAppStopSteady = 0, 0
	coreRestartStopsPath = filepath.Join(t.TempDir(), "core-restart-stops.json")
	t.Cleanup(func() { coreAppStopSettle, coreAppStopSteady, coreRestartStopsPath = oldSettle, oldSteady, oldPath })
	recordNotices(t)
	b := newStuckBox(t, "", 0)
	for name, row := range b.rows {
		if name != "app-photos" {
			row.Status = "Stopped"
		}
	}
	b.connect("app-photos")
	b.rows["app-photos"].Config["volatile.container.oci"], b.rows["app-photos"].Config["oci.entrypoint"] = "true", "/bin/photos"
	order := []string{}
	p := NativeCoreCheckpoint{Capture: func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if args[0] == "exec" {
			if strings.Contains(strings.Join(args, " "), "youeye-app-stop") {
				order = append(order, "app stop")
				b.rows["app-photos"].Status = "Stopped"
			} else {
				order = append(order, "dhcp")
			}
			return nil, nil
		}
		return b.capture(ctx, program, args...)
	}}
	p.LetRunningAppsFinish(context.Background())
	if strings.Join(order, ",") != "dhcp,app stop" {
		t.Fatal(order)
	}
}

// The script is a POSIX shell's (control-panel/tests/app-network-caddy-nic.spec.ts runs the Control Panel's, and
// spine-dhcp-stop-script.spec.ts holds the two equal).
func TestCoreNICDhcpStopScriptParses(t *testing.T) {
	script := strings.Replace(coreNICDhcpStopScript, "__NICS__", fixtureNIC, 1)
	if out, err := exec.Command("sh", "-n", "-c", script).CombinedOutput(); err != nil || strings.Contains(script, "__") {
		t.Fatalf("%v %s", err, out)
	}
}

// busyBox: Incus refuses to change one container's settings (it is still busy with a stop asked earlier) until
// `refusals` changes were refused, or, with untilForced, until a forced stop.
type busyBox struct {
	*stuckBox
	name        string
	refusals    int // < 0: always
	untilForced bool
	forceWorks  bool
	held        []string // the containers' states when they were labelled
}

func (b *busyBox) capture(ctx context.Context, program string, args ...string) ([]byte, error) {
	if program == "incus" && len(args) > 2 && args[0] == "config" && args[1] == "set" && args[2] == b.name {
		if (b.untilForced && b.forced == 0) || (!b.untilForced && b.refusals != 0) {
			b.refusals--
			return nil, &coreNativeCommandError{Command: "incus config set", ExitCode: 1}
		}
		b.held = append(b.held, b.rows[b.name].Status)
	}
	return b.stuckBox.capture(ctx, program, args...)
}

// Incus refuses to label a container it is still stopping. The fence stops it (an app's by force at once, YouEye's own
// on its last try) and labels it then; when nothing helps on the last try the box opens again with that one named and
// as it is, without a hold, and everything else labelled, stopped and started again.
func TestCoreRecoveryFenceGetsPastAContainerIncusIsStillStopping(t *testing.T) {
	oldPause, oldHold := coreFenceRetryPause, coreHoldPause
	coreFenceRetryPause, coreHoldPause = 0, 0
	t.Cleanup(func() { coreFenceRetryPause, coreHoldPause = oldPause, oldHold })
	for _, tc := range []struct {
		name        string
		busy        string
		refusals    int
		untilForced bool
		forceFails  bool
		activated   bool
		status      string // the container's state when the fence starts
		forced      int
		leftOpen    bool
		gaveUp      bool
	}{
		{name: "refused once", busy: "app-memos", refusals: 1},
		{name: "refused once, stopped meanwhile", busy: "app-memos", refusals: 1, status: "Stopped"},
		{name: "refused until the forced stop", busy: "app-memos", untilForced: true, forced: 1},
		{name: "refused always", busy: "app-memos", refusals: -1, forceFails: true, forced: 3, leftOpen: true},
		{name: "refused always, stopped by force", busy: "app-memos", refusals: -1, forced: 1, leftOpen: true},
		{name: "a core part refused until the forced stop", busy: "youeye-ui", untilForced: true, forced: 1},
		{name: "a core part refused always", busy: "youeye-ui", refusals: -1, forceFails: true, forced: 1, leftOpen: true},
		{name: "refused until the forced stop, after activation", busy: "app-memos", untilForced: true, activated: true, forced: 1},
		{name: "refused always, after activation", busy: "app-memos", refusals: -1, forceFails: true, activated: true, forced: 3, gaveUp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			notices := recordNotices(t)
			m, j := keptJournal(t, "service")
			b := &busyBox{stuckBox: newStuckBox(t, tc.busy, 0), name: tc.busy, refusals: -1}
			b.forceFails, b.fails = true, -1
			b.begin(j)
			p := b.stuckBox.checkpoint(m, j)
			p.Capture = b.capture
			if _, err := p.Quiesce(ctx, j); !errors.Is(err, errCoreNativeCommand) {
				t.Fatal("fixture: the checkpoint passed", err)
			}
			b.refusals, b.untilForced, b.forced, b.stopTries = tc.refusals, tc.untilForced, 0, 0
			b.forceFails = tc.forceFails
			if !tc.untilForced && tc.refusals > 0 {
				b.fails = 0
			}
			if tc.status != "" {
				b.rows[tc.busy].Status = tc.status
			}
			for i := range j.Steps {
				if j.Steps[i].Name == "checkpoint" {
					j.Steps[i].State, j.Steps[i].Evidence = "failed", "fixture"
					if tc.activated {
						j.Steps[i].State = "succeeded"
						j.Steps[i+1].State, j.Steps[i+1].Evidence = "failed", "fixture"
					}
				}
			}
			j.Phase = "recovering"
			for _, name := range coreRecoveryNames(j) {
				j.RecoverySteps = append(j.RecoverySteps, CoreStep{Name: name, RequestID: j.RequestID + "/" + name, State: "pending"})
			}
			// at moves the recovery to one step, the fence's evidence kept.
			evidence := ""
			at := func(next string) {
				keptSteps(j.RecoverySteps, next)
				if j.RecoverySteps[0].State == "succeeded" {
					j.RecoverySteps[0].Evidence = evidence
				}
				if err := m.saveCore(&j); err != nil {
					t.Fatal(err)
				}
			}
			at("recovery-fence")
			runner := CoreSystemdRunner{Root: p.Root, Executable: "/usr/local/bin/youeye", CgroupRoot: t.TempDir(), BootID: func() (string, error) { return "fixture-boot", nil }, Capture: func(_ context.Context, program string, args ...string) ([]byte, error) {
				return []byte("Id=" + args[2] + "\nLoadState=not-found\n"), nil
			}}
			var err error
			evidence, err = (NativeCoreRuntime{Checkpoint: p, Runner: runner}).fenceWithRetries(ctx, j)
			if b.forced != tc.forced {
				t.Fatalf("%d forced stops, want %d (%v)\n%s", b.forced, tc.forced, err, notices.text())
			}
			if tc.gaveUp {
				if err == nil {
					t.Fatal("a fence before a restore passed with an open writer")
				}
				return
			}
			if err != nil || strings.HasPrefix(evidence, coreFenceLeftOpenEvidence) != tc.leftOpen {
				t.Fatalf("fence: %q %v", evidence, err)
			}
			record, err := p.Read(j)
			if err != nil {
				t.Fatal(err)
			}
			for _, c := range record.Inventory.Containers {
				row := b.rows[c.Name]
				switch {
				case c.Kept || c.Name == "youeye-postgres":
					if row.Config["user.youeye.core-request"] != "" || row.Config["boot.autostart"] != *c.Autostart || (c.Running && row.Status != "Running") {
						t.Fatalf("%s was touched: %s %v", c.Name, row.Status, row.Config)
					}
				case tc.leftOpen && c.Name == tc.busy:
					if row.Config["user.youeye.core-request"] != "" || row.Config["boot.autostart"] != "true" {
						t.Fatalf("fixture: %s was held: %v", c.Name, row.Config)
					}
				case row.Status != "Stopped" || row.Config["user.youeye.core-request"] != j.RequestID || row.Config["boot.autostart"] != "false":
					t.Fatalf("%s is not closed: %s %v", c.Name, row.Status, row.Config)
				}
			}
			for _, state := range b.held {
				if state != "Stopped" {
					t.Fatalf("%s was labelled while it was %s", tc.busy, state)
				}
			}
			if tc.leftOpen && !strings.Contains(notices.text(), "could not stop "+tc.busy+" (") {
				t.Fatalf("the open container is not named:\n%s", notices.text())
			}
			if tc.activated {
				return // the restore is not this test's
			}

			// The rest of the recovery: abort, start, release.
			b.refusals, b.untilForced = 0, false // Incus is done with it by then
			at("recovery-paired-restore")
			if record, err := p.AbortCheckpoint(ctx, j.RequestID); err != nil || record.Phase != "aborted-unapplied" {
				t.Fatal("abort:", record.Phase, err)
			}
			at("recovery-health")
			for _, name := range []string{"youeye-control", "youeye-id", "youeye-ui"} { // recoverCoreParts starts them
				if b.rows[name].Status == "Stopped" {
					if _, err := b.capture(ctx, "incus", "start", name); err != nil {
						t.Fatal(err)
					}
				}
			}
			if tc.leftOpen {
				// Only this request's open fence lets a container without its hold pass, and only with its own autostart.
				row := b.rows[tc.busy]
				row.Config["boot.autostart"] = "false"
				if err := p.PrepareHealth(ctx, j.RequestID, true, false); err == nil {
					t.Fatal("health passed an unlabelled container whose autostart was changed")
				}
				row.Config["boot.autostart"] = "true"
				open := evidence
				evidence = "owned native children, fixture"
				at("recovery-health")
				if err := p.PrepareHealth(ctx, j.RequestID, true, false); err == nil {
					t.Fatal("health passed an unlabelled container without the open fence")
				}
				evidence = open
				at("recovery-health")
			}
			if err := p.PrepareHealth(ctx, j.RequestID, true, false); err != nil {
				t.Fatal("health:", err)
			}
			for i := range j.RecoverySteps {
				j.RecoverySteps[i].State = "succeeded"
				if j.RecoverySteps[i].Evidence == "" {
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
			for _, c := range record.Inventory.Containers {
				row := b.rows[c.Name]
				if row.Config["user.youeye.core-request"] != "" || row.Config["boot.autostart"] != *c.Autostart || (c.Running && row.Status != "Running") {
					t.Fatalf("%s after the release: %s %v", c.Name, row.Status, row.Config)
				}
			}
			if _, err := (CoreLifecycleBarrier{Root: filepath.Join(b.data, "state", "app-updates")}).Read(); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("the box stays closed: %v", err)
			}
		})
	}
}

// The checkpoint itself gets past such an app too: it is stopped by force and the update goes on. A container of
// YouEye's own is not forced, and the step fails as before.
func TestCoreCheckpointGoesOnPastAnAppIncusIsStillStopping(t *testing.T) {
	oldHold := coreHoldPause
	coreHoldPause = 0
	t.Cleanup(func() { coreHoldPause = oldHold })
	for _, tc := range []struct {
		name   string
		passes bool
	}{{"app-memos", true}, {"youeye-control", false}} {
		t.Run(tc.name, func(t *testing.T) {
			recordNotices(t)
			m, j := keptJournal(t, "service")
			b := &busyBox{stuckBox: newStuckBox(t, tc.name, -1), name: tc.name, untilForced: true}
			b.begin(j)
			p := b.stuckBox.checkpoint(m, j)
			p.Capture = b.capture
			record, err := p.Quiesce(context.Background(), j)
			if (err == nil) != tc.passes || (b.forced == 1) != tc.passes {
				t.Fatalf("%v, %d forced stops", err, b.forced)
			}
			for name, kept := range keptExpectation() {
				if kept && (b.stops[name] != 0 || b.configs[name] != 0) {
					t.Fatalf("%s is kept and was touched", name)
				}
			}
			if tc.passes {
				b.assertKept(t, record, true)
			}
		})
	}
}

// Incus refuses the hold while the container is between states: the refusal is what comes back, since the fence tries
// that again; another container under the same name is not taken for it.
func TestCoreHoldKeepsTheRefusalOfAContainerBetweenStates(t *testing.T) {
	recordNotices(t)
	m, j := keptJournal(t, "service")
	for _, replaced := range []bool{false, true} {
		b := &busyBox{stuckBox: newStuckBox(t, "app-memos", 0), name: "app-memos", refusals: -1}
		b.begin(j)
		p := b.stuckBox.checkpoint(m, j)
		p.Capture = b.capture
		row := b.rows["app-memos"]
		row.Status = "Stopping"
		c := CoreCheckpointContainer{Name: "app-memos", UUID: row.Config["volatile.uuid"], Running: true}
		if replaced {
			c.UUID = "another"
		}
		if err := p.holdWriter(context.Background(), j, c); err == nil || coreFenceRetryable(err) == replaced {
			t.Fatalf("replaced %v: %v", replaced, err)
		}
	}
}
