'use client';
import { IncompleteData } from './incomplete-data';
import { KeptDataReasonText } from './kept-data-reason';
import { keptEntry, needsPublisherConsent } from '@/lib/market/kept-entry';
import type { KeptDataReason } from '@/lib/admission/retained-answer';
import type { MissingAppData } from '@/lib/market/missing-data';
import {useLocale} from "next-intl";






import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useState, useEffect, useMemo } from 'react';
import { ChevronRight, ShieldOff, X } from 'lucide-react';
import { MarketIcon } from '@/components/market/market-parts';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTranslations } from 'next-intl';
import type { MarketApp, InstallConfig } from '@/lib/market/types';
import { installAIChoice, installAIGroupUsable, type InstallAIGroup } from '@/lib/market/install-ai-settings';
import { aiJobsPreview, type AIJobKind } from '@/lib/pointer/model-jobs';
import { AIJobPreviewList, useAIJobText } from '@/components/market/ai-job-list';
import Link from 'next/link';
import { defaultAccessMode, defaultOnlyUsers, gateApp, installAccessFields, installSwitchLocked, gateOnlyMessageKey } from '@/lib/market/public-access';
import type { ConnectionsResponse } from '@/app/api/market/app/[appId]/connections/route';
import { homeNetworkInstallChoice } from '@/lib/market/usb-choices';
import { NO_DEVICE, UsbSlotPicker, useHomeNetworkHint, useHostDevices, useLanAccessHint } from '@/components/market/app-devices';
import { gpuInstallChoice, gpuLowMemory, useGpuHint, useHostGpu } from '@/components/market/app-gpu';
import { InputFields, inputProblem, missingInputs, typedInputs, useInputProblemText, type InputValues } from '@/components/market/app-inputs';
import { SignInFields, signInDraftProblems, signInRequest, type SignInDraft } from '@/components/market/app-sign-in';
import { InstallPorts, installPortChoices, installPortsReady, keptOwnerPorts, keptPortChoices, useBoxPorts, useProtocolText, type KeptPort, type PortChoices } from '@/components/market/app-ports';
import { displayAppVersion } from '@/lib/version';
import { InstallConnections, defaultConnectChoices, tickedConnections, type ConnectChoices } from '@/components/market/install-connections';
import { HouseholdFolderLines, useFolderRefusals } from '@/components/market/household-folder-lines';
import { hasFolderLines } from '@/lib/market/household-lines';

interface InstallDialogProps {
  app: MarketApp;
  domain: string;
  /** Server display name (e.g. "Home") for plain-language access labels. */
  siteName?: string;
  onInstall: (config: InstallConfig) => void;
  onClose: () => void;
}

type AIGroup = InstallAIGroup & {
  name: string;
  unavailableRouteCount: number;
};
type StorageLocation = {
  id: string;
  name: string;
  driver: string;
  internal: boolean;
  availableBytes: number | null;
  totalBytes: number | null;
};



/** Slugify a string for use as subdomain: lowercase, replace spaces/special chars with hyphens */
function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function identityIntegration(app: MarketApp) {
  return app.integrations?.find((integration) => integration.type === 'identity');
}

function defaultAccountLogin(app: MarketApp): boolean {
  const identity = identityIntegration(app);
  if (app.supportsSSO) return true;
  if (identity) return identity.required || identity.installByDefault || identity.recommended || false;
  if (app.forwardAuth === 'disabled') return false;
  if (app.forwardAuth === 'enabled') return true;
  return true;
}

/** The install form. An app this box cannot install (it needs a newer YouEye) never gets one. */
export function InstallDialog(props: InstallDialogProps) {
  if (props.app.installBlocked) return null;
  return <InstallDialogForm {...props} />;
}

function InstallDialogForm({ app: offered, domain, siteName = 'YouEye', onInstall, onClose }: InstallDialogProps) {
  const translateInterface = useInterfaceTranslations("interface");
  const locale = useLocale();
function formatBytes(value: number | null): string {
  if (value === null) return translateInterface("m77b235a4e47f");
  if (value < 1024 ** 3) return translateInterface("m0cb4031e7c01", {amount: new Intl.NumberFormat(locale).format(Math.round(value / 1024 ** 2))});
  return translateInterface("m9e3fa5262cda", {amount: new Intl.NumberFormat(locale, {maximumFractionDigits: value < 10 * 1024 ** 3 ? 1 : 0}).format(value / 1024 ** 3)});
}


  const t = useTranslations('market');
  const marketStore = useInterfaceTranslations('marketStore');
  const householdText = useInterfaceTranslations('householdFolders');
  const notifyText = useInterfaceTranslations('appNotifications');
  const folderRefusals = useFolderRefusals();
  const tc = useTranslations('common');
  const [retainedData, setRetainedData] = useState<{ retained: boolean; canAdopt?: boolean; missingData?: MissingAppData; version?: string; existingAccess?: { publicAccess: boolean; mode?: string; onlyMeAtInstall?: boolean; people?: string[] } | null; ports?: KeptPort[]; app?: MarketApp; reason?: KeptDataReason; aiEmbeddingModel?: string }>();
  const [adoptRetainedData, setAdoptRetainedData] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const source = offered.sourceId ? `?source=${encodeURIComponent(offered.sourceId)}` : '';
    fetch(`/api/market/app/${encodeURIComponent(offered.id)}/retained${source}`)
      .then(async response => {
        if (!response.ok) throw new Error(translateInterface("m3a5222eebc95"));
        return response.json();
      }).then(data => { if (!cancelled) setRetainedData(data); })
      .catch(() => { if (!cancelled) setRetainedData({ retained: true, canAdopt: false }); });
    return () => { cancelled = true; };
  }, [offered.id, offered.sourceId]);
  // Kept data comes back in the version it was kept with: while it is ticked, the dialog asks for what that version asks
  // for, and shows its connections and folders.
  const keptApp = useMemo(() => keptEntry(offered, retainedData?.app), [offered, retainedData?.app]);
  const app = adoptRetainedData ? keptApp : offered;
  const usesKeptVersion = app !== offered;

  const [displayName, setDisplayName] = useState(app.name);
  const [subdomain, setSubdomain] = useState(app.defaultSubdomain);
  const [subdomainManuallyEdited, setSubdomainManuallyEdited] = useState(false);
  const [connections, setConnections] = useState<ConnectionsResponse | null>(null);
  // "Connect to": the connections the install makes with the apps already on the box (administrators only).
  const [connectChoices, setConnectChoices] = useState<ConnectChoices>({});
  const [integrationToggles, setIntegrationToggles] = useState<Record<string, boolean>>({});
  const [allowInternet, setAllowInternet] = useState(false);
  const [protectWithAccountLogin, setProtectWithAccountLogin] = useState(() => defaultAccountLogin(app));
  // "Only <site> users" is the one control for the gate: on keeps it (for who the access choice below names), off is public
  // access. It starts off only for apps that protect themselves (manifest `public_access`), and stays on, with the
  // reason, for apps without a sign-in of their own or that trust the YouEye sign-in header.
  // "Sign in with YouEye (the app's own login off)", for an app that offers it (`gate_bypass:`): on by default. While on,
  // "Only <site> users" stays on and the app starts "Only me" (everyone let in is its administrator).
  const [youeyeSignInOnly, setYouEyeSignInOnly] = useState(() => Boolean(app.youeyeSignIn));
  const [onlyUsers, setOnlyUsers] = useState(() => defaultOnlyUsers(gateApp(app, Boolean(app.youeyeSignIn))));
  // Who in the household may use a new install: everyone unless the administrator picks "Only me". A reinstall
  // that kept a policy keeps it, so the choice is not shown then.
  const [accessMode, setAccessMode] = useState<'all_users' | 'owner'>(() => defaultAccessMode(app, Boolean(app.youeyeSignIn)));
  // "Can reach devices on your home network": on only for an app that asks (`lan_access:` or `lan:`).
  const [lanAccess, setLanAccess] = useState(() => Boolean(app.lanAccess));
  // Apps with their own YouEye ID login (native, or through a setup file) also get the "Sign in with YouEye ID" row.
  const appHasOwnLogin = app.supportsSSO || !!identityIntegration(app);
  const { t: aiJobText } = useAIJobText();
  const supportsAI = app.capabilities?.ai_api === true;
  const [useAISettings, setUseAISettings] = useState(supportsAI);
  const [aiGroups, setAIGroups] = useState<AIGroup[]>([]);
  const [aiGroupId, setAIGroupId] = useState('');
  const [aiModelKinds, setAIModelKinds] = useState<AIJobKind[] | null>(null);
  const [aiGroupsLoading, setAIGroupsLoading] = useState(supportsAI);
  const [aiGroupsError, setAIGroupsError] = useState('');
  // Added by address or from a file: the owner says they trust its publisher.
  const isDirectEntry = needsPublisherConsent(app);
  // An app added by URL needs one confirmation: the owner trusts its publisher and, when it has setup files, lets
  // them run. The dialog shows where it comes from, its images and its setup files.
  const [directConsent, setDirectConsent] = useState(!isDirectEntry);
  const setupFiles = app.setups ?? [];
  const needsSetupApproval = isDirectEntry && setupFiles.length > 0;
  const directHost = (() => {
    try { return app.sourceRepoUrl ? new URL(app.sourceRepoUrl).host : ''; } catch { return ''; }
  })();
  const setupPurpose = (purpose: string) => {
    if (purpose === 'install') return translateInterface("m3214819b16f1");
    if (purpose === 'sso') return translateInterface("mfb7ed10de1ed");
    if (purpose === 'url-change') return translateInterface("m18bac77ed792");
    if (purpose === 'gpu') return marketStore('gpu.setupPurpose');
    if (purpose.startsWith('connect:')) return translateInterface("m7c07160bf0db", { app: purpose.slice('connect:'.length) });
    if (purpose.startsWith('connect-type:')) return translateInterface("mc136f2c37d55", { type: purpose.slice('connect-type:'.length) });
    return purpose;
  };
  // The home network and USB devices: the switch starts on unless the app is protected only by
  // the YouEye sign-in or the box is not wired; a USB device may be picked now or later in the app's settings.
  const usbSlotsOfApp = app.usb ?? [];
  const wantsDevices = Boolean(app.lan) || usbSlotsOfApp.length > 0 || Boolean(app.gpu);
  const hostDevices = useHostDevices(Boolean(app.lan) || usbSlotsOfApp.length > 0);
  // The GPU: on by default when the box has one; off and locked when it has none (an app that needs one can't install).
  const hostGpu = useHostGpu(Boolean(app.gpu));
  const gpuHint = useGpuHint();
  const [useGpu, setUseGpu] = useState(true);
  const gpuChoice = gpuInstallChoice({ asks: Boolean(app.gpu), required: app.gpu?.required, gpu: hostGpu.gpu, on: useGpu });
  const homeNetworkHint = useHomeNetworkHint();
  const lanAccessHint = useLanAccessHint();
  const [joinHomeNetwork, setJoinHomeNetwork] = useState(true);
  const [usbPicks, setUsbPicks] = useState<Record<string, string>>({});
  // The values the app asks the owner for (`inputs:`); required ones must be typed before Install.
  const [inputValues, setInputValues] = useState<InputValues>({});
  // The sign-in the owner may choose (`credentials[].choose`): empty fields keep the default name and a generated password.
  const [signInDrafts, setSignInDrafts] = useState<Record<string, SignInDraft>>({});
  const inputProblemText = useInputProblemText();
  // Host ports: each on its own number unless another app holds it (the owner picks another, or leaves it closed).
  const appPorts = app.ports ?? [];
  const boxPorts = useBoxPorts(appPorts.length > 0);
  const [portChoices, setPortChoices] = useState<PortChoices>({});
  const protocolText = useProtocolText();
  const keptPorts = retainedData?.ports ?? [];
  const ownerKeptPorts = adoptRetainedData ? keptOwnerPorts(app, keptPorts) : [];
  const [storageLocations, setStorageLocations] = useState<StorageLocation[]>([]);
  const [storagePool, setStoragePool] = useState('');
  const [storageLoading, setStorageLoading] = useState(true);
  const [storageError, setStorageError] = useState('');
  const [showStorageAdvanced, setShowStorageAdvanced] = useState(false);
  const [storagePlacements, setStoragePlacements] = useState<Partial<Record<'config' | 'data' | 'media', string>>>({});

  useEffect(() => {
    const toggles: Record<string, boolean> = {};
    for (const integration of app.integrations ?? []) {
      toggles[integration.id] = integration.required || integration.installByDefault || integration.recommended || false;
    }
    setIntegrationToggles(toggles);
    setProtectWithAccountLogin(defaultAccountLogin(app));
    setYouEyeSignInOnly(Boolean(app.youeyeSignIn));
    setOnlyUsers(defaultOnlyUsers(gateApp(app, Boolean(app.youeyeSignIn))));
    setAccessMode(defaultAccessMode(app, Boolean(app.youeyeSignIn)));
    setLanAccess(Boolean(app.lanAccess));
  }, [app]);
  // A reinstall starts from the policy the app kept. The install waits for this answer, so what is sent is
  // what the dialog showed.
  const existingAccess = retainedData?.existingAccess;
  useEffect(() => {
    // With YouEye sign-in on the gate is locked closed, whatever the kept policy says.
    if (existingAccess) setOnlyUsers(defaultOnlyUsers(gateApp(app, youeyeSignInOnly), existingAccess));
  }, [app, existingAccess, youeyeSignInOnly]);

  // Fetch connections. The install waits for them: they decide whether the app may use the internet.
  const [connectionsLoading, setConnectionsLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setConnectionsLoading(true);
    // From the Market the app is installed from: its manifest says what it connects to.
    const asked = new URLSearchParams({ ...(offered.sourceId ? { source: offered.sourceId } : {}), ...(usesKeptVersion ? { kept: '1' } : {}) }).toString();
    const source = asked ? `?${asked}` : '';
    fetch(`/api/market/app/${encodeURIComponent(app.id)}/connections${source}`)
      .then(res => res.ok ? res.json() : null)
      .then((data: ConnectionsResponse | null) => {
        if (data && !cancelled) {
          setConnections(data);
          setAllowInternet(data.internet.needsInternet);
          setConnectChoices(defaultConnectChoices(data.connectNow));
        }
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) setConnectionsLoading(false); });
    return () => { cancelled = true; };
  }, [app.id, offered.sourceId, usesKeptVersion]);

  // Taking the kept data back, or not: what the owner chose stays where the other version asks for it too.
  const chooseKeptData = (checked: boolean) => {
    const next = checked ? keptApp : offered;
    setAdoptRetainedData(checked);
    // The kept data brings its ports back: the dialog starts from them, as the reinstall does.
    setPortChoices(checked ? keptPortChoices(next, keptPorts) : {});
    if (next === app) return;
    setDirectConsent(!needsPublisherConsent(next));
    if (supportsAI !== (next.capabilities?.ai_api === true)) setUseAISettings(!supportsAI);
    setUsbPicks((current) => Object.fromEntries(Object.entries(current).filter(([name]) => next.usb?.some((slot) => slot.name === name))));
    setInputValues((current) => Object.fromEntries(Object.entries(current).filter(([name]) => next.inputs?.some((input) => input.name === name))));
    if (displayName === app.name) setDisplayName(next.name);
    if (!subdomainManuallyEdited && subdomain === app.defaultSubdomain) setSubdomain(next.defaultSubdomain);
  };

  useEffect(() => {
    if (!supportsAI) return;
    let cancelled = false;
    setAIGroupsLoading(true);
    fetch('/api/market/ai/groups', { cache: 'no-store' })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || translateInterface("m05b6b93500f0"));
        return payload as { groups: AIGroup[]; defaultGroupId: string | null; modelKinds?: AIJobKind[] | null };
      })
      .then((payload) => {
        if (cancelled) return;
        setAIGroups(payload.groups);
        setAIModelKinds(payload.modelKinds ?? null);
        setAIGroupId(installAIChoice(payload.groups, payload.defaultGroupId).groupId);
        setAIGroupsError('');
      })
      .catch((error) => {
        if (!cancelled) setAIGroupsError(error instanceof Error ? error.message : translateInterface("m05b6b93500f0"));
      })
      .finally(() => { if (!cancelled) setAIGroupsLoading(false); });
    return () => { cancelled = true; };
  }, [supportsAI]);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/market/storage/locations', { cache: 'no-store' })
      .then(async (response) => {
        const payload = await response.json() as { locations?: StorageLocation[]; defaultPool?: string; error?: string };
        if (!response.ok || !payload.locations?.length) throw new Error(payload.error || translateInterface("mcd3adbb05399"));
        return payload;
      })
      .then((payload) => {
        if (cancelled) return;
        setStorageLocations(payload.locations!);
        setStoragePool(payload.defaultPool || payload.locations![0].id);
        setStorageError('');
      })
      .catch((error) => {
        if (!cancelled) setStorageError(error instanceof Error ? error.message : translateInterface("mcd3adbb05399"));
      })
      .finally(() => { if (!cancelled) setStorageLoading(false); });
    return () => { cancelled = true; };
  }, []);

  // Auto-slugify subdomain when name changes (unless user manually edited subdomain)
  useEffect(() => {
    if (!subdomainManuallyEdited && displayName !== app.name) {
      const slug = slugify(displayName);
      if (slug) setSubdomain(slug);
    }
  }, [displayName, subdomainManuallyEdited, app.name]);

  // A reinstall that keeps the old data also keeps the values given before: the box checks them.
  const keepsInputs = Boolean(retainedData?.retained && adoptRetainedData);
  const inputsMissing = !keepsInputs && missingInputs(app.inputs, inputValues).length > 0;
  const inputInvalid = inputProblem(inputValues);
  // Over kept data the app keeps its sign-in: only an entry the box renders again (`change: restart`) takes a new one,
  // and its fields start empty (a typed one replaces the kept one); one the app keeps in its own data is just named.
  const signInPrompts = app.signIn ?? [];
  const signInChoosable = keepsInputs ? signInPrompts.filter((prompt) => prompt.choose.change === 'restart') : signInPrompts;
  const signInKeptOnly = keepsInputs ? signInPrompts.filter((prompt) => prompt.choose.change !== 'restart') : [];
  const signInInvalid = signInChoosable.some((prompt) => signInDraftProblems(prompt, signInDrafts[prompt.id]).length > 0);
  // The same check the install makes: YouEye AI has a model for the picked group. Said before Install, with a way on:
  // no group has one (aiNoModel: AI off, or Settings → AI), or the picked one has none while another has (pick it).
  const aiChecked = supportsAI && useAISettings && !aiGroupsLoading && !aiGroupsError;
  const aiNoModel = aiChecked && installAIChoice(aiGroups, null).noModel;
  const aiGroupNoModel = aiChecked && !aiNoModel && Boolean(aiGroupId)
    && !installAIGroupUsable(aiGroups.find((group) => group.id === aiGroupId));
  const aiGroup = aiGroups.find((group) => group.id === aiGroupId);
  const installDisabled =
    inputsMissing || Boolean(inputInvalid) || signInInvalid ||
    !displayName.trim() ||
    !subdomain.trim() ||
    !directConsent ||
    (supportsAI && useAISettings && (aiGroupsLoading || !aiGroupId || Boolean(aiGroupsError) || aiNoModel || aiGroupNoModel)) ||
    (appPorts.length > 0 && (boxPorts.loading || !installPortsReady(app, portChoices, boxPorts.box))) ||
    hostGpu.loading || gpuChoice.blocked ||
    connectionsLoading || storageLoading || !storagePool || Boolean(storageError);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (installDisabled) return;
    if (!retainedData || (retainedData.retained && (!retainedData.canAdopt || !adoptRetainedData))) return;

    const trimmedName = displayName.trim();
    const selectedIntegrations = (app.integrations ?? [])
      .filter((integration) => integration.required || integrationToggles[integration.id])
      .map((integration) => integration.id);

    onInstall({
      appId: app.id,
      adoptRetainedData: retainedData.retained ? adoptRetainedData : undefined,
      catalogKey: app.catalogKey,
      sourceId: app.sourceId,
      sourceName: app.sourceName,
      sourceRepoUrl: app.sourceRepoUrl,
      acceptUnverifiedPublisher: isDirectEntry ? directConsent : undefined,
      allowSetup: needsSetupApproval ? directConsent : undefined,
      manifestPath: app.manifestPath,
      manifestRepo: app.manifestRepo,
      manifestBranch: app.manifestBranch,
      manifestDigest: app.manifestDigest,
      subdomain: subdomain.trim().toLowerCase(),
      domain,
      customName: trimmedName !== app.name ? trimmedName : undefined,
      selectedIntegrations: (app.integrations?.length ?? 0) > 0 ? selectedIntegrations : undefined,
      ...installAccessFields(gateApp(app, youeyeSignInOnly), { onlyUsers, youEyeSignIn: protectWithAccountLogin, existing: existingAccess }),
      accessMode: existingAccess ? undefined : accessMode,
      ...(app.youeyeSignIn ? { youeyeSignIn: youeyeSignInOnly } : {}),
      allowInternet,
      lanAccess,
      ...homeNetworkFields(),
      ...gpuChoice.fields,
      ...(appPorts.length && installPortChoices(portChoices) ? { ports: installPortChoices(portChoices) } : {}),
      ...(usbSlotsOfApp.length ? { usb: Object.fromEntries(Object.entries(usbPicks).filter(([, value]) => value !== NO_DEVICE)) } : {}),
      ...(app.inputs?.length ? { inputs: typedInputs(inputValues) } : {}),
      ...(signInChoosable.length && Object.keys(signInRequest(signInChoosable, signInDrafts, (prompt) => keepsInputs ? null : prompt.username)).length
        ? { signIn: signInRequest(signInChoosable, signInDrafts, (prompt) => keepsInputs ? null : prompt.username) } : {}),
      ...(connections?.connectNow?.length ? { connections: tickedConnections(connections.connectNow, connectChoices) } : {}),
      aiSettings: supportsAI
        ? { enabled: useAISettings, ...(useAISettings ? { modelGroupId: aiGroupId } : {}) }
        : undefined,
      storage: {
        pool: storagePool,
        placements: showStorageAdvanced && Object.keys(storagePlacements).length > 0
          ? storagePlacements
          : undefined,
      },
    });
  };

  const fullUrl = `https://${subdomain}.${domain}`;
  const homeNetworkRefused = Boolean(app.lan?.refused);
  // Not known yet (or the box could not tell, a passing failure): the install itself reads it again and decides.
  const homeNetworkKind = hostDevices.homeNetwork === 'unknown' ? null : hostDevices.homeNetwork;
  const homeNetworkLocked = homeNetworkRefused || (homeNetworkKind !== null && homeNetworkKind !== 'wired');
  const homeNetworkFields = () => homeNetworkInstallChoice({
    asks: Boolean(app.lan), refused: homeNetworkRefused, kind: homeNetworkKind, on: joinHomeNetwork,
  });
  const loginIntegration = identityIntegration(app);
  const accountLoginLocked = app.supportsSSO || loginIntegration?.required;

  const toggleAccountLogin = () => {
    if (accountLoginLocked) return;
    const next = !protectWithAccountLogin;
    setProtectWithAccountLogin(next);
    if (loginIntegration) {
      setIntegrationToggles((current) => ({ ...current, [loginIntegration.id]: next }));
    }
  };

  const accountLoginLabel = translateInterface("m9696eb03a395");
  const accountLoginHint = translateInterface("m58ce1fed0ab1", { value0: String(siteName) });
  // What the switch does right now, in plain words (never "reverse proxy" or "forward-auth").
  const youEyeSignIn = app.supportsSSO || (!!loginIntegration && protectWithAccountLogin);
  const accessApp = gateApp(app, youeyeSignInOnly);
  const onlyUsersLocked = installSwitchLocked(accessApp, existingAccess);
  // The kept policy's mode on a reinstall (an older Control Panel's answer has none), else the choice below. With
  // YouEye sign-in on, a kept "everyone" nobody chose starts "Only me" (the install's rule).
  const keptOnlyMe = youeyeSignInOnly && existingAccess?.onlyMeAtInstall === true;
  const whoMayUse = existingAccess ? (keptOnlyMe ? 'owner' : existingAccess.mode) : accessMode;
  // Who keeps access on a reinstall with YouEye sign-in on (the locked switch's line says why it stays closed).
  const keptWho = youeyeSignInOnly && existingAccess ? (keptOnlyMe ? marketStore('install.keptOnlyMe', { app: app.name })
    : existingAccess.people?.length ? marketStore('install.keptPeople', { app: app.name, people: existingAccess.people.join(', ') })
    : whoMayUse === 'all_users' ? marketStore('install.onlyUsersOnEveryone', { app: app.name })
    : whoMayUse === 'owner' ? marketStore('install.onlyUsersOn', { app: app.name })
    : marketStore('install.onlyUsersOnKept', { app: app.name })) : null;
  const onlyUsersHint = onlyUsersLocked
    ? marketStore(gateOnlyMessageKey(accessApp.gateOnly), { app: app.name, site: siteName })
    : onlyUsers
      ? (whoMayUse === 'owner' ? marketStore('install.onlyUsersOn', { app: app.name })
        : whoMayUse === 'all_users' ? marketStore('install.onlyUsersOnEveryone', { app: app.name })
        : marketStore('install.onlyUsersOnKept', { app: app.name }))
      : `${marketStore('install.onlyUsersOff', { app: app.name, host: fullUrl.replace(/^https:\/\//, '') })}${youEyeSignIn ? ` ${marketStore('install.onlyUsersOffSignIn', { site: siteName })}` : ''}`;
  const otherIntegrations = app.integrations?.filter((integration) => integration.id !== loginIntegration?.id) ?? [];
  const internetChoice = !!connections?.internet?.needsInternet;
  const foldersRefused = (connections?.householdFolders?.problems.length ?? 0) > 0;
  const blockedByRetained = !retainedData || (retainedData.retained && (!retainedData.canAdopt || !adoptRetainedData));

  // One row of the dialog: a label, a line about it, and its switch.
  const row = (key: string, label: string, hint: string, checked: boolean, onChange: (value: boolean) => void, disabled = false, extra?: React.ReactNode) => (
    <li key={key} className="settings-item">
      <span className="settings-item-text">
        <span className="settings-item-label">{label}</span>
        <span className="settings-item-hint">{hint}</span>
      </span>
      <Switch className="shrink-0" checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={label} />
      {extra && <div className="basis-full">{extra}</div>}
    </li>
  );

  // Where and who first; everything with a sensible default (name, address, storage, network, setup files) is folded.
  // A click beside the dialog does not close it (it would throw the choices away, also when it only closes an open
  // list); Close and Cancel do.
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-sm sm:items-center sm:p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="install-title"
        className="flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl bg-background shadow-xl sm:rounded-2xl">
        <div className="flex shrink-0 items-start gap-3.5 border-b px-5 py-4">
          <MarketIcon app={app} size={44} />
          <div className="min-w-0 flex-1">
            <h2 id="install-title" className="text-lg font-semibold leading-tight">{t('install')} {displayName || app.name}</h2>
            <p className={`mt-0.5 text-[13px] text-muted-foreground${app.remoteAccess ? '' : ' truncate'}`}>{app.remoteAccess
              ? marketStore("install.awayFromHome", { network: app.remoteAccess.network, site: siteName })
              : app.noWebAddress
              ? marketStore("ports.noWebPage", { app: app.name })
              : marketStore("install.opensAt", { address: fullUrl.replace(/^https:\/\//, '') })}</p>
          </div>
          <button type="button" onClick={onClose} aria-label={translateInterface("m7d9eb7acb13e")}
            className="-mr-1.5 flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground">
            <X className="h-5 w-5" />
          </button>
        </div>

        <form id="install-form" onSubmit={handleSubmit} className="min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-5">
          {retainedData?.retained && (
            <Alert>
              <AlertTitle>{translateInterface("m9d7821eaa7d7")}</AlertTitle>
              <AlertDescription>
                {retainedData.missingData ? <IncompleteData missing={retainedData.missingData} />
                  : retainedData.reason ? <KeptDataReasonText reason={retainedData.reason} app={app.name} native={app.integration === "native"} /> : <>
                  <p>{translateInterface("m502211a79754", {version: retainedData.version ? displayAppVersion(retainedData.version, app.integration === "native") : translateInterface("ma191bf55dd89")})}</p>
                  {retainedData.canAdopt ? (
                    <label className="mt-3 flex items-center gap-2">
                      <input type="checkbox" checked={adoptRetainedData} onChange={event => chooseKeptData(event.target.checked)} />
                      {translateInterface("mc6c504da789d")}</label>
                  ) : <p className="mt-2">{translateInterface("mb6d7676c3f6f")}</p>}
                </>}
              </AlertDescription>
            </Alert>
          )}
          {isDirectEntry && (
            <Alert>
              <ShieldOff className="h-4 w-4" />
              <AlertTitle>{translateInterface("m9bb143fefd58")}</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>{translateInterface("m0831254a1909")}</p>
                {directHost && <p className="font-medium text-foreground">{translateInterface("mf6c7ca4ee26a", { host: directHost })}</p>}
                {(app.images?.length ?? 0) > 0 && (
                  <div>
                    <p className="font-medium text-foreground">{translateInterface("mbe7e2f201293")}</p>
                    <ul className="mt-1 space-y-0.5">
                      {app.images!.map((image) => <li key={image} className="break-all font-mono text-xs">{image}</li>)}
                    </ul>
                  </div>
                )}
                {setupFiles.length > 0 && (
                  <div>
                    <p className="font-medium text-foreground">{translateInterface("m8977bde3d0f7")}</p>
                    <p>{translateInterface("m41a1b4787986")}</p>
                    <ul className="mt-1 space-y-1 rounded-lg border bg-muted/30 p-3">
                      {setupFiles.map((setup) => (
                        <li key={setup.name} className="flex items-center justify-between gap-3">
                          <span className="font-mono text-xs">{setup.name}</span>
                          <span>{setupPurpose(setup.for)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <label className="flex cursor-pointer items-center gap-2 text-foreground">
                  <input type="checkbox" checked={directConsent} onChange={(event) => setDirectConsent(event.target.checked)} />
                  {needsSetupApproval ? translateInterface("m5ae862f2c24b") : translateInterface("m1dbfa29a7696")}</label>
              </AlertDescription>
            </Alert>
          )}

          {app.nativeAccess && app.sourceId !== 'official' && (
            <Alert>
              <AlertTitle>{marketStore("install.nativeTitle")}</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>{marketStore("install.nativeIntro", { name: app.name, market: app.sourceName || app.sourceId || '' })}</p>
                <ul className="list-disc space-y-0.5 pl-5">
                  <li>{marketStore("install.nativeGateway")}</li>
                  {app.nativeAccess.surfaces.length > 0 && <li>{marketStore("install.nativeSurfaces", { surfaces: app.nativeAccess.surfaces.join(', ') })}</li>}
                  {app.nativeAccess.notifications && <li>{marketStore("install.nativeNotifications")}</li>}
                  {app.nativeAccess.proxyHosts.length > 0 && <li>{marketStore("install.nativeProxy", { hosts: app.nativeAccess.proxyHosts.join(', ') })}</li>}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {connections?.householdFolders && (connections.householdFolders.problems.length > 0 ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{householdText("refused", { app: displayName || app.name,
                reason: folderRefusals(connections.householdFolders.refusals) })}</AlertDescription>
            </Alert>
          ) : hasFolderLines(connections.householdFolders.view) && (
            <section aria-labelledby="install-household" className="settings-section">
              <h3 id="install-household" className="settings-section-title">{householdText("title")}</h3>
              <HouseholdFolderLines app={displayName || app.name} view={connections.householdFolders.view} tense="install"
                internet={internetChoice && allowInternet} className="space-y-1 px-1 text-[13px] leading-relaxed text-muted-foreground" />
            </section>
          ))}

          {app.notify && (
            <section aria-labelledby="install-notifications" className="settings-section">
              <h3 id="install-notifications" className="settings-section-title">{notifyText("installTitle")}</h3>
              <p className="px-1 text-[13px] leading-relaxed text-muted-foreground">
                {notifyText(app.notify === 'everyone' ? "installEveryone" : "installAdmins", { app: displayName || app.name, site: siteName })}
              </p>
            </section>
          )}

          {(app.inputs?.length ?? 0) > 0 && (
            <section aria-labelledby="install-inputs" className="settings-section">
              <h3 id="install-inputs" className="settings-section-title">{marketStore("inputs.installTitle", { app: displayName || app.name })}</h3>
              <p className="mb-3 text-[13px] leading-relaxed text-muted-foreground">
                {marketStore(keepsInputs ? "inputs.installHintKept" : "inputs.installHint", { app: displayName || app.name })}
              </p>
              <InputFields inputs={app.inputs!} values={inputValues} idPrefix="install-input"
                help={{ url: fullUrl, fqdn: `${subdomain}.${domain}`, subdomain, name: displayName || app.name, domain, siteName }}
                onChange={(name, value) => setInputValues((current) => ({ ...current, [name]: value }))} />
              {inputInvalid && <p role="alert" className="mt-2 text-[13px] text-destructive">{inputProblemText(inputInvalid, app.inputs ?? [])}</p>}
            </section>
          )}

          {signInPrompts.length > 0 && (
            <section aria-labelledby="install-sign-in" className="settings-section">
              <h3 id="install-sign-in" className="settings-section-title">{marketStore("signIn.installTitle", { app: displayName || app.name })}</h3>
              <p className="mb-3 text-[13px] leading-relaxed text-muted-foreground">
                {marketStore(keepsInputs ? "signIn.installHintKept" : "signIn.installHint", { app: displayName || app.name })}
              </p>
              <div className="space-y-5">
                {signInChoosable.map((prompt) => (
                  <div key={prompt.id} className="min-w-0 space-y-2">
                    {signInPrompts.length > 1 && <p className="text-sm font-medium text-foreground">{prompt.label}</p>}
                    <SignInFields prompt={prompt} draft={signInDrafts[prompt.id]} idPrefix="install-sign-in"
                      usernameShown={keepsInputs ? '' : prompt.username}
                      passwordHint={marketStore(keepsInputs ? "signIn.passwordKeep" : "signIn.passwordGenerated")}
                      onChange={(draft) => setSignInDrafts((current) => ({ ...current, [prompt.id]: draft }))} />
                    <p className="text-[13px] leading-relaxed text-muted-foreground">
                      {marketStore(prompt.choose.change === 'restart' ? "signIn.changeLaterSettings" : "signIn.changeLaterApp",
                        { app: displayName || app.name })}
                    </p>
                  </div>
                ))}
                {signInKeptOnly.map((prompt) => (
                  <p key={prompt.id} className="text-[13px] leading-relaxed text-muted-foreground">
                    {marketStore("signIn.keptInApp", { label: prompt.label, app: displayName || app.name })}
                  </p>
                ))}
              </div>
            </section>
          )}

          {/* An app with no web page has no address to protect: devices sign in with its own login (Ports, below). */}
          {!app.noWebAddress && <section aria-labelledby="install-access" className="settings-section">
            <h3 id="install-access" className="settings-section-title">{marketStore("install.access")}</h3>
            <ul className="settings-group">
              {appHasOwnLogin && row('account', accountLoginLabel, accountLoginHint, protectWithAccountLogin, () => toggleAccountLogin(), !!accountLoginLocked)}
              {app.youeyeSignIn && row('youeye-sign-in', marketStore('install.youeyeSignIn', { site: siteName }),
                [marketStore(youeyeSignInOnly ? 'install.youeyeSignInOn' : 'install.youeyeSignInOff', { app: app.name, site: siteName }),
                  ...(keptWho ? [keptWho] : []),
                  ...(youeyeSignInOnly && whoMayUse !== 'owner' ? [marketStore('install.youeyeSignInAdmins', { app: app.name, site: siteName })] : []),
                ].join(' '), youeyeSignInOnly, (on) => {
                  // The other choices follow, as the dialog would start with this one.
                  setYouEyeSignInOnly(on);
                  setOnlyUsers(defaultOnlyUsers(gateApp(app, on), existingAccess));
                  setAccessMode(defaultAccessMode(app, on));
                })}
              {row('only-users', translateInterface("mc664ff9c2740", { site: siteName }), onlyUsersHint, onlyUsers, setOnlyUsers, onlyUsersLocked)}
            </ul>
          </section>}

          <InstallConnections offers={connections?.connectNow} choices={connectChoices} onChange={setConnectChoices}
            appId={app.id} appName={displayName.trim() || app.name} />

          {(appPorts.length > 0 || ownerKeptPorts.length > 0) && (
            <section aria-labelledby="install-ports" className="settings-section">
              <h3 id="install-ports" className="settings-section-title">{marketStore("ports.title")}</h3>
              <p className="text-[13px] leading-relaxed text-muted-foreground">{marketStore("ports.intro", { app: app.name })}</p>
              {appPorts.length > 0 && (
                <ul className="settings-group">
                  <InstallPorts app={app} choices={portChoices} onChange={setPortChoices} box={boxPorts.box} loading={boxPorts.loading}
                    explicit={adoptRetainedData} />
                </ul>
              )}
              {ownerKeptPorts.length > 0 && (
                <p className="text-[13px] leading-relaxed text-muted-foreground">{marketStore("ports.keptOwner", {
                  ports: ownerKeptPorts.map((port) => `${port.host} (${protocolText(port.protocol)})`).join(', '),
                })}</p>
              )}
              {app.howToConnect && <p className="text-[13px] leading-relaxed text-muted-foreground whitespace-pre-line">{app.howToConnect}</p>}
            </section>
          )}

          {(supportsAI || otherIntegrations.length > 0) && (
            <section aria-labelledby="install-uses" className="settings-section">
              <h3 id="install-uses" className="settings-section-title">{marketStore("install.uses")}</h3>
              <ul className="settings-group">
                {supportsAI && row('ai', translateInterface("m35b8cb8439d7"), translateInterface("m8504669be16b", { app: app.name }), useAISettings, setUseAISettings, false,
                  useAISettings ? (
                    <div className="space-y-2 pt-1">
                      <Label htmlFor="ai-model-group" className="text-[13px] text-muted-foreground">{translateInterface("madb24ff365bd")}</Label>
                      <Select value={aiGroupId} onValueChange={setAIGroupId} disabled={aiGroupsLoading}>
                        <SelectTrigger id="ai-model-group">
                          <SelectValue placeholder={aiGroupsLoading ? translateInterface("m2f1fe94eeb19") : translateInterface("m0c7e5871a4e6")} />
                        </SelectTrigger>
                        <SelectContent>
                          {aiGroups.map((group) => (
                            <SelectItem key={group.id} value={group.id} disabled={group.status === 'empty'}>
                              {group.status !== 'empty' && !installAIGroupUsable(group)
                                ? aiJobText("groupNoChat", { group: group.name })
                                : translateInterface("m0b7c0ace70d0", {group: group.name, count: group.enabledModelCount})}{group.isDefault ? translateInterface("m2a7e0b7b2062") : ""}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {aiGroupsError && <Alert variant="destructive"><AlertDescription>{aiGroupsError}</AlertDescription></Alert>}
                      {aiNoModel && (
                        <Alert role="status">
                          <AlertDescription className="space-y-2">
                            <p>{marketStore("install.aiNoModel")}</p>
                            <div className="flex flex-wrap gap-2">
                              <Button type="button" size="sm" variant="secondary" onClick={() => setUseAISettings(false)}>
                                {marketStore("install.aiOff")}
                              </Button>
                              <Button asChild size="sm" variant="ghost">
                                <Link href="/settings/ai">{marketStore("install.aiOpenSettings")}</Link>
                              </Button>
                            </div>
                          </AlertDescription>
                        </Alert>
                      )}
                      {aiGroupNoModel && (
                        <Alert role="status">
                          <AlertDescription>{marketStore("install.aiGroupNoModel")}</AlertDescription>
                        </Alert>
                      )}
                      {aiGroup?.unavailableRouteCount ? (
                        <Alert variant="destructive"><AlertDescription>{translateInterface("m8b198f2376e2")}</AlertDescription></Alert>
                      ) : null}
                      {aiGroup && !aiNoModel && !aiGroupsError && (
                        <div className="pt-1">
                          <AIJobPreviewList app={displayName.trim() || app.name}
                            jobs={aiJobsPreview(app.aiJobs ?? ['chat'], aiGroup, aiModelKinds, keepsInputs ? retainedData?.aiEmbeddingModel : undefined)} />
                        </div>
                      )}
                    </div>
                  ) : undefined)}
                {otherIntegrations.map((integration) => row(`integration-${integration.id}`, integration.name, integration.description || '',
                  integration.required || (integrationToggles[integration.id] ?? false),
                  (value) => setIntegrationToggles((prev) => ({ ...prev, [integration.id]: value })), !!integration.required))}
              </ul>
            </section>
          )}

          {(wantsDevices || app.lanAccess) && (
            <section aria-labelledby="install-devices" className="settings-section">
              <h3 id="install-devices" className="settings-section-title">{marketStore("devices.title")}</h3>
              <ul className="settings-group">
                {app.lanAccess && row('lan-access', marketStore('devices.lanAccess'),
                  lanAccessHint({ app: app.name, asks: true, reason: app.lanAccess.reason }), lanAccess, setLanAccess)}
                {app.lan && row('home-network', marketStore('devices.joinHome'),
                  homeNetworkHint({ app: app.name, reason: app.lan.reason, refused: homeNetworkRefused, kind: homeNetworkKind }),
                  joinHomeNetwork && !homeNetworkLocked, setJoinHomeNetwork, homeNetworkLocked || hostDevices.loading)}
                {app.gpu && row('gpu', marketStore('gpu.title'),
                  gpuHint({ app: app.name, use: app.gpu.use, required: app.gpu.required, gpu: hostGpu.gpu, loading: hostGpu.loading,
                    lowMemory: gpuLowMemory(app.gpu.memory, hostGpu.memoryMiB) }),
                  gpuChoice.checked, setUseGpu, gpuChoice.locked || hostGpu.loading)}
                {usbSlotsOfApp.map((slot) => (
                  <li key={`usb-${slot.name}`} className="settings-item">
                    <div className="min-w-0 flex-1">
                      <UsbSlotPicker slot={slot} app={app.name} host={hostDevices} value={usbPicks[slot.name] ?? NO_DEVICE}
                        onChange={(value) => setUsbPicks((current) => ({ ...current, [slot.name]: value }))}
                        noneLabel={marketStore('devices.usbPickLater')} />
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {storageError && <Alert variant="destructive"><AlertDescription>{storageError}</AlertDescription></Alert>}

          <details className="group">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-4 transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden />
              {marketStore("install.options")}
            </summary>
            <div className="mt-3 space-y-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="displayName">{translateInterface("m2b7f6a84de91")}</Label>
                  <Input id="displayName" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder={app.name} required />
                  <p className="text-xs text-muted-foreground">{translateInterface("m97d84663c998")}</p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="subdomain">{t('subdomain')}</Label>
                  <div className="flex min-w-0 items-center gap-1">
                    <Input id="subdomain" value={subdomain} className="min-w-0 flex-1" required pattern="[a-z0-9-]+" title={translateInterface("mc8b461e5a53f")}
                      onChange={(e) => { setSubdomain(e.target.value); setSubdomainManuallyEdited(true); }} />
                    <span className="truncate text-sm text-muted-foreground">.{domain}</span>
                  </div>
                </div>
              </div>

              {storageLocations.length > 1 && (
                <div className="space-y-2">
                  <Label>{translateInterface("ma59e289477fe")}</Label>
                  <p className="text-xs text-muted-foreground">{translateInterface("mb610c62d2252")}</p>
                  <Select value={storagePool} onValueChange={setStoragePool} disabled={storageLoading}>
                    <SelectTrigger aria-label={translateInterface("ma59e289477fe")}>
                      <SelectValue placeholder={translateInterface("mcaece0c6a771")} />
                    </SelectTrigger>
                    <SelectContent>
                      {storageLocations.map((location) => (
                        <SelectItem key={location.id} value={location.id}>{location.name} · {formatBytes(location.availableBytes)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button type="button" variant="ghost" size="sm" className="h-auto px-0 text-primary hover:bg-transparent hover:text-primary/80"
                    onClick={() => setShowStorageAdvanced((value) => !value)}>
                    {showStorageAdvanced ? translateInterface("mdbde3782f540") : translateInterface("mf74b747f16b9")}
                  </Button>
                  {showStorageAdvanced && (
                    <div className="grid gap-3 sm:grid-cols-3">
                      {(['config', 'data', 'media'] as const).map((type) => (
                        <div key={type} className="space-y-1.5">
                          <Label htmlFor={`storage-${type}`} className="capitalize">{type}</Label>
                          <Select value={storagePlacements[type] || storagePool} onValueChange={(value) => setStoragePlacements((current) => ({ ...current, [type]: value }))}>
                            <SelectTrigger id={`storage-${type}`}><SelectValue /></SelectTrigger>
                            <SelectContent>
                              {storageLocations.map((location) => <SelectItem key={location.id} value={location.id}>{location.name}</SelectItem>)}
                            </SelectContent>
                          </Select>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {!existingAccess && (
                <div className="space-y-1.5">
                  <Label htmlFor="access-mode">{marketStore('install.accessLabel')}</Label>
                  <Select value={accessMode} onValueChange={(value) => setAccessMode(value === 'owner' ? 'owner' : 'all_users')}>
                    <SelectTrigger id="access-mode"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all_users">{marketStore('install.accessEveryone')}</SelectItem>
                      <SelectItem value="owner">{marketStore('install.accessOnlyMe')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">{marketStore('install.accessHint', { app: app.name })}</p>
                </div>
              )}

              {/* An away-from-home app always reaches its VPN service; its home network is its own switch, later. */}
              {!app.remoteAccess && (internetChoice || !app.lanAccess) && (
                <ul className="settings-group">
                  {internetChoice && row('internet', marketStore('devices.internet'), marketStore('devices.internetHint', { app: app.name }),
                    allowInternet, setAllowInternet)}
                  {!app.lanAccess && row('lan-access', marketStore('devices.lanAccess'),
                    lanAccessHint({ app: app.name, asks: false }), lanAccess, setLanAccess)}
                </ul>
              )}

              {!isDirectEntry && setupFiles.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-sm font-medium">{translateInterface("m8977bde3d0f7")}</p>
                  <p className="text-xs text-muted-foreground">{translateInterface("m41a1b4787986")}</p>
                  <ul className="space-y-1 rounded-lg border bg-muted/30 p-3 text-sm">
                    {setupFiles.map((setup) => (
                      <li key={setup.name} className="flex items-center justify-between gap-3">
                        <span className="font-mono text-xs">{setup.name}</span>
                        <span className="text-muted-foreground">{setupPurpose(setup.for)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </details>
        </form>

        <div className="flex shrink-0 gap-2 border-t px-5 py-3.5 pb-[max(.875rem,env(safe-area-inset-bottom))] sm:justify-end">
          <Button type="button" variant="outline" className="flex-1 rounded-full sm:flex-none" onClick={onClose}>{tc('cancel')}</Button>
          <Button type="submit" form="install-form" className="flex-1 rounded-full px-6 sm:flex-none" disabled={installDisabled || blockedByRetained || foldersRefused}>
            {t('install')}
          </Button>
        </div>
      </div>
    </div>
  );
}

