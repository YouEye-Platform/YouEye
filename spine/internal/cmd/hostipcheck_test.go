package cmd

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

func TestHostIPMigrationRespectsRetainedSystemMaintenance(t *testing.T) {
	for _, corrupt := range []bool{false, true} {
		t.Run(map[bool]string{false: "owned", true: "unreadable"}[corrupt], func(t *testing.T) {
			barrier := systemupdate.CoreLifecycleBarrier{Root: filepath.Join(t.TempDir(), "app-updates")}
			if err := barrier.Begin(systemupdate.CoreJournal{RequestID: "held-system-update", ManifestSHA256: strings.Repeat("a", 64)}); err != nil {
				t.Fatal(err)
			}
			if corrupt {
				if err := os.WriteFile(filepath.Join(barrier.Root, "core-reservation.json"), []byte("interrupted"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			for _, opts := range []hostIPMigrationOptions{{Startup: true}, {Force: true}} {
				result, err := runHostIPMigrationWithLifecycle(opts, barrier)
				if err == nil || !strings.Contains(err.Error(), "owns the platform lifecycle") || result != (hostIPMigrationResult{}) {
					t.Fatalf("maintenance did not prevent host/container work: result=%+v err=%v", result, err)
				}
				// A held platform is expected while an update runs: the startup check says it waits. Before
				// 0.6.15 it logged "ERROR: System update or recovery owns the platform lifecycle" at every
				// retry (18 times in one update). An unreadable reservation is still an error.
				line := hostIPRetryLine(err, 5*time.Second, 1)
				if corrupt != strings.HasPrefix(line, "ERROR: ") || (!corrupt && !strings.HasPrefix(line, "waiting: System update or recovery owns the platform lifecycle; checking again in 5s")) {
					t.Fatalf("retry line for corrupt=%v: %q", corrupt, line)
				}
			}
		})
	}
}

func TestValidatePiholeAuthResponse(t *testing.T) {
	tests := []struct {
		name    string
		body    string
		wantErr bool
	}{
		{
			name:    "valid session",
			body:    `{"session":{"valid":true,"sid":"sid-123","csrf":"csrf-123","validity":1800}}`,
			wantErr: false,
		},
		{
			name:    "invalid session",
			body:    `{"session":{"valid":false,"message":"wrong password"}}`,
			wantErr: true,
		},
		{
			name:    "missing csrf",
			body:    `{"session":{"valid":true,"sid":"sid-123"}}`,
			wantErr: true,
		},
		{
			name:    "missing sid",
			body:    `{"session":{"valid":true,"csrf":"csrf-123"}}`,
			wantErr: true,
		},
		{
			name:    "missing session",
			body:    `{"error":{"message":"not ready"}}`,
			wantErr: true,
		},
		{
			name:    "malformed",
			body:    `not-json`,
			wantErr: true,
		},
		{
			name:    "empty",
			body:    ``,
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := validatePiholeAuthResponse([]byte(tt.body))
			if tt.wantErr && err == nil {
				t.Fatalf("expected error")
			}
			if !tt.wantErr && err != nil {
				t.Fatalf("expected nil error, got %v", err)
			}
		})
	}
}

func TestControlPanelBootGuaranteeBeforeUnchangedIPReturn(t *testing.T) {
	sourceBytes, err := os.ReadFile("hostipcheck.go")
	if err != nil {
		t.Fatalf("read hostipcheck.go: %v", err)
	}
	source := string(sourceBytes)

	cpBootstrap := strings.Index(source, "if err := ensureControlPanelBootRunning")
	if cpBootstrap < 0 {
		t.Fatalf("host-IP startup path must call ensureControlPanelBootRunning")
	}

	unchangedReturn := strings.Index(source, `host IP unchanged (%s); pihole lifecycle handled`)
	if unchangedReturn < 0 {
		t.Fatalf("host-IP startup path must keep the unchanged-IP fast return")
	}
	if cpBootstrap > unchangedReturn {
		t.Fatalf("control panel boot guarantee must happen before unchanged-IP fast return")
	}
}

// The Incus readiness gate must run before ANY incus mutation in the
// migration. On cloned boots the daemon is socket-activated moments before
// the migration runs; mutating a starting daemon produced the torn
// proxy0/proxy1 state on clone .78 (2026-07-03).
func TestIncusReadinessGateBeforeFirstIncusMutation(t *testing.T) {
	source := readHostIPCheckSource(t)

	gate := strings.Index(source, "if err := waitForIncusReady(")
	if gate < 0 {
		t.Fatalf("runHostIPMigration must gate on waitForIncusReady")
	}
	firstMutation := strings.Index(source, "if err := ensurePiholeAutostartDisabled(")
	if firstMutation < 0 {
		t.Fatalf("expected ensurePiholeAutostartDisabled call (first incus touch)")
	}
	if gate > firstMutation {
		t.Fatalf("waitForIncusReady must be ordered before the first incus mutation")
	}
}

// Boot must be a convergence loop, not a one-shot: a failed startup attempt
// retries with backoff forever (appliance model — nobody is around to try
// again by hand).
func TestStartupIsConvergenceLoop(t *testing.T) {
	source := readHostIPCheckSource(t)

	if !strings.Contains(source, "startup retry %d") {
		t.Fatalf("runHostIPCheck must retry failed startup attempts")
	}
	if !strings.Contains(source, "startupRetryDelay(err, attempt)") {
		t.Fatalf("startup retries must use the startupRetryDelay backoff schedule")
	}
	if !strings.Contains(source, "runSteadyStateGuard()") {
		t.Fatalf("boot convergence must hand off to the steady-state guard")
	}
}

// The unchanged-IP startup path must report best-effort failures as errors
// so the convergence loop retries them. Silently swallowing them left
// clones with pihole down forever (clone .77, 2026-07-03).
func TestUnchangedPathSurfacesBootIssues(t *testing.T) {
	source := readHostIPCheckSource(t)

	if !strings.Contains(source, `fmt.Errorf("startup issues: %s", strings.Join(bootIssues, "; "))`) {
		t.Fatalf("unchanged-IP path must return collected bootIssues as an error")
	}
	if strings.Count(source, "bootIssues = append(bootIssues,") < 3 {
		t.Fatalf("proxy refresh, pihole start, and CP guarantee failures must all feed bootIssues")
	}
}

// Proxy device migration must verify writes by reading the device back —
// client-side timeouts are "unknown", not "failed" — and must reconcile
// both devices independently so it repairs split TCP/UDP state.
func TestProxyMigrationVerifiesBothDevices(t *testing.T) {
	source := readHostIPCheckSource(t)

	migStart := strings.Index(source, "func migratePiholeProxyDevice(")
	if migStart < 0 {
		t.Fatalf("migratePiholeProxyDevice must exist")
	}
	migBody := source[migStart:]
	if end := strings.Index(migBody[1:], "\nfunc "); end > 0 {
		migBody = migBody[:end+1]
	}
	if !strings.Contains(migBody, "range piholeProxyDevices") {
		t.Fatalf("migratePiholeProxyDevice must iterate both proxy devices")
	}
	if !strings.Contains(migBody, "waitForProxyListen(") {
		t.Fatalf("migratePiholeProxyDevice must verify each device with waitForProxyListen")
	}
	if !strings.Contains(source, `"incus", "config", "device", "get", "youeye-pihole"`) {
		t.Fatalf("proxy verification must read device state back via incus config device get")
	}
}

// The steady-state guard is Spine's self-healing duty for the two containers
// CP's watchdog explicitly excludes: pihole and the Control Panel.
func TestSteadyStateGuardCoversSpineOwnedContainers(t *testing.T) {
	source := readHostIPCheckSource(t)

	guardStart := strings.Index(source, "func checkSteadyState(")
	if guardStart < 0 {
		t.Fatalf("checkSteadyState must exist")
	}
	guardBody := source[guardStart:]
	if end := strings.Index(guardBody[1:], "\nfunc "); end > 0 {
		guardBody = guardBody[:end+1]
	}
	for _, needle := range []string{"youeye-pihole", "youeye-control", "piholeProxyDevices"} {
		if !strings.Contains(guardBody, needle) {
			t.Fatalf("checkSteadyState must cover %s", needle)
		}
	}
}

func TestBootRetryDelaySchedule(t *testing.T) {
	tests := []struct {
		attempt int
		want    string
	}{
		{1, "5s"},
		{2, "10s"},
		{3, "30s"},
		{4, "1m0s"},
		{15, "1m0s"},
		{16, "5m0s"},
		{100, "5m0s"},
	}
	for _, tt := range tests {
		if got := bootRetryDelay(tt.attempt).String(); got != tt.want {
			t.Fatalf("bootRetryDelay(%d) = %s, want %s", tt.attempt, got, tt.want)
		}
	}
}

// While a System update holds the platform the startup check retries at least every minute: after a power cut in
// an update that left Pi-hole running, it is what starts Pi-hole again once the update ends. Other errors keep the
// full backoff.
func TestStartupRetryDelayWhileHeld(t *testing.T) {
	barrier := systemupdate.CoreLifecycleBarrier{Root: filepath.Join(t.TempDir(), "app-updates")}
	if err := barrier.Begin(systemupdate.CoreJournal{RequestID: "held-system-update", ManifestSHA256: strings.Repeat("a", 64)}); err != nil {
		t.Fatal(err)
	}
	_, held := runHostIPMigrationWithLifecycle(hostIPMigrationOptions{Startup: true}, barrier)
	if held == nil {
		t.Fatal("held lifecycle admitted the startup check")
	}
	other := os.ErrPermission
	busy := fmt.Errorf("lifecycle lock: %w", syscall.EWOULDBLOCK)
	for _, tt := range []struct {
		err     error
		attempt int
		want    string
	}{{held, 1, "5s"}, {held, 4, "1m0s"}, {held, 16, "1m0s"}, {held, 100, "1m0s"}, {busy, 16, "1m0s"}, {other, 16, "5m0s"}, {other, 3, "30s"}} {
		if got := startupRetryDelay(tt.err, tt.attempt).String(); got != tt.want {
			t.Fatalf("startupRetryDelay(%v, %d) = %s, want %s", tt.err, tt.attempt, got, tt.want)
		}
	}
}

func readHostIPCheckSource(t *testing.T) string {
	t.Helper()
	sourceBytes, err := os.ReadFile("hostipcheck.go")
	if err != nil {
		t.Fatalf("read hostipcheck.go: %v", err)
	}
	return string(sourceBytes)
}

// A stale HOST_IP can never be repaired by the IP-change path once .host_ip matches the live IP, so the
// unchanged-IP boot path (and the steady-state guard through it) must verify and repair the Control Panel's env file.
func TestUnchangedPathVerifiesControlHostIP(t *testing.T) {
	source := readHostIPCheckSource(t)

	verify := strings.Index(source, "if err := verifyControlHostIPEnv(current, askControlRestart); err != nil")
	if verify < 0 {
		t.Fatalf("unchanged-IP path must call verifyControlHostIPEnv")
	}
	unchangedReturn := strings.Index(source, `host IP unchanged (%s); pihole lifecycle handled`)
	if unchangedReturn < 0 {
		t.Fatalf("expected the unchanged-IP fast return to exist")
	}
	if verify > unchangedReturn {
		t.Fatalf("HOST_IP verification must run before the unchanged-IP fast return")
	}
	if !strings.Contains(source, "container.ControlHostIP()") {
		t.Fatalf("checkSteadyState must probe HOST_IP drift in the Control Panel's env file")
	}
}

// Ready is the daemon's own readiness, not only an answered query: the daemon
// answers queries once its setup is done but holds every instance change until
// its autostart is done, and a box with apps outlasted the 1-minute pihole
// start that way.
func TestWaitForIncusReadyWaitsForTheDaemonsReadiness(t *testing.T) {
	saved := incusProbe
	t.Cleanup(func() { incusProbe = saved })

	var calls []string
	readyAfter := 3
	incusProbe = func(_ time.Duration, name string, args ...string) ([]byte, error) {
		call := name + " " + strings.Join(args, " ")
		calls = append(calls, call)
		if call == "incus query /internal/ready" {
			readyAfter--
			if readyAfter > 0 {
				return []byte("Error: Daemon not ready yet"), errors.New("exit status 1")
			}
		}
		return nil, nil
	}
	if err := waitForIncusReadyEvery(time.Minute, time.Millisecond); err != nil {
		t.Fatalf("waitForIncusReadyEvery: %v", err)
	}
	ready := 0
	for i, call := range calls {
		if call == "incus query /internal/ready" {
			ready++
			if i == 0 || !strings.HasPrefix(calls[i-1], "incus list ") {
				t.Fatalf("each readiness probe follows an instances query: %q", calls)
			}
		}
	}
	if ready != 3 {
		t.Fatalf("readiness probed %d times, want 3: %q", ready, calls)
	}

	// A daemon that never gets ready runs out the budget and says what it waited for.
	incusProbe = func(_ time.Duration, name string, args ...string) ([]byte, error) {
		if args[0] == "query" {
			return []byte("Error: Daemon not ready yet"), errors.New("exit status 1")
		}
		return nil, nil
	}
	err := waitForIncusReadyEvery(10*time.Millisecond, time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "still starting its instances") || !strings.Contains(err.Error(), "Daemon not ready yet") {
		t.Fatalf("a daemon that never gets ready: %v", err)
	}

	// A daemon that does not answer at all is not probed for readiness.
	calls = nil
	incusProbe = func(_ time.Duration, name string, args ...string) ([]byte, error) {
		calls = append(calls, name+" "+strings.Join(args, " "))
		return []byte("Error: EOF"), errors.New("exit status 1")
	}
	err = waitForIncusReadyEvery(10*time.Millisecond, time.Millisecond)
	if err == nil || strings.Contains(err.Error(), "still starting") {
		t.Fatalf("a daemon that does not answer: %v", err)
	}
	for _, call := range calls {
		if strings.HasPrefix(call, "incus query") {
			t.Fatalf("readiness probed although the daemon did not answer: %q", calls)
		}
	}
}

// On a fresh appliance the first deploy starts this API server; its boot convergence must wait for the deploy to
// finish instead of starting the Pi-hole the deploy has just created stopped.
func TestBootConvergenceWaitsForTheFirstDeploy(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "complete")
	done := make(chan struct{})
	go func() {
		waitForFirstDeploy(true, marker, 5*time.Millisecond)
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("returned before the first deploy finished")
	case <-time.After(50 * time.Millisecond):
	}
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("still waiting after the first deploy finished")
	}

	// Not an appliance in its first deploy: no wait, even with no marker.
	waitForFirstDeploy(false, filepath.Join(t.TempDir(), "missing"), time.Hour)

	source, err := os.ReadFile("hostipcheck.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(source)
	start := strings.Index(body, "func runHostIPCheck(")
	wait := strings.Index(body[start:], "waitForFirstDeploy(firstDeployRunsHere()")
	pass := strings.Index(body[start:], "runHostIPMigration(")
	if wait < 0 || pass < 0 || wait > pass {
		t.Fatal("runHostIPCheck must wait for the first deploy before its first pass")
	}
}
