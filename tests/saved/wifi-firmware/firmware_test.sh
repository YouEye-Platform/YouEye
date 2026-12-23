#!/usr/bin/env bash
# Checks of appliance/build/build-appliance.sh and its README that the review of the Wi-Fi firmware change asked for.
set -euo pipefail
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
build="$root/appliance/build/build-appliance.sh"
readme="$root/appliance/build/README.md"
failed=0
fail() { printf 'FAIL: %s\n' "$*" >&2; failed=1; }
pass() { printf 'ok: %s\n' "$*"; }

excludes=$(sed -n '/^soc_firmware_excludes=(/,/^)/p' "$build")
# firmware-mediatek links vpu_d.bin and vpu_p.bin to mediatek/mt8173/, which mediatek/mt81* leaves out:
# without these two patterns both links dangle in the System and the live system.
for link in "'/usr/lib/firmware/vpu_[dp].bin'"; do
    if grep -Fq -- "$link" <<<"$excludes"; then pass "excluded with the folder it points into: $link"
    else fail "soc_firmware_excludes leaves $link dangling (it points into mediatek/mt8173)"; fi
done
if grep -Fq "'/usr/lib/firmware/mediatek/mt81*'" <<<"$excludes"; then pass "mediatek/mt81* still excluded"
else fail "mediatek/mt81* is no longer excluded"; fi

# One compression at a time holds about 1.3 GB (measured: 1,335 MB peak); the notes must not say less.
for file in "$build" "$readme"; do
    if grep -q 'about 1\.1 GB' "$file"; then fail "$(basename "$file") still says the compression holds about 1.1 GB"
    elif grep -q 'about 1\.3 GB' "$file"; then pass "$(basename "$file") says about 1.3 GB"
    else fail "$(basename "$file") does not say how much the compression holds"; fi
done
exit "$failed"
