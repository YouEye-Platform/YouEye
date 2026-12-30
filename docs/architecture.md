# Architecture

YouEye is an appliance: a read-only A/B Debian image with a host agent (Spine) that runs the platform in Incus
containers. This page says what lives where and how the parts talk. Install and first boot are in
[install.md](install.md); Spine itself is in [spine.md](spine.md); updates are in [releases.md](releases.md) and
[core-release-contract.md](core-release-contract.md).

## The pieces

```
 Browser ──HTTPS──▶ host :443/:80 ──▶ youeye-caddy ──┬─▶ youeye-ui        (dashboard, :3000)
                                                     ├─▶ youeye-control   (Control Panel :3000)
                                                     ├─▶ youeye-id        (YouEye ID :3001)
                                                     ├─▶ youeye-api       (AI agents' /mcp :3005)
                                                     ├─▶ youeye-pihole    (web UI :80)
                                                     ├─▶ youeye-pointer   (AI inference :4002)
                                                     └─▶ app-<id>         (one or more containers per app)
 LAN DNS ──▶ host :53 ──▶ youeye-pihole
 Host: Spine (`youeye.service`, API on /var/run/youeye/youeye.sock) manages Incus and youeye-control
```

| Part | Where it runs | Source |
|---|---|---|
| **Spine** | on the host, `youeye.service` (`youeye api serve`) | `spine/` |
| **Control Panel** | Incus OCI container `youeye-control`, made by Spine from the release's Control Panel image (`/opt/app`, run by its own Node), port 3000 | `control-panel/` |
| **YouEye ID** | Incus OCI container `youeye-id`, made by Spine from the same image, port 3001: the Control Panel's code in identity mode, with no Incus certificate, no Control Panel data and only Spine's narrow door ([youeye-id.md](youeye-id.md#where-it-runs)). Its data is its own database `youeye_id` in PostgreSQL, reached with a rows-only login; the Control Panel reaches it only through YouEye ID's internal API ([youeye-id.md](youeye-id.md#its-database)). Boxes before 0.8.0 ran it in a system container, or beside the Control Panel on tables in the platform database | `control-panel/` |
| **youeye-api** | Incus OCI container `youeye-api`, made by Spine from youeye-id's image, port 3005: AI agents' `/mcp`, checked by YouEye ID at each call; no state, no certificate, no Spine socket; the people's app keys read-only ([youeye-api.md](youeye-api.md)) | `api/` |
| **Dashboard UI** | Incus OCI container `youeye-ui`, made by Spine from the release's dashboard image, port 3000 | `ui/` |
| **Caddy** | OCI container `youeye-caddy`; host ports 80 and 443 | image pinned in the Control Panel |
| **PostgreSQL** | OCI container `youeye-postgres`; no host port. Databases `youeye` (the Control Panel), `youeye_ui` (the dashboard), `youeye_id` (YouEye ID), `pointer`, and the apps' own | image pinned in the Control Panel |
| **Pi-hole** | OCI container `youeye-pihole`; host port 53 (TCP and UDP) | image pinned in the Control Panel |
| **Pointer** (AI) | Incus OCI container `youeye-pointer`, made by the Control Panel from the image of Pointer's release, Bun, ports 4001 and 4002 ([pointer-runtime.md](pointer-runtime.md)) | Pointer repository |
| **Apps** | `app-<id>` or `app-<id>-<container>`, one network per app | native app repos, YE-AppMarket |

- On the home network adapter only, `youeye mdns run` runs Avahi (IPv4 mDNS, UDP 5353) and, while Drive
  serves SMB, WS-Discovery (IPv4 multicast 239.255.255.250 on UDP 3702, device metadata on TCP 5357).
  Both follow the box name; Windows gets it only while Avahi holds its address record, else Avahi's own name. The Windows endpoint ID stays the same across a rename and reboot.
  Container bridges carry neither service. File transfers still use SMB on TCP 445.
- Spine creates Incus storage and makes the core containers from the release's images (`youeye deploy`,
  `spine/internal/corepart/`): `youeye-control` first, then `youeye-id` once its database is there and `youeye-ui`
  when the Control Panel asks (`POST /api/core/ui`). A System update replaces them the same way
  ([core-release-contract.md](core-release-contract.md#core-parts-from-images)).
- The Control Panel deploys and manages everything else: PostgreSQL, Caddy, Pi-hole, Pointer, native apps
  and Market apps (`control-panel/src/lib/infrastructure/`). The Caddy, PostgreSQL and Pi-hole images are pinned by
  digest in the Control Panel (`system-images.ts`): they change only with a System release, never come from a Market
  source, and first deployment needs no Market for them.
- The Control Panel writes Caddy's config one write at a time (`withCaddyMutation`, `lib/caddy/serial.ts`): each
  write reads the whole config and writes it back, and Caddy refuses one whose config changed in between. The Control
  Panel's start-up repairs run while its first deployment does, so the deployment's Caddy steps, setup, restores,
  Names certificates and app routes all take the same lock. Spine's one write (YouEye ID's new address in the routes)
  reads the config again when Caddy refuses it.
- The Control Panel reads the Market as static files from each market's HTTPS address (the official one is
  `https://market.youeye.me/`, or `/dev/` on the dev and alpha channels) and keeps a checked copy in
  `/var/lib/youeye/markets/` ([market.md](market.md), [market-format.md](market-format.md)). Native apps and Pointer
  come from the channel index through Spine. No box path calls a release-listing or GitHub API.
- Both web apps are Next.js 16 and ship with their own Node runtime (Node 26.15.1, copied in by
  `scripts/bundle-node-runtime.mjs` in each app). Their images' command is that runtime,
  `/opt/app/.youeye-runtime/node`, on the bundle's launcher `server.js`; nothing installs Node from a package
  repository. Native apps that still run as system containers carry their Node.js the same way and their unit starts
  it where it is (`/opt/app/.youeye-runtime/node`, checked by its SHA-256 at the install and every app update;
  [native-apps.md](native-apps.md#on-the-box)).
- **Core containers keep nothing inside.** The images have no shell, init or package manager (a minimal base: the C
  library, the C++ runtime and CA certificates, distroless Debian 13, and the few Debian packages Node.js needs beyond
  it, such as `libatomic1`, all pinned by digest in `.youeye/build/oci-base.json`). What a part reads comes from host folders mounted read-only: the Control Panel's
  and YouEye ID's on State (`/var/lib/youeye-state/core/control`, `…/core/id`; the Control Panel can't see YouEye
  ID's), the dashboard's on Data (`/var/lib/youeye/core/ui`), written by Spine (env files, tokens, the Incus client
  certificate, the selected release) and read when the container starts; a change restarts it. The Control Panel's
  own state is on the data disk. Each container has a small tmpfs at `/run/youeye` for the sockets Incus proxies in
  (Spine's API in the Control Panel, its narrow door in YouEye ID); the image carries that empty folder, because
  Incus mounts its own tmpfs over an empty `/run` on a container's first start, after the container's devices. The
  dashboard's image carries a fontconfig file (`ui/fontconfig/fonts.conf`, `FONTCONFIG_FILE`) naming its own fonts,
  so the icon and title art it draws on the server have glyphs with no system fonts. The Control Panel gets the host's `flock`
  read-only at `/usr/bin/flock`, so it takes the same locks on Data as Spine does on the host, and lists tar archives
  itself (`lib/market/tar-listing.ts`). Their logs are the containers' console logs (`youeye logs control|id|ui`);
  there is no journald in them. What the Control Panel once did inside them, it asks Spine for: making or
  restarting the dashboard (`POST /api/core/ui`), restarting YouEye ID (`POST /api/core/identity/restart`).
- **The base image is pinned, for the apps that run as system containers.** Apps that run as system containers
  (native apps until they move to images) start from one build of the official Debian 13 (trixie) container image, pinned in
  `appliance/container-base.json` (its fingerprint and the SHA-256 and size of both files) and carried in the System
  image at `/usr/share/youeye/container-base/` (about 110 MB; not in the Recovery image). Spine imports it as the
  local Incus alias `youeye-debian` after checking it against the pin, at first deployment and when a set-up box's
  Spine starts (`EnsureSystemBaseImage`, `spine/internal/incus/images.go`); containers are created from that alias
  with no image server. A System update moves the alias to the new release's image; such an app moves onto it at its
  next app update (`RebaseContainer`, `spine/internal/incus/rebase.go`, [spine.md](spine.md)), so each System update
  that carries a newer pinned base (the monthly bump) brings Debian's fixes to them.
- **Container images: YouEye's own come as files, third-party apps from registries.** YouEye's own parts (the
  Control Panel, YouEye ID, the dashboard and Pointer; the native apps as they move) are OCI images in release files, checked by
  sha256 like every other release file, never pulled from a registry: a standard OCI image archive per part, built
  by `scripts/build-oci-image.py` from the part's standalone folder (no Docker), with the part's own runtime as its
  command. Two builds of the same folder give the same image digest. Spine loads such a file into Incus after
  checking its digest (`youeye image load`, [spine.md](spine.md#images-from-files)). Third-party images keep coming
  from their registries, pinned by digest: Caddy, PostgreSQL and Pi-hole in the Control Panel, Market apps in their
  manifests. Boxes before 0.8.0, whose parts were system containers, are refused the update to it and reinstall
  ([core-release-contract.md](core-release-contract.md#the-document)).
- The Control Panel is served at `https://<domain>/settings`. YouEye ID has its own subdomain
  (`subdomains.identity` in the platform config). The dashboard is the domain itself, or a `subdomains.ui`
  subdomain.

## Image, State and Data

The installer writes one disk (layout 1, `installer/internal/installer/appliance_plan.go`):

| Partition | Size | Holds |
|---|---|---|
| ESP | 1 GiB | systemd-boot and the UKIs of both slots and Recovery |
| Recovery | 4 GiB | an independent recovery system (menu in `appliance/scripts/youeye-recovery`) |
| System A, System B | 6 GiB each | the read-only image; one is active, the other takes the next image update |
| State | 4 GiB, ext4 | small persistent host state, mounted at `/var/lib/youeye-state` |
| Data | the rest, ZFS pool `default` | everything else |

**Room.** A System slot never grows by an update, so the System image's size is a hard limit for every later
release. Each image build prints how full it makes the System image (6 GiB) and the Recovery image (4 GiB), for
example `System image: 4.31 GiB of 6 GiB (72%)`, writes both into `system-update-manifest.json` (`image_fill`:
`used_bytes`, `size_bytes`, `percent`, `limit_percent`; readers ignore it) and refuses an image over 90% with a
message that names it (`appliance/build/image-fill.sh`). On a box, Spine answers how much room State, the running
System image and Data have (`GET /api/appliance/space`), and Health warns when State or Data runs low
([control-panel.md](control-panel.md#disk-space)). With the 32 GiB minimum drive Data is about 11 GiB.

**Image** (System slot). Debian trixie built with `mmdebstrap` (`appliance/build/build-appliance.sh`), with ZFS,
nftables, Incus (`incus-base` from trixie-backports), the systemd units in `appliance/systemd/` (they only call
`youeye …` or the scripts in `appliance/scripts/`), the initramfs hooks, and the **seed Spine** at
`/usr/local/bin/youeye`. It changes only with an image build. Its Debian packages come from one snapshot of
trixie with trixie-updates and trixie-security (Debian's stable and security updates), pinned in
`appliance/recipe.json` and moved every month, and at once for a high-urgency security fix
([releases.md](releases.md#debian-security-updates)); APT never changes the read-only System on a box.

The image also carries what ordinary hardware needs (since 0.6.16): early CPU microcode for every AMD and
Intel CPU (`amd64-microcode`, `intel-microcode`; the initrd starts with it, and the build refuses an initrd without
both), device firmware under `/usr/lib/firmware` (`firmware-amd-graphics`, `firmware-intel-graphics`,
`firmware-misc-nonfree`, `firmware-realtek`, `firmware-bnx2`, `firmware-bnx2x`, `wireless-regdb`) and
`/etc/locale.conf` with `LANG=C.UTF-8` (`/etc/default/locale`, which pam_env reads at login, links to it). The installed image omits NVIDIA GPU firmware.
The ISO and System include the Wi-Fi and Bluetooth firmware for radios with in-kernel drivers:
`firmware-iwlwifi` (Intel), `firmware-realtek`, `firmware-mediatek`, `firmware-atheros` (Qualcomm Atheros and
Killer), `firmware-ath9k-htc` and `firmware-carl9170` (Atheros USB sticks), `firmware-brcm80211` (Broadcom),
`firmware-libertas` (Marvell) and `firmware-ti-connectivity` (TI). Any adapter the kernel shows as wireless is
offered; the build refuses a System without one of each package's driver files. Firmware for chips found only on
routers and ARM boards is left out of both, and the installer's live system also leaves out Bluetooth firmware,
which keeps the ISO under the 2 GiB a release file may have. The interactive ISO and System use wpa_supplicant for association and systemd-networkd for
IPv4 DHCP. Unattended installations require Ethernet. GPU drivers load from the System root. Apps whose manifest asks (`gpu:`) get the render node of the box's AMD or Intel GPU, never more
of `/dev/dri` ([app-manifest.md](app-manifest.md#the-gpu-gpu)).

**State.** The initramfs mounts it and bind-mounts these into the read-only root
(`appliance/initramfs/youeye-state`): `/etc/machine-id`, `/etc/hostid`, `/etc/ssh`, `/etc/systemd/network`,
`/root`, `/var/lib/systemd` and `/var/log`. These come from State, so an image's own copies of them never reach an
installed box: an sshd setting changed in a new image does not apply to a box that has one (Spine's own drop-ins
do). `/etc/shadow` is not kept: at every boot Spine builds it (with `passwd`, `group` and `gshadow`) from the image's
`/usr/lib/youeye/etc-base` and the admins' console accounts ([spine.md](spine.md#console-access)). State also holds:

| Path under `/var/lib/youeye-state/` | What |
|---|---|
| `bootstrap/release-policy.json`, `bootstrap/core-release.json` | the box's repository and channel, and the release it was installed from (chosen by the installer, or by the first start when the ISO's own screens were used) |
| `bootstrap/network-profile.json`, `bootstrap/wired-any-port`, `bootstrap/console-access.json` | install-time network; whether the box follows the cable from port to port; admins' console accounts, root password, password SSH |
| `spine/` | the selected Spine per slot (`selection.json` and the binaries) |
| `first-deploy/` | first-deployment progress, health, the `complete` marker, and `image.json` when the first start wrote a newer image than the ISO's |
| `core-update/` | the System update journal, receipt, frozen targets and version floor |
| `boot/` | the last boot blessing |
| `recovery/` | a queued Recovery reset |
| `offline/` | an offline installer's files, only from the installation until first deployment moves them to Data ([install.md](install.md#the-offline-installer)) |

**Data.** Spine creates the ZFS pool `default` on the Data partition (`spine/internal/storage/pool.go`):

| Dataset | Mounted at | What |
|---|---|---|
| `default/data` | `/var/lib/youeye` | all YouEye data: `config/youeye.yaml` (platform config), `postgres/`, `caddy/`, `pihole/`, `ui-data/`, `pointer/`, app data, the update download cache `cache/core-update/`, and on a box from the offline installer `offline/` (its files, read by Spine and the Control Panel as a second release cache until the first update to another release removes them) |
| `default/incus-state` | `/var/lib/incus` | the Incus database and host-side Incus state |
| `default/incus` | (Incus manages it) | the Incus storage pool for containers and volumes |

Spine's own config file is optional: `/var/lib/youeye/config/config.yaml`, then `/etc/youeye/config.yaml`
(`spine/internal/config/load.go`).

A Spine, Control Panel or UI change never needs a new image: the selected Spine lives on State and the services live
in containers on Data. See [spine.md](spine.md).

## Boot

1. The initramfs mounts State (`youeye-state` hook).
2. `youeye appliance prepare` (state, then storage) imports the ZFS pool and mounts the datasets. `incus.service`
   counts as started once the Incus daemon answers its API (`youeye-incus-wait answering 60`; a daemon that does not
   answer in 60 s is restarted; `journalctl -u incus` says how long it took). The daemon then starts the containers
   with `boot.autostart` a few at a time and holds
   every instance change until it has started them all, which takes longer the more apps a box has: what changes
   instances at boot (the Pi-hole and Control Panel step below, `youeye update core resume --boot`) waits for
   that readiness itself.
3. `youeye.service` runs `youeye api serve`. The seed hands this to the slot's selected Spine.
4. On the first boot, `youeye-setup-gate.service` redirects ports 80/443 to `youeye-setup-page.service` (the
   Preparing page), and `youeye-first-deploy.service` runs `youeye boot first-deploy` (see [install.md](install.md)).
   `youeye-mdns.service` publishes `youeye.local` on every boot.
   After an update, `youeye-core-update.service` continues a retained update (`youeye update core resume --boot`).
5. `youeye-appliance-bless.service` (`youeye boot bless`) marks the boot healthy, so an image trial is kept.

A restart or shutdown stops every container first, also when the box had not finished starting:
`incus-startup.service` has the daemon stop all instances (`youeye-incus-stop ask`; each gets 30 s, then it is
killed; an operation still open, such as an export, gets 20 s to end first). A daemon that is still starting apps is not asked, since it learns that a container has ended only once it
has started them all. When the daemon is gone, `youeye-incus-stop.service` stops whatever still runs
(`youeye-incus-stop rest 40`): all at once, apps killed after 30 s and databases after 40 s. The whole stop is limited
to four minutes and normally takes well under one; `journalctl -b -1 -u incus-startup -u youeye-incus-stop` says how
it went.

**Start order.** Incus starts the containers with `boot.autostart` in two groups: first those with neither
`boot.autostart.priority` nor `boot.autostart.delay`, a few at a time; then the others one by one, highest priority
first, ties by name. The Control Panel writes the priority by role (`lib/apps/autostart-order.ts`): an app's database
and cache containers carry none, so they start first; then the shared PostgreSQL (100); the dashboard, Pointer and
Caddy (90); an app's sidecars (30), workers (20) and main containers (10). So a database runs before the apps that use
it, and an app no longer exits at boot because its database was not up yet. The deployers write the priority when they
create a container, and the start-up reconciliation writes it once on containers created before. Spine starts the
containers it held for a System update in the same order (see
[core-release-contract.md](core-release-contract.md#checkpoint-and-recovery)).

**No DHCPv6 wait.** Since Incus 7.0.2 an OCI container waits at start for a DHCPv6 answer on every NIC whose
`ipv6.address` is not `none`, up to 5 s, even on a bridge that has no IPv6 (`incusbr0` and the app bridges have
none). So the Control Panel writes `ipv6.address: none` on the bridged NICs of OCI containers on such a network: the
app's `eth0`, its connection NICs, Caddy's per-app NICs and the `eth0` of PostgreSQL, Caddy and Pi-hole
(`lib/incus/nic-ipv6.ts`); Spine makes the core containers with it. System containers and `lan0` (macvlan) are left
as they are. The key is
written only when Incus is 7.0.2 or later **and** no System update is unfinished: Incus 7.0.1 refuses the key, so a
key written during an update that then rolls back to a release with 7.0.1 would leave those containers unable to
start. Until then every writer keeps the key as it is (neither adds nor removes it); after the update commits, the
start-up reconciliation and the 30 s app-network pass add it to existing containers, live (Incus restarts the NIC's
host side, which takes moments).

At every `api serve` start Spine also refreshes Pi-hole's port-53 listen address to the host's current IP, then
starts Pi-hole (`spine/internal/cmd/hostipcheck.go`). Pi-hole has autostart off for this reason.

## Networks

**`incusbr0`** is the platform bridge, a /24 that Incus picks. The core containers have fixed addresses on it
(`control-panel/src/lib/incus/static-ips.ts`, which must match `spine/internal/incus/static_ips.go`):

| Container | Address |
|---|---|
| `youeye-postgres` | `.10` |
| `youeye-caddy` | `.13` (Caddy's admin API listens only here, on `:2019`) |
| `youeye-pihole` | `.14` |
| `youeye-ui` | `.15` |
| `youeye-control` | `.16` |
| `youeye-pointer` | `.17` |
| `youeye-id` | `.18` |
| `youeye-api` | `.19` |
| `youeye-drive` | `.20` (Drive: SMB, which the host forwards from its LAN port 445, and WebDAV behind Caddy) |

The system containers' range is `.10`–`.29`; DHCP hands out only `.100`–`.254`.

Container names resolve under the `youeye` DNS domain (for example `youeye-ui.youeye`).

**One bridge per app.** Each app gets its own Incus bridge `yeapp<N>` with a /27 lease from a private pool (default
`10.76.0.0/16`; the Control Panel picks the first of `10.76`–`10.83.0.0/16` that overlaps no host or Incus
network). The lease store
and checks are in `control-panel/src/lib/incus/app-network-ipam.ts` and `app-network.ts`.

- An app's containers sit only on their own bridge. They have no NIC on `incusbr0`.
- **Caddy** gets a NIC on every app bridge, so it can reach the app (by address). That NIC has an ACL that lets apps
  reach Caddy only on TCP 80 and 443. Caddy runs while the NIC is added, so YouEye brings it up with busybox
  `udhcpc` (`activateCaddyAppNIC` in `lib/incus/app-network.ts`); a run that ends with no address (no lease, exit
  6 or 7, for example while the bridge's dnsmasq restarts) is tried once more 3 s later with a fresh `udhcpc` before
  the install fails (from 0.6.24). The bridge's DHCP server chooses the address, except for an app that uses
  `${app.proxy_address}`: there Caddy's NIC has a fixed one (`ipv4.address`, recorded on the bridge as
  `user.youeye.proxy_address`), so the app can trust exactly that address (`reserveAppProxyAddress`;
  [app-environment.md](app-environment.md)).
- **Egress ACL** `ye-app-<id>-egress`: an app may reach its own subnet, the UI bridge port, and only the core
  services it is entitled to. It is refused the Control Panel dashboard (`:3000`), Caddy's and Pi-hole's addresses,
  direct Pointer access, PostgreSQL unless it uses the shared database, and every other app's /27.
- **The home network** (0.6.22): the bridge NATs when the app may reach the internet or the home network
  (install.json `internet`, `lanAccess`). With "Can reach devices on your home network" off (`lanAccess: false`, the
  default for an app whose manifest has neither `lan_access:` nor `lan:`), the egress ACL also rejects 10/8,
  172.16/12, 192.168/16, 169.254/16 and 100.64/10; with the home network on and the internet off, it rejects every
  address outside them. Incus applies every reject before any allow, so these rejects are complements that leave out
  the app's own /27 (its gateway's DNS and doorways, Caddy's NIC, connection callbacks), `incusbr0` (whose core
  addresses keep their own rules) and the box's own address (`HOST_IP`: Caddy and app ports through the box's names).
  An app installed before 0.6.22 has neither field and keeps its rule list and NAT exactly until the owner changes the
  switch (Settings → Apps → the app, or `youeye app network <id> --lan on|off`); the change rewrites the ACL and NAT
  at once, without a restart. The app reconciler rebuilds the rules on every pass (so a new box address is picked up
  when the Control Panel restarts with it) and sets the bridge's NAT from the record when it holds `internet`.
- **Connections** between two apps add a second, filtered NIC on the peer's bridge (see [market.md](market.md)).
- DNS for apps goes to the bridge's dnsmasq, which forwards to Pi-hole. A bridge hands its DNS server only to the app's
  own containers, never to a connected app's NIC or Caddy's, so a container with several NICs resolves through its own
  bridge alone ([market.md](market.md)). The bridge answers the box's own names itself (the domain, and the identity
  host whole), and Pi-hole has host records for the identity host, the box's own pages and the apps' addresses, so their
  AAAA get an empty answer instead of the upstream's NXDOMAIN, which musl-based apps take as "no such name"
  ([youeye-id.md](youeye-id.md), "Issuer and the app network").

**The home network (`yelan`, 0.6.21).** An app whose manifest asks for it (`lan:`) and whose owner left
"Join your home network" on gets a second NIC, `lan0`, on `yelan`: an Incus macvlan network on the box's wired
interface (`user.youeye.kind=home-network`), made by the Control Panel the first time an app joins, so a box where
no app joins never has it. Spine says which interface is the wired one (`GET /api/appliance/lan`; Wi-Fi is refused:
an access point drops frames from a second MAC). `lan0` gets its address from the household's DHCP server, with a MAC
kept in install.json so the address survives restarts, updates, rollbacks, reinstalls and restores. Only the app's
own container joins, and only apps with a sign-in of their own (an app the YouEye sign-in alone protects would be
open at its home-network address). The host cannot reach its own macvlan children, so the default-route guard
(`lib/incus/default-route-guard.ts`) moves the container's default route to `lan0` and adds a host route to the box's
address and a route to the system network (`incusbr0`, where the Control Panel checks the app's health) through
`eth0`: Caddy and the Control Panel still reach the app on its own bridge, and the app reaches the internet, the
household and the box. An install repairs these routes right after the app joins the home network and before its
health check. While Spine can't tell the box's address, the guard's repair of a LAN app fails and is tried again
(each sweep, every minute) instead of leaving the app without its route to the box; when the box's address changes,
the sweep replaces the route. The egress ACL is not on `lan0`; on the home network the app reaches what any device in
the house reaches (its settings show "On your home network" instead of the reach switch). The app update check accepts exactly this NIC (on a `home-network` network, on the primary
container, with the recorded MAC) and refuses any other `lan0`. `yelan` keeps the interface it was made on; when
that interface is gone (a new network card, the disk in another machine), or the box uses another wired port and the
old one has had no link for two checks (the cable was moved; `without_link` in Spine's answer), the route watch moves
`yelan` to Spine's wired interface before its next sweep (at Control Panel start, then every minute), logs it, and asks
the app reconciler to start the apps whose start failed meanwhile and to restart the running ones. See
[app-manifest.md](app-manifest.md#the-home-network-and-usb-devices).

**USB devices (0.6.21).** Spine lists the host's USB devices with their serial ports
(`GET /api/appliance/usb`, from sysfs and `/dev/serial/by-id`); the owner's pick becomes an Incus device on the app's
container: `unix-char` from the port's by-id name for `kind: serial`, `usb` by vendor, product and serial for
`kind: raw`, both `required: false`. Incus does not follow a by-id link that udev removes and makes again on a replug,
so the Control Panel's USB watch (`lib/market/usb-watch.ts`, every 5 s) gives a serial device back when its port
reappears.

**Ports on the box (0.6.21).** An app's `ports:` (a voice server, an MQTT broker, a game server) open on the box's
LAN address as Incus NAT proxy devices on the app's container (`port-<name>-tcp|udp`, `nat: true`, listen
`<proto>:<HOST_IP>:<box port>`, connect to the container's pinned `eth0` address). They bypass Caddy and the YouEye
sign-in: the app's own login protects them. The Control Panel keeps one registry of who holds which port (the install
records) under one lock, refuses the ports the box keeps (`app-format/reserved-ports.ts`), and sets the devices again
on a new address after the box's address changes. See
[app-manifest.md](app-manifest.md#ports-on-the-box-and-apps-with-no-web-page).

**Client addresses.** LAN and internet clients reach Caddy through `youeye-caddy`'s Incus proxy devices
(`proxy0` `tcp:0.0.0.0:80`, `proxy1` `tcp:0.0.0.0:443`, both `connect tcp:127.0.0.1:<port>`), which open a new
connection from inside the container. Without more, Caddy sees every such client as `127.0.0.1`, and so does every
app and YouEye ID in `X-Forwarded-For`. The fix came in two releases:

- **0.6.16:** every Caddy server on :80 or :443 reads a PROXY protocol header first: listener wrappers
  `proxy_protocol` (allowed source `127.0.0.1/32` only) then `tls` (`clientAddressListenerWrappers` in
  `control-panel/src/lib/caddy/servers.ts`). The Control Panel puts them on every config write (`setConfig`), in the
  Caddyfile it deploys, and on the live config at every start (`ensureClientAddressListenerWrappers`). A connection
  without a header is served as before.
- **0.6.18:** every Control Panel start also rewrites the Caddyfile in `youeye-caddy` (`/etc/caddy/Caddyfile`) with
  the deploy's when it lacks the wrappers (`ensureContainerCaddyfile` in `lib/caddy/caddyfile.ts`): a box
  deployed before 0.6.16 kept its first Caddyfile, which Caddy loads when its saved config (`autosave.json`) is lost
  or unreadable. The new file is checked with `caddy adapt` before it replaces the old one, and the running Caddy is
  not reloaded. So a lost autosave no longer leaves :443 without the wrappers while the devices send headers.
- **0.6.17** (minimum release 0.6.16, so no box gets it without the wrappers) sets `proxy_protocol: "true"` on both
  devices (`PROXY_DEVICES_SEND_CLIENT_ADDRESS`): at every Control Panel start and after the deployer has loaded
  Caddy's config, never when it creates the instance (the image's stock Caddyfile has no wrappers). Incus then sends
  the real client in a PROXY header, and Caddy passes it on in `X-Forwarded-For`.
- **Never a header without the wrapper:** that would stop all HTTPS. At every Control Panel start (after the
  wrappers), in the infrastructure reconcile and every minute in the health monitor, `reconcileClientAddressDevices`
  (`lib/caddy/client-address.ts`) removes the flag from a device whose port has no server with the wrappers
  (Caddy's own automatic :80 redirect server counts as none), and from every device when Caddy's config cannot be
  read.
- A header from any other source (an app reaching Caddy over its NIC on the app's bridge) is ignored: Caddy sees the
  app's own address, and an app cannot claim another client's through Caddy. Its doorway to YouEye ID
  (`gateway:3002`, below) does not pass Caddy, so there an app can send any `X-Forwarded-For`; the Control Panel
  ignores it there (next point).
- **The Control Panel's own limits use the TCP peer** (since 0.6.18). The Control Panel's launcher
  (`/opt/app/server.js`, written by `control-panel/scripts/bundle-node-runtime.mjs`, part of the Control Panel's
  files) sets `x-youeye-peer` to the socket's remote address on every request to both processes (3000 and 3001),
  and `x-youeye-forwarded` to `1` when the client itself sent `X-Forwarded-For`/`-Host` (else `0`; Next adds those
  headers to every request after the launcher), replacing any value a client sent. `requestClientAddress` (`lib/auth/client-address.ts`) then decides the client:
  - the peer is one of `youeye-caddy`'s addresses (read from its live Incus state, never a fixed offset): the last
    `X-Forwarded-For` entry, the one Caddy wrote;
  - the peer is one of the host's own bridge addresses (`ipv4/6.address` of the managed networks): no client. Every
    app whose bridge NATs (internet access) reaches the doorway as the host's incusbr0 address, and so does the UI's
    identity proxy; a count on it would let one app lock out the others;
  - any other peer (an app whose bridge does not NAT): that peer, whatever headers it sent;
  - loopback (the Control Panel, Spine's `port3000` device, health checks), no peer, or Caddy's addresses unreadable
    from Incus: no client. Keying an unknown peer on itself would put every browser behind Caddy into one count.

  These roles are kept and refreshed behind the requests every minute. A request waits for a refresh when they are
  over 5 minutes old, for a peer no role knows, at most every 5 seconds (Caddy restarted with a new address), and,
  in the Control Panel only, after a network or Caddy change the Control Panel makes (an app install or removal).
  YouEye ID runs apart and does not hear of those changes: a request from an address it kept as Caddy's, which an app
  may have got since, waits for a refresh once the roles are over a minute old. That wait is at most 3 seconds and
  shared between requests; when Spine does not answer, the kept roles are used up to 5 minutes. Other peers do not
  wait before then. A load reads networks not read before for at most 3 seconds: the roles then go without the rest (partial, read again 5 seconds later, the
  last shared addresses kept), and while they are partial a peer no role knows gets no address of its own. The
  networks come from the kept network reads (`lib/incus/kept-networks.ts`:
  the list of names, each network read once), never Incus's whole recursive list, which costs Incus about a second
  of CPU on a box with fifty apps. YouEye ID in its own container asks Spine's door (`/api/identity/peers`), which
  reads them the same way, and takes a managed bridge's addresses live from the host's interface on each ask (the
  Control Panel's changes do not reach Spine).

  YouEye ID's sign-in, the Control Panel's PAM login, the appliance claim and the owner reset key their locks per
  (username, client address) and their per-address limits on it, an IPv6 client by its /64. Without a client the
  attempt has one shared source, which is only slowed down, never locked ([youeye-id.md](youeye-id.md)). So an
  app's doorway can neither dodge nor reset them, and nothing can lock everyone out, or one user out. A Control Panel rollback brings back
  the older launcher together with the older
  code, which never reads the header.
- Pi-hole's DNS devices (TCP and UDP 53) are unchanged: Pi-hole sees every LAN client as one (`127.0.0.1`), and
  per-client statistics and groups cannot tell devices apart.

**Control Panel restarts behind Caddy (0.6.18).** Every `reverse_proxy` to the Control Panel's container
(the Control Panel `:3000` and YouEye ID `:3001`, in `youeye-control` or `youeye-id`, by address or by name: `control.`, the root-domain Settings and
Market routes, `/api/ping`, the :80 setup server, YouEye ID and the forward-auth checks of apps that use sign-in)
has `load_balancing` `try_duration: 10s`, `try_interval: 250ms` (`applyControlPanelRetry` in
`control-panel/src/lib/caddy/servers.ts`). A Control Panel restart (after setup, a URL change, a restore, an update)
closes its port for about 0.3 s; Caddy answered every request in that moment with 502 and now keeps dialling until
the new process answers. Caddy retries a request it could not deliver (the dial failed, any method) and a GET whose
connection broke (a GET in flight when the old process stopped is sent again); a POST that reached the old process
is never sent again. When the Control Panel's container is really down (stopped, crash loop) a request to it waits
10 s before its 502, and so does every request to an app with sign-in, whose forward-auth check goes to YouEye ID
(`:3001`); before, both failed at once. The Control Panel puts the retry on every config write (`setConfig`), in the
managed-route reconcile and the installed-app admission reconcile at every start, so a box updated from an older
release converges at the first start of 0.6.18 (that update's own restart still shows the old 502 for a moment).
The apps' own upstreams, the dashboard and Pointer routes are unchanged.

## App doorways

Apps reach the core services through Incus proxy devices in NAT mode on the app bridge's gateway address. The
Control Panel adds them per app (`addSystemProxyDevices` in `app-network.ts`):

| Gateway port | Goes to | When |
|---|---|---|
| `:3001` | the UI's app API (`youeye-ui:3000`) | always |
| `:5432` | PostgreSQL (`youeye-postgres:5432`) | the app uses the shared database |
| `:3002` | YouEye ID (`youeye-id:3001`; `youeye-control:3001` on a box not yet moved) | the app uses sign-in |
| `:3003` | Pointer inference (`youeye-pointer:4002`) | the app uses AI |
| `:3004` | Drive (`youeye-drive:8093`), kept by Drive's keeper | the app is an office app that opens files from Drive ([Open with](drive.md#open-with)) |
| `:2375` | Spine's Docker API stand-in (not a proxy device: Spine listens there itself) | the app has `exec:` (0.6.21 on) |

The variables apps get for these are in [app-environment.md](app-environment.md).

**A doorway whose core service is not there yet.** The network pass (`reconcileAppNetworks`, every 30 s) checks each
app's doorways, and Caddy's way to it, with the rest of its network. A core container that is missing, not running, without an address, or
being created, started or stopped (as after a System update, while YouEye ID is replaced) says nothing against the app.
Since 0.13.0 the pass tells this apart by the container's state and its unfinished operations in Incus
(`PlatformContainerNotReadyError`), checks everything else of the app's network in the same pass (DNS, NAT, the other
doorways, the egress ACL), stops nothing, and connects the app on a later pass. When apps have waited for the same core
service for more than 5 minutes, Health shows one warning that names it ("Apps wait for YouEye ID (sign-in)"), which closes by itself
once none waits (an app the pass could not look at, because something else works on it, counts only if it waited before). An
app whose own isolation can't be verified is still stopped, with a critical issue, also in such a pass. Until 0.13.0 the
missing core service counted as that: the app was stopped and stayed off.

**The Docker API stand-in (`exec:`).** An app whose manifest lists sidecars under `exec:` (Nod) runs commands
in them through `${exec.docker_host}`. Spine (`spine/internal/appexec`) binds `<gateway>:2375` for that app only
(`IP_FREEBIND`, so it binds before Incus brings the bridge up), answers connections only from the address of main's NIC
on the app's own bridge (never main's other NICs: an app's `lan0` address on the home network can be taken by
anyone on the LAN, who can route to the gateway through the box), and maps the `docker exec` calls (`/_ping`, `/version`, container inspect, exec create, start
and inspect) to `incus exec --user --group --cwd` subprocesses in the named sidecars: stdin from the hijacked
connection (closed on the client's half-close), stdout and stderr as Docker's multiplexed frames, the exit code kept
for exec inspect. Every other call is 403; the stand-in never creates, removes or starts a container, never reaches
another app's instance (each is checked for the app's `user.youeye.app_id` tag) and never exposes the Incus API.
The Control Panel registers it from the app's record (`PUT /api/app-exec/<app>` on the Spine socket, with the
bridge, main and the sidecars' instances, `lib/market/app-exec.ts`) at install and restore, at an update's or
rollback's reopen and on every network reconcile pass (an audit that finds it missing or different sends the app to
the locked repair); uninstall, a failed install and every cleanup from the record (`cleanupAppByScan`: an
interrupted install, a removal whose record is gone) `DELETE` it; an update's rollback restores the record's
`execSidecars` with the old release. The stand-in is a doorway, not the app's
isolation: Spine not answering (a restart, a core update's trial restart) or refusing a registration is logged and
retried on the next pass, never a failed network check, so it never stops the app. Spine keeps the registrations in
`/var/lib/youeye/state/app-exec.json` (0600) and serves them again at its start, dropping one whose network is gone;
it asks Incus without holding its lock, so the Control Panel's calls are answered meanwhile.
Why not Docker in the app, or an Incus proxy device: Docker would need a privileged, nested runtime per app, and an
Incus `forkproxy` loses the stream when the Docker CLI half-closes after stdin (the spike).

## Who talks to whom

- **Control Panel → Spine:** over the Spine socket `/var/run/youeye/youeye.sock`, passed into `youeye-control` by an
  Incus proxy device (`spine/internal/container/control.go`). Spine reads its config, credentials and update state
  for the Control Panel. The Control Panel can read the box's channel and ask to switch channel, but never changes
  the repository.
- **YouEye ID → Spine:** only through the narrow door, a second Spine socket passed into `youeye-id` as
  `/var/run/youeye-id/spine.sock`, which answers the few reads sign-in needs and the app-launch consent
  ([youeye-id.md](youeye-id.md#where-it-runs)). YouEye ID reaches PostgreSQL and the dashboard (`ye-identity` ACL)
  and nothing else; the dashboard reaches it only through its identity proxy.
- **Control Panel → Incus:** the Incus HTTPS API on the host (`:8443`, `INCUS_HTTPS_URL`), with a client
  certificate. Incus listens on `incusbr0`'s own address only, and at boot it binds that address before it has
  created the bridge; the image sets `net.ipv4.ip_nonlocal_bind=1` (`/etc/sysctl.d/60-youeye-incus-listener.conf`)
  so that first bind succeeds. Without it Incus retries only 30 s later and every Control Panel call to Incus waits
  for it after each boot.
- **Control Panel → UI:** the Control Panel pushes app, connection and settings state to the UI's `/api/ui-bridge`
  routes with a shared bridge token. The UI does not call the Control Panel. An app's registration also says whether
  it is a new Market install and which bundle it came with, so the dashboard places it in each person's All apps
  ([control-panel.md](control-panel.md#apps-the-drawer-and-all-apps)); what a person pins and arranges stays in the
  dashboard's database. Drive's keeper tells it whether Drive's pages are set up and for whom
  (`/api/ui-bridge/drive`, [Drive](drive.md#the-dashboard-and-drive)).
- **youeye-drive → the dashboard:** Drive's server reads a signed-in person's header (`/api/v1/header/config`,
  `/api/v1/notifications`) on port 3000 with Drive's own key; its ACL allows only that and YouEye ID out.
- **youeye-api → YouEye ID, the dashboard and the apps:** only these (`ye-api` ACL). YouEye ID's internal API answers
  it four operations (the credential check, the apps a grant reaches, an activity line, the box's address); the
  dashboard's agent bridge (`/api/agent-bridge/*`) answers the person's apps and notifications. Each with a key of its
  own Spine makes. The apps (TCP to the apps' networks, never their gateways) only for the tools of an app the person allowed the
  agent, with the person's own key from the vault, which youeye-api mounts read-only
  ([youeye-api.md](youeye-api.md#where-it-runs)).
- **Control Panel → Caddy:** Caddy's admin API on `.13:2019`. App egress refuses that address.
- **Apps → core:** only through the doorways above.

## Security model

| Rule | How |
|---|---|
| Unprivileged containers | platform and app containers are created with `security.privileged=false` (Spine falls back to a privileged `youeye-control` only on the `dir` storage driver, which the appliance does not use) |
| One way in | Caddy on 80/443 for HTTP(S); Pi-hole on 53 for DNS. PostgreSQL, the Control Panel and the UI have no host port |
| Closed until set up | until first deployment completes, nftables table `youeye_setup_gate` redirects ports 80 and 443 to the Preparing page (`youeye boot setup-page` on 47080/47443), for traffic addressed to the host itself (prerouting with `fib daddr type local`, so containers' internet traffic passes) and the box's own requests to its LAN address (output; loopback still reaches Caddy). Nothing else answers on 80/443 until then |
| Local setup surface | the box IP and its mDNS name (`youeye.local`, Avahi on the LAN adapter only) serve claim and setup over HTTP and HTTPS; certificates there come from the box CA on State ([install.md](install.md#youeyelocal-and-http)) |
| Owner claims the box | the first account is created by claiming the box from its IP address (see [install.md](install.md)) |
| Sign-in | YouEye ID (OIDC) signs users in to the dashboard, the Control Panel and apps |
| YouEye ID apart from the host | YouEye ID, which answers every app and the LAN, runs in its own container `youeye-id` with no Incus certificate, no Spine control socket and no Control Panel data: Spine's narrow door gives it only what sign-in reads, and its ACL lets it reach only PostgreSQL and the dashboard |
| CP embed routes | the CP's `/api/ui-bridge/*` routes serve its `/embed/*` pages only; they need an admin CP session and an `X-CSRF-Token` for every change |
| App isolation | one bridge, one /27 and one egress ACL per app |
| No signing yet | releases are unsigned; integrity comes from HTTPS and SHA-256 ([releases.md](releases.md)) |

## Updates in one paragraph

One System release (`core-release.json`) names every part: installer and media, the image parts, Spine, CP and UI.
The box compares each part with what it has. Image parts are written to the inactive slot and need a reboot. A
Spine change is a trial on State without a reboot. CP and UI changes make new containers from the new images
without a reboot, keeping the old ones until the update commits. A box never moves to an older build. Details: [core-release-contract.md](core-release-contract.md).

## Repository layout

```
YouEye/
├── spine/            Go host agent and the `youeye` CLI
├── installer/        Go `youeye-installer` (ISO install and Proxmox mode) and scripts/install.sh
├── appliance/        image build, systemd units, initramfs hooks, recovery and console scripts
├── releasecache/     Go release documents, channel index and download cache (shared by Spine and installer)
├── control-panel/    Next.js Control Panel, YouEye ID, Market engine
├── ui/               Next.js dashboard (Drizzle ORM, schema in src/db/schema.ts)
├── packages/, shared/  shared code
├── scripts/          assemble-core-release.py, build-oci-image.py, public hygiene check
├── .youeye/build/    one build entrypoint per component
└── docs/             these pages
```
