'use client';



import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { groupClass, selectClass } from '@/components/settings-shell/app-section';
import { UNREAD, useLostAnswer, useReads, useWhileWaiting } from '@/components/settings-shell/section-reads';
import { authenticatedFetch } from '@/lib/api-client';
import { accessAfterPowerChange, accessSwitchState, entryChoices, gateBypassMethodsLabel, gateOnlyMessageKey, putOnlyUsers, type GateOnlyReason } from '@/lib/market/public-access';
import type { GateBypassEntry } from '@/lib/admission/gate-bypass';
import type { AdmissionPolicy, ResourceOwnership } from '../../../../shared/admission';

interface AccessData {
  policy: AdmissionPolicy | null;
  reconciliation: 'applied' | 'pending';
  /** Set when "Only <site> users" must stay on, with the reason. */
  gateOnly?: GateOnlyReason | null;
  /** The paths the gate lets through on the app's own key (manifest `gate_bypass:`), read-only. */
  gateBypass?: GateBypassEntry[];
  host?: string | null;
  /** Every web address of the app (its own and its other ones). */
  hosts?: string[];
  youEyeSignIn?: boolean;
  /** The app offers "Sign in with YouEye (its own login off)" (manifest `gate_bypass:`): whether it is on. */
  youeyeSignInOnly?: { on: boolean } | null;
  siteName?: string;
  users: Array<{ id: string; label: string; username: string; active: boolean }>;
  groups: Array<{ id: string; label: string; key: string }>;
  resources: Array<{ resourceId: string; declaration: ResourceOwnership; state: string }>;
}

/** Whose data the app keeps in use (not set aside). */
function dataOwners(data: AccessData) {
  return [...new Set(data.resources.filter(r => r.state === 'active' || r.state === 'retained')
    .map(r => r.declaration.identityUserId || r.declaration.ownerId))];
}

/** How long the switch waits for public access to be applied before it offers to try again. */
const OPENING_WAIT_MS = 30_000;

export function AppAccessSettings({ appId, appName, again = 0, onSignInChanged }: {
  appId: string; appName?: string;
  /** Changes when the app was started, stopped or restarted, or the tab was opened: read again then. */
  again?: number;
  /** "Sign in with YouEye" was switched: the app's own login is on or off now. */
  onSignInChanged?: () => void;
}) {
  const translateInterface = useInterfaceTranslations("interface");
  const marketStore = useInterfaceTranslations("marketStore");
  const settingsApps = useInterfaceTranslations("settingsApps");

  const [data, setData] = useState<AccessData | null>(null);
  const [draft, setDraft] = useState<AdmissionPolicy | null>(null);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [pendingPublic, setPendingPublic] = useState<boolean | null>(null);
  // Public access is saved and not applied for longer than one waits for it.
  const [slowToOpen, setSlowToOpen] = useState(false);
  // The switch's last request, so "Try again" repeats it (opening, or closing).
  const [lastOnlyUsers, setLastOnlyUsers] = useState<boolean | null>(null);
  const [attempt, setAttempt] = useState(0);
  // "Sign in with YouEye": the value on its way (the app restarts).
  const [signInSwitching, setSignInSwitching] = useState<boolean | null>(null);
  const url = `/api/market/apps/${encodeURIComponent(appId)}/access`;
  const load = async () => {
    const response = await authenticatedFetch(url);
    if (!response.ok) throw new Error(response.status === 403 ? translateInterface("mf1e67275e7de") : translateInterface("m2c7d5f3825cc"));
    return await response.json() as AccessData;
  };
  const reads = useReads();
  const [change, { errors, unsure }] = useLostAnswer<AccessData>();
  const { onlyUsers: switchFailed = '', signIn: signInError = '', ...saveErrors } = errors;
  const error = Object.values(saveErrors).at(-1) || loadError;
  const form = useRef({ data, draft });
  // Saves of who may enter that failed, and that the box may still have made (`entryChoices`, the last one last).
  const saves = useRef<string[]>([]);
  // The revision each change was sent for: the box makes none for an older one than it has.
  const sentFor = useRef(new Map<string, number>());
  // The revision with which the form last showed somebody else's choice instead of this person's.
  const theirs = useRef(0);
  useEffect(() => { form.current = { data, draft }; }, [data, draft]);
  // Who may enter, once saved, is not taken back by the box: what differs later is somebody else's change.
  const onceMade = (made: (now: AccessData) => boolean) => {
    let was = false;
    return (now: AccessData) => (was ||= made(now));
  };
  // What the box has now; choices not saved yet stay, unless somebody else changed who may enter.
  const take = (current: AccessData) => {
    const next = accessAfterPowerChange(form.current, current, saves.current);
    const shown = form.current.data?.policy;
    if (shown && current.policy && current.policy.revision > shown.revision && next.draft === current.policy) theirs.current = current.policy.revision;
    // (Each was for the revision shown then: past it, none can be made any more.)
    if ((current.policy?.revision ?? 0) > (form.current.data?.policy?.revision ?? 0)) saves.current = [];
    form.current = next;
    setData(next.data);
    setDraft(next.draft);
  };
  // Read again; a read that fails is said only while nothing is shown.
  const readAgain = () => {
    const read = reads.begin();
    return load().then(current => {
      if (!read.counts()) return;
      if (!form.current.data) setLoadError('');
      take(current);
      change.seen(current);
      sentFor.current.forEach((revision, key) => {
        if ((current.policy?.revision ?? 0) > revision) change.tooLate(key, key === 'save' && theirs.current > revision);
      });
    }).catch(err => { if (read.failed() && !form.current.data) setLoadError(err.message); });
  };
  useEffect(() => { void readAgain(); }, [url, again, reads]);
  useWhileWaiting(((!data && !!loadError) || unsure) && !saving && pendingPublic === null && signInSwitching === null, readAgain, { ...UNREAD, again });
  // A change that is saved but not applied: the box applies it by itself, so ask until it has.
  useWhileWaiting(data?.reconciliation === 'pending' && !saving && pendingPublic === null && signInSwitching === null, readAgain,
    { every: 2000, times: 15, again: attempt + again });
  const waitingForOpen = data?.policy?.publicAccess === true && data.reconciliation !== 'applied';
  useEffect(() => {
    if (!waitingForOpen) return;
    const timer = setTimeout(() => setSlowToOpen(true), OPENING_WAIT_MS);
    return () => { clearTimeout(timer); setSlowToOpen(false); };
  }, [waitingForOpen, attempt]);
  // What went wrong with the switch is no longer so once the box has what was asked for.
  const switched = data?.reconciliation === 'applied' && data.policy?.publicAccess === !lastOnlyUsers;
  const switchError = (!switched && switchFailed) || (waitingForOpen && slowToOpen ? settingsApps("access.stillPending") : '');
  const save = async (disposition?: string) => {
    if (!draft || !data?.policy) return;
    const key = disposition ? `aside ${disposition}` : 'save';
    setSaving(true); setLoadError('');
    change.begin(key);
    sentFor.current.set(key, data.policy.revision);
    let response: Response | null = null;
    try {
      response = await authenticatedFetch(url, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(disposition
          ? { action: 'retain_quarantined', principalId: disposition, expectedRevision: data.policy.revision }
          // The switch alone opens or closes the app; saving who may enter keeps it as it is.
          : { policy: { ...draft, publicAccess: data.policy.publicAccess }, expectedRevision: data.policy.revision }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || translateInterface("m9c6efb45910a"));
      reads.changed();
      if (disposition) take(result);
      else { saves.current = []; setData(result); setDraft(result.policy); }
    } catch (err) {
      // (A policy changed elsewhere is what the next save starts from.)
      if (!disposition && form.current.data?.policy?.revision === data.policy.revision) saves.current.push(entryChoices(draft));
      change.failed({ key, error: translateInterface("m9c6efb45910a"), answer: response,
        made: onceMade(now => disposition ? !dataOwners(now).includes(disposition) : !!now.policy && entryChoices(now.policy) === entryChoices(draft)) });
      await readAgain();
    }
    finally { setSaving(false); }
  };
  // The switch saves at once: off asks for public access, on closes the app to the policy's people again. A retry
  // reads the policy again first, so a revision conflict resolves instead of repeating.
  const setOnlyUsers = async (onlyUsers: boolean, retry = false) => {
    if (!data?.policy) return;
    setPendingPublic(!onlyUsers); setLastOnlyUsers(onlyUsers); setAttempt(count => count + 1);
    change.begin('onlyUsers');
    let response: Response | null = null;
    try {
      const result = await putOnlyUsers({
        load,
        put: async (body) => {
          sentFor.current.set('onlyUsers', body.expectedRevision);
          response = await authenticatedFetch(url, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          });
          const answer = await response.json();
          if (!response.ok) throw new Error(answer.error || translateInterface("m9c6efb45910a"));
          return answer as AccessData;
        },
      }, data, onlyUsers, retry);
      reads.changed();
      take(result);
    } catch (err) {
      // Whether the app is open to everyone is what the box says.
      change.failed({ key: 'onlyUsers', error: err instanceof Error ? err.message : translateInterface("m9c6efb45910a"), answer: response,
        made: onceMade(now => now.policy?.publicAccess === !onlyUsers) });
      await readAgain();
    } finally { setPendingPublic(null); }
  };
  // The switch renders the app again and restarts it; the gate follows on the server (closed while it is on).
  const setYouEyeSignIn = async (on: boolean) => {
    setSignInSwitching(on);
    change.begin('signIn');
    let response: Response | null = null;
    try {
      response = await authenticatedFetch(url, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'youeye_sign_in', on }),
      });
      const answer = await response.json();
      if (!response.ok) throw new Error(answer.error || translateInterface("m9c6efb45910a"));
      reads.changed();
      take(answer);
    } catch (err) {
      // A switch that failed half way (the gate closed, the restart failed) changed what the box has: show that.
      change.failed({ key: 'signIn', error: err instanceof Error ? err.message : translateInterface("m9c6efb45910a"), answer: response,
        made: now => now.youeyeSignInOnly?.on === on, turned: () => onSignInChanged?.() });
      await readAgain();
    } finally { setSignInSwitching(null); onSignInChanged?.(); }
  };
  const toggle = (field: 'userIds' | 'groupIds', id: string) => {
    if (draft) setDraft({ ...draft, [field]: draft[field].includes(id)
      ? draft[field].filter(value => value !== id) : [...draft[field], id] });
  };
  const person = (id: string) => {
    const user = data?.users.find(u => u.id === id);
    return user ? `${user.label} (${user.username})` : id;
  };
  const checkRow = "flex min-h-9 items-start gap-2.5 py-1.5 text-sm pointer-coarse:min-h-11 pointer-coarse:py-2.5";
  const hint = "text-[13px] leading-relaxed text-muted-foreground";
  // No heading or frame of its own: the app's page gives this its "Who can use it" section.
  return <div className="min-w-0 space-y-3">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!error && !data && <p className="text-sm text-muted-foreground">{translateInterface("me660622f8a04")}</p>}
    {data && !draft && <p className="text-sm text-muted-foreground">{translateInterface("m0a2c07dac954")}</p>}
    {draft && data && <div className={groupClass}>
      <div className="space-y-5 p-4">
        {data.youeyeSignInOnly && (() => {
          const site = data.siteName || 'YouEye';
          const app = appName || appId;
          const on = signInSwitching ?? data.youeyeSignInOnly.on;
          const label = marketStore('install.youeyeSignIn', { site });
          return <div className="flex min-w-0 items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{label}</p>
              <p className={`${hint} mt-0.5`}>{marketStore(on ? 'install.youeyeSignInOn' : 'install.youeyeSignInOff', { app, site })}</p>
              {signInSwitching !== null && <p role="status" className="mt-1 inline-flex items-center gap-1.5 text-[13px]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />{settingsApps('access.youeyeSignInSwitching', { app })}</p>}
              {signInError && <p role="alert" className="mt-1 text-[13px] text-destructive">
                {settingsApps('access.youeyeSignInFailed', { app, error: signInError })}</p>}
            </div>
            <Switch className="shrink-0" checked={on} aria-label={label}
              disabled={saving || signInSwitching !== null || pendingPublic !== null || !['ready','quarantined'].includes(draft.state)}
              onCheckedChange={(checked) => void setYouEyeSignIn(checked)} />
          </div>;
        })()}
        {(() => {
          const state = accessSwitchState(data, pendingPublic);
          const site = data.siteName || 'YouEye';
          const app = appName || appId;
          const hintText = state.locked
            ? marketStore(gateOnlyMessageKey(data.gateOnly), { app, site })
            : state.onlyUsers
              ? settingsApps("access.onlyUsersOn")
              : `${marketStore('install.onlyUsersOff', { app, host: data.hosts?.length ? data.hosts.join(', ') : data.host || app })}${data.youEyeSignIn ? ` ${marketStore('install.onlyUsersOffSignIn', { site })}` : ''}`;
          const label = translateInterface("mc664ff9c2740", { site });
          return <div className="flex min-w-0 items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{label}</p>
              <p className={`${hint} mt-0.5`}>{hintText}</p>
              {/* Every web address the app answers at (its other ones, `routes:`), whatever the switch: the hint lists them
                  only when the app opens without sign-in. */}
              {(data.hosts?.length ?? 0) > 1 && (state.locked || state.onlyUsers) && <p className={`${hint} mt-0.5 [overflow-wrap:anywhere]`}>
                {settingsApps('access.addresses', { app, hosts: (data.hosts ?? []).join(', ') })}</p>}
              {/* An app that signs in with YouEye only: the paths its phone apps and other servers reach with its own key. */}
              {data.youeyeSignInOnly?.on && (data.gateBypass?.length ?? 0) > 0 && <div className="mt-2 min-w-0">
                <p className="text-[13px] font-medium text-foreground">{settingsApps('access.bypassTitle')}</p>
                <p className={hint}>{settingsApps('access.bypassHint', { app, site })}</p>
                <ul className="mt-1 space-y-1">
                  {(data.gateBypass ?? []).map((entry, index) => <li key={index} className={`${hint} [overflow-wrap:anywhere]`}>
                    <span className="font-mono text-foreground">{entry.paths.join(', ')}</span>
                    {' '}<span className="tabular-nums">({gateBypassMethodsLabel(entry.methods) ?? settingsApps('access.bypassAllMethods')})</span>
                    <span className="block">{entry.why}</span>
                  </li>)}
                </ul>
              </div>}
              {state.opening && !switchError && <p role="status" className="mt-1 inline-flex items-center gap-1.5 text-[13px]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />{settingsApps("access.opening")}</p>}
              {switchError && <div role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-destructive">
                <span className="min-w-0">{lastOnlyUsers === true
                  ? `${translateInterface("m9c6efb45910a")} ${switchError}` : settingsApps("access.notOpen", { app, error: switchError })}</span>
                {pendingPublic === null && <Button type="button" variant="outline" size="sm" className="h-7"
                  onClick={() => void setOnlyUsers(lastOnlyUsers ?? false, true)}>{settingsApps("access.retry")}</Button>}
              </div>}
            </div>
            <Switch className="shrink-0" checked={state.onlyUsers} aria-label={label}
              disabled={saving || pendingPublic !== null || signInSwitching !== null || state.locked || !['ready','quarantined'].includes(draft.state)}
              onCheckedChange={(checked) => void setOnlyUsers(checked)} />
          </div>;
        })()}
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block min-w-0 space-y-1.5 text-sm">
            <span className="font-medium">{translateInterface("m62fcd34b0c77")}</span>
            <select className={selectClass} value={draft.mode}
              disabled={saving} onChange={event => setDraft({ ...draft, mode: event.target.value as AdmissionPolicy['mode'] })}>
              <option value="owner">{translateInterface("m55a834c80aa9")}</option><option value="all_users">{translateInterface("m25198fab2c0e")}</option>
              <option value="groups">{translateInterface("m060a3e3bd53a")}</option><option value="users">{translateInterface("m682e39d68f55")}</option>
            </select>
            {accessSwitchState(data, pendingPublic).publicWhoHint && <span className={`${hint} block`}>{settingsApps('access.whoPublic', { app: appName || appId, site: data.siteName || 'YouEye' })}</span>}
            {/* Signing in with YouEye only, the app has one account: everyone let in is its administrator. */}
            {data.youeyeSignInOnly?.on && draft.mode !== 'owner' && <span className={`${hint} block`}>
              {marketStore('install.youeyeSignInAdmins', { app: appName || appId, site: data.siteName || 'YouEye' })}</span>}
          </label>
          <label className="block min-w-0 space-y-1.5 text-sm">
            <span className="font-medium">{translateInterface("m7e00070b3601")}</span>
            <select className={selectClass} value={draft.ownerId}
              disabled={saving} onChange={event => setDraft({ ...draft, ownerId: event.target.value })}>
              {/* The owner it has is there also when deactivated, so the list never shows somebody else as chosen. */}
              {data.users.filter(user => user.active || user.id === data.policy?.ownerId || user.id === draft.ownerId).map(user =>
                <option key={user.id} value={user.id}>{user.label} ({user.username}){user.active ? '' : translateInterface("m78a523a3e0ab")}</option>)}
            </select>
          </label>
        </div>
        {draft.mode === 'users' && <fieldset className="min-w-0"><legend className="text-sm font-medium">{translateInterface("m6b0cc904d081")}</legend>
          {data.users.filter(user => user.active).map(user => <label key={user.id} className={checkRow}>
            <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={draft.userIds.includes(user.id)} disabled={saving}
              onChange={() => toggle('userIds', user.id)} /><span className="min-w-0 [overflow-wrap:anywhere]">{user.label} ({user.username})</span>
          </label>)}
        </fieldset>}
        {draft.mode === 'groups' && <fieldset className="min-w-0"><legend className="text-sm font-medium">{translateInterface("m39bbb719fa2b")}</legend>
          {data.groups.map(group => <label key={group.id} className={checkRow}>
            <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={draft.groupIds.includes(group.id)} disabled={saving}
              onChange={() => toggle('groupIds', group.id)} /><span className="min-w-0 [overflow-wrap:anywhere]">{group.label}</span>
          </label>)}
        </fieldset>}
        <p className={hint}>{translateInterface("m60939096be4b")} {translateInterface("m71443c79e466")}</p>
        {/* The state line only when something is not settled yet. */}
        {(draft.state !== 'ready' || data.reconciliation !== 'applied') && (
          <p role="status" className="text-sm">{translateInterface("m6e5b0237b1e9", {state: draft.state, projection: data.reconciliation})}</p>
        )}
        {data.reconciliation === 'pending' && !accessSwitchState(data, pendingPublic).opening && <p role="status" className="text-sm">{translateInterface("mda07da60a224")}</p>}
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center">
          <Button type="button" className="shrink-0"
            disabled={saving || !['ready','quarantined'].includes(draft.state)} onClick={() => save()}>{saving ? translateInterface("m23e39291d613") : translateInterface("mbccae47f9f31")}</Button>
          <p className={`${hint} min-w-0`}>{translateInterface("m126bc29c343c")}</p>
        </div>
      </div>
      {/* What the app keeps, per person or shared, and keeping a person's data aside: details, opened on request. */}
      <details className="group min-w-0">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <span className="min-w-0 flex-1">{translateInterface("mc8337dc29bed")}</span>
          <span className="text-xs font-normal text-muted-foreground tabular-nums">{data.resources.length}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden />
        </summary>
        <div className="space-y-3 px-4 pb-4">
          {data.resources.length ? <ul className="divide-y text-sm">
            {data.resources.map(resource => {
              const owner = data.users.find(u => u.id === (resource.declaration.identityUserId || ''));
              return <li key={resource.resourceId} className="min-w-0 py-2">
                <p className="font-medium [overflow-wrap:anywhere]">{owner ? `${owner.label} (${owner.username})` : resource.resourceId}</p>
                <p className="text-xs text-muted-foreground">{resource.declaration.scope.replaceAll('_', ' ')} · {
                  resource.declaration.enforcement === 'app_native' ? translateInterface("mffbf105d59ad")
                  : resource.declaration.enforcement === 'platform' ? translateInterface("m4552adbd0475") : translateInterface("m48b31282fcdf")
                } · {resource.state}</p>
              </li>;
            })}
          </ul> : <p className="text-sm text-muted-foreground">{translateInterface("m0e2352ed721c")}</p>}
          {(() => {
            const owners = dataOwners(data);
            return owners.length > 0 && <div className="space-y-2">
              <p className={hint}>{translateInterface("me81dccf553c2")}</p>
              <div className="flex flex-wrap gap-2">
                {owners.map(id => <Button key={id} type="button" variant="outline" size="sm" className="h-auto min-h-8 whitespace-normal py-1.5 text-left" disabled={saving}
                  onClick={() => save(id)}>{translateInterface("m29c4d5bf895a", {user: person(id)})}</Button>)}
              </div>
            </div>;
          })()}
        </div>
      </details>
    </div>}
  </div>;
}
