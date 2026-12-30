// Per-app table for the YouEye ID sign-in tests. Each entry says where the app lives (sub = subdomain), how a
// person starts its YouEye sign-in (start), and how to ask the app who is signed in and whether they are an admin
// (whoami → { username, admin, ...extra }). whoami gets { page, context, signin, who } where signin is signIn()'s
// result. Entries with `skip` are documented but not run (reason in the string). `expect: { admin|user: { admin } }`
// overrides the expected admin flag where the app has a known gap, so a fix shows up as a failing test.
import { pageFetch, psql, box, USERS, appUrl } from './lib.mjs';

export const apps = {
  tailscale: {
    skip: 'VPN enrollment uses the Tailscale control server. The client has no web page or YouEye ID sign-in.',
  },
  netbird: {
    skip: 'VPN enrollment uses a NetBird setup key. The client has no web page or YouEye ID sign-in.',
  },
  pangolin: {
    skip: 'VPN enrollment uses a Pangolin site ID and secret. Newt has no web page or YouEye ID sign-in.',
  },
  'super-productivity': {
    skip: 'Own accounts with passkeys (owner by setup code, others by invite link). It has no YouEye ID sign-in.',
  },
  'actual-budget': {
    sub: 'actual-budget',
    // Known limit: the FIRST person to sign in becomes the owner (ADMIN), whatever their YouEye role (Actual reads
    // no role claims; the listing tells the owner to sign in first). Passes because admin runs before user.
    start: { path: '/', click: /(Start using|Sign in with) OpenID/i },
    // The callback lands on /openid-cb?token=<session token>; the server's /account/validate says who it is.
    whoami: async ({ page, signin }) => {
      const token = signin.urls.map((u) => new URL(u).searchParams.get('token')).find(Boolean);
      const r = await pageFetch(page, '/account/validate', { headers: { 'x-actual-token': token ?? '' } });
      const d = r.body?.data ?? {};
      return { username: d.userName, admin: d.permission === 'ADMIN', permission: d.permission, status: r.status };
    },
  },
  anythingllm: {
    sub: 'anythingllm',
    // AnythingLLM has no OpenID Connect: a small script in its own server signs people in with YouEye ID and hands them
    // to upstream's sign-in link (/sso/simple). The page keeps its token in localStorage; the server says who it is.
    start: { path: '/' },
    settle: 4000,
    whoami: async ({ page }) => {
      const token = await page.evaluate(() => localStorage.getItem('anythingllm_authToken'));
      const r = await pageFetch(page, '/api/system/refresh-user', { headers: { Authorization: `Bearer ${token}` } });
      return { username: r.body?.user?.username, admin: r.body?.user?.role === 'admin', role: r.body?.user?.role, status: r.status };
    },
  },
  'audiomuse-ai': {
    sub: 'audiomuse-ai',
    // 3.8.4: /auth/oidc/start redirects to YouEye ID; the admin group makes a person an admin at every sign-in. The
    // Users page is for everyone and carries who is signed in (data-current-user, data-is-admin); the setup API is
    // admin-only, so it is asked too.
    start: { path: '/auth/oidc/start' },
    settle: 3000,
    whoami: async ({ page }) => {
      const users = await pageFetch(page, '/users');
      const html = String(users.body);
      const setup = await pageFetch(page, '/api/setup');
      const flag = html.match(/data-is-admin="(true|false)"/)?.[1] === 'true';
      return { username: html.match(/data-current-user="([^"]*)"/)?.[1], admin: flag && setup.status === 200, flag, setupStatus: setup.status, status: users.status };
    },
  },
  audiobookshelf: {
    sub: 'audiobookshelf',
    // Type follows YouEye ID through the per-app claim abs_roles ([admin] | [user]), read from userinfo.
    start: { path: '/', click: /^Login with /i },
    // The callback lands on /audiobookshelf/login?accessToken=<access token> (3.x; 2.x also sent setToken);
    // /api/me returns the user and its type (root | admin | user | guest).
    whoami: async ({ page, signin }) => {
      const token = signin.urls.map((u) => new URL(u).searchParams.get('accessToken')).find(Boolean);
      const r = await pageFetch(page, '/audiobookshelf/api/me', { headers: { Authorization: `Bearer ${token}` } });
      return { username: r.body?.username, admin: ['root', 'admin'].includes(r.body?.type), type: r.body?.type, status: r.status };
    },
  },
  blinko: {
    sub: 'blinko',
    // Blinko 1.8.9: a script in its own server puts YouEye ID among its sign-in providers, finds the person's account by
    // YouEye ID's id of them, and makes the admin group its superadmin at every sign-in. The page keeps its token in
    // localStorage; the server says who it is, and only a superadmin may list the people.
    start: { path: '/signin', click: /^Sign in with /i },
    settle: 4000,
    whoami: async ({ page }) => {
      const token = await page.evaluate(() => JSON.parse(localStorage.getItem('blinkoToken') ?? 'null')?.token);
      const headers = { Authorization: `Bearer ${token}` };
      const r = await pageFetch(page, '/api/auth/profile', { headers });
      const people = await pageFetch(page, '/api/v1/user/list', { headers });
      const role = r.body?.user?.role;
      return { username: r.body?.user?.name, admin: role === 'superadmin' && people.status === 200, role, peopleStatus: people.status, status: r.status };
    },
  },
  fizzy: {
    sub: 'fizzy',
    // Fizzy as of 2026-12-25: a script in its own server adds the YouEye ID sign-in, finds the person's account by
    // YouEye ID's id of them, and makes box admins its admins at every sign-in (the first one owns the account).
    start: { path: '/session/new', click: /^Sign in with (?!a passkey)/i },
    settle: 3000,
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/my/identity.json');
      const me = r.body?.accounts?.[0]?.user;
      return { username: me?.email_address?.split('@')[0], admin: ['owner', 'admin'].includes(me?.role), role: me?.role, name: me?.name, status: r.status };
    },
  },
  'paperless-ai': {
    sub: 'paperless-ai',
    // Paperless-AI 4.12.0: its own OpenID Connect; YouEye's admin group makes admins, checked at every sign-in. The
    // sign-in page (the setup page until the first admin has finished it) has one button for it.
    start: { path: '/', click: / ID$/i },
    settle: 2000,
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/session');
      return { username: r.body?.user?.username, admin: r.body?.user?.role === 'admin', role: r.body?.user?.role, status: r.status };
    },
  },
  peertube: {
    sub: 'peertube',
    // PeerTube 9.0.1: its official OpenID Connect plugin, with YouEye ID's settings given by a script in its own server,
    // which also follows the claim peertube_role at every sign-in. With one external sign-in, Login goes straight there. The
    // page keeps its token in localStorage; the server says who it is, and only an administrator may list the people.
    start: { path: '/', click: /^Login$/ },
    settle: 3000,
    whoami: async ({ page }) => {
      const token = await page.evaluate(() => localStorage.getItem('access_token'));
      const headers = { Authorization: `Bearer ${token}` };
      const r = await pageFetch(page, '/api/v1/users/me', { headers });
      const people = await pageFetch(page, '/api/v1/users', { headers });
      return { username: r.body?.username, admin: r.body?.role?.id === 0 && people.status === 200, role: r.body?.role?.label, peopleStatus: people.status, status: r.status };
    },
  },
  donetick: {
    sub: 'donetick',
    // Donetick 0.1.89 (upstream default mode): no instance admin; every account gets its own circle and is its admin,
    // so nobody is a Donetick "admin" in the suite's sense. circleRole is reported for the log.
    expect: { admin: { admin: false } },
    start: { path: '/login', click: / ID$/i },
    settle: 4000,
    whoami: async ({ page }) => {
      const token = await page.evaluate(() => localStorage.getItem('token'));
      if (!token) return { error: 'no token in localStorage' };
      const headers = { Authorization: `Bearer ${token}` };
      const me = await pageFetch(page, '/api/v1/users/profile', { headers });
      const members = await pageFetch(page, '/api/v1/circles/members', { headers });
      const mine = (members.body?.res ?? []).find((m) => m.userId === me.body?.res?.id);
      return { username: me.body?.res?.username, circleRole: mine?.role, admin: false, status: me.status };
    },
  },
  filebrowser: {
    sub: 'filebrowser',
    // FileBrowser Quantum 2.0.2: config.yaml OIDC with adminGroup (exact match on the groups claim). Admin is granted
    // at sign-in but never taken away (internal/web/auth.go:121): a demoted YouEye admin stays FileBrowser admin.
    start: { path: '/login', click: /^Sign in with /i },
    settle: 3000,
    // /api/users?username=self is the signed-in user (the OIDC callback set the session cookie).
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/users?username=self');
      const u = r.body ?? {};
      // Settings → Access (access rules and groups) is admin-only (withAdmin): 200 for admins, 403 for others.
      const access = await pageFetch(page, '/api/access/groups');
      return { username: u.username, admin: Boolean(u.permissions?.admin), loginMethod: u.loginMethod,
        sources: (u.scopes ?? []).map((x) => x.name ?? x.path).join(','), adminSettings: access.status, status: r.status };
    },
  },
  forgejo: {
    sub: 'forgejo',
    // Forgejo 17: the sign-in source "YouEye" (setup/sso.yaml) maps the groups claim's admin to site admin at every
    // sign-in; accounts are created at the first sign-in (ENABLE_AUTO_REGISTRATION, USERNAME=preferred_username).
    start: { path: '/user/login', click: /Sign in with YouEye/i },
    // The API wants a token, not the web session: ask the web UI. The profile settings form holds the signed-in
    // user's name; Site Administration (/admin) answers 200 only to site admins (403 to others).
    whoami: async ({ page }) => {
      const profile = await pageFetch(page, '/user/settings');
      const username = String(profile.body).match(/<input name="name" value="([^"]*)"/)?.[1];
      const site = await pageFetch(page, '/admin');
      return { username, admin: site.status === 200, siteAdminStatus: site.status, status: profile.status };
    },
  },
  freshrss: {
    sub: 'freshrss',
    // is_admin is set when FreshRSS creates the user, from the per-app claim freshrss_role (admin | user).
    // The whole site sits behind mod_auth_openidc: opening it goes straight to YouEye ID.
    start: { path: '/' },
    // FreshRSS has no session-cookie "who am I" API; the CLI on the box lists users with is_admin.
    whoami: async ({ page }) => {
      const html = await page.content();
      const shown = html.match(/class="signout">\(([^)]+)\)/)?.[1];
      const out = box("incus exec app-freshrss -- php /var/www/FreshRSS/cli/user-info.php --json --no-db-size --no-db-counts");
      if (out == null) return { skipped: 'BOX_SSH not set', shown };
      const users = JSON.parse(out);
      const me = users.find((u) => u.user === shown) ?? null;
      return { username: shown, admin: me ? Boolean(me.admin) : undefined, users: users.map((u) => `${u.user}${u.admin ? '*' : ''}`).join(',') };
    },
  },
  'home-assistant': {
    sub: 'home-assistant',
    // Needs YouEye 0.6.21 (a home-network app gets only the app network's DNS server, so it finds id.youeye).
    // Home Assistant 2026.12 with hass-oidc-auth 1.4.0 (setup/sso.yaml): a new user in YouEye ID's admin group is
    // made system-admin, everyone else system-users, when the user is first created (never changed at a later
    // sign-in). The frontend sends / to /auth/authorize, which the integration turns into its welcome page.
    start: { path: '/', click: /^Login with /i },
    // hass-oidc-auth 1.4.0 goes straight back into Home Assistant; 1.3.0 stopped at a "Logged in!" page
    // (/auth/oidc/finish) that waited for a click, which whoami still clicks when it shows.
    timeout: 20_000,
    settle: 2000,
    whoami: async ({ page, who }) => {
      const cont = page.locator('#continue-on-this-device');
      if (await cont.isVisible().catch(() => false)) await cont.click();
      // The frontend (or onboarding, until the owner finished it) exchanges the code and keeps the tokens
      // (storeToken) in localStorage; the websocket's auth/current_user then says who it is.
      await page.waitForFunction(() => localStorage.getItem('hassTokens'), null, { timeout: 60_000 }).catch(() => {});
      const me = await page.evaluate(async () => {
        const tokens = JSON.parse(localStorage.getItem('hassTokens') || 'null');
        if (!tokens?.access_token) return { error: `no hassTokens at ${location.pathname}` };
        const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/websocket`);
        return new Promise((resolve) => {
          const done = (r) => { clearTimeout(timer); ws.close(); resolve(r); };
          const timer = setTimeout(() => done({ error: 'websocket timeout' }), 20_000);
          ws.onmessage = (event) => {
            const m = JSON.parse(event.data);
            if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: tokens.access_token }));
            else if (m.type === 'auth_ok') ws.send(JSON.stringify({ id: 1, type: 'auth/current_user' }));
            else if (m.type === 'auth_invalid') done({ error: 'auth_invalid' });
            else if (m.id === 1) {
              const u = m.result ?? {};
              done({ username: u.name, admin: Boolean(u.is_admin), owner: Boolean(u.is_owner),
                providers: (u.credentials ?? []).map((c) => c.auth_provider_type).join(','), page: location.pathname });
            }
          };
        });
      });
      // Home Assistant keeps only the display name (the name claim), no username: it is the right person when it
      // equals the YouEye account's name (needs BOX_SSH).
      const account = USERS[who].username;
      const info = box(`youeye user info ${account}`);
      const name = info?.replace(/\x1b\[[0-9;]*m/g, '').match(/Name:\s+(.+)/)?.[1]?.trim();
      if (me.username && name && me.username === name) me.username = `${account} (${name})`;
      return me;
    },
  },
  jellyfin: {
    sub: 'jellyfin',
    // The SSO plugin adds no button to Jellyfin's login page; its start URL is the manifest's sso.entry
    // (/sso/OID/start/<client slug>).
    start: { path: '/sso/OID/start/youeye-app-jellyfin' },
    settle: 6000,
    // The plugin's redirect page stores the Jellyfin token in localStorage (jellyfin_credentials).
    whoami: async ({ page }) => {
      const creds = await page.evaluate(() => JSON.parse(localStorage.getItem('jellyfin_credentials') || '{}'));
      const token = creds.Servers?.find((s) => s.AccessToken)?.AccessToken;
      if (!token) return { error: 'no Jellyfin token in localStorage' };
      const r = await pageFetch(page, '/Users/Me', { headers: { Authorization: `MediaBrowser Token="${token}"` } });
      return { username: r.body?.Name, admin: Boolean(r.body?.Policy?.IsAdministrator), status: r.status };
    },
  },
  jellyseerr: {
    // Seerr has no YouEye ID. Household members sign in with their Jellyfin account; YouEye ID users of Jellyfin use
    // Quick Connect. So: YouEye ID -> Jellyfin (its SSO plugin) -> Seerr's Quick Connect, approved with the Jellyfin
    // token (needs Seerr connected to Jellyfin). Seerr's administrator is the local account YouEye creates; Jellyfin
    // users get Seerr's default permissions (request), so a YouEye ID admin is not a Seerr admin (upstream: only
    // Seerr's first user is; the administrator promotes people in Users).
    sub: 'jellyfin',
    start: { path: '/sso/OID/start/youeye-app-jellyfin' },
    settle: 6000,
    expect: { admin: { admin: false } },
    whoami: async ({ page, context }) => {
      const creds = await page.evaluate(() => JSON.parse(localStorage.getItem('jellyfin_credentials') || '{}'));
      const token = creds.Servers?.find((s) => s.AccessToken)?.AccessToken;
      if (!token) return { error: 'no Jellyfin token in localStorage' };
      const seerr = await context.newPage();
      await seerr.goto(appUrl({ sub: 'jellyseerr' }) + '/login', { waitUntil: 'domcontentloaded', timeout: 60_000 });
      // The suite's "installed?" probe asked Jellyfin's host (sub). Ask Seerr's own: a box without Seerr (or with
      // Seerr stopped) answers something else here, so the entry is skipped rather than failed.
      const status = await pageFetch(seerr, '/api/v1/status').catch(() => ({ status: 0 }));
      if (status.status !== 200 || !status.body?.version) {
        await seerr.close();
        return { skipped: `Seerr is not installed or not running (/api/v1/status: ${status.status})` };
      }
      const json = { 'content-type': 'application/json' };
      const init = await pageFetch(seerr, '/api/v1/auth/jellyfin/quickconnect/initiate', { method: 'POST', headers: json });
      if (!init.body?.code) return { error: `Seerr Quick Connect initiate: ${init.status}` };
      const authorize = await pageFetch(page, `/QuickConnect/Authorize?code=${init.body.code}`,
        { method: 'POST', headers: { Authorization: `MediaBrowser Token="${token}"` } });
      const auth = await pageFetch(seerr, '/api/v1/auth/jellyfin/quickconnect/authenticate',
        { method: 'POST', headers: json, body: JSON.stringify({ secret: init.body.secret }) });
      const me = await pageFetch(seerr, '/api/v1/auth/me');
      await seerr.close();
      // Permission.ADMIN = 2 (server/lib/permissions.ts).
      return { username: me.body?.jellyfinUsername, admin: Boolean((me.body?.permissions ?? 0) & 2),
        permissions: me.body?.permissions, status: me.status, authorize: authorize.status, authenticate: auth.status };
    },
  },
  karakeep: {
    sub: 'karakeep',
    // Karakeep 0.35: env OIDC; YouEye ID admins are not mapped to Karakeep admins (the account the install creates is).
    expect: { admin: { admin: false } },
    start: { path: '/signin', click: / ID$/i },
    whoami: async ({ page }) => {
      const me = await pageFetch(page, '/api/auth/get-session');
      const stats = await pageFetch(page, '/api/trpc/admin.stats');
      return { username: me.body?.user?.email, role: me.body?.user?.role, admin: stats.status === 200, statsStatus: stats.status, status: me.status };
    },
  },
  kitchenowl: {
    sub: 'kitchenowl',
    // KitchenOwl 0.9.1 (setup: env OIDC). /signin?launch=custom starts the sign-in at once; YouEye ID sends the browser
    // back to /signin/redirect, where the web app posts the code to /api/auth/callback (0.9.0 fixed the startup race
    // that sent a signed-out browser back to the login page). Users are created at their first sign-in, never admin:
    // KitchenOwl maps no claim (the install's local "admin" promotes people), so admin=false is expected.
    expect: { admin: { admin: false } },
    start: { path: '/signin?launch=custom' },
    settle: 5000,
    // The Flutter app keeps its tokens encrypted in its own storage: reload and take the access token from the app's
    // own GET /api/user (after a reload it first refreshes, with the refresh token), then ask /api/user with it.
    whoami: async ({ page }) => {
      const call = page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/user'
        && /^Bearer /.test(r.headers().authorization ?? ''), { timeout: 60_000 }).catch(() => null);
      await page.reload({ waitUntil: 'domcontentloaded' });
      const req = await call;
      if (!req) return { error: `no signed-in API call at ${new URL(page.url()).pathname}` };
      const r = await pageFetch(page, '/api/user', { headers: { Authorization: req.headers().authorization } });
      return { username: r.body?.username, admin: Boolean(r.body?.admin), page: new URL(page.url()).pathname, status: r.status };
    },
  },
  linkwarden: {
    sub: 'linkwarden',
    // Known limit: user id 1 (the first to sign in) is the admin (listing tells the owner). Passes with admin first.
    start: { path: '/login', click: / ID$/ },
    // Linkwarden's admin is simply user id 1 (NEXT_PUBLIC_ADMIN, default 1): the first account created. The
    // admin-only user list (/api/v1/users) answers 200 for the admin and 401 for anyone else.
    whoami: async ({ page }) => {
      const me = await pageFetch(page, '/api/v1/users/me');
      const all = await pageFetch(page, '/api/v1/users');
      return { username: me.body?.response?.username, id: me.body?.response?.id, admin: all.status === 200, usersStatus: all.status };
    },
  },
  memos: {
    sub: 'memos',
    // Known gap: Memos has no claim-to-role mapping; OIDC users are role USER (still true in 26.11).
    expect: { admin: { admin: false } },
    // Memos 26 goes straight to its only identity provider when password sign-in is off; 0.30 showed a button.
    start: { path: '/auth', click: [{ name: / ID$/, optional: true }] },
    settle: 5000,
    // Memos 26 dropped the /api/v1 prefix (/api/v1 answers 410); the access token may be in localStorage
    // (memos_access_token) or only in the session cookie.
    whoami: async ({ page }) => {
      const token = await page.evaluate(() => localStorage.getItem('memos_access_token'));
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      let r = await pageFetch(page, '/api/auth/me', { headers });
      if (r.status === 404) r = await pageFetch(page, '/api/v1/auth/me', { headers });
      const u = r.body?.user ?? r.body ?? {};
      return { username: u.username, admin: ['HOST', 'ADMIN'].includes(u.role), role: u.role, status: r.status };
    },
  },
  miniflux: {
    sub: 'miniflux',
    // 2.3.5+: admin follows YouEye ID's admin group at every sign-in (OAUTH2_ADMIN_GROUP).
    start: { path: '/', click: /Sign in with OpenID Connect/i },
    // Miniflux's REST API does not take the web session, so ask the web UI: the logout button's title names the
    // signed-in user ("Logged in as <name>", 2.3.5; older pages had a username field), and /users (user
    // management) is admin-only (403 for others).
    whoami: async ({ page }) => {
      const settings = await pageFetch(page, '/settings');
      const html = String(settings.body);
      const username = html.match(/title="Logged in as ([^"]+)"/)?.[1]
        ?? html.match(/name="username"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*name="username"/)?.slice(1).find(Boolean);
      const users = await pageFetch(page, '/users');
      return { username, admin: users.status === 200, usersStatus: users.status };
    },
  },
  nextcloud: {
    sub: 'nextcloud',
    // allow_multiple_user_backends=0: the login page goes straight to YouEye ID (/login?direct=1 shows the form).
    start: { path: '/login' },
    settle: 5000,
    // OCS: who am I, then my groups (Nextcloud's admin group is "admin").
    whoami: async ({ page }) => {
      const h = { 'OCS-APIRequest': 'true', Accept: 'application/json' };
      const me = await pageFetch(page, '/ocs/v2.php/cloud/user?format=json', { headers: h });
      const id = me.body?.ocs?.data?.id;
      const g = await pageFetch(page, `/ocs/v2.php/cloud/users/${encodeURIComponent(id)}/groups?format=json`, { headers: h });
      const groups = g.body?.ocs?.data?.groups ?? [];
      return { username: id, displayName: me.body?.ocs?.data?.['display-name'], admin: groups.includes('admin'), groups, groupsStatus: g.status };
    },
  },
  'open-webui': {
    sub: 'open-webui',
    // Role follows the per-app claim openwebui_role on every sign-in (OAuth role management). The install signs up
    // the first (admin) account, admin@localhost, so the first YouEye ID person gets the claim's role: a standard
    // user signing in first is `user` (checked on 0.13.5).
    start: { path: '/auth', click: [{ name: /^Get started/i, optional: true }, /^Continue with /i] },
    // The "Get started" splash shows only while the instance has no users.
    settle: 5000,
    // Open WebUI keeps its JWT in localStorage.token (also the `token` cookie); /api/v1/auths/ returns the
    // user with role admin | user | pending.
    whoami: async ({ page }) => {
      const token = await page.evaluate(() => localStorage.getItem('token'));
      const r = await pageFetch(page, '/api/v1/auths/', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      const u = r.body ?? {};
      return { username: u.email ?? u.name, name: u.name, admin: u.role === 'admin', role: u.role, status: r.status };
    },
  },
  immich: {
    sub: 'immich',
    // The manifest's sso.entry: the login page starts the OAuth flow itself. The page script finishes the
    // callback (/auth/login?code=…) and sets the immich_access_token cookie.
    start: { path: '/auth/login?autoLaunch=1' },
    settle: 6000,
    // isAdmin follows the per-app claim immich_role (oauth.roleClaim), synced on every sign-in.
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/users/me');
      return { username: r.body?.email, name: r.body?.name, admin: Boolean(r.body?.isAdmin), status: r.status };
    },
  },
  kavita: {
    sub: 'kavita',
    // Known limit: Kavita's role sync would also take library access from the token, so it is off; YouEye ID
    // accounts are provisioned with reading roles and Kavita's own first account stays its admin.
    expect: { admin: { admin: false } },
    start: { path: '/login', click: / ID$/ },
    settle: 6000,
    // The web app keeps the signed-in user (with roles) in localStorage 'kavita-user'.
    whoami: async ({ page }) => {
      const u = await page.evaluate(() => JSON.parse(localStorage.getItem('kavita-user') || 'null'));
      if (!u) return { error: 'no kavita-user in localStorage' };
      return { username: u.username, email: u.email, admin: (u.roles ?? []).includes('Admin'), roles: (u.roles ?? []).join(',') };
    },
  },
  'pingvin-share': {
    sub: 'pingvin-share',
    // Pingvin Share X 2.2.0: generic OIDC from its config file; admin = the admin group in the groups claim, set again
    // at every sign-in (backend/src/oauth/oauth.service.ts). The sign-in page shows the button "OpenID".
    start: { path: '/auth/signIn', click: /OpenID/i },
    settle: 3000,
    // The callback sets the access_token cookie; /api/users/me is the signed-in user.
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/users/me');
      return { username: r.body?.username, admin: r.body?.isAdmin === true, status: r.status };
    },
  },
  'paperless-ngx': {
    sub: 'paperless-ngx',
    // Regular login is off: the login page shows only the YouEye ID button (named after the box).
    start: { path: '/accounts/login/', click: /.+/ },
    settle: 5000,
    // Superuser follows YouEye ID's admin group on every sign-in (PAPERLESS_SOCIAL_ACCOUNT_SYNC_SUPERUSER_GROUP).
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/ui_settings/');
      const u = r.body?.user ?? {};
      return { username: u.username, admin: Boolean(u.is_superuser), staff: u.is_staff, status: r.status };
    },
  },
  hedgedoc: {
    sub: 'hedgedoc',
    // HedgeDoc 1.x has no admin role at all: everyone is a plain user.
    expect: { admin: { admin: false } },
    start: { path: '/auth/oauth2' },
    // /me gives the display name; the stored OAuth profile (on the box) has the username.
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/me');
      const rows = psql('youeye-postgres', 'youeye', 'hedgedoc', `select profile::json->>'username' from "Users" where id='${String(r.body?.id).replace(/[^0-9a-f-]/gi, '')}'`);
      if (rows == null) return { skipped: 'BOX_SSH not set', name: r.body?.name };
      return { username: rows[0]?.[0], name: r.body?.name, admin: false, status: r.status };
    },
  },
  rallly: {
    sub: 'rallly',
    // Rallly 4.17 (better-auth): accounts are created at the first YouEye ID sign-in; no groups claim. Its only admin
    // path is INITIAL_ADMIN_EMAIL, so the catalog's start command makes the earliest YouEye ID account admin while
    // none exists (within about a minute): passes with admin first, like Linkwarden. A second account shows Rallly's
    // licence reminder (free edition: one account; expected, not checked here).
    start: { path: '/login', click: / ID$/ },
    settle: 3000,
    // get-session reads the user from the database (disableCookieCache skips the 5-minute cookie cache); the admin
    // waits up to 150 s for the role the start command writes (it checks every 60 s).
    whoami: async ({ page, who }) => {
      let r;
      for (let i = 0; i < 15; i++) {
        r = await pageFetch(page, '/api/better-auth/get-session?disableCookieCache=true');
        if (who !== 'admin' || r.body?.user?.role === 'admin') break;
        await page.waitForTimeout(10000);
      }
      const u = r.body?.user ?? {};
      return { username: u.email, name: u.name, role: u.role, admin: u.role === 'admin', status: r.status };
    },
  },
  mealie: {
    sub: 'mealie',
    // Password login is off, so the login page shows only the YouEye ID button. Its page script finishes the
    // callback (/login?code=…) and keeps the token in the mealie.access_token cookie.
    start: { path: '/login', click: /^Login with /i },
    settle: 6000,
    whoami: async ({ page, context }) => {
      const token = (await context.cookies()).find((c) => c.name === 'mealie.access_token')?.value;
      if (!token) return { error: 'no mealie.access_token cookie' };
      const r = await pageFetch(page, '/api/users/self', { headers: { Authorization: `Bearer ${token}` } });
      return { username: r.body?.username, email: r.body?.email, admin: Boolean(r.body?.admin), status: r.status };
    },
  },
  airtrail: {
    sub: 'airtrail',
    // AirTrail 3.14.0: env OIDC (scopes openid profile email groups); the account is named after preferred_username
    // and created at the first sign-in. The install's role mapping (userinfo /groups contains admin ->
    // role-administrator, on_login) makes YouEye admins Administrators; everyone else gets the default role User.
    start: { path: '/login', click: /^Sign in with /i },
    settle: 4000,
    // tRPC user.me answers devalue's uneval() text (a JS expression) as result.data; evaluate it in the page.
    whoami: async ({ page }) => page.evaluate(async () => {
      const r = await fetch('/api/trpc/user.me', { credentials: 'include' });
      const body = await r.json().catch(() => ({}));
      const raw = body?.result?.data;
      const u = typeof raw === 'string' ? (0, eval)(`(${raw})`) : {};
      return { username: u?.username, admin: u?.roleId === 'role-administrator' || u?.isOwner === true, roleId: u?.roleId, oauth: Boolean(u?.oauthId), status: r.status };
    }),
  },
  ryot: {
    sub: 'ryot',
    // Ryot 10.6.1: env OIDC (scopes openid email), the account is named after the email and created at the first
    // sign-in. Known gap: Ryot maps no claim to its Admin lot; the install's own "admin" account is the first (and
    // so the Admin) account, and YouEye ID people are normal users (Ryot's pages cannot promote anyone).
    expect: { admin: { admin: false } },
    start: { path: '/auth', click: /^Sign in with /i },
    settle: 4000,
    // The callback (/api/auth) stores the API key in the Auth cookie, URL-encoded; the backend reads it as a bearer
    // token.
    whoami: async ({ page, context }) => {
      const raw = (await context.cookies()).find((c) => c.name === 'Auth')?.value;
      if (!raw) return { error: 'no Auth cookie' };
      const token = decodeURIComponent(raw);
      const r = await pageFetch(page, '/backend/graphql', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '{ userDetails { __typename ... on UserDetails { id name lot oidcIssuerId } } }' }),
      });
      const u = r.body?.data?.userDetails ?? {};
      return { username: u.name, admin: u.lot === 'ADMIN', lot: u.lot, oidc: Boolean(u.oidcIssuerId), status: r.status };
    },
  },
  vikunja: {
    sub: 'vikunja',
    // Local login is off, so Vikunja goes straight to YouEye ID.
    start: { path: '/' },
    // Vikunja keeps its JWT in localStorage.token; /api/v1/user is the signed-in user with `is_admin`.
    // Known gap (2026-11-13): Vikunja 2.5 has an instance-admin flag (`vikunja user set-admin`) but no OIDC
    // mapping, so OIDC users are never admin.
    expect: { admin: { admin: false } },
    whoami: async ({ page }) => {
      const token = await page.evaluate(() => localStorage.getItem('token'));
      const r = await pageFetch(page, '/api/v1/user', { headers: { Authorization: `Bearer ${token}` } });
      const u = r.body ?? {};
      return { username: u.username, admin: Boolean(u.is_admin ?? u.isAdmin), keys: Object.keys(u).join(','), status: r.status };
    },
  },
  opengym: {
    sub: 'opengym',
    start: { path: '/api/oidc/start' },
    // /api/me exposes the display name, not the login. Check the linked YouEye ID email for just this profile.
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/me');
      const u = r.body?.user;
      if (r.status !== 200 || !u?.oidc || !/^[\w-]+$/.test(u.id ?? '')) return { status: r.status, oidc: u?.oidc };
      const username = box(`incus exec app-opengym-api -- node -e 'const db = require("/data/db.json"); const user = db.users.find(u => u.id === process.argv[1]); console.log((user?.oidc?.email ?? "").split("@")[0])' ${u.id}`);
      if (username == null) return { skipped: 'BOX_SSH not set' };
      return { username, name: u.name, admin: u.admin === true, oidc: true, status: r.status };
    },
  },
  homebox: {
    sub: 'homebox',
    // Homebox has no admin role (each person owns their collections): "no mapping", so admin=false is expected.
    expect: { admin: { admin: false } },
    start: { path: '/' },
    settle: 5000,
    // /api/v1/users/self uses the session cookie the OIDC callback set.
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/v1/users/self');
      const u = r.body?.item ?? r.body ?? {};
      return { username: u.email ?? u.name, name: u.name, admin: Boolean(u.isSuperuser), status: r.status };
    },
  },
  'gramps-web': {
    sub: 'gramps-web',
    // Role follows the per-app claim gramps_role (admin -> Gramps admin 5, everyone else editor 3) at every sign-in.
    start: { path: '/' },
    settle: 6000,
    whoami: async ({ page }) => {
      const token = await page.evaluate(() => localStorage.getItem('access_token') || localStorage.getItem('token'));
      const r = await pageFetch(page, '/api/users/-/', { headers: { Authorization: `Bearer ${token}` } });
      return { username: r.body?.name, admin: (r.body?.role ?? 0) >= 4, role: r.body?.role, status: r.status };
    },
  },
  romm: {
    sub: 'romm',
    // RomM 5.4: env OIDC; OIDC_CLAIM_ROLES=groups, OIDC_ROLE_ADMIN=admin, OIDC_ROLE_VIEWER=* (everyone else a user).
    // The role is re-synced at every sign-in (handler/auth/base_handler.py). The login page's button is
    // "Login with <identity name>" (OIDC_PROVIDER); it starts at /api/login/openid.
    start: { path: '/login', click: /Login with /i },
    settle: 3000,
    // /api/users/me is the signed-in user (session cookie); role is "admin" or "user".
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/users/me');
      const u = r.body ?? {};
      return { username: u.username, admin: u.role === 'admin', role: u.role, status: r.status };
    },
  },
  trek: {
    sub: 'trek',
    // OIDC_ADMIN_CLAIM=groups / OIDC_ADMIN_VALUE=admin promote and demote at every sign-in.
    start: { path: '/login', click: [{ name: /ID$|YouEye|Sign in with/i, optional: true }] },
    settle: 5000,
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/auth/me');
      const u = r.body?.user ?? {};
      return { username: u.username, email: u.email, admin: u.role === 'admin', role: u.role, status: r.status };
    },
  },
  ghostfolio: {
    sub: 'ghostfolio',
    // Known limit: the FIRST person to sign in becomes ADMIN (no claim mapping upstream; the listing tells the owner
    // to sign in first). Passes because admin runs before user.
    start: { path: '/api/auth/oidc' },
    settle: 6000,
    // Ghostfolio stores no username or email (it keeps only the OIDC sub), so the signed-in name can't be read back:
    // a 200 for this session's own account stands in for it, and the ids show the two people get separate accounts.
    whoami: async ({ page, who }) => {
      const token = await page.evaluate(() => localStorage.getItem('auth-token') || sessionStorage.getItem('auth-token'));
      const r = await pageFetch(page, '/api/v1/user', { headers: { Authorization: `Bearer ${token}` } });
      return { username: r.status === 200 && r.body?.id ? USERS[who].username : undefined, id: r.body?.id, admin: (r.body?.permissions ?? []).includes('accessAdminControl'), status: r.status };
    },
  },
  'calibre-web-automated': {
    sub: 'calibre-web-automated',
    // Admin follows YouEye ID's admin group at every sign-in (oauth_admin_group, exact match).
    start: { path: '/login', click: /YouEye ID/i },
    settle: 4000,
    whoami: async ({ page }) => {
      const me = await pageFetch(page, '/me');
      const name = String(me.body).match(/id="top_user"[\s\S]*?<span class="hidden-sm">([^<]+)</)?.[1]?.trim();
      const adm = await pageFetch(page, '/admin/view');
      return { username: name, admin: adm.status === 200 && /admin/i.test(String(adm.body).slice(0, 4000)) && !/name="password"/.test(String(adm.body)), adminStatus: adm.status };
    },
  },
  wallos: {
    sub: 'wallos',
    // Wallos 5.11: env OIDC with auto-create (sub, else verified email). Admin is only user id 1 (the install's
    // "admin"); no claim is read, so YouEye ID admins are not Wallos admins.
    expect: { admin: { admin: false } },
    start: { path: '/login.php', click: /^Login with /i },
    // The profile page holds the signed-in user's name. admin.php shows its settings form (#registrations) only to
    // user 1; anyone else gets the page header and a redirect header PHP can no longer send (status 200, no form).
    whoami: async ({ page }) => {
      const profile = await pageFetch(page, '/profile.php', { redirect: 'manual' });
      const username = String(profile.body).match(/id="username" name="username" value="([^"]*)"/)?.[1];
      const admin = await pageFetch(page, '/admin.php', { redirect: 'manual' });
      return { username, admin: admin.status === 200 && String(admin.body).includes('id="registrations"'), adminStatus: admin.status, status: profile.status };
    },
  },
  aiostreams: {
    sub: 'aiostreams',
    // AIOStreams 2.38.1: env OIDC (openid-client, insecure http issuer allowed). AIOSTREAMS_OIDC_GROUP_PERMISSIONS
    // maps the YouEye admin group to `admin` at every sign-in; everyone else gets createConfig (configure page only,
    // no dashboard). The login page's "Sign in with <identity name>" button opens /api/v1/auth/oidc/start; the test
    // starts there, so a still-valid AIOStreams session (/login then shows the dashboard) doesn't skip the sign-in.
    start: { path: '/api/v1/auth/oidc/start' },
    settle: 3000,
    // /api/v1/auth/me: { success, data: { username, isAdmin, permissions, source: 'oidc' } } for the session cookie.
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/v1/auth/me');
      const u = r.body?.data ?? {};
      return { username: u.username, admin: u.isAdmin === true, permissions: (u.permissions ?? []).join(','), source: u.source, status: r.status };
    },
  },
  yuvomi: {
    sub: 'yuvomi',
    // Known gap: Yuvomi 2.99 reads no groups or role claim; every account YouEye ID creates is a member
    // (server/auth/oidc-accounts.ts). The owner links their YouEye ID to the setup admin (Settings → Account), and
    // admins promote others (Settings → Family). /api/v1/auth/oidc/start redirects to YouEye ID; the callback sets
    // the session cookie. /api/v1/auth/me: { user: { username, role } }.
    expect: { admin: { admin: false } },
    start: { path: '/api/v1/auth/oidc/start' },
    settle: 4000,
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/v1/auth/me');
      const u = r.body?.user ?? {};
      return { username: u.username, admin: u.role === 'admin', role: u.role, status: r.status };
    },
  },
  litellm: {
    sub: 'litellm',
    // LiteLLM's generic OIDC ("Login with SSO", /sso/key/generate). YouEye admins get proxy_admin from the groups
    // claim (GENERIC_ROLE_MAPPINGS_*), everyone else upstream's default role. The UI keeps a JWT with user_role in a
    // cookie.
    start: { path: '/sso/key/generate' },
    settle: 5000,
    whoami: async ({ context }) => {
      for (const c of await context.cookies()) {
        const parts = c.value.split('.');
        if (parts.length !== 3) continue;
        try {
          const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
          if (p.user_role) return { username: p.user_email, admin: p.user_role === 'proxy_admin', role: p.user_role, login: p.login_method };
        } catch { /* not a JWT */ }
      }
      return { error: 'no LiteLLM UI token cookie' };
    },
  },
  localai: {
    sub: 'localai',
    // LocalAI's OIDC login (LOCALAI_OIDC_*). It maps no YouEye admins: its admin is the person whose YouEye email the
    // owner gave as "Admin email" at install (the test boxes give the admin's), everyone else signs in as a user.
    // /api/auth/status: { authEnabled, user: { email, role } }.
    start: { path: '/api/auth/oidc/login' },
    settle: 4000,
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/auth/status');
      const u = r.body?.user ?? {};
      return { username: u.email, admin: u.role === 'admin', role: u.role, provider: u.provider, status: r.status };
    },
  },
  hermes: {
    sub: 'hermes',
    // Hermes Agent's own OIDC provider (sso.public_issuer: it accepts only an https issuer), its only sign-in since
    // 1.0.3.2, so it opens with YouEye ID by itself. No accounts or roles: everyone who gets in uses the same agent, so
    // the standard user is an "admin" there too. A new install is "Only me": node set-access.mjs hermes all_users
    // before the user's test.
    expect: { user: { admin: true } },
    start: { path: '/' },
    whoami: async ({ page }) => {
      const r = await pageFetch(page, '/api/auth/me');
      const signedIn = r.status === 200 && r.body?.provider === 'self-hosted';
      return { username: signedIn ? r.body.display_name : undefined, admin: signedIn, provider: r.body?.provider, status: r.status };
    },
  },
  siyuan: {
    sub: 'siyuan',
    // SiYuan's OIDC (custom provider, sso.public_issuer: it accepts only an https issuer). SiYuan has no accounts or
    // roles: everyone who gets in has full use of the workspace, so the standard user is an "admin" there too.
    expect: { user: { admin: true } },
    start: { path: '/check-auth', click: /^Sign in with OIDC$/i },
    settle: 3000,
    // SiYuan keeps no username: getConf answers code 0 only to a signed-in session, and the code its callback got
    // names the YouEye account in YouEye ID's database (used once exchanged; needs BOX_SSH).
    whoami: async ({ page, signin }) => {
      const r = await pageFetch(page, '/api/system/getConf', { method: 'POST', body: '{}' });
      const code = signin.urls.map((u) => new URL(u)).filter((u) => u.pathname === '/api/system/oidc/callback')
        .map((u) => u.searchParams.get('code')).find(Boolean) ?? '';
      const rows = psql('youeye-postgres', 'youeye', 'youeye_id', `select u.username from identity_auth_codes c join identity_users u on u.id = c.user_id where c.client_id = 'youeye-app-siyuan' and c.used_at is not null and c.code = '${code.replace(/[^A-Za-z0-9_-]/g, '')}'`);
      if (rows == null) return { skipped: 'BOX_SSH not set' };
      const signedIn = r.status === 200 && r.body?.code === 0;
      return { username: signedIn ? rows[0]?.[0] : undefined, admin: signedIn, status: r.status, code: r.body?.code };
    },
  },
  webtop: {
    sub: 'webtop',
    skip: 'The shared desktop uses the YouEye admission gate, with no app-level OIDC or user roles.',
  },
  drawio: {
    skip: 'The editor uses the YouEye admission gate, with no app-level sign-in or user roles.',
  },
  cliproxyapi: {
    skip: 'The management page uses the YouEye admission gate and one management key, with no app-level sign-in or user roles.',
  },
  'stremio-jellyfin': {
    skip: 'The page for making links uses the YouEye admission gate, with no accounts of its own; the private links work without a sign-in.',
  },
  subwave: {
    skip: 'Everybody listens without signing in, and the control room has one admin password of its own; no YouEye ID and no accounts for people.',
  },
  surfsense: {
    sub: 'surfsense',
    // SurfSense as of 2.4.0: no accounts and no OpenID Connect; a small script in its own start signs people in with YouEye ID
    // and gives them SurfSense's one kind of session. It knows no names and no admins, so this only tells signed in (its
    // API answers) from not (401). Opening the app starts the sign-in.
    start: { path: '/' },
    settle: 5000,
    expect: { admin: { admin: false } },
    whoami: async ({ page, who }) => {
      const r = await pageFetch(page, '/api/llm/connections');
      return { username: r.status === 200 ? USERS[who].username : '', admin: false, status: r.status };
    },
  },
  vert: {
    skip: 'The converter uses the YouEye admission gate, with no app-level sign-in or user roles.',
  },
  // Static editors that run in the browser.
  ...Object.fromEntries(['pdfcraft', 'vectorcraft', 'wordcraft', 'gridcraft', 'deckcraft', 'cadcraft', 'figcraft'].map((id) => [id, {
    skip: 'The editor uses the YouEye admission gate, with no app-level sign-in or user roles.',
  }])),
  // Native apps (YouEye-Canvas): opening the app without a session redirects to /api/auth/sso and YouEye ID.
  // The app's own session is a signed JWT cookie `ye-<id>-session` carrying username and isAdmin
  // (isAdmin = any YouEye group containing "admin"), which the app trusts on every request.
  ...Object.fromEntries(['notes', 'wiki', 'search', 'translate', 'weather', 'cinema'].map((id) => [id, {
    sub: id,
    native: true,
    start: { path: '/' },
    whoami: async ({ context }) => {
      const cookie = (await context.cookies()).find((c) => c.name === `ye-${id}-session`);
      if (!cookie) return { error: `no ye-${id}-session cookie` };
      const claims = JSON.parse(Buffer.from(cookie.value.split('.')[1], 'base64url').toString());
      return { username: claims.username, admin: claims.isAdmin === true, groups: claims.groups };
    },
  }])),
};
