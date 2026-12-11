#!/bin/bash
# Tests fetch-container-base.sh against a local image server (file:// URLs).
set -euo pipefail

script="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/fetch-container-base.sh"
t="$(mktemp -d)"
trap 'rm -rf -- "$t"' EXIT
product=debian:bookworm:amd64:default

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

make_build() {
    local version=$1 release=${product#debian:} meta rootfs combined
    release=${release%%:*}
    local dir="images/debian/$release/amd64/default/$1"
    install -d "$t/server/$dir"
    printf 'meta %s' "$version" > "$t/server/$dir/incus.tar.xz"
    printf 'rootfs %s' "$version" > "$t/server/$dir/rootfs.squashfs"
    meta="$(sha256sum < "$t/server/$dir/incus.tar.xz" | cut -d' ' -f1)"
    rootfs="$(sha256sum < "$t/server/$dir/rootfs.squashfs" | cut -d' ' -f1)"
    combined="$(cat "$t/server/$dir/incus.tar.xz" "$t/server/$dir/rootfs.squashfs" | sha256sum | cut -d' ' -f1)"
    jq --arg p "$product" --arg v "$version" --arg d "$dir" --arg m "$meta" --arg r "$rootfs" --arg c "$combined" \
        --argjson ms "$(stat -c %s "$t/server/$dir/incus.tar.xz")" --argjson rs "$(stat -c %s "$t/server/$dir/rootfs.squashfs")" \
        '.products[$p].versions[$v].items = {
           "incus.tar.xz": {ftype: "incus.tar.xz", path: ($d + "/incus.tar.xz"), sha256: $m, size: $ms, combined_squashfs_sha256: $c},
           "root.squashfs": {ftype: "squashfs", path: ($d + "/rootfs.squashfs"), sha256: $r, size: $rs}}' \
        "$t/index.json" > "$t/index.next"
    mv "$t/index.next" "$t/index.json"
}

publish() { install -d "$t/server/streams/v1"; jq "${1:-.}" "$t/index.json" > "$t/server/streams/v1/images.json"; }

jq -n --arg p "$product" '{products: {($p): {arch: "amd64", versions: {}}}}' > "$t/index.json"
make_build 20990101_05:00
make_build 20990102_05:00
publish
jq --arg p "$product" '.products[$p].versions["20990101_05:00"].items as $i | {
    schema: "youeye.container-base.v1", product: $p, version: "20990101_05:00",
    fingerprint: $i["incus.tar.xz"].combined_squashfs_sha256,
    files: {"incus.tar.xz": ($i["incus.tar.xz"] | {path, sha256, size}), "root.squashfs": ($i["root.squashfs"] | {path, sha256, size})}}' \
    "$t/index.json" > "$t/pin.json"
fingerprint="$(jq -r .fingerprint "$t/pin.json")"
export CONTAINER_BASE_PIN="$t/pin.json" CONTAINER_BASE_SERVER="file://$t/server" CONTAINER_BASE_CACHE="$t/cache"

# First run downloads into the cache and copies the files and the pin.
out="$(bash "$script" --into "$t/into")"
grep -Fq 'downloading root.squashfs' <<<"$out" || fail "first run did not download: $out"
grep -Fqx "container base fingerprint $fingerprint" <<<"$out" || fail "first run did not print the fingerprint: $out"
for file in incus.tar.xz root.squashfs container-base.json; do
    [[ -f $t/into/$file && $(stat -c %a "$t/into/$file") == 444 ]] || fail "--into did not copy $file read-only"
done
cmp -s "$t/pin.json" "$t/into/container-base.json" || fail '--into copied another pin'

# Second run reads the cache only.
out="$(CONTAINER_BASE_SERVER=file:///nonexistent bash "$script")"
grep -Fq 'from the cache' <<<"$out" || fail "second run did not use the cache: $out"
! grep -Fq downloading <<<"$out" || fail "second run downloaded: $out"

# A changed byte in the cache is refused, whatever the server holds.
cp -a "$t/cache" "$t/cache-tampered"
printf X | dd of="$t/cache-tampered/$fingerprint/root.squashfs" bs=1 seek=0 conv=notrunc 2>/dev/null
if out="$(CONTAINER_BASE_CACHE="$t/cache-tampered" bash "$script" --into "$t/into-tampered" 2>&1)"; then
    fail "a mismatched cached file was accepted: $out"
fi
grep -Fq 'refusing the cached file' <<<"$out" || fail "unexpected refusal: $out"
[[ ! -e $t/into-tampered ]] || fail 'a refused run still copied files'

# A download with other bytes than the pin is refused.
cp -a "$t/server" "$t/server-bad"
printf X | dd of="$t/server-bad/images/debian/bookworm/amd64/default/20990101_05:00/rootfs.squashfs" bs=1 seek=0 conv=notrunc 2>/dev/null
if out="$(CONTAINER_BASE_SERVER="file://$t/server-bad" CONTAINER_BASE_CACHE="$t/cache-bad" bash "$script" 2>&1)"; then
    fail "a download with other bytes was accepted: $out"
fi
grep -Fq 'refusing the download' <<<"$out" || fail "unexpected refusal: $out"
[[ ! -e $t/cache-bad/$fingerprint/root.squashfs ]] || fail 'a refused download stayed in the cache'

# A pinned build that is neither cached nor listed: stop and ask for --bump.
publish 'del(.products[].versions["20990101_05:00"])'
if out="$(CONTAINER_BASE_CACHE="$t/cache-empty" bash "$script" 2>&1)"; then
    fail "an unpublished, uncached build was accepted: $out"
fi
grep -Fq 'the pinned container base is no longer published: run fetch-container-base.sh --bump and commit the pin' <<<"$out" ||
    fail "unexpected refusal: $out"

# A missing pin is refused.
if CONTAINER_BASE_PIN="$t/missing.json" bash "$script" >/dev/null 2>&1; then
    fail 'a missing pin was accepted'
fi

# --bump writes the newest listed build into the pin and fills the cache.
bash "$script" --bump > "$t/bump.out"
[[ $(jq -r .version "$t/pin.json") == 20990102_05:00 ]] || fail '--bump did not pin the newest build'
grep -Fq 'pinned build 20990102_05:00 (was 20990101_05:00)' "$t/bump.out" || fail "--bump output: $(cat "$t/bump.out")"
[[ -f $t/cache/$(jq -r .fingerprint "$t/pin.json")/root.squashfs ]] || fail '--bump did not fill the cache'
# ... and never moves back.
publish 'del(.products[].versions["20990102_05:00"])'
make_build 20990101_05:00
publish 'del(.products[].versions["20990102_05:00"])'
if bash "$script" --bump >/dev/null 2>&1; then
    fail '--bump moved the pin back'
fi

# --product moves the pin to another Debian release (its newest build), whatever the old release's builds are.
product=debian:trixie:amd64:default
jq --arg p "$product" '.products[$p] = {arch: "amd64", versions: {}}' "$t/index.json" > "$t/index.next" && mv "$t/index.next" "$t/index.json"
make_build 20981231_05:00
make_build 20990105_05:00
publish
bash "$script" --bump --product "$product" > "$t/bump.out"
[[ $(jq -r .product "$t/pin.json") == "$product" && $(jq -r .version "$t/pin.json") == 20990105_05:00 ]] ||
    fail "--bump --product did not pin the newest trixie build: $(cat "$t/pin.json")"
grep -Fq 'moving the pin from debian:bookworm:amd64:default to debian:trixie:amd64:default' "$t/bump.out" ||
    fail "--bump --product output: $(cat "$t/bump.out")"
out="$(bash "$script" --into "$t/into-trixie")"
cmp -s "$t/pin.json" "$t/into-trixie/container-base.json" || fail '--into copied another pin after the move'
# A product Spine does not accept is refused, as an argument and in the pin.
if out="$(bash "$script" --bump --product debian:sid:amd64:default 2>&1)"; then
    fail "an unaccepted product was accepted: $out"
fi
grep -Fq -- '--product must match' <<<"$out" || fail "unexpected refusal: $out"
if bash "$script" --product "$product" >/dev/null 2>&1; then
    fail '--product without --bump was accepted'
fi
jq '.product = "ubuntu:noble:amd64:default"' "$t/pin.json" > "$t/pin-foreign.json"
if out="$(CONTAINER_BASE_PIN="$t/pin-foreign.json" bash "$script" 2>&1)"; then
    fail "a pin of another product was accepted: $out"
fi
grep -Fq 'which is not a base Spine accepts' <<<"$out" || fail "unexpected refusal: $out"

printf 'fetch-container-base tests passed\n'
