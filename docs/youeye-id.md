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

- YouEye ID runs the Control Panel's code with `IDENTITY_SERVICE=true`, in its own Incus OCI container `youeye-id`
  (static address offset 18 on `incusbr0`, port 3001), made by Spine from the release's Control Panel image
  (`corepart.IdentitySpec`, `spine/internal/identityhost/`). The image has no shell; the container keeps nothing.
  - It holds no Incus certificate, no Spine control socket and no Control Panel data folder. Its only folder is
    `/etc/youeye-id`, a read-only mount of `/var/lib/youeye-state/core/id/etc` on State, which the Control Panel
    can't see: `id.env`, `database.url` (its runtime login), `service-token`, `control-address`. Spine writes them
    and restarts the container to change them. What sign-in needs from the host comes through Spine's **narrow
    door**: a second Spine socket, passed in as `/run/youeye/spine.sock` (an Incus proxy device, `spine-door`), that
    answers only a few reads (health, an allow-list of `youeye.yaml`, Caddy's and the bridge's addresses, the
    forward-auth apps' addresses, whether the system database is being moved, the dashboard's name for the sign-in
    page) and one write, the app-launch consent the person gives on YouEye ID's page, passed to the dashboard
    (`spine/internal/api/identity_door.go`). Every other path is 404.
  - Its network ACL `ye-identity` lets in only port 3001 and lets out only PostgreSQL (`youeye-postgres:5432`) and
    the dashboard (`youeye-ui:3000`); the dashboard reaches it only through its identity proxy, never directly.
  - Everything that addresses YouEye ID (Caddy's routes for the identity host and forward auth, the apps' doorways
    to port 3001, the dashboard's identity proxy, the apps' egress ACLs) points at `youeye-id`. Routes a restored
    backup from an older box brings (to port 3001 of `youeye-control`) are rewritten to it.
  - A System update makes a new `youeye-id` from the new image in its `apply-cp` step, after the Control Panel's
    schema step, and keeps the old one as `youeye-id-previous` until the update commits; a recovery gives the old one
    back ([core-release-contract.md](core-release-contract.md#core-parts-from-images)). When the Control Panel needs
    it restarted (the box's address changed), it asks Spine (`POST /api/core/identity/restart`), which answers once
    YouEye ID serves its signing keys again.
  - A fresh install makes `youeye-id` once the Control Panel has made its database ([Its database](#its-database)).
  - Boxes before 0.8.0 ran it in a system container, or beside the Control Panel in `youeye-control`; they can't
    update to 0.8.0.
- In identity mode, `proxy.ts` allows only the identity routes (`/identity/*`, `/application/o/*`, `/oauth/*`,
  `/forward-auth/caddy`, the favicon), and `instrumentation.ts` starts no background job. The platform jobs (health
  monitor, update checks, backup scheduler, the back-channel logout sender, …) run in the Control Panel process.
- The public host is `<subdomains.identity>.<domain>` from `youeye.yaml` (setup proposes `id`). It must differ from
  the dashboard host. The issuer base is `https://<identity host>` (`lib/identity/config.ts`).

## Its database

- YouEye ID's data is its own database **`youeye_id`** in the system PostgreSQL (`youeye-postgres`): its tables are
  `identity_*` (people, clients, sessions, codes, refresh tokens, consents, signing keys, …) and `admission_*` (who
  may open which app; `admission_passes` records one-time passes over the policies, such as 0.10.0's "Only me" for
  apps that sign in with YouEye only). No key from another table points into them and every write to them stays among them. Schema:
  `lib/identity/store.ts` and `lib/admission/schema.ts`; the database and logins: `lib/postgres/identity-database.ts`.
- Two logins, neither a superuser and neither able to make roles or databases:
  - `youeye_id_app`: rows only (`SELECT`, `INSERT`, `UPDATE`, `DELETE` on the tables and their sequences), no
    `CREATE`, owns nothing. YouEye ID in `youeye-id` holds this one and no other: Spine writes its URL to
    `/etc/youeye-id/database.url` (mode 0600) when it makes `youeye-id`.
  - `youeye_id_owner`: owns the schema `public` of `youeye_id` and every object in it. Only the Control Panel holds
    its password (`Data/postgres/.youeye_id_owner_password`, beside the platform one), and uses it only for the
    schema step of a System update or a fresh install, the check after it that the tables are there (no rows read),
    and a full restore's same setup (`withIdentityDatabase` in `lib/identity/database.ts`; any other use is refused
    in code). Backups dump `youeye_id` whole inside the PostgreSQL container, and the independent copy reads YouEye
    ID's keys through its internal API.
  - The database itself is owned by `youeye` like every platform database (a System update's checkpoint requires
    it); `CONNECT` is revoked from everyone else. `pg_hba.conf` starts with a block of ours
    (`# youeye-id begin` … `# youeye-id end`) that lets `youeye_id_app` in only from youeye-id's address and
    `youeye_id_owner` only from youeye-control's, rejects both from anywhere else, and rejects every other login
    (the platform's `youeye` included) from youeye-id's address. The block is put back at
    every System update's schema step and after the system database moves to a newer PostgreSQL.
- **Tables from an older backup.** Boxes before 0.8.0 kept these tables in the platform database `youeye`. When a
  backup from such a box is restored, `youeye_id` is dropped and made again, and the schema step copies the tables
  from the restored `youeye`: an allow-listed `pg_dump`/`pg_restore` of the 31 tables those boxes had (later tables
  are made empty by the schema step) (anything else in the list
  refuses the copy), every table's row count compared, then this release's schema and the grants; a row in
  `identity_database_origin` records that it finished (a `youeye_id` without it is an unfinished attempt, dropped
  and made again). The tables in `youeye` stay as they were.
- A fresh install makes `youeye_id`, its logins and its tables in the deployment's infrastructure step, then
  installs `youeye-id`.
- Backups list `youeye_id` beside `youeye` (`backup-meta.json`; `youeye_id` and `pointer` are optional names). A
  backup from before YouEye ID had its own database restores on this release, on a fresh install or in place:
  `youeye` is restored, then its tables are copied into `youeye_id` (above), and YouEye AI keeps this box's own
  configuration folder, which such a backup does not have, and is configured again from the restored settings
  ([control-panel.md](control-panel.md#backups)). An independent copy gives both logins new passwords on the copy.

## The Control Panel's way in: the internal API

- The Control Panel holds no login YouEye ID's code runs on and reads none of its tables. What it needs (People,
  Access, app installs and removals, the session check, sign-out, the admission projection, removals, copies) it
  asks YouEye ID through its **internal API**: each operation is one named function of YouEye ID's own code
  (`identityOperation` in `lib/identity/internal-api.ts`; `lib/identity/operations.ts` lists the modules). In the
  Control Panel the call is a `POST /internal/v1/<name>` with the arguments as JSON; YouEye ID answers with the
  result, or with the error (its name, message, code and details: 422), so callers tell a refusal from a failure as
  before; 503 when its database could not run the call (below). There is no operation that runs SQL it is given, and none that hands out a signing key.
- A call carries the service token Spine makes (`/var/lib/youeye/config/identity-service-token` in the Control
  Panel, its copy `/etc/youeye-id/service-token` in youeye-id) and must come from youeye-control's address. Any
  other process with the code (the Control Panel itself) refuses the calls. Caddy's routes never forward `/internal/`, and the Control Panel's own
  server answers it with 404.
- The session check is a call too, kept for 5 seconds per session (`lib/auth/session.ts`).

## When it does not answer

YouEye ID that runs but cannot reach its database counts as not answering: its internal API answers 503 for any
call its database could not run (not reachable, its login refused, paused for a move, no turn on its one connection
in time; `PlatformDatabaseUnavailableError` in `lib/postgres/platform-transport.ts`), and 422 only for what an
operation refused.

- API calls the Control Panel makes to YouEye ID answer **503** `{"error": "YouEye ID is not answering. Try again in a
  moment.", "code": "identity_unavailable"}` with `Retry-After: 30`, instead of a 500 (`lib/identity/unavailable.ts`):
  the session check (`requireAuth`: a session cookie YouEye ID could not vouch for), People, the account routes,
  Access and app installs. The box-password sign-in's session does not need YouEye ID and keeps working.
- Signing in with YouEye ID needs it: the sign-in pages (`/login`, `/settings/login`) ask it first (3 s) and, when
  it does not answer, say so and how to reach the Control Panel now: the box-password sign-in on the box itself,
  through an SSH tunnel to the Control Panel's raw port (`ssh -L 3000:127.0.0.1:3000 <user>@<box IP>`, then
  `http://localhost:3000`; [control-panel.md](control-panel.md#setup-hosts-and-cookies)).
- Signing out still ends the Control Panel session; YouEye ID's own session ends with a sign-out from it, or when
  it expires.
- The background work that needs it (the back-channel sign-out sender, the admission projection, removals whose 7
  days have passed, the admission reconcile at start) tries again on its next round.
- Health checks it every pass (a call to its database through the API, 10 s): **System → Services** shows YouEye ID,
  and two passes without an answer (about a minute) open the issue `service.id.down` ("YouEye ID is not answering",
  severity error: it does not refuse installs or the System update that may fix it), resolved when it answers.
  `youeye doctor` lists it with where its log is.
- Its log: `youeye logs id` (its console output since the container last started).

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
  has a reserved data namespace in each app that declares per-user data (the six bundled apps do), so removing one
  needs `youeye user delete <user> --retain-data` (`?retainData=true`), which retains that data first; Settings →
  People always does.
- **Removing a person can be undone for 7 days** (`lib/identity/removal.ts`, since 0.6.24). A deleted YouEye ID can
  never come back (its principal is tombstoned), so a removal is a state before the delete: the person is disabled,
  signed out everywhere (as "Sign out everywhere") and their data retained, with `removed_at`, `removed_by`,
  `removal_due_at` (+7 days) and `removal_error` on their `identity_users` row. An older release sees them as
  disabled. If the data step succeeded and the mark then fails (YouEye AI not answering, a refusal), the data is
  handed back under the same locks before the error, so a later removal keeps it again.
  - After a System rollback the older release can enable a removed person, leaving the mark: an active person is
    never removed. The minute loop (or a new removal of them) hands what the removal kept back, whatever the date,
    and clears the mark; People lists them as present.
  - `DELETE /api/people/<id>` removes (`?retainData=true` retains first) and answers `{ retainedDataApps,
    restorableUntil }`; a person already removed is 409 `already_removed`. Every refusal is 409 with its reason and a
    `code`, never 500. `GET /api/people` and `GET /api/apps/identity/users` carry `removedAt`, `restorableUntil` and
    `removalError`.
  - **Restore** (`POST /api/people/<id>/restore`, `youeye user restore <user>`, Settings → People → Removed) works
    until `removal_due_at`: under YouEye ID's lifecycle and those of the apps involved, the person's records this
    removal quarantined (the installations with a `data_retained_quarantined` audit row for them since
    `removed_at`) go back to `active` (`retained` where the app was removed keeping its data), each policy's revision
    +1, audit `data_restored`; then they are enabled again. It answers `{ restoredApps, lostApps }`: a lost app's
    records are `deleted` by now (removed with its data). After the date, or for a person not removed, it is 409.
    YouEye AI is asked first: if it is not answering, Restore (like the removal) is 409 `operation_in_progress` with
    nothing changed. If it stops between YouEye ID's commit and its own step, the person is restored and the 409 says
    so; saving them in Manage enables them in YouEye AI again. For a person an older release enabled, the mark is
    cleared only once YouEye AI has taken them back (the loop tries again an hour later).
  - Enabling a removed person through Manage or `PATCH` is refused (409 `disposition_required`): Restore is the way.
    A Restore tried again after a failure counts an app whose data it already handed back as restored, not lost.
  - Reinstalling an app that kept its data while a person with data in it is removed adopts the data; that person's
    record stays quarantined (as a deleted person's does) until Restore hands it back.
  - **Final.** A minute loop (started with the admission projection loop after setup) makes each due removal final:
    whatever an app registered for the person meanwhile is retained too, then the account is deleted as before,
    by the administrator who removed them while still one, else the appliance owner. A refusal is kept in
    `removal_error` (People shows "Removal waiting"), logged once and tried again an hour later. **Remove now**
    (`?now=true`, `youeye user delete <user> --now --yes`, or on the removed person in People) makes it final at
    once; it destroys no data. A removed person's username stays taken until the removal is final: creating it
    answers 409 `username_held` with the date (a taken one, 409 `username_taken`). Their email is held too: creating a
    person with it, or changing someone's email to it, answers 409 `name_held` (`field: email`, "<email> belongs to a
    person removed until <date>: restore them, or choose another").
  - **Held names.** Market apps find a YouEye ID account by username or email, so a new person given a removed
    person's name or address would sign in to the old account and see its data. When a removal becomes final its
    username and email go to `identity_held_names` (before the account is deleted) and stay there while YouEye keeps
    the data: creating a person with either, any case, or changing someone's email to it answers 409 `name_held`
    with its `field` ("<name> belonged to a removed person whose data YouEye keeps: choose another"; People shows it
    under the field). Only deleting that person's kept data frees them (`releaseHeldNames`).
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
  - The counts end with their window, or at once when the processes restart (`incus restart youeye-control` and
    `incus restart youeye-id` on the box). `DELETE /api/auth/rate-limit` (an administrator) clears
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
  (`checkBackchannelLogoutUri` in `provider.ts`). A Market app's HTTPS URI may carry a query string (an app behind
  mod_auth_openidc takes logout at `<redirect URI>?logout=backchannel`); credentials, a fragment or a port never. An
  app update sets, changes or clears it when the new release's `sso.backchannel_logout` differs
  (`setOAuthClientBackchannelLogout`; see [market.md](market.md#updates)).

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
  gets a signed `logout_token` (with `sid`, `sub`, `jti` and the back-channel event; `typ: logout+jwt`, valid 24 hours)
  by POST, form-encoded. Deliveries sit in a database queue (`identity_logout_deliveries`, with the person and, for an
  access change, the fixed issue time); the Control Panel process sends due ones every 30
  seconds (it has the apps' addresses and a route to their networks, which YouEye ID has not) and retries with
  exponential backoff (up to 1 hour apart) until the app answers `200` or `204`, at most 10 attempts within 23 hours
  (`lib/identity/store.ts`). Any other answer, a redirect included, is retried.
  - **Each attempt is signed again**: a new `jti` and `iat` = the time of the attempt, because apps refuse a token
    a few minutes old or one they have seen (Immich after 2 minutes, TREK after 5). A notice sent because someone's
    access to the app was taken away keeps its cut-off as `iat` at every attempt, so it never ends a session granted
    after it. A row queued by an earlier release is sent with the token it stored.
  - A delivery is dropped if the client or its URI changed meanwhile, if the client no longer takes part in a session
    that is still there, or if the URI is not one a client may register. A session that is gone went with its person
    (Remove now deletes them right after queueing their sign-outs) or ended more than a day ago (below): its
    deliveries are still sent.
  - For app clients, an HTTPS URI is delivered straight to the app's primary container on its own network, at an
    address the host checks, with the URI's path and query string. The request names the app as it is reached from
    outside: `Host` and `X-Forwarded-Host` are the app's host and `X-Forwarded-Proto` is `https` (apps that check
    their trusted domains, Nextcloud among them, refuse a bare address).
- **What it keeps** (`lib/identity/prune.ts`): YouEye ID removes ended sign-ins a minute after it starts and then
  daily, in its own container. Authorization codes go an hour after they were used or expired; sessions a day after
  they ended (signed out, revoked, 7 days idle or 30 days old), with the apps that took part and their refresh tokens.
  Refresh tokens go a whole family at a time, once the family was revoked a day ago or none of its tokens has been
  usable for a day; while one is usable the family stays whole, so a used token presented again still revokes the
  family and the session; a family left with no tokens (its app or person was removed) goes an hour after it was made.
  Revoked access tokens go once they expire, and sign-out notices after two days (they are
  sent for 23 hours at most). A token or code that was removed is refused like an unknown one.
- **Sign out everywhere** (Settings → Profile; `POST /api/identity/sign-out-everywhere`) needs the current
  password. It queues logout for all of the user's sessions and revokes them.
- Apps with their own session can stay signed in until their session ends. Back-channel logout and native session
  checks make this faster where the app supports them; nothing forces every app to sign out at once. An app's
  Market page says which it is ("Signing out": with the box's account for native apps and apps that declare
  `sso.backchannel_logout`, else separately in the app; `signsOutWithAccount`, `lib/market/signs-out.ts`). An app
  behind the YouEye gate is closed at its next request after sign-out either way.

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
   So does a request on the app's `gate_bypass:` list (since 0.9.0, an app that signs in with YouEye only, while
   that switch is on): the method and the path as the client sent it, which must equal its normalised form, match a
   listed path by whole segments. It gets no identity headers; the app checks its own API key
   ([app-admission.md](app-admission.md), "Sign in with YouEye only"). Since 0.10.0 a listed path may hold one
  `{int}` segment, which matches digits only.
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
- **`gate_bypass:`:** an app with one admin account turns its own login off (`${access.youeye_sign_in}`) and
  signs in with YouEye only; its API paths pass on its own key. The administrator chooses at install and in the
  app's Access settings.

An app with `sso:` gets an Incus proxy device to YouEye ID (gateway port 3002), egress to it, and the Caddy root CA
in its OCI containers. The first time a user opens an app client, YouEye ID shows a consent page with the scopes
and any runtime permissions. Consent is stored per user and client and asked again only for new scopes. The page's
answer (`POST /application/o/authorize`) counts only with an `Origin` equal to the page's own: apps are same-site
with `id.<domain>`, so the `SameSite=lax` ID cookie alone would let an app's page post an approval.
A signed-in user reads or withdraws their own consent with `GET`/`DELETE /api/identity/consents/app/<appId>`.

## Changing the domain or identity host

`POST /api/setup/reconfigure` with `subdomains.identity` changed (admin, with the CSRF token or the CLI token; send
the whole `subdomains` map, as it replaces the saved one) or
the domain change in Settings runs the server rename (`lib/reconfigure`) as a user operation: it waits for a busy
lifecycle lock and answers HTTP 409 when the lock stays busy. App
clients and URLs are updated by the normal reconfigure steps. Pointer keeps a trust record of the issuer, so the
rename first checks that the installed Pointer has its identity-transition command
(`lib/pointer/identity-transition.ts`). If not, or if Pointer's stored identity is unexpected, the rename stops
before any change. During the identity stage the CP changes settings and routes, runs Pointer's transition, writes
its env and checks readiness. If that stage fails, the CP restores the old settings and routes and reverses the
transition; if that fails too, the CP keeps trying it by itself. Later DNS, certificate and app steps are not part of
that rollback: a rename stopped there is run again (by the box from its kept request, or by the owner). See
[Changing the server address](control-panel.md#changing-the-server-address). Never repair a failed rename by deleting
Pointer's database.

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
