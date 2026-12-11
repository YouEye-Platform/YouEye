#!/usr/bin/env python3
"""build-oci-image.py: a standalone folder as a standard OCI image archive.

    build-oci-image.py --standalone DIR --out image.tar [options]
    build-oci-image.py --digest image.tar
    build-oci-image.py --bump-base

The image is the pinned base (.youeye/build/oci-base.json: the C library, the C++
runtime and CA certificates, pinned by digest) with one layer on top: the
folder at --app-dir (default /opt/app). It is written as an OCI image layout in
one tar (what `skopeo copy … oci-archive:` and `docker save` write), so any OCI
tool reads it and a box loads it from the file (`youeye image load`).

No Docker or other container tool is needed: the base comes from its registry
by digest, every byte checked against the pin, and is kept in a cache folder
(--base-cache, YOUEYE_OCI_BASE_CACHE; default oci-base-cache in the work
directory). The build is reproducible: the folder's own layer is an
uncompressed tar with sorted names, owner 0:0, one timestamp
(SOURCE_DATE_EPOCH) and no access or change times, and every JSON document is
written in one canonical form, so two builds of the same folder give the same
image digest.

--standalone DIR   the folder (a Next.js standalone build rooted at server.js,
                   or any folder with its own runtime)
--out FILE         the archive to write (written beside, then renamed)
--app-dir PATH     where the folder goes in the image (default /opt/app)
--cmd JSON         the start command as a JSON list; default for a folder that
                   carries its Node.js (.youeye-runtime/node):
                   [APP/.youeye-runtime/node, APP/server.js]
--env NAME=VALUE   an environment variable (repeatable); a Next.js standalone
                   gets NODE_ENV=production and HOSTNAME=0.0.0.0 unless given
                   (no PORT: its server.js takes 3000 when nothing sets one);
                   a folder carrying its Node.js gets APP/.youeye-runtime
                   first on PATH. A variable in the image wins over an env
                   file Node or Bun reads (--env-file never overrides one
                   already set), so the image sets nothing a container's own
                   env file may need to change
--dir PATH         an empty folder the image carries (repeatable), with its
                   parents: a folder a container mounts something on before
                   anything in it runs. Incus mounts its own tmpfs over an empty
                   or missing /run on an OCI container's first start, after the
                   container's own mounts, so a mount under /run is hidden
                   unless the image carries its folder
--workdir PATH     the working directory (default the app dir)
--user USER        the user the command runs as (default the base's: root)
--port N           a port the image listens on (repeatable; recorded only)
--label NAME=VALUE an image label (repeatable)
--base-pin FILE    the base pin (default .youeye/build/oci-base.json)
--digest FILE      print the manifest digest of an OCI archive and exit
--bump-base        write the newest build of the pinned tag into the pin and
                   fill the cache; commit the pin, then build

Prints "IMAGE <file> sha256:<manifest digest> <bytes>" as its last line.
"""

import argparse
import datetime
import hashlib
import io
import json
import os
import re
import stat
import sys
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
SOURCE_DIR = os.path.dirname(SCRIPT_DIR)
PIN_SCHEMA = "youeye.oci-base.v1"

MT_INDEX = "application/vnd.oci.image.index.v1+json"
MT_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
MT_CONFIG = "application/vnd.oci.image.config.v1+json"
MT_LAYER_TAR = "application/vnd.oci.image.layer.v1.tar"
MT_LAYER_GZIP = "application/vnd.oci.image.layer.v1.tar+gzip"
MT_DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json"
MT_DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json"

DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
REPO_RE = re.compile(r"^([a-z0-9.-]+(?::[0-9]+)?)/([a-z0-9._/-]+)$")


def fail(message):
    print(f"build-oci-image: {message}", file=sys.stderr)
    sys.exit(1)


def canonical(document):
    return json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def sha256_digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


# ---------------------------------------------------------------------------
# The base pin and its registry


def read_pin(path, complete=True):
    try:
        with open(path, encoding="utf-8") as handle:
            pin = json.load(handle)
    except (OSError, ValueError) as error:
        fail(f"cannot read the base pin {path}: {error}")
    if pin.get("schema") != PIN_SCHEMA:
        fail(f"{path} is not a {PIN_SCHEMA} pin")
    if not REPO_RE.match(pin.get("image", "")):
        fail(f"{path}: image must be registry/repository")
    if pin.get("platform") != "linux/amd64":
        fail(f"{path}: platform must be linux/amd64")
    if not re.match(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$", str(pin.get("tag", ""))):
        fail(f"{path}: tag must be a plain tag")
    if not complete:
        return pin
    descriptors = [pin.get("manifest", {}), pin.get("config", {})] + list(pin.get("layers", []))
    if not pin.get("layers"):
        fail(f"{path}: no layers")
    for descriptor in descriptors:
        if not DIGEST_RE.match(str(descriptor.get("digest", ""))) or not isinstance(descriptor.get("size"), int) \
                or descriptor["size"] <= 0:
            fail(f"{path}: every descriptor needs a sha256 digest and a positive size")
    for layer in pin["layers"]:
        if layer.get("mediaType") not in (MT_LAYER_GZIP, MT_LAYER_TAR, "application/vnd.docker.image.rootfs.diff.tar.gzip"):
            fail(f"{path}: layer {layer['digest']} has an unsupported media type {layer.get('mediaType')}")
    return pin


class Registry:
    """Anonymous reads from an OCI registry (token auth when the registry asks)."""

    def __init__(self, image):
        host, repository = REPO_RE.match(image).groups()
        self.base = f"https://{host}/v2/{repository}"
        self.repository = repository
        self.token = None

    def _open(self, url, accept=None):
        for attempt in range(2):
            request = urllib.request.Request(url)
            if accept:
                request.add_header("Accept", accept)
            if self.token:
                # Not sent on to a blob's storage host after a redirect.
                request.add_unredirected_header("Authorization", f"Bearer {self.token}")
            try:
                return urllib.request.urlopen(request, timeout=60)
            except urllib.error.HTTPError as error:
                if error.code != 401 or attempt or self.token:
                    raise
                self.token = self._token(error.headers.get("WWW-Authenticate", ""))
        raise RuntimeError("unreachable")

    def _token(self, challenge):
        if not challenge.lower().startswith("bearer "):
            fail(f"the registry asks for an unsupported sign-in: {challenge}")
        fields = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
        realm = fields.pop("realm", "")
        if not realm.startswith("https://"):
            fail("the registry's token address is not https")
        fields.setdefault("scope", f"repository:{self.repository}:pull")
        with urllib.request.urlopen(realm + "?" + urllib.parse.urlencode(fields), timeout=60) as response:
            document = json.load(response)
        return document.get("token") or document.get("access_token") or fail("the registry gave no token")

    def manifest(self, reference):
        accept = ", ".join([MT_INDEX, MT_DOCKER_LIST, MT_MANIFEST, MT_DOCKER_MANIFEST])
        with self._open(f"{self.base}/manifests/{reference}", accept) as response:
            return response.read(4 << 20), response.headers.get("Content-Type", "").split(";")[0]

    def blob(self, digest, destination):
        with self._open(f"{self.base}/blobs/{digest}") as response, open(destination, "wb") as out:
            while True:
                chunk = response.read(1 << 20)
                if not chunk:
                    break
                out.write(chunk)


def check_file(path, descriptor):
    """True when the file has the descriptor's size and digest."""
    try:
        if os.path.getsize(path) != descriptor["size"]:
            return False
    except OSError:
        return False
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return "sha256:" + digest.hexdigest() == descriptor["digest"]


def cached_blob(registry, cache, descriptor):
    """The path of a pinned blob in the cache, downloaded when missing. Any byte off the pin is refused."""
    path = os.path.join(cache, descriptor["digest"].replace(":", "-"))
    if os.path.exists(path):
        if check_file(path, descriptor):
            return path
        os.unlink(path)
    os.makedirs(cache, exist_ok=True)
    partial = path + ".partial"
    try:
        registry.blob(descriptor["digest"], partial)
    except (OSError, urllib.error.URLError) as error:
        fail(f"download {descriptor['digest']} from {registry.base}: {error}")
    if not check_file(partial, descriptor):
        os.unlink(partial)
        fail(f"{descriptor['digest']} from {registry.base} does not match the pin (size {descriptor['size']})")
    os.replace(partial, path)
    return path


def bump_base(pin_path, cache):
    pin = read_pin(pin_path, complete=False)
    registry = Registry(pin["image"])
    data, media_type = registry.manifest(pin["tag"])
    if media_type in (MT_INDEX, MT_DOCKER_LIST):
        index = json.loads(data)
        chosen = [m for m in index.get("manifests", [])
                  if m.get("platform", {}).get("os") == "linux" and m.get("platform", {}).get("architecture") == "amd64"]
        if len(chosen) != 1:
            fail(f"{pin['image']}:{pin['tag']} lists {len(chosen)} linux/amd64 images")
        data, media_type = registry.manifest(chosen[0]["digest"])
        if sha256_digest(data) != chosen[0]["digest"]:
            fail("the registry's manifest does not match its digest")
    if media_type != MT_MANIFEST:
        fail(f"{pin['image']}:{pin['tag']} is {media_type}, want an OCI image manifest")
    manifest = json.loads(data)
    pin["manifest"] = {"digest": sha256_digest(data), "size": len(data)}
    pin["config"] = {"digest": manifest["config"]["digest"], "size": manifest["config"]["size"]}
    pin["layers"] = [{"mediaType": layer["mediaType"], "digest": layer["digest"], "size": layer["size"]}
                     for layer in manifest["layers"]]
    for descriptor in [pin["config"]] + pin["layers"]:
        cached_blob(registry, cache, descriptor)
    with open(pin_path + ".tmp", "w", encoding="utf-8") as handle:
        json.dump(pin, handle, indent=2)
        handle.write("\n")
    os.replace(pin_path + ".tmp", pin_path)
    print(f"build-oci-image: {pin['image']}:{pin['tag']} is {pin['manifest']['digest']} ({len(pin['layers'])} layers)")


# ---------------------------------------------------------------------------
# The folder's layer


def layer_entries(folder, app_dir, empty_dirs=()):
    """(archive name, absolute path or None, is_dir) in a stable order: the parents of app_dir and the empty folders,
    then the folder."""
    parts = [part for part in app_dir.strip("/").split("/") if part]
    entries = []
    seen = set()
    for path in [app_dir, *empty_dirs]:
        names = [part for part in path.strip("/").split("/") if part]
        for depth in range(1, len(names) + 1):
            name = "/".join(names[:depth])
            if name not in seen:
                seen.add(name)
                entries.append((name, None, True))
    for root, dirs, files in os.walk(folder):
        dirs.sort()
        relative = os.path.relpath(root, folder)
        prefix = "/".join(parts) if relative == "." else "/".join(parts) + "/" + relative.replace(os.sep, "/")
        for name in sorted(dirs + files):
            path = os.path.join(root, name)
            entries.append((prefix + "/" + name, path, os.path.isdir(path) and not os.path.islink(path)))
        # os.walk does not descend into symlinked directories: they are written as links.
        dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(root, d))]
    # Sorted by path components, so a folder comes before what it holds.
    entries.sort(key=lambda entry: entry[0].split("/"))
    return entries


def write_layer(folder, app_dir, epoch, out, empty_dirs=()):
    """Write the folder's layer (an uncompressed tar) to the open file out; return its sha256 digest."""
    digest = hashlib.sha256()

    class Hashing(io.RawIOBase):
        def writable(self):
            return True

        def write(self, data):
            digest.update(data)
            return out.write(data)

    with tarfile.open(fileobj=Hashing(), mode="w|", format=tarfile.PAX_FORMAT) as tar:
        for name, path, is_dir in layer_entries(folder, app_dir, empty_dirs):
            info = tarfile.TarInfo(name)
            info.mtime = epoch
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            if path is None:
                info.type, info.mode = tarfile.DIRTYPE, 0o755
                tar.addfile(info)
                continue
            st = os.lstat(path)
            if stat.S_ISLNK(st.st_mode):
                info.type, info.mode, info.linkname = tarfile.SYMTYPE, 0o777, os.readlink(path)
                tar.addfile(info)
            elif is_dir:
                info.type, info.mode = tarfile.DIRTYPE, 0o755
                tar.addfile(info)
            elif stat.S_ISREG(st.st_mode):
                # A hard link is written as its own file: the layer does not depend on how the folder was copied.
                info.type, info.size = tarfile.REGTYPE, st.st_size
                info.mode = 0o755 if st.st_mode & 0o111 else 0o644
                with open(path, "rb") as handle:
                    tar.addfile(info, handle)
            else:
                fail(f"{path} is not a file, folder or link")
    return "sha256:" + digest.hexdigest()


# ---------------------------------------------------------------------------
# The archive


def iso(epoch):
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def add_bytes(tar, name, data, epoch):
    info = tarfile.TarInfo(name)
    info.size, info.mtime, info.mode = len(data), epoch, 0o644
    info.uname = info.gname = ""
    tar.addfile(info, io.BytesIO(data))


def add_dir(tar, name, epoch):
    info = tarfile.TarInfo(name)
    info.type, info.mtime, info.mode = tarfile.DIRTYPE, epoch, 0o755
    info.uname = info.gname = ""
    tar.addfile(info)


def parse_pairs(values, what):
    pairs = []
    for value in values:
        name, separator, rest = value.partition("=")
        if not separator or not name:
            fail(f"{what} must be NAME=VALUE: {value}")
        pairs.append((name, rest))
    return pairs


def build(args):
    epoch_text = args.epoch or os.environ.get("SOURCE_DATE_EPOCH", "")
    if not re.match(r"^[1-9][0-9]*$", epoch_text):
        fail("set SOURCE_DATE_EPOCH (or --epoch) to a positive integer")
    epoch = int(epoch_text)
    folder = os.path.abspath(args.standalone)
    if not os.path.isdir(folder):
        fail(f"{folder} is not a folder")
    app_dir = "/" + args.app_dir.strip("/")
    if app_dir == "/" or ".." in app_dir.split("/"):
        fail("--app-dir must be an absolute folder below /")
    empty_dirs = []
    for value in args.dir:
        path = "/" + value.strip("/")
        if not value.startswith("/") or path == "/" or ".." in path.split("/") or "//" in value.rstrip("/"):
            fail(f"--dir {value}: give an absolute folder below /")
        if path == app_dir or path.startswith(app_dir + "/"):
            fail(f"--dir {value}: the folder at --app-dir carries its own folders")
        empty_dirs.append(path)

    pin = read_pin(args.base_pin)
    registry = Registry(pin["image"])
    cache = args.base_cache or os.environ.get("YOUEYE_OCI_BASE_CACHE") or os.path.join(
        os.environ.get("YOUEYE_WORK_DIR", os.path.join(SOURCE_DIR, ".build")), "oci-base-cache")
    config_path = cached_blob(registry, cache, pin["config"])
    base_layers = [(layer, cached_blob(registry, cache, layer)) for layer in pin["layers"]]
    with open(config_path, "rb") as handle:
        base_config = json.load(handle)
    if base_config.get("os") != "linux" or base_config.get("architecture") != "amd64":
        fail("the pinned base is not a linux/amd64 image")
    base_diff_ids = base_config.get("rootfs", {}).get("diff_ids", [])
    if len(base_diff_ids) != len(pin["layers"]):
        fail("the pinned base's config does not list one diff_id per layer")

    # The start command and its environment.
    node_runtime = os.path.isfile(os.path.join(folder, ".youeye-runtime", "node"))
    next_standalone = os.path.isfile(os.path.join(folder, "server.js"))
    if args.cmd:
        try:
            command = json.loads(args.cmd)
        except ValueError:
            command = None
        if not isinstance(command, list) or not command or not all(isinstance(c, str) and c for c in command):
            fail("--cmd must be a JSON list of strings")
    elif node_runtime and next_standalone:
        command = [f"{app_dir}/.youeye-runtime/node", f"{app_dir}/server.js"]
    else:
        fail("give --cmd: the folder carries no .youeye-runtime/node beside server.js")
    env = {}
    for entry in base_config.get("config", {}).get("Env", []) or []:
        name, _, value = entry.partition("=")
        env[name] = value
    if next_standalone:
        # No PORT: Node's --env-file never overrides a variable the image sets, so a PORT here would win over the
        # env file that gives a container another one (YouEye ID's 3001). server.js listens on 3000 without one.
        env.update({"NODE_ENV": "production", "HOSTNAME": "0.0.0.0"})
    if node_runtime:
        # The folder's own Node.js first on PATH: a command run in the container (YouEye's credential check, a
        # person's `node` in a console) finds it.
        base_path = env.get("PATH") or "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
        env["PATH"] = f"{app_dir}/.youeye-runtime:{base_path}"
    env.update(dict(parse_pairs(args.env, "--env")))
    labels = dict(parse_pairs(args.label, "--label"))

    out = os.path.abspath(args.out)
    work = tempfile.mkdtemp(prefix=".oci-image-", dir=os.path.dirname(out))
    try:
        layer_path = os.path.join(work, "layer.tar")
        with open(layer_path, "wb") as handle:
            diff_id = write_layer(folder, app_dir, epoch, handle, empty_dirs)
        layer = {"mediaType": MT_LAYER_TAR, "digest": diff_id, "size": os.path.getsize(layer_path)}

        image_config = {
            "Env": [f"{name}={value}" for name, value in env.items()],
            "Entrypoint": command,
            "WorkingDir": args.workdir or app_dir,
        }
        user = args.user if args.user is not None else base_config.get("config", {}).get("User", "")
        if user:
            image_config["User"] = user
        if args.port:
            image_config["ExposedPorts"] = {f"{port}/tcp": {} for port in args.port}
        if labels:
            image_config["Labels"] = labels
        config = {
            "architecture": "amd64",
            "os": "linux",
            "created": iso(epoch),
            "config": image_config,
            "rootfs": {"type": "layers", "diff_ids": base_diff_ids + [diff_id]},
            "history": (base_config.get("history") or []) + [
                {"created": iso(epoch), "created_by": f"build-oci-image: the folder at {app_dir}"}],
        }
        config_bytes = canonical(config)
        manifest = {
            "schemaVersion": 2,
            "mediaType": MT_MANIFEST,
            "config": {"mediaType": MT_CONFIG, "digest": sha256_digest(config_bytes), "size": len(config_bytes)},
            "layers": [{"mediaType": l["mediaType"], "digest": l["digest"], "size": l["size"]}
                       for l, _ in base_layers] + [layer],
        }
        if labels:
            manifest["annotations"] = labels
        manifest_bytes = canonical(manifest)
        manifest_digest = sha256_digest(manifest_bytes)
        index = {
            "schemaVersion": 2,
            "mediaType": MT_INDEX,
            "manifests": [{"mediaType": MT_MANIFEST, "digest": manifest_digest, "size": len(manifest_bytes),
                           "annotations": {"org.opencontainers.image.ref.name": "latest"}}],
        }

        blobs = {manifest_digest: (manifest_bytes, None), manifest["config"]["digest"]: (config_bytes, None),
                 diff_id: (None, layer_path)}
        for base_layer, path in base_layers:
            blobs[base_layer["digest"]] = (None, path)
        partial = os.path.join(work, "image.tar")
        with tarfile.open(partial, "w", format=tarfile.PAX_FORMAT) as tar:
            add_dir(tar, "blobs", epoch)
            add_dir(tar, "blobs/sha256", epoch)
            for digest in sorted(blobs):
                data, path = blobs[digest]
                name = "blobs/sha256/" + digest.split(":", 1)[1]
                if data is not None:
                    add_bytes(tar, name, data, epoch)
                else:
                    info = tarfile.TarInfo(name)
                    info.size, info.mtime, info.mode = os.path.getsize(path), epoch, 0o644
                    info.uname = info.gname = ""
                    with open(path, "rb") as handle:
                        tar.addfile(info, handle)
            add_bytes(tar, "index.json", canonical(index), epoch)
            add_bytes(tar, "oci-layout", canonical({"imageLayoutVersion": "1.0.0"}), epoch)
        os.replace(partial, out)
    finally:
        for name in os.listdir(work):
            os.unlink(os.path.join(work, name))
        os.rmdir(work)
    if archive_digest(out) != manifest_digest:
        fail(f"{out} does not read back as {manifest_digest}")
    print(f"IMAGE {out} {manifest_digest} {os.path.getsize(out)}")


def archive_digest(path):
    """The manifest digest an OCI archive's index.json names (exactly one image)."""
    with tarfile.open(path) as tar:
        member = tar.getmember("index.json")
        index = json.load(tar.extractfile(member))
    manifests = index.get("manifests", [])
    if len(manifests) != 1:
        fail(f"{path} holds {len(manifests)} images, want one")
    return manifests[0]["digest"]


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("-h", "--help", action="store_true")
    parser.add_argument("--standalone")
    parser.add_argument("--out")
    parser.add_argument("--app-dir", default="/opt/app")
    parser.add_argument("--cmd")
    parser.add_argument("--env", action="append", default=[])
    parser.add_argument("--dir", action="append", default=[])
    parser.add_argument("--workdir")
    parser.add_argument("--user")
    parser.add_argument("--port", action="append", type=int, default=[])
    parser.add_argument("--label", action="append", default=[])
    parser.add_argument("--epoch")
    parser.add_argument("--base-pin", default=os.path.join(SOURCE_DIR, ".youeye", "build", "oci-base.json"))
    parser.add_argument("--base-cache")
    parser.add_argument("--digest")
    parser.add_argument("--bump-base", action="store_true")
    args = parser.parse_args()
    if args.help:
        print(__doc__)
        return
    if args.digest:
        print(archive_digest(args.digest))
        return
    if args.bump_base:
        cache = args.base_cache or os.environ.get("YOUEYE_OCI_BASE_CACHE") or os.path.join(SOURCE_DIR, ".build", "oci-base-cache")
        bump_base(args.base_pin, cache)
        return
    if not args.standalone or not args.out:
        fail("give --standalone DIR and --out FILE (see --help)")
    build(args)


if __name__ == "__main__":
    main()
