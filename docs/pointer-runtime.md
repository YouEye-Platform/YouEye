# Pointer (YouEye AI)

Pointer is YouEye's AI service: provider accounts, model groups, per-app keys and an OpenAI/Anthropic/Google
compatible inference API. Its code is the separate **Pointer** repository; on a box it runs as the `pointer`
product of the channel, managed by the Control Panel (CP). The CP side lives in `control-panel/src/lib/pointer/`.

Pointer offers only providers whose terms let a product like YouEye offer them: API keys billed to their owner,
plans whose terms allow any tool, model servers on the owner's network and custom endpoints; subscription
sign-ins whose terms forbid other apps (ChatGPT, Claude and the like) are not offered, and ChatGPT models are
reached with an OpenAI API key. A provider's models are listed only once it is set up, so a new person has none
until they add one. An update deletes the sign-ins and keys a person's engine stored for providers no longer
offered. The list, and how a provider is added, is in Pointer's `docs/opencodex-engine.md` ("Which providers
Pointer offers").

## The container

| | |
|---|---|
| Container | Incus OCI container `youeye-pointer`, made from the image Pointer's product release carries (`image.tar` and `image.json`); it has no shell, no init and no package manager (`pointerManifest` in `src/lib/pointer/runtime.ts`) |
| Program | the image's start: `/opt/pointer/bun --env-file=/etc/youeye-pointer/pointer.env /opt/pointer/start.js` (Pointer's `apps/server/scripts/managed-start.ts`): it makes the engine state folder, copies the release's UI into the kept archives, runs the migration when `POINTER_MIGRATE_ON_START` names the database (a failed migration ends the start, so the container stops), then runs `server.js` in the same process |
| Configuration | host `/var/lib/youeye/pointer/etc` (mode 0700), read-only at `/etc/youeye-pointer`: `pointer.env` (0600) and `ca-bundle.crt` (the system roots and Caddy's root; `NODE_EXTRA_CA_CERTS` in the instance's environment names it, since Bun reads that variable only from there) |
| Listeners | `4001` management (CP only), `4002` inference |
| Database | `pointer` in the shared YouEye PostgreSQL |
| State | host `/var/lib/youeye/pointer/runtime` (mode 0700) mounted at `/var/lib/pointer`; engine homes in `/var/lib/pointer/engine`, kept UI archives in `/var/lib/pointer/ui`. Nothing else is kept in the container: a new container from a new image is the whole update |
| Installed release | the instance's configuration key `user.youeye.installed-release` (one line of JSON with the container's `volatile.uuid`; `src/lib/releases/product-projection.ts`); YouEye before 0.8.0 wrote `/etc/youeye/installed-release.json` inside the container |

**The image.** The release's signed asset list names `image.tar` (a standard OCI image archive) and `image.json`
(`youeye.app-image.v1`: the file, its SHA-256 and size, and the image's manifest digest). The CP checks the file
against the asset list and `image.json` against the file, then has Spine load it (`stagePointerImage`, the image
loader in [spine.md](spine.md#images-from-files)) under the reference `youeye-pointer@sha256:…`; no registry is read.
A Pointer release without the image files is refused ("this YouEye needs a newer YouEye AI release"). The image is
built by YouEye's release tooling from Pointer's `standalone.tar`, with `/opt/pointer` as its folder.

**Install.** Pointer is **made at first boot** and **configured in setup**. Infra step 5 without a domain
(`buildPointerForSetup` in `src/lib/infrastructure/deployer.ts`) resolves product `pointer` from the box's channel
index (`deployPointerContainerFromConfiguredSource`), loads its image and creates the container stopped, without
autostart (`deferPointerServiceUntilSetup`), and records release state `built` (`pointer/release-metadata.ts`). The
Preparing page shows it as "Building the AI service". A failure never fails first deployment: step 5 reports
`skipped` and setup makes it later. Setup's `ai` step (`configurePointerForPlatform`, from `/api/setup/run`): `built`
→ configure → ready → publish; a container with no record → recreate; already configured → reconfigure. Only a
service that answers `/readyz` gets an installed receipt. An older build than the installed one is refused (no
downgrade).

**Updates** (`updateLXDApp` in `src/lib/apps/lxd-updater.ts`, `replacePointerRuntime` in `runtime.ts`). The same
build under a promoted name only adopts the new release label (`updateIdenticalPointerRelease`), when Pointer answers
`/readyz`. Another build: the new image is loaded and checked first, while the old container still runs; then the
old container is stopped, its network and autostart are taken off (its `eth0` kept in `user.youeye.held-eth0` and
masked with a `none` device, so Incus releases its DHCP lease and the new container gets the static address at once;
its autostart in `user.youeye.held-autostart`) and it is renamed `youeye-pointer-previous`; the new container is created from the new
image, configured and started (the migration runs in its start), and must answer `/readyz` and carry the projection.
Then the previous container is deleted. A failure at any point deletes the new container and gives the previous one
back its name, its `eth0` and autostart, and starts it. An update cut half-way (a restart, a power cut) is settled when
the CP starts (before it reads the app-update journals, and again every 15 minutes; a pass that fails, say while a
System update or an app update holds the lifecycle, is tried again after 30 s, doubling up to 30 minutes:
`startPointerSettle`) and before the next update, under the app's lifecycle lock (`settlePointerReplacement`): the new
container is kept when its projection was recorded, otherwise the previous comes back. A `youeye-pointer` that still
carries the held keys with no previous (cut before the rename, or while the previous was being put back) gets its
`eth0` (or, held by an earlier Control Panel, its address from `user.youeye.held-ipv4`) and autostart back and starts when it ran before. A System update's checkpoint leaves a stopped
`youeye-pointer-previous` where it is (it holds no state) and refuses a running one, by name. The database stays at schema
1 (below), so the previous release runs on it.

**Configure** (`configurePointerService` in `lifecycle.ts`), at install, after a Pointer update, after a full
restore and when the box's domain changes (`src/lib/reconfigure/`); everything it writes is on the host:
1. Make the `pointer` database when it is missing, check the state folder's mount, and write `ca-bundle.crt`.
2. Point the public YouEye ID host name at Caddy for the containers: a `host-record` in the system bridge's
   `raw.dnsmasq` (`systemDnsmasq` in `src/lib/incus/static-ips.ts`; Spine keeps it when it writes the system
   records), since Incus rewrites a container's `/etc/hosts` at every start. JWKS is still fetched over HTTPS with
   normal certificate and issuer checks.
3. When the issuer changed, run `transition-managed-identity.js` in the container (see Identity below).
4. Write `pointer.env` (database URL, secrets, ports, `PLATFORM_ISSUER`, `PLATFORM_JWKS_URL`, `PLATFORM_AUDIENCE`, the
   build identity read from the image's `release-manifest.json`, `POINTER_ENGINE_STATE_DIR=/var/lib/pointer/engine`,
   `POINTER_MIGRATE_ON_START=pointer`). Values are double-quoted with `$` escaped, as Bun reads them; a value with a
   quote, a backslash or a line break is refused.
5. Turn autostart on and start the container again, so the file just written takes effect.

Readiness is an HTTP `GET /readyz` on port 4001 from the CP (`waitForPointer`); `youeye doctor` asks the same from
the host.

## Database schema

The Pointer repository has one migration, `apps/server/drizzle/0001_baseline.sql`; it is schema version **1**
(`LATEST_POINTER_SCHEMA_VERSION` in `apps/server/src/db/latest-schema.mjs`). Every applied version is recorded in
`pointer_schema_versions`. Model kinds and the media routes added no migration: an update that rolls Pointer back
still finds schema 1.

The migration runner (`apps/server/scripts/migrate.ts`, `migration-state.ts`) accepts only an empty database or one
it created itself. It refuses:
- application tables without `pointer_schema_versions`, or with required tables missing;
- version records that are not the sequence `1..N`;
- a database newer than the release. A database from a Pointer before the baseline (versions up to 27) counts as
  newer, so it needs a fresh Pointer install.

Readiness (`apps/server/src/services/readiness.ts`) reports `schema_incompatible` unless the highest recorded
version is exactly 1.

A change that a Pointer reading schema 1 still runs with is a **schema amendment** instead of a migration
(`apps/server/src/db/schema-amendments.ts`): the runner applies the pending ones on every run, after the
migrations and in the same transaction, and the recorded version stays 1, so a System rollback and a restored
backup keep working; `--check` lists the pending ones. The first, `instance_models_route_unique`, replaced the
unique index on (instance, model, provider) with a unique key that adds the account, so an instance can take the
same model from two custom endpoints; a partial unique index lets only one copy of a model from one provider go
without an alias, so the second copy needs the name Pointer gives it ("<name> (<account>)"). An older Pointer
runs on the amended table and writes to it without the newer release's name checks: after a rollback it is refused
an unnamed second copy as the old index refused it, but a copy the owner names like another model is stored. Pointer
reads such rows without failing: a direct model whose name is taken is offered as "<name> (<account or provider
name>)", or left out with a log line, and the instance's other models keep routing.

## Settings → AI

The AI pages in Settings mount Pointer's own React UI; the CP does not copy its screens.

- `GET /api/pointer-ui/<file>` serves the UI files from Pointer's management listener (`/_pointer/ui/…`). Only
  `manifest.json` and hashed `entry-*.js`, `styles-*.css`, `fonts-*.css`, font and brand-icon files are allowed
  (`ui-assets.ts`), and further files the manifest lists in `assets` when their names are hashed the same way
  (`name-<16 hex>.js|css|json|svg|woff|woff2`, at most one folder); these files hold no account data.
- `src/components/settings-shell/pointer-console.tsx` reads `manifest.json` (it must say `contract: 1` and
  `react: "19"`, `parsePointerUIManifest` in `src/lib/pointer/ui-manifest.ts`), imports the entry module and mounts
  it with the user, theme, locale, current path and `navigation: "host"`: Settings owns the navigation, Pointer
  renders the page.
- **The menu comes from Pointer.** The manifest may list `sections` (Pointer writes them from
  `apps/web/src/lib/embed-screens.ts`): `{id, path, label: {en, ru, …}, icon, admin?, order, also?}`. The CP reads the
  manifest server-side (`ui-manifest-server.ts`: kept 30 s, a page waits at most 400 ms for it, else the fallback)
  and builds the menu: sections sorted by `order`, `admin` ones for administrators only, the label in the person's
  language (English when missing; at most 40 characters), `icon` one of box, chart, clock, eye, flask, key, layers,
  plug, route, search, settings, shield, sparkles, star (any other gets sparkles); `also` lists further paths that
  belong to the section (`/keys` under Apps and keys). An invalid entry is left out alone. With no `sections`
  (a Pointer before it, or Pointer unreachable) the CP shows its own list (`ai-navigation.ts`: Models, Providers,
  Instances, Groups, Routing, Dashboard, Test model, and Administration for administrators). On a desktop the menu is
  the sub-navigation under AI; on a phone a row of links under the back link.
- The CP reads `sections`, `api` and `requires_youeye` from YouEye 0.7.0 on. A box before it (0.6.24 and older)
  keeps the lists above and ignores `requires_youeye`: on it, a screen that calls a prefix outside its list gets 404
  "AI management route is unavailable", and a new section has no menu entry.
- So, on YouEye 0.7.0 and newer, a Pointer release can add a screen with its own route, `sections` entry and API
  prefix, and no YouEye release. **Until every channel's YouEye is 0.7.0 or newer**, a Pointer release whose screens
  rely on more than an older CP's lists (an `api` prefix or a section path outside them, or a screen of them taken
  away) sets `.youeye/requires-youeye` to `0.7.0` or later: promotion then keeps it off a channel whose YouEye is
  older, and a box below it is not offered it. Pointer's own test refuses such a build without the file
  (`embed-screens.test.ts`, "older hosts").
- A change the CP must make or understand still goes through YouEye first: a new CP route or a settings page outside
  the embed, a call to the platform API (`/api/platform`), a new manifest field, another mount contract or React, a
  change of the management assertion. That Pointer release names the YouEye it needs (`requires_youeye`,
  [product-release-contract.md](product-release-contract.md#needs-youeye)).
- Pointer's management calls go to the CP route `/api/ai/<path>` (served as `/settings/api/ai/…`). It needs a
  signed-in session, a CSRF token for anything but `GET`/`HEAD`, and a body of at most 8 MiB (enforced while
  reading). Only paths under the manifest's `api` prefixes pass (`management-path.ts`; the route reads the manifest
  again once when a path is not in the list it has). A prefix is `/api/<segment>` (up to four segments, lower case)
  and never `/api/platform`, `/api/auth`, `/api/oauth`, `/api/identity`, `/api/backup` or `/api/backups`, nor
  anything above them, whatever a manifest says. With no `api` the list is the CP's own: `/api/providers`,
  `/provider-accounts`, `/catalog`, `/groups`, `/instances`, `/keys`, `/stats`, `/test-model`, `/connections`,
  `/sources`, `/codex-auth` and `/admin`. Encoded separators, dot segments, fragments and backslashes are refused.
  A session that is not a YouEye account (the box CLI, a console sign-in), or whose account is gone or inactive,
  gets 403 with the reason and `code: "youeye_account_required"`; only Pointer not answering is 503
  `pointer_unavailable`.
  Query values may contain `/` (model ids). The session, CSRF and per-user assertion are the same for every prefix.
- The CP calls `http://youeye-pointer.youeye:4001` with a management assertion signed with YouEye ID's key for the
  acting user (`client.ts`, `createPointerManagementAssertion`). Sessions from PAM or the CLI have no YouEye ID user and are refused.
- The "Test model" page tries every kind of model through the management route (`/api/test-model`, on the caller's
  own account). Its answers can take minutes, so the CP waits up to 5 minutes for that path. A clip to transcribe is
  part of the 8 MiB body. Two headers of the CP's pages are for it: `Permissions-Policy` allows the microphone to the
  page itself (`microphone=(self)`; camera and location stay off, `next.config.ts`), and `media-src 'self' blob:`
  lets it play the sound or video a model made (`proxy.ts`). A YouEye before 0.14 sends neither: the page then takes
  a file instead of a recording, offers a download instead of playing, and says which YouEye the rest needs.
- `/api/ai-proxy-test` takes a Pointer key (`ptr_…`) and an operation `models` or `chat`, with a body of at most
  1 MiB; nothing else is forwarded. No screen of the current Pointer uses it.

## Inference

| Caller | Address |
|---|---|
| Market apps with `ai:` and AI Settings on | `http://<app network gateway>:3003` (doorway to port 4002); `${ai.openai_base_url}` adds `/v1` |
| Outside clients | `https://<box domain>/v1/*` and `/v1beta/*` through Caddy (`ensurePointerInferenceRoutes`) |

Every inference call needs a Pointer key. App networks never reach the management listener.

**Apps.** When an app is installed with AI Settings on, the CP creates a managed Pointer installation for it,
owned by the installing YouEye ID user and bound to one of their model groups, and passes the key as
`${ai.api_key}` (`src/lib/market/managed-ai.ts`, `src/lib/pointer/managed-apps.ts`). The model names
`${ai.default_model}` and `${ai.utility_model}` are the aliases `default` and `utility`; Pointer maps them to the
first and third chat model of the group (`apps/server/src/services/model-aliases.ts`), so changing the group needs no
app change. A group with fewer chat models than slots answers an empty `secondary` or `utility` slot with the
`default` model, so an app that asks for `utility` works with a one-model group (an Ollama with one model pulled).
Turning AI off or on for the app restarts it, so its models go or come back at once. Stopping and starting the app
leave the installation's state as it is; uninstall archives it and revokes its key.

**Jobs besides chat.** `GET /api/platform/v1/capabilities` lists the kinds YouEye AI serves in `protocols.modelKinds`, and
each group (in `/groups`, and as `selectedGroup` of an app's installation) lists its models per kind in `jobs`:
`[{ "kind": "image", "models": [{ "model": "…", "name": "…", "provider": "…" }] }]`, in the group's order, `model`
being the exact name a request sends. The kinds are `chat`, `image`, `video`, `speech` (speech to text), `tts`,
`embedding`, `rerank` and `decision`; the CP leaves out one it does not know. YouEye AI is released on its own, so
the CP also works with one that sends neither field: apps then get chat only
(`control-panel/src/lib/pointer/model-jobs.ts`). What an app is given and when is in
[market.md](market.md#installing-an-app).

**Apps that serve models.** An app with `provides: - type: ai-models` is a provider in the YouEye AI of everyone it
lets in ([market.md](market.md#apps-that-serve-ai-models)). Pointer calls it at its **routed address**: the app's
main container address on its own app network (`http://<address>:<port>/v1`), which the youeye-pointer container
reaches through the host's routing between bridges, as it reaches the box's other apps. No NIC is added to either
container and no Incus proxy device opens the app's port: both would be one more device per app to create, keep
across restarts and recreates, and remove, and a proxy device would also open the port to anything else that reaches
it. A recreated app gets a new address; its start sends it to Pointer (the Control Panel's app-provider pass).

**Model kinds.** Each model has a kind: `chat`, `image`, `speech` (transcription), `video` or `tts` (text to
speech: listed, but no route serves it yet), kept in the model's `raw_metadata` (no schema change). `/v1/models` lists it per model; Settings → AI shows it on the Models
screen (with a "Makes" filter) and puts media models in their own section of a group. The chat routes and the
`default`/`utility` aliases and routing rules take chat models only. A model whose reference entry answers in
text is a chat model even with "image" in its name. Media requests go to their own routes, with the same key and
group checks: `POST /v1/images/generations` and `/v1/images/edits` (an image model from an OpenAI API key: while
the key is usable Pointer makes it the engine's default and turns the engine's built-in ChatGPT connection off, so
the engine sends these jobs through the key; without one they are refused with `400 media_connection_unsupported`),
`POST /v1/audio/transcriptions` (a speech model, the same way), `POST /v1/videos` and
`GET /v1/videos/{id}[/content]` (a video model, through a custom endpoint marked for OpenAI video jobs). A
model of the wrong kind is refused with `400 model_kind_mismatch`, naming the route that serves it.

## Identity

Pointer trusts YouEye ID: issuer, JWKS (`<YouEye ID>/oauth/jwks`, RS256), audience and subject come from the env
file, with integration id `youeye-native`. Management calls name the acting user by their YouEye ID UUID (`sub`).

When the issuer changes (a new box domain), `transitionPointerIdentity` runs
`/opt/pointer/transition-managed-identity.js --expect-database pointer` (with `--check` first). It must return a
`pointer.identity-transition.v1` receipt with result `ready`, `changed` or `already-applied`; anything else stops
the change. The domain change (`src/lib/reconfigure/`, `changePointerIdentity` in `identity-rename.ts`) checks
first, applies the new site configuration, then runs the transition. If that fails, it restores the old domain
and routes and reverses a transition that was already applied; if even that fails, it answers 409
`rename_restore_pending` and the Control Panel puts the old domain back by itself, at once once YouEye AI answers
again and then on a back-off (control-panel.md, [Changing the server address](control-panel.md#changing-the-server-address)).

## Backups

A core backup holds Pointer's lifecycle lock (`withPairedPointerBackup` in `paired-backup.ts`): it stops the
container gracefully, dumps the `pointer` database and captures the engine files within the same core backup, then restores the
previous running state and waits for readiness. Pointer is skipped as "absent" only when its container does not
exist, there is no `pointer` database and the state directory is empty; any other unknown state fails the backup.

## Building Pointer

In the Pointer repository (Node 26.15.1, pnpm 12.31.0, Bun 1.5.0): the entrypoint `.youeye/build/pointer` with
`.youeye/build/manifests/pointer.json` (`youeye.build.v1`, build kit `youeye-pointer-build-kit`, kind
`bun-standalone`, network denied). The engine package pins OpenCodex 2.100.38 (`packages/engine/package.json`); its state in `/var/lib/pointer/engine`
stays readable by the 2.100.22 engine of an earlier release, except that some saved answers can no longer be
continued there (Pointer's `docs/opencodex-engine.md`, "Packaging and updates"). The
output `standalone.tar` carries the Bun runtime with its licence texts (`third-party/bun-LICENSE.md`), `server.js`,
`start.js`, the migrations, provider manifests and the UI; the release adds `image.tar` and `image.json`, made from it by the release tooling.
Builds and promotion follow [releases.md](releases.md): versions `X.Y.Z-dev.N`, promoted without a rebuild.
Pointer uses YouEye's numbering (since 0.7.0: a normal release raises Y, a patch raises Z). YouEye shows Pointer's
version as it shows its own, "0.7" or "0.7 Beta 2" (Settings → System, Settings → AI, update messages,
`youeye app`), and `pointer version` prints "0.7" (`pointer version --verbose`: `0.7.0`): the repository's
`VERSION` is baked into the CLI when it is built, so the shipped `cli/pointer.js` knows its line on its own. Pointer's API (the build info in `/healthz` and the platform capabilities) and its `release-manifest.json`
keep the full `0.7.0`.
