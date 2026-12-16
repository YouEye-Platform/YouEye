package cmd

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

func privateLifecycleRoot(t *testing.T) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), "app-updates")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	return root
}

// lifecycleFree reports whether the lifecycle lock could be taken exclusively now (nothing holds it shared).
func lifecycleFree(t *testing.T, root string) bool {
	t.Helper()
	fd, err := syscall.Open(filepath.Join(root, "core-lifecycle.flock"), syscall.O_CREAT|syscall.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(fd)
	if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return false
	}
	_ = syscall.Flock(fd, syscall.LOCK_UN)
	return true
}

// The host address check holds the lifecycle shared while it converges. Its Control Panel restart goes through the
// restarter, which waits for the lifecycle to be free: the check lets go of its own hold while it waits (else the
// restart would wait for the check itself) and takes it again afterwards.
func TestHostIPControlRestartLetsGoOfItsAdmissionWhileItWaits(t *testing.T) {
	root := privateLifecycleRoot(t)
	admission := &convergenceAdmission{barrier: systemupdate.CoreLifecycleBarrier{Root: root}}
	if err := admission.admit(); err != nil {
		t.Fatal(err)
	}
	defer admission.letGo()
	if err := admission.admitOutsideCopy(); err != nil {
		t.Fatal(err)
	}
	if lifecycleFree(t, root) {
		t.Fatal("the check's admission does not hold the lifecycle")
	}
	saved := restartWhenIdle
	defer func() { restartWhenIdle = saved }()
	called, freeDuring := false, false
	restartWhenIdle = func(context.Context) error {
		called, freeDuring = true, lifecycleFree(t, root)
		return nil
	}
	if err := admission.restartControlWhenIdle(); err != nil {
		t.Fatal(err)
	}
	if !called || !freeDuring {
		t.Fatalf("restart called %v, lifecycle free while it waited %v; want both", called, freeDuring)
	}
	if lifecycleFree(t, root) || admission.ordinary == nil || admission.copyLease == nil {
		t.Fatal("the check did not take its admission again after the restart")
	}
}

// A restart that does not come within the bound ends the pass with its error and leaves nothing held.
func TestHostIPControlRestartErrorLeavesNothingHeld(t *testing.T) {
	root := privateLifecycleRoot(t)
	admission := &convergenceAdmission{barrier: systemupdate.CoreLifecycleBarrier{Root: root}}
	if err := admission.admit(); err != nil {
		t.Fatal(err)
	}
	saved := restartWhenIdle
	defer func() { restartWhenIdle = saved }()
	restartWhenIdle = func(context.Context) error { return context.DeadlineExceeded }
	if err := admission.restartControlWhenIdle(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err %v, want the restart's error", err)
	}
	if !lifecycleFree(t, root) {
		t.Fatal("the lifecycle is still held after the restart gave up")
	}
}

func standInFolderRestart(t *testing.T, systemOwns bool, whenIdle func(context.Context) error) (now *int, idle *int) {
	t.Helper()
	savedWait, savedIdle, savedNow, savedReady, savedOwns := folderRestartWait, folderRestartWhenIdle, folderRestartNow, folderWaitForControlPanel, folderRestartSystemOwns
	t.Cleanup(func() {
		folderRestartWait, folderRestartWhenIdle, folderRestartNow, folderWaitForControlPanel, folderRestartSystemOwns = savedWait, savedIdle, savedNow, savedReady, savedOwns
	})
	now, idle = new(int), new(int)
	folderRestartSystemOwns = func() bool { return systemOwns }
	folderRestartNow = func(context.Context, int) error { *now++; return nil }
	folderRestartWhenIdle = func(ctx context.Context) error { *idle++; return whenIdle(ctx) }
	folderWaitForControlPanel = func(int, time.Duration) error { return nil }
	return now, idle
}

// A deploy that resumes on a box in use writes a new token to the Control Panel's folder while an install may run:
// its restart waits for the install (the restarter) instead of cutting it off.
func TestDeployFolderRestartWaitsForAppWork(t *testing.T) {
	installEnded := make(chan struct{})
	restarted := false
	now, idle := standInFolderRestart(t, false, func(ctx context.Context) error {
		select {
		case <-installEnded:
			restarted = true
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	go func() { time.Sleep(100 * time.Millisecond); close(installEnded) }()
	if err := restartControlPanelForFolder(true); err != nil {
		t.Fatal(err)
	}
	if *now != 0 || *idle != 1 || !restarted {
		t.Fatalf("direct %d, through the restarter %d (made %v); want only the restarter, after the install", *now, *idle, restarted)
	}
}

// When app work outlasts the bound, the deploy says so; the restart stays asked for.
func TestDeployFolderRestartSaysWhenAppWorkOutlastsTheBound(t *testing.T) {
	standInFolderRestart(t, false, func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() })
	folderRestartWait = 50 * time.Millisecond
	err := restartControlPanelForFolder(true)
	if err == nil || !strings.Contains(err.Error(), "app work still runs") {
		t.Fatalf("err %v, want the app-work message", err)
	}
}

// A System update or recovery owns the platform and has closed the Control Panel to app work: the restart is made at
// once (the restarter would wait for the update's end).
func TestDeployFolderRestartUnderASystemUpdateIsDirect(t *testing.T) {
	now, idle := standInFolderRestart(t, true, func(context.Context) error { return nil })
	if err := restartControlPanelForFolder(true); err != nil {
		t.Fatal(err)
	}
	if *now != 1 || *idle != 0 {
		t.Fatalf("direct %d, through the restarter %d; want direct", *now, *idle)
	}
	if err := restartControlPanelForFolder(false); err != nil || *now != 1 {
		t.Fatal("an unchanged folder restarted the Control Panel")
	}
}

// The Control Panel reads HOST_IP only when it restarts. An env file that already has the address while its restart is
// still asked for (an earlier pass wrote it and its wait ended first) is not "no change": the pass waits for that
// restart before it asks the Control Panel to migrate.
func TestControlHostIPWaitsForARestartStillAskedFor(t *testing.T) {
	savedRoot, savedAsked := corepart.StateRoot, controlRestartAsked
	t.Cleanup(func() { corepart.StateRoot, controlRestartAsked = savedRoot, savedAsked })
	corepart.StateRoot = t.TempDir()
	if err := os.MkdirAll(corepart.ControlEtc(), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corepart.ControlEtc(), "control.env"), []byte("HOST_IP='10.0.0.7'\n"), 0600); err != nil {
		t.Fatal(err)
	}
	restarts := 0
	restart := func() error { restarts++; return nil }

	asked := false
	controlRestartAsked = func() bool { return asked }
	if err := setControlHostIP("10.0.0.7", restart); err != nil || restarts != 0 {
		t.Fatalf("unchanged address with no restart asked: err %v, restarts %d; want none", err, restarts)
	}
	asked = true
	if err := setControlHostIP("10.0.0.7", restart); err != nil || restarts != 1 {
		t.Fatalf("unchanged address with its restart still asked for: err %v, restarts %d; want the wait", err, restarts)
	}
	asked = false
	if err := setControlHostIP("10.0.0.8", restart); err != nil || restarts != 2 {
		t.Fatalf("new address: err %v, restarts %d; want a restart", err, restarts)
	}
	if ip, _ := os.ReadFile(filepath.Join(corepart.ControlEtc(), "control.env")); !strings.Contains(string(ip), "10.0.0.8") {
		t.Fatalf("env file %q", ip)
	}
	// A platform taken while the restart waited keeps its kind through the error, so the boot check retries within a
	// minute and logs it as waiting.
	held := func() error { return systemupdate.ErrCoreLifecycleHeld }
	if err := setControlHostIP("10.0.0.9", held); !errors.Is(err, systemupdate.ErrCoreLifecycleHeld) {
		t.Fatalf("err %v lost ErrCoreLifecycleHeld", err)
	}
}

// The boot check's own path (Step 2d): an env file an earlier pass already put right, whose restart was never made
// (the ask failed, or the restart was given up), asks for it again on the next pass.
func TestControlHostIPCheckAsksAgainForARestartStillOwed(t *testing.T) {
	savedRoot, savedAsked := corepart.StateRoot, controlRestartAsked
	t.Cleanup(func() { corepart.StateRoot, controlRestartAsked = savedRoot, savedAsked })
	corepart.StateRoot = t.TempDir()
	if err := os.MkdirAll(corepart.ControlEtc(), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corepart.ControlEtc(), "control.env"), []byte("HOST_IP='10.0.0.7'\n"), 0600); err != nil {
		t.Fatal(err)
	}
	asks := 0
	ask := func() error { asks++; return nil }
	owed := false
	controlRestartAsked = func() bool { return owed }
	if err := verifyControlHostIPEnv("10.0.0.7", ask); err != nil || asks != 0 {
		t.Fatalf("right address, nothing owed: err %v, asks %d; want none", err, asks)
	}
	owed = true
	if err := verifyControlHostIPEnv("10.0.0.7", ask); err != nil || asks != 1 {
		t.Fatalf("right address, restart still owed: err %v, asks %d; want one ask", err, asks)
	}
	if err := verifyControlHostIPEnv("10.0.0.7", func() error { return errors.New("no answer") }); err == nil {
		t.Fatal("a failed ask is not reported")
	}
}
