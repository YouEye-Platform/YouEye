package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/container"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	incusutil "github.com/youeye-platform/YouEye/spine/internal/incus"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// Migration architecture (post-0.2.18.7 — see YE-Wiki/spine/host-ip-migration.md
// for the full story including the two earlier failed designs).
//
// Spine is the canonical owner of youeye-pihole's lifecycle at boot. The
// container is created with `boot.autostart=false`, so Incus does NOT start it
// automatically. Instead, this goroutine runs at the start of every
// `spine api serve` and:
//
//   1. Ensures pihole has boot.autostart=false (idempotent migration for
//      installs that predate this feature).
//
//   2. Refreshes pihole's port-53 proxy device listen address to the
//      current host primary IP. This is a pure metadata edit — pihole is
//      stopped at this point so Incus does not try to hot-reconcile a live
//      proxy and the call cannot hang.
//
//   3. Starts pihole. With the proxy device matching the current host IP,
//      the bind succeeds and pihole comes up cleanly.
//
//   4. Ensures the Control Panel container is running. Spine owns the
//      Spine↔CP boundary; CP owns the rest of the platform.
//
//   5. If the stored .host_ip differs from the current IP, runs the rest
//      of the migration: CP HOST_IP env and dnsmasq_lines (the Control
//      Panel's DNS step). Persists the new IP to .host_ip last.
//
// EVERY exec.Command in this file uses CommandContext with an explicit
// timeout via runWithTimeout. The lesson from the 0.2.18.5 hang was that
// a goroutine blocking on a hung child process is invisible to systemd
// and will eventually take down the migration on every subsequent boot
// too. With timeouts, every step has a known upper bound and a clean
// error path.
//
// Why this design replaces the earlier ExecStartPre approach (0.2.18.6):
//   - 0.2.18.6 ran the proxy device fix as ExecStartPre of spine.service,
//     ordered After=incus.service Before=incus-startup.service. The
//     assumption was that `incus-startup.service` brings up boot.autostart
//     containers. WRONG — `incus.service` itself brings them up before
//     `waitready` returns. By the time spine.service was allowed to run,
//     pihole was already up with the stale listen address and `incus
//     config device set` against it hung (the same hang we were trying
//     to avoid).
//
//   - The fix is structural: don't let Incus autostart pihole at all.
//     Then there's no race — by the time Spine runs, pihole is guaranteed
//     stopped, and the device update is always safe.

// hostIPLog is the prefix used by every line emitted by this routine.
// Filter with `journalctl -u spine -b | grep host-ip`.
// Each line carries the journal level its words give it (logging.LevelOf: "ERROR", "WARNING", "failed") and the
// op id of the convergence it belongs to (op=boot-…, op=repair-…).
func hostIPLog(format string, args ...interface{}) {
	op, _ := hostIPOp.Load().(string)
	logging.Linef("host-ip-check", op, format, args...)
}

// hostIPOp is the convergence running now: the boot's, then each steady-state repair's.
var hostIPOp atomic.Value

const (
	hostIPMigrationLockPath = "/var/run/youeye/host-ip-migration.lock"
	piholePasswordFile      = "/var/lib/youeye/pihole/.web_password"
	migrateMaxAttempts      = 8
	migrateRetryDelay       = 5 * time.Second

	// Incus readiness budgets. A socket-activated incusd on a freshly cloned
	// VM has been observed to need anywhere from 20s (normal cold start) to
	// 10.5 minutes (first-boot incusd SIGKILL + waitready hanging on the dead
	// socket until systemd's TimeoutStartSec=600 restarts the unit — clone
	// .77, 2026-07-03). The startup budget must cover the worst case.
	startupIncusReadyBudget     = 15 * time.Minute
	manualIncusReadyBudget      = 90 * time.Second
	steadyStateIncusReadyBudget = 10 * time.Minute

	// Steady-state self-healing guard cadence. Failures must be observed
	// twice, steadyStateConfirmDelay apart, before the guard acts — so a
	// container that is briefly down for an update or manual maintenance is
	// not fought over.
	steadyStateInterval     = 5 * time.Minute
	steadyStateConfirmDelay = 30 * time.Second
)

type hostIPMigrationOptions struct {
	Startup bool
	Force   bool
	Reason  string
	// IncusReadyBudget bounds how long the migration waits for the Incus
	// daemon to answer before giving up. Zero means manualIncusReadyBudget.
	IncusReadyBudget time.Duration
}

type hostIPMigrationResult struct {
	Stored    string
	Current   string
	Changed   bool
	Migrated  bool
	Refreshed bool
	Seeded    bool
}

// runHostIPCheck is launched as a goroutine at the start of `spine api serve`
// (cmd/api.go). It owns pihole's lifecycle at boot and runs the host-IP
// migration if the host's primary IP has changed since the last successful
// migration.
//
// This is a CONVERGENCE LOOP, not a one-shot check. On cloned/template boots
// the first attempts routinely race a cold (or crashed-and-restarting) Incus
// daemon; a single attempt that logs warnings and gives up leaves the platform
// permanently degraded (pihole down, .host_ip stale — clones .77/.78,
// 2026-07-03). Instead we retry with backoff until the boot state converges,
// then hand off to the steady-state guard for the rest of the process
// lifetime.
func runHostIPCheck(_ *config.Config) {
	// Small delay so the first lines of "spine api serve" output are not
	// interleaved with our startup banner.
	time.Sleep(500 * time.Millisecond)
	hostIPOp.Store(logging.NewOpID("boot"))
	waitForFirstDeploy(firstDeployRunsHere(), systemupdate.FirstDeployCompletePath, 5*time.Second)
	// A network change the box restarted in (or whose unit died) puts the
	// previous setting back before the address is checked.
	recoverNetworkChange()
	go newPortGuard().run()

	for attempt := 1; ; attempt++ {
		reason := "startup"
		if attempt > 1 {
			reason = fmt.Sprintf("startup retry %d", attempt)
		}
		_, err := runHostIPMigration(hostIPMigrationOptions{
			Startup:          true,
			Reason:           reason,
			IncusReadyBudget: startupIncusReadyBudget,
		})
		if err == nil {
			if attempt > 1 {
				hostIPLog("boot state converged after %d attempts", attempt)
			}
			break
		}
		delay := startupRetryDelay(err, attempt)
		hostIPLog("%s", hostIPRetryLine(err, delay, attempt))
		time.Sleep(delay)
	}

	runSteadyStateGuard()
}

// firstDeployRunsHere is true on an appliance whose first platform deployment has not finished yet.
func firstDeployRunsHere() bool {
	status, _, err := applianceRuntime()
	if err != nil || status.Kind != "appliance-image" {
		return false
	}
	_, err = os.Stat(systemupdate.FirstDeployCompletePath)
	return errors.Is(err, os.ErrNotExist)
}

// waitForFirstDeploy holds the boot convergence until the first platform deployment has finished (its marker
// exists). Until then that deployment owns the core containers: the Control Panel creates Pi-hole stopped, gives it
// its address and edits its update check before it starts it. The first deploy starts this API server itself, so
// this loop used to run alongside it, retry "start youeye-pihole" every few seconds and start the new container in
// that window; the deploy's own start then failed ("The instance is already running") and the whole first deploy
// with it. Boxes that are not appliances, and appliances already set up, never wait.
func waitForFirstDeploy(running bool, marker string, poll time.Duration) {
	if !running {
		return
	}
	hostIPLog("waiting: the first platform deployment owns the core containers until it finishes")
	for {
		if _, err := os.Stat(marker); err == nil {
			hostIPLog("the first platform deployment finished; checking the core containers")
			return
		}
		time.Sleep(poll)
	}
}

// hostIPRetryLine is the log line for a startup pass that did not finish. A
// pass refused because a System update, a recovery or an independent copy
// holds the platform is expected (the API service restarts in the middle of
// every update that changes Spine) and is not an error: the check waits and
// runs when the hold is gone. Everything else is an error, as before.
func hostIPRetryLine(err error, delay time.Duration, attempt int) string {
	if errors.Is(err, systemupdate.ErrCoreLifecycleHeld) {
		return fmt.Sprintf("waiting: %v; checking again in %s (attempt %d)", err, delay, attempt)
	}
	return fmt.Sprintf("ERROR: %v — retrying in %s (attempt %d)", err, delay, attempt)
}

// startupRetryDelay is bootRetryDelay(attempt), at most a minute while a System update, a recovery or a copy holds
// the platform, or its lifecycle lock is busy for a moment (the update's release holds it). The check is cheap then
// (a read of the hold), and it is what starts Pi-hole after a boot: an update with no host part leaves Pi-hole to
// Spine (its boot.autostart is false), so after a power cut in the middle of such an update DNS comes back within a
// minute of the update's end instead of up to five.
func startupRetryDelay(err error, attempt int) time.Duration {
	delay := bootRetryDelay(attempt)
	waiting := errors.Is(err, systemupdate.ErrCoreLifecycleHeld) || errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN)
	if waiting && delay > time.Minute {
		delay = time.Minute
	}
	return delay
}

// bootRetryDelay implements the boot-convergence backoff: quick retries first
// (a healthy Incus cold start is ~20s), then a steady once-a-minute cadence
// through the incusd worst case, then a low-noise five-minute cadence forever.
// The loop never gives up — on an appliance there is nobody to try again.
func bootRetryDelay(attempt int) time.Duration {
	switch {
	case attempt <= 1:
		return 5 * time.Second
	case attempt == 2:
		return 10 * time.Second
	case attempt == 3:
		return 30 * time.Second
	case attempt <= 15:
		return time.Minute
	default:
		return 5 * time.Minute
	}
}

// runSteadyStateGuard is the long-lived self-healing loop for the pieces of
// the platform Spine owns: pihole (proxy devices + running state) and the
// Control Panel container. CP's own watchdog covers everything else and
// explicitly excludes these two. Runs in the runHostIPCheck goroutine after
// boot convergence.
func runSteadyStateGuard() {
	hostIPLog("steady-state guard active (checks every %s)", steadyStateInterval)
	for {
		time.Sleep(steadyStateInterval)
		recoverNetworkChange()
		if networkChangeOpen() {
			// A change in progress moves the box's services itself; a repair now could take the host-IP lock
			// first and make the change's own move fail and undo a setting that works.
			continue
		}
		issues := checkSteadyState()
		if len(issues) == 0 {
			continue
		}
		hostIPOp.Store(logging.NewOpID("repair"))
		hostIPLog("steady-state: detected %s; confirming in %s", strings.Join(issues, "; "), steadyStateConfirmDelay)
		time.Sleep(steadyStateConfirmDelay)
		if networkChangeOpen() {
			hostIPLog("steady-state: a network change started; leaving it to the change")
			continue
		}
		issues = checkSteadyState()
		if len(issues) == 0 {
			hostIPLog("steady-state: cleared on re-check; no action")
			continue
		}
		hostIPLog("steady-state: confirmed %s; reconciling", strings.Join(issues, "; "))
		if _, err := runHostIPMigration(hostIPMigrationOptions{
			Startup:          true,
			Reason:           "steady-state repair",
			IncusReadyBudget: steadyStateIncusReadyBudget,
		}); err != nil {
			hostIPLog("steady-state: reconcile failed: %v (next check in %s)", err, steadyStateInterval)
		}
	}
}

// checkSteadyState returns a list of human-readable divergences from the
// desired steady state, or nil when everything Spine owns looks healthy.
func checkSteadyState() []string {
	var issues []string

	current := util.GetPrimaryIP()
	if current == "" || current == "<your-ip>" {
		// Without a host IP there is no desired state to reconcile toward;
		// the network is more broken than anything this loop could repair.
		return nil
	}

	if stored, err := util.ReadStoredHostIP(); err == nil && stored != "" && stored != current {
		issues = append(issues, fmt.Sprintf("host IP changed (%s -> %s)", stored, current))
	}

	piholeRunning, err := isContainerRunning("youeye-pihole")
	if err != nil {
		// Incus itself unreachable — reconcile will wait for readiness.
		return append(issues, fmt.Sprintf("incus unreachable (%v)", err))
	}
	if !piholeRunning {
		issues = append(issues, "youeye-pihole not running")
	}

	for _, dev := range piholeProxyDevices {
		desired := fmt.Sprintf("%s:%s:53", dev.proto, current)
		if listen, err := getProxyListen(dev.name); err == nil && listen != desired {
			issues = append(issues, fmt.Sprintf("%s listen is %s (want %s)", dev.name, listen, desired))
		}
	}

	if cpRunning, err := isContainerRunning("youeye-control"); err == nil && !cpRunning {
		issues = append(issues, "youeye-control not running")
	} else if err == nil && cpRunning {
		if err := container.VerifyControlPanelPortProxy("youeye-control", 3000); err != nil {
			issues = append(issues, fmt.Sprintf("Control Panel localhost proxy drift (%v)", err))
		}

		// HOST_IP drift in the Control Panel's env file (read-only probe; repair happens in the reconcile pass via
		// verifyControlHostIPEnv). Only checked while the container is running — a stopped container is already
		// an issue.
		if val, err := container.ControlHostIP(); err == nil && val != current {
			issues = append(issues, fmt.Sprintf("the Control Panel's HOST_IP is %s (want %s)", val, current))
		}
	}

	issues = append(issues, container.CheckUIEgressBlock()...)

	return issues
}

func runHostIPMigration(opts hostIPMigrationOptions) (hostIPMigrationResult, error) {
	return runHostIPMigrationWithLifecycle(opts, systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot})
}

func runHostIPMigrationWithLifecycle(opts hostIPMigrationOptions, lifecycle systemupdate.CoreLifecycleBarrier) (hostIPMigrationResult, error) {
	// Keep boot and steady-state repair out of the coordinator's held writer
	// set. Hold shared admission through every container/network mutation so a
	// checkpoint cannot begin halfway through an already-admitted refresh.
	admission := &convergenceAdmission{barrier: lifecycle}
	if err := admission.admit(); err != nil {
		return hostIPMigrationResult{}, err
	}
	defer admission.letGo()

	if opts.Reason == "" {
		opts.Reason = "manual refresh"
	}

	unlock, err := acquireHostIPMigrationLock()
	if err != nil {
		return hostIPMigrationResult{}, err
	}
	defer unlock()

	if err := admission.admitOutsideCopy(); err != nil {
		return hostIPMigrationResult{}, err
	}

	result := hostIPMigrationResult{}

	current := util.GetPrimaryIP()
	if current == "" || current == "<your-ip>" {
		return result, fmt.Errorf("could not detect primary host IP (got %q)", current)
	}
	result.Current = current

	stored, err := util.ReadStoredHostIP()
	if err != nil {
		return result, fmt.Errorf("failed to read %s: %v", util.HostIPFile, err)
	}
	result.Stored = stored
	result.Changed = stored != "" && stored != current

	if !opts.Startup && !opts.Force && stored == current {
		hostIPLog("%s: host IP unchanged (%s)", opts.Reason, current)
		return result, nil
	}

	hostIPLog("%s: current host IP is %s", opts.Reason, current)

	// ─── Step 0a — Wait for Incus to be ready ──────────────────────────
	// Every step below shells out to the incus CLI. On cloned boots the
	// daemon is socket-activated moments before we run and is NOT ready:
	// calls fail with EOF or time out client-side while still being applied
	// server-side later (the torn proxy0/proxy1 split observed on clone
	// .78). Never mutate a daemon that has not proven it can answer reads.
	incusBudget := opts.IncusReadyBudget
	if incusBudget <= 0 {
		incusBudget = manualIncusReadyBudget
	}
	if err := waitForIncusReady(incusBudget); err != nil {
		return result, fmt.Errorf("incus not ready: %v", err)
	}
	if opts.Startup {
		repairIncusStartupUnit()
	}

	// bootIssues collects best-effort failures on the unchanged-IP path.
	// Historically these were logged and swallowed, so the startup call
	// reported success while pihole stayed down forever. Returning them as
	// an error lets the boot convergence loop retry until they clear.
	var bootIssues []string

	// ─── Step 0 — Ensure pihole has autostart disabled ─────────────────
	// Idempotent migration for installs that predate the autostart=false
	// change in CP 0.2.18.5. New installs already have autostart=false set
	// at the manifest level. We do this BEFORE touching the proxy device
	// so that any subsequent unexpected stop doesn't get auto-restarted
	// into the broken state.
	if err := ensurePiholeAutostartDisabled(); err != nil {
		hostIPLog("WARNING: could not disable pihole autostart: %v (continuing — best effort)", err)
	}

	// ─── Step 1 — Update pihole proxy device to current host IP ────────
	// On startup we still refresh the proxy device even if .host_ip has not
	// changed, because it repairs older installs and any manual drift. Manual
	// refresh only reaches this path when the stored and current IP differ.
	piholeRunning, _ := isContainerRunning("youeye-pihole")
	refreshPiholeProxy := true
	if opts.Startup && !opts.Force && !result.Changed && piholeRunning && piholeProxyDevicesMatch(current) {
		refreshPiholeProxy = false
		hostIPLog("pihole already running, host IP unchanged, proxy devices verified; leaving as-is")
	}

	if refreshPiholeProxy && piholeRunning {
		if err := stopContainer("youeye-pihole", 45*time.Second); err != nil {
			if result.Changed {
				return result, fmt.Errorf("failed to stop pihole before proxy device update: %v", err)
			}
			hostIPLog("WARNING: failed to stop pihole before proxy device update: %v", err)
		}
	}
	if refreshPiholeProxy {
		if err := migratePiholeProxyDevice(current); err != nil {
			if result.Changed {
				_ = ensureContainerRunning("youeye-pihole", 30*time.Second)
				return result, fmt.Errorf("pihole proxy device update failed: %v", err)
			}
			hostIPLog("WARNING: pihole proxy device update failed: %v", err)
			bootIssues = append(bootIssues, fmt.Sprintf("pihole proxy device update failed: %v", err))
			// Continue — pihole may still come up if the existing listen
			// happens to be the same as `current`.
		} else {
			hostIPLog("✓ pihole proxy device → %s", current)
		}
	}

	// ─── Step 2 — Start pihole (if not already running) ────────────────
	if err := ensureContainerRunning("youeye-pihole", 60*time.Second); err != nil {
		hostIPLog("ERROR: pihole did not come up: %v (DNS will be degraded; platform still reachable via FQDN through Caddy catch-all + LAN resolver)", err)
		if result.Changed {
			return result, fmt.Errorf("pihole did not come up: %v", err)
		}
		bootIssues = append(bootIssues, fmt.Sprintf("pihole did not come up: %v", err))
		// Don't return — the rest of the migration (CP env, dnsmasq via
		// CP, etc.) doesn't strictly need pihole running. The CP-side
		// step will fail and log a warning, that's OK.
	} else {
		hostIPLog("✓ youeye-pihole running")
	}

	// ─── Step 2b — Ensure Control Panel is running ─────────────────────
	// Spine owns the Spine↔Control Panel boundary. CP owns the rest of the
	// platform, so CP must be alive even when the host IP is unchanged and no
	// network migration is needed. Without this, a cloned/template VM whose CP
	// container is stopped can boot with only Incus-autostart containers running.
	if err := ensureControlPanelBootRunning(60 * time.Second); err != nil {
		if result.Changed || opts.Force {
			return result, fmt.Errorf("control panel boot guarantee failed: %v", err)
		}
		hostIPLog("WARNING: control panel boot guarantee failed: %v", err)
		bootIssues = append(bootIssues, fmt.Sprintf("control panel boot guarantee failed: %v", err))
	}

	// ─── Step 2c — Repair Spine-owned security posture ────────────────
	// These are independent of host-IP changes: existing installs may have
	// missing/stale UI ACLs or a LAN-wide CP :3000 proxy.
	if err := container.RepairControlPanelPortProxy("youeye-control", 3000); err != nil {
		hostIPLog("WARNING: Control Panel localhost proxy repair failed: %v", err)
		bootIssues = append(bootIssues, fmt.Sprintf("Control Panel localhost proxy repair failed: %v", err))
	} else {
		hostIPLog("✓ Control Panel raw proxy is localhost-only")
	}
	if err := container.EnforceUIEgressBlock(); err != nil {
		hostIPLog("WARNING: UI→CP ACL repair failed: %v", err)
		bootIssues = append(bootIssues, fmt.Sprintf("UI→CP ACL repair failed: %v", err))
	} else {
		hostIPLog("✓ UI→CP ACL enforced")
	}

	// ─── Step 2d — Verify the Control Panel's HOST_IP (unchanged path too) ─
	// A stale HOST_IP can never be repaired by the IP-change path once .host_ip matches the live IP, so verify the
	// env file on every boot and steady-state pass. The changed path re-syncs it in Step 4 anyway. The restart that
	// makes the Control Panel read it is asked for, not waited for: it waits for app work (and this pass), and the
	// pass goes on to keep Pi-hole and the containers in order meanwhile. A forced refresh waits for it in Step 4.
	if !result.Changed {
		if err := verifyControlHostIPEnv(current, askControlRestart); err != nil {
			hostIPLog("WARNING: the Control Panel's HOST_IP verification failed: %v", err)
			bootIssues = append(bootIssues, fmt.Sprintf("the Control Panel's HOST_IP verification failed: %v", err))
		}
	}

	// ─── Step 3 — IP-change detection ──────────────────────────────────
	if stored == "" {
		// First run / upgrade-from-pre-feature-Spine: seed the file and
		// exit. The pihole-lifecycle steps above already ran, so pihole
		// is now correctly configured and running.
		if err := util.WriteStoredHostIP(current); err != nil {
			return result, fmt.Errorf("failed to seed %s with %s: %v", util.HostIPFile, current, err)
		}
		result.Seeded = true
		hostIPLog("first run — recorded current IP %s", current)
		if !opts.Force {
			if len(bootIssues) > 0 {
				return result, fmt.Errorf("startup issues: %s", strings.Join(bootIssues, "; "))
			}
			return result, nil
		}
		stored = current
		result.Stored = current
	}

	if !result.Changed && !opts.Force {
		if len(bootIssues) > 0 {
			return result, fmt.Errorf("startup issues: %s", strings.Join(bootIssues, "; "))
		}
		hostIPLog("host IP unchanged (%s); pihole lifecycle handled", current)
		return result, nil
	}

	if result.Changed {
		hostIPLog("HOST IP CHANGED: %s → %s; running CP-side migration", stored, current)
	} else {
		hostIPLog("host IP unchanged (%s); refreshing CP-side network state", current)
	}

	// ─── Step 4 — the Control Panel's HOST_IP (strict) ─────────────────
	if err := ensureContainerRunning("youeye-control", 60*time.Second); err != nil {
		hostIPLog("ERROR (strict): youeye-control container is not running: %v; aborting migration", err)
		return result, fmt.Errorf("youeye-control container is not running: %v", err)
	}
	if err := setControlHostIP(current, admission.restartControlWhenIdle); err != nil {
		hostIPLog("ERROR (strict): the Control Panel's HOST_IP update failed: %v; aborting migration", err)
		return result, fmt.Errorf("the Control Panel's HOST_IP update failed: %w", err)
	}
	hostIPLog("✓ the Control Panel's HOST_IP → %s", current)

	// ─── Step 5 — Wait for CP to come back up ──────────────────────────
	if err := waitForCPHealthy(90 * time.Second); err != nil {
		return result, fmt.Errorf("CP did not become healthy after restart: %v; NOT persisting", err)
	}
	hostIPLog("✓ CP healthy after restart")

	// ─── Step 6 — Wait for Pi-Hole to be reachable from CP ─────────────
	// CP /api/host-ip/migrate calls setDomainDNS which makes an HTTP API
	// call to Pi-Hole. If Pi-Hole isn't responding, setDomainDNS throws,
	// the endpoint catches the error, and returns {ok:true, dns:false}.
	// We need pihole reachable BEFORE calling the migrate endpoint.
	//
	// Bug history (BUG-006, found in 0.2.18.7 physical IP-change test):
	// the goroutine called CP migrate during a window where pihole was
	// down (Step 3 had timed out, Steps 4-5 succeeded for CP, then Step 6
	// hit pihole-down). CP returned {dns:false, caddy:true}. Spine only
	// checked the curl exit code (200), treated as success, persisted
	// .host_ip. Result: dnsmasq_lines stayed on the old IP and the
	// goroutine never retried.
	if err := waitForPiholeHealthy(60 * time.Second); err != nil {
		hostIPLog("WARNING: pihole not reachable: %v; skipping CP-side migration AND skipping persist (next boot will retry)", err)
		return result, fmt.Errorf("pihole not reachable: %v; NOT persisting", err)
	}

	// ─── Step 7 — CP-side DNS migration ────────────────────────────────
	// Now strict: parses the response and refuses to persist if any required
	// DNS step failed.
	var migrateErr error
	for attempt := 1; attempt <= migrateMaxAttempts; attempt++ {
		migrateErr = callCPHostIPMigrate(stored, current, opts.Force)
		if migrateErr == nil {
			break
		}
		if attempt < migrateMaxAttempts {
			hostIPLog("WARNING: CP /api/host-ip/migrate attempt %d/%d failed: %v; retrying in %s", attempt, migrateMaxAttempts, migrateErr, migrateRetryDelay)
			time.Sleep(migrateRetryDelay)
		}
	}
	if migrateErr != nil {
		return result, fmt.Errorf("CP /api/host-ip/migrate failed after %d attempts: %v; NOT persisting", migrateMaxAttempts, migrateErr)
	}
	hostIPLog("✓ CP migrated dnsmasq_lines + caddy route")

	// ─── Persist ───────────────────────────────────────────────────────
	if err := util.WriteStoredHostIP(current); err != nil {
		return result, fmt.Errorf("failed to persist new IP %s to %s: %v", current, util.HostIPFile, err)
	}
	result.Migrated = result.Changed
	result.Refreshed = !result.Changed
	if result.Migrated {
		hostIPLog("HOST IP MIGRATION COMPLETE: %s → %s", stored, current)
	} else {
		hostIPLog("HOST IP NETWORK REFRESH COMPLETE: %s", current)
	}
	return result, nil
}

// startPiholeForCoreHealth is this check's own start of Pi-hole (its DNS proxy on the current address, then the
// start), for a System update's health step after a restart of the box: the update holds the platform until it
// ends, so the boot's check waits, while the update's health needs DNS (Pi-hole is kept running through an update
// with no host part). The rest of the check (the Control Panel's address, a changed address's migration) runs when
// the update has ended.
func startPiholeForCoreHealth(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	unlock, err := acquireHostIPMigrationLock()
	if err != nil {
		return err
	}
	defer unlock()
	if running, _ := isContainerRunning("youeye-pihole"); running {
		return nil
	}
	current := util.GetPrimaryIP()
	if current == "" || current == "<your-ip>" {
		return fmt.Errorf("could not detect primary host IP (got %q)", current)
	}
	if !piholeProxyDevicesMatch(current) {
		if err := migratePiholeProxyDevice(current); err != nil {
			return fmt.Errorf("pihole proxy device update failed: %v", err)
		}
		hostIPLog("✓ pihole proxy device → %s (System update health)", current)
	}
	if err := ensureContainerRunning("youeye-pihole", 60*time.Second); err != nil {
		return err
	}
	hostIPLog("✓ youeye-pihole running (System update health)")
	return nil
}

// errHostIPMigrationRunning is acquireHostIPMigrationLock's answer while another move holds the lock.
var errHostIPMigrationRunning = errors.New("host-IP migration already running")

func acquireHostIPMigrationLock() (func(), error) {
	if err := os.MkdirAll("/var/run/youeye", 0755); err != nil {
		return nil, fmt.Errorf("create lock directory: %v", err)
	}
	f, err := os.OpenFile(hostIPMigrationLockPath, os.O_CREATE|os.O_RDWR, 0644)
	if err != nil {
		return nil, fmt.Errorf("open migration lock: %v", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		if err == syscall.EWOULDBLOCK || err == syscall.EAGAIN {
			return nil, errHostIPMigrationRunning
		}
		return nil, fmt.Errorf("lock migration: %v", err)
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}

// waitForPiholeHealthy polls Pi-Hole's authenticated FTL API from inside
// youeye-control, using the same bridge network path and credentials that
// CP's setDomainDNS call uses. A bare HTTP response from /api/auth is not
// enough: during cold starts the webserver can answer before the auth/session
// subsystem is ready for config writes.
//
// Falling back to the in-container loopback probe is allowed only when we
// cannot resolve Pi-Hole's bridge IP at all, and even that fallback uses the
// real password/auth contract so it cannot go green before FTL auth works.
func waitForPiholeHealthy(timeout time.Duration) error {
	password, err := readStoredPiholePassword()
	if err != nil {
		return fmt.Errorf("read Pi-Hole password: %v", err)
	}

	piholeIP, err := containerIPv4("youeye-pihole")
	if err != nil {
		hostIPLog("WARNING: could not resolve youeye-pihole bridge IP: %v; falling back to in-container loopback health check", err)
		return waitForPiholeHealthyLoopback(password, timeout)
	}
	return waitForPiholeHealthyFromControl(piholeIP, password, timeout)
}

func waitForPiholeHealthyFromControl(piholeIP, password string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	url := fmt.Sprintf("http://%s:80/api/auth", piholeIP)
	var lastErr error
	for time.Now().Before(deadline) {
		if err := probePiholeAuthFromHost(url, password); err == nil {
			return nil
		} else {
			lastErr = err
		}
		time.Sleep(2 * time.Second)
	}
	return fmt.Errorf("pihole FTL auth did not become ready on %s from the host within %s (last error: %v)", url, timeout, lastErr)
}

func waitForPiholeHealthyLoopback(password string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	url := "http://127.0.0.1:80/api/auth"
	var lastErr error
	for time.Now().Before(deadline) {
		if err := probePiholeAuth("youeye-pihole", url, password); err == nil {
			return nil
		} else {
			lastErr = err
		}
		time.Sleep(2 * time.Second)
	}
	return fmt.Errorf("pihole FTL auth did not become ready on container loopback within %s (last error: %v)", timeout, lastErr)
}

func readStoredPiholePassword() (string, error) {
	passwordBytes, err := os.ReadFile(piholePasswordFile)
	if err == nil {
		password := strings.TrimSpace(string(passwordBytes))
		if password == "" {
			return "", fmt.Errorf("%s is empty", piholePasswordFile)
		}
		return password, nil
	}
	return "", fmt.Errorf("%s unavailable: %v", piholePasswordFile, err)
}

// probePiholeAuthFromHost signs in to Pi-hole's API over the bridge, the network path the Control Panel's own calls
// take (youeye-control has no shell or curl to probe from).
func probePiholeAuthFromHost(url, password string) error {
	payload, err := json.Marshal(map[string]string{"password": password})
	if err != nil {
		return fmt.Errorf("build auth payload: %v", err)
	}
	client := &http.Client{Timeout: 5 * time.Second}
	response, err := client.Post(url, "application/json", bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("auth over the bridge: %v", err)
	}
	defer response.Body.Close()
	out, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return fmt.Errorf("read auth response: %v", err)
	}
	return validatePiholeAuthResponse(out)
}

func probePiholeAuth(containerName, url, password string) error {
	payload, err := json.Marshal(map[string]string{"password": password})
	if err != nil {
		return fmt.Errorf("build auth payload: %v", err)
	}
	out, err := runWithTimeoutInput(5*time.Second, string(payload), "incus", "exec", containerName, "--",
		"curl", "-sS", "-X", "POST",
		"-H", "Content-Type: application/json",
		"--data-binary", "@-",
		url)
	if err != nil {
		return fmt.Errorf("curl auth from %s: %v: %s", containerName, err, strings.TrimSpace(string(out)))
	}
	return validatePiholeAuthResponse(out)
}

func validatePiholeAuthResponse(out []byte) error {
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return fmt.Errorf("empty auth response")
	}

	var resp struct {
		Session *struct {
			Valid   bool   `json:"valid"`
			SID     string `json:"sid"`
			CSRF    string `json:"csrf"`
			Message string `json:"message"`
		} `json:"session"`
		Error interface{} `json:"error"`
	}
	if err := json.Unmarshal(trimmed, &resp); err != nil {
		return fmt.Errorf("parse auth response %q: %v", truncateForLog(string(trimmed), 240), err)
	}
	if resp.Session == nil {
		return fmt.Errorf("auth response missing session")
	}
	if !resp.Session.Valid {
		if resp.Session.Message != "" {
			return fmt.Errorf("auth session invalid: %s", resp.Session.Message)
		}
		return fmt.Errorf("auth session invalid")
	}
	if resp.Session.SID == "" {
		return fmt.Errorf("auth session valid but sid missing")
	}
	if resp.Session.CSRF == "" {
		return fmt.Errorf("auth session valid but csrf missing")
	}
	return nil
}

func truncateForLog(s string, max int) string {
	if max <= 0 || len(s) <= max {
		return s
	}
	if max <= 3 {
		return s[:max]
	}
	return s[:max-3] + "..."
}

// runWithTimeout is a wrapper around exec.CommandContext that returns the
// combined output and a meaningful error on timeout. Every host-IP-check
// shell-out goes through this — never raw exec.Command.Run() — so the
// migration cannot get stuck on a hung child process.
func runWithTimeout(timeout time.Duration, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	out, err := cmd.CombinedOutput()
	if ctx.Err() == context.DeadlineExceeded {
		return out, fmt.Errorf("timed out after %s running %s %s", timeout, name, strings.Join(args, " "))
	}
	return out, err
}

func runWithTimeoutInput(timeout time.Duration, input string, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.CombinedOutput()
	if ctx.Err() == context.DeadlineExceeded {
		return out, fmt.Errorf("timed out after %s running %s %s", timeout, name, strings.Join(args, " "))
	}
	return out, err
}

// ensurePiholeAutostartDisabled sets boot.autostart=false on youeye-pihole
// if it isn't already. Idempotent: a no-op when the value is already false.
// We check first because `incus config set` triggers a state-update event
// even when the value is unchanged, and we'd rather not generate noise on
// every spine startup.
func ensurePiholeAutostartDisabled() error {
	out, err := runWithTimeout(10*time.Second, "incus", "config", "get", "youeye-pihole", "boot.autostart")
	if err != nil {
		return fmt.Errorf("get boot.autostart: %v: %s", err, strings.TrimSpace(string(out)))
	}
	current := strings.TrimSpace(string(out))
	if current == "false" {
		return nil
	}
	hostIPLog("setting youeye-pihole boot.autostart=false (was %q)", current)
	if out, err := runWithTimeout(10*time.Second, "incus", "config", "set", "youeye-pihole", "boot.autostart", "false"); err != nil {
		return fmt.Errorf("set boot.autostart: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func ensureControlPanelBootRunning(timeout time.Duration) error {
	state, err := containerState("youeye-control")
	if err != nil {
		return fmt.Errorf("inspect: %v", err)
	}
	if state == "" {
		hostIPLog("youeye-control container not present yet; skipping CP boot guarantee")
		return nil
	}
	if err := ensureContainerRunning("youeye-control", timeout); err != nil {
		return err
	}
	if err := waitForCPHealthy(90 * time.Second); err != nil {
		return err
	}
	hostIPLog("✓ youeye-control running")
	return nil
}

// waitForIncusReady blocks until the Incus daemon is ready, or the budget
// elapses. Ready takes two probes: a cheap instances query (the same CLI +
// unix socket + DB path that every mutation below uses) and the daemon's own
// readiness (/internal/ready). The daemon answers queries as soon as its setup
// is done, but it holds every instance change (start, stop, config and device
// edits) until it has started all boot.autostart instances, which takes longer
// the more apps a box has; a change sent before that waits in the daemon and
// runs out its client-side timeout ("pihole did not come up: timed out after
// 1m0s running incus start youeye-pihole" on a box with three apps).
// incus.service no longer waits for that readiness itself (it is up once the
// daemon answers), so this wait does.
// A poll loop of short probes is deliberately used instead of one long
// blocking call — a probe against a dead-but-socket-activated daemon fails
// fast with EOF instead of hanging (which is exactly how `incusd waitready`
// got stuck for 600s on clone .77).
func waitForIncusReady(budget time.Duration) error {
	return waitForIncusReadyEvery(budget, 4*time.Second)
}

// incusProbe runs one readiness probe; tests replace it.
var incusProbe = runWithTimeout

func incusReadyOnce() error {
	out, err := incusProbe(8*time.Second, "incus", "list", "^youeye-pihole$", "-c", "s", "--format", "csv")
	if err != nil {
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
	}
	out, err = incusProbe(8*time.Second, "incus", "query", "/internal/ready")
	if err != nil {
		return fmt.Errorf("the daemon answers but is still starting its instances (%v: %s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func waitForIncusReadyEvery(budget, interval time.Duration) error {
	deadline := time.Now().Add(budget)
	var lastErr error
	for attempt := 1; ; attempt++ {
		lastErr = incusReadyOnce()
		if lastErr == nil {
			if attempt > 1 {
				hostIPLog("✓ incus ready after %d probes", attempt)
			}
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("incus did not become ready within %s (last probe: %v)", budget, lastErr)
		}
		if attempt == 1 || attempt%10 == 0 {
			hostIPLog("waiting for incus to become ready (probe %d: %v)", attempt, lastErr)
		}
		time.Sleep(interval)
	}
}

// repairIncusStartupUnit restarts incus-startup.service if it failed at boot.
// On cloned boots the unit races the socket-activated daemon, gets an EOF,
// and fails permanently (clone .77). A failed oneshot never reaches its
// RemainAfterExit state, so its ExecStop clean-shutdown coordination is lost
// for the whole session. Best-effort: only runs once Incus is known ready.
func repairIncusStartupUnit() {
	out, err := runWithTimeout(10*time.Second, "systemctl", "is-failed", "incus-startup.service")
	if err != nil || strings.TrimSpace(string(out)) != "failed" {
		// `systemctl is-failed` exits 0 only when the unit is failed.
		return
	}
	hostIPLog("incus-startup.service failed at boot (raced incusd activation); restarting it now that incus is ready")
	if out, err := runWithTimeout(90*time.Second, "systemctl", "restart", "incus-startup.service"); err != nil {
		hostIPLog("WARNING: could not repair incus-startup.service: %v: %s", err, strings.TrimSpace(string(out)))
		return
	}
	hostIPLog("✓ incus-startup.service repaired")
}

// piholeProxyDevices are youeye-pihole's host port-53 proxy devices. Both
// must always listen on the same host IP; a split (tcp on one IP, udp on
// another) leaves the container unable to start when the stale IP is no
// longer assigned to the host.
var piholeProxyDevices = []struct {
	name  string
	proto string
}{
	{"proxy0", "tcp"},
	{"proxy1", "udp"},
}

func getProxyListen(device string) (string, error) {
	out, err := runWithTimeout(10*time.Second, "incus", "config", "device", "get", "youeye-pihole", device, "listen")
	if err != nil {
		return "", fmt.Errorf("get %s listen: %v: %s", device, err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}

// piholeProxyDevicesMatch reports whether both proxy devices already listen
// on the given host IP. Any read error counts as a mismatch so the caller
// takes the full verified-refresh path.
func piholeProxyDevicesMatch(hostIP string) bool {
	for _, dev := range piholeProxyDevices {
		desired := fmt.Sprintf("%s:%s:53", dev.proto, hostIP)
		listen, err := getProxyListen(dev.name)
		if err != nil || listen != desired {
			return false
		}
	}
	return true
}

// waitForProxyListen polls a proxy device's listen value until it matches
// the desired address or the timeout elapses. Used as the write-verification
// step: a device set that timed out client-side may still land server-side
// a few seconds later.
func waitForProxyListen(device, desired string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	var last string
	var lastErr error
	for time.Now().Before(deadline) {
		last, lastErr = getProxyListen(device)
		if lastErr == nil && last == desired {
			return nil
		}
		time.Sleep(2 * time.Second)
	}
	if lastErr != nil {
		return fmt.Errorf("%s listen could not be verified as %s within %s (last error: %v)", device, desired, timeout, lastErr)
	}
	return fmt.Errorf("%s listen is %q, want %q (unverified after %s)", device, last, desired, timeout)
}

// migratePiholeProxyDevice rewrites the listen address of youeye-pihole's
// port-53 proxy devices to the new host IP and VERIFIES each write by
// reading the device back.
//
// Two hard-won rules encoded here (clone .78, 2026-07-03):
//   - A client-side timeout on `incus config device set` does NOT mean the
//     change failed. Incus can apply the update after the CLI gives up.
//     Treating the timeout as failure and aborting left proxy0 on the new
//     IP and proxy1 on the old one — a torn state that kept pihole from
//     ever starting. Timeouts are "unknown"; only the read-back decides.
//   - Both devices are reconciled independently and idempotently, so this
//     function also REPAIRS a pre-existing split state on the next run.
//
// With autostart=false this normally runs against a stopped container (pure
// metadata edit). The per-call timeout is a safety net for the degraded case
// where something already started pihole before this routine ran.
func migratePiholeProxyDevice(newIP string) error {
	for _, dev := range piholeProxyDevices {
		desired := fmt.Sprintf("%s:%s:53", dev.proto, newIP)
		if current, err := getProxyListen(dev.name); err == nil && current == desired {
			continue
		}
		if out, err := runWithTimeout(15*time.Second, "incus", "config", "device", "set",
			"youeye-pihole", dev.name, "listen="+desired); err != nil {
			hostIPLog("WARNING: %s (%s) device set returned %v: %s; verifying actual state", dev.name, dev.proto, err, strings.TrimSpace(string(out)))
		}
		if err := waitForProxyListen(dev.name, desired, 30*time.Second); err != nil {
			return fmt.Errorf("%s (%s): %v", dev.name, dev.proto, err)
		}
	}
	return nil
}

// isContainerRunning returns true if the named container is in state RUNNING.
// Used to short-circuit `incus start` calls (and to log warnings when we
// expected a container to be stopped at this point in the boot flow).
func isContainerRunning(name string) (bool, error) {
	state, err := containerState(name)
	if err != nil {
		return false, err
	}
	return state == "RUNNING", nil
}

// ensureContainerRunning starts the named Incus container if it is not
// already running, then polls until its state is RUNNING or the timeout
// elapses.
//
// Critical: treats the "already running" case as success — calling this
// against a container that is already up is a no-op, NOT a fatal error.
// This was BUG-004 in 0.2.18.6, where the strict path aborted because CP
// was already running and `incus start` returned exit-1 with the message
// "The instance is already running".
func ensureContainerRunning(name string, timeout time.Duration) error {
	state, err := containerState(name)
	if err != nil {
		return fmt.Errorf("inspect: %v", err)
	}
	if state == "RUNNING" {
		return nil
	}
	hostIPLog("starting %s (was %s)...", name, state)
	if out, err := runWithTimeout(60*time.Second, "incus", "start", name); err != nil {
		// Defensive: if `incus start` raced with another caller and the
		// container is now RUNNING, treat as success.
		s, ierr := containerState(name)
		if ierr == nil && s == "RUNNING" {
			return nil
		}
		return fmt.Errorf("start: %v: %s", err, strings.TrimSpace(string(out)))
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		s, err := containerState(name)
		if err == nil && s == "RUNNING" {
			return nil
		}
		time.Sleep(2 * time.Second)
	}
	return fmt.Errorf("%s did not reach RUNNING within %s", name, timeout)
}

func stopContainer(name string, timeout time.Duration) error {
	state, err := containerState(name)
	if err != nil {
		return fmt.Errorf("inspect: %v", err)
	}
	if state != "RUNNING" {
		return nil
	}

	hostIPLog("stopping %s before host-IP network migration...", name)
	if out, err := runWithTimeout(timeout, "incus", "stop", name); err != nil {
		hostIPLog("WARNING: graceful stop of %s failed: %v: %s; forcing stop", name, err, strings.TrimSpace(string(out)))
		if out, ferr := runWithTimeout(20*time.Second, "incus", "stop", name, "--force"); ferr != nil {
			return fmt.Errorf("force stop: %v: %s", ferr, strings.TrimSpace(string(out)))
		}
	}

	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		s, err := containerState(name)
		if err == nil && s != "RUNNING" {
			return nil
		}
		time.Sleep(1 * time.Second)
	}
	return fmt.Errorf("%s did not stop within %s", name, timeout)
}

func containerState(name string) (string, error) {
	out, err := runWithTimeout(10*time.Second, "incus", "list", "^"+name+"$", "-c", "s", "--format", "csv")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

func containerIPv4(name string) (string, error) {
	out, err := runWithTimeout(10*time.Second, "incus", "list", "^"+name+"$", "-c", "4", "--format", "csv")
	if err == nil {
		if ip := firstIPv4Token(string(out)); ip != "" {
			return ip, nil
		}
	} else {
		hostIPLog("WARNING: incus list IPv4 lookup for %s failed: %v: %s", name, err, strings.TrimSpace(string(out)))
	}

	if ip, staticErr := incusutil.GetSystemContainerIP(name); staticErr == nil && ip != "" {
		return ip, nil
	}

	if err != nil {
		return "", fmt.Errorf("incus list IPv4 lookup failed: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return "", fmt.Errorf("incus list returned no IPv4 address for %s", name)
}

func firstIPv4Token(output string) string {
	fields := strings.FieldsFunc(output, func(r rune) bool {
		return r == ',' || r == '\n' || r == '\t' || r == ' ' || r == '(' || r == ')'
	})
	for _, field := range fields {
		ip := net.ParseIP(strings.TrimSpace(field))
		if ip != nil && ip.To4() != nil {
			return ip.String()
		}
	}
	return ""
}

// migrateControlHostIPEnv writes HOST_IP into the Control Panel's env file (in its folder on the host) and, when
// it changed, restarts youeye-control to read it. YouEye ID and the dashboard carry no HOST_IP.
// migrateControlHostIPEnv gives the Control Panel its new HOST_IP and restarts it at once: for an independent copy,
// which owns the platform (no app work runs under it).
func migrateControlHostIPEnv(oldIP, newIP string) error {
	_ = oldIP
	return setControlHostIP(newIP, restartControlNow)
}

// restartControlNow restarts youeye-control without waiting for anything.
func restartControlNow() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	return corepart.Native().Restart(ctx, corepart.Control)
}

// setControlHostIP writes HOST_IP into the Control Panel's env file and, when it moved, restarts the Control Panel
// with restart so that it reads it. An env file that already has it while a restart is still asked for (an earlier
// pass wrote it and its wait ended first, or Step 2d asked for it) waits for that restart too: the Control Panel has
// not read it yet.
func setControlHostIP(newIP string, restart func() error) error {
	changed, err := container.SetControlHostIP(newIP)
	if err != nil {
		return fmt.Errorf("youeye-control: %w", err)
	}
	if !changed && !controlRestartAsked() {
		hostIPLog("the Control Panel already has HOST_IP=%s (no change)", newIP)
		return nil
	}
	if err := restart(); err != nil {
		return fmt.Errorf("restart youeye-control: %w", err)
	}
	return nil
}

// askControlRestart asks for a Control Panel restart without waiting for it; controlRestartAsked reports one asked
// for and not made yet, given up ones included (variables so tests can stand in for them).
var (
	askControlRestart = func() error {
		return api.AskControlPanelRestart(GetConfig().API.SocketPath)
	}
	controlRestartAsked = func() bool {
		return api.ControlRestartOwed(GetConfig().API.SocketPath)
	}
)

// verifyControlHostIPEnv repairs a Control Panel env file whose HOST_IP does not match the current host IP. Runs on
// the unchanged-IP boot path and via steady-state repair. An env file already right while a restart is still owed (an
// earlier pass wrote it, and its ask failed or the restart was given up) asks for that restart again: the Control
// Panel has not read the file yet.
func verifyControlHostIPEnv(current string, restart func() error) error {
	ip, err := container.ControlHostIP()
	if err != nil {
		return err
	}
	if ip == current {
		if !controlRestartAsked() {
			return nil
		}
		hostIPLog("the Control Panel has HOST_IP=%s but has not restarted to read it yet; asking again", current)
		if err := restart(); err != nil {
			return fmt.Errorf("restart youeye-control: %w", err)
		}
		return nil
	}
	hostIPLog("repairing stale HOST_IP of the Control Panel → %s", current)
	return setControlHostIP(current, restart)
}

// convergenceAdmission is what the host check holds while it changes containers and networks: the platform's
// ordinary admission (so a System update's checkpoint never begins halfway through it) and the lease that keeps it
// out of an independent copy. Both hold the platform lifecycle lock shared, so they are let go for a Control Panel
// restart, which waits for that lock to be free (restartControlWhenIdle), and taken again after it.
type convergenceAdmission struct {
	barrier   systemupdate.CoreLifecycleBarrier
	ordinary  func()
	copyLease func()
}

func (a *convergenceAdmission) admit() error {
	release, err := a.barrier.AdmitOrdinary()
	if err != nil {
		return err
	}
	a.ordinary = release
	return nil
}

func (a *convergenceAdmission) admitOutsideCopy() error {
	release, err := (systemupdate.CoreLifecycleBarrier{Root: a.barrier.Root}).AdmitOutsideCopy()
	if err != nil {
		return err
	}
	a.copyLease = release
	return nil
}

// letGo releases what is held (safe to call more than once).
func (a *convergenceAdmission) letGo() {
	if a.copyLease != nil {
		a.copyLease()
		a.copyLease = nil
	}
	if a.ordinary != nil {
		a.ordinary()
		a.ordinary = nil
	}
}

// controlRestartWait bounds how long the host check waits for a Control Panel restart that waits for app or platform
// work. An install or an app update ends well within it; when it runs out the restart stays asked for (Spine's
// restarter makes it once the work has ended) and the check tries again later.
var controlRestartWait = time.Hour

// restartWhenIdle is the restart itself (a variable so tests can stand in for it).
var restartWhenIdle = func(ctx context.Context) error {
	return api.RestartControlPanelWhenIdle(ctx, GetConfig().API.SocketPath)
}

// restartControlWhenIdle restarts the Control Panel through Spine's restarter, which waits until no app install,
// update or other platform work runs, so the restart never cuts one off (a clone's new address used to restart the
// Control Panel about 25 s after boot, under the installs started then). The admission is let go meanwhile and taken
// again after the restart; a System update or copy that took the platform in between ends this pass (the check
// tries again). Only Step 4 calls it, and it ends the pass on any error, so nothing runs on without the admission.
func (a *convergenceAdmission) restartControlWhenIdle() error {
	a.letGo()
	hostIPLog("restarting the Control Panel to read its new address; it waits for app work that runs now")
	ctx, cancel := context.WithTimeout(context.Background(), controlRestartWait)
	defer cancel()
	if err := restartWhenIdle(ctx); err != nil {
		return err
	}
	if err := a.admit(); err != nil {
		return fmt.Errorf("after the restart: %w", err)
	}
	if err := a.admitOutsideCopy(); err != nil {
		return fmt.Errorf("after the restart: %w", err)
	}
	return nil
}

// waitForCPHealthy polls the CP /api/setup/config endpoint on its localhost port until it returns success or the
// timeout elapses.
func waitForCPHealthy(timeout time.Duration) error {
	client := &http.Client{Timeout: 5 * time.Second}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		response, err := client.Get(controlPanelLocalURL + "/api/setup/config")
		if err == nil {
			response.Body.Close()
			if response.StatusCode >= 200 && response.StatusCode < 300 {
				return nil
			}
		}
		time.Sleep(2 * time.Second)
	}
	return fmt.Errorf("CP /api/setup/config did not respond within %s", timeout)
}

// controlPanelLocalURL is the Control Panel on the host's loopback (youeye-control's localhost proxy).
const controlPanelLocalURL = "http://127.0.0.1:3000"

// callCPHostIPMigrate POSTs to the CP /api/host-ip/migrate endpoint on its localhost port.
//
// **Strict response parsing (BUG-006 fix from 0.2.18.7)**: the CP endpoint
// catches errors from its sub-steps and ALWAYS returns ok:true with per-step
// flags `dns` and `caddy`. Earlier versions of this function only checked
// the curl exit code, so a partial-failure response (e.g. dns:false because
// Pi-Hole was down) was treated as success and the goroutine persisted the
// new IP — leaving dnsmasq_lines stale forever. Now we parse the JSON and
// require dns:true; caddy:false only means there was no IP-literal route
// to remove.
func callCPHostIPMigrate(oldIP, newIP string, force bool) error {
	secretBytes, err := os.ReadFile("/var/lib/youeye/control/.deploy_secret")
	if err != nil {
		return fmt.Errorf("read deploy secret: %v", err)
	}
	deploySecret := strings.TrimSpace(string(secretBytes))

	body := fmt.Sprintf(`{"old":"%s","new":"%s","force":%t}`, oldIP, newIP, force)

	// The body is read whatever the status, so the error can carry it.
	request, err := http.NewRequest(http.MethodPost, controlPanelLocalURL+"/api/host-ip/migrate", strings.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Deploy-Secret", deploySecret)
	response, err := (&http.Client{Timeout: 30 * time.Second}).Do(request)
	if err != nil {
		return fmt.Errorf("POST /api/host-ip/migrate: %v", err)
	}
	out, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	response.Body.Close()
	if err != nil {
		return fmt.Errorf("read /api/host-ip/migrate: %v", err)
	}

	// Parse {ok, dns, caddy, ...}
	var resp struct {
		OK                     bool   `json:"ok"`
		DNS                    bool   `json:"dns"`
		DNSRequired            *bool  `json:"dnsRequired"`
		ProviderDNS            bool   `json:"providerDns"`
		ProviderDNSRequired    bool   `json:"providerDnsRequired"`
		ProviderDNSError       string `json:"providerDnsError"`
		YouEyeNamesDNS         bool   `json:"youeyeNamesDns"`
		YouEyeNamesDNSRequired bool   `json:"youeyeNamesDnsRequired"`
		YouEyeNamesError       string `json:"youeyeNamesError"`
		Error                  string `json:"error"`
	}
	if jerr := json.Unmarshal(bytes.TrimSpace(out), &resp); jerr != nil {
		return fmt.Errorf("parse response %q: %v", strings.TrimSpace(string(out)), jerr)
	}
	if !resp.OK {
		return fmt.Errorf("endpoint returned not-ok: %s", resp.Error)
	}
	dnsRequired := true
	if resp.DNSRequired != nil {
		dnsRequired = *resp.DNSRequired
	}
	// dns:false means setDomainDNS failed (most likely Pi-Hole was not
	// reachable). This is the BUG-006 case — we MUST return an error so
	// the caller does not persist .host_ip and the next boot retries.
	if dnsRequired && !resp.DNS {
		return fmt.Errorf("endpoint reported dns:false (Pi-Hole likely unreachable when CP tried setDomainDNS)")
	}
	if resp.ProviderDNSRequired && !resp.ProviderDNS {
		if resp.ProviderDNSError != "" {
			return fmt.Errorf("endpoint reported providerDns:false: %s", resp.ProviderDNSError)
		}
		return fmt.Errorf("endpoint reported providerDns:false")
	}
	if resp.YouEyeNamesDNSRequired && !resp.YouEyeNamesDNS {
		if resp.YouEyeNamesError != "" {
			return fmt.Errorf("endpoint reported youeyeNamesDns:false: %s", resp.YouEyeNamesError)
		}
		return fmt.Errorf("endpoint reported youeyeNamesDns:false")
	}
	// caddy:false on its own is OK: the endpoint returns it when there was
	// no IP-literal route to remove, which is the steady state.
	return nil
}
