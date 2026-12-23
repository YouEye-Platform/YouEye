"use client";



import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useEffect, useState, useCallback, useRef } from "react";
import { useSearchParams } from "next/navigation";
import {
  Server, Box, Cog, Monitor, Database, ShieldCheck, Globe, Shield,
  LayoutDashboard, Search, BookOpen, StickyNote, Film, CloudSun,
  Languages, Camera, MessageCircle, Package,
} from "lucide-react";
import type { ComponentType } from "react";
import { authenticatedFetch } from "@/lib/api-client";
import { useUpdateBlockedText } from "@/components/market/update-blocked";
import { refreshAppQueue, useAppJob, useAppQueue, useCancelAppJob, useUpdateStageText, useWaitingText } from "@/components/market/app-queue-status";
import type { UpdateBlocked } from "@/lib/market/types";
import { displayAppVersion } from "@/lib/version";

const ICON_MAP: Record<string, ComponentType<{ style?: React.CSSProperties }>> = {
  Server, Box, Cog, Monitor, Database, ShieldCheck, Globe, Shield,
  LayoutDashboard, Search, BookOpen, StickyNote, Film, CloudSun,
  Languages, Camera, MessageCircle, Package,
};

function toKebabCase(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

function toPascalCase(s: string): string {
  return s.split("-").map(p => p.charAt(0).toUpperCase() + p.slice(1)).join("");
}

function resolveIcon(iconName: string): ComponentType<{ style?: React.CSSProperties }> | null {
  // Try direct PascalCase match first (e.g. "Server", "ShieldCheck")
  if (ICON_MAP[iconName]) return ICON_MAP[iconName];
  // Try converting kebab-case to PascalCase (e.g. "cloud-sun" -> "CloudSun")
  const pascal = toPascalCase(iconName);
  if (ICON_MAP[pascal]) return ICON_MAP[pascal];
  // Try converting to kebab then PascalCase
  const kebab = toKebabCase(iconName);
  const pascal2 = toPascalCase(kebab);
  if (ICON_MAP[pascal2]) return ICON_MAP[pascal2];
  return null;
}

interface AppInfo {
  id: string;
  displayName: string;
  description: string;
  icon: string;
  iconUrl?: string;
  category: string;
  type: string;
  integration?: "native" | "basic";
  containers: Array<{ name: string; status: string; ip?: string }>;
  version?: string;
  /** Numbered like YouEye (its own parts, Pointer, native apps): versions are shown with displayRelease ("0.7"). */
  releaseNumbering?: true;
  status: string;
  updateAvailable: boolean;
  updateInfo?: string;
  /** A Market app that gets no updates, and why. */
  updateBlocked?: UpdateBlocked | null;
  /** Caddy, Pi-Hole, PostgreSQL: the update needs the maintenance acknowledgements. */
  systemManaged?: boolean;
}

/** Acknowledgements for a core container update, as Settings → Apps sends them. */
interface SystemUpdateConfirmation {
  confirmMaintenanceWindow: boolean;
  confirmContainerName: string;
  allowDatabaseUpdate?: boolean;
}

/** A core container's acknowledgements, or the owner allowing the changed setup files of an app added by URL. */
type UpdateConfirmation = SystemUpdateConfirmation | { allowSetup: true };

interface UpdateStatus {
  component: string;
  status: string;
  message: string;
  progress: number;
  version_after?: string;
  error?: string;
}

const STATUS_COLORS: Record<string, string> = {
  running: "var(--embed-success)",
  stopped: "var(--embed-danger)",
  partial: "var(--embed-warning)",
  "not-installed": "var(--embed-text-muted)",
  unknown: "var(--embed-text-muted)",
};





const SELF_DESTRUCTIVE = new Set(["control-panel", "youeye-ui"]);

const COMPONENT_MAP: Record<string, string> = {
  "control-panel": "control",
  "youeye-ui": "ui",
  spine: "spine",
};

export function AppsEmbedClient() {
  const translateInterface = useInterfaceTranslations("interface");
const CATEGORY_LABELS: Record<string, string> = {
  system: translateInterface("m6725e7bbcd28"),
  infrastructure: "Infrastructure",
  user: translateInterface("m89dd748442c1"),
};

  const searchParams = useSearchParams();
  const section = searchParams.get("section") as "updates" | "system" | null;

  const [apps, setApps] = useState<AppInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [statuses, setStatuses] = useState<Map<string, UpdateStatus>>(new Map());
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [setupChangedId, setSetupChangedId] = useState<string | null>(null);
  // A new version that asks for values (`inputs:`) or more of the household folders: the owner gives them (or allows
  // it) in Settings → Apps, where the update asks.
  const [inputsNeeded, setInputsNeeded] = useState<{ appId: string; kind: "inputs" | "folders" } | null>(null);
  const [restartOverlay, setRestartOverlay] = useState<string | null>(null);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Market updates take turns in the app queue (the update answers with its job). The ones asked for here say at
  // their end what to ask next (setup files, values) or why they failed; any that ends changes the list.
  const queue = useAppQueue();
  const ownJobs = useRef(new Map<string, string>());
  const [failedUpdates, setFailedUpdates] = useState<Map<string, string>>(new Map());
  const activeUpdates = useRef<string[]>([]);

  const fetchApps = useCallback(async (refresh = false) => {
    try {
      setError(null);
      const url = refresh ? "/api/ui-bridge/apps?refresh=true" : "/api/ui-bridge/apps";
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setApps(json.apps ?? []);
    } catch (err) {
      setError(translateInterface("m3d2301d732a7"));
    } finally {
      setLoading(false);
      setChecking(false);
      window.parent.postMessage({ type: "youeye-embed-check-complete" }, "*");
    }
  }, [translateInterface]);

  // Listen for parent UI to trigger a refresh (Check for Updates button is in UI)
  useEffect(() => {
    function handleParentMessage(e: MessageEvent) {
      if (e.data?.type === "youeye-embed-check-updates") {
        setChecking(true);
        fetchApps(true);
      }
    }
    window.addEventListener("message", handleParentMessage);
    return () => window.removeEventListener("message", handleParentMessage);
  }, [fetchApps]);

  const fetchStatuses = useCallback(async () => {
    try {
      const res = await authenticatedFetch("/api/ui-bridge/updates/status");
      if (!res.ok) return;
      const json = await res.json();
      const map = new Map<string, UpdateStatus>();
      for (const s of json.statuses || []) map.set(s.component, s);
      setStatuses(map);
    } catch { /* best-effort */ }
  }, []);

  useEffect(() => {
    fetchApps();
    fetchStatuses();
  }, [fetchApps, fetchStatuses]);

  useEffect(() => {
    const hasActive = Array.from(statuses.values()).some(
      s => !["idle", "completed", "failed"].includes(s.status)
    );
    if (hasActive && !pollingRef.current) {
      pollingRef.current = setInterval(fetchStatuses, 2000);
    } else if (!hasActive && pollingRef.current) {
      clearInterval(pollingRef.current);
      pollingRef.current = null;
      fetchApps();
    }
    return () => { if (pollingRef.current) { clearInterval(pollingRef.current); pollingRef.current = null; } };
  }, [statuses, fetchStatuses, fetchApps]);

  useEffect(() => {
    const active = queue.jobs.filter((job) => job.kind === "update" && (job.state === "waiting" || job.state === "running")).map((job) => job.id);
    const ended = activeUpdates.current.some((id) => !active.includes(id));
    activeUpdates.current = active;
    for (const job of queue.jobs) {
      const appId = ownJobs.current.get(job.id);
      if (!appId || job.state === "waiting" || job.state === "running") continue;
      ownJobs.current.delete(job.id);
      const code = job.result?.errorCode;
      if (code === "setup-changed") setSetupChangedId(appId);
      else if (code === "input-required") setInputsNeeded({ appId, kind: "inputs" });
      else if (code === "folders-widened") setInputsNeeded({ appId, kind: "folders" });
      else if (job.state === "failed") {
        setFailedUpdates((prev) => new Map(prev).set(appId, job.result?.message || job.reason || translateInterface("me58282fd73fb")));
      }
    }
    if (ended) void fetchApps();
  }, [queue.jobs, fetchApps, translateInterface]);

  // Notify parent of update count whenever apps change
  // (must be before any conditional returns to satisfy Rules of Hooks)
  useEffect(() => {
    const count = apps.filter(a => a.updateAvailable).length;
    window.parent.postMessage({ type: "youeye-embed-update-count", count }, "*");
  }, [apps]);

  const handleUpdate = async (appId: string, confirm?: UpdateConfirmation) => {
    // Core containers go only with the acknowledgements; self-restarting apps after one click to confirm.
    const systemManaged = apps.find((app) => app.id === appId)?.systemManaged;
    if ((systemManaged && !confirm) || (SELF_DESTRUCTIVE.has(appId) && confirmId !== appId)) {
      setConfirmId(appId);
      return;
    }
    setConfirmId(null);
    setSetupChangedId(null);
    setFailedUpdates((prev) => {
      if (!prev.has(appId)) return prev;
      const next = new Map(prev);
      next.delete(appId);
      return next;
    });

    if (SELF_DESTRUCTIVE.has(appId)) {
      const action = appId === "control-panel" ? "control-restarting" : "ui-restarting";
      window.parent.postMessage({ type: "youeye-embed-action", action }, "*");
      setRestartOverlay(appId === "control-panel" ? translateInterface("m46bb10c98663") : "YouEye UI");
    }

    // Start polling BEFORE the POST so intermediate progress states are visible
    if (!pollingRef.current) {
      pollingRef.current = setInterval(fetchStatuses, 2000);
    }

    // The same route as Settings → Apps. Fire POST without awaiting — progress comes from polling /status.
    authenticatedFetch(`/settings/api/apps/${encodeURIComponent(appId)}/update`, {
      method: "POST",
      ...(confirm ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(confirm) } : {}),
    })
      .then(async (res) => {
        if (res.status === 202) {
          // A Market app's update waits its turn in the queue: the card follows its job.
          const body = await res.json().catch(() => ({}));
          if (typeof body.job?.id === "string") ownJobs.current.set(body.job.id, appId);
          await refreshAppQueue();
          return;
        }
        if (!res.ok) {
          const body = await res.json().catch(() => ({ error: "Update failed" }));
          // An app added by URL whose new version changes its setup files: nothing changed, ask the owner.
          if (body.code === "setup-changed") setSetupChangedId(appId);
          if (body.code === "input-required") setInputsNeeded({ appId, kind: "inputs" });
          if (body.code === "folders-widened") setInputsNeeded({ appId, kind: "folders" });
          console.error("Update failed:", body.error);
        }
        fetchStatuses();
      })
      .catch((err) => {
        console.error(`Update ${appId} failed:`, err);
        fetchStatuses();
      });
  };

  if (loading) {
    // For the updates section, render nothing while loading — the parent
    // UI keeps the embed invisible until it reports non-zero content height,
    // so showing a skeleton here would cause a brief flicker before collapsing.
    if (section === "updates") return <div />;
    return (
      <div style={{ padding: 16 }}>
        <div className="embed-skeleton" style={{ height: 20, width: 200, marginBottom: 16 }} />
        {[1, 2, 3, 4, 5].map(i => (
          <div key={i} className="embed-card" style={{ marginBottom: 8 }}>
            <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
              <div className="embed-skeleton" style={{ width: 40, height: 40, borderRadius: 8 }} />
              <div style={{ flex: 1 }}>
                <div className="embed-skeleton" style={{ height: 14, width: 120, marginBottom: 6 }} />
                <div className="embed-skeleton" style={{ height: 12, width: 200 }} />
              </div>
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (error) return <div className="embed-error">{error}</div>;

  const appsWithUpdates = apps.filter(a => a.updateAvailable);
  const appsWithout = apps.filter(a => !a.updateAvailable);
  const grouped = appsWithout.reduce<Record<string, AppInfo[]>>((acc, app) => {
    const cat = app.category || "user";
    (acc[cat] ??= []).push(app);
    return acc;
  }, {});

  // section="updates" → headerless: parent UI renders the header + button
  if (section === "updates") {
    if (appsWithUpdates.length === 0) return <div />;
    return (
      <div>
        {restartOverlay && <RestartOverlay name={restartOverlay} />}
        {appsWithUpdates.map(app => (
          <AppCard key={app.id} app={app} statuses={statuses} confirmId={confirmId}
            onUpdate={handleUpdate} onCancelConfirm={() => setConfirmId(null)}
            setupChanged={setupChangedId === app.id} onCancelSetup={() => setSetupChangedId(null)}
            inputsNeeded={inputsNeeded?.appId === app.id ? inputsNeeded.kind : null} onCloseInputs={() => setInputsNeeded(null)}
            failedUpdate={failedUpdates.get(app.id)} />
        ))}
      </div>
    );
  }

  // section="system" → headerless: parent UI renders the section header
  if (section === "system") {
    const systemCats = ["infrastructure", "system"];
    const hasAny = systemCats.some(cat => grouped[cat]?.length);
    if (!hasAny) return <div />;
    return (
      <div>
        {restartOverlay && <RestartOverlay name={restartOverlay} />}
        {systemCats.map(cat => {
          const catApps = grouped[cat];
          if (!catApps?.length) return null;
          return (
            <div key={cat} style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--embed-text-muted)", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 8 }}>
                {CATEGORY_LABELS[cat] || cat}
              </div>
              {catApps.map(app => (
                <AppCard key={app.id} app={app} statuses={statuses} confirmId={confirmId}
                  onUpdate={handleUpdate} onCancelConfirm={() => setConfirmId(null)}
            setupChanged={setupChangedId === app.id} onCancelSetup={() => setSetupChangedId(null)}
            inputsNeeded={inputsNeeded?.appId === app.id ? inputsNeeded.kind : null} onCloseInputs={() => setInputsNeeded(null)}
            failedUpdate={failedUpdates.get(app.id)} />
              ))}
            </div>
          );
        })}
      </div>
    );
  }

  // Default: render everything (backwards compatible)
  return (
    <div style={{ padding: 16 }}>
      {/* Restart overlay */}
      {restartOverlay && <RestartOverlay name={restartOverlay} />}

      {/* Header */}
      <div className="embed-header">
        <div>
          <div className="embed-title">{translateInterface("m249109ea38d5")}</div>
          <div className="embed-subtitle">{translateInterface("m34d78d683aaf")}</div>
        </div>
        <button className="embed-btn" onClick={() => { setChecking(true); fetchApps(true); }} disabled={checking}>
          {checking ? translateInterface("m2e5f79bb94a8") : translateInterface("m9ed79ee9b212")}
        </button>
      </div>

      {/* Updates Available */}
      {appsWithUpdates.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
            <span style={{ color: "var(--embed-warning)", fontSize: 13, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.05em" }}>
              {translateInterface("mb167f4d4f7a6", {count: appsWithUpdates.length})}
            </span>
          </div>
          {appsWithUpdates.map(app => (
            <AppCard key={app.id} app={app} statuses={statuses} confirmId={confirmId}
              onUpdate={handleUpdate} onCancelConfirm={() => setConfirmId(null)}
            setupChanged={setupChangedId === app.id} onCancelSetup={() => setSetupChangedId(null)}
            inputsNeeded={inputsNeeded?.appId === app.id ? inputsNeeded.kind : null} onCloseInputs={() => setInputsNeeded(null)}
            failedUpdate={failedUpdates.get(app.id)} />
          ))}
        </div>
      )}

      {/* Categories */}
      {["user", "infrastructure", "system"].map(cat => {
        const catApps = grouped[cat];
        if (!catApps?.length) return null;
        return (
          <div key={cat} style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--embed-text-muted)", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 8 }}>
              {CATEGORY_LABELS[cat] || cat}
            </div>
            {catApps.map(app => (
              <AppCard key={app.id} app={app} statuses={statuses} confirmId={confirmId}
                onUpdate={handleUpdate} onCancelConfirm={() => setConfirmId(null)}
            setupChanged={setupChangedId === app.id} onCancelSetup={() => setSetupChangedId(null)}
            inputsNeeded={inputsNeeded?.appId === app.id ? inputsNeeded.kind : null} onCloseInputs={() => setInputsNeeded(null)}
            failedUpdate={failedUpdates.get(app.id)} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

function RestartOverlay({ name }: { name: string }) {
  const translateInterface = useInterfaceTranslations("interface");

  return (
    <div style={{
      position: "fixed", inset: 0, display: "flex", alignItems: "center", justifyContent: "center",
      background: "rgba(0,0,0,0.6)", zIndex: 200,
    }}>
      <div className="embed-card" style={{ textAlign: "center", maxWidth: 360, padding: 32 }}>
        <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>
          {name} {translateInterface("m591716c68e00")}</div>
        <div className="embed-muted" style={{ fontSize: 13 }}>
          {translateInterface("m75ce772aeb78")}</div>
        <div style={{ marginTop: 16 }}>
          <div className="embed-skeleton" style={{ height: 4, width: "100%", borderRadius: 2 }} />
        </div>
      </div>
    </div>
  );
}

function AppIconBox({ app, isUserApp, onClick }: { app: AppInfo; isUserApp: boolean; onClick: () => void }) {
  const [imgFailed, setImgFailed] = useState(false);
  const Icon = resolveIcon(app.icon);
  const showImg = app.iconUrl && !imgFailed;

  return (
    <div style={{
      width: 36, height: 36, borderRadius: 8,
      display: "flex", alignItems: "center", justifyContent: "center",
      overflow: "hidden", flexShrink: 0,
      cursor: isUserApp ? "pointer" : "default",
    }} onClick={onClick}>
      {showImg ? (
        <img src={app.iconUrl} alt="" style={{ width: 20, height: 20, objectFit: "contain" }}
          onError={() => setImgFailed(true)} />
      ) : Icon ? (
        <Icon style={{ width: 18, height: 18, color: "var(--embed-text-muted)" }} />
      ) : (
        <span style={{ fontSize: 16, fontWeight: 700, color: "var(--embed-text-muted)" }}>
          {app.displayName.charAt(0)}
        </span>
      )}
    </div>
  );
}

function AppCard({ app, statuses, confirmId, onUpdate, onCancelConfirm, setupChanged, onCancelSetup, inputsNeeded, onCloseInputs, failedUpdate }: {
  app: AppInfo;
  statuses: Map<string, UpdateStatus>;
  confirmId: string | null;
  onUpdate: (id: string, confirm?: UpdateConfirmation) => void;
  onCancelConfirm: () => void;
  setupChanged: boolean;
  onCancelSetup: () => void;
  /** What the new version wants that only Settings → Apps asks for. */
  inputsNeeded: "inputs" | "folders" | null;
  onCloseInputs: () => void;
  /** Why the last update asked for here failed. */
  failedUpdate?: string;
}) {
  const translateInterface = useInterfaceTranslations("interface");
  const marketStoreText = useInterfaceTranslations("marketStore");
  const householdText = useInterfaceTranslations("householdFolders");
  const queueText = useInterfaceTranslations("appQueue");
  const waitingText = useWaitingText();
  const cancelJob = useCancelAppJob();
  const stageText = useUpdateStageText();
  const [cancelling, setCancelling] = useState(false);
  const [cancelProblem, setCancelProblem] = useState<string | null>(null);
  const describeUpdateBlocked = useUpdateBlockedText();
const STATUS_LABELS: Record<string, string> = {
  running: translateInterface("mf4ccae29e1bb"),
  stopped: translateInterface("m1a4f630ac1b6"),
  partial: translateInterface("ma4d50fb85403"),
  "not-installed": translateInterface("md177cdc09a4e"),
  unknown: translateInterface("mb764cdc0eab7"),
};


  const [maintAck, setMaintAck] = useState(false);
  const [dbAck, setDbAck] = useState(false);
  const isDatabase = app.id === "postgres";
  const containerName = app.containers[0]?.name ?? "";
  const component = COMPONENT_MAP[app.id] || app.id;
  const ps = statuses.get(component);
  const isUserApp = app.category === "user";
  // A Market app's update in the app queue: waiting its turn, or running.
  const job = useAppJob(isUserApp ? app.id : null, ["update"]);
  const isUpdating = !!job || (ps && !["idle", "completed", "failed"].includes(ps.status));
  const percent = Math.max(0, Math.min(100, Math.round(job?.progress?.progress ?? 0)));
  const statusColor = STATUS_COLORS[app.status] || STATUS_COLORS.unknown;

  const handleNavigate = () => {
    if (isUserApp) {
      window.parent.postMessage({ type: "youeye-app-navigate", appId: app.id }, "*");
    }
  };

  return (
    <div className="embed-card" style={{ marginBottom: 6, padding: "10px 14px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        {/* Icon */}
        <AppIconBox app={app} isUserApp={isUserApp} onClick={handleNavigate} />

        {/* Info */}
        <div style={{ flex: 1, minWidth: 0, cursor: isUserApp ? "pointer" : "default" }} onClick={handleNavigate}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ fontWeight: 500, fontSize: 13 }}>{app.displayName}</span>
            {app.version && <span className="embed-muted" style={{ fontSize: 12 }}>v{displayAppVersion(app.version, !!app.releaseNumbering)}</span>}
            <span className="embed-badge" style={{ fontSize: 10 }}>
              {app.integration === "native" ? translateInterface("mbef32d2c315a") : translateInterface("mf354ee99e2bc")}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 2 }}>
            <span style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, color: statusColor }}>
              <span className="embed-dot" style={{ width: 5, height: 5, background: statusColor }} />
              {STATUS_LABELS[app.status] || app.status}
            </span>
            <span className="embed-muted" style={{ fontSize: 12 }}>{app.description}</span>
          </div>
        </div>

        {/* Actions */}
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {app.updateAvailable && !isUpdating && (
            <span style={{ fontSize: 12, color: "var(--embed-warning)", display: "flex", alignItems: "center", gap: 4 }}>
              {app.updateInfo || translateInterface("mff8b555d818f")}
            </span>
          )}
          {app.updateAvailable && (
            <button className="embed-btn" style={{
              padding: "4px 10px", fontSize: 12,
              borderColor: "var(--embed-primary)", color: "var(--embed-primary)",
            }}
              onClick={() => onUpdate(app.id)} disabled={!!isUpdating}>
              {job?.state === "waiting" ? queueText("waiting") : isUpdating ? "..." : translateInterface("mc1c1009d3f37")}
            </button>
          )}
        </div>
      </div>

      {/* Its update waits its turn ("Waiting, after Immich", with Cancel), then shows its progress */}
      {job?.state === "waiting" && (
        <div role="status" aria-live="polite" style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12 }}>
          <span style={{ flex: 1, minWidth: 0 }}>
            {waitingText(job)}
            {job.origin === "background" && <span className="embed-muted"> {queueText("automatic")}</span>}
          </span>
          {job.cancellable && (
            <button className="embed-btn" style={{ padding: "3px 10px", fontSize: 12 }} disabled={cancelling}
              aria-label={queueText(job.kind === 'update' ? 'cancelUpdate' : job.kind === 'bundle' ? 'cancelBundle' : 'cancelInstall', { app: job.name })}
              onClick={async () => {
                setCancelling(true);
                setCancelProblem(await cancelJob(job));
                setCancelling(false);
              }}>
              {cancelling ? queueText("cancelling") : queueText("cancel")}
            </button>
          )}
          {cancelProblem && <span style={{ width: "100%", color: "var(--embed-danger)" }}>{cancelProblem}</span>}
        </div>
      )}
      {job?.state === "running" && (
        <div role="status" aria-live="polite" style={{ marginTop: 6, fontSize: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span className="embed-muted" style={{ minWidth: 0, overflowWrap: "anywhere" }}>{stageText(job.progress, queueText(job.kind === 'update' ? 'runningUpdate' : 'runningInstall', { app: job.name }))}</span>
            <span className="embed-muted" style={{ fontVariantNumeric: "tabular-nums" }}>{percent}%</span>
          </div>
          <div style={{ marginTop: 4, height: 4, borderRadius: 999, background: "var(--embed-border)", overflow: "hidden" }}>
            <div style={{ width: `${Math.max(4, percent)}%`, height: "100%", borderRadius: 999, background: "var(--embed-primary)", transition: "width 0.3s" }} />
          </div>
        </div>
      )}
      {failedUpdate && !job && (
        <div role="alert" style={{ marginTop: 6, fontSize: 12, color: "var(--embed-danger)", overflowWrap: "anywhere" }}>{failedUpdate}</div>
      )}

      {/* A Market app that gets no updates: why, and where to act (a Control Panel page, in a new tab) */}
      {app.updateBlocked && !app.updateAvailable && (() => {
        const { text, link } = describeUpdateBlocked(app.updateBlocked, app.id) as { text: string; link?: { href: string; label: string } };
        return (
          <div role="status" style={{ marginTop: 6, fontSize: 12, color: "var(--embed-warning)" }}>
            {text}
            {link && <>{" "}<a href={link.href} target="_blank" rel="noopener noreferrer" style={{ color: "var(--embed-primary)" }}>{link.label}</a></>}
          </div>
        );
      })()}

      {/* Core container update: the acknowledgements Settings → Apps asks for */}
      {confirmId === app.id && app.systemManaged && (
        <div style={{
          marginTop: 8, padding: "8px 12px", borderRadius: 6, fontSize: 12,
          background: "color-mix(in srgb, var(--embed-warning) 10%, transparent)",
          border: "1px solid color-mix(in srgb, var(--embed-warning) 25%, transparent)",
        }}>
          <div style={{ color: "var(--embed-warning)", fontWeight: 500, marginBottom: 6 }}>
            {translateInterface("m0bb71c644117", { value0: app.displayName, value1: containerName || translateInterface("m7dddf9085fdd") })}
          </div>
          <label style={{ display: "flex", alignItems: "flex-start", gap: 6, marginBottom: 4 }}>
            <input type="checkbox" checked={maintAck} onChange={(e) => setMaintAck(e.target.checked)} />
            <span>{translateInterface("m28fe0e0aab6a")}</span>
          </label>
          {isDatabase && (
            <label style={{ display: "flex", alignItems: "flex-start", gap: 6, marginBottom: 4 }}>
              <input type="checkbox" checked={dbAck} onChange={(e) => setDbAck(e.target.checked)} />
              <span>{translateInterface("mb549a14cb95b")}</span>
            </label>
          )}
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            <button className="embed-btn" style={{ padding: "3px 10px", fontSize: 12, borderColor: "var(--embed-danger)", color: "var(--embed-danger)" }}
              disabled={!maintAck || (isDatabase && !dbAck)}
              onClick={() => onUpdate(app.id, {
                confirmMaintenanceWindow: true,
                confirmContainerName: containerName,
                allowDatabaseUpdate: isDatabase ? dbAck : undefined,
              })}>{translateInterface("m63bf045213ce")}</button>
            <button className="embed-btn" style={{ padding: "3px 10px", fontSize: 12 }}
              onClick={() => { setMaintAck(false); setDbAck(false); onCancelConfirm(); }}>{translateInterface("m19766ed6ccb2")}</button>
          </div>
        </div>
      )}

      {/* An app added by URL changed its setup steps: the update asks again */}
      {setupChanged && (
        <div style={{
          marginTop: 8, padding: "8px 12px", borderRadius: 6, fontSize: 12,
          background: "color-mix(in srgb, var(--embed-warning) 10%, transparent)",
          border: "1px solid color-mix(in srgb, var(--embed-warning) 25%, transparent)",
        }}>
          <div style={{ color: "var(--embed-warning)", fontWeight: 500, marginBottom: 4 }}>{translateInterface("mb94851be3547")}</div>
          <div style={{ marginBottom: 6 }}>{translateInterface("m5315fd906595", { app: app.displayName })}</div>
          <div style={{ display: "flex", gap: 6 }}>
            <button className="embed-btn" style={{ padding: "3px 10px", fontSize: 12, borderColor: "var(--embed-danger)", color: "var(--embed-danger)" }}
              onClick={() => onUpdate(app.id, { allowSetup: true })}>{translateInterface("ma4a46c8cbe85")}</button>
            <button className="embed-btn" style={{ padding: "3px 10px", fontSize: 12 }}
              onClick={onCancelSetup}>{translateInterface("m19766ed6ccb2")}</button>
          </div>
        </div>
      )}

      {/* The new version asks for values the app has none for, or more of the household folders: given (or allowed)
          in Settings → Apps, where the update asks and shows what it wants */}
      {inputsNeeded && (
        <div role="status" style={{
          marginTop: 8, padding: "8px 12px", borderRadius: 6, fontSize: 12,
          background: "color-mix(in srgb, var(--embed-warning) 10%, transparent)",
          border: "1px solid color-mix(in srgb, var(--embed-warning) 25%, transparent)",
        }}>
          <div style={{ color: "var(--embed-warning)", fontWeight: 500, marginBottom: 4 }}>{inputsNeeded === "folders"
            ? householdText("updateTitle", { app: app.displayName }) : marketStoreText("inputs.updateTitle", { app: app.displayName })}</div>
          <div style={{ marginBottom: 6 }}>{inputsNeeded === "folders"
            ? householdText("updateInSettings", { app: app.displayName }) : marketStoreText("inputs.updateInSettings", { app: app.displayName })}</div>
          <button className="embed-btn" style={{ padding: "3px 10px", fontSize: 12 }} onClick={onCloseInputs}>{marketStoreText("close")}</button>
        </div>
      )}

      {/* Self-destructive warning */}
      {confirmId === app.id && !app.systemManaged && (
        <div style={{
          marginTop: 8, padding: "8px 12px", borderRadius: 6, fontSize: 12,
          background: "color-mix(in srgb, var(--embed-warning) 10%, transparent)",
          border: "1px solid color-mix(in srgb, var(--embed-warning) 25%, transparent)",
        }}>
          <div style={{ display: "flex", alignItems: "start", gap: 8 }}>
            <div>
              <div style={{ color: "var(--embed-warning)", fontWeight: 500, marginBottom: 4 }}>
                {translateInterface("ma988433e6feb", {app: app.displayName})}
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button className="embed-btn" style={{ padding: "3px 10px", fontSize: 12, borderColor: "var(--embed-danger)", color: "var(--embed-danger)" }}
                  onClick={() => onUpdate(app.id)}>{translateInterface("m31fbef162594")}</button>
                <button className="embed-btn" style={{ padding: "3px 10px", fontSize: 12 }}
                  onClick={onCancelConfirm}>{translateInterface("m19766ed6ccb2")}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Inline progress */}
      {ps && ps.status !== "idle" && <InlineProgress status={ps} releaseNumbering={!!app.releaseNumbering} />}
    </div>
  );
}

function InlineProgress({ status, releaseNumbering }: { status: UpdateStatus; releaseNumbering: boolean }) {
  const translateInterface = useInterfaceTranslations("interface");
  const isActive = !["completed", "failed"].includes(status.status);
  const isCompleted = status.status === "completed";
  const isFailed = status.status === "failed";
  const color = isActive ? "var(--embed-primary)" : isCompleted ? "var(--embed-success)" : "var(--embed-danger)";

  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color }}>
        {isActive && <span style={{ animation: "embed-pulse 1s infinite" }}>●</span>}
        {isCompleted && <span>✓</span>}
        {isFailed && <span>✗</span>}
        <span>{status.message}</span>
      </div>
      {isActive && (
        <div className="embed-progress-track" style={{ marginTop: 4 }}>
          <div className="embed-progress-bar" style={{ width: `${status.progress}%`, background: color }} />
        </div>
      )}
      {isCompleted && status.version_after && (
        <div style={{ fontSize: 12, color: "var(--embed-success)", marginTop: 2, fontWeight: 500 }}>
          {translateInterface("m399e78837381", {version: displayAppVersion(status.version_after, releaseNumbering)})}
        </div>
      )}
      {isFailed && status.error && (
        <div style={{ fontSize: 12, color: "var(--embed-danger)", marginTop: 2 }}>{status.error}</div>
      )}
    </div>
  );
}
