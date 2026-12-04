# YouEye ID

YouEye ID is the box's OpenID Connect provider. It signs people in to the dashboard, the Control Panel and every
Market app. There is no external identity product: the code is `control-panel/src/lib/identity/` and the routes
under `control-panel/src/app/{application,oauth,identity,forward-auth}/`.

## Its name

YouEye ID's sign-in pages carry its name: `identity.name` in `youeye.yaml`, else `<server name> ID`
(`lib/identity/name.ts`). Setup stores `<server name> ID` unless the owner typed another name. A server rename
carries it along while it is still `<old name> ID`; a name the owner chose stays as it is.

The owner changes it in Settings → General → Server name and title, under "YouEye ID's name" (Title Studio). When it
is not `<server name> ID`, the page offers that name in one click. The save goes through the reconfigure path,
`POST /api/setup/reconfigure` with `{ "identity_name": "…" }` (admin, CSRF), which writes the whole `identity` block
back with the new name (`identity.provider` stays `youeye-id`, the only provider). The name is trimmed and must be 1
to 67 characters (the longest server name and " ID"); anything else is refused with 400 before anything changes. A
box renamed before its name followed renames keeps its first `<old name> ID` until the owner changes it here.

Apps take the name once, when their setup runs (`${identity.name}`, often the label of their sign-in button), so an
app installed before a change may keep showing the old name; the field's hint says so.

## Where it runs

- The Control Panel bundle (`/opt/app` in the `youeye-control` container) runs twice:
  - `youeye-control.service` on port 3000 (the Control Panel);
  - `youeye-id.service` on port 3001 with `IDENTITY_SERVICE=true` (YouEye ID).
- In identity mode, `proxy.ts` allows only the identity routes (`/identity/*`, `/application/o/*`, `/oauth/*`,
  `/forward-auth/caddy`, the favicon). `instrumentation.ts` starts only the back-channel logout sender there; the
  platform jobs (health monitor, update checks, backup scheduler, …) run in the Control Panel process only.
- The public host is `<subdomains.identity>.<domain>` from `youeye.yaml` (setup proposes `id`). It must differ from
  the dashboard host. The issuer base is `https://<identity host>` (`lib/identity/config.ts`).
- Data lives in the platform PostgreSQL (`youeye-postgres`, database `youeye`): tables `identity_*` (users,
  clients, sessions, codes, refresh tokens, consents, signing keys) and `admission_*` (who may open which app).
  Schema creation is in `lib/identity/store.ts` and `lib/admission/schema.ts`.

## Accounts

- Usernames: 3–32 characters of `[a-z0-9._-]`, starting with a letter (`username-policy.ts`). Passwords: 8–256
  characters (`password-policy.ts`), stored as scrypt hashes.
- A person is an admin when `is_admin` is set or they are in the group named exactly `admin`
  (`isIdentityAdmin` in `tokens.ts`). Making someone an admin adds `admin`; a user with no groups gets
  `youeye-users`. The People API (`/api/people`) changes the admin flag only; it has no free-form group editor.
- The first owner is recorded by the appliance claim (`identity_appliance_claim`). The owner and recovery access
  cannot be deleted or disabled.
- Deleting or disabling a user goes through one store transaction that also checks app data disposition and
  suspends the user in Pointer (`provider.ts` `updateUser`/`deleteUser`; details in
  [app-admission.md](app-admission.md)). A refusal answers 409 `disposition_required` with its reason. Every user
  has a reserved data namespace in each app that declares per-user data (the six bundled apps do), so deleting one
  needs `youeye user delete <user> --retain-data` (`?retainData=true`), which retains that data first.
- The sign-in page is `/identity/login`. Its POST needs an `Origin` equal to the page's own (login CSRF).
  Failed sign-ins are limited so that nobody who can reach a sign-in form can
  keep a user out (`lib/identity/sign-in-limit.ts`, since 0.6.19). The counts are in memory, at most 50,000
  entries; a Control Panel restart clears them.
  - **Source.** A sign-in's source is its client address, the TCP peer (`lib/auth/client-address.ts`, since 0.6.18).
    Through Caddy it is the `X-Forwarded-For` entry Caddy wrote (the client). Through an app's doorway it is
    the app's own address, whatever headers the app sends. An IPv6 address counts by its /64; IPv4 counts per
    address. With no client address, the source is one shared source. That covers loopback, an unknown peer, and the
    host's incusbr0 address, where every app whose bridge NATs arrives ([architecture.md](architecture.md#networks)).
  - **Lock per (username, source):** 10 failures in 15 minutes lock that username from that address until the window
    ends. The shared source is never locked.
  - **Limit per source:** 30 failures in 15 minutes across usernames stop that address (password spraying). Not for
    the shared source.
  - **IPv6 networks:** an IPv6 address also counts toward its /56 (100 failures in 15 minutes) and its /48 (300). Past
    either, that prefix gets 429 with `Retry-After` for every username, unchecked, without locking any username or
    touching other prefixes. IPv4 has no wider limit, because many homes share one carrier-grade NAT range.
  - **Slow-down per username, never a lock.** The username's first 5 failures in the window, from all sources, cost
    nothing. After that, a source that has just failed on it waits before its next try is checked: 2^(n−5) seconds,
    at most 60, where n is the username's failures. Early tries are answered "Too many sign-in attempts. Try again in
    N seconds." with HTTP 429 and `Retry-After`; they are not checked and count against nothing.
  - **The right password from somewhere else always works.** A source with no failure on the username is checked at
    once. So 10 wrong passwords from one address, or failures from many addresses, never stop the owner signing in
    from another address. Nobody can use up another source's turn, and after a typo the owner waits at most
    60 seconds.
  - **The shared source is one source.** Apps behind the shared NAT address, loopback callers and unknown peers get
    the slow-down only, and one of them can take the turn of another for a username (a try every 60 seconds keeps it
    waiting). No browser sign-in arrives there: browsers come through Caddy, also on the bare IP, and `port3000`
    listens on the host's 127.0.0.1 only. If Caddy's addresses cannot be read from Incus, every sign-in is the shared
    source until they can be read (the Control Panel logs a warning once a minute).
  - **A success** clears its own (username, source) count and wait, and gives the address its attempt back. It does
    not reset the username's count, so the owner signing in does not lift the slow-down for whoever is guessing.
  - **No existence oracle.** Unknown usernames are counted, slowed down and answered exactly like real ones, and cost
    the same password hash.
  - **A full store** first drops expired entries, then the least recently used entries that have no effect. An entry
    that locks a pair, stops an address or makes a source wait is never dropped, so a flood of random usernames
    cannot free an attacker.
    - Usernames and pairs may not use the last 5,000 entries. That reserve keeps the address limit on a new address
      and the slow-down on the shared source.
    - With no room for a username, a new pair waits the full 60 seconds.
    - With no room even in the reserve, a source that would otherwise have no limit is refused for now: answered
      "try again in 60 seconds", unchecked (fail closed).
  - The counts end with their window, or at once when the processes restart (`incus exec youeye-control --
    systemctl restart youeye-control youeye-id` on the box). `DELETE /api/auth/rate-limit` (an administrator) clears
    the Control Panel process's counts.
- The same limits, each scope with its own counts, guard:
  - the Control Panel's PAM login on a bare IP (`/api/auth/login`, scope `cp-login`). Spine also limits PAM checks.
    When Spine refuses to check (429, its limit; 503, its PAM queue full), the login answers 429 "try again
    in N seconds" with Spine's `Retry-After` (or reset time) as its own, never "Invalid credentials", and counts it
    against nothing;
  - the appliance claim and resume (`/api/appliance/claim`, scope `appliance-claim`), where a form error, a 409 and a
    server error count against nothing;
  - the owner reset (`/api/auth/reset-owner`, scope `owner-reset`). Its username is always the owner, so a wrong code
    locks only its address after 10 tries, and every source is slowed down, loopback too. A password the form refuses
    counts against nothing.

  The reset code itself pauses for 15 minutes after every 10 wrong tries, box-wide (Spine, `consoleaccess/reset.go`).

## Clients

Every OAuth client is a row in `identity_clients` (`ensureClient`). Kinds:

| Client ID | Who | Notes |
|---|---|---|
| `youeye-control` | Control Panel | callbacks `/api/auth/callback` and `/settings/api/auth/callback`; Spine writes its SSO env |
| `youeye-ui` | dashboard | callback `/api/auth/callback` on the dashboard host |
| `youeye-app-<appId>` | a Market app with `sso:` | created at install or when sign-in is turned on (`lib/market/sign-in.ts`) |
| `youeye-public-<uuid>` | a native client added by an admin | public (no secret), PKCE required, HTTPS or loopback redirects only (`/api/identity/public-clients`) |

- The two core clients are first-party: no consent screen. They are (re)created by
  `POST /api/identity/core-clients` (`core-clients.ts`).
- App clients get the scopes `openid profile email groups`, plus the app's role claim name when the manifest has
  `sso.role_claim`.
- A client may register a back-channel logout URI. It must be HTTPS on a managed host whose origin is a registered
  redirect, or the app's private `http://app-<id>.youeye:3000` (`http://youeye-ui.youeye:3000` for `youeye-ui`)
  (`createOAuthClient` in `provider.ts`).

## Endpoints

All paths are on the identity host. The app-facing ones are per client, so each app has its own issuer.

| Path | Purpose |
|---|---|
| `/application/o/<clientId>/.well-known/openid-configuration` | discovery for one client |
| `/application/o/authorize/` (also `/oauth/authorize`) | authorization code flow |
| `/application/o/token` (also `/oauth/token`) | `authorization_code` and `refresh_token` grants |
| `/application/o/userinfo` (also `/oauth/userinfo`) | claims for a bearer access token |
| `/application/o/revoke` | revoke an access or refresh token |
| `/application/o/<clientId>/end-session/` | RP-initiated logout |
| `/oauth/jwks` | public signing keys (RS256) |
| `/identity/session/check` | session check for native apps (client ID and secret in headers) |
| `/forward-auth/caddy` | Caddy's admission check for app hosts |

Rules (`application/o/authorize/route.ts`, `token/route.ts`):

- Only `response_type=code`. `openid` must be in the scope, and every scope must be one the client has.
- The redirect URI must match a registered one exactly.
- PKCE: `S256` only. Clients without a secret must use it.
- Client authentication: `client_secret_basic` or `client_secret_post`.
- Access and ID tokens live 1 hour. Refresh tokens rotate on every use and are issued only for a sign-in that has a
  YouEye ID session.
- Admission is checked at authorize, at code redemption, at refresh and on every userinfo call. A refused user gets
  `access_denied` back at the app's redirect URI.
- An authorization code lives 10 minutes and is redeemed once: `consumeAuthCode` marks it used in the one statement
  that reads it, so of two exchanges of the same code (even at the same moment) one gets the tokens and the other
  `invalid_grant`. Nothing is revoked on a second try: the person who signed in stays signed in.
- The sign-in and consent pages answer once (`lib/identity/submit-once.ts`): the first press disables their
  buttons and later presses send nothing. After Continue the consent page stays on screen until the app's callback
  answers, which can take seconds on an app's first sign-in (Nextcloud copies its sample files into the new
  account: about 4 s on a fast box), so it says "Opening <app>…" and that the first sign-in can take a little while.
  Before, a second press sent a second code with the same state, and Nextcloud refused it ("The received state has
  expired"). Back on the page from the browser's back/forward cache, the buttons work again.

### Issuer and the app network

- An app client's issuer is `http://id.youeye:3002/application/o/<clientId>/`. `id.youeye` resolves, on each app's
  own bridge, to that app's gateway, where an Incus proxy device forwards port 3002 to YouEye ID on 3001
  (`issuer.ts`; `lib/incus/app-network.ts`). The app never needs public DNS or the box's CA to talk to YouEye ID.
- Discovery splits the endpoints: `authorize` and `end_session` always use the public host (the browser goes
  there); `token`, `userinfo`, `jwks` and `revoke` use `id.youeye:3002`. An app that reads discovery through the
  public host gets public back-channel endpoints instead; the issuer stays the same.
- The core clients use the public issuer `https://<identity host>/application/o/<clientId>/`.

## Tokens and claims

- ID and access tokens are RS256 JWTs. The key is generated on first use and kept in `identity_secrets`.
  `POST /api/identity/signing-key/rotate` makes a new key; retired keys stay in JWKS for 48 hours.
- Access tokens: `typ: at+jwt`, audience `youeye-userinfo`, with `client_id`, `scope` and the session ID.
- ID token and userinfo claims (`oauthClaims` in `tokens.ts`, `userinfo` in `http.ts`):

| Claim | Value |
|---|---|
| `sub` | the user's UUID (stable; usernames can change) |
| `preferred_username`, `name`, `given_name`, `family_name`, `email` | from the account |
| `email_verified` | always `true` (YouEye sets the email) |
| `groups` | group names, e.g. `["admin"]` |
| `is_admin` | `true` for YouEye ID admins |
| role claim | only for apps with `sso.role_claim`, see below |

### Admins in apps

- Most apps map admins from the `groups` claim. The manifest's `sso.admin_group` (default `admin`) is passed to the
  app as `${sso.admin_group}`.
- An app that needs its own claim declares `sso.role_claim: { claim, admin_value, default_value }`. When the app
  requests the claim name as a scope, YouEye ID adds it to the ID token and userinfo: `admin_value` for YouEye ID
  admins, `default_value` for everyone else. A list value is sent as a JSON array.
- A role claim may not use a reserved name (`sub`, `groups`, `is_admin`, `email`, the other standard claims and
  scopes; `reserved-claims.ts`). The manifest validator refuses it, and `roleClaims()` never sends it.

## Sessions and sign-out

- Signing in sets the `ye-id-session` cookie on `.<domain>` (HttpOnly, SameSite=Lax). It carries a session ID in
  `identity_sessions`. A session ends after 7 days idle or 30 days in total (`store.ts`).
- The Control Panel and the dashboard have their own session cookies on top (`ye-session` in the Control Panel).
  Each sign-in attempt uses its own short-lived OAuth transaction cookie, so parallel sign-ins in several tabs or
  iframes do not collide.
- `end-session` revokes the YouEye ID session, clears the cookie and queues back-channel logout. A
  `post_logout_redirect_uri` must be registered for the client; an `id_token_hint` must match the current session
  (another person's, or another live session's, is `400 session_mismatch`). A valid hint when no session is left (signed
  out in another tab or app, or expired) is a finished sign-out: a 303 to the redirect (the dashboard when none was
  sent), with no cookie touched.
  With a valid hint it signs out at once. The hint may have expired (an ID token lives an hour): its signature, issuer
  and audience still count, for up to 30 days after its expiry (`ID_TOKEN_HINT_MAX_AGE`, the dashboard's session
  length). A hint that does not verify (another client's, signed with a key retired since) counts as none.
  Without one, while someone is signed in, it shows a confirmation page ("Sign out of <site>?",
  `lib/identity/end-session-confirm.ts`) whose **Sign out** posts back to the same URL; the POST needs YouEye ID's own
  `Origin` and answers 303 to the redirect. Before 0.6.21 a bare GET signed out, so any page could end the user's
  session with a link or an image. Nobody signed in: it redirects at once.
- The dashboard signs out in one click: its sign-in (`ui/src/app/api/auth/callback`) keeps the verified ID token in
  `ye-ui-id-token` (HttpOnly, SameSite=Lax, path `/api/auth/logout`, so no other request carries it; not kept if over
  3800 bytes), and `POST /api/auth/logout` sends it as `id_token_hint` when its `sid` is the session being ended, then
  clears it. A dashboard session made before this has none and is asked once. The logout POST is same-origin only
  (`shared/same-origin.ts`, as the Control Panel's): a cross-site one answers 403 and clears nothing.
- The confirmation and the error page (`lib/identity/error-page.ts`) are in the signed-in person's language, then the
  box's, then English (`lib/identity/page-language.ts`, as the consent page; their text is in the catalogues). The
  password sign-in page (`app/identity/login/route.ts`) is in the box's language, else English (nobody is signed in
  there): its title, labels, button, footer and every error it shows come from the catalogues,
  and `<html lang>`/`dir` follow.
- Back-channel logout (`backchannel-logout.ts`): every client the session signed in to that registered a logout URI
  gets a signed `logout_token` (with `sid` and the back-channel event) by POST. Deliveries sit in a database queue;
  `youeye-id.service` sends due ones every 30 seconds and retries with exponential backoff (up to 1 hour apart) until
  the app answers `204`, at most 10 attempts within 23 hours (`lib/identity/store.ts`). A delivery is
  dropped if the client or its URI changed meanwhile. For app clients, an HTTPS URI is delivered straight to the
  app's primary container on its own network, at an address the host checks.
- **Sign out everywhere** (Settings → Profile; `POST /api/identity/sign-out-everywhere`) needs the current
  password. It queues logout for all of the user's sessions and revokes them.
- Apps with their own session can stay signed in until their session ends. Back-channel logout and native session
  checks make this faster where the app supports them; nothing forces every app to sign out at once.

## Who may open an app (admission)

Each installed app has one admission policy (`shared/admission.ts`, `lib/admission/`):

- **Mode:** `owner`, `all_users` (the default for a new install since 0.6.20, unless the manifest says
  `default_access: owner`; apps installed before keep `owner`), `groups` or `users`. The installing admin is the
  owner and is always admitted. Being an admin does not admit anyone by itself.
- **Public access:** when on, Caddy lets anyone reach the app's URLs without a YouEye ID session. It is for apps
  that protect themselves, and it is the "Only <site> users" switch turned off (install dialog and Access settings,
  since 0.6.19). A manifest from a market (the official one, or one the owner added and trusted) can set
  `public_access: true`; the install then starts with the switch off and applies it once the app is healthy (audited
  as `public_access_at_install`). Apps added by URL, and bundle members, start on. Apps with no sign-in of their own, or that trust the login header,
  stay locked on ([app-admission.md](app-admission.md)).
- Inactive or deleted users are always refused. Pending, quarantined, malformed or missing policies refuse.
- Change it in Settings → Apps → the app → Who can use it, or with `GET`/`PUT /api/market/apps/<id>/access` (admin, CSRF, current
  revision). The old forward-auth toggle `POST /api/market/forward-auth` is refused (`409`).
- The core clients only need an active user. A client with no admission mapping is refused.

The full contract (revisions, UI projection, retained data, backup) is in [app-admission.md](app-admission.md).

### The forward-auth check

Every app route in Caddy first calls `/forward-auth/caddy` on YouEye ID (`lib/identity/forward-auth.ts`):

1. Caddy strips any incoming `X-YouEye-*` headers (the match-less `security-header-strip` route; an app install
   dropped it before 0.6.21, so the Control Panel puts it back at every start). An app-to-app grant route (a `proxy:`
   connection, `app-grant-*`) skips this check and can sit before the global strip, so it deletes those headers
   itself, with the caller's `X-Youeye-App-Token` (older grant routes are fixed at Control Panel start, which
   also puts the `app-grant-token-deny` route after them: a request with an app token that matches no grant gets
   `403`).
2. The host and path select the app's admission route. No match → `403`.
3. An exact registered machine callback (a native app's back-channel logout POST) passes.
4. If public access is on and applied, the request passes.
5. Otherwise the request needs a live `ye-id-session`. No session → redirect to `/identity/login`. Not admitted →
   `403` (`503` while the policy is pending).
6. Admitted requests get `X-YouEye-Username`, `-Groups`, `-Email`, `-Name` and `-Uid` from YouEye ID.

Decisions are cached briefly in the process; the cache key includes the policy revision, so a policy change takes
effect at once. WebSocket upgrades get the same check.

## How apps are wired

The Market does the wiring from the manifest; see [market.md](market.md) (Sign-in section),
[app-manifest.md](app-manifest.md) (`sso:`, `forward_auth`, `public_access`) and
[app-environment.md](app-environment.md) (`${sso.*}`). In short:

- **Env:** the app takes OIDC from environment variables (`sso.env` with `${sso.client_id}`,
  `${sso.client_secret}`, `${sso.discovery_url}` …). Sign-in is always on.
- **Setup file:** `setup/sso.yaml` configures OIDC through the app's API, CLI or a config file. Sign-in can be
  turned on and off (`GET`/`PUT /api/market/app/<id>/sign-in`); off runs `remove:` and deletes the client.
- **No `sso:`:** the app keeps its own accounts. It is still behind the forward-auth check.

An app with `sso:` gets an Incus proxy device to YouEye ID (gateway port 3002), egress to it, and the Caddy root CA
in its OCI containers. The first time a user opens an app client, YouEye ID shows a consent page with the scopes
and any runtime permissions. Consent is stored per user and client and asked again only for new scopes. The page's
answer (`POST /application/o/authorize`) counts only with an `Origin` equal to the page's own: apps are same-site
with `id.<domain>`, so the `SameSite=lax` ID cookie alone would let an app's page post an approval.
A signed-in user reads or withdraws their own consent with `GET`/`DELETE /api/identity/consents/app/<appId>`.

## Changing the domain or identity host

`POST /api/identity/route` (admin, with the CSRF token or the CLI token; nothing in the UI or the CLI calls it) or
the domain change in Settings runs the server rename (`lib/reconfigure`) as a user operation: it waits for a busy
lifecycle lock and answers HTTP 409 when the lock stays busy. App
clients and URLs are updated by the normal reconfigure steps. Pointer keeps a trust record of the issuer, so the
rename first checks that the installed Pointer has its identity-transition command
(`lib/pointer/identity-transition.ts`). If not, or if Pointer's stored identity is unexpected, the rename stops
before any change. During the identity stage the CP changes settings and routes, runs Pointer's transition, writes
its env and checks readiness. If that stage fails, the CP restores the old settings and routes and reverses the
transition. Later DNS, certificate and app steps are not part of that rollback. Never repair a failed rename by
deleting Pointer's database.

## Sign-in return addresses

After sign-in, `/identity/login` returns to the form's `return_to`, else the query's `return_to`, else the
dashboard (`lib/identity/login-return.ts`). A return URL must be HTTPS on the identity host, the dashboard host or
the bare domain, with no credentials or fragment. Anything else falls back to the dashboard; it never becomes an
open redirect. The identity host's `/` also goes to the dashboard. Sign-in pages are sent with
`Cache-Control: no-store`. When debugging a failed return, record paths and whether the return field was present;
never record passwords, cookies, OAuth state or codes.

## Admin and test endpoints

- `POST /api/identity/pilot` (admin, CSRF): creates a user and a client in one call, for tests.
- `POST /api/identity/core-clients`: re-creates the Control Panel and dashboard clients and their SSO env.
