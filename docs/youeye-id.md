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
  before; 503 when its database could not run the call (below). An operation this YouEye ID does not have (an older
  one beside a newer Control Panel) answers 404 "No such operation": the caller gets `IdentityOperationMissingError`,
  an answer and not "not answering", and uses the older operations instead (the admission loop does). There is no
  operation that runs SQL it is given, and none that hands out a signing key.
- A call carries the service token Spine makes (`/var/lib/youeye/config/identity-service-token` in the Control
  Panel, its copy `/etc/youeye-id/service-token` in youeye-id) and must come from youeye-control's address. Any
  other process with the code (the Control Panel itself) refuses the calls. Caddy's routes never forward `/internal/`, and the Control Panel's own
  server answers it with 404.
- The session check is a call too, kept for 5 seconds per session (`lib/auth/session.ts`).
- **youeye-api** ([youeye-api.md](youeye-api.md)) uses the same door for four operations only (`API_OPERATIONS`:
  `agents.apps`, `agents.check`, `agents.record`, `agents.site`), with its own key (`/etc/youeye-id/api-token`) and only from the
  address in `/etc/youeye-id/api-address`. Both are read at each call; any other operation from it is refused.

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
  - **Drive.** The removal dialog also asks whether the person's Drive Home is deleted when the removal is final
    (`?deleteHome=true`; unticked, the Home stays until an admin deletes it); each removal asks again, and Restore
    unmarks it. Their Drive connections end at once and their device passwords wait for a Restore ([Drive](drive.md)).
  - Enabling a removed person through Manage or `PATCH` is refused (409 `disposition_required`): Restore is the way.
    A Restore tried again after a failure counts an app whose data it already handed back as restored, not lost.
  - Reinstalling an app that kept its data while a person with data in it is removed adopts the data; that person's
    record stays quarantined (as a deleted person's does) until Restore hands it back.
  - **Final.** A minute loop (started with the admission projection loop after setup) makes each due removal final:
    whatever an app registered for the person meanwhile is retained too, then the account is deleted as before,
    by the administrator who removed them while still one, else the appliance owner. A refusal is kept in
    `removal_error` (People shows "Removal waiting"), logged once and tried again an hour later. **Remove now**
    (`?now=true`, `youeye user delete <user> --now --yes`, or on the removed person in People) makes it final at
    once; it destroys no data. Their app keys (the vault, docs/app-manifest.md "App keys") stay through the 7 days but
    are never handed out while they are removed; when the removal is final each key YouEye made is removed in its app
    (the app's api-user `remove:` steps, best effort) and their vault entries go. An hourly pass removes any entry of a
    person YouEye ID no longer has. A removed person's username stays taken until the removal is final: creating it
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
- **An app client on the public issuer** (manifest `sso.public_issuer`, 0.11.0+; the `public_issuer` column of
  `identity_clients`): for OIDC clients that refuse an http issuer (SiYuan's go-oidc, several Python libraries).
  Its discovery, ID tokens and logout tokens carry `https://<identity host>/application/o/<clientId>/`
  (`usesInternalIssuer` in `issuer.ts`), and its `${sso.issuer}` and `${sso.discovery_url}` are the https ones. The
  app reaches the identity host through the box's own address (its egress rule allows it) and trusts its certificate
  through the box's CA bundle mounted in every app with `sso:`. Turning the field on or off in a release changes the
  installed client's issuer at the update (`set-sso-issuer`, undone by a rollback); an app that signs in through
  `setup/sso.yaml` keeps its issuer kind until sign-in is turned off and on again, so its setup file and its client
  always agree.
- **A domain rename changes a public issuer.** The issuer of such a client follows the identity host, so after a
  rename it is `https://<new identity host>/application/o/<clientId>/` (the app's `${sso.issuer}` and
  `${sso.discovery_url}` follow at the rename). An app that keys its people by issuer and subject, rather than by
  e-mail or username, may then see them as new people and make new accounts for them. Clients on the internal issuer
  keep `http://id.youeye:3002/…` through a rename.
- **The box's names inside app networks.** Each app bridge answers the box's names itself, with the address Pi-hole
  gives them (`appBoxNamesDnsConfig` in `lib/incus/app-network.ts`): `address=/<domain>/<ip>` for the domain and every
  name under it, and `address=` plus `local=` for the identity host alone, so the bridge answers its AAAA with no data
  instead of passing it on. Pi-hole has a host record for the identity host, the Control Panel, Pi-hole's own page, the
  dashboard when it has a name of its own, and every installed app's web address (`syncBoxHostRecords` in
  `lib/apps/box-names-dns.ts`), so their AAAA get no data too, on the bridges and for the household. Without that the
  upstream answered NXDOMAIN for a name under a local domain, and musl-based programs (Alpine-based images) gave up on
  the name although its A record exists. The domain itself gets no host record and no `local=`, so its MX, TXT and NS
  (the certificate's DNS check) still come from its name servers. A domain or address change writes Pi-hole and every
  bridge at once; a bridge whose app is busy (an update, a removal) and host records that could not be written then
  follow at the health pass, which never writes names older than the last change. Host records that can't be written are
  removed meanwhile, so the names answer from the wildcard line at the new address.
- **CORS on an app's own documents.** A browser-side OIDC client (Grimmory's web app reads the per-app discovery
  document) gets `Access-Control-Allow-Origin` for the app's own address: the request's `Origin` when it is one of the
  client's redirect origins, never `*` and never with credentials (`client-cors.ts`).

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
in its OCI containers (an update that adds `sso:` gives an installed app the same; market.md, "Updates"). The first time a user opens an app client, YouEye ID shows a consent page with the scopes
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

## AI agents

An AI agent signs in with the person's YouEye account to the box's `/mcp` (served by youeye-api,
[youeye-api.md](youeye-api.md)), or the person gives a script a personal key. All of it is in `lib/identity/agents.ts`,
its tables in `agents-schema.ts` (part of YouEye ID's schema).

- **Registration** (`POST /oauth/register`, RFC 7591): public clients only (`token_endpoint_auth_method` `none`),
  `client_id` `youeye-agent-<uuid>`, return addresses on the person's computer (`http://127.0.0.1`, `localhost` or
  `[::1]`, any port at use: RFC 8252), a reverse-DNS app scheme (`com.example.app:/…`, RFC 8252 7.1) or a known
  agent's own word (`cursor`, `vscode`, `vscode-insiders`, `windsurf`, `zed`); never a web site and no other one-word
  scheme, since browsers' own (`microsoft-edge:https://…`, `googlechrome://…`, `x-safari-https://…`,
  `view-source:…`) would open a web site with the code. Of a list, those allowed are registered and the rest dropped
  (VS Code sends a web address beside its loopback one); none allowed is refused. The consent page checks a return
  address by these rules again, so an agent registered before them cannot use one they refuse. At most 10
  registrations an hour from one address (the client address of `lib/auth/client-address.ts`, an IPv6 one by its
  /64; those whose address is not known share 100), 1000 in all, counted under one lock, so one computer cannot keep
  the others from registering. Registered agents no grant names go
  after a day.
- **Consent** (`/oauth/agent/authorize`): PKCE S256 and `resource=https://<domain>/mcp` (RFC 8707; the only resource)
  are required. The page names the agent and the person, says where the answer goes (a program on this computer,
  `localhost:<port>`, or the app that opens `<scheme>://<host>`), and lists what is offered and the
  apps the agent may use as the person ("Also make changes" under an app that offers it; "Untick all apps" where the
  browser runs the page's script). **What is ticked** (`openingTicks` in `oauth/agent/authorize/route.ts`): for a new
  agent what it asked for of what is offered (all of it when it asked for none), and every app to read, but never
  the timeline, Manage the box or changes in an app. For an agent allowed before, exactly what its grant holds; the
  person ticks Manage the box, and the timeline's entries with their PIN, each time. Claude Code and Codex register anew at every sign-in, so
  a new agent with the name of one the person has opens with only those of the new agent's ticks that the newest one of
  that name holds: what the person took away does not come back by itself, and since the name is the agent's own claim,
  it never opens with more than another new agent. The page posts
  back only from its own origin (its referrer policy is `same-origin`, so the browser sends `Origin`; a post with
  `Origin: null` is refused). A refusal goes back to the agent as `access_denied`, `invalid_scope`, `invalid_target`,
  `unauthorized_client` or `invalid_request`. Allowing makes or updates the person's one grant for that agent (`identity_agent_grants`,
  kind `agent`: scopes, per-app access, an expiry) and a code (10 minutes, once). The answer carries `iss` (RFC 9207).
  `agents.list` gives each agent's `signedInAt`, when it last exchanged a code: the Connect dialog in Settings waits
  for it, so an Allow whose answer never reached the agent, or an edit of the grant, does not count as connected.
- **Tokens** (`/oauth/agent/token`): `authorization_code` with the verifier, and `refresh_token`. The access token is
  an RS256 JWT of YouEye ID's key, an hour, audience `https://<domain>/mcp`, with the grant's id (`gid`) and its
  refresh family (`fid`); the refresh token is random, kept as its SHA-256, 30 days, rotated at each use. A used
  refresh token presented again revokes its family: the family gets no new token, and the check refuses the access
  tokens it gave from the next call (its revoked rows are kept while any token of it could still be used). A code
  presented again with its verifier and return address does the same to the family its first use began (RFC 6749
  4.1.2); the code alone ends nothing, so one seen in a log cannot sign the agent out. Every new token carries the
  grant's scopes as they are then; a `resource` other than the box's `/mcp` is `invalid_target` (RFC 8707) before
  the code or refresh token is used. A used token goes a day after its own end, also while its family lives.
- **Personal keys** (`yek_…`, Settings): a grant of kind `key` with a name, scopes and a lifetime (30, 90 or 365 days,
  or none); YouEye keeps its SHA-256 and its last four characters. 50 that still work at most per person (expired
  ones do not count); the 51st is refused with `key_limit`, and Settings says to revoke one.
- **The check** (`agents.check`, youeye-api at every call): the credential and the resource youeye-api serves; the
  grant is read each time and must be live (not removed, not expired, its person active); its scopes as they are now
  decide, so a scope added or taken away in Settings holds from the next call. `box:manage` counts only
  for an admin, read at the call; it is offered to an admin's agents only, never to a personal key
  (`grantableAgentScopes(admin, kind)`). `agents.grantHolds` (the Control Panel only) answers whether a grant still
  holds a scope for its person, as the check would: an agent's waiting request is allowed only then
  ([youeye-api.md](youeye-api.md#managing-the-box)). `agents.record` writes one activity line per tool call (`identity_agent_activity`,
  kept 90 days).
- **Apps, as the person** (`lib/identity/agent-apps.ts`). The Control Panel sends the whole list of installed apps
  that offer agents tools (`agents.syncApps`, `lib/agents/app-catalog.ts`: at its start, after every app change and
  every 10 minutes; when an app that should run has no address yet, or YouEye ID did not take the list, again after 5,
  15 and 45 seconds, and once when the app prober first finds that app healthy; an app being updated or whose manifest cannot be read keeps its last entry) into
  `identity_agent_apps` (app id, entry: name, address, sign-in, tools, MCP server address). `agents.offeredApps` is
  the apps a person may open now (admission), for the consent page and Settings. A grant's `apps` (app id → `read` or
  `change`) are narrowed when kept: only offered apps, `change` only where the app has a change tool or an MCP
  server. A save on the consent page or in Settings changes only the apps offered now: a tick for an app that is
  away (being updated, removed for a while, not open to the person for now) stays, and works again when it is back.
  The consent page and Settings → Details post the apps they showed, and only those change: an app that came back
  while the page was open keeps its tick, and when the page could not read the apps, Allow changes none (the agent
  connects with the apps it had). `agents.apps` (youeye-api, at every call) checks the credential again (as `agents.check`) and answers the
  grant's apps that are still listed and that the person may open now; with `token: true` and one app that signs in
  with YouEye ID (`provision: identity`), a 5-minute access token for the app's own client (`client_id` the app's,
  scope `openid profile email`, the person as `sub`). With `others: true` it also answers `others`, the id and name
  of the apps the person may open that the grant does not hold, only for a grant with `apps:read`; for another it leaves
  the field out, as an older YouEye ID does, and youeye-api takes that as not known. `agents.site` answers the box's addresses
  and `name` (its `site_name`, one line).
- **Settings** (the person's own, through the internal API): `agents.list`, `agents.update` (scopes, apps, name; a scope
  the grant holds that the person can no longer give, an admin's after they stopped being one, may be kept or taken
  away, never added again),
  `agents.revoke` (the grant, its refresh tokens, codes and timeline access at once), `agents.createKey` (scopes and apps),
  `agents.activity`;
  `agents.allActivity` reads every person's lines, for an admins' view. Removed and expired grants go after 90 days.
- **Backups and copies.** The tables are in `youeye_id`, so a backup and a restore carry the grants and keys. An
  independent copy removes them all with their tokens: agents connected to the source do not reach the copy.

### Timeline entries for agents

A person's timeline entries are encrypted with a key only their timeline PIN makes ([timeline-collection.md](timeline-collection.md#encryption)).
An agent with `timeline:read` reads only how many entries each part holds until the person lets it read the entries.
They do that with the PIN, once, and the agent's own credential is then the only thing that opens the key: neither
YouEye ID nor the dashboard alone can read the entries for it. Source: `shared/agent-timeline-seal.ts` (the
cryptography), `lib/identity/agent-timeline.ts` and `agents.ts` (YouEye ID), `lib/identity/agent-timeline-dashboard.ts`
(YouEye ID asking the dashboard), `ui/src/app/api/agent-timeline/` and `ui/src/lib/agents/timeline-read.ts` (the
dashboard).

- **Seal keys.** Each sign-in of an agent (its refresh family) and each personal key has an X25519 key pair. The public
  half is kept in clear. The private half is kept only sealed (AES-256-GCM under a key HKDF makes from the secret)
  under the code, then under each refresh token (sealed again at each rotation), or under the personal key. A spent
  code or refresh token keeps only the seal key's id and public half (the sealed private half goes as it is used); a
  burned sign-in, a removed grant and a copy of the box to new hardware keep none of it. Access tokens carry the private half in clear (claim `tsk`; signed, not encrypted), so youeye-api has it for
  the call it makes: whoever holds an agent's access token (or a copy of YouEye ID's database together with the
  agent's refresh token) holds its seal key, as they already hold its access. YouEye ID's database without the agent's
  credential holds nothing that opens it. A sign-in from before seal keys gets one at its next refresh; until then
  Settings says to connect the agent again.
- **Allowing.** On the consent page (under the timeline row, "Also read the entries", with the PIN and how long) or later
  in Settings → Keys and access (an agent's Details, or under a personal key that holds `timeline:read`). The modes: **one-time** (the next read, within a day),
  **for a while** (an hour, a day, 7 days or 30 days) or **until revoked**. YouEye ID sends the PIN and the
  sign-in's public seal key to the dashboard (below); the dashboard checks the PIN, derives the timeline key and
  wraps it to the seal key (ECIES: X25519, HKDF-SHA256 with the context `youeye timeline agent key v1|<identity>|<key
  id>`, AES-256-GCM). YouEye ID keeps the wrapped key in `identity_agent_timeline` (one row per grant: the mode, its
  end, the PIN's epoch, a wrapped key per seal key). From Settings it is wrapped to the agent's 20 newest live
  sign-ins (older ones connect again). The PIN is never kept. The consent page says that what the agent reads goes to
  the AI service behind it. A wrong PIN shows the page again with the choice kept; after 5 wrong PINs in 10 minutes
  the dashboard answers "wait" (PIN checks running at the same moment count against those 5 until they finish).
- **Reading** (`agents.timeline`, youeye-api at each call of `list_my_timeline` or `get_timeline_entry`): the
  credential is checked as in `agents.check`; with a live row and a wrapped key for this credential's seal key, YouEye
  ID answers the wrapped key and the private half the token carries (a one-time row is deleted by the same statement,
  so of two calls at once only one reads). youeye-api posts both to the dashboard's agent bridge
  (`/api/agent-bridge/timeline/entries|entry`), which unwraps the key for that request only, checks that it is still
  the person's key and answers the entries (and the hybrid ones, with the private RSA key it opens). It opens only
  those it answers: typing the PIN also brings the person's timeline index up to date
  ([timeline-collection.md](timeline-collection.md#encryption)); youeye-api waits up to a minute for a list, for a
  timeline with thousands of entries added since. Filters: `part`,
  `app`, `type`, `from` and `to` (an ISO 8601 time with its zone, or a date: youeye-api makes it a whole day in UTC),
  `sort`, `limit` (1–50) and `offset`; the dashboard answers 400 to one it cannot use rather than dropping it.
  Otherwise the answer is the counts with a hint: ask the person in Settings, or connect again (allowed for another
  sign-in).
- **What ends it.** Removing the agent or key, taking away `timeline:read`, Stop reading entries in Settings, the
  mode's end (a one-time read is used up when it is taken, also when the read then fails) and a new PIN. After a new
  PIN the old key opens nothing: at the next read the dashboard answers `409 stale` and youeye-api has YouEye ID forget
  that wrapped key (`agents.timelineForget`, only the key it was given), and Settings' list compares each row's
  epoch with the dashboard's and deletes the old ones. A refresh token used twice burns its sign-in (as above), and
  the key wrapped to that sign-in's seal key goes with it. The daily prune takes ended rows and rows of removed grants
  or grants without `timeline:read`. A copy of the box to new hardware takes none of them.
- **Every read in the activity.** The activity line of a read names its entries (`entries` on
  `identity_agent_activity`: id, part, when added; at most 50), and Settings lists them under Lately (the newest 20
  calls, then older ones with Show older, as long as the activity is kept): in the agent's
  Details, and under a personal key that holds `timeline:read`. A personal key made before seal keys is told to make
  a new key, since it can never be given the entries.
- **YouEye ID and the dashboard.** YouEye ID asks the dashboard on its own port (`POST
  http://youeye-ui.<container domain>:3000/api/agent-timeline/wrap|status`), which its network rules already allow.
  Each request is an RS256 JWT of YouEye ID's OAuth key: issuer the dashboard's client issuer, audience
  `youeye-ui-agent-timeline`, type `youeye-agent-timeline+jwt`, `sub` the person, `bh` the SHA-256 of the body, `act`
  the action (`wrap` or `status`), a minute, used once; a body over 16 KiB is refused unread. The dashboard checks it with YouEye ID's keys (discovery and `/oauth/jwks` on its internal
  address, as for its sign-in), answers and keeps nothing of the request: `wrap` → `ok` with the wrapped keys and the epoch, or
  `wrong-pin`, `no-pin`, `wait`; `status` → whether the person has a PIN, and its epoch (a hash of the PIN's salt,
  new with every PIN).
- **Internal API** (Settings, through `PUT` and `DELETE /settings/api/agents/<id>/timeline`): `agents.timelineAllow`
  (grant, PIN, mode, hours) and `agents.timelineStop`; `agents.list`
  shows each grant's `timeline` (mode and end) and `timelineReady` (whether it has a seal key to wrap to).
- **Older YouEye.** New tables and columns only. An older YouEye ID (after a System rollback) ignores them: its agents
  read counts only, and the next newer YouEye ID's prune removes rows it left for removed grants or scopes.

## Admin and test endpoints

- `POST /api/identity/pilot` (admin, CSRF): creates a user and a client in one call, for tests.
- `POST /api/identity/core-clients`: re-creates the Control Panel and dashboard clients and their SSO env.
