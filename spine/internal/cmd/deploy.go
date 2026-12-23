package cmd

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/boxca"
	"github.com/youeye-platform/YouEye/spine/internal/container"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	hoststorage "github.com/youeye-platform/YouEye/spine/internal/storage"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// deployStorage* cache the storage decision resolved once at the top of
// runDeploy so installIncus() reuses it (avoids re-resolving after the pool
// already exists, which would classify differently). nil when `spine install
// incus` runs standalone — installIncus() then resolves on its own.
var (
	deployStorageDecision *hoststorage.StorageDecision
	deployStoragePlan     *hoststorage.Plan
	deployStoragePolicy   *hoststorage.Policy
)

var deployCmd = &cobra.Command{
	Use:   "deploy",
	Short: "Full deployment (Incus + Control Panel + Infrastructure)",
	Long:  `Deploy the complete YouEye infrastructure including Incus, Control Panel, and all apps.`,
	RunE: func(cmd *cobra.Command, args []string) error {
		return runDeploy()
	},
}

var resumeDeployment bool

func init() {
	deployCmd.Flags().BoolVar(&resumeDeployment, "resume", false,
		"reconcile existing infrastructure and resume required finalisation without reinstalling containers")
}

// waitForSocket waits for the API socket to become available
func waitForSocket(socketPath string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(socketPath); err == nil {
			conn, err := net.DialTimeout("unix", socketPath, 100*time.Millisecond)
			if err == nil {
				conn.Close()
				return nil
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("timeout waiting for socket at %s", socketPath)
}

func runDeploy() error {
	cfg := GetConfig()
	runtimeStatus, manifest, err := applianceRuntime()
	if err != nil {
		return err
	}
	isAppliance := runtimeStatus.Kind == "appliance-image"
	if isAppliance {
		if manifest == nil {
			return fmt.Errorf("appliance manifest is unavailable")
		}
		if err := verifyApplianceImagePrerequisites(*manifest); err != nil {
			return err
		}
		deployment, err := selectApplianceServices(*manifest)
		if err != nil {
			return fmt.Errorf("appliance service selection: %w", err)
		}
		if err := verifyApplianceReleaseSet(deployment, cfg); err != nil {
			return fmt.Errorf("appliance release set: %w", err)
		}
	}

	fmt.Println("========================================")
	fmt.Println("  YouEye Full Deployment")
	fmt.Println("========================================")
	fmt.Println("")
	if resumeDeployment {
		if isAppliance {
			decision, plan, policy, err := resolveStorageDecision()
			if err != nil {
				return err
			}
			if err := prepareApplianceStorage(decision); err != nil {
				return err
			}
			if err := moveOfflineFilesToData(); err != nil {
				return err
			}
			deployStorageDecision = &decision
			deployStoragePlan = &plan
			deployStoragePolicy = &policy
		}
		// Resume must reconcile the exact Control Panel release as well as the
		// infrastructure apps. In particular, a factory-reset reconstruction may
		// leave a complete container but no host-side installed provenance.
		if err := installControl(); err != nil {
			return fmt.Errorf("Control Panel reconciliation failed: %w", err)
		}
		return resumeExistingDeployment()
	}

	// Step 0: ensure Spine itself is up to date before deploying.
	// We never block the deploy on network failures — if the check or the
	// update itself fails we log a warning and continue with the current
	// binary. The SPINE_DEPLOY_UPDATED env var is used as a re-exec guard
	// so a fresh post-update binary doesn't loop forever.

	// Stop the spine systemd service (if running from a previous deploy)
	// before starting a new detached API process. Without this, systemd's
	// Restart=always respawns the old API after pkill, causing two
	// concurrent `spine api serve` processes whose runHostIPCheck goroutines
	// race with the CP's infrastructure deployment (BUG: Pi-Hole "already running").
	exec.Command("systemctl", "stop", "youeye").Run()
	if isAppliance {
		// Persistent /var/lib/incus must be mounted before the baked daemon is
		// reconciled. Stop runtime activity; do not disable or rewrite its unit.
		exec.Command("systemctl", "stop", "incus").Run()
	}
	if !isAppliance {
		exec.Command("systemctl", "disable", "youeye").Run()
	}

	// Kill any remaining API processes (fallback if service wasn't active)
	exec.Command("pkill", "-9", "-f", "youeye api serve").Run()
	exec.Command("pkill", "-9", "-f", "spine api serve").Run()

	// Resolve the storage decision and prepare dedicated-disk data storage
	// BEFORE createDataDirectories(): for a dedicated-disk deploy the
	// default/data dataset must be mounted at /var/lib/youeye so the data
	// directories land on ZFS, not shadowed on the root filesystem.
	emitFirstDeployProgress("storage", "Preparing persistent storage", 36)
	decision, plan, policy, err := resolveStorageDecision()
	if err != nil {
		return err
	}
	if decision.Hint != "" {
		fmt.Printf("  ℹ %s\n", decision.Hint)
	}
	if decision.Kind == hoststorage.DecisionFail {
		return fmt.Errorf("storage: %s", decision.Reason)
	}
	fmt.Printf("Storage plan: %s — %s\n", decision.Kind, decision.Reason)
	if err := prepareApplianceStorage(decision); err != nil {
		return err
	}
	if err := moveOfflineFilesToData(); err != nil {
		return err
	}
	// Cache the resolved decision so installIncus() reuses it instead of
	// re-resolving (which could differ once the pool exists).
	deployStorageDecision = &decision
	deployStoragePlan = &plan
	deployStoragePolicy = &policy

	// Create base data directories (now on ZFS when dedicated-disk-backed).
	createDataDirectories()
	placeBoxCAForCaddy()

	// Step 1: Install Incus
	emitFirstDeployProgress("incus", "Starting the container runtime", 42)
	fmt.Println("[1/4] Installing Incus...")
	if err := installIncus(); err != nil {
		return fmt.Errorf("Incus installation failed: %w", err)
	}
	fmt.Println("")

	// Step 2: Start API server (as detached process)
	emitFirstDeployProgress("system_core", "Starting the System core", 48)
	fmt.Println("[2/4] Starting YouEye API server...")

	socketDir := "/var/run/youeye"
	os.MkdirAll(socketDir, 0755)

	apiCmd := exec.Command("youeye", "api", "serve")
	apiCmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
	apiCmd.Stdout = nil
	apiCmd.Stderr = nil
	apiCmd.Stdin = nil
	if err := apiCmd.Start(); err != nil {
		logging.Linef("", logging.ProcessOp(), "Warning: could not start API server: %v", err)
	} else {
		// Start() leaves the API server as our child even though Setsid gives it
		// an independent session. Always Wait in the background so a SIGTERM'd
		// server is reaped instead of remaining a zombie until deploy exits.
		reapDetachedProcess(apiCmd)
		if err := waitForSocket(cfg.API.SocketPath, 5*time.Second); err != nil {
			logging.Linef("", logging.ProcessOp(), "Warning: API socket not ready: %v", err)
		}
	}
	fmt.Println("✓ API server started")
	fmt.Println("")

	// Ensure swap exists as a safety net for memory pressure
	if !isAppliance {
		ensureSwapFile()
	}

	// Step 3: Deploy Control Panel container
	emitFirstDeployProgress("server_interface", "Installing the Control Panel", 49)
	fmt.Println("[3/4] Deploying Control Panel...")
	if err := installControl(); err != nil {
		return fmt.Errorf("Control Panel deployment failed: %w", err)
	}

	// Step 4: Deploy all infrastructure via Control Panel SSE endpoint
	fmt.Println("\n[4/4] Deploying infrastructure apps via Control Panel...")
	if err := deployInfrastructureViaCP(); err != nil {
		return fmt.Errorf("Infrastructure deployment failed: %w", err)
	}
	if err := installIdentity(true); err != nil {
		return fmt.Errorf("YouEye ID deployment failed: %w", err)
	}

	ip := util.GetPrimaryIP()
	emitFirstDeployProgress("finalizing", "Finishing the platform deployment", 92)
	if err := finalizeDeployment(ip); err != nil {
		return fmt.Errorf("deployment finalisation incomplete: %w", err)
	}

	fmt.Println("")
	fmt.Println("========================================")
	fmt.Println("  Deployment Complete!")
	fmt.Println("========================================")
	fmt.Println("")
	fmt.Printf("Setup URL:     https://%s\n", ip)
	fmt.Printf("Control Panel: http://%s:3000\n", ip)
	fmt.Printf("Pi-Hole DNS:   %s:53\n", ip)
	fmt.Println("")

	return nil
}

// moveOfflineFilesToData moves an offline installer's files from State to the
// data disk once it is ready, where the Control Panel reads them (it sees Data,
// not State). A box installed otherwise has none: nothing to do. Interrupted,
// the next attempt finishes the move. Damaged files are dropped: the box gets
// what it needs over the network instead.
func moveOfflineFilesToData() error {
	err := releasecache.MoveOfflineToData()
	if errors.Is(err, releasecache.ErrOfflineDamaged) {
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: %v; the box downloads its files instead\n", err)
		err = releasecache.RemoveOfflineState()
	}
	if err != nil {
		return fmt.Errorf("moving the offline installer's files to the data disk: %w", err)
	}
	return nil
}

func resumeExistingDeployment() error {
	hostIP := util.GetPrimaryIP()
	placeBoxCAForCaddy()
	if err := requireContainerRunning("youeye-control"); err != nil {
		return fmt.Errorf("cannot resume without the existing Control Panel: %w", err)
	}
	secretBytes, err := os.ReadFile("/var/lib/youeye/control/.deploy_secret")
	if err != nil {
		return fmt.Errorf("cannot read deploy secret: %w", err)
	}
	client := newDeploymentJobClient(deploymentBaseURL, strings.TrimSpace(string(secretBytes)))
	if err := client.execute("reconcile", hostIP); err != nil {
		return fmt.Errorf("infrastructure reconciliation failed: %w", err)
	}
	if err := installIdentity(false); err != nil {
		return fmt.Errorf("YouEye ID reconciliation failed: %w", err)
	}
	emitFirstDeployProgress("finalizing", "Finishing the platform deployment", 92)
	if err := finalizeDeployment(hostIP); err != nil {
		return fmt.Errorf("deployment finalisation incomplete: %w", err)
	}

	fmt.Println("")
	fmt.Println("========================================")
	fmt.Println("  Deployment Resumed and Verified!")
	fmt.Println("========================================")
	fmt.Printf("Setup URL: https://%s\n", hostIP)
	return nil
}

// deployInfrastructureViaCP calls the Control Panel SSE endpoint to deploy
// all infrastructure apps (PostgreSQL, Caddy, Pi-Hole, UI).
func deployInfrastructureViaCP() error {
	hostIP := util.GetPrimaryIP()

	// Read deploy secret from host file (written during CP container creation)
	secretBytes, err := os.ReadFile("/var/lib/youeye/control/.deploy_secret")
	if err != nil {
		return fmt.Errorf("cannot read deploy secret: %w", err)
	}
	deploySecret := strings.TrimSpace(string(secretBytes))

	return newDeploymentJobClient(deploymentBaseURL, deploySecret).execute("deploy", hostIP)
}

type deploymentEvent struct {
	Step       int    `json:"step"`
	TotalSteps int    `json:"totalSteps"`
	Status     string `json:"status"`
	Message    string `json:"message"`
	Detail     string `json:"detail,omitempty"`
	Terminal   bool   `json:"terminal,omitempty"`
}

// provisionBridgeToken makes sure the dashboard bridge token (kept on Data, made once) is in the Control Panel's
// and the dashboard's folders, which they mount read-only as /etc/youeye/ui-bridge-token. Deploying them wrote it;
// a Control Panel whose copy changed here restarts to read it.
func provisionBridgeToken() error {
	fmt.Println("Provisioning UI bridge token...")
	token, err := container.BridgeToken()
	if err != nil {
		return fmt.Errorf("bridge token: %w", err)
	}
	restart := false
	for _, path := range []string{coreFolderFile(corepart.Control, "ui-bridge-token"), coreFolderFile(corepart.UI, "ui-bridge-token")} {
		changed, err := corepart.WriteFile(path, []byte(token))
		if err != nil {
			return fmt.Errorf("write %s: %w", path, err)
		}
		restart = restart || (changed && strings.HasPrefix(path, corepart.ControlEtc()))
	}
	if err := restartControlPanelForFolder(restart); err != nil {
		return err
	}
	if err := verifyHostToken(container.BridgeTokenPath, token); err != nil {
		return fmt.Errorf("verify host bridge token: %w", err)
	}
	for _, name := range []string{corepart.Control, corepart.UI} {
		if err := verifyHostToken(coreFolderFile(name, "ui-bridge-token"), token); err != nil {
			return fmt.Errorf("verify bridge token of %s: %w", name, err)
		}
	}
	fmt.Println("✓ Bridge token provisioned")
	return nil
}

// provisionCLIToken makes sure the CLI token (kept on Data, made once) is in the Control Panel's folder
// (/etc/youeye/cli-token), so the youeye CLI can call the Control Panel's API without a browser session.
func provisionCLIToken() error {
	fmt.Println("Provisioning CLI authentication token...")
	token, err := container.CLIToken()
	if err != nil {
		return fmt.Errorf("CLI token: %w", err)
	}
	path := coreFolderFile(corepart.Control, "cli-token")
	changed, err := corepart.WriteFile(path, []byte(token))
	if err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := restartControlPanelForFolder(changed); err != nil {
		return err
	}
	if err := verifyHostToken(container.CLITokenPath, token); err != nil {
		return fmt.Errorf("verify host CLI token: %w", err)
	}
	if err := verifyHostToken(path, token); err != nil {
		return fmt.Errorf("verify CLI token in the Control Panel's folder: %w", err)
	}
	fmt.Println("✓ CLI token provisioned")
	return nil
}

// coreFolderFile is a file in a core container's folder on the host (/etc/youeye in the container).
func coreFolderFile(name, file string) string {
	if name == corepart.UI {
		return filepath.Join(corepart.UIEtc(), file)
	}
	return filepath.Join(corepart.ControlEtc(), file)
}

// restartControlPanelForFolder restarts the Control Panel so it reads what was just written to its folder. A deploy
// that resumes on a box in use runs beside app work: the restart waits for it the way every restart Spine asks for
// does (the restarter), so an install or update that runs now is never cut off. A System update or recovery that owns
// the platform restarts it at once: it has closed the Control Panel to app work, and the restarter waits for its end.
func restartControlPanelForFolder(restart bool) error {
	if !restart {
		return nil
	}
	port := GetConfig().Deployment.ControlPanel.Port
	if folderRestartSystemOwns() {
		fmt.Println("  Restarting the Control Panel to read its folder...")
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		if err := folderRestartNow(ctx, port); err != nil {
			return fmt.Errorf("restart Control Panel: %w", err)
		}
		return nil
	}
	fmt.Println("  Restarting the Control Panel to read its folder (after app work that runs now)...")
	ctx, cancel := context.WithTimeout(context.Background(), folderRestartWait)
	defer cancel()
	if err := folderRestartWhenIdle(ctx); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return fmt.Errorf("restart Control Panel: app work still runs after %s; the restart is made when it ends, then run this again", folderRestartWait)
		}
		return fmt.Errorf("restart Control Panel: %w", err)
	}
	if err := folderWaitForControlPanel(port, time.Minute); err != nil {
		return fmt.Errorf("restart Control Panel: %w", err)
	}
	return nil
}

// The parts of restartControlPanelForFolder (tests replace them).
var (
	folderRestartWait     = time.Hour
	folderRestartWhenIdle = func(ctx context.Context) error {
		return api.RestartControlPanelWhenIdle(ctx, GetConfig().API.SocketPath)
	}
	folderRestartNow          = container.RestartControlPanel
	folderWaitForControlPanel = container.WaitForControlPanel
	folderRestartSystemOwns   = func() bool {
		_, err := (systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}).Read()
		return err == nil
	}
)

// enableSpineService creates and enables the Spine systemd service
func enableSpineService() error {
	// Always update service file to ensure latest configuration
	// (handles upgrades from older versions)
	// We MUST order spine.service after network-online.target (not just
	// network.target) because the host-IP-change check inside `spine api
	// serve` calls util.GetPrimaryIP() at startup. network.target only
	// guarantees "interfaces are up", NOT "DHCP has assigned addresses".
	// On a slow-DHCP boot, GetPrimaryIP() would race and return either
	// the placeholder (refusing to migrate) or — worse — could in some
	// edge cases pick up the Incus bridge IP. network-online.target +
	// systemd-networkd-wait-online.service makes systemd block until at
	// least one routable address is configured.
	// Ordering rationale:
	//   - network-online.target so DHCP has assigned the LAN IP before
	//     util.GetPrimaryIP() runs (otherwise we'd race DHCP at boot and
	//     either return the placeholder or pick up the Incus bridge IP).
	//
	// We DO NOT order spine.service After=incus.service, even though the
	// host-IP-check goroutine talks to the Incus daemon. The reason is
	// BUG-005, hit in the 0.2.18.7 physical IP-change test:
	//
	//   - youeye-ui has a proxy device that listens on
	//     /var/run/spine/spine.sock (the Spine API socket).
	//   - incus.service auto-starts boot.autostart=true containers as
	//     part of its own startup, BEFORE waitready returns.
	//   - youeye-ui can't start until /var/run/spine/spine.sock exists,
	//     i.e. until spine.service is active.
	//   - With After=incus.service, spine.service was queued behind
	//     incus.service waiting for it to be active.
	//   - Cascading deadlock: incus → ui → spine.sock → spine.service →
	//     incus.service. Boot stuck forever.
	//
	// Spine and Incus must start in PARALLEL (both After=network-online).
	// At goroutine startup time, the daemon may still be initializing —
	// that's fine, the `incus` CLI commands have their own timeouts via
	// runWithTimeout, and `incus.socket` socket-activates incusd anyway
	// if it's not yet running.
	//
	// We also do NOT use `Before=incus-startup.service` or any ExecStartPre.
	// The 0.2.18.6 attempt did, on the assumption that incus-startup
	// brings up boot.autostart=true containers — that turned out to be
	// wrong (incus.service itself starts them as part of its own startup,
	// before waitready returns), so the ExecStartPre approach couldn't
	// fix the pihole proxy device before pihole came up broken.
	//
	// The fix in 0.2.18.7+ is structural: pihole is created with
	// boot.autostart=false (see piholeManifest in YE-ControlPanel) so
	// Incus never auto-starts it; Spine becomes the canonical owner of
	// pihole's boot lifecycle and starts it from the host-IP-check
	// goroutine after fixing the proxy device on a guaranteed-stopped
	// container.
	serviceContent := `[Unit]
Description=YouEye Platform Management Service
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStartPre=/bin/mkdir -p /var/run/youeye
ExecStart=/usr/local/bin/youeye api serve
# Wait for socket to be ready before service is considered started
# This ensures dependent services (incus-startup) start after socket exists
ExecStartPost=/bin/bash -c 'for i in {1..50}; do [ -S /var/run/youeye/youeye.sock ] && exit 0; sleep 0.1; done; exit 1'
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`
	if err := os.WriteFile("/etc/systemd/system/youeye.service", []byte(serviceContent), 0644); err != nil {
		return fmt.Errorf("write youeye service: %w", err)
	}

	if err := configureIncusStartupDependency(); err != nil {
		return err
	}
	if err := stopDetachedAPIServer(); err != nil {
		return err
	}
	if out, err := exec.Command("systemctl", "daemon-reload").CombinedOutput(); err != nil {
		return fmt.Errorf("reload systemd: %w: %s", err, strings.TrimSpace(string(out)))
	}
	if out, err := exec.Command("systemctl", "enable", "--now", "youeye").CombinedOutput(); err != nil {
		return fmt.Errorf("enable youeye service: %w: %s", err, strings.TrimSpace(string(out)))
	}
	if err := verifySystemdState("youeye.service", "is-enabled", "enabled"); err != nil {
		return err
	}
	if err := verifySystemdState("youeye.service", "is-active", "active"); err != nil {
		return err
	}
	fmt.Println("✓ YouEye service and Incus dependency enabled")
	return nil
}

// configureIncusStartupDependency creates a systemd override so incus-startup.service
// waits for spine.service before starting containers. This ensures the Spine socket
// exists before containers with spine-socket proxy devices try to start.
func configureIncusStartupDependency() error {
	overrideDir := "/etc/systemd/system/incus-startup.service.d"
	overrideFile := overrideDir + "/youeye-dependency.conf"

	// Create override directory
	if err := os.MkdirAll(overrideDir, 0755); err != nil {
		return fmt.Errorf("create Incus dependency directory: %w", err)
	}

	// Create override file that makes incus-startup wait for spine
	overrideContent := `[Unit]
# Wait for YouEye API socket before starting containers
# This ensures containers with youeye-socket proxy device can start successfully
After=youeye.service
Wants=youeye.service
`
	if err := os.WriteFile(overrideFile, []byte(overrideContent), 0644); err != nil {
		return fmt.Errorf("write Incus dependency: %w", err)
	}
	return nil
}

// createDataDirectories creates the base directory structure for app persistent storage.
// These directories are used by Incus disk devices are mounted into containers.
func createDataDirectories() {
	basePath := "/var/lib/youeye"

	dirs := []string{
		basePath,
		basePath + "/caddy/config",
		basePath + "/caddy/data",
		basePath + "/postgres/data",
		basePath + "/pihole/etc",
		basePath + "/pihole/dnsmasq",
		basePath + "/config",
		basePath + "/control/data",
		basePath + "/ui",
	}

	fmt.Println("Creating YouEye data directories...")
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0755); err != nil {
			fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: could not create %s: %v\n", dir, err)
		}
	}
	fmt.Println("✓ Data directories created at /var/lib/youeye/")
}

// ensureSwapFile creates a swap file if none exists.
// Swap converts memory pressure from "app gets killed" into "app slows down".
// Skipped inside LXC containers (swap is managed by the host/Proxmox).
//
// The swapfile lives at /var/swapfile on the OS root filesystem — NOT under
// /var/lib/youeye, which is now a ZFS dataset on dedicated-disk deploys. Swap
// on ZFS is a documented deadlock hazard (OpenZFS), so swap must never sit on
// the ZFS data dataset.
func ensureSwapFile() {
	const swapPath = "/var/swapfile"

	// Check if swap already exists
	out, _ := exec.Command("swapon", "--show", "--noheadings").Output()
	if len(strings.TrimSpace(string(out))) > 0 {
		return // swap already active
	}

	// Detect LXC environment — can't create swap inside a container
	if err := exec.Command("systemd-detect-virt", "-c").Run(); err == nil {
		fmt.Println("Running inside a container — skipping swap creation")
		return
	}

	// Never create swap on ZFS (deadlock hazard). /var/swapfile lives on the
	// filesystem backing /var — refuse if that is ZFS.
	if fsTypeOf("/var") == "zfs" {
		fmt.Println("Warning: /var is on ZFS — skipping swapfile creation (swap on ZFS deadlocks). " +
			"Provision swap on a non-ZFS filesystem if needed.")
		return
	}

	// Read total RAM in MB
	meminfo, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: could not read /proc/meminfo: %v\n", err)
		return
	}
	totalRAM := 0
	for _, line := range strings.Split(string(meminfo), "\n") {
		if strings.HasPrefix(line, "MemTotal:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				kb, _ := strconv.Atoi(fields[1])
				totalRAM = kb / 1024 // convert to MB
			}
			break
		}
	}
	if totalRAM == 0 {
		return
	}

	// Read available disk space in MB
	dfOut, err := exec.Command("df", "/", "--output=avail", "-BM").Output()
	if err != nil {
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: could not check disk space: %v\n", err)
		return
	}
	dfLines := strings.Split(strings.TrimSpace(string(dfOut)), "\n")
	diskFreeMB := 0
	if len(dfLines) >= 2 {
		diskFreeMB, _ = strconv.Atoi(strings.TrimRight(strings.TrimSpace(dfLines[len(dfLines)-1]), "M"))
	}
	if diskFreeMB == 0 {
		return
	}

	// Calculate: min(RAM, 10% of disk, 8GB cap), floor 512MB
	swapMB := totalRAM
	disk10pct := diskFreeMB / 10
	if disk10pct < swapMB {
		swapMB = disk10pct
	}
	if swapMB > 8192 {
		swapMB = 8192
	}
	if swapMB < 512 {
		swapMB = 512
	}

	fmt.Printf("Creating %d MB swap file at %s...\n", swapMB, swapPath)

	if err := exec.Command("fallocate", "-l", fmt.Sprintf("%dM", swapMB), swapPath).Run(); err != nil {
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: fallocate failed: %v\n", err)
		return
	}
	if err := os.Chmod(swapPath, 0600); err != nil {
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: chmod failed: %v\n", err)
		return
	}
	if err := exec.Command("mkswap", swapPath).Run(); err != nil {
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: mkswap failed: %v\n", err)
		return
	}
	if err := exec.Command("swapon", swapPath).Run(); err != nil {
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: swapon failed: %v\n", err)
		return
	}

	// Add to fstab for persistence across reboots
	fstabLine := swapPath + " swap swap defaults 0 0\n"
	fstab, _ := os.ReadFile("/etc/fstab")
	if !strings.Contains(string(fstab), swapPath) {
		f, err := os.OpenFile("/etc/fstab", os.O_APPEND|os.O_WRONLY, 0644)
		if err == nil {
			f.WriteString(fstabLine)
			f.Close()
		}
	}

	fmt.Printf("✓ Swap file created (%d MB)\n", swapMB)
}

// fsTypeOf returns the filesystem type backing a path (e.g. "ext4", "zfs"),
// or "" if it cannot be determined. Uses findmnt with -T (target file) so it
// resolves the mount that actually contains the path.
func fsTypeOf(path string) string {
	out, err := exec.Command("findmnt", "-n", "-o", "FSTYPE", "-T", path).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// placeBoxCAForCaddy gives Caddy the box CA root before Caddy first starts,
// so the Preparing page and Caddy's setup certificates chain to one root
// (GET /api/setup/ca-cert serves it).
func placeBoxCAForCaddy() {
	// One box CA root: when Caddy already has one (devices trust it), State's copy follows it.
	followed, err := boxca.FollowCaddy(boxca.DefaultDir, boxca.DefaultCaddyDataDir, time.Now())
	switch {
	case err != nil:
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: could not copy Caddy's root to State: %v\n", err)
	case followed:
		fmt.Println("✓ State's box CA root now matches Caddy's")
	}
	placed, err := boxca.PlaceForCaddy(boxca.DefaultDir, boxca.DefaultCaddyDataDir, time.Now())
	switch {
	case err != nil:
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: could not give Caddy the box CA: %v\n", err)
	case placed:
		fmt.Println("✓ Caddy uses the box CA")
	}
}
