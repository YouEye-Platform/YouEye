# Market

How apps get from a market onto a box, and what the Control Panel (CP) does with them afterwards. The published
format of a market, how to build and host one and the "Add to YouEye" links are in
[market-format.md](market-format.md); the app format itself is in [app-manifest.md](app-manifest.md); the `${…}`
variables are in [app-environment.md](app-environment.md); who may open an app is in
[app-admission.md](app-admission.md).

| Piece | Where |
|---|---|
| Official catalog | repository `YE-AppMarket`: `store.yaml`, `catalog.yaml`, `apps/<id>/`, `bundles/<id>/`; published at `https://market.youeye.me` |
| Parser and validator | `control-panel/src/lib/market/app-format/` (`parseApp`, `parseSetup`, compile to the internal model) |
| Format, fetcher, store | `market-format.ts`, `market-fetch.ts`, `market-store.ts` |
| Market reader, sources and consent | `catalog.ts`, `source.ts`, `update-routing.ts`, `direct-apps.ts` (apps added by URL), `file-apps.ts` and `app-file.ts` (apps from a file) |
| Install, update, uninstall | `engine.ts`, `updater.ts`, `uninstaller.ts`, `install-tracker.ts`, `instance-ownership.ts` |
| Setup files and connections | `setup-runner.ts`, `setup-context.ts`, `wire-runner.ts`, `bundle-installer.ts`, `src/lib/bridges/` |
| HTTP API | `control-panel/src/app/api/market/**`, `/api/apps/<id>/{update,control,secrets}`, `/api/suggestions` |
| CLI | `youeye app …` and `youeye market …` in `spine/internal/cmd/app.go`, `market.go` (they call the CP API) |

## Where the apps come from

Every market, the official one included, is a folder of static files at an HTTPS address
([market-format.md](market-format.md)). There are no Market releases, versions or promotions, and the Market is not
a product of the channel index.

- **The official Market** (source id `official`) reads its lane: `https://market.youeye.me/` (`main`, branch `main` of
  the catalog) on every box, or `https://market.youeye.me/dev/` (branch `dev`) when the owner chose it. The lane is the
  box's own setting since 0.6.20: `lane` on the official entry of `market-sources.json`, missing means `main`
  whatever the release channel. Set it with `youeye market official-lane main|dev`, `PATCH /api/market/source`
  `{official_lane}` or "Change…" on the sources page. Before 0.6.20 the lane followed the channel (dev and alpha read
  `/dev/`). Test boxes that test `/dev/` set the lane after updating to 0.6.20.
- **Custom markets** (`kind: url`) are addresses the owner added (see [Markets and consent](#markets-and-consent)).
- **Native apps** are Market apps (0.6.20): index entries of kind `native` whose manifest pins the app's
  `standalone.tar` (`source.package`), in any market, official or custom ([native-apps.md](native-apps.md)). A
  `native` id list an older index still carries is ignored. Pointer is not a Market app: it stays on the box's release
  channel.
- **Apps added by URL** are their own source (`direct:<hash>`; see Installing), and so are **apps from a file**
  (`file:<app id>`; see "Apps from a file").

**What is in the official catalog.** `store.yaml` (the market's name, publisher and homepage), `catalog.yaml`
(`youeye.catalog.v1`: categories and curation (`spotlight`, `collections`)), apps (container and native) in
`apps/<id>/youeye-app.yaml` (`youeye.app.v1`) with `setup/*.yaml`, icon and screenshots, and bundles in
`bundles/<id>/bundle.yaml` (`youeye.bundle.v1`). The generator finds apps and bundles from the folders and checks
every one with the CP's parser; how the official Market is published is in
[market-format.md](market-format.md#the-official-market).

### The store on the box

The box keeps an accepted copy of each market in `/var/lib/youeye/markets/<sourceId>/` (directories 0700, files
0600; `market-store.ts`):

| File | What |
|---|---|
| `state.json` | the accepted state: the market's address, its `sequence` (the floor for that address), the exact bytes of the accepted `market.json` and their SHA-256, its ETag, `accepted_at` |
| `refresh.json` | `checked_at` (last attempt), `refreshed_at` (last success), `error` (why the last attempt failed) |
| `h/index/<sha256>.json` | the accepted index |
| `h/apps/<id>/<sha256>.json` | **every** bundle the index names (the connections route reads every manifest; about 180 KB for the official Market) |
| `h/files/<sha256>.<ext>` | the pictures fetched so far (at most 512 MiB per market) |
| `attempt-<pid>-<random>/` | the bundles a running refresh has fetched; removed when the refresh ends |

- **Accepting** a new state: `market.json` (sent with `If-None-Match`; a `304` costs nothing) → refuse a `sequence`
  more than a day ahead of the box's clock or below the floor of the same address
  ([market-format.md](market-format.md#rules-that-keep-every-box-working)) → the index (size and SHA-256) → each
  bundle not already in the store (size and SHA-256, four at a time over one connection pool) into the attempt's
  own directory → the commit, under a lock per source: the fetched files move under `h/`, then `state.json` last,
  in one rename → remove hashed files the new state no longer names. Until that rename the store holds the old
  state, after it the new one. Nothing under `h/` changes before the commit, so after a failed attempt `h/` holds
  only what the accepted state names (nothing when there is none). An attempt directory older than 10 minutes that
  no running refresh owns (a process that ended under it) is removed by the next refresh.
- **From the offline installer** (`market-offline.ts`): a box set up from the
  [offline installer](install.md#the-offline-installer) carries the official Market as it was when the installer was
  made. While the box's copy of the official Market is empty and market.youeye.me gives no answer at all (no name
  lookup, no connection; an HTTP answer is always the Market's own), each file the refresh needs is read from those
  files instead, and accepted the usual way (every hash, the sequence floor). Pictures the store lacks come from them
  the same way. The first refresh with internet replaces the copy with the Market's newer state; any other market, and
  every refresh once the box holds a copy, reads only the network. The native apps' image files come from the
  installer's files too (the release cache), so they install offline.
- **One refresh at a time** per source id **and** address. One refresh ends within 3 minutes
  (`MARKET_REFRESH_DEADLINE_MS`), successful or not. A refresh whose source was removed, or whose source id now
  names another address, commits nothing. Removing a source stops its running refresh and waits for it (5 s at
  most) before its store is deleted.
- **Reading** checks every stored file against its hash once per accepted state. A damaged file is fetched again by
  the next refresh.
- **When a market is asked.** At most once per source every 5 minutes plus 0–10 % jitter, in the background, and
  whenever something asks for a fresh answer: "Check for updates" (`youeye app check-updates`, also the 6-hourly
  check), Refresh on the sources page (`youeye market refresh`), adding, accepting or editing a source, and an app
  update (which refreshes only that app's source first). A reader waits for the network only then, or when the
  store is still empty, and for 20 s at most (`MARKET_READER_WAIT_MS`; for an empty store counted from the start of
  the refresh). Then it gets the store, or the message "The market is still being read; this box keeps reading it
  in the background", and the refresh goes on to its deadline. A failing first read is retried 30 s after the end of
  the failed attempt at the earliest; after a failed attempt that took longer than 20 s, an empty store is read
  again in the background only, so a market that never answers costs readers one wait, not one per page. The 30 s
  rule holds across a Control Panel restart too (counted from `checked_at` in `refresh.json`). An attempt dated
  in the future (made while the box's clock was ahead, since corrected) counts as never made: the market is
  asked at the next read. Market
  pages, `/api/apps/unified` and `/api/ui-bridge/apps` read the store.
- **One hiccup.** A name lookup that fails, a connection that is reset and a TLS handshake that breaks off are tried
  again after 1 s, then 3 s, within the refresh's own deadline (`market-fetch.ts`; since 0.10.0; before, one hiccup
  failed the refresh until it was asked again). A certificate that does not match or is not trusted, a timeout, an
  HTTP answer and a file that fails its check are never tried again.
- **Offline or broken.** A market that cannot be reached, is not valid, is too slow, or offers a lower or
  future-dated `sequence` keeps its accepted state: the Market keeps listing it, and the failure is recorded in
  `refresh.json`, shown on the sources page ("Last refreshed …" and the error) and by `youeye market list`. A store
  that cannot be read at all never breaks the source list: that source is listed with `market: null` and the reason
  in `refresh_error`, so it can still be turned off or removed.
- **Address changes.** When a source's address changes (the official Market after a lane change, a custom
  market whose address was edited), the store's state no longer counts for it; the next successful accept starts a
  new `sequence` floor and replaces the store. A removed source's store is deleted. The read schedule and the running
  read belong to the address too (for the official Market, its lane's as configured now): after a lane switch the
  next reader reads the new lane at once, never joins a read of the old lane still running, and a read of the old
  lane that ends later commits nothing. `youeye market official-lane` (`PATCH /api/market/source`
  `{official_lane}`) waits for the new lane's first read (20 s at most), so an install right after it finds its
  apps; a read that fails leaves the lane set, and the CLI prints why (`refresh_error`). Before 0.6.24 an install
  right after a switch failed with "The market has not been read yet" until the old lane's five minutes were over.
- **Files of the old catalog.** Once the official store has an accepted index, the CP deletes
  `/var/lib/youeye/market-releases/` and `/var/lib/youeye/catalog-cache.json`, which boxes up to 0.6.10 used.

**What an install records** (install metadata and the installed-apps record): `catalogKey` `<sourceId>:app:<id>`;
`manifestPath` `apps/<id>/youeye-app.yaml`; `manifestRepo` the market's address; `manifestBranch` the market's
commit; `manifestDigest` the frozen digest; `sourceRepoUrl` the market address for a custom market (none for the
official Market).

### What the Market shows

- **A store.** The Market home has search and category chips (and "Added by address" for apps added by URL, all of
  them), then **Trending**: up to eight apps by the market's popularity trend (its score until it knows the trend;
  native apps left out; the official Market's apps before other markets', whose numbers are on their own scale), each
  a large card with its first screenshot (its icon when it has none), one line and one fact
  ("121K stars · rising fast"; "rising fast" only from real 90-day star growth). A market without popularity numbers
  shows no Trending. Then one section per category: first its own trending apps as large cards (about a third of
  its apps, one to three, by the same trend), then the rest of its apps as icons: icon, name, one line and **Get**
  (the app's page with its install dialog open, `?install=1`) or **Open** (an installed app, in a new tab), in up to
  three stacked lines that scroll sideways, ordered by the popularity score (apps without one after the others, by
  name; a category without numbers is icons only). After the first two categories come the apps built for YouEye
  (the catalog's `spotlight`), the bundles and the catalog's `collections`, then the other categories. Empty
  categories are left out; "See all N", a chip or a search shows the full grid (`?category=`, `?q=`). Rows scroll to
  the item that takes keyboard focus and have back and forward buttons where a mouse cannot swipe (by the heading for
  icons, on the pictures for cards). An app's page has its one action in the header (Install; Open and Manage in
  Settings once installed), its facts, screenshots, what installing it adds, the apps it works with and the bundles
  that add to it ([Connections and bundles](#connections-and-bundles)), and links. The install dialog asks where
  (address) and who (sign-in, access) first, then, for an administrator, what to connect it to ("Connect to", see
  [Connections at install](#connections-and-bundles)), folds the rest and
  keeps Install in view. Everything that changes an installed app (update source, manifest sync, default sign-in,
  uninstall) is on its page in Settings → Apps ([control-panel.md](control-panel.md#settings-pages)).
- **One card per app.** The Market home shows one entry per id, the official Market's first. An app's page lists the
  other enabled markets (and apps added by URL) that carry the same id ("Also available from …", with their
  version). For an installed app, Settings → Apps → the app → Updates says where it takes its updates from
  ("Updates from: …") with **Change**: the guarded source switch below. Nothing switches by itself. `GET /api/market/app/<id>[?source=<id>]` answers
  `{app, variants, installed, worksWith, packs}`: `app` is the app in the named market (else the first enabled market that has it),
  `variants` the other markets' entries, `installed` the source the install recorded (id, name, address, version,
  `updateBlocked`), or null.
- **Needs a newer YouEye.** An index entry whose `requires.youeye` is above the box, or whose `kind` this box does
  not know, is listed from the index alone with "Needs YouEye X.Y.Z or newer" (or "Needs a newer YouEye")
  instead of Install (`MarketApp.installBlocked`, `needsYouEye`); its bundle is never parsed. Install and switch
  answer 409 `{error, code: "requires-newer-youeye", needsYouEye}`. **A manifest newer than the build:** when the
  strict parse refuses the manifest of an entry whose `requires.youeye` names the box's own line (a pre-release box,
  and a field a later build of the line adds), the app is listed, installed, updated and switched the same way, with
  "This app needs a newer build of YouEye X.Y.Z than this box runs (X.Y.Z-dev.N)." and `needsYouEye` the line; the
  parser's own reason goes to the log once (`held back for a newer build of YouEye …`). Only on a pre-release box
  (`-dev.N`, `-alpha.N`, `-beta.N`): a box with the line's final release has no later build of its line. The line
  decides, never the label (builds are promoted without rebuilding). Since 0.6.22; before, such an app was left out. Any other entry this
  box should understand but whose manifest fails the strict parse (no `requires`, one below the box's line, or a final release) is left
  out with the parser's own reason on the Market page and in the log; so is an entry whose bundle holds another app's
  manifest (the id is checked on every read, also of a cached manifest).
- **Listing.** Cards of apps that are not from the official Market show the source's name ("Added" for an app added
  by URL). A bundle id found in several markets is shown once, the official Market's first.
- **Popularity.** A market may give each app a popularity score and trend and the public numbers behind them
  ([market-format.md](market-format.md#popularity)); the catalog APIs pass them on as `MarketApp.popularity`
  (`score`, `trend`, `stars`, `forge`, `starsGained90d`, `pulls`, `pullsSource`, `lastRelease`, `archived`). The
  category shelves, a category, the whole list without a search and an app page's "More in …" are in score order,
  highest first: the official Market's apps, then other markets' apps (a score ranks an app among its own market's
  apps only, so two markets' scores are not one scale); apps without a score (native apps, apps added by URL, markets
  without popularity) follow by name, and equal scores go by name. Search results stay in name order. An app page states the numbers in words under its name
  ("93K stars on GitHub · 810M downloads · last release 3 days ago", "repository archived"), never the score. The box
  never asks a forge or a registry: everything comes from the market's index.
- **Who may read it.** Any signed-in user, standard users included, may read the Market APIs: `GET /api/market`,
  `/api/market/catalog`, `/api/market/app/<id>` (and its `connections`), `/api/market/status`,
  `/api/market/install-status`, `/api/market/providers`, `/api/market/updates` and `/api/market/validate-subdomain`.
  Everything that changes the box stays admin-only: install, update, uninstall, recovery, sources, sign-in and access
  settings, AI Settings, credentials, and starting a version check (`POST /api/market/updates`,
  `POST /api/apps/check-updates`, which read every market again). So does `POST /api/market/validate`: it changes
  nothing, but its image check makes the box reach any registry a manifest names. The Market
  pages (`/market`) are for admins: a standard user who opens them is sent to Settings, so no Install button is shown
  that would fail. `tests/route-auth.spec.ts` lists every handler that a standard user may call; every other one checks for an admin.

## Markets and consent

**The rule** (`source.ts`). Wherever no source is named, the official Market is used; a custom market is used only
after the owner accepted it, and an app added by URL only with its own confirmation. An installed app stays with
the source it was installed from: nothing moves it to another source by itself.

**Custom markets** are listed in `/var/lib/youeye/market-sources.json` and managed on Market → Sources
(`/market/sources`). Adding one previews it first: the market's own name and publisher (shown as its words), its
commit and date, its number of apps and how many run setup steps. Without a name from the owner a custom market is
named by its host. The sources page shows, per market, its address, commit and date, the last refresh and its
error, Refresh now, and Accept for a market that is not accepted.

- **Acceptance.** A custom market carries `accepted_at`, which only the CP sets: when it is added with the trust
  tick (`acceptRisk: true`), or by the accept call. Changing its address clears it.
- **Not accepted.** Its apps and bundles are still listed, marked `sourceNotAccepted` ("Not accepted"), but they are
  never installed, updated or switched to, and its pictures are not served.
- **Turned off or missing.** A source that is turned off or no longer configured is never used. With the official
  Market turned off, an install that names no source is refused.
- **Source ids.** `official` and `direct` (the prefix of apps added by URL) are reserved. Without an `id` a market
  gets the first `custom-N` (from 1) that no source has and no installed app records. A chosen id that an installed
  app records for another address is refused (400). Two sources with the same address are refused.
- **Official lanes.** `https://market.youeye.me/` and `https://market.youeye.me/dev/` are never a custom market:
  adding one or re-pointing a market at one is refused (400, "This is the official YouEye Market; your YouEye
  already follows it") before anything is fetched ([market-format.md](market-format.md#the-official-market)).
- **Writes.** Every change to `market-sources.json` runs on one write chain per CP process, shared by the API routes
  and the background jobs, and reads the file inside it, so no write reverts another.

**Git sources are gone.** Boxes up to 0.6.10 could add a Git repository read as raw files. Such an entry
(`repo_url`) is removed from the list the first time 0.6.11 reads it and remembered under `removed_sources` in the
same file; the sources page and `youeye market list` name them until the owner dismisses the note. Apps installed
from one keep running; their update check says "no update source" (`source-unavailable`) and offers nothing. To
take updates again, add the market's address (if its publisher has one), which gives it a new id, then choose
**Change** on each app's page in Settings → Apps (Updates), or run `youeye app source <app> <market id>`.

| Call | Does |
|---|---|
| `GET /api/market/source` | `{ sources, removed_sources }`. Each source: `id, name, kind, url, enabled, priority, accepted_at`, `lane` (the official Market only: `main` or `dev`; absent means `main`), `address` (where its copy was read from; the official Market's lane), `market` (`{address, name, publisher, homepage?, commit?, sequence, sequence_date, apps, apps_with_setup, native, bundles}`, null while the box has no copy or cannot read it), `accepted_market_at`, `refreshed_at`, `checked_at`, `refresh_error`. `apps` counts every app; `native` counts those of kind `native`, in any market; `sequence_date` is an empty string when `sequence` is no time |
| `POST /api/market/source` | `{ url, name?, id?, acceptRisk: true }` reads the market first (an address that is not a market adds nothing, 400), then adds it, accepted, and waits for its first copy. Both share one 20 s wait (`MARKET_READER_WAIT_MS`), so the answer comes within 20 s (since 0.10.0; before, up to 20 s each, about 40 s): a larger or slower market is read on in the background, so the new source may answer with `market: null` and "still being read". Without `acceptRisk: true` the answer is 400 `source-not-accepted` |
| `PATCH /api/market/source` | `{ active_sources: [{id, name?, url?, enabled?, priority?}] }` turns markets on or off, renames, reorders, re-points and removes them; it cannot add one or set `accepted_at`, and a changed `url` clears it. `{ dismiss_removed_sources: true }` clears the note about removed git sources; `{ official_lane: "main" | "dev" }` sets the official Market's lane (`youeye market official-lane`) and answers after the new lane's first read (20 s at most; a failed read leaves the lane set, with the reason in `refresh_error`) |
| `POST /api/market/source/accept` | `{ id }` accepts an existing custom market (404 when there is none) |
| `POST /api/market/source/refresh` | `{ id? }` asks that market (or every enabled one) now and waits up to 20 s: `{ results: [{id, ok, sequence?, commit?, error?}], sources, removed_sources }`. A market not done by then is `ok: false` with "The market is still being read; …", and the box reads on in the background |
| `POST /api/market/add/preview` | `?market=<address>` or `?app=<manifest URL>`, no body: what an "Add to YouEye" link would add; writes nothing; public addresses only; at most two at once (429 otherwise) ([market-format.md](market-format.md#add-to-youeye-links)) |
| `POST /api/market/source/preview` | `{ url, homeNetworkAddress? }`: what the market the owner typed on Sources says about itself; writes nothing; at most two at once (429 otherwise) |

All of them need an admin: a session (with the CSRF token for `POST` and `PATCH`) or the CLI token.

**CLI** (`spine/internal/cmd/market.go`):

| Command | Does |
|---|---|
| `youeye market list` | every market: ID, NAME, ADDRESS, MARKET SAYS (its own name and publisher), COMMIT, DATE, APPS, ENABLED, ACCEPTED, LAST REFRESH; then each failed refresh with its reason, and removed git sources |
| `youeye market add <address> --i-trust-this-market [--name <name>] [--home-network]` | add and accept a market (refused without the trust flag); `--home-network`: the market is on a server in the owner's home or VPN (see below) |
| `youeye market remove <id>` | remove a custom market (the official one cannot be removed); its apps keep running without updates |
| `youeye market accept <id>` | accept a market that lost its acceptance |
| `youeye market refresh [id]` | ask one or every market now; exits 1 when one failed |
| `youeye market search <text>` | apps of all markets, with their market and a note (needs a newer YouEye, market not accepted) |
| `youeye market info <app id> [--source <id>]` | one app: market, address, version, what blocks it; for an installed app "Installed" (version, the market it takes updates from, its address) and, when updates are blocked, "Updates" with the reason. An unknown `--source` says `there is no market "<id>" (see youeye market list)`, or that the market is turned off |

`youeye app install <id> --source <market id>` installs from a named market. `youeye app source <app> <market id>`
points an installed app at a market that has the same app (the page's **Change**; the market must be accepted;
nothing changes until the app's next update). `youeye app check-updates` lists the apps whose check is blocked,
with the reason, after the updates it found. `youeye market refresh` says for each market whether it was
updated or is up to date. `youeye market source …` and
`youeye market repo …` no longer exist. `youeye market …` and
`youeye app list|info|install|update|check-updates|source|remove|start|stop|restart` remove control characters and
terminal escape sequences from the text a market or the Control Panel sends before they print it.
`youeye app credentials` prints a user name or password exactly as it must be typed; one that holds such
characters is printed quoted, with them visible.

**Apps added by URL.** A single app can be added by its `youeye-app.yaml` URL; it is listed as "Added" with a
`direct:<hash>` source id and is its own source (see Installing). It needs `acceptUnverifiedPublisher: true`, and
`allowSetup: true` when it has setup files, on every install and switch; an update asks again when its setup files
changed. A repository address (`https://<host>/<owner>/<repo>`) is read as `youeye-app.yaml` on its `main` branch
(from `raw.githubusercontent.com` for GitHub); any other URL, including any address of a `.yaml`/`.yml` file, is
used as given.

<a id="apps-from-a-file"></a>
**Apps from a file.** An app handed over as a `.youeye-app` file ([app-manifest.md](app-manifest.md#an-app-as-a-file-youeye-app))
is installed from Market → Sources → "Install from a file" (admins), or with
`youeye app install-file <path> --i-trust-this-file [--allow-setup] [--allow-folders] [--set name=value …] [--port …] [--public-access]`.
For a file without setup steps, `youeye app install <id> --source file:<id> --i-trust-this-publisher` uses the saved copy.
When it has setup steps, run `youeye app install-file <path> --i-trust-this-file --allow-setup` to approve them.

- **Upload** (`POST /api/market/app-file/upload?name=<file name>`, the file as the raw body with `Content-Length`):
  the body is written to `/var/lib/youeye/cache/app-files/<token>/` as it arrives, never held in memory. The route
  is left out of the Control Panel's proxy (which would hold a body in memory and cut it at 10 MB) and checks
  itself: an admin with the CSRF token on this origin, or the CLI token. 411 without a length, 413 over the limit
  (1 GiB of image plus 16 MiB, checked before and while it arrives), 507 when the data disk lacks three times its
  size plus 256 MiB, 422 with the reason for a file that is not a valid app file, whose manifest is not valid
  (`errors`), or whose image is not the one its manifest names (`code: image-mismatch`, a tampered image). A slow
  link is fine: the Control Panel's server lets a request body arrive for up to 3 hours (Node's own bound is 5
  minutes), and the route ends an upload when nothing arrives for 2 minutes (422, "add the file again"). An upload
  still arriving is never swept: the hour counts from the last byte written.
- **What the owner sees** (the answer: `token`, `fileName`, `mode` install|update, `installedVersion`, `app`
  with its images, `setups`): the app, its version, its images and setup files, and that YouEye checked the file
  but cannot tell who made it.
- **Add** (`POST /api/market/app-file/<token>` `{ allowSetup }`; 403 `setup-not-allowed` when it has setup files and
  no `allowSetup`): the image is copied out of the file and loaded by Spine's image loader (`invalid_archive`,
  `digest_mismatch`, `no_space` refusals become a plain sentence), the app is saved in
  `state/file-market-apps.json` under the source `file:<app id>` ("From a file"), with its manifest, setup files,
  icon and the image's digest, SHA-256 and size; the upload is removed whatever happened. `DELETE` on the same path
  discards an upload; one left alone is removed after an hour. The answer's `href` is the app's page.
- **Install** is the ordinary `POST /api/market/install` with `sourceId: "file:<id>"` and the consent of an app added
  by URL (`acceptUnverifiedPublisher`, `allowSetup`). The image is the loaded one: every container and job that runs
  it takes it from the image store (`imageFile` with a `file:` address), never from a registry; a box that lost it
  says to add the file again. The app's icon is the picture the file carried.
- **Update.** A newer file of the same app replaces its entry, and its version is offered as an ordinary update
  (`POST /api/apps/<id>/update`, with its rollback; the update check and automatic updates read the entry like a
  market). `install-file` runs that update at once. A file whose version is not newer than the installed one is
  refused (409 `not-newer`), and so is a file of an app installed from a market or an address (409 `other-source`)
  until its source is moved: `youeye app source <id> file` (`PATCH /api/market/app/<id>/source`
  `{ sourceId: "file" }`), after which nothing is offered until a file is added. The entry keeps the digests of a
  few earlier files, so a GPU switch or a rollback of an app from a file never asks a registry for them.
- **Kept.** The image pruning keeps the image of every listed app from a file (installed or not yet); removing the
  entry (`DELETE /api/market/direct/file:<id>`, refused while it is installed from there) lets it go. A backup holds
  the app's runtime image like any app's, and a restore takes it from the backup. The core backup holds the list of
  apps from a file (`fileApps`, see [Backups](#backups)), so after a full restore each keeps its page and its source.

**On the owner's home network.** A market or an app added by URL is read from public servers only, unless the owner
types its address and ticks "This is on my home network" (Sources; the install-from-URL dialog; `--home-network` on
`youeye market add` and `youeye app install --url`; `homeNetworkAddress: true` in `POST /api/market/source`,
`POST /api/market/source/preview`, `validate-url` and `install-url`, which needs an admin with the CSRF token or the
CLI token). It may then be on a private home or VPN address, never on loopback, link-local, cloud metadata,
multicast or reserved addresses, the box's own addresses, or the networks of the box's containers and apps (read
from Incus on each fetch; a box that cannot read them refuses). The source remembers it (`home_network_address` on
a market, `homeNetworkAddress` on a `direct:` entry; both kept by backups and restores), so refreshes, installs and
updates read it the same way; Sources shows "Home network" on such a market, `youeye market list` adds
"(home network)" to its address, and an app's page says its files come from the home network. A changed market
address drops the mark. Records from before it existed, and everything added by an "Add to YouEye" link or its
preview (`/api/market/add/preview`), are public-only whatever the request says.

**Refusals.** A refusal for lack of consent (`MarketSourceConsentError`) answers `{ error, code, setups? }`:

| `code` | When | HTTP |
|---|---|---|
| `source-unavailable` | the named source is turned off or not configured, or a `direct:` id where a Market source is needed | 400 (install, bundle, switch); 403 (update) |
| `source-not-accepted` | a custom market without `accepted_at` | 403 |
| `publisher-not-trusted` | an app added by URL without `acceptUnverifiedPublisher: true` | 403 (install, switch) |
| `setup-not-allowed` | an app added by URL with setup files, without `allowSetup: true`; `setups` lists them | 403 (install, switch); 400 (`install-url`) |
| `setup-changed` | an update of an app added by URL whose setup files changed, without `allowSetup: true` | 409 JSON with `setups`, or an SSE `failed` event with `code` and `setups` |
| `folders-widened` | an update to a version that wants more of the household folders, without `allowFolders: true`; `householdFolders` lists what it would newly see or change, and `manifestDigest` names the manifest it was read from | 409 JSON, or an SSE `failed` event with `code`, `householdFolders` and `manifestDigest` |
| `folders-refused` | an update to a version whose household folders this box can't give ([Household folders](#household-folders)); `allowFolders` does not change it; `householdRefusals` holds the reasons as codes with names | 409 JSON, or an SSE `failed` event with `code` and `householdRefusals` |
| `source-changed` | an update of an app whose source id now names another market address than the app recorded | 403 JSON, or an SSE `failed` event with `code` |
| `draft-needs-request` | an update of an app installed from a draft without the draft's digest (`expectManifestDigest`; an AI agent's request the person allowed sends it): a plain Update, the nightly updates | 409 JSON, or an SSE `failed` event with `code` |
| `app_changed` | an install or update queued for one manifest (`expectManifestDigest` on the update; an AI agent's request the person allowed, [youeye-api.md](youeye-api.md#waiting-for-the-person)) whose source gives another by the job's turn: nothing changes | the job ends failed with the code |

On the SSE update routes a `source-not-accepted` or `source-unavailable` update ends with a `failed` event whose
message names the cause. An update whose new version needs a newer YouEye fails with `requires-newer-youeye` and
"Update YouEye in Settings, then update the app."

**Why an installed app gets no updates.** The update check stores the reason on the installed-app record
(`/var/lib/youeye/state/installed-apps.json`) as `updateBlocked: { code, message }`, offers nothing, and clears any
stale offer. Settings → Apps (the list and the app's Updates section) and the dashboard's Apps panel show it:

| `updateBlocked.code` | Meaning | Remedy |
|---|---|---|
| `source-unavailable` | "No update source": its market is no longer on the box (removed, or a git source) or is turned off | turn it on, or add a market that has the app and choose Change |
| `source-not-accepted` | its custom market is not accepted | `youeye market accept <id>` or Accept on the sources page |
| `source-changed` | its source id now names another address than the app recorded | Change in Settings → Apps → the app → Updates, if you want its updates from there |
| `requires-newer-youeye` | the market's new version needs a newer YouEye | update YouEye; the offer then appears |
| `draft-needs-request` | a newer draft of an app installed from a draft was saved (an admin's AI agent, [youeye-api.md](youeye-api.md#drafts)): nothing offers it, the nightly updates skip it, and a plain Update is refused (409, nothing changes) | the agent's `update_app` asks the person; Allow in Settings → Keys and access installs that draft |

**The source changed.** An app records the market address of its source at install (custom markets only). A source
id can come to name another address: a removed market's id taken again, or a market's address edited. The app
follows the address it recorded, never just the id: its update is refused with `source-changed` (the message names
both addresses) and the update check stores `updateBlocked` as above. The official Market's address is its lane's,
is not recorded per app and is never "changed": after a lane change apps compare their versions with the new lane. The remedy is an explicit switch on the app's page in Settings → Apps
(`PATCH /api/market/app/<id>/source`), which records the new address.

**What can install, update or re-point an app, and how it is guarded**

| Path | Source it reads | Guard |
|---|---|---|
| Install: `POST /api/market/install`, `youeye app install <id> [--source <id>]` | the named `sourceId`, else the official Market | the rule above; source, catalog key and manifest fields are set by the CP, never taken from the client |
| Install by URL: `POST /api/market/install-url`, `youeye app install --url` | the URL | `acceptUnverifiedPublisher`, plus `allowSetup` when it has setup files |
| Add to the Market by URL: `POST /api/market/validate-url` `{ manifestUrl, addToMarket: true, allowSetup? }` (also from an "Add to YouEye" link) | the URL | `allowSetup` when it has setup files; the install from the "Added" entry asks again |
| Add from a file: `POST /api/market/app-file/upload`, then `POST /api/market/app-file/<token>`; `youeye app install-file` | the file | admin with CSRF token and this origin (the upload checks them itself), or the CLI token; `allowSetup` when it has setup files; the install from the "From a file" entry asks for `acceptUnverifiedPublisher` like an Added app; `--i-trust-this-file` in the CLI |
| Add a market: `POST /api/market/source` (sources page, `youeye market add`, an "Add to YouEye" link) | the address | admin with CSRF token; `acceptRisk: true`; the market is read first |
| Bundle install: `POST /api/market/bundles/<id>/install[?source=<id>]` | the bundle's market, else the official Market | the rule above; every member installs from that market and is recorded with it |
| App update: `POST /api/apps/<id>/update`, `POST /api/market/update`, `POST /settings/api/apps/<id>/update` (all `updateMarketApp`) | the app's recorded source, else the official Market | the rule above; `source-changed` when the source id now names another address; an app added by URL: `setup-changed` without `allowSetup` |
| Update check (every 6 hours plus jitter, `youeye app check-updates`) | the app's recorded source, else the official Market | a refused or missing source gives no offer and `updateBlocked`; a changed address gives no offer and `updateBlocked` (`source-changed`); it writes a source into an app only when it is the recorded one or the official one |
| Source switch ("Change"): `PATCH /api/market/app/<id>/source` `{ sourceId, acceptUnverifiedPublisher?, allowSetup? }` | the named source | admin with CSRF token; the rule above; 409 `requires-newer-youeye` when that market's version needs a newer YouEye. The whole switch holds the platform lifecycle (a Control Panel restart waits for it); the source is resolved first, and the record is then changed inside the app's lifecycle lock: 409 `operation_in_progress` when the app is busy (after a 30 s wait), 409 `recovery_required` when it has an unfinished update. Only the source identity changes (id, name, market address): the installed copy and its digest stay until the next update. What the old source offered, or why it offered nothing (`updateBlocked`), goes with it, and the app is checked against the new source before the answer: 5 seconds at most, then the switch answers with `checking: true` and the check goes on by itself |
| Restore, independent copy | none | a restore rebuilds the app from its backed-up frozen manifest; a copy reads no source |

## Core containers are not Market apps

Caddy, PostgreSQL and Pi-hole run images pinned by digest in the Control Panel
(`control-panel/src/lib/infrastructure/system-images.ts`). They change only with a System release and are never
read from any market, official or custom; first deployment does not need the Market. With automatic YouEye
updates on, each follows its new pin the next night ([The System's parts at night](#the-systems-parts-at-night));
otherwise an admin updates it from Settings → System (or Settings → Apps), with a maintenance acknowledgement, onto
the pinned image ([control-panel.md](control-panel.md#updates)). The catalog has no `system/` files.

## Pictures

`GET /api/market/image?source=<source id>&file=<h/files/<sha256>.<ext>>` on the Control Panel
(`control-panel/src/app/api/market/image/route.ts`) serves app icons and screenshots. It needs no sign-in, so it
serves only what the owner already chose to read:

- Only a picture path that the accepted index or a stored bundle of an **enabled** market names, and for a custom
  market only once it is accepted. Anything else (another path, an unknown, disabled or unaccepted source, a URL) is
  404 and causes no outbound request.
- A named picture is read from the store; the first time it is fetched from the market's own address (5 MiB limit,
  checked against the hash in its path, one fetch shared by simultaneous requests) and kept. A named picture that
  cannot be fetched is 502, and the failure is remembered for 60 s.
- The box fetches at most 4 pictures from markets at once, 3 of them from one market, so requests for many pictures
  it does not hold yet cannot fill its memory. A request beyond that waits for a place, 20 s at most and with at
  most 200 waiting; then it is answered 503 with `Retry-After: 5`. That is not a failure of the picture and is not
  remembered.
- A stored picture is read (and checked against its hash) a few at a time too, in a pool of its own so it never
  waits behind a slow market: 8 at once, a 5 s wait for a place, then 503 with `Retry-After: 5` (since 0.10.0;
  before, every request read its picture at once).
- The type comes from the file extension (PNG, JPEG, WebP, GIF or SVG). The path names the content, so the answer is
  `Cache-Control: public, max-age=31536000, immutable`.
- Every answer carries `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` and
  `X-Content-Type-Options: nosniff`, so an SVG opened directly cannot run script. The proxy
  (`control-panel/src/proxy.ts`) sets the same policy for this path, because a policy set in the proxy replaces a
  route's own.

The dashboard has no image route of its own. An installed app's dashboard icon is inlined as a data URI at install,
read from the store of the market it is installed from (`app-icon.ts`); anything else falls back to the listing's
Lucide icon name. After that the dashboard follows the Market (`app-icons-sync.ts`): at the Control Panel's start, after
a refresh that changed them and after an install, every installed app's icon and its icon for dark mode (`icon_dark`)
go to the dashboard, `POST /api/v1/apps/icons` (the bridge token only; many big pictures in several calls), which writes
only what changed. An app from a file or a link, one with an icon the admin chose at its install, and one its market no
longer lists keep their icon. Installs before 0.13.0 did not record that choice, so those apps get their market's icon.
Drive's config gets both icons too (`icon`, `icon_dark` in `apps` and `handlers`). How icons are drawn:
[home.md](home.md#app-icons).

## Installs and updates wait in one queue

App installs, updates and bundle installs take turns: one runs at a time and the others wait, in the order they were
asked for (`lib/market/app-queue.ts`). Since 0.9.0; before, a second install or update started while one ran waited up
to 30 s for the lifecycle lock and then failed with `operation_in_progress`.

- **Asking.** A route checks the request as before (admin, CSRF, the source, consent, inputs, ports) and refuses at
  once what it would refuse; what it accepts becomes a job and is answered straight away. A stream (`POST
  /api/market/install`, `/api/market/install-url`, `/api/market/bundles/<id>/install`, `POST /api/market/update`,
  `POST /api/apps/<id>/update`) first sends the job's place, `queued` with "Waiting, after `<app>`" (or "Waiting for
  a backup or restore to finish", "Waiting for the System update to finish"), again whenever it moves up, then the
  job's own progress once it runs. The dashboard's JSON update (`POST /settings/api/apps/<id>/update`) answers 202
  `{ status: "queued", job }` and the dashboard follows the job in the queue. A second install of an app whose install
  already waits or runs is refused with 409 `install-queued` (`jobId` names it); the same update asked twice joins
  the waiting one.
- **Its turn.** At its turn the job is checked again against the box as it is then (the app still installed for an
  update, no unfinished update; for an install the market and the manifest again, the box's address now, and that
  whoever asked is still an administrator) and runs as an install or update always has. A job holds the platform
  lifecycle only while it runs, never while it waits, and the next one starts 2 s after the last ended, so a System
  update or a Control Panel restart (which only tries the locks, once a second) gets in between two jobs. While a
  backup or a restore runs, the queue waits for it; so it does while the box's address changes (a job started then
  would read the old names: an install its domain at its start) and while a change is left unfinished on disk (its
  journal in phase `applying`, after a power cut or a crash: the box puts the old address back or runs the change
  again once it has finished starting, and the queue starts before that; a change the box no longer runs by itself
  holds the queue until the owner runs it again: Retry in Settings → Network, or the same address applied again
  when the change kept no request; docs/control-panel.md). A change that
  finished and waits for its Control Panel restart, or a journal that cannot be read, does not hold the queue. A new
  address change is refused while an install or a bundle runs (one that stopped half-way is not checked again and
  goes on: docs/app-environment.md).
- **Seeing it.** `GET /api/market/queue` (admins) lists every job that waits or runs, and those that ended in the
  last hour, with each waiting job's place (`position`, `after`), `blockedBy` (`backup`, `system`, `address`, or
  `starting`: the next install waits for Pi-hole right after a boot) and a running
  job's progress. Settings → Apps, the Market's app page and cards and the dashboard's Apps panel read it, so a page
  opened later shows the same: "Waiting, after Immich" with Cancel, or "Updating Immich… 40%". A dropped stream does
  not stop the job.
- **Cancel.** `DELETE /api/market/queue/<job>` (admins, CSRF): a waiting job ends `cancelled` and never starts
  (200); a running install is cancelled as before, removing what it made (202); a running update is not
  cancellable (409, its own rollback is the way back), nor a job that has ended (409). While an app is removed,
  stopped or started, its own waiting install or update (for a removal, a bundle with the app too) keeps its place
  but does not start; once the action worked it is cancelled and the answer says so (`cancelledJobs`), and when it
  failed or was refused it carries on. A start or stop leaves a bundle with the app alone. Restarting an app cancels
  nothing.
- **A Control Panel restart.** Jobs live in `/var/lib/youeye/state/app-queue` (one 0600 file each; values the owner
  typed, such as an API key, stay in the file only while the job waits or runs; a file that can't be read is removed,
  said in the log). A job that was running when the
  Control Panel stopped ends `failed` (`interrupted`): an update's journal recovers it as before, an install's
  leftovers are removed, and the job says so. An update that was finished and only waited until its app answers ends
  `done`, with its operation's id. A person's waiting jobs carry on in their order after the restart and
  are checked again at their turn; one that no longer holds (the app was removed meanwhile, its market changed) ends
  `failed` with the reason ([troubleshooting](troubleshooting.md#an-install-or-update-that-waited-failed-after-a-restart)).
  The night's waiting updates and the GPU watch's end `cancelled`: they ask again on their next pass.
- **While the Control Panel starts**, jobs wait in the queue. The update journal check waits up to two minutes
  for Spine. Connection failures and an unavailable database or Incus trigger retries after 5, 10, 20 and then
  every 30 seconds for up to ten minutes. A damaged record that names no app stops the queue immediately.
  Health reports `market.app-queue.stopped` with the cause once the database answers. After correcting the
  problem, restart the Control Panel from Settings → System → Services. A successful start clears the warning.
- **When the queue can't start.** The queue starts after the Control Panel has looked at unfinished app updates.
  When that look fails (an update record that names no app is damaged; Health shows it as critical), or the queue's
  own start fails (the reason then points to the Control Panel log), nothing would ever run a job: a job the stopped
  Control Panel left running ends `failed` (`interrupted`), waiting jobs end `failed` (`queue_stopped`), and every new
  install, update, bundle or GPU change is refused at once with 503 `queue_stopped` and the reason, instead of showing
  "Waiting its turn" forever. The night's updates count it as busy, not as a skipped night. Fix what the reason names,
  then restart the Control Panel.
- **The night's updates and the GPU watch** queue their jobs as `background`; the screens show them as an automatic
  update. They never wait for other work: with anything running or waiting, or the queue paused for a backup or a
  System update, they are refused busy (or end `cancelled` with `busy` when the queue pauses before their turn), and
  ask again on their next pass (the night's in the update window). A running job that is finished and only waits for
  its app to answer is not ahead of them: the next one queues right behind it, so a pass goes on from app to app.

## Installing an app

Every install is admin-only and CSRF-checked and streams progress as server-sent events. It waits its turn in the app
queue (above); from its turn to its end it holds the platform lifecycle, so a Control Panel restart waits for it.
While a System update owns the platform the install waits ("Waiting for the System update to finish") instead of
being refused:

- **`POST /api/market/install`** with `{ appId }`. Optional: `sourceId`, `subdomain`, `selectedIntegrations`
  (`["youeye-id"]` turns YouEye ID sign-in on for an app with `setup/sso.yaml`; on by default), `aiSettings`,
  `allowInternet`, `publicAccess`, `adoptRetainedData`, `ports` (`{ <name>: <number> | "closed" }` for an app with
  ports on the box: a port another app holds or the box keeps is refused with 409 before anything is created,
  [app-manifest.md](app-manifest.md#ports-on-the-box-and-apps-with-no-web-page)), `gpu` (`true`/`false`: "Uses the
  GPU" for an app with `gpu:`; left out, on where the box has a GPU. 409 `gpu-refused` for `true` on a box without one
  and for an app that needs a GPU the box does not have, [app-manifest.md](app-manifest.md#the-gpu-gpu)), and for an
  "Added" (`direct:`) app
  `acceptUnverifiedPublisher` and `allowSetup`. Without `sourceId` the app comes from the official Market; a named
  custom market must be accepted (see [Markets and consent](#markets-and-consent)). The CP sets the
  record's source, catalog key and manifest fields itself, and fills in the subdomain (the manifest's `subdomain:`,
  else the id). The domain is always the box's own; a client value is ignored. An install is refused (HTTP 423) while Health has a critical issue about that app (or about the box,
  such as the app-network or install-state issues); another app's critical issue doesn't block it, and neither does
  "YouEye AI is down" (`service.pointer.down`, e.g. while Pointer is still starting after a fresh install): an app
  that uses AI asks Pointer before anything is created and is refused there. Each critical
  issue names its cause and the command or Fix for it (`youeye doctor` lists them).
- **A failed install** whose rollback couldn't finish is cleaned up by the reconciler (back-off between tries), or
  by `youeye app remove <id>`. `youeye app remove <id> --force` is for a broken or unfinished install only (still
  installing, cleanup pending, or a recorded container gone; an intact app is refused with 409): it skips the
  data-ownership check, removes what carries the app's id and installation id, and never deletes a shared folder.
  Without an install record (a removal that half finished on 0.6.20-alpha.4 or earlier) it rebuilds the map from
  what Incus holds with the app's tags, its instances (never a `ye-retained-*` kept copy) and its own volumes, all of
  one installation, else it refuses. It refuses an app still listed as installed. A clean forced removal, and a clean
  removal of any kind, resolve the app's install-rollback and app-network issues, so the 423 above ends with it.
- **An install cut by a Control Panel restart cleans itself up** (since 0.6.24). The install's progress record
  (`/var/lib/youeye/networks/operations/<app>.json`) names the containers the install creates before the first one
  (an added field; older records are read as before), its jobs' containers (`app-<app>-<job>`) among them. At the next start the Control Panel marks such an install
  interrupted and, in the background, cleans it up: it waits out what Incus still runs on those instances (an
  install's create goes on in Incus after the request that started it is gone; 10 minutes at most, then the
  operation is cancelled and waited for once more), then runs the forced scan cleanup, and on a clean result resolves
  `market.install.rollback.<app>` and `market.app-network.<app>`. An unclean one is tried again 1, 5, 15 and then
  every 60 minutes. A new install (`/api/market/install`, `/api/market/install-url`) first runs the cleanups that are
  due, or joins the run under way (one per process, shared by the start-up pass and the routes), and waits for them
  (60 s at most, `waitForInterruptedInstallCleanup`) before it takes the platform lifecycle hold, which the removal
  needs: an install asked for as soon as the Control Panel is back goes ahead once the leftovers are gone. An install
  of that app while its cleanup outlasts the wait, or waits its retry, is refused (409): "An earlier install of <app> was cut by a Control Panel restart and
  its leftovers are being removed; try again in a minute, or remove them now with: youeye app remove <app> --force".
  Until that cleanup is done, the reconcile passes leave such an install alone (the network pass its reserved or
  pending lease, the app pass its installing record): their own cleanup does not wait out a create, so it would come
  back clean and lift the block while the create runs on. The cleanup never touches kept data (the rule below) or an app whose record says it is
  installed. An install's create also waits out an operation still running on its instance name before it creates
  it, instead of failing with "Instance is busy running a "create" operation". Before 0.6.24 such an install left a
  half-created container and a 423 that only `youeye app remove <app> --force` cleared.
- **Unused images are deleted after a removal** (since 0.6.22): about a minute after a removal (either mode) the
  Control Panel deletes the app images no instance, kept-data copy or snapshot uses, with no alias and more than an
  hour old; an image another app (or the kept copy of this one) still uses stays. The rules are in
  [app-update-transactions.md](app-update-transactions.md#phases), "Unused images".
- **Changing to keep during an interrupted removal.** After failed update recovery, run
  `youeye app remove <id> --keep-data` to keep what remains. A delete already in progress may finish.
  YouEye checks the isolated roots, each storage location and the app’s PostgreSQL database, role and
  credential. If a drive is offline or ownership cannot be verified, reconnect the drive or resolve the
  ownership problem and retry. The update stays open until removal is verified.
  When rollback of a shared PostgreSQL database is uncertain, YouEye stops the app's writers and
  restores the database from its pre-update dump with its saved permissions. An empty replacement
  database with the right owner does not qualify as kept data. If verification fails, Health tells
  you to check PostgreSQL and the app containers and retry `youeye app remove <id> --keep-data`.
  The recovery files stay reserved until removal succeeds. An explicit `--delete-data` can finish
  without recreating a database that rollback left absent.

  If an upgrade of the app's own PostgreSQL engine failed, YouEye checks the restored files with
  the original engine before offering the data for reuse. If this check fails, YouEye keeps the
  recovery copies. Check the app's storage and PostgreSQL containers, then retry
  `youeye app remove <id> --keep-data`. An explicit deletion that already removed the database
  volume leaves the other files available for recovery, with the volume listed as missing.

  If all the data remains, install the app in Market and choose to use its [kept data](#kept-data).
  Otherwise the removal result, Health and Market list the missing items. Market blocks reuse of this
  incomplete set. The remaining data keeps its original owners.
  Make a whole-box backup before manual recovery. Its retained inventory lists the surviving volumes
  and offline roots, with the app directory and any surviving database dump in the core archive.
  Folders excluded from backups still follow their backup setting. Restoring this backup preserves
  the incomplete status. To recover the original app, restore a whole-box backup taken before the
  deletion on a clean box. Keep the current box intact until you have checked the recovered files.
- **Kept data is never deleted by a forced or delete-data removal**, with or without an install record: when
  the app has `retained.json`, or its admission policy is `retained` or `quarantined` (or either cannot be read), every
  `--force`, every delete-data uninstall and every delete-data cleanup (also the reconcile pass) refuses before it
  changes anything: "its data is kept (a removal with keep-data started or finished) … Finish that removal with
  youeye app remove <id> --keep-data, or install <id> again to take the data back". Before 0.6.20 a keep-data removal
  that stopped partway, followed by `--force`, deleted the kept data. An `adopted` `retained.json` (left when the
  cleanup after an adoption failed) is not kept data: its data lives in the installed app.
- **A keep-data removal deletes a container only with its verified kept copy**: when the scan cleanup (the
  reconcile pass, `--force --keep-data`) finishes a keep-data removal, each container goes only after its
  `ye-retained-*` copy is verified at that moment (`retained.json` ready, the copy present, tagged, stopped and
  isolated); otherwise the container is kept and the cleanup reports it. Since 0.6.18 a keep-data finish could delete
  a root whose copy was never made.
- **`--force` records its mode first and is checked under the lock**: whether `--force` applies (unfinished install,
  removal pending, a container gone, no record) is decided inside the app's lifecycle lock, after its mode is written
  on a pending lease.
- **A URL install that adopted kept data rolls back keeping it** (before 0.6.20 the rollback deleted it). `youeye app recover <id>` finishes an interrupted app update.
- **`youeye app install <id> [--source <id>] [--public-access[=false]] [--set name=value …]`** sends `{ appId }`
  (plus `sourceId` with `--source`, `publicAccess` when that flag is given, and `inputs` with `--set`) to the same
  endpoint. Without `--source` the app comes
  from the official Market; the ids are in `youeye market list`. The CLI has no YouEye ID user, so AI
  Settings are off for CLI installs.
- **`youeye app install --url <https-url> --i-trust-this-publisher [--allow-setup]`** calls
  `POST /api/market/install-url`. The manifest and its setup files are fetched from a public HTTPS server only (rules
  in [app-manifest.md](app-manifest.md)). Without `--i-trust-this-publisher` the CLI refuses (the API answers 400); an
  app with setup files also needs `--allow-setup` (`allowSetup` in the API), otherwise the CP answers 400
  `setup-not-allowed` and lists them. `--source` cannot be combined with `--url`. `--set name=value` gives the
  values the app asks for (`inputs` in the API), as for a Market app.
- **Values the owner types** (`inputs:`, [app-manifest.md](app-manifest.md#values-the-owner-types-inputs)): both
  install routes take `inputs: { <name>: <value> }`. A value this app cannot take answers 400 `input-invalid`; a
  required input without a value answers 400 `input-required` with `inputs` (name, label, help, link, secret,
  required) before anything is saved or installed. Listings (`MarketApp.inputs`, `validate-url`, the add preview)
  carry the declarations, never a value. A URL install that fails after the
  base install is uninstalled again with delete-data.
- **A sign-in the owner chooses** (`credentials[].choose`,
  [app-manifest.md](app-manifest.md#a-sign-in-the-owner-chooses-credentialschoose)): both install routes take
  `signIn: { <entry id>: { username?, password? } }` (at most 16 entries; an empty value keeps the default name or a
  generated password). The install dialog's Sign-in section fills in the default user name, leaves the password
  empty ("Leave empty for a strong generated password") and shows the rules under each field; it sends a user name
  only when it differs from the default. `youeye app install <id> --sign-in <entry id>.username=<name> --sign-in
  <entry id>.password=-` reads the password from standard input (hidden on a terminal); a password on the command
  line is refused, and only one value (a `--set name=-` or a `--sign-in …=-`) comes from standard input.
  `youeye market info <id>` names the entry ids. A value the entry cannot take answers 400 `sign-in-invalid`, naming
  the entry and field (never the value), before the install is queued; the engine checks again before it creates
  anything. Over kept data (a restore, `adoptRetainedData`) a value for a `change: none` entry is refused: the app
  keeps that account in its own data. The values travel only in the request and the queued job's 0600 file, like
  `inputs`, never in `install.json`, events or logs. Listings (`MarketApp.signIn`, the add preview's `sign_in`)
  carry each entry's id, label, default user name and rules, never a value. Bundles install with the defaults.
- **By URL in the Market page:** "Install from URL" calls `POST /api/market/validate-url` with `manifestUrl` and `addToMarket` (and
  `allowSetup` when the app has setup files), which adds the app as an "Added" entry; its install dialog then shows
  one confirmation listing the host, the images and the setup files. Its tick sends both
  `acceptUnverifiedPublisher` and `allowSetup` to `POST /api/market/install`.

`youeye app credentials <id>` reads `GET /api/market/credentials?app=<id>` (administrators only) and prints each
default account the manifest declares (`credentials:`). For an entry the owner may choose it answers the user name
the entry has now (the chosen one), its `id`, `choose`, `canChange` (a `change: restart` entry that was set up on
this box) and `rewires: true` when a new password also reaches the app's connections (below). Settings → Apps → the
app shows a Change button for it: the user name filled in, the password empty ("Leave empty to keep the current
password"), Save restarts the app, and says before Save that connected apps are set up again when a typed password
reaches them (`PUT /api/apps/<id>/sign-in`; `youeye app sign-in <id> <entry id> [--username <name>] [--password -]`,
which `youeye app credentials` suggests). A `change: none` entry says "Chosen at install. To change it, use <app>'s
own settings; YouEye keeps showing the one chosen here." When the changed password is the app's API key
(`api_key:`), or one of the app's own network connect files (`for: connect:…`, `connect-type:…`; not a link's)
uses its secret, every active network connection of the app, on either side, is marked to be wired
again (`rewirePending`, deferred like an address change: it runs once both apps run), so a connected app such as
Sonarr takes the new key, and YouEye AI re-reads an app that serves it models.

**AI Settings.** For an app with `ai:` the install screen offers "Use AI Settings" (on by default when a YouEye ID
user installs). The installer picks one of their Pointer model groups; the CP creates a managed Pointer
installation and key for the app (`${ai.*}`). Turning AI on or off in the app's settings restarts the app when it
runs, since an app reads its models as it starts: on turns the key on, writes the values, then restarts (a failure
turns the key off again); off turns the key off, then restarts, database first, and leaves the values in place. An
app that can't be restarted then stays off and the page says to restart it. A stopped app stays stopped. Stopping,
starting or restarting the app leaves its AI switch as it is: off stays off, and a stopped app cannot use its key.
(Before 0.14 a stop or a failed start turned the key off and a start turned it on. A start or restart turns such a
key on again, unless an admin turned AI off: `aiConnection.turnedOff` in the install record, which a record from
before 0.14 gets at the app's next stop, start or restart. A start never waits more than 5 s for YouEye AI; without
an answer the app starts and the next start tries again.) Uninstall archives the Pointer installation and revokes
the key (`managed-ai.ts`, `src/lib/apps/lifecycle.ts`, `uninstaller.ts`).
With AI Settings off, every `${ai.*}` is empty and the app is configured by hand. YouEye AI must have a chat model
for the app, whatever else the app uses: the install route asks before it queues the job, the job again at its
turn, and the install once more before it creates anything. With no model yet (no provider, or none of the group's
chat models turned on) the answer is 409 `ai-no-model`, "YouEye AI has no chat model yet: add a provider in
Settings → AI, or install with AI off"; a group picked in the dialog that is gone is `ai-group-unavailable`. The
install screen asks the same when the switch is on: it starts on a group that has a chat model, and when none has
one it says so before Install, with **Install with AI off** and a link to Settings → AI; a picked group with no
chat model keeps Install off and asks for another. Since 0.10.0; before, such an install was accepted and failed
with the generic "Installation failed" line, the reason only in the log. YouEye AI that does not answer (still
starting after a reboot) holds the request at most 5 s (`INSTALL_AI_CHECK`); the install is then queued and its own
check decides. An app with AI Settings on goes on with the key it has when it is updated or gets a new address: YouEye
AI is not asked, so neither needs it to run.

**AI Settings and a restored app (0.14.0).** Today's choices win over the backup's, as in a server restore: whether AI
is on, the model group, and whose connection it is. A restore never turns AI on again that an administrator turned
off. The jobs the app was given (below) come from the backup, with its data. `src/lib/backup/app-restore-ai.ts` decides
before anything is removed:

- YouEye AI still has the backup's connection with the same key: the app keeps it.
- The connection is gone, was revoked (the app was removed since) or has another key: the app is connected again with a
  new key once it is installed, with today's switch and group if it has AI Settings now, else the backup's. The key in
  the archive is not used.
  A model group that is gone, or has no model turned on, becomes that person's default one.
- That can't be done (the person is gone, or no group of theirs has a model): the app comes back with AI off. The
  result names it (Settings → Backup, also when another part of the restore failed, and the setup from a backup), the
  progress line has the reason, and AI is turned on again in the app's AI settings.
- A backup without AI Settings comes back without them.

YouEye AI that does not answer refuses the restore before the app is removed. A restore that fails puts the app back
with the AI it had before; so does one that is repeated after a Control Panel restart cut it, which reads today's
choices from the note (`ai.json`) beside the copy the first try made.

**Jobs besides chat (0.14.0).** YouEye AI also makes images and video, turns speech into text and text into speech,
and serves embeddings, re-ranking and decisions. An app can use a job when its manifest names one of the job's
variables ([app-environment.md](app-environment.md)); chat always counts. The Market's entry carries them
(`aiJobs`), and the install screen lists each one under the picked group with the model it gets, or that it stays off.
What the app was given is written to its install record (`aiModels`, `src/lib/market/ai-jobs.ts`): the install,
turning AI on, and the buttons below write it, and every later render reads it. An update, a new address, a restore or
another model group never changes it, so an app does not lose or gain a feature by itself. An embedding model already
in it stays, also in a reinstall over kept data: the app's search index was made with it.

Settings → Apps → the app → AI lists what the app has, by the group of the person who connected it:

- The group has a model for a job the app was not given: **Turn on and restart**.
- A job lost its model: the line says that it doesn't work, with a link to the group.
- The app's embedding model isn't available in the group (it was taken out, or its provider is off): bring it back, or
  take the group's own one after a question, since the app must then build its search again.

The buttons send `PUT /api/market/app/<id>/ai` `{ "action": "use_jobs", "jobs": ["image"] }` (with `embeddingModel`,
the name the person was shown, when `embedding` is among them). Only the person whose connection it is may do it. It
runs under the app's lock, writes the record, the containers' environment and the files, and restarts the app once; a
stopped app gets the values and stays stopped. When it fails, the record and the values go back. A YouEye AI too old
to say which jobs a group can do gives chat only, and the lists say so.

Each container gets only the AI values its own environment names: turning AI on later writes main's `env:` and
`ai.env:` to main, and a sidecar's own `env:` to the sidecar. (Until 0.14.0 main's went to every container; the next
write takes them out of sidecars that did not ask.)

The install then works in this order (step 1 in the route, the rest in `installApp` in `engine.ts`). From step 5
on, a failure rolls the install back (`rollbackInstall`).

1. **Parse and compile.** The manifest and setup files are parsed strictly and compiled to the internal model.
   Unknown fields or variables are errors. `requires.youeye` is checked first; an older platform is refused.
2. **Preflight.** Container names, routes, volumes and storage are checked. A same-name container of anything else
   is refused, never replaced. Retained data from an earlier keep-data uninstall blocks the install unless the
   app's owner adopts it (`adoptRetainedData: true`).
3. **Admission record.** The app's access policy is created (or the existing one reused). It holds the
   **installation id** (a UUID) and the owner: the admin who installs it, or the box owner for CLI installs.
4. **Native packages** (native apps only) are downloaded from the manifest's `source.package` and checked against
   its size and SHA-256 (and that the archive is a safe app tree with a `server.js`).
5. **Network.** The app gets its own Incus bridge `yeapp<N>` with a /27 subnet, NAT on for the install, and an
   egress ACL (which keeps the home network out unless the install allows it: below). Custom volumes are created. `install.json` is written now as the recovery map.
6. **Secrets** are generated and stored in `/var/lib/youeye/app-<id>/secrets/<name>` (directory 0700, files 0600).
   Existing secrets are kept, so a reinstall reuses them. A password the owner chose (`signIn`, below) is written
   there instead of a generated one, and a chosen user name to `app-<id>/sign-in/<entry id>` ("Saved the sign-in
   you chose"). Over kept data the values the app had are put back when the install fails.
7. **Pointer key** (apps with `ai:` and AI Settings on), then the **database**: with `database: postgres` the CP
   creates the database and role in the shared YouEye PostgreSQL.
8. **YouEye ID client** (apps with `sso:` and sign-in on): OAuth client `youeye-app-<id>`, redirect URIs from
   `sso.callback` and `sso.extra_callbacks`, scopes `openid profile email groups` (plus the `role_claim` name).
9. **Containers.** Sidecars first, `main` last, because main's health check usually needs its sidecars. The
   sidecars go in the start order updates use: databases, caches, plain sidecars, workers (the manifest's order
   within each; [app-update-transactions.md](app-update-transactions.md#stops-and-starts)). Each
   instance is created with the tags `user.youeye.app_id` and `user.youeye.installation_id`, gets its env and
   `files:`, starts, and must pass its health check (an HTTP GET answering 2xx, 3xx, 401 or 403 within the
   manifest's timeout; a TCP connect for `tcp:`; for `command:` the command exits 0, since 0.6.24; `market/health.ts`).
   Container names are `app-<id>` or `app-<id>-<container>`. In an app with sidecars each container reaches the
   others by its manifest name and aliases, on the app's own network only (since 0.6.24). After the last sidecar and
   before main, the app's `install` jobs run (`jobs:`, since 0.6.24; only `update` jobs when the data came back):
   each in a container `app-<id>-<job>` tagged `user.youeye.job`, deleted when it ends; a failed job fails the install
   ([app-manifest.md](app-manifest.md#jobs-jobs)). A job container is never started again: the app reconciler and the
   uninstaller delete one a Control Panel restart left behind.
10. **Network wiring.** Incus proxy devices let the app reach the system services it needs: the UI gateway, and
    PostgreSQL, YouEye ID or Pointer inference when it uses them. Caddy joins the app bridge. An app with `exec:`
    gets its Docker API stand-in: the Control Panel registers it with Spine, which listens on the gateway's `:2375`
    for main only ([app-manifest.md](app-manifest.md#commands-in-the-apps-own-sidecars-exec)); a failed install
    removes it.
11. **Setup files.** The OCI containers of an SSO app get the box's Caddy root CA. Then `setup/install.yaml` runs,
    then `setup/sso.yaml` when sign-in is on (see [app-manifest.md](app-manifest.md) for the step rules). When the
    app's data came back (a restore, or kept data taken over) `install.yaml` is not run.
12. **Route.** Caddy routes `https://<subdomain>.<domain>` to the main container's IP on the app bridge, behind
    YouEye ID's forward-auth check. Each of the app's other web addresses (`routes:`, since 0.6.24) gets the same:
    `https://<subdomain>-<name>.<domain>` to its container's port, the same gate, and its host among the app's
    admission routes ([app-manifest.md](app-manifest.md#other-web-addresses-routes)). The install's preflight refuses
    any of them that another app, a Caddy route or a DNS record already holds; a failed install removes them all.
13. **Records.** `install.json` (`youeye.install.v1`: installation id, manifest digest, approved shared folders),
    the installed-apps record, and the dashboard registration, which holds the frozen copy of the manifest and
    setup files. From then on the installed app is read from these, not from the live catalog.
14. **Suggestions** for new connections are made (see Connections), without a notice for those the owner ticked in
    the install dialog (they are approved next).
15. NAT is turned off unless the app may reach the internet (`internet: true`, or the install's `allowInternet`)
    or the home network (`lanAccess`), the network lease becomes active and the install is committed.
    `install.json` records both choices (`internet`, `lanAccess`; see "The home network" below).
16. **Credential and access.** The app's gateway credential is activated (for a native app, after a probe from
    inside the container), and public access is turned on when the install asked for it (see below).
17. **Connections** approved earlier while this app was not installed are activated and wired. This needs the new
    app's network lease to be active; a failure is logged and does not fail or roll back the install.
18. **Connections ticked at install.** Once the install is committed and has let go of its locks and of the
    platform lifecycle (a connect file can wait for minutes, and Spine's Control Panel restart or a System update
    does not wait for it), each pair the owner ticked in the install dialog (`connections` in the request) is
    approved, one after the other, as Settings' Approve does it (`connectInstalledApp` in `engine.ts`, then
    `approveConnection` in `lib/bridges/approve.ts`; the consumer's connect file runs), each with its own line in the
    progress, which goes on until they are made. None of them fails the install: one the installed apps no longer
    declare is left; one that could not be made keeps its suggestion, shown again even if it was dismissed before,
    with why (another operation held one of the apps, or an error; Settings says it in the owner's language, beside
    a pair whose target is installed, until the pair is dismissed, the other app is uninstalled or either app is
    installed again); one whose connect file failed is connected with "setup failed" and Try again in Settings.
    Then one line says what was made and what is left: "Connected 3 apps; 2 more when Byparr and SABnzbd are installed" (also the connections
    not made and the suggestions left to approve; for a bundle's member, not the connections the bundle wires or
    the members it installs). Not run for a backup restore, which brings the app's connections back itself.

Only one operation per app runs at a time. Progress is also kept on disk, so a browser can reconnect with
`GET /api/market/install-status?app=<id>`.

### The internet and the home network

An app reaches the internet when its manifest says `internet: true` (the installer may turn it off under "Name,
address and more"). It reaches **devices on the home network** (a NAS, a printer, a media player) only when the
installer allows it: "Can reach devices on your home network" starts on for an app whose manifest has `lan_access:`
or `lan:` (shown with the manifest's reason), and off for every other app (under "Name, address and more"; the
install API's `lanAccess`). Both choices are kept in install.json (`internet`, `lanAccess`); updates keep them and a
restore brings them back as the backed-up record held them. The owner changes the home network part later in
Settings → Apps → the app ("Home network and devices"), with `youeye app network <id> --lan on|off`, or
`GET`/`POST /api/apps/<id>/network` (`{ lanAccess }`, admins); it applies at once, without a restart. While the
install runs, the app reaches the internet whatever its choice (setup steps and first starts download through it);
the choice applies when the install is done.

Off, the app still reaches its Connections (their own NIC and ACL), its gateway (DNS, YouEye ID, the UI bridge,
Pointer), Caddy and the box's own address, so its web page, its sign-in and links to other apps through the box's
names keep working. Apps installed before 0.6.22 keep reaching the home network whenever they reach the internet,
as before: their settings say so, and the switch turns it off. An app that joined the home network itself (`lan:`,
"Join your home network") shows "On your home network" instead. How the egress ACL does it:
[architecture.md](architecture.md#networks).

### Away-from-home apps

An app with `remote_access:` (Tailscale, NetBird, Pangolin; the Market category "Away from home") connects the box to
a VPN service so the household reaches it from outside home ([away-from-home.md](away-from-home.md)). Its install
dialog says so in one line and has neither of the two switches above: it always reaches the internet (its service),
and its home network is its own "Your whole home network" switch in Settings → Apps → the app → Away from home
(`PUT /api/apps/<id>/remote-access`), off at install; "Home network and devices" and
`youeye app network <id> --lan` refuse it (409 `away-from-home`). An update, a reinstall from kept data and a restore
keep both of its switches (install.json `remoteAccess`).

## Sign-in (YouEye ID) and admins

An app signs in with YouEye ID in one of three ways:

- **Env:** `sso.env` passes `${sso.client_id}`, `${sso.discovery_url}` and so on. Sign-in is always on. An app whose
  OIDC library refuses an http issuer sets `sso.public_issuer: true` (0.11.0+) and gets the box's https issuer
  ([youeye-id.md](youeye-id.md), "Issuer and the app network").
- **Setup file:** `setup/sso.yaml` configures the app through its API, CLI or a config file. Sign-in is a choice
  at install (on by default) and can be changed later: Settings → Apps → the app, or
  `GET`/`PUT /api/market/app/<id>/sign-in`. Turning it on creates the client and runs `steps:`; off runs `remove:`
  and deletes the client.
- **None:** an app without `sso:` has its own accounts or none. Like every app, it is reached only through YouEye
  ID's forward-auth check.
- **YouEye sign-in only (0.9.0):** an app with one admin account and a `gate_bypass:` list (the *arr apps) turns its
  own login off when the switch **"Sign in with YouEye (the app's own login off)"** is on: on by default in the
  install dialog for an app from a market (the CLI and YouEye AI take the default), and in the app's Access settings
  afterwards (`PUT /api/market/apps/<id>/access` with `action: "youeye_sign_in"`; audited, renders the app's env
  and files again and restarts it). On, the gate is locked closed and the app starts "Only me": everyone let in is
  its admin, and "Who may enter" says so when others are added. Only the listed API paths pass on the app's own
  key; its credentials are not shown. Off is the app's own login, public as its manifest says on install; switched off
  afterwards, the gate stays closed until an administrator opens it with "Only users". An app added by URL
  keeps its own login. An update that brings the list moves the app there (the gate closes first, chosen people
  stay). A reinstall over kept data and a CLI install apply the same rule as the update, and so does the first start of 0.10.0 for apps
  reinstalled earlier: an "everyone" no administrator chose becomes "Only me". See [app-admission.md](app-admission.md).

Admins: YouEye ID admins are in group `admin`. The ID token and userinfo carry `groups` and `is_admin`, and
`${sso.admin_group}` (default `admin`) tells the app which group marks its admins. An app that needs its own claim
uses `sso.role_claim` instead: when the app requests the claim name as a scope, YouEye ID sends `admin_value` to its
admins and `default_value` to everyone else, in both the ID token and userinfo.

## Who may open an app

Every new app is for **all active household users** (since 0.6.20), unless its manifest says `default_access: owner`
(0.6.22; an agent that acts for one person): then a new install is "Only me". The installing admin can choose either
under the install dialog's "Name, address and more" (`accessMode: "owner"` or `"all_users"`); a CLI or Pointer install
that sends no choice takes the manifest's default, and its owner is the box's owner. With "Only me" only the admission
owner is admitted. Being a YouEye admin alone does not admit anyone. A reinstall over kept data keeps the policy it had, an app removed with its data starts over; apps
installed before 0.6.20 stay owner-only until an admin changes them. An admin can change the policy to owner only,
all users, selected users or selected groups (in the app's Market settings, or `GET`/`PUT
/api/market/apps/<id>/access`); "Who may enter" also decides the dashboard and YouEye ID sign-in of a public app. YouEye ID enforces it at sign-in, token use and Caddy
forward-auth; see [app-admission.md](app-admission.md). The policy covers every web address of the app: its own and
its other ones (`routes:`), which the Access settings list.

**Public access.** The "Only <site> users" switch (install dialog and Access settings) is the one control: off is
public access ([app-admission.md](app-admission.md)). An app whose manifest sets `public_access: true`
protects itself (its own password, PINs or accounts). Installed from a market, the official one or one the owner
added and trusted, it starts with the switch off (the installer can turn it on; `--public-access=false` on the CLI):
markets differ only in system updates, never in what an app starts with. Apps without a sign-in of their own, or that
trust the YouEye sign-in header, or that sign in with YouEye only, stay locked on. Then Caddy's forward-auth check lets every request
through to the app (`src/lib/identity/forward-auth.ts`). Apps added by URL never take this default from the
manifest (`sourceTakesPublicAccess` in `lib/market/source.ts`). A reinstall over kept data, from any source, never reopens an app an
administrator closed: the manifest's default does not override an administrator's earlier change. An app removed with
its data starts as a new one ([app-admission.md](app-admission.md#after-a-removal)). It is applied after the app is installed and healthy; if that fails, the app stays
household-only. An admin can change it later in the app's access settings.

The first time a user signs in to an app, YouEye ID shows a consent screen with the requested scopes and any
runtime permissions. Approval is stored per user and client and asked again only when the app requests new scopes or
permissions. After Continue the screen says it is opening the app and takes no second press while the app's first
sign-in runs ([youeye-id.md](youeye-id.md#endpoints)).

## Connections and bundles

`connects:` lists what an app can connect to, by app id or by `type` (matched against other apps' `provides:`).

- **Suggestions.** After an install, the CP suggests connections both ways: from the new app to installed apps it
  wants, and from installed apps that want the new one. A suggestion whose target is not installed waits.
  `GET /api/suggestions` lists them; `POST /api/suggestions` with `{ action: approve | dismiss | remove, id }` acts;
  `{ action: approve, from, to }` approves the pair named by its apps, both installed (its stored suggestion, a
  dismissed one too, else the connection `from`'s installed `connects:` asks for): the Market's Connect below. 404
  when the installed apps declare no such connection, and when it would add a second provider of a type `from`
  already takes from another installed app (switching is Settings' "Use …").
  An admin approves or dismisses them in Settings → Apps → either app → Connections (the app's row in the list
  says how many wait); from the box, `youeye app suggestions` lists them and `youeye app connect <from> <to>`
  approves one. It waits for the answer, which comes once the consumer's connect setup has run (up to 30 minutes;
  before 0.6.21 it gave up after 2, while Nextcloud's ONLYOFFICE step can retry for 8).
  Uninstalling an app drops its suggestions and marks suggestions pointing at it as waiting again.
- **Connections at install.** The install dialog's "Connect to" (after "Who can use it", for an administrator only)
  lists the connections the install can make right away, both ways: the app's `connects:` whose target is installed,
  and installed apps whose `connects:` reach it (by name, or by a type it provides). `GET /api/market/app/<id>/connections`
  answers them as `connectNow` (`[{ from, to, fromName, toName, description?, dismissed?, offAtInstall? }]`) to an administrator
  only (`connectionsToOfferAtInstall`, `lib/bridges/suggestions.ts`), from the manifest of the Market the dialog
  installs from (`?source=<id>`; the official Market's without it, or for an app added by URL or file; `&kept=1` when the
  dialog's kept data is ticked: the manifest of the version that comes back). Each is a pair `{ action: approve, from, to }`
  takes once the app is installed: a type entry without `many: true` gets one provider (one it names outright wins,
  else the first installed), an app already connected to a provider of the type is not offered a second one, and a
  pair already connected (or approved and waiting for this app) or a link is not offered. Every switch starts on,
  except for a pair whose suggestion the admin dismissed before and one whose `connects:` entry says `off_at_install:
  true` (`offAtInstall`), under which the dialog says that everyone who uses the consumer will see what comes from the
  other app ([app-manifest.md](app-manifest.md#connections-by-type-links-and-pages)). The ticked pairs go with the
  install request as `connections: [{ from, to }]` (at most 64, each with the app being installed on one side;
  anything else is a 400) and are made at the end of the install (step 18 above). The ones left off stay suggestions,
  as before (one dismissed before stays dismissed, and the dialog says so). An install that carries `connections` (an
  empty list too: the dialog showed them) sends the administrators no "New app connection available" notification: its
  last line counts what is left; one without it (the CLI, a bundle) and an app update do. The CLI's
  `youeye app install` sends no `connections`: its last line says how many connections wait to be approved (in Settings, or with `youeye app
  connect`). The connections an install, a bundle or a Connect makes are the asking YouEye ID person's
  (`Bridge.person`; none for the CLI); one whose file needs that person's own key for the other app and has none that
  works says "Connected <from> → <to>, but it needs a key for <app>: <reason>", and the app's Market page then asks
  for it ("Connect ImmichFrame to Immich", the key field with where to find it, Skip for now and Connect;
  [app-manifest.md](app-manifest.md#connections-that-carry-a-persons-key)).
  An update drops the suggestions its new release no longer asks for and adds the new ones, and each start of
  the CP drops what installed apps no longer ask for (`dropSuggestionsOfDroppedWants`; an update before 0.6.15
  kept them). What an app wants and what a target provides are both read from the installed copy (the frozen
  manifest), never from the install metadata, which can still name the release the app was installed from; a
  target whose installed copy cannot be read keeps the suggestions made for a capability. Every change of the
  store (`/var/lib/youeye/bridges/suggestions.json`) is a read, an edit and a write, and they run one at a time
  (a queue in the CP process, `lib/bridges/suggestions.ts`), so the cleanup at start and an install or a
  dismissal at the same moment do not undo each other.
- **Internet grants.** An internet grant (`/var/lib/youeye/bridges/internet-grants.json`) turned NAT on for an app's
  bridge. Nothing has made one since 0.6.21 (only a hand-made `POST /api/internet-grants` ever did; it is gone): an
  app's internet access is its manifest's `internet:`, set at install. A grant a box still holds is listed in the
  app's Connections section with its hosts and a Revoke button (`DELETE /api/internet-grants/<id>`). Revoking turns
  NAT off unless the app's installed containers ask for the internet themselves, then deletes the grant.
- **Disconnecting** (Disconnect in the Connections section, `DELETE /api/bridges/<id>`) unwires the connection and
  removes its record; while the consumer still asks for the target and both are installed, its suggestion comes back
  (`suggestAgainAfterDisconnect`), so it can be approved again. A suggestion the admin dismissed stays dismissed,
  also when the pair was connected without approving it (a bundle) and then disconnected.
  Since 0.14.0 the pair is remembered as disconnected (`disconnectedAt` on its suggestion, kept unlisted while the
  app does not ask for the target), and that ends the dashboard's own way too: `available` in the app's connections
  marks the target `active: false`, so the connection proxy (`/api/apps/v1/proxy/<app>/…`) answers 403,
  `GET /api/v1/my-connections` leaves it out, and no person is asked for its permission, whatever they allowed
  before. The pair is remembered before the connection is taken away, and the dashboard is told before the Disconnect
  is answered; one that does not take it within 10 seconds is told by the next pass (every 30 seconds). A pair an
  admin disconnected before 0.14.0 is not remembered: connect it and disconnect it once more. A switch disconnects the provider it replaces in
  the same way. An approval ends it, and so does removing either app; an update, a restore from a backup (which
  leaves such a pair out) or a clean-up of the suggestions doesn't. A pair nobody ever connected goes by each person's own permission, as before.
- **Switching a provider.** A want by type (`wants: - type: …`) can be filled by any installed app that `provides`
  the type, and each of them is suggested. When the consumer is connected to one and another is installed, the
  consumer's Connections section offers "Use <other>" on that connection (`GET /api/bridges/providers?appId=` lists
  the app's wants by type, their installed providers and the ones it is connected to). `POST /api/bridges/switch`
  `{ from, replaces, to }` switches in one request (`switchProvider`, `lib/bridges/providers.ts`): the new connection
  is made and activated first (`connectApps`), and only then is the old one deleted and suggested again, like after
  a Disconnect. A new connection that fails is deleted again (unless the pair had one before), so the app keeps the
  provider it had (`code: not_connected`); an old one that cannot be removed is answered
  `code: previous_still_connected`, both connections stay and the old one can be disconnected by hand. The new
  provider must fill every want the old one filled (a provider can fill a want by type and one naming it, or two
  types); otherwise the switch is refused, and the section offers only providers that do. A want naming an app
  (`appId`) has one provider and no switch. The new connection runs the consumer's connect file for it (a type
  entry's `for: connect-type:<type>` file, since 0.6.24) and keeps the old connection's person (the switching
  person's when it had none): a file that needs that person's key for the new provider and has none fails the switch
  like any failed setup, answered with `needsKey` and the old provider kept ([app-manifest.md](app-manifest.md#connections-that-carry-a-persons-key)).
- **Approval** (a suggestion, `youeye app connect`, a bundle: `connectApps` in `lib/bridges/manager.ts`) creates a
  connection record, or reuses the pair's, and activates it when the target is installed: the consumer gets a second network interface on the
  peer's app bridge, or, for a `proxy:` connection, a scoped grant through the UI gateway. That interface's ACL
  allows traffic only to and from the peer's main container address (so the peer can call the consumer back on
  it); anything else on the peer's network, other connected apps included, is rejected both ways. Every app
  container address the platform sends to or opens an ACL for (setup steps, connection ACLs, events, back-channel
  logout, Caddy routes) comes from the host, never from the container: the NIC's DHCP lease on its bridge, matched
  by MAC (`security.ipv4_filtering` lets the NIC use only that address), and it must be a host address on that app's
  network, not its gateway. A connection to a stopped peer uses the peer's address while its DHCP lease is still
  known. A peer stopped long enough for its lease to lapse has no address: the connection is made all the same,
  with an ACL that lets nothing through yet ("waits for its address" in its description), and the peer's start
  points it at the new address (the start waits up to 30 s for the lease), as every reconcile pass does. Since
  0.10.0; before, connecting to such an app answered 500 ("no IP address"). A `proxy:` connection's scoped grant
  needs the peer's address now: to a stopped peer it is refused with 409 "Start <app> first, then connect" and
  nothing is left (`youeye app connect` prints that). When the peer is recreated, its connections are pointed at the
  new address when it starts and on every reconcile pass (and when the connection is activated again).
- **A connection NIC added to a running consumer** (`grantBridgeAccess` in `lib/incus/app-network.ts`). Incus runs
  its DHCP client for an OCI container only for the NICs present at its start, so a NIC hot-plugged into a running
  consumer is brought up by YouEye: busybox `udhcpc` with an address-only hook (`app-network-caddy-nic.ts`, as for
  Caddy's app NICs), else `dhclient`. That client stays in the container to renew the lease, as Incus's own does,
  and no stop of the app ends it: on an image whose PID 1 is Incus's own init it kept the container Running after a
  clean stop until the stop timed out (60 s), so an update of an app connected while it ran failed, and its rollback
  too. So **every clean stop and restart of a container ends these DHCP clients first** (`stopConnectionDhcpClients`):
  `stopContainer` and `restartContainer` in `lib/incus/snapshot.ts` (updates, rollbacks, recovery, the owner's Stop
  and Restart, automatic restarts and setup `restart:` steps), `updateInstanceState` in `lib/incus/server.ts`
  (Caddy's restart from Health and its repair), a connection's own restart of the consumer, the retained copy of a
  reinstall and the restart that gives an app a new UI language. It is one exec (at most 8 s), only when the
  running instance has a connection or app NIC (`eth-` and 11 hex digits): it stops every `udhcpc` with YouEye's
  hook and every `dhclient eth-…` (a client left behind by an older release, or by a NIC removed since, too), waits
  up to 5 s (SIGTERM: `udhcpc -R` releases its lease) and kills what is still
  there. An image without a shell, or an exec that fails, only leaves the stop as it was. A forced stop (a kill)
  is never held up by such a client and ends none first. Removing a connection from a running consumer ends that
  NIC's client before the NIC goes. At the next start Incus's own DHCP client brings the NIC up with the others.
  Before 0.6.21 a connect file ended with `restart: main` so that Incus's client brought the NIC up, and that
  restart's own stop waited out its 60 s before it was forced; from 0.6.21 on a connect file needs none (a catalog
  file keeps it while boxes on older releases install it).
  - **An app that ends by itself** (a crash, or an exit on purpose, as Zigbee2MQTT's when its stick doesn't answer)
    is kept Running by such a client in the same way, with nothing in it, so nothing started it again. Since 0.14.0
    the app's check looks inside when it fails, also during the app's start time (`onlyConnectionClientsLeft` in
    `lib/incus/snapshot.ts`): a container under Incus's own init that holds nothing but clients YouEye started, seen
    twice a second apart, has lost its app. Its clients are ended, the container stops, and the watchdog starts the
    app like after any other exit (three such starts in five minutes pause it). Any other process, a DHCP client that
    is not YouEye's included, leaves it alone, and so does an operation that holds the app. There is no exec while the
    app answers, nor for an app without such a NIC; an app that is never asked anything (UDP only, or a health
    `command`) is looked into every five minutes.
  - **An image with no DHCP client** (neither busybox `udhcpc` nor `ip` and `dhclient`, as in Chaptarr's,
    Cleanuparr's and Jellystat's .NET images; or no `sh` at all): the activation script exits 10 (an exec without a
    shell answers 127). Incus offers no address from the host side for a NIC added while the container runs (it
    applies a NIC's `ipv4.address` and its own DHCP client only at a start), so from 0.6.24 the grant keeps the NIC,
    its ACL and its DNS rule and asks for a restart (`needs-restart`): the activation (`activateBridgeLocked` in
    `lib/bridges/manager.ts`) restarts the consumer once (a clean restart, as the env mappings of an old connection
    do; one restart covers both), waits up to 60 s for the NIC to hold its IPv4 address in the instance's state, and
    only then marks the connection active and runs the connect file. No address in time: the NIC and its ACL are
    removed and the approval fails, as any failed activation. The restart keeps the app's default route on its own
    network without anything run inside it (option 121, under "The default route stays on the app's own network"
    below), so the app keeps its internet. A NIC that already holds its address (shared with an active connection the
    other way, both ways on one peer network) runs no client and needs no restart: the grant reads the instance's
    state first. The answer names the app (`restarted`):
    `youeye app connect` prints "<app> restarted to finish the connection", and Settings and the Market page say the
    same under the connection. A stopped consumer needs no restart (Incus brings the NIC up when it starts), and an
    image with a client connects without one, as before. Before 0.6.24 such an approval failed ("DHCP activation
    failed") and the Market turned these apps' connections round (the app became the provider).
  - **Native apps** (Debian containers run by systemd, `lib/infrastructure/lxd-deployer.ts`): the image configures only
    `eth0` with systemd-networkd, so before 0.6.24 a connection NIC brought up by `dhclient` lost its address at the
    app's next restart (Cinema could no longer reach Jellyfin). A native app gets
    `/etc/systemd/network/50-youeye-connections.network` (`CONNECTION_NETWORKD_FILE` in `lib/incus/connection-nic.ts`:
    `Name=eth-*`, DHCP for IPv4 and only the address: no route, gateway, DNS, domains, hostname or IPv6, as the udhcpc
    hook) at its deploy, and networkd brings every connection NIC up at each start and when one is added. A grant on a
    running native app makes sure of the file, runs `networkctl reload` and `networkctl reconfigure <if>` and waits up
    to 30 s for the address instead of running `dhclient`. Native apps installed before 0.6.24 get the file from the
    connection refresh pass (after an app starts and on every reconcile pass): checked once per Control Panel run and
    container, and a connection NIC without an address is configured again (`networkctl reconfigure`), so the first
    pass after the update gives it back its address.
- **The default route stays on the app's own network** (`lib/incus/default-route-guard.ts`). A connection
  interface sits on the peer's bridge, and Caddy has one interface on each app's bridge. Each of those bridges' DHCP
  leases carries its own gateway.
  - When an OCI container starts, Incus runs its DHCP client on every interface at once. Each client lists the
    default routes and then replaces the default with its own gateway, unless an interface with a smaller name holds
    it (`installDefaultRouteV4` in Incus's `forknet`). Side interfaces are named `eth-…`, which sorts before `eth0`,
    so a side lease that lands after eth0's takes the default. When two leases land together, both see no default
    and the last one wins. Until 0.6.20 a connected app's default route went through the peer's bridge after many
    restarts and reboots (3 of 7 on a test box), and so did Caddy's.
  - Renaming the interfaces is no fix because of that race: with names that sort after `eth0`, 5 of 8 restarts
    still went wrong.
  - The Control Panel watches Incus's lifecycle events (`lib/incus/incus-events.ts`, `default-route-watch.ts`).
    After each `instance-started` or `instance-restarted` of a container with side interfaces, it waits until
    `eth0` and each side interface hold an address, at most 40 s, and a side interface at most 10 s after `eth0`
    (one that gets no lease carries no default route; the later repair covers a late lease). Then it repairs
    the routes, and once more 15 s later; when a side interface still had no lease, once more 30 s after that,
    past the 30 s Incus's DHCP clients try. Two repairs of one start racing to add the `eth0` default are
    not a failure (only a default through `eth0` counts as added). Side interfaces are connection NICs with their grant's ACL, and Caddy's app NICs (`CADDY_APP_ACL`).
  - The repair removes any default route through a side interface. When none is left, it adds one through `eth0`, via
    the gateway of the container's own bridge. It never touches a route through `eth0`, and on a container whose routes
    are right it changes nothing. It acts only while `eth0` holds an address and the gateway is reached through `eth0`
    (`ip route get`: not so when the app's bridge was recreated on another subnet while the container keeps an old
    lease; then it changes nothing, says so once and tries again at the next start), so it never leaves a
    container without the default route it had; a repair that fails is tried again three times, 30 s apart, and at the
    next sweep. A container without `ip` (or a shell) is skipped with one log line. While an operation of the Control
    Panel holds the container's app (an install, a restart, an update finished or rolled back at start), the guard
    waits, polling every 2 s, and repairs once the operation ends. It never acts on a container being replaced.
  - Incus's DHCP renewals never touch routes again, so one repair holds until the next start.
  - Each time the event stream opens (at every Control Panel start, and after a reboot, where Incus starts the apps
    first), a sweep repairs every running container that started since its last repair, and so do sweeps 5, 15 and 30 s
    later and then one every minute while the stream is up. Since 0.6.20 the stream opens while Incus is still
    starting the apps: one that is not running yet at the first sweep, and whose start event came before the
    subscription was live, is caught by a later sweep, within a minute at most. A sweep acts only on a container whose
    start it has not repaired yet, so the later sweeps cost a list and a state read. The watch is the first thing the
    Control Panel starts. While the stream is down, the sweep runs every 30 s. A stream quiet for 5 minutes is pinged,
    and one that doesn't answer is reopened. A newly connected interface is checked right after it comes up.
  - Every start and restart the Control Panel makes repairs the route itself, right after the container runs and
    before any readiness or health wait: the shared helpers do it (`startContainer` and `restartContainer` in
    `lib/incus/snapshot.ts`, `startOCIContainer` and `restartContainerAndWait` in `oci-deployer.ts`, the owner's
    start and restart in `lib/apps/lifecycle.ts`), and every other start goes through them: an update's first start,
    a rollback's and a recovery's restart, an install's restart after joining the home network, an app restore's
    start, the watchdog's and the automatic restart's starts, a connection's restart (clean only: a consumer still
    stopping after 30 s fails it and keeps running, and the connection change is undone; `restartContainer` with
    `clean`), and the restarts of a domain change and of sign-in setup. `tests/start-route-repair.spec.ts` scans the
    source for any other state change that starts a container, `updateInstanceState` calls included; the few left
    (platform services no app operation holds, the first start of a container just made, an app's own database
    started for its backup dump) are listed there, each with its reason. Before 0.6.22 an app with `lan:` (Home Assistant) failed its
    install: after the restart `lan0` held its default route, and the health check's answers had no way back; and
    until 0.6.24 a domain change restarted Home Assistant inside the app's operation without a repair, so its sign-in
    setup waited on the wrong route until it timed out. An operation holds the app, and the event-driven repair
    waits for that hold to end, so before 0.6.20 a connected app whose start needs the internet (Bazarr, with Sonarr
    and Radarr) failed its health on the connection NIC's default route and rolled back. The repair is the same as
    every other start (leases waited for, eth0 never touched); its late check runs only while the container still
    runs that start, and a failure is logged without failing the start.
  - Installed boxes heal with the update alone: at the first start of the new Control Panel. No device changes.
  - **No default route from a side network in the first place** (from 0.6.24, `connectionRouteOption` in
    `lib/incus/connection-nic.ts`). The repair needs `ip` inside the container, and an image without a shell or `ip`
    (Chaptarr, which a connection restarts when its image has no DHCP client) was left with the default on the
    connection NIC after about half its starts: the grant's ACL rejects everything there but the peer, so the app had
    no internet. So every app network's dnsmasq gives the clients it tags `ye-connection` (each consumer of a
    connection to it, and Caddy) classless static routes (DHCP option 121): one host route to the network's own
    gateway, on the link (`dhcp-option=tag:ye-connection,121,<gateway>/32,0.0.0.0`). With option 121 in a lease,
    Incus's DHCP client (7.0.1 and 7.0.2) adds those routes and no default route through that NIC, as RFC 3442
    clients do; `dhclient` too. The route changes nothing (the gateway is on the link already) and is unique per
    network, so Caddy, on every app network, adds each without a clash (the NIC's own subnet would clash with the
    route the kernel adds with the address, and Incus's client would give up on the lease). The router (option 3)
    still comes: Incus's client refuses a lease without one. On a test box, a container with a side NIC on an app
    network had the default there after 5 of 10 starts without the line, and after none of 10 with it. The line
    comes with the network's first tagged client and follows its gateway; networks made before 0.6.24 get it from
    the reconcile pass, and each container gets the new lease at its next start (until then the repair above holds).
    When the pass gives a network the line, the consumers already running on it (their leases are older) are checked
    once right away (`checkConnectionRoutes` in `lib/incus/app-network.ts`): repaired in place, or, for an image without
    `ip` whose replies don't come back, restarted once (`scheduleAppRouteRestart` in `lib/bridges/dns-repair.ts`), so
    the first start after the update keeps its route; the other apps are left alone.
  - **A Disconnect keeps the app's route** (from 0.6.24). Removing a connection NIC from a running app takes with it a
    default route through it, and nothing put one back: the app was left with no internet until its next start. Now
    `revokeBridgeAccess` checks the route right after it removes the NIC, also when no side NIC is left
    (`checkRoute`): the default goes back on `eth0`. An image without `ip` can't be repaired in place: the Control
    Panel opens a TCP connection to the app's `eth0` address (port 9); an answer or a refusal means its replies come
    back, a timeout means they don't, and then the Disconnect restarts the app once. A repair after a start that an
    app operation held up (a Disconnect or an update) is no longer dropped: it waits for the hold to end and runs then.
    The repair stays for leases taken before that.
- **DNS stays on the app's own network** (`connectionDnsConfig` in `lib/incus/connection-nic.ts`). The same
  DHCP client of Incus puts the DNS servers of all of a container's leases into one set and writes `/etc/resolv.conf`
  from it in random order, at every start (`dhcpApplyDNS` in `forknet`; renewals never rewrite it). Each app network's
  dnsmasq answers only for its own containers' names, and maps `id.youeye` to its own gateway. Until 0.6.20, about half
  the starts of a connected app put the peer's server first: the app could not find its own sidecars (Nextcloud lost
  Valkey, so every page gave 500 after Nextcloud restarted with ONLYOFFICE Docs connected) and `id.youeye` pointed at
  the peer's gateway.
  - So an app network hands out no DNS server to the containers that are not its own. Its `raw.dnsmasq` tags each
    consumer of a connection to it, and Caddy, by the container name their DHCP requests carry
    (`dhcp-name-match=set:ye-connection,<container>`), and sends tagged clients an empty option 6
    (`dhcp-option=tag:ye-connection,6`, as Incus does for `dns.nameservers` without IPv4 servers). They still get
    their address and router (Incus's client refuses a lease without a router); their `resolv.conf` lists only their
    own network's server. Connections use addresses, so the peer's names are not needed: a grant brings the NIC
    up and sets no DNS on it for any resolver (before 0.6.21 it gave a systemd-resolved consumer the peer's gateway as
    that link's DNS server, until that consumer's next start).
  - A grant adds the consumer's rule before its NIC exists, a revoke removes it (best effort: a rule left behind only
    withholds DNS from a container that is not the network's own). A new app network has Caddy's rule from the start;
    the reconcile pass adds it to older ones, and the connection refresh pass (after an app starts and on every
    reconcile pass) adds the consumer's rule to connections made before. Changing `raw.dnsmasq` restarts that
    network's dnsmasq once (leases are kept). The Control Panel changes one network's `raw.dnsmasq` one write at a
    time (read, change, write, read back), in one queue per process however many copies of the module Next.js loads
    (before 0.6.21 two writers could drop each other's line until the next refresh pass put it back). A NIC hot-plugged into a running container is brought up by YouEye's
    own DHCP client, which never touches DNS; a running container keeps the `resolv.conf` of its last start (the
    Incus file API cannot write it), so the fix takes effect at its next start.
  - One restart after the update (`lib/bridges/dns-repair.ts`): when the refresh pass adds a consumer's rule
    (a connection made before), the Control Panel restarts that consumer once, in the background, whether its
    `resolv.conf` is wrong now or only would be at a later start, so every connected app runs the fixed setup right
    away. It waits until no operation holds the app, then restarts it like the owner's Restart; it skips a container
    that is not running or has restarted since (its init PID changed: that start already had the rule). One repair
    per app at a time, in the whole process.
- **Connection environment.** A scoped proxy grant reads the consumer's app token from its primary container.
  OCI apps keep it in Incus instance configuration (`environment.YOUEYE_APP_TOKEN`). A system container uses
  its app's environment file. Existing connection records with environment mappings use the same storage for
  their resolved values. The connection restarts a running OCI consumer to apply changes. Its app update
  reapplies active mappings after rendering the new environment. Disconnect restores any value the last
  active OCI mapping replaced, or removes the key if the app had no value of its own.
- **What each side's dashboard row lists** (`pushConnectionsToUI`, `lib/bridges/manager.ts`; the UI keeps it in
  `apps.connections`, read by the gateway's proxy route and `my-connections`). A connection appears on its consumer's
  row (the `from` app), with the managed-proxy transport for a `proxy:` connection. It appears on the provider's row
  (the `to` app) only for a both-ways network connection, as the consumer's host and port (no `url`, no
  `transport`). A one-way connection and any `proxy:` connection give the provider nothing to call, so its row
  lists nothing for them. Activation, deactivation, deletion and the 30-second reconcile all use this rule (since
  0.6.16; before, the reconcile also projected every connection onto its provider: for a `proxy:` connection that
  failed every 30 s, for a one-way network connection it wrote a reverse entry, which the next pass removes).
  Every new connection is one-way. Nothing makes a both-ways one any more: changing a direction
  (`PATCH /api/bridges/<id>` with `direction`, reachable only from a Settings page of 0.4/0.5) and `direction` in
  `POST /api/bridges` went in 0.6.21. A both-ways connection a box still holds keeps working as described here.
- **Connect setup files.** Every time a connection is activated (suggestion, bundle, the target of a waiting bundle
  connection installed later, or `/api/bridges`), the consumer's `connects[].setup` file (`for: connect:<app>`, or
  from 0.6.24 `for: connect-type:<type>` once per provider of a type entry; which one runs for a pair is in
  [app-manifest.md](app-manifest.md#connections-by-type-links-and-pages)) runs with `${peer.*}` and `${self.*}`
  values. Its `target: peer` steps call the peer's main container. A failure is
  logged and does not undo the approval. **A connection to a stopped app** (or from one) is approved and its grant
  made (a stopped consumer gets its connection NIC, ACL and DNS rule in its config, and Incus brings the NIC up when
  it starts), but its file needs both apps' addresses and cannot run (before, `youeye app connect` said
  "Connected" and nothing ever ran the file): the connection is marked `rewirePending` + `wiringDeferred`,
  the approval answers `state: "waiting-start"` with `waitingFor: <app>` (`waiting-install` when the target is not
  installed), `youeye app connect` prints "Connection approved; it is set up when <app> starts" and exits 0, and
  Settings → the app → Connections shows "Waiting for <app name> to start" (`GET /api/bridges` adds `waitingFor`,
  the stopped app, to a marked connection). The app's start (or the periodic pass, after an Incus autostart) runs
  the file whole, as activation does: outside the apps' locks and within the file's own limits (Nextcloud's
  ONLYOFFICE file waits minutes for the suite's health check), started by the re-wire pass and not awaited, one at
  a time per connection; then both marks are cleared (Settings shows "Being set up now that both apps run." while
  it runs). A failure keeps them and backs off as below. Disconnecting, switching or deactivating the connection, or
  uninstalling either app, cancels a deferred wiring that runs (the setup runner's `signal`: a `wait:`, a GET, a
  `sleep:` or an address lookup under way is cut short; a command, a request that writes, a file write or a restart
  under way finishes first, within its own limit, and the file ends before its next step) and waits only for it to
  stop, then runs the `remove:` steps, so they undo all it wrote; before 0.6.24 it waited for the file to end, up to its 20 minutes when it waited
  for an app that did not answer. Meanwhile, and while another operation holds either app, no deferred wiring starts,
  and one that was about to start (the pass had reached the connection) does not run its file. A deferred wiring also
  ends when its consumer stops or starts again (checked every 5 s by its init pid; the file's own `restart:` steps
  don't count): it records nothing and backs off as a failure does, so an app the prober keeps restarting starts its
  wiring once per back-off, not at each restart. A wiring that fails while both apps run is not deferred: see the
  next point.
- **Connected, but setup failed.** A connect file that fails while both apps run (a step's command exits non-zero,
  an `http` step gets an unexpected status, an address is missing) keeps the connection approved and active, and
  says so. The connection record gains `lastWiring: { state: "ok" | "failed", at, startedAt?, step?, reason? }`: how the file
  went the last time it ran (an activation, Try again, the approval of a suggestion, a bundle, a restore, or the
  re-wiring at an app's start). `step` names the failed step (`<file> step <n> (<kind>)`), `reason` says why on
  one line: the step's own message with the end of the response or of the command's output, at most about 800
  characters, with every secret the file could see (`${secret.*}`, both apps' API keys) and every secret shape
  (passwords, tokens, keys, credentials in URLs) replaced by `<redacted>`. A later success stores `ok`; a wiring
  that waits for a stopped app, the uninstall's re-wiring mark and deactivation clear it. A record without the field
  (written by an earlier release, or a connection without a connect file) reads as "not known"; an earlier release
  ignores the field. `GET /api/bridges` includes `lastWiring`. `PATCH /api/bridges/<id>` with
  `{"action":"activate"}` still answers 200 with the active connection and adds `wiring`: how the file went in that
  run (`{ state: "ok" }`, `{ state: "failed", step, reason }`, or `{ state: "waiting-start", waitingFor }`);
  `POST /api/bridges` with `activate` adds it too. These answers and the approval's also carry `restarted: [<app>]`
  when the activation restarted an app to finish the connection (an image with no DHCP client, "A connection NIC
  added to a running consumer"). Approving a suggestion answers `state: "setup-failed"` with
  `step` and `reason`; approving a pair that is already connected (`youeye app connect <from> <to>` again) runs the
  activation and its file again. `youeye app connect` prints `connected <from> → <to>, but setup failed at <step>:
  <reason>` and exits non-zero. A bundle install reports such a connection `setup-failed` (its `error` is the
  reason), never `wired`, and finishes "with failures"; the Market keeps "<app> is connected to <other>, but setup
  failed: <reason>" under the bundle instead of "Done — wired and ready.". A restore's progress says "Connected
  <from> → <to>, but setup failed: <reason>". Settings → the app → Connections shows "Connected, but setup
  failed" with the reason, when it last ran ("Last tried <time>.") and a **Try again** button, which runs the same
  activation and shows the new result. A JSON response in the reason reads as one value (`HTTP 400: [ { …
  "errorMessage": "API Key is invalid" … } ]`); other output lines are joined with ` | `. A result is written only
  while it still applies, under the store's lock: to the same connection (not one disconnected and approved again
  while the file ran: its `approvedAt` and `activatedAt` differ), when no run that started later has recorded
  already (by `startedAt`: of two runs that overlap, a pass's slow file and a Try again or `youeye app connect`,
  the one started later is kept, whichever ends first), and not after an uninstall marked the connection meanwhile (its wiring was undone: it runs again). A run
  that could not read the consumer's installed manifest leaves the result as it was. A Try again that works also
  clears an uninstall's re-wiring mark and its back-off. `youeye app connect` sends `from` and `to` with the id:
  app ids hold dashes, so `bridge-<from>-<to>` alone can name two pairs; without them a connected pair is set up
  again only when one connection has that id. Switching a provider whose new connect file fails is a failed switch:
  the new connection is removed again (unless it was there before) and the app keeps the provider it had; the
  answer ends with "Its setup failed: <reason>". After a rollback to an earlier release `lastWiring` stays as it
  was (an earlier release neither writes nor clears it) until the file runs again on a release that records it.
  The journal's `[wire] Failed to wire <from> → <to>: <step>: <reason>` line carries the same redacted reason. On a box updated from an earlier release, a
  connection approved while its target was stopped was never wired: with both apps running, Disconnect it and
  approve the suggestion that comes back (Connect, or `youeye app connect`). Deactivating or deleting a connection
  first runs the file's `remove:` steps; a failure there is logged as well. A consumer that is off has no address:
  its steps run without it (a step that calls only the other app works), and from 0.6.24 a `wait:` for it fails at
  once when Incus says it is stopped (`stopped` in the setup runner's context): before, changedetection.io's file
  waited its 300 s for a stopped app and the Disconnect held the app that long. Uninstalling an app runs the `remove:` steps of all its connections
  (the app as the consumer, and as the app another one connects to) before it stops the app, so they can reach
  both apps and read both apps' secrets; it then deletes the connections before the containers. Before 0.6.20
  the app was stopped first, so the steps failed (SABnzbd stayed in Sonarr's download clients).
- **An app's page in the Market** shows two sections from these declarations, worked out on the box from the
  manifests and bundles of its markets (`lib/market/app-peers.ts`; nothing in the market formats is only for them),
  served by `GET /api/market/app/<id>` as `worksWith` and `packs`. The catalog's apps carry their `connects`
  (`app`, `type`, `description`) and `provides` (types) for this.
  - **Works with:** the apps it connects to (`connects[].app`, or `connects[].type` against another app's
    `provides:`) and the apps that connect to it, each with the connection's description and its state: Get (not
    installed: opens its page), Installed (nothing to connect here: this app is not installed, the installed releases
    do not declare the connection, or it would be a second provider of a type already connected), Connect (both
    installed, a connection the installed apps declare not made: approves it as above, so the consumer's connect
    file runs), Connected, or "Connected, but setup failed" (a made connection whose connect file failed the last
    time it ran, `lastWiring`: the reason, and Try again, which runs it again as Settings' Try again does). An
    installed pair joined by a link (below) is Connected, never Connect: links need no approval. Which
    connections are made is only told to an admin; anyone else sees Installed. The
    page reads the states again after its own actions and when it is looked at again. Each app is taken once, from the
    official Market when it lists it; an app no market of the box lists, and an app added by URL, is left out. The
    section is hidden when empty.
  - **Add to <app>:** every bundle the app is a member of, with the members the box does not have and one button
    that installs the bundle (as on the Market's home: the question about household folders and kept data first, then the progress); it adds
    only those members and wires the bundle's connections. Hidden once every member is installed; a bundle just
    installed from the page stays there with its result until the page is left. What an install left undone (a
    member that failed, a connection not made, a connection whose setup failed, with the reason) is listed under the
    bundle, here and on the Market's home, until the next install. A pack for an app is a bundle that contains the
    app.
- **Bundles.** `POST /api/market/bundles/<id>/install[?source=<id>]` installs the missing members in the listed
  order, then approves and wires the bundle's `connections`. When members use household folders, the Market first shows
  what each would see, with the warning about private folders and the internet, as the install dialog does
  (`GET /api/market/bundles/<id>/folders[?source=<id>]`, admins only: `{ apps: [{ appId, name, view, internet,
  problems, refusals }] }`). A member whose folders this box can't give holds the Install button, and the install
  itself refuses the whole bundle before any member is installed. The bundle comes from the named source, else the
  official Market; a custom source must be accepted. Every member installs from the bundle's source and is recorded
  with it, household-only (no public access). It is safe to run again. A connection whose member is not
  installed (its install failed) is reported as pending and not recorded; running the bundle install again
  wires it. A connection the bundle approves is no longer listed among the suggestions (`youeye app
  suggestions`; before 0.6.21 it stayed there as "ready").
  Members install as the signed-in administrator, as a single install does: a member removed before installs
  again for its owner (since 0.6.21; before, a member uninstalled from the box failed with "Retained
  application data requires explicit owner adoption"). A member whose data was kept asks the install dialog's
  question first: the Market reads each member's `GET /api/market/app/<id>/retained?source=<the bundle's>` and installs the bundle only
  when every such member is adoptable and adopted; each comes back in the version it was kept with, and the household
  folders asked about are that version's ([Kept data](#kept-data)). A member that can't come back this way (`reason`), or
  whose data came from an app added by address or file, has to be installed on its own first; the body `{ "adoptRetainedData": ["<member>", …] }` names
  them (an invalid body is refused with 400, a session without an active administrator with 403).
  A member that is not installed and asks for a required value (`inputs:`) stops the bundle before any member
  installs: the stream ends with "Bundle install failed: <app> asks for values only you have …", naming it. Install
  that app on its own first (where the dialog asks), then the bundle again.

`${peer.api_key}` and `${self.api_key}` are each app's secret named by its `api_key:`, read from its own secret
store. Both manifests come from the frozen installed copies.

### Links

A link (`connects: - link: true`, from 0.6.24; the format in
[app-manifest.md](app-manifest.md#connections-by-type-links-and-pages)) is a connection that needs no network path:
the consumer's file configures the consumer alone, for example a menu entry that opens a page provider's page.
`lib/bridges/link-manager.ts` makes, runs and removes them.

- **Made on their own.** No suggestion, no approval, no connection NIC, ACL, DNS rule or gateway grant. Every
  installed consumer with a link entry gets one link per installed app it reaches (the `app:` link entry naming
  that app, else its first link `type:` entry the app provides). Installs, updates, restores and uninstalls ask
  for a link pass in the background (`requestLinkReconcile`), so none of them waits for another app's file; the
  Control Panel's start and an install's rollback ask for one too. An app counts once its install has committed
  (`lifecycleState: active`): one still being installed, which a rollback or the cleanup after a Control Panel
  restart may yet remove, or one whose uninstall did not finish (`cleanupPending`), neither gets links nor loses
  the ones it has until that ends: the forced cleanup that removes its record (`youeye app remove --force`, the
  network pass finishing a removal, the cleanup of an interrupted install) asks for a link pass too, so the other
  apps' links to it run their `remove:` steps then.
- **Where its file runs.** Inside the consumer only, with the provider's non-secret `${peer.*}` (`runLinkWiring` in
  `lib/market/wire-runner.ts`: no address lookup, nothing sent to the provider), under the consumer's lifecycle
  hold. A consumer that is stopped, or that another operation holds, keeps the link waiting (`pending: "wire"`); the
  re-wire pass (every app start and the 30-second round) starts a link pass while one waits. A run has 2 minutes.
- **Updates and the address.** An update or a restore of either app runs the file again for every link that is on.
  A consumer release that no longer declares the entry drops the link and runs nothing. After a domain change,
  a link whose file uses `${peer.public_url}` runs again with the new address.
- **Removal.** Uninstalling the provider runs the consumer's `remove:` steps with the values the file last ran with
  (kept on the link: `${peer.id}`, `${peer.name}`, `${peer.public_url}`, `${peer.page.*}`), then the link goes; a
  stopped consumer runs them at its start. Uninstalling the consumer drops its links and runs nothing.
- **Turn off / Turn on.** Settings → Apps → either app → Connections lists the app's links ("Shows <app>'s page" on
  the app that shows it, "<app> shows this page" on the other; "<app> uses <app>" for other links), with whether it
  is set up, waits for its app to run, failed (with the reason, when it last ran and Try again) or is off. Turn
  off runs `remove:`; the link stays off across updates, restores and restarts until Turn on runs the file again.
  A failure is kept on the link (`lastWiring`, as a connection's) and not retried by itself until the consumer's
  next start or restart (the file, or the undo of a link turned off) or an update of either app; Try again repeats
  what failed at once. A Control Panel restart alone retries nothing.
- **API.** `GET /api/bridges/links[?appId=]` (admin) lists the links, of an app as consumer and as provider:
  `{ links: [{ id: "link-<from>-to-<to>", from, to, entry: "type:<t>" | "app:<id>", on, pending?, gone?, values?,
  lastWiring? }] }` (`gone`: the provider is gone and its undo still waits). `POST /api/bridges/links`
  `{ from, to, entry, on }` (admin, CSRF) turns one off or on and answers `{ ok: true, link }` with the link as
  stored after its run (404 when there is no such link). It is an operation on the consumer: busy while another
  holds it, like an app's start.
- **The store.** `/var/lib/youeye/bridges/links.json`, beside `bridges.json`, written atomically under its own lock.
  Links are never in `bridges.json`, so `GET /api/bridges` and an earlier release (after a rollback) see only
  network connections, unchanged. A missing file reads as no links; an invalid record is dropped on read, not
  the store.

## Updates

`GET /api/market/updates` lists apps with a newer version.
`youeye app update <id> [-y] [--allow-setup] [--allow-folders] [--set name=value …]` calls `POST /api/apps/<id>/update`; `--all`
reads `GET /api/market/updates` and calls the same route for each app with an update (without `--allow-setup`,
`--allow-folders` or `--set`, which are only for one named app). `youeye app check-updates` calls `POST /api/apps/check-updates`. `POST /api/market/update`
(SSE, used by Settings → Apps) and `POST /settings/api/apps/<id>/update` (JSON for a Market app, used by the
dashboard's Apps panel) end in the same `updateMarketApp`.

An update waits its turn in the app queue ([above](#installs-and-updates-wait-in-one-queue)); its stream starts with
its place there.

The progress stream never carries the engine's own messages, which can hold command output, paths or secrets. It
names the stage the update is in (`updateStage`), each once and in this order, with that stage's fixed text and the
percent: `download` "Downloading the new version", `stopping` "Stopping the app", `restore-point` "Making a restore
point", `new-image` "Putting the new version in place", `starting` "Starting the app", `health-check` "Checking that
the app works", `done` "Finishing", `answering` "Waiting for the app to be ready" (`lib/market/update-stages.ts`). Settings → Apps, the dashboard and the Market say
the stage in the screen's language; the CLI prints one line per stage with its percent ("Stopping the app (30%)"),
and its place in the queue once. Steps the updater writes only from fixed words and names it knows are also shown as
they are (`shown`): the new image's download ("Downloading the new version of `<app>`... 45%") and an own-database
move's stages ("Moving the database to PostgreSQL 18: saving the database...", then "Moved the database from
PostgreSQL 16 to PostgreSQL 18"); the CLI prints one of those again only when its words change, not its number. A
finished update says "Update complete; the app's data was kept." once the app answers. When the app does not answer
within its health check's own time (at most two minutes), the message ends with "`<App>` is still starting; it opens
once it is ready." (`stillStarting` in the stream, with the rest of the message as `finished`; `still_starting` in the
JSON answer; [app-update-transactions.md](app-update-transactions.md#after-the-commit-the-app-answers)). Settings →
Apps keeps the update's row until then, though the new version is already recorded.
Since 0.9.0; from 0.6.22 every other step said
"Updating application...".

The CLI's progress stream is only a view: a dropped stream of a Market app's update (`unexpected EOF`, a reset, or
a stream that ends without `completed`, `failed` or `pending`) does not fail the command. It prints "Lost the live
progress; following the update…", then reads `GET /api/market/update/status?appId=<id>` every 3 s until the
update's returned `result` is there (the Control Panel records it as the update returns, in the stream's words;
see [app-update-transactions.md](app-update-transactions.md#entry-points)), and prints it: exit 0 only on success.
A commit is not the end: cleanup and access reconciliation follow it and can still fail, so a committed operation
is not reported before the result. The update is this one when its operation's id differs from the operation
before the request (or it was seen pending); an update that ended without an operation (already up to date,
refused) is this one when its result is newer than the one before. An update that returned with its operation
still pending (reopening or cleanup unfinished) ends the follow at once with exit 1 and its message, which names
`youeye app recover <id>`. If the Control Panel restarted (no result, and no update running), the follow reports
the operation record ("Update complete", rolled back or recovery required) and says the final result was not
recorded; with no new operation either, it names `youeye app info <id>`. It gives up after 30 minutes and names
`youeye app info <id>` and `youeye app recover <id>`. Built-in apps (Pointer, Caddy, Pi-hole, Postgres and
the core components; the status says `market: false`) have their own updaters and are not
followed: a lost stream is reported at once. A stream that ends in `pending` exits 1 too, and `--all` exits 1 when
any app's update did not succeed. `youeye app install <id>` follows a dropped stream the same way through
`GET /api/market/install-status?app=<id>` (the install is recorded before the stream opens) and ends with the
stream's "<name> installed successfully!"; `--url` installs are not followed (the app's id is in the manifest the
Control Panel reads).

- The new manifest comes from the app's recorded source, else the official Market (never another source): the same
  market, which must still be on and accepted and is refreshed first; or the URL of an Added app. Native apps are no
  exception (0.6.20). The update check asks the same source and never re-points an app (see
  [Markets and consent](#markets-and-consent)). Apps added by URL get update offers too.
- **An app whose source id now names another market address** than it recorded is not updated: the answer is 403
  `source-changed` (JSON) or an SSE `failed` event with `code: "source-changed"`, and the update check offers
  nothing and stores `updateBlocked { code, message }` on the installed-app record. Only an explicit switch in
  Settings → Apps → the app moves it to that source. An app whose market is gone gets `updateBlocked` `source-unavailable` ("no
  update source") the same way, and a native app installed from the channel whose market does not list it gets
  `not-in-market` ("No update source: <id> is not in the YouEye Market"; an update answers 409); it keeps running.
- **An app added by URL whose setup files changed** is not updated without `allowSetup: true` (`--allow-setup`; the
  update panel says "Setup steps changed" and asks). Nothing is changed before that: the answer is 409
  `setup-changed` (JSON) or an SSE `failed` event with `code: "setup-changed"`, both listing `setups`. The Added
  entry's stored manifest is replaced only after a successful update.
- **A new version that wants more of the household folders** waits for an admin (`folders-widened`, `allowFolders`,
  `--allow-folders`), and one whose folders this box can't give is refused (`folders-refused`): see
  [Household folders](#updates-and-household-folders).
- **A new version that adds a required input** (`inputs:`) waits for its value: nothing is changed, and the answer
  is 409 `input-required` (JSON) or an SSE `failed` event with `code: "input-required"`, both with `inputs` (help
  filled in with the app's address). Settings → Apps asks for them and updates again with `inputs`; the dashboard's
  Apps panel says to update it in Settings. A value given for an input that already has one is refused
  (`input-invalid`): it is changed in Settings → Apps → the app.
- Only a newer `version` is installed (`src/lib/version.ts`): a new image digest under the same version is never
  offered. An update that needs a newer YouEye is refused (`requires-newer-youeye`) and waits. Checks run 45 s after
  the CP starts and then every 6 hours (plus up to 10 % jitter), and ask the markets first. Updates are installed
  automatically the first night they are on offer ([Automatic app updates](#automatic-app-updates)).
- **The new version is downloaded first, while the app still runs.** Each new OCI image, pinned to the digest its
  registry gives, goes into the box's image store (`POST /1.0/images`; one already there is used as it is) before
  anything stops; the update shows the download's progress in its own words ("Downloading the new version of
  `<app>`... 45%", "... from its registry", "... unpacking"; never Incus's own text), retries brief network failures and gives a download up to 60 minutes. Its storage pool needs about
  four times the image's compressed size free beside the restore point, else `insufficient-recovery-capacity`. A
  download that fails ends the update before it starts (`image-download-failed`; the journal says "The new version of
  `<app>` could not be downloaded: …. Nothing was changed; `<app>` kept running.", the CLI and the page "Update not
  started: the new version could not be downloaded."); there is no journal operation, and the nightly update counts
  it as a skipped night. Since 0.6.22; before, the image was pulled during the rebuild, with the app already stopped. The images stay in the store until the box's image pruning removes those no container
  uses.
- A pin names the repository and digest alone. Put the version tag in a comment above the image. Catalog
  validation and the runtime both reject a combined tag and digest and show the corrected reference. Before
  the update opens a journal or stops the app, it checks the image user's access to the generated files.
- Generated files must stay in backed-up folders, including when mounted through an alias.
- An app or sidecar can mark a private download folder `backup: false` (YouEye 0.11.0). An Ollama model store
  containing only downloads is one example. Neither app nor whole-box backups include its contents. A restore
  recreates the folder empty. Update checkpoints reserve no space for it and a rollback leaves it untouched.
  An update can change the setting without replacing the volume. Removing the app with kept data keeps it.
- Before the change the update takes a checkpoint: scoped metadata, a stopped runtime copy of each container,
  Incus volume snapshots and a logical dump of the app's PostgreSQL database. Containers are then stopped, rebuilt
  from the downloaded image by its fingerprint (no registry is read while the app is down; env and `files:` written
  again) and health-checked. A failure restores
  the checkpoint. Database migrations are the app's own, on first start.
- Refused: a changed container set (sidecars added, removed or renamed), changed storage (a `data:` path added or
  removed) and a changed database mode or name (`update-inventory.ts`). An update also fails when a new env value
  needs something the install never created: a new `${database|sso|identity|youeye|ai}.*` mapping that resolves
  empty (`update-configuration.ts`).
- **A secret new in the release** (in its `secrets:`, never declared by the installed version) is generated during
  the update (since 0.6.20), per its spec, just before the configuration is written, so a new
  `${secret.<name>}` (say the admin password of an app moving to its own login) resolves. Each is one journal step
  (`generate-secret-<name>`); a rollback, also one resumed after a restart, deletes exactly those, never a secret the
  app had.
- **A secret the installed version already declared is never made again** while that version uses it, also when it
  reads as missing, empty, whitespace only or unreadable: the app's data (an encryption key, a session secret) was
  made with the old value. An app installed before 0.6.3 kept its secrets at `app-<id>/<file>`, which the store
  (`app-<id>/secrets/<name>`) does not read. The update stops before changing anything:
  `installed-secret-missing`, naming the secret, never its value. The owner sees that message as it is (the CLI, the
  dashboard; since 0.9.0, before only "Update failed"), and it says what to do: restore the app from
  a backup made before the secret went missing, or, if you know nothing used it, `youeye app secret generate <app>
  <name> --yes` (without `--yes` it only explains that a new value can make data saved with the old one unreadable;
  it refuses a secret that has a value or cannot be read, and a name the installed version does not declare, and
  never prints the value; `POST /api/apps/<app>/secrets {generate}`, administrators only), then update again.
- **A secret no YouEye ever wrote is generated** (since 0.9.0): before 0.6.20 an update did not generate a secret its
  release added (`${secret.x}` rendered empty), so a box that took such a release as an update has it declared with no
  file, and every later update stopped on it (Open WebUI's `admin_password`, added in 0.13.4.1). When the secret has
  no file at all (not an empty one, not one where an install before 0.6.3 kept it, not an unreadable one), and the
  installed version uses it nowhere a running install ran (`env`, containers and sidecars, jobs, config templates,
  routes, `api_key`, the database, setup files other than `setup/install.yaml`, which runs only on a fresh install;
  `credentials:` only shows it), it is generated like a new one, in its own `generate-secret-<name>` step, and the
  update log says "Generated <name>: no earlier YouEye wrote it, and nothing used it" (`neverWrittenSecrets` in
  `manifest-secrets.ts`). A restore (and a reinstall from kept data) applies the same rule to the restored files: a
  backup of such a box has no file for it either, and a box on the OCI line (0.8 and later) can take its apps only
  by a restore from one. It is generated once nothing stops the restore, listed in `lateSecrets`, and removed again
  if the restore rolls back. The install's recovery record names it (`restoreGeneratedSecrets`) before it is written,
  so when a restart cuts the restore off, the cleanup that keeps the app's data removes it too and the next restore
  generates it again. Any other missing secret still stops it ("Restored secret <name> is missing";
  `restoredSecrets`).
- **The shown credentials are the new release's:** the install record's `credentials` is written from the new
  manifest's `credentials:` (Settings → Apps → Credentials, `GET /api/market/credentials`), and cleared when it has
  none; a rollback puts the previous ones back. A secret an update generated that the new release uses only in
  `setup/install.yaml` is listed in the record's `lateSecrets` (since 0.9.0): the install setup never ran with it on
  this box, so the account built on it was never made, and a credential on it shows "Not set up on this box"
  (`notSetUp: true`, no password) instead of a password that would not work. A name stays until a release no longer
  declares it (a later release that uses it elsewhere still makes no account); a rollback puts the previous list back,
  and a restore from a backup or a reinstall from kept data (neither runs the install setup) keeps the backed-up or
  kept record's list. A secret an update generated between 0.6.20 and 0.9.0 is not in the list (those updates did not
  record it), so such a box still shows its password.
- **`exec:` follows the release**: the record's `execSidecars` is the new manifest's, and the reopen after
  the update (or after its rollback, with the restored record) registers the Docker API stand-in again, or removes it
  when the record no longer has `exec:`.
- **The YouEye ID client follows the release's back-channel logout endpoint** (`sso.backchannel_logout`): when the
  app has a client (sign-in on) and the new release gives another URI than the client's (`https://<app host><path>`)
  or none, one journal step (`set-sso-backchannel-logout`, `update-sso.ts`) sets or clears it before the new release
  starts; a rollback writes the URI from before (kept in the recovery plan; an unreadable identity database only
  warns). An app with sign-in off gets it when sign-in is turned on. A release older than 0.6.24 that recovers such
  an update does not know the step: the client keeps the new URI until the next update or a sign-in change.
- **Sign-in added by an update** (0.11.0+): a release that adds `sso:` to an app installed without it, whose sign-in
  needs no `setup/sso.yaml`, gives the app what an install with sign-in gives it, in journal steps before the new
  release starts (`update-sign-in.ts`): the YouEye ID client and its admission binding (`create-sso-client`), the
  box's CA bundle mounted read-only with `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS`
  (`stage-identity-trust`, `attach-identity-trust`), and the path to YouEye ID with its egress rule
  (`open-identity-path`). The new release then starts with its `sso.env` filled in. A rollback removes the client,
  the bundle the update staged and the path, and restores the egress rule and the app's recorded sign-in settings.
  If a client already exists, the update refuses to replace it. An app whose sign-in needs a setup file keeps it off
  after the update; the owner turns it on in Settings → Apps. A release that sets or clears `sso.public_issuer`
  changes the issuer of the app's existing client (`set-sso-issuer`); a rollback writes the old one back. If any of
  these sign-in changes cannot be undone, the app stays in maintenance and keeps its recovery points until
  `youeye app recover <id>` can finish the rollback.
- Setup files do not run. Existing secrets, volumes, the YouEye ID client and the Pointer key are kept. A database
  sidecar keeps its running PostgreSQL (it is not rebuilt). The new manifest becomes the frozen copy, so changed
  setup files run later, from that copy: when sign-in is turned on or off, after an address change, and when a
  connection is activated.
- A native app is updated by version like any app, and by package: with the same `source.package.sha256` as the
  installed `standalone.tar` its manifest decides, not the version name. The same manifest is no update ("already up
  to date"); a new one that configures the app the same way (a new version name or `requires`) is taken record only,
  no download or restart, once this box meets its `requires.youeye` and unless its version name is lower
  than the installed one; one that configures it differently is an ordinary update of the same package. A
  new `standalone.tar` replaces `/opt/app` (see [native-apps.md](native-apps.md)). A native app installed from the
  channel before 0.6.20 first moves to its market the same way, record only, when the market pins the package it runs
  (the update check, 45 s after every start, and `youeye app update` do both).

### Automatic app updates

Installed apps update by themselves at night, majors included, in the first update window in which the box's market
offers the update (since 0.6.22, without the earlier day's wait since 0.8.0; on by default, new and existing
boxes alike). With the automatic System updates on, Pi-hole, Caddy, PostgreSQL and YouEye AI update in the same
window ([The System's parts at night](#the-systems-parts-at-night)). Code: `control-panel/src/lib/market/auto-update/`.

- **When.** The update check records, per app, the version on offer, the `sequence` of the market state in which the
  box first saw it (the market's commit time; for an app added by URL, the time of the check) and the box's own time
  (`installed-apps.json` `candidateSeenVersion`, `candidateSeenSequence`, `candidateSeenAt`). They stay while the
  same version is on offer, are set again for a newer one and are cleared when nothing is offered (an app its market
  no longer lists has no update source, `not-in-market`). An update on offer is **due** at once: the first window
  installs it. The fields stay for what reads them (an older Control Panel after a rollback waits its day on them).
- **The job.** A Control Panel timer ticks once a minute (`startAppAutoUpdates`, after app update recovery). It acts
  only inside the update window of Settings → Updates (03:00–05:00 box time by default; the `updates:` block of
  youeye.yaml, `apps: false` turns it off), after the System job of that night has finished or was not needed, and
  never starts an update while a backup set or a restore runs (a set that starts during the job's update backs that app up
  once the update has ended). An app update that waits for recovery holds the System job every night
  (`busy`) until the owner recovers that app; the other apps don't wait for it (any other unfinished work is waited
  for, so the System job keeps its turn first). At the start of each night, and again every 30 minutes while the
  window is open, it reads the markets again (the update check), so an update that comes out during the window is
  installed in it. Then it updates the System's parts (below), and after them takes **one app per tick**, in app id
  order, through the ordinary update
  ([app-update-transactions.md](app-update-transactions.md#automatic-updates)): restore points first, rollback on a
  failure. An update that started inside the window finishes after it; no new one starts after the window ends.
  Native apps are included; YouEye AI and the system containers are the System's parts (below).
- **Left alone:** an app whose own switch is off (install.json `autoUpdate: false`; Settings → Apps → the app →
  Updates, `PATCH /api/apps/<id>/auto-update {autoUpdate}`, `youeye app auto-update <id> on|off`; a restore keeps
  it), an update that is blocked (`updateBlocked`) or a pending channel switch, and an app whose earlier update waits
  for recovery.
- **Held** (one bell notice to admins; never tried again until the owner updates the app or the market offers another
  version): the catalog says the update needs a person (`manual_update:` with the installed version below its
  `before`, [app-manifest.md](app-manifest.md#updates-that-need-a-person-manual_update)), or the update needs
  something from the owner (`input-required`, `setup-changed`, `folders-widened`, `folders-refused`, `source-changed`).
- **Skipped** (tried again the next night, no notice): the update could not start or failed before its apply phase,
  mostly because there was no room for the download and the restore point (`insufficient-recovery-capacity`) or the
  new version could not be downloaded (`image-download-failed`); nothing was changed. After
  three nights in a row it is held with a notice (`skipped-nights`).
- **Failed** (one notice): the update failed after its apply phase and was rolled back, or its recovery waits for the
  owner. That version is not tried again automatically; a newer one is.
- **Installed:** a quiet entry in the update history (`/var/lib/youeye/state/update-history.json`, Settings → Updates
  → Recently updated) with the new version's `listing.release_notes`, folded under "What's new" on its row; no notice.
  An update that added a shared folder names it (`addedSharedFolders`; the row says "Audiobookshelf now uses the
  shared folder media.").
- What the job remembers is in `/var/lib/youeye/state/app-auto-updates.json` (`youeye.app-auto-updates.v1`: the
  night, the apps tried that night, and per app the held, skipped or failed update with its from and to versions; an
  entry stops counting when either version changes; `parts` holds the same per part, `checkedAt` the last check).
  `GET /api/market/auto-updates` (admin) lists where each app with an update stands: `due` (tonight), `held`,
  `skipped`, `failed`, `off`, `box-off`, `pending`; and each System part with an update (`part: true`): `due`
  (tonight), `box-off` (automatic System updates are off: only the Update button installs it), `failed` (tonight's
  failure), `skipped`, `held`. The health monitor's "Updates available for N apps" counts only apps the job does not
  take care of.
- A Control Panel rolled back to a release before 0.6.22 has no job: it lists updates as before and ignores the new
  fields.

#### The System's parts at night

With the automatic System updates on (Settings → Updates, `updates: system:`), the same job also updates the parts of
the System that change without a System release: **Pi-hole, Caddy and PostgreSQL** when the image they run differs
from the one this release pins (`system-images.ts`), and **YouEye AI** when its channel offers a newer release. The
app switch (`apps:`) does not matter for them; the System switch does.

- **When.** In the update window, after the System job of that night (the same wait as the apps), before the apps,
  one at a time in the order Pi-hole, Caddy, PostgreSQL, YouEye AI. A part that waits for other work (`busy`: an
  update, a backup or a restore holds the box) is tried again the next minute, and the parts after it wait too.
- **How.** Each goes through the path of its Update button in Settings → Apps: a system container through
  `updateSystemContainerAtNight` (`lib/apps/system-container-update.ts`; a check for open critical health issues, the
  new image downloaded first, its health check and the rebuild on the previous image when the new one fails (its
  volumes stay as they are; there is no snapshot); the maintenance
  and database acknowledgements are implied by the automatic System updates being on), YouEye AI through
  `updateLXDApp` (`lib/apps/lxd-updater.ts`; the old container is kept and started again when the new one fails;
  an update that could not put it back counts as waiting for recovery).
  While one runs it holds the platform lifecycle lock, which Spine's System job sees as work in progress and waits for.
- **Never taken:** a PostgreSQL major move (it moves with a System update), an untracked system container (one
  without a recorded pin is adopted by hand), and a YouEye AI release that needs a newer YouEye.
- **Installed, failed, skipped, held** much as for apps: an installed or failed one is an entry in the update history.
  One that failed and was put back gets one notice and is not tried again that night; one that could not start is
  skipped without a notice; either is tried again the next night, and after three nights in a row it is held
  (`skipped-nights`, with a notice unless that update was already told as failed). A part left out of a night's list
  (Incus or the channel did not answer) keeps what the job remembers of it. One that failed and could not be put back (`recovery-required`) is held at once, with a
  notice: nothing is tried again by itself. A held part waits until the owner updates it or another version is on
  offer.
- **Settings → Apps → updates** shows "Tonight" on each such row while the System switch is on; with it off, the row
  says it installs only when the owner updates it.

## Apps that serve AI models

An app whose manifest has `provides: - { type: ai-models, port: N }` (Ollama, LiteLLM, LocalAI;
[app-manifest.md](app-manifest.md#apps-that-serve-ai-models-provides---type-ai-models)) serves an OpenAI-compatible
API. Once it is installed, its models are a provider in YouEye AI (Settings → AI → Providers, "From the <app> app")
for **everyone the app lets in**: the people its access admits ("Who can use it"; Only me is the owner alone). Nobody
types its address or key. An app such as Ollama can have an API address and no web page. Its Settings → Apps page
has no **Open** action, and the dashboard's drawer and All apps lead to its connection instructions.

- **What the Control Panel sends** (`src/lib/pointer/app-providers.ts`): one record per app on Pointer's platform API,
  `PUT /api/platform/v1/app-providers/market:<appId>` as the lifecycle actor, with the app's name and icon as its
  dashboard registration holds them. The provider list and detail use a same-origin URL for the installed image or
  named Lucide icon, with a letter when neither is available. Pointer supplies those URLs separately from the v1
  catalog and model group responses. The name comes from the install dialog or the manifest. A person's own
  rename in Settings → Apps is theirs alone and stays out of YouEye AI, whose list is the box's; a failed read of the
  registration keeps what YouEye AI already has. The record also includes `provider: { api: openai-chat, base_url: http://<the main container's address>:<port>/v1,
  key }` (the key is the app's `api_key:` secret, none without one), `state: running | stopped`, and `people`: every
  active YouEye ID person the app's access policy admits, each as the YouEye ID subject their management assertion
  carries. An app no longer installed, or whose release dropped the entry, is `DELETE`d. The install record keeps
  nothing: Pointer's table is the record. Pointer reaches the app at its address on the app's own network
  ([pointer-runtime.md](pointer-runtime.md)).
- **When:** after an install commits (and after its rollback), an update, an uninstall, a restore, an app start,
  stop or restart, an access change, and a person added, removed, disabled, restored or moved between groups. The
  Control Panel also checks all app providers when YouEye AI starts, restarts or updates, at Control Panel start,
  and hourly. Passes run one at a time. If YouEye ID or YouEye AI cannot provide the facts, the pass leaves the
  providers as they are. Failures are logged once per cause. A failed provider write names the app separately, even
  when another app fails with the same error. Failed passes retry at the next change or after 1, 5 and then every
  15 minutes. When an app's own facts cannot be read (for example, its key or address is missing), the pass leaves
  its provider as it is and logs why. An app being installed or removed is left until that ends. A YouEye AI
  release without app providers (no `appProviders` in its capabilities) is skipped with one log line.
- **A stopped app** keeps its people; YouEye AI says "The app is stopped" and offers none of its models until it
  runs again.
- **What a person can do:** use **Test model** as soon as their models are available, or pause and resume the provider. They can't edit or remove it: it goes when the app is removed in
  the Market. Its models are read from the app every few minutes, so models pulled later (Ollama) appear on their
  own. A person who had no working provider gets one of its models picked for them.

## The GPU

An app whose manifest says `gpu:` uses the box's AMD or Intel GPU ([app-manifest.md](app-manifest.md#the-gpu-gpu)).
Its "Uses the GPU" switch is in the install dialog and in Settings → Apps → the app; Settings → System shows the box's
GPU under the meters ("No GPU: apps use the processor" without one).

- **`GET /api/system/gpu`** (admin): the box's GPUs, `[{ vendor, driver, pci, render, product?, supported, used }]`,
  read again from Incus; `used` marks the one apps use; `[]` without a GPU; 503 when the box could not read them.
  `?with=memory` answers `{ gpus: [...], memoryMiB }`, the box's memory too (null when Incus did not say), for the
  install dialog's line on what stays on the processor of a small box (`gpu.memory`).
- **`GET /api/apps/<id>/gpu`** (admin): `{ use, required, on, active, host, known, lowMemory? }`; `lowMemory`
  `{ use, neededMiB }` when the box has a GPU but less memory than some of the app's containers need to use it (those
  uses stay on the processor); 404 for an app without `gpu:`.
- **`PATCH /api/apps/<id>/gpu`** `{ on }` (admin, CSRF): turns the switch on or off while holding the app. A change
  that keeps every image plugs `gpu0` in or out of the running containers and runs `setup/gpu.yaml`; one that swaps a
  sidecar's image runs the update transaction with the installed release and answers when it is done. A stopped app
  gets its device now and its setup file once it runs again. Refused: 409
  for an app still installing, for turning off a GPU the app needs, and for turning it on where the box has none; 503
  when the box could not tell.
- **CLI:** `youeye gpu`; `youeye app gpu <app>` shows the switch, `youeye app gpu <app> on|off` changes it (it waits for
  an image change as long as for an update).

## Notifications

An app with `notify:` in its manifest sends its messages into YouEye's notifications, on from a new install and off after
an update that brings it until an admin turns it on. The switch, who gets a message that names no one, and the
addresses for wiring any app by hand are in Settings → Apps → the app → Connections:
[app-notifications.md](app-notifications.md).

## Start, stop and restart

`youeye app start|stop|restart <id>` and `POST /api/apps/<id>/control` with `{ action }` act on all of the app's own
containers and record the wanted state, so a stopped app stays stopped. Shared system services are not touched.

## Uninstall

`POST /api/market/uninstall` with `{ appId, keepData }` (in the UI: Settings → Apps → the app → Uninstall, also for an
app its market no longer lists). **The API and `youeye app remove <id>` keep data by default.**
Use `--delete-data` to delete the app's own data. Before YouEye 0.11.0 the CLI required `--keep-data` to keep it.

An unfinished update blocks removal (409 `recovery_required`), even with `--force`. Try `youeye app recover <id>`.
After a failed recovery, Health and the app's detail page offer a way out. Remove the app, then open Market
as its owner, install it and choose to use its [kept data](#kept-data). When adopting that data, YouEye restores the permissions of a generated
start script if its contents still match the manifest. It leaves edited files alone.
A repair interrupted after the original file was removed can resume from the kept record.
If rollback lost a container during replacement, a verified copy from its update supplies the missing root.
The removal records its verified outcome before retiring the install record. A restart can finish this step
even when that record is gone. A later keep request stops pending deletion before the next container or data step.
Even an explicit deletion after failed recovery temporarily saves isolated copies of the app's roots.
A keep request during route cleanup can still use them after the containers are gone. Otherwise the
copies are removed once deletion is verified. Under the app lock and journal executor, removal frees the checkpoints
and records the outcome in the update history. The support report keeps the cause and time of the failed attempts.

The uninstaller decides only from `install.json`. It first runs its connections' `remove:` steps while the app
still runs (see above; a failure never blocks the uninstall, also one of a step with `allow_failure` against the
other app, e.g. Sonarr stopped: it is returned in `warnings`, and `connectionsLeft`
`[{appId, name}]` names the apps that may still list it; Settings → Apps shows them after the uninstall, e.g.
"Sonarr may still list SABnzbd: remove it in Sonarr's settings.", and `youeye app remove` prints the same lines
after its success line, with the app's id for the removed app), then stops the app's
containers, deletes its connections, then deletes containers by their recorded names and only when they carry this
installation's tag (a job container a restart left behind too), routes
by exact host name (the app's own and its other web addresses), the OAuth client, DNS entries,
the CA directory, the dashboard registration and, last, the app network. Nothing is matched by name prefix.
An uninstall that does not complete after the `remove:` steps ran (for example the credential revocation fails, and
the app stays installed and stopped) marks its remaining active network connections `rewirePending` in the
connection record: they are still recorded active, but their wiring was undone. The periodic reconcile pass
(every 30 s, started and not awaited, one at a time) runs their connect files again and clears the mark once both
apps of a connection run, which also covers an app that came up by Incus autostart or kept running. Each
re-wiring holds both apps' lifecycle locks and the bridge lock, like activation, so it never runs beside the peer's
uninstall or update; inside them it checks again that both apps run, reads the mark again and clears it only while
it is still set. The connect file gets at most 20 s there (its `wait:` steps included), so an app that runs but
doesn't answer holds the two apps for 20 s at most. A busy app keeps the mark for the next pass; a wiring
that fails keeps it and is tried again after 30 s, then 1, 2, 4, 8, 16 min, then every 30 min. An app's start or
restart doesn't wire inline: the owner's start or restart clears its connections' back-off (YouEye's own restarts,
such as the DNS and route repairs, leave it and the app's crash-loop count as they are), and every start asks the re-wire watch (every 5 s, started at
Control Panel start apart from the reconcile round, which can return early) to start a pass, so they are wired within
seconds. A connection whose wiring was deferred at its approval (above) is wired the same way, but outside the
locks and without the 20 s limit; an uninstall that does not complete turns its mark into the uninstall's own.
The back-off and the requests are one state per process (`Symbol.for('youeye.bridge-rewire')` on
`globalThis`: Next bundles the module more than once), and a start during a failing try wins over that try's back-off.
Retrying the uninstall deletes them as usual.

- **Delete data:** also removes the volumes, the secrets and `/var/lib/youeye/app-<id>/` (its `inputs/` and the
  chosen sign-in in `sign-in/` with it), and drops the shared database and role, but only if this installation
  created them.
- **Keep data:** volumes, database, secrets, inputs and a chosen sign-in stay; the admission record becomes `retained`. A later install
  can adopt the data only through the app's active owner (`adoptRetainedData`; [Kept data](#kept-data)).
- **Shared folders** (`shared:` in the manifest, the Incus volume `ye-shared-<group>`) belong to the household, not
  to one app: no removal deletes one, in either mode and also when the last app on it goes, and neither does a
  restore's removal of the app or an install's rollback (a folder that install made may already hold files). The
  removal counts a shared folder left behind as removed, and `youeye orphans` never lists or cleans one. One no app
  uses is deleted only on purpose ([Shared folders](#shared-folders)).

Left behind on purpose: the app's revoked gateway credential in `/var/lib/youeye/state/app-service-credentials/<id>/`
(no secret; it keeps the revision the UI expects, so a reinstall continues from it). A delete-data removal, once
its delete is verified, also deletes the operation record `/var/lib/youeye/networks/operations/<id>.json` and the
app's lifecycle lock `/var/lib/youeye/state/app-updates/executors/app-<id>.lock`, so nothing of the app is left in
the Control Panel's state and a reinstall right after starts clean; after a keep-data removal the operation record
stays until it is pruned, 24 hours after the operation ends. A removal that went through but found an instance
already stopped no longer logs that as a failed stop.

### Kept data

An app removed with its data kept comes back **in the version it was removed with**, whatever the Market offers by then,
and updates as usual afterwards. Its data fits that version only: an update may have to change it first.

- **What a removal keeps.** `retained.json` carries the app's description (`keptSource`: its manifest and setup files as
  they were installed, the same as `install.json`'s frozen copy, with their digest), where the app came from, and the
  record of its containers, volumes and packages. A removal that is finished later keeps it too.
- **An install over it** (`adoptRetainedData: true`) takes manifest, setup files, version and digest from there
  (`lib/market/install-source.ts`), before anything is checked: ports, `inputs:`, a chosen sign-in, the GPU, setup files to
  allow, household folders and `requires:` are those of the version that comes back. While the source still has this very
  version, it is read from the source. `validateRetainedManifest` then compares it with the record as strictly as before.
  The same goes for a [bundle's](#connections-and-bundles) member and for an install by address.
- **The source** recorded is the one the app had. It must still be there and accepted: otherwise the install is refused with
  `kept-data-source` ("This app came from <source>, which is not there or not accepted now. …"; add it again or turn it on), unless the source
  asked for has the same version with the same digest.
- **Before the install**, `GET /api/market/app/<id>/retained?source=<id>` answers `canAdopt` with either `app` (the entry of
  the version that comes back) or `reason` (`kept-data-version` with `version` and `offered`, or `kept-data-source` with
  `source`). The dialog says "It comes back as version X; you can update it afterwards", and asks for what that version asks
  for while the kept data is ticked. With a `reason` it says why and the app can't be installed over the data.
- **An install that fails** puts the kept data back as it was, description included, so it can be taken back again.

**Data kept by YouEye before 0.14** has no description. It comes back as long as the Market still offers the version it was
kept with. Once the Market has another one, the dialog, the bundle question, the install and the CLI say so
(`kept-data-version`, HTTP 409): "… Only version X can take the data back. The data is safe." The way back by hand:

1. Find version X's description. The official Market's files are public at
   [github.com/YouEye-Platform/Market](https://github.com/YouEye-Platform/Market): open the history of
   `apps/<app>/youeye-app.yaml` there and pick the last commit whose file says `version: X`. The file's raw address with that
   commit in it (`https://raw.githubusercontent.com/YouEye-Platform/Market/<commit>/apps/<app>/youeye-app.yaml`) serves its
   setup files beside it. For another Market, ask its publisher for the same file.
2. In Market → Sources choose **Install from address**, enter that address, and install the app from the page that opens with its kept data
   ticked.
3. Move it back to its Market, so that it is updated from there again: **Change** on its page in Settings → Apps, or
   `youeye app source <app> official`. Then update it as usual.

If the file at that address was changed since without a new version number, it is not the one the data was kept with, and
the install says that; pick an earlier commit.

### Shared folders

`GET /api/shared-folders` (admin; Settings → Drive → Library, `youeye shared-folders`) lists each shared
folder on the box with its size, the installed apps that mount it and the removed apps whose kept data still counts
it. `POST /api/shared-folders` with `{ action: "delete", name, confirm: true }` (`youeye shared-folders delete
<name>`, which asks first unless `--yes` is given) deletes one with all its files. It holds the backup operation lock (as a
backup set, which may be copying the folder, and every restore do), then the app inventory (as installs, removals
and restores do) and the update journal's admission. It refuses (409, naming why) while a backup or restore runs, an
app mounts it, the kept data of a removed app counts it, an install runs, an unfinished app update holds it or any app
update is running (since 0.9.0 an update may add a shared folder: it makes or finds the folder, then mounts it). Then it
deletes the Incus volume and reads that it is gone. The folder's share identity (`admission_shares`) stays: a share
marked deleted can't be made again, so a later install of an app on that folder makes a new empty one under the
same share. Settings → Drive offers Delete only on an unused folder, behind a confirmation that names it, its
size and the folders in it, and says it cannot be undone; for the others it says by what, or why, they are kept. It works also while
Drive's own settings can't be read. A refusal has a `code` beside `error`, which the page says in the reader's language
([drive.md](drive.md#apis)).

Each folder's `available` is false while its storage location can't be read (an unplugged drive): it stays in the list
as "not connected", and can't be deleted then ([control-panel.md](control-panel.md#where-homes-and-shared-folders-are)).
A folder that is a space of the [household folders](#household-folders) is listed by its name with its folders by name,
and deleting it deletes those folders too.

Each app's page in Settings → Apps lists the shared folders it uses ("Uses the shared folder media", under its
version; from its install record's `sharedFolders`, given by `GET /api/apps/unified`). For a space of the household
folders it says what the app sees and changes instead. Main and its sidecars may name
shared folders (`shared:`; a sidecar since 0.9.0). An app update may add one (since 0.9.0): the app uses it at once,
the update's result says so ("Update complete; the app's data was kept. Audiobookshelf now uses the shared folder media."), an automatic
update's history entry does too, and its page lists it; a rollback unmounts it and the page no longer lists it
([app-update-transactions.md](app-update-transactions.md#shared-folders-an-update-adds)). A folder that update made
stays, empty or not, until it is deleted here.

#### Household access

Apps run as different users (File Browser as 1000, qBittorrent as root, the *arr apps as their own) and each writes
files with its own owner and mode, so without help one app could not rename or delete what another wrote. Every
shared folder therefore has **household access**: each file and folder in it can be read and written by the
household group, gid 1000 (POSIX ACLs: `group:1000:rw-` on files, `rwx` on folders, plus a default ACL on each
folder, so a new file inherits it whichever app writes it). Each file's owner, group and other entries keep what they
could do: the ACL mask, which POSIX shows in the mode's group bits (`ls -l` shows `rw-` there), opens only for the
household, and an entry the old mask held back is cut to what it let through. A folder's default ACL gives the owner,
group and others of new files what the folder's own mode lets them do, never more than the apps' umask 022 would
(a default ACL takes the umask's place): a folder an app keeps private stays so, and the 0777 a shared folder is made
with opens nothing new to others.

- **Who gives it:** Spine's pass (`POST /api/appliance/shared-folders/access`, [spine.md](spine.md#the-api)) walks
  the folder at the lowest CPU and I/O priority, one folder at a time on the box, without following a symbolic
  link or leaving the folder's file system. The Control Panel asks for it after each install (also an app restore),
  after an app update (a folder the update added), after a shared folder restore, a minute after it starts and every hour, for each folder not marked done
  (`control-panel/src/lib/market/shared-folder-access.ts`); none of them waits for it or fails because of it.
- **The marker:** the first ask after a pass finished (the hourly pass at the latest) marks the folder's volume
  `user.youeye.household_access=1`, and the hourly pass skips it from then on. A restored folder is a new volume without the marker, so it gets its pass again. The marker is
  written alone (an Incus PATCH of that one key) and only while it is still what was read, and what the Control Panel
  decides about one folder (an install's ask, the hourly pass, the owner's command) it decides one at a time, so a
  pass that finishes while the owner takes access off never marks the folder done. The first update
  to a release with household access gives it to every existing folder within the hour after the Control Panel
  starts (a folder with a few hundred thousand files takes seconds; the walk only reads a file that already has it).
- **Waiting:** Incus mounts a shared folder only while an app on it runs. A folder no running app uses is "waiting"
  and gets its pass when one runs (the next hourly pass); a running pass stops and waits as soon as the last app on
  the folder stops, so that Incus can unmount it (the pass walks a private copy of the mount, never Incus's own).
- **Status:** `GET /api/shared-folders` gives each folder `householdAccess`: `ready`, `running` with the files looked
  at so far, `pending` (no pass asked for on this volume yet: the minute after the Control Panel starts, or a
  restored folder), `waiting`, `failed` with why (a file it could not change; tried again an hour later), `removing`,
  `remove-pending`, `off` or `unavailable` (a Spine before it). `youeye shared-folders` shows it, and Settings → Drive → Library while it is not `ready`.
- **Taking it off:** `youeye shared-folders access <name> --remove` (`POST /api/shared-folders` `{ action: "access",
  name, remove: true }`) marks the folder `removed`, so no later pass gives it again, and Spine puts each file's own
  permissions back: an ACL a file had before is kept in `trusted.youeye.household_before` and restored exactly, the
  household entries are taken off the others (an ACL that has the household entry already, from an earlier pass or
  inherited, is never kept as the file's own; so a `group:1000` entry someone set by hand before goes with it too). Until that pass has finished on the folder (it waits for an app to run,
  or failed), the hourly pass asks for it again; a shared folder restore keeps `removed` and takes access off the
  restored copy too. When Spine can't be asked (an older one), the marker is put back and the command says why.
  `youeye shared-folders access <name>` gives it again: a new pass over every file, also on a folder marked done.
- **Apps that set permissions themselves:** an app that changes a file's mode after writing it (the *arr apps' "Set
  Permissions" option, a `chmod` in a start script) can take group write off that file again, and so does one that
  creates a file or folder with a narrower mode of its own (0644, 0755) instead of leaving it to its umask, as the
  apps in the Market do: the new entry inherits the household entry, but its mode limits it (POSIX ACLs). The hourly pass does
  not walk a folder marked done; run `youeye shared-folders access <name>` to give it again, and leave such an option
  off. In the folders Drive shows, Drive lets the inherited entry through again by itself while a computer is
  connected ([drive.md](drive.md#the-library), Files).

If any step fails, `install.json` stays with `cleanupPending: true`, the network lease is kept, and the next uninstall
or cleanup retries. Whoever finishes it (the background pass, Health's Fix, the command again, `--force`) does every
step that is left: the sign-in client, forward-auth and the DNS record as well as the containers, data and network, and
last the access record, so the app installs again ([app-admission.md](app-admission.md#after-a-removal)). A DNS step
waits up to 60 s for a free Pi-hole session, and one that fails leaves the removal pending instead of ending it.
Taking the app's network off Caddy may take three minutes, and counts as done when the device is gone. In Settings a removal whose answer
was lost (the connection broke, or a proxy gave up) is not called failed: the page looks for up to five minutes
whether the app is still installed. Since 0.6.20:
- each container delete waits for the delete operation's own result (`metadata.status`, not just the reply), tries a
  failed attempt again (3 attempts in all) and gives a finished delete a few seconds to read back absent;
- the data (volumes), and with them the secrets, and the app's own shared database go only after every container is
  confirmed gone, and never while an instance uses a volume;
- the requested mode (keep-data or delete-data) is recorded on the network lease (its failure stage,
  `uninstall-keep-data` / `uninstall-delete-data`), at the start of every attempt on a lease an earlier attempt left
  pending and again when an attempt fails; the background network cleanup and Health's Fix finish the removal in
  that mode (a delete-data finish still refuses kept data). A `--keep-data` request records keep before it waits for
  the app's locks, and every mode write reads the lease inside the network write lock, so a keep asked last is never
  turned back into delete. A keep asked while a first attempt still runs (its lease still active) is stored on the
  lease too (`keepRequestedAt`). A delete-data attempt checks, right before its container step and before
  each data step (the database, the volumes and secrets, the adopted copies), whether a keep was asked after the
  attempt itself was asked (its time is taken before it waits for the locks; a keep's time is that of its request:
  `keepRequestedAt`, or the keep-data stage's `observedAt`, which an attempt's end mark carries over unchanged). If
  so it leaves the containers and the data, the attempt ends pending with keep-data, and the background cleanup (or
  `youeye app remove <id> --keep-data`) finishes it keeping the data; the attempt answers 409 with
  `code: kept_during_removal`, and the CLI names that command (never `--force`). A keep request that waited for the
  locks meanwhile finishes it itself once the attempt ends (seen live: retained copy `ready`, volumes kept). What a step deleted before the keep came in is
  gone: a keep that came in after the containers were deleted finishes as a missing-containers keep (below). A delete
  asked after a keep is the latest request and replaces it. A `--keep-data` request answered busy (409
  `operation_in_progress`) says whether its keep was recorded (`keepRecorded`); a restore replacing the app and an
  install's own rollback do not check for a keep. The background cleanup reads the mode only once it holds the locks, and leaves the app
  alone while a removal request for it is running or waiting. A delete-data finish also removes the leftover
  `ye-retained-*` copies of an adopted keep-data reinstall; one that does not match its record (started, or changed) is
  left on disk and named in a journal warning for deletion by hand, and never blocks the removal; one that fails for
  another reason (Incus unreachable) fails the step and keeps the record, so the next attempt tries it again. A container delete still running after its bounded waits
  is not sent again within that call: the attempt ends unconfirmed, and the next attempt (or the background cleanup)
  sends it again, which is harmless. A `--keep-data` retry whose
  containers are missing (a delete-data attempt deleted them, or they were lost) has no copy of them to keep: it keeps
  the volumes and answers "The containers of <id> are missing …; finish the removal with: youeye app remove <id>
  --force --keep-data" (the background cleanup leaves it the same way). That keeps the volumes for manual recovery
  only: no record of them is kept (no `retained.json`, no install record), so a later install does not adopt them and
  is refused while they are there. One without a recorded mode (failed before this) is never finished on its own: it is left
  for `youeye app remove <id>` (with `--delete-data` to delete its data). Until it finishes, an install of that app is
  refused ("The removal of <id> did not finish; finish it first: …", the command following the mode);
- a fresh install refuses when this app's own volumes of an earlier installation are still there (and it is not a
  retained, keep-data app): "Data of an earlier <id> installation is still on this box (…); finish its removal
  first: youeye app remove <id> --force --delete-data (deletes it)". It never takes such data over.

**A removal that stops after the revocation**: the uninstall marks the record's service credential pending,
stops the app and revokes its credential before it deletes anything, so a failure from there on (the dashboard down, so
the revocation can't be published; a connection or container that won't go) leaves the app installed, stopped, with a
revoked credential. Revocation is final: a credential reconcile can't bring it back, and a new generation would need the
very dashboard publication that failed. Running the removal again finishes it, so that is what the app says: a start
answers "The removal of <id> did not finish and its service access is already revoked: remove it again to finish: youeye
app remove <id> --keep-data if you chose to keep its data, youeye app remove <id> --delete-data to delete it (or Remove in Settings,
which asks)"; the credential reconcile (`POST /api/market/credentials/<id>` with `reconcile` or `provision`) answers 409
`removal-unfinished` with the same text, and Settings shows that state instead of the Reconcile button (the Remove
section stays). It is recognised as the record pending while the store's credential was revoked by a revocation
(`operationKind` `revoke`, `lib/apps/unfinished-removal.ts`, read without the store's lock): only the uninstall and an
install's rollback leave that pair. A failed server restore also leaves a pending record with a revoked credential, but
its fence is `operationKind` `restore` and Reconcile recovers it, so it gets the ordinary Reconcile; a deliberate revoke
records `revoked`.

### Household folders

Apps that work on the same files (Movies, Music, Photos) name them the same way: a **folder kind** such as `movies`.
Each kind has a place in a **space**, which is a shared folder: `movies` is `media/movies` in Media (`ye-shared-media`).
An app sees only the folders it declares, read-only unless it writes.

**The dictionary.** The spaces and kinds come from the Market's `catalog.yaml` (`spaces:` and `folders:`,
[market-format.md](market-format.md#household-folders)), with their names in the five languages. Nothing about them is
fixed in YouEye itself. An app's kinds resolve through the dictionary of its own market (`householdDictionaryFor`,
`lib/market/catalog.ts`):

- the official Market's definition of an id always wins; another market may add kinds and spaces of its own, but a kind
  whose place is on, inside or above an official one is left out;
- the right to mount a space whole (`whole:`) comes only from the app's own market, and never for a private space;
- an app added by URL or from a file resolves its kinds through the official Market and gets no such right.

**The manifest.** `folders:` on main and on sidecars ([app-manifest.md](app-manifest.md#household-folders)). A folder
with a path becomes an Incus disk device of its space's volume at the folder's place (`source: ye-shared-media/media/movies`),
read-only unless `write: true`; a folder with parts becomes one per part. A container that mounts the whole space
(`shared: { media: /data }`) has every folder at its place inside that mount.

**The record.** `config/household-folders.json` (`youeye.household-folders.v1`, `lib/market/household-folders.ts`) holds
the spaces and folders this box has. A folder is recorded when the first app that declares it is installed (just before
its place is made; an install or update that fails takes back what it added, unless another app uses it, with what an
admin set for it in Drive meanwhile; a limit that was there before stays). From then on its
space, its place (or parts) and whether the space is private never change on this box, whatever the dictionary says
later. Its names, icon, people's access and `working` follow the official Market at each catalog read. Removing an app
never forgets a folder; deleting the space in Settings → Drive → Library does. At its start the Control Panel adds
what the installed apps' records know and the file lacks, so a settings restore from before the file loses nothing. The
app's own record (`install.json` `householdFolders`) says, per container, each kind with its access (`read`, `write` or
`whole`), the place it resolved to, and whether its space is private.

**What an app has, it keeps.** An update, a GPU switch, a restore and a reinstall over kept data look at the app with what
its record says it had: a space it mounts whole stays allowed, and a folder this box doesn't know comes back at its old
place, also while the Market can't be read or no longer names it. Never a private space whole, and never a place on,
inside or above another folder of the box. A restore checks this before it removes the installed app.

**What an install refuses** (nothing is made):

| Sentence | When |
|---|---|
| "Uses a folder the Market doesn't know yet: films" | no dictionary of the app's market has the kind |
| "No app may change all of Personal" | the app mounts a private space whole |
| "Only apps the Market lets change all of Media may use it whole" | the app's market does not name it in the space's `whole` |
| "Books would be media/books on this box, where Ebooks is media/books/ebooks" | a new folder on, inside or above a folder the box has |
| "This app needs a newer YouEye" | the box's Spine can't make places yet |

The install dialog says these in the reader's language (`refusals`: a code with the names, beside the English `problems`).

A shared folder no dictionary names stays a plain [shared folder](#shared-folders), with none of these rules; before an
install it is named like the others (below).

**Making the places.** Incus mounts a place only when it exists, and makes a missing one closed to everyone but root. So
before the containers of an app with household folders are made, updated, restored or started (from Settings, by the
watchdog, by an automatic restart, or after a shared folder restore), the Control Panel asks Spine to make them
(`POST /api/appliance/shared-folders/places`, [spine.md](spine.md#the-api)). At its own start the Control Panel does the
same for every installed app, and starts again one that should run and did not start.

A place a container mounts alone that became a link or a file refuses the start, naming it (`folder-place`, 409). When
the Control Panel finds it at its own start, it turns the app off and keeps the place in its record (`install.json`
`refusedPlace`, cleared by the next start or stop); the app's page in Settings then says which folder it is and what to
do. An app that mounts the whole space runs whatever is at a kind's place, since its mount is the space itself: its
places are made one by one, and one that can't be made is only logged.

**Moving files between folders.** Two folders mounted alone are two mounts, even in one space: a rename or hard link
between them fails with `EXDEV`, and the app copies. An app that hands files from Downloads to Movies with instant moves
therefore needs the whole space.

#### What an admin reads

The install dialog, the Market's question before a bundle installs ([Bundles](#connections-and-bundles)) and the app's page in Settings → Apps say it in the reader's language (`household-lines.ts`): "Jellyfin
will see Movies and TV shows (can't change them)", "Radarr can change Movies", "qBittorrent can change everything in
Media". When the app sees a folder of a private space and may reach the internet, a warning follows: "Immich can see
Photos and can reach the internet".

Before an install, a plain shared folder (`shared: {papers: …}`, no kind and no space of the household's) is on these
lines too, by its own name: "Paperless can change everything in papers", or with what it only sees when every container
mounts it read-only (`view.plain`). The app's page names it on its line of shared folders instead, and an update is no
wider for one.

#### Updates and household folders

An app keeps the mounts it has until its own update. The update then changes them to what the new version declares:

- **It goes through** when the app gets no more than it had, or a folder of a space that is not private: such a folder
  added, a folder dropped, a whole mount replaced by folders of the same space (`/data` becoming `/data/media/movies` and
  `/data/media/tv`, read-only). The result says what is new: "Jellyfin now sees Music (can't change it)."
- **It waits for an admin** when it adds a folder of a private space, turns read-only into writing, or adds a whole mount.
  Nothing is changed; the answer is `folders-widened` with the new lines. Settings → Apps shows them with "Allow and
  update", which updates to the version shown or to nothing (`expectManifestDigest`); the CLI takes `youeye app update
  <app> --allow-folders` (`app install-file` too), the API `allowFolders: true`. Automatic updates hold that version with
  one notice. When an admin's AI agent asks to update an app added by address, from a file or as a draft, its request
  shows every folder the new version would use, also a shared folder of no kind by its own name, and Allow there allows
  those: when it would use one the request did not show, nothing is updated, and a version whose folders are refused asks
  nobody. A market app's update asked for by an agent is queued at once, like Update in the Market: here it ends with
  `folders-widened`, and an admin allows it in Settings → Apps.
- **It is refused** (`folders-refused`) for the reasons an install is, whether allowed or not.

An update that fails puts the earlier mounts back with the rest of the app. A folder a version drops stays on the box,
with its files and in the record.

## When something fails

The Control Panel shares one Pi-hole API login across concurrent requests and signs out after a second
of inactivity. This frees the session for later installs across Control Panel restarts. If Pi-hole already
has no free sessions, wait a few minutes for an old session to expire and try again.

- The full error chain is logged once to the CP's log (`youeye logs control -n N`, its console output) as
  `[Market] Install of <id> failed: …`, with credentials, bearer tokens, app tokens and URL queries redacted.
- The user sees only a fixed message: the image download failed (network), the image is not available, another
  operation is running, cancelled, an app-network preflight message, "The box is still starting; try again in a
  minute" (Pi-hole, which the install asks for its DNS records, did not answer within 90 s of a boot; the install
  waits that long first, before it takes the app inventory; an app restore waits inside its own holds), "The network shield (Pi-hole) is
  stopped …" (stopped while the box runs, looked at again for 5 s) or "… does not answer …" (running for over 2 minutes and not
  answering for 15 s, or gone for 15 s during the install), or a generic "Installation failed" pointing to Health. Progress events are redacted the same way before they are streamed or stored.
- A failed install also sends a dashboard notification. The final error says whether the rollback was clean or left
  resources marked `cleanup_pending`.
- **Image fetch retries.** Creating or rebuilding an OCI container retries a failed image fetch up to five times
  (after 5, 15, 30, 60 and 60 s) when the error looks like a network or registry hiccup (DNS timeout, connection reset,
  429, 5xx). A permanent answer (unknown manifest, denied, not found, digest mismatch) fails at once.

## Backups

The core backup carries the Market's own choices (`lib/backup/market-state.ts`): `market-sources.json` (the
markets, with their acceptance and the note about removed sources) and `state/direct-market-apps.json` (the apps
added by URL, with the manifest the owner agreed to), under `market/` in the core archive and listed in
`backup-meta.json` as `marketFiles`. A platform restore puts them back in its step `restore-market-sources` (an
empty list removes the target's files) and drops the copies of markets the restored list no longer names. Before
the restore changes anything it checks the files: each must be a JSON object, and `direct-market-apps.json` must
be `schemaVersion: 1` with an `entries` object of objects; otherwise the restore is refused. On the box, an empty
`direct-market-apps.json`, or one without an `entries` object (`{}`), reads as holding no apps. The backup
applies the same check when it takes the files, so it never holds one a restore would refuse: a store the box
reads as holding no apps is backed up as the empty store, and any other file that fails the check fails the
backup ("Refusing to back up <file>: …"). A backup
made before 0.6.11 has no `marketFiles` and leaves the box's files as they are.

The apps added from a file (`state/file-market-apps.json`: each app's manifest, setup files, icon and image digests)
are under `market/` too, recorded as `fileApps` (true: the backup holds the store; false: the box had none, and a
restore removes the target's), not in `marketFiles`, so a Control Panel from before 0.8.0, which refuses a
`marketFiles` name it does not know, still restores the rest. The same checks apply (`schemaVersion: 1`, an `entries`
object of objects). A backup made before 0.8.0 has no `fileApps` and leaves the box's store as it is. An installed
app from a file keeps its image in its app archive; one listed but not installed has no image after a restore onto
another box, and says to add the file again when it is installed. The market copies themselves
(`/var/lib/youeye/markets/`) are not backed up: a box reads them again. An installed app's frozen manifest is in its
app archive, as before.

## Tests

- **CP unit tests** in `control-panel/tests/`, run with `npm test` in `control-panel/`. Most relevant:
  `app-format.test.ts` (parser, validator, variables, digest, frozen copies), `setup-runner.test.ts` (step safety
  rules), `market-system-apps.spec.ts` (the pinned core images; a market that lists system items changes nothing;
  validates the whole `YE-AppMarket` checkout with the CP parser, set `MARKET_ROOT` if it is not next to `YouEye`),
  `identity-role-claim.test.ts`, `install-tracker-durable.spec.ts`, `image-fetch-retry.spec.ts` and the
  `market-*.spec.ts` files. For markets by address:
  - `market-store.spec.ts` (accepting: hash mismatch refused at each level, a lower `sequence` refused for the same
    address and accepted after an address change, an unreachable market keeps its state, a changed app fetches one
    bundle, refresh timing), `pinned-https.spec.ts` (public addresses, pinned DNS, no redirects, size limits);
  - `market-catalog.spec.ts` (the reader: too-new and unknown-kind entries listed, strict parse errors, popularity
    passed on), `market-popularity.spec.ts` (score and trend, the popularity file, the index field, the Market's order
    and the facts line),
    `market-native-package.spec.ts` (a native app's package: size, SHA-256, archive), `update-native-move.spec.ts`
    (the move of 0.6.15/0.6.17 records), `channel-index.spec.ts`, `product-release.spec.ts`;
  - `market-image-proxy.spec.ts` (only named pictures, no fetch for anything else, headers and types);
  - `market-source-consent.spec.ts` (acceptance, the list edit, official by default, bundles, the source switch, the
    update check, removed sources and "no update source", URL apps' changed setup files),
    `market-update-routing.spec.ts`, `market-detail-sources.spec.ts` (the app page's variants and installed source);
  - `market-store-hardening.spec.ts` (the refresh deadline and the reader's wait, refreshes by source and address,
    nothing left behind by a failed attempt, `sequence` bounds and a wrong clock, picture fetch limits),
    `market-reader-hardening.spec.ts` (manifest id per entry, native apps from any market, the official lane setting, official
    lanes refused as custom markets, a store that cannot be shown, deadlines of apps added by URL);
  - `market-add-link.spec.ts` (the preview is a POST with the CSRF token, writes nothing and refuses non-admins;
    adding needs an admin session and the origin check; bad and over-long links; the sign-in redirect and its
    loop guard), `market-backup.spec.ts` (backups carry the sources and Added apps; a malformed Added-app store is
    refused, by the backup as by the restore);
  - `market-build.spec.ts`, `app-format-since.spec.ts`, `market-site.spec.ts`, `my-site.spec.ts` (the generator,
    the field-since table, the website and `sites/my`).
- **CLI:** `spine/internal/cmd/market_test.go` (request bodies and output of `youeye market …`).
- **Sign-in suite** `tests/market-sso/` (Playwright): signs in to each installed app once as a YouEye admin and once
  as a standard user and checks the app's own view of who is an admin. See its `README.md` for setup and saved
  sessions.
