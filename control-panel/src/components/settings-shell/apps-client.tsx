"use client";

import { PageHeader } from "./page-header";

import { useLocale, useTranslations as useInterfaceTranslations } from "next-intl";
import { HouseholdFolderLines, useFolderRefusals } from "@/components/market/household-folder-lines";
import type { FolderProblem } from "@/lib/market/household-dictionary";
import { refusedPlaceValues, type HouseholdFolderView, type RefusedPlaceView } from "@/lib/market/household-lines";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AppIcon } from "@youeye/branding/app-icon";
import { AlertCircle, CheckCircle2, ChevronRight, ExternalLink, Loader2, Power, PowerOff, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { UpdateBlockedNote } from "@/components/market/update-blocked";
import { QueuedNote, activeJobOf, refreshAppQueue, useAppQueue, useUpdateStageText, type AppJobView } from "@/components/market/app-queue-status";
import { useAutoUpdateOverview, useAutoUpdateStandingText } from "@/components/market/auto-update-standing";
import { AppAccessSettings } from "@/components/market/app-access-settings";
import { AppDefaultCredentials, AppUninstall, AppUpdateSource } from "@/components/market/app-management";
import { AppDevices } from "@/components/market/app-devices";
import { AppInputs, InputFields, inputProblem, missingInputs, typedInputs, type InputValues } from "@/components/market/app-inputs";
import type { InputPrompt } from "@/lib/market/app-format/inputs";
import { AppNotifications } from "@/components/market/app-notifications";
import { AppPorts } from "@/components/market/app-ports";
import { AIJobList, AIJobPreviewList, useAIJobText } from "@/components/market/ai-job-list";
import { aiJobsPreview, type AIJob, type AIJobKind } from "@/lib/pointer/model-jobs";
import { installAIGroupUsable } from "@/lib/market/install-ai-settings";
import type { AppAIJob } from "@/lib/market/ai-jobs";
import { AppRemoteAccess } from "@/components/market/app-remote-access";
import type { UpdateBlocked } from "@/lib/market/types";
import { UPDATE_COMPLETE_TEXT } from "@/lib/market/update-stages";
import { uiSettingsApi } from "./api-base";
import { AppSection, groupClass, selectClass } from "./app-section";
import { AppConnections } from "./app-connections";
import { appTabFromLink, appTabs, hasAppSettingsPanel, SECTION_TAB, type AppTab } from "./app-tabs";
import { AppOverview, AppTabBar } from "./app-tab-navigation";
import { approvableCount, pendingSuggestionsFor, suggestionNames, type ConnectionSuggestion } from "./app-connections-model";
import { connectionSuggestions } from "./connection-suggestions-store";
import { displayRelease } from "@/lib/version";
import { appOpenUrl } from "./app-open-url";
import { hasUpdateButton, hasUpdateRow, type UpdateRowFacts } from "./update-rows";
import { changeAskedFor, notYet, UNREAD, useLostAnswer, useReads, useWhileWaiting } from "./section-reads";
import { usageHref } from "@/lib/usage/address";

interface DrawerApp {
  id: string;
  name: string;
  original_name?: string;
  icon: string | null;
  /** Its picture for dark mode, or "tile". */
  icon_dark?: string | null;
  custom_icon_url?: string | null;
  category?: string | null;
  visible: boolean;
  status: string | null;
  url?: string | null;
  subdomain?: string | null;
  containerUrl?: string | null;
  hasSettingsPanel?: boolean;
  connect?: { noWebPage: boolean } | null;
  platform?: boolean;
}

/** The household folders the admin allowed an update, of the manifest they were shown for (another one is refused). */
interface AllowedFolders { manifestDigest?: string }

interface UnifiedApp {
  id: string;
  displayName: string;
  description: string;
  icon: string;
  /** Its picture for dark mode, or "tile". */
  iconDark?: string;
  category: "system" | "infrastructure" | "user";
  /** Its category in the Market: the colour of its tile. */
  marketCategory?: string;
  type: string;
  containers: Array<{ name: string; status: string; ip?: string; canControl: boolean }>;
  version?: string;
  /** Numbered like YouEye (its own parts, Pointer, native apps): versions are shown with displayRelease ("0.7"). */
  releaseNumbering?: true;
  status: string;
  enabled?: boolean;
  /** The installed app provides a settings panel even when turned off and absent from the drawer. */
  hasSettingsPanel?: true;
  desiredState?: "running" | "stopped";
  serviceCredentialState?: "pending" | "ready" | "revoked";
  /** Its removal stopped after the credential was revoked: removing it again finishes it */
  removalUnfinished?: boolean;
  restoreUnfinished?: boolean;
  databaseMode?: "shared" | "own" | "none";
  /** The household shared folders the app mounts (Settings → Drive → Library lists them all). */
  sharedFolders?: string[];
  /** The household folders it sees or changes (they replace the plain shared-folder line for those spaces). */
  householdFolders?: HouseholdFolderView;
  reachesInternet?: boolean;
  /** YouEye turned the app off: this household folder's place is a link or a file. */
  refusedPlace?: RefusedPlaceView;
  /** No web page: devices connect to its ports (the Ports section); no sign-in or gate settings. */
  noWebAddress?: true;
  updateAvailable: boolean;
  updateInfo?: string;
  /** A Market app that gets no updates, and why. */
  updateBlocked?: UpdateBlocked | null;
  systemManaged?: boolean;
  healthStatus?: "healthy" | "unhealthy" | "unknown";
  appHealthState?: "starting" | "running" | "unhealthy" | "crash-looping" | "unknown" | "maintenance";
  failingLevel?: "L1" | "L2" | "L3";
  healthDetail?: string | null;
  healthCheckedAt?: string | null;
  autoRestart?: boolean;
}

/** An app's version as screens show it: YouEye's 0.Y.Z numbering when the app uses it ("0.7"), else as it reports it. */
function shownVersion(app: { releaseNumbering?: true } | null | undefined, version: string): string {
  return app?.releaseNumbering ? displayRelease(version) : version;
}

interface UpdateStatus {
  component: string;
  status: string;
  message: string;
  progress: number;
  version_after?: string | null;
  error?: string | null;
  /** `status: "queued"`: the update waits its turn in the app queue, here. */
  queued?: AppJobView;
  /** The update is complete and its app still starting: said on its own line, beside the rest of the message. */
  stillStarting?: string;
}

interface AppUpdateOperation {
  id: string;
  phase: string;
  committed: boolean;
  rolledBack: boolean;
  cleanupComplete: boolean;
  recoveryRequired: boolean;
  recoveryFailed?: boolean;
  /** YouEye tries again by itself. */
  recovering?: boolean;
  removalPending?: boolean;
  pending: boolean;
  errorCode: string | null;
}

interface Permission {
  id: string;
  appId: string;
  permission: string;
  descriptor?: {
    permission: string;
    title: string;
    description: string;
    category: string;
    risk: string;
  };
  granted: boolean;
  grantType: string | null;
  grantedAt?: string | null;
  scopes?: string[];
}

type BrandingScope = "user" | "server";

function StatusDot({ status }: { status?: string | null }) {
  const color = status === "running" ? "bg-green-500" : status === "partial" ? "bg-amber-500" : status === "stopped" ? "bg-red-500" : "bg-muted-foreground";
  return <span className={`h-[5px] w-[5px] shrink-0 rounded-full ${color}`} />;
}

/** An app that was shown and is in none of so many answers in a row, over so long, is gone. */
const ABSENCES = { answers: 3, ms: 8000 };

/** Turned off by an admin (or by YouEye), as opposed to one that should run and is stopped at this moment. */
function isTurnedOff(app?: UnifiedApp | null) {
  return !!app && (app.enabled === false || app.desiredState === "stopped");
}

function isAppOff(app?: UnifiedApp | null) {
  return isTurnedOff(app) || app?.status === "stopped";
}

/** A JSON answer with whether it is one to use; `null` when it wasn't wanted or didn't come. */
async function getJSON(wanted: boolean, url: string, init?: RequestInit) {
  const res = wanted ? await fetch(url, init).catch(() => null) : null;
  return res ? { ok: res.ok, status: res.status, body: await res.json().catch(() => null) } : null;
}

function appHealthLabel(app?: UnifiedApp | null) {
  if (!app?.appHealthState || app.appHealthState === "unknown") return null;
  return app.failingLevel ? `${app.appHealthState} (${app.failingLevel})` : app.appHealthState;
}

function appHealthVariant(app?: UnifiedApp | null): "default" | "secondary" | "destructive" | "outline" {
  switch (app?.appHealthState) {
    case "running":
      return "secondary";
    case "unhealthy":
    case "crash-looping":
      return "destructive";
    case "starting":
      return "outline";
    default:
      return "outline";
  }
}

async function fetchCSRFToken(translateInterface: ReturnType<typeof useInterfaceTranslations>): Promise<string> {
  const res = await fetch("/settings/api/auth/csrf");
  if (!res.ok) throw new Error(translateInterface("mb25a53c34695"));
  const body = await res.json();
  return body.csrfToken as string;
}

/** The app's icon as everywhere (docs/home.md, "App icons"); the dashboard's entry knows the person's own icon. */
function appIconProps(app: DrawerApp | UnifiedApp) {
  return "displayName" in app
    ? { id: app.id, icon: app.icon, iconDark: app.iconDark, category: app.marketCategory }
    : { id: app.id, icon: app.icon, iconDark: app.icon_dark, customIcon: app.custom_icon_url, category: app.category };
}

/** The permission that is the person's consent to sign in to the app with YouEye ID; the others are the dashboard's. */
const IDENTITY_CONSENT = "identity:youeye-id:sign-in";

function identityConsentApi(appId: string): string {
  const path = `/identity/consents/app/${encodeURIComponent(appId)}`;
  if (typeof window !== "undefined" && window.location.pathname.startsWith("/settings")) {
    return `/settings/api${path}`;
  }
  return `/api${path}`;
}

function updateStatusComponent(appId: string): string {
  if (appId === "control-panel") return "control";
  return appId;
}

function permissionTitle(permission: Permission) {
  return permission.descriptor?.title || permission.permission;
}



function InstalledAppsList({ isAdmin }: { isAdmin: boolean }) {
  const translateInterface = useInterfaceTranslations("interface");

  const [apps, setApps] = useState<DrawerApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // Suggested connections waiting for a decision: administrators decide them, so only they get a count.
  const [suggestions, setSuggestions] = useState<ConnectionSuggestion[]>([]);

  // Read through the page's shared store: an approve, dismiss or disconnect in an app's Connections section reads it
  // again once, and every row's count follows.
  useEffect(() => {
    if (!isAdmin) return;
    const unsubscribe = connectionSuggestions.subscribe(setSuggestions);
    void connectionSuggestions.refresh();
    return unsubscribe;
  }, [isAdmin]);

  const load = useCallback(async (initial = false) => {
    if (initial) setLoading(true);
    setError("");
    try {
      const res = await fetch(uiSettingsApi("apps/drawer"));
      if (!res.ok) throw new Error(translateInterface("me46b87db96b0"));
      const data = await res.json();
      setApps((data.apps || []).filter((app: DrawerApp) => !app.platform));
    } catch (err) {
      setError(translateInterface("me46b87db96b0"));
    } finally {
      setLoading(false);
    }
  }, [translateInterface]);

  useEffect(() => { load(); }, [load]);

  return (
    <AppSection
      id="installed"
      title={translateInterface("mdf76d7f1e93c")}
      action={isAdmin && (
        <Link href="/market" className="inline-flex shrink-0 items-center rounded-sm text-sm font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11">
          {translateInterface("mfbf25423f41e")}
        </Link>
      )}
    >
      {loading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{translateInterface("mf8bcca389b95")}</div>
      ) : error ? (
        <p role="alert" className="flex items-center gap-2 py-4 text-sm text-muted-foreground"><AlertCircle className="h-4 w-4 shrink-0" aria-hidden />{error}</p>
      ) : apps.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">{translateInterface("mf0b2cf399f5f")}</p>
      ) : (
        <ul className="settings-group">
          {apps.map((app) => (
            <li key={app.id}>
              <Link href={`/settings/apps/${encodeURIComponent(app.id)}`} className="settings-row hover:bg-accent/40">
                <AppIcon {...appIconProps(app)} size={36} />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">{app.name}</span>
                {/* A status only when the app is not running. */}
                {app.status === "stopped" && <span className="shrink-0 text-[13px] text-muted-foreground">{translateInterface("mca7981b46ecf")}</span>}
                {approvableCount(app.id, suggestions) > 0 && (
                  <span className="shrink-0 text-[13px] font-medium text-primary">
                    {translateInterface("mf69084b4e263", { count: approvableCount(app.id, suggestions) })}
                  </span>
                )}
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </AppSection>
  );
}

/** Apps shows the updates (`part="updates"`); System lists the platform's own components (`part="components"`). */
function AdminAppSections({ onOpen, part }: { onOpen: (id: string) => void; part: "updates" | "components" }) {
  const translateInterface = useInterfaceTranslations("interface");
  const t = useInterfaceTranslations("settingsApps");
  const marketStoreText = useInterfaceTranslations("marketStore");
  const householdText = useInterfaceTranslations("householdFolders");
  const folderRefusals = useFolderRefusals();
  const autoText = useInterfaceTranslations("appAutoUpdates");
  const autoStandingText = useAutoUpdateStandingText();
  const queueText = useInterfaceTranslations("appQueue");
  const stageText = useUpdateStageText();
  // Installs and updates take turns: what waits and what runs, also those started elsewhere or by the night.
  const queue = useAppQueue();
  // Where each waiting update stands with the automatic updates at night (tonight, held, failed; a part of the System
  // when they are off).
  const { overview: autoOverview, reload: reloadAutoOverview } = useAutoUpdateOverview();

  const [apps, setApps] = useState<UnifiedApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [statuses, setStatuses] = useState<Map<string, UpdateStatus>>(new Map());
  const [operations, setOperations] = useState<Map<string, AppUpdateOperation | null>>(new Map());
  const [operationErrors, setOperationErrors] = useState<Set<string>>(new Set());
  const [recovering, setRecovering] = useState<Set<string>>(new Set());
  const activeRequests = useRef(new Set<string>());
  const [confirmApp, setConfirmApp] = useState<UnifiedApp | null>(null);
  // An app added by URL whose new version changes its setup files: the update was refused and asks again.
  const [setupConsent, setSetupConsent] = useState<{ app: UnifiedApp; setups: { name: string; for: string }[] } | null>(null);
  // A new version that asks for values the app has none for (`inputs:`): the update was refused and asks for them.
  const [inputRequest, setInputRequest] = useState<{ app: UnifiedApp; inputs: InputPrompt[]; allowSetup: boolean; allowFolders: AllowedFolders | null; values: InputValues } | null>(null);
  // A new version that wants more of the household folders (a Personal folder, a folder it now changes, a whole space):
  // the update was refused and asks the admin first.
  const [folderConsent, setFolderConsent] = useState<{ app: UnifiedApp; view: HouseholdFolderView; manifestDigest?: string;
    allowSetup: boolean; inputs?: InputValues } | null>(null);
  const [maintAck, setMaintAck] = useState(false);
  const [dbAck, setDbAck] = useState(false);
  const rowFacts = (app: UnifiedApp): UpdateRowFacts => ({
    updateAvailable: app.updateAvailable, pending: operations.get(app.id)?.pending,
    ...(app.category === "user" ? {
      status: statuses.get(updateStatusComponent(app.id)),
      running: activeJobOf(queue.jobs, app.id, ["update"])?.state === "running",
    } : {}),
  });
  const updates = apps.filter((app) => hasUpdateRow(rowFacts(app)));
  // The count is of what can be installed or is not finished; a row whose app only still starts is no update to do.
  const available = updates.filter((app) => app.updateAvailable || operations.get(app.id)?.pending).length;
  // Apps that get no updates, with the reason: a Market app's source is gone or not accepted, or the new version (of a
  // Market app or YouEye AI) needs a newer YouEye.
  const blockedApps = apps.filter((app) => !!app.updateBlocked && !updates.includes(app)
    && (app.category === "user" || app.updateBlocked.code === "requires-newer-youeye"));
  const systemApps = apps.filter((app) => app.category !== "user");

  const load = useCallback(async (initial = false) => {
    if (initial) setLoading(true);
    const res = await fetch("/api/apps/unified");
    const data = res.ok ? await res.json() : { apps: [] };
    setApps(data.apps || []);
    setLoading(false);
    void reloadAutoOverview();
  }, [reloadAutoOverview]);

  const loadStatuses = useCallback(async () => {
    const res = await fetch("/settings/api/updates/status");
    if (!res.ok) return;
    const data = await res.json();
    const next = new Map<string, UpdateStatus>();
    for (const status of data.statuses || []) {
      next.set(status.component, status);
    }
    setStatuses((prev) => {
      // Market SSE owns its progress while the request is active. The status
      // endpoint must not erase it or replay an older completed update.
      for (const [component, status] of prev) {
        if (activeRequests.current.has(component)) next.set(component, status);
      }
      return next;
    });
  }, []);

  const loadOperations = useCallback(async () => {
    await Promise.all(apps.filter((app) => app.category === "user").map(async (app) => {
      try {
        const res = await fetch(`/api/market/update/status?appId=${encodeURIComponent(app.id)}`, { cache: "no-store" });
        if (!res.ok) throw new Error(translateInterface("m5f7801451da0"));
        const data = await res.json();
        setOperations((prev) => new Map(prev).set(app.id, data.operation));
        setOperationErrors((prev) => {
          const next = new Set(prev);
          next.delete(app.id);
          return next;
        });
      } catch {
        setOperationErrors((prev) => new Set(prev).add(app.id));
      }
    }));
  }, [apps, translateInterface]);

  useEffect(() => { load(true); loadStatuses(); }, [load, loadStatuses]);

  // Always check durable status, including after a reload or a lost SSE connection.
  useEffect(() => {
    void loadOperations();
    const timer = window.setInterval(() => { void loadOperations(); }, 5000);
    return () => window.clearInterval(timer);
  }, [loadOperations]);

  const hasActiveUpdate = Array.from(statuses.values()).some(
    (status) => !["idle", "completed", "failed"].includes(status.status),
  );

  useEffect(() => {
    if (!hasActiveUpdate) return;
    const timer = window.setInterval(() => {
      loadStatuses().catch((err) => console.warn("Failed to refresh update status", err));
      load().catch((err) => console.warn("Failed to refresh apps while updating", err));
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasActiveUpdate, load, loadStatuses]);

  // An update that ends in the queue (one this page did not start: the night's, another page's) changes the list.
  const queuedUpdates = queue.jobs.filter((job) => job.kind === "update" && (job.state === "waiting" || job.state === "running"))
    .map((job) => job.id).join(" ");
  const lastQueuedUpdates = useRef("");
  useEffect(() => {
    const before = lastQueuedUpdates.current.split(" ").filter(Boolean);
    lastQueuedUpdates.current = queuedUpdates;
    if (before.some((id) => !queuedUpdates.split(" ").includes(id))) {
      void loadOperations();
      void load();
    }
  }, [queuedUpdates, load, loadOperations]);

  async function checkUpdates() {
    setChecking(true);
    // Authoritative "check everything": refreshVersionCheck() runs the market catalog
    // check AND the infra (OCI/LXD) digest check in one pass. Component (Spine) status
    // is always fetched fresh by load() -> /api/apps/unified.
    await fetch("/api/market/updates", { method: "POST" }).catch(() => {});
    // An app that was still starting then may be up by now: its line goes with the new look.
    setStatuses((prev) => new Map([...prev].filter(([, status]) => !status.stillStarting)));
    await load();
    setChecking(false);
  }

  function openConfirm(app: UnifiedApp) {
    setMaintAck(false);
    setDbAck(false);
    setConfirmApp(app);
  }

  async function updateApp(
    appId: string,
    confirm?: { confirmMaintenanceWindow: boolean; confirmContainerName: string; allowDatabaseUpdate?: boolean },
    allowSetup = false,
    inputs?: InputValues,
    allowFolders: AllowedFolders | null = null,
  ) {
    if (activeRequests.current.has(appId) || operations.get(appId)?.pending) return;
    const marketApp = apps.find((app) => app.id === appId)?.category === "user";
    if (marketApp && (!operations.has(appId) || operationErrors.has(appId))) return;
    activeRequests.current.add(appId);
    const component = updateStatusComponent(appId);
    setStatuses((prev) => {
      const next = new Map(prev);
      next.set(component, {
        component,
        status: "checking",
        progress: 0,
        message: translateInterface("m6b4191935143"),
      });
      return next;
    });

    let csrfToken: string;
    try {
      csrfToken = await fetch("/settings/api/auth/csrf")
        .then((res) => res.ok ? res.json() : Promise.reject(new Error(translateInterface("m0b5bf45ed449"))))
        .then((body) => body.csrfToken as string);
    } catch (err) {
      activeRequests.current.delete(appId);
      setStatuses((prev) => {
        const next = new Map(prev);
        const message = err instanceof Error ? err.message : translateInterface("m0b5bf45ed449");
        next.set(component, {
          component,
          status: "failed",
          progress: 100,
          message,
          error: message,
        });
        return next;
      });
      return;
    }

    if (marketApp) {
      let finalStatus: UpdateStatus = {
        component, status: "failed", progress: 0,
        message: translateInterface("m7e20281b6045"),
      };
      try {
        const res = await fetch("/api/market/update", {
          method: "POST",
          headers: { "X-CSRF-Token": csrfToken, "Content-Type": "application/json" },
          body: JSON.stringify({ appId, ...(allowSetup ? { allowSetup: true } : {}), ...(inputs ? { inputs } : {}),
            ...(allowFolders ? { allowFolders: true, ...(allowFolders.manifestDigest ? { expectManifestDigest: allowFolders.manifestDigest } : {}) } : {}) }),
        });
        if (!res.ok || !res.body) throw new Error(translateInterface("m149776b4fc95"));
        void refreshAppQueue();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let terminal = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() || "";
          for (const frame of frames) {
            const line = frame.split("\n").find((line) => line.startsWith("data: "));
            if (!line) continue;
            const event = JSON.parse(line.slice(6));
            const app = apps.find((candidate) => candidate.id === appId);
            const nextStatus: UpdateStatus = event.stage === "queued" ? {
              // Its place in the queue: "Waiting, after Immich", with Cancel.
              component, status: "queued", message: "", progress: 0,
              queued: {
                id: event.jobId, kind: "update", appId, apps: [appId], name: app?.displayName ?? appId, origin: "user",
                state: "waiting", queuedAt: "", position: event.position, after: event.after ?? null,
                ...(event.blockedBy ? { blockedBy: event.blockedBy } : {}), cancellable: true,
              },
            } : event.code === "cancelled" ? {
              component, status: "idle", message: queueText("cancelled"), progress: 0,
            } : {
              component,
              status: event.stage === "pending" ? "idle" : event.stage,
              // A stage the updater names is said in this screen's language.
              message: event.stage === "rebuilding" ? stageText(event, event.message)
                : event.code === "folders-refused" && Array.isArray(event.householdRefusals)
                  ? folderRefusals(event.householdRefusals as FolderProblem[])
                  : event.stage === "completed" && (event.finished ?? event.message) === UPDATE_COMPLETE_TEXT ? queueText("dataKept")
                    : event.finished ?? event.message,
              progress: event.progress || 0,
              ...(event.stillStarting ? { stillStarting: queueText("stillStarting", { app: app?.displayName ?? appId }) } : {}),
            };
            if (["pending", "completed", "failed"].includes(event.stage) || event.code === "cancelled") {
              terminal = true;
              finalStatus = nextStatus;
            }
            if (event.code === "setup-changed") {
              const app = apps.find((candidate) => candidate.id === appId);
              if (app) setSetupConsent({ app, setups: Array.isArray(event.setups) ? event.setups : [] });
            }
            if (event.code === "input-required" && Array.isArray(event.inputs)) {
              const app = apps.find((candidate) => candidate.id === appId);
              if (app) setInputRequest({ app, inputs: event.inputs as InputPrompt[], allowSetup, allowFolders, values: {} });
            }
            if (event.code === "folders-widened" && event.householdFolders) {
              const app = apps.find((candidate) => candidate.id === appId);
              if (app) setFolderConsent({ app, view: event.householdFolders as HouseholdFolderView, allowSetup, inputs,
                ...(typeof event.manifestDigest === "string" ? { manifestDigest: event.manifestDigest } : {}) });
            }
            setStatuses((prev) => new Map(prev).set(component, nextStatus));
          }
        }
        if (!terminal) {
          finalStatus.message = translateInterface("m7e20281b6045");
        }
      } catch {
        finalStatus = {
          component, status: "failed", progress: 0,
          message: translateInterface("m8676ed970e94"),
        };
      } finally {
        activeRequests.current.delete(appId);
        setStatuses((prev) => new Map(prev).set(component, finalStatus));
        void refreshAppQueue();
        await loadOperations();
        await load();
      }
      return;
    }

    fetch(`/settings/api/apps/${encodeURIComponent(appId)}/update`, {
      method: "POST",
      headers: confirm
        ? { "X-CSRF-Token": csrfToken, "Content-Type": "application/json" }
        : { "X-CSRF-Token": csrfToken },
      ...(confirm ? { body: JSON.stringify(confirm) } : {}),
    })
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({ error: translateInterface("me58282fd73fb") }));
          setStatuses((prev) => {
            const next = new Map(prev);
            next.set(component, {
              component,
              status: "failed",
              progress: 100,
              message: body.error || translateInterface("me58282fd73fb"),
              error: body.error || "Update failed",
            });
            return next;
          });
        }
        await loadStatuses();
        await load();
      })
      .catch((err) => {
        setStatuses((prev) => {
          const next = new Map(prev);
          next.set(component, {
            component,
            status: "failed",
            progress: 100,
            message: err instanceof Error ? err.message : translateInterface("me58282fd73fb"),
            error: err instanceof Error ? err.message : "Update failed",
          });
          return next;
        });
      })
      .finally(() => { activeRequests.current.delete(appId); });
  }

  async function retryRecovery(appId: string) {
    const operation = operations.get(appId);
    if (!operation?.pending || activeRequests.current.has(appId)) return;
    activeRequests.current.add(appId);
    setRecovering((prev) => new Set(prev).add(appId));
    try {
      const csrfToken = await fetchCSRFToken(translateInterface);
      const res = await fetch("/api/market/update/recovery", {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken, "Content-Type": "application/json" },
        body: JSON.stringify({ appId, id: operation.id }),
      });
      if (!res.ok) throw new Error(translateInterface("m7f8ac9a64450"));
      setStatuses((prev) => new Map(prev).set(updateStatusComponent(appId), {
        component: updateStatusComponent(appId), status: "idle", progress: 0,
        message: translateInterface("m7d39fa54cad1"),
      }));
    } catch {
      setStatuses((prev) => new Map(prev).set(updateStatusComponent(appId), {
        component: updateStatusComponent(appId), status: "failed", progress: 0,
        message: translateInterface("mced08e0789ed"),
      }));
    } finally {
      activeRequests.current.delete(appId);
      setRecovering((prev) => {
        const next = new Set(prev);
        next.delete(appId);
        return next;
      });
      await loadOperations();
      await load();
    }
  }

  if (loading) return <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;

  return (
    <>
      {inputRequest && (
        <ConfirmDialog
          open
          title={marketStoreText("inputs.updateTitle", { app: inputRequest.app.displayName })}
          description={marketStoreText("inputs.updateHint", { app: inputRequest.app.displayName })}
          confirmLabel={marketStoreText("inputs.updateConfirm")}
          confirmDisabled={missingInputs(inputRequest.inputs, inputRequest.values).length > 0 || Boolean(inputProblem(inputRequest.values))}
          onCancel={() => setInputRequest(null)}
          onConfirm={() => {
            const { app, allowSetup, allowFolders, values } = inputRequest;
            setInputRequest(null);
            updateApp(app.id, undefined, allowSetup, typedInputs(values), allowFolders);
          }}
        >
          <InputFields inputs={inputRequest.inputs} values={inputRequest.values} idPrefix={`update-input-${inputRequest.app.id}`}
            help={{ url: "", fqdn: "", subdomain: "", name: inputRequest.app.displayName, domain: "", siteName: "" }}
            onChange={(name, value) => setInputRequest((current) => current && { ...current, values: { ...current.values, [name]: value } })} />
        </ConfirmDialog>
      )}
      {folderConsent && (
        <ConfirmDialog
          open
          title={householdText("updateTitle", { app: folderConsent.app.displayName })}
          description={householdText("updateHint", { app: folderConsent.app.displayName })}
          confirmLabel={householdText("allow")}
          onCancel={() => setFolderConsent(null)}
          onConfirm={() => {
            const { app, allowSetup, inputs, manifestDigest } = folderConsent;
            setFolderConsent(null);
            updateApp(app.id, undefined, allowSetup, inputs, { manifestDigest });
          }}
        >
          <HouseholdFolderLines app={folderConsent.app.displayName} view={folderConsent.view} tense="install"
            internet={Boolean(folderConsent.app.reachesInternet)} className="space-y-1 rounded-lg border bg-muted/30 p-3 text-[13px]" />
        </ConfirmDialog>
      )}
      {setupConsent && (
        <ConfirmDialog
          open
          title={translateInterface("mb94851be3547")}
          description={translateInterface("m5315fd906595", { app: setupConsent.app.displayName })}
          confirmLabel={translateInterface("ma4a46c8cbe85")}
          onCancel={() => setSetupConsent(null)}
          onConfirm={() => {
            const { app } = setupConsent;
            setSetupConsent(null);
            updateApp(app.id, undefined, true);
          }}
        >
          <ul className="space-y-1 rounded-lg border bg-muted/30 p-3 text-[13px]">
            {setupConsent.setups.map((setup) => (
              <li key={setup.name} className="flex items-center justify-between gap-3">
                <span className="font-mono text-xs">{setup.name}</span>
                <span className="text-muted-foreground">{setup.for}</span>
              </li>
            ))}
          </ul>
        </ConfirmDialog>
      )}
      {confirmApp && (
        <ConfirmDialog
          open
          title={translateInterface("me0624c9267e4", { value0: String(confirmApp.displayName) })}
          description={translateInterface("m0bb71c644117", { value0: String(confirmApp.displayName), value1: String(confirmApp.containers[0]?.name ?? translateInterface("m7dddf9085fdd")) })}
          confirmLabel={translateInterface("m63bf045213ce")}
          confirmDisabled={!maintAck || (confirmApp.id === "postgres" && !dbAck)}
          onCancel={() => setConfirmApp(null)}
          onConfirm={() => {
            const app = confirmApp;
            setConfirmApp(null);
            updateApp(app.id, {
              confirmMaintenanceWindow: true,
              confirmContainerName: app.containers[0]?.name ?? "",
              allowDatabaseUpdate: app.id === "postgres" ? dbAck : undefined,
            });
          }}
        >
          <label className="flex items-start gap-2 text-[13px]">
            <input type="checkbox" checked={maintAck} onChange={(e) => setMaintAck(e.target.checked)} className="mt-0.5" />
            <span>{translateInterface("m28fe0e0aab6a")}</span>
          </label>
          {confirmApp.id === "postgres" && (
            <label className="flex items-start gap-2 text-[13px]">
              <input type="checkbox" checked={dbAck} onChange={(e) => setDbAck(e.target.checked)} className="mt-0.5" />
              <span>{translateInterface("mb549a14cb95b")}</span>
            </label>
          )}
        </ConfirmDialog>
      )}
      {part === "updates" && <AppSection
        id="updates"
        title={available > 0 ? t("updates.available", { count: available }) : t("updates.title")}
        action={updates.length > 0 ? (
          <Button variant="ghost" size="sm" className="shrink-0" onClick={checkUpdates} disabled={checking}>
            {checking ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {checking ? t("updates.checking") : t("updates.check")}
          </Button>
        ) : undefined}
      >
        <div className={groupClass}>
          {/* Said once: nothing to do, and the way to look again. */}
          {updates.length === 0 && (
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5">
              <p className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" aria-hidden />
                {t("updates.upToDate")}
              </p>
              <Button variant="ghost" size="sm" className="shrink-0" onClick={checkUpdates} disabled={checking}>
                {checking ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                {checking ? t("updates.checking") : t("updates.check")}
              </Button>
            </div>
          )}
            {updates.map((app) => {
              const component = updateStatusComponent(app.id);
              const operation = operations.get(app.id);
              // The queue's view of its update: waiting (also one the night or another page asked for), or running
              // when this page did not start it (opened later). This page's own stream says the same sooner.
              const queueJob = app.category === "user" ? activeJobOf(queue.jobs, app.id, ["update"]) : null;
              const ownStatus = statuses.get(component);
              const waitingJob = queueJob ? (queueJob.state === "waiting" ? queueJob : null)
                : ownStatus?.status === "queued" ? ownStatus.queued ?? null : null;
              const status: UpdateStatus | undefined = queueJob?.state === "running" && !activeRequests.current.has(app.id)
                ? { component, status: "updating", message: stageText(queueJob.progress), progress: queueJob.progress?.progress ?? 0 }
                : ownStatus;
              const isUpdating = !!waitingJob || (!operation?.recoveryRequired
                && !!status && !["idle", "completed", "failed"].includes(status.status));
              const statusUnavailable = app.category === "user"
                && (!operations.has(app.id) || operationErrors.has(app.id));
              const auto = autoOverview?.items.find((item) => item.appId === app.id);
              // A part of the System (Caddy, Pi-hole, PostgreSQL, YouEye AI) also says when it installs only on a click.
              const autoNote = auto && (["held", "failed", "skipped"].includes(auto.standing) || (auto.part && auto.standing === "box-off"))
                ? autoStandingText(auto) : null;
              return (
                <div key={app.id} className="min-w-0 px-4 py-3">
                  <div className="flex w-full min-w-0 items-center gap-3">
                    <button type="button" onClick={() => onOpen(app.id)} className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                      <AppIcon {...appIconProps(app)} size={36} />
                      <div className="min-w-0 flex-1">
                        <p className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-[15px] font-medium text-foreground">{app.displayName}</span>
                          {auto?.standing === "due" && !operation?.pending && (
                            <Badge variant="secondary" title={autoText("tonightMarkTitle")}>{autoText("tonightMark")}</Badge>
                          )}
                        </p>
                        <p className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{app.updateInfo || (app.updateAvailable ? translateInterface("mff8b555d818f") : app.version ? `v${shownVersion(app, app.version)}` : "")}</p>
                        {autoNote && <p className="mt-0.5 text-[13px] text-foreground [overflow-wrap:anywhere]">{autoNote}</p>}
                      </div>
                    </button>
                    {hasUpdateButton(rowFacts(app)) && <Button size="sm" className="shrink-0" onClick={() => (app.systemManaged ? openConfirm(app) : updateApp(app.id))} disabled={isUpdating || !!operation?.pending || statusUnavailable}>
                      {isUpdating && !waitingJob ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                      {operation?.pending ? translateInterface("m331551b0de41") : waitingJob ? queueText("waiting") : isUpdating ? translateInterface("m0b5260e1b405") : translateInterface("mc1c1009d3f37")}
                    </Button>}
                  </div>
                  {/* The app's job as it is, not only while it waits: a Cancel that came too late keeps its answer. */}
                  <QueuedNote job={queueJob} className="mt-2" />
                  {operation?.pending && (
                    <div className="mt-2 space-y-2" role="status" aria-live="polite">
                      <p className="text-xs text-muted-foreground">
                        {operation.recovering && !operation.removalPending ? t("uninstall.startsAgain")
                          : operation.recoveryFailed ? t(operation.removalPending ? "uninstall.finishRemoval" : "uninstall.recoveryFailed")
                          : operation.committed
                          ? translateInterface("m2e2ca18f1b0f")
                          : operation.recoveryRequired
                            ? translateInterface("md6644acf6789")
                            : translateInterface("m8810322335b4")}
                      </p>
                      {!operation.removalPending && <Button variant="outline" size="sm" onClick={() => retryRecovery(app.id)} disabled={recovering.has(app.id) || activeRequests.current.has(app.id) || statusUnavailable}>
                        {recovering.has(app.id) && <Loader2 className="h-4 w-4 animate-spin" />}
                        {recovering.has(app.id) ? translateInterface("md90064dbdb11") : translateInterface("mf37b055f32a8")}
                      </Button>}
                      {operation.recoveryFailed && !statusUnavailable && !recovering.has(app.id) &&
                        <AppUninstall appId={app.id} appName={app.displayName} recovery onRemoved={() => void load()} />}
                    </div>
                  )}
                  {statusUnavailable && (
                    <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground" role="status">
                      <span>{translateInterface("m079b9eeddf57")}</span>
                      <Button variant="outline" size="sm" onClick={() => { void loadOperations(); }}>{translateInterface("m442c4b893915")}</Button>
                    </div>
                  )}
                  {operation?.rolledBack && operation.cleanupComplete && (
                    <p className="mt-2 text-xs text-muted-foreground">{translateInterface("m950e51efd783")}</p>
                  )}
                  {status && status.status !== "idle" && status.status !== "queued" && (
                    <div className="mt-2 space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        {/* What a finished update did is read whole; a running one's line changes every moment. */}
                        <span className={isUpdating ? "truncate" : "min-w-0 [overflow-wrap:anywhere]"}>{status.message}</span>
                        <span className="tabular-nums">{Math.max(0, Math.min(100, status.progress || 0))}%</span>
                      </div>
                      {isUpdating && (
                        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${Math.max(4, Math.min(100, status.progress || 0))}%` }} />
                        </div>
                      )}
                      {status.stillStarting && <p className="text-xs text-foreground [overflow-wrap:anywhere]">{status.stillStarting}</p>}
                      {status.status === "failed" && status.error && <p className="text-xs text-destructive">{status.error}</p>}
                      {status.status === "completed" && !operation?.pending && <p className="text-xs text-green-600">{status.version_after ? translateInterface("m3211e08d269c", {version: shownVersion(app, status.version_after)}) : translateInterface("m2ca13025d60c")}</p>}
                    </div>
                  )}
                </div>
              );
            })}
          {blockedApps.map((app) => (
            <div key={`blocked-${app.id}`} className="min-w-0 px-4 py-3">
              <button type="button" onClick={() => onOpen(app.id)} className="flex min-h-11 w-full min-w-0 items-center gap-3 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <AppIcon {...appIconProps(app)} size={36} />
                <p className="min-w-0 flex-1 truncate text-[15px] font-medium text-foreground">{app.displayName}</p>
              </button>
              <UpdateBlockedNote blocked={app.updateBlocked!} appId={app.id} className="mt-2" />
            </div>
          ))}
        </div>
        {updates.length > 0 && <p className="text-xs leading-relaxed text-muted-foreground">{translateInterface("mcad7ceef401a")}</p>}
      </AppSection>}

      {part === "components" && <section className="overflow-hidden rounded-xl border bg-card">
        <div className="px-[18px] py-3">
          <h3 className="text-base font-semibold">{translateInterface("m3fea190da427")}</h3>
          <p className="text-[13px] text-muted-foreground">{translateInterface("meccb6abcf328")}</p>
        </div>
        <div>
          {systemApps.map((app) => (
            <button key={app.id} onClick={() => onOpen(app.id)} className="flex w-full items-center gap-3 border-t px-[18px] py-3 text-left hover:bg-accent/40">
              <AppIcon {...appIconProps(app)} size={36} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="truncate text-[13px] font-medium">{app.displayName}</p>
                  {app.version && <span className="font-mono text-xs text-muted-foreground">v{shownVersion(app, app.version)}</span>}
                </div>
                <div className="mt-0.5 flex items-center gap-1"><StatusDot status={app.status} /><span className="text-xs text-muted-foreground">{app.status}</span></div>
                {appHealthLabel(app) && (
                  <div className="mt-1">
                    <Badge variant={appHealthVariant(app)}>{appHealthLabel(app)}</Badge>
                  </div>
                )}
              </div>
              <ChevronRight className="h-4 w-4 text-muted-foreground/50" />
            </button>
          ))}
        </div>
      </section>}
    </>
  );
}

/** The platform's own components (Incus, Spine, PostgreSQL, Caddy…), on the System page. */
export function SystemComponents() {
  const router = useRouter();
  return <AdminAppSections part="components" onOpen={(id) => router.push(`/settings/apps/${encodeURIComponent(id)}?from=system`)} />;
}

/** How long an app's own settings may take to show before the page offers help, and how long after a start of the app. */
const EMBED_WAIT_MS = 6000;
const EMBED_START_WAIT_MS = 20000;

/** `starts`: how often the app was started, stopped or restarted, here or by the box itself, since the page opened. */
function AppSettingsEmbed({ app, shown, starts }: { app: DrawerApp; shown: boolean; starts: number }) {
  const translateInterface = useInterfaceTranslations("interface");

  const t = useInterfaceTranslations("settingsApps");
  // A round is one wait for the panel. After a start it asks a few times: the app answers a moment later than its box.
  const [round, setRound] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [timedOut, setTimedOut] = useState(false);
  const newRound = () => { setTimedOut(false); setRound((value) => value + 1); setAttempt(0); };
  const frame = useRef<HTMLIFrameElement>(null);
  const [iframeHeight, setIframeHeight] = useState(220);
  const [ready, setReady] = useState(false);
  // Its tab is opened (again), or the app was restarted: one that never got ready is asked anew. One that is ready
  // stays, with what was typed in it.
  const [was, setWas] = useState({ shown, starts });
  if (shown !== was.shown || starts !== was.starts) {
    setWas({ shown, starts });
    if (!ready && (starts !== was.starts || shown)) newRound();
  }
  const settingsUrl = useMemo(() => {
    if (app.url) {
      try {
        return `${new URL(app.url).origin}/embed/settings`;
      } catch {}
    }
    if (app.subdomain && typeof window !== "undefined") {
      return `${window.location.protocol}//${app.subdomain}.${window.location.hostname}/embed/settings`;
    }
    return "";
  }, [app.subdomain, app.url]);

  // The first sign-in may need consent on a page that cannot open inside a frame.
  useEffect(() => {
    if (!settingsUrl || ready) return;
    const timer = window.setTimeout(() => setTimedOut(true), starts ? EMBED_START_WAIT_MS : EMBED_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [round, starts, ready, settingsUrl]);

  // Something came that is not the panel, such as "bad gateway" from an app that is still starting. Not asked again
  // once the help shows: the person may be signing in to the app in another tab.
  const [arrived, setArrived] = useState<string | null>(null);
  const asked = `${round}.${attempt}`;
  useEffect(() => {
    if (!starts || ready || timedOut || arrived !== asked) return;
    const timer = window.setTimeout(() => setAttempt((value) => value + 1), 2000 * 1.5 ** attempt);
    return () => window.clearTimeout(timer);
  }, [starts, ready, timedOut, arrived, asked, attempt]);

  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow) return;
      let expectedOrigin = "";
      try {
        expectedOrigin = settingsUrl ? new URL(settingsUrl).origin : "";
      } catch {
        expectedOrigin = "";
      }
      if (expectedOrigin && event.origin !== expectedOrigin) return;

      if (event.data?.type === "youeye:ready") {
        setReady(true);
        return;
      }

      if (event.data?.type === "youeye:resize" && typeof event.data.height === "number") {
        setReady(true);
        setIframeHeight(Math.max(220, event.data.height));
      }
    }
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [settingsUrl]);

  if (!settingsUrl) {
    return <div className="rounded-lg border p-8 text-center text-sm text-muted-foreground">{translateInterface("m2786efec8c30")}</div>;
  }

  return (
    <div className={ready ? "-mx-4 overflow-x-auto" : "overflow-hidden rounded-lg border"}>
      {!ready && (timedOut ? (
        <div className="space-y-3 p-4">
          <p role="status" className="text-sm [overflow-wrap:anywhere]">{t("tabs.embedHelp", { app: app.name })}</p>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline">
              <a href={new URL(settingsUrl).origin} target="_blank" rel="noopener noreferrer">
                <ExternalLink />{t("open")}
              </a>
            </Button>
            <Button onClick={newRound}>
              {translateInterface("md8b8392e2c54")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex h-56 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {translateInterface("mf8a9594de662")}</div>
      ))}
      {/* Native panels supply their own padding and surface. Match the transparent
          document's default color scheme so the browser leaves the canvas clear. */}
      <iframe
        key={asked}
        ref={frame}
        onLoad={() => setArrived(asked)}
        src={settingsUrl}
        className="block w-full min-w-[22rem] border-0"
        style={{ colorScheme: "normal", height: ready ? iframeHeight : 0 }}
        title={translateInterface("mb6eb9714407d", { value0: String(app.name) })}
        allow="clipboard-write"
      />
    </div>
  );
}

type AppAIStatus = {
  supported: boolean;
  enabled: boolean;
  currentActorId: string;
  connection: {
    ownerUserId: string;
    modelGroupId: string;
    groupName: string;
    keyPreview: string;
    state: "active" | "disabled" | "needs_attention";
  } | null;
  installation: {
    routingOwner: { externalSubject: string | null; displayName: string; state: string } | null;
    drift: { codes: string[]; healthy: boolean };
  } | null;
  groups: Array<{
    id: string;
    name: string;
    isDefault: boolean;
    enabledModelCount: number;
    unavailableRouteCount: number;
    status: "empty" | "degraded" | "available";
    jobs?: AIJob[] | null;
  }>;
  /** The jobs the app can use, the kinds this YouEye AI serves (null: an older one), and how each job stands. */
  appJobs?: AIJobKind[];
  modelKinds?: AIJobKind[] | null;
  jobs?: AppAIJob[] | null;
  /** The search model the app's data was made with, also while it is not connected. */
  keptEmbedding?: string | null;
};

/** `again` changes when the app was started, stopped or restarted, or the tab was opened: read again then. `restarts`
 *  changes with the first three only, made here (an app that falls over and comes back may have kept what it read). */
function AppAISettings({ appId, title, running, again = 0, restarts = 0 }: { appId: string; title: string; running: boolean; again?: number; restarts?: number }) {
  const translateInterface = useInterfaceTranslations("interface");
  const { t: jobText, name: jobName, model: modelText } = useAIJobText();
  const locale = useLocale();
  const t = useInterfaceTranslations("settingsApps");

  const [status, setStatus] = useState<AppAIStatus | null>(null);
  const [groupId, setGroupId] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // It could not be read, and what is shown is not known to be so any more.
  const [unread, setUnread] = useState(false);
  const [notice, setNotice] = useState("");
  // The jobs being turned on, and the other search model that is asked about.
  const [giving, setGiving] = useState<"new" | "embedding" | null>(null);
  const [asksReplace, setAsksReplace] = useState(false);
  // AI is off, but the app could not be restarted: said until the app was restarted, or something is changed here.
  const [restartNeeded, setRestartNeeded] = useState(false);
  const [lost, { error, unsure }] = useLostAnswer<AppAIStatus>();

  // A read with something shown already (`quiet`) changes nothing when it fails, except after a change made here.
  const reads = useReads();
  const last = useRef<AppAIStatus | null>(null);
  const load = useCallback(async (quiet = false) => {
    const read = reads.begin();
    if (!quiet) setLoading(true);
    try {
      const response = await fetch(`/api/market/app/${encodeURIComponent(appId)}/ai`, { cache: "no-store" });
      const next = await response.json() as AppAIStatus;
      if (!response.ok) throw new Error("unavailable");
      setLoading(false);
      if (!read.counts()) return;
      const before = last.current;
      last.current = next;
      if (quiet && before?.enabled !== next.enabled) setNotice("");
      setStatus(next);
      setUnread(false);
      lost.seen(next);
      // The group it is connected with, when that is another one than before; else the one chosen here.
      const theirs = next.groups.find((group) => group.id === next.connection?.modelGroupId)?.id;
      const moved = theirs && theirs !== before?.connection?.modelGroupId;
      setGroupId((current) => (moved ? theirs : current)
        || theirs
        || next.groups.find((group) => group.isDefault)?.id
        || next.groups[0]?.id
        || "");
    } catch {
      setLoading(false);
      if (read.failed() && !quiet) setUnread(true);
    }
  }, [appId, reads, lost]);

  useEffect(() => { void load(last.current !== null); }, [load, again]);
  useEffect(() => { setRestartNeeded(false); }, [restarts]);
  useWhileWaiting((unread || unsure) && !busy, () => void load(true), { ...UNREAD, again });

  async function mutate(action: "enable" | "disable" | "change_group" | "takeover", selectedGroupId?: string) {
    const key = action === "enable" || action === "disable" ? "switch" : action;
    setBusy(true);
    setNotice("");
    setRestartNeeded(false);
    lost.begin(key);
    let response: Response | null = null;
    try {
      const csrfToken = await fetchCSRFToken(translateInterface);
      response = await fetch(`/api/market/app/${encodeURIComponent(appId)}/ai`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ action, ...(selectedGroupId ? { groupId: selectedGroupId } : {}) }),
      });
      const body = await response.json();
      reads.changed();
      if (!response.ok) throw new Error(body.error || translateInterface("mbc24ad19d9d2"));
      if (action === "disable" && body.restartFailed === true) setRestartNeeded(true);
      else setNotice(
        action === "takeover"
          ? translateInterface("m30fcc9a29086")
          : action === "change_group"
            ? translateInterface("m43887f371623")
            : action === "enable"
              ? translateInterface("m4bc65fd40500")
              : translateInterface("md76852bf6bfb")
      );
      await load();
    } catch {
      // Another group was chosen and not taken: the picker shows the one it has.
      const has = last.current?.connection?.modelGroupId;
      if (action === "change_group" && has) setGroupId(has);
      lost.failed({ key, error: translateInterface("mbc24ad19d9d2"), answer: response, made: (next) => action === "enable" ? next.enabled
        : action === "disable" ? !next.enabled
        : action === "change_group" ? next.connection?.modelGroupId === selectedGroupId
        : next.installation?.routingOwner?.externalSubject === next.currentActorId });
      await load(true);
    } finally {
      setBusy(false);
    }
  }

  /** Gives the app jobs of its group: it takes their values and restarts once when it runs. */
  async function giveJobs(what: "new" | "embedding", jobs: AIJobKind[], embeddingModel: string | undefined, done: string) {
    setAsksReplace(false);
    setBusy(true);
    setGiving(what);
    setNotice("");
    lost.begin("jobs");
    let response: Response | null = null;
    try {
      const csrfToken = await fetchCSRFToken(translateInterface);
      response = await fetch(`/api/market/app/${encodeURIComponent(appId)}/ai`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ action: "use_jobs", jobs, ...(embeddingModel ? { embeddingModel } : {}) }),
      });
      await response.json();
      reads.changed();
      if (!response.ok) throw new Error("refused");
      setNotice(done);
      await load();
    } catch {
      lost.failed({ key: "jobs", error: translateInterface("mbc24ad19d9d2"), answer: response,
        made: (next) => jobs.every((kind) => next.jobs?.some((job) => job.kind === kind && job.state === "on"
          && (kind !== "embedding" || job.model?.model === embeddingModel))) });
      await load(true);
    } finally {
      setGiving(null);
      setBusy(false);
    }
  }

  if (loading) return <div className="flex justify-center py-10"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>;
  if (!status) return <Alert variant="destructive"><AlertDescription>{translateInterface("mbd74699a92af")}</AlertDescription></Alert>;
  const ownerIsCurrent = !status.connection
    || status.installation?.routingOwner?.externalSubject === status.currentActorId;
  const needsAttention = status.connection?.state === "needs_attention"
    || status.installation?.routingOwner?.state === "disabled"
    || status.installation?.drift.codes.includes("routing_owner_unavailable");
  const selectedGroup = status.groups.find((group) => group.id === groupId);
  const has = status.enabled ? status.jobs ?? null : null;
  // Only who connected it changes what it has, and only while the connection works.
  const mayGive = ownerIsCurrent && !needsAttention;
  const news = has?.filter((job) => job.state === "new") ?? [];
  const newNames = new Intl.ListFormat(locale, { type: "conjunction" }).format(news.map((job) => jobName(job.kind)));
  const replaced = has?.find((job) => job.state === "replaced");
  const other = replaced?.other;
  const showsGroup = ownerIsCurrent && status.connection && has?.some((job) => job.state === "lost" || job.state === "replaced");
  // The model its data was made with stays when it is turned on again.
  const embedding = status.keptEmbedding ?? undefined;

  return (
    <div className="min-w-0 space-y-3">
      {(error || unread) && <Alert variant="destructive"><AlertDescription>{error || translateInterface("mbd74699a92af")}</AlertDescription></Alert>}
      {notice && <Alert><AlertDescription>{notice}</AlertDescription></Alert>}
      {restartNeeded && <Alert variant="destructive"><AlertDescription>{t("aiOffRestartNeeded", { app: title })}</AlertDescription></Alert>}
      {needsAttention && (
        <Alert variant="destructive"><AlertDescription>{translateInterface("m283317ddeb03")}</AlertDescription></Alert>
      )}
      <div className={groupClass}>
        <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">{translateInterface("m18ff0c26ee4a")}</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
              {translateInterface("mad79cfea2624", {app: title})} {t("aiSwitchRestarts", { app: title })}
            </p>
          </div>
          <Switch
            className="shrink-0"
            checked={status.enabled}
            disabled={busy || (!ownerIsCurrent && !status.enabled) || (!status.connection && !groupId)}
            onCheckedChange={(enabled) => void mutate(enabled ? "enable" : "disable", enabled ? groupId : undefined)}
            aria-label={translateInterface("mfb666f84a9c2", {app: title})}
          />
        </div>

        <div className="grid min-w-0 gap-4 px-4 py-3.5 md:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <Label htmlFor={`ai-group-${appId}`}>{translateInterface("madb24ff365bd")}</Label>
            <Select
              value={groupId}
              disabled={busy || !ownerIsCurrent}
              onValueChange={(value) => {
                setGroupId(value);
                if (status.connection && ownerIsCurrent) void mutate("change_group", value);
              }}
            >
              <SelectTrigger id={`ai-group-${appId}`} className="w-full min-w-0"><SelectValue placeholder={translateInterface("m0c7e5871a4e6")} /></SelectTrigger>
              <SelectContent>
                {status.groups.map((group) => (
                  <SelectItem key={group.id} value={group.id} disabled={!installAIGroupUsable(group)}>
                    {group.status !== "empty" && group.enabledModelCount > 0 && !installAIGroupUsable(group)
                      ? jobText("groupNoChat", { group: group.name })
                      : translateInterface("m0b7c0ace70d0", {group: group.name, count: group.enabledModelCount})}{group.isDefault ? translateInterface("m2a7e0b7b2062") : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selectedGroup?.unavailableRouteCount ? <p className="text-xs text-destructive">{translateInterface("m26f9ccc0629f")}</p> : null}
          </div>
          <div className="min-w-0 text-sm">
            <p className="font-medium">{translateInterface("m639a40e82b9a")}</p>
            <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
              {status.connection
                ? `${status.connection.groupName} · ${status.connection.keyPreview}`
                : translateInterface("m4a1c5d30939d", { value0: String(title) })}
            </p>
          </div>
        </div>

        {has ? (
          <div className="min-w-0 space-y-3 px-4 py-3.5">
            <AIJobList title={jobText("has", { app: title })} rows={has.map((job) => ({
                kind: job.kind,
                works: job.state === "on",
                broken: job.state === "lost" || job.state === "replaced",
                text: job.state === "on" ? (job.model ? modelText(job.model) : jobText("chat"))
                  : job.state === "new" ? jobText("new", { model: modelText(job.model!) })
                  : job.state === "lost" ? jobText("lost")
                  : job.state === "replaced" ? jobText("replaced", { model: modelText(job.model!) })
                  : job.state === "unknown" ? jobText("older") : jobText("none"),
              }))} />
            {mayGive && news.length > 0 && (
              <div className="flex min-w-0 flex-col items-start gap-2 text-[13px] leading-relaxed sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <p className="min-w-0">{jobText("turnOnText", { jobs: newNames })}</p>
                <Button variant="outline" size="sm" className="shrink-0" disabled={busy}
                  onClick={() => void giveJobs("new", news.map((job) => job.kind), news.find((job) => job.kind === "embedding")?.model?.model,
                    jobText("done", { jobs: newNames }))}>
                  {giving === "new" ? <><Loader2 className="size-4 animate-spin" />{jobText("working")}</>
                    : jobText(running ? "turnOn" : "turnOnStopped")}</Button>
              </div>
            )}
            {ownerIsCurrent && replaced && (
              <div className="flex min-w-0 flex-col items-start gap-2 text-[13px] leading-relaxed sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <p className="min-w-0 [overflow-wrap:anywhere]">{other
                  ? jobText("replace", { app: title, model: modelText(replaced.model!), other: modelText(other) })
                  : jobText("replaceNone", { app: title, model: modelText(replaced.model!) })}</p>
                {mayGive && other && (
                  <Button variant="outline" size="sm" className="h-auto min-h-8 max-w-full shrink-0 whitespace-normal py-1 text-left [overflow-wrap:anywhere] sm:max-w-[45%]" disabled={busy} onClick={() => setAsksReplace(true)}>
                    {giving === "embedding" ? <><Loader2 className="size-4 animate-spin" />{jobText("working")}</>
                      : jobText("use", { other: other.name })}</Button>
                )}
              </div>
            )}
            {showsGroup && (
              <Link href={`/settings/ai/groups/${encodeURIComponent(status.connection!.modelGroupId)}`}
                className="inline-block text-[13px] font-medium text-primary underline-offset-4 hover:underline">{jobText("openGroup")}</Link>
            )}
            {ownerIsCurrent && <p className="text-[13px] leading-relaxed text-muted-foreground">{jobText("spends", { app: title })}</p>}
          </div>
        ) : ownerIsCurrent && selectedGroup && status.appJobs ? (
          <div className="min-w-0 px-4 py-3.5">
            <AIJobPreviewList app={title} jobs={aiJobsPreview(status.appJobs, selectedGroup, status.modelKinds, embedding)} />
          </div>
        ) : null}

        {!ownerIsCurrent && status.connection && (
          <div className="flex min-w-0 flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-medium">{translateInterface("m7f013bd610dc", {name: status.installation?.routingOwner?.displayName || translateInterface("mc13dc9685345")})}</p>
              <p className="mt-1 text-xs text-muted-foreground">{translateInterface("m615937f6702b")}</p>
            </div>
            <Button variant="outline" className="shrink-0" disabled={busy || !groupId} onClick={() => void mutate("takeover", groupId)}>
              {translateInterface("m3213cd836138")}</Button>
          </div>
        )}
      </div>
      {replaced && other && (
        <ConfirmDialog
          open={asksReplace}
          title={jobText("useTitle", { app: title, other: other.name })}
          description={jobText("useText", { app: title, model: replaced.model!.name, other: other.name })}
          confirmLabel={jobText("use", { other: other.name })}
          onConfirm={() => void giveJobs("embedding", ["embedding"], other.model, jobText("used", { app: title, other: other.name }))}
          onCancel={() => setAsksReplace(false)}
        />
      )}
    </div>
  );
}

/**
 * A tab's sections: mounted when the tab is first opened, then only hidden, so running work, its answer and typed
 * values are still there after a look at another tab.
 */
function TabSections({ shown, children }: { shown: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(shown);
  if (shown && !opened) setOpened(true);
  if (!opened) return null;
  return <div hidden={!shown} className="min-w-0 space-y-10 empty:hidden">{children}</div>;
}

function AppDetail({ appId, isAdmin, hasUserContext }: { appId: string; isAdmin: boolean; hasUserContext: boolean }) {
  const householdText = useInterfaceTranslations("householdFolders");
  const translateInterface = useInterfaceTranslations("interface");
  const t = useInterfaceTranslations("settingsApps");
  const locale = useLocale();

  function permissionDescription(permission: Permission) {
    if (permission.descriptor?.description) return permission.descriptor.description;
    return translateInterface("m40ff0a06c8a1");
  }

  const usageText = useInterfaceTranslations("usage");
  const agentAccess = useInterfaceTranslations("agentAccess");
  const searchParams = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const [hash, setHash] = useState("");
  const [suggestions, setSuggestions] = useState<ConnectionSuggestion[]>([]);
  const [waiting, setWaiting] = useState(0);
  const [drawerApps, setDrawerApps] = useState<DrawerApp[]>([]);
  const [unifiedApps, setUnifiedApps] = useState<UnifiedApp[]>([]);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  // Which of the two lists were read at least once: until then "you haven't given any" is not known.
  const [permissionsRead, setPermissionsRead] = useState({ identity: false, ui: false });
  // The last question about them failed: only then they are said to be unread.
  const [permissionsFailed, setPermissionsFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [powerPending, setPowerPending] = useState<"start" | "stop" | "restart" | null>(null);
  // (With what was asked for: an app that got there after all, such as when only the answer was lost, has no error.)
  // `fell`: after a restart that failed, the app was seen not running; when it runs again, the restart is done.
  // `lost`: it was asked for and its answer never came; a restart is done then once the app is seen running after it.
  const [powerFailure, setPowerFailure] = useState<{ text: string; asked: "start" | "stop" | "restart" | "reconcile"; fell?: boolean; lost?: boolean } | null>(null);
  // Starts, stops and restarts made here, and how often each tab was opened: its sections read again after each (`again`).
  const [powerChanges, setPowerChanges] = useState(0);
  const [looks, setLooks] = useState<Partial<Record<AppTab, number>>>({});
  // How often the app went into, or came out of, a state that ends by itself (`settling`, below).
  const [settles, setSettles] = useState(0);
  const again = (id: AppTab) => powerChanges + settles + (looks[id] ?? 0);
  // Switches of who signs people in, made on Access: Default sign-in reads again.
  const [signInChanges, setSignInChanges] = useState(0);
  // Saves of the default look: the personal form shows the new default.
  const [defaultLooks, setDefaultLooks] = useState(0);
  const [credentialPending, setCredentialPending] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [healthPolicyPending, setHealthPolicyPending] = useState(false);
  const [aiSupported, setAISupported] = useState(false);
  const [signIn, setSignIn] = useState<{ available: boolean; enabled: boolean } | null>(null);
  const [signInPending, setSignInPending] = useState<boolean | null>(null);
  // Diagnostics is folded until someone opens it (or an old Network / Link handling link does).
  const [diagnosticsOpen, setDiagnosticsOpen] = useState<boolean | null>(null);
  const drawerApp = drawerApps.find((app) => app.id === appId);
  const unifiedApp = unifiedApps.find((app) => app.id === appId);
  const title = drawerApp?.name || unifiedApp?.displayName || appId;
  // A shared folder a household space is said by the folder lines; a plain one keeps its own line.
  const householdSpaces = new Set([...(unifiedApp?.householdFolders?.folders ?? []).map((folder) => folder.space),
    ...(unifiedApp?.householdFolders?.whole ?? []).map((space) => space.space)]);
  const plainSharedFolders = (unifiedApp?.sharedFolders ?? []).filter((group) => !householdSpaces.has(group));

  // The page's own facts are read when it opens, when a tab is opened, after a change made here, and while the app is in
  // a state that passes by itself. Each on its own: none waits for another's answer.
  const pageReads = useReads();
  const permissionReads = useReads();
  const signInReads = useReads();
  const aiReads = useReads();
  // Questions about AI on their way.
  const aiAsked = useRef(0);
  const [lostSignIn, { error: signInError, unsure: signInUnsure }] = useLostAnswer<boolean>();
  const [lostRecovery, { error: healthPolicyError, unsure: recoveryUnsure }] = useLostAnswer<UnifiedApp>();
  const [lostRevoke, { error: revokeError, unsure: revokeUnsure }] = useLostAnswer<{ identity: Permission[] | null; ui: Permission[] | null }>();
  // A start, stop or restart, or the app's removal, is under way here: the lists have instants then that mean nothing.
  // (A removal that ended well stays so.)
  const acting = useRef({ power: false, removal: false });
  const [removing, setRemoving] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [listsRead, setListsRead] = useState({ apps: false, drawer: !hasUserContext });
  // The last answers didn't come: what is shown may be from before a change.
  const [listsMissed, setListsMissed] = useState(false);
  const [permissionsMissed, setPermissionsMissed] = useState(false);
  const [signInMissed, setSignInMissed] = useState(false);
  const [aiMissed, setAIMissed] = useState(false);
  // An app shown here that the box's list leaves out: once may be an instant, several answers in a row mean it is gone.
  const absences = useRef({ answers: 0, since: 0 });
  const [absent, setAbsent] = useState(false);

  const loadApps = useCallback(async () => {
    if (acting.current.power || acting.current.removal) return;
    const read = pageReads.begin();
    const [drawer, unified] = await Promise.all([
      getJSON(hasUserContext, uiSettingsApi("apps/drawer")),
      getJSON(true, "/api/apps/unified"),
    ]);
    if (read.failed()) setListsMissed(!(unified?.ok && unified.body && (drawer?.ok || !hasUserContext)));
    if (!(drawer?.ok || unified?.ok) || !read.counts()) return;
    const listed: UnifiedApp[] | null = unified?.ok && unified.body ? unified.body.apps || [] : null;
    const listedApp = listed?.find((app) => app.id === appId);
    let gone = false;
    if (listed) {
      const { answers, since } = absences.current;
      absences.current = listedApp ? { answers: 0, since: 0 } : { answers: answers + 1, since: answers ? since : Date.now() };
      gone = absences.current.answers >= ABSENCES.answers && Date.now() - absences.current.since >= ABSENCES.ms;
      setAbsent(!listedApp && !gone);
      setListsRead((before) => ({ ...before, apps: true }));
      if (listedApp) lostRecovery.seen(listedApp);
      setUnifiedApps((shown) => listedApp || gone ? listed : [...listed, ...shown.filter((app) => app.id === appId)]);
    }
    if (drawer?.ok && drawer.body) {
      setListsRead((before) => ({ ...before, drawer: true }));
      const next: DrawerApp[] = drawer.body.apps || [];
      // (The drawer leaves out an app that is turned off; one that is stopped for a moment keeps its place here.)
      const left = isTurnedOff(listedApp) || gone;
      setDrawerApps((shown) => left || next.some((app) => app.id === appId) ? next : [...next, ...shown.filter((app) => app.id === appId)]);
    }
  }, [appId, hasUserContext, pageReads, lostRecovery]);

  // (A read that fails, such as while the app restarts, takes nothing away.)
  // `consent`: whether there is a YouEye ID sign-in to the app, or null when YouEye ID did not say.
  const loadPermissions = useCallback(async () => {
    if (!hasUserContext) return { consent: false };
    const read = permissionReads.begin();
    const [ui, identity] = await Promise.all([
      getJSON(true, uiSettingsApi(`permissions/app/${encodeURIComponent(appId)}`)),
      getJSON(true, identityConsentApi(appId)),
    ]);
    if (read.failed()) {
      setPermissionsMissed(notYet(ui) || notYet(identity));
      setPermissionsFailed(!(ui?.ok && ui.body && identity?.ok && identity.body));
    }
    const identityRead: Permission[] | null = identity?.ok && identity.body ? identity.body.permissions || [] : null;
    if ((ui?.ok || identity?.ok) && read.counts()) {
      const uiRead: Permission[] | null = ui?.ok && ui.body ? ui.body.permissions || [] : null;
      setPermissions((shown) => [
        ...(identityRead ?? shown.filter((item) => item.permission === IDENTITY_CONSENT)),
        ...(uiRead ?? shown.filter((item) => item.permission !== IDENTITY_CONSENT)),
      ]);
      lostRevoke.seen({ identity: identityRead, ui: uiRead });
      setPermissionsRead((before) => ({ identity: before.identity || !!identityRead, ui: before.ui || !!uiRead }));
    }
    return { consent: identityRead && identityRead.length > 0 };
  }, [appId, hasUserContext, permissionReads, lostRevoke]);

  const loadSignIn = useCallback(async () => {
    if (!isAdmin) return;
    const read = signInReads.begin();
    const sso = await getJSON(true, `/api/market/app/${encodeURIComponent(appId)}/sign-in`, { cache: "no-store" });
    if (read.failed()) setSignInMissed(notYet(sso));
    if (sso?.ok && sso.body && read.counts()) {
      setSignIn(sso.body.available ? { available: true, enabled: Boolean(sso.body.enabled) } : null);
      lostSignIn.seen(Boolean(sso.body.enabled));
    }
  }, [appId, isAdmin, signInReads, lostSignIn]);

  const loadAI = useCallback(async () => {
    if (!isAdmin) return;
    const read = aiReads.begin();
    aiAsked.current += 1;
    const ai = await getJSON(true, `/api/market/app/${encodeURIComponent(appId)}/ai`, { cache: "no-store" });
    aiAsked.current -= 1;
    // (Also said with a 503, while YouEye AI is away: then its section says that it could not be read.)
    const said = typeof ai?.body?.supported === "boolean";
    if (read.failed()) setAIMissed(!said && notYet(ai));
    if (said && read.counts()) setAISupported(ai.body.supported);
  }, [appId, isAdmin, aiReads]);

  const loadFacts = useCallback(() => {
    void loadPermissions();
    void loadSignIn();
    void loadAI();
  }, [loadPermissions, loadSignIn, loadAI]);

  // (The page doesn't wait for its facts: the one about AI waits for the app's update to end.)
  const load = useCallback(async () => {
    loadFacts();
    await loadApps();
    setLoading(false);
  }, [loadApps, loadFacts]);

  const opened = Object.values(looks).reduce((sum, count) => sum + count, 0);
  useEffect(() => { void load(); }, [load, opened]);

  const off = unifiedApp ? isAppOff(unifiedApp) : drawerApp?.status === "stopped";
  const hasAppSettings = hasUserContext && hasAppSettingsPanel(off, drawerApp, unifiedApp?.hasSettingsPanel);
  const healthState = unifiedApp?.appHealthState;
  // It should run and is stopped: its restart or update is under way somewhere, or it fell over.
  const stoppedForNow = off && !!unifiedApp && !isTurnedOff(unifiedApp);
  const updating = healthState === "maintenance";
  // States that end by themselves: asked about until they do, and what depends on the app running is read again then.
  const settling = !removed && (healthState === "starting" || updating || stoppedForNow
    || (!off && (healthState === "unhealthy" || healthState === "crash-looping" || unifiedApp?.status === "partial")));
  const [wasSettling, setWasSettling] = useState(false);
  if (settling !== wasSettling) {
    setWasSettling(settling);
    setSettles((count) => count + 1);
  }
  // What could not be read while the app was busy is read once it isn't.
  useEffect(() => {
    if (settles && !settling) loadFacts();
  }, [settles, settling, loadFacts]);
  // An installation or a removal, here or elsewhere, that is not finished yet.
  const unfinished = !removed && (unifiedApp?.serviceCredentialState === "pending" || unifiedApp?.removalUnfinished === true);
  // Also the list of apps itself, when it could not be read or left out an app that the person's own list has.
  const listMissing = !loading && (absent || listsMissed || !listsRead.apps || !listsRead.drawer || (isAdmin && !unifiedApp && !!drawerApp && !drawerApp.platform));
  useWhileWaiting((settling || unfinished || listMissing || (recoveryUnsure && !healthPolicyPending)) && powerPending === null && !removing, loadApps,
    { every: updating ? 10_000 : 5000, times: updating ? 180 : 36, again: powerChanges + opened });
  const asksAgain = !removed && !removing && powerPending === null;
  useWhileWaiting((permissionsMissed || revokeUnsure) && asksAgain, loadPermissions, { ...UNREAD, again: powerChanges + opened });
  useWhileWaiting((signInMissed || (signInUnsure && signInPending === null)) && asksAgain, loadSignIn, { ...UNREAD, again: powerChanges + opened });
  // (Each question waits up to half a minute for the app's update: no second one meanwhile.)
  useWhileWaiting(aiMissed && asksAgain, () => { if (!aiAsked.current) void loadAI(); }, { ...UNREAD, again: powerChanges + opened });
  if (powerFailure?.asked === "restart" && !powerFailure.fell && powerPending === null && unifiedApp && (off || settling)) {
    setPowerFailure({ ...powerFailure, fell: true });
  }
  const runs = unifiedApp?.status === "running" && !off && !settling;
  // (The list calls an app that was turned off "stopped", whatever its containers do.)
  const stopped = isTurnedOff(unifiedApp) && !unifiedApp?.containers?.some((container) => container.status === "running");
  const gotThere = { start: runs, stop: stopped, restart: (!!powerFailure?.fell || (!!powerFailure?.lost && !listsMissed && !absent)) && runs, reconcile: !!unifiedApp && unifiedApp.serviceCredentialState !== "pending" };
  if (powerFailure && powerPending === null && !credentialPending && gotThere[powerFailure.asked]) setPowerFailure(null);
  const powerError = powerFailure?.text;
  // Its own settings, once shown, outlive a moment in which it is stopped.
  const [ranHere, setRanHere] = useState(false);
  if (unifiedApp && (off ? ranHere && !stoppedForNow : !ranHere)) setRanHere(!off);
  const isUserApp = unifiedApp?.category === "user";
  const tabbed = isAdmin && isUserApp;
  const { tab: linked, section: target } = appTabFromLink(requestedTab, hash, { hasOwnSettings: hasAppSettings });
  // An address without a tab means the first one, as it was when the page opened: a tab for the app's own settings that
  // comes later doesn't take the reader away.
  const unnamed = !requestedTab && !target;
  const [landed, setLanded] = useState<AppTab | null>(null);
  if (!loading && unnamed && !landed) setLanded(linked);
  const tab = unnamed && landed && appTabs(hasAppSettings).includes(landed) ? landed : linked;

  const [lastTab, setLastTab] = useState<AppTab | null>(null);
  if (!loading && tab !== lastTab) {
    setLastTab(tab);
    if (lastTab) setLooks((counts) => ({ ...counts, [tab]: (counts[tab] ?? 0) + 1 }));
  }

  // Next supplies the query string. Fragment changes can also happen on the same page.
  useEffect(() => {
    const sync = () => setHash(window.location.hash);
    sync();
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, [requestedTab]);

  function selectTab(id: AppTab) {
    const url = new URL(window.location.href);
    url.hash = "";
    if (id === appTabs(hasAppSettings)[0] && (!landed || landed === id)) url.searchParams.delete("tab");
    else url.searchParams.set("tab", id);
    window.history.replaceState(null, "", url.pathname + url.search);
    setHash("");
    const button = document.getElementById(`app-tab-${id}`);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  /** A section named by the page itself (Uninstall, after a removal that did not finish): its tab, then its heading. */
  function openSection(id: keyof typeof SECTION_TAB) {
    const url = new URL(window.location.href);
    url.searchParams.delete("tab");
    url.hash = id;
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    setHash(url.hash);
    // Already the address: nothing changes, and the reader still wants to go there.
    document.getElementById(id)?.scrollIntoView({ block: "start" });
    document.getElementById(`${id}-heading`)?.focus({ preventScroll: true });
  }

  // What is left to say of a removed app: brought into view, whichever tab was open.
  useEffect(() => {
    if (!removed) return;
    document.getElementById("uninstall")?.scrollIntoView({ block: "nearest" });
    document.getElementById("uninstall-heading")?.focus({ preventScroll: true });
  }, [removed]);

  // The count is visible before Connections mounts. Keep following the store even when
  // an approval finishes after the reader has switched to another tab.
  useEffect(() => {
    if (!tabbed) return;
    const unsubscribe = connectionSuggestions.subscribe((all) => {
      setSuggestions(all);
      setWaiting(approvableCount(appId, all));
    });
    void connectionSuggestions.refresh();
    return unsubscribe;
  }, [appId, tabbed]);

  useEffect(() => {
    if (loading) return;
    if (tabbed) document.getElementById(`app-tab-${tab}`)?.scrollIntoView({ inline: "nearest", block: "nearest" });
    if (!target) return;

    // Ports, credentials and other optional sections can appear after the panel mounts.
    // Focus once, then keep the anchor in place as earlier sections load, until the reader moves.
    let focused = false;
    const go = () => {
      const section = document.getElementById(target);
      if (!section) return;
      section.scrollIntoView({ block: "start" });
      if (!focused) {
        if (target === "diagnostics") setDiagnosticsOpen(true);
        document.getElementById(`${target}-heading`)?.focus({ preventScroll: true });
        focused = true;
      }
    };
    const panel = document.getElementById("app-tabpanel");
    const observer = new ResizeObserver(go);
    if (panel) observer.observe(panel);
    const frame = window.requestAnimationFrame(go);
    const stop = () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("pointerdown", stop);
      window.removeEventListener("keydown", stop);
    };
    const timer = window.setTimeout(stop, 10000);
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("pointerdown", stop);
    window.addEventListener("keydown", stop);
    return stop;
  }, [loading, tabbed, tab, target]);

  /** A revoke that failed: its answer may only have been lost, so the box is asked. */
  function revokeFailed(answer: { ok: boolean; status: number } | null, permission: string | null, unread = false) {
    const identity = permission === IDENTITY_CONSENT;
    lostRevoke.failed({ key: permission ?? "all", error: agentAccess("revokeFailed"), answer, unread, made: (now) => {
      const has = identity ? now.identity : now.ui;
      return has ? !has.some((item) => permission === null || item.permission === permission) : undefined;
    } });
    void loadPermissions();
  }

  async function revokeIdentityConsent() {
    const csrfToken = await fetchCSRFToken(translateInterface).catch(() => null);
    // (Never asked for: nothing to look for.)
    if (csrfToken === null) return { ok: false, status: 0 };
    return fetch(identityConsentApi(appId), { method: "DELETE", headers: { "X-CSRF-Token": csrfToken } }).catch(() => null);
  }

  async function revokeAppPermission(permission: string) {
    lostRevoke.begin(permission);
    const isIdentityConsent = permission === IDENTITY_CONSENT;
    const res = isIdentityConsent
      ? await revokeIdentityConsent()
      : await fetch(uiSettingsApi(`permissions/app/${encodeURIComponent(appId)}`), {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ permission }),
        }).catch(() => null);
    if (res?.ok) {
      permissionReads.changed();
      setPermissions((items) => items.filter((item) => item.permission !== permission));
      // (Also takes away what an earlier one said.)
      void loadPermissions();
    } else revokeFailed(res, permission);
  }

  async function revokeAllPermissions() {
    // Both, whatever the list says: one may have been given since it was read. That none could be revoked is only said
    // when there is one, or may be: also when YouEye ID does not answer the read after it either.
    const consent = !permissionsRead.identity || permissions.some((item) => item.permission === IDENTITY_CONSENT);
    lostRevoke.begin("all");
    lostRevoke.begin(IDENTITY_CONSENT);
    const [uiRes, identityRes] = await Promise.all([
      fetch(uiSettingsApi(`permissions/app/${encodeURIComponent(appId)}`), { method: "DELETE" }).catch(() => null),
      revokeIdentityConsent(),
    ]);
    permissionReads.changed();
    setPermissions((items) => items.filter((item) => !(item.permission === IDENTITY_CONSENT ? identityRes?.ok : uiRes?.ok)));
    if (!uiRes?.ok) revokeFailed(uiRes, null);
    // (Read again either way: it also takes away what an earlier revoke said.)
    if (!identityRes?.ok && consent) revokeFailed(identityRes, IDENTITY_CONSENT);
    else void loadPermissions().then((read) => {
      if (!identityRes?.ok && read.consent !== false) revokeFailed(identityRes, IDENTITY_CONSENT, read.consent === null);
    });
  }

  async function controlPower(action: "start" | "stop" | "restart") {
    setPowerPending(action);
    setPowerFailure(null);
    changeAskedFor();
    // (A list asked for before may still see it as it was, or halfway.)
    acting.current.power = true;
    pageReads.changed();
    let lost = false;
    try {
      const csrfToken = await fetchCSRFToken(translateInterface);
      const res = await fetch(`/api/apps/${encodeURIComponent(appId)}/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ action }),
      }).catch(() => null);
      lost = !res || res.status === 502 || res.status === 504;
      if (!res) throw new Error(translateInterface("m8624ee8df453"));
      const body = await res.json().catch(() => ({}));
      // (207, `success: false`: a part of it did not start or stop.)
      if (!res.ok || body.success === false) {
        throw new Error(body.code === "folder-place" && body.refusedPlace
          ? householdText("placeRefused", refusedPlaceValues(title, body.refusedPlace, locale))
          : body.error || translateInterface("m8624ee8df453"));
      }
    } catch (error) {
      // (A TypeError is the browser's own word for "nothing came".)
      const text = error instanceof Error && !(error instanceof TypeError) ? error.message : translateInterface("m8624ee8df453");
      setPowerFailure({ text, asked: action, lost });
      // What is shown is from before it, until the lists are read again.
      if (lost) setListsMissed(true);
    } finally {
      // Also after a failure: it may have stopped halfway, or only its answer was lost.
      acting.current.power = false;
      setPowerChanges((count) => count + 1);
      loadFacts();
      await loadApps();
      setPowerPending(null);
      setConfirmStop(false);
    }
  }

  async function setAutomaticRecovery(enabled: boolean) {
    setHealthPolicyPending(true);
    lostRecovery.begin();
    let response: Response | null = null;
    try {
      const csrfToken = await fetchCSRFToken(translateInterface);
      response = await fetch(`/api/apps/${encodeURIComponent(appId)}/health-policy`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ autoRestart: enabled }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || translateInterface("m53862be8135a"));
      await load();
    } catch (error) {
      lostRecovery.failed({ error: error instanceof Error ? error.message : translateInterface("m53862be8135a"), answer: response,
        made: (now) => (now.autoRestart !== false) === enabled });
      await loadApps();
    } finally {
      setHealthPolicyPending(false);
    }
  }

  async function setYouEyeSignIn(enabled: boolean) {
    setSignInPending(enabled);
    lostSignIn.begin();
    let response: Response | null = null;
    try {
      const csrfToken = await fetchCSRFToken(translateInterface);
      response = await fetch(`/api/market/app/${encodeURIComponent(appId)}/sign-in`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ enabled }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || translateInterface("mcb476eaab560"));
      signInReads.changed();
      setSignIn({ available: true, enabled: Boolean(body.enabled) });
      setSignInChanges((count) => count + 1);
    } catch (error) {
      lostSignIn.failed({ error: error instanceof Error ? error.message : translateInterface("mcb476eaab560"), answer: response,
        made: (now) => now === enabled, turned: () => setSignInChanges((count) => count + 1) });
      await loadSignIn();
    } finally {
      setSignInPending(null);
    }
  }

  async function reconcileCredentials() {
    setCredentialPending(true);
    setPowerFailure(null);
    try {
      const csrf = await fetchCSRFToken(translateInterface);
      const response = await fetch(`/api/market/credentials/${encodeURIComponent(appId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({ action: "reconcile" }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || translateInterface("m27e2a14350b2"));
      await load();
    } catch (error) {
      setPowerFailure({ text: error instanceof Error ? error.message : translateInterface("m27e2a14350b2"), asked: "reconcile" });
      void load();
    } finally { setCredentialPending(false); }
  }

  const controllable = isAdmin && isUserApp && (unifiedApp?.containers?.length ?? 0) > 0;
  const credentialState = unifiedApp?.serviceCredentialState;
  // A removal that stopped after the revocation: Reconcile can't bring the credential back; Remove finishes it.
  const removalUnfinished = unifiedApp?.removalUnfinished === true;
  // What stopping does to the app's database, if it has one. The dialog itself already says that the data is kept.
  const databaseNote = unifiedApp?.databaseMode === "shared"
    ? translateInterface("m2b43e68d0127")
    : unifiedApp?.databaseMode === "own"
      ? translateInterface("m0a30a7ab7ad1")
      : null;

  // The one place the app's state is said, and only when it is not simply running.
  const status: { text: string; serious: boolean } | null =
    removed ? null
    : isAdmin && !unifiedApp && !listsRead.apps ? { text: t("unread"), serious: false }
    : unifiedApp?.restoreUnfinished ? { text: t("status.restoreCut", { app: title }), serious: true }
    : removalUnfinished ? { text: translateInterface("m176648d8341c"), serious: true }
    : credentialState === "revoked" ? { text: translateInterface("m2a6af261ee1c"), serious: true }
    : credentialState === "pending" ? { text: translateInterface("m3727b0acb45f"), serious: false }
    : powerPending === "stop" ? { text: translateInterface("md54dbde107ff", { app: title }), serious: false }
    : powerPending === "start" ? { text: translateInterface("mc5e3c57a0200", { app: title }), serious: false }
    : powerPending === "restart" ? { text: translateInterface("m50b3619959e5", { app: title }), serious: false }
    : stoppedForNow && updating ? { text: t("status.maintenance", { app: title }), serious: false }
    : off && unifiedApp?.refusedPlace ? { text: householdText("placeOff", refusedPlaceValues(title, unifiedApp.refusedPlace, locale)), serious: true }
    : off ? { text: controllable ? translateInterface("mf649fdfe21ba", { value0: String(title) }) : t("status.off", { app: title }), serious: true }
    : healthState === "crash-looping" ? { text: t("status.crashLooping", { app: title }), serious: true }
    : healthState === "unhealthy" ? { text: t("status.unhealthy", { app: title }), serious: true }
    : healthState === "starting" ? { text: translateInterface("mc5e3c57a0200", { app: title }), serious: false }
    : healthState === "maintenance" ? { text: t("status.maintenance", { app: title }), serious: false }
    : unifiedApp?.status === "partial" ? { text: t("status.partial", { app: title }), serious: false }
    : null;
  // (Of an app that is off, the check's last words are about when it ran, or only that it is off.)
  const healthDetail = !off && unifiedApp?.healthDetail && healthState && healthState !== "running" ? unifiedApp.healthDetail : null;

  if (loading) return <div className="flex justify-center py-12"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;

  if (!drawerApp && !unifiedApp) {
    return (
      <div className="space-y-3">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]">{appId}</h1>
        {/* (Not read is not "not installed".) */}
        <p role="status" className="text-sm text-muted-foreground">{t(listsRead.apps && listsRead.drawer ? "notFound" : "unread")}</p>
        <Button variant="outline" asChild><Link href="/settings/apps">{t("backToApps")}</Link></Button>
      </div>
    );
  }

  const canStart = controllable && off && !(stoppedForNow && updating) && credentialState !== "pending" && credentialState !== "revoked";
  const openUrl = appOpenUrl(drawerApp, off, unifiedApp?.noWebAddress);
  const canReconcile = isAdmin && credentialState === "pending" && !removalUnfinished;
  const hasActions = !removed && (openUrl || canStart || (controllable && !off) || canReconcile);
  const showPermissions = hasUserContext && (!!drawerApp || isUserApp || permissions.length > 0);
  const showLook = hasUserContext && (!!drawerApp || isUserApp);
  const showDiagnostics = isAdmin && !!unifiedApp;
  // A platform component's page is mostly its diagnostics: open them there.
  const diagnosticsShown = diagnosticsOpen ?? !isUserApp;

  const nameOf = (id: string) => unifiedApps.find((app) => app.id === id)?.displayName || undefined;
  const suggestion = pendingSuggestionsFor(appId, suggestions).find((item) => item.targetInstalled !== false);
  const nav = {
    title, t, hasOwnSettings: hasAppSettings, select: selectTab, waiting,
    updateAvailable: !!unifiedApp?.updateAvailable,
  };

  return (
    <div className={tabbed ? "min-w-0 space-y-6" : "min-w-0 space-y-10"}>
      <ConfirmDialog
        open={confirmStop}
        title={translateInterface("m49c04461d6d0", { value0: String(title) })}
        description={translateInterface("mcb981c5cd2d3", { value0: String(title) })}
        confirmLabel={powerPending === "stop" ? translateInterface("ma3334f511a54") : translateInterface("ma71f685036e7")}
        confirmDisabled={powerPending !== null || removing}
        onCancel={() => setConfirmStop(false)}
        onConfirm={() => controlPower("stop")}
      >
        {databaseNote && <p className="text-[13px] leading-relaxed text-muted-foreground">{databaseNote}</p>}
      </ConfirmDialog>

      <header id="overview" className="min-w-0 scroll-mt-24 space-y-4">
        <div className="flex min-w-0 items-start gap-4">
          <AppIcon {...(drawerApp || unifiedApp ? appIconProps((drawerApp || unifiedApp)!) : { id: appId })} size={56} />
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]">{title}</h1>
            {unifiedApp?.description && <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{unifiedApp.description}</p>}
            {unifiedApp?.version && <p className="mt-1 text-[13px] text-muted-foreground tabular-nums">{t("version", { version: shownVersion(unifiedApp, unifiedApp.version) })}</p>}
            {unifiedApp?.householdFolders && <HouseholdFolderLines app={title} view={unifiedApp.householdFolders} tense="installed"
              internet={unifiedApp.reachesInternet === true} className="mt-1 space-y-0.5 text-[13px] text-muted-foreground" />}
            {!!plainSharedFolders.length && <p className="mt-1 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
              {t("usesSharedFolders", { count: plainSharedFolders.length,
                folders: new Intl.ListFormat(locale, { type: "conjunction" }).format(plainSharedFolders) })}
            </p>}
          </div>
        </div>

        {(status || powerError) && (
          <div className="space-y-1" aria-live="polite">
            {status && (
              <p role="status" className="flex min-w-0 items-start gap-2 text-sm text-foreground">
                <span className={`mt-[.45rem] h-2 w-2 shrink-0 rounded-full ${status.serious ? "bg-destructive" : "bg-amber-500"}`} aria-hidden />
                <span className="min-w-0">
                  {status.text}{healthDetail ? ` ${healthDetail}` : ""}
                  {removalUnfinished && !unifiedApp?.restoreUnfinished && tabbed && <>
                    {" "}
                    <button type="button" className="font-medium text-primary underline underline-offset-4" onClick={() => openSection("uninstall")}>{t("tabs.goUninstall")}</button>
                  </>}
                </span>
              </p>
            )}
            {powerError && <p role="alert" className="text-sm text-destructive">{powerError}</p>}
          </div>
        )}

        {hasActions && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {openUrl && (
              <Button asChild>
                <a href={openUrl}>
                  <ExternalLink />
                  {t("open")}</a>
              </Button>
            )}
            {canStart && (
              <Button onClick={() => controlPower("start")} disabled={powerPending !== null || removing}>
                {powerPending === "start" ? <Loader2 className="animate-spin" /> : <Power />}
                {translateInterface("m2e4f3ea97036")}</Button>
            )}
            {canReconcile && (
              <Button variant="outline" onClick={() => void reconcileCredentials()} disabled={credentialPending || removing}>
                {credentialPending && <Loader2 className="animate-spin" />}
                {credentialPending ? translateInterface("m393dc4a3ec89") : translateInterface("m3b6c613892eb")}
              </Button>
            )}
            {controllable && !off && (
              <>
                <Button variant="ghost" onClick={() => controlPower("restart")} disabled={powerPending !== null || removing}>
                  {powerPending === "restart" ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                  {translateInterface("m6b983a81e5e8")}</Button>
                <Button variant="ghost" onClick={() => setConfirmStop(true)} disabled={powerPending !== null || removing}>
                  {powerPending === "stop" ? <Loader2 className="animate-spin" /> : <PowerOff />}
                  {t("turnOff")}</Button>
              </>
            )}
          </div>
        )}
      </header>

      <div className="min-w-0">
        {tabbed && !removed && <AppTabBar nav={nav} active={tab} />}
        <div
          id="app-tabpanel"
          role={tabbed && !removed ? "tabpanel" : undefined}
          aria-labelledby={tabbed && !removed ? `app-tab-${tab}` : undefined}
          tabIndex={tabbed && !removed ? 0 : undefined}
          className="flex min-w-0 flex-col gap-10"
        >
          {!removed && <TabSections shown={!tabbed || tab === "app-settings"}>
            {hasAppSettings && (
              <AppSection id="settings" title={t("appSettings")}>
                {off && !(stoppedForNow && ranHere) ? (
                  <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{stoppedForNow && updating ? t("status.maintenance", { app: title }) : t("tabs.embedOff", { app: title })}</p>
                ) : drawerApp && (
                  <AppSettingsEmbed key={drawerApp.url || drawerApp.subdomain} app={drawerApp} shown={!tabbed || tab === "app-settings"} starts={powerChanges + settles} />
                )}
              </AppSection>
            )}
          </TabSections>}

          {tabbed && !removed && tab === "overview" && (
            <AppOverview
              nav={nav}
              usage={{ href: usageHref(appId), title: usageText("title"), hint: usageText("overviewHint") }}
              connection={suggestion && suggestionNames(suggestion, nameOf)}
              version={unifiedApp?.version && shownVersion(unifiedApp, unifiedApp.version)}
              updateInfo={unifiedApp?.updateInfo}
              updateBlocked={!!unifiedApp?.updateBlocked}
            />
          )}

          {!removed && <TabSections shown={!tabbed || tab === "access"}>
            {isAdmin && isUserApp && !unifiedApp?.noWebAddress && (
              <AppSection id="access" title={t("access.title")}>
                {signIn?.available && (
                  <div className={groupClass}>
                    <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground">{translateInterface("mfb7ed10de1ed")}</p>
                        <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                          {signInPending !== null
                            ? <span className="inline-flex items-center gap-1.5"><Loader2 className="h-3.5 w-3.5 animate-spin" />{signInPending ? translateInterface("m8f71b12330db", { app: title }) : translateInterface("m709433447a43", { app: title })}</span>
                            : signIn.enabled ? translateInterface("m3bf590b2bb82", { app: title }) : translateInterface("m2f5875924e6c", { app: title })}
                        </p>
                        {signInError ? <p role="alert" className="mt-1 text-[13px] text-destructive">{signInError}</p> : null}
                      </div>
                      <Switch
                        className="shrink-0"
                        checked={signInPending ?? signIn.enabled}
                        disabled={signInPending !== null}
                        onCheckedChange={(enabled) => void setYouEyeSignIn(enabled)}
                        aria-label={translateInterface("m70843fac04a3", { app: title })}
                      />
                    </div>
                  </div>
                )}
                <AppAccessSettings appId={appId} appName={title} again={again("access") + signInChanges}
                  onSignInChanged={() => { setSignInChanges((count) => count + 1); void loadSignIn(); }} />
              </AppSection>
            )}

            {/* An away-from-home app (no web page): signing it in and what it offers come first. */}
            {isAdmin && isUserApp && unifiedApp?.noWebAddress && <AppRemoteAccess appId={appId} appName={title} again={again("access")} />}

            {isAdmin && isUserApp && <AppDefaultCredentials appId={appId} appName={title} again={again("access") + signInChanges} />}

            {showPermissions && (
              <AppSection id="permissions" title={t("permissions.title")}>
                {!(permissionsRead.identity && permissionsRead.ui) && (permissionsFailed ? (
                  <p role="status" className="text-sm text-muted-foreground">{t("permissions.unread", { app: title })}</p>
                ) : <div className="flex justify-center py-10"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>)}
                {revokeError && <p role="alert" className="text-sm text-destructive">{revokeError}</p>}
                {permissions.length === 0 ? permissionsRead.identity && permissionsRead.ui && !revokeError && (
                  <p className="text-sm text-muted-foreground">{t("permissions.none", { app: title })}</p>
                ) : (
                  <>
                    <ul className="settings-group">
                      {permissions.map((permission) => {
                        const facts = [
                          permission.descriptor?.category,
                          permission.descriptor?.risk ? `${permission.descriptor.risk} ${translateInterface("m2c6ef0f0d0e4")}` : null,
                          permission.grantType,
                        ].filter(Boolean).join(" · ");
                        return (
                          <li key={permission.id || permission.permission} className="flex min-w-0 flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between">
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{permissionTitle(permission)}</p>
                              <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{permissionDescription(permission)}</p>
                              <p className="mt-1 text-[11px] text-muted-foreground/80 [overflow-wrap:anywhere]">
                                {facts ? `${facts} · ` : ""}<span className="font-mono">{permission.permission}</span>
                              </p>
                            </div>
                            <Button
                              variant="outline"
                              size="sm"
                              className="shrink-0 self-start"
                              onClick={() => revokeAppPermission(permission.permission)}
                              aria-label={t("permissions.revokeNamed", { permission: permissionTitle(permission) })}
                            >{translateInterface("m87e6d00bbf53")}</Button>
                          </li>
                        );
                      })}
                    </ul>
                    {permissions.length > 1 && (
                      <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={revokeAllPermissions}>{t("permissions.revokeAll")}</Button>
                    )}
                  </>
                )}
              </AppSection>
            )}
          </TabSections>}

          {!removed && <TabSections shown={!tabbed || tab === "overview"}>
            {showLook && <AppLook appId={appId} appName={title} scope="user" again={again("overview")} defaultLooks={defaultLooks} onChanged={() => void load()} />}
          </TabSections>}

          {!removed && <TabSections shown={!tabbed || tab === "connections"}>
            {isAdmin && aiSupported && (
              <AppSection id="ai" title={translateInterface("m11fb682be0a0")}>
                <AppAISettings appId={appId} title={title} running={runs} again={again("connections")} restarts={powerChanges} />
              </AppSection>
            )}

            {isAdmin && isUserApp && (
              <AppConnections
                appId={appId}
                appName={title}
                nameOf={nameOf}
                onWaitingChange={setWaiting}
                again={again("connections")}
              />
            )}

            {/* Everyone may have an address of their own; the app's switch is an admin's. */}
            {((isAdmin && isUserApp) || (!isAdmin && drawerApp && !drawerApp.platform)) && (
              <AppNotifications appId={appId} appName={title} isAdmin={isAdmin} again={again("connections")} />
            )}

            {isAdmin && isUserApp && <AppDevices appId={appId} appName={title} again={again("connections")} off={isTurnedOff(unifiedApp)} />}

            {isAdmin && isUserApp && <AppPorts appId={appId} appName={title} again={again("connections")} />}
          </TabSections>}

          {!removed && <TabSections shown={tabbed && tab === "updates"}>
            <AppUpdateSource appId={appId} updateInfo={unifiedApp?.updateAvailable ? unifiedApp.updateInfo || "" : null} again={again("updates")}
              blocked={unifiedApp ? unifiedApp.updateBlocked?.code ?? null : undefined} onSwitched={() => void loadApps()} />
          </TabSections>}

          <TabSections shown={!tabbed || removed || tab === "advanced"}>
            {isAdmin && isUserApp && !removed && <AppInputs appId={appId} appName={title} again={again("advanced")} />}

            {isAdmin && showLook && !removed && <AppLook appId={appId} appName={title} scope="server" again={again("advanced")} onChanged={() => setDefaultLooks((count) => count + 1)} />}

            {showDiagnostics && unifiedApp && !removed && (
              <section id="diagnostics" className="min-w-0 scroll-mt-24">
                <details
                  className="group"
                  open={diagnosticsShown}
                  onToggle={(event) => setDiagnosticsOpen(event.currentTarget.open)}
                >
                  <summary
                    id="diagnostics-heading"
                    className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
                  >
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden />
                    <h2 className="text-base font-semibold text-foreground">{t("diagnostics.title")}</h2>
                  </summary>
                  <div className={`${groupClass} mt-3`}>
                    {controllable && (
                      <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-foreground">{translateInterface("md7b62393f565")}</p>
                          <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{translateInterface("mc2fbdcac2b30")}</p>
                          {healthPolicyError ? <p role="alert" className="mt-1 text-[13px] text-destructive">{healthPolicyError}</p> : null}
                        </div>
                        <Switch
                          className="shrink-0"
                          checked={unifiedApp.autoRestart !== false}
                          disabled={healthPolicyPending}
                          onCheckedChange={setAutomaticRecovery}
                          aria-label={translateInterface("m73999e808689", { value0: String(title) })}
                        />
                      </div>
                    )}
                    <dl className="grid min-w-0 gap-x-6 gap-y-3 px-4 py-3.5 text-sm sm:grid-cols-2">
                      <div className="min-w-0">
                        <dt className="text-[13px] text-muted-foreground">{translateInterface("mbaaddf70fb5d")}</dt>
                        <dd className="font-medium [overflow-wrap:anywhere]">{unifiedApp.type || "app"}</dd>
                      </div>
                      {unifiedApp.failingLevel && (
                        <div className="min-w-0">
                          <dt className="text-[13px] text-muted-foreground">{t("diagnostics.failingCheck")}</dt>
                          <dd className="font-medium">{unifiedApp.failingLevel}</dd>
                        </div>
                      )}
                      {drawerApp?.url && (
                        <div className="min-w-0 sm:col-span-2">
                          <dt className="text-[13px] text-muted-foreground">{t("diagnostics.address")}</dt>
                          <dd className="font-mono text-[13px] [overflow-wrap:anywhere]">{drawerApp.url}</dd>
                        </div>
                      )}
                    </dl>
                    {unifiedApp.containers?.map((container) => (
                      <div key={container.name} className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5 text-sm">
                        <div className="min-w-0">
                          <p className="font-mono text-[13px] font-medium [overflow-wrap:anywhere]">{container.name}</p>
                          <p className="text-xs text-muted-foreground tabular-nums">{container.ip || translateInterface("m737d8fa3e6b2")}</p>
                        </div>
                        <span className="shrink-0 text-[13px] text-muted-foreground">{container.status}</span>
                      </div>
                    ))}
                    <p className="px-4 py-3.5 text-[13px] leading-relaxed text-muted-foreground">{t("diagnostics.network")}</p>
                  </div>
                </details>
              </section>
            )}

            {isAdmin && isUserApp && <AppUninstall appId={appId} appName={title}
              onRunning={(running) => { acting.current.removal = running; setRemoving(running); pageReads.changed(); if (!running) void load(); }}
              onLeft={() => setRemoved(true)} />}
          </TabSections>
        </div>
      </div>
    </div>
  );
}

/** What the form of a look is read from (`apps/branding`). */
type Look = { headerDisplayMode?: string | null; customName?: string | null; customIconUrl?: string | null; originalName?: string | null };

/**
 * How an app is shown: for you (`user`: your name for it, its icon, how it shows in the header) or the default for
 * everyone (`server`, admins). The title itself is drawn in the studio, on its own page.
 */
function AppLook({ appId, appName, scope, defaultLooks = 0, again = 0, onChanged }: {
  appId: string; appName: string; scope: BrandingScope; defaultLooks?: number;
  /** Changes when the tab is opened: read again while nothing is shown yet. */
  again?: number;
  onChanged?: () => void;
}) {
  const translateInterface = useInterfaceTranslations("interface");
  const t = useInterfaceTranslations("settingsApps");

  const [headerDisplayMode, setHeaderDisplayMode] = useState("logo-text");
  // Whether the person chose it here since it was read or saved. Only then is it saved as theirs; otherwise it follows
  // the default, whose form is on another tab of the same page.
  const headerChosen = useRef(false);
  const [customName, setCustomName] = useState("");
  // The app's own name; the name in use until it is read (a rename must not read the form again: typed values stay).
  const [ownName, setOwnName] = useState<string | null>(null);
  const originalName = ownName ?? appName;
  const [customIconUrl, setCustomIconUrl] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "missing">("loading");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  // How often something was typed or chosen here: what is said of a save is about what was there when it was pressed.
  const typed = useRef(0);
  const typing = () => { typed.current += 1; setStatus(""); changes.quiet(); };
  const [changes, { error, unsure }] = useLostAnswer<Look>();
  const isUser = scope === "user";
  const endpoint = uiSettingsApi(`apps/branding/${scope}/${encodeURIComponent(appId)}`);
  const sectionId = isUser ? "name-and-icon" : "default-look";

  // Read until it is there; then what is typed here stays, and only Reset (`anew`) takes the box's values over it.
  const there = useRef(false);
  const [unread, setUnread] = useState(false);
  const reads = useReads();
  const load = useCallback(async (anew = false) => {
    const read = reads.begin();
    const res = await getJSON(true, endpoint);
    if (!res?.ok || !res.body) {
      if (read.failed() && !there.current) {
        setState("missing");
        setUnread(notYet(res));
      }
      return;
    }
    if (!read.counts()) return;
    const data = res.body;
    changes.seen(data);
    if (there.current && !anew) return;
    setHeaderDisplayMode(data.headerDisplayMode ?? "logo-text");
    headerChosen.current = false;
    setOwnName(data.originalName ?? null);
    setCustomName(data.customName ?? "");
    setCustomIconUrl(data.customIconUrl ?? "");
    there.current = true;
    setUnread(false);
    setState("ready");
  }, [endpoint, reads, changes]);
  useWhileWaiting((unread || unsure) && !saving, () => void load(), { ...UNREAD, again });

  useEffect(() => {
    if (!there.current) void load();
  }, [load, again]);

  useEffect(() => {
    if (!defaultLooks || !there.current) return;
    const read = reads.begin();
    void getJSON(true, endpoint).then((res) => {
      if (res?.ok && res.body && read.counts() && !headerChosen.current) setHeaderDisplayMode(res.body.headerDisplayMode ?? "logo-text");
    });
  }, [defaultLooks, endpoint, reads]);

  // Only what this form shows is sent; the title drawn in the studio is left as it is.
  async function save() {
    setSaving(true);
    setStatus("");
    changes.begin();
    const before = typed.current;
    const payload: Record<string, unknown> = {};
    const sendsHeader = !isUser || headerChosen.current;
    if (sendsHeader) payload.headerDisplayMode = headerDisplayMode;
    headerChosen.current = false;
    if (isUser) {
      const name = customName.trim();
      payload.customName = name && name !== originalName ? name : null;
      payload.customIconUrl = customIconUrl.trim() || null;
    }
    const res = await fetch(endpoint, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => null);
    const saved = () => { if (typed.current === before) setStatus(translateInterface("mb5c120b316c2")); };
    if (res?.ok) saved();
    else {
      if (sendsHeader) headerChosen.current = true;
      changes.failed({ error: translateInterface("m53ad6f999b1f"), answer: res, made: (now) => (!sendsHeader || now.headerDisplayMode === headerDisplayMode)
        && (!isUser || ((now.customName || null) === payload.customName && (now.customIconUrl || null) === payload.customIconUrl)),
      turned: (made) => {
        if (made) saved();
        else setStatus("");
        if (made && typed.current === before) headerChosen.current = false;
        onChanged?.();
      } });
      void load();
    }
    setSaving(false);
    if (res?.ok) {
      reads.changed();
      onChanged?.();
    }
  }

  async function reset() {
    setSaving(true);
    setStatus("");
    changes.begin();
    const before = typed.current;
    const res = await fetch(endpoint, { method: "DELETE" }).catch(() => null);
    const emptied = () => {
      setStatus(t("look.resetDone"));
      setCustomName("");
      setCustomIconUrl("");
      headerChosen.current = false;
    };
    if (res?.ok) emptied();
    else changes.failed({ error: translateInterface("m089cb45b70a0"), answer: res, made: (now) => !now.customName && !now.customIconUrl, turned: (made) => {
      if (made && typed.current === before) emptied();
      else setStatus("");
      onChanged?.();
    } });
    await load(true);
    setSaving(false);
    if (res?.ok) onChanged?.();
  }

  // Not one of this person's apps (a platform component, say): nothing to name.
  if (state === "missing") return null;

  const fieldId = `${sectionId}-${appId}`;
  return (
    <AppSection
      id={sectionId}
      title={isUser ? t("look.title") : t("look.defaultTitle")}
      description={isUser ? t("look.description") : t("look.defaultDescription")}
    >
      {state === "loading" ? (
        <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
      ) : (
        <div className={groupClass}>
          <div className="space-y-4 p-4">
            <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              {isUser && (
                <>
                  <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={`${fieldId}-name`}>{translateInterface("m2b7f6a84de91")}</Label>
                    <Input id={`${fieldId}-name`} value={customName} placeholder={originalName} autoComplete="off" onChange={(event) => { typing(); setCustomName(event.target.value); }} />
                  </div>
                  <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={`${fieldId}-icon`}>{t("look.iconUrl")}</Label>
                    <Input id={`${fieldId}-icon`} type="url" inputMode="url" value={customIconUrl} placeholder="https://..." autoComplete="off" spellCheck={false} onChange={(event) => { typing(); setCustomIconUrl(event.target.value); }} />
                  </div>
                </>
              )}
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={`${fieldId}-header`}>{t("look.headerDisplay")}</Label>
                <select id={`${fieldId}-header`} value={headerDisplayMode} onChange={(event) => { headerChosen.current = true; typing(); setHeaderDisplayMode(event.target.value); }} className={selectClass}>
                  <option value="logo-text">{translateInterface("m473c351183d5")}</option>
                  <option value="logo-only">{translateInterface("m7a0470083bd6")}</option>
                  <option value="text-only">{translateInterface("ma10f973bb176")}</option>
                </select>
              </div>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button size="sm" onClick={save} disabled={saving}>{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}{translateInterface("m1509f561f241")}</Button>
              {isUser && (
                <Button size="sm" variant="ghost" onClick={reset} disabled={saving}>
                  <RotateCcw className="h-4 w-4" />
                  {t("look.reset")}</Button>
              )}
              {(error || status) && <span role="status" className="text-sm text-muted-foreground">{error || status}</span>}
            </div>
          </div>
          <Link
            href={`/settings/apps/${encodeURIComponent(appId)}/title${isUser ? "" : "?scope=server"}`}
            className="settings-row hover:bg-accent/40"
          >
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-foreground">{isUser ? t("look.customiseTitle") : t("look.customiseDefaultTitle")}</span>
              <span className="block text-[13px] text-muted-foreground">{t("look.customiseTitleHint")}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Link>
        </div>
      )}
    </AppSection>
  );
}

export function AppsClient({ isAdmin, hasUserContext = true, initialAppId }: { isAdmin: boolean; hasUserContext?: boolean; initialAppId?: string }) {
  const translateInterface = useInterfaceTranslations("interface");
  const router = useRouter();
  const searchParams = useSearchParams();
  // Old links: /settings/apps?app=<id>.
  const appId = initialAppId || searchParams.get("app");
  const open = (id: string) => router.push(`/settings/apps/${encodeURIComponent(id)}`);
  // Shared folders are in Settings → Drive now; their old address leads there.
  useEffect(() => {
    if (isAdmin && !appId && window.location.hash === "#shared-folders") router.replace("/settings/drive#shared-folders");
  }, [isAdmin, appId, router]);

  // The way back (to Apps, or to System for its components) is the Settings shell's.
  if (appId) return <AppDetail key={appId} appId={appId} isAdmin={isAdmin} hasUserContext={hasUserContext} />;

  return (
    <div className="min-w-0 space-y-8">
      <PageHeader title={translateInterface("m89dd748442c1")} description={translateInterface("mbc5dbd212da8")} />
      {hasUserContext && <InstalledAppsList isAdmin={isAdmin} />}
      {isAdmin && <AdminAppSections part="updates" onOpen={open} />}
    </div>
  );
}
