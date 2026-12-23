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
#
# YOUEYE_OCI_PACKAGES names a youeye.oci-packages.v1 file whose Debian packages
# go after the base pin's own (.youeye/build/oci-drive-packages.json: Samba for
# Drive, in the Control Panel's image only), through a pin written in the work
# folder; the base pin itself is unchanged.

youeye_package_oci_image() {
    local standalone_root=$1
    shift
    youeye_require_command python3
    local base_pin=$YOUEYE_SOURCE_DIR/.youeye/build/oci-base.json
    local -a extra_packages=()
    [[ -z ${YOUEYE_OCI_PACKAGES:-} ]] || extra_packages=("$YOUEYE_OCI_PACKAGES")
    if ((${#extra_packages[@]})); then
        local merged_pin=$YOUEYE_WORK_DIR/oci-base-with-packages.json
        python3 -I - "$base_pin" "$merged_pin" "${extra_packages[@]}" <<'PY' || youeye_build_fail 'the image packages could not be added to the base pin'
import json, sys
base, out, extras = sys.argv[1], sys.argv[2], sys.argv[3:]
with open(base, encoding="utf-8") as handle:
    pin = json.load(handle)
names = {package["name"] for package in pin.get("packages", [])}
packages = list(pin.get("packages", []))
for path in extras:
    with open(path, encoding="utf-8") as handle:
        extra = json.load(handle)
    if extra.get("schema") != "youeye.oci-packages.v1" or not isinstance(extra.get("packages"), list):
        sys.exit(f"{path} is not a youeye.oci-packages.v1 file")
    for package in extra["packages"]:
        if package.get("name") in names:
            sys.exit(f"{path}: {package.get('name')} is already in the image")
        names.add(package.get("name"))
        packages.append(package)
pin["packages"] = packages
with open(out, "w", encoding="utf-8") as handle:
    json.dump(pin, handle, indent=2)
PY
        base_pin=$merged_pin
    fi
    [[ -x $standalone_root/.youeye-runtime/node ]] || \
        youeye_build_fail 'the standalone folder carries no .youeye-runtime/node for its image'
    local output=$YOUEYE_OUTPUT_DIR/image.tar
    rm -f -- "$output"
    python3 -I "$YOUEYE_SOURCE_DIR/scripts/build-oci-image.py" \
        --standalone "$standalone_root" \
        --out "$output" \
        --epoch "$SOURCE_DATE_EPOCH" \
        --base-pin "$base_pin" \
        --base-cache "${YOUEYE_OCI_BASE_CACHE:-$YOUEYE_WORK_DIR/oci-base-cache}" \
        --label "org.opencontainers.image.revision=$YOUEYE_SOURCE_TREE" \
        --label "org.opencontainers.image.version=$YOUEYE_LINE" \
        "$@" || { rm -f -- "$output"; youeye_build_fail 'image.tar was not built'; }
    # The image is the only output: Tools take the output folder's one file as the artifact.
    rm -f -- "$YOUEYE_OUTPUT_DIR/standalone.tar"
    sha256sum "$output"
}
