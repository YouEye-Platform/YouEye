import { NextRequest, NextResponse } from 'next/server';
import { join } from 'node:path';
import { prepareDesign, renderSvg } from '@youeye/branding/server';
import { readFileSync } from 'fs';
import { getIdentityConfig } from '@/lib/identity/config';
import { createIdentitySession, getClient, verifyUser } from '@/lib/identity/store';
import { requestClientAddress } from '@/lib/auth/client-address';
import { beginSignInAttempt, signInRetryAfterSeconds, signInSucceeded } from '@/lib/identity/sign-in-limit';
import { createIdentityToken } from '@/lib/identity/tokens';
import { setIdentityCookie } from '@/lib/identity/http';
import { getIdentityProviderConfig } from '@/lib/identity/provider';
import { selectLoginReturnTo } from '@/lib/identity/login-return';
import type { IdentityConfig } from '@/lib/identity/config';
import { identitySearchParams } from '@/lib/identity/authorize-query';
import { listReadableInstalledApps } from '@/lib/market/metadata';
import { identityStandalone } from '@/lib/identity/standalone';
import { spineClient } from '@/lib/spine/client';
import { identityFaviconLinks } from '@/lib/identity/favicon';
import { submitOnceScript } from '@/lib/identity/submit-once';
import { isSameOriginFormPost } from '@/lib/identity/same-origin';
import { settingsService } from '@/lib/settings';
import { identityPageLanguage } from '@/lib/identity/page-language';
import { CONTAINER_DOMAIN } from '@/lib/market/constants';
import { CHARACTER_SHAPE_PRESETS, DEFAULT_STYLE, type SiteNameStyle } from '@/lib/wordart-presets';

const TOKEN_FILE_PATH = '/etc/youeye/ui-bridge-token';
const UI_BASE = `http://youeye-ui.${CONTAINER_DOMAIN}:3000`;
const CORE_CLIENT_IDS = new Set(['youeye-ui', 'youeye-control']);

let cachedBridgeToken: string | null = null;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeCss(value: unknown, fallback = ''): string {
  return typeof value === 'string' && !/[;{}<>]/.test(value) ? value : fallback;
}

function bridgeToken(): string | null {
  if (cachedBridgeToken) return cachedBridgeToken;
  try {
    cachedBridgeToken = readFileSync(TOKEN_FILE_PATH, 'utf-8').trim();
    return cachedBridgeToken || null;
  } catch (err) {
    console.warn('[identity-login] UI bridge token unavailable; falling back to Control Panel branding settings.', err);
    return null;
  }
}

const FONT_CSS_MAP: Record<string, string> = {
  Montserrat: '/fonts/montserrat.css',
  'Playfair Display': '/fonts/playfair-display.css',
  Inter: '/fonts/inter.css',
  Poppins: '/fonts/poppins.css',
  'Space Grotesk': '/fonts/space-grotesk.css',
  'JetBrains Mono': '/fonts/jetbrains-mono.css',
  Raleway: '/fonts/raleway.css',
  Caveat: '/fonts/caveat.css',
  Outfit: '/fonts/outfit.css',
  'Plus Jakarta Sans': '/fonts/plus-jakarta-sans.css',
  Lobster: '/fonts/lobster.css',
  'Permanent Marker': '/fonts/permanent-marker.css',
  Orbitron: '/fonts/orbitron.css',
  'Abril Fatface': '/fonts/abril-fatface.css',
  Pacifico: '/fonts/pacifico.css',
  Bungee: '/fonts/bungee.css',
  'Russo One': '/fonts/russo-one.css',
  Fredoka: '/fonts/fredoka.css',
  Satisfy: '/fonts/satisfy.css',
  Righteous: '/fonts/righteous.css',
  Bangers: '/fonts/bangers.css',
  'Bebas Neue': '/fonts/bebas-neue.css',
  'Dancing Script': '/fonts/dancing-script.css',
  Comfortaa: '/fonts/comfortaa.css',
  Oswald: '/fonts/oswald.css',
  'Titan One': '/fonts/titan-one.css',
  'Black Ops One': '/fonts/black-ops-one.css',
  Creepster: '/fonts/creepster.css',
  Monoton: '/fonts/monoton.css',
  'Press Start 2P': '/fonts/press-start-2p.css',
  Audiowide: '/fonts/audiowide.css',
  Cinzel: '/fonts/cinzel.css',
  'Great Vibes': '/fonts/great-vibes.css',
  Quicksand: '/fonts/quicksand.css',
  'Archivo Black': '/fonts/archivo-black.css',
};

function normalizeWordArt(value: unknown): SiteNameStyle {
  const style = value && typeof value === 'object'
    ? value as Partial<SiteNameStyle>
    : {};
  const gradient = style.gradient && typeof style.gradient === 'object'
    ? {
        enabled: Boolean(style.gradient.enabled),
        from: style.gradient.from || DEFAULT_STYLE.gradient?.from || '#111111',
        to: style.gradient.to || DEFAULT_STYLE.gradient?.to || '#111111',
        direction: style.gradient.direction || DEFAULT_STYLE.gradient?.direction || '135deg',
      }
    : style.gradient === null
      ? null
      : DEFAULT_STYLE.gradient;

  return {
    ...DEFAULT_STYLE,
    ...style,
    gradient,
  };
}

type IdentityBranding = {
  siteName: string;
  siteNameStyle: SiteNameStyle;
};

async function controlPanelBrandingFallback(): Promise<IdentityBranding> {
  const raw = await settingsService.getRaw();
  return {
    siteName: typeof raw.site_name === 'string' && raw.site_name.trim() ? raw.site_name.trim() : 'YouEye',
    siteNameStyle: normalizeWordArt(raw.site_name_style),
  };
}

/** YouEye ID in its own container holds no bridge token: Spine's door asks the dashboard and returns only these two. */
async function identityBrandingThroughSpine(): Promise<IdentityBranding> {
  const branding = await spineClient.identityBranding().catch(() => null);
  if (!branding) return controlPanelBrandingFallback();
  return {
    siteName: typeof branding.site_name === 'string' && branding.site_name.trim()
      ? branding.site_name.trim()
      : (await controlPanelBrandingFallback()).siteName,
    siteNameStyle: normalizeWordArt(branding.site_name_style),
  };
}

async function identityBranding(): Promise<IdentityBranding> {
  if (identityStandalone()) return identityBrandingThroughSpine();
  const token = bridgeToken();
  if (!token) return controlPanelBrandingFallback();

  try {
    const res = await fetch(`${UI_BASE}/api/ui-bridge/branding`, {
      headers: { 'X-UI-Bridge-Token': token },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.warn(`[identity-login] UI branding bridge returned ${res.status}; falling back to Control Panel branding settings.`);
      return controlPanelBrandingFallback();
    }

    const branding = await res.json() as { site_name?: unknown; site_name_style?: unknown };
    return {
      siteName: typeof branding.site_name === 'string' && branding.site_name.trim()
        ? branding.site_name.trim()
        : (await controlPanelBrandingFallback()).siteName,
      siteNameStyle: normalizeWordArt(branding.site_name_style),
    };
  } catch (err) {
    console.warn('[identity-login] UI branding bridge unreachable; falling back to Control Panel branding settings.', err);
    return controlPanelBrandingFallback();
  }
}

function wordmarkStyle(style: SiteNameStyle): string {
  const gradientCss = style.gradient?.enabled
    ? [
        `color: transparent`,
        `background-image: linear-gradient(${safeCss(style.gradient.direction, '135deg')}, ${safeCss(style.gradient.from)}, ${safeCss(style.gradient.to)})`,
        `-webkit-background-clip: text`,
        `background-clip: text`,
        `-webkit-text-fill-color: transparent`,
      ].join('; ')
    : [
        `color: ${safeCss(style.color, '#15171a')}`,
        `background-image: none`,
        `-webkit-background-clip: initial`,
        `background-clip: initial`,
        `-webkit-text-fill-color: ${safeCss(style.color, '#15171a')}`,
      ].join('; ');

  return [
    `font-family: "${safeCss(style.fontFamily, 'Montserrat')}", system-ui, sans-serif`,
    `font-size: clamp(3.1rem, 14vw, 8rem)`,
    `font-weight: ${Number(style.fontWeight) || DEFAULT_STYLE.fontWeight}`,
    `letter-spacing: ${safeCss(style.letterSpacing, DEFAULT_STYLE.letterSpacing)}`,
    `text-transform: ${safeCss(style.textTransform, DEFAULT_STYLE.textTransform)}`,
    style.textShadow && style.textShadow !== 'none' ? `text-shadow: ${safeCss(style.textShadow)}` : '',
    style.textStroke ? `-webkit-text-stroke: ${safeCss(style.textStroke)}` : '',
    style.transform ? `transform: ${safeCss(style.transform)}` : '',
    `display: inline-block`,
    `line-height: .98`,
    `backface-visibility: hidden`,
    gradientCss,
  ].filter(Boolean).join('; ');
}

function renderWordmark(name: string, style: SiteNameStyle): string {
  const css = wordmarkStyle(style);
  const charShape = style.charShapeId
    ? CHARACTER_SHAPE_PRESETS.find((preset) => preset.id === style.charShapeId) ?? null
    : null;
  if (!charShape) {
    return `<span class="wordmark" style="${escapeHtml(css)}">${escapeHtml(name)}</span>`;
  }

  const intensity = style.charShapeIntensity ?? 1;
  const chars = name.split('').map((ch, index) => {
    const transform = safeCss(charShape.charTransform(index, name.length, intensity));
    const text = ch === ' ' ? '&nbsp;' : escapeHtml(ch);
    return `<span style="display:inline-block; transform:${escapeHtml(transform)}">${text}</span>`;
  }).join('');
  return `<span class="wordmark wordmark-shaped" style="${escapeHtml(css)}">${chars}</span>`;
}

async function wordmarkMarkup(siteName: string, style: SiteNameStyle): Promise<{ fontLink: string; html: string }> {
  if (style.mytitle) {
    try {
      const design = await prepareDesign({ ...style.mytitle, name: siteName }, join(process.cwd(), 'public/mytitle/fonts'));
      return { fontLink: '', html: `<span class="wordmark" style="display:block;width:min(22rem,100%);margin-inline:auto">${renderSvg(design, 'light', 'title', 'login-brand', false, true)}</span>` };
    } catch {
      // Corrupt or unavailable artwork must not prevent authentication.
      return { fontLink: '', html: `<span class="wordmark">${escapeHtml(siteName)}</span>` };
    }
  }
  const fontHref = FONT_CSS_MAP[style.fontFamily];
  return {
    fontLink: fontHref ? `<link rel="stylesheet" href="${escapeHtml(fontHref)}" />` : '',
    html: renderWordmark(siteName, style),
  };
}

function titleCase(value: string): string {
  return value
    .split(/[\s._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

function appNameFromClientId(clientId: string): string | null {
  const appId = clientId
    .replace(/^youeye-app-/, '')
    .replace(/^ye-/, '')
    .trim();
  return appId && appId !== clientId ? titleCase(appId) : null;
}

function appNameFromHost(hostname: string): string | null {
  const labels = hostname.split('.').filter(Boolean);
  if (labels.length < 3) return null;
  const subdomain = labels[0];
  if (['auth', 'control', 'dns', 'id', 'www'].includes(subdomain)) return null;
  return titleCase(subdomain);
}

async function resolveLoginContext(returnTo: string, serverName: string): Promise<string | null> {
  try {
    const url = new URL(returnTo);
    const isAuthorize = url.pathname === '/application/o/authorize' || url.pathname === '/oauth/authorize';
    if (isAuthorize) {
      const clientId = url.searchParams.get('client_id') || '';
      if (clientId) {
        if (CORE_CLIENT_IDS.has(clientId)) return serverName;
        const client = await getClient(clientId).catch(() => null);
        const name = client?.name?.trim() || appNameFromClientId(clientId);
        return name || null;
      }
    }
    return appNameFromHost(url.hostname);
  } catch {
    return null;
  }
}

/** A message the sign-in page shows under the form: a catalogue key and its values. */
type LoginError = { key: string; values?: Record<string, string | number> };

const INVALID_CREDENTIALS: LoginError = { key: 'm45b71fe98efe' };

/**
 * The sign-in page; `retryAfter` (seconds) answers a refused attempt with 429 and Retry-After. Nobody is signed in
 * here, so it is in the box's language (as the consent page and the sign-out confirmation), else English.
 */
async function html(returnTo: string, error?: LoginError, retryAfter?: number, status?: number): Promise<Response> {
  const [provider, branding, { locale, direction, t }] = await Promise.all([
    getIdentityProviderConfig(),
    identityBranding(),
    identityPageLanguage(null),
  ]);
  const wordmark = await wordmarkMarkup(branding.siteName, branding.siteNameStyle);
  const appName = await resolveLoginContext(returnTo, branding.siteName);
  const contextTitle = appName ? t('mce12989b81e1', { app: appName }) : t('m9fa94be7fa6a', { provider: provider.name });
  const contextDescription = appName
    ? t('mad0d1853dc98', { provider: provider.name })
    : t('m9d73d315a705', { provider: provider.name });
  const errorText = error ? t(error.key, error.values) : '';
  return new Response(`<!doctype html>
<html lang="${escapeHtml(locale)}" dir="${direction}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${identityFaviconLinks()}
  ${wordmark.fontLink}
  <title>${escapeHtml(provider.name)}</title>
  <style>
@font-face{font-family:"YouEye Plex Sans";src:url("/onboarding-fonts/IBMPlexSans-Regular.woff2") format("woff2");font-weight:400 500;font-display:swap}@font-face{font-family:"YouEye Plex Sans";src:url("/onboarding-fonts/IBMPlexSans-SemiBold.woff2") format("woff2");font-weight:600 900;font-display:swap}@font-face{font-family:"YouEye Plex Mono";src:url("/onboarding-fonts/IBMPlexMono-Regular.woff2") format("woff2");font-weight:400;font-display:swap}
    :root {
      color-scheme: light dark;
      font-family: "YouEye Plex Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --bg: #f1f4f5; --surface: #ffffff; --border: #dce2e6; --border-strong: #c5ced4;
      --text: #242a30; --muted: #5e6b75; --faint: #7a8792;
      --accent: #2c617f; --accent-hover: #234f68; --on-accent: #ffffff; --ring: rgba(44,97,127,.28);
      --danger: #dc2626;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #11171b; --surface: #191f24; --border: #3a454e; --border-strong: #4a5661;
        --text: #e9eff2; --muted: #afbbc4; --faint: #83919b;
        --accent: #a8d3eb; --accent-hover: #c2e1f2; --on-accent: #163043; --ring: rgba(168,211,235,.32);
        --danger: #f87171;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      color: var(--text);
      background:
        var(--bg);
    }
    main {
      display: grid;
      justify-items: center;
      gap: 18px;
      width: min(760px, 100%);
    }
    .brand {
      display: grid;
      place-items: center;
      width: 100%;
      max-width: 760px;
      padding: 0 8px;
      overflow: visible;
      text-align: center;
    }
    .panel {
      display: grid;
      gap: 18px;
      width: min(400px, 100%);
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      box-shadow:none;
      padding: 28px;
    }
    .wordmark {
      max-width: min(560px, 100%);
      font-size: 38px !important; /* Size-cap the login wordmark (~30px line) so wordart never clips */
      overflow: visible;
      overflow-wrap: normal;
      filter: drop-shadow(0 3px 8px rgba(16, 42, 67, .12));
    }
    .wordmark svg { display: block; width: 100%; height: auto; }
    .wordmark-shaped {
      display: inline-flex !important;
      align-items: baseline;
      justify-content: center;
      flex-wrap: wrap;
    }
    .copy { display: grid; gap: 6px; text-align: center; }
    h1 { font-size: 19px; font-weight: 600; line-height: 1.2; margin: 0; letter-spacing: -.01em; }
    p { margin: 0; color: var(--muted); font-size: 13.5px; line-height: 1.45; }
    form { display: grid; gap: 14px; }
    label { display: grid; gap: 7px; font-size: 13px; font-weight: 500; color: var(--text); }
    input {
      height: 44px;
      padding: 0 12px;
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 16px;
      outline: none;
      transition: border-color .16s ease, box-shadow .16s ease;
    }
    input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--ring); }
    button {
      height: 44px;
      border: 0;
      border-radius: 8px;
      background: var(--accent);
      color: var(--on-accent, #fff);
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      transition: background .16s ease, transform .16s ease, opacity .16s ease;
    }
    button:hover { background: var(--accent-hover); }
    button:active { transform: translateY(1px); }
    button[disabled] { cursor: wait; opacity: .82; }
    .error {
      min-height: 18px;
      color: var(--danger);
      font-size: 13px;
      line-height: 1.35;
      text-align: center;
    }
    .foot { font-size: 12px; color: var(--faint); text-align: center; margin: 0; }
  </style>
</head>
<body>
  <main>
    <header class="brand" aria-label="${escapeHtml(branding.siteName)}">
      ${wordmark.html}
    </header>
    <section class="panel">
      <div class="copy">
        <h1>${escapeHtml(contextTitle)}</h1>
        <p>${escapeHtml(contextDescription)}</p>
      </div>
      <form method="post" id="login-form">
        <input type="hidden" name="return_to" value="${escapeHtml(returnTo)}" />
        <label for="username">${escapeHtml(t('me3b89e9d33f8'))}
          <input id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required />
        </label>
        <label for="password">${escapeHtml(t('me7cf3ef4f17c'))}
          <input id="password" name="password" type="password" autocomplete="current-password" required />
        </label>
        <button type="submit" id="continue-button" data-pending-text="${escapeHtml(t('mcb9ddf09e470'))}">${escapeHtml(t('m31fbef162594'))}</button>
        <div class="error">${escapeHtml(errorText)}</div>
      </form>
    </section>
    <p class="foot">${escapeHtml(t('mb86e6339a097', { provider: provider.name }))}</p>
  </main>
  <script>${submitOnceScript('login-form')}</script>
</body>
</html>`, {
    status: status ?? (retryAfter ? 429 : 200),
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(retryAfter ? { 'Retry-After': String(retryAfter) } : {}),
    },
  });
}

async function safeReturnTo(formValue: string | null, queryValue: string | null, config: IdentityConfig): Promise<string> {
  const { domain } = config;
  const allowedOrigins = new Set([config.externalUrl, new URL(config.dashboardUrl).origin, `https://${domain}`]);
  const raw = await settingsService.getRaw();
  for (const key of ['ui', 'control']) {
    const label = raw.subdomains?.[key];
    if (typeof label === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      allowedOrigins.add(`https://${label}.${domain}`);
    }
  }
  // Caddy forward-auth can return to an installed app, but a caller cannot
  // introduce an arbitrary host by changing the login form or forwarded headers.
  // In its own container YouEye ID has no data folder: Spine's door lists the same apps (and only these fields).
  const apps = identityStandalone()
    ? await spineClient.identityApps().then((answer) => Array.isArray(answer.apps) ? answer.apps : []).catch(() => [])
    : await listReadableInstalledApps().catch(() => []);
  for (const app of apps) {
    if (app.forwardAuthEnabled && app.domain === domain
      && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(app.subdomain)) {
      allowedOrigins.add(`https://${app.subdomain}.${domain}`);
    }
  }
  return selectLoginReturnTo(formValue, queryValue, config.dashboardUrl, allowedOrigins);
}

export async function GET(request: NextRequest) {
  const config = await getIdentityConfig();
  const returnTo = await safeReturnTo(null, identitySearchParams(request).get('return_to'), config);
  return html(returnTo);
}

export async function POST(request: NextRequest) {
  const config = await getIdentityConfig();
  // Only this page's own form: the proxy lets identity paths through before its write check, and a form on
  // any other site could otherwise sign the browser in to the sender's account (login CSRF). No cookie is set.
  if (!isSameOriginFormPost(request)) {
    const returnTo = await safeReturnTo(null, identitySearchParams(request).get('return_to'), config);
    return html(returnTo, { key: 'm3082c20c50d3' }, undefined, 403);
  }
  const form = await request.formData();
  const returnTo = await safeReturnTo(String(form.get('return_to') || ''), identitySearchParams(request).get('return_to'), config);
  const username = String(form.get('username') || '');
  const password = String(form.get('password') || '');
  // An empty form is no guess: it counts against nothing, and the answer is the same as for a wrong password.
  if (!username || !password) return html(returnTo, INVALID_CREDENTIALS);
  // Per (username, client address) and per client address a lock, per username a slow-down (`sign-in-limit.ts`);
  // the same answer for real and unknown usernames. The address is the TCP peer (Caddy's X-Forwarded-For
  // only from Caddy), so an app's doorway cannot forge it.
  const attempt = beginSignInAttempt(username, await requestClientAddress(request.headers));
  if (!attempt.allowed) {
    const retryAfter = signInRetryAfterSeconds(attempt);
    return html(returnTo, attempt.refusal === 'wait'
      ? { key: 'm499cbe9b6e0a', values: { seconds: retryAfter } }
      : { key: 'm707923c60ecb' }, retryAfter);
  }
  const user = await verifyUser(username, password);

  if (!user) {
    return html(returnTo, INVALID_CREDENTIALS);
  }
  signInSucceeded(attempt);

  const session = await createIdentitySession(user.id);
  const token = await createIdentityToken(user, session.id);
  const response = NextResponse.redirect(returnTo, { status: 303 });
  response.headers.set('Cache-Control', 'no-store');
  setIdentityCookie(request, response, token, config.cookieDomain);
  return response;
}
