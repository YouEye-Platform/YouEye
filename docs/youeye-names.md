# YouEye Names

YouEye Names gives a box on a home network a real HTTPS name, such as `sandy-spring.ui.bingo`, without an account.
The box holds the name with a key; the Names service (the "broker") points the DNS record at the box's private IP
and gets it a public certificate.

- The broker is the separate `YouEye-Names` repo, running on Cloudflare at `https://names.youeye.me`. It is the
  only Names service the product talks to.
- The box side is in the Control Panel: `control-panel/src/lib/youeye-names/`, the setup wizard
  (`components/setup/SetupServerName.tsx`, `app/api/setup/run/route.ts`) and `app/api/tls/youeye-names/*`.
- The service origin and the DNS zone are separate. The zone comes from the service (today `ui.bingo`); never derive
  one from the other.

## Service discovery

`lib/youeye-names/service.ts` reads `GET /v1/service-info` (8 s timeout, at most 64 KiB) and requires:

- `apiVersion: v1`;
- a canonical origin equal to the origin it contacted;
- service ID `youeye-names-official`;
- the capabilities `install-signatures`, `lease-lifecycle` and `certificate-lifecycle`;
- a valid managed zone.

`YOUEYE_NAMES_URL` and `YOUEYE_NAMES_EXPECTED_SERVICE_ID` override the origin and ID for development; the defaults
are the official ones. `GET /v1/readiness` tells setup whether a new name can be made now.

## The box's identity

- The box's Names identity is an Ed25519 key pair (`identity.ts`). The private key is the authority for the name.
- Every authenticated request is signed over seven lines: method, path, timestamp, nonce, SHA-256 of the body,
  service ID, service origin (`client.ts`). The request also carries `x-youeye-install-fingerprint`,
  `x-youeye-timestamp`, `x-youeye-nonce`, `x-youeye-signature`, `x-youeye-service-id` and
  `x-youeye-service-origin`. Binding the service ID and origin stops a signature being replayed to another
  service.

## Setup flow

1. Setup loads readiness. `degraded` with `canProceedNow=true` goes on as usual. Paused, blocked, malformed or
   unreachable blocks only a new Names setup; the own-domain (ACME), self-signed and upload choices stay available.
2. **Preview.** The address page ("Your server's web address") shows one generated name (`/v1/leases/preview`) and
   **Show another**, which goes through the previewed names and asks for more at the end. A preview creates
   nothing: no registration, lease, DNS record or certificate. Under it, **Use my own domain or a home address** opens
   the other choices. With Names unreachable the page says why and offers the home address; when no new name can be
   made it says that instead.
3. **Get this address** accepts the terms and privacy notice shown beside it, with the version the service gave
   (without a readable notice the button stays off), and opens the human check in the same box, under the address.
   Back closes the check and keeps the address. With the `verified-setup-v1` capability, the box asks the broker for one verification for the
   chosen name (`/v1/human-verification/challenges`). The broker's page opens in an iframe
   (`/enroll/embedded`). Its signed context binds the broker, the box's fingerprint, the chosen name, the box's
   private IP (from Spine), the browser's parent origin and a random session ID, and expires within 5 minutes. The
   parent origin is checked against the request's actual `Host` (`setup-request.ts`). Over plain HTTP the broker
   (since YouEye-Names 1.10.6) and the box admit only `localhost`, a private IP, or exactly `http://youeye.local` /
   `http://youeye-<N>.local` on port 80. The box allows 60 s of clock skew on the challenge's expiry. The result is kept only in
   memory. If the iframe cannot load, a standalone page (`/enroll/setup`) is offered in the same box, and its short
   code can be pasted back (`components/setup/SetupNamesCheck.tsx`). A check left open too long starts over there.
   - If the service does not advertise `verified-setup-v1`, setup uses a popup instead (`popup.ts`): one check to
     register the box, then a separate proof for the claim.
4. **Names job starts right after the check** (`POST /api/setup/names/start`, `lib/youeye-names/provision.ts`). The
   Turnstile token lives 300 s and is single-use, so the claim happens at once: the wizard asks for the address and
   the human check *before* the title, and the certificate is issued while the owner designs the title. The job
   accepts the terms, registers the box with the verified session (`/v1/installs/register`), claims the exact name
   and IP with the same session (`/v1/leases/claim`), makes the TLS key and CSR locally (mode `0600`), requests the
   certificate and returns; it keeps waiting in the background (one job per CP process). The human check is never
   reused for a second name. `GET /api/setup/names/status` returns `{name, fqdn, stage, running, error, starting,
   startError}`; the title and confirm steps show it.
   - **The claim itself** can take minutes, and until it succeeds the box holds nothing (`stage: none`). `starting`
     (`{name, fqdn}`, else null) says that it is under way, also while it still waits for another operation to end;
     `startError` holds the last failed start's plain words until the next one or until the name is released.
     `startAttempt` is the mark (`attempt`, 32 hex digits) that the browser gave the start those two speak of. All are
     in memory only.
     `GET /api/tls/youeye-names/reuse` and `GET /api/tls/youeye-names/status` have them too (`?claim=1` on the last
     one answers from memory and the lease alone).
   - **The page follows the claim** (`lib/setup/names-claim.ts`, setup's and the Settings card's): it sends the start
     and, from 3 s on, also asks the status every 2 s (8 s each), and at once when the page is shown again or back
     online. Whichever knows first decides; a `startError` counts only with the page's own mark. With nothing under way and nothing held 20 s after the start, "The check
     did not reach your server. Run it again."; while the box does not answer the page says so and keeps asking.
   - **A slow DNS answer:** the job asks for the Names service up to three times (after 2 and 5 s) when it can't be
     reached, also for a saved name staged before setup; a wrong service document fails at once.
5. **Provisioning only activates.** Setup's `names` step awaits or resumes the job for the chosen name; it never
   claims or requests again. A retry or restart reuses the same key, CSR and request (the job asks the broker for
   an existing certificate before requesting).
6. **Activate.** The certificate's names, key, broker fingerprint, provider and dates are checked before Caddy loads
   it. A first heartbeat is sent at once.
7. **Check from the browser.** The setup-complete page opens the new name from the owner's browser to prove that
   their DNS resolver and HTTPS reach it. The service being healthy cannot prove that.

No private install key, TLS key or human-check token ever reaches browser code.

### Leaving, coming back, restarting

| Situation | What happens |
|---|---|
| The owner closes the browser after the check | The job keeps running in the CP; the certificate is stored (`lifecycle.json` `healthy`) and Caddy loads it. The box stays "not set up". |
| The page is refreshed, or opened in another browser, during the claim | `starting` names the claim: the address page says that the address is being claimed, and moves on by itself. |
| The claim failed meanwhile | The address step, with `startError`'s words. |
| The owner comes back once the name is held (any browser, IP or `youeye.local`) | The title step, with the name filled in. **Back** leads to the address step: `GET /api/tls/youeye-names/reuse` reports this box's lease while setup is open, and the step says that a name is chosen, with **Continue** (no preview, no new check) and **Choose a different name**. |
| A different name | Confirm, then the signed `POST /api/tls/youeye-names/release` frees the old lease (the broker keeps its 30-day erasure horizon) and resets the setup steps; then the normal preview, check and claim. Going back from the title to the address step is the same path: the name is locked once claimed. |
| Restart while the job runs | On CP start, with setup open and the lease `provisioning`, the job resumes at once (`resumeNamesJobAtStart`). |
| Restart during provisioning | The wizard reopens at provisioning and reruns only unfinished steps ([setup-readiness.md](setup-readiness.md)). |
| Box wiped before setup finished | The name stays held at the broker (no automatic reclaim), as with any reinstall without a saved Names bundle. |

Timing: the CP logs `[youeye-names] certificate for <name> issued in N s` (`youeye logs control`);
`setup_step_times.names` in `youeye.yaml` shows how long provisioning waited.

### A Name after setup

A box set up with another address (a home address because it had no internet, as after the offline installer:
[install.md](install.md#the-offline-installer); its own domain; an upload) can get a YouEye Name later in
**Settings → Network → Get a YouEye Name** (admins only, after setup; `components/settings-shell/get-youeye-name.tsx`):

1. With Names unreachable the card says so ("Connect the box to the internet, then come back here") and offers nothing.
2. **Show free names** is the setup preview; the human check and the claim are setup's own, through
   `POST /api/tls/youeye-names/start` (the same job as `POST /api/setup/names/start`: terms, claim, key and CSR,
   certificate awaited in the background). The box's address does not change yet.
3. The certificate is **kept apart** until the move (`lib/youeye-names/kept.ts`; `names-kept.json` beside the box's
   TLS files, its key encrypted like the box's own). The box's own certificate (uploaded, Let's Encrypt, a DNS
   provider's), its TLS settings and Caddy stay as they are, so its address keeps serving the same certificate, and
   renewals, bundle exports and an address change's rollback keep reading the box's own. An address change while the
   name waits leaves the kept certificate alone. Maintenance renews it in place (never loaded into Caddy), and the
   box-certificate fallback is never switched for it (nor for any name that is not the box's address after setup).
   A job whose name is released while its certificate is being kept drops the copy.
4. Once it is in, **Move the box to <name>** (`POST /api/tls/youeye-names/move`) runs the normal server address change
   ([control-panel.md](control-panel.md)) to the Name, built on the box from its own identity, name and kept
   certificate (`lib/youeye-names/change-stream.ts`, shared with applying a saved Name); nothing passes through the
   browser. The change installs the certificate as the box's own and drops the kept copy; releasing the name drops it
   too. People sign in again once at the new address.

Settings → Network offers the move only for a name got there (the status route's `awaitingMove`/`moveReady`), never
for a name the box was set up on and later moved away from. If the kept certificate is gone, the move says so and how
to get out (release the name, then get one again); it never asks to wait. A kept certificate that expired or can't be
read (renewals failed while it waited) says to press Check now, else release and get one again. While a renewal runs
the move waits (`names_renewing`): it would carry the old certificate and lose the renewed one.

During setup the address page, with Names unreachable, says why and offers **A home address** (`yenOfflineNote`).

## Maintenance

`maintenance.ts` runs in the Control Panel 90–150 seconds after start. Then it wakes every 15 minutes and runs a
check once `nextCheckAt` in `lifecycle.json` has passed: about 6 hours after a healthy check, an hour after a failed
one, or later when the service sent `Retry-After` (honoured up to a day, so a long value can't keep the box from
checking before the certificate's last day). A `nextCheckAt` further away than any of these (a clock that jumped
back) counts as due. A check:

- resumes an interrupted setup from its recorded stage (the setup-time job resumes at once, above);
- checks that the certificate Caddy serves matches `lifecycle.json`;
- sends the heartbeat (`/v1/leases/<name>/heartbeat`) with the box's primary IP, certificate fingerprint and expiry,
  version (`youeyeVersion`: the installed release's version,
  [control-panel.md](control-panel.md#the-installed-release)) and Caddy health. A failed heartbeat is recorded, but
  a due renewal is still tried;
- renews the certificate when it expires within 30 days or the broker asks for a new CSR, then swaps it in Caddy.
  Renewal needs the current certificate terms version to have been accepted;
- then asks whether the home network's DNS answers the name ([below](#routers-that-block-private-answers)).

**A System update goes first.** Names work (a check, a renewal, the setup-time certificate job, the address change
of `POST /api/host-ip/migrate`) enters the platform like other background work: it never waits for an update that
is starting, and while an update owns the platform it is refused. A refusal is a postponement, not a failure: one
log line, no `attention` state, and the next 15-minute wake tries again, also for a check asked for before it was
due (the setup-time job resumes at the next check or Control Panel start; Spine's host-address check retries an
address change every 5 minutes). Names work never holds the platform during a call to the Names service: each try of
each call (the heartbeat, the terms, the request, each poll) takes its own short hold, at most one request timeout
(20 s), and the box's own reads and writes of its Names state take theirs, so a slow or hanging service never keeps
an update waiting past Spine's 60 s. The wait for a new certificate (up to 10 minutes) holds nothing; the install
after it takes one short hold and first checks that the name is still the one it asked for (a name released or
changed during a check is not set renewing either). A renewal postponed after its request is taken up by the next
check (the same key, no second request) while the Control Panel keeps running; after a Control Panel restart the
next check requests it again. One check runs at a time: Check now during the loop's check (or its certificate wait)
joins it instead of requesting a second certificate.
Check now (`POST /api/tls/youeye-names/status`, `check-now`) answers 409 "A System update is running; check again
when it has finished." (code `system_update_running`), and Settings → Network shows that sentence instead of a failed
check.

`youeye tls status` shows the name, the certificate's expiry and days left, the last contact with the service, the
next check, the last error with its reference, and whether the box certificate is in use.

### The box certificate

When renewal keeps failing (the Names service is down for long), the box keeps its name:

- Admins get a dashboard notice when renewal is failing with 14 days left, and again at 3 days.
- In the last 24 hours before the Names certificate expires (or once it has expired), Caddy serves the name and its
  subdomains with a certificate from the box's own CA (`lib/youeye-names/fallback.ts`), with a notice. Devices that
  trust the box CA (the profile or `ca-cert` download) see no warning; others warn, as on the setup pages.
- The stored Names certificate and key stay. After the next successful renewal the new Names certificate is served
  again by itself, with a notice.
- The owner can switch at any time: `youeye tls fallback on|off`, or Settings → Network → **Use the box
  certificate** / **Use the YouEye Names certificate** (`POST /api/tls/youeye-names/fallback {"on": true|false}`,
  an admin session with CSRF or the CLI token; 409 without an active name). A box certificate the owner turned on
  stays on until the owner turns it off: a renewal meanwhile is stored, not served.
- The choice lives in `names-fallback.json` ([Saved state](#saved-state)). Every path that loads the stored Names
  certificate into Caddy (maintenance, setup, the server URL change, a restore) goes through one helper that respects
  it, and Control Panel start and every check apply it. A release without this file (after a rollback) ignores it: Caddy keeps the
  box certificate until that release's next renewal loads the Names certificate.
- This is not `youeye domain set <same name> --tls selfsigned` (which changes nothing for the same name) nor
  `DELETE /api/tls/status`: both would delete the stored Names certificate.

When the host's IP changes, Spine calls the Control Panel's `POST /api/host-ip/migrate`, which updates the name's
DNS record (`/v1/leases/<name>/ip`).

Settings → Network shows dot-plus-word status for reachability, whether new names can be made, and coarse DNS and
the state of the primary and fallback CA (Google Public CA and Let's Encrypt), and what the home network's DNS said
about the name. It never shows quotas, raw provider errors or credentials. Heartbeat, renewal, export, revoke and
release report their own results.

## Routers that block private answers

The name's record holds the box's private IP. Some routers drop DNS answers that point at private addresses (DNS
rebinding protection: FRITZ!Box, OpenWrt and other dnsmasq routers with `stop-dns-rebind`, pfSense and OPNsense with
unbound's `private-address`, many ISP routers). Behind such a router the name resolves on the box and on the
internet, but not on the household's devices. The box finds this out itself:

- **The check** (Spine, `spine/internal/dnscheck`). It asks the DNS servers the host got from its network
  (systemd-resolved's uplink list `/run/systemd/resolve/resolv.conf`: DHCP or the static profile; the ones the
  household's devices get too) for the domain in `youeye.yaml` and its `control` subdomain, over UDP (TCP when the
  answer is truncated, 3 s per server). It asks a public resolver for the same names over HTTPS (RFC 8484 to
  `https://1.1.1.1/dns-query`, then `https://9.9.9.9/dns-query`), so the router cannot rewrite that answer, and at
  the same time over plain DNS to the same addresses, used when HTTPS gives no answer (6 s in all, each try its share,
  so a network that drops HTTPS silently still gets the plain answer). Per name and server:

  | Result | Meaning |
  |---|---|
  | `ok` | the server answers with the box's address |
  | `private-answer-dropped` | the server gives no address (NXDOMAIN, an empty answer, a refusal, or only 0.0.0.0 or a loopback address) while the public answer holds a private one; asked once more before it is reported |
  | `no-answer` | no address, and the public answer has none to drop (or could not be read) |
  | `wrong-address` | the server answers with addresses that are not the box's: other than the public answer, or another machine's private address in both (a domain on the router's public address that the network answers the same is `ok`) |
  | `unavailable` | nothing to check: no domain (or an IP / `.local`), no DNS server, every server silent, or a failed upstream (SERVFAIL says nothing about the router) |

  The whole check takes the most telling result of any name and server (`private-answer-dropped`, then
  `wrong-address`, `no-answer`, `ok`): one server of two that drops the answer is enough to break some devices.
- **Where it runs.** `youeye network dns-check [--json]` on the box (exits non-zero unless `ok`, and prints the router
  recipes below); `GET /api/appliance/dns-check` on the Spine socket (`youeye.dns-check.v1`; checks run one at a
  time and one result serves every caller for 15 s, with `?fresh=1` for 2 s; a check cut short by its caller is not
  kept). The Control Panel asks after each maintenance run (the heartbeat, every 6 hours, and Check now) and keeps
  the last result in memory only (`lib/setup/dns-check.ts`); nothing is stored. A result other than `ok` (right
  after the record moved, caches may still hold the old address) is asked again after 10 minutes when a page reads
  it; after Spine failed, pages wait a minute before asking again.
- **Where it shows.** The Names status (`GET /api/tls/youeye-names/status`) has `dnsCheck`, the last result at once
  (null before the first check or for a released name; when there is none or it is old, it is asked in the
  background); `POST` with `{"action":"check-dns"}` asks Spine for a fresh result and waits for it (`"fresh": false`
  takes Spine's recent one). Settings → Network shows it in the YouEye Names section with the recipes and Check
  again, and asks for one when the status has none. The setup pages (`SetupDnsExplainer`) ask
  `GET /api/setup/home-dns` (the setup surface before and after setup, else an admin; reused for 25 s, `?fresh=1`
  asks Spine for a fresh one) once the browser's own probe has failed, and
  every 30 s while it fails: for YouEye Names every result, for an own domain only `private-answer-dropped` and
  `wrong-address` (that page already says to use the box as DNS). Before the box's answer arrives, a Names setup
  shows the general rebinding hint.

What the owner does (the same recipes in the CLI and on the pages):

- **FRITZ!Box:** Home Network → Network → Network Settings → DNS Rebind Protection: add the name (for example
  `sandy-spring.ui.bingo`) to the host name exceptions.
- **OpenWrt** (dnsmasq): `uci add_list dhcp.@dnsmasq[0].rebind_domain='<name>'`, then `uci commit dhcp &&
  /etc/init.d/dnsmasq restart` (LuCI: Network → DHCP and DNS → Filter → Domain whitelist).
- **pfSense:** Services → DNS Resolver → Custom options: `server:` / `private-domain: "<name>"`.
- **OPNsense:** Services → Unbound DNS → Advanced → Private Domains: add the name.
- **Or the box as the network's DNS server:** set the DNS server the router hands out (DHCP) to the box's IP. Its
  Pi-hole answers the box's own names (`*.<domain>`) itself and forwards the rest, so the router's filter no longer
  sees them.

There is no way around it without the router: a name for a box on the LAN must point at its private address.

Away from home, a phone on another network (a hotel, a friend's FRITZ!Box) meets the same filter. With an
away-from-home app the VPN can answer the box's names instead: [away-from-home.md](away-from-home.md#names-on-networks-that-drop-private-answers).

## Saved state

The files live in `/var/lib/youeye/control/youeye-names/` on the host, the same path inside `youeye-control`
(`YOUEYE_NAMES_DATA_DIR` overrides it).

| File | Contents |
|---|---|
| `install-identity.json` | the Ed25519 identity |
| `lifecycle.json` | `schemaVersion: 1`: service ID, origin, API and zone; name and FQDN; status (`provisioning`, `healthy`, `renewing`, `attention`, `released`); setup stage (`lease_claimed` … `activating`) with the pending key and CSR; consent; certificate metadata; last contact, heartbeat and next check |
| `names-fallback.json` | `schemaVersion: 1`: the name it is for, whether the box certificate is in use (`on`), why (`expiring` or `owner`), since when, and the last "renewal is failing" notice. Absent until the first switch or notice; a file for another name is ignored |

All Names files must be regular files with mode `0600`; anything else is refused. Records in any other format are
refused, never reinterpreted.

## Saved Names (recovery bundle)

The recovery bundle lets a reinstalled box keep its name and certificate without a new issuance.

- Contents (`bundle.ts`, `schemaVersion: 1`): service binding, name and FQDN, the install identity, the TLS key and
  certificate, certificate metadata (fingerprint, provider, dates) and consent (terms version, certificate
  transparency acceptance).
- It contains private keys: treat it as a credential.
- Export: `youeye names export --output <new-file>` (writes mode `0600`, never overwrites; `--stdout` must be asked
  for explicitly), or `GET /api/tls/youeye-names/export` (admin).
- Import: `youeye names import <bundle.json>`.
  - Before setup, Spine stages it at `/var/lib/youeye/control/youeye-names/import-bundle.json`. Setup sees it
    (`GET /api/tls/youeye-names/reuse`), locks the address to that name and validates the bundle again before use.
  - After setup, it calls `POST /api/tls/youeye-names/apply`, which installs the identity and runs the full server
    URL change to the saved name. Settings → Network → Domain offers the same.
- Requesting a new setup verification is not a way to recover a name you own; use the bundle.

## Failure modes

| Symptom | Cause and fix |
|---|---|
| Names option blocked in setup | Service unreachable, paused or blocked (readiness). Pick another TLS option or retry later. |
| `youeye_names_service_*` errors | Discovery failed: wrong origin, service ID, missing capability or bad zone. Check `YOUEYE_NAMES_URL` is unset on a normal box. |
| "certificate is taking longer than usual" | Issuance took over 10 minutes. Retry the step; it reuses the same key and request. |
| Name works on the box but not in the browser | The owner's DNS resolver or network cannot reach the private IP. The setup-complete check shows this; `youeye network dns-check` says whether the network's DNS answers it. |
| `youeye network dns-check` says `private-answer-dropped` | The router's DNS rebinding protection drops the private answer. Allow the name on the router (FRITZ!Box rebind exceptions, OpenWrt `rebind_domain`, pfSense/OPNsense private domains) or make the box the network's DNS server ([Routers that block private answers](#routers-that-block-private-answers)). Settings → Network and the setup pages show the same. |
| `dns-check` says `wrong-address` | The network's DNS answers another address: after an IP change wait for the next heartbeat (or `youeye network refresh`); a router with its own entry for the name needs it corrected. |
| Name applied right after a boot fails with "The box is still starting" | The box waits up to 3 minutes for its parts to answer before it changes anything; one still not answering refuses the change with nothing changed. Try again in a minute; the error names the part still starting, and `youeye status` shows the core containers. |
| Name applied fails with "The YouEye Names service does not answer the box" | The box was up but got no useful answer from YouEye Names for 3 minutes (right after a boot its connection can lag; or the internet is down, or the service is down or answers with an error); nothing was changed. Check the box's internet connection, or try again later. |
| "The last name change did not finish" in Settings → Network | A name change stopped half-way. The box puts the previous name back, or finishes the change, by itself ([Changing the server address](control-panel.md#changing-the-server-address)); Retry tries at once. When it says to apply the same name again, run `youeye names import` with the same bundle. |
| Lost name after reinstall | Restore the exported bundle with `youeye names import`. Without it, the name cannot be recovered. |
| `lifecycle.json` invalid | The file was edited, has the wrong mode or an old format. It is refused on purpose; restore it from a backup or the bundle. |
| Names service down | What keeps working: the name resolves (ns1–ns3 keep answering, and on the LAN the box's Pi-hole answers its own names), and the certificate is served until it expires. The box retries every hour from 30 days before expiry, notifies admins at 14 and 3 days, serves the box certificate in the last 24 hours, and goes back after the next renewal ([The box certificate](#the-box-certificate)). `youeye tls status` shows the last error and the days left; `youeye tls fallback on` switches early. |
| Box certificate in use | Settings → Network says since when; devices that don't trust the box CA warn. Automatic (`expiring`): it ends after the next renewal. The owner's (`owner`): `youeye tls fallback off` serves the stored (or renewed) Names certificate again. |
| IP changed but DNS did not follow | The host IP migration (`/api/host-ip/migrate`) updates DNS; check its result in the Control Panel log. |
