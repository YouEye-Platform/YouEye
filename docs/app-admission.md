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
and Pointer installs; the administrator can still choose everyone. The choice applies only when the policy is created: a reinstall keeps
the policy it had, and the dialog does not show the choice then. A policy
created for an app that is already installed (a recovery path) stays
owner-only. The creation is audited as `install_baseline` with its mode
(before 0.6.20: `owner_only_baseline`, owner-only); apps installed before
0.6.20 keep their owner-only policies. The
verified installer becomes the application owner; unattended installs resolve
the explicit appliance owner. An administrator may change it to all active
household users, selected users or selected groups. The active application owner is included in every mode.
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
and registered alternate routes. App manifests cannot disable this boundary.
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

- **Default.** A manifest with `public_access: true` (an app that protects
  itself) from a market, the official one or one the owner added and trusted,
  starts with the switch off; every other app starts on.
  The CLI says so (`--public-access=false` keeps it on). The install applies the
  choice as the installing administrator once the app is healthy, audited as
  `public_access_at_install`. The manifest default never overrides an
  administrator's earlier policy change for the same installation, on a
  reinstall from any source too. Apps added by URL, and bundle members, start
  on.
- **Reinstall (0.6.20).** A policy outlives an uninstall. On a reinstall
  the dialog's switch starts from that kept policy (`existingAccess` from
  `GET /api/market/app/<id>/retained`), so leaving it alone keeps it, open or
  not; turning it on closes it, turning it off opens it. A reinstall by URL
  changes the policy only when the request carries `publicAccess`
  (`--public-access` on the CLI).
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
Caddy's interface on each app bridge is named `eth-` plus the first 11 hex
characters of the SHA-256 of the complete app ID, within Linux's 15-byte name
limit, so apps sharing an ID prefix keep distinct interfaces
(`lib/incus/app-network-caddy-nic.ts`). Only that exact name on the app's own
bridge is accepted; a foreign bridge, any other name or a name collision fails
before attachment.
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
deny locally. Unrelated applications keep independent leases. The CP renewal
loop pushes every 20 seconds; UI does not poll CP for permission.

**At start** (`reconcileInstalledAdmission` in `lib/admission/lifecycle.ts`,
from `instrumentation.ts`), a Control Panel process sets every app's
acknowledged revision back to 0 once, so each app answers "pending" until this
process has bound it again and the UI holds its policy. It then binds the
installed apps one at a time (`bindInstalledAdmission`, then the app's routes):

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

Keep-data uninstall retains the installation identity, grants and declarations.
Reopening requires the active application owner's explicit authenticated adoption
(`adoptRetainedData: true` on the install API), current administrator authority
and CSRF protection. The original manifest/version is required; recorded
publisher metadata is resolved by the server. App Settings offers the explicit
adoption choice. A transferred administrator cannot reopen quarantined private
data. A declared UUID namespace belonging to a known deleted principal may stay
quarantined inside an adopted runtime; its ownership, tombstone and denial are
preserved. This exception cannot reopen an active person's quarantined data,
an unknown namespace or quarantined app-global/shared resources.
After explicit delete-data, a fresh reinstall permits deleted declared logical
namespaces of other known household principals. Tombstoned namespaces remain
quarantined. Installation reconciles users created while the app was uninstalled,
including when a later manifest omits an already-recorded declaration. Foreign
runtime/volume ownership still requires disposition.
A fresh install that failed before it became active (`lifecycleState:
installing`, no prior retained or adopted data) is cleaned up as delete-data:
its runtime may be missing or half-created and its volumes may be empty, so
cleanup verifies only what the failed install itself created
(`isUnfinishedFreshInstall`, `verifyUnfinishedRuntime`,
`verifyUnfinishedInstallStorage`). The reconciler retries it with back-off;
`youeye app remove <id>` does it at once. Identity writes (clients, grants,
admission projections) take the identity gate and wait like other user
operations (`withIdentityLifecycle` in `lib/identity/store.ts`).

Reinstall copies the retained roots, so a failed install cannot delete the
recovery originals. Native initialization commands are not replayed on adoption.
After a complete data-deleting uninstall, that owner may reinstall only when
the deleted physical declarations have no foreign owner. Other cases require
explicit disposition. Ordinary updates and app rollback preserve newer grants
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
`lib/admission/retained-data.ts`). Anything else is refused with "Retained data
requires the original app manifest/version; adopt it before updating". There is
no recovery from an older or mismatched catalog binding. Ownership, retained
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
