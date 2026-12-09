# Pointer (YouEye AI)

Pointer is YouEye's AI service: provider accounts, model groups, per-app keys and an OpenAI/Anthropic/Google
compatible inference API. Its code is the separate **Pointer** repository; on a box it runs as the `pointer`
product of the channel, managed by the Control Panel (CP). The CP side lives in `control-panel/src/lib/pointer/`.

## The container

| | |
|---|---|
| Container | Incus system container `youeye-pointer` from the local image `youeye-debian-12`, the Debian 12 base image pinned in the System image (`pointerContainerSpec` in `src/lib/infrastructure/manifests.ts`; [architecture.md](architecture.md)) |
| Program | `/opt/pointer/bun /opt/pointer/server.js` as `youeye-pointer.service`, env file `/etc/youeye-pointer.env` |
| Listeners | `4001` management (CP only), `4002` inference |
| Database | `pointer` in the shared YouEye PostgreSQL |
| State | host `/var/lib/youeye/pointer/runtime` (mode 0700) mounted at `/var/lib/pointer`; engine homes in `/var/lib/pointer/engine` |

**Install.** Pointer is **built at first boot** and **configured in setup**. Infra step 5 without a domain
(`buildPointerForSetup` in `src/lib/infrastructure/deployer.ts`) stages the verified release, deploys the container
from `youeye-debian-12` with its service disabled (`deferPointerServiceUntilSetup`) and records release state `built`
(`pointer/release-metadata.ts`). The Preparing page shows it as "Building the AI service". A failed build never
fails first deployment: step 5 reports `skipped` and setup builds it later. Setup's `ai` step
(`configurePointerForPlatform`, from `/api/setup/run`): `built` → configure → healthy → publish; a container with no
record → recreate; already configured → reconfigure. It resolves
product `pointer` from the box's channel index (`deployPointerContainerFromConfiguredSource`). The release has two assets:
`standalone.tar` and `pointer-build-contract.json`, whose SHA-256 must equal the build's `contract_sha256`. The
archive is checked like a native app's (`stageVerifiedProductArtifact` in `src/lib/market/native-artifact.ts`),
deployed, configured and started; only a healthy service gets an installed receipt. An older build than the
installed one is refused (no downgrade).

**Updates** (`updateLXDApp` in `src/lib/apps/lxd-updater.ts`). A stopped Pointer container is started first. The same
build under a promoted name only adopts the new release label (`updateIdenticalPointerRelease` in
`pointer/release-metadata.ts`), when Pointer runs and answers `/readyz`; otherwise, and for another build, the
update replaces `/opt/pointer` in the container, configures it, starts the service and checks its health, and
restores the `pre-update` snapshot on failure.

**Configure** (`configurePointerService` in `lifecycle.ts`), at install, after a Pointer update, after a full
restore and when the box's domain changes (`src/lib/reconfigure/`):
1. Install the box's Caddy root CA and point the public YouEye ID host name at Caddy with one managed line in
   `/etc/hosts` (marked `# youeye-managed-pointer-identity`). Unrelated lines are kept; an unmanaged line for the
   same name is refused. JWKS is still fetched over HTTPS with normal certificate and issuer checks.
2. When the issuer changed, run `transition-managed-identity.js` in the container (see Identity below).
3. Write `/etc/youeye-pointer.env` (database URL, secrets, ports, `PLATFORM_ISSUER`, `PLATFORM_JWKS_URL`,
   `PLATFORM_AUDIENCE`, build identity, `POINTER_ENGINE_STATE_DIR=/var/lib/pointer/engine`).
4. Run `/opt/pointer/migrate.js --expect-database pointer`, then enable and restart the service.

**Storage.** `ensurePointerStorage` (`storage.ts`) attaches the state directory as disk device `pointer-state`. It
refuses to mount over a non-empty `/var/lib/pointer/engine` that is not already that device, so engine files are
never hidden.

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
  belong to the section (`/keys` under Instances and keys). An invalid entry is left out alone. With no `sections`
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
  Query values may contain `/` (model ids). The session, CSRF and per-user assertion are the same for every prefix.
- The CP calls `http://youeye-pointer.youeye:4001` with a management assertion signed with YouEye ID's key for the
  acting user (`client.ts`, `createPointerManagementAssertion`). Sessions from PAM or the CLI have no YouEye ID user and are refused.
- The "Test model" page calls `/api/ai-proxy-test` with a Pointer key (`ptr_…`) and an operation `models` or
  `chat`; nothing else is forwarded.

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
app change. Stopping the app disables the installation, starting enables it, and uninstall archives it and
revokes its key.

**Model kinds.** Each model has a kind: `chat`, `image`, `speech` (transcription), `video` or `tts` (text to
speech: listed, but no route serves it yet), kept in the model's `raw_metadata` (no schema change). `/v1/models` lists it per model; Settings → AI shows it on the Models
screen (with a "Makes" filter) and puts media models in their own section of a group. The chat routes and the
`default`/`utility` aliases and routing rules take chat models only. A model whose reference entry answers in
text is a chat model even with "image" in its name. Media requests go to their own routes, with the same key and
group checks: `POST /v1/images/generations` and `/v1/images/edits` (an image model from the ChatGPT sign-in: the
engine sends these jobs there and never to an OpenAI API key while that connection is on, which it always is),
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
and routes and reverses a transition that was already applied; if even that fails, it stops with an error and
the change must be retried.

## Backups

A core backup holds Pointer's lifecycle lock (`withPairedPointerBackup` in `paired-backup.ts`): it stops the
container gracefully, dumps the `pointer` database and captures the engine files within the same core backup, then restores the
previous running state and waits for readiness. Pointer is skipped as "absent" only when its container does not
exist, there is no `pointer` database and the state directory is empty; any other unknown state fails the backup.

## Building Pointer

In the Pointer repository (Node 22.24.0, pnpm 10.34.9, Bun 1.4.5): the entrypoint `.youeye/build/pointer` with
`.youeye/build/manifests/pointer.json` (`youeye.build.v1`, build kit `youeye-pointer-build-kit`, kind
`bun-standalone`, network denied). The engine package pins OpenCodex 2.100.17 (`packages/engine/package.json`); its state in `/var/lib/pointer/engine`
stays readable by the 2.79.0 engine of earlier releases. The
output `standalone.tar` carries the Bun runtime, `server.js`, the migrations, provider manifests and the UI.
Builds and promotion follow [releases.md](releases.md): versions `X.Y.Z-dev.N`, promoted without a rebuild.
Pointer uses YouEye's numbering (since 0.7.0: a normal release raises Y, a patch raises Z). YouEye shows Pointer's
version as it shows its own, "0.7" or "0.7 Beta 2" (Settings → System, Settings → AI, update messages,
`youeye app`), and `pointer version` prints "0.7" (`pointer version --verbose`: `0.7.0`): the repository's
`VERSION` is baked into the CLI when it is built, so the shipped `cli/pointer.js` knows its line on its own. Pointer's API (the build info in `/healthz` and the platform capabilities) and its `release-manifest.json`
keep the full `0.7.0`.
