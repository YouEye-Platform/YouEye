# App manifest (`youeye.app.v1`)

Every app in the Market, every native app and Canvas is described by one `youeye-app.yaml`, optionally with
setup files next to it (`setup/*.yaml`). This is the only app format the Control Panel reads. The variables you can
use inside it are listed in [app-environment.md](app-environment.md).

- **One parser and validator:** `control-panel/src/lib/market/app-format/` (`parse.ts`, `schema.ts`; then
  `compile.ts` turns the manifest into the engine's internal model). Unknown fields and unknown `${…}` variables
  are errors before anything is created. Keys starting with `x-` are kept and never read. Every YAML file is at
  most 1 MiB; aliases, duplicate keys and the keys `__proto__`, `constructor` and `prototype` are refused.
- **Installed apps keep a frozen copy** of `youeye-app.yaml` and their setup files, plus `install.json`
  (`/var/lib/youeye/app-<id>/install.json`, `schema: youeye.install.v1`, written atomically: `installationId`,
  `manifestDigest`, `sharedFolders` (the approved `shared:` groups), `installedAt`/`updatedAt`, and
  `cleanupPending` after a failed cleanup). Updates, repairs and uninstall read the frozen copy, never the live
  catalog. The frozen copy is read leniently (structure only), so tightening
  the validator later never orphans an installed app. Today the frozen copy (`youeye.frozen-app.v1`: manifest text,
  setup file texts, digest) is stored with the app's dashboard registration (`frozen` key) and copied into backups.
- **Digest:** the manifest digest is SHA-256 over the canonical JSON of the manifest **without `listing:`** plus
  the setup files. Editing store text never looks like an app change.

## The manifest

```yaml
schema: youeye.app.v1
id: mealie                       # 1–32 chars, [a-z0-9-], starts with a letter; unique on the box
version: 3.22.0                  # the app's own version (required)
name: Mealie
requires: { youeye: ">=0.6.2" }  # an older platform says "needs a newer YouEye" (never offered as an update);
                                 # compares X.Y.Z only, so 0.6.2-dev.1 already satisfies >=0.6.2. Required when
                                 # the app uses a newer field (see "Fields newer than the format" below)
# manual_update:                  # optional (YouEye 0.6.22+): updating from a version below `before` needs a person;
#   before: 3.0.0                 # automatic updates hold it and show `reason` (see "Updates that need a person")
#   reason: Move your uploads to the new folder first (see the app's upgrade notes).
# subdomain: …                    # default and normal case: the id. Set it only when upstream itself names a
                                 # different hostname for the app

listing:                         # store text only; not part of the digest
  tagline: Recipes, meal plans, and shopping lists in one place
  description: Recipe manager and meal planner with automatic import
  long_description: |
    Mealie is a self-hosted recipe manager …
  release_notes: Mealie 3.22.0 improves recipe import …
  category: productivity
  tags: [recipes, cooking]
  icon: utensils                 # Lucide icon name (fallback)
  icon_file: icon.svg            # file next to the manifest (relative; never a URL)
  screenshots: [{ path: screenshots/recipes.png, caption: Recipe library }]   # relative files; official upstream images
  website: https://mealie.io
  developer: Mealie contributors
  license: AGPL-3.0
  source_code: https://github.com/mealie-recipes/mealie
  support: https://github.com/mealie-recipes/mealie/discussions
  docs: https://docs.mealie.io/
  # web_page: false              # the address answers, but has no page for people (a sync server); since 0.6.21
  # how_to_connect: …            # plain text for the dashboard's How to connect page (1–1000 chars); since 0.6.21

image: ghcr.io/mealie-recipes/mealie@sha256:36c2…   # OCI image, pinned by digest (required; sidecars too)
port: 9000                       # the web page; an app with only ports: has none (see "Ports on the box")
health: /api/app/about           # or { path: /api/app/about, timeout: 120 }  (seconds; default 120)
                                 # timeout is also the time a start may take, at every start (after an install, an
                                 # update, a restart of the box), before YouEye restarts an app that does not answer:
                                 # set it to what the app's slowest start needs
                                 # healthy = 2xx, 3xx, 401 or 403 (probes stay on the app): pick a route that needs
                                 # the app and its database, not one that only redirects to a login page
                                 # or { command: [curl, -fs, localhost:9000/health], timeout: 120 } (exit 0 is
                                 # healthy; YouEye 0.6.24+; see "Health commands")
command: [/bin/bash, /kavita/config/youeye-entrypoint.sh]   # optional argv override (see "Commands")
internet: true                   # outbound internet for the app's containers (default false)
aliases: [web]                   # more short names of main for its sidecars (YouEye 0.6.24+; see "Short names")
routes:                          # other web addresses of the app (YouEye 0.6.24+; see "Other web addresses")
  - { name: docs, port: 9001, description: API documentation }   # https://mealie-docs.<domain>

database: postgres               # none (default) | postgres | { postgres: { name, user } } | { sidecar: db, name, user }
                                 # an own database (sidecar:) may add engine_upgrade: dump-restore (see below)
                                 # `postgres`: the shared YouEye PostgreSQL, database and user named after the id
                                 # with "-" → "_" (paperless-ngx → paperless_ngx). Any database gets the generated
                                 # secret db_password (${database.password}; a sidecar database uses it as well).
                                 # The app's migrations may create trusted extensions in it (pg_trgm, citext,
                                 # unaccent, pgcrypto…; app updates check and roll them back); one that needs a
                                 # superuser can't be created there: use a sidecar database
                                 # `{ sidecar: db, … }`: the app's own PostgreSQL in that sidecar (see below)
data:                            # private volumes of the main container (named after the last path segment)
  - /app/data                    # short form: kind data
  - { path: /config, kind: config }       # kinds: data | config | media | cache (cache gets no Incus volume
                                          # and is not backed up)
shared:                          # shared folders, approved by the user at install (replaces storageGroup)
  media: /data                   # group name → mount path. The household's: kept when the last app on it is
                                 # removed, never in an app's backup or restore (a backup set holds its own copy
                                 # when the owner backs up shared folders; control-panel.md#backups). Sidecars take
                                 # their own `shared:` (YouEye 0.9.0+); an update may add a group (YouEye 0.9.0+,
                                 # see "Shared folders")
                                 # every file in it is readable and writable by group 1000, also files other
                                 # apps write (household access, market.md#household-access): an app needs no
                                 # user or umask change to work on what another app downloaded

folders:                         # the household folders the app uses (YouEye 0.11.0+; see "Household folders")
  movies: /media/movies          # kind → path: that folder alone, read-only
  photos: { path: /photos, write: true }   # one the app changes
                                 # beside `shared: { media: /data }` a kind of that space takes no path: `movies: {}`

env:                             # the main container's environment (sidecars have their own `env`);
                                 # sso.env, ai.env, smtp.env and notify.env are merged into it
  BASE_URL: ${app.url}
  DEFAULT_PASSWORD: ${secret.admin_password}
secrets:                         # optional; any ${secret.<name>} used is generated (password, 32 chars)
  admin_password: { length: 24 }
  jwt_secret: { kind: key, length: 64 }   # kinds: password | key | hex; length 8–256 (default 32)
                                 # password: `length` URL-safe base64 characters; key: `length` random bytes
                                 # as standard base64 (about 4/3 × length characters, may hold + / =);
                                 # hex: `length` random bytes as hex (2 × length characters)
                                 # an update generates one its release adds (since 0.6.20); one the installed
                                 # version declared is never made again (a missing one stops the update)
credentials:                     # default accounts shown to the admin; an update shows the new release's
  - { label: Admin Account, username: changeme@example.com, password: admin_password }
                                 # id + choose: the owner picks this account's user name and/or password
                                 # (YouEye 0.11.0+; see "A sign-in the owner chooses" below)
inputs:                          # values only the owner has (YouEye 0.6.21+; see "Values the owner types" below)
  client_id: { label: Client ID, required: true, link: "https://developer.example.com/apps" }

files:                           # files written into a container before it starts; the path must lie inside one
                                 # of that container's `data:` paths (not a cache)
  - { path: /kavita/config/youeye-entrypoint.sh, mode: "0755", dir_mode: "0700", template: | … }
                                 # container: main (default); mode default "0644", dir_mode default "0700"
                                 # a template using ${youeye.app_token} must be under /etc, mode 0600 or 0400

sso:                             # omit = no YouEye ID sign-in
  callback: /login               # a path on the app; may contain ${sso.slug}
  entry: /sso/OID/start/${sso.slug}       # optional "Sign in with YouEye" start path
  extra_callbacks:               # paths on the app, or custom-scheme URIs of the app's own clients
    - /oauth2/callback           # (never http(s) URLs: those would name another host)
    - app.immich:///oauth-callback
  backchannel_logout: /api/auth/backchannel-logout
                                 # optional: the app's OpenID back-channel logout endpoint (any app that has one;
                                 # a query string is allowed from YouEye 0.6.24, e.g. /i/oidc/?logout=backchannel,
                                 # with requires: { youeye: ">=0.6.24" }: older releases refuse it). Signing out of
                                 # YouEye ID then signs the person out of the app at once, and the Market page says
                                 # so; an update that adds, changes or drops it updates the installed app's client
  admin_group: admin             # group claim that marks admins (default: admin)
  # role_claim: { claim: immich_role, admin_value: admin, default_value: user }
  #                              # instead of admin_group: a per-app claim. YouEye ID sends it (in the ID token and
  #                              # userinfo) when the app requests the claim name as a scope: admin_value to YouEye ID
  #                              # admins, default_value to everyone else. Values are both strings or both lists
  #                              # (a list is sent as a JSON array, e.g. { claim: abs_roles, admin_value: [admin],
  #                              # default_value: [user] }). admin_group and role_claim exclude each other. The claim
  #                              # name is app-specific: standard claims and scopes (sub, email, groups, is_admin,
  #                              # openid, …) are refused.
  env:                           # how the app takes OIDC by env
    OIDC_CONFIGURATION_URL: ${sso.discovery_url}
    OIDC_CLIENT_ID: ${sso.client_id}
    OIDC_CLIENT_SECRET: ${sso.client_secret}
  # public_issuer: true          # optional (YouEye 0.11.0+): the app's client gets the box's public https issuer,
  #                              # https://id.<domain>/application/o/<slug>/, instead of the internal http one, for
  #                              # OIDC clients that refuse an http issuer (go-oidc, several Python libraries).
  #                              # ${sso.issuer}, ${sso.discovery_url} and the tokens' iss are then the https ones;
  #                              # the app reaches them through the box's own address and trusts them through the
  #                              # box's CA bundle (SSL_CERT_FILE and friends, set for every app with sso:). An
  #                              # update that sets or clears it changes the installed app's client (see "Sign-in
  #                              # added by an update" in market.md)
ai:                              # the app can use Pointer (AI Settings at install)
  env:
    OPENAI_BASE_URL: ${ai.openai_base_url}
    OPENAI_API_KEY: ${ai.api_key}
    IMAGE_MODEL: ${ai.image_model}      # a job besides chat (YouEye 0.14.0+): set only when the app was given a
                                 # model for it, so the app must work without it. All names, and what to do when one is
                                 # empty: app-environment.md, "Where the values come from"
smtp:                            # the app sends mail with the box's mail settings
  env:
    SMTP_HOST: ${smtp.host}
    SMTP_PORT: ${smtp.port}
notify:                          # the app sends its notifications into YouEye (YouEye 0.14.0+; see app-notifications.md)
  audience: everyone             # who gets a message that names no person: everyone (default) | admins
  env:                           # optional: an app set up through its own API has setup/notify.yaml instead
    NTFY_URL: ${notify.ntfy_url}
                                 # also: account (the app's own id of a person), items (ask the app who may see an
                                 # item), inbox (read each person's own list), all described there
forward_auth: false              # only the install record's old gate flag; YouEye ID's access check always applies
public_access: true              # the app protects itself (its own password, PINs, accounts): "Only <site> users"
                                 # starts off at install (the owner can turn it on). Read from every market, the
                                 # official one and markets the owner added; apps added by URL start on. An app with no `sso:`, no
                                 # `credentials:` and no `public_access`, or whose env names an X-YouEye-* header,
                                 # stays locked on (app-admission.md)
default_access: owner            # optional (YouEye 0.6.22+): a new install is "Only me" unless the installer
                                 # chooses everyone (an agent that acts for one person)
gate_bypass:                     # optional (YouEye 0.9.0+): an app with one admin account that can sign in with
                                 # YouEye only ("Sign in with YouEye (the app's own login off)", see below)
  - paths: [/api/*, /feed]       # exact paths, or a whole-segment prefix ending /*; never / or /*; /{int}/api
                                 # (YouEye 0.10.0+) matches one segment of digits
    methods: [GET, POST, PUT, DELETE]  # required: of GET HEAD POST PUT PATCH DELETE OPTIONS
    why: The app checks its own API key on these paths.   # shown read-only in the app's Access settings
lan_access:                      # the app needs devices on the home network (YouEye 0.6.22+; see "The home
                                 # network and USB devices" below): "Can reach devices on your home network" starts on
  reason: Reads your films from a network share on your NAS.   # shown next to the switch
lan:                             # the app asks to join the home network (YouEye 0.6.21+; see "The home network
                                 # and USB devices" below). Container apps with a sign-in of their own only
  reason: Finds your smart-home devices and talks to them directly.   # shown next to the switch
  discovery: [mdns, ssdp]        # optional: mdns | ssdp | broadcast (shown to the owner)
remote_access:                   # an away-from-home app: a VPN app that lets the household reach the box from
                                 # outside home (YouEye 0.10.0+; see "Away from home apps" below)
  network: Tailscale             # the VPN service's name, shown to people
  routes: advertised             # advertised (the app advertises ${remote_access.routes}) | dashboard
  console: https://login.tailscale.com/admin/machines   # optional https: the service's admin page
  status: [sh, -c, "…"]          # optional: run in main, prints the state (the status contract below)
  exit_node: true                # optional: offers "Use as exit node"
  get_app: https://tailscale.com/download               # optional https: where people get the phone app
usb:                             # USB devices the owner may give the app (YouEye 0.6.21+); 1–4
  - name: zigbee                 # [a-z][a-z0-9-], ≤ 24 chars, unique in the app
    kind: serial                 # serial: a serial port at `path` | raw: the device itself under /dev/bus/usb
    label: Zigbee coordinator    # what the owner picks a device for
    path: /dev/ttyUSB0           # serial only: where the port appears in the container
    match:                       # optional: the devices the app is made for (the picker lists them first)
      - { vendorid: 10c4, productid: ea60 }
      - { vendorid: 1a86 }       # productid optional

sidecars:                        # extra containers of the same app
  - name: redis                  # [a-z0-9-]; `main` is reserved for the app itself
    image: docker.io/valkey/valkey@sha256:…
    port: 6379
    data: [/data]
    env: {}
    command: [valkey-server, --save, "60", "1"]
    health: /health              # optional; or { postgres: <user> } (pg_isready as that user), or
                                 # { command: [valkey-cli, ping] } (YouEye 0.6.24+)
    aliases: [valkey]            # main reaches it as `redis` and `valkey` (YouEye 0.6.24+; see "Short names")
  - name: worker                 # a worker that reads and writes main's files (YouEye 0.6.9+)
    image: ghcr.io/…@sha256:…
    data:
      - { path: /app/media, from: main }                      # main's data volume mounted at /app/media
      - { path: /data/users, from: main, main_path: /app/users }   # main mounts it at /app/users
    env: { … }                   # sidecars never inherit main's env: repeat what the worker needs. That goes for
                                 # `${ai.*}` too: a sidecar that names none never gets the app's AI key. Name them in
                                 # `env:`, not in `command:`: turning AI on later does not write the command again
  - name: reader                 # a sidecar mounts household shared folders itself (YouEye 0.9.0+)
    image: ghcr.io/…@sha256:…
    shared: { media: /books }    # as main's `shared:`; main may mount the same group elsewhere, or not at all
  - name: zwave                  # a sidecar may take USB devices too (`usb:`, as above; YouEye 0.6.21+)
    image: ghcr.io/…@sha256:…
    usb: [{ name: zwave, kind: serial, label: Z-Wave stick, path: /dev/zwave }]
jobs:                            # containers that run to completion before main starts (YouEye 0.6.24+;
                                 # see "Jobs")
  - name: migrate
    image: ghcr.io/mealie-recipes/mealie@sha256:36c2…
    command: [python, -m, mealie.db.init_db]
    data: [{ path: /app/data, from: main }]
    when: [install, update]      # default both
exec: [workspace]                # sidecars main may run commands in, through ${exec.docker_host} (0.6.21 on;
                                 # see "Commands in the app's own sidecars" below)

provides:                        # what other apps can connect to
  - { type: indexer, description: Indexer manager, port: 9696, scope: service }
  - type: page                   # its web page can be shown inside another app (YouEye 0.6.24+; needs `port`)
    page: { title: Devices, icon: "mdi:zigbee", audience: admins }   # all optional (see "Connections by type, …")
  - { type: ai-models, port: 11434 }   # an OpenAI-compatible API at http://<app>:11434/v1: its models are a
                                 # provider in YouEye AI (YouEye 0.10.0+; see "Apps that serve AI models")
connects:                        # connections this app can make (approved by the user at install or later, or a bundle)
  - app: prowlarr                # or `type: indexer`
    name: Prowlarr
    description: Manage indexers for Sonarr in Prowlarr
    scope: service               # user | service (default user)
    setup: setup/connect-prowlarr.yaml    # optional: its connect file (an `app:` entry, or a `type:` entry from 0.6.24)
    port: 9696                   # optional: the peer's port (default 8080)
    proxy: { paths: [/api/*], methods: [GET] }   # optional: what a UI-gateway connection may call
  - app: immich                  # key: person: the connect file gets the person's own Immich key as ${peer.api_key}
    name: Immich                 # (YouEye 0.11.0+; see "Connections that carry a person's key")
    key: person
    setup: setup/connect-immich.yaml
  - app: sonarr                  # off_at_install: true: the install dialog offers it switched off and says why
    name: Sonarr                 # (YouEye 0.14.0+; see "When a connection is made")
    description: Show upcoming episodes in the calendar
    off_at_install: true
  - type: search-engine          # many: true takes every installed provider of the type, one connection each
    name: Search engines         # (YouEye 0.6.24+; see "Connections by type, links and pages")
    many: true
    setup: setup/connect-search.yaml     # for: connect-type:search-engine
  - type: page                   # link: true needs no network path and no approval: made on its own
    name: Pages of other apps    # (YouEye 0.6.24+)
    link: true
    setup: setup/connect-page.yaml       # for: connect-type:page
api_key: { secret: api_key }     # the secret that holds this app's API key (${peer.api_key} for peers)

api:                             # the app's API, for the YouEye API/MCP server and people's own keys; optional
  base: /api
  spec: /openapi.json            # path | none
  auth:                          # how the API takes a key (see "App keys")
    - { id: admin, principal: admin, scheme: bearer, provision: setup }
    - id: own                    # a person's own key: one entry with principal: user and provision: setup or manual
      principal: user            # user | admin
      scheme: header:x-api-key   # bearer | basic | header:<Name>
      provision: setup           # setup (setup/api-user.yaml makes it) | manual (the person pastes it) | identity
      hint: Open your picture, then Account Settings → API Keys.   # optional (0.11.0+): where a person finds it
      check: /api/users/me       # optional (0.11.0+): a GET that answers 2xx for a working key, 401/403 for a refused one
  identity: email
  tools:                         # optional (0.11.0+), 1–32: calls AI agents may make as the person (see "Tools for AI agents")
  mcp: { path: /mcp }            # optional (0.11.0+): the app's own MCP server, called as the person

x-notes: {}                      # reserved; kept, never read
```

### Private folders and backups

| Declaration | Kept on update and removal with data | Backup and update checkpoint | Restore |
| --- | --- | --- | --- |
| `data`, `config` or `media` (default) | Yes | Included | Restored |
| Same kinds with `backup: false` | Yes | Omitted | Created empty |
| `cache` | No durable volume | Omitted | Temporary |

Since YouEye 0.11.0 an app or sidecar can leave out a folder of downloads it can fetch again. For example, an
Ollama package that keeps only public model downloads in `/models` could use this manifest fragment.

```yaml
requires: { youeye: ">=0.11.0" }
env: { OLLAMA_MODELS: /models }
data:
  - /root/.ollama
  - { path: /models, backup: false }
```

Generated `files:` entries require a backed-up folder, including through a sidecar alias.
YouEye checks the destination after expanding `${app.id}`. Use a fixed path if another variable could
select an excluded folder. Enable backups in a separate update before adding a generated file there.
Keep personal files, locally trained models, keys and databases in backed-up folders. A rollback leaves the contents
of an omitted folder as they are. Changing the setting updates the existing volume in place. Shared folders have
their own backup policy. Set the option on the owning folder only, never on a cache or a `from: main` mount.

Use `repository@sha256:…` for a pinned image, including a sidecar or GPU variant. Put the version tag in a comment
above the pin. A reference with both a tag and a digest is rejected. Before stopping an app, YouEye checks that
the image's runtime user can enter each `files:` folder and read its files. A script run by a non-root image
typically needs `dir_mode: "0755"` and `mode: "0755"`. The default folder mode `0700` permits only root.
An update also checks the modes on disk. Changing a file's declared mode cannot change its existing mode.

**`from: main`** mounts the same Incus volume in the sidecar: one volume, attached to two of the app's containers,
backed up and checkpointed once unless the main folder opts out. It must name one of main's `data:` paths (not `kind: cache`, which is not a volume,
and not a `shared:` folder: a sidecar mounts a shared folder with its own `shared:`). With sidecars every container's
runtime name is `app-<id>-<name>` (main becomes `app-<id>-main`), and an update refuses container or storage topology
changes (the household's folders are the one storage change it takes; see "Shared folders" and "Household folders"), so adding a worker to an
installed app means removing and reinstalling it.

**Shared folders** (`shared:` on main or on a sidecar) are the household's: one Incus volume per group
(`ye-shared-<group>`), made empty by the first app that names the group (on that app's storage location) and mounted
by every container that names it, at its own path; main and a sidecar on the same group share that one volume (a
Kavita-shaped app: a web server as main, the reader in a sidecar). No app's removal deletes one; Settings → Drive
deletes one nothing uses ([market.md](market.md#shared-folders)). The app's page in Settings → Apps
lists the shared folders it uses.

An **update may add a shared folder** (YouEye 0.9.0+): a group the container did not mount, on main or a sidecar.
The app uses it at once and the update says so ("Update complete; the app's data was kept. Audiobookshelf now uses the shared folder
media."), as does an automatic update's history entry. Nothing else in the app's storage may change, and the new path
may be neither inside nor above another of that container's mounts (`shared-folder-path-in-use`). A group named like
one of the container's own folders (`shared: { data: … }` beside `data: [/data]`) renames that folder (shared folders
are named first), so an update refuses it: pick another group name.
[app-update-transactions.md](app-update-transactions.md#shared-folders-an-update-adds) has how it is made, mounted
and undone. A release that adds a shared folder sets `requires: { youeye: ">=0.9.0" }` itself: main's `shared:` is
older than the table of newer fields, so nothing adds the requirement for it, and a box before 0.9.0 would offer the
update and refuse it with `unsupported-storage-topology-change`. (A `shared:` on a sidecar is in that table:
`sidecars[].shared`, 0.9.0.)

### Household folders

`folders:` (YouEye 0.11.0+, on main and on sidecars) names the household folders a container uses, by the kinds of the
Market's dictionary ([market-format.md](market-format.md#household-folders)). The person who installs the app reads what
it will see and change; [market.md](market.md#household-folders) has what the box does with it.

A player, which only reads:

```yaml
requires: { youeye: ">=0.11.0" }
folders:
  movies: /data/media/movies
  tv: /data/media/tv
```

A download client or an organiser, which moves files between folders, and which its market lets mount the space whole:

```yaml
requires: { youeye: ">=0.11.0" }
shared: { media: /data }
folders:
  downloads: {}
  movies: {}
```

- **With a path** the folder alone is mounted there, read-only unless `write: true`. The path is neither the same as,
  inside nor above another mount of the container; two folders may sit side by side (`/data/media/movies`,
  `/data/media/tv`).
- **Without a path**, for a container that mounts the folder's space whole through `shared:`: the folder is at
  `<that path>/<its place>` (`/data/media/movies`). A path or `write` is refused there: a whole mount can change
  everything in it.
- **A folder with parts** (Downloads) is mounted as one subfolder per part: `downloads: /downloads` gives
  `/downloads/torrents` and `/downloads/usenet`.
- **Two folders mounted alone are two file systems to the app**: a rename or a hard link from one to the other fails
  with `EXDEV`, even within one space, so the app has to copy. An app that relies on instant moves or hard links between
  folders needs the whole space.
- **A read-only folder is read-only for everything**: the app can't leave marker files, artwork or subtitles beside the
  media. Turn such an option off in its setup, or declare `write: true`.
- An update may add and drop folders, replace a whole mount by folders of the same space, or replace a folder by its
  whole space, also at the same path. One that widens what the app may do waits for an admin ([market.md](market.md#updates-and-household-folders)).

**An app's own database** (`database: { sidecar: db, name, user }`) is a PostgreSQL server in one of the app's
sidecars. An app update restores it from a snapshot of its volumes taken with the whole app cleanly stopped, never
from a dump ([app-update-transactions.md](app-update-transactions.md#databases)). So:

- its database files must be in that sidecar's own `data:` (at least one writable volume, mounted by no other
  container); an update refuses it otherwise;
- an update never changes its `image:` (`postgres-runtime-change-excluded`): the files open only with the same
  PostgreSQL version and extensions. Unless the new version says how the data moves:
  `database: { sidecar: db, name, user, engine_upgrade: dump-restore }` (since 0.6.22, so with
  `requires: { youeye: ">=0.6.22" }`). The update then dumps the database with the old engine, starts the new image
  on the emptied data volume and loads the dump, checking every row count, and rolls the whole update back on any
  failure ([app-update-transactions.md](app-update-transactions.md#moving-an-apps-own-postgresql-to-a-newer-major)).
  Keep the sidecar's database on a private, writable data volume with backups enabled. The update needs
  its snapshot to restore the old engine's files. The sidecar keeps its name. The new image must carry every extension the database uses (checked before anything is
  emptied) and run the same or a newer major. Set the sidecar's `PGDATA` to its `data:` path when the new image keeps
  its files elsewhere by default (PostgreSQL 18's official image uses `/var/lib/postgresql/18/docker`), and keep its
  `POSTGRES_USER`. Declare it only in the version that changes the engine, or keep it while the engine stays: an
  update whose engine image doesn't change ignores it;
- the compiled `backup.ownPostgres` (container, database, user) is for app backups only: they dump the database
  with the app's own login. Updates don't use it.

Another engine (MariaDB, MongoDB, Valkey) is a plain sidecar with `data:`; the app's env names its host and
credentials. Updates stop it cleanly, snapshot its volumes and restore them with the rest of the app, with no engine
code. Every container's PID 1 must end on the stop signal: an update stops each one cleanly and refuses to start
when one is still running after 60 s (120 s for a database; `writer-stop-timeout`).

### Native apps
A native app has `source:` instead of `image:` (exactly one of the two) and no sidecars. It can add dashboard
surfaces and reach the platform through the UI gateway:

```yaml
source:
  node: "24"                     # node: 22 | 24 (older releases install it to start the package's own runtime); a Debian 13 system container (the box's pinned base), the app in /opt/app
  package:                       # in a market (0.6.20 on): the app's standalone.tar, pinned like an image digest
    url: https://github.com/YouEye-Platform/Notes/releases/download/v0.6.4/standalone.tar
    sha256: a32e8740335410066a17564685996d68b2989c82544591af6ec73d1cc6e96cfd
    size: 199936000              # bytes, at most 1 GiB
data_ownership: { per_user: identity_uuid }
capabilities: { widgets: true, settings_panel: true, notifications: true }
surfaces:                        # kind: widget | info-card | timeline-card | notification | settings-panel
  - { id: recent-notes, kind: widget, placement: dashboard, name: Recent Notes, embed: /embed/widget/recent-notes,
      size: { default: [25, 28], min: [18, 20], max: [45, 50] }, refresh: 300 }
                                 # placement: dashboard | timeline | notification-center | app-settings | app-detail
proxy:                           # outside HTTPS hosts the app may reach through the UI gateway
  - { host: geocoding-api.open-meteo.com, paths: [/v1/search*], methods: [GET] }   # methods default [GET]
  - { host: "*.wikipedia.org", paths: [/w/api.php*] }   # one leading wildcard label is allowed
link_handlers: [{ type: note, description: Open a note, endpoint: /n, triggers: [note] }]   # endpoint default /
```

`source.package` names the file the box installs and updates the app from: an exact `https` URL (no credentials,
query or fragment), its SHA-256 (64 lowercase hex) and size in bytes. It is required in a market (and for an app
added by URL), where it needs `requires: { youeye: ">=0.6.20" }`; an app repository's own `youeye-app.yaml` has
none, and `Tools/market/native-pin` adds it from a release. The box downloads the file by the release-download rules
and refuses it unless both size and SHA-256 match.

**A native app as an image (0.8.0).** `platform: native` beside `image:` makes an image app native: it gets the app
token and the UI gateway, its surfaces, `profile:read` and sign-out like a `source:` app, and runs in an OCI container
(sidecars allowed). Only `source:` makes a system container. Its image may come as a release file instead of from a
registry:

```yaml
requires: { youeye: ">=0.8.0" }
platform: native
image: ghcr.io/youeye-platform/notes@sha256:4f0c…   # pinned by digest: the file must be this image
image_file:                      # the image as an OCI archive among the app's release files
  url: https://github.com/YouEye-Platform/Notes/releases/download/v0.8.0/image.tar
  sha256: 9b1e…                  # of the archive file
  size: 61440000                 # bytes, at most 1 GiB
```

The box downloads `image_file` by the release-download rules, refuses it unless size and SHA-256 match, and loads it
with Spine's image loader, which checks every blob and refuses an archive whose image digest is not the one `image:`
names. No registry is read for it (an install, an update, a job that runs the same image). An image the box already
has (the same digest) is used as it is; the box's image pruning removes it once nothing needs it. An image the
loader takes is configured as a pulled one: its `Env` (PATH included) and its `VOLUME`s, which the loader writes as
tmpfs mounts. `image_file` needs `image:` pinned by digest; a GPU variant (`gpu.images`) comes from its registry.

**Which registries an update can read.** Before an update stops anything, the box reads the new image's digest and
configuration from its registry, without signing in. The registry must be public, use HTTPS and give its access tokens
itself, from its own address (ghcr.io, quay.io and most others do), or give none. Two addresses whose tokens come from
another one are known: `docker.io` (`auth.docker.io`) and `lscr.io` (`ghcr.io`, since 0.12.0). An image from any other
registry that names a foreign token address installs, but its updates are refused; use the address the image is really
served from.

Surfaces also take `description`, `permissions`, `settings` (fields `{ key, type, label, … }`) and `triggers`.
`permissions` are what the surface's app needs each person to allow (asked at the person's first sign-in to the app):
`notifications:send` on a `notification` surface lets the app send that person notifications, `timeline:write`
timeline entries; the list is in [native-apps.md](native-apps.md#notifications-and-permissions).
`capabilities` takes `widgets`, `settings_panel`, `notifications` (`true` | `push`), `info_cards` and `events`
(platform event names delivered to the app); they label the app in the Market and ask for no permission. How native apps are built, released and talk to the platform is in
[native-apps.md](native-apps.md).

## Setup files (`setup/*.yaml`)

For what env vars can't do: SSO through an admin API or CLI, config files that must be edited after first start,
settings after a URL change, and connection wiring.

```yaml
schema: youeye.setup.v1
for: sso                         # sso | install | url-change | gpu | api-user | notify | notify-user |
                                 # connect:<app> | connect-type:<type>
steps:
  - wait: { http: /health, timeout: 120 }
  - http:
      method: POST
      path: /Users/AuthenticateByName    # always relative; the app's own containers only
      timeout: 90                       # seconds for a slow setup step (YouEye 0.11.0+)
      container: main                    # default main
      headers: { X-Emby-Authorization: 'MediaBrowser Client="YouEye"' }
      body: { Username: admin, Pw: "${secret.admin_password}" }   # an object/array body is sent as JSON
                                         # (Content-Type: application/json is set automatically)
      save: { token: AccessToken }       # response JSON path → ${vars.token}; "$" saves the whole body
      ok: [200, 204]                     # default: any 2xx
      allow_failure: false
  - http:                                # read-modify-write
      method: PUT
      path: /api/system-config
      headers: { Authorization: "Bearer ${vars.token}" }
      body_from: config                  # a value saved earlier
      set: { oauth.enabled: true, oauth.clientId: "${sso.client_id}" }
      if: { not_equals: ["${vars.config.oauth.clientId}", "${sso.client_id}"] }
                                         # also equals: [a, b], empty: "${vars.x}", not_empty: "${vars.x}"
  - http:                                # a form post (Content-Type: application/x-www-form-urlencoded)
      method: POST
      path: /api/system/settings/general
      form: { settings-sonarr-apikey: "${peer.api_key}", settings-general-use_sonarr: "true" }
                                         # values are substituted, then encoded; form excludes body/body_from/set
  - http:                                # once per matching item of a list
      method: DELETE
      path: /api/v3/downloadclient/${item.id}
      for_each: { path: /api/v3/downloadclient, where: { name: qBittorrent } }
                                         # items: identityProviders  (optional dotted path when the list is nested)
  - file: { container: main, path: /config/oidc.json, json: { issuer: "${sso.issuer}" } }  # json|yaml|ini|text
  - exec: { container: main, run: [php, occ, user_oidc:provider, youeye] }                  # argv only, never a shell
                                         # save: { id: $ } reads what it printed (0.11.0+; "App keys")
  - keep: { into: secret, name: api_key, value: "${vars.key}" }  # keep a value after the run (0.11.0+; "App keys")
  - restart: main
  - sleep: 15
remove:                          # optional: undo steps, run when the feature is turned off (e.g. SSO)
  - exec: { run: [php, occ, user_oidc:provider:delete, youeye] }
```

**Rules (enforced by the runner):**
- Steps are idempotent: they run again when sign-in is turned on again and when the box's address changes
  (`url-change`). App updates do not run setup files.
- `http` paths are relative and go to the app's own containers (`method` defaults to `GET`); the runner builds the
  URL (`http://<container IP>:<port><path>`) and re-checks the path after `${…}` substitution. The container IP
  comes from the host side, never from the container: the NIC's DHCP lease matched by its MAC address
  (`appContainerAddress` in `control-panel/src/lib/incus/app-network.ts`). It must lie inside the app's own
  network (the peer's for `target: peer`) and must not be the network's gateway. Redirects are never followed: a
  3xx fails the step unless it is listed in `ok`. A response may be at most 4 MiB. The default request limit is
  30 seconds. Set `timeout:` (1–1200 seconds, YouEye 0.11.0+) for a longer or shorter HTTP step. If a setup file
  uses this field in `steps:` or `remove:`, declare `requires: { youeye: ">=0.11.0" }` or higher in the app
  manifest. The timeout covers the list request and all item requests in a `for_each`, and is capped by the
  remaining time for the file. The runner retries a refused connection within the limit. A request that timed
  out or received an HTTP error is sent only once by the `http` step.
  Install messages report HTTP status, timeout or connection failures using the path template without its query.
- Limits (`SETUP_LIMITS` in `setup-runner.ts`): a whole file run (`steps:` or `remove:`) has 20 minutes, every
  step, wait and `for_each` item included; past it the run fails even where a step has `allow_failure`. A
  `for_each` acts on at most 500 items. `exec` defaults to 60 s and `wait` to 120 s (both take `timeout:` in
  seconds); `wait` probes every 2 s; `sleep` is 1–600 s.
  In a `connect:<app>` file a step may set `target: peer` to call the connected app's API (its `${peer.*}` values
  are available); `exec`, `file` and `restart` always act on the app's own containers. Running anything inside
  another app is not possible.
- `file:` makes the folders on its path that are missing (owned by root, mode 0755) and overwrites the file. Before
  0.6.24 a file in a folder that did not exist yet failed with "Not Found".
- `restart:` is the app's own restart: a clean stop (forced after the stop timeout, logged), then a start. While it
  runs and for 2 minutes after, the health prober takes no failure from the app and automatic recovery neither starts
  nor restarts it, so a setup restart never counts toward "keeps crashing" (`lib/apps/intended-restarts.ts`). A
  connect file needs no `restart:` for its connection: YouEye brings the new connection NIC up in a running app
  and ends its DHCP client before every clean stop (docs/market.md, "A connection NIC added to a running consumer";
  before 0.6.21 such a client held the app's stop up until it timed out, and a connect file restarted the app so
  that Incus's own client brought the NIC up, a restart that was itself held up). From 0.6.24 an image without a DHCP
  client (no busybox `udhcpc`, no `ip` and `dhclient`) needs no `restart:` either, nor a connection turned round to
  make it the provider: YouEye restarts such a consumer once when the connection is approved while it runs (the
  approval says so), and its connect file runs after that restart; its default route stays on its own network, so it
  keeps its internet (no `ip` needed in the image). An app that relies on it says
  `requires: { youeye: ">=0.6.24" }`; on an older box such an approval fails.
- **A failing step says what it printed**: the last 20 lines of an `exec` step's stdout and stderr (labelled
  when both have some), or of an `http` step's response body (not for a redirect), each line cut at 300 characters
  and 2000 in all. The install error and `SetupStepError` get them on one line (at most 600 characters), the
  Control Panel log line by line, `allow_failure` steps included. Every secret the file could hand the step
  (`${secret.*}`, `${sso.client_secret}`, the database's password and URL, any value under a key that names a
  secret, values saved under such keys) and the usual shapes of one (PEM blocks, JWTs, bearer and basic
  credentials, known token prefixes, `password=…` and `"secret": "…"` pairs, `--password …`, credentials in URLs)
  read `<redacted>` (`setup-output.ts`, after the diagnostics report's rules). A secret shorter than 4 characters is
  not searched for.
- Values saved with `save` and the `set` keys are merged into null-prototype objects; `__proto__`, `constructor` and
  `prototype` are refused anywhere in a key path, in saved responses, `for_each` items and `${vars.…}` lookups.
- In an `if:` condition a value that was never saved is empty (`''`); elsewhere it fails the step.
- A text `body:` (a YAML string) is sent as is and may not contain `${…}`: a substituted value holding `"` or `\`
  (a generated password can) would break it. Use `form:` for form posts and an object body for JSON. Needs YouEye
  0.6.9 (`requires: {youeye: ">=0.6.9"}` in `youeye-app.yaml`); installed copies are read leniently and keep working.
- A failure names the file, the step and the path as the file wrote it (never the substituted values or a
  command's output, which may hold secrets). The full error chain goes to the CP log, redacted; the sign-in API,
  install and bundle progress show only generic messages.
- `api_key.secret` names one of the app's secrets (declared under `secrets:`, a `credentials[].password`, or used as
  `${secret.<name>}` in the manifest). The app is configured with that secret (e.g. Sonarr's `<ApiKey>` in a
  `files:` template, qBittorrent's admin password), so YouEye knows the key without reading files in the container.
  In a `connect:<app>` file `${peer.api_key}` is that secret of the connected app and `${self.api_key}` the
  consumer's own, each read from the installed app's secret store as its frozen manifest names it. An app
  without `api_key:` has no `${…api_key}` value, and a step that uses it fails.
- Setup files are listed in the install dialog. An app added by URL has one confirmation that names its host, images
  and setup files; with setup files it must allow them (`--allow-setup` on the CLI; `allowSetup` in the install
  API). An update of such an app whose setup files changed is refused until they are allowed again
  (`youeye app update <id> --allow-setup`; see [market.md](market.md#markets-and-consent)). An update never
  runs setup files itself: the new files become the installed copy and run on the next sign-in change, address
  change or connection.
- An app added by URL is fetched over HTTPS from a public server only: the host is resolved first and every address
  must be public (no private, loopback, link-local, CGNAT, unique-local, multicast, reserved or cloud metadata
  address); the request connects to that checked address, redirects are refused and each file is at most 1 MiB.
  A file may take 20 s (5 s of silence end it earlier), and the manifest with all its setup files 60 s together
  (`url-app.ts`).
- **An app on the owner's home network:** when the owner types the URL and ticks "This is on my
  home network" (`youeye app install --url <URL> --home-network …`), the files may also come from a private home or
  VPN address (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7`), with the same
  checks. Loopback, link-local, cloud metadata, multicast and reserved addresses, the box's own addresses and the
  networks of its own containers and apps stay refused. The app remembers it, so its updates are read the same way;
  an "Add to YouEye" link never allows it, so a web page cannot make the box read a private address.
- **Names:** a file for `sso`, `install` or `url-change` is `setup/<for>.yaml`; a `connect:<app>` file is named
  by the `connects[].setup` of that app, a `connect-type:<type>` file by the `connects[].setup` of the entry of that
  type (one entry per file). Any other file under `setup/` is an error, so every source (catalog,
  repository, URL) finds the same files.
- `install` runs once after the containers are healthy; `sso` runs after it when YouEye ID sign-in is on (an app
  whose SSO needs a setup file shows a "YouEye ID sign-in" toggle at install); `url-change` and `sso` run again after
  the box's address changes (for an app that is stopped then, when it is next started). A failing step fails the install (which is rolled back) unless it has
  `allow_failure`; after an address change failures are logged.
- **`install` runs once in the life of the app's data**, so it is for first-run state inside the app's own data
  (its first account, default settings). An install whose data came back does not run it: a restore from a
  backup, and a reinstall over the data a keep-data uninstall left. What it would make exists, and apps refuse
  to make it twice (Memos answers 403 to a second first account). Anything a restored app still needs must be in
  `sso` or `url-change`, or in the manifest. `sso` does run then (every install makes a new YouEye ID client and
  secret), and there a failure does not undo the restore: it is logged and reported, the app keeps its data, and
  sign-in is applied again by turning it off and on (`installSetupPlan` in `setup-runner.ts`).
- The sign-in setting can change after install (Settings → Apps → the app → Who can use it, "YouEye ID sign-in"; or
  `GET`/`PUT /api/market/app/<id>/sign-in` with `{"enabled": …}`): on creates the OAuth client and runs `steps:`, off
  runs `remove:` and then deletes the client. It is offered for apps with `sso:` and a `setup/sso.yaml`.
- A `connect:<app>` file runs each time the connection is activated (ticked in the install dialog and made at the
  end of the install, approved from a suggestion, by a bundle,
  when the target of a waiting bundle connection is installed, or through `/api/bridges`), with both apps' frozen
  installed manifests. Its `remove:` steps run before the connection is deactivated or deleted. Uninstalling either
  app runs them first, while both apps still run and before anything is deleted (since 0.6.20). A step may also
  run with one app stopped: that app's `${self.host}`/`${peer.host}` and `url` are then missing, so only a step
  that needs them fails. Failures are logged and never undo the connection change; an uninstall reports them in
  its `warnings`. A `remove:` step with `allow_failure` that fails does not stop the others, but it is still
  reported (on a disconnect in the log, on an uninstall in `warnings`), unless it ran against the app being
  uninstalled: what it should have undone may still be in the other app.
  It sees only `${app.*}`, `${secret.*}`, `${self.*}` and `${peer.*}`. A `connect-type:<type>` file runs the same
  way, once for each provider it is connected to, with that provider's `${peer.*}`; a link's file runs differently
  (next section).

## App keys

Each person can have their own key for an app's API, kept by YouEye in that person's **vault** and shown in their
Settings → Keys and access (YouEye 0.11.0+). Other apps (a connection that works as the person), the person's AI
agents and Drive use it. Drive holds no vault: it asks the Control Panel's door for the person's key each time it
needs one ([drive.md](drive.md#apps-own-files)), which makes it on first need like a connection does and records the
use, so its row says "Used by Drive". The app's `api.auth` says how its API takes a key:

- `principal: user` is a person's own key, `admin` the app's own (YouEye's, e.g. `api_key:`).
- `scheme`: `bearer` (`Authorization: Bearer <key>`), `token` (`Authorization: Token <key>`, Django REST framework
  apps such as Paperless-ngx), `basic` (the person's user name, the key as the password) or `header:<Name>`
  (`<Name>: <key>`).
- `provision`: `setup` (YouEye makes it with `setup/api-user.yaml`), `manual` (the person pastes one they made in the
  app), or `identity` (the app takes a YouEye ID token; no key is kept).
- `hint` (`principal: user` only): where a person finds or makes their key in the app, shown beside "Add key".
- `check` (`principal: user` only): a `GET` path YouEye sends with the key: 2xx means it works, 401 or 403 that the
  app refuses it. Without it a pasted key is kept as it is.

An app has at most one `principal: user` entry with `setup` or `manual`: the vault keeps one key per person and app.
The strict parser (a market, an app added by URL) takes only these values; an installed app's frozen copy is read as
it is, whatever it says (the first format had them as free text). `hint` and `check` need `requires: { youeye:
">=0.11.0" }`.

**`setup/api-user.yaml` (`for: api-user`)** makes one person's key. It runs as that person, on first need (a
connection or an agent asks for the key, the person taps "Make key", or the app's notifications need it and the person
has signed in to the app: [app-notifications.md](app-notifications.md#set-up-for-each-person)), never for everyone at install. It sees what an
`install` file sees (the app's secrets and its admin sign-in, `${credential.<id>.username}`), plus the person:
`${person.sub}` (their YouEye ID, the `sub` an app that signs in with YouEye ID keeps), `${person.username}`,
`${person.email}`, `${person.name}`, and `${vault.<name>}` (what an earlier run kept). User name, email and display
name are text the person can change: only in `body`, `form`, `set` and `if:`, which are encoded; `${person.sub}` (a
UUID) may go anywhere, in a command too. The file must keep the key with a `keep` step:

```yaml
schema: youeye.setup.v1
for: api-user
steps:
  - http:                                     # sign in as the app's admin
      method: POST
      path: /api/auth/login
      body: { email: admin@example.test, password: "${secret.admin_password}" }
      save: { token: accessToken }
  - http:                                     # make the key for the person's account
      method: POST
      path: /api/admin/users/${person.sub}/keys
      headers: { Authorization: "Bearer ${vars.token}" }
      body: { name: YouEye }
      save: { made: secret, made_id: id }
  # or a command that prints the key (save: reads what it printed):
  # - exec: { container: postgres, run: [psql, -tAc, "select make_key('${person.sub}')"], save: { made: $ } }
  - http:                                     # check the key before keeping it: it is the person's
      path: /api/users/me
      headers: { Authorization: "Bearer ${vars.made}" }
      save: { owner: oauthId }
  - keep:                                     # kept in the person's vault entry once every step succeeded
      into: vault
      name: key                               # `key` is the key itself (required)
      value: ${vars.made}
      if: { equals: ["${vars.owner}", "${person.sub}"] }
  - keep: { into: vault, name: key_id, value: "${vars.made_id}" }   # anything else is kept beside it: ${vault.key_id} later
remove:                                       # optional: run when the key is removed (by the person, or with them)
  - http:
      method: DELETE
      path: /api/keys/${vault.key_id}
      allow_failure: true
```

- A person who has no account in the app yet (never opened it) makes the run fail: say so with a failing step, and
  the person sees why and "Add key". A run that keeps no `key` (its `keep` step's `if:` did not hold) fails the same
  way.
- YouEye keeps the key only when every step succeeded. When an app refuses a key YouEye made (401 or 403), YouEye
  makes a new one, once per refusal; when that one is refused too within a day of its making, the person sees "Add
  key".
- `remove:` runs (with `${vault.*}` of the entry being removed) for a key YouEye made, before a new key is made (a
  refused one, or "Make a new one"), when the person removes it or replaces it with their own, and when the person's
  removal is final; its failures are logged and never keep the key. A pasted key is only removed from the vault.
  Without `remove:` (an app that hands out the person's one token, like Paperless-ngx) YouEye only forgets the key:
  it keeps working in the app, and the next need fetches the same one again; the page says so (to stop it, the person
  deletes it in the app). Its "Make a new one" runs the file again without removing anything: it keeps the key the app
  has for the person now (the way back when the app refuses the kept one, e.g. after the person made a new token there).
  So leave `remove:` out only when the file hands back the person's one token; a file that makes a new key at every
  run needs `remove:`, or each "Make a new one" leaves the older key working in the app.
  For a person YouEye ID no longer has (the hourly pass), only `${person.sub}` is known, so a `remove:` that needs
  their user name, email or name fails and is logged; the entry still goes.

**`keep`** (a step of its own, `steps:` only, YouEye 0.11.0+): `into`, `name`, `value` (text with variables, usually a
`${vars.<name>}` an earlier step saved) and an optional `if:` (a condition as on `http` steps; the step is skipped when
it does not hold). `into: vault` is for `api-user` files; `into: secret` writes one of the app's own secrets (declared
under `secrets:`, e.g. an admin key the app only hands out through its API, which `api_key:` then names) and is never
in an `api-user` file. A kept value is one line of up to 4096 characters; later steps of the same run see it as
`${secret.<name>}` or `${vault.<name>}`. Two `keep` steps may keep the same name only when each has its own `if:`
(alternatives). Nothing is kept from a run that fails. A `${vars.<name>}` a `keep` step keeps is redacted from what
later steps print, like a secret.

**`save:` on an `exec` step** (YouEye 0.11.0+) reads what the command printed on stdout into `${vars.<name>}`, like an
`http` step's `save:`: the output (trimmed) when it is a JSON object, array or quoted string; else its last non-empty
line, as JSON when it is one of those, else as text (`$`), trimmed. So a tool that logs before printing its answer
works, and a key of digits stays text. stderr is never read.

**The vault** is `/var/lib/youeye/vault/<app>/<person id>` on the box (`lib/vault/store.ts`): one JSON file per person
and app (0600, folders 0700), written by the Control Panel only: the key, how it came (`made: setup` or `manual`), when,
what the api-user file kept beside it, and whether the app refused it. It is removed with the person (when the
removal is final, after the 7 days to restore them; a removed person's keys are never handed out meanwhile) and with
the app's data (a removal that keeps the data keeps it; the removal that ends a failed update whose recovery failed
takes it when it deletes the data, `lib/market/update-removal.ts`), and it is in the box's core backup (docs/control-panel.md). Restoring one app
from its backup keeps it (`uninstallApp`'s `keepVault`): the app comes back, and its backup does not carry the keys.
A key that cannot be removed at that moment because the app is busy (installing, updating, being removed) stays, and
the hourly pass removes it later.

**How a key is made and used** (`lib/vault/keys.ts`): the first time a connection, an agent or the person needs it,
YouEye runs `setup/api-user.yaml` under the app's lock (one run per app at a time, so two needs at once make one key;
making, adding, removing and recording a use of one app's keys all wait for each other, and a busy app answers `busy`).
A first need that could not make one (the person never opened the app) is not tried again for 10 minutes; "Make
key" tries at once. Making a new key runs the old one's `remove:` steps first (an app may keep one key per person),
then the file's steps. A pasted key is tried on `check` with the header of its `scheme`: 401 or 403 is refused and not
kept; another answer (the app is stopped), or a scheme this YouEye does not know, keeps it and says it was not
checked. A key the app refused is never handed out; the person makes a new one or adds one. Replacing a key YouEye made with a
pasted one runs the old one's `remove:` steps.

**Settings → Keys and access, App keys** (`components/keys-access/app-keys-section.tsx`): one row per installed app
whose api has a `principal: user` entry with `setup` or `manual`, for the person signed in (a YouEye ID person; the
server's own account and the first-setup session have no keys). A row says how the key came ("Made by YouEye on 2 December", "Added by you on …",
"YouEye makes your key the first time something needs it", or that it needs one from the person, first in the list),
who used it (`personKeyFor`'s `by`, the 16 most recent) and when it was last used. Actions: **Make key** / **Make a new
one** (confirmed; runs the file; without `remove:` it keeps the key the app has for the person now), **Add key** / **Replace**
(paste, with the entry's `hint`; tried on `check` first) and **Remove** (confirmed; a key YouEye made is removed from
the app too when the file has `remove:`, and the next need makes a new one; a pasted key, or one from an app without
`remove:`, is only forgotten and the confirmation says it keeps working in the app; for the latter, also that YouEye
fetches it again when something needs it). When **Make key** fails (`add_key`,
e.g. the person never opened the app), the row says to sign in to the app once and try again, shows the reason, and
opens **Add key** with the hint. On a phone a row shows its name, a short state and any action that needs the person; the rest opens
under it. The routes are `GET /settings/api/vault/keys` (the rows, never a key) and `POST` (make), `PUT {key}` (add)
and `DELETE` (remove) on `/settings/api/vault/keys/<app>`, each with the CSRF token and only for the person's own
key; a refusal answers its code (`refused` 422, `add_key` 409, `busy` 409, `not_installed` 404). Making, adding,
replacing or removing a key there also sets up again that person's connections to the app that use it or waited for it
(below).

## Connections that carry a person's key

A connection can work as one person: ImmichFrame shows Anna's albums, so its connect file needs Anna's own Immich key,
not Immich's. YouEye hands its file the **connection's person's** own key for the peer (App keys above) as
`${peer.api_key}` (YouEye 0.11.0+, `lib/market/wire-runner.ts`):

```yaml
connects:
  - app: immich
    name: Immich
    key: person                  # the only value; needs a setup file that uses ${peer.api_key}
    setup: setup/connect-immich.yaml
    port: 2283
```

- **`key: person`** (optional, on an `app:` or `type:` entry, not on a link) says the file always gets the person's
  key, never the peer's own (`api_key:`). The peer's `api.auth` needs a `principal: user` entry with `setup` or
  `manual`. The strict parser refuses any other value, an entry without `setup`, and a file whose `steps:` never use
  `${peer.api_key}` (the key is had for `steps:`; `remove:` uses it only when it is had already); an installed app's
  frozen copy keeps loading another lowercase word there (a later YouEye's; only `person` means anything). It needs `requires: { youeye: ">=0.11.0" }`. It is not `scope: user`: `scope` says who may use
  the connection, `key` whose key its file sends.
- **A peer with no key of its own** (no `api_key:`) whose `api.auth` takes a person's key: a file that uses
  `${peer.api_key}` gets the connection's person's key the same way, without `key: person`. Without one the
  variable is unset as before, and a failure says first that the person's key was missing.
- **Whose key**: each connection records its person (`Bridge.person` in `bridges.json`): the YouEye ID person who
  approved it in Settings, ticked it in the install dialog, installed the bundle that made it, or pressed Connect in
  the Market. The server's own account, the CLI and the first setup have no person; such a connection becomes the
  person's who adds their key for it, and so does one whose person has no keys any more (removed or turned off).
  Approved again by someone else, it stays its person's; a provider switch keeps it (one whose person has no keys
  becomes the switching person's); disconnecting and connecting again changes it. A restore keeps it while the box still has the connection; an
  app backup does not carry it (a backup file could otherwise hand a connection someone else's key), so a connection
  put back from the backup alone has no person and asks for a key.
- **When the file runs** (activation, Try again, a rewire after an update or a restore): the person's key comes from
  their vault, made on first need with the peer's `setup/api-user.yaml` (named after the consumer, e.g. "ImmichFrame",
  in Keys and access). A removal (`remove:` steps) never makes a key: it uses the one kept, and without one a step that
  needs it fails as an unset variable does (with `allow_failure`, the removal goes on). A key that could not be read
  (YouEye ID or the vault not answering) counts as none for a removal and for a peer with no key of its own; a
  `key: person` file stops with that error.
- **A refused key**: a `target: peer` step that sends `${peer.api_key}` and answers 401 or 403 may mean the peer
  refused the key. YouEye first tries the key on the peer's `check` path: when it still works there, the answer was
  about something else (a right the person lacks in the app) and the run fails as any other. Otherwise YouEye makes
  the person a new one once (only a key it made; a pasted one is not) and runs the file again, or runs it again with
  the key another run or the person put there meanwhile; refused again, or no new one to be had, the run fails and
  says so, and the key is marked refused in Keys and access.
- **No working key**: with `key: person` and no key (no person, a person with no keys any more, a manual app, a first
  make that failed) the file does not run. The connection is made and shows "Connected, but setup failed" with the reason, and its last run records
  the app whose key it needs (`lastWiring.needsKey`). `GET /api/bridges` adds `keyNeeded: { app, name, hint, mine }`
  to such a connection (`lib/bridges/connection-keys.ts`; `mine` when the person reading is its person, or it has
  none; `anyone` when it has none or its person has no keys any more, so whoever signs in with YouEye and adds their
  key makes it theirs).

**Adding the key** (`components/connections/connection-key-form.tsx`): "Connect ImmichFrame to Immich", why, a field
for "Your Immich key" with the app's `hint` under "Where to find it", **Skip for now** and **Connect**. The Market's
app page shows it once the app is installed, for each of its connections that waits for the signed-in person's key
(after the install's connections, a Connect or a Try again); Settings → Apps → Connections has **Add your key** on
the row (a connection that is someone else's says it needs that person's key). Connect sends
`PUT /api/bridges/<id>/key { key }` (admin, CSRF): the key is tried on the app's `check` and kept in the person's
vault as Keys and access keeps it (a refused key answers `refused` 422 and is not kept), the connection becomes the
person's when it had none, and its file runs again; the answer carries how that run went (`wiring`) and `unchecked`
when the app did not answer the check. Only the connection's person may add it (`not_yours` 403), unless that person
has no keys any more (removed or turned off): then whoever adds their key takes it over; without a YouEye
ID person it is `no_person` 403; a connection whose last run did not fail is `not_needed` 409 (one that works is not
anyone's to claim). The person's other connections to the same app that use the key or waited for it run
again after it. A person who skips adds it later there or in Keys and access.

**When the person's key changes** (`rewireAfterKey`): after a key is made, made new, added, replaced or removed in Keys
and access, or added for a connection, each of that person's active connections to the app whose file sends their key
(`${peer.api_key}`, as above) or that waited for it runs its file again in the background, one after the other, as Try
again does: the consumer still holds the old key, which "Make a new one" or Remove took out of the app. Without a key
any more the run says so and asks for one. A connection with a stopped app is only marked (`deferWhileStopped`): its
file runs once when that app starts, with the key as it is then, and no app is held busy meanwhile. When a person's
removal is final, their connections that carried their key run again the same way and say that someone else's key is
needed (or to connect them again).

**Switching the provider** ("Use …", `POST /api/bridges/switch`): the new connection gets the old one's person (or the
switching person's, when it had none). When its file needs that person's key for the new provider and has none, the
switch fails like any failed setup: the old provider stays, and the answer says why (`needsKey`); the person adds
their key in Keys and access and switches again.

## Tools for AI agents

An app can let the person's AI agents work in it as that person (YouEye 0.11.0+; [youeye-api.md](youeye-api.md)):
search their documents, read their photos' details, add a note. The person ticks which apps an agent may use, and
for each whether it may only search and read or also make changes, on the consent page or later in Settings → Keys
and access. Every call carries the person's own key for the app (their vault entry, [App keys](#app-keys)) or a
token YouEye ID signs for the app's sign-in, never a key of the agent's or the app's admin's, so the app shows the
agent exactly what it shows the person.

Two ways, either or both:

- **`api.tools`**: calls to the app's HTTP API that YouEye makes for the agent. Each is a tool `<app id>__<name>`.
- **`api.mcp`**: the app's own MCP server (Streamable HTTP). Its tools are offered as `<app id>__<tool>`; a tool
  whose `annotations.readOnlyHint` is `true` counts as read, every other one as a change.

Both need an `api.auth` entry for the person: `principal: user` with `provision: setup` or `manual` (the person's key;
agents use it first), or `provision: identity` (a YouEye ID access token of 5 minutes issued to the app's own sign-in client, its
`client_id` claim, as `Authorization: Bearer`; the app checks it at YouEye ID's userinfo as it checks the tokens of
its own sign-in). Every app's tokens have the same audience (`youeye-userinfo`), so the app also checks that the
token's `client_id` is its own: Canvas's `createAgentToolsHandler` does both. An app with tools and no such entry is
refused by the strict parser.

```yaml
requires: { youeye: ">=0.11.0" }
api:
  auth:
    - id: own
      principal: user
      scheme: token
      provision: setup
  tools:
    - name: search_documents                  # [a-z][a-z0-9_]*, at most 40; <app id>__<name> at most 64
      description: Full-text search of the person's documents; returns ids, titles and dates.
      access: read                            # read | change: change tools only with the person's "Also make changes"
      method: GET                             # GET POST PUT PATCH DELETE
      path: /api/documents/                   # from the app's root (api.base is not added), {name} for path inputs
      query: { page_size: "25" }              # fixed values sent with every call (they win over an input of that name)
      input:                                  # what the agent fills in
        query: { type: string, in: query, required: true, description: Words to search for }
    - name: get_document
      description: One document's details and its text, by its id from search_documents.
      access: read
      method: GET
      path: /api/documents/{id}/
      input:
        id: { type: integer, in: path, description: The document's id }   # a path input is always required (required: false is refused)
  mcp:                                        # optional: the app's own MCP server
    path: /mcp
    container: main                           # main (default) or a sidecar's name
    port: 8000                                # default: that container's port
```

- **Inputs**: `type` `string`, `integer`, `number` or `boolean`; `in` `path`, `query` or `body` (a JSON object
  with the `body:` fixed fields, for POST, PUT, PATCH and DELETE). The agent's arguments are checked against them
  exactly (no other names, the right types); a wrong one gets a message saying what to fix and nothing is sent.
  `{name}` places in `path` take path inputs only, never `.` or `..`. At most 32 tools, 48 KiB together as JSON;
  names and inputs must be unique. A PUT, PATCH or DELETE tool changes things: it is `access: change` (the strict parser refuses it as `read`).
- **Answers**: a 2xx body goes to the agent as compact JSON or text, cut at 100 KiB (it is told when); an answer of
  more than 4 MiB is cut there. A 401 or 403 says the app refused the person's key and to make a new one in Settings
  → Keys and access; a redirect is not followed (the key is never sent on); other answers give their status and the
  start of the body. A call may take 30 s.
- **No key yet**: the tool says so and tells the agent to have the person open Settings → Keys and access and press
  Make key (or Add key); youeye-api only reads the vault and makes no keys. An app with only an MCP server offers one
  `<app>__needs_key` tool that says it while the person has no key.
- **An app's MCP server** gets the person's key as its `api.auth` scheme names (the same header as the app's API).
  YouEye lists its tools at most once a minute per person (a failure, every 30 s), at most 64 of them over 5 pages,
  and forwards each call with the agent's arguments as they are. A server that fails offers no tools meanwhile.
- **Where**: YouEye calls the app at its own address on its own network (the main container's port; the MCP
  server's container and port), from youeye-api, whose network rules reach the apps' networks (not the host's own
addresses there); an app just installed is reached within a minute. Only apps installed
  and settled are offered; an app being updated keeps what it offered.
- **Who**: an app is offered only to a person who may open it (its admission, checked at every call). Everything the
  agent calls is in its activity in Settings ("Lately"), with the app.

## Files in Drive

An app can show each person their own files in it in Drive (YouEye 0.11.0+; [drive.md](drive.md)): their Nextcloud
files, their Immich photos and albums, their Paperless-ngx documents, each app as a folder under **Apps** in Drive's
pages, over WebDAV and over SMB. Drive reads them with the person's own key for the app (their vault entry,
[App keys](#app-keys)), so each person sees there exactly what the app shows them, and nobody else's. An app declares
it once, in `drive:`; Drive has no code for any app.

```yaml
api:
  auth:
    - { id: own, principal: user, scheme: basic, provision: setup, check: /ocs/v2.php/cloud/user?format=json }
drive:
  auth: own                 # the api.auth entry whose key Drive sends: a person's own key (setup or manual)
  view: files               # how Drive's pages show it: files, photos or documents
  webdav:
    path: /remote.php/dav/files/${vault.user}
    user: ${vault.user}     # basic only: the user name sent with the key (default the person's user name)
    write: true             # people may change, add, move and delete files there
    open: /apps/files/files?dir={dir}   # "Open in Nextcloud" for a folder
```

`drive:` has one of:

- **`webdav`**: the app serves the person's files over WebDAV (Nextcloud). Drive lists, reads and (with
  `write: true`) changes them there; without `write` the folder is read only.
- **`tree`**: the app has a JSON API only (Immich, Paperless-ngx). Up to 8 top folders, each made from the app's lists:

```yaml
drive:
  auth: own
  name: Photos              # the folder's name in Drive (default the app's name): no / or \, no leading dot
  view: photos
  tree:
    - folder: All photos
      files:
        path: /api/search/metadata
        method: POST                         # GET by default; POST sends body: as JSON
        body: { size: 250, order: desc, withExif: true }
        page: { param: page, start: 1, in: body }   # or next: <field with the next page's address>
        items: assets.items                  # where the list is in the answer ($ for the answer itself)
        id: id
        name: originalFileName               # the file's name in Drive
        changed: fileModifiedAt
        taken: localDateTime                 # the date shown: when it was taken
        size: exifInfo.fileSizeInByte
        type: originalMimeType
        download: /api/assets/{id}/original
        thumbnail: /api/assets/{id}/thumbnail
        thumbnail_query: { size: thumbnail }
        open: /photos/{id}                   # "Open in Immich"
        delete: { method: DELETE, path: /api/assets, body: { ids: ['{id}'] } }   # Immich keeps it in its trash
      upload:                                # files people put in the folder are sent to the app
        path: /api/assets
        field: assetData
        form: { deviceAssetId: 'drive-${file.name}-${file.size}', deviceId: youeye-drive,
                fileCreatedAt: '${file.changed}', fileModifiedAt: '${file.changed}' }
        types: [image/*, video/*]
    - folder: Albums
      each: { path: /api/albums, items: $, id: id, name: albumName, changed: updatedAt, open: /albums/{id} }
      files:
        path: /api/albums/{id}               # {id} here is the album's
        items: assets
        id: id
        name: originalFileName
        download: /api/assets/{id}/original
        # … as above
```

- `files` is a list of files; `each` makes one folder per item of another list (an album, a tag) with `files` in it,
  where `{id}` in `files`' `path`, `query` and `body` is that item's id.
- Fields (`items`, `id`, `name`, …) are `$` or a dotted path into the answer (`exifInfo.fileSizeInByte`,
  `results.0.id`). `{id}` stands for the item's id in `download`, `stat`, `thumbnail`, `open` and `delete` (and an
  `each` list's `open`), and is sent encoded.
- `documents` views show `title`, `taken` (the document's date) and `tags`; `tags` lists names, or ids that
  `tag_names` (a list like `each`) turns into names; when the app refuses `tag_names` the documents show without
  tags (ids it does not name are left out). `stat: { path, size }` is a GET per file for a list without
  sizes.
- `upload` is sent as a form, the file in `field`; `form` values may use `${file.name}`, `${file.size}`,
  `${file.changed}` (RFC 3339) and `${file.type}`. Not on an `each` folder. A file whose type is not in `types` is
  refused before it is sent.
- `delete` deletes one item, into the app's own trash where it has one. Without it the folder's files can't be
  deleted from Drive. Moving and renaming inside a `tree` folder are not offered.

Variables in `drive:` are Drive's, not the app's: `${person.sub}`, `${person.username}` and `${vault.<name>}`, the
values the app's `setup/api-user.yaml` kept beside the person's key (`keep: { into: vault }`), never `${vault.key}`
(the key goes only in the `api.auth` header). A key the person pasted keeps no other values: `${vault.user}` is then
the person's YouEye user name (what YouEye sends with a pasted key), and any other missing value leaves the app's
folder saying that the key needs to be made again in Keys and access. Paths stay on the app (no scheme, host, `..`
or `//`); a list's `next` address is followed only on the app.

Drive shows each folder with what it can do: a person who has no key for the app yet sees "Open <app> once" (an app
that makes keys makes it then) or "Add your key", and a folder whose app is stopped or unreachable says so. Paperless-ngx,
the third kind:

```yaml
api:
  auth:
    - { id: own, principal: user, scheme: token, provision: setup, check: /api/profile/ }
drive:
  auth: own
  view: documents
  tree:
    - folder: All documents
      files:
        path: /api/documents/
        query: { page_size: '100', ordering: -created }
        next: next
        items: results
        id: id
        name: original_file_name
        title: title
        changed: modified
        taken: created
        tags: tags
        tag_names: { path: /api/tags/, query: { page_size: '100' }, items: results, id: id, name: name, next: next }
        download: /api/documents/{id}/download/
        download_query: { original: 'true' }
        thumbnail: /api/documents/{id}/thumb/
        open: /documents/{id}/details
        delete: { path: '/api/documents/{id}/' }
      upload: { path: /api/documents/post_document/, field: document, form: { title: '${file.name}' } }
    - folder: By tag
      each: { path: /api/tags/, query: { page_size: '100' }, next: next, items: results, id: id, name: name }
      files:
        path: /api/documents/
        query: { page_size: '100', tags__id__all: '{id}' }
        # … as above
```

The strict parser (a market, an app added by URL) refuses a `drive:` Drive could not read: both or neither of
`webdav` and `tree`, an `auth` that is not a person's own key, a `{id}` where no item stands, a variable Drive does not
fill in, a `body` without `method: POST`. An installed app's frozen copy always loads; one whose `drive:` this YouEye
can't read only has no folder in Drive. `drive:` needs `requires: { youeye: ">=0.11.0" }`.

## Open with

An app with a web port can tell Drive which files it opens. Set `requires: { youeye: ">=0.11.0" }` when using
`opens`. The app receives access to the file the person chose. It gets no folder listing. Installing the app
turns it on in Settings → Drive. People who can use both the app and the file can choose it or set it as their
default for that file type.

### WOPI

For an office editor, give the discovery path on the main container's web port. Enable WOPI in the editor too.

```yaml
opens:
  wopi:
    discovery: /hosting/discovery
```

Drive reads the supported extensions and view and edit actions from discovery. The editor receives the WOPI
source on its own network gateway and the access token in a form submission. Office suites open documents only from
hosts their own settings name, so name that address there with `${opens.wopi_host}` (the port is 3004):

```yaml
env:
  IP_FILTER_RULES: allow ${opens.wopi_host}            # ONLYOFFICE Docs
  aliasgroup1: http://${opens.wopi_host}:3004          # Collabora Office for Web
```

A connected app is another WOPI host: the suite calls it at its own address on the suite's network, which no variable
gives. A suite that opens both allows a pattern that covers both instead (Collabora:
`aliasgroup1: 'http://10\.[0-9]+\.[0-9]+\.[0-9]+'`).

Allow the editor to frame its page inside Drive. An editor behind the YouEye sign-in loses that form on a person's
first visit, so an office app uses `public_access: true` (without a token it opens nothing).

### File links

List up to eight handlers under `opens.files`. Each has 1–32 lowercase file endings (each up to 32
characters, without the dot) and a path with an optional query on the app's own web address. The optional `name` labels the handler.
`by` defaults to `link` and `write` defaults to `false`. The separate top-level `files` list still creates files
inside the app.

```yaml
opens:
  files:
    - types: [txt, md]
      name: Text editor
      url: '/edit?source=${open.read}&target=${open.save}&title=${open.name}&extension=${open.type}'
      write: true
```

Drive URL-encodes each value when the person opens a file. `${open.name}` is the file name and `${open.type}`
is its ending. Use `${open.read}` in the browser for GET or HEAD, including range reads. Use `${open.save}`
only with `write: true` and write access to the file. Send a PUT with the file and the latest ETag in
`If-Match`. A 412 means the file changed elsewhere. Send no cookies. Only the app's own origin can read
the reply across origins. Keep these links out of logs. They expire when Drive ends the session, after
five minutes without a heartbeat, or after twelve hours at most.

### Messages

Use `by: message` for an embedded editor that exchanges plain JSON with its parent page. The URL may
contain only the file name and type variables. For example, this is draw.io's embed protocol.

```yaml
opens:
  files:
    - types: [drawio, dio]
      by: message
      write: true
      url: '/?embed=1&proto=json&spin=1&saveAndExit=0&noExitBtn=1'
      message:
        ready: {event: init}
        load: {action: load, xml: '${open.text}', title: '${open.name}', autosave: 1, readOnly: '${open.readonly}'}
        save:
          - {match: {event: save}, field: xml}
          - {match: {event: autosave}, field: xml}
        saved: {action: status, modified: false}
        close: {event: exit}
        encoding: json-text
```

Each message or match is a nonempty JSON object up to 4096 bytes. A match requires an equal value for
every key it contains. Drive listens only to the editor frame on the app's own origin. On `ready` it sends
`load`, replacing whole values with UTF-8 text (`${open.text}`), a data URL (`${open.dataurl}`), the name,
the type or a boolean (`${open.readonly}`). `json-text` sends JSON strings by default. Choose `object` to
send objects. Each of up to four `save` entries names a top-level field with the new text or data URL.
Drive ignores saves for a read-only file. The optional `saved` reply acknowledges a write and an optional
`close` match returns to Drive.

An editor that hands its file over a while after a change can say so with two more matches, from YouEye 0.13.0
(`requires: { youeye: ">=0.13.0" }`):

```yaml
        changed: {event: dirty}   # it has changes it has not handed over yet
        clean: {event: pristine}  # it has none any more (undone, or saved elsewhere)
```

After `changed` Drive counts the file as not saved until the next `save` is written or `clean` comes. When the
person goes back it waits up to 10 seconds for that `save`, writes it and closes; without one it asks whether to
leave. So hand over the file within 10 seconds of `changed`. Closing the tab asks too. Drive ignores both for a
read-only file. An editor that saves on every change, like the example above, needs neither.

## Connections by type, links and pages

From YouEye 0.6.24 (`requires: { youeye: ">=0.6.24" }`) a `type:` entry of `connects:` may have its own connect file,
may take every provider of its type, and may be a link, a connection that needs no network path. With them one app
can show another app's page (`type: page`).

**Which file runs for a pair.** When the consumer connects to a provider, the file that runs is the one of the
`app:` entry naming that provider when it has a file; else the one of the first `type:` entry (in manifest order)
that the provider `provides:` and that has a file, as `for: connect-type:<type>`. Network entries and links are
chosen apart: a link's file never runs for a network connection, nor the other way round. Each entry runs the file
it names, never another entry's: a link entry and a network entry for one app (or two entries of one type) may each
have a file with the same `for:`, and an entry that names none runs none. An app with only `app:` entries behaves as
before.

**`many: true`** (only on a `type:` entry, not with `link`): the consumer connects to every installed provider of
the type, one connection each, each approved on its own (a suggestion per provider), and its file runs once per
provider with that provider's `${peer.*}`. Disconnecting one runs `remove:` for that one only. Settings lists one row
per provider and offers no "Use …" switch. Without `many` a type entry takes one provider, as before: a second is
not suggested, and Settings offers "Use …" to switch.

**When a connection is made.** Never by itself (links aside): an administrator approves it. When the app is installed,
the install dialog's "Connect to" offers each connection that can be made right away, both ways (this app's
`connects:` whose target is installed, and installed apps whose `connects:` reach this app), switched on unless the
entry says `off_at_install: true` or the administrator turned that connection down before, and makes the ticked ones
at the end of the install ([market.md](market.md#connections-and-bundles)); a type entry without `many` is offered one
provider there too. Those left off, and those whose target is installed later, are suggestions to approve in Settings
→ Apps → Connections, on the app's page in the Market (Connect) or with `youeye app connect`. A bundle approves the
connections it declares.

**`off_at_install: true`** (from YouEye 0.14.0, `requires: { youeye: ">=0.14.0" }`; not with `link`): the install
dialog offers the connection switched off, with one sentence in the administrator's language: "Everyone who uses
Home Assistant will see what comes from Sonarr, so it starts switched off." It works whichever of the two apps is
installed last. Use it only when everyone who uses the app sees what the connection brings in (a household's mail,
calendars or downloads in a shared dashboard), so that the administrator decides it on purpose. Never use it for a
connection the app needs to work well (an MQTT broker for Zigbee2MQTT). It changes only how the switch starts: a
bundle, Connect in the Market or in Settings and `youeye app connect` make the connection as any other.

**`link: true`**: the consumer's file configures the consumer alone (a menu entry that opens the other app's page,
a list of its addresses). No network path joins the apps: no connection NIC, no firewall rule, no gateway grant,
so nothing is asked of the owner and no suggestion is made.
- A link has no `scope`, `port`, `proxy`, `many`, `key` or `off_at_install`. Its file runs inside the consumer only: it may use `${peer.id}`,
  `${peer.name}`, `${peer.public_url}` and, for `type: page`, `${peer.page.*}`, never `${peer.host}`, `${peer.url}`,
  `${peer.api_key}` or `${self.*}`, and no step has `target: peer` (refused when the app is read).
- It is made on its own for every installed consumer with a link entry × every installed app it reaches, after an
  install, an update or a restore of either app and when the Control Panel starts. A stopped consumer runs its
  file when it next starts.
- An update of either app runs the file again (for a link that is on). A consumer release that no longer declares
  the entry drops its links, running nothing.
- Uninstalling the provider runs the consumer's `remove:` steps, with the values the file last ran with (a stopped
  consumer runs them at its start). Uninstalling the consumer drops its links and runs nothing: its files go with it.
- The owner can turn a link off in Settings → Apps → the app → Connections (it shows on both apps): its `remove:`
  steps run, and it stays off across updates and restarts until turned on, which runs the file again. A failed run
  shows its reason there, with Try again; it is not retried by itself until the consumer's next start or restart, or
  an update of either app.
- Links are kept apart from network connections ([market.md](market.md#links)).

**Page providers** (`provides: - type: page`): the app's web page can be shown inside another app on the box. It
needs a web page (`port`, and not `listing.web_page: false`). `page:` (only on `type: page`) says how the other app
shows it: `title` (default the app's name), `icon` (`mdi:<name>`, default `mdi:application`) and `audience`
(`admins`, the default, or `everyone`), as `${peer.page.title}`, `${peer.page.icon}` and `${peer.page.audience}`.
YouEye lets the box's own pages frame it: its route drops `X-Frame-Options` and, when the app sends no
`Content-Security-Policy`, allows `frame-ancestors` for the box's names
([control-panel.md](control-panel.md#pages-shown-inside-another-app)).

A consumer of pages is a link by type with a file, for example one that writes a menu entry per provider and
deletes it when the provider goes:

```yaml
schema: youeye.setup.v1
for: connect-type:page
steps:
  - file:
      path: /config/pages/${peer.id}.json
      json: { title: "${peer.page.title}", icon: "${peer.page.icon}", audience: "${peer.page.audience}", url: "${peer.public_url}" }
remove:
  - exec: { run: [rm, -f, "/config/pages/${peer.id}.json"] }
```

**`${peer.public_url}`** is the provider's address in the person's browser (`https://<subdomain>.<domain>`); it is
absent for an app with no web page (a step that uses it fails; `if: { not_empty: "${peer.public_url}" }` tells).
After the box's domain changes, every connect file that uses it (a link's or a network connection's) runs again
with the new address, once every app's address has changed; a stopped consumer's runs at its start. Files that do
not use it are not run again.

## Apps that serve AI models (`provides: - type: ai-models`)

An app that serves AI models through an OpenAI-compatible API (Ollama, LiteLLM, LocalAI, vLLM) says so with one
`provides:` entry. Once it is installed, its models are a provider in YouEye AI for everyone the app lets in
([market.md](market.md#apps-that-serve-ai-models)); nobody types its address or key.

```yaml
# Ollama: no key; models are pulled in the app and show up in YouEye AI within minutes.
requires: { youeye: ">=0.10.0" }
port: 11434
provides:
  - { type: ai-models, port: 11434 }      # http://<app>:11434/v1
```

```yaml
# LiteLLM: a proxy with its own key; YouEye AI uses the app's api_key.
requires: { youeye: ">=0.10.0" }
port: 4000
env:
  LITELLM_MASTER_KEY: ${secret.master_key}
secrets:
  master_key: { length: 40 }
api_key: { secret: master_key }
provides:
  - { type: ai-models, port: 4000, description: Models through LiteLLM }
```

- **`port`** (required) is where the API answers in the app's main container; YouEye AI calls
  `http://<the app's address>:<port>/v1` (the OpenAI chat completions API and `/v1/models` for the list). It may be
  the app's web page port or another one.
- **The key** is the app's `api_key:` secret when it declares one, sent as `Authorization: Bearer <secret>`; without
  `api_key:` no key is sent. It is the secret's value exactly as stored (`api_key` names a secret, never a template),
  so the app must take that value as its key.
- **Once per app.** A second `ai-models` entry is refused when the app is read: an app's models are one provider.
- **`requires: { youeye: ">=0.10.0" }`**: the market generator refuses an app that uses `ai-models` without it, and
  an older box shows "Needs YouEye 0.10.0 or newer" (see "Fields newer than the format").
- The app needs no `ai:` block for this (that is for an app that *uses* YouEye AI), and no `connects:` entry: it is
  not a connection between apps.

## Values the owner types (`inputs:`)

Some apps need something only the owner has: an API key for a music service, the client ID and secret of an
app the owner registered with a provider. `inputs:` asks for them at install, and `${input.<name>}` puts them where
the app reads them (YouEye 0.6.21+; `requires: { youeye: ">=0.6.21" }`).

```yaml
requires: { youeye: ">=0.6.21" }
inputs:
  client_id:
    label: Client ID
    help: Create an app in the service's developer dashboard and give it ${app.url}/callback as its redirect address.
    link: https://developer.example.com/dashboard
    required: true
  client_secret:
    label: Client secret
    secret: true
    required: true
  region:
    label: Region
    help: Where your account lives, for example eu or us.
    default: eu
env:
  SERVICE_CLIENT_ID: ${input.client_id}
  SERVICE_CLIENT_SECRET: ${input.client_secret}
files:
  - { path: /config/service.yaml, template: "region: \"${input.region}\"\n" }
```

- **Names**: 1–40 characters of `[a-z0-9_]`, starting with a letter, not `constructor`; at most 16 inputs.
- **Fields**: `label` (required, one line, at most 80 characters, no `${…}`); `help` (at most 1000 characters; it may
  use only `${app.url}`, `${app.fqdn}`, `${app.subdomain}`, `${app.name}`, `${platform.domain}` and
  `${platform.site_name}`, filled in with the address the owner is choosing); `link` (an `https` page where the owner
  gets the value, opened in a new tab); `secret` (a password field, and the value is never shown again);
  `required` (the install refuses until it has a value); `default` (the value of an optional input the owner left
  empty; never on a secret or required input, no `${…}`). An optional input without a value or default is empty.
- **Where it works**: env (also `sso.env`, `ai.env`, `smtp.env`, `notify.env` and a sidecar's `env`), `command` (a sidecar's
  too), `files[].template` and every `install`, `sso` or `url-change` setup file: what a change in Settings renders
  again. Anywhere else (a file's `path`, `sso.callback`, …) the manifest is refused. A `connect:<app>` file never
  sees it: the owner's values stay with the app they were given to. A file template puts the value in as it is:
  quote it as the file's format needs (`region: "${input.region}"` in YAML, a JSON string, …).
- **The values**: one line, without control characters, at most 4096 bytes, trimmed; no backslash and no leading
  quote, since a native app reads its environment from a `KEY=VALUE` file where those change the value. They are kept in the app's
  private folder (`/var/lib/youeye/app-<id>/inputs/<name>`, folder 0700, files 0600) beside its generated secrets,
  so updates, backups, restores and kept data carry them. They are never written to `install.json`, events or logs,
  and setup output redacts them.
- **Install**: the dialog shows one field per input (in every market, and for apps added by URL); the CLI takes
  `youeye app install <id> --set name=value` (`name=-` types it without echo). A required input without a value
  refuses the install before anything is created (400 `input-required`, with the inputs to ask for). A restore or
  a reinstall that keeps the old data uses the values kept with it; a value typed for it replaces the kept one. The
  files that use an input are written again from the kept values at every install over kept data (the rest of the
  kept configuration stays as it was), so they agree with them also after an earlier reinstall that failed put the
  old values back. Keep what the app writes there itself out of such a file (its own settings, a key it makes): it
  would be lost at the next reinstall or restore. A bundle
  with a member that has a required input installs nothing and names the member: install that app on its own first.
- **Later**: Settings → Apps → the app → Keys and values (`youeye app inputs <id> [--set name=value]`,
  `GET`/`PUT /api/apps/<id>/inputs`) shows them (a secret one only as set or not) and changes them. A change renders
  again what uses a changed input (env, `command`, files), restarts the app unless it is stopped, and puts the old
  values back when that fails. Setup files are not run again, so an input only a setup file uses is stored and the
  app is not restarted. The change holds the app's lifecycle and network lock, as a credential change does. Only administrators; the PUT needs the CSRF token.
  It answers 400 `input-invalid` (an unknown name, a bad value, a required input cleared), 409 `app-busy` (another
  operation holds the app), 409 `recovery_required` (an unfinished update holds it), 409 `input-render-failed` (a
  template also needs a credential the box cannot read back), and 500 `input-apply-failed` after putting the old
  values back.
- **Updates** keep the values. A new version that adds a required input waits for it: nothing is changed, the
  update answers `input-required` with the inputs, Settings asks for them and updates again
  (`youeye app update <id> --set name=value`). A value given with an update is only for an input without one; a
  rollback removes exactly the values that update saved.

## A sign-in the owner chooses (`credentials[].choose`)

Some apps have one account the owner uses every day, and YouEye makes it at install: the app's dashboard login,
not an admin account only setup uses. `choose:` lets the owner pick its user name and/or password in the install
dialog (`youeye app install --sign-in`) instead of copying a generated one, and `change: restart` lets them change
it later in Settings (YouEye 0.11.0+; `requires: { youeye: ">=0.11.0" }`).

```yaml
requires: { youeye: ">=0.11.0" }
secrets:
  admin_password: { length: 24 }   # generated when the owner leaves the password empty
credentials:
  - label: Dashboard
    username: admin                # the default, used when the owner leaves the field as it is
    password: admin_password       # the secret holding the password
    id: signin                     # names the entry: ${credential.signin.username}, --sign-in signin.…
    choose:
      username: name               # name | email: the owner may choose the user name
      password: true               # the owner may choose the password (empty: the generated one)
      change: restart              # restart | none (default): changed later in Settings, or only in the app
env:
  DASHBOARD_USER: ${credential.signin.username}
  DASHBOARD_PASSWORD: ${secret.admin_password}
```

- **`id`**: 1–40 characters of `[a-z0-9_]` starting with a letter, not `constructor`, one per entry of the app; an
  entry with `choose:` must have one. `${credential.<id>.username}` is the user name the entry has now (the chosen
  one, else `username`); the password stays `${secret.<password>}`, so env, files, setup files and connected apps
  use the chosen password where they used the generated one. It works where `${input.…}` works (env, `command`,
  `files[].template`, `install`, `sso` and `url-change` setup files) and never in a `connect:` file.
- **`choose`**: `username` (`name` or `email`) and/or `password: true`; one of them at least. `password_chars:
  url-safe` (letters, digits, `-`, `_`, `.`, `~` only, for a password that goes into a URL) and `min_length` (8–128,
  default 8) need `password: true`. `change`: `restart` when the app reads the account from env, `command` or a file
  YouEye writes, so a new value takes effect on a restart; `none` (the default) when the app keeps the account in
  its own data after setup: then it is chosen at install only and changed in the app itself.
- **Refused**: `choose.username` when the default `username` itself breaks its rule; a chosen user name that nothing
  uses (`${credential.<id>.username}` in no env value, `command`, file or setup file); `change: restart` when a
  choosable field is in no env value, `command` or `files[].template` of the containers (a restart would not apply
  it; a job's env runs once and does not count); `choose.username` on an entry whose password is the app's
  `api_key.secret` (only that password may be chosen); `choose.password` on `db_password` (YouEye sets it in the
  database itself); and `choose.password` on a secret another entry uses without the same `choose.password` and
  `change`.
- **The values**: a user name of 1–64 letters, digits, dots, dashes or underscores starting with a letter or digit
  (with `name`), or an email address of at most 64 characters of letters, digits and `. _ % + -` with one `@` and
  a domain (with `email`); trimmed. A password of `min_length`–128 printable ASCII characters without spaces, quotes
  (`'` `"` `` ` ``), `$` or a backslash, since manifests put it inside shell and YAML quotes; with `password_chars:
  url-safe` only the URL-safe set. A generated password has only URL-safe characters, so before adding `choose`
  to an app, check where its secret goes: inside a URL (`redis://:${secret.x}@…`), an unquoted YAML or INI value
  (`#`, `&`, `{`, `%`) or a `sed` replacement it needs `password_chars: url-safe`, or quotes around it. Two entries
  on one secret take one value.
- **Where they are kept**: a chosen password is written to the entry's secret file, where a generated one would be;
  a chosen user name to `/var/lib/youeye/app-<id>/sign-in/<entry id>` (folder 0700, files 0600), beside the secrets
  and inputs, so updates, backups, restores and kept data carry them. Neither is written to `install.json`, events,
  logs or an answer; Settings → Apps → the app → the sign-in shows them to administrators, as the generated ones.
- **Install**: the dialog has a Sign-in section with the user name filled in with the default and the password
  empty ("Leave empty for a strong generated password"), the rules under each field; `youeye app install <id>
  --sign-in signin.username=<name> --sign-in signin.password=-` reads the password from standard input (hidden on a
  terminal; a password after `=` on the command line is refused). The install routes take `signIn: { <id>: {
  username?, password? } }`; a value this entry cannot take answers 400 `sign-in-invalid` (naming the entry and the
  field, never the value) before anything is created. Over kept data (a restore, a reinstall that keeps it) only an
  entry with `change: restart` takes a new value; the others keep what the app's data has. A kept `files[].template`
  that uses a `change: restart` sign-in is written again at every install over kept data, from the secret file and
  the sign-in store (as one that uses an input), so the app's files agree with them and the env, also after an
  earlier reinstall that failed put the old values back (so, as there, the app should not write into that file
  itself). A bundle installs its members with the defaults.
- **Later** (`change: restart`): Settings → Apps → the app → the sign-in → Change, `youeye app sign-in <id> <entry id>
  [--username <name>] [--password -]`, or `PUT /api/apps/<id>/sign-in` with `{ id, username?, password? }`
  (administrators, CSRF token). The new values are written, what uses them is rendered again and the app restarts
  unless it is stopped; when that fails the old values are written back. When the password is the app's API key,
  or one of the app's own connect files (`for: connect:…`, `connect-type:…`) of a network connection uses its
  secret, its connections are set up again with the new password (the Change form says so before Save); a file only
  a link (`wants[].link`) uses is not run again. The PUT answers 400 `sign-in-invalid`, 409 `sign-in-fixed` (a
  `change: none` entry), 409 `sign-in-not-set-up` (an account the box never made), 409 `app-busy`, 409
  `recovery_required`, 409 `sign-in-render-failed` and 500 `sign-in-apply-failed` after putting the old values back.

## The home network and USB devices

Some apps work only next to the household's devices: a smart-home hub finds lights and TVs by mDNS, SSDP or
broadcast, and talks to a Zigbee or Z-Wave radio on a USB stick.

**`lan_access:`** (0.6.22) says the app needs devices on the home network over its YouEye network: a NAS share, a
printer, a media player, a camera. Without it a new install cannot reach the home network ("Can reach devices on your
home network" starts off); with it the switch starts on, with the `reason`:

```yaml
lan_access:
  reason: Reads your films from a network share on your NAS.   # shown next to the switch
```

An app with `lan:` counts as asking for it too. The app's web page, its sign-in, its Connections and links through the
box's names work with the switch off; the owner can change it any time (Settings → Apps → the app, or
`youeye app network <id> --lan on|off`), without a restart. Use `lan_access:` when the app goes out to devices; use
`lan:` when devices must find the app (discovery, its own address).

**`lan:`** asks for "Join your home network". The install dialog shows the switch with the manifest's `reason`, on by
default; the owner can turn it off then or later in the app's settings (Settings → Apps → the app → Home network and
devices). On, the app's own container gets a second network interface, `lan0`, on the box's home network: its own
address from the household's DHCP server, as if it were another device in the house. So:

- **Only apps with a sign-in of their own.** On the home network the app is reached at its own address, past the
  YouEye sign-in. An app that the YouEye sign-in alone protects (the "Only <site> users" switch is locked on for it:
  no `sso:`, no `credentials:`, no market's `public_access`, or a trusted X-YouEye-* header;
  [app-admission.md](app-admission.md)) never joins: the switch stays off with the reason, and the install refuses it.
- **Wired boxes only.** A Wi-Fi access point drops frames from a second MAC address, so on a box connected by Wi-Fi
  (or with no cable) the switch stays off and says why. An install or a settings change that asks for it anyway is
  refused with a code (`home-network-wireless`, `home-network-none`, `home-network-unknown` when the box could not tell
  which network it is on, a passing failure to try again, `home-network-refused` for a gate-only app), which the
  screens show in the owner's language; the API's `error` is the Control Panel's own English, for the CLI.
  Spine's `GET /api/appliance/lan` says `unknown` when it could not read the routes.
- **Its usual address still opens it.** Caddy reaches the app through its YouEye network as before; only the app's
  default route moves to `lan0`, with a host route to the box through `eth0` (the box cannot reach its own macvlan
  children) and a route to the system network (`incusbr0`) through `eth0`, so the Control Panel's checks of the app
  get their answers. On the home network the app reaches what any device in the house reaches, the internet included: its
  `internet:` switch applies to its YouEye network only.
- **Names come from its YouEye network only.** The household's DHCP server also hands `lan0` its own DNS
  server, which knows neither `id.youeye` nor the app's sidecars, and Incus 7.0.1 writes every lease's servers into
  `/etc/resolv.conf` in random order at each start; a resolver that asks them in order (c-ares, glibc) then fails on
  about every other start. So the app's own container has a mount hook in its `raw.lxc` (`lxc.hook.mount`, written
  with `lan0` and taken away with it) that, at every start and before anything in the container runs, puts a file
  (`/etc/.youeye-resolv.conf`) over `/etc/resolv.conf` with only its YouEye network's server and domain. `lan0` still
  takes its address and route from the household's server, and a lease renewal never brings the router's server back.
  Other names go to the app network's dnsmasq, which forwards them as for every app (Pi-hole, then the box's resolver),
  so household names still resolve as they do for the box. An app already on the home network gets the hook from the
  Control Panel's minute check and has it from its next start, with no reinstall. A hook that cannot put its file in
  place leaves Incus's file and never keeps the app from starting.
- **Turning it on or off restarts the app**: the container takes its addresses only at start.
- The network `yelan` (a macvlan on the box's wired interface, `user.youeye.kind=home-network`) is made the first
  time an app joins; a box where no app ever joins never has it. When the box's wired interface changes (a new
  network card, or the network cable in another port), `yelan` follows it by itself and the apps on it start again. `lan0` keeps its MAC address in install.json
  (`lan: { enabled, hwaddr }`), so the household's DHCP server gives the app the same address after a restart, an
  update, a rollback, a reinstall or a restore. Sidecars never join.

**`usb:`** names the USB devices the app can take, any kind of device. The owner picks which plugged-in device fills
each by its name (what the device calls itself, with its vendor and product ids), at install ("Plug in your device;
you can pick it later") or later in the app's settings, where a device can also be taken away. The pick is kept in
install.json (`usbDevices`) and becomes an Incus device on the container that named it:

- `kind: serial` (Zigbee and Z-Wave radios, UPS cables, most sticks that speak a serial protocol): the port's
  stable name under `/dev/serial/by-id/` on the host is given to the container at `path`. That name stays the same
  across reboots and USB ports, where `/dev/ttyUSB0` on the host may not. Point the app's configuration at `path`.
- `kind: raw` (a device the app drives through libusb): the device itself, by vendor, product and serial number,
  under `/dev/bus/usb`.
- Every device is optional: the app starts without it (unplugged, or missing after a restore to another box), and its
  settings say "… is not plugged in". Plugged back in, the app gets it again without a restart (a serial port is
  given back by the Control Panel's USB watch within a few seconds; Incus follows a raw device itself).
- Picking or taking away a device needs no restart. `youeye app usb` lists the box's devices; `youeye app usb <app>`
  shows what an app was given and whether it is plugged in.

**An app update** keeps both: after the rebuild the Control Panel sets the new release's devices again before the app
starts. A USB slot the release dropped loses its device, a changed `path` moves, and the app leaves the home network
when the release no longer has `lan:` or no longer has a sign-in of its own (its MAC is kept, so turning it on again
later gives it its old address). A rollback puts the old devices and record back.

Bluetooth, Matter and Thread over the network are not part of this: an app that needs a Bluetooth adapter takes a USB
one with `kind: raw`.

## The GPU (`gpu:`)

A media server converts video faster, and leaves the processor free, on the box's GPU; a photo library's machine
learning runs faster there too. **`gpu:`** on the app or a sidecar asks for the box's GPU (AMD or Intel):

```yaml
gpu: { use: [video] }                          # the app's own container: video (VA-API, Quick Sync)
sidecars:
  - name: ml
    # v3.4.1 (the tag goes in a comment: a pin is the repository and its digest, never repo:tag@sha256)
    image: ghcr.io/immich-app/immich-machine-learning@sha256:…
    gpu:
      use: [compute]                           # video and/or compute
      need: optional                           # optional (default) | required
      # v3.4.1-openvino
      images: { intel: ghcr.io/immich-app/immich-machine-learning@sha256:… }
      memory: 6144                             # MiB the box needs before this container uses the GPU
```

- **The device.** The container gets the GPU's render node as `gpu0`, a `unix-char` device: the host's
  `/dev/dri/renderD<n>` at `/dev/dri/renderD128` in the container, whatever its name on the host, `required: false`
  (the container starts without it), group 0 and mode 0660 (`gid:` and `mode:` change them for an image that runs as
  another user and needs the `render` group). Only the render node: no `/dev/dri/card*`, nothing privileged.
- **Which GPU.** The Control Panel reads the box's GPUs from Incus (`GET /1.0/resources`, its `gpu.cards`) at start and
  every five minutes. Apps use one GPU, chosen by PCI address: an Intel one (`i915` or `xe` driver) first, then an AMD
  one (`amdgpu`); between two of a kind, the lower address. NVIDIA GPUs are listed but apps do not use them yet.
- **The switch.** "Uses the GPU" is in the install dialog (on by default where the box has a GPU; off and locked, "This
  box has no GPU; <app> uses the processor", where it has none) and in the app's settings (Settings → Apps → the app →
  Home network and devices). install.json keeps `gpu: { on, applied }`: `on` the owner's switch, `applied` the GPU the
  app was last set up for (`amd`, `intel` or `none`), `held` the containers then kept on the processor for lack of
  memory (`memory:` below), and `setupPending` while its setup file still has to run. A record without `gpu` is off.
- **`need: required`**: the app does not work without a GPU. An install on a box without one is refused ("needs a
  GPU"), and its switch stays on. A restore onto a box without the GPU is never refused: the app comes back on the
  processor, with a warning, and uses a GPU added later.
- **`images:`** (sidecars only): the image to run while the app uses that vendor's GPU, for runtimes that need their own
  build (OpenVINO for Intel). Pinned by digest like every image. The app's own container and its own database sidecar
  always run their own image. A change that swaps an image (the switch, or a GPU of another vendor) goes through the
  update transaction with the installed release (checkpoint, rollback), so it takes as long as an update.
- **`memory:`** (MiB, optional, not with `need: required`): the box's memory this container needs before it uses the
  GPU. On a box with less, it runs as if there were none (its own image, no render node) while the app's other
  containers still use the GPU; the switch, the install dialog and `youeye app gpu` say what stays on the processor.
  For a runtime that takes more memory on the GPU than on the processor: OpenVINO compiles each model for the GPU
  first (Immich's machine learning peaks at about 2.3 GiB there, 1.4 GiB on the processor), which starves a 4 GB box.
  The box's memory is read with its GPUs (Incus `memory.total`), every five minutes: when it changes so that a container
  moves to or from the GPU, the box brings the app in line within five minutes (an image swap through the update
  transaction, as for the switch). While another app's update, a System update or an operation on this app holds the
  way, the swap waits for the next check; only a swap that started and failed is not tried again for that GPU until
  the Control Panel restarts (the switch still runs it). A restore or a reinstall from kept data keeps the images it brings back, and is
  brought in line the same way.
- **`setup/gpu.yaml`** (`for: gpu`, only for an app with `gpu:`): sets the app's own hardware acceleration. It reads
  `${gpu.vendor}` (`amd`, `intel` or `none`), `${gpu.render}` (`/dev/dri/renderD128`) and `${gpu.on}` (`true` or
  `false`), only there, and runs after the install, after every update (an app update may reset the setting) and after
  each switch change. Use `if: { equals: ["${gpu.vendor}", "intel"] }` on its `http` steps to pick the vendor's
  setting. An app that checks for the GPU only when it starts restarts itself in the file (`restart: main`). A failure
  is a warning: the app keeps its own setting, and the box runs the file again within five minutes, up to three times
  in a row (then once the Control Panel restarts, or when the owner uses the switch). A stopped app, also one updated
  while stopped, gets its device at once and the file once it runs again. A file that has to open something to do its
  work (Immich's turns password login on for its setup account) puts it back as it found it before any step that may
  fail, so a failing file leaves the app as it was.
- **Changes.** Turning the switch on plugs the device into the running containers, then runs the file; off runs the
  file first (`${gpu.on}` false), then takes the device out. A changed render node name follows by itself; a GPU that
  is gone or new sets each app up again within five minutes. When the box could not read its GPUs nothing changes.
- **Updates, reinstalls and restores** make `gpu0` again with the USB and home network devices. A release that adds
  `gpu:` turns the switch on; one that drops it first runs the installed release's file with `${gpu.vendor}` `none`,
  then takes the device away. A rollback puts the old devices and record back. A restore or a reinstall from kept data
  runs the images it kept: when those were chosen for another GPU than this box's, the box sets the app up again
  through an update within five minutes. After a restore that brings back the app's own database (which may hold the
  backup's acceleration setting) the file runs again.

`youeye gpu` lists the box's GPUs and which one apps use; `youeye app gpu <app> [on|off]` shows or changes an app's
switch (`GET /api/system/gpu`, `GET`/`PATCH /api/apps/<id>/gpu`, administrators only).

## Ports on the box and apps with no web page

Some apps are reached by programs, not by the browser: a voice server (Mumble), an MQTT broker, a game server, a sync
server whose clients speak their own protocol. They declare **`ports:`**, which open on the box's own address on the
home network (since 0.6.21):

```yaml
ports:                           # on the main container; a sidecar has its own `ports:`
  - name: voice                  # 1–24 chars of [a-z0-9-], starts with a letter; unique in the app
    protocol: both               # tcp | udp | both
    container: 64738             # where the app listens in its container
    host: 64738                  # the box's port: 1024–65535 and not one the box keeps (below)
    flexible: false              # true: another free port is fine when this one is taken (the app's clients
                                 # find it, or are told it)
    description: Voice chat      # shown at install, in Settings and on the dashboard
health: { tcp: 64738 }           # an app with no `port`: a TCP connect to one of main's TCP ports (optional)
listing:
  how_to_connect: |
    Install Mumble on your phone or computer, add a server and type the address below.
```

- **Outside the YouEye sign-in.** A device connects to the port directly; the app's own login (or `credentials:`)
  protects it, and the install dialog and the app's settings say so. Each open port is one Incus NAT proxy device per
  protocol on the container that declared it (`port-<name>-tcp`, `port-<name>-udp`), listening on the box's LAN address
  (`HOST_IP`) and forwarding to the container's `eth0` address, which the install pins. The listen address is never a
  wildcard: on Incus 7.0.1 a wildcard NAT rule also catches the box's own outgoing connections to that port.
- **Kept for the box:** every port below 1024, 3000–3004 (the dashboard and the apps' doorways), 5353 (mDNS), 3702 and
  5357 (Windows discovery), 5432 (PostgreSQL's doorway), 8443, 47080 and 47443 (`app-format/reserved-ports.ts`). A
  manifest that names one is refused, and so is an owner's choice of one. A 3004, 3702 or 5357 an app opened before the
  box kept them stays open and listed until its owner closes it (with one of the last two, File Explorer may not list
  the box meanwhile). An app declares at most 16 ports, sidecars included, with no two on the same box port and protocol.
- **Not with `lan:` on its own container.** An app on the home network answers a device in the house through `lan0`,
  not back through the box, so a port the box forwards to it would never answer. Devices reach such an app at its own
  home-network address; only its sidecars may declare `ports:` (or be given one in its Ports section).
- **A damaged install record** (see Health) stops every decision about who may take a port, since that app's ports
  cannot be read: installing an app with ports, and opening or renumbering one in a Ports section, are refused until
  it is fixed. Closing a port takes none and still works; apps without ports install as before.
- **No `port:` means no web page.** Such an app gets no route, no YouEye sign-in and no access switch; the install
  dialog says "This app has no web page". It must declare `ports:`, and `sso`, `forward_auth`, `public_access`,
  `surfaces`, `api`, `proxy` and `link_handlers` are refused (a native app always has a web page). Its health is
  `health: { tcp: <port> }` or none. Other apps connect to it on the port of what it provides, so each `provides:`
  entry needs `port:` (refused without one): a connection uses the entry of a type the consumer wants, else the first
  one, and for an `app:` connection to an app that provides nothing, the first TCP port of its main container's
  `ports:`. Its connect files get `${peer.host}` but no `${peer.url}` (it has no web page), and a `target: peer` step
  calls that port. **`listing.web_page: false`** is for an app whose address answers but has nothing
  for people (a sync server): it keeps its route and sign-in, and the dashboard shows its address instead of opening
  it.
- **At install** the dialog lists each port with a switch, on by default. A fixed port another app holds names that app
  and asks for another number (or leave it closed); a flexible one says which port it moves to. The request carries
  `ports: { <name>: <number> | "closed" }`; a port that is taken or kept is refused with 409 (`port-taken` with the
  holder, `port-reserved`) before anything is created, and two installs at once cannot both take one (the first
  reserves it until it ends). The ports open after the app's health checks pass. CLI:
  `youeye app install <id> --port <name>=<number>|closed`.
- **The record.** install.json `ports` holds the open ports only (`name`, `container`, `protocol`, `containerPort`,
  `host`, `source: manifest | owner`); a closed port is not in it.
- **Afterwards**, an admin opens or closes each port, changes its number, or opens another port of one of the app's
  containers (`source: owner`) in Settings → Apps → the app → Ports (`GET`/`PUT /api/apps/<id>/ports`; CLI
  `youeye app ports <id> [--open <name>[=<port>]] [--close <name>] [--add <container>:<tcp|udp|both>:<app port>=<box port>]`).
  A change applies at once, without a restart, under the app's lock; one whose devices fail puts them back as the
  record says. Settings → Network lists every port apps hold
  (`GET /api/market/ports`).
- **An update** keeps the open ports whose container and name are still in the release, follows the release's
  container port and protocol, closes the ones it dropped, and opens none it adds (the owner opens those). A port the
  owner opened keeps its number; when the release declares a port of the same name, the owner's is renamed
  (`<name>-own`). An update that gains or loses a web page is refused (`web-page-changed`): that is a reinstall. A
  rollback puts the old record and devices back.
- **A restore** opens the backup's ports again; one another app took meanwhile stays closed, with a warning in the
  restore's progress. Removing the app removes its devices with its containers; **removing it keeping its data**
  keeps its open ports in the kept record (`retained.json`), and **a reinstall from kept data** opens them again, the
  ports the owner added included: the dialog starts from the kept numbers (a port closed then starts closed) and
  sends each port's choice, and a port given with `--port` wins over the kept one. A kept port another app took
  meanwhile stays closed, with a warning in the install's progress, when no number was chosen for it (an install
  through the CLI or the API without `--port`, and the ports the owner added); in the dialog, which sends the kept
  number, a taken declared port shows who uses it and Install waits for another number or Close.
- **The box's address changes:** Spine restarts the Control Panel with the new `HOST_IP`, and 20 s after it starts the
  Control Panel sets each app's port devices on the new address and tells the dashboard (retrying an app that is busy,
  or a dashboard that is not up yet). A new domain is sent to the dashboard with it.
- **The dashboard.** The registration the Control Panel sends the dashboard carries `connect` (the open ports, the
  box's address and the app's name), at install, after an update or a port change, and on a re-sync. An app with no
  web page (or `web_page: false`) opens a How to connect page on the dashboard instead of an address: each port by
  name and by address with a copy button, `how_to_connect`, and its sign-in (admins get a link to the app's default
  sign-in in Settings; others are told to ask whoever looks after the box).

## Away from home apps (`remote_access:`)

An away-from-home app (YouEye 0.10.0) connects the box to a VPN service so that the household's phones and laptops
reach the box and its apps from anywhere, as at home, with nothing opened to the internet
([away-from-home.md](away-from-home.md)). It says `remote_access:`:

```yaml
image: docker.io/tailscale/tailscale@sha256:…   # a userspace client: no device, no capabilities
internet: true                   # required: it connects to its service over the internet
data: [/var/lib/tailscale]       # its sign-in, kept by updates, backups and restores
health: { command: [tailscale, status, --json, --peers=false] }   # must pass before a sign-in too
remote_access:
  network: Tailscale
  routes: advertised
  console: https://login.tailscale.com/admin/machines
  get_app: https://tailscale.com/download
  exit_node: true
  status: [sh, -c, "…"]
env:
  TS_ROUTES: ${remote_access.routes}
  TS_EXTRA_ARGS: --advertise-exit-node=${remote_access.exit_node}
```

- **Fields.** `network` (required): the service's name in every screen and notice. `routes` (required):
  `advertised` when the app advertises the route itself from `${remote_access.routes}`; `dashboard` when the owner
  enters the box's address in the service's own dashboard (the app's settings show the values to enter, and the
  status should say when the route is missing). `console` and `get_app`: `https` links to the service's admin page and
  to its phone and computer apps. `exit_node: true` offers the "Use as exit node" switch and allows
  `${remote_access.exit_node}`. Nothing under `remote_access:` holds variables.
- **No web page.** `port` is refused (the app's page is the box's own: Settings → Apps → the app); `ports:` is
  optional. The app has no address of its own and is checked by its `health:`. It needs `internet: true`; `lan:`,
  `lan_access:` (the "Your whole home network" switch takes its place) and `public_access` are refused, and so is
  `source:` (container apps only).
- **The two switches** (Settings → Apps → the app → Away from home): "Your whole home network" sets
  `${remote_access.routes}` to `<lan_address>/32` (off, the default) or `<lan_cidr>` (on), and the app's egress with it:
  off, it reaches only the box's own address on the home network; on, the whole home network (it records
  `lanAccess` like "Can reach devices on your home network", whose own switch these apps don't show). "Use as exit node"
  sets `${remote_access.exit_node}` to `true` or `false`. A change writes again only the `env:`, `command:` and
  `files[].template` values that use `${remote_access.*}` or `${platform.lan_*}`, restarts main, and puts the old
  values back if that fails. These variables are refused in jobs and setup files.
- **The box's address.** `${platform.lan_address}` and `${platform.lan_cidr}` (any app may use them) follow the box: at
  each Control Panel start (Spine restarts it with the new address) every app whose running values differ is written
  again and restarted. An install that needs `lan_cidr` while the box cannot tell its network size (an older Spine)
  is refused (409 `home-network-unknown`) and creates nothing.
- **The record.** install.json `remoteAccess: { homeNetwork, exitNode }`, kept by updates, rollbacks, reinstalls from
  kept data, backups and restores. An update that adds or drops `remote_access:` is held, like one that gains or drops
  a web page: the owner removes the app (keeping its data) and installs it again.

**The status contract.** `status` is an argv run in main (as `exec:` runs commands: at most 10 s, the first 4 KB of
its output, control characters removed). The Control Panel runs it when an admin opens the app's settings, 2 minutes
after it starts, every 10 minutes, and a minute after an install or a switch change. The output is one of:

- **One JSON object on a line:** `{"state": "connected" | "sign-in" | "waiting" | "starting" | "error", "message"?,
  "url"?, "account"?}`. `sign-in` shows `url` (only `https://`) as the main button; `waiting` shows `message` (what to
  approve or add) with the `console` link; `connected` shows `account` (the account or network it is signed in to).
  `message` is shown as the app's own words, at most 500 characters, under Details. Output that starts with `{` but
  is not such an object (a cut or broken line, an unknown state) is "not known yet", whatever the exit code.
- **Anything else:** exit 0 is connected (the text under Details); any other exit is not connected, and the first
  `https://` link in the text becomes the sign-in link (then `sign-in`, else `error`).
- **No `status`:** running is "starting", else stopped. A timeout or a failed run is "not known yet", and so is every read while a
  run that hung is still going (one run per app at a time).

`error` in two reads in a row sends administrators one notification and opens the Health issue
`app.<id>.away-from-home`; so do `sign-in` and `waiting` once the app has been `connected` (before that they are the
setup its settings lead through); `connected` withdraws both. Say `waiting` whenever the client shows the box's route or
resource missing, so a route nobody approved after an address change reaches the administrators. The dashboard's How to connect page learns whether the app is
connected. Print JSON with values quoted safely (drop `"`, `\` and control characters from text you didn't write,
`tr -d '[:cntrl:]"\\'`): a broken line is "not known yet", and the box's state goes unseen.

## Commands in the app's own sidecars (`exec:`)

Some apps run work in a container of their own: Nod (n8n-io/nod) runs an agent's shell commands in a workspace
container and drives a browser in another, through the Docker API (`docker exec`). YouEye never gives an app Docker,
the Docker socket or the Incus API. `exec:` lists the sidecars main may run commands in instead, and
`${exec.docker_host}` (`tcp://<gateway>:2375`) is a small Docker API stand-in for exactly those:

```yaml
requires: { youeye: ">=0.6.21" }
sidecars:
  - { name: nod-workspace, image: ghcr.io/…@sha256:… }
  - { name: nod-browser, image: ghcr.io/…@sha256:… }
exec: [nod-workspace, nod-browser]
env:
  DOCKER_HOST: ${exec.docker_host}
  WORKSPACE_CONTAINER: nod-workspace     # the API's container names are the sidecars' names
  BROWSER_CONTAINER: nod-browser
```

**When an app may use it.** Only when the app's own design runs commands in a separate container it ships (an agent
workspace, a sandbox, a browser), and that container is one of its `sidecars:`. Never to reach main (it runs its own
commands), another app or the host: the stand-in cannot. An app that only needs a worker process uses a sidecar with
`command:`; an app that wants to manage containers (create, pull, remove) is not a YouEye app.

**What the stand-in answers** (Spine, `spine/internal/appexec`; Docker API 1.44, a `/v1.NN` prefix is accepted):

| Call | Answer |
|---|---|
| `GET`/`HEAD /_ping`, `GET /version` | API version 1.44 |
| `GET /containers/<name>/json` | `Id`, `Name`, `Config.Tty` (false), `State.Running` of the sidecar |
| `POST /containers/<name>/exec` | a new exec (`Id`, 64 hex); 409 when the sidecar is not running |
| `POST /exec/<id>/start` | runs it: `101 UPGRADED` (or `200`) and the multiplexed stream (stdin up, stdout and stderr down) |
| `GET /exec/<id>/json` | `Running`, `ExitCode` (null until it ends; `128+n` for a signal) |

Everything else is `403` (listing, creating, starting, stopping or removing containers, images, networks, volumes,
archives, attach, resize, events, `/info`), and so is any `<name>` not in `exec:`, main included. An exec takes `Cmd`
(required), `User` (`name`, `uid`, `name:group`, `uid:gid`, resolved from the sidecar's `/etc/passwd` and
`/etc/group` like Docker; empty is the image's user), `WorkingDir` (absolute; empty is the image's), `Env`
(`NAME=value`, 64 at most), `AttachStdin`/`AttachStdout`/`AttachStderr`; `Tty`, `Privileged`, `Detach` and
`DetachKeys` must be off and any other key is refused. `HOME` is the user's. Supplementary groups are not set. Limits:
64 running and 4096 remembered execs per app (an exec is forgotten an hour after it ends), request bodies up to 64 KiB.

**How it is kept to the app.** Spine listens on the app's own gateway only for an app whose record has `exec:`, and
accepts a connection only from the address of main's NIC on the app's own network (its NIC filters keep a sidecar
from taking it; other apps' egress ACLs reject every app network but their own). Main's other NICs never count: the
address of an app on the home network (`lan:`, `lan0`) could be taken by any machine on the LAN. A command runs as `incus exec` in the named
sidecar, after Spine checks that the instance carries the app's `user.youeye.app_id` (and installation) tags; the
registration itself is refused for an instance or network that is not the app's. A sidecar runs the command with
the same rights as its own processes: `exec:` adds no capability, device or mount.

The stand-in follows the app's record: the Control Panel registers it at install and restore, after an update or its
rollback, and on every network reconcile pass; uninstall, a failed install and any cleanup of the app remove it, with
the commands it runs. While Spine restarts (a core update restarts it) `docker exec` fails for those seconds; the app
keeps running, and Spine serves the stand-in again from its saved registrations.
`exec:` and `${exec.docker_host}` need `requires: { youeye: ">=0.6.21" }`.

## Updates that need a person (`manual_update:`)

YouEye installs app updates by itself at night, the first night they are on offer, with restore points first and a
rollback when the new version fails ([market.md](market.md#automatic-app-updates)). Majors included: most updates
need nobody. `manual_update:` marks the rare one that does, a step the app can't take by itself (moving data by
hand, a choice only the owner can make):

```yaml
manual_update:
  before: 3.0.0
  reason: Move your uploads to the new folder first (see the app's upgrade notes).
```

- An app whose **installed** version is below `before` is not updated automatically to this version: the update is
  held, and the owner gets one notice with `reason` (Settings → Updates lists it with an Update button). The
  owner's own Update runs it as before; `manual_update` never refuses an update.
- **Keep the field on later versions** (with the same `before`), so a box that skips versions is still held: a box
  on 2.9 offered 3.2 is held because 2.9 is below 3.0.0; one already on 3.0 or later takes 3.2 by itself.
- Use it only when an update truly needs a person, never for an ordinary major or a database migration the app does
  on its own. `reason` is shown as it is: one or two plain sentences.
- An app that uses it says `requires: { youeye: ">=0.6.22" }` (the row below): an older box refuses the field.

## Short names (`aliases:`)

In an app with sidecars, each container reaches the others by its manifest name: `main`, `redis`, `db`, and
`<name>.youeye` (YouEye 0.6.24+). `aliases:` (on the app for main, and on each sidecar; at most 4 each) adds more
names, so an app made for Docker Compose keeps its service names: `aliases: [valkey]` on the `redis` sidecar, and the
app's `REDIS_URL: redis://valkey:6379` works. The names live in the app's own network and point at the container's
current address; other apps, connections and Caddy never see them. `main`, `id` (YouEye ID's name), `localhost` and a
name already used in the app (a sidecar's or another alias) are refused. An app with one container gets none.

The variables keep the full names (`${sidecar.redis.host}`), which work on every box. **An app whose env or files use
a short name says `requires: { youeye: ">=0.6.24" }`**: no row of the table below can see a name in a value. Installed
apps get the names of their containers when the Control Panel starts after the YouEye update (an app the update still
holds is looked at again every 5 seconds until it lets go), with no app update; aliases come with the app update that
declares them.

## Health commands (`health: { command: … }`)

A health check may be a command run in the container (main's or a sidecar's; YouEye 0.6.24+):
`health: { command: [valkey-cli, ping], timeout: 60 }`. Exit 0 is healthy. It is tried every 2 s, each try for at
most 10 s, until `timeout` (seconds, default 120). An app with no web page may use it instead of `tcp:`. The command
runs only when the container starts: at install, in an update, in a rollback and when the box restarts the app. It is
never run at rest: between starts a running container counts as healthy. The image must have the command (a
`healthcheck: test:` from Compose usually names one the image carries).

## Jobs (`jobs:`)

A job is a container that runs once to completion before main starts (YouEye 0.6.24+; container apps only): a
database migration, a first-run seed, a permissions fix. At most 4:

```yaml
jobs:
  - name: migrate                # like a sidecar's name, unique among sidecars and jobs; not `main`
    image: ghcr.io/…@sha256:…    # pinned by digest
    command: [/app/migrate, up]  # optional: default, the image's entrypoint and command
    env: { DATABASE_URL: "${database.url}" }   # the variables of a sidecar's env
    data: [{ path: /data, from: main, main_path: /app/data }]   # main's data volumes only (no volumes of its own)
    when: [update]               # install | update (default both)
    timeout: 600                 # seconds (default 600, at most 3600)
```

- **When it runs.** At install: after the sidecars are healthy and before main is created, in the listed order. In an
  update: every container but main starts and gets healthy, then the `update` jobs run, then main starts. A restore
  or a reinstall that keeps the data runs only the `update` jobs (the data is not new).
- **How.** The job's container is `app-<id>-<name>`, on the app's own network with the app's internet setting and its
  env and variables like a sidecar's. YouEye starts it with an idle init, runs the command as the image's user, and
  deletes the container when it ends, whatever the result. The image needs `/bin/sh`. The event log keeps the exit
  code and the last 50 lines of output.
- **A failure** (a non-zero exit, or the timeout) fails the install, which is rolled back, or rolls the update back:
  its restore point undoes what the job wrote.
- **Saying why.** A job's output is not shown, as it may hold anything. A job that fails can give the reason itself, on
  a line of its own in its output or error output:

  ```sh
  echo "youeye-message: The address of the photo library does not answer"
  ```

  The install and the update then say "The job page failed: The address of the photo library does not answer". The last
  such line counts, at most 200 characters of it, as plain text; a line that holds one of the secrets the job was given
  is dropped. Write a whole sentence in English for the person who installs the app. Without a line the message is
  "The job page failed". An older YouEye ignores the line, and no `requires:` is needed for it.
- A job is not a container of the app: backups, the dashboard and the health checks never see it, and an update may
  add or drop one. A job left over from a Control Panel restart is deleted, never started. Its image stays on the box
  while the app is installed, so the next update does not download it again.
- **The box's services.** A job reaches the shared database, YouEye ID and the box's other services like the app's
  containers: their doorways on the app's network are there before the first job runs, sidecars or not.

Compose's `depends_on: { condition: service_completed_successfully }` is a job.

## Other web addresses (`routes:`)

An app may have up to 4 more web addresses (YouEye 0.6.24+), each to a port of main or a sidecar:

```yaml
routes:
  - { name: docs, port: 9001, description: API documentation }   # https://<subdomain>-docs.<domain>
  - { name: admin, container: worker, port: 8080 }               # container: main (default) or a sidecar
```

- The address is `https://<subdomain>-<name>.<domain>`: one name under the box's domain, which the box's DNS and
  certificate already cover. `name` is `[a-z][a-z0-9-]`, at most 16 characters, unique in the app. The app needs a
  web page (`port:`). An install refuses an address another app holds and a subdomain too long for its longest route
  (63 characters in one part of a name).
- Each address is behind the same rules as the app's own: "Only <site> users", "who can use it" and YouEye ID's
  access check apply to all of them. Settings → Apps → the app → Access lists every address; the dashboard opens the
  main one.
- `${route.<name>.url}` and `${route.<name>.fqdn}` give the address to the app's env, files and setup
  ([app-environment.md](app-environment.md)). A domain change moves every address.
- **Updates** add the routes the new version adds and remove the ones it drops; a rollback undoes both. When another
  app already holds a new address, the update goes on without it and the owner gets a health issue naming it.

A second published web port in Compose (`ports: ["9001:9001"]` beside the app's own) is a route.

## Sign in with YouEye only (`gate_bypass:`)

Since YouEye 0.9.0. An app that has one admin account and checks its API with its own key (Sonarr, Radarr, Prowlarr)
can leave its sign-in to YouEye. `gate_bypass:` lists the paths its API, feeds and other machine clients use; at most
16 paths in all, no duplicates. A path is exact (`/api`) or a prefix of whole segments (`/api/*` matches `/api` and
`/api/v3/series`, not `/apix`); `/` and `/*` are refused, matching is case-sensitive, and a request whose path holds
dot segments, `//` or encoded slashes never matches. Each entry lists its `methods:` and a `why:` for the owner.

Since YouEye 0.10.0 a path may hold `{int}` once, as a whole segment: it matches one to 18 digits and nothing else, for
APIs numbered per item (Prowlarr's per-indexer feeds `/{int}/api` and `/{int}/download`). A fixed segment must follow
it: `{int}` as the last segment, right before `*`, twice in one path or inside a segment (`/v{int}`) is refused. A
manifest that uses it needs `requires.youeye: ">=0.10.0"`; the market build refuses it otherwise, as older boxes would
drop the whole list.

The manifest must use `${access.youeye_sign_in}` (`true` or `false`) in `env:`, `command:` or a `files[].template` of
the app or a sidecar to turn the app's own login off and on, else it is refused: the switch would change nothing. Jobs
and setup files cannot use it. The app must apply the value before it serves (its env, or a script that runs before
the app starts), as the switch restarts it with the new value.

The bypass is only as safe as the app's own key check on the listed paths. Requests reach the app from YouEye's proxy
on the app's network, so a setting that trusts local addresses (the *arr apps'
`AuthenticationRequired=DisabledForLocalAddresses`) would let them through without a key: keep such a setting off. An *arr app, for example, whose image runs the scripts in `/custom-cont-init.d` before the app:

```yaml
gate_bypass:
  - paths: [/api/*, /feed/*]
    methods: [GET, POST, PUT, DELETE]
    why: Other apps and download clients use the API with its key.
files:
  - path: /custom-cont-init.d/20-sign-in
    mode: '0700'
    template: |
      #!/bin/sh
      if [ "${access.youeye_sign_in}" = true ]; then method=External; else method=Forms; fi
      sed -i "s|<AuthenticationMethod>.*</AuthenticationMethod>|<AuthenticationMethod>$method</AuthenticationMethod>|" /config/config.xml
```

An update cannot add a data folder, so an installed app whose manifest has no `/custom-cont-init.d` yet applies the
value from its own start script instead: it compares the setting, and when it differs stops the app's service, writes
it and starts it again. YouEye's gate is closed while that happens (the update and the switch close it first).

For an app from a market the install dialog shows the switch "Sign in with YouEye (the app's own login off)", on by
default (CLI and YouEye AI installs take it): on, the gate is locked closed, the listed paths pass without a YouEye
session and without identity headers, everything else needs YouEye sign-in, the app starts "Only me" and its
`credentials:` are not shown; off, the app runs with its own login as it would without the list (`public_access:` and
`credentials:` apply). The Access settings have the same switch; turned off there, the app gets its own login back and
the gate stays closed until an administrator opens it with "Only users". An app added by URL or file keeps its own
login, and its install says so when the manifest asks for `public_access: true` (the address stays for your users
until an administrator opens it). A reinstall reads the kept access the same way as a new install: an "everyone" no
administrator chose becomes "Only me". The list covers the app's main address, not `routes:`. Refused together with `sso:` (it has one admin account),
`forward_auth: false`, `lan:`, no web port, or a `ports:` entry for the web port (the box's address, where the gate
does not reach). See [app-admission.md](app-admission.md).

## Fields newer than the format

`youeye.app.v1` first shipped with YouEye 0.6.3. A field added later is unknown to older boxes, whose strict parser
refuses it. `control-panel/src/lib/market/app-format/since.ts` lists each such field with the first YouEye version
that reads it:

| Document | Field | Since |
|---|---|---|
| `youeye-app.yaml` | `public_access` | 0.6.4 |
| setup file | `steps[].http.form` | 0.6.9 |
| setup file | `remove[].http.form` | 0.6.9 |
| `youeye-app.yaml` | `sidecars[].data[].from` | 0.6.9 |
| `youeye-app.yaml` | `source.package` | 0.6.20 |
| `youeye-app.yaml` | `lan` | 0.6.21 |
| `youeye-app.yaml` | `usb` | 0.6.21 |
| `youeye-app.yaml` | `sidecars[].usb` | 0.6.21 |
| `youeye-app.yaml` | `exec` | 0.6.21 |
| `youeye-app.yaml` | `inputs` | 0.6.21 |
| `youeye-app.yaml` | `ports` | 0.6.21 |
| `youeye-app.yaml` | `sidecars[].ports` | 0.6.21 |
| `youeye-app.yaml` | `health.tcp` | 0.6.21 |
| `youeye-app.yaml` | `listing.web_page` | 0.6.21 |
| `youeye-app.yaml` | `listing.how_to_connect` | 0.6.21 |
| `youeye-app.yaml` | `lan_access` | 0.6.22 |
| `youeye-app.yaml` | `default_access` | 0.6.22 |
| `youeye-app.yaml` | `gpu` (and `setup/gpu.yaml`) | 0.6.22 |
| `youeye-app.yaml` | `sidecars[].gpu` | 0.6.22 |
| `youeye-app.yaml` | `database.engine_upgrade` | 0.6.22 |
| `youeye-app.yaml` | `manual_update` | 0.6.22 |
| `youeye-app.yaml` | `aliases` | 0.6.24 |
| `youeye-app.yaml` | `sidecars[].aliases` | 0.6.24 |
| `youeye-app.yaml` | `health.command` | 0.6.24 |
| `youeye-app.yaml` | `sidecars[].health.command` | 0.6.24 |
| `youeye-app.yaml` | `jobs` | 0.6.24 |
| `youeye-app.yaml` | `routes` (and the `${route.*}` variables, which need a route) | 0.6.24 |
| `youeye-app.yaml` | `connects[].link` | 0.6.24 |
| `youeye-app.yaml` | `connects[].many` | 0.6.24 |
| `youeye-app.yaml` | `provides[].page` | 0.6.24 |
| `youeye-app.yaml` | `provides[].type` of `page` | 0.6.24 |
| setup file | `for` of `connect-type:<type>` | 0.6.24 |
| `youeye-app.yaml` | `platform` | 0.8.0 |
| `youeye-app.yaml` | `image_file` | 0.8.0 |
| `youeye-app.yaml` | `sso.public_issuer` | 0.11.0 |
| `youeye-app.yaml` | `gate_bypass` (and `${access.youeye_sign_in}`) | 0.9.0 |
| `youeye-app.yaml` | `sidecars[].shared` | 0.9.0 |
| `youeye-app.yaml` | `gate_bypass[].paths[]` holding `{int}` | 0.10.0 |
| `youeye-app.yaml` | `provides[].type` of `ai-models` | 0.10.0 |
| `youeye-app.yaml` | `remote_access` (and `${remote_access.*}`, `${platform.lan_address}`, `${platform.lan_cidr}`) | 0.10.0 |
| `youeye-app.yaml` | `credentials[].id` (and `${credential.<id>.username}`, which needs a declared id) | 0.11.0 |
| `youeye-app.yaml` | `credentials[].choose` | 0.11.0 |
| `youeye-app.yaml` | `api.auth[].hint`, `api.auth[].check` | 0.11.0 |
| `youeye-app.yaml` | `connects[].key` | 0.11.0 |
| `youeye-app.yaml` | `opens` | 0.11.0 |
| `youeye-app.yaml` | `folders`, `sidecars[].folders` | 0.11.0 |
| setup file | `for` of `api-user` (and `${person.*}`, `${vault.*}` in it) | 0.11.0 |
| setup file | `steps[].keep` (a `keep` step), `steps[].exec.save`, `remove[].exec.save` | 0.11.0 |
| `youeye-app.yaml` | `opens.files[].message.changed` | 0.13.0 |
| `youeye-app.yaml` | `opens.files[].message.clean` | 0.13.0 |
| `youeye-app.yaml` | `connects[].off_at_install` | 0.14.0 |
| `youeye-app.yaml` | `notify` (and `${notify.*}`, `setup/notify.yaml`, `setup/notify-user.yaml`) | 0.14.0 |

(`public_access` is 0.6.4: stable 0.6.3 is build 0.6.3-dev.20, made before the field.)

Variables work the same way (`VARIABLES_SINCE`): an older box refuses an unknown `${…}` name.

| Variable | Since |
|---|---|
| `${app.network_cidr}` | 0.6.15 |
| `${exec.docker_host}` | 0.6.21 |
| `${gpu.vendor}`, `${gpu.render}`, `${gpu.on}` | 0.6.22 |
| `${peer.name}`, `${peer.public_url}`, `${peer.page.title}`, `${peer.page.icon}`, `${peer.page.audience}` | 0.6.24 |
| `${person.sub}`, `${person.username}`, `${person.email}`, `${person.name}` (`setup/api-user.yaml` only) | 0.11.0 |
| `${opens.wopi_host}` | 0.11.0 |
| `${ai.image_model}`, `${ai.video_model}`, `${ai.stt_model}`, `${ai.tts_model}`, `${ai.tts_voice}`, `${ai.embedding_model}`, `${ai.rerank_model}`, `${ai.decision_model}` | 0.14.0 |
| `${item}` | 0.14.0 |
| `${app.proxy_address}` | 0.14.0 |

- **Only fields newer than 0.6.11 need `requires`.** A market is read only by YouEye 0.6.11 or later
  (`OLDEST_MARKET_READER` in `since.ts`), and every such box knows the fields above, so these rows are kept as a
  record and the generator does not enforce them. For a row above 0.6.11, an app author who uses the field writes
  `requires: { youeye: ">=<since>" }` (or higher); the market generator refuses the app otherwise and says what to
  write (a missing `requires` counts as 0.6.3). A box below the version then lists the app as "Needs YouEye X.Y.Z or
  newer" from the market's index and never parses its manifest
  ([market-format.md](market-format.md#rules-that-keep-every-box-working)).
- **Whoever adds a field to `schema.ts`** adds its row in the same change, with the version of the release that
  first ships it (`tests/app-format-since.spec.ts` checks every row against the schema), and ships that YouEye
  release before any market uses the field.
- **The features apps can adopt** (sign-in with YouEye ID, mail, AI, the sign-in gate, pages inside other apps,
  models in YouEye AI, a sign-in the owner chooses) are listed with their fields and first version in `app-format/integration-points.ts`;
  `node --import tsx control-panel/scripts/integration-points.ts` prints them as JSON (`YOUEYE_ROOT` names the
  checkout whose `VERSION` it adds), for market tooling that looks for apps that could adopt one. A plan that adds
  such a feature adds its item (`tests/integration-points.spec.ts` checks each against the schema and this table).

## An app as a file (`.youeye-app`)

An app can also be handed over as one file, `<id>-<version>.youeye-app`: a tar archive (plain, ustar, GNU or pax)
of

- `youeye-app.yaml`: an `image:` app (with or without `platform: native`) whose image is pinned by digest; a
  `source:` app cannot come as a file;
- `setup/<name>.yaml`: its setup files, if any;
- pictures the manifest names (`listing.icon_file`: svg, png, webp or jpg, at most 512 KiB), next to the manifest;
- `image.tar`: the app's image as an OCI archive (`oci-layout`, `index.json` naming exactly one image,
  `blobs/sha256/…`), whose image digest is the one `image:` names.

Nothing else may be in it (another file, a link, a device, an absolute path or one with `..` is refused), each part
once; the manifest and setup files at most 1 MiB each, the image at most 1 GiB. The box reads the file where it lies,
checks the manifest as a market's, compares the digest in `image.tar`'s `index.json` with `image:`, and copies only
`image.tar` out for Spine's image loader, which checks it again. Sidecar images other than the file's come from
their registries as usual. How such a file is installed and updated is in
[market.md](market.md#apps-from-a-file); YouEye-Canvas builds one (`scripts/build-app-file`).

## Other kinds
- **Bundle** (`bundles/<id>/bundle.yaml`, `youeye.bundle.v1`): `id`, `name`, `description`, `icon`, `category`,
  `summary`, `members` (install order), `connections` (`{from, to, scope}`), `shared` (groups).
- **Catalog** (`catalog.yaml`, `youeye.catalog.v1`): `categories` and `curation` (`spotlight`, `collections`). A
  `native:` list is refused since 0.6.20: native apps are app folders too. Apps (container and native) and
  bundles are discovered from the folders `apps/<id>/youeye-app.yaml` and `bundles/<id>/bundle.yaml`; there is no
  hand-written app list. With `store.yaml` (the market's name and publisher) this is what the generator turns into
  a published market ([market-format.md](market-format.md)).
- **No system apps.** The images of Caddy, PostgreSQL and Pi-hole are pinned in the Control Panel
  (`control-panel/src/lib/infrastructure/system-images.ts`) and change only with a System release. No market
  carries them.

## Commands (`command:`)

`command:` (main's or a sidecar's) replaces the image's entrypoint and command with this argv, which reaches the
process exactly as written: quotes of both kinds, line breaks (a multi-line `sh -c` script), backslashes and `$`
included (YouEye 0.6.21). Only the NUL character is refused (the manifest check names the argument). `${…}`
variables resolve at install and on update, each argument on its own, and the resolved argv is quoted as below: a
value arrives as it is whatever text it holds (a site name with `'`, a password with `!` or `$`). Inside an `sh -c`
script a value is text of the script, so quote it there as the script needs (`"${platform.site_name}"`).

How: Incus sets the entrypoint from `oci.entrypoint`, which it splits with shell rules and (up to Incus 7.0) joins
again for LXC's `lxc.execute.cmd`; LXC knows only whole words in `'…'` or `"…"`, without escapes, on one config line.
An argv whose every argument survives that (no line break; with whitespace, no `'`; without whitespace, none of
`` \ ' " ` $ { [ | & ; < > ( ) * ? ! `` and no leading `~`) compiles to shell-quoted words, as before
(`app-format/command.ts` `quoteArgv`; every Market app's command does). Any other runs through the container's `/bin/sh`:
`/bin/sh -c 'eval "$(printf %b "$1")"' sh ' exec <argv>'`, the argv shell-quoted with `\`, `'` and line breaks as
printf escapes, so the shell `exec`s the same argv as PID 1's child. Such a command needs `/bin/sh` in the image
(below); an image without a shell takes only commands Incus passes as is.

## Images without a shell

An app container may come from an image with no shell or coreutils, a single static binary such as `dxflrs/garage`
(YouEye 0.6.20). Install, start, update and rollback don't need anything inside the image.
- **Readiness:** after a start the Control Panel waits (at most 30 s) until Incus can run a command in the container,
  because right after Incus reports it Running an exec can still fail. Its probe is `sh -c 'echo ready'`. Incus looks
  the command up through the exec's `PATH`, and the Control Panel's shell commands (the probe, its own `sh -c` steps)
  and the post-start `chmod`/`stat` pass the image's own `PATH` followed by the standard directories
  (`/usr/local/sbin` … `/bin`; `setups:` commands use the image's `PATH` alone, on purpose: they are the image's own
  commands): an image whose `PATH` lacks `/bin`, or that keeps `sh` outside `/bin` (a Nix image), still counts as
  having a shell. The instance's `PATH` is read once and kept 60 s; creating, updating, renaming, rebuilding
  or deleting the instance drops it. An image without `sh`
  answers "command not found" (127), which shows the container is ready and has no shell. The app's own health check
  (`health:`) still decides whether it works.
- **`files:`:** written on the container's volume from the host side before the first start, with their `mode` and
  `dir_mode`, as for every OCI app. After the start, a container with a shell gets both modes re-applied (`chmod`) and
  read back (`stat`), because entrypoints often change them; both are found the same way, through the image's `PATH`
  and then the standard directories. A container without a shell has them read back from the
  volume on the host side, and the install fails on any difference. The one allowance: when the file sits directly
  in the volume's root, which nothing can `chmod` without a shell, the root may carry extra traverse (`x`) bits beyond
  `dir_mode`, never read or write bits and never fewer bits than `dir_mode` (a new volume root is 0711, the default
  `dir_mode` 0700; a `dir_mode` of 0755 there fails). The file's own mode is always exact.
- **Still need tools in the image** (they run there by nature):
  - `setups:` exec steps run their own argv;
  - a running container that consumes a new connection brings its connection interface up with `udhcpc` (or `ip`
    and `dhclient`); without them YouEye restarts it once instead (from 0.6.24, see `restart:` above);
  - a `{ postgres: … }` health check needs `pg_isready`;
  - the default-route guard needs `ip`, else it leaves the container alone with one log line.

## Images that link their network files

Incus 7.0.1 cannot start a container whose `/etc/hosts`, `/etc/resolv.conf` or `/etc/hostname` is a symlink (lxc/incus#4427;
a Nix-based image links them into `/nix/store`). Before an app's OCI container first starts, each of these that is a
symlink is replaced by an empty regular file, which Incus then mounts its own over: after it is created, after
an update rebuilds it, and after a restore adopts a retained runtime. The read-only checks are retried (3
tries, 1 s apart); a failed delete or write fails the install, update or restore.

## Image volumes above a data path

Incus mounts an empty tmpfs at each `VOLUME` an OCI image declares, after the container's own volumes, and leaves
one out only when a volume has exactly that path. A `VOLUME` above a `data:` path would cover it: PostgreSQL 18's
images declare `/var/lib/postgresql`, with the database volume at `/var/lib/postgresql/data`. On a shifted volume the
container then fails to start; otherwise the program writes into the tmpfs and loses it at the next stop. So the
Control Panel reads the image's `VOLUME`s (only when a path sits deeper than one folder) and gives each such `VOLUME`
an empty tmpfs disk device of its own, `image-volume-<path>` (`source: tmpfs:`), which Incus mounts before the deeper
volumes and in place of its own. It does so every time it creates the container: at install and when an update
rebuilds it on a new image (the device goes when the image no longer needs it), it reads the image's configuration
from its registry (for the box's architecture, each part checked against its digest); when an app backup is restored
(and when a restore puts the app back after a failure), the container is made from the backup's own copy of the
image, and the Control Panel reads the `VOLUME`s from that copy's Incus metadata (the `config.json` Incus keeps with
it), so a restore needs no registry; only when that metadata can't be read does it ask the registry, and with neither
the restore stops before the container is made. Nothing is kept there, as with Incus's own tmpfs, and updates and
backups don't count it as app data. A `VOLUME` that is itself a `data:` path, or beside them, is left to Incus as
before.

## Installed resources
- Every Incus instance, custom volume and network an install creates carries
  `user.youeye.installation_id=<installation id>` (instances and volumes also `user.youeye.app_id`).
  Uninstall and cleanup act only on the exact names in `install.json` and only on resources with that tag: a
  same-name container from something else is refused, never replaced or deleted, and cleaning up `foo` never
  touches `foo-bar` (no name-prefix matching anywhere, routes included).
- Container names are `app-<id>` (one container) or `app-<id>-<container>`. Because ids and container names both
  use `-`, app `foo` with sidecar `bar` and app `foo-bar` would share `app-foo-bar`: an install whose container
  names another installed or retained app already records (or that Incus already holds) is refused in preflight.
- Secrets live in `/var/lib/youeye/app-<id>/secrets/<name>` (directory 0700, files 0600); a secret name is
  `[a-z0-9_]{1,40}`, checked again where the file is opened.
- Uninstall with "delete data" removes the containers, volumes, network, the shared database and role (only if this
  installation created them), the OAuth client, the
  routes, the generated CA directory and the app's secrets. If a deletion fails the record keeps
  `cleanupPending: true` and the next uninstall or cleanup retries.
