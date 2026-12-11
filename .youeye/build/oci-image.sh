#!/bin/bash
# The Control Panel's and the dashboard's output: an OCI image archive.
#
# From 0.8.0 the control-panel and ui entrypoints emit image.tar only: the
# standalone folder (checked by the payload guard as standalone.tar first) as a
# standard OCI archive on the pinned base (.youeye/build/oci-base.json), built
# by scripts/build-oci-image.py without Docker. It is the role's file of the
# System release (published as cp-standalone.tar and ui-standalone.tar, the
# names release tooling and earlier readers know); standalone.tar is removed, so
# the image is the build's only output. Kept out of lib.sh because lib.sh is an
# input of the system image. YOUEYE_OCI_BASE_CACHE names a folder that keeps the
# base's layers between builds; without it they are fetched into the work
# folder.

youeye_package_oci_image() {
    local standalone_root=$1
    shift
    youeye_require_command python3
    [[ -x $standalone_root/.youeye-runtime/node ]] || \
        youeye_build_fail 'the standalone folder carries no .youeye-runtime/node for its image'
    local output=$YOUEYE_OUTPUT_DIR/image.tar
    rm -f -- "$output"
    python3 -I "$YOUEYE_SOURCE_DIR/scripts/build-oci-image.py" \
        --standalone "$standalone_root" \
        --out "$output" \
        --epoch "$SOURCE_DATE_EPOCH" \
        --base-pin "$YOUEYE_SOURCE_DIR/.youeye/build/oci-base.json" \
        --base-cache "${YOUEYE_OCI_BASE_CACHE:-$YOUEYE_WORK_DIR/oci-base-cache}" \
        --label "org.opencontainers.image.revision=$YOUEYE_SOURCE_TREE" \
        --label "org.opencontainers.image.version=$YOUEYE_LINE" \
        "$@" || { rm -f -- "$output"; youeye_build_fail 'image.tar was not built'; }
    # The image is the only output: Tools take the output folder's one file as the artifact.
    rm -f -- "$YOUEYE_OUTPUT_DIR/standalone.tar"
    sha256sum "$output"
}
