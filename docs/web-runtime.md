# Web runtime and dependency policy

Canonical standalone builds use an exact source commit, a private stable build
path, deterministic unused Next framework values, sorted JSON object keys and
sorted file-trace sets. Client-reference JavaScript manifests contain a fixed
assignment around JSON data; the producer parses that exact form without executing
it and sorts its object keys too. Unknown assignment formats fail the build.
Ordered application arrays retain their order. Public
canonical packages do not enable Server Actions or draft/preview mode: source
and generated-action guards reject those features until a separate runtime key
contract is reviewed. Ordinary local UI/native builds keep Next's normal keys.
Independent comparison still checks paths, modes and bytes with only the
declared Next build-ID exception; no new comparison exemptions are introduced.

The Control Panel, the dashboard, the six native Web apps (Notes, Wiki, Search,
Translate, Weather, Cinema) and Canvas use Next.js 16.5.1 (Pointer keeps its own
pins: its web interface is on Next.js 16.5.1 too, its server runs on Bun). All use React/React DOM 19.3.1, next-intl 4.14.9,
TypeScript 5.9.3, Serwist 9.6.0 and pnpm 12.29.0, and each pins Node to a public
Linux x64 LTS distribution in its `.node-version`, today Node 26.15.0. They move
together: a dependency round updates every one of them on the same day. Canvas is
a source template, so its generated host must provide the declared Node version.

Install CP/UI from the repository root using the root lockfile. Native apps
and Canvas retain their own repository lockfiles. Production builds explicitly
select webpack for the Serwist integration. Run direct lint and type checks;
a successful framework compilation does not substitute for either check.

## Installed application runtime

CP, UI and native standalone packages include the exact Node executable and
its upstream licence in `.youeye-runtime`, with a manifest of the reviewed
hashes (`control-panel/scripts/bundle-node-runtime.mjs` refuses any other Node
binary or licence). `server.js` remains the service entrypoint: started on the
bundled runtime it runs the application in the same process; started on any
other Node it starts the bundled runtime as a child before application code and
forwards termination signals (that child gets none of the parent's Node flags).
Updating or recovering an application switches its runtime with its
digest-bound payload. No guest-wide Node replacement is required. Docker builds use
the same pinned upstream runtime and frozen pnpm lockfile.

The core containers (`youeye-control`, `youeye-id`, `youeye-ui`) run from OCI images that carry no other Node: the
image's command is the bundle's own runtime, `/opt/app/.youeye-runtime/node --env-file-if-exists=<env file>
/opt/app/server.js` ([architecture.md](architecture.md#the-pieces)). Nothing runs inside them but that
process; nothing is copied into them after they are made.

### Native apps

A native app's unit starts `/opt/app/.youeye-runtime/node` itself, with
`--network-family-autoselection-attempt-timeout=2000`, after the Control Panel
checked its SHA-256 against the package's runtime manifest at the install and at
every app update ([native-apps.md](native-apps.md#on-the-box)). There is no
copy in `/usr/bin`: the unit would start that copy, and `server.js` sees a Node
that is not the package's own file and starts the bundled runtime as a second
process, without the flag. A runtime update of a native app is a new package of
the app, so the app and the Node it runs on always come from the same release.
Older releases ran `server.js` on NodeSource's Node.js; an app update moves an
installed app onto its own runtime and removes NodeSource's package.

The CP and UI never write into their installed trees: both set
`experimental.isrFlushToDisk: false`, and the build guard fails a build whose
server adds or changes a file there ([releases.md](releases.md#build-guard-control-panel-and-ui)).
The System update's file check skips only `.env`, `.next/cache/` and
`.next/server/route-cache/`.

## Private data and offline behavior

Service workers cache only same-origin, query-free static assets under
`/_next/static/`, `/fonts/` and `/icons/`, plus the build-hashed, static `public/offline.html` document.
API responses, application HTML, RSC responses and all other requests use the
network with `no-store`. Activation removes the previous worker's private-data
cache names. Offline navigation displays that identity-free document without the application layout, scripts or API calls. It must not
recover a previous account's content after logout, account switch or revocation.
Check browser caching and account switching in a real browser when changing this.

The embedded Pointer interface uses the host's React runtime and the explicit
`/settings/api/ai` management namespace (including the corresponding System
and inference-test aliases). Those aliases reuse the authenticated handlers and
CSRF checks. Root service-worker fetches must not depend on a page `Referer`
selecting the Control Panel API. Verify mounting, assets, data requests, theme
changes and unmount/remount with the service worker actively controlling the
page; an uncontrolled first navigation alone is insufficient.

Forward authorization strips connection-upgrade and Next routing/action headers
from its own HTTP subrequest. The application request retains those headers.
RSC metadata belongs to the app URL; forwarding it to the rewritten authorization
URL can trigger framework cache-key redirects instead of an admission decision.
Keep Next's RSC cache validation enabled and test actual app client navigation.

## Concurrent sign-in transactions

CP and dashboard use separate, short-lived OAuth transaction cookies, one per
login attempt. Parallel embedded views retain their own state and local return
path; a callback consumes only its matching transaction. The return destination
must remain on the current origin, including when path bytes are encoded.
Test fresh concurrent CP/dashboard/iframe sign-ins as well as rejected state and
encoded redirects. Never log authorization codes, transaction state or cookies.

## Managed connection proxy transport

Scoped application connections retain their HTTPS hostname and method/path
restrictions. Control Panel projects the managed gateway's private address and
public local CA through the authenticated UI bridge. The dashboard dials that
address with the original Host header and TLS server name, validating both the
certificate chain and hostname. It does not depend on public DNS resolving a
private appliance domain. Public CA trust remains available for externally
issued certificates. No TLS-verification bypass or host-file override is used.

Installed-app reconciliation refreshes this transport projection after updates
and recovery. Failed required projection remains unresolved. Existing user and
application admission, service consent and scoped route checks still run before
network access. The transport returns the raw HTTP bytes; the connection proxy
asks for `gzip, deflate, br` in place of the app's own Accept-Encoding and
decodes the body before the app gets it (`ui/src/lib/internet/decoded-body.ts`),
because Next.js drops Content-Encoding from route responses. Test real
connections, wrong CA/hostname rejection, compressed responses, redirects and
cancellation when changing this transport.

## Dependency holds

Review these whenever the Web dependencies are updated:

- TypeScript remains on 5.9.3 and Lucide on 0.563.0. Their new major versions
  need separate API/tooling migration evidence; this patch updates compatible
  packages without silently adopting those major changes.
- ESLint 9.39.5 is the compatible baseline for Next's current React plugin peer
  range. ESLint 9 is now deprecated; move to ESLint 10 when the upstream plugin
  declares compatibility and the same lint suite passes. Compiler-only
  diagnostics remain warnings in apps where React Compiler is not enabled;
  normal correctness rules remain errors. Warnings are retained debt, not a
  claim that every diagnostic was repaired.
- `braces` 3.0.3 has no upstream fix for
  [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm).
  The resolved use is build-time ESLint/fast-glob matching of repository-owned
  patterns, not user-supplied runtime patterns. Do not add untrusted glob input.
- `node-forge` 1.4.0 has no upstream fix for
  [GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv).
  It remains a transitive ACME dependency. Product calls use `acme.crypto`,
  backed by Node WebCrypto/@peculiar/x509; they do not call the
  `acme.forge` RSA verifier. Do not introduce that verifier into trust decisions.
- Drizzle's development loader retains esbuild 0.18.20, affected by
  [GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99).
  Its vulnerable development-server API is not used by migration/config loading
  or shipped production services. Do not expose an esbuild development server.

These are findings about how each package is used, not a claim of zero
advisories. Recheck the resolved dependency graph and production tracing after
dependency changes.

Private network requests set `cache: no-store` on a cloned Request while explicitly
preserving its referrer and referrer policy. Do not put this option in Serwist's
static `fetchOptions`: Fetch resets the referrer to `about:client` when applying
a new init, which resolves to the worker context and breaks path-aware gateway
routing. The request plugin preserves method, body, headers and credentials;
private responses remain outside both persistent caches and the HTTP cache.

## Native app locale propagation

The existing authenticated `/api/v1/header/config` response includes `locale`,
resolved from the acting user's valid preference, the instance language, then
English. The same `profile:read` and active admission checks apply; callers cannot
select another user through a query parameter. It is personal data and remains
network-only. The dashboard uses the same validated precedence.

Native apps and generated Canvas apps use this value from their existing header
fetch for the document language. Apps using next-intl pass the validated locale
explicitly to server messages and the client provider. Missing or denied header
responses fall back to English without sharing a cached user preference. This
propagates locale for formatting and existing messages; it does not add translated
content where an app has none. Verify preference changes, instance fallback and
separate users on the actual installed apps.
