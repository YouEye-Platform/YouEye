#!/bin/bash
set -euo pipefail

umask 022

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source_dir="${SOURCE_DIR:-$(cd -- "$script_dir/../.." && pwd)}"
output_dir="${OUTPUT_DIR:-$source_dir/dist/appliance}"
work_dir="${WORK_DIR:-$source_dir/.build/appliance}"
# The image's Debian package list goes beside the outputs, not among them.
package_list="${PACKAGE_LIST_PATH:-$(realpath -m -- "$output_dir/..")/debian-packages.tsv}"
build_inputs="${BUILD_INPUTS_PATH:-$source_dir/appliance/build-inputs.json}"
# shellcheck source=build-inputs.sh
. "$script_dir/build-inputs.sh"
# shellcheck source=image-fill.sh
. "$script_dir/image-fill.sh"
if ! build_inputs_validate "$build_inputs"; then
    printf 'BUILD_INPUTS_PATH must name valid youeye.build-inputs.v1 appliance build inputs: %s\n' "$build_inputs_error" >&2
    exit 1
fi
# The image's internal identity is its build name (YOUEYE_VERSION, X.Y.Z-dev.N):
# the A/B engine orders and keys images by it. It is
# written only as image_version / target_image_version in the two manifests.
# Everything else names the line (YOUEYE_LINE) and git trees.
image_version="${YOUEYE_VERSION:-}"
line="${YOUEYE_LINE:-}"
if ! build_inputs_identity "$image_version" "$line" "$source_dir"; then
    printf '%s\n' "$build_inputs_error" >&2
    exit 1
fi
# The image floor is an image identity (an image build name), compared with
# image identities by the A/B engine; it comes from the recipe at the commit.
minimum_current_image_version="$(jq -er '.minimum_current_version' "$source_dir/appliance/recipe.json" 2>/dev/null || true)"
if ! build_inputs_valid_version "$minimum_current_image_version"; then
    printf 'appliance/recipe.json minimum_current_version must be an exact image version.\n' >&2
    exit 1
fi
input_value() { jq -er "$1" "$build_inputs"; }
snapshot="$(input_value '.debian_snapshot')"
# The image's release_set names each part by the line, its tree and sha256.
spine_version="$line"
spine_tree="$(input_value '.components.spine.source_tree')"
spine_source_date_epoch="$(input_value '.components.spine.source_date_epoch')"
spine_expected_sha256="$(input_value '.components.spine.artifact_sha256')"
cp_version="$line"
cp_tree="$(input_value '.components.control_panel.source_tree')"
cp_sha256="$(input_value '.components.control_panel.artifact_sha256')"
ui_version="$line"
ui_tree="$(input_value '.components.ui.source_tree')"
ui_sha256="$(input_value '.components.ui.artifact_sha256')"
live_build_attempts="${LIVE_BUILD_ATTEMPTS:-3}"
live_build_apt_proxy="${LIVE_BUILD_APT_PROXY:-}"
# A build is promoted unchanged through every channel, so the image names no
# channel. ARTIFACT_KIND=test marks a test-only build.
artifact_kind="${ARTIFACT_KIND:-stable}"
test_fault="${APPLIANCE_TEST_FAULT:-none}"



for path in "$output_dir" "$work_dir"; do
    if [[ -z $path || $path == / || $path == "$source_dir" ]]; then
        printf 'Build output and work directories must be dedicated paths, not the source root or filesystem root.\n' >&2
        exit 1
    fi
done
if [[ $package_list != /* || $package_list == "$output_dir"/* || $package_list == "$work_dir"/* ]]; then
    printf 'PACKAGE_LIST_PATH must be an absolute path outside the output and work directories.\n' >&2
    exit 1
fi
if [[ $EUID -ne 0 ]]; then
    printf 'build-appliance.sh must run as root (use sudo with the required environment).\n' >&2
    exit 1
fi
if [[ ! $live_build_attempts =~ ^[1-9][0-9]*$ ]]; then
    printf 'LIVE_BUILD_ATTEMPTS must be a positive integer.\n' >&2
    exit 1
fi
if [[ -n $live_build_apt_proxy && ! $live_build_apt_proxy =~ ^http://(127\.0\.0\.1|localhost):[1-9][0-9]{0,4}$ ]]; then
    printf 'LIVE_BUILD_APT_PROXY must be an uncredentialed builder-local HTTP endpoint.\n' >&2
    exit 1
fi
if [[ $artifact_kind != stable && $artifact_kind != test ]]; then
	printf 'ARTIFACT_KIND may only be stable (default) or test.\n' >&2
	exit 1
fi
if [[ $test_fault != none && $test_fault != system-health ]]; then
	printf 'APPLIANCE_TEST_FAULT must be none or system-health.\n' >&2
	exit 1
fi
if [[ $test_fault != none && $artifact_kind != test ]]; then
	printf 'APPLIANCE_TEST_FAULT requires ARTIFACT_KIND=test.\n' >&2
	exit 1
fi
if [[ ! $spine_tree =~ ^[0-9a-f]{40}$ ]]; then
    printf 'components.spine.source_tree must be the exact Spine source tree.\n' >&2
    exit 1
fi
if [[ ! $spine_source_date_epoch =~ ^[1-9][0-9]*$ ]]; then
    printf 'components.spine.source_date_epoch must be the exact Spine source epoch.\n' >&2
    exit 1
fi
if [[ ! $spine_expected_sha256 =~ ^[0-9a-f]{64}$ ]]; then
	printf 'components.spine.artifact_sha256 must be the exact Spine binary SHA-256.\n' >&2
	exit 1
fi
if [[ ! $cp_tree =~ ^[0-9a-f]{40}$ ]]; then
	printf 'components.control_panel.source_tree must be the exact Control Panel source tree.\n' >&2
	exit 1
fi
if [[ ! $cp_sha256 =~ ^[0-9a-f]{64}$ ]]; then
	printf 'components.control_panel.artifact_sha256 must be the exact Control Panel cp-standalone.tar SHA-256.\n' >&2
	exit 1
fi
if [[ ! $ui_tree =~ ^[0-9a-f]{40}$ ]]; then
	printf 'components.ui.source_tree must be the exact UI source tree.\n' >&2
	exit 1
fi
if [[ ! $ui_sha256 =~ ^[0-9a-f]{64}$ ]]; then
	printf 'components.ui.artifact_sha256 must be the exact UI ui-standalone.tar SHA-256.\n' >&2
	exit 1
fi
for command in git go mmdebstrap lb ukify jq tar mkfs.ext4 debugfs modinfo zstd sha256sum xorriso curl; do
    if ! command -v "$command" >/dev/null 2>&1; then
        printf 'Required build command is missing: %s\n' "$command" >&2
        exit 1
    fi
done

# The build is identified by its git tree, which is the same on every host a
# release is promoted to. build_id and filesystem UUIDs derive from it.
source_tree="${YOUEYE_SOURCE_TREE:-}"
if git_tree="$(git -C "$source_dir" rev-parse 'HEAD^{tree}' 2>/dev/null)"; then
    if [[ -n $source_tree && $source_tree != "$git_tree" ]]; then
        printf 'YOUEYE_SOURCE_TREE does not match the checked-out source tree.\n' >&2
        exit 1
    fi
    source_tree="$git_tree"
    if [[ -n $(git -C "$source_dir" status --porcelain --untracked-files=normal) ]]; then
        printf 'Refusing appliance build from a dirty source tree; commit the exact source first.\n' >&2
        exit 1
    fi
fi
if [[ ! $source_tree =~ ^[0-9a-f]{40}$ ]]; then
    printf 'YOUEYE_SOURCE_TREE must provide the exact source tree when Git metadata is absent.\n' >&2
    exit 1
fi
source_date_epoch="${SOURCE_DATE_EPOCH:-}"
if [[ -z $source_date_epoch ]] && git -C "$source_dir" rev-parse -q --verify HEAD >/dev/null 2>&1; then
    source_date_epoch="$(git -C "$source_dir" show -s --format=%ct HEAD)"
fi
if [[ ! $source_date_epoch =~ ^[1-9][0-9]*$ ]]; then
    printf 'SOURCE_DATE_EPOCH must be a positive integer when Git metadata is absent.\n' >&2
    exit 1
fi
export SOURCE_DATE_EPOCH="$source_date_epoch"
build_id="appliance-${source_tree:0:12}-${source_date_epoch}"

rootfs="$work_dir/rootfs"
artifacts="$work_dir/artifacts"
work_key="$(printf '%s' "$work_dir" | sha256sum | cut -c1-16)"
live_dir="/var/tmp/youeye-appliance-live-${source_tree:0:12}-${work_key}"
bin_dir="$work_dir/bin"
# One timestamp pins Debian's main archive (trixie, trixie-updates,
# trixie-backports) and its security archive (trixie-security): for a
# timestamp that is not one of its own, snapshot.debian.org serves each
# archive's newest snapshot taken before it. APT installs the highest version
# any of the suites offers, so security and point-release fixes win, the
# kernel included. appliance/build/bump-debian-snapshot moves the timestamp.
snapshot_url="https://snapshot.debian.org/archive/debian/$snapshot"
security_url="https://snapshot.debian.org/archive/debian-security/$snapshot"
mmdebstrap_proxy_options=()
if [[ -n $live_build_apt_proxy ]]; then
    # The permanent executor admits only its job-local, no-egress APT broker.
    # Debian Release signatures and their transitive hashes remain the package
    # trust boundary; HTTP lets apt-cacher-ng serve the pinned cached snapshot.
    snapshot_url="http://snapshot.debian.org/archive/debian/$snapshot"
    security_url="http://snapshot.debian.org/archive/debian-security/$snapshot"
    mmdebstrap_proxy_options+=(--aptopt="Acquire::http::Proxy \"$live_build_apt_proxy\"")
fi
debian_components='main contrib non-free-firmware'
# live-build's APT HTTPS helper can spin indefinitely after the snapshot CDN
# has delivered a response. The snapshot metadata and packages are still
# authenticated by Debian's signed Release file and its transitive hashes, so
# use plain HTTP only for live-build's immutable snapshot fetches. Keep the
# primary appliance root bootstrap on HTTPS.
live_snapshot_url="http://snapshot.debian.org/archive/debian/$snapshot"
live_security_url="http://snapshot.debian.org/archive/debian-security/$snapshot"

cleanup() {
    status=$?
    trap - EXIT INT TERM HUP
    for suffix in dev/pts dev/shm dev/mqueue dev/hugepages proc/sys/fs/binfmt_misc proc sys run dev; do
        target="$rootfs/$suffix"
        if mountpoint -q "$target"; then
            umount -- "$target" || true
        fi
    done
    rm -rf -- "$live_dir"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

rm -rf "$work_dir" "$live_dir"
install -d -m 0755 "$output_dir" "$rootfs" "$artifacts" "$live_dir" "$bin_dir"

printf '[1/7] Building exact source binaries\n'
export GOCACHE="$work_dir/go-cache"
if [[ -n ${YOUEYE_SPINE_FILE:-} ]]; then
    # A prebuilt Spine release binary may be reused. The sha256 check against the
    # build inputs below applies equally to reused and rebuilt binaries.
    spine_input="$YOUEYE_SPINE_FILE"
    [[ $spine_input == /* && -f $spine_input && ! -L $spine_input ]] || { echo "Invalid YOUEYE_SPINE_FILE input" >&2; exit 1; }
    install -m 0755 -- "$spine_input" "$bin_dir/youeye"
else
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go -C "$source_dir/spine" build \
    -trimpath -buildvcs=false \
    -ldflags="-s -w -buildid= -X github.com/youeye-platform/YouEye/spine/internal/cmd.Version=$spine_version -X github.com/youeye-platform/YouEye/spine/internal/cmd.BuildDate=$(date -u -d "@$spine_source_date_epoch" +%F) -X github.com/youeye-platform/YouEye/spine/internal/cmd.SourceTree=$spine_tree" \
    -o "$bin_dir/youeye" ./cmd/youeye
fi
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go -C "$source_dir/installer" build \
    -trimpath -buildvcs=false -ldflags='-buildid=' \
    -o "$bin_dir/youeye-installer" .
# The box's screen in the initramfs: in every boot image, so without symbols.
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go -C "$source_dir/installer" build \
    -trimpath -buildvcs=false -ldflags='-s -w -buildid=' \
    -o "$bin_dir/youeye-splash" ./cmd/youeye-splash
spine_sha256="$(sha256sum "$bin_dir/youeye" | awk '{print $1}')"
if [[ $spine_sha256 != "$spine_expected_sha256" ]]; then
    printf 'Embedded Spine binary does not match the exact released Spine asset.\n' >&2
    exit 1
fi

printf '[2/7] Bootstrapping Debian 13 root from snapshot %s\n' "$snapshot"
cat > "$work_dir/youeye-dkms.conf" <<'EOF'
# Secure Boot is deferred. Avoid per-build MOK generation and signatures so
# the development image is reproducible; production signing has its own trust design.
sign_file="/usr/lib/youeye/no-module-signing"
EOF
# CPU microcode and device firmware (trixie non-free-firmware): early microcode
# updates for AMD and Intel CPUs, and the blobs ordinary mini PCs and laptops
# need (AMD and Intel GPUs, Realtek network cards, Broadcom server NICs, the
# Wi-Fi regulatory database, and Wi-Fi and Bluetooth firmware for Intel,
# Realtek, Qualcomm Atheros and Killer, MediaTek, Broadcom, Marvell and TI
# radios; trixie keeps MediaTek out of firmware-misc-nonfree, and the open
# firmware of Atheros USB sticks comes from main). NVIDIA blobs are
# left out: large, and no box needs them to boot or reach its network.
# mmdebstrap does not install Recommends, so firmware-misc-nonfree does not
# pull them in. The ISO's live system carries the same Wi-Fi firmware.
# Firmware for chips that only come on routers and ARM boards (Qualcomm IPQ and
# Snapdragon Wi-Fi, MediaTek router and Chromebook SoCs) never meets an x86-64
# PC: dpkg leaves it out of the System and of the ISO's live system (each
# pattern names the folder itself, so no empty folder is left), which keeps
# the ISO under the 2 GiB a release file may have (checked at the end).
soc_firmware_excludes=(
    '/usr/lib/firmware/ath10k/QCA4019*' '/usr/lib/firmware/ath10k/WCN3990*'
    '/usr/lib/firmware/ath11k/IPQ*' '/usr/lib/firmware/ath11k/WCN6750*'
    '/usr/lib/firmware/mediatek/mt7622*' '/usr/lib/firmware/mediatek/mt798*'
    '/usr/lib/firmware/mediatek/mt81*' '/usr/lib/firmware/mediatek/sof*'
    # Links into mediatek/mt8173/, left out above: they would dangle.
    '/usr/lib/firmware/vpu_[dp].bin'
)
soc_firmware_dpkgopts=()
for exclude in "${soc_firmware_excludes[@]}"; do
    soc_firmware_dpkgopts+=("--dpkgopt=path-exclude=$exclude")
done
hardware_packages="amd64-microcode,intel-microcode,firmware-amd-graphics,firmware-intel-graphics,firmware-misc-nonfree,firmware-realtek,firmware-bnx2,firmware-bnx2x,wireless-regdb,firmware-iwlwifi,firmware-atheros,firmware-mediatek,firmware-brcm80211,firmware-libertas,firmware-ti-connectivity,firmware-ath9k-htc,firmware-carl9170,wpasupplicant,iw,rfkill"
# Every package must come in at the newest version the pinned suites offer
# (mmdebstrap removes the package lists afterwards, so it is checked here); an
# older one would mean a suite was not used.
root_upgrade_check='set -e; pending="$(chroot "$1" apt-get -s dist-upgrade)"; if printf "%s\n" "$pending" | grep "^Inst "; then echo "Refusing appliance root with packages older than its pinned suites offer." >&2; exit 1; fi'
base_packages="systemd-sysv,systemd-boot,systemd-resolved,systemd-timesyncd,systemd-zram-generator,dbus,linux-image-amd64,linux-headers-amd64,initramfs-tools,zfsutils-linux,zfs-initramfs,openssh-server,login,sudo,ca-certificates,curl,jq,openssl,pamtester,apparmor,apparmor-utils,uidmap,nftables,iptables,dnsmasq-base,bridge-utils,iproute2,iputils-ping,ethtool,util-linux,gdisk,dosfstools,e2fsprogs,restic,zstd,bash,coreutils,findutils,grep,sed,gawk,tar,xz-utils,rsync,squashfs-tools,qemu-guest-agent,avahi-daemon,avahi-utils"
mmdebstrap \
    --variant=apt \
    --architectures=amd64 \
    --components=main,contrib,non-free-firmware \
    --include="$base_packages,$hardware_packages" \
    "${soc_firmware_dpkgopts[@]}" \
    --aptopt='Acquire::Check-Valid-Until "false"' \
    --aptopt='Acquire::Retries "5"' \
    "${mmdebstrap_proxy_options[@]}" \
    --extract-hook="mkdir -p \"\$1/etc/dkms/framework.conf.d\"; cp \"$work_dir/youeye-dkms.conf\" \"\$1/etc/dkms/framework.conf.d/youeye-appliance.conf\"" \
    --customize-hook="mkdir -p \"\$1/etc/apt/sources.list.d\"; printf '%s\\n' 'deb [check-valid-until=no] $snapshot_url trixie-backports $debian_components' > \"\$1/etc/apt/sources.list.d/trixie-backports.list\"" \
    --customize-hook='chroot "$1" apt-get update' \
    --customize-hook='DEBIAN_FRONTEND=noninteractive chroot "$1" apt-get install -y -t trixie-backports incus-base' \
    --customize-hook="$root_upgrade_check" \
    --customize-hook='chroot "$1" apt-get clean' \
    trixie "$rootfs" \
    "deb [check-valid-until=no] $snapshot_url trixie $debian_components" \
    "deb [check-valid-until=no] $snapshot_url trixie-updates $debian_components" \
    "deb [check-valid-until=no] $security_url trixie-security $debian_components"

if [[ -e $rootfs/var/lib/dkms/mok.key || -e $rootfs/var/lib/dkms/mok.pub ]]; then
    printf 'Refusing nondeterministic DKMS MOK material in the appliance image.\n' >&2
    exit 1
fi
while IFS= read -r -d '' module; do
    if [[ -n $(modinfo -F signer "$module" 2>/dev/null) ]]; then
        printf 'Refusing signed DKMS module in development image: %s\n' "$module" >&2
        exit 1
    fi
done < <(find "$rootfs/usr/lib/modules" -path '*/updates/dkms/*.ko*' -type f -print0)
find "$rootfs/var/lib/dkms" -type f -name '*.log' -delete

# The image's Debian packages (binary and source, with versions) for the
# advisory check: printed into the build log between the two marker lines and
# kept beside the outputs (never one of them). The release document does not
# name it.
{
    printf '# Debian packages of the YouEye System image, snapshot %s: package, version, source, source version\n' "$snapshot"
    dpkg-query --admindir="$rootfs/var/lib/dpkg" -W \
        -f '${db:Status-Status}\t${Package}\t${Version}\t${source:Package}\t${source:Version}\n' |
        awk -F '\t' '$1 == "installed" { print $2 "\t" $3 "\t" $4 "\t" $5 }' | LC_ALL=C sort
} > "$work_dir/debian-packages.tsv"
if [[ $(grep -c -v '^#' "$work_dir/debian-packages.tsv") -lt 100 ]]; then
    printf 'The appliance root lists too few installed Debian packages.\n' >&2
    exit 1
fi
printf '== Debian packages in the System image (snapshot %s) ==\n' "$snapshot"
cat "$work_dir/debian-packages.tsv"
printf '== end of Debian packages ==\n'

printf '[3/7] Sealing appliance runtime and exact release channels\n'
install -D -m 0755 "$bin_dir/youeye" "$rootfs/usr/local/bin/youeye"
install -D -m 0755 "$bin_dir/youeye-installer" "$rootfs/usr/local/bin/youeye-installer"
install -D -m 0644 "$source_dir/LICENSE" "$rootfs/usr/share/doc/youeye/LICENSE"
install -D -m 0644 "$source_dir/TRADEMARK.md" "$rootfs/usr/share/doc/youeye/TRADEMARK.md"
install -D -m 0644 "$source_dir/THIRD_PARTY_NOTICES.txt" "$rootfs/usr/share/doc/youeye/THIRD_PARTY_NOTICES.txt"
install -D -m 0755 "$source_dir/appliance/scripts/youeye-recovery" "$rootfs/usr/local/libexec/youeye-recovery"
install -D -m 0755 "$source_dir/appliance/scripts/youeye-recovery-console" "$rootfs/usr/local/libexec/youeye-recovery-console"
install -D -m 0755 "$source_dir/appliance/scripts/youeye-recovery-apply" "$rootfs/usr/local/libexec/youeye-recovery-apply"
install -D -m 0755 "$source_dir/appliance/scripts/youeye-incus-wait" "$rootfs/usr/local/libexec/youeye-incus-wait"
install -D -m 0755 "$source_dir/appliance/scripts/youeye-incus-stop" "$rootfs/usr/local/libexec/youeye-incus-stop"
install -D -m 0755 "$source_dir/appliance/scripts/youeye-apply-development-overlay" "$rootfs/usr/local/libexec/youeye-apply-development-overlay"
install -D -m 0755 "$source_dir/appliance/initramfs/youeye-state-hook" "$rootfs/etc/initramfs-tools/hooks/youeye-state"
install -D -m 0755 "$source_dir/appliance/initramfs/youeye-state" "$rootfs/etc/initramfs-tools/scripts/local-bottom/youeye-state"
install -D -m 0755 "$bin_dir/youeye-splash" "$rootfs/usr/lib/youeye/youeye-splash"
install -D -m 0755 "$source_dir/appliance/initramfs/youeye-splash-hook" "$rootfs/etc/initramfs-tools/hooks/youeye-splash"
install -D -m 0755 "$source_dir/appliance/initramfs/youeye-splash" "$rootfs/etc/initramfs-tools/scripts/init-top/youeye-splash"
install -D -m 0755 "$source_dir/appliance/initramfs/youeye-splash-failed" "$rootfs/etc/initramfs-tools/scripts/panic/youeye-splash"

for unit in \
    youeye.service youeye-appliance-state.service youeye-appliance-storage.service \
    youeye-appliance-ssh-keys.service youeye-wifi.service youeye-wifi-prepare.service \
    youeye-appliance-incus-sockets.service youeye-incus-stop.service \
    youeye-setup-gate.service youeye-setup-page.service youeye-mdns.service youeye-first-deploy.service youeye-core-update.service youeye-appliance-bless.service \
    youeye-screen.service youeye-console-status.service youeye-console-serial.service youeye-console-access.service youeye-development-overlay.service youeye-recovery-apply.service youeye-recovery.service youeye-recovery.target; do
    install -D -m 0644 "$source_dir/appliance/systemd/$unit" "$rootfs/usr/lib/systemd/system/$unit"
done
install -D -m 0644 "$source_dir/appliance/systemd/incus-startup.service.d/youeye-dependency.conf" "$rootfs/usr/lib/systemd/system/incus-startup.service.d/youeye-dependency.conf"
install -D -m 0644 "$source_dir/appliance/systemd/incus.service.d/youeye-appliance.conf" "$rootfs/usr/lib/systemd/system/incus.service.d/youeye-appliance.conf"
install -D -m 0644 "$source_dir/appliance/systemd/resolved.conf.d/20-youeye-appliance.conf" "$rootfs/usr/lib/systemd/resolved.conf.d/20-youeye-appliance.conf"
install -D -m 0644 "$source_dir/appliance/systemd/journald.conf.d/20-youeye-appliance.conf" "$rootfs/usr/lib/systemd/journald.conf.d/20-youeye-appliance.conf"
install -D -m 0644 "$source_dir/appliance/systemd/logind.conf.d/20-youeye-appliance.conf" "$rootfs/usr/lib/systemd/logind.conf.d/20-youeye-appliance.conf"
install -D -m 0644 "$source_dir/appliance/systemd/sleep.conf.d/20-youeye-appliance.conf" "$rootfs/usr/lib/systemd/sleep.conf.d/20-youeye-appliance.conf"
install -D -m 0644 "$source_dir/appliance/zram-generator.conf" "$rootfs/usr/lib/systemd/zram-generator.conf"

install -d -m 0755 \
    "$rootfs/efi" "$rootfs/etc/youeye" "$rootfs/etc/systemd/network" "$rootfs/root/.ssh" \
    "$rootfs/usr/lib/youeye" "$rootfs/var/lib/youeye/config" \
    "$rootfs/var/lib/youeye-state" "$rootfs/var/lib/incus" "$rootfs/var/log/journal"
rm -f "$rootfs/etc/ssh/ssh_host_"*
: > "$rootfs/etc/machine-id"
: > "$rootfs/etc/hostid"
cat > "$rootfs/etc/hostname" <<'EOF'
youeye
EOF
# pam_env reads /etc/default/locale on every login; trixie ships it as a link
# to ../locale.conf with no locale.conf behind it. Write locale.conf and set
# the relative link ourselves: never write through a link into the build host.
# C.UTF-8 is built into glibc: no locales package.
cat > "$rootfs/etc/locale.conf" <<'EOF'
LANG=C.UTF-8
EOF
ln -sfn ../locale.conf "$rootfs/etc/default/locale"
# The microcode hooks' "auto" mode looks at the build host's CPU; a box runs
# on either vendor, so the initrd carries early microcode for every AMD and
# Intel CPU.
cat > "$rootfs/etc/default/amd64-microcode" <<'EOF'
AMD64UCODE_INITRAMFS=early
EOF
cat > "$rootfs/etc/default/intel-microcode" <<'EOF'
IUCODE_TOOL_INITRAMFS=early
IUCODE_TOOL_SCANCPUS=no
EOF
cat > "$rootfs/etc/systemd/network/20-youeye.network" <<'EOF'
[Match]
Name=en* eth*

[Network]
DHCP=ipv4
IPv6AcceptRA=no
LinkLocalAddressing=ipv4
EOF
cat > "$rootfs/etc/sysctl.d/60-youeye-appliance-ipv4-only.conf" <<'EOF'
net.ipv6.conf.all.disable_ipv6=1
net.ipv6.conf.default.disable_ipv6=1
EOF
# Incus listens on incusbr0's own address (core.https_address, the only way the Control Panel reaches it), but at
# boot it binds the listener before it has created incusbr0, fails, and tries again only 30 s later. With
# non-local binds the first bind succeeds and the socket answers as soon as the bridge has its address.
cat > "$rootfs/etc/sysctl.d/60-youeye-incus-listener.conf" <<'EOF'
net.ipv4.ip_nonlocal_bind=1
EOF
cat >> "$rootfs/etc/gai.conf" <<'EOF'

# The appliance product supports IPv4 networking in this release line.
precedence ::ffff:0:0/96  100
EOF
cat > "$rootfs/etc/ssh/sshd_config.d/20-youeye-appliance.conf" <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
PubkeyAcceptedAlgorithms -ssh-rsa
EOF
cat > "$rootfs/etc/fstab" <<'EOF'
tmpfs /tmp tmpfs nodev,nosuid,mode=1777 0 0
tmpfs /var/tmp tmpfs nodev,nosuid,mode=1777 0 0
tmpfs /var/cache tmpfs nodev,nosuid,mode=0755,size=512M 0 0
EOF

jq -S -n \
    --arg image_version "$image_version" \
    --arg build_id "$build_id" \
    --arg source_tree "$source_tree" \
    --arg spine_version "$spine_version" \
    --arg spine_tree "$spine_tree" \
    --arg spine_sha256 "$spine_sha256" \
    --arg cp_version "$cp_version" \
    --arg cp_tree "$cp_tree" \
    --arg cp_sha256 "$cp_sha256" \
    --arg ui_version "$ui_version" \
    --arg ui_tree "$ui_tree" \
	--arg ui_sha256 "$ui_sha256" \
	--arg artifact_kind "$artifact_kind" \
    '{
      schema_version:1,image_version:$image_version,build_id:$build_id,
      source_tree:$source_tree,architecture:"amd64",firmware_mode:"uefi",
      disk_layout_version:1,state_schema_min:1,state_schema_max:1,
      data_schema_min:1,data_schema_max:1,kernel_compatibility:">=6.12",
      zfs_compatibility:">=2.3",zfs_feature_profile:"openzfs-2.2",
      incus_compatibility:">=7.0",recovery_version:"1",
	  artifact_kind:$artifact_kind,supported_actions:["recovery","image-update"],
      release_set:{
        spine:{version:$spine_version,source_tree:$spine_tree,artifact_sha256:$spine_sha256},
        control_panel:{version:$cp_version,source_tree:$cp_tree,artifact_sha256:$cp_sha256},
        ui:{version:$ui_version,source_tree:$ui_tree,artifact_sha256:$ui_sha256}}
    }' > "$rootfs/usr/lib/youeye/appliance-release"
chmod 0444 "$rootfs/usr/lib/youeye/appliance-release"
touch "$rootfs/usr/lib/youeye/wifi"
install -d -m 0755 "$rootfs/usr/share/youeye"
printf '%s\n' 'youeye.core-release.v1' > "$rootfs/usr/share/youeye/core-selection-required"
chmod 0444 "$rootfs/usr/share/youeye/core-selection-required"
# Native apps (and Market apps that run as system containers) start from this
# pinned Debian image (appliance/container-base.json); Spine imports it as
# youeye-debian, and an app update rebases a native app onto it with unsquashfs
# (squashfs-tools above). The core parts are OCI images and are never rebased. Only the System image carries it: the
# Recovery image is made without it below.
container_base_dir="$rootfs/usr/share/youeye/container-base"
CONTAINER_BASE_CACHE="${CONTAINER_BASE_CACHE:-$work_dir/container-base-cache}" \
    "$script_dir/fetch-container-base.sh" --into "$container_base_dir"

if [[ $test_fault == system-health ]]; then
	install -d -m 0755 "$rootfs/usr/lib/systemd/system/youeye.service.d"
	cat > "$rootfs/usr/lib/systemd/system/youeye.service.d/99-test-health-failure.conf" <<'EOF'
[Unit]
ConditionPathExists=/usr/lib/youeye/test-health-pass
EOF
fi

# The image bakes no release repository, channel or Market source: the
# installer records the repository and channel in protected State, and the
# Control Panel finds the official Market through the channel index.
cat > "$rootfs/var/lib/youeye/config/youeye.yaml" <<'EOF'
# Site settings, written by Spine and the Control Panel.
EOF
cat > "$rootfs/var/lib/youeye/config/config.yaml" <<'EOF'
# Spine settings. Release repository and channel live in protected State.
EOF
chmod 0600 "$rootfs/var/lib/youeye/config/youeye.yaml" "$rootfs/var/lib/youeye/config/config.yaml"
install -d -m 0755 "$rootfs/usr/lib/youeye/config-seeds"
install -m 0444 "$rootfs/var/lib/youeye/config/config.yaml" "$rootfs/usr/lib/youeye/config-seeds/config.yaml"
install -m 0444 "$rootfs/var/lib/youeye/config/youeye.yaml" "$rootfs/usr/lib/youeye/config-seeds/youeye.yaml"

chroot "$rootfs" passwd -l root >/dev/null
# Console access: at every boot Spine builds the host's passwd, shadow, group
# and gshadow from these pristine copies plus the admins' accounts recorded on
# State (youeye console apply), so a newer image's system users always arrive.
install -d -m 0755 "$rootfs/usr/lib/youeye/etc-base"
install -m 0644 "$rootfs/etc/passwd" "$rootfs/etc/group" "$rootfs/usr/lib/youeye/etc-base/"
install -m 0600 "$rootfs/etc/shadow" "$rootfs/etc/gshadow" "$rootfs/usr/lib/youeye/etc-base/"
install -d -m 0750 "$rootfs/etc/sudoers.d"
printf '%s\n' '# YouEye admins (console access) may use sudo with their own password.' '%youeye-admins ALL=(ALL:ALL) ALL' \
    > "$rootfs/etc/sudoers.d/youeye-admins"
chmod 0440 "$rootfs/etc/sudoers.d/youeye-admins"
systemctl --root="$rootfs" enable youeye-wifi-prepare.service youeye-wifi.service systemd-networkd.service systemd-networkd-wait-online.service ssh.service qemu-guest-agent.service >/dev/null
systemctl --root="$rootfs" enable youeye-appliance-state.service youeye-appliance-storage.service youeye-appliance-ssh-keys.service youeye-development-overlay.service youeye-console-access.service getty@tty2.service youeye-recovery-apply.service youeye-appliance-incus-sockets.service youeye-setup-gate.service youeye-setup-page.service youeye-mdns.service youeye.service youeye-first-deploy.service youeye-core-update.service youeye-appliance-bless.service youeye-screen.service youeye-console-serial.service >/dev/null
# tty1 is the box's screen; the text console takes it when that cannot run.
systemctl --root="$rootfs" disable getty@tty1.service >/dev/null
systemctl --root="$rootfs" disable wpa_supplicant.service >/dev/null
systemctl --root="$rootfs" disable incus.socket incus-user.socket >/dev/null 2>&1 || true
systemctl --root="$rootfs" mask \
    systemd-bless-boot.service \
    apt-daily.service apt-daily-upgrade.service \
    apt-daily.timer apt-daily-upgrade.timer \
    dpkg-db-backup.timer logrotate.timer e2scrub_all.timer \
    avahi-daemon.service avahi-daemon.socket >/dev/null
# Avahi reads what the box announces from tmpfs (written by `youeye mdns run`).
rmdir "$rootfs/etc/avahi/services"
ln -s /run/youeye/avahi-services "$rootfs/etc/avahi/services"
unit_graph_log="$work_dir/systemd-unit-graph.log"
if ! systemd-analyze --root="$rootfs" verify multi-user.target youeye-console-status.service >"$unit_graph_log" 2>&1; then
    cat "$unit_graph_log" >&2
    printf '%s\n' 'Refusing appliance image with an invalid systemd unit graph.' >&2
    exit 1
fi
if grep -Eq 'ordering cycle|deleted to break ordering cycle' "$unit_graph_log"; then
    cat "$unit_graph_log" >&2
    printf '%s\n' 'Refusing appliance image with a systemd ordering cycle.' >&2
    exit 1
fi
chroot "$rootfs" update-initramfs -u -k all
# Every initrd starts with early microcode for both vendors. GPU drivers are
# not in the initrd (MODULES=most adds no x86 DRM driver): they load from the
# System root, where their firmware is.
initrd_contents="$work_dir/initrd-contents.txt"
for initrd_image in "$rootfs"/boot/initrd.img-*; do
    chroot "$rootfs" lsinitramfs "/boot/${initrd_image##*/}" > "$initrd_contents"
    for microcode in kernel/x86/microcode/AuthenticAMD.bin kernel/x86/microcode/GenuineIntel.bin; do
        if ! grep -Eqx -- "(\./)?$microcode" "$initrd_contents"; then
            printf 'Refusing appliance image: %s lacks early microcode %s.\n' "${initrd_image##*/}" "$microcode" >&2
            exit 1
        fi
    done
    for splash_file in usr/lib/youeye/youeye-splash scripts/init-top/youeye-splash scripts/panic/youeye-splash; do
        if ! grep -Eqx -- "(\./)?$splash_file" "$initrd_contents"; then
            printf 'Refusing appliance image: %s lacks %s.\n' "${initrd_image##*/}" "$splash_file" >&2
            exit 1
        fi
    done
done
# Resolved inside the image: regulatory.db is an alternatives symlink.
for firmware in amdgpu i915 rtl_nic regulatory.db; do
    if ! chroot "$rootfs" test -e "/usr/lib/firmware/$firmware"; then
        printf 'Refusing appliance image without firmware %s.\n' "$firmware" >&2
        exit 1
    fi
done
# Wi-Fi and Bluetooth: one driver's files per package, none of which
# firmware-misc-nonfree also ships (it has a few brcm/ and mrvl/ files).
wifi_firmware_patterns=(
    'iwlwifi-*.ucode' 'rtw88/*' 'rtw89/*' 'rtl_bt/*'
    'ath9k_htc/htc_9271-*.fw' 'carl9170-1.fw' 'ath10k/QCA6174/*' 'ath11k/WCN6855/*' 'ath12k/WCN7850/*' 'qca/*'
    'mediatek/WIFI_RAM_CODE_MT79*' 'mediatek/BT_RAM_CODE_*' 'brcm/brcmfmac*-pcie.bin'
    'libertas/*' 'mrvl/pcie*uapsta*.bin' 'ti-connectivity/wl18xx-fw-*.bin'
)
for pattern in "${wifi_firmware_patterns[@]}"; do
    if ! chroot "$rootfs" sh -c 'for f in /usr/lib/firmware/$1; do [ -e "$f" ] && exit 0; done; exit 1' sh "$pattern"; then
        printf 'Refusing appliance image without firmware %s.\n' "$pattern" >&2
        exit 1
    fi
done
# The router and ARM board firmware excludes still match what the packages ship.
for firmware in ath11k/IPQ8074 ath11k/WCN6750 ath10k/WCN3990 mediatek/mt7986_wm.bin mediatek/mt8195; do
    if chroot "$rootfs" test -e "/usr/lib/firmware/$firmware"; then
        printf 'Refusing appliance image with firmware %s, which dpkg should leave out.\n' "$firmware" >&2
        exit 1
    fi
done

find "$rootfs" -xdev -print0 | xargs -0 touch --no-dereference --date="@$source_date_epoch"

printf '[4/7] Creating fixed-size System and Recovery images\n'
make_ext4_image() {
    local image=$1
    local size=$2
    local label=$3
    local uuid=$4
    local name=$5
    if ! image_fill_tree "$name" "$rootfs" "$size"; then
        printf 'Refusing appliance image: %s\n' "$image_fill_error" >&2
        exit 1
    fi
    rm -f "$image"
    truncate -s "$size" "$image"
    # Kernel-mounted population changes ext4 allocation and journal metadata.
    # Feed one sorted archive to mke2fs so every inode is created offline in a
    # stable order, and set the hash seed before backup superblocks are written.
    local -a pipe_status=()
    tar --sort=name --format=posix --numeric-owner --acls --xattrs --selinux \
        --mtime="@$source_date_epoch" --pax-option=delete=atime,delete=ctime \
        -C "$rootfs" -cf - . | \
        E2FSPROGS_FAKE_TIME="$source_date_epoch" mkfs.ext4 -q -F \
            -L "$label" -U "$uuid" -O ^orphan_file \
            -E "lazy_itable_init=0,lazy_journal_init=0,root_owner=0:0,hash_seed=$uuid" \
            -d - "$image" || pipe_status=("${PIPESTATUS[@]}")
    if ((${#pipe_status[@]} > 0)); then
        if ((pipe_status[0] != 0 && pipe_status[1] == 0)); then
            printf 'Refusing appliance image: %s: tar could not read the image tree (exit %d; its error is above).\n' "$name" "${pipe_status[0]}" >&2
        else
            image_fill_no_room "$name" "$rootfs" "$size"
            printf 'Refusing appliance image: %s (mkfs.ext4 exit %d, tar exit %d; their errors are above)\n' \
                "$image_fill_error" "${pipe_status[1]}" "${pipe_status[0]}" >&2
        fi
        exit 1
    fi
    local check_status=0
    E2FSPROGS_FAKE_TIME="$source_date_epoch" e2fsck -fyD "$image" >/dev/null || check_status=$?
    if ((check_status > 1)); then
        return "$check_status"
    fi
    local debugfs_commands="$work_dir/debugfs-$label.commands"
    printf '%s\n' \
        "set_current_time @$source_date_epoch" \
        "set_super_value mtime @$source_date_epoch" \
        "set_super_value lastcheck @$source_date_epoch" \
        "set_super_value mkfs_time @$source_date_epoch" \
        "set_super_value wtime @$source_date_epoch" > "$debugfs_commands"
    debugfs -w -f "$debugfs_commands" "$image" >/dev/null 2>&1
    if ! image_fill_check "$name" "$image" "$size"; then
        printf 'Refusing appliance image: %s\n' "$image_fill_error" >&2
        exit 1
    fi
}

deterministic_uuid() {
    local hash
    hash="$(printf '%s' "$1" | sha256sum | awk '{print $1}')"
    printf '%s-%s-4%s-a%s-%s\n' "${hash:0:8}" "${hash:8:4}" "${hash:13:3}" "${hash:17:3}" "${hash:20:12}"
}
system_uuid="$(deterministic_uuid "$source_tree-system")"
recovery_uuid="$(deterministic_uuid "$source_tree-recovery")"
make_ext4_image "$artifacts/system-root.img" 6G YE-SYSTEM-IMAGE "$system_uuid" 'System image'
system_image_fill="$(image_fill_json)"
# Recovery creates no containers: it is made without the container base.
rm -rf -- "$rootfs/usr/share/youeye/container-base"
make_ext4_image "$artifacts/internal-recovery.img" 4G YE-RECOVERY-IMG "$recovery_uuid" 'Recovery image'
recovery_image_fill="$(image_fill_json)"
# Compression is a source-owned reproducibility input, never host-adaptive.
[[ $(zstd --version) == *"v1.5.7,"* ]] || { printf 'Expected Zstandard 1.5.7 for reproducible appliance compression.\n' >&2; exit 1; }
# Level 19 makes each image about 8% smaller than level 10 (smaller downloads,
# and the ISO that carries both stays under 2 GiB); boxes decompress it as fast,
# with the same 128 MiB window. The output does not depend on the worker count.
# One image at a time: four workers hold about 1.3 GB, the image build's share
# of the builder's memory (two at once would hold twice that).
zstd -q -T4 -19 --long=27 -f "$artifacts/system-root.img" -o "$artifacts/system-root.img.zst"
zstd -q -T4 -19 --long=27 -f "$artifacts/internal-recovery.img" -o "$artifacts/internal-recovery.img.zst"

printf '[5/7] Building A, B, and Recovery UKIs\n'
kernel="$(find "$rootfs/boot" -maxdepth 1 -type f -name 'vmlinuz-*' | sort -V | tail -n 1)"
initrd="${kernel/vmlinuz-/initrd.img-}"
kernel_version="${kernel##*/vmlinuz-}"
if [[ ! -f $kernel || ! -f $initrd ]]; then
    printf 'Kernel or initramfs was not produced.\n' >&2
    exit 1
fi
cat > "$work_dir/cmdline-a" <<'EOF'
root=PARTLABEL=YE-SYSTEM-A rootfstype=ext4 ro rootwait console=ttyS0,115200n8 quiet loglevel=3 systemd.show_status=false udev.log_level=3
EOF
cat > "$work_dir/cmdline-b" <<'EOF'
root=PARTLABEL=YE-SYSTEM-B rootfstype=ext4 ro rootwait console=ttyS0,115200n8 quiet loglevel=3 systemd.show_status=false udev.log_level=3
EOF
cat > "$work_dir/cmdline-recovery" <<'EOF'
root=PARTLABEL=YE-RECOVERY rootfstype=ext4 ro rootwait console=ttyS0,115200n8 quiet loglevel=3 systemd.unit=youeye-recovery.target systemd.show_status=false udev.log_level=3
EOF
# The boot stub shows it before the kernel runs.
"$bin_dir/youeye-splash" --bmp "$work_dir/splash.bmp"
for slot in a b recovery; do
    ukify build \
        --splash="$work_dir/splash.bmp" \
        --linux="$kernel" \
        --initrd="$initrd" \
        --uname="$kernel_version" \
        --os-release="@$rootfs/usr/lib/os-release" \
        --cmdline="@$work_dir/cmdline-$slot" \
        --output="$artifacts/${slot/system-/system-}.efi"
done
mv "$artifacts/a.efi" "$artifacts/system-a.efi"
mv "$artifacts/b.efi" "$artifacts/system-b.efi"

printf '[6/7] Preparing appliance release payload\n'
install -m 0755 "$bin_dir/youeye" "$artifacts/youeye-system-updater-linux-amd64"
asset_record() {
    local role=$1 path=$2 compression=${3:-}
    local file="$artifacts/$path"
    local sha size
    sha="$(sha256sum "$file" | awk '{print $1}')"
    size="$(stat -c %s "$file")"
    if [[ -n $compression ]]; then
        local raw=${path%.zst}
        local raw_sha raw_size
        raw_sha="$(sha256sum "$artifacts/$raw" | awk '{print $1}')"
        raw_size="$(stat -c %s "$artifacts/$raw")"
        jq -n --arg role "$role" --arg path "$path" --arg sha "$sha" --arg compression "$compression" --arg raw_sha "$raw_sha" --argjson size "$size" --argjson raw_size "$raw_size" \
            '{role:$role,path:$path,sha256:$sha,size_bytes:$size,compression:$compression,uncompressed_sha256:$raw_sha,uncompressed_size_bytes:$raw_size}'
    else
        jq -n --arg role "$role" --arg path "$path" --arg sha "$sha" --argjson size "$size" \
            '{role:$role,path:$path,sha256:$sha,size_bytes:$size}'
    fi
}

jq -s '.' \
    <(asset_record system-root system-root.img.zst zstd) \
    <(asset_record internal-recovery internal-recovery.img.zst zstd) \
    <(asset_record system-a-uki system-a.efi) \
    <(asset_record system-b-uki system-b.efi) \
    <(asset_record recovery-uki recovery.efi) > "$work_dir/assets.json"

jq -s '.' \
    <(asset_record system-root system-root.img.zst zstd) \
    <(asset_record system-a-uki system-a.efi) \
    <(asset_record system-b-uki system-b.efi) \
    <(asset_record system-updater youeye-system-updater-linux-amd64) > "$work_dir/system-update-assets.json"

jq -S -n \
    --slurpfile artifacts "$work_dir/assets.json" \
    --arg image_version "$image_version" --arg build_id "$build_id" \
    --arg source_tree "$source_tree" \
    --arg spine_version "$spine_version" --arg spine_tree "$spine_tree" --arg spine_sha256 "$spine_sha256" \
    --arg cp_version "$cp_version" --arg cp_tree "$cp_tree" --arg cp_sha256 "$cp_sha256" \
    --arg ui_version "$ui_version" --arg ui_tree "$ui_tree" --arg ui_sha256 "$ui_sha256" \
    --argjson source_date_epoch "$source_date_epoch" \
    '{schema:"youeye.appliance.manifest.v1",image_version:$image_version,build_id:$build_id,
      source_tree:$source_tree,architecture:"amd64",firmware_mode:"uefi",
      disk_layout:{version:1,target_min_gib:32,esp_gib:1,recovery_gib:4,root_slot_gib:6,state_gib:4},
      state_schema_min:1,state_schema_max:1,data_schema_min:1,data_schema_max:1,
      kernel_compatibility:">=6.12",zfs_compatibility:">=2.3",zfs_feature_profile:"openzfs-2.2",
      incus_compatibility:">=7.0",recovery_version:"1",
      release_set:{
        spine:{version:$spine_version,source_tree:$spine_tree,artifact_sha256:$spine_sha256},
        control_panel:{version:$cp_version,source_tree:$cp_tree,artifact_sha256:$cp_sha256},
        ui:{version:$ui_version,source_tree:$ui_tree,artifact_sha256:$ui_sha256}},
      artifacts:$artifacts[0],source_date_epoch:$source_date_epoch}' > "$artifacts/appliance-manifest.json"

jq -S -n \
	--slurpfile artifacts "$work_dir/system-update-assets.json" \
	--arg target_image_version "$image_version" \
	--arg build_id "$build_id" --arg source_tree "$source_tree" \
	--arg minimum_current_image_version "$minimum_current_image_version" \
	--arg artifact_kind "$artifact_kind" \
	--arg spine_version "$spine_version" --arg spine_tree "$spine_tree" --arg spine_sha256 "$spine_sha256" \
	--arg cp_version "$cp_version" --arg cp_tree "$cp_tree" --arg cp_sha256 "$cp_sha256" \
	--arg ui_version "$ui_version" --arg ui_tree "$ui_tree" --arg ui_sha256 "$ui_sha256" \
	--argjson source_date_epoch "$source_date_epoch" \
	--argjson system_image_fill "$system_image_fill" --argjson recovery_image_fill "$recovery_image_fill" \
	'{schema:"youeye.system-update.v1",target_image_version:$target_image_version,
	  build_id:$build_id,source_tree:$source_tree,
	  architecture:"amd64",firmware_mode:"uefi",hardware_profile:"youeye-appliance-amd64-v1",
	  disk_layout_version:1,state_schema_min:1,state_schema_max:1,data_schema_min:1,data_schema_max:1,
	  recovery_version:"1",minimum_current_image_version:$minimum_current_image_version,
	  root_slot_size_bytes:6442450944,
	  boot_attempts:3,health_profile:"operational",artifact_kind:$artifact_kind,
	  rollback:{supported:true,state_schema_min:1,state_schema_max:1,data_schema_min:1,data_schema_max:1,
	    preserve_state:true,preserve_data:true,preserve_recovery:true},
	  release_set:{
	    spine:{version:$spine_version,source_tree:$spine_tree,artifact_sha256:$spine_sha256},
	    control_panel:{version:$cp_version,source_tree:$cp_tree,artifact_sha256:$cp_sha256},
	    ui:{version:$ui_version,source_tree:$ui_tree,artifact_sha256:$ui_sha256}},
	  image_fill:{system:$system_image_fill,recovery:$recovery_image_fill},
	  artifacts:$artifacts[0],source_date_epoch:$source_date_epoch}' > "$artifacts/system-update-manifest.json"


install -m 0644 "$build_inputs" "$artifacts/build-inputs.json"

printf '[7/7] Building hybrid UEFI installer ISO\n'
cd "$live_dir"
live_apt_options='--yes -o Acquire::Check-Valid-Until=false -o Acquire::Retries=5 -o Acquire::http::Timeout=30 -o Acquire::http::Pipeline-Depth=0 -o Acquire::https::Timeout=30'
if [[ -n $live_build_apt_proxy ]]; then
    live_apt_options+=" -o Acquire::http::Proxy=$live_build_apt_proxy"
fi
# The installer system uses the same pinned suites as the System image:
# trixie, trixie-updates and trixie-security (no backports).
configure_live_build() {
    lb config \
        --mode debian --distribution trixie --architecture amd64 \
        --binary-image iso-hybrid --bootloaders grub-efi \
        --archive-areas "$debian_components" \
        --cache-indices true \
        --debian-installer none --apt-recommends false --apt-source-archives false \
        --security true --updates true --backports false \
        --mirror-bootstrap "$live_snapshot_url" --mirror-chroot "$live_snapshot_url" --mirror-binary "$live_snapshot_url" \
        --mirror-chroot-security "$live_security_url" --mirror-binary-security "$live_security_url" \
        --apt-options "$live_apt_options" \
        --bootappend-live 'boot=live components console=ttyS0,115200n8 quiet loglevel=3 systemd.show_status=false udev.log_level=3' \
        --iso-application 'YouEye Installer' --iso-publisher 'YouEye' \
        --iso-volume YOUEYE_INSTALLER --checksums sha256 --firmware-chroot false --firmware-binary false
}
configure_live_build

install -d -m 0755 config/package-lists config/bootloaders/grub-pc config/hooks/live config/hooks/normal \
    config/includes.chroot/etc/apt/apt.conf.d config/includes.chroot_before_packages/etc/dpkg/dpkg.cfg.d \
    config/includes.chroot/usr/local/bin config/includes.chroot/usr/local/libexec \
    config/includes.chroot/usr/lib/systemd/system config/includes.chroot/usr/share/youeye config/includes.binary/appliance
# The installer joins Wi-Fi but never uses Bluetooth: its live system leaves out
# the Bluetooth firmware the Wi-Fi packages bring, and the router and ARM board
# firmware the System leaves out too.
{
    printf 'path-exclude=%s\n' "${soc_firmware_excludes[@]}"
    printf 'path-exclude=/usr/lib/firmware/%s\n' 'qca/*' 'rtl_bt/*' 'ar3k/*' 'ath3k-1.fw' 'intel/ibt-*' \
        'mediatek/BT_RAM_CODE_*' 'brcm/*.hcd'
} > config/includes.chroot_before_packages/etc/dpkg/dpkg.cfg.d/youeye-installer-firmware
cat > config/package-lists/youeye.list.chroot <<'EOF'
systemd-sysv
live-boot
live-config
gdisk
parted
dosfstools
e2fsprogs
zstd
jq
util-linux
udev
efibootmgr
systemd-boot-tools
systemd-boot-efi-amd64-signed
kbd
ca-certificates
curl
openssh-client
cage
cog
libwpewebkit-2.0-1
libegl1
libgles2
libegl-mesa0
libgbm1
mesa-libgallium
fonts-dejavu-core
firmware-amd-graphics
firmware-intel-graphics
firmware-misc-nonfree
firmware-nvidia-graphics
firmware-iwlwifi
firmware-realtek
firmware-atheros
firmware-mediatek
firmware-brcm80211
firmware-libertas
firmware-ti-connectivity
firmware-ath9k-htc
firmware-carl9170
wireless-regdb
wpasupplicant
iw
rfkill
ethtool
iproute2
systemd-resolved
EOF
cat > config/bootloaders/grub-pc/config.cfg <<'EOF'
set default=0
set timeout_style=menu
set timeout=5

if [ x$feature_default_font_path = xy ] ; then
    font=unicode
else
    font=$prefix/unicode.pf2
fi

if loadfont $font ; then
    set gfxmode=800x600
    set gfxpayload=keep
    insmod efi_gop
    insmod efi_uga
    insmod video_bochs
    insmod video_cirrus
else
    set gfxmode=auto
    insmod all_video
fi

insmod gfxterm
insmod png
source /boot/grub/theme.cfg
terminal_output gfxterm
EOF
# The installer's own menu replaces live-build's "Live system" entries; live-build fills in the @...@ values.
cat > config/bootloaders/grub-pc/grub.cfg <<'EOF'
source /boot/grub/config.cfg

menuentry "Install YouEye" --hotkey=i {
	linux	@KERNEL_LIVE@ @APPEND_LIVE@
	initrd	@INITRD_LIVE@
}

menuentry "Install YouEye (text mode)" --hotkey=t {
	linux	@KERNEL_LIVE@ @APPEND_LIVE@ youeye.text=1
	initrd	@INITRD_LIVE@
}

if [ "${grub_platform}" = "efi" ]; then
	menuentry "UEFI Firmware Settings" --hotkey=f {
		fwsetup
	}
fi
EOF
cat > config/includes.chroot/etc/apt/apt.conf.d/99youeye-no-binary-cache <<'EOF'
Dir::Cache::pkgcache "";
Dir::Cache::srcpkgcache "";
EOF
cat > config/hooks/live/9999-youeye-reproducible-cache.hook.chroot <<'EOF'
#!/bin/sh
set -eu

# APT's binary caches contain hash-table allocation details that vary between
# otherwise identical live-build runs and are unnecessary on installer media.
rm -f /var/cache/apt/pkgcache.bin /var/cache/apt/srcpkgcache.bin
EOF
chmod 0755 config/hooks/live/9999-youeye-reproducible-cache.hook.chroot
# The primed indices hold all three suites, but live-build upgrades nothing
# debootstrap installed when it reuses them: upgrade those packages here and
# refuse an installer system with anything older than the suites offer. A
# normal hook numbered below 8000, so live-build's own cleanup hooks (logs,
# machine-id, ldconfig cache, host keys; config/hooks/normal 8000 on, which run
# before every config/hooks/live hook) still clean up after the upgrade.
cat > config/hooks/normal/0500-youeye-pinned-suites-upgrade.hook.chroot <<EOF
#!/bin/sh
set -eu

export DEBIAN_FRONTEND=noninteractive
apt-get $live_apt_options -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade --with-new-pkgs
pending="\$(apt-get -s dist-upgrade)"
if printf '%s\n' "\$pending" | grep '^Inst '; then
    echo 'Refusing installer system with packages older than its pinned suites offer.' >&2
    exit 1
fi
apt-get clean
EOF
chmod 0755 config/hooks/normal/0500-youeye-pinned-suites-upgrade.hook.chroot
# cog 0.18.4 (trixie) hands WebKit the mouse buttons unmapped (a press as the
# raw BTN_LEFT, a release as 0), so the graphical installer never saw a click.
# Debian's cog 0.18.5-1 maps them again and needs nothing newer than trixie
# has. The installer system takes that one package from the snapshot archive,
# checked by its sha256, over the trixie cog the package list installed.
cog_deb=cog_0.18.5-1_amd64.deb
cog_deb_url="http://snapshot.debian.org/archive/debian/20250530T143637Z/pool/main/c/cog/$cog_deb"
cog_deb_sha256=4d5a76480e2449185fd6b7dad88f0337f93882327b02d6e517ebf9d6b93a4f2b
cog_curl_options=(--fail --silent --show-error --location --retry 5 --retry-all-errors --connect-timeout 30)
if [[ -n $live_build_apt_proxy ]]; then
    cog_curl_options+=(--proxy "$live_build_apt_proxy")
fi
install -d -m 0755 config/includes.chroot/usr/local/share/youeye-cog
curl "${cog_curl_options[@]}" -o "config/includes.chroot/usr/local/share/youeye-cog/$cog_deb" "$cog_deb_url"
if ! printf '%s  %s\n' "$cog_deb_sha256" "config/includes.chroot/usr/local/share/youeye-cog/$cog_deb" | sha256sum --check --status; then
    printf 'Refusing %s: its sha256 is not %s.\n' "$cog_deb" "$cog_deb_sha256" >&2
    exit 1
fi
cat > config/hooks/normal/0600-youeye-cog-buttons.hook.chroot <<EOF
#!/bin/sh
set -eu

systemctl disable wpa_supplicant.service
dpkg --install /usr/local/share/youeye-cog/$cog_deb
rm -rf /usr/local/share/youeye-cog
if [ "\$(dpkg-query -W -f='\${Version}' cog)" != 0.18.5-1 ]; then
    echo 'Refusing installer system without cog 0.18.5-1 (mouse clicks).' >&2
    exit 1
fi
EOF
chmod 0755 config/hooks/normal/0600-youeye-cog-buttons.hook.chroot
install -m 0755 "$bin_dir/youeye-installer" config/includes.chroot/usr/local/bin/youeye-installer
install -m 0444 "$rootfs/usr/share/youeye/core-selection-required" config/includes.chroot/usr/share/youeye/core-selection-required
sha256sum "$artifacts/appliance-manifest.json" | cut -d' ' -f1 > config/includes.chroot/usr/share/youeye/wifi-manifest
install -m 0644 "$source_dir/appliance/systemd/youeye-wifi.service" config/includes.chroot/usr/lib/systemd/system/
install -D -m 0644 "$rootfs/etc/systemd/network/20-youeye.network" config/includes.chroot/etc/systemd/network/20-youeye.network
# An install goes on when the laptop's lid is shut.
install -D -m 0644 "$source_dir/appliance/systemd/logind.conf.d/20-youeye-appliance.conf" config/includes.chroot/usr/lib/systemd/logind.conf.d/20-youeye-appliance.conf
install -D -m 0644 "$source_dir/appliance/systemd/sleep.conf.d/20-youeye-appliance.conf" config/includes.chroot/usr/lib/systemd/sleep.conf.d/20-youeye-appliance.conf
# live-build leaves an empty /etc/resolv.conf in the live system once systemd-resolved is in it, so no name resolves
# there (the installer asks the chosen channel for its release). The link is made at every start of the live system.
install -d -m 0755 config/includes.chroot/usr/lib/tmpfiles.d
printf 'L+! /etc/resolv.conf - - - - ../run/systemd/resolve/stub-resolv.conf\n' > config/includes.chroot/usr/lib/tmpfiles.d/youeye-live-resolv.conf
# The launcher picks the silent (answer disk), graphical (serve + cog kiosk) or text installer.
install -m 0755 "$source_dir/appliance/live/youeye-live-installer" config/includes.chroot/usr/local/libexec/youeye-live-installer
cat > config/includes.chroot/usr/lib/systemd/system/youeye-installer.service <<'EOF'
[Unit]
Description=YouEye Installer
After=systemd-udev-settle.service getty@tty1.service serial-getty@ttyS0.service
Wants=systemd-udev-settle.service
Conflicts=getty@tty1.service serial-getty@ttyS0.service

[Service]
Type=simple
ExecStart=/usr/local/libexec/youeye-live-installer
StandardInput=tty
StandardOutput=tty
StandardError=journal
TTYPath=/dev/tty1
TTYReset=yes
TTYVHangup=yes
TTYVTDisallocate=yes
Restart=no

[Install]
WantedBy=multi-user.target
EOF
install -d -m 0755 config/includes.chroot/etc/systemd/system/multi-user.target.wants
ln -s /usr/lib/systemd/system/youeye-installer.service config/includes.chroot/etc/systemd/system/multi-user.target.wants/youeye-installer.service
cp -a "$artifacts/." config/includes.binary/appliance/
rm -f config/includes.binary/appliance/system-root.img config/includes.binary/appliance/internal-recovery.img

# The snapshot is immutable, and debootstrap has already verified its Release
# signature and package indices. Prime live-build's supported index cache from
# that exact bootstrap state so chroot assembly does not issue a redundant,
# failure-prone refresh against snapshot.debian.org. debootstrap reads trixie
# only: the trixie-updates and trixie-security indices are fetched into the
# same lists (by the build host's APT, checked against the bootstrap's Debian
# keyring), so every package live-build installs, the kernel included, comes
# at the newest version the pinned suites offer. With a primed cache
# live-build does not upgrade what debootstrap installed; the hook below does.
prime_live_build_indices() {
    local index_cache=cache/indices.bootstrap
    local -a index_files=()
    local keyring="$PWD/chroot/usr/share/keyrings/debian-archive-keyring.gpg"
    local sources="$PWD/youeye-update-suites.list"
    SOURCE_DATE_EPOCH="$source_date_epoch" lb bootstrap
    if [[ ! -s $keyring ]]; then
        printf 'live-build bootstrap did not provide the Debian archive keyring.\n' >&2
        exit 1
    fi
    printf 'deb [signed-by=%s] %s trixie-updates %s\ndeb [signed-by=%s] %s trixie-security %s\n' \
        "$keyring" "$live_snapshot_url" "$debian_components" "$keyring" "$live_security_url" "$debian_components" > "$sources"
    install -d -m 0755 "$PWD/apt-host/parts" "$PWD/apt-host/cache/archives/partial" chroot/var/lib/apt/lists/partial
    # shellcheck disable=SC2086 # live_apt_options is a list of APT options
    if ! apt-get $live_apt_options \
        -o Dir::Etc::SourceList="$sources" -o Dir::Etc::SourceParts="$PWD/apt-host/parts" \
        -o Dir::State::Lists="$PWD/chroot/var/lib/apt/lists" -o Dir::Cache="$PWD/apt-host/cache" \
        -o APT::Architecture=amd64 -o APT::Architectures::=amd64 -o Acquire::Languages=none \
        -o Acquire::GzipIndexes=false -o Debug::NoLocking=1 -o APT::Update::Error-Mode=any update; then
        printf 'Could not fetch the trixie-updates and trixie-security indices for live-build.\n' >&2
        exit 1
    fi
    rm -rf "$PWD/apt-host" "$sources"
    if ! compgen -G 'chroot/var/lib/apt/lists/*_dists_trixie-updates_InRelease' >/dev/null ||
        ! compgen -G 'chroot/var/lib/apt/lists/*_dists_trixie-security_InRelease' >/dev/null ||
        ! compgen -G 'chroot/var/lib/apt/lists/*_dists_trixie-security_main_binary-amd64_Packages' >/dev/null; then
        printf 'live-build package indices lack trixie-updates or trixie-security.\n' >&2
        exit 1
    fi
    install -d -m 0755 "$index_cache"
    shopt -s nullglob
    index_files=(chroot/var/lib/apt/lists/*_Packages chroot/var/lib/apt/lists/*Release*)
    shopt -u nullglob
    if (( ${#index_files[@]} == 0 )); then
        printf 'live-build bootstrap did not provide signed package indices.\n' >&2
        exit 1
    fi
    cp -a "${index_files[@]}" "$index_cache/"
    if compgen -G 'chroot/etc/apt/trusted.gpg*' >/dev/null; then
        cp -a chroot/etc/apt/trusted.gpg* "$index_cache/"
    fi
}
prime_live_build_indices

live_build_ok=false
for ((attempt = 1; attempt <= live_build_attempts; attempt++)); do
    # 1 MiB squashfs blocks (xz) pack the live system about 6% smaller than the
    # default 128 KiB.
    if SOURCE_DATE_EPOCH="$source_date_epoch" MKSQUASHFS_OPTIONS='-b 1M' lb build; then
        live_build_ok=true
        break
    fi
    if (( attempt < live_build_attempts )); then
        printf 'live-build attempt %d/%d failed; cleaning and retrying.\n' \
            "$attempt" "$live_build_attempts" >&2
        # Preserve config/ and its repository-owned installer declarations,
        # then restore live-build's config-stage marker before the retry.
        lb clean || true
        configure_live_build
        sleep "$((attempt * 5))"
    fi
done
if [[ $live_build_ok != true ]]; then
    printf 'live-build failed after %d attempt(s).\n' "$live_build_attempts" >&2
    exit 1
fi
live_iso="$(find . -maxdepth 1 -type f \( -name '*.hybrid.iso' -o -name '*.iso' \) | head -n 1)"
if [[ -z $live_iso ]]; then
    printf 'live-build did not produce an ISO.\n' >&2
    exit 1
fi
hybrid_tree="$work_dir/hybrid-tree"
rm -rf "$hybrid_tree"
install -d -m 0755 "$hybrid_tree"
# Quiet when it works; when it fails, its own words and the free space say why
# (a full build file system ends it with exit 5 and nothing else on screen).
extract_log="$work_dir/xorriso-extract.log"
extract_status=0
xorriso -osirrox on -indev "$live_iso" -extract / "$hybrid_tree" >"$extract_log" 2>&1 || extract_status=$?
if ((extract_status != 0)); then
    printf 'Extracting the live-build ISO failed (xorriso exit %d). Its last lines:\n' "$extract_status" >&2
    tail -n 30 -- "$extract_log" >&2 || true
    printf 'Free space where the build writes:\n' >&2
    df -h -- "$hybrid_tree" >&2 || true
    exit "$extract_status"
fi
if [[ ! -f $hybrid_tree/boot/grub/efi.img ]]; then
    printf 'live-build ISO is missing boot/grub/efi.img.\n' >&2
    exit 1
fi
iso_timestamp="$(date -u -d "@$source_date_epoch" +%Y%m%d%H%M%S00)"
iso_disk_guid="$(deterministic_uuid "$source_tree-installer-media-gpt")"
xorriso -as mkisofs \
    -r -iso-level 3 -V YOUEYE_INSTALLER \
    -A 'YouEye Installer' -publisher YouEye \
    --modification-date="$iso_timestamp" --set_all_file_dates "$iso_timestamp" \
    --gpt_disk_guid "$iso_disk_guid" \
    -c boot.catalog -e boot/grub/efi.img -no-emul-boot \
    -efi-boot-part --efi-boot-image \
    -o "$artifacts/youeye-appliance-amd64.iso" "$hybrid_tree"

system_area_report="$(xorriso -indev "$artifacts/youeye-appliance-amd64.iso" -report_system_area plain 2>&1)"
for required in 'MBR partition table' 'GPT partition name' 'EFI boot partition'; do
    if ! grep -Fq "$required" <<<"$system_area_report"; then
        printf 'USB-hybrid ISO validation is missing %s.\n' "$required" >&2
        exit 1
    fi
done
if ! grep -Eq '^GPT[[:space:]]*:[[:space:]]+N[[:space:]]+Info$' <<<"$system_area_report"; then
    printf 'USB-hybrid ISO validation did not find the GPT entry summary.\n' >&2
    exit 1
fi
if ! grep -Eq '0xee|protective' <<<"$system_area_report"; then
    printf 'USB-hybrid ISO validation did not find a protective MBR.\n' >&2
    exit 1
fi
if ! xorriso -indev "$artifacts/youeye-appliance-amd64.iso" -report_el_torito plain 2>&1 | grep -Fq 'UEFI'; then
    printf 'USB-hybrid ISO validation did not find the UEFI El Torito image.\n' >&2
    exit 1
fi
# A release file must stay under 2 GiB (GitHub's limit for release files),
# and the ISO is one: refuse it 32 MiB short of that, so growth is caught
# while there is still room to act.
iso_size="$(stat -c %s "$artifacts/youeye-appliance-amd64.iso")"
iso_limit=$((2048 * 1024 * 1024 - 32 * 1024 * 1024))
printf 'Installer ISO: %d bytes, limit %d.\n' "$iso_size" "$iso_limit"
if ((iso_size >= iso_limit)); then
    printf 'Refusing appliance image: the installer ISO is %d bytes, over the %d-byte limit (release files must stay under 2 GiB).\n' \
        "$iso_size" "$iso_limit" >&2
    exit 1
fi
install -m 0755 "$bin_dir/youeye-installer" "$artifacts/youeye-installer-linux-amd64"

rm -rf "$output_dir"
install -d -m 0755 "$output_dir"
install -m 0644 \
    "$artifacts/appliance-manifest.json" "$artifacts/build-inputs.json" \
    "$artifacts/internal-recovery.img.zst" "$artifacts/recovery.efi" \
    "$artifacts/system-a.efi" "$artifacts/system-b.efi" "$artifacts/system-root.img.zst" \
    "$artifacts/system-update-manifest.json" "$artifacts/youeye-appliance-amd64.iso" "$output_dir/"
install -m 0755 "$artifacts/youeye-installer-linux-amd64" "$output_dir/youeye-installer-linux-amd64"
install -m 0755 "$artifacts/youeye-system-updater-linux-amd64" "$output_dir/youeye-system-updater-linux-amd64"
install -D -m 0644 "$work_dir/debian-packages.tsv" "$package_list"

output_count="$(find "$output_dir" -maxdepth 1 -type f -printf . | wc -c)"
if [[ $output_count -ne 11 ]]; then
    printf 'Appliance build must emit exactly eleven regular files; found %s.\n' "$output_count" >&2
    exit 1
fi
printf 'Appliance build complete: %s\n' "$output_dir"
sha256sum "$output_dir/youeye-appliance-amd64.iso"
