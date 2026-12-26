#!/bin/bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
"$root/scripts/check-public-release-hygiene.sh" "$root" >/dev/null
node "$root/scripts/generate-third-party-notices.mjs" "$root/THIRD_PARTY_NOTICES.txt"
node "$root/legal/third-party-assets.test.mjs" >/dev/null
build="$root/appliance/build/build-appliance.sh"
entrypoint="$root/.youeye/build/appliance"

require_default() {
    local text=$1
    grep -Fq -- "$text" "$build" || fail "build defaults are missing: $text"
}

fail() {
    printf 'FAIL: %s\n' "$*" >&2
    exit 1
}

require_text() {
    local file=$1 text=$2
    grep -Fq -- "$text" "$file" || fail "$file is missing: $text"
}

bash -n \
    "$build" \
    "$root/appliance/build/build-inputs.sh" \
    "$root/appliance/build/build_inputs_test.sh" \
    "$root/appliance/build/image-fill.sh" \
    "$root/appliance/build/image_fill_test.sh" \
    "$root/appliance/build/fetch-container-base.sh" \
    "$root/appliance/build/fetch_container_base_test.sh" \
    "$entrypoint" \
    "$root/spine/internal/boot/scripts/first-deploy.sh" \
    "$root/spine/internal/boot/scripts/network.sh" \
    "$root/appliance/scripts/youeye-incus-wait" \
    "$root/appliance/scripts/youeye-incus-wait_test.sh" \
    "$root/appliance/scripts/youeye-incus-stop" \
    "$root/appliance/scripts/youeye-incus-stop_test.sh" \
    "$root/spine/internal/boot/scripts/bless.sh" \
    "$root/spine/internal/boot/scripts/setup-gate.sh" \
	"$root/appliance/scripts/youeye-recovery" \
	"$root/appliance/scripts/youeye-recovery-console" \
	"$root/appliance/scripts/youeye-recovery-apply" \
	"$root/appliance/scripts/youeye-apply-development-overlay" \
    "$root/appliance/initramfs/youeye-state" \
    "$root/appliance/initramfs/youeye-state-hook" \
    "$root/appliance/initramfs/youeye-splash" \
    "$root/appliance/initramfs/youeye-splash-failed" \
    "$root/appliance/initramfs/youeye-splash-hook" \
    "$root/appliance/live/youeye-live-installer" \
    "$root/appliance/live/youeye-live-installer_test.sh"

for text in \
    'export HOME="$YOUEYE_WORK_DIR/home"' \
    'export GOMODCACHE="${YOUEYE_GOMODCACHE:-$YOUEYE_WORK_DIR/go-mod-cache}"' \
    'export GOCACHE="${YOUEYE_GOCACHE:-$YOUEYE_WORK_DIR/go-build-cache}"'; do
    require_text "$entrypoint" "$text"
done

require_text "$root/installer/go.mod" \
    'replace github.com/openwall/yescrypt-go => ./third_party/openwall/yescrypt-go'
for vendored in LICENSE go.mod yescrypt.go yescrypt_wrapper.go; do
    [[ -s $root/installer/third_party/openwall/yescrypt-go/$vendored ]] || \
        fail "source-owned yescrypt dependency is missing: $vendored"
done
require_text "$build" 'e2fsprogs,restic,zstd'
# Microcode, firmware and a locale in the image; early microcode for
# both vendors whatever CPU builds it, checked in the built initrd.
require_text "$build" 'hardware_packages="amd64-microcode,intel-microcode,firmware-amd-graphics,firmware-intel-graphics,firmware-misc-nonfree,firmware-realtek,'
require_text "$build" '--include="$base_packages,$hardware_packages"'
require_text "$build" 'cat > "$rootfs/etc/locale.conf" <<'"'"'EOF'"'"
require_text "$build" 'ln -sfn ../locale.conf "$rootfs/etc/default/locale"'
require_text "$build" 'LANG=C.UTF-8'
require_text "$build" 'AMD64UCODE_INITRAMFS=early'
require_text "$build" 'IUCODE_TOOL_SCANCPUS=no'
require_text "$build" 'kernel/x86/microcode/AuthenticAMD.bin kernel/x86/microcode/GenuineIntel.bin'
if grep -q 'firmware-nvidia-graphics' <(grep '^hardware_packages=' "$build"); then
    fail 'the image leaves out the large NVIDIA firmware'
fi

# Wi-Fi and Bluetooth firmware for every maker the docs name, on the System
# and on the ISO's live system, and the built System refuses to lack it.
for package in firmware-iwlwifi firmware-realtek firmware-atheros firmware-mediatek firmware-brcm80211 firmware-libertas firmware-ti-connectivity firmware-ath9k-htc firmware-carl9170 wireless-regdb wpasupplicant iw rfkill ethtool iproute2 systemd-resolved; do
    grep -E '^(base|hardware)_packages=' "$build" | grep -F "$package" >/dev/null || fail "missing System package $package"
    sed -n '/cat > config\/package-lists\/youeye.list.chroot/,/^EOF/p' "$build" | grep -Fx "$package" >/dev/null || fail "missing ISO package $package"
done
for pattern in 'iwlwifi-\*.ucode' 'rtw89/\*' 'ath9k_htc/htc_9271-\*.fw' 'carl9170-1.fw' 'ath10k/QCA6174/\*' 'ath11k/WCN6855/\*' \
    'ath12k/WCN7850/\*' 'qca/\*' 'mediatek/WIFI_RAM_CODE_MT79\*' 'brcm/brcmfmac\*-pcie.bin' 'mrvl/pcie\*uapsta\*.bin' \
    'ti-connectivity/wl18xx-fw-\*.bin'; do
    sed -n '/^wifi_firmware_patterns=(/,/^)/p' "$build" | grep -q "'$pattern'" || fail "the built System is not refused without $pattern"
done
require_text "$build" 'for pattern in "${wifi_firmware_patterns[@]}"; do'

for default in \
	'build_inputs="${BUILD_INPUTS_PATH:-$source_dir/appliance/build-inputs.json}"' \
	'build_inputs_validate "$build_inputs"' \
	'input_value()'; do
    require_default "$default"
done
bash "$root/appliance/build/build_inputs_test.sh"
bash "$root/appliance/build/image_fill_test.sh" >/dev/null
# Both images are measured and refused over the limit by name; the numbers go
# into the System update manifest. A failed ISO extract says why.
require_text "$build" '. "$script_dir/image-fill.sh"'
require_text "$build" 'make_ext4_image "$artifacts/system-root.img" 6G YE-SYSTEM-IMAGE "$system_uuid" '"'System image'"
require_text "$build" 'make_ext4_image "$artifacts/internal-recovery.img" 4G YE-RECOVERY-IMG "$recovery_uuid" '"'Recovery image'"
require_text "$build" 'image_fill:{system:$system_image_fill,recovery:$recovery_image_fill},'
# The ISO is a release file and stays under 2 GiB: refused 32 MiB short of it,
# kept small by level 19 images, 1 MiB squashfs blocks and firmware no PC (or,
# for Bluetooth, no installer) uses left out.
require_text "$build" 'iso_limit=$((2048 * 1024 * 1024 - 32 * 1024 * 1024))'
require_text "$build" 'if ((iso_size >= iso_limit)); then'
# One image compresses at a time, so the image build stays within its memory
# share on the builder.
require_text "$build" 'zstd -q -T4 -19 --long=27 -f "$artifacts/system-root.img" -o "$artifacts/system-root.img.zst"'
require_text "$build" 'zstd -q -T4 -19 --long=27 -f "$artifacts/internal-recovery.img" -o "$artifacts/internal-recovery.img.zst"'
if grep -Eq 'zstd .*-o "\$artifacts/(system-root|internal-recovery)\.img\.zst".*(&|\|\||\\)[[:space:]]*$' "$build"; then
    fail 'the System and Recovery images compress one after the other'
fi
require_text "$build" 'for firmware in ath11k/IPQ8074 ath11k/WCN6750 ath10k/WCN3990 mediatek/mt7986_wm.bin mediatek/mt8195; do'
require_text "$build" "MKSQUASHFS_OPTIONS='-b 1M' lb build"
require_text "$build" '"${soc_firmware_dpkgopts[@]}" \'
require_text "$build" '} > config/includes.chroot_before_packages/etc/dpkg/dpkg.cfg.d/youeye-installer-firmware'
for exclude in "'/usr/lib/firmware/ath11k/IPQ*'" "'/usr/lib/firmware/mediatek/mt798*'" "'qca/*'" "'rtl_bt/*'" "'intel/ibt-*'"; do
    require_text "$build" "$exclude"
done
require_text "$build" 'xorriso -osirrox on -indev "$live_iso" -extract / "$hybrid_tree" >"$extract_log" 2>&1 || extract_status=$?'
require_text "$build" 'tail -n 30 -- "$extract_log" >&2'
require_text "$build" '-d - "$image" || pipe_status=("${PIPESTATUS[@]}")'
# The container base: pinned, fetched and checked by fetch-container-base.sh, in
# the System image only.
jq -e '.schema == "youeye.container-base.v1" and (.product | test("^debian:(bookworm|trixie):amd64:default$"))
    and (.fingerprint | test("^[0-9a-f]{64}$"))
    and ([.files["incus.tar.xz", "root.squashfs"] | .sha256 | test("^[0-9a-f]{64}$")] | all)' \
    "$root/appliance/container-base.json" >/dev/null || fail 'appliance/container-base.json is not a valid pin'
require_text "$build" '"$script_dir/fetch-container-base.sh" --into "$container_base_dir"'
require_text "$build" 'container_base_dir="$rootfs/usr/share/youeye/container-base"'
require_text "$build" 'rm -rf -- "$rootfs/usr/share/youeye/container-base"'
require_text "$build" ',squashfs-tools,'
bash "$root/appliance/build/fetch_container_base_test.sh" >/dev/null
require_text "$entrypoint" 'export BUILD_INPUTS_PATH="$YOUEYE_BUILD_INPUTS"'
for retired in APPLIANCE_BUILD_MODE APPLIANCE_SIGNING_KEY_FILE APPLIANCE_SIGNING_PUBLIC_KEY_FILE APPLIANCE_TRUST_CLASS RELEASE_LOCK_PATH embed-public-trust 'appliance-development' 'openssl pkey' sbom.spdx.json provenance.json SHA256SUMS 'trust:{'; do
    if grep -Fq -- "$retired" "$build" "$entrypoint"; then
        fail "retired signing or release-lock input remains: $retired"
    fi
done

for removed in SPINE_VERSION SPINE_TAG SPINE_COMMIT SPINE_SOURCE_DATE_EPOCH SPINE_SHA256 CP_VERSION CP_TAG CP_COMMIT CP_SHA256 UI_VERSION UI_TAG UI_COMMIT UI_SHA256 MARKET_SOURCE MARKET_SOURCE_COMMIT; do
    if grep -Fq "\${$removed:-" "$build"; then
        fail "release identity still has an independent environment default: $removed"
    fi
done

for text in \
    'YOUEYE_SOURCE_TREE must provide the exact source tree when Git metadata is absent.' \
    'SOURCE_DATE_EPOCH must be a positive integer when Git metadata is absent.' \
    'Appliance build must emit exactly eleven regular files' \
    'components.spine.source_tree must be the exact Spine source tree.' \
    'components.spine.source_date_epoch must be the exact Spine source epoch.' \
    'components.spine.artifact_sha256 must be the exact Spine binary SHA-256.' \
    'Embedded Spine binary does not match the exact released Spine asset.' \
    'components.control_panel.source_tree must be the exact Control Panel source tree.' \
    'components.control_panel.artifact_sha256 must be the exact Control Panel cp-standalone.tar SHA-256.' \
    'components.ui.source_tree must be the exact UI source tree.' \
    'components.ui.artifact_sha256 must be the exact UI ui-standalone.tar SHA-256.'; do
    require_text "$build" "$text"
done

for retired in release_source release_branch market_source release_channels youeye-seed-market; do
    if grep -Fq "$retired" "$build"; then
        fail "the image must stay host- and channel-neutral; found $retired"
    fi
done
require_text "$build" 'spine_sha256 != "$spine_expected_sha256"'
# Built files name the line and the tree, never the build name. The
# seed Spine rebuilt here must equal the Spine artifact byte for byte, so both
# builds use the same ldflags: the line, the build date and the tree.
for text in 'spine_version="$line"' 'cp_version="$line"' 'ui_version="$line"' 'image_version="${YOUEYE_VERSION:-}"' \
    'cmd.Version=$spine_version' 'cmd.SourceTree=$spine_tree'; do
    require_text "$build" "$text"
done
for text in 'version="$YOUEYE_LINE"' 'cmd.Version=$version' 'cmd.SourceTree=$YOUEYE_SOURCE_TREE'; do
    require_text "$root/.youeye/build/spine" "$text"
done
for retired in "input_value '.version'" "input_value '.minimum_current_version'" '.components.spine.version' \
    '.components.control_panel.version' '.components.ui.version'; do
    if grep -Fq -- "$retired" "$build"; then
        fail "the image build reads a version from its build inputs: $retired"
    fi
done
require_text "$build" '@$spine_source_date_epoch'

require_text "$build" 'lb clean || true'
if grep -Fq 'lb clean --purge' "$build"; then
    fail 'live-build retry must preserve its config tree'
fi
if ! grep -Fq $'lb clean || true\n        configure_live_build' "$build"; then
    fail 'live-build retry must restore its config-stage marker'
fi

# The live ISO launcher (silent, graphical or text installer) is a tested script of its own.
live_installer="$root/appliance/live/youeye-live-installer"
require_text "$build" 'install -m 0755 "$source_dir/appliance/live/youeye-live-installer" config/includes.chroot/usr/local/libexec/youeye-live-installer'
if grep -Fq "youeye-live-installer <<'EOF'" "$build"; then
    fail 'the live installer launcher must come from appliance/live, not a second inline copy'
fi
# The installers must turn the machine off when they return, not leave a blank console.
[[ "$(tail -n 4 "$live_installer")" == *$'    power_off\n}\n\nmain "$@"' ]] ||
    fail 'live installer must power off after the interactive installer exits'
for text in 'chvt 1' 'tee "$serial"' 'sleep 2' 'serve --listen "$listen"' 'cage -s -- cog -P wl "$url"' 'youeye.text=1' \
    '"$installer" install || true' 'listen=127.0.0.1:8090'; do
    require_text "$live_installer" "$text"
done
bash "$root/appliance/live/youeye-live-installer_test.sh"
# GRUB on the installer ISO: graphical by default, text mode on request.
grub_menu="$(awk '/grub-pc\/grub.cfg <</ { capture=1; next } capture && /^EOF$/ { exit } capture' "$build")"
grep -Fq 'menuentry "Install YouEye" --hotkey=i {' <<<"$grub_menu" || fail 'GRUB lacks the Install YouEye entry'
grep -Fq 'menuentry "Install YouEye (text mode)" --hotkey=t {' <<<"$grub_menu" || fail 'GRUB lacks the text-mode entry'
grep -Fq '@APPEND_LIVE@ youeye.text=1' <<<"$grub_menu" || fail 'the text-mode entry must add youeye.text=1'
grep -Fq 'source /boot/grub/config.cfg' <<<"$grub_menu" || fail 'GRUB must keep the gfxterm theme configuration'
[[ "$(grep -m1 -o 'menuentry "[^"]*"' <<<"$grub_menu")" == 'menuentry "Install YouEye"' ]] ||
    fail 'Install YouEye must be the default (first) GRUB entry'
if grep -q 'LINUX_LIVE' <<<"$grub_menu"; then
    fail 'live-build deletes LINUX_LIVE lines; the menu must not use them'
fi
live_packages="$(awk '/youeye.list.chroot.*<</ { capture=1; next } capture && /^EOF$/ { exit } capture' "$build")"
# The graphical installer: cog on DRM with WPE and Mesa, plus GPU firmware (non-free-firmware), listed explicitly.
# WebKit's renderer crash-loops without libGLESv2 (libgles2), leaving a black screen.
for package in cage cog libwpewebkit-2.0-1 libegl1 libgles2 libegl-mesa0 libgbm1 mesa-libgallium fonts-dejavu-core \
    firmware-amd-graphics firmware-intel-graphics firmware-misc-nonfree firmware-nvidia-graphics; do
    grep -qx "$package" <<<"$live_packages" || fail "live installer is missing $package"
done
# cog 0.18.4 drops mouse clicks: the installer system installs Debian's 0.18.5-1, checked by sha256, and refuses
# to build without it.
require_text "$build" 'cog_deb=cog_0.18.5-1_amd64.deb'
require_text "$build" 'cog_deb_sha256=4d5a76480e2449185fd6b7dad88f0337f93882327b02d6e517ebf9d6b93a4f2b'
require_text "$build" 'sha256sum --check --status'
require_text "$build" 'config/hooks/normal/0600-youeye-cog-buttons.hook.chroot'
require_text "$build" "Refusing installer system without cog 0.18.5-1"
require_text "$build" '--archive-areas "$debian_components"'
require_text "$build" "debian_components='main contrib non-free-firmware'"
require_text "$build" '--firmware-chroot false'
grep -qx 'systemd-boot-tools' <<<"$live_packages" || fail 'live installer is missing systemd-boot-tools'
grep -qx 'systemd-boot-efi-amd64-signed' <<<"$live_packages" || fail 'live installer is missing the signed systemd-boot EFI binary'
grep -qx 'parted' <<<"$live_packages" || fail 'live installer is missing partprobe from parted'
if grep -qx 'systemd-boot' <<<"$live_packages"; then
    fail 'live installer must not install the stateful systemd-boot integration metapackage'
fi

for text in \
    'mmdebstrap' \
    '--extract-hook=' \
    'sign_file="/usr/lib/youeye/no-module-signing"' \
    'Refusing nondeterministic DKMS MOK material' \
    'modinfo -F signer' \
    'trixie-backports incus-base' \
    '6G YE-SYSTEM-IMAGE' \
    '4G YE-RECOVERY-IMG' \
    'system-root.img.zst' \
    'internal-recovery.img.zst' \
    'system-a.efi' \
	'system-b.efi' \
	'youeye-system-updater-linux-amd64' \
	'recovery.efi' \
	'youeye.appliance.manifest.v1' \
	'youeye.system-update.v1' \
	'system-update-manifest.json' \
	'install -m 0644 "$build_inputs" "$artifacts/build-inputs.json"' \
	'cp -a "$artifacts/." config/includes.binary/appliance/' \
	'preserve_state:true,preserve_data:true,preserve_recovery:true' \
	'artifact_kind:$artifact_kind,supported_actions:["recovery","image-update"]' \
    'spine:{version:$spine_version,source_tree:$spine_tree,artifact_sha256:$spine_sha256}' \
	'disk_layout:{version:1,target_min_gib:32' \
    'state_schema_min:1,state_schema_max:1,data_schema_min:1,data_schema_max:1' \
    'kernel_compatibility:">=6.12",zfs_compatibility:">=2.3",zfs_feature_profile:"openzfs-2.2"' \
    'incus_compatibility:">=7.0",recovery_version:"1"' \
    'live-build' \
    'iso-hybrid' \
    '--gpt_disk_guid "$iso_disk_guid"' \
    '-efi-boot-part --efi-boot-image' \
    '-report_system_area plain' \
    "^GPT[[:space:]]*:[[:space:]]+N[[:space:]]+Info$" \
    '-report_el_torito plain' \
    'protective MBR' \
    'systemd-boot-tools' \
    'systemd-boot-efi-amd64-signed' \
    'config/bootloaders/grub-pc/config.cfg' \
    '9999-youeye-reproducible-cache.hook.chroot' \
	'99youeye-no-binary-cache' \
	'DHCP=ipv4' \
	'L+! /etc/resolv.conf - - - - ../run/systemd/resolve/stub-resolv.conf' \
	'IPv6AcceptRA=no' \
	'LinkLocalAddressing=ipv4' \
	'60-youeye-appliance-ipv4-only.conf' \
	'net.ipv6.conf.all.disable_ipv6=1' \
	'60-youeye-incus-listener.conf' \
	'net.ipv4.ip_nonlocal_bind=1' \
	'precedence ::ffff:0:0/96  100' \
    'Dir::Cache::pkgcache "";' \
    'Dir::Cache::srcpkgcache "";' \
    'rm -f /var/cache/apt/pkgcache.bin /var/cache/apt/srcpkgcache.bin' \
    'set timeout=5' \
    'Restart=no' \
    'StandardError=journal' \
    '--sort=name' \
    '-O ^orphan_file' \
    'hash_seed=$uuid' \
    '-d - "$image"' \
    'e2fsck -fyD' \
    'set_current_time @' \
    'work_key="$(printf '\''%s'\'' "$work_dir" | sha256sum | cut -c1-16)"' \
    'live_dir="/var/tmp/youeye-appliance-live-${source_tree:0:12}-${work_key}"' \
    'LIVE_BUILD_ATTEMPTS must be a positive integer.' \
    'live-build attempt %d/%d failed; cleaning and retrying.' \
    'lb clean || true' \
    'configure_live_build' \
    '--cache-indices true' \
    'prime_live_build_indices' \
    'cache/indices.bootstrap' \
    'live-build bootstrap did not provide signed package indices.' \
    'Acquire::http::Pipeline-Depth=0' \
    'Acquire::http::Timeout=30' \
    'Acquire::http::Proxy=$live_build_apt_proxy' \
    'mmdebstrap_proxy_options+=(--aptopt="Acquire::http::Proxy \"$live_build_apt_proxy\"")' \
    'snapshot_url="http://snapshot.debian.org/archive/debian/$snapshot"' \
    'Acquire::https::Timeout=30' \
    'live_snapshot_url="http://snapshot.debian.org/archive/debian/$snapshot"' \
    'security_url="https://snapshot.debian.org/archive/debian-security/$snapshot"' \
    'security_url="http://snapshot.debian.org/archive/debian-security/$snapshot"' \
    'live_security_url="http://snapshot.debian.org/archive/debian-security/$snapshot"' \
    '"deb [check-valid-until=no] $snapshot_url trixie $debian_components"' \
    '"deb [check-valid-until=no] $snapshot_url trixie-updates $debian_components"' \
    '"deb [check-valid-until=no] $security_url trixie-security $debian_components"' \
    '--customize-hook="$root_upgrade_check"' \
    'Refusing appliance root with packages older than its pinned suites offer.' \
    '--security true --updates true --backports false' \
    '--mirror-chroot-security "$live_security_url" --mirror-binary-security "$live_security_url"' \
    'trixie-updates %s\ndeb [signed-by=%s] %s trixie-security %s' \
    'live-build package indices lack trixie-updates or trixie-security.' \
    'cat > config/hooks/normal/0500-youeye-pinned-suites-upgrade.hook.chroot <<EOF' \
    'apt-get $live_apt_options -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade --with-new-pkgs' \
    'Refusing installer system with packages older than its pinned suites offer.' \
    '== Debian packages in the System image (snapshot %s) ==' \
    '== end of Debian packages ==' \
    'install -D -m 0644 "$work_dir/debian-packages.tsv" "$package_list"' \
    'live-build failed after %d attempt(s).' \
    "trap 'exit 129' HUP" \
    'for suffix in dev/pts dev/shm dev/mqueue dev/hugepages proc/sys/fs/binfmt_misc proc sys run dev' \
    'if mountpoint -q "$target"' \
    'umount -- "$target" || true' \
    'After=systemd-udev-settle.service getty@tty1.service serial-getty@ttyS0.service' \
    'Conflicts=getty@tty1.service serial-getty@ttyS0.service'; do
    require_text "$build" "$text"
done

if grep -Fq 'console=tty0' "$build" || grep -Fq 'systemd.show_status=yes' "$build"; then
    fail 'interactive installer and Recovery VTs must not receive routine kernel/systemd chatter'
fi

require_text "$build" 'youeye-installer-linux-amd64'
require_text "$build" "--iso-application 'YouEye Installer'"
require_text "$build" 'Description=YouEye Installer'
require_text "$build" "-A 'YouEye Installer'"
if grep -Fq 'YouEye Appliance Installer' "$build"; then
    fail 'user-facing ISO and service metadata must use the unified YouEye Installer name'
fi

require_text "$build" 'systemd-analyze --root="$rootfs" verify multi-user.target youeye-console-status.service'
require_text "$build" "grep -Eq 'ordering cycle|deleted to break ordering cycle'"
require_text "$build" 'Refusing appliance image with a systemd ordering cycle.'

if grep -Fq 'mount -o loop "$image"' "$build" || grep -Fq 'rsync -aHAX --numeric-ids "$rootfs/"' "$build"; then
    fail 'root images must be populated offline rather than through kernel ext4 allocation'
fi

if grep -Fq 'Restart=on-failure' "$build"; then
    fail 'failed live installs must remain stopped for inspection'
fi

require_text "$root/spine/internal/boot/scripts/first-deploy.sh" 'deploy --resume'
require_text "$root/spine/internal/boot/scripts/first-deploy.sh" 'incus list youeye-control'
require_text "$root/spine/internal/boot/scripts/first-deploy.sh" 'Continuing an interrupted Server interface transaction'
require_text "$root/spine/internal/boot/scripts/first-deploy.sh" 'needs_attention'
require_text "$root/spine/internal/boot/scripts/first-deploy.sh" 'appliance health --profile=operational --json'
require_text "$root/spine/internal/boot/scripts/first-deploy.sh" 'youeye.installer.progress.v1'
require_text "$root/spine/internal/boot/scripts/first-deploy.sh" 'update system converge'
require_text "$root/spine/internal/boot/scripts/first-deploy.sh" 'YOUEYE_FIRST_DEPLOY_PROGRESS_PATH'
require_text "$root/spine/internal/boot/scripts/network.sh" 'youeye.bootstrap-network.v1'
require_text "$root/spine/internal/boot/scripts/network.sh" 'previous network configuration was restored'
require_text "$root/spine/internal/boot/scripts/first-deploy.sh" '$setup_gate open'
require_text "$root/appliance/systemd/youeye-setup-gate.service" 'Before=incus.service incus-startup.service youeye.service youeye-first-deploy.service'
require_text "$root/appliance/systemd/youeye-setup-gate.service" 'ExecStart=/usr/local/bin/youeye boot setup-gate close'
require_text "$root/spine/internal/boot/scripts/setup-gate.sh" 'fib daddr type local tcp dport 80 redirect to :47080'
require_text "$root/spine/internal/boot/scripts/setup-gate.sh" 'fib daddr type local tcp dport 443 redirect to :47443'
require_text "$root/appliance/systemd/youeye-setup-page.service" 'ExecStart=/usr/local/bin/youeye boot setup-page'
require_text "$root/appliance/systemd/youeye-setup-page.service" 'ConditionPathExists=!/var/lib/youeye-state/first-deploy/complete'
require_text "$root/appliance/systemd/youeye-mdns.service" 'ExecStart=/usr/local/bin/youeye mdns run'
require_text "$root/appliance/systemd/resolved.conf.d/20-youeye-appliance.conf" 'MulticastDNS=no'
require_text "$root/appliance/systemd/resolved.conf.d/20-youeye-appliance.conf" 'LLMNR=no'
require_text "$build" 'qemu-guest-agent,avahi-daemon,avahi-utils'
require_text "$build" 'youeye-setup-page.service youeye-mdns.service youeye.service'
require_text "$build" 'avahi-daemon.service avahi-daemon.socket'
require_text "$build" 'ln -s /run/youeye/avahi-services'
require_text "$root/appliance/initramfs/youeye-state" '/root/etc/machine-id'
require_text "$root/appliance/initramfs/youeye-state" '/root/etc/hostid'
require_text "$root/appliance/initramfs/youeye-state" '/root/etc/ssh'
require_text "$root/appliance/initramfs/youeye-state" '"$state_root/root" /root/root'
require_text "$root/appliance/initramfs/youeye-state" '/root/var/lib/systemd'
require_text "$root/appliance/initramfs/youeye-state" '/root/var/log'
# Console access: Spine builds the account files at boot; State's shadow is no
# longer bound over the image's (a newer image's system users must arrive).
if grep -Fq '/root/etc/shadow' "$root/appliance/initramfs/youeye-state"; then
    fail 'the initramfs must not bind a persistent shadow over the image'
fi
require_text "$build" 'youeye-console-access.service'
require_text "$build" 'getty@tty2.service'
require_text "$build" 'usr/lib/youeye/etc-base'
require_text "$build" '%youeye-admins ALL=(ALL:ALL) ALL'
require_text "$build" 'openssh-server,login,sudo,'
require_text "$build" 'youeye-development-overlay.service'
require_text "$root/appliance/systemd/youeye-console-access.service" 'ExecStart=/usr/local/bin/youeye console apply'
require_text "$root/appliance/systemd/youeye-console-access.service" 'Before=ssh.service getty@tty2.service'
require_text "$build" 'youeye-console-serial.service'
require_text "$root/appliance/systemd/youeye-console-status.service" 'youeye-installer console --console-kind physical'
# The box's own screen: the eye in the boot image, in the initramfs and from
# sysinit on; the text console is its fallback, never started beside it.
screen_unit="$root/appliance/systemd/youeye-screen.service"
for text in \
    'ExecStart=/usr/local/bin/youeye-installer screen' \
    'WantedBy=sysinit.target' \
    'DefaultDependencies=no' \
    'Conflicts=shutdown.target getty@tty1.service youeye-console-status.service' \
    'After=getty@tty1.service youeye-console-status.service' \
    'ConditionKernelCommandLine=!systemd.unit=youeye-recovery.target' \
    'IgnoreOnIsolate=yes' \
    'OnFailure=youeye-console-status.service' \
    'StartLimitBurst=3' \
    'RestartMode=direct' \
    'RestartPreventExitStatus=3'; do
    require_text "$screen_unit" "$text"
done
if grep -Eq '^(TTYReset|TTYVTDisallocate|TTYVHangup)=' "$screen_unit"; then
    fail 'youeye-screen.service must not clear the eye that is already on the screen'
fi
if grep -Fq '[Install]' "$root/appliance/systemd/youeye-console-status.service"; then
    fail 'the text console starts only in place of the box screen'
fi
if [[ -n $(grep -Rl --exclude=youeye-screen.service --exclude=youeye-console-status.service -- 'youeye-screen.service' "$root/appliance/systemd") ]]; then
    fail 'nothing may wait for the box screen'
fi
require_text "$build" 'youeye-appliance-bless.service youeye-screen.service youeye-console-serial.service >/dev/null'
require_text "$build" 'disable getty@tty1.service'
require_text "$build" './cmd/youeye-splash'
require_text "$build" '"$rootfs/usr/lib/youeye/youeye-splash"'
require_text "$build" '"$rootfs/etc/initramfs-tools/hooks/youeye-splash"'
require_text "$build" '"$rootfs/etc/initramfs-tools/scripts/init-top/youeye-splash"'
require_text "$build" '"$rootfs/etc/initramfs-tools/scripts/panic/youeye-splash"'
require_text "$build" 'for splash_file in usr/lib/youeye/youeye-splash scripts/init-top/youeye-splash scripts/panic/youeye-splash; do'
require_text "$build" '"$bin_dir/youeye-splash" --bmp "$work_dir/splash.bmp"'
require_text "$build" '--splash="$work_dir/splash.bmp"'
require_text "$root/appliance/initramfs/youeye-splash-hook" 'copy_exec /usr/lib/youeye/youeye-splash'
if grep -Eq '^[[:space:]]*panic ' <(grep -v 'panic "\$1"' "$root/appliance/initramfs/youeye-state"); then
    fail 'youeye-state must leave its reason for the screen before it stops the start'
fi
# A box without a screen, or without the program, still starts.
for script in youeye-splash youeye-splash-failed; do
    sh "$root/appliance/initramfs/$script" || fail "$script must never stop the start"
    [[ -z $(sh "$root/appliance/initramfs/$script" prereqs) ]] || fail "$script must need nothing"
done
require_text "$root/appliance/systemd/youeye-console-serial.service" 'youeye-installer console --console-kind serial'
require_text "$root/appliance/systemd/youeye-appliance-storage.service" 'Before=incus.socket incus-user.socket incus.service youeye.service'
require_text "$root/appliance/systemd/youeye-appliance-storage.service" 'DefaultDependencies=no'
require_text "$root/appliance/systemd/youeye-appliance-storage.service" 'After=youeye-appliance-state.service local-fs.target'
if grep -Fq 'Wants=incus.socket incus-user.socket' "$root/appliance/systemd/youeye-appliance-storage.service"; then
    fail 'storage must not pull early Incus sockets into the sockets.target ordering cycle'
fi
require_text "$root/appliance/systemd/youeye-recovery-apply.service" 'DefaultDependencies=no'
require_text "$root/appliance/systemd/youeye-appliance-incus-sockets.service" 'Requires=youeye-appliance-storage.service youeye-recovery-apply.service incus.socket incus-user.socket'
require_text "$root/appliance/systemd/youeye-appliance-incus-sockets.service" 'After=youeye-appliance-storage.service youeye-recovery-apply.service incus.socket incus-user.socket'
require_text "$root/appliance/systemd/youeye-appliance-incus-sockets.service" 'Before=youeye.service youeye-first-deploy.service'
# incus.service is up once incusd answers; waiting for its autostart too outlasted the bound on boxes with apps.
require_text "$root/appliance/systemd/incus.service.d/youeye-appliance.conf" 'ExecStartPost=/usr/local/libexec/youeye-incus-wait answering 60'
if grep -Fq 'incusd waitready' "$root/appliance/systemd/incus.service.d/youeye-appliance.conf"; then
    fail 'incus.service must not wait for every autostart instance (incusd waitready)'
fi
require_text "$build" 'install -D -m 0755 "$source_dir/appliance/scripts/youeye-incus-wait" "$rootfs/usr/local/libexec/youeye-incus-wait"'
# A restart stops every container, also one asked for while the box starts: youeye-incus-stop.service is up before the
# daemon and stops after it. Its limit and the other two are the limit of the whole stop, four minutes.
require_text "$build" 'install -D -m 0755 "$source_dir/appliance/scripts/youeye-incus-stop" "$rootfs/usr/local/libexec/youeye-incus-stop"'
require_text "$build" 'youeye-appliance-incus-sockets.service youeye-incus-stop.service'
require_text "$root/appliance/systemd/incus.service.d/youeye-appliance.conf" 'Wants=youeye-incus-stop.service'
require_text "$root/appliance/systemd/incus.service.d/youeye-appliance.conf" 'TimeoutStopSec=10s'
require_text "$root/appliance/systemd/youeye-incus-stop.service" 'Before=incus.service'
require_text "$root/appliance/systemd/youeye-incus-stop.service" 'RemainAfterExit=yes'
require_text "$root/appliance/systemd/youeye-incus-stop.service" 'RefuseManualStop=yes'
require_text "$root/appliance/systemd/youeye-incus-stop.service" 'ExecStop=/usr/local/libexec/youeye-incus-stop rest 40'
require_text "$root/appliance/systemd/incus-startup.service.d/youeye-dependency.conf" 'ExecStop=/usr/local/libexec/youeye-incus-stop ask'
require_text "$root/appliance/systemd/incus-startup.service.d/youeye-dependency.conf" 'TimeoutStopSec=180s'
# resume --boot waits for the daemon's readiness in its own process (the watchdog counts `update core` processes).
if grep -Fq 'ExecStartPre=' "$root/appliance/systemd/youeye-core-update.service"; then
    fail 'youeye-core-update.service must wait for Incus inside update core resume --boot, not in a step before it'
fi
require_text "$root/appliance/systemd/incus.service.d/youeye-appliance.conf" 'TimeoutStartSec=90s'
require_text "$root/appliance/systemd/incus.service.d/youeye-appliance.conf" 'RestartSec=2s'
require_text "$root/appliance/systemd/youeye-core-update.service" 'Requires=youeye-appliance-storage.service youeye-appliance-incus-sockets.service incus.service'
require_text "$root/appliance/systemd/youeye-core-update.service" 'After=network-online.target youeye-appliance-storage.service youeye-appliance-incus-sockets.service incus.service youeye.service youeye-first-deploy.service'
require_text "$root/appliance/systemd/youeye.service" 'Requires=youeye-appliance-storage.service youeye-appliance-incus-sockets.service'
require_text "$root/appliance/systemd/youeye-first-deploy.service" 'Requires=youeye-appliance-storage.service youeye-appliance-incus-sockets.service'
require_text "$root/appliance/systemd/youeye-first-deploy.service" 'Wants=network-online.target youeye.service'
require_text "$root/appliance/systemd/youeye-first-deploy.service" 'StartLimitBurst=8'
require_text "$root/appliance/systemd/youeye-first-deploy.service" 'TimeoutStartSec=infinity'
require_text "$root/appliance/systemd/youeye-console-status.service" 'Conflicts=getty@tty1.service serial-getty@ttyS0.service youeye-screen.service'
require_text "$root/appliance/build/build-appliance.sh" 'openssh-server,login,sudo,ca-certificates'
require_text "$root/appliance/build/build-appliance.sh" 'PasswordAuthentication no'
require_text "$root/appliance/build/build-appliance.sh" 'KbdInteractiveAuthentication no'
require_text "$root/appliance/build/build-appliance.sh" 'PermitRootLogin prohibit-password'
require_text "$root/appliance/build/build-appliance.sh" 'PubkeyAcceptedAlgorithms -ssh-rsa'
require_text "$root/appliance/build/build-appliance.sh" 'passwd -l root'
require_text "$root/appliance/systemd/youeye-appliance-ssh-keys.service" 'Requires=youeye-appliance-state.service'
require_text "$root/appliance/systemd/youeye-appliance-ssh-keys.service" 'Before=ssh.service'
require_text "$root/appliance/systemd/youeye-appliance-ssh-keys.service" 'youeye appliance ssh-key reconcile'
if grep -Fq 'Requires=youeye-appliance-storage.service youeye.service' "$root/appliance/systemd/youeye-first-deploy.service"; then
    fail 'first deployment must survive the intentional youeye.service restart'
fi
require_text "$root/appliance/systemd/youeye-appliance-bless.service" 'Wants=network-online.target incus.service incus-startup.service youeye.service'
require_text "$root/appliance/systemd/youeye-appliance-bless.service" 'After=network-online.target youeye-appliance-storage.service youeye-appliance-incus-sockets.service youeye.service youeye-first-deploy.service'
if grep -Eq '^After=.*incus\.(service|socket)' "$root/appliance/systemd/youeye-appliance-bless.service"; then
    fail 'boot blessing must not wait behind a wedged Incus start or stop job'
fi
require_text "$root/appliance/systemd/youeye-appliance-bless.service" 'ExecStart=/usr/local/bin/youeye boot bless'
require_text "$root/appliance/systemd/youeye-appliance-bless.service" 'StartLimitIntervalSec=180'
require_text "$root/appliance/systemd/youeye-appliance-bless.service" 'StartLimitBurst=36'
require_text "$root/appliance/systemd/youeye-appliance-bless.service" 'Restart=on-failure'
require_text "$root/appliance/systemd/youeye-appliance-bless.service" 'RestartSec=5s'
require_text "$root/spine/internal/boot/scripts/bless.sh" "-name 'LoaderBootCountPath-*'"
require_text "$root/spine/internal/boot/scripts/bless.sh" 'appliance health --profile=operational --json'
require_text "$root/spine/internal/boot/scripts/bless.sh" 'first-deploy/complete'
require_text "$root/spine/internal/boot/scripts/bless.sh" '/usr/lib/systemd/systemd-bless-boot'
require_text "$root/spine/internal/boot/scripts/bless.sh" '"$bless_boot_bin" good'
require_text "$root/spine/internal/boot/scripts/bless.sh" 'youeye.appliance.boot-bless.v1'
require_text "$root/appliance/systemd/journald.conf.d/20-youeye-appliance.conf" 'SystemMaxUse=256M'
# Neither the box nor its installer sleeps.
for setting in HandleLidSwitch HandleLidSwitchExternalPower HandleLidSwitchDocked HandleSuspendKey HandleHibernateKey; do
    grep -Fxq "$setting=ignore" "$root/appliance/systemd/logind.conf.d/20-youeye-appliance.conf" || fail "logind does not ignore $setting"
done
for setting in AllowSuspend AllowHibernation AllowSuspendThenHibernate AllowHybridSleep; do
    grep -Fxq "$setting=no" "$root/appliance/systemd/sleep.conf.d/20-youeye-appliance.conf" || fail "the box allows $setting"
done
for name in logind sleep; do
    for target in '"$rootfs/usr/lib/systemd' 'config/includes.chroot/usr/lib/systemd'; do
        require_text "$build" "install -D -m 0644 \"\$source_dir/appliance/systemd/$name.conf.d/20-youeye-appliance.conf\" $target/$name.conf.d/20-youeye-appliance.conf"
    done
done
for file in "$root/appliance/scripts/youeye-recovery" "$root/spine/internal/boot/scripts/network.sh"; do
    if grep -Fq 'openssl pkey' "$file"; then
        fail "release signature verification remains in $file"
    fi
done
require_text "$build" '"$rootfs/efi"'
require_text "$build" 'disable incus.socket incus-user.socket'
require_text "$build" 'systemd-bless-boot.service'
require_text "$build" 'apt-daily.service apt-daily-upgrade.service'
require_text "$build" 'tmpfs /var/cache tmpfs nodev,nosuid,mode=0755,size=512M'
require_text "$build" 'var/lib/youeye/config/config.yaml'
require_text "$root/appliance/systemd/youeye-recovery.target" 'Wants=youeye-recovery.service'
require_text "$root/appliance/systemd/youeye-recovery.service" 'ExecStart=/usr/local/libexec/youeye-recovery-console'
require_text "$build" 'youeye-recovery-apply.service'
require_text "$build" 'youeye-recovery-apply'
require_text "$build" 'appliance/scripts/youeye-recovery-console'
require_text "$build" 'usr/lib/youeye/config-seeds'
require_text "$root/appliance/scripts/youeye-recovery-console" '/usr/local/libexec/youeye-recovery 2>&1 | tee /dev/ttyS0'
require_text "$root/appliance/scripts/youeye-recovery" "printf 'YOUEYE_RECOVERY_CONSOLE_READY\\n' > /dev/ttyS0"
require_text "$root/appliance/scripts/youeye-recovery" 'verify_boot_asset system-a-uki'
require_text "$root/appliance/scripts/youeye-recovery" 'verify_boot_asset system-b-uki'
require_text "$root/appliance/scripts/youeye-recovery" 'verify_boot_asset recovery-uki'
require_text "$root/appliance/scripts/youeye-recovery" 'bootctl --esp-path="$esp_mount" --no-variables install'
require_text "$root/appliance/scripts/youeye-recovery" 'mount -t vfat -o rw,nodev,nosuid,noexec,umask=0077'
require_text "$root/appliance/scripts/youeye-recovery" 'EFI/YouEye/youeye-system-a.efi'
require_text "$root/appliance/scripts/youeye-recovery" 'set-default ""'
require_text "$root/appliance/scripts/youeye-recovery" 'set-oneshot ""'
require_text "$root/appliance/scripts/youeye-recovery" 'set-oneshot "youeye-system-${slot}.conf"'
if grep -Fq 'efi /EFI/Linux/youeye-' "$root/appliance/scripts/youeye-recovery"; then
    fail 'Recovery repair must remove auto-discovered Type #2 YouEye UKIs from /EFI/Linux'
fi
if grep -Eq '^default[[:space:]]+youeye-system-' "$root/appliance/scripts/youeye-recovery"; then
    fail 'Recovery repair must not force an exhausted normal slot as default'
fi
if grep -Fq 'set-oneshot "youeye-system-${slot}*.conf"' "$root/appliance/scripts/youeye-recovery"; then
    fail 'Recovery slot selection must use systemd-boot stable Type #1 IDs'
fi

if grep -Eq -- '--appliance-(root-payload|internal-recovery|uki|kernel|initrd)' "$root/installer/internal/installer/options.go"; then
    fail 'unsigned appliance artifact override flag remains in the CLI'
fi

bash "$root/spine/internal/boot/scripts/bless_test.sh"
bash "$root/appliance/scripts/youeye-incus-wait_test.sh"
bash "$root/appliance/scripts/youeye-incus-stop_test.sh"
bash "$root/appliance/scripts/youeye-apply-development-overlay_test.sh"
bash "$root/spine/internal/boot/scripts/setup-gate_test.sh"
bash "$root/spine/internal/boot/scripts/first-deploy_test.sh"
bash "$root/spine/internal/boot/scripts/network_test.sh"
# Boot orchestration ships with Spine (`youeye boot …`), not in the image.
require_text "$root/appliance/systemd/youeye-first-deploy.service" 'ExecStart=/usr/local/bin/youeye boot first-deploy'
for moved in youeye-first-deploy youeye-bootstrap-network youeye-appliance-bless youeye-setup-gate; do
    if grep -Fq "libexec/$moved" "$build"; then
        fail "$moved must ship with Spine, not the image"
    fi
done
bash "$root/appliance/scripts/youeye-recovery_test.sh"
bash "$root/appliance/scripts/youeye-recovery-apply_test.sh"
for retired in "$root/installer/scripts/proxmox.sh" "$root/installer/scripts/proxmox_bootstrap_test.sh"; do
	[[ ! -e $retired ]] || fail "retired Installer compatibility entry point remains: $retired"
done

# The snapshot bump (offline parts): dpkg's version order, the recipe's
# timestamp, and a timestamp that would move the image back is refused.
bump="$root/appliance/build/bump-debian-snapshot"
[[ -x $bump ]] || fail 'appliance/build/bump-debian-snapshot must be executable'
jq -er '.debian_snapshot | test("^[0-9]{8}T[0-9]{6}Z$")' "$root/appliance/recipe.json" >/dev/null ||
    fail 'appliance/recipe.json debian_snapshot must be a snapshot timestamp'
python3 -I - "$bump" <<'PY' || fail 'bump-debian-snapshot version order differs from dpkg'
import sys
source = open(sys.argv[1]).read()
scope = {"__file__": sys.argv[1], "__name__": "bump_test"}
exec(compile(source, sys.argv[1], "exec"), scope)
compare = scope["compare"]
ordered = ["1.0~rc1", "1.0", "1.0-1~bpo13+1", "1.0-1", "1.0-1+deb13u1", "1.0a", "1.0.1", "6.12.94-1",
           "6.12.118-1", "1:0.9", "1:4.16.0-2+really2.41-5", "1:4.16.0-2+really2.41.5-0+deb13u1"]
for i, a in enumerate(ordered):
    for j, b in enumerate(ordered):
        got = compare(a, b)
        if (got > 0) - (got < 0) != (i > j) - (i < j):
            sys.exit(f"compare({a}, {b}) = {got}")
assert compare("2.41-12+deb13u3", "2.41-12+deb13u3") == 0
PY
if python3 -I "$bump" 20000101T000000Z --dry-run >/dev/null 2>&1; then
    fail 'bump-debian-snapshot must refuse a timestamp older than the pinned one'
fi
if python3 -I "$bump" 2026-12-01 --dry-run >/dev/null 2>&1; then
    fail 'bump-debian-snapshot must refuse a malformed timestamp'
fi
future="$(python3 -I "$bump" 99991231T000000Z --dry-run 2>&1)" && fail 'bump-debian-snapshot must refuse a timestamp in the future'
[[ $future == *'is in the future'* ]] || fail 'bump-debian-snapshot must refuse a timestamp in the future'

printf 'PASS: unified appliance build contract\n'
