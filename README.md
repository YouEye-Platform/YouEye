<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/youeye-wordmark-dark.svg">
    <img src="docs/assets/brand/youeye-wordmark-light.svg" alt="YouEye" width="320">
  </picture>
</p>

<h3 align="center">The cloud on your shelf.</h3>

<p align="center">
  YouEye turns a PC or a Proxmox VM into a home server the whole house can use:<br>
  the family's photos, files and apps, an account for everyone, and nothing rented.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="docs/facts.md">What YouEye does and doesn't do yet</a> ·
  <a href="https://market.youeye.me/">The Market</a>
</p>

<p align="center">
  <img src="docs/assets/screenshots/readme/home.png" width="800"
       alt="The YouEye home screen in a browser: the server's name, a greeting, a clock, web search, a five-day forecast and recent notes">
</p>

> [!NOTE]
> YouEye is in beta. Every YouEye from 0.8.0 on keeps updating, with no reinstall; a box installed before 0.8.0
> needs one reinstall first. Keep a [backup](docs/control-panel.md#backups) of anything you can't lose.

## What you get

**Own it, no subscriptions.**
Free for personal use. Source-available. YouEye doesn't send your files or photos anywhere, and YouEye itself sends
no analytics, crash reports or tracking. YouEye opens nothing to the internet. Only a port you forward yourself makes
it reachable.

**Apps on speaking terms.**
Photos, files, passwords, recipes, documents and films: install them from the Market in a couple of clicks.
Everyone in the house gets their own account, and you choose who can open each app. Many apps sign you in with
YouEye ID. Most others get a password YouEye makes and shows you. YouEye Names gives the box and every app a real
address with a padlock that works on your home network, without a certificate to install or a port to open.

**Looks after itself.**
Updates install overnight. You can turn that off. Every update starts on trial. If it fails its checks, YouEye starts
the version that worked. If an app update fails, the app is put back as it was. A separate Recovery system can start
either copy of the system and reset the owner's password.

Also: five languages, chosen per person (Market apps use the server's language); ad and tracker blocking for every
device that uses YouEye for DNS; and encrypted backups to a drive you plug in.

<p align="center">
  <img src="docs/assets/screenshots/readme/phone-home.png" width="240"
       alt="The home screen on a phone: the weather, recent notes and app icons">
  <img src="docs/assets/screenshots/readme/notes.png" width="240"
       alt="The Notes app on a phone">
  <img src="docs/assets/screenshots/readme/weather-dark.png" width="240"
       alt="The Weather app on a phone, in dark mode">
</p>

## Install

**On Proxmox VE.** In the Proxmox host's shell, as root:

```bash
curl -fsSLo install.sh https://releases.youeye.me/install.sh && sh install.sh
```

It creates a VM, installs the current stable release in it and waits until the box is ready.

**On a PC, from the ISO.** Download `youeye-appliance-amd64.iso` and `core-release.json` from the
[latest release](https://github.com/YouEye-Platform/YouEye/releases/latest), check the ISO's SHA-256 against
`core-release.json` ([how](docs/install.md#install-from-the-iso)), write it to a USB stick and boot from it in UEFI
mode. **The installer erases the drive you install YouEye on.**

**Without internet.** A beta or stable release can also have an offline installer,
`youeye-appliance-offline-amd64.iso` (about 4.4 GB, with a `.sha256` file beside it; the release's text links it when
it has one): it installs and sets up YouEye on your home network with no internet, and the box updates itself once it
is online ([how](docs/install.md#the-offline-installer)).

You need an x86-64 PC or VM with UEFI, at least 4 GiB of memory, a drive of 32 GiB or more and an IPv4 network.
Installing from the ISO needs no internet; the box downloads the rest at its first start. With a network cable in,
nothing is asked about the network. Without one you can choose a Wi-Fi in the installer or later on the box's screen
(Intel, Realtek, MediaTek, Qualcomm Atheros (Killer), Broadcom, Marvell and TI adapters). Unattended installs use
Ethernet. When the box is ready, open the address it shows and claim it in your browser straight away: until then, anyone on your
network can claim it first. Everything else is in the [install guide](docs/install.md).

## Good to know

- **Home network only.** YouEye works on your home network. Reaching it from outside the home isn't built yet;
  today, set up your own VPN.
- **YouEye Names** addresses are in public DNS (pointing to the box's private address) and in public certificate logs.
  Some routers block such answers; the box tells you, and you change a DNS setting.
- **Hardware.** x86-64 only (no ARM or Raspberry Pi), one system drive. Apps can use
  Intel and AMD GPUs, not NVIDIA.
- **No default password.** Root login is locked, and SSH takes keys only unless you turn on password SSH at install.
- **Releases are not signed yet.** Every release file is checked by SHA-256 over HTTPS.
- **Market apps are third-party.** They're made by other projects and contact their own services. Some need an
  account elsewhere.
- **What the box contacts,** mainly: the release index and release files, the Market, container registries, Debian
  mirrors, time servers, Pi-hole's upstream DNS resolvers and blocklists, YouEye AI's model lists and, if you choose
  it, YouEye Names. None of these carries your files or photos. The full list is in
  [the facts](docs/facts.md#privacy-and-what-the-box-contacts).

## The six YouEye apps

Six apps made for YouEye, in the Market. Each has widgets for the home screen.

| App | What it does |
|---|---|
| [Notes](https://github.com/YouEye-Platform/Notes) | Notes with collections, checklists, pinning and search |
| [Weather](https://github.com/YouEye-Platform/Weather) | Forecasts for the places you save, from Open-Meteo |
| [Translate](https://github.com/YouEye-Platform/Translate) | Translation. Text you translate is sent to the MyMemory online translation service |
| [Search](https://github.com/YouEye-Platform/Search) | Web search through a search engine app you install, such as SearXNG |
| [Wiki](https://github.com/YouEye-Platform/Wiki) | A Wikipedia reader |
| [Cinema](https://github.com/YouEye-Platform/Cinema) | Films and TV from TMDB, with watchlists |

How they plug into YouEye: [native apps](docs/native-apps.md). The Market's catalogue lives in
[its own repository](https://github.com/YouEye-Platform/Market).

## How it fits together

```mermaid
flowchart TB
  browser([Browser]) -- HTTPS --> caddy
  devices([Devices on your network]) -- DNS --> pihole
  subgraph box[The box]
    spine[Spine] --> incus[Incus]
    subgraph core[Core containers]
      caddy[Caddy]
      ui[Dashboard]
      cp[Control Panel]
      id[YouEye ID]
      pg[(PostgreSQL)]
      pihole[Pi-hole]
      ai[YouEye AI]
    end
    apps[Apps, each on its own network]
    incus --> core
    incus --> apps
    caddy --> ui & cp & id & ai & apps
    ui & cp & id & ai & apps --> pg
  end
```

The system is a read-only image kept in two copies, A and B, so an update can start on trial and fall back.
Spine, a small Go program on the host, starts the Control Panel, YouEye ID and the dashboard from the release's
images. The Control Panel sets up the rest: PostgreSQL, Caddy, Pi-hole, YouEye AI and every app you install, each
app in its own containers on its own network. Caddy serves every address over HTTPS; Pi-hole answers DNS for the
devices that use the box. More in [architecture](docs/architecture.md).

## For developers

| Folder | What's in it |
|---|---|
| `spine/` | Spine, the host agent, and the `youeye` command (Go) |
| `control-panel/` | The Control Panel and YouEye ID (Next.js) |
| `ui/` | The dashboard (Next.js) |
| `installer/` | The installer for Proxmox and the ISO (Go) |
| `appliance/` | The system image: the A/B copies, Recovery and boot |
| `packages/`, `shared/` | Code the dashboard and the Control Panel share |
| `releasecache/` | Reading channels and release files (Go) |
| `contracts/` | Documents two parts exchange, with fixtures both sides test |
| `docs/` | The documentation |

Go uses toolchain go1.27.5 (Go fetches it when yours is older); Node is exactly 26.15.1 and pnpm exactly 12.30.1.

```bash
pnpm install --frozen-lockfile        # from the repository root
umask 022 && go -C spine build ./cmd/youeye && go -C spine test ./...
pnpm --dir control-panel test
pnpm --dir ui test
```

Builds, releases and every test suite: [development](docs/development.md). Before a pull request, read
[CONTRIBUTING.md](CONTRIBUTING.md). All the documentation starts at the [docs index](docs/README.md).

## Licence

YouEye is source-available and free for personal use. It is under the
[Business Source License 1.1](LICENSE), which allows personal, non-commercial self-hosting; each version becomes
AGPL-3.0 four years after it is published at the latest (see [LICENSE](LICENSE)). The YouEye name and logo are
trademarks: see [TRADEMARK.md](TRADEMARK.md). Third-party material is listed in
[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
