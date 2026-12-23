package cmd

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
)

// A fixed address without all three values is refused before anything runs.
func TestNetworkSetRefusesIncompleteFixedAddress(t *testing.T) {
	cases := []struct {
		args                  []string
		address, gateway, dns string
		want                  string
	}{
		{[]string{"static"}, "192.0.2.50/24", "", "192.0.2.1", "--gateway is missing"},
		{[]string{"static"}, "", "192.0.2.1", "192.0.2.1", "--address is missing"},
		{[]string{"static"}, "192.0.2.50/24", "192.0.2.1", "", "--dns is missing"},
		{[]string{"dhcp"}, "192.0.2.50/24", "", "", "are for a fixed address"},
		{[]string{"wifi"}, "", "", "", "choose dhcp or static"},
	}
	for _, c := range cases {
		networkSetAddress, networkSetGateway, networkSetDNS = c.address, c.gateway, c.dns
		err := networkSetCmd.RunE(networkSetCmd, c.args)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("%v %q %q %q: %v", c.args, c.address, c.gateway, c.dns, err)
		}
	}
	networkSetAddress, networkSetGateway, networkSetDNS = "", "", ""
}

func TestNetworkChangeText(t *testing.T) {
	if got := settingText(networkchangeStatic()); got != "fixed 192.0.2.50/24, gateway 192.0.2.1, DNS 192.0.2.1" {
		t.Fatal(got)
	}
}

func networkchangeStatic() networkchange.IPv4 {
	return networkchange.IPv4{Mode: "static", Address: "192.0.2.50/24", Gateway: "192.0.2.1", DNS: "192.0.2.1"}
}

// A staged System update waits for the person: its own code, saying what to do.
// One that is applying, restarting or being recovered is busy; a finished one
// refuses nothing.
func TestNetworkChangeUpdateRefusal(t *testing.T) {
	for phase, want := range map[string]string{
		"prepared": "update_pending", "applying": "busy", "awaiting-restart": "busy", "cancelling": "busy",
		"needs-recovery": "busy", "recovering": "busy", "committed": "", "cancelled": "", "rolled-back": "",
	} {
		err := networkChangeUpdateRefusal(phase)
		got := ""
		if conflict, ok := err.(*networkchange.ConflictError); ok {
			got = conflict.Code
		} else if err != nil {
			t.Fatalf("%s: %v", phase, err)
		}
		if got != want {
			t.Fatalf("%s: code %q, want %q", phase, got, want)
		}
	}
	if err := networkChangeUpdateRefusal("prepared"); !strings.Contains(err.Error(), "install or cancel it first") {
		t.Fatal(err)
	}
}

// Apps installed or updated, or a backup running: the change is refused with its own code (moving the box's
// services restarts the Control Panel, which waits for that work); idle refuses nothing.
func TestNetworkChangeAppWorkRefusal(t *testing.T) {
	for _, step := range []struct {
		idle bool
		err  error
		want string
	}{{true, nil, ""}, {false, nil, "app_work"}, {false, errors.New("lock unreadable"), "app_work"}} {
		err := networkChangeAppWorkRefusal(step.idle, step.err)
		got := ""
		if conflict, ok := err.(*networkchange.ConflictError); ok {
			got = conflict.Code
		} else if err != nil {
			t.Fatalf("%+v: %v", step, err)
		}
		if got != step.want {
			t.Fatalf("%+v: code %q, want %q", step, got, step.want)
		}
	}
	if err := networkChangeAppWorkRefusal(false, nil); !strings.Contains(err.Error(), "once it is finished") {
		t.Fatal(err)
	}
}

// The change unit outlives the host check's wait for a Control Panel restart, so a wait that runs out ends the
// move with its reason instead of systemd killing the unit under it.
func TestNetworkChangeUnitOutlivesRestartWait(t *testing.T) {
	if networkChangeUnitLimit() <= controlRestartWait {
		t.Fatalf("unit limit %s, restart wait %s", networkChangeUnitLimit(), controlRestartWait)
	}
}

// A host-IP move that was already running when the change started (a steady-state repair, the boot pass) is waited
// for, within a bound; any other failure ends the move at once.
func TestMigrateForNetworkChangeWaitsForARunningMove(t *testing.T) {
	tries := 0
	err := migrateForNetworkChange(context.Background(), func() error {
		tries++
		if tries < 3 {
			return errHostIPMigrationRunning
		}
		return nil
	}, time.Second, time.Millisecond)
	if err != nil || tries != 3 {
		t.Fatalf("err %v after %d tries", err, tries)
	}
	tries = 0
	other := errors.New("CP did not become healthy")
	if err := migrateForNetworkChange(context.Background(), func() error { tries++; return other }, time.Second, time.Millisecond); err != other || tries != 1 {
		t.Fatalf("err %v after %d tries", err, tries)
	}
	started := time.Now()
	if err := migrateForNetworkChange(context.Background(), func() error { return errHostIPMigrationRunning }, 30*time.Millisecond, 5*time.Millisecond); !errors.Is(err, errHostIPMigrationRunning) || time.Since(started) > time.Second {
		t.Fatalf("bounded wait: %v after %s", err, time.Since(started))
	}
	if networkChangeUnitLimit() <= networkChangeMoveWait+controlRestartWait {
		t.Fatal("the unit limit must cover the move's wait and the restart's wait")
	}
}

// A network change runs the boot network step as a change: the offline
// installer's files then excuse no internet only on a box that does not reach
// the release source just before the change. The rest of the environment is
// kept.
func TestNetworkChangeStepRunsAsChange(t *testing.T) {
	t.Setenv("YOUEYE_NETWORK_STEP_TEST", "kept")
	run, err := networkChangeStepCommand(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(run.Env, "YOUEYE_NETWORK_RUN=change") {
		t.Fatalf("the network change's step does not run as a change: %q", run.Env)
	}
	if !slices.Contains(run.Env, "YOUEYE_NETWORK_STEP_TEST=kept") {
		t.Fatal("the network change's step lost the environment")
	}
	if len(run.Args) < 3 || run.Args[1] != "-c" || !strings.Contains(run.Args[2], "network_run=${YOUEYE_NETWORK_RUN:-}") {
		t.Fatalf("not the boot network step: %q", run.Args)
	}
}
