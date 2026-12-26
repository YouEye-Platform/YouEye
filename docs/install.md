# Installing YouEye

There is one installer, `youeye-installer` (`installer/`). It has two modes:

- **`proxmox`**: run on a Proxmox VE host. It creates a VM, boots the YouEye ISO in it and waits until the installed
  box is healthy. The piped `install.sh` starts this mode.
- **`install`**: runs inside the booted YouEye ISO (physical machine or any VM) and writes the disk.

After the disk is written the box boots, deploys the platform on its own ("first deployment"), and opens the setup
page. The owner then claims the box and runs the setup wizard in a browser.

## Requirements

- x86-64 with UEFI. 2 vCPU and 4 GiB RAM minimum; 4 vCPU and 8 GiB recommended.
- One installation drive of at least 32 GiB; 128 GiB recommended. The installer erases it.
- An IPv4 network with internet **at the first start**, not while installing: the installer writes its own System
  image, and the box downloads the rest of its release when it starts. (The [offline installer](#the-offline-installer)
  needs no internet at all.) A network cable with an automatic address (DHCP) needs no setting; a fixed address, or
  Wi-Fi with DHCP on a WPA2 or WPA3 Personal network, can be chosen in the installer or later on the box's screen.
  Installs from an answer file and on Proxmox need internet while they install, and use Ethernet.
- Proxmox mode: root on the Proxmox host, with `python3`, `qm`, `pvesm`, `pvesh` and `sgdisk`
  (`installer/scripts/install.sh` checks these), a storage for VM disks, a storage for ISOs and a network bridge.

## Install on Proxmox (`install.sh`)

Run as root in the Proxmox host shell. `sudo` is not needed.

```sh
curl -fsSLo install.sh https://releases.youeye.me/install.sh && sh install.sh                    # stable
curl -fsSLo install.sh https://releases.youeye.me/install.sh && sh install.sh --channel beta     # beta
```

Download first, then run: with `curl … | sh`, a `curl` that cannot reach the host (a typo, no DNS, offline) gives
`sh` an empty script, which ends with exit 0 and nothing done. `curl -fsSLo` fails with its own exit code (6 for a
host it cannot resolve, 22 for an HTTP error) and `&&` never runs `sh`.

`install.sh` options (everything else is passed to the installer):

| Option | Default | Meaning |
|---|---|---|
| `--channel dev\|alpha\|beta\|stable` | `stable` | the channel the box installs from and keeps following; the official repository publishes `stable` and `beta` only, so `dev` and `alpha` need `--repository` |
| `--repository <https URL>` | `https://github.com/YouEye-Platform/YouEye` | the release repository; it never changes after install |
| `--release-tag youeye-v<name>` with `--core-manifest-sha256 <sha>` | none | install one exact release instead of the channel's current one; the two go together |

What it does (after it checks the options: `--channel dev` or `alpha` without `--repository` stops before any
download, see [Channels per source](#channels-per-source)):

1. Reads the channel index. For the official repository's `beta` and `stable` it tries
   `https://releases.youeye.me/v1/channels/<channel>.json` first, then
   `<repository>/releases/download/channel-<channel>/index.json`. It never calls a release-listing API.
2. Downloads that release's `core-release.json` and checks its SHA-256 against the index entry.
3. Downloads the `installer` member (`youeye-installer-linux-amd64`), checks its SHA-256 and size, and runs
   `youeye-installer proxmox … --repository … --channel … --release-tag … --core-manifest-sha256 …`.

A release host that answers HTTP 403, 429 or 5xx, or a network failure, is retried with backoff (30, 60, 120 s); a
404 is not retried (`install.sh`).
Downloads from GitHub may redirect only to GitHub's asset hosts; other repositories may not redirect to another
host. Nothing is signed: integrity comes from HTTPS and SHA-256 ([releases.md](releases.md)).

A development build installs from its own release, for example:

```sh
curl -fsSLo install.sh <repository>/releases/download/<tag>/install.sh && sh install.sh --repository <repository> --channel dev
```

### Proxmox mode

Without `--silent` the installer opens a text interface with pages for the operation and VM, resources, storage,
network, software (channel), SSH keys and console access (an optional root password). **Quick** settings: 4 vCPU, 8 GiB RAM, a 128 GiB
drive, DHCP. Drives under 64 GiB get a capacity warning.

Installer flags for unattended runs (`installer/internal/installer/options.go`):

| Flag | Meaning |
|---|---|
| `--silent --yes` | no interface: starts the install unit and prints its progress; the install goes on if the command ends |
| `--operation create\|reinstall` | new VM (default; refused before anything is downloaded when a VM or container of the cluster already has that VM ID) or reinstall a stopped one-drive YouEye VM |
| `--erase-confirmed` | confirm erasing the drive; a `--silent` install needs it, for a new VM too |
| `--vmid <id>`, `--hostname <name>` | VM ID and name |
| `--cpu <n>`, `--memory <MiB>`, `--target-disk-gb <GiB>` | resources (minimums: 2, 4096, 32) |
| `--target-storage <id>`, `--iso-storage <id>`, `--bridge <name>` | Proxmox storages and bridge |
| `--network-mode dhcp\|static`, `--address <cidr>`, `--gateway <ip>`, `--dns <ip>` | guest IPv4 (changeable after the install, below) |
| `--import-host-ssh-keys` (default on), `--ssh-keys-file <file>` | root SSH public keys for the box |

Example unattended test install:

```sh
curl -fsSLo install.sh https://releases.youeye.me/install.sh && sh install.sh --channel beta --silent --yes --erase-confirmed \
  --vmid 360 --target-storage local-lvm --iso-storage local --cpu 4 --memory 8192 --target-disk-gb 64
```

The Proxmox host never writes the guest's partitions. It uploads the verified ISO and an answer medium, boots the
VM, and the ISO does every disk write. The installer waits up to 45 minutes for the install and 30 minutes for setup
to become reachable. It reports success only when the box has finished first deployment, passed its health checks,
and blessed the current boot (`proxmoxDurableReadinessScript` in `proxmox_appliance_host.go`).

The ISO is cached under `/var/cache/youeye-installer/` on the Proxmox host and uploaded to the ISO storage; neither
is removed afterwards.

#### The install runs on its own

From the erase confirmation on, the install runs in its own systemd unit, `youeye-install-<vmid>`, until the box is
ready (`proxmox_appliance_unit.go`): it goes on when the window it was started from closes (closing the Proxmox web
shell ends everything started in it) or when you press Ctrl+C. The installer's screen, or a `--silent` run's output,
only follows it; the progress page says so. Follow it anywhere with:

```sh
journalctl -fu youeye-install-<vmid>
```

The unit's request is `/run/youeye-installer/<vmid>/config-<run>.json` (0600, deleted as soon as the unit has read it) and
its progress `/run/youeye-installer/<vmid>/progress.ndjson` (`youeye.proxmox.progress.v1` lines, the same as a
`--silent` run prints; it points at the latest run's own `progress-<run>.ndjson`). The unit keeps the host's proxy and
CA settings (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `ALL_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) and
`YOUEYE_RELEASE_CACHE` from the shell that started it, and a relative `--ssh-keys-file` is made absolute first. A
second install into the same VM ID is refused while its unit runs. `systemctl stop youeye-install-<vmid>` stops the
install: the VM is stopped, its media removed, and it boots from its drive.

**The answer medium.** It holds the permission to erase that VM's drive (by its serial), the root password hash when
one was set, the network and release settings and the SSH public keys. The cache copy is deleted as soon as it is in
the ISO storage; the staged copy (`youeye-answer-<vmid>-<run>.iso`, a name no other run uses; mode 0600) is
detached and deleted however the install ends (success, failure, the 45-minute limit, a stopped unit), and the VM
then boots from its drive, never from the installer ISO again. Every start of the installer also deletes `youeye-answer-*` files in the ISO storages
and in the cache that no running install owns; it keeps the answer of a VM that is running (an install by an older
installer, or a failed one still showing its error), of a VM on another node of the cluster (shared ISO storage) and
files written in the last 10 minutes.

**A half-done install.** When the unit itself was killed or the host lost power, a VM can be left with its installer
media still attached. Don't start such a VM by hand: it would boot the installer again with its answer, which erases
the drive. Run the installer instead; it lists the VM first:

- **Follow the install into VM N:** its unit still runs.
- **Finish installation of VM N:** no unit, the VM is off. In a new unit, the installer detaches the installer ISO
  and the answer medium, deletes the answer, boots the drive and waits until the box is ready. Nothing is erased; a
  drive whose install did not finish never gets ready, and the message says to reinstall (Advanced, operation
  Reinstall). When the VM still runs the installer, it first waits (up to 45 minutes) for it to power off.
- **Stop VM N and remove its installer media:** no unit, the VM still runs (a failed install keeps the VM running
  to show its error). The VM is not started again; reinstall it. A VM that another run has finished meanwhile is
  left as it is.

## Install from the ISO

1. Download `core-release.json` and `youeye-appliance-amd64.iso` from one `youeye-v*` release.
2. Check the ISO against the `media` member:

   ```sh
   expected=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(next(m["artifact"]["sha256"] for m in d["members"] if m["role"] == "media"))' core-release.json)
   printf '%s  youeye-appliance-amd64.iso\n' "$expected" | sha256sum -c -
   ```

   There is no separate checksum file: `core-release.json` lists the SHA-256 and size of every file the installer and
   the box use.
3. Write the ISO to a USB drive, boot it in UEFI mode. The GRUB menu has **Install YouEye** (default) and
   **Install YouEye (text mode)**.
   - **Graphical installer** (default, when the machine has a working graphics driver): the launcher
     (`/usr/local/libexec/youeye-live-installer`, `appliance/live/`) starts `youeye-installer serve` on
     `127.0.0.1:8090` and the cog browser in the cage kiosk compositor on the machine's own screen (WPE WebKit, Mesa,
     and the Intel, AMD, misc and NVIDIA GPU firmware are on the installer ISO, while the installed system leaves out NVIDIA's; without a GPU render node wlroots renders in
     software). The page reports when it has painted (`/api/ui-ready`); if it doesn't within 45 s the text installer
     takes over. cog's own DRM platform (no compositor) segfaulted on a GPU-less VM, so cage is used. The page never leaves `127.0.0.1`. Keyboard first
     (Tab, arrows, Enter, Esc), mouse and touch also work. The serial console shows plain progress text.
   - **Text installer:** with the text-mode entry (`youeye.text=1`), when there is no DRM device (the trixie kernel
     has no simpledrm, so no GPU driver or `nomodeset` means no graphics), when the kiosk fails within 20 s, or when
     `serve` does not start, or when the page never paints. Both build the same answer (`answerFor` in `appliance_wizard.go`).
   - An answer disk (`YOUEYE_ANSWER`, Proxmox mode) still installs silently with NDJSON progress on the serial
     console.
4. In the installer: pick the installation drive, check the review and confirm erasure. Without a network cable it
   also asks for the Wi-Fi. Everything else has a default and waits under **Advanced options** on the review page (`A`
   in the text installer): software, SSH keys, root password and network. Each drive card shows the drive's model,
   path, size and serial, and what is on it in words: "Empty drive", or "On this drive:" followed by, for example, "a
   YouEye installation", "Windows (NTFS)", "a Linux file system (ext4)", a file system's label, and "3 partitions"
   (`describeDiskContents` in `appliance_discovery.go`; the blank-drive checks use the raw signatures).

   **Network.** The installer looks at the wired ports and keeps looking while it is open:

   | At the machine | What the installer asks |
   |---|---|
   | a cable is in | nothing: the box takes an address from the router on whichever wired port has the cable |
   | no cable, a Wi-Fi adapter | a **Wi-Fi** page after the drive: a network, or its hidden name, and the password; or **Continue without Wi-Fi**. Plugging a cable in makes it optional |
   | no cable, no Wi-Fi adapter | nothing: plug the cable in before or after the first start |

   The review names the choice: "Network cable", "Wi-Fi (name)", "Fixed address …" or "Set up later on the box's
   screen".

   **Advanced options.** A short list, each row with its present value and its own page. **Save** keeps the change and
   returns to the list, **Back** (Esc) drops it. The review shows SSH keys and a root password only when they are set.

   | Row | Default | What its page changes |
   |---|---|---|
   | Software | Stable, official releases | the channel, or another repository. The offline installer only names the release it carries |
   | SSH keys | none | one public key for root |
   | Root password | not set | a root password, and SSH with it from the local network |
   | Network | the cable, or the Wi-Fi joined before | one particular port, a fixed IPv4 address with its gateway and DNS server, or Wi-Fi although a cable is in |

   Wi-Fi: the networks show by themselves. Both installers look again 10 seconds after each scan (up to 15 seconds)
   and pause while a name or password is typed. A network keeps its place in the list and the chosen one stays chosen;
   new ones come below, and one that is out of range leaves after three scans without it (`appliance/ordering/wifi/list.go`,
   the same rule as in Settings). Joining the network and getting an address is enough, the internet is not checked.
   Joining takes up to 90 seconds. Both installers support WPA2 and WPA3 Personal with automatic IPv4 (DHCP). The image
   includes Debian's Wi-Fi and Bluetooth firmware for Intel, Realtek, MediaTek, Qualcomm Atheros (Killer included),
   Broadcom, Marvell and TI adapters that have a driver in the Linux kernel. Older Broadcom cards that need Broadcom's
   own driver (`wl`, or `b43` with downloaded firmware) are not supported. Enterprise, open networks, sign-in pages and
   fixed Wi-Fi addresses are unsupported. The box joins the same Wi-Fi at its first start and stays on it when a cable
   is plugged in later (**N** on its screen or Settings changes that). Open the address on its screen from another
   device on the same LAN. Avoid guest networks that prevent devices from reaching each other.

   Wired: without a chosen port the installer writes the marker `bootstrap/wired-any-port` on State, and the box
   follows the cable ([spine.md](spine.md#whichever-port-has-the-cable)). A chosen port is saved by its MAC address
   (`adapter_mac` in the network profile written by `appliance_commands.go`; the boot network script
   `spine/internal/boot/scripts/network.sh` writes the same `MACAddress=` match), so a renamed interface keeps its
   settings. A profile with neither (an answer file without a MAC) matches any wired interface (`en*`, `eth*`).

   **Release.** The installer saves the channel and leaves the release open; the first start chooses it. When the
   machine happens to be online, the installer looks the channel up in the background when the review opens, and again
   when another source or channel is saved, for at most 10 seconds and without holding anything up. The review then
   says when the first start will download a newer YouEye. It refuses an ISO that is newer than its channel or too old
   to read the channel's release ([Old ISOs](#old-isos)): Install is off, and when another channel of the same source
   takes this ISO, a button offers it, such as **Use Beta** (`U` in the text installer). A refusal that arrives on the
   erase page goes back to the review. No answer says nothing.
5. The installing screen names each step in words, with one line on what it does: "Checking the installation
   files", "Creating partitions", "Preparing the settings area", "Starting the installation record", "Preparing the
   data area", "Writing System A", "Writing System B", "Writing Recovery", "Saving this machine's settings",
   "Installing the boot loader", "Making YouEye start", "Checking the installation" (`applianceStageTexts` in
   `appliance_write_plan.go`). Commands never appear on the screen; the graphical installer writes them to the
   serial console (shell script arguments hidden, as they can hold keys).
6. The completion screen says: "Remove the USB stick or press Enter: the machine turns off." Either works, in either
   order. Then turn the machine on (without the stick). Leaving the installer any other way, such as Esc on the
   first page or Turn off after a failure, also turns the machine off.

   How (`installer/internal/installer/live_power.go`): the live launcher sets `YOUEYE_INSTALLER_LIVE_POWER_OFF=1`.
   The installer (graphical and text) then locks itself in memory (`mlockall`) at start, turns the machine off
   itself with `sync` and the power-off system call (no systemd, no file read, so a missing stick cannot hang it),
   and watches the block device mounted at `/run/live/medium` (`/sys/dev/block/<major:minor>`, every 0.5 s): when
   it disappears, or its size drops to 0, while no installation is writing, the machine turns off. A stick pulled
   during the installation fails the installation; its error stays on the screen and Enter turns the machine off.
   If the installer cannot turn the machine off, the launcher runs `systemctl poweroff` and then the kernel's SysRq
   power-off.

### Old ISOs

An ISO installs any later release of its channel. The first start compares the ISO's image with the image of the
release it chose:

- **the same:** nothing to do;
- **the release's is newer:** the first start downloads it (about 1.3 GB) and restarts once. Both System slots,
  Recovery and the boot files then hold the release's image, as if its own ISO had been used
  ([First boot](#first-boot-and-first-deployment), step 3);
- **the release's is older, or another build of the same version** (most often a Dev ISO on the Stable channel):
  never written over the newer one. The box waits and says "This installer holds YouEye …, but the Stable channel
  offers …"; it goes on when the channel has caught up, or install again and choose the channel the ISO came from;
- **the release needs a newer reader** than the ISO has: the box says "Download the current installer".

The installer says the last two on its review page, before it erases anything, when the machine is online. ISOs from
before this (0.11 and older) still install only the exact release they hold and need internet for it
([troubleshooting.md](troubleshooting.md#an-older-installer-iso-stops)). On Proxmox, `install.sh` runs the installer
of the release it installs and so is never too old.

## The offline installer

A Beta or Stable release can also have an **offline installer**, `youeye-appliance-offline-amd64.iso` (about 4.4 GB:
an 8 GB stick). It installs YouEye on a machine with no internet, and the box sets itself up on the home network
without it. When a release has one, the release's text links it with its `.sha256` file; its download host is not on
yet, so no release has one so far ([releases.md](releases.md#the-offline-installer) says where it goes).

It is the release's own ISO with one folder added at `/offline` (nothing else differs; it boots the same way):

- `bundle.json` (`youeye.offline-bundle.v1`): the release's repository, channel and channel entry, YouEye AI's
  channel entry, the system images it carries, the Market's address, the SHA-256 of the file list and the total size;
- `core-release.json`: the release document's exact bytes;
- `release-cache/`: a release cache (`youeye.release-cache.v1`, objects split by digest) holding everything a fresh
  box downloads, each file under the exact address its reader asks for: Spine, the Control Panel and dashboard files,
  YouEye AI (`image.json`, `image.tar`), PostgreSQL (the newest major only), Caddy and Pi-hole as OCI archives of the
  images the release pins, and the official Market as it was when the installer was made (`market.json`, its index,
  every app's description and pictures, and the six native apps' image files).

Every reader still checks each file against the size and SHA-256 it already pins, so the folder adds files but no
trust; a file it lacks comes from the internet as before.

**Installing.** The launcher links `/run/live/medium/offline` for the installer, which:

- checks `bundle.json`, binds its `core-release.json` to the ISO's own image manifest, and checks every file by size
  and SHA-256 before it changes any disk (a damaged stick stops here: "The offline files on this installer are damaged … Nothing
  on any drive was changed.");
- installs **its own release** and channel, with or without a network: the Software row under Advanced options offers
  no choice ("This installer holds YouEye 0.12 (Stable). It installs without the internet; once online, the box
  updates itself like any other."). It never reads a channel index, so an older offline installer never stops working;
- accepts Ethernet with no internet, and Wi-Fi once joined with an address (the release host is not checked);
- copies the folder to State (`/var/lib/youeye-state/offline/`, "Copying the offline files"), each file checked again,
  refusing when State would keep less than 512 MiB free once the boot files are there too
  (`releasecache.OfflineStateReserve`; packing refuses more than 3 GiB of offline files, `MaxOfflineBundleBytes`). A
  reinstall that keeps the box's data (answer media) copies them too, and checks that they fit before it changes
  anything.

**First boot.** In first deployment (and at boot) the network check passes with a link and an address when the box has
the offline files, also when an earlier attempt reached the internet (the Preparing page says "No internet: YouEye sets
itself up from the installer's files and updates once online"). The same check runs for a network change in Settings;
there the files excuse no internet only when the box does not reach the release source on the setting in use just
before the change (one fetch of the channel index): an offline box can still change its address, and a box with
internet must reach the release source on the new setting too, or the change is undone. Spine takes its own release from the files, `youeye deploy` moves the folder to the data disk (`/var/lib/youeye/offline/`; a copy on
State that fails its checks is dropped with a warning, and the box downloads instead), and the Control Panel loads PostgreSQL, Caddy and Pi-hole from it into Incus (Spine's `youeye image load` checks each against
its pin) instead of pulling them. Pi-hole builds its blocklist database at once with no lists yet when ten lookups
three seconds apart get no answer (its first download would otherwise wait for the internet and stop it), and leaves
a marker on its data disk; an hourly line in its crontab downloads the lists once the internet answers and removes the
marker. Every new Pi-hole container (a repair, a System update) gets that line before its first start, so the lists
still come within the hour; with no marker it does nothing. A first start cut short (a power cut) is made again at the next one
(`pihole-first-gravity.ts`). YouEye AI's release comes
from the files when the channel index can't be read (Spine gives up on the release hosts after 40 seconds) and only
while the box follows the channel and repository the installer was packed for, and
the Market shows the copy it carries until the box first reaches market.youeye.me.

**Setup with no internet.** Claiming and the wizard work on the LAN as usual. YouEye Names needs the internet, so the
address step says so and offers **Use a home address** (an address you choose, such as `youeye.home`, with the box's own certificate). The dashboard,
sign-in and apps are then at that address, which devices reach when they use the box for DNS (the router or the
device's own setting), as for any home address. Later, with internet, **Settings → Network → Get a YouEye Name** gets
a Name with the usual human check and moves the box to it ([youeye-names.md](youeye-names.md#a-name-after-setup)).
The native apps install from the carried files; Market apps whose images live in a registry need the internet.

**Once online.** The box checks for updates as any box does and takes the channel's newest release through the
normal System update (never older than its own). The offline files are removed by the cleanup after the first update
to another release (and any copy that can no longer be read).

**Writing and checking it.** As for the online ISO, but its checksum is the `.sha256` file beside it:

```sh
sha256sum -c youeye-appliance-offline-amd64.iso.sha256
```

## Channels per source

The official repository publishes **Stable** and **Beta** only (`releasecache.OfficialChannels`); Alpha and Dev
builds never reach it. **Alpha** and **Dev** come only from a repository given by URL. Every place a channel is
chosen follows that one list:

- the ISO's text wizard and graphical installer, and the Proxmox text interface, list Stable and Beta for
  **Official releases** and every channel for **Repository URL**; choosing the official source again moves Alpha
  or Dev to Stable;
- `install.sh --channel`, the installer's `--channel`, its answer file and its release lookup refuse the official
  repository with `alpha` or `dev`, before anything is downloaded: "The official source publishes Stable and Beta
  only. Choose one, or enter a repository URL.";
- on an installed box, Settings → Updates and `youeye channel set` do the same
  ([releases.md](releases.md#the-boxs-channel)).

## What the installer writes

- The disk: ESP 1 GiB, Recovery 4 GiB, System A and B 6 GiB each, State 4 GiB, Data the rest
  ([architecture.md](architecture.md)).
- On State: `bootstrap/release-policy.json` (`repository`, `channel`, `core_manifest_sha256`),
  `bootstrap/core-release.json` (the exact bytes it installed from), the network profile, SSH keys and
  `bootstrap/console-access.json` (`youeye.console-access.v1`, mode 0600: the optional root password's yescrypt
  hash, `password_ssh` and an empty account list; Spine adds the admins' accounts later).

## Console and root access

- **Owner and admins:** they sign in on the console (Ctrl+Alt+F2, a normal login on TTY2) with their YouEye ID
  username and password, and get `sudo`. The Control Panel gives each admin a console account; nothing needs to be
  set up in the installer. TTY1 is the box's screen, [below](#the-boxs-screen-tty1).
- **Root password** (**Advanced options** on the installer's review page): off by default, so root is locked. Set one
  only for emergencies (for example when no admin can sign in). Only its yescrypt hash is stored.
- **Password SSH:** offered only with a root password, off by default. When on, passwords work for SSH only from the
  directly connected IPv4 subnet. It does not choose the release channel.
- **SSH keys:** public keys from the installer (and, in Proxmox mode, the Proxmox root keys unless turned off).
  Add more later on the console with `youeye appliance ssh-key add --key-file <file.pub>` (or `-` for standard
  input); list them with `youeye appliance ssh-key list`.
- **Network setting after the install:** Settings → System → This machine → Host network → **Change**, or on the box
  `youeye network set dhcp` / `youeye network set static --address 192.168.1.50/24 --gateway 192.168.1.1 --dns
  192.168.1.1` (`youeye network show` shows the setting in use). The box checks the new setting (its gateway, DNS
  and the internet), moves its services to the new address, and keeps it only when you press **Keep** (or run
  `youeye network keep`) within 5 minutes; otherwise, when a check fails, or when the box restarts before Keep, the
  previous setting comes back by itself. A fixed address another device already uses is refused (address conflict
  detection). While a change waits for Keep no System update starts, and no change starts while an update is
  staged or running. See [troubleshooting.md](troubleshooting.md#the-box-went-back-to-its-old-network-setting).
- **Network repair** on the box: **N** on the box's screen opens its [network page](#the-network-page-n) when a root
  password is set; an administrator can always run `sudo youeye-installer network` on Ctrl+Alt+F2.
- **Forgotten owner password:** hold Space while the box starts, choose YouEye Recovery, then **Reset owner
  password**. At the next start the box's screen shows a one-time code; open `https://<box IP address>/settings/reset-owner` (the page answers only on the address, not the name) and enter it (valid 24 hours, once).

SSH problems: [troubleshooting.md](troubleshooting.md#ssh-permission-denied-publickey).

## First boot and first deployment

`youeye-first-deploy.service` runs `youeye boot first-deploy` (`spine/internal/boot/scripts/first-deploy.sh`). It
writes its progress to `/var/lib/youeye-state/first-deploy/progress.json`, which the console and the Preparing page
show. In order:

1. **Network.** `youeye boot network` applies the saved Wi-Fi or Ethernet profile and checks the network by fetching the
   channel index once (a 403 or 429 answer still proves the network works).
   A box installed from the offline installer only needs a link and an address
   ([The offline installer](#the-offline-installer)). **The box waits here as long as it takes** and says what is
   missing; waiting uses up no attempt ([Waiting](#waiting) below).
2. **Choose the release.** Installed from the ISO's own screens, the box has only a repository and a channel. It now
   takes the channel's current release and writes its `core-release.json` and digest (`youeye update core select`);
   after that the choice stands, whatever the channel does. Installs from an answer file, on Proxmox and from the
   offline installer made this choice in the installer.
3. **The release's image, then its Spine.** When the release's System image is newer than the ISO's, the box writes it
   to the other slot and Recovery, restarts into it as a trial, keeps it once it runs, and writes the first slot and
   the boot files from there ([spine.md](spine.md#the-first-start)). `youeye spine adopt` then runs the installed
   release's Spine on this slot as a trial; first deployment continues in that Spine.
4. **Deploy.** `youeye deploy` creates the ZFS-backed Incus storage and the `youeye-control` container and installs
   the Control Panel. The Control Panel then deploys PostgreSQL, Caddy, Pi-hole and the UI.
5. **Check health.** `youeye appliance health --profile=operational --json` must pass (saved as `health.json`), and
   the release is recorded as installed (`youeye update core initialize` and `first-boot`).
6. **Open setup.** The script stops the Preparing page (below), `youeye boot setup-gate open` removes the nftables
   redirect, and the script checks that `https://127.0.0.1/` answers. It then writes `first-deploy/complete`. If the
   check fails, the gate closes again and the Preparing page comes back.

A failed attempt is retried by systemd every 30 s, up to 8 attempts; then the stage is `needs_attention`
([troubleshooting.md](troubleshooting.md#first-deployment-stopped)). An attempt has 4 hours, from the moment the network
is ready. A fresh install takes about 10–15 minutes.

### Waiting

Without a cable, an address, internet or the release server, the box waits: no failure, no attempt, no limit.
`progress.json` has `"state": "waiting"`, a `reason`, and the `title` and `detail` the screens show:

| `reason` | What the box says |
|---|---|
| `no_cable` | Waiting for the network. Plug in a network cable. (With a Wi-Fi adapter: or press N to choose a Wi-Fi. With a chosen port: plug it into that one.) |
| `no_address` | The cable is in, but the box gets no address. |
| `wifi` | The box can't join the Wi-Fi. |
| `no_internet` | The box is connected at its address but can't reach the internet. |
| `clock` | The clock is wrong: the date it shows. |
| `release_server` | The release server doesn't answer. |
| `newer_installer`, `old_installer` | The ISO doesn't fit the channel ([Old ISOs](#old-isos)). |

It looks again as soon as a port gets a link, else every 10 s, and asks the release server every 30 s (every 5 minutes
after a 403 or 429, or while only another release helps). **N** on the box's screen changes the network meanwhile, and
setup then goes on by itself. A network that goes away during the deployment is waited for too, and the attempt it cut
off does not count.

### The Preparing page

From the first seconds of the first boot, `http://<box IP>`, `https://<box IP>` and `http://youeye.local` show a
**Preparing YouEye** page instead of nothing:

- `youeye-setup-page.service` runs `youeye boot setup-page` (`spine/internal/setuppage`) on ports 47080 (HTTP) and
  47443 (HTTPS). Until first deployment completes, the setup gate redirects ports 80 and 443 to them.
- The page polls `GET /api/preparing` every 2 s: `state` (`running`, `waiting`, `retrying`, `restarting`,
  `needs_attention`, `complete`), stage, `title` (what it waits for, or why it stopped), detail, percent, attempt, network (`online`, `dns`, problem), the box's addresses, and the last
  30 lines of `journalctl -u youeye-first-deploy` with anything secret-looking hidden. Its log panel opens by itself
  on errors. After `needs_attention` it offers **Try again** (`POST /api/preparing/retry`, at most once a minute),
  which resets the attempt counter and restarts first deployment.
- When first deployment opens setup it stops the page server, which closes every connection. The page then probes
  `/api/ping` (only the Control Panel answers it) and reloads; the same address now shows the claim page. Over
  HTTPS the Control Panel has a different certificate, so after 20 s the page reloads anyway and the browser asks
  again (unless the box CA is trusted, below).
- After a reboot during first deployment the page server starts again with the gate.

### The box's screen (tty1)

A monitor on the box shows, in this order (`youeye-installer screen`, `youeye-screen.service`):

- **While it starts: only the eye**, moving, on black. It stays until the dashboard answers on the box itself, however
  long that takes; any key ends it. Without a network address it gives way after a minute.
- **Running: the server's own logo** as designed in Title Studio (or the server's name when there is no design, see
  [title-studio.md](title-studio.md#the-boxs-screen)) and `https://<domain>` under it. Below that at most one line: no
  network, or a network change waiting for Keep with the time left.
- **While installing:** the current step, or what the box waits for in one sentence ([Waiting](#waiting)),
  `http://youeye.local`, "or `http://<box IP>`" and a QR code of
  `http://<box IP>` (the IP always works on phones). **Ready to set up:** the same addresses. The `.local` name is the
  one the box actually publishes (`youeye mdns name`): a second unclaimed box on the same LAN becomes `youeye-2.local`.
- **Setup is not finished:** the first account exists, the wizard has not reached its end. The same addresses, code and
  fingerprint, with "Scan the code, or open the address, and sign in to go on." The page shows while
  `youeye.yaml` says `setup_completed: false`, which the claim and every later step save; any other value, or a file
  that is missing or can't be read, counts as set up.
- **Needs attention:** what is wrong and what to do. Also when the dashboard has not answered for 10 minutes (not
  counted until setup is finished), or the system gave up starting. An **owner reset code** has
  its own page with the address to enter it on.

The bottom line has the keys, how to reach Recovery and the installed release's version (`0.11` for
0.11.0). **Ctrl+Alt+F2** is the login prompt, **Ctrl+Alt+F1** comes back. **N** opens the network page (free while the
box is not claimed, with the root password after that; without one the key is not offered).

#### The network page (N)

After the claim it asks for the root password first. Then it lists the Wi-Fi networks around the box, looks again
every 10 seconds, and offers **Hidden network…**, **Network cable, automatic** and **More in the terminal**: the text
prompts of `youeye-installer network`, for a fixed address or one particular port (after the claim they ask for the
root password again). A box without a Wi-Fi adapter has the last two only. The arrows move, **Enter** chooses, **Esc**
goes back; **Tab** jumps between the networks and the choices under them, and shows a hidden password. What is typed
counts as on an English (US) keyboard.

The box then checks the new network as for a change in Settings ([spine.md](spine.md#network-changes)) and shows its
new address with **Keep** and **Undo**: Undo is marked first, and without an answer the previous network comes back
after 5 minutes. **Esc** there only closes the page; **N** opens it again, also after a restart of the screen's program.
A check that failed says why and keeps the name and password for another try. During a first start that waits for a
network, the setup goes on by itself after Keep.

The page closes after 5 minutes without a key, but not while a change runs or waits for Keep, and the screen stays on
while it is open. It talks to `youeye network screen` ([spine.md](spine.md#the-network-page-of-the-boxs-screen)); an
installed YouEye that doesn't have it yet makes N open the text prompts.

There is no start menu: once the box has started well for the first time it is hidden (`LoaderConfigTimeout`, set by
`youeye-appliance-bless.service` unless it is set already). The computer's firmware keeps that, also through a new
installation. **Hold Space while the box starts** to open it, for example
for YouEye Recovery. `sudo bootctl set-timeout 3` shows it for 3 seconds at every start again.

**Before the program runs** the same eye stands still: as the boot images' splash, then drawn by `youeye-splash` in the
initramfs, because the kernel's text console clears the first one. When a start stops there, the screen says why and
how to reach Recovery. Everything is painted on the kernel's framebuffer over a console in text mode, so
Ctrl+Alt+F2 works whatever the program does. A box without a monitor may have no framebuffer; the picture
appears when one is plugged in.

**The text console** (`youeye-console-status.service`) is the fallback: it takes the screen when the framebuffer can't
be painted on or the program keeps failing, and when you choose it with `sudo youeye console screen --text on` (`off`
brings the logo back; both at once, without a restart). It shows the same states as text, with the YouEye logo from the
YouEye logo kit on top (`installer/internal/installer/youeye-wordmark.txt`, a copy of the kit's 48-column mono text
wordmark; the layout drops it, then spacing, on a screen too small for everything) and a System line with the installed
release's version and the booted slot, `YouEye 0.6.13 · slot A`: the committed receipt's version, or before first
deployment records one the version being installed, `YouEye 0.6.13 (installing)`. Neither screen shows the image's
build name. A serial console always has the text one.

**The screen turns off when nobody looks.** Once setup is finished, the screen of a box with a monitor turns off after
10 minutes without a key (a VESA power-down, so a monitor sleeps), and at once on **S**. Any key turns it back on;
that key does nothing else. The screen stays on while the box installs or waits for its setup to be finished, needs
attention, shows an owner reset code or waits for a network change to be kept, while the network page is open or a
network repair runs from the console, and while another console (Ctrl+Alt+F2) is shown; a switch to another console, a
new reset code, a setup that begins again or something needing attention turns it back on. The minutes are a setting:
Settings → System → Machine → **Screen** (never, 1, 5, 10, 30 or 60 minutes), or `youeye console screen --off-after
never|1|5|10|30|60` (`youeye console screen` shows it). `sudo youeye-installer console --screen-state` prints `on` or
`off`. A serial console never turns anything off.

**A laptop as the box.** It keeps running with its lid shut: the box never sleeps, neither from the lid nor from a sleep
key or `systemctl suspend` (`appliance/systemd/logind.conf.d` and `sleep.conf.d`; the power button still turns it off),
and an install from the YouEye ISO goes on with the lid shut (the installer's screen stays on). While the lid of an
installed box is shut its screen is off, whatever it would show and whatever its setting says, and keys do nothing;
opening the lid turns it on. (The network prompts of the text console are the exception.) With an outside monitor plugged
in, or graphics YouEye has no driver for, the lid counts for nothing. Leave room for air: a shut laptop gets warmer.

"The network needs attention" stays only while the box has no address: once it is set up and has one again, the everyday
page is back, whatever the last network check said. Once setup is finished, a check that failed earlier counts at a
start only after a minute without an address: until then the eye goes on, because the router may still be answering.

A network change waiting for Keep adds a line with the time left (on the text console `Network change: keep it in
Settings or with youeye network keep within 4:12`).

`sudo youeye-installer screen --save picture.png` saves what is on the screen as a picture.

The installers do not show the image's build name either (since 0.6.13). Installing always erases the drive (since
0.6.23): neither the graphical nor the text installer offers to keep an existing YouEye. Both list a drive that holds
YouEye as `Installed YouEye: <release version>`, and the review says `Existing: YouEye <release version>, erased`
(`Existing: YouEye (unreadable), erased` when its State cannot be read): the version recorded on that drive's State
(the committed receipt's, else the release selected when it was installed). The review has no line for the media's
image: the release is chosen from the channel when the installation starts, and the progress then names it (`Select
System release: YouEye 0.6.13`). Proxmox mode prints `Manifest and ISO verified by SHA-256 for YouEye <release
version>`, and its confirmation says the installation drive will be completely erased. The engine still reads a
preserve-reinstall answer written some other way and resumes such an installation after a reboot (the
`preserve-reinstall` operation in `installer/internal/installer/appliance_answer.go`); nothing in the installers
writes one.

### youeye.local and HTTP

- `youeye-mdns.service` runs `youeye mdns run`: Spine writes `/run/youeye/avahi-daemon.conf` for the adapter that
  holds the default route (never `incusbr0`, app bridges or veths; IPv4 only; no HINFO or workstation records) and
  runs Avahi with it. systemd-resolved does no mDNS or LLMNR. On a name conflict Avahi publishes `youeye-2.local`,
  `youeye-3.local` …
- `youeye.local` mirrors `https://<box IP>` and nothing more: claim, setup, setup-complete and reset-owner. YouEye ID
  sign-in, the dashboard and apps stay on the box's public HTTPS name.
- Both the IP and `youeye.local` work over **HTTP** (Caddy's `:80` setup server proxies them to the Control Panel
  without a redirect; every other host is redirected to HTTPS) and over **HTTPS**. HTTPS is the owner's choice:
  the setup pages offer "Use a secure connection (HTTPS)" with the CA download.
- **Box CA.** At first boot Spine makes one ECDSA P-256 root (10 years) on State,
  `/var/lib/youeye-state/tls/root.{crt,key}` (0600). It signs the Preparing page's certificate, and Spine copies it
  into Caddy's local CA before Caddy first starts, so Caddy's intermediate (30 days) and leaves (7 days) chain to the
  same root. `GET /api/setup/ca-cert` serves it; an owner who trusts it sees no warning on the IP or `youeye.local`.

## Claiming the box

Open `https://<box IP>` (the certificate is self-signed at this point). On an IP address the sign-in page is the
**claim** page (`control-panel/src/app/login/page.tsx`, `components/auth/appliance-claim.tsx`):

- The owner enters a username, password (twice), first name, optional last name and email. The Control Panel
  creates that account in YouEye ID as the box owner (`POST /api/appliance/claim`).
- Only one claim succeeds. Afterwards the page offers **resume**: the owner signs in again with that account to
  continue setup. The user name field is empty there: nobody on the network is told the admin's user name.
- Claiming works only from an IP-address host, with a same-origin request and a CSRF cookie, and is limited like a
  sign-in: 10 failures per username and client address and 30 per client address in 15 minutes lock, and a
  username's failures from anywhere only slow it down; a form error, a 409 (already claimed, not yet claimed) or a
  server error counts against nothing ([youeye-id.md](youeye-id.md)).

## Setup wizard

After the claim the browser goes to the Control Panel's `/setup` page (`control-panel/src/app/setup/page.tsx`):

1. **Readiness.** Waits until the platform reports it is ready.
2. **Language.**
3. **New or restore.** Restore reads a backup and returns to sign-in when done.
4. **Address and certificate.** One page with one question: it shows a free YouEye Name and takes it with **Get this
   address**. Behind **Use my own domain or a home address** are the others: your own domain through a DNS provider
   token, Let's Encrypt, a self-signed certificate, or an uploaded certificate (`TlsChoice` in
   `components/setup/SetupServerName.tsx`). A box that already holds a name says so: **Continue**
   keeps it, **Choose a different name** gives it back.
5. **Human check** (YouEye Name), in the address page's own box. Right after it the page shows only that the address is being claimed, and the
   certificate job starts in the background ([youeye-names.md](youeye-names.md#setup-flow)). A refresh, or another
   browser, comes back to this screen while the claim is under way, and opens the title once the name is held.
6. **Title.** The box's name and its title design, then its icon, picked from eight side by side (the certificate is
   issued meanwhile). A fresh box opens on a name made from the owner's last name ("The Riveras", in the setup's
   language; `lib/setup/household-name.ts`), or without one on a random name from a curated list, with a look made for
   it; a name typed before a retry, a design saved earlier or one restored from a backup is kept
   ([title-studio.md](title-studio.md#the-package)). `GET /api/setup/owner-name` gives the last name to the owner's
   setup session only.
7. **Confirm.**
8. **Provisioning.** Save config and Caddy, then YouEye Names, DNS, AI (configures the Pointer built at first boot),
   sign-in for the Control Panel and for the dashboard at the same time, then finalize. Meanwhile the owner can pick
   apps to install once the server is ready ([control-panel.md](control-panel.md#apps-picked-during-setup)).
9. **Done.** The bar says the server is ready (every choice but an uploaded certificate first waits for the Control
   Panel to restart with sign-in) and **Continue** passes the picks on. Uploaded certificates then get their upload
   step; every other choice opens `/setup-complete`, which explains DNS for the new address and says what installs
   next. Its button goes to the box:
   with the setup session from the claim it signs the owner straight in (a one-time code posted to YouEye ID's
   `/identity/handoff`); without one (another browser, an expired session, the setup address opened again later) it
   opens the dashboard address, where YouEye ID's sign-in page asks (`POST /api/appliance/handoff`,
   `lib/identity/setup-handoff.ts`). The owner's first visit to the
   dashboard then opens `/onboarding`, which greets them by first name (their full name, then their username, when
   YouEye ID has none) and lets them pick a picture ([control-panel.md](control-panel.md#a-persons-picture)).

The platform config is `/var/lib/youeye/config/youeye.yaml`; `setup_completed: true` marks the end of setup.

## Checking a box

On the console or over SSH:

```sh
youeye status                                          # versions and update state
youeye appliance health --profile=operational --json   # the health gate first deployment uses
youeye doctor                                          # read-only diagnostics
youeye update core status                              # installed System release and any update in progress
```

More in [troubleshooting.md](troubleshooting.md).
