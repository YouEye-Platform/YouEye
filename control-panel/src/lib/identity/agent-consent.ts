import { createTranslator } from 'next-intl';
import english from '../../../messages/en.json';
import { mergeMessages } from '../../../../shared/message-catalog';
import { localeDirection, resolvePreferredLocale } from '@/i18n/config';
import { getUserLanguage } from '@/i18n/user-language';
import { settingsService } from '@/lib/settings';
import { identityFaviconLinks } from './favicon';
import { submitOnceScript } from './submit-once';
import { AGENT_SCOPE, agentReturnAddress } from './agents';
import { AGENT_TIMELINE_HOURS, type AgentTimelineMode } from '../../../../shared/agent-timeline-seal';

/** The lifetimes of "for a while", as their message keys. */
export const AGENT_TIMELINE_HOUR_LABELS: Record<number, string> = { 1: 'timelineForHour', 24: 'timelineForDay', 168: 'timelineForWeek', 720: 'timelineFor30Days' };

/** What a refusal of the person's timeline choice says (message keys). */
export const AGENT_TIMELINE_ERRORS: Record<string, string> = {
  timeline_pin: 'timelineErrorPin', timeline_pin_missing: 'timelineErrorPinMissing', timeline_wait: 'timelineErrorWait',
  timeline_no_pin: 'timelineErrorNoPin', timeline_unavailable: 'timelineErrorUnavailable', timeline_choice: 'timelineErrorChoice',
};

/** The timeline entries part of the consent page. */
export interface ConsentTimeline {
  /** Whether the person has a timeline PIN; null when the dashboard did not say. */
  pinSet: boolean | null;
  /** What the agent may read of the entries now (a repeat consent). */
  current: { mode: AgentTimelineMode; expiresAt: string | null } | null;
  /** After a refused answer: ticked again, the mode chosen, and what went wrong (a code of AGENT_TIMELINE_ERRORS). */
  entries?: boolean;
  mode?: AgentTimelineMode;
  hours?: number | null;
  error?: string | null;
}

/**
 * YouEye ID's consent page for an AI agent (Settings design "Keys and access", option A): the YouEye ID card with a
 * tick box per thing the agent may do. What the agent asked for is ticked; what only an admin may grant sits apart,
 * explained and unticked. Below them, the apps it may use as the person (lib/identity/agent-apps.ts): a tick per app
 * (search and read), and "also make changes" where the app offers it; none is ticked unless the person gave it before.
 * Under the timeline, "also read the entries": the person's timeline PIN, typed once, and for how long (one read, a
 * set time, until they take it back), with plain words that the agent's AI service sees what it reads
 * (lib/identity/agent-timeline.ts). The agent's name is its own claim, and the page says so.
 */

type Translate = (key: string, values?: Record<string, string>) => string;

/** The agentAccess messages in the person's language (then the box's, then English). */
export async function agentAccessTranslator(userId: string | null): Promise<{ locale: string; t: Translate }> {
  const [raw, userLanguage] = await Promise.all([
    settingsService.getRaw().catch(() => null),
    userId ? getUserLanguage(userId).catch(() => null) : Promise.resolve(null),
  ]);
  const locale = resolvePreferredLocale(userLanguage, raw?.language);
  const selected = locale === 'en' ? english : (await import(`../../../messages/${locale}.json`)).default;
  const merged = mergeMessages(english, selected) as typeof english;
  const t = createTranslator({ locale, messages: { agentAccess: merged.agentAccess }, namespace: 'agentAccess' });
  return { locale, t: (key, values) => t(key as Parameters<typeof t>[0], values) };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The words for a scope on the consent page and in Settings (message keys). */
export const AGENT_SCOPE_LABELS: Record<string, { title: string; detail?: string }> = {
  [AGENT_SCOPE.appsRead]: { title: 'scopeAppsRead' },
  [AGENT_SCOPE.notificationsRead]: { title: 'scopeNotificationsRead' },
  [AGENT_SCOPE.timelineRead]: { title: 'scopeTimelineRead', detail: 'scopeTimelineReadDetail' },
  [AGENT_SCOPE.boxManage]: { title: 'scopeBoxManage', detail: 'scopeBoxManageDetail' },
};

function initials(label: string): string {
  const parts = label.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

export async function agentConsentPage(params: {
  agentName: string;
  user: { id: string; name?: string | null; username: string; email?: string | null };
  /** Scopes the person may grant, everyone's first. */
  offered: string[];
  /** Offered to admins only, apart; ticked only on the page that comes back after they ticked it (`ticked`). */
  powerful: string[];
  /** Ticked when the page opens (never one of `powerful`), or as the person left them after a refused answer. */
  ticked: string[];
  /** The form's action (this route with the agent's query). */
  action: string;
  /** The registered return address the answer goes to (shown as a program on this computer or an app's scheme). */
  redirectUri: string;
  siteName: string;
  /** The apps the person may let the agent use as them (`change`: the app offers changes too). */
  apps?: { id: string; name: string; change: boolean }[];
  /** What the agent was given in each app before (a repeat consent): ticked when the page opens. */
  appsTicked?: Record<string, 'read' | 'change'>;
  timeline?: ConsentTimeline;
  /** 400 when the page comes back after a refused answer. */
  status?: number;
}): Promise<Response> {
  const { locale, t } = await agentAccessTranslator(params.user.id);
  const agent = params.agentName;
  const label = params.user.name || params.user.username;
  const timeline = params.timeline ?? { pinSet: null, current: null };
  const row = (scope: string, checked: boolean) => {
    const copy = AGENT_SCOPE_LABELS[scope] ?? { title: '' };
    const title = copy.title ? t(copy.title) : scope;
    const label = `<label class="scope">
      <input type="checkbox" name="scope" value="${escapeHtml(scope)}"${checked ? ' checked' : ''} />
      <span class="box" aria-hidden="true"></span>
      <span><strong>${escapeHtml(title)}</strong>${copy.detail ? `<small>${escapeHtml(t(copy.detail))}</small>` : ''}</span>
    </label>`;
    return scope === AGENT_SCOPE.timelineRead ? `<div class="timeline">${label}${entriesPart(timeline, agent, t)}</div>` : label;
  };
  const ticked = new Set(params.ticked);
  const back = agentReturnAddress(params.redirectUri);
  const returns = t(back.kind === 'computer' ? 'consentReturnsComputer' : 'consentReturnsApp', { address: back.address });
  const everyday = params.offered.map(scope => row(scope, ticked.has(scope))).join('');
  const given = params.appsTicked ?? {};
  const appRow = (app: { id: string; name: string; change: boolean }) => {
    const id = escapeHtml(app.id);
    return `<div class="app">
      <input type="hidden" name="shown-app" value="${id}" />
      <label class="scope">
        <input type="checkbox" name="app" value="${id}"${given[app.id] ? ' checked' : ''} />
        <span class="box" aria-hidden="true"></span>
        <span><strong>${escapeHtml(app.name)}</strong><small>${escapeHtml(t('consentAppRead'))}</small></span>
      </label>${app.change ? `
      <label class="scope change">
        <input type="checkbox" name="app-change" value="${id}"${given[app.id] === 'change' ? ' checked' : ''} />
        <span class="box" aria-hidden="true"></span>
        <span><strong>${escapeHtml(t('consentAppChange'))}</strong><small>${escapeHtml(t('consentAppChangeDetail', { app: app.name }))}</small></span>
      </label>` : ''}
    </div>`;
  };
  const apps = params.apps?.length
    ? `<p class="may">${escapeHtml(t('consentApps', { agent }))}</p>
      <p class="claim apps-detail">${escapeHtml(t('consentAppsDetail', { agent }))}</p>
      <div class="scopes">${params.apps.map(appRow).join('')}</div>`
    : '';
  const powerful = params.powerful.length
    ? `<section class="powerful"><p class="tag">${escapeHtml(t('consentPowerful'))}</p>${params.powerful.map(scope => row(scope, ticked.has(scope))).join('')}</section>`
    : '';
  return new Response(`<!doctype html>
<html lang="${escapeHtml(locale)}" dir="${localeDirection(locale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="same-origin" />
  ${identityFaviconLinks()}
  <title>${escapeHtml(t('consentTitle', { agent }))}</title>
  <style>
@font-face{font-family:"YouEye Plex Sans";src:url("/onboarding-fonts/IBMPlexSans-Regular.woff2") format("woff2");font-weight:400 500;font-display:swap}@font-face{font-family:"YouEye Plex Sans";src:url("/onboarding-fonts/IBMPlexSans-SemiBold.woff2") format("woff2");font-weight:600 900;font-display:swap}
    :root {
      color-scheme: light dark;
      font-family: "YouEye Plex Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --bg: #f1f4f5; --surface: #ffffff; --border: #dce2e6; --border-strong: #c5ced4;
      --text: #242a30; --muted: #5e6b75; --accent: #2c617f; --accent-hover: #234f68; --on-accent: #ffffff;
      --accent-soft: #eef3f6; --warn: #8a4b0f; --warn-soft: #fdf3e7;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #11171b; --surface: #191f24; --border: #3a454e; --border-strong: #4a5661;
        --text: #e9eff2; --muted: #afbbc4; --accent: #a8d3eb; --accent-hover: #c2e1f2; --on-accent: #163043;
        --accent-soft: #22313a; --warn: #f2c08a; --warn-soft: #2e2418;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; color: var(--text); background: var(--bg); }
    main { width: min(520px, 100%); border: 1px solid var(--border); border-radius: 8px; background: var(--surface); padding: 28px; }
    .site { text-align: center; font-size: 15px; font-weight: 600; margin-bottom: 14px; }
    h1 { margin: 0 0 8px; font-size: 19px; font-weight: 600; line-height: 1.2; text-align: center; }
    p { margin: 0; color: var(--muted); line-height: 1.45; font-size: 14px; }
    .lead { text-align: center; margin-bottom: 18px; }
    .account { display: flex; align-items: center; gap: 10px; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-bottom: 18px; }
    .avatar { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); font-size: 13px; font-weight: 700; flex: 0 0 auto; }
    .account strong { display: block; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .account span { display: block; color: var(--muted); font-size: 12px; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .account > div:last-child { min-width: 0; }
    .may { color: var(--text); font-weight: 600; font-size: 13px; margin-bottom: 8px; }
    .scopes { display: grid; gap: 8px; margin-bottom: 18px; }
    .scope { display: grid; grid-template-columns: auto 1fr; gap: 10px; align-items: start; border: 1px solid var(--border); border-radius: 8px; padding: 11px 12px; cursor: pointer; }
    .scope input { position: absolute; opacity: 0; pointer-events: none; }
    .box { width: 18px; height: 18px; margin-top: 1px; border-radius: 4px; border: 1.5px solid var(--border-strong); display: grid; place-items: center; }
    .scope input:checked + .box { background: var(--accent); border-color: var(--accent); }
    .scope input:checked + .box::after { content: ""; width: 9px; height: 5px; border: 2px solid var(--on-accent); border-top: 0; border-right: 0; transform: translateY(-1px) rotate(-45deg); }
    .scope input:focus-visible + .box { outline: 2px solid var(--accent); outline-offset: 2px; }
    .scope strong { display: block; font-size: 14px; font-weight: 600; }
    .scope small { display: block; margin-top: 3px; color: var(--muted); font-size: 12px; line-height: 1.35; }
    .app { display: grid; gap: 6px; }
    .app .change { margin-left: 28px; }
    .app:has(input[name="app"]:not(:checked)) .change { display: none; }
    .timeline { display: grid; gap: 6px; }
    .timeline .entries { margin-left: 28px; display: grid; gap: 6px; }
    .timeline:has(input[name="scope"]:not(:checked)) .entries { display: none; }
    .entries-body { display: grid; gap: 10px; border-top: 1px solid var(--border); margin-top: 4px; padding-top: 12px; }
    .entries:has(input[name="timeline-entries"]:not(:checked)) .entries-body { display: none; }
    .entries-body p { font-size: 13px; }
    .entries-body .seen { color: var(--warn); }
    .field { display: grid; gap: 4px; font-size: 13px; font-weight: 600; }
    .field input[type="password"], .field select { height: 40px; border: 1px solid var(--border-strong); border-radius: 6px; padding: 0 10px; font: inherit; font-weight: 400; color: var(--text); background: var(--surface); }
    .modes { display: grid; gap: 6px; border: 0; margin: 0; padding: 0; }
    .modes legend { font-size: 13px; font-weight: 600; margin-bottom: 4px; padding: 0; }
    .mode { display: grid; grid-template-columns: auto 1fr; gap: 8px; align-items: start; font-size: 13px; cursor: pointer; }
    .mode input { margin: 2px 0 0; accent-color: var(--accent); width: 16px; height: 16px; }
    .mode small { display: block; color: var(--muted); font-size: 12px; margin-top: 2px; }
    .hours { margin-left: 24px; }
    .modes:has(input[value="expires"]:not(:checked)) .hours { display: none; }
    .problem { color: var(--warn); font-weight: 600; }
    .apps-detail { margin: -4px 0 8px; }
    .powerful { display: grid; gap: 8px; margin-bottom: 18px; padding: 12px; border-radius: 8px; background: var(--warn-soft); }
    .powerful .tag { color: var(--warn); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
    .powerful .scope { background: var(--surface); }
    .claim { font-size: 13px; margin-bottom: 18px; }
    .claim + .returns { margin-top: -10px; }
    .actions { display: flex; gap: 10px; }
    button { height: 44px; border-radius: 8px; font: inherit; font-weight: 600; cursor: pointer; padding: 0 16px; }
    .approve { border: 0; background: var(--accent); color: var(--on-accent); flex: 1 0 auto; }
    .approve:hover { background: var(--accent-hover); }
    .deny { border: 1px solid var(--border-strong); background: var(--surface); color: var(--text); }
    button[disabled] { cursor: wait; opacity: .82; }
    .pending { margin-top: 14px; font-size: 13px; text-align: center; }
    .pending[hidden] { display: none; }
    @media (max-width: 460px) { main { padding: 18px; } .actions { flex-direction: column-reverse; } }
  </style>
</head>
<body>
  <main>
    <div class="site">${escapeHtml(params.siteName)}</div>
    <h1>${escapeHtml(t('consentTitle', { agent }))}</h1>
    <p class="lead">${escapeHtml(t('consentUntick'))}</p>
    <div class="account">
      <div class="avatar">${escapeHtml(initials(label))}</div>
      <div><strong>${escapeHtml(label)}</strong><span>${escapeHtml(params.user.email || params.user.username)}</span></div>
    </div>
    <form method="post" id="agent-consent" action="${escapeHtml(params.action)}">
      <p class="may">${escapeHtml(t('consentMay', { agent }))}</p>
      <div class="scopes">${everyday}</div>
      ${apps}
      ${powerful}
      <p class="claim">${escapeHtml(t('consentNameClaim', { agent }))}</p>
      <p class="claim returns">${escapeHtml(returns)}</p>
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">${escapeHtml(t('consentCancel'))}</button>
        <button class="approve" type="submit" name="decision" value="approve" data-pending-text="${escapeHtml(t('consentPending', { agent }))}">${escapeHtml(t('consentAllow'))}</button>
      </div>
      <p class="pending" role="status" hidden>${escapeHtml(t('consentPending', { agent }))}</p>
    </form>
  </main>
  <script>${submitOnceScript('agent-consent')}</script>
</body>
</html>`, {
    status: params.status ?? 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // The page is never framed: a framed consent could be clicked through.
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
    },
  });
}

/**
 * "Also read the entries", under the timeline tick: the PIN typed once and for how long. The plain words say that the
 * agent's AI service sees every entry it reads, and that every read shows in its activity. Without a timeline PIN
 * there is nothing to give yet, and the page says where to set one.
 */
function entriesPart(timeline: ConsentTimeline, agent: string, t: Translate): string {
  const now = timeline.current
    ? `<p>${escapeHtml(t('consentEntriesNow', { agent }))}</p>`
    : '';
  const problem = timeline.error && AGENT_TIMELINE_ERRORS[timeline.error]
    ? `<p class="problem" role="alert">${escapeHtml(t(AGENT_TIMELINE_ERRORS[timeline.error]))}</p>`
    : '';
  if (timeline.pinSet === false) {
    // Also after Allow: the PIN went between showing the page and the answer, so the refusal is said here too.
    return `<div class="entries">${problem}<p class="claim">${escapeHtml(t('consentEntriesNoPin'))}</p>${now}</div>`;
  }
  const mode = timeline.mode ?? 'once';
  const hours = timeline.hours && AGENT_TIMELINE_HOURS.includes(timeline.hours) ? timeline.hours : 24;
  const radio = (value: AgentTimelineMode, title: string, detail: string, extra = '') => `<label class="mode">
        <input type="radio" name="timeline-mode" value="${value}"${mode === value ? ' checked' : ''} />
        <span>${escapeHtml(t(title))}<small>${escapeHtml(t(detail))}</small></span>
      </label>${extra}`;
  const select = `<label class="field hours">
        <select name="timeline-hours" aria-label="${escapeHtml(t('timelineHowLong'))}">${AGENT_TIMELINE_HOURS.map(value =>
    `<option value="${value}"${value === hours ? ' selected' : ''}>${escapeHtml(t(AGENT_TIMELINE_HOUR_LABELS[value]))}</option>`).join('')}</select>
      </label>`;
  return `<div class="entries">
      <label class="scope">
        <input type="checkbox" name="timeline-entries" value="1"${timeline.entries ? ' checked' : ''} />
        <span class="box" aria-hidden="true"></span>
        <span><strong>${escapeHtml(t('consentEntries'))}</strong><small>${escapeHtml(t('consentEntriesDetail'))}</small></span>
      </label>
      <div class="entries-body">
        <p class="seen">${escapeHtml(t('consentEntriesSeen', { agent }))}</p>
        ${problem}
        <label class="field">${escapeHtml(t('timelinePin'))}
          <input type="password" name="timeline-pin" autocomplete="off" maxlength="1024" />
        </label>
        <fieldset class="modes">
          <legend>${escapeHtml(t('timelineHowLong'))}</legend>
          ${radio('once', 'timelineModeOnce', 'timelineModeOnceDetail')}
          ${radio('expires', 'timelineModeExpires', 'timelineModeExpiresDetail', select)}
          ${radio('always', 'timelineModeAlways', 'timelineModeAlwaysDetail')}
        </fieldset>
      </div>
      ${now}
    </div>`;
}
