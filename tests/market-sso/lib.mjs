// Shared helpers for the YouEye ID sign-in tests (used by apps.spec.ts and probe.mjs).
// No passwords anywhere: every browser context starts from a saved YouEye ID session (.auth/<who>.json).
import { execFileSync } from 'node:child_process';
import { request as httpsRequest } from 'node:https';

export const DOMAIN = (process.env.BOX_DOMAIN || (() => { throw new Error('Set BOX_DOMAIN to the test box domain'); })());
// YouEye ID's host. A box chooses its identity subdomain at setup (`subdomains.identity`, often `id`, sometimes
// `login`), so read it from the box: its sign-in redirect names it. ID_HOST overrides; `id.<domain>` is the fallback.
export const ID_HOST = process.env.ID_HOST || discoverIdHost() || `id.${DOMAIN}`;

// The two test identities. Usernames can be overridden if the sessions were saved for other users.
export const USERS = {
  admin: { storageState: '.auth/admin.json', username: process.env.ADMIN_USERNAME ?? 'tester', admin: true },
  user: { storageState: '.auth/user.json', username: process.env.USER_USERNAME ?? 'tester2', admin: false },
};

export const appUrl = (cfg) => `https://${cfg.sub}.${DOMAIN}`;

// BOX_IP (optional): reach a box whose domain is not in DNS, e.g. a template clone on example.test. Chromium then maps
// the domain and every subdomain to that address, and accepts the box's own (internal) TLS certificate.
export const BOX_IP = process.env.BOX_IP ?? '';
if (BOX_IP && !/^\d{1,3}(\.\d{1,3}){3}$/.test(BOX_IP)) throw new Error('BOX_IP must be an IPv4 address');

// The sign-in redirect of the dashboard (`/api/auth/sso` → https://<identity host>/application/o/authorize) names the
// identity host. One quick curl at load time; null when the box doesn't answer.
function discoverIdHost() {
  const ip = process.env.BOX_IP ?? '';
  const args = ['-sk', '-o', '/dev/null', '-w', '%{redirect_url}', '--max-time', '10'];
  if (ip) args.push('--resolve', `${DOMAIN}:443:${ip}`);
  args.push(`https://${DOMAIN}/api/auth/sso?redirect=%2F`);
  try {
    const host = new URL(execFileSync('curl', args, { encoding: 'utf8' }).trim()).host;
    return host.endsWith(`.${DOMAIN}`) ? host : null;
  } catch {
    return null;
  }
}
// Every script launches Chromium with launchOptions and makes each context with contextOptions. The mapping exists in
// the browser only: Playwright's Node-side requests (context.request, APIRequestContext) resolve through the LAN's
// DNS, which may answer a clone's domain with another box and get the saved session cookies. Ask the box from inside
// a page instead (page.evaluate(fetch), pageFetch, controlPanelSession), or from Node with probe(), which honours
// BOX_IP.
export const launchOptions = BOX_IP ? { args: [`--host-resolver-rules=MAP ${DOMAIN} ${BOX_IP}, MAP *.${DOMAIN} ${BOX_IP}`] } : {};
export const contextOptions = BOX_IP ? { ignoreHTTPSErrors: true } : {};

/**
 * One GET without following redirects, from Node (no browser), honouring BOX_IP: returns { status, location }
 * (status 0 when nothing answers). Used by the spec's "is the app installed" check.
 */
export function probe(url, timeout = 20_000) {
  const lookup = BOX_IP ? (_h, o, cb) => (o?.all ? cb(null, [{ address: BOX_IP, family: 4 }]) : cb(null, BOX_IP, 4)) : undefined;
  return new Promise((resolve) => {
    const req = httpsRequest(url, { method: 'GET', lookup, rejectUnauthorized: !BOX_IP, timeout }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, location: res.headers.location ?? '' });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 0, location: '' }));
    req.end();
  });
}

/**
 * Complete the Control Panel sign-in from the context's YouEye ID session and return its user
 * ({ username, isAdmin, … }), or null after `tries` seconds. Asks from inside the page (not context.request), so
 * BOX_IP's address mapping applies.
 */
export async function controlPanelSession(page, base = `https://${DOMAIN}`, tries = 30) {
  await page.goto(base + '/settings', { timeout: 60_000 }).catch(() => {});
  for (let i = 0; i < tries; i++) {
    if (new URL(page.url()).origin === new URL(base).origin) {
      const r = await page.evaluate(async () => {
        const res = await fetch('/settings/api/auth/session', { credentials: 'include', redirect: 'manual' });
        return res.status === 200 ? (await res.json()).user ?? null : null;
      }).catch(() => null);
      if (r) return r;
    }
    await page.waitForTimeout(1000);
  }
  return null;
}

/**
 * The admin scripts' start: open the Control Panel (https://<domain>/settings; control.<domain> redirects there) in
 * `page` and wait until its sign-in from the saved YouEye ID session is complete, so the page can call the Control
 * Panel API with page.evaluate(fetch) on that origin. Returns the user, or null after `tries` seconds with a warning
 * (the API calls that follow then answer 401 and say so).
 */
export async function openControlPanel(page, tries = 20) {
  const user = await controlPanelSession(page, `https://${DOMAIN}`, tries);
  if (!user) console.error(`no Control Panel session on https://${DOMAIN}/settings after ${tries} s (expired? re-run login.mjs)`);
  return user;
}

// Server-side checks run a command on the box as root over SSH. BOX_SSH is the ssh command line without the
// remote command, e.g. "ssh -i ~/.ssh/key -o BatchMode=yes root@<box-ip>". Without it, checks that need the
// box are skipped (whoami returns { skipped }).
export function box(cmd) {
  const ssh = process.env.BOX_SSH;
  if (!ssh) return null;
  const parts = ssh.split(/\s+/).filter(Boolean).map((p) => p.replace(/^~(?=\/)/, process.env.HOME));
  return execFileSync(parts[0], [...parts.slice(1), cmd], { encoding: 'utf8', timeout: 120_000 }).trim();
}

// Run SQL in an app's Postgres (a sidecar or the shared youeye-postgres) and return rows as arrays of fields.
export function psql(container, user, db, sql) {
  const out = box(`incus exec ${container} -- psql -U ${user} -d ${db} -AtF '|' -c "${sql.replace(/"/g, '\\"')}"`);
  return out == null ? null : out.split('\n').filter(Boolean).map((l) => l.split('|'));
}

/**
 * Start the app's YouEye ID sign-in the way a person would and wait until the browser is back on the app.
 * cfg.start: { path = '/', click?: RegExp | Array<RegExp | {name, optional}> (button or link names, clicked in order), wait?: ms to wait for each }
 * Returns { hops, urls, consent }: hops lists navigations (status + short URL), urls the full navigation URLs.
 *
 * What it decides on is the page the browser shows (page.url()), not the responses it receives: a response from
 * YouEye ID arrives before the page shows YouEye ID, so an app that moves there from script (KitchenOwl's
 * /signin?launch=custom) would still show its own page and pass for one already back. The browser is back once a
 * page of the app was shown after YouEye ID: one whose redirects went through YouEye ID (consent stored before, all
 * server-side), or the first one shown after a YouEye ID page (the consent answered).
 */
export async function signIn(page, cfg) {
  const base = appUrl(cfg);
  const appHost = new URL(base).host;
  // Kept on the page too, so a caller can print the hops when signIn throws.
  const state = page.ssoState = { hops: [], urls: [], consent: false };
  const { hops, urls } = state;
  const callback = /callback|oidc|oauth|openid|signin-oidc|\/sso\//i;
  const withoutHash = (url) => url.split('#')[0];
  let sawId = false; // for the error message: a navigation went to YouEye ID
  let viaId = ''; // the latest app page whose redirects went through YouEye ID (shown or not yet)
  let shownHost = new URL(page.url() === 'about:blank' ? base : page.url()).host;
  let back = false; // a page of the app was shown after YouEye ID
  page.on('response', (r) => {
    if (!r.request().isNavigationRequest() || r.frame() !== page.mainFrame()) return;
    const u = new URL(r.url());
    if (u.host === ID_HOST) sawId = true;
    if (u.host === appHost) {
      for (let q = r.request().redirectedFrom(); q; q = q.redirectedFrom()) {
        if (new URL(q.url()).host === ID_HOST) { viaId = withoutHash(r.url()); break; }
      }
    }
    urls.push(r.url());
    hops.push(`${r.status()} ${u.host.split('.')[0]}${u.pathname}`);
  });
  // A page of the app about to be shown (or just shown) comes after YouEye ID.
  const afterId = (url) => url.host === appHost && (shownHost === ID_HOST || withoutHash(url.href) === viaId);
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = new URL(frame.url());
    if (afterId(url)) back = true;
    shownHost = url.host;
  });
  const start = cfg.start ?? {};
  await page.goto(base + (start.path ?? '/'), { timeout: 60_000, waitUntil: 'domcontentloaded' });
  // Click through the app's own buttons in order (e.g. a splash "Get started", then "Continue with …").
  // An entry { name, optional: true } is clicked only if it shows up within a few seconds.
  for (const item of [start.click ?? []].flat()) {
    const { name, optional } = item instanceof RegExp || typeof item === 'string' ? { name: item } : item;
    const el = page.getByRole('button', { name }).or(page.getByRole('link', { name })).first();
    const shown = await el.waitFor({ state: 'visible', timeout: optional ? 5_000 : start.wait ?? 30_000 })
      .then(() => true, (e) => { if (optional) return false; throw e; });
    if (!shown) continue;
    hops.push(`[click ${name}]`);
    await el.click();
  }
  const deadline = Date.now() + (cfg.timeout ?? 60_000);
  while (Date.now() < deadline) {
    // Until the page shows YouEye ID or the app after it, wait for the next page the browser shows.
    if (new URL(page.url()).host !== ID_HOST && !back) {
      // Playwright may ask this before or after the framenavigated handler has seen the same page.
      await page.waitForURL((url) => url.host === ID_HOST || back || afterId(url),
        { timeout: Math.max(1, deadline - Date.now()), waitUntil: 'commit' }).catch(() => {});
    }
    const u = new URL(page.url());
    if (u.host === ID_HOST) {
      const cont = page.getByRole('button', { name: /^Continue$/ });
      if (!state.consent && await cont.isVisible().catch(() => false)) {
        state.consent = true;
        hops.push('[consent Continue]');
        await cont.click();
      } else if (await page.locator('input[type=password]').isVisible().catch(() => false)) {
        throw new Error('YouEye ID asks for a password: the saved session has expired (re-run save-session.mjs)');
      }
    } else if (u.host === appHost && back && !callback.test(u.pathname + u.search)) {
      break;
    }
    await page.waitForTimeout(500);
  }
  if (!back && shownHost !== ID_HOST) {
    throw new Error(`${sawId ? 'never shown' : 'never reached'} YouEye ID; hops: ${hops.join(' -> ')}`);
  }
  // Still on YouEye ID when the time ran out (an error page, or a consent that never returned): say so here, not in a
  // whoami that finds nobody signed in. Ending on the app's own callback page is fine: some apps stop there for a click.
  const last = new URL(page.url());
  if (last.host === ID_HOST) {
    throw new Error(`never came back from YouEye ID (still on ${last.pathname}); hops: ${hops.join(' -> ')}`);
  }
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
  await page.waitForTimeout(cfg.settle ?? 3000);
  return state;
}

// Fetch JSON from the page's origin (uses the app's cookies), returning { status, body }.
export async function pageFetch(page, path, init = {}) {
  return page.evaluate(async ({ path, init }) => {
    const r = await fetch(path, { credentials: 'include', ...init });
    const text = await r.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body };
  }, { path, init });
}
