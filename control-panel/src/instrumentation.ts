/**
 * Next.js Instrumentation — Control Panel
 *
 * Owns startup of ALL server-side background jobs. Modules must never
 * self-start via import side effects (that pattern put a second health
 * monitor inside YouEye ID).
 *
 * Two runtime modes share this codebase:
 *  - Control Panel   (container youeye-control, port 3000) — runs everything.
 *  - Identity service (port 3001, IDENTITY_SERVICE=true, in its own container youeye-id) — serves identity/OIDC
 *    only; platform jobs (health monitor / watchdog,
 *    DNS provider maintenance, market version/health checkers)
 *    must NOT run there. Running them twice means two watchdogs restarting
 *    containers and two version-checkers racing the installed-apps.json atomic rename.
 */

export async function register() {
  // Keep Node-only imports inside a positive literal runtime branch so
  // Next can remove them from its Edge instrumentation bundle.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Happy eyeballs: Node 22 gives each address of a host 250 ms to connect, then drops it for the next.
    // A registry farther than that (Docker Hub and quay.io connects take ~300 ms on some networks) never connected:
    // every IPv4 attempt timed out and IPv6 has no route, so an app update failed its registry check ("fetch
    // failed", ETIMEDOUT). 2000 ms, as the UI sets it. Set first, in both modes and before a held startup returns:
    // it is the process's default for every fetch and socket.
    const net = await import("net");
    net.setDefaultAutoSelectFamilyAttemptTimeout(2000);

    const isProductionBuild = process.env.NEXT_PHASE === "phase-production-build";
    if (isProductionBuild) {
      return;
    }

    // Journal levels and short error lines for every console line (lib/log.ts).
    const { installConsoleLevels } = await import("@/lib/log");
    installConsoleLevels();
  
    const { deferCoreStartup } = await import('@/lib/updates/core-startup');
    if (deferCoreStartup(register)) return;
  
    const isIdentityService = process.env.IDENTITY_SERVICE === "true";
    if (isIdentityService) {
      console.log("[instrumentation] identity service mode — platform background jobs skipped");
      // Its own job: ended sign-ins are removed a minute after start and then daily (in its own container only).
      const { startIdentityPrune } = await import('@/lib/identity/prune');
      startIdentityPrune();
      // The sign-in peer roles (lib/auth/client-address.ts), read now so the first sign-in does not wait for them.
      const { warmPeerRoles } = await import('@/lib/auth/client-address');
      void warmPeerRoles();
      return;
    }

    // OpenID back-channel sign-out notices: YouEye ID queues them in the database, the Control Panel delivers them.
    // Delivering needs the apps' addresses (Incus, the app network's leases) and a route to the app networks, which
    // YouEye ID in its own container has none of.
    {
      const { deliverDueLogouts } = await import('@/lib/identity/backchannel-logout');
      const run = () => void deliverDueLogouts().catch(() => undefined);
      setTimeout(run, 5_000);
      setInterval(run, 30_000);
    }

    // A container's default route belongs on its own network, never on a connection NIC or one of Caddy's app NICs:
    // repaired after every container start, and at this start for every running container. Started first:
    // after a reboot Incus has started the apps before this process, and their routes stay wrong until this runs.
    // It waits for Incus by itself and never blocks the startup steps below.
    const { startDefaultRouteWatch } = await import("@/lib/incus/default-route-watch");
    void startDefaultRouteWatch().catch((error) => {
      console.error(`[instrumentation] default route watch did not start: ${error instanceof Error ? error.message : String(error)}`);
    });

    // A serial USB device an app was given comes back to it after a replug; idle while no app has one.
    const { startUsbWatch } = await import("@/lib/market/usb-watch");
    startUsbWatch();

    // The box's GPU, read at start and every few minutes: apps that use it follow a changed render node or GPU.
    const { startGpuWatch } = await import("@/lib/market/gpu-watch");
    startGpuWatch();

    // An app's open host ports listen on the box's address: after the address changed (Spine restarts the Control
    // Panel with the new one), they move to it.
    const { startPortAddressKeeper } = await import("@/lib/market/app-ports");
    startPortAddressKeeper();

    // Away-from-home apps (Tailscale, NetBird, Pangolin): the box's address and home network they offer follow a
    // change, and admins hear when one needs a sign-in again.
    const { startHomeNetworkKeeper } = await import("@/lib/market/remote-access");
    startHomeNetworkKeeper();
    const { startRemoteAccessWatch } = await import("@/lib/market/remote-access-watch");
    startRemoteAccessWatch();

    // Console access: Spine's admin accounts follow YouEye ID's admins. Every
    // identity change syncs; this startup and periodic pass repairs a missed one.
    const { startConsoleAccessSync } = await import('@/lib/console-access');
    startConsoleAccessSync();

    // The app-network pool is a deployment-time fact because Incus chooses its
    // system bridge independently. Persist the bounded, collision-free plan
    // before any health loop or app reconciliation can initialize IPAM state.
    try {
      const { waitForIncusReady } = await import("@/lib/incus/readiness");
      await waitForIncusReady();
      // The sign-in peer roles (lib/auth/client-address.ts), read now so the first sign-in does not wait for them.
      const { warmPeerRoles } = await import("@/lib/auth/client-address");
      void warmPeerRoles();
      const { ensureAppNetworkBootstrapConfig } = await import("@/lib/incus/app-network");
      const result = await ensureAppNetworkBootstrapConfig();
      if (result.changed) {
        console.log(`[instrumentation] app-network bootstrap selected ${result.selectedPools.join(", ")}`);
      }
    } catch {
      console.error("[instrumentation] app-network bootstrap could not be proved; reconciliation will fail closed");
    }
  
    // Port 80 on the live Caddy: the setup server (and no Caddy redirects) or Caddy's own
    // redirects, never neither. Non-fatal; retries while Caddy is not up.
    const { startSetupHttpServerConvergence } = await import("@/lib/caddy/setup-http-startup");
    void startSetupHttpServerConvergence();

    // Pi-hole's own update check stays off on a container created before it was turned off at deploy.
    void (async () => {
      const { containerExists } = await import("@/lib/infrastructure/oci-deployer");
      if (!await containerExists("youeye-pihole")) return;
      const { turnOffPiholeUpdateCheck } = await import("@/lib/infrastructure/pihole-update-check");
      if (await turnOffPiholeUpdateCheck() === 'changed') console.log("[instrumentation] Pi-hole's own update check turned off");
    })().catch((error) => console.error("[instrumentation] Pi-hole's update check could not be turned off:", error));

    // A YouEye AI update cut by this restart: its old container waits as youeye-pointer-previous (or the container still
    // carries what the update took off it). Settled now and looked at again later, retried until it succeeds; it does
    // not wait for the app-update journals below (the lifecycle lock it takes refuses while one holds YouEye AI).
    const { startPointerSettle } = await import("@/lib/pointer/runtime");
    startPointerSettle();

    // Drive (youeye-drive): each person's Home made, the container made or brought to the Control Panel's image once no
    // System update is open, its folders and config following the people and the shared folders.
    const { startDriveKeeper } = await import("@/lib/drive/keeper");
    startDriveKeeper();

    // Apps' notifications into YouEye: the dashboard knows which apps may send and who is who, and what could not be
    // set up in an app is finished once it runs.
    const { startNotifyKeeper } = await import("@/lib/market/notify-keeper");
    startNotifyKeeper();

    // Serve requests while the journal check retries. The queue holds new jobs until it passes.
    void startPlatform().catch(async error => {
      console.error('[instrumentation] platform startup failed', error);
      const queue = await import('@/lib/market/app-queue');
      if (queue.appQueueStarted()) return;
      queue.stopAppQueue(queue.APP_QUEUE_START_FAILED_MESSAGE);
      const { reportQueueHealth } = await import('@/lib/market/queue-startup');
      await reportQueueHealth(queue.APP_QUEUE_START_FAILED_MESSAGE);
    }).catch(error => console.error('[instrumentation] reporting queue startup failure', error));
  }

  async function startPlatform() {
    if (process.env.NEXT_RUNTIME !== "nodejs") return;
    const { startMarket } = await import("@/lib/market/queue-startup");
    const { reconcileAppUpdateOperations } = await import("@/lib/market/update-operations");
    if (!await startMarket(async () => { await reconcileAppUpdateOperations(); }, async () => {
      const { recoverInterruptedInstalls } = await import("@/lib/market/install-tracker");
      recoverInterruptedInstalls();
      const { registerUpdateJobs } = await import("@/lib/market/update-http");
      registerUpdateJobs();
      const { registerInstallJobs } = await import("@/lib/market/install-jobs");
      registerInstallJobs();
      const { startAppQueue } = await import("@/lib/market/app-queue");
      await startAppQueue();
      // The dashboard's install row follows the lane from here (a failure there never touches a job).
      const { startInstallQueueBridge } = await import("@/lib/ui/install-queue");
      startInstallQueueBridge();
    })) return;

    // The dashboard's app icons follow the Market: a better picture, or the one for dark mode, needs no reinstall.
    const { startAppIconsSync } = await import("@/lib/market/app-icons-sync");
    startAppIconsSync();

    // An app never has a host port on every address of the box: one the Market's native deploy used to add,
    // or the old routing table's `lan-web`, is removed here, after update recovery and before the reconciler
    // starts apps. A failure leaves the device.
    try {
      const { removeAppHostPorts } = await import("@/lib/infrastructure/security-posture");
      const removed = await removeAppHostPorts();
      if (removed.length > 0) console.log(`[instrumentation] removed ${removed.length} app host port(s): ${removed.join(", ")}`);
    } catch (error) {
      console.error(`[instrumentation] app host ports could not be checked: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Nor do the Control Panel and the infrastructure containers: the old toggle's `lan-web` on a `youeye-*`
    // container goes too; port3000 and every other device stay.
    try {
      const { removePlatformLanPorts } = await import("@/lib/infrastructure/security-posture");
      const removed = await removePlatformLanPorts();
      if (removed.length > 0) console.log(`[instrumentation] removed platform LAN port(s): ${removed.join(", ")}`);
    } catch (error) {
      console.error(`[instrumentation] platform LAN ports could not be checked: ${error instanceof Error ? error.message : String(error)}`);
    }
  
    // Connection suggestions an installed app no longer asks for (an update before 0.6.15 kept them). Checked once
    // per start, in the background: nothing waits for it, and an app whose installed copy cannot be read is skipped.
    void (async () => {
      const { dropSuggestionsOfDroppedWants } = await import("@/lib/bridges/suggestions");
      const dropped = await dropSuggestionsOfDroppedWants();
      if (dropped > 0) console.log(`[instrumentation] dropped ${dropped} connection suggestion(s) their apps no longer ask for`);
    })().catch((error) => console.error("[instrumentation] connection suggestions could not be checked:", error));

    // Once per box: an app that signs in with YouEye only and kept an "everyone" nobody chose at an earlier reinstall
    // becomes "Only me", as a reinstall now does. In the background, tried again while YouEye ID is not up yet.
    {
      const { startYouEyeSignInPass } = await import("@/lib/market/youeye-sign-in-start");
      startYouEyeSignInPass();
    }

    // Household folders: the record rebuilt from the install records, every app's places made again (Incus makes a
    // missing one root-owned at a start), an app whose place became a link stopped, one that did not start started.
    {
      const { startHouseholdFoldersPass } = await import("@/lib/market/household-folders-start");
      startHouseholdFoldersPass();
    }

    // Where each Home and shared folder is stored, noted from the volumes on every storage location that can be read, so
    // one on a drive that is unplugged later is known to be away. In the background; every later look notes it too.
    void (async () => {
      const { noteStoragePlacesAtStart } = await import("@/lib/storage-places");
      await noteStoragePlacesAtStart();
    })().catch((error) => console.warn("[instrumentation] where Homes and shared folders are stored could not be noted:", error));

    // An app value that holds the language among other text (FreshRSS's `--user _youeye --language en`), which an
    // older release's address or language change cut down to the bare language: put right in the background, the
    // app's restart owed to the next propagation (the night's time zone pass at the latest), never a burst of restarts
    // at this start. Only containers holding another value are written.
    {
      const { startLocaleRepair } = await import("@/lib/market/propagation");
      startLocaleRepair();
    }

    // A language change a restart cut off between apps (an update, a crash): finished with the language the box's
    // settings hold, the apps that hold it already left alone.
    {
      const { startLanguageResume } = await import("@/lib/language/service");
      startLanguageResume();
    }

    const { startDnsProviderMaintenanceLoop } = await import("@/lib/dns-providers/maintenance");
    startDnsProviderMaintenanceLoop();
    const { startNamesMaintenanceLoop } = await import("@/lib/youeye-names/maintenance");
    startNamesMaintenanceLoop();
    // Before the watchdog and the prober: they only observe app containers; this queue restarts them.
    const { startAppReconciler } = await import("@/lib/apps/app-reconciler");
    startAppReconciler();
    const { startHealthMonitor } = await import("@/lib/health/monitor");
    startHealthMonitor();
    const { startBackgroundChecks } = await import("@/lib/apps/update-cache");
    startBackgroundChecks();
    // The UI reports the installed release (it cannot read State); republished whenever the accepted release changes.
    const { startUIReleasePublisher } = await import("@/lib/releases/installed-release");
    startUIReleasePublisher();
    // A box whose dashboard and youeye.yaml hold different server names (older releases renamed in Title Studio in
    // the dashboard alone) gets one name, once, in the background.
    const { startServerNameSync } = await import("@/lib/ui/server-name");
    startServerNameSync();
    const { startVersionChecker } = await import("@/lib/market/version-checker");
    startVersionChecker();
    // Automatic app updates: due apps update one at a time in the night window (after app update recovery above).
    const { startAppAutoUpdates } = await import("@/lib/market/auto-update/server");
    startAppAutoUpdates();
    const { startHealthChecker } = await import("@/lib/market/health-checker");
    startHealthChecker();
    // App starts that asked for their connections to be wired again, served without the reconcile round.
    const { startRewireWatch } = await import("@/lib/bridges/manager");
    startRewireWatch();
    // Links (connects: link: true) brought up to date once per start: made, removed, or run when they wait.
    void import("@/lib/bridges/link-manager")
      .then(({ requestLinkReconcile }) => requestLinkReconcile())
      .catch((error) => console.error("[instrumentation] links could not be checked:", error));
    // Apps that serve AI models: their providers in YouEye AI brought up to date now and hourly.
    const { startAppProviderSync } = await import("@/lib/pointer/app-providers");
    startAppProviderSync();
    // Apps with tools for AI agents: YouEye ID's list brought up to date now, at each app change and every 10 minutes.
    const { startAgentCatalogSync } = await import("@/lib/agents/app-catalog");
    startAgentCatalogSync();
    const { startBackupScheduler } = await import("@/lib/backup/scheduler");
    startBackupScheduler();
    // Staging folders of a backup or restore that was cut off: 16 minutes from now and daily.
    const { startStagingSweep } = await import("@/lib/backup/leftovers");
    startStagingSweep();
    // App images no container uses any more: after app updates and removals, 15 minutes from now and daily.
    const { startImagePruning } = await import("@/lib/incus/image-prune");
    startImagePruning();
    // Household access to shared folders: every folder not marked done gets Spine's pass, a minute from now and hourly.
    const { startSharedFolderAccessPass } = await import("@/lib/market/shared-folder-access");
    startSharedFolderAccessPass();
    // Automatic updates: the box's time zone on a box set up before it had one, the notice that they are on, and
    // the nightly System job's results in the update history, the bell and Health.
    const { startAutomaticUpdatesWatch } = await import("@/lib/updates/auto-update-watch");
    startAutomaticUpdatesWatch();
    const { reconcileInstalledAdmission, describeAdmissionError } = await import('@/lib/admission/lifecycle');
    const { startAdmissionProjectionLoop, reconcileAdmissionProjections } = await import('@/lib/admission/projection');
    const { getIdentityIssuerOrigin } = await import('@/lib/identity/config');
    let admissionAwaitsSetup = false;
    let admissionProjecting = false;
    let removalLoopStarted = false;
    let admissionPassFailure = '';
    // App by app (lifecycle.ts): an app that is busy or fails stays pending alone, and each pass after the first
    // tries again only those. A step every app needs (the gateway) failing leaves them all pending: tried again whole.
    const reconcileAdmission = () => {
      void (async () => {
        // Before setup the box has no domain: no app is installed and there is no sign-in address to gate a
        // route with. That is not a failure; say so once and look again.
        if (!await getIdentityIssuerOrigin()) {
          if (!admissionAwaitsSetup) console.log('[admission] The box has no domain yet; app admission starts after setup');
          admissionAwaitsSetup = true;
          setTimeout(reconcileAdmission, 20_000);
          return;
        }
        // The gateway is proven: the UI gets each bound app's policy (apps still pending are left out).
        const letIn = () => {
          if (admissionProjecting) {
            // Apps bound after the loop started open now, not at its next round.
            void reconcileAdmissionProjections({ afresh: true }).catch(() => undefined);
            return;
          }
          admissionProjecting = true;
          startAdmissionProjectionLoop();
        };
        // The apps that are on are let in as soon as they are bound, before the ones that are off are looked at.
        const pass = await reconcileInstalledAdmission(letIn);
        admissionPassFailure = '';
        if (!admissionProjecting || pass.admitted.length) letIn();
        if (!removalLoopStarted) {
          removalLoopStarted = true;
          // Removed people whose 7 days have passed: their removal becomes final (checked every minute).
          const { startPersonRemovalLoop } = await import('@/lib/identity/removal');
          startPersonRemovalLoop();
        }
        // An app held by an operation of its own (a restart, a backup) is free again in seconds: looked at every 5 s.
        // An update binds its app itself at its end. A failure is tried again every 20 s.
        if (pass.failed.length) setTimeout(reconcileAdmission, 20_000);
        else if (pass.waiting.length) setTimeout(reconcileAdmission, 5_000);
      })().catch((error) => {
        // Said once per distinct failure: the pass is tried again every 20 s.
        const message = describeAdmissionError(error);
        if (message !== admissionPassFailure) {
          console.error(`[admission] Installation ownership or ingress reconciliation failed at ${message}; the apps not admitted yet stay pending, and it is tried again in 20 s`);
        }
        admissionPassFailure = message;
        // A transient startup failure must not permanently disable lease refresh.
        setTimeout(reconcileAdmission, 20_000);
      });
    };
    reconcileAdmission();
  
    // Reconcile durable install/network ownership immediately at Control Panel
    // startup. The periodic Health pass remains the long-running owner, while
    // this first pass closes interrupted operations and raises blocking critical
    // issues before ordinary app-management traffic can proceed.
    const { runStartupReconciliation } = await import("@/lib/incus/startup-reconciliation");
    void runStartupReconciliation().catch(() => {
      console.error("[instrumentation] startup reconciliation exhausted; see System Health for repair");
    });

    // A server address change left half-done (by a power cut, or a restore that failed) is settled once the box has
    // finished starting, the start-up pass above included: put back, or run again from its kept request; a failure
    // tries again after 1, 2, 5 and then every 10 minutes (lib/reconfigure/recovery.ts).
    const { startRenameRecovery } = await import("@/lib/reconfigure/recovery");
    void startRenameRecovery().catch((error: unknown) => {
      console.error("[instrumentation] settling an unfinished server address change:", error instanceof Error ? error.message : String(error));
    });
  }
}
