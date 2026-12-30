# Household app access and data ownership

This development contract separates application admission from launcher
preferences, runtime permission consent and the application's own roles.

An active administrator manages admission in the existing Market app settings.
Ordinary installs start with access for all active household users (since
0.6.20); the installing administrator can pick "Only me" (owner-only)
under the install dialog's "Name, address and more" (`accessMode: "owner"` in
`POST /api/market/install` and `install-url`; CLI and Pointer installs take the
default). An app whose manifest says `default_access: owner` (0.6.22; an agent
that acts for one person) starts owner-only instead, in the dialog and for CLI
and Pointer installs; the administrator can still choose everyone. The choice applies when the policy
is created, and again when an app that was removed with its data is installed: that is a new app, of whoever installs
it. An app that was removed keeping its data comes back with the policy it had, and the dialog does not show the
choice then ([after a removal](#after-a-removal)). A policy
created for an app that is already installed (a recovery path) stays
owner-only. The creation is audited as `install_baseline` with its mode
(before 0.6.20: `owner_only_baseline`, owner-only); apps installed before
0.6.20 keep their owner-only policies. The
verified installer becomes the application owner; unattended installs resolve
the explicit appliance owner. An administrator may change it to all active
household users, selected users or selected groups. The active application owner is included in every mode.
An owner whose account is turned off or removed is let in nowhere, and stays the owner until an administrator chooses
another: everything else about who may enter can still be changed, the app closed included. Settings lists them as
deactivated. A new owner must be an active user.
An empty selection admits only that owner. Administrative status alone does
not admit a user to an application.

Where it lives: the `admission_*` tables are YouEye ID's, in its own database
`youeye_id` beside the `identity_*` tables ([youeye-id.md](youeye-id.md#its-database)).
The Control Panel reads and changes them only through YouEye ID's internal API
(the admission modules' functions are its named operations); the locks of the
app lifecycle, the installs and the projection to the dashboard stay the
Control Panel's. While YouEye ID does not answer, Access and installs answer
503 "YouEye ID is not answering", and the projection tries again on its next
round.

Missing, malformed, unsupported, pending or quarantined policies deny access.
Inactive and deleted identities are denied in every mode. A new identity with
the same username or email does not inherit its predecessor's grants or data.
Groups use stable registry UUIDs bound to exact existing group keys. Labels
are display text; changing a label does not rename an identifier.

## Authority and enforcement

Control Panel owns the policies and current identity membership. Its exported
`evaluateAppAdmission(appId, identityUserId)` function returns:

```ts
{
  allowed: boolean;
  reason: AdmissionReason;
  installationId: string | null;
  revision: number | null;
}
```

`shared/admission.ts` defines the version 1 policy, principal, projection and
resource shapes and the pure `evaluateAdmission(policy, principal)` evaluator.
The authoritative policy binds a canonical app ID, immutable installation UUID,
owner identity UUID, mode, selected user/group UUIDs, revision, lifecycle state,
explicit public exposure, and creation/update timestamps.

Explicit client mappings enforce admission at authorization GET/POST, code
redemption, refresh, bearer validation and participating native session checks.
Only the core UI and Control Panel clients have separate platform access.
Unknown clients are denied.

Caddy supplies installed host, path and method context, removes supplied app
and identity headers, and applies the same decision to direct application URLs
and registered alternate routes. App manifests cannot disable this boundary;
the one exception is the exact `gate_bypass:` list of an app that signs in
with YouEye only (below), on its main address and only while that choice is on.
The administrator's explicit public exposure setting bypasses browser admission
for the application's URLs; protected UI services remain user authenticated.

**"Only <site> users" (since 0.6.19)** is the one control for that
setting, in the install dialog and in the app's Access settings: on keeps the
gate with the policy's people (owner only, all users, selected users or
groups); off is public access, so anyone who can reach the address gets the
app's own sign-in page. There is no separate "publicly reachable" row. The who
list ("Who may enter") is always shown: with public access it still
decides whose dashboard lists the app and who may sign in to it with YouEye ID
(`evaluateClientAdmission`). The switch saves at once; the Access
settings say "Opening to everyone…" until the public projection is applied
(forward-auth passes only then: "saved" is not "applied"), and show the error
with a retry when it is not. The retry reads the policy again first, so a
revision conflict (another administrator saved meanwhile) resolves on the next
try.

The dashboard lists an app (All apps, the drawer's suggestions, search) only
to the people admitted to it. A new Market install lands at the start of each
admitted person's All apps the next time they open it, and someone admitted
later finds it there the same way; it is pinned to nobody's drawer
([control-panel.md](control-panel.md#apps-the-drawer-and-all-apps)). A person
who loses admission no longer sees the app; their pin and place come back with
it.

- **Default.** A manifest with `public_access: true` (an app that protects
  itself) from a market, the official one or one the owner added and trusted,
  starts with the switch off; every other app starts on.
  The CLI says so (`--public-access=false` keeps it on). The install applies the
  choice as the installing administrator once the app is healthy, audited as
  `public_access_at_install`. The manifest default never overrides an
  administrator's earlier policy change for the same installation, on a
  reinstall over kept data from any source too. A change made before the app
  was removed with its data no longer counts. Apps added by URL or from a file, and bundle
  members, start on; when such an install leaves the gate closed although the
  manifest says `public_access: true`, it ends with a warning that says so and
  points to the app's Access settings or `--public-access`.
- **Reinstall over kept data (0.6.20).** The policy of an app removed keeping
  its data outlives the uninstall (after a removal with its data the dialog
  offers the choices of a new install). On such a reinstall the dialog's switch starts from that kept policy (`existingAccess` from
  `GET /api/market/app/<id>/retained`), so leaving it alone keeps it, open or
  not; turning it on closes it, turning it off opens it. A reinstall by URL
  changes the policy only when the request carries `publicAccess`
  (`--public-access` on the CLI). For an app that signs in with YouEye only,
  the kept policy is read as the install reads it (below): an "everyone" no
  administrator chose shows and becomes "Only me", and chosen people or groups
  are listed by name with the line that each gets full admin rights in the
  app.
- **Locked on.** An app that has no sign-in of its own, or that trusts the
  gate's login header, cannot be opened: the switch is disabled with the
  reason, the install ignores a public choice (with a warning), and
  `PUT /api/market/apps/<id>/access` answers 409 to opening it
  (`lib/market/public-access.ts` `gateOnlyReason`). The rule reads the
  manifest: a value naming an `X-YouEye-*` identity header in its environment
  (Navidrome's ExtAuth) is header trust; no `sso:`, no `credentials:` and no
  market's `public_access: true` is no sign-in (SearXNG, Wikiless, the arr
  apps). An installed app is judged by its frozen manifest; without a readable
  one it stays locked. An app an administrator opened before 0.6.19 can still
  be closed.
- **Data (v1).** The switch writes the policy's `publicAccess`. The install
  record's `forwardAuthEnabled` is written with it for older readers: for apps
  without their own YouEye ID login it equals the switch; apps with one keep the
  old optional-gate flag. The install API takes `publicAccess` (the switch
  inverted) and still accepts `forwardAuthGate`: `true` means "only users",
  `false` is no choice, as it never opened an app before.
- **Installed boxes.** Nothing changes on update: the switch shows the
  installation's policy, never the record, until an administrator flips it.

**Sign in with YouEye only (since 0.9.0).** An app with one admin account and
an API it checks with its own key (Sonarr, Radarr, Prowlarr) can declare
`gate_bypass:` in its manifest: the paths and methods its API and feeds use
(`docs/app-manifest.md`). For such an app from a market the install dialog
shows the switch **"Sign in with YouEye (the app's own login off)"**, on by
default; the CLI and YouEye AI take the default. An app added by URL or file
keeps its own login and gets no bypass.

- **On.** The gate is locked closed ("Only users" on, reason `youeye-sign-in`),
  the app renders `${access.youeye_sign_in}` as `true` and turns its own login
  off, and forward auth passes exactly the listed paths and methods with no
  session: the raw path and its normalised form must both match, whole
  segments, case-sensitive (`lib/admission/gate-bypass.ts`). Since 0.10.0 a
  path may hold `{int}` once, as a whole segment that matches digits only
  (one to 18), with a fixed segment after it and never right before `*`:
  `/{int}/api` passes `/1/api`, never `/x/api` or `/1/2/api` (Prowlarr's
  per-indexer feeds). A passed request
  carries no identity: Caddy deletes every `X-YouEye-*` header the client sent,
  and the app checks its own key. Everything else (the web UI, its scripts)
  needs a YouEye session and admission. The install starts "Only me", as
  everyone let in is the app's admin; "Who may enter" can add others, with a
  line saying they get full admin rights in this app. The app's credentials
  are not shown. A reinstall over kept data, and an install by the CLI or YouEye AI, does
  the same: a kept "everyone" no administrator chose becomes "Only me"
  (audited as `public_access_closed_youeye_sign_in`, `at: "install"`), while
  chosen people stay and an install that asks for everyone (`accessMode:
  "all_users"`) keeps it; since 0.10.0 that choice is kept in the policy's
  `install_baseline` audit row (`chosen: true`), so a later reinstall over kept data keeps it
  too. The install's last message says who may open the app.
- **Off.** The app installs the old way: its own login, public where the
  manifest says `public_access: true`, no bypass.
- **Switch afterwards.** The same switch is in the app's Access settings
  (`PUT /api/market/apps/<id>/access`, `action: "youeye_sign_in"`). On closes
  the gate first, applies the list, then renders the app's env, command and
  files again and restarts it; off brings the app's own login back first
  (render and restart), then removes the list and unlocks "Only users". Off
  never opens the gate by itself: an administrator opens it with "Only
  users" once the app's own login is back. Audited as `youeye_sign_in_on` / `youeye_sign_in_off`. A
  failed restart puts the earlier choice back (the gate stays closed); a
  template that cannot be rendered changes nothing (409 `render-failed`).
- **Update.** An installed app whose new release brings `gate_bypass:` moves
  to YouEye sign-in only (unless an administrator turned it off): the gate
  closes before the update's transaction, audited as
  `public_access_closed_youeye_sign_in` with the release; the people chosen
  stay. An "everyone" no administrator ever chose people for becomes "Only me"
  (turning "Only users" on or off is not choosing people; choosing everyone
  again after such a narrowing is).
- **First start of 0.10.0.** Apps reinstalled with YouEye sign-in before
  0.10.0 get the same rule once: the Control Panel's first start on 0.10.0 or
  later narrows an unchosen "everyone" that a reinstall kept (an audit row
  `retained_data_adopted`, or `empty_data_reinstalled` from before 0.13.0) to "Only me" (audited
  with `at: "start"`); an app never reinstalled is left alone, as an earlier
  install's "everyone" may have been chosen and an update into YouEye sign-in
  already narrowed the rest. The pass is recorded in YouEye ID's
  `admission_passes` (`youeye-sign-in-only-me`), so it never runs again; a
  database rollback takes the record back with the policies. Until YouEye ID
  answers the pass is retried every minute, up to 30 times.
- **Data (v1).** The install record keeps `gateBypass` (the frozen list) and
  `youeyeSignIn` (absent means on); YouEye ID keeps the list per host in
  `admission_gate_bypass`, written by the binding. The manifest refuses
  `gate_bypass:` together with `sso:`, `forward_auth: false`, `lan:` or a
  `ports:` entry for the web port (where the gate does not reach).
- **The app's own key check.** The bypass is only as safe as the app's key
  check on the listed paths. Requests come from Caddy's address on the app
  bridge, so an app setting that trusts "local addresses" (the *arr apps'
  `AuthenticationRequired=DisabledForLocalAddresses`) would let them in
  without a key; the app's manifest keeps that setting at "Enabled".
Caddy's interface on each app bridge is named `eth-` plus the first 11 hex
characters of the SHA-256 of the complete app ID, within Linux's 15-byte name
limit, so apps sharing an ID prefix keep distinct interfaces
(`lib/incus/app-network-caddy-nic.ts`). Only that exact name on the app's own
bridge is accepted; a foreign bridge, any other name or a name collision fails
before attachment. An app that uses `${app.proxy_address}` has that interface at one
fixed address ([app-environment.md](app-environment.md)).
WebSocket handshakes receive the same admission check as ordinary HTTP. The
authorization subrequest removes connection-upgrade headers so the identity
server handles it as an HTTP request. After admission, the application backend
receives the original upgrade request; denied users never reach that backend.
A declared participating native signed back-channel logout endpoint has an
exact POST-only machine exception. An arbitrary manifest callback is not a
public exception. Bundled apps that only perform session checks have no claimed
back-channel logout participation.

Participating logout deliveries deduplicate an event, rather than every future
revocation of the same identity session. Admission events carry the durable
revocation time; delayed delivery cannot move that cutoff forward to receipt
time. Notes persists the signed cutoff and rejects cookies issued at or before
it. A fresh authorization after a regrant can reuse the active identity session,
and a later revocation invalidates that new app cookie separately. Historical
Notes events without a signed timestamp conservatively deny their original
identity session.

UI uses `evaluateLocalAdmission(appId, identityUserId)` on its local projection.
It never makes a reverse admission query to Control Panel. Service requests
require a registered app, the existing app credential contract, an active acting
user, current admission and the applicable per-user runtime permission.
Services do not inherit browser administration authority. Ordinary browser APIs
accept the platform origin; app-origin header/profile and app-settings handlers
explicitly opt in and enforce their respective permission or namespace checks.
Native backends must derive the acting user from a validated session.

Installation keeps admission pending until protected service provisioning and
the native runtime probe finish. Final binding reopens only an active, enabled
installation with an active, unexpired credential and no pending verifier
publication. Quarantined ownership cannot be reopened by that transition.
Native reconciliation can recover a missing per-user ownership declaration
from the frozen installed manifest at its exact installed version. It does not
adopt a mutable catalog's declaration. Update reconciliation occurs after the
durable transaction and cleanup, under the same application lifecycle lock;
existing resource owners and current grants remain authoritative.

The integrated credential contract removes missing-token grace. A valid current
app credential, stable active acting-user UUID, local admission and the required
runtime permission must all agree. Admission does not implement row privacy
inside arbitrary external applications.

## Revocation and synchronization

Policy changes require an active administrator, CSRF protection and the current
revision. No-op changes preserve that revision. Membership/activity changes
advance affected revisions and durably invalidate denied users' client grants,
authorization codes and participating logout deliveries.
Identity updates and deletion use one store-owned transaction. Admission is
retained through disposition checks, Pointer suspension, the identity write and
postcommit Pointer activation. Direct store callers use the same guarded path;
membership-only changes preserve the current administrative role.
Market install, install-from-URL and uninstall also require administrator and
CSRF validation before parsing a lifecycle request or changing resources. This
applies to ordinary installs as well as retained-data adoption. Native CLI/PAM
requests use the existing authenticated native CSRF verification contract.

Control Panel pushes projections through the authenticated UI bridge. Each
projection binds the current UI process challenge, installation, revision,
sequence, principal mapping and at most 60 seconds of validity. UI applies
monotonic sequence/revision checks and a monotonic expiry deadline. Delayed,
duplicated or pre-restart renewals cannot extend an old lease. Restart begins
with no active leases.

A mutation returns pending until UI acknowledges the desired revision. The
authoritative gateway denies pending admission while an older internal UI lease
can last for its remaining bounded lifetime. Expired and unknown UI policies
deny locally. Unrelated applications keep independent leases. The CP loop runs
every 20 seconds; UI does not poll CP for permission.

Each round reads every app's policy and people in one statement
(`admission.getAdmissionSnapshots` in YouEye ID) and sends in full only what
the dashboard does not hold as it is: an app it has not been sent since this
Control Panel started, an app not acknowledged at its revision, or one whose
challenge, installation, revision or digest changed. The digest
(`admissionProjectionDigest` in `shared/admission-digest.ts`) is a SHA-256 over
the policy and people as the dashboard applied them, with its own account
mapping. Every other app's lease is renewed when less than 45 seconds of it
are left, all of them in one call: one batched `admission_outbox` update
(`admission.reserveProjectionLeases`) and one
`POST /api/ui-bridge/admission/renew` with the new sequence and times. The
dashboard renews a lease only for the same challenge, installation, revision
and digest, while that lease still holds, with a newer sequence and the same
60-second limit (`AdmissionLeaseStore.renew`), and only while every person in
it keeps the dashboard account it was applied with and has no deletion
recorded since (`grantRenewals` in `ui/src/lib/admission/renewals.ts`; a first
sign-in, an account made again or removed). A lease it refuses, an expired one
included, is sent in full in the same round, which maps the accounts again or
refuses. Changed apps are sent before the renewals. An older YouEye ID (no
snapshots operation) or an older dashboard (no renew route) gets the full
projection of every app each round, as before.

An idle box writes only the leases: every round (20 seconds) one statement
renews the leases of every app in `admission_outbox` and nothing else. A
principal mapping is written once, when the person is first mapped; the
acknowledgement only when it changes (a new revision, or an error cleared); the
pending error once; and the UI's `admission_projections` receipt only when the
projection itself changed (installation, revision, policy or people), never for
the lease fields alone, which the UI keeps in memory.

**At start** (`reconcileInstalledAdmission` in `lib/admission/lifecycle.ts`,
from `instrumentation.ts`), a Control Panel process sets every app's
acknowledged revision back to 0 once, so each app answers "pending" until this
process has bound it again and the UI holds its policy. It gates every app's
address from one list of the containers (a list Incus does not give ends the
pass, with nothing bound; it is tried again), then binds the installed apps one
at a time (`bindInstalledAdmission`, then the app's routes): **the apps that are
on first**. Once those are through, their projections go to the UI at once and
people can open them; the stopped apps follow. A running app that another
operation held is tried again between them. Each app is bound
from its install record as it is then, read again while the pass holds the
app: the list of apps was read before the gateway step, which takes seconds. So
an app the owner started or stopped meanwhile keeps its new state, one removed
gets no record back, and one whose address changed meanwhile waits for the next
pass, which gates the new address first.

- An app that fails stays pending alone; the others go through. The failure is
  logged once per app and error, with its step: "[admission] `<app>`: `<step>`
  failed: `<error>`; the app stays pending and is tried again". A later success
  logs "[admission] `<app>` is admitted now".
- An app held by another operation (an update or restore of it running, or the
  lifecycle lock of another process) is skipped; the operation binds it at its
  end, or the next pass does.
- While any app is left, the pass runs again for those apps only, without a
  second reset: every 5 seconds while they only wait for another operation (an
  owner's restart takes seconds), every 20 seconds once one has failed. A pass
  that admitted apps pushes the projections at once instead of waiting for the
  20-second loop. A pass that leaves nothing logs "[admission] N installed
  app(s) admitted"; one that leaves apps logs which wait and which failed, once
  per change.
- A failure before the per-app steps (the schema, the inventory, the reset, the
  gateway routes) names its step: "[admission] Installation ownership or
  ingress reconciliation failed at `<step>`: `<error>`; …", and the whole pass
  is tried again in 20 seconds.
- The projection loop leaves out an app not bound since the start
  (`awaitsStartAdmission`), so a reset app is never acknowledged on an old
  binding. When it acknowledges a revision, forward auth drops its cached
  "pending" answers (`dropPendingForwardAuthDecisions`): the app opens at once,
  not up to 10 seconds later. Grants and refusals stay cached.

An external application's independently cached session may outlive admission
revocation. Participating native session checks and signed back-channel logout
provide stronger behavior, but the platform does not promise universal immediate
logout of independent applications.

**Taking a person's access away** (the owner changes who can use an app, or
removes the person). Measured on a 0.8.0 box with a person who kept the app open
in their browser:

- **The gate**, within seconds (every request after the change, at most 4 s in
  the measurement): a policy change clears forward auth's caches, and the next
  request at the app's address is refused. A page the browser opens (`GET` or
  `HEAD` asking for `text/html`) gets a page that says so, "You don't have
  access to this app", with the dashboard and a try-again link (`403`,
  `Cache-Control: no-store`); the app's own requests, writes and anything that
  does not ask for HTML keep `403 {"error":"app_access_denied"}`. An app that
  can't be opened yet asks to wait instead ([below](#an-app-that-is-not-ready-yet)).
- **YouEye ID** answers a new sign-in, silent or from the consent page, with
  `error=access_denied` and no code. A native app shows its no-access page
  ([native-apps.md](native-apps.md), Sign-in) instead of signing in again.
- **The native app itself**, for a request that reaches it past the gate:
  its session check refuses the kept cookie (`401` for its API, a new sign-in
  for a page, the cookie dropped), and Notes also gets the signed back-channel
  logout within about 10 seconds.
- **An app with public access on** (it protects itself) is not behind the gate,
  so only its own session decides: a Market app such as Memos keeps a person who
  signed in through YouEye ID until its own session ends. Turn public access off
  to shut such a session out at once.
- **Giving the access back** does not revive the kept cookie: it was issued
  before the revocation and stays refused; the person signs in again.

### An app that is not ready yet

In the first minute after a start of YouEye (a System update, a replaced or
restarted YouEye ID) an app's policy may not be acknowledged yet, or the
person's session can't be looked up. The gate then asks to wait, and opens
nothing earlier for it:

- the answer is `503` with `Retry-After: 5` and `Cache-Control: no-store`: as
  `{"error":"app_policy_pending"}` for the app's own requests and for programs,
  and for a page a browser opens as a short page, "YouEye is starting", that
  opens the address again by itself every 5 seconds;
- it is given to a visitor without a session (or with one that ended) of an app
  with public access that is not in force yet, to everybody signed in while the
  policy is not acknowledged, and whenever the app's route, its policy or the session can't be looked
  up (the database restarts). Until 0.13.0 the first and the last were sent to the
  sign-in, which also broke programs that use a public app's API;
- a gated app without a session asks to sign in, as always;
- an app that is turned off, or held during its own update, is not "starting": its
  stored policy is `pending`. Everybody signed in, and every visitor of an app with
  public access, gets the same `503` JSON with `Retry-After: 30`, and a browser the
  page "This app isn't running", which looks again every 30 seconds;
- a household member without a session at an app with public access gets the
  waiting page, no sign-in; the dashboard's sign-in works all along;
- forward auth keeps "not in force yet" and "pending" for at most 10 seconds,
  and drops both when the dashboard acknowledges a policy, so the app opens at once
  (`dropPendingForwardAuthDecisions`).

## Persistent resources and lifecycle

Resource declarations distinguish `system`, `app_global`, `per_user` and
`shared`. They bind a logical resource ID and installation UUID, data owner,
enforcement owner (`platform`, `app_native` or `needs_review`), lifecycle state
and, where applicable, immutable user/UI UUIDs or a stable share UUID with
explicit installation consumers. Per-user declarations bind their actual
identity owner; platform-managed resources also require the exact UI UUID
mapping. A path, label or Linux UID is insufficient ownership evidence.

An app may declare `data_ownership: { per_user: identity_uuid }` in its manifest
when its private namespaces use the validated OIDC subject. The six bundled
apps declare this contract. CP reserves `user-data:<identity UUID>` for each
known principal, including later-created identities, under the immutable
installation. These are conservative logical namespace records, not a claim
that every user has written data or that the platform isolates rows in the
app's database. The application enforces row privacy. Omitting this declaration
in a later manifest cannot remove an already-recorded ownership contract.
Unknown apps continue to use app-global/needs-review declarations.

An app-global database may contain private rows enforced by the application.
Existing resources without a verified privacy declaration remain
app-global/needs-review. App administration transfer preserves resource data
owners and never transfers another user's private rows or files.

Incus volume names and pool placement remain unchanged. Custom volumes acquire
verified installation/data-owner tags; cleanup checks the exact name, type,
logical declaration and ownership before deleting data. Foreign or unresolved
volumes are refused. Shared data is retained while an attached consumer remains.
Runtime instances also bind and verify their installation and original data
owner. Cleanup without install metadata is refused. Keep-data uninstall closes
admission, stops each runtime and creates a verified offline root copy before
removing active containers. Copies have no network, proxy devices or profiles,
and cannot auto-start. Custom volumes, database data, grants, installation
identity and original data owners remain intact. A durable private record tracks
preparation, retention and consumed-copy cleanup across interruptions.

Deleting a user requires separate app administration transfer and explicit
private-data disposition. The current safe disposition retains/quarantines the
original data owner. Quarantining app-global/shared data also quarantines the
application. Appliance-owner and recovery access cannot be deleted or disabled.
The choices are per app in its Access settings (`PUT /api/market/apps/<id>/access`:
a new `ownerId` in the policy transfers administration; `{ action:
"retain_quarantined", principalId }` retains). There is no dispose choice for
one user's data, and none for retained data either: once anything of an app is
quarantined, the app can be removed only keeping its data (a delete-data
uninstall is refused with "Quarantined data requires a separate explicit
disposition"). Since 0.6.15 `youeye user delete
<user> --retain-data` (`DELETE /api/people/<id>?retainData=true`) retains the
user's per-user data in every app at once, installed or retained, then removes
the user (since 0.6.24 a removal that can be undone for 7 days, then final:
[youeye-id.md](youeye-id.md#accounts)). Retained data is handed back only by
restoring the removed person within those 7 days (`youeye user restore <user>`),
never after, so it first takes YouEye ID's lifecycle and every such app's, reads
what the user holds again under them, and retains and marks the removal under
them: a busy app answers 409 `operation_in_progress` with nothing retained. It refuses, with nothing changed, a user who administers an app or owns
an app's app-global/shared data (who installed it from the browser): transfer
does not move that data, and retaining it would close the app for everyone, so
that stays a per-app decision. A refused delete answers 409
`disposition_required` with the reason (it was a 500).
Quarantining a per-user namespace denies that principal's admission to this app
in both CP and its UI projection, without disabling unrelated applications.
A removed person's username and email stay held while their data is kept,
also after the removal is final: Market apps match a YouEye ID sign-in by
username or email, so a new person with either would get the old account and
its data (409 `name_held`). Once that data is deleted the names are free, and
reusing one creates a separate UUID and namespace.
Reopening a retained policy (reinstall adopting the data) leaves a removed,
not yet final person's quarantined per-user record quarantined, as it does a
deleted person's, instead of refusing; Restore hands it back as `active`.

### After a removal

| The app was | Its access record | The next install |
| --- | --- | --- |
| removed keeping its data | `retained` | by the application owner only, adopting the data; who may enter stays as it was |
| removed with its data | `deleted` | by any active administrator, who becomes its owner; it starts with this install's own access choice, nobody chosen before counts, and the administrator's earlier policy changes no longer do either |
| a first install that failed and was rolled back | `deleted` | as after a removal with its data |
| an install over kept data that failed | `retained` again | as after a removal keeping its data |

The installation id stays the same in all of them (a backup is restored only onto it); a new `install_baseline` audit
row with `reinstalled: true` marks where the new app's history starts, and the older rows stay in the log. Until
0.13.0 an app removed with its data could be installed again only by its former owner, with its old access.

A removal that stopped part way and is finished later (by the background pass, Health's Fix or `--force`) closes the
record too, once everything else of the app is gone. An access record that an older YouEye left open after such a
removal or a failed install is closed by the next install, when neither containers, volumes nor a network of that
installation are left; else the install is refused with "Parts of an earlier `<id>` installation are still on this box
…" and the command that removes them. A record that is set aside (`quarantined`) is never closed this way.

Since 0.14.0 a new install that fails and leaves nothing gives such a record back as it was: its state, owner, who may
use the app and what it owned. So an app restore that failed can still be run again after a failed new install. What the
record held is in the audit row `abandoned_record_closed` until then; a new install that works ends it. The app's sign-in
client (`youeye-app-<id>`), when a removal on an older release left it, goes before the next install and with
`youeye app remove <id> --force`; until 0.13.x it refused the install with "already has an identity OAuth client". It
stays for an app with an install record, kept data or a restore that has not finished, and nothing is changed while
Incus or YouEye ID can't be read.

**A backup from before.** An app backup made before the app was removed with its data can be restored after somebody
else installed it: the data comes back, the app's present owner and access stay, and the volumes, containers and
database that were the former owner's become the present owner's (`validateResourceRestore`, `takeOverRestoredVolume`).
It is still refused when the backup's owner of that data was not the app's owner at the time (the app had been given
to another administrator before the backup), or when the app was given on after the new install, so its data and the
app have different owners now. A container, volume or database the backup names and the present records do not know at
all (an update had dropped it before the removal) comes back as the app's own. Data that belongs to one person is never moved to another.

Keep-data uninstall retains the installation identity, grants and declarations.
Reopening requires the active application owner's explicit authenticated adoption
(`adoptRetainedData: true` on the install API), current administrator authority
and CSRF protection. The app comes back in the version its data was kept with: the
server takes that version's manifest and setup files from the kept record, and the recorded
publisher metadata with them ([market.md](market.md#kept-data)). App Settings offers the explicit
adoption choice. A transferred administrator cannot reopen quarantined private
data. A declared UUID namespace belonging to a known deleted principal may stay
quarantined inside an adopted runtime; its ownership, tombstone and denial are
preserved. This exception cannot reopen an active person's quarantined data,
an unknown namespace or quarantined app-global/shared resources.
After explicit delete-data, a fresh install drops the declarations of what the removal deleted (containers,
volumes, the database) and writes its own; the namespaces the app reserved for known household principals are active
again. Tombstoned namespaces remain quarantined. Installation reconciles users created while the app was uninstalled,
including when a later manifest omits an already-recorded declaration. Foreign
runtime/volume ownership still requires disposition.
A fresh install that failed before it became active (`lifecycleState:
installing`, no prior retained or adopted data) is cleaned up as delete-data:
its runtime may be missing or half-created and its volumes may be empty, so
cleanup verifies only what the failed install itself created
(`isUnfinishedFreshInstall`, `verifyUnfinishedRuntime`,
`verifyUnfinishedInstallStorage`). The reconciler retries it with back-off;
`youeye app remove <id>` does it at once. Its access record is closed with it. Identity writes (clients, grants,
admission projections) take the identity gate and wait like other user
operations (`withIdentityLifecycle` in `lib/identity/store.ts`).

Reinstall copies the retained roots, so a failed install cannot delete the
recovery originals. Native initialization commands are not replayed on adoption.
After a complete data-deleting uninstall any active administrator may install the app
([After a removal](#after-a-removal)); anything still set aside in it requires
explicit disposition first. Ordinary updates and app rollback preserve newer grants
and identity deletion markers.

Encrypted core backup includes retained-root instance archives, private metadata,
custom volumes and declared shared database dumps. Restore checks logical
bindings against the restored authority before importing; missing principals or
foreign resources do not become public. Root pools may be mapped to available
target storage without changing installation/data-owner identities. Retained
roots remain offline until authenticated adoption. A target with existing
retained data requires explicit disposition before historical full restore.
Real full encrypted restore and the authenticated browser lifecycle are separate
acceptance requirements; source tests and Incus root preservation do not prove them.

## Backup and restore

Encrypted core backup contains the authoritative identity database (`youeye_id`;
in a backup from before YouEye ID had its own database, the tables in `youeye`), policies,
stable principal/group/share mappings, declarations, revisions, audit and
tombstones. App archives also contain versioned `admission.json` metadata.
Unsupported or inconsistent ownership metadata fails closed.

Ordinary app restore validates the current installation and complete ownership
bindings, including UI mappings and shared consumers. It does not restore old
grants or remap unknown principals through display labels. Unknown or foreign
ownership requires explicit quarantined disposition.

App replacement removes shared PostgreSQL resources only for a shared-database
installation. Own-database and database-free apps do not request a shared drop.
A validated replacement can resume cleanup when Incus positively reports that
an exact declared runtime is already absent. Unavailable or mismatched responses
and existing runtimes with foreign tags still fail closed; policy, resource,
quarantine and volume checks remain required. Ordinary and keep-data cleanup
retain their existing runtime/retained-root verification.

Full restore may restore the coherent historical account and policy state from
the explicitly selected backup. It restores the identity database before UI
and ordinary ingress restart, clears projection acknowledgements, and requires
a fresh authenticated push. A failed database restore keeps those consumers
closed. Restoring on another network or pool does not change logical owners.
The surviving CP process reapplies its current additive schema migrations after
the historical database replacement and before reopening those consumers.

The implementation's behavioral/database checks cover their stated cases.
Authenticated multi-user browser workflows, lifecycle/update rollback and
encrypted fresh-target restore remain required development acceptance; source
checks and service health alone do not prove them.

Updates record the exact manifest digest and reference that were applied
(`manifestDigest` in install metadata). Adopting retained data requires the
original manifest: same app ID, installed version, manifest digest, integration,
container set and database mode (`validateRetainedManifest` in
`lib/admission/retained-data.ts`). That manifest comes from the kept record
(`keptSource`), so a newer version in the Market doesn't matter. A record from
before 0.14 has no manifest: another version or digest than it names is refused
with `kept-data-version`, which names both versions ([market.md](market.md#kept-data)
has the way back by hand). A changed integration, container set or database mode is refused with
"Retained data requires the original app manifest/version; adopt it before updating". Ownership, retained
roots, storage and database validation remain mandatory.

Imported and retained native runtimes must have exactly one pool-backed root disk before reconciliation. Adoption keeps that root explicitly, including when the retained runtime has no inherited profile, and replaces other devices with the target manifest data mounts and app network. Missing or ambiguous roots fail before provider mutation.


## Managed app identity DNS

An isolated app bridge resolves the stable `id.youeye` authority to its own
Identity doorway. Both newly allocated and existing proved bridges carry
`address=/id.youeye/<gateway>` and `local=/id.youeye/` in their managed DNS policy.
The local domain returns an empty successful answer for unsupported record types
instead of forwarding them upstream. This preserves IPv4 resolution for runtimes
that combine A and AAAA lookups, including Alpine/musl. Other domains retain the
configured forwarding policy. Reconciliation verifies the exact owned bridge and
reads back the complete policy; duplicate managed mappings fail closed.

Post-start configuration permission checks wait for the container exec transport
to become ready. A running state alone is insufficient. Permission changes and
exact mode readback still fail closed after that bounded readiness wait. An image
without a shell answers the readiness probe with "command not found" (127): its
modes are then read back host-side from the app's volume instead, still failing
closed on any difference ([app-manifest.md](app-manifest.md#images-without-a-shell)).
