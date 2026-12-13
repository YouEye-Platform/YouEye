#!/bin/bash
# image-fill.sh on small ext4 images: the fill line, the manifest numbers and
# the named refusals over the limit.
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=image-fill.sh
. "$root/appliance/build/image-fill.sh"

fail() {
    printf 'FAIL: %s\n' "$*" >&2
    exit 1
}

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

make_image() {
    local tree=$1 image=$2 size=$3
    rm -f "$image"
    truncate -s "$size" "$image"
    mkfs.ext4 -q -F -O ^orphan_file -d "$tree" "$image" >/dev/null 2>&1
}

[[ $IMAGE_FILL_LIMIT_PERCENT == 90 ]] || fail "the limit is $IMAGE_FILL_LIMIT_PERCENT%, not 90%"
[[ $(image_fill_size_label 6G) == '6 GiB' ]] || fail "6G is not worded as 6 GiB"
[[ $(image_fill_size_to_bytes 6G) == 6442450944 ]] || fail "6G is not 6442450944 bytes"

# A small tree: the line names the image, its use and its size.
install -d "$work/small"
head -c $((4 * 1048576)) /dev/urandom > "$work/small/payload"
make_image "$work/small" "$work/small.img" 64M
image_fill_tree 'Test image' "$work/small" 64M || fail "a 4 MiB tree is refused for a 64 MiB image: $image_fill_error"
image_fill_check 'Test image' "$work/small.img" 64M > "$work/line" || fail "a small image is refused: $image_fill_error"
line="$(cat "$work/line")"
[[ $line =~ ^Test\ image:\ 0\.[0-9]{2}\ GiB\ of\ 64M\ \(([0-9]+)%\)$ ]] || fail "unexpected fill line: $line"
percent=${BASH_REMATCH[1]}
((percent > 5 && percent < 50)) || fail "a 4 MiB file in 64 MiB reads $percent%"
image_fill_read "$work/small.img"
[[ $image_fill_size_bytes == 67108864 ]] || fail "size is $image_fill_size_bytes, not 64 MiB"
expected_used="$(dumpe2fs -h "$work/small.img" 2>/dev/null | awk -F: '
    $1 == "Block count" { count = $2 } $1 == "Free blocks" { free = $2 } $1 == "Block size" { size = $2 }
    END { printf "%d", (count - free) * size }')"
[[ $image_fill_used_bytes == "$expected_used" ]] || fail "used is $image_fill_used_bytes, superblock says $expected_used"
json="$(image_fill_json)"
jq -e --argjson used "$expected_used" \
    '.used_bytes == $used and .size_bytes == 67108864 and .percent > 5 and .limit_percent == 90' <<<"$json" >/dev/null ||
    fail "unexpected manifest numbers: $json"

# A tree whose files alone are over 90% is refused before mkfs, by name.
install -d "$work/big"
head -c $((60 * 1048576)) /dev/urandom > "$work/big/payload"
if image_fill_tree 'System image' "$work/big" 64M; then
    fail "a 60 MiB tree fits a 64 MiB image"
fi
[[ $image_fill_error == "System image no longer fits: its files take 0.06 GiB, over the 90% limit of the 64M image (0.06 GiB)."* ]] ||
    fail "unexpected tree refusal: $image_fill_error"

# An image that holds its files but is over 90% full is refused after mkfs, by name.
install -d "$work/full"
head -c $((50 * 1048576)) /dev/urandom > "$work/full/payload"
image_fill_tree 'System image' "$work/full" 64M || fail "a 50 MiB tree is refused before mkfs: $image_fill_error"
make_image "$work/full" "$work/full.img" 64M
if image_fill_check 'System image' "$work/full.img" 64M > "$work/line"; then
    fail "a full image passes: $(cat "$work/line")"
fi
out="$(cat "$work/line")"
[[ $out =~ ^System\ image:\ 0\.[0-9]{2}\ GiB\ of\ 64M\ \(9[1-9]%\)$ ]] || fail "the full image's line: $out"
[[ $image_fill_error =~ ^System\ image\ is\ 9[1-9]%\ full,\ over\ the\ 90%\ limit\ of\ the\ 64M\ image\. ]] ||
    fail "unexpected image refusal: $image_fill_error"

# mkfs.ext4 failing on a tree under the limit: the message names the image and the size.
install -d "$work/tight"
head -c $((55 * 1048576)) /dev/urandom > "$work/tight/payload"
image_fill_tree 'System image' "$work/tight" 64M || fail "a 55 MiB tree is refused before mkfs: $image_fill_error"
image_fill_no_room 'System image' "$work/tight" 64M
[[ $image_fill_error == "System image could not be made: mkfs.ext4 failed with 0.05 GiB of files for the 64M image."* ]] ||
    fail "unexpected no-room message: $image_fill_error"

# Apparent sizes: a sparse file counts by its length, as tar sends it.
install -d "$work/sparse"
truncate -s 60M "$work/sparse/hole"
if image_fill_tree 'System image' "$work/sparse" 64M; then
    fail "a 60 MiB sparse file passes the early check"
fi

# Not an ext4 image: a read error, not a number.
printf 'not an image' > "$work/junk.img"
if image_fill_check 'Recovery image' "$work/junk.img" 4G >/dev/null; then
    fail "a junk file reads as an image"
fi
[[ $image_fill_error == "Recovery image: cannot read the superblock of $work/junk.img" ]] || fail "unexpected read error: $image_fill_error"

printf 'image-fill tests passed\n'
