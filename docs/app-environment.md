# App environment: `${…}` variables

These are the only variables an app manifest or setup file may use (see [app-manifest.md](app-manifest.md)). They
come from one registry in code (`control-panel/src/lib/market/app-format/variables.ts`); the test
`control-panel/tests/app-format.test.ts` checks that the tables below list exactly the registry's names. Values are
built in `control-panel/src/lib/market/platform-env.ts` (`buildCanonicalContext`).

The validator refuses an unknown name, and a name the file cannot get (for example `${database.url}` without
`database:`, or `${sidecar.redis.url}` for a sidecar without a port), before anything is created.

| Variable | Value | Available |
|---|---|---|
| `${platform.domain}` | the box's domain (e.g. `sandy-spring.ui.bingo`) | always |
| `${platform.version}` | the YouEye version Spine reports | always |
| `${platform.locale}` | the box language setting (default `en`). What the app's containers and config files get from it follows a later language change in Settings, rendered whole as an address change renders the app: env values of every container (`--language ${platform.locale}`, sidecars too), an OCI container's `command`, `files:` (SearXNG's `default_lang` in its settings.yml), and values that mix it with the app's own (`${app.url}/?lang=${platform.locale}`, a secret); each running container whose values or files changed, or that still owes a restart from an earlier write, is restarted once (a stopped container reads them at its next start and is not started by it; one that a failed restart left stopped is named in the log), an app that holds them already is left alone, and an app that failed (busy, a file whose mode changed, a restart, or a value it cannot render now: its sign-in client while YouEye ID is down, a secret that cannot be read, an address change that has not reached it yet) is tried once more, then named in the Control Panel's log; one that another operation still held (its lock, an install or app update still running, which renders the language it read at its own start, or a System update) stays owed: the change is kept for it and tried again every minute, ten tries in all, then at the Control Panel's next start, until a newer language change takes it over. A change that a Control Panel restart cut off between apps is finished at its next start. Setup files (`setup/*.yaml`, `url-change`, `sso`) that use it are not run again by a language change: what they set keeps the language they last ran with (an address change runs `url-change` and `sso` again). A value an older release cut down to the bare language (at an address or language change) is put right at the Control Panel's start and read at the app's next start, a restart in the update window at the latest, when it is rendered from platform values alone (`--language ${platform.locale}`); one that mixes the language with a secret or the app's own values (`${app.url}`) is not rendered there and keeps the cut value until the next address change, language change or app update | always |
| `${platform.timezone}` | the box's time zone (youeye.yaml `timezone`, an IANA name, set at setup and in Settings → Updates); on a box without one the CP's `/etc/timezone`, else `UTC`. A value an OCI container gets from it (`TZ: ${platform.timezone}`) follows a later change of the zone, with one restart of the app | always |
| `${platform.site_name}` | the box's display name (default `YouEye`) | always |
| `${platform.lan_address}` | the box's address on the home network (e.g. `192.168.1.20`); from YouEye 0.10.0. A change of the address renders the app again and restarts it. `env:`, `command:` and `files[].template` only | always; manifest only |
| `${platform.lan_cidr}` | the home network in CIDR form (e.g. `192.168.1.0/24`); from YouEye 0.10.0. A box that cannot tell it (an older Spine) refuses to install an app that uses it. Same places as `lan_address` | always; manifest only |
| `${app.id}` | the app id | always |
| `${app.name}` | the app name | always |
| `${app.subdomain}` | the chosen subdomain (default: the manifest's `subdomain:`, else the id) | always |
| `${app.fqdn}` | `<subdomain>.<domain>` | always |
| `${app.url}` | `https://<subdomain>.<domain>` | always |
| `${app.internal_url}` | `http://<main container>.youeye:<port>` | always |
| `${app.network_cidr}` | the app network in CIDR form, its `/27` (e.g. `10.76.0.32/27`); from YouEye 0.6.15 | always |
| `${app.proxy_address}` | the one IPv4 address YouEye's reverse proxy has on the app network (e.g. `10.76.0.62`), kept for it alone; from YouEye 0.14.0 | always; manifest only |
| `${sidecar.<name>.host}` | a sidecar's host name, `app-<id>-<name>.youeye` | sidecars |
| `${sidecar.<name>.url}` | `http://<host>:<port>` of a sidecar | sidecars with a port |
| `${route.<name>.url}` | `https://<subdomain>-<name>.<domain>`, another web address of the app; from YouEye 0.6.24 | a route the app declares (`routes:`) |
| `${route.<name>.fqdn}` | `<subdomain>-<name>.<domain>` | a route the app declares (`routes:`) |
| `${secret.<name>}` | a generated secret (see `secrets:`) | always |
| `${input.<name>}` | a value the owner typed (see `inputs:`); an optional one without a value is its `default`, else empty; from YouEye 0.6.21 | an input the app declares |
| `${credential.<id>.username}` | the user name of a `credentials:` entry: the one the owner chose (`choose:`), else the entry's `username`; from YouEye 0.11.0 | an entry the app declares with that `id` |
| `${database.url}` | `postgresql://user:password@host:5432/name` | `database:` set |
| `${database.host}` / `.port` / `.name` / `.user` / `.password` | the parts | `database:` set |
| `${sso.slug}` | the app's OAuth client id, `youeye-app-<id>` | `sso:` set |
| `${sso.issuer}` | the client's issuer on the app network, `http://id.youeye:3002/application/o/<slug>/`; with `sso.public_issuer` (0.11.0+) the public `https://id.<domain>/application/o/<slug>/` | `sso:` set |
| `${sso.discovery_url}` | `<issuer>.well-known/openid-configuration` (the internal or the https issuer, as above) | `sso:` set |
| `${sso.authorize_url}` | browser authorize endpoint (YouEye ID's external URL) | `sso:` set |
| `${sso.client_id}` / `${sso.client_secret}` | the app's OAuth client | `sso:` set |
| `${sso.callback_url}` | `${app.url}` + `sso.callback` | `sso:` set |
| `${sso.logout_url}` | YouEye ID end-session endpoint for this client (external URL) | `sso:` set |
| `${sso.admin_group}` | the group that marks admins (`sso.admin_group`, default `admin`) | `sso:` set |
| `${identity.name}` | the identity provider's display name (default `<site name> ID`) | always |
| `${identity.external_url}` / `${identity.internal_url}` | YouEye ID for the browser / for the app network | always |
| `${smtp.host}` / `.port` / `.user` / `.password` / `.from` / `.security` | the box's mail settings (`security`: `starttls` or `none`) | `smtp:` set |
| `${ai.openai_base_url}` / `${ai.anthropic_base_url}` / `${ai.google_base_url}` | Pointer's inference doorway, `http://<gateway>:3003` (`/v1` for OpenAI) | `ai:` set; manifest only |
| `${ai.api_key}` | the app's Pointer key | `ai:` set; manifest only |
| `${ai.default_model}` / `${ai.utility_model}` | the aliases `default` / `utility` (first / third model of the chosen group) | `ai:` set; manifest only |
| `${ai.image_model}` / `${ai.video_model}` | `default` when the app was given a model for making images / video, else empty; from YouEye 0.14.0 | `ai:` set; manifest only |
| `${ai.stt_model}` | `default` when the app was given a speech-to-text model, else empty; from YouEye 0.14.0 | `ai:` set; manifest only |
| `${ai.tts_model}` / `${ai.tts_voice}` | `default` when the app was given a text-to-speech model, else empty; from YouEye 0.14.0 | `ai:` set; manifest only |
| `${ai.embedding_model}` | the embedding model's own name (never `default`) when the app was given one, else empty; from YouEye 0.14.0 | `ai:` set; manifest only |
| `${ai.rerank_model}` / `${ai.decision_model}` | `default` when the app was given a model for re-ranking / decisions, else empty; from YouEye 0.14.0 | `ai:` set; manifest only |
| `${notify.url}` | where the app's notifications go in YouEye, `http://<gateway>:3001/api/apps/v1/notify`; empty while they are off, like every `notify.*`; from YouEye 0.14.0 | `notify:` set; manifest and the notify setup files |
| `${notify.ntfy_url}` | the same as an ntfy server; the topic follows: a user name, or `youeye` for no one in particular | `notify:` set; as above |
| `${notify.gotify_url}` | the same as a Gotify server (`/message` follows) | `notify:` set; as above |
| `${notify.webhook_url}` | a webhook address that carries the token | `notify:` set; as above |
| `${notify.apprise_url}` | the webhook as an Apprise URL (`json://…`), for an app that has the Apprise library | `notify:` set; as above |
| `${notify.apprise_api_url}` | the same as an Apprise API server (`/notify` follows) | `notify:` set; as above |
| `${notify.token}` | the token the addresses without one take: the app's, in `setup/notify-user.yaml` the person's own | `notify:` set; as above |
| `${exec.docker_host}` | the app's Docker API stand-in, `tcp://<gateway>:2375` (set it as `DOCKER_HOST`); from YouEye 0.6.21 | `exec:` set; manifest only |
| `${opens.wopi_host}` | the address an office app's server reaches Drive at (its network's gateway); the port is 3004; from YouEye 0.11.0 | `opens.wopi` set; manifest only |
| `${gpu.vendor}` | the GPU the app uses now: `amd`, `intel`, or `none` (the box has none, or the app's switch is off); from YouEye 0.6.22 | `gpu:` set; `setup/gpu.yaml` only |
| `${gpu.render}` | the GPU's render node in the container, always `/dev/dri/renderD128` (whatever its name on the host) | `gpu:` set; `setup/gpu.yaml` only |
| `${gpu.on}` | `true` while the app uses the GPU, else `false` | `gpu:` set; `setup/gpu.yaml` only |
| `${access.youeye_sign_in}` | `true` while the app signs in with YouEye only (its own login off; the switch "Sign in with YouEye"), else `false`; from YouEye 0.9.0. `env:`, `command:` and `files[].template` only, and a manifest with `gate_bypass:` must use it ([app-manifest.md](app-manifest.md)) | `gate_bypass:` set; manifest only |
| `${remote_access.routes}` | what an away-from-home app advertises to its VPN: `<lan_address>/32`, or `<lan_cidr>` while "Your whole home network" is on; from YouEye 0.10.0. `env:`, `command:` and `files[].template` only | `remote_access:` set; manifest only |
| `${remote_access.exit_node}` | `true` while "Use as exit node" is on, else `false`; from YouEye 0.10.0. Same places as `routes` | `remote_access.exit_node: true`; manifest only |
| `${youeye.gateway_url}` | the UI gateway, `http://<gateway>:3001/api/apps/v1` (native apps) | always |
| `${youeye.app_token}` | the app's gateway token | manifest only |

`<gateway>` is the app network's gateway address, where the Control Panel opens Incus proxy devices ("doorways")
to the system services: `:3001` the UI, `:3002` YouEye ID, `:3003` Pointer inference, `:5432` PostgreSQL
(`getSystemServices` in `control-panel/src/lib/incus/app-network.ts`), and `:3004` Drive for an office app
([drive.md](drive.md#open-with)). For an app with `exec:`, Spine itself listens on `:2375` there
(the Docker API stand-in, [architecture.md](architecture.md#app-doorways)).

**Setup files only:**

| Variable | Value |
|---|---|
| `${vars.<name>…}` | a value saved by an earlier step (`save:`); dotted paths go into it |
| `${item.<field>}` | the current item of a `for_each` step |
| `${item}` | the current item of a `for_each` step whose list holds plain values; from YouEye 0.14.0 |
| `${peer.id}` / `${peer.host}` / `${peer.url}` / `${peer.api_key}` | the connected app, in a connect file (`connect:<app>` or `connect-type:<type>`); not in a link's file |
| `${self.host}` / `${self.url}` / `${self.api_key}` | this app as seen by a peer, in a connect file; not in a link's file |
| `${peer.name}` | the connected app's name, in a connect file; from YouEye 0.6.24 |
| `${peer.public_url}` | `https://<subdomain>.<domain>` of the connected app's web page, in a connect file (absent for an app with no web page: a step that uses it fails, `if: { not_empty: … }` tells); a file that uses it runs again after a domain change; from YouEye 0.6.24 |
| `${peer.page.title}` / `${peer.page.icon}` / `${peer.page.audience}` | the provider's page (`provides[].page`): its title (else the app's name), its icon (`mdi:<name>`, else `mdi:application`) and who sees it (`admins`, the default, or `everyone`), in the file of a `type: page` entry; from YouEye 0.6.24 |
| `${person.sub}` | the person the run makes a key for: their YouEye ID (a UUID), the `sub` of their sign-in, which an app that signs in with YouEye ID keeps as the account's external id; in the files run for one person only (`setup/api-user.yaml`, `setup/notify-user.yaml`); from YouEye 0.11.0 |
| `${person.username}` / `${person.email}` / `${person.name}` | the person's user name, email address (empty when they have none) and display name, in the same two files only; text the person or an admin can change, so only in `body`, `form`, `set` and `if:` (encoded), never in a command, a path, a header or a file; from YouEye 0.11.0 |
| `${vault.<name>}` | a value an earlier run kept in the person's vault entry for the app (a `keep` step `{ into: vault, name: <name>, value: … }`; `key` is the key), in the same two files only; when the person has no entry yet a step that uses it fails, and `if: { not_empty: … }` tells; from YouEye 0.11.0 |

## Where each name may be used

- "always" means every manifest and every `install`, `sso` or `url-change` setup file.
- "Manifest only" names are refused in setup files. Setup files also run later (after an address change, or when
  sign-in is turned on), when there is no gateway token or Pointer key to give them. `${exec.docker_host}` answers the app's main
  container only, never a setup step, and `${opens.wopi_host}` works only in the app's own settings (`env:`, `command:`, `files[].template`).
- A connect file (`connect:<app>`, or `connect-type:<type>` for a `type:` entry) sees only `${app.id}`, `${app.name}`,
  `${app.subdomain}`, `${app.fqdn}`, `${app.url}`, `${secret.*}`, `${self.*}` and `${peer.*}` (plus `vars` and
  `item`). The consumer's address as the peer reaches it is `${self.url}`. It never sees `${input.*}`: the owner's
  values stay with the app they were given to.
- A link's file (`link: true`) runs inside the consumer only: no network path joins the two apps, so it never sees
  `${peer.host}`, `${peer.url}`, `${peer.api_key}` or `${self.*}`, and has no `target: peer` steps. It uses
  `${peer.id}`, `${peer.name}`, `${peer.public_url}` (the address the person's browser opens) and, for `type: page`,
  `${peer.page.*}`.
- `${input.<name>}` works in env, `command`, `files` and every `install`, `sso` or `url-change` setup file, for a
  name the manifest declares under `inputs:`. An input's own `help` may use only `${app.url}`, `${app.fqdn}`,
  `${app.subdomain}`, `${app.name}`, `${platform.domain}` and `${platform.site_name}`.
- `${credential.<id>.username}` works where `${input.<name>}` does (env, `command`, `files`, `install`, `sso` and
  `url-change` setup files, never connect files), for an entry the manifest declares under `credentials:` with that
  `id`.
- `setup/api-user.yaml` (`for: api-user`, a person's own key; [app-manifest.md](app-manifest.md#app-keys)) sees
  what an `install` file sees, plus `${person.*}` and `${vault.*}`. Its run is for one person, so it never keeps an
  app secret.
- `${…}` inside `listing:` and `x-` keys is not checked and never substituted.
- **After the box's address changes**, each app is rendered again as an update renders it: every env value, `command`
  and `files[].template` from the installed manifest, with the box's names as they are now (domain, site name, YouEye
  ID's address) and the app's stored values (`${secret.*}`, `${credential.*}`, `${input.*}`, and the credentials its
  environment holds). A password or other chosen value is never changed, the app's sign-in callbacks and logout
  addresses come from the same values, and an edit to a templated file is replaced, as by every update. Before the
  change moves anything, every app is rendered with the box's names as they are: when one cannot be (a secret its
  templates use that the box cannot read, or an app with a chosen sign-in whose installed manifest cannot be read),
  the change does not start, and nothing it would move changes (an earlier change that stopped in its first stage is
  still put back first, as every new change does). The same check looks at each OCI app's templated files on its
  volumes as an update does before it opens (`checkStoredConfigFolders`): the writer cannot change the mode of a file
  or folder that is already there, so one whose mode is not the manifest's (`mode`, `dir_mode`) refuses the change,
  naming the app and the folder ("the app file in /etc has mode 0600; YouEye writes it with 0644"); put the mode back,
  then change the address. An app whose install record says it is being installed always refuses the change, with or
  without an installed manifest or a chosen sign-in: one whose install is running is named as still being installed
  (try again when it has finished), and one whose install stopped as not finished (finish or remove it). An install
  still on its first steps (its downloads, network and storage come before its install record) refuses the change
  the same way: the app queue's running install, every member of its running bundle and every install the tracker
  follows, read before the apps are listed and again after (so one that ends in between is not missed). An install
  that waits its turn starts only once the change has ended (the queue waits while one runs, and while one is left
  unfinished on disk until the box has settled it).
  Settings says the change did not start and nothing changed, and lists each such app and why among the change's
  steps; `youeye domain set` prints the same, and the Control Panel log has it. A change that stopped half-way is not checked
  first: it goes on, so the box's names, its certificate and the other apps still move, and an app that cannot be
  rendered fails in that change's apps step. When a person runs the change, its steps name the app and why, as above;
  when the box runs it by itself or after Retry, the Control Panel log does. The change then stays unfinished: the
  box runs it again by itself a few times, then waits for Retry in Settings, Network. A declared secret the app uses
  nowhere (one no YouEye wrote, used only by its install setup) is not read and not needed.

## Where the values come from

- `${database.*}`: with `database: postgres` (or `{ postgres: { name, user } }`) it is the shared YouEye PostgreSQL,
  reached at the app network's gateway; name and user default to the app id with `-` → `_`. With
  `{ sidecar: db, … }` it is the app's own sidecar (its host, port 5432). The password is the app's generated
  `db_password` secret in both cases.
- `${sso.*}`: while YouEye ID sign-in is off for the app, the client values (`client_id`, `client_secret`,
  `issuer`, `discovery_url`, `authorize_url`, `logout_url`) are empty strings.
- `${ai.*}`: every value is empty while AI Settings are off for the app, also in an update whose new version adds
  a variable from them, and in a value that holds other text beside them (`--ai.key=${ai.api_key} --port=80`). An
  address change, a changed input or an update renders such a value with AI Settings on from the app's stored key; when
  the box cannot read that key, the change is refused before anything is written. AI turned off after it was on keeps
  the app's key and values.
- The jobs of YouEye AI besides chat (`${ai.image_model}`, `${ai.stt_model}`, `${ai.embedding_model}` and the others
  above): an app gets one when its manifest names the variable and the model group has a model for that job. What it
  was given is kept in its install record (`aiModels`), and every later render takes it from there. It changes only
  when a person installs the app, turns AI on, or presses a button in the app's AI settings; an update, a new
  address, a restore or another model group never changes it. Every app gets a chat model.
  - **Empty** means that the app has no model for the job: leave the setting out or switch the feature off, and don't
    send the empty name. An OCI container does not get a variable with an empty value at all.
  - **`default`** is the first model of that job in the group. The household can choose another one without touching
    the app.
  - **`${ai.embedding_model}`** is the model's own name, because a search index can only be read with the model that
    built it. It stays when the group changes; the app's AI settings say so when it isn't available in the group, and
    offer the group's own.
  - Use them in `env:`, `ai.env:`, a sidecar's `env:` or `files:`, not in `command:`: turning AI on later writes the
    environment and the files again, not the command.
  - An older YouEye AI gives chat only. An app that names one of these variables needs `requires: { youeye: ">=0.14.0" }`.
    An app of the official Market waits with them until that version is on the stable channel.
- A container gets the AI values its own environment names: main's come from `env:` and `ai.env:`, a sidecar's from
  its `env:`. A sidecar that names none does not get the app's key (one that an earlier YouEye gave it is taken out when
  AI is turned on again or gets a new job).
- `${secret.<name>}`: every name used anywhere in the manifest or its setup files is generated once and kept
  across updates and reinstalls (a 32-character password unless `secrets:` says otherwise; for `key` and `hex`
  secrets `length` counts random bytes, see [app-manifest.md](app-manifest.md)).
- `${input.<name>}`: the value the owner gave at install (the install dialog, or `youeye app install <app> --set
  <name>=<value>`), or later in Settings → Apps → the app. It is kept in the app's private folder
  (`/var/lib/youeye/app-<id>/inputs/<name>`, mode 0600) beside its secrets, so updates, backups, restores and kept
  data carry it. A changed value renders env, `command` and files again and restarts the app; setup files are not
  run again. Values are one line, without control characters, at most 4096 bytes (trimmed).
- `${credential.<id>.username}` and a chosen password: an entry with `choose:` lets the owner choose its user name
  and password at install (the install dialog, or `youeye app install <app> --sign-in <id>.username=<name>`), and
  with `change: restart` change them later (Settings → Apps → the app → Default sign-in → Change, or
  `youeye app sign-in`). A chosen password is written to the entry's secret file, so `${secret.<name>}` carries it
  everywhere a generated one would go; a chosen user name is kept in `/var/lib/youeye/app-<id>/sign-in/<id>` (mode
  0600), so updates, backups, restores and kept data carry it. Without a choice the entry's `username` is used. A
  change renders env, `command` and files again and restarts the app; setup files are not run again.
- `${route.<name>.*}`: the address follows the app's subdomain and the box's domain, so a domain change renders it
  again like `${app.url}` ([app-manifest.md](app-manifest.md), "Other web addresses").
- `${exec.docker_host}`: only with an app network (every container app has one); like `${app.network_cidr}` it is
  never rendered empty. What the stand-in answers is in [app-manifest.md](app-manifest.md) (`exec:`).
- `${opens.wopi_host}`: the same gateway, so a reinstall or restore renders it again with the new address. For the
  list of hosts an office app opens documents from ([app-manifest.md](app-manifest.md), "WOPI").
- `${identity.internal_url}`: `http://id.youeye:3002` for an app with a YouEye ID client, otherwise
  `http://<gateway>:3002`.
- `${app.network_cidr}`: the app's lease in the CP's address plan (`ipam.json`, inside the pools of
  `app_network.pools` / `YOUEYE_APP_NETWORK_POOLS`, default `10.76.0.0/16`, or the first of `10.76`–`10.83.0.0/16`
  that overlaps no host or Incus network). Caddy's NIC on the app's bridge has an address in it, so an app that must
  trust its reverse proxy (Navidrome's `ND_REVERSEPROXYWHITELIST`, Nextcloud's `trusted_proxies`) can name this
  network instead of a hard-coded range. Such an app takes the client's address from Caddy's `X-Forwarded-For`: the
  real client from 0.6.17; up to 0.6.16 `127.0.0.1` for every client that comes in through the box's ports 80 and
  443 ([architecture.md](architecture.md#networks), "Client addresses"). An installation keeps its
  lease; a reinstall or restore gets a new one and renders everything again (from YouEye 0.14.0 also the kept config
  files that use it; before, they kept the old network). When the lease is unknown (an app
  without its own bridge, or a lookup that failed) it is never rendered empty: the install, update or render fails
  with `Unresolved variable: ${app.network_cidr}: the app network lease was not found`.
- `${app.proxy_address}`: for an app that trusts its reverse proxy by one exact address (`${app.network_cidr}` also
  covers the app's own containers). A single IPv4 address, no prefix. Give such an app its public address beside it,
  `${app.url}`:

  ```yaml
  requires: { youeye: ">=0.14.0" }
  env:
    TRUSTED_PROXY: ${app.proxy_address}   # e.g. 10.76.0.62
    PUBLIC_ORIGIN: ${app.url}             # e.g. https://notes.sandy-spring.ui.bingo
  ```

  - *Where.* `env:`, `command:`, `files:`, sidecars and `jobs:`. Setup files are refused: a reinstall or restore over
    kept data gets a new address but does not run `setup/install.yaml` again, so a value written there would be old.
  - *When it is made.* Only for an app whose manifest uses it. An install fixes the address before the first value is
    rendered; an update does so before it changes anything, so an installed app may start to use it in an update, and
    then keeps the address Caddy has already.
  - *What fixes it.* Caddy's NIC on the app's bridge gets the address as a reservation in the bridge's DHCP server, so
    no other container gets it, also while Caddy is stopped. The address is recorded on the bridge itself
    (`user.youeye.proxy_address`), so it stays the same through app updates and rollbacks, restarts of the app, Caddy
    and the box, and YouEye updates; the network check that runs every 30 seconds puts it back if it is lost. If
    another container has the address by then, the app is stopped until YouEye has it back: it would trust that
    container. The address goes when the app is removed. A reinstall or restore gets a new network and a new address,
    and renders everything again, the kept config files that use it included.
  - *When it cannot be confirmed* (Caddy does not run, its NIC is on another network, or another container has the
    address), it is never rendered, neither empty nor as a guess. An install is undone and an update leaves the app as
    it is (`proxy-address-unavailable`); both say "… needs the exact address of YouEye's
    reverse proxy on its own network, and it could not be confirmed: …", with what to do. Any other render fails with `Unresolved variable: ${app.proxy_address}: …`.
- **Newer variables.** A box refuses a variable it does not know, so an app that uses one newer than YouEye 0.6.3
  must say `requires: { youeye: ">=<version>" }` (`VARIABLES_SINCE` in `app-format/since.ts`; the Market generator
  refuses the app otherwise). An older box then lists the app from the market index as "Needs YouEye …" and never
  reads its manifest. `${app.network_cidr}` needs `>=0.6.15`, `${app.proxy_address}` `>=0.14.0`, `${exec.docker_host}` `>=0.6.21`,
  `${opens.wopi_host}` `>=0.11.0`. `${route.*}` needs
  `routes:`, whose own row (`>=0.6.24`) covers it.

Old names such as `${secrets.*}`, `${container.ip}`, `${database.dsn}` or camelCase `identity.*`/`ai.*` are not in
the registry, so the validator refuses them like any unknown name.
