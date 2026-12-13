#!/bin/bash
# How full the build's fixed-size ext4 images are (the System image and the
# Recovery image). Source-only: build-appliance.sh calls image_fill_tree before
# it makes an image and image_fill_check after.
#
# A System slot is 6 GiB and never grows by an update, so the System image's
# fill level is a hard limit for every later release. The build prints it and
# refuses an image above IMAGE_FILL_LIMIT_PERCENT with a message that names
# the image, before mkfs.ext4 runs out of space with an error of its own.

# The highest fill level a build may ship, in percent of the image's size.
IMAGE_FILL_LIMIT_PERCENT=90

image_fill_error=""
image_fill_used_bytes=0
image_fill_size_bytes=0
image_fill_percent=0

# image_fill_gib BYTES: BYTES in GiB with two decimals.
image_fill_gib() {
    awk -v bytes="$1" 'BEGIN { printf "%.2f", bytes / 1073741824 }'
}

# image_fill_size_label SIZE: a size as truncate takes it (6G, 4G) in words.
image_fill_size_label() {
    local size=$1
    if [[ $size =~ ^([0-9]+)G$ ]]; then
        printf '%s GiB' "${BASH_REMATCH[1]}"
    else
        printf '%s' "$size"
    fi
}

image_fill_size_to_bytes() {
    local size=$1
    if [[ $size =~ ^([0-9]+)G$ ]]; then
        printf '%s' $((BASH_REMATCH[1] * 1073741824))
    elif [[ $size =~ ^([0-9]+)M$ ]]; then
        printf '%s' $((BASH_REMATCH[1] * 1048576))
    elif [[ $size =~ ^[0-9]+$ ]]; then
        printf '%s' "$size"
    else
        return 1
    fi
}

# image_fill_tree NAME TREE SIZE: refuses a tree whose files alone are over the
# limit for an image of SIZE, before mkfs.ext4 is asked to fit them. Apparent
# sizes: a compressed build file system would show its files smaller.
image_fill_tree() {
    local name=$1 tree=$2 size=$3 size_bytes tree_bytes limit_bytes
    image_fill_error=""
    size_bytes="$(image_fill_size_to_bytes "$size")" || { image_fill_error="$name: unknown image size $size"; return 1; }
    tree_bytes="$(du -sx --apparent-size --block-size=1 -- "$tree" | awk '{print $1}')" || { image_fill_error="$name: cannot measure $tree"; return 1; }
    limit_bytes=$((size_bytes * IMAGE_FILL_LIMIT_PERCENT / 100))
    if ((tree_bytes > limit_bytes)); then
        image_fill_error="$name no longer fits: its files take $(image_fill_gib "$tree_bytes") GiB, over the ${IMAGE_FILL_LIMIT_PERCENT}% limit of the $(image_fill_size_label "$size") image ($(image_fill_gib "$limit_bytes") GiB). Make the image smaller; a System slot never grows by an update."
        return 1
    fi
}

# image_fill_no_room NAME TREE SIZE: the message when mkfs.ext4 failed on a tree
# under the limit (most likely it does not fit with the file system's own data).
image_fill_no_room() {
    local name=$1 tree=$2 size=$3 tree_bytes
    tree_bytes="$(du -sx --apparent-size --block-size=1 -- "$tree" | awk '{print $1}')" || tree_bytes=0
    image_fill_error="$name could not be made: mkfs.ext4 failed with $(image_fill_gib "$tree_bytes") GiB of files for the $(image_fill_size_label "$size") image. When its error is about space, they do not fit with the file system's own data: make the image smaller; a System slot never grows by an update."
}

# image_fill_read IMAGE: the used and total bytes of an ext4 image, from its
# superblock (blocks in use, file system metadata included).
image_fill_read() {
    local image=$1 header block_count free_blocks block_size
    image_fill_error=""
    header="$(dumpe2fs -h -- "$image" 2>/dev/null)" || { image_fill_error="cannot read the superblock of $image"; return 1; }
    block_count="$(awk -F: '$1 == "Block count" { gsub(/[[:space:]]/, "", $2); print $2 }' <<<"$header")"
    free_blocks="$(awk -F: '$1 == "Free blocks" { gsub(/[[:space:]]/, "", $2); print $2 }' <<<"$header")"
    block_size="$(awk -F: '$1 == "Block size" { gsub(/[[:space:]]/, "", $2); print $2 }' <<<"$header")"
    if [[ ! $block_count =~ ^[1-9][0-9]*$ || ! $free_blocks =~ ^[0-9]+$ || ! $block_size =~ ^[1-9][0-9]*$ ]] || ((free_blocks > block_count)); then
        image_fill_error="unexpected superblock in $image"
        return 1
    fi
    image_fill_size_bytes=$((block_count * block_size))
    image_fill_used_bytes=$(((block_count - free_blocks) * block_size))
    # Rounded up, as df shows Use%: 90.1% is over a 90% limit.
    image_fill_percent=$(((image_fill_used_bytes * 100 + image_fill_size_bytes - 1) / image_fill_size_bytes))
}

# image_fill_check NAME IMAGE SIZE: prints "NAME: <used> GiB of <size> (<n>%)"
# and refuses an image over the limit.
image_fill_check() {
    local name=$1 image=$2 size=$3
    image_fill_read "$image" || { image_fill_error="$name: $image_fill_error"; return 1; }
    printf '%s: %s GiB of %s (%s%%)\n' "$name" "$(image_fill_gib "$image_fill_used_bytes")" \
        "$(image_fill_size_label "$size")" "$image_fill_percent"
    if ((image_fill_percent > IMAGE_FILL_LIMIT_PERCENT)); then
        image_fill_error="$name is ${image_fill_percent}% full, over the ${IMAGE_FILL_LIMIT_PERCENT}% limit of the $(image_fill_size_label "$size") image. Make the image smaller; a System slot never grows by an update."
        return 1
    fi
}

# image_fill_json: the last image_fill_check's numbers as one JSON object.
image_fill_json() {
    printf '{"used_bytes":%s,"size_bytes":%s,"percent":%s,"limit_percent":%s}' \
        "$image_fill_used_bytes" "$image_fill_size_bytes" "$image_fill_percent" "$IMAGE_FILL_LIMIT_PERCENT"
}
