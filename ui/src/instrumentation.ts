/**
 * Next.js Instrumentation — YouEye UI
 *
 * Process-start runtime configuration.
 */

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Happy-eyeballs fix for dual-stack hosts without a working IPv6 route:
    // Node 22's default autoSelectFamily attempt timeout (250 ms) is too
    // short for the IPv6 attempt to fail over to IPv4, so upstream fetches
    // from the app internet gateway (/api/apps/v1/internet) died with
    // ETIMEDOUT (~340 ms) — observed live as "Weather location search
    // returns no results". 2000 ms was validated in-container on clone .80
    // and matches the earlier Weather app runtime fix.
    const net = await import("net");
    net.setDefaultAutoSelectFamilyAttemptTimeout(2000);

    // Journal levels and short error lines for every console line.
    const { installConsoleLevels } = await import("@/lib/log-levels");
    installConsoleLevels();

    // Fresh managed installations finish the durable UI schema attempt before
    // native first-boot health opens setup. Updates keep their explicit action.
    const { isNextProductionBuild } = await import("@/lib/runtime-phase");
    if (!isNextProductionBuild()) {
      const { ensureFreshSchema } = await import("@/db");
      try {
        await ensureFreshSchema();
      } catch (error) {
        // A failed hook makes Next.js answer every request with that failure for the life of the process, while
        // the service still counts as running. When the reason is only that the database did not answer in
        // time, end the process: systemd starts it again (Restart=always) and it tries afresh. Other failures
        // (an uncertain schema attempt) stay as they are: a restart must not hide them.
        const { isDatabaseUnreachable } = await import("@/lib/database-wait");
        if (!isDatabaseUnreachable(error)) throw error;
        console.error("[startup] the database did not answer in time; exiting so the service starts again:", error);
        process.exit(1);
      }
      // In the background: the box's own screen gets the server's logo also after an update or a restored backup,
      // without a new save.
      const { refreshScreenLogoAtStart } = await import("@/lib/screen-logo");
      void refreshScreenLogoAtStart();
    }
  }
}
