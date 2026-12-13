#!/usr/bin/env python3
"""Tests for build-oci-image.py. Offline: the base is a small fake image in a filled cache.

    python3 -I scripts/build-oci-image_test.py
"""

import gzip
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-oci-image.py")
SOURCE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def tar_bytes(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size, info.mtime = len(data), 1
            tar.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


class BuildOciImage(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="build-oci-image-test-")
        self.addCleanup(shutil.rmtree, self.work)
        self.cache = os.path.join(self.work, "cache")
        os.makedirs(self.cache)
        # A fake base: one gzip layer with /etc/passwd, and its config.
        raw = tar_bytes({"etc/passwd": b"root:x:0:0:root:/root:/sbin/nologin\n"})
        layer = gzip.compress(raw, mtime=0)
        config = json.dumps({
            "architecture": "amd64", "os": "linux",
            "config": {"Env": ["PATH=/usr/bin:/bin", "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt"], "User": "0"},
            "rootfs": {"type": "layers", "diff_ids": [digest(raw)]},
            "history": [{"created_by": "fake base"}],
        }).encode()
        self.layer = layer
        for blob in (layer, config):
            with open(os.path.join(self.cache, digest(blob).replace(":", "-")), "wb") as handle:
                handle.write(blob)
        self.pin = os.path.join(self.work, "oci-base.json")
        with open(self.pin, "w") as handle:
            json.dump({
                "schema": "youeye.oci-base.v1", "image": "registry.example.test/base", "tag": "latest",
                "platform": "linux/amd64",
                "manifest": {"digest": digest(b"manifest"), "size": 8},
                "config": {"digest": digest(config), "size": len(config)},
                "layers": [{"mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
                            "digest": digest(layer), "size": len(layer)}],
            }, handle)
        # A Next.js-like standalone folder that carries its Node.
        self.folder = os.path.join(self.work, "standalone")
        os.makedirs(os.path.join(self.folder, ".youeye-runtime"))
        os.makedirs(os.path.join(self.folder, "node_modules", "pkg"))
        self.write("server.js", b"console.log('hi')\n")
        self.write(".youeye-runtime/node", b"#!/bin/false\n", 0o755)
        self.write("node_modules/pkg/index.js", b"module.exports = 1\n")
        os.symlink("pkg", os.path.join(self.folder, "node_modules", "alias"))

    def write(self, name, data, mode=0o644):
        path = os.path.join(self.folder, name)
        with open(path, "wb") as handle:
            handle.write(data)
        os.chmod(path, mode)

    def build(self, out, *extra, epoch="1700000000", check=True):
        result = subprocess.run(
            [sys.executable, "-I", SCRIPT, "--standalone", self.folder, "--out", out, "--epoch", epoch,
             "--base-pin", self.pin, "--base-cache", self.cache, *extra],
            capture_output=True, text=True)
        if check and result.returncode != 0:
            self.fail(f"build failed: {result.stderr}")
        return result

    def read_archive(self, path):
        with tarfile.open(path) as tar:
            members = {m.name: tar.extractfile(m).read() for m in tar.getmembers() if m.isfile()}
        index = json.loads(members["index.json"])
        manifest_digest = index["manifests"][0]["digest"]
        blob = lambda d: members["blobs/sha256/" + d.split(":", 1)[1]]
        manifest = json.loads(blob(manifest_digest))
        return members, index, manifest, json.loads(blob(manifest["config"]["digest"])), blob

    def test_same_folder_same_image(self):
        first, second = os.path.join(self.work, "1.tar"), os.path.join(self.work, "2.tar")
        printed = self.build(first).stdout.strip().splitlines()[-1].split()
        # Another copy of the folder, with other timestamps and owner bits, gives the same bytes.
        copy = os.path.join(self.work, "copy")
        shutil.copytree(self.folder, copy, symlinks=True)
        os.utime(os.path.join(copy, "server.js"), (1, 1))
        self.folder = copy
        self.build(second)
        with open(first, "rb") as a, open(second, "rb") as b:
            self.assertEqual(a.read(), b.read())
        self.assertEqual(printed[0], "IMAGE")
        digest_out = subprocess.run([sys.executable, "-I", SCRIPT, "--digest", first],
                                    capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(printed[2], digest_out)
        # Another time stamp is another image.
        third = os.path.join(self.work, "3.tar")
        self.build(third, epoch="1700000001")
        self.assertNotEqual(self.read_archive(third)[1], self.read_archive(first)[1])

    def test_archive_is_a_standard_layout(self):
        out = os.path.join(self.work, "image.tar")
        self.build(out, "--label", "org.opencontainers.image.version=1.2.3", "--port", "3000")
        members, index, manifest, config, blob = self.read_archive(out)
        self.assertEqual(json.loads(members["oci-layout"]), {"imageLayoutVersion": "1.0.0"})
        self.assertEqual(len(index["manifests"]), 1)
        # Every blob is stored under its own digest.
        for name, data in members.items():
            if name.startswith("blobs/sha256/"):
                self.assertEqual(digest(data), "sha256:" + name.rsplit("/", 1)[1])
        self.assertEqual(manifest["layers"][0]["digest"], digest(self.layer))
        app_layer = blob(manifest["layers"][-1]["digest"])
        self.assertEqual(config["rootfs"]["diff_ids"][-1], digest(app_layer))
        self.assertEqual(config["config"]["Entrypoint"], ["/opt/app/.youeye-runtime/node", "/opt/app/server.js"])
        env = dict(entry.split("=", 1) for entry in config["config"]["Env"])
        self.assertEqual(env["PATH"], "/opt/app/.youeye-runtime:/usr/bin:/bin")
        self.assertEqual(env["NODE_ENV"], "production")
        self.assertEqual(env["HOSTNAME"], "0.0.0.0")
        self.assertNotIn("PORT", env)
        self.assertEqual(config["config"]["User"], "0")
        self.assertEqual(config["config"]["Labels"], {"org.opencontainers.image.version": "1.2.3"})
        self.assertIn("3000/tcp", config["config"]["ExposedPorts"])
        with tarfile.open(fileobj=io.BytesIO(app_layer)) as tar:
            entries = {m.name: m for m in tar.getmembers()}
        self.assertEqual(list(entries)[:2], ["opt", "opt/app"])
        self.assertEqual(entries["opt/app/.youeye-runtime/node"].mode, 0o755)
        self.assertEqual(entries["opt/app/server.js"].mode, 0o644)
        self.assertTrue(entries["opt/app/node_modules/alias"].issym())
        self.assertTrue(all(m.uid == 0 and m.gid == 0 and m.mtime == 1700000000 for m in entries.values()))
        self.assertFalse([n for n in os.listdir(self.work) if n.startswith(".oci-image-")])

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_env_file_port_wins_in_the_image(self):
        # The core containers start as `node --env-file-if-exists=<file> server.js` with the image's Env; Node never
        # lets an env file override a variable already set, so YouEye ID's PORT=3001 (id.env) must not meet one
        # from the image. Run the real node with exactly the image's Env.
        out = os.path.join(self.work, "image.tar")
        self.build(out)
        config = self.read_archive(out)[3]
        env = dict(entry.split("=", 1) for entry in config["config"]["Env"])
        env["PATH"] = os.path.dirname(shutil.which("node")) + ":" + env["PATH"]
        env_file = os.path.join(self.work, "id.env")
        with open(env_file, "w") as handle:
            handle.write("NODE_ENV='production'\nPORT='3001'\nHOSTNAME='0.0.0.0'\n")
        script = "console.log([process.env.PORT, process.env.HOSTNAME, process.env.NODE_ENV].join(' '))"
        printed = subprocess.run(["node", f"--env-file-if-exists={env_file}", "-e", script], env=env,
                                 capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(printed, "3001 0.0.0.0 production")
        # Without an env file, server.js's own default (3000) applies: nothing in the image sets one.
        printed = subprocess.run(["node", "-e", "console.log(process.env.PORT ?? 'unset')"], env=env,
                                 capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(printed, "unset")

    def test_empty_folders_in_the_layer(self):
        out = os.path.join(self.work, "image.tar")
        self.build(out, "--dir", "/run/youeye", "--dir", "/opt")
        members, index, manifest, config, blob = self.read_archive(out)
        with tarfile.open(fileobj=io.BytesIO(blob(manifest["layers"][-1]["digest"]))) as tar:
            entries = tar.getmembers()
        names = [m.name for m in entries]
        self.assertEqual(names[:2], ["opt", "opt/app"])
        self.assertEqual(names.count("opt"), 1)
        for name in ("run", "run/youeye"):
            member = next(m for m in entries if m.name == name)
            self.assertTrue(member.isdir())
            self.assertEqual((member.mode, member.uid, member.mtime), (0o755, 0, 1700000000))
        # A folder comes before what it holds.
        self.assertLess(names.index("run"), names.index("run/youeye"))
        for bad in ("run/youeye", "/", "/run/../etc", "/opt/app", "/opt/app/x"):
            result = self.build(os.path.join(self.work, "bad.tar"), "--dir", bad, check=False)
            self.assertNotEqual(result.returncode, 0, bad)
            self.assertIn("--dir", result.stderr)

    def test_control_panel_image_carries_the_core_run_folder(self):
        # youeye-control and youeye-id (both from the Control Panel's image) mount a tmpfs at Spine's corepart
        # RunDir; Incus hides it on a first start unless the image carries the folder.
        with open(os.path.join(SOURCE_DIR, "spine", "internal", "corepart", "parts.go")) as handle:
            run_dir = re.search(r'RunDir = "([^"]+)"', handle.read()).group(1)
        with open(os.path.join(SOURCE_DIR, ".youeye", "build", "control-panel")) as handle:
            script = handle.read()
        self.assertRegex(script, r'youeye_package_oci_image "\$standalone_root" --dir ' + re.escape(run_dir) + r'\n')

    def test_folder_without_runtime_needs_a_command(self):
        os.unlink(os.path.join(self.folder, ".youeye-runtime", "node"))
        out = os.path.join(self.work, "image.tar")
        result = self.build(out, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("give --cmd", result.stderr)
        self.assertFalse(os.path.exists(out))
        self.build(out, "--cmd", '["/opt/app/bin/start"]')
        self.assertEqual(self.read_archive(out)[3]["config"]["Entrypoint"], ["/opt/app/bin/start"])

    def test_special_file_refused(self):
        os.mkfifo(os.path.join(self.folder, "pipe"))
        out = os.path.join(self.work, "image.tar")
        result = self.build(out, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not a file, folder or link", result.stderr)
        self.assertFalse(os.path.exists(out))
        self.assertFalse([n for n in os.listdir(self.work) if n.startswith(".oci-image-")])

    def test_base_off_the_pin_refused(self):
        # A cached layer that does not match the pin is dropped and fetched again: the
        # registry here does not exist, so the build fails instead of using the wrong bytes.
        path = os.path.join(self.cache, digest(self.layer).replace(":", "-"))
        with open(path, "ab") as handle:
            handle.write(b"x")
        out = os.path.join(self.work, "image.tar")
        result = self.build(out, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(os.path.exists(path))
        self.assertFalse(os.path.exists(out))

    def add_package(self, name="libfake1", version="1.2-3", files=None, control_version=None):
        """A small Debian package in the cache, pinned in the base pin; returns its digest."""
        files = files or {"usr/lib/x86_64-linux-gnu/libfake.so.1.0.0": b"\x7fELF fake"}

        def tar_of(entries, compression):
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode="w:" + compression, format=tarfile.GNU_FORMAT) as tar:
                for entry_name, kind, data in entries:
                    info = tarfile.TarInfo(entry_name)
                    info.mtime, info.uid, info.gid, info.uname = 1600000000, 1000, 1000, "builder"
                    if kind == "dir":
                        info.type, info.mode = tarfile.DIRTYPE, 0o755
                        tar.addfile(info)
                    elif kind == "link":
                        info.type, info.mode, info.linkname = tarfile.SYMTYPE, 0o777, data
                        tar.addfile(info)
                    else:
                        info.size, info.mode = len(data), 0o644
                        tar.addfile(info, io.BytesIO(data))
            return buffer.getvalue()

        data_entries = [("./", "dir", None)]
        folders = set()
        for path in files:
            parts = path.split("/")[:-1]
            for depth in range(1, len(parts) + 1):
                folders.add("/".join(parts[:depth]))
        data_entries += [(f"./{folder}/", "dir", None) for folder in sorted(folders)]
        for path, data in files.items():
            if isinstance(data, str):
                data_entries.append((f"./{path}", "link", data))
            else:
                data_entries.append((f"./{path}", "file", data))
        control = (f"Package: {name}\nVersion: {control_version or version}\nArchitecture: amd64\n"
                   "Description: a test package\n").encode()
        control_tar = tar_of([("./", "dir", None), ("./control", "file", control),
                              ("./md5sums", "file", b"0123  usr/lib/x86_64-linux-gnu/libfake.so.1.0.0\n")], "gz")
        data_tar = tar_of(data_entries, "xz")

        def ar_member(member_name, data):
            header = f"{member_name:<16}{0:<12}{0:<6}{0:<6}{'100644':<8}{len(data):<10}`\n".encode()
            return header + data + (b"\n" if len(data) % 2 else b"")

        deb = b"!<arch>\n" + ar_member("debian-binary", b"2.0\n") + ar_member("control.tar.gz", control_tar) \
            + ar_member("data.tar.xz", data_tar)
        with open(os.path.join(self.cache, digest(deb).replace(":", "-")), "wb") as handle:
            handle.write(deb)
        with open(self.pin) as handle:
            pin = json.load(handle)
        pin.setdefault("packages", []).append({
            "name": name, "version": version, # Nothing listens on port 9 here: a fetch fails at once, with no name lookup.
            "urls": [f"https://127.0.0.1:9/{name}_{version}_amd64.deb"],
            "digest": digest(deb), "size": len(deb)})
        with open(self.pin, "w") as handle:
            json.dump(pin, handle)
        return digest(deb)

    def test_package_layer_between_base_and_folder(self):
        self.add_package(files={"usr/lib/x86_64-linux-gnu/libfake.so.1.0.0": b"\x7fELF fake",
                                "usr/lib/x86_64-linux-gnu/libfake.so.1": "libfake.so.1.0.0"})
        out = os.path.join(self.work, "image.tar")
        self.build(out)
        members, index, manifest, config, blob = self.read_archive(out)
        self.assertEqual(len(manifest["layers"]), 3)
        self.assertEqual(manifest["layers"][0]["digest"], digest(self.layer))
        package_layer = blob(manifest["layers"][1]["digest"])
        self.assertEqual(manifest["layers"][1]["mediaType"], "application/vnd.oci.image.layer.v1.tar")
        self.assertEqual(config["rootfs"]["diff_ids"][1], digest(package_layer))
        self.assertEqual(len(config["rootfs"]["diff_ids"]), 3)
        self.assertEqual([h["created_by"] for h in config["history"]][1:],
                         ["build-oci-image: Debian package libfake1 1.2-3", "build-oci-image: the folder at /opt/app"])
        with tarfile.open(fileobj=io.BytesIO(package_layer)) as tar:
            entries = {m.name: m for m in tar.getmembers()}
            control = tar.extractfile(entries["var/lib/dpkg/status.d/libfake1"]).read()
        names = list(entries)
        self.assertEqual(names[0], "usr")
        self.assertLess(names.index("usr/lib/x86_64-linux-gnu"), names.index("usr/lib/x86_64-linux-gnu/libfake.so.1"))
        self.assertEqual(entries["usr/lib/x86_64-linux-gnu/libfake.so.1"].linkname, "libfake.so.1.0.0")
        self.assertEqual(entries["usr/lib/x86_64-linux-gnu/libfake.so.1.0.0"].mode, 0o644)
        self.assertIn(b"Package: libfake1\n", control)
        self.assertIn("var/lib/dpkg/status.d/libfake1.md5sums", entries)
        self.assertTrue(all(m.uid == 0 and m.gid == 0 and m.uname == "" for m in entries.values()))
        # The same package gives the same layer: the image is still reproducible.
        second = os.path.join(self.work, "2.tar")
        self.build(second)
        with open(out, "rb") as a, open(second, "rb") as b:
            self.assertEqual(a.read(), b.read())

    def test_package_off_the_pin_refused(self):
        # A package whose control file names another version than the pin.
        self.add_package(control_version="9.9-9")
        out = os.path.join(self.work, "image.tar")
        result = self.build(out, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("the pin says libfake1 1.2-3", result.stderr)
        self.assertFalse(os.path.exists(out))
        self.assertFalse([n for n in os.listdir(self.work) if n.startswith(".oci-image-")])

    def test_cached_package_off_the_pin_refused(self):
        # Wrong cached bytes are dropped and fetched again; the url here does not exist, so the build fails.
        package = self.add_package()
        path = os.path.join(self.cache, package.replace(":", "-"))
        with open(path, "ab") as handle:
            handle.write(b"x")
        out = os.path.join(self.work, "image.tar")
        result = self.build(out, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("package libfake1 1.2-3", result.stderr)
        self.assertFalse(os.path.exists(path))
        self.assertFalse(os.path.exists(out))

    def test_bad_package_pin_refused(self):
        self.add_package()
        with open(self.pin) as handle:
            pin = json.load(handle)
        pin["packages"][0]["urls"] = ["http://deb.example.test/libfake1.deb"]
        with open(self.pin, "w") as handle:
            json.dump(pin, handle)
        result = self.build(os.path.join(self.work, "image.tar"), check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("needs one or more https urls", result.stderr)

    def module(self):
        sys.dont_write_bytecode = True  # no __pycache__ beside the script
        spec = importlib.util.spec_from_file_location("build_oci_image", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_package_outside_usr_refused(self):
        # The base is merged-/usr (/lib64 is a link to /usr/lib64): a package folder there would replace the link and
        # with it the program loader every binary in the image names.
        self.add_package(files={"lib64/ld-linux-x86-64.so.2": b"\x7fELF loader"})
        out = os.path.join(self.work, "image.tar")
        result = self.build(out, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("the base links /lib64 into /usr", result.stderr)
        self.assertFalse(os.path.exists(out))

    def test_unreadable_elf_refused_plainly(self):
        self.write(".youeye-runtime/node", b"\x7fELF\x02\x01" + b"\0" * 20, 0o755)
        result = self.build(os.path.join(self.work, "image.tar"), check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("an ELF file this build cannot read", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_runtime_libraries_must_be_in_the_image(self):
        # The folder's own runtime is a real ELF program that needs libc.so.6: the fake base has none, so the build
        # stops (Node.js 26 needing libatomic.so.1 on distroless was found only as a failed start on a box).
        if not os.path.isfile("/usr/bin/true") or not self.module().elf_needed("/usr/bin/true"):
            self.skipTest("needs a dynamically linked /usr/bin/true")
        shutil.copy("/usr/bin/true", os.path.join(self.folder, ".youeye-runtime", "node"))
        out = os.path.join(self.work, "image.tar")
        result = self.build(out, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("libc.so.6", result.stderr)
        self.assertIn("add the Debian package to the pin's packages", result.stderr)
        self.assertFalse(os.path.exists(out))
        needed = self.module().elf_needed("/usr/bin/true")
        self.assertIn("libc.so.6", needed)
        # Only where ld.so looks: /usr/lib64 is not on its path.
        self.add_package(name="liblib64", files={f"usr/lib64/{lib}": b"lib" for lib in needed})
        result = self.build(out, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("libc.so.6", result.stderr)
        # A package that carries them where ld.so looks lets the build through.
        self.add_package(files={f"usr/lib/x86_64-linux-gnu/{lib}": b"lib" for lib in needed})
        self.build(out)

    def test_bad_pin_refused(self):
        with open(self.pin) as handle:
            pin = json.load(handle)
        pin["platform"] = "linux/arm64"
        with open(self.pin, "w") as handle:
            json.dump(pin, handle)
        result = self.build(os.path.join(self.work, "image.tar"), check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("platform must be linux/amd64", result.stderr)


if __name__ == "__main__":
    unittest.main()
