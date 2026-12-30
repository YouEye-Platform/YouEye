# YouEye facts: what it does, and what it doesn't do yet

One line per fact a person might rely on when choosing YouEye: what it does, its limits, and whether it is on the
stable release, still in development, or not built yet. Everything we say about YouEye in public (the website,
the Market site, READMEs, videos, posts) should match this page; if something we say doesn't, please tell us. If
this page and the code disagree, the code wins: fix this page in the same change.

**Status** is the first channel the fact is true on:
- `stable`: in the current stable release (0.9.0), so anyone can rely on it.
- `dev`, `alpha` or `beta`: built but not on stable yet. Not marketed as available.
- `not yet`: planned or wanted, not built.
- `no`: YouEye doesn't do this and there's no plan to say it does.

**Keeping it true:** a change that adds, removes or limits a fact here updates its row in the same branch: a new
row with status `dev`, or new limits. When a release reaches a channel, the rows it carries move to that channel.
The slug (first column) never changes meaning; a withdrawn fact keeps its row with status `no` and a note.

Statuses moved for 0.9.0 (stable since 2026-12-13) on 2026-12-13; the rows were last checked against the code of 0.7.0
(stable 2026-12-09) on 2026-12-10. Counts marked "Market" change whenever
the Market is published, without a release.

## Installing

| Slug | Fact | Status | Limits | Where it is in the code |
|---|---|---|---|---|
| `install.proxmox` | One command on a Proxmox host creates a YouEye VM and installs it. | stable | Defaults to the stable channel. | `installer/scripts/install.sh`, `installer/` |
| `install.iso` | An ISO installs YouEye on a PC from a USB stick. | stable | **It erases the disk it installs on.** | `appliance/build/build-appliance.sh`, `installer/` |
| `install.offline` | Beta and stable releases can have an offline installer that installs and sets up YouEye on your home network with no internet; the box updates itself once online. | dev | No release has one yet: its download host is not on. About 4.4 GB (an 8 GB stick). It installs its own release, then updates. Without internet you set up with a home address (the box's own certificate, devices use the box for DNS) and get a YouEye Name later; Market apps other than the six YouEye apps need the internet. | `installer/internal/installer/offline.go`, `releasecache/offline.go`, `releasecache/offlinepack/` |
| `install.hardware` | Runs on x86-64 PCs and VMs with UEFI, at least 4 GiB RAM and a 32 GiB disk. | stable | No ARM or Raspberry Pi; stable requires wired Ethernet; one system disk; no NVIDIA GPU firmware on the installed system (only the installer ISO has it, for its own screen). | `installer/internal/installer/appliance_plan.go`, `installer/internal/installer/proxmox_appliance_host.go` |
| `install.wifi` | The graphical and text USB installers, Settings and the local console can join Wi-Fi. | dev | Intel, Realtek, MediaTek, Qualcomm Atheros (Killer), Broadcom, Marvell and TI adapters with in-kernel Linux drivers, WPA2 or WPA3 Personal and IPv4 DHCP. Unattended installs and direct LAN attachment for apps require Ethernet. | `appliance/ordering/wifi/`, `installer/internal/installer/wifi.go`, `docs/install.md` |
| `install.no-default-password` | There is no default password: root login is locked, and SSH takes keys only unless you turn on password SSH at install (off by default). | stable | Until you claim the box in a browser, anyone on your network can claim it first: claim it right after install. | `appliance/build/build-appliance.sh`, `installer/internal/installer/appliance_commands.go`, `docs/install.md` |
| `install.checksums` | Every release file is listed with its SHA-256 and size in `core-release.json`, and the box checks them. | stable | There is no separate `SHA256SUMS` file. Releases are not signed (`releases.signed`). | `docs/core-release-contract.md` |

## People and sign-in

| Slug | Fact | Status | Limits | Where |
|---|---|---|---|---|
| `accounts.per-person` | Everyone in the house gets their own account, and the admin chooses who can open each app: the owner, all users, chosen groups or chosen people. | stable | Apps open to all users by default (a few default to the owner only). Apps with public access (those with their own login) can be reached by anyone on the network; the choice then controls only who gets in with YouEye ID. | `shared/admission.ts`, `docs/app-admission.md` |
| `sso.youeye-id` | YouEye ID is a standard OpenID Connect sign-in. Apps that support it are set up to use it when you install them, so you arrive signed in. | stable | 41 of the Market's 77 apps sign in with YouEye ID (Market, 2026-12-10); apps without it keep their own login (with a generated password YouEye shows you) or sit behind the YouEye sign-in. A few apps are open to anyone on the network, by design. | `control-panel/src/lib/identity/`, `control-panel/src/lib/market/engine.ts`, `docs/youeye-id.md` |
| `languages.five` | Five languages, chosen per person, in the dashboard, Control Panel and native apps. | stable | Market apps get the server's language only, where they support it; a few strings are untranslated. | `shared/languages.json`, `docs/localization.md` |
| `timeline.pin` | Each person's Timeline can be encrypted with their PIN or passphrase. | stable | Opt-in. Other data is not encrypted per person (`encryption.per-person`). An AI agent reads the entries only when the person allows it with the PIN (once, for a while or until revoked); what it reads goes to the AI service it uses. | `docs/timeline-collection.md`, `docs/youeye-id.md` |

## Addresses (YouEye Names)

| Slug | Fact | Status | Limits | Where |
|---|---|---|---|---|
| `names.padlock` | YouEye Names gives the box and each app a real `https://` address with a certificate every browser trusts, on your home network: no port forwarding, no certificate to install, no account. | stable | Works on the home network or a VPN, not from the internet. The address points to the box's private address in public DNS, and the name appears in public certificate logs. Renewals need the YouEye Names service. Some routers block DNS answers that point to a private address; the box detects this, and you then point your devices' DNS at the box or change the router setting. | `control-panel/src/lib/youeye-names/`, `docs/youeye-names.md` |
| `names.key-on-box` | The certificate's private key is made on the box and never sent anywhere; only a signing request is. | stable | The key is also in your encrypted backups, and in the saved-Names export file, which is not encrypted. | `control-panel/src/lib/youeye-names/csr.ts` |
| `names.other-options` | Instead of YouEye Names you can use your own domain with a Let's Encrypt certificate (automatic with Cloudflare DNS, or by adding DNS records yourself), an uploaded certificate, or a self-signed one. | stable | | `docs/youeye-names.md`, `control-panel/src/lib/acme/` |
| `remote.access` | Away from home: a VPN app from the Market (Tailscale, NetBird or Pangolin) lets your phones and laptops reach the box and its apps from anywhere, at the same addresses and with the same sign-in as at home, with nothing opened to the internet. | dev | Needs an account with the VPN service (or your own server for it, on a rented server, not on the box), its app on each phone and laptop, and a step in the service's own console or dashboard. On networks that block private DNS answers, the VPN's DNS setting is needed. Everyone away from home counts as one address in sign-in limits. The apps arrive in the Market separately. | `control-panel/src/lib/market/remote-access.ts`, `docs/away-from-home.md` |

## Updates and recovery

| Slug | Fact | Status | Limits | Where |
|---|---|---|---|---|
| `updates.ab-trial` | The system has two copies. An update installs into the other copy and starts on trial; if it fails its checks, the box starts the copy that worked. | stable | | `spine/internal/systemupdate/`, `spine/internal/boot/scripts/bless.sh`, `docs/core-release-contract.md` |
| `updates.nightly` | Updates to the system and apps install automatically overnight (03:00–05:00 local time), restarting if needed. You can turn this off or change the window. | stable | On by default. | `spine/internal/autoupdate/settings.go`, `spine/internal/cmd/system_auto_update.go` |
| `updates.no-reboot` | Most updates (the host service, Control Panel and dashboard) apply without restarting the box. | stable | A new system image restarts the box. | `docs/releases.md` |
| `updates.keep-data` | Apps and data live apart from the system, so system updates don't touch them. | stable | | `docs/architecture.md` |
| `updates.app-rollback` | A Market app update that fails is put back as it was, including its database. | stable | If putting it back fails too, the app waits for you to recover it. | `control-panel/src/lib/market/updater.ts`, `docs/app-update-transactions.md` |
| `updates.reinstall-0.8` | YouEye 0.8.0 runs its own parts from container images; a box installed before 0.8.0 can't update to it and is told it needs a reinstall. Its own line's updates keep coming. | stable | The reinstall starts from an empty box: keep a backup first. | `docs/core-release-contract.md`, `docs/releases.md` |
| `system.own-images` | YouEye's own parts (the Control Panel, YouEye ID, the dashboard and YouEye AI) run as standard container images that keep nothing inside: an update makes a new container from the new image and keeps the old one until the new one works. | stable | | `docs/architecture.md`, `spine/internal/corepart/`, `docs/pointer-runtime.md` |
| `updates.recover` | If a system update fails partway, the box restores the previous release by itself; a "Restore previous release" button finishes it if needed. | stable | The box never goes back to an older release after a successful update. | `spine/internal/systemupdate/core_recovery.go`, `docs/troubleshooting.md` |
| `updates.keep-updating` | Every installed YouEye since stable 0.6.15 updates to the newest release through the normal update, keeping its data, apps and settings. No reinstall. | stable | A project rule; beta and stable releases are tested by updating from the previous stable. From 0.8.0 (`updates.reinstall-0.8`), a box before 0.8.0 is refused the update and needs a reinstall. | `docs/releases.md` |
| `recovery.partition` | A separate Recovery system can start either copy, repair boot files, reset the owner's password with a one-time code and export support information. | stable | | `docs/troubleshooting.md` |
| `releases.signed` | Releases are signed. | not yet | Files are checked by SHA-256 over HTTPS; signing returns before the public release. | `docs/releases.md` |

## Apps

| Slug | Fact | Status | Limits | Where |
|---|---|---|---|---|
| `market.apps` | The Market offers 71 container apps, 6 native apps and 2 bundles (Market, 2026-12-10): files, photos, passwords, recipes, documents, media and more. Install opens a short dialog. | stable | Some apps need an account elsewhere (e.g. a music app needs a developer key from its service). | `YE-AppMarket` (published at `market.youeye.me`) |
| `market.custom` | Anyone can publish their own market as static files; a box adds it only after the owner agrees, from Market → Sources or an "Add to YouEye" link. | stable | YouEye doesn't check other markets' apps. | `docs/market-format.md` |
| `apps.native` | Six apps made for YouEye: Notes, Wiki, Search, Translate, Weather and Cinema, each with dashboard widgets. | stable | Installed from the Market, not preinstalled. Translate sends text to an online translation service; Weather, Cinema, Wiki and Search fetch from online services (`privacy.outbound`). | `docs/native-apps.md` |
| `apps.isolated` | Each app runs on its own network and reaches YouEye's services only through set doorways. | stable | Apps reach the internet when they need it; apps that ask for it (e.g. home automation) can reach your home network; apps you connect can talk to each other. | `control-panel/src/lib/incus/app-network.ts`, `docs/architecture.md` |
| `apps.devices` | Apps that need them can use the box's GPU (e.g. photo recognition) or USB devices (e.g. a Zigbee stick). | stable | Intel and AMD GPUs; no NVIDIA. | `docs/market.md` |
| `adblock.pihole` | Built-in ad and tracker blocking for the house. | stable | Only for devices that use the box for DNS: point your router's DNS at the box. | `docs/control-panel.md` |
| `backups.local` | Encrypted backups (AES-256) of the system and each app, with a schedule, and restore during setup. | stable | To a local drive labelled `YOUEYE-BACKUP` only (no NAS or cloud target yet). Scheduling is off until you turn it on. Restoring onto different hardware is not yet proven. | `control-panel/src/lib/backup/`, `docs/setup-readiness.md` |
| `title.studio` | Give the server a name and a look: dozens of fonts, effects and icons, used for its title, browser icon and sign-in page. | stable | | `docs/title-studio.md` |
| `dashboard.pwa` | The dashboard installs as an app on phones and computers (PWA), with themes, widgets and light and dark modes. | stable | No native phone or desktop apps yet (`clients.native`). | `ui/` |
| `dashboard.wallpaper` | Each person picks their home's wallpaper from a gallery: 19 live patterns, time of day colours, a Weather wallpaper, their own photo or a plain colour. | stable | Weather needs the Weather app with a saved place; without it, a clear sky through the day. A photo is a JPEG, PNG or WebP up to 20 MB, one per person. | `docs/home.md` |
| `dashboard.home` | The desktop home has pages you turn with side arrows, keys or a trackpad swipe; moved or resized widgets snap to the page's centre and edges and to each other, with guide lines. The server name can be made half to four times its usual size there. Add widgets lists the widgets by app and shows each as it will look on the home. On a phone, a widget is resized by dragging its sides. | stable | Phone widgets come in set sizes (small, medium, large, a few as a strip). | `ui/src/components/dashboard/desktop-home.tsx`, `ui/src/components/dashboard/phone-home.tsx` |
| `dashboard.notifications` | Notifications are grouped by app in the bell's menu and on the phone; you can clear one, an app's or all with six seconds to undo, or turn an app's notifications off. Only an app's own notifications appear in its own style; YouEye's notices about an app look plain, in that app's group. | stable | Notifications from before this change show plain. Turning an app off hides its notifications for you, not for other people. | `docs/native-apps.md`, `ui/src/components/notifications/` |
| `apps.notifications` | An app sends its notifications into YouEye: one about a person reaches only that person, others reach everyone who can open the app or only admins, as the admin chooses. It works with apps that can send to ntfy, Gotify, a webhook or Apprise, and YouEye can read an app's own list for each person. Nothing goes to an outside service. | dev | Automatic for apps whose Market entry supports it; others are set up by hand with an address from the app's settings. Only apps on the box can send. In YouEye only: no push to a phone. | `docs/app-notifications.md`, `ui/src/lib/notify/` |
| `drive.files` | Each person gets their own Home folder on the box, with a limit the admin sets, and sees the household's folders that apps use (Movies, Music, …), each with who sees it and who may change it. Computers and phones open all of it in one connection named after the box, over SMB (Finder, File Explorer, the Files app) or WebDAV; each device signs in with its own password. A person can share a folder or a file of their Home with people at home, to view or to edit. | dev | Home network only. No links for people outside the household. A removed person's Home stays until an admin deletes it, unless the removal dialog said otherwise. | `api/internal/drive/`, `control-panel/src/lib/drive/`, `docs/drive.md` |
| `clients.native` | Phone and desktop apps. | not yet | | |

## AI (YouEye AI)

| Slug | Fact | Status | Limits | Where |
|---|---|---|---|---|
| `ai.connect` | Connect AI accounts (OpenAI, Anthropic, Google Gemini, OpenRouter and dozens of other presets) or your own model server once, and Market apps that support it use them. | stable | At 0.7.0, five Market apps use it and no native app does. YouEye AI runs no model on the box itself. You need your own AI account or model server. | `docs/pointer-runtime.md` |
| `ai.onboarding` | AI is set up as part of first-run setup. | not yet | | |
| `ai.on-box` | Language models run on the box. | not yet | | |

## Privacy and what the box contacts

| Slug | Fact | Status | Limits | Where |
|---|---|---|---|---|
| `privacy.no-telemetry` | No analytics, crash reports or tracking in YouEye, its native apps or YouEye AI; YouEye AI starts its engine with telemetry switched off. | stable | Market apps are third-party software with their own behaviour. | `control-panel/tests/settings-privacy.spec.ts`, Pointer `packages/engine/src/process.ts` |
| `privacy.not-exposed` | YouEye opens nothing to the internet: no port forwarding, no UPnP, no tunnel. | stable | If you forward a port on your router yourself, the box is reachable from the internet. | `docs/architecture.md` |
| `privacy.outbound` | What a box contacts by default: the release index and release files (`releases.youeye.me`, GitHub release files) for updates; `market.youeye.me` for the Market; container registries and Debian mirrors for images and packages; time servers (NTP); Pi-hole's upstream DNS resolvers, which receive the household's DNS lookups that aren't blocked, and its blocklist downloads; when Names is chosen, YouEye Names (`names.youeye.me`, about every 6 hours, with the box's private address, version, certificate fingerprint and expiry, and web server status) and the public resolvers 1.1.1.1 and 9.9.9.9 to check the name; YouEye AI's model lists (OpenRouter, Hugging Face and other public model lists, every 6 hours). Installing a native app downloads its package (from 0.8.0, its image) from its release files. Apps you install contact their own services. | stable | None of these carries your files or photos. | `spine/internal/dnscheck/`, `control-panel/src/lib/youeye-names/`, `docs/youeye-names.md`, `docs/pointer-runtime.md` |
| `encryption.disk` | Data on disk is encrypted. | not yet | Data on disk is not encrypted today; backups and Timelines are. | `spine/internal/storage/zfs.go` |
| `encryption.per-person` | Each person's data is encrypted so other people in the house, the admin included, can't read it. | not yet | | |

## Licence and price

| Slug | Fact | Status | Limits | Where |
|---|---|---|---|---|
| `price.personal-free` | YouEye is free for personal use, with no subscription. | stable | Source-available, not open source: Business Source License 1.1 for personal, non-commercial self-hosting; each version becomes AGPL-3.0 after four years (see `LICENSE`). YouEye AI is MIT. | `LICENSE` |
