#!/bin/bash
# fetch-container-base.sh: the pinned base image of YouEye's system containers
# (the Control Panel, the dashboard, Pointer and the native apps): the official
# Incus container image of a Debian release.
#
#   fetch-container-base.sh [--into DIR]
#   fetch-container-base.sh --bump [--product debian:<release>:amd64:default]
#
# appliance/container-base.json pins one build of the image: its product (the
# Debian release, e.g. debian:trixie:amd64:default), build
# version, combined fingerprint (the Incus image fingerprint: sha256 of
# incus.tar.xz followed by root.squashfs) and the sha256 and size of both files.
#
# The files are kept in a cache folder, <cache>/<fingerprint>/ (CONTAINER_BASE_CACHE;
# default container-base-cache in the build's work directory). A file missing
# there is downloaded from the image server while that build is still listed;
# any byte that differs from the pin is refused, cached or downloaded. The image
# server keeps only the last few builds: when the pinned one is neither cached
# nor listed, the script stops and asks for --bump.
#
# --into DIR    copy the two files and the pin (as container-base.json) into DIR;
#               the appliance build puts them in the System image.
# --bump        write the newest build the image server lists into the pin and
#               fill the cache; commit the pin, then build. Installed boxes
#               rebase their system containers onto it at their next System
#               update (docs/architecture.md).
# --product P   with --bump: move the pin to another Debian release (P is
#               debian:<release>:amd64:default); without it the pin keeps its
#               release.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source_dir="$(cd -- "$script_dir/../.." && pwd)"
pin="${CONTAINER_BASE_PIN:-$source_dir/appliance/container-base.json}"
server="${CONTAINER_BASE_SERVER:-https://images.linuxcontainers.org}"
cache="${CONTAINER_BASE_CACHE:-${WORK_DIR:-$source_dir/.build/appliance}/container-base-cache}"
files=(incus.tar.xz root.squashfs)
schema=youeye.container-base.v1
# The products a pin may name: the Debian releases Spine accepts as the base
# (containerBaseReleases in spine/internal/incus/images.go).
product_pattern='^debian:(bookworm|trixie):amd64:default$'

fail() { printf 'fetch-container-base: %s\n' "$*" >&2; exit 1; }
say() { printf 'fetch-container-base: %s\n' "$*"; }

into=
bump=false
new_product=
while (($#)); do
    case $1 in
        --into) [[ -n ${2:-} ]] || fail '--into needs a directory'; into=$2; shift 2 ;;
        --bump) bump=true; shift ;;
        --product) [[ -n ${2:-} ]] || fail '--product needs a product'; new_product=$2; shift 2 ;;
        -h|--help) sed -n '2,29p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) fail "unknown argument: $1 (see --help)" ;;
    esac
done
$bump && [[ -n $into ]] && fail '--bump and --into are separate runs'
[[ -z $new_product ]] || $bump || fail '--product goes with --bump'
[[ -z $new_product || $new_product =~ $product_pattern ]] || fail "--product must match $product_pattern"
for tool in curl jq sha256sum; do
    command -v "$tool" >/dev/null 2>&1 || fail "required command is missing: $tool"
done

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

pin_value() { jq -er "$1" "$pin" 2>/dev/null || fail "$pin has no valid $1"; }

read_pin() {
    [[ -f $pin ]] || fail "the pin is missing: $pin"
    [[ $(pin_value .schema) == "$schema" ]] || fail "$pin is not a $schema pin"
    product="$(pin_value .product)"
    [[ $product =~ $product_pattern ]] || fail "$pin pins $product, which is not a base Spine accepts ($product_pattern)"
    version="$(pin_value .version)"
    fingerprint="$(pin_value .fingerprint)"
    [[ $fingerprint =~ ^[0-9a-f]{64}$ ]] || fail "$pin: fingerprint must be 64 hex characters"
    local name
    for name in "${files[@]}"; do
        [[ $(pin_value ".files[\"$name\"].sha256") =~ ^[0-9a-f]{64}$ ]] || fail "$pin: $name sha256 must be 64 hex characters"
        [[ $(pin_value ".files[\"$name\"].size") =~ ^[1-9][0-9]*$ ]] || fail "$pin: $name size must be a positive number"
        [[ $(pin_value ".files[\"$name\"].path") =~ ^[A-Za-z0-9._:/-]+$ && $(pin_value ".files[\"$name\"].path") != *..* ]] ||
            fail "$pin: $name path must be a plain relative path"
    done
}

# check_file FILE NAME: FILE has the pinned size and sha256 of NAME.
check_file() {
    local file=$1 name=$2 want_size want_sha size sha
    want_size="$(pin_value ".files[\"$name\"].size")"
    want_sha="$(pin_value ".files[\"$name\"].sha256")"
    size="$(stat -c %s -- "$file")"
    [[ $size == "$want_size" ]] || { printf '%s is %s bytes, the pin says %s' "$file" "$size" "$want_size"; return 1; }
    sha="$(sha256sum -- "$file" | cut -d' ' -f1)"
    [[ $sha == "$want_sha" ]] || { printf '%s has sha256 %s, the pin says %s' "$file" "$sha" "$want_sha"; return 1; }
}

fetch_index() {
    curl -fsSL --retry 3 --retry-delay 5 -o "$tmp/index.json" "$server/streams/v1/images.json" ||
        fail "cannot read the image server's index at $server"
}

# listed: the image server still lists the pinned build, with the pinned bytes.
listed() {
    local name item
    jq -e --arg p "$product" --arg v "$version" '.products[$p].versions[$v] != null' "$tmp/index.json" >/dev/null || return 1
    for name in "${files[@]}"; do
        item="$(jq -c --arg p "$product" --arg v "$version" --arg n "$name" \
            '.products[$p].versions[$v].items[$n] | {sha256, size, path}' "$tmp/index.json")"
        [[ $item == "$(jq -c --arg n "$name" '.files[$n] | {sha256, size, path}' "$pin")" ]] ||
            fail "the image server lists build $version with other bytes than the pin ($name: $item)"
    done
    [[ $(jq -r --arg p "$product" --arg v "$version" \
        '.products[$p].versions[$v].items["incus.tar.xz"].combined_squashfs_sha256' "$tmp/index.json") == "$fingerprint" ]] ||
        fail "the image server lists build $version with another fingerprint than the pin"
}

fill_cache() {
    local dir="$cache/$fingerprint" name problem missing=()
    for name in "${files[@]}"; do
        if [[ -e $dir/$name ]]; then
            problem="$(check_file "$dir/$name" "$name")" ||
                fail "refusing the cached file: $problem (delete it to download it again)"
        else
            missing+=("$name")
        fi
    done
    if ((${#missing[@]} == 0)); then
        say "container base $version ($fingerprint) from the cache $dir"
    else
        [[ -s $tmp/index.json ]] || fetch_index
        listed || fail 'the pinned container base is no longer published: run fetch-container-base.sh --bump and commit the pin'
        install -d -m 0755 "$dir"
        for name in "${missing[@]}"; do
            say "downloading $name of container base $version"
            curl -fsSL --retry 3 --retry-delay 5 -o "$dir/.$name.$$" "$server/$(pin_value ".files[\"$name\"].path")" ||
                { rm -f -- "$dir/.$name.$$"; fail "cannot download $name from $server"; }
            problem="$(check_file "$dir/.$name.$$" "$name")" ||
                { rm -f -- "$dir/.$name.$$"; fail "refusing the download: $problem"; }
            mv -f -- "$dir/.$name.$$" "$dir/$name"
        done
        say "container base $version ($fingerprint) downloaded into $dir"
    fi
    [[ $(cat -- "$dir/incus.tar.xz" "$dir/root.squashfs" | sha256sum | cut -d' ' -f1) == "$fingerprint" ]] ||
        fail "the combined fingerprint of $dir is not $fingerprint"
}

if $bump; then
    read_pin
    fetch_index
    if [[ -n $new_product && $new_product != "$product" ]]; then
        say "moving the pin from $product to $new_product"
        product=$new_product
        version=
    fi
    newest="$(jq -r --arg p "$product" '.products[$p].versions // {} | to_entries
        | map(select(.value.items["incus.tar.xz"].combined_squashfs_sha256 and .value.items["root.squashfs"].sha256))
        | map(.key) | sort | last // empty' "$tmp/index.json")"
    [[ -n $newest ]] || fail "the image server lists no complete build of $product"
    [[ -z $version || ! $newest < $version ]] || fail "the newest listed build $newest is older than the pinned $version; the pin never moves back"
    if [[ $newest == "$version" ]]; then
        say "the pin already names the newest build $version"
    else
        jq --arg s "$schema" --arg p "$product" --arg v "$newest" '.products[$p].versions[$v].items as $i | {
            schema: $s, product: $p, version: $v,
            fingerprint: $i["incus.tar.xz"].combined_squashfs_sha256,
            files: {
              "incus.tar.xz": {path: $i["incus.tar.xz"].path, sha256: $i["incus.tar.xz"].sha256, size: $i["incus.tar.xz"].size},
              "root.squashfs": {path: $i["root.squashfs"].path, sha256: $i["root.squashfs"].sha256, size: $i["root.squashfs"].size}}}' \
            "$tmp/index.json" > "$tmp/pin.json"
        cp -- "$tmp/pin.json" "$pin"
        say "pinned build $newest (was $version)"
    fi
fi

read_pin
fill_cache
printf 'container base fingerprint %s\n' "$fingerprint"

if [[ -n $into ]]; then
    install -d -m 0755 "$into"
    for name in "${files[@]}"; do
        install -m 0444 -- "$cache/$fingerprint/$name" "$into/$name"
    done
    install -m 0444 -- "$pin" "$into/container-base.json"
    say "copied container base $version into $into"
fi
