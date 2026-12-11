package incus

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const (
	rebaseOldBase = "1111111111111111111111111111111111111111111111111111111111111111"
	rebaseNewBase = "2222222222222222222222222222222222222222222222222222222222222222"
	testPEM       = "-----BEGIN CERTIFICATE-----\nTESTCADDYROOT\n-----END CERTIFICATE-----\n"
)

// tree writes files ("path": "content"; content "->target" makes a link, a path ending in / a directory) under root.
func tree(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for rel, content := range files {
		p := filepath.Join(root, rel)
		if strings.HasSuffix(rel, "/") {
			if err := os.MkdirAll(p, 0755); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
			t.Fatal(err)
		}
		if target, ok := strings.CutPrefix(content, "->"); ok {
			if err := os.Symlink(target, p); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err := os.WriteFile(p, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
}

func readTree(t *testing.T, p string) string {
	t.Helper()
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read %s: %v", p, err)
	}
	return string(raw)
}

const baseStatus = "Package: base-files\nStatus: install ok installed\nVersion: 13.8\n\nPackage: curl\nStatus: install ok installed\nVersion: 8.14\n\n" +
	"Package: libc6\nStatus: install ok installed\nVersion: 2.41-12\n\nPackage: libgcc-s1\nStatus: install ok installed\nVersion: 14.2.0-19\nProvides: libgcc1 (= 1:14.2.0-19)\n\n" +
	"Package: python3\nStatus: install ok installed\nVersion: 3.13.5-1\n\nPackage: ca-certificates\nStatus: install ok installed\nVersion: 20250419\n"

// nodesourceDepends is the Depends of NodeSource's nodejs, which a container made before 0.7 has.
const nodesourceDepends = "Depends: libc6 (>= 2.28), libgcc1 (>= 1:3.4), python3, ca-certificates | ca-certs\n"

func oldRootFiles() map[string]string {
	return map[string]string{
		"etc/os-release":                 "VERSION_ID=\"12\"\n",
		"etc/passwd":                     "root:x:0:0:root:/root:/bin/bash\n_apt:x:42:65534::/nonexistent:/usr/sbin/nologin\n",
		"etc/hostname":                   "youeye-control\n",
		"etc/youeye/cli-token":           "token",
		"etc/youeye/trust/ca-bundle.crt": testPEM,
		"etc/youeye-control.env":         "A=1\n",
		"etc/.youeye-ui.bootstrap.env":   "B=2\n",
		"etc/motd":                       "old motd\n",
		"etc/tmpfiles.d/youeye.conf":     "d /run/youeye 0755\n",
		"etc/systemd/network/50-youeye-connections.network":                 "[Match]\n",
		"etc/systemd/system/youeye-control.service":                         "[Service]\n",
		"etc/systemd/system/youeye-control.service.d/spine-socket.conf":     "[Service]\n",
		"etc/systemd/system/multi-user.target.wants/youeye-control.service": "->/etc/systemd/system/youeye-control.service",
		"etc/systemd/system/multi-user.target.wants/e2scrub_reap.service":   "->/lib/systemd/system/e2scrub_reap.service",
		"etc/systemd/system/masked.service":                                 "->/dev/null",
		"etc/systemd/system/getty.target.wants/getty@tty1.service":          "->/lib/systemd/system/getty@.service",
		"etc/apt/sources.list.d/nodesource.sources":                         "Types: deb\n",
		"etc/apt/keyrings/nodesource.gpg":                                   "key",
		"etc/ssl/certs/ca-certificates.crt":                                 "OLD BUNDLE\n",
		"etc/ssl/certs/caddy-root.pem":                                      "->/usr/local/share/ca-certificates/caddy-root.crt",
		"etc/ssl/certs/abcd1234.0":                                          "->caddy-root.pem",
		"etc/ssl/certs/debian-ca.pem":                                       "->/usr/share/ca-certificates/mozilla/debian.crt",
		"usr/local/share/ca-certificates/caddy-root.crt":                    testPEM,
		"usr/bin/node":                          "node binary",
		"usr/lib/node_modules/npm/package.json": "{}",
		"opt/youeye-control/server.js":          "app",
		"opt/youeye-control/escape":             "->/etc/shadow",
		"root/.bash_history":                    "ls\n",
		"var/lib/dpkg/status": "Package: base-files\nStatus: install ok installed\nVersion: 12.4\n\n" +
			"Package: nodejs\nStatus: install ok installed\nVersion: 22.23.5-1nodesource1\n" + nodesourceDepends + "\n" +
			"Package: ca-certificates\nStatus: install ok installed\nVersion: 20230311\n\n" +
			"Package: pamtester\nStatus: install ok installed\nVersion: 0.1.2-4\n",
		"var/lib/dpkg/info/nodejs.list":                         "/.\n/usr\n/usr/bin\n/usr/bin/node\n/usr/lib\n/usr/lib/node_modules\n/usr/lib/node_modules/npm\n/usr/lib/node_modules/npm/package.json\n/usr/share/doc/nodejs/gone\n",
		"var/lib/dpkg/info/nodejs.md5sums":                      "md5",
		"var/lib/dpkg/info/pamtester.list":                      "/usr/bin/pamtester\n",
		"usr/bin/pamtester":                                     "pamtester",
		"var/lib/youeye-state/core-selection/core-release.json": "{\"release\":\"0.6.24\"}",
		"var/lib/myapp/state":                                   "app state",
		"var/lib/apt/lists/old_Packages":                        "old list",
		"var/spool/cron/crontabs/root":                          "0 3 * * * /opt/youeye-control/nightly\n",
		"var/log/journal/0123abcd/system.journal":               "old journal",
		"var/log/myapp/app.log":                                 "app log",
		"var/log/apt/history.log":                               "old apt history",
		"etc/systemd/journald.conf.d/50-youeye-limits.conf":     "[Journal]\nSystemMaxUse=128M\nMaxRetentionSec=14day\n",
		"etc/systemd/resolved.conf.d/youeye.conf":               "[Resolve]\n",
	}
}

func newBaseFiles() map[string]string {
	return map[string]string{
		"etc/os-release":  "VERSION_ID=\"13\"\n",
		"etc/passwd":      "root:x:0:0:root:/root:/bin/bash\n",
		"etc/hostname":    "debian\n",
		"etc/motd":        "new motd\n",
		"etc/tmpfiles.d/": "",
		"etc/systemd/system/multi-user.target.wants/systemd-networkd.service": "->/lib/systemd/system/systemd-networkd.service",
		"etc/systemd/system/getty.target.wants/getty@tty1.service":            "->/lib/systemd/system/getty@.service",
		"etc/ssl/certs/ca-certificates.crt":                                   "NEW BUNDLE\n",
		"etc/apt/sources.list.d/":                                             "",
		"usr/bin/":                                                            "",
		"usr/lib/":                                                            "",
		"usr/local/share/ca-certificates/":                                    "",
		"var/lib/dpkg/status":                                                 baseStatus,
		"var/lib/dpkg/info/base-files.list":                                   "/etc/os-release\n",
		"var/lib/apt/lists/":                                                  "",
		"var/log/journal/":                                                    "",
		"var/log/apt/":                                                        "",
		"etc/systemd/journald.conf.d/":                                        "",
		"opt/":                                                                "",
	}
}

type rebaseFixture struct {
	t        *testing.T
	dataset  string // the container's dataset while it is not mounted
	instance map[string]any
	newBase  string
	calls    []string
	failSet  string // an incus config set argument that fails
	zfs      string
	mounted  string
}

func newRebaseFixture(t *testing.T) (*rebaseFixture, RebaseHost) {
	t.Helper()
	dir := t.TempDir()
	f := &rebaseFixture{t: t, dataset: filepath.Join(dir, "dataset"), newBase: filepath.Join(dir, "newbase"), zfs: "no\t10737418240\n"}
	tree(t, filepath.Join(f.dataset, "rootfs"), oldRootFiles())
	tree(t, f.dataset, map[string]string{"metadata.yaml": "old metadata\n", "templates/hosts.tpl": "old"})
	tree(t, f.newBase, newBaseFiles())
	images := filepath.Join(dir, "images")
	tree(t, images, map[string]string{rebaseNewBase: "metadata", rebaseNewBase + ".rootfs": strings.Repeat("x", 1024)})
	f.instance = map[string]any{
		"name": "youeye-control", "type": "container", "status": "Stopped",
		"config": map[string]string{"volatile.base_image": rebaseOldBase, "image.os": "Debian", "image.release": "bookworm",
			"image.old_only": "x", "volatile.last_state.idmap": "[]", "volatile.uuid": "u-1"},
		"expanded_devices": map[string]map[string]string{"root": {"type": "disk", "pool": "default", "path": "/"}},
	}
	host := RebaseHost{
		ImagesDir: images,
		WorkRoot:  filepath.Join(dir, "work"),
		Query: func(ctx context.Context, p string) ([]byte, error) {
			switch p {
			case "/1.0/instances/youeye-control?project=default":
				return json.Marshal(f.instance)
			case "/1.0/images/" + rebaseNewBase + "?project=default":
				return json.Marshal(map[string]any{"fingerprint": rebaseNewBase, "type": "container", "architecture": "x86_64",
					"properties": map[string]string{"os": "Debian", "release": "trixie", "serial": "20261209_05:24"}})
			case "/1.0/storage-pools/default":
				return []byte(`{"driver": "zfs", "config": {"zfs.pool_name": "default/incus"}}`), nil
			}
			return nil, fmt.Errorf("not found: %s", p)
		},
		Run: func(ctx context.Context, name string, args ...string) ([]byte, error) {
			line := name + " " + strings.Join(args, " ")
			switch name {
			case "zfs":
				f.calls = append(f.calls, line)
				return []byte(f.zfs), nil
			case "unsquashfs":
				f.calls = append(f.calls, "unsquashfs")
				dest := args[len(args)-2]
				return exec.Command("cp", "-a", "--no-target-directory", f.newBase, dest).CombinedOutput()
			case "tar":
				f.calls = append(f.calls, "tar")
				tree(t, args[len(args)-1], map[string]string{"metadata.yaml": "new metadata\n", "templates/hostname.tpl": "new"})
				return nil, nil
			case "cp":
				out, err := exec.Command(name, args...).CombinedOutput()
				if err != nil {
					return out, fmt.Errorf("%s: %v: %s", line, err, out)
				}
				return out, nil
			case "incus":
				f.calls = append(f.calls, line)
				if f.mounted != "" {
					// Incus mounts the dataset to change the keys and takes a mount of ours along.
					return nil, fmt.Errorf("the keys were changed with the dataset mounted at %s", f.mounted)
				}
				if f.failSet != "" && strings.Contains(line, f.failSet) {
					return nil, fmt.Errorf("incus refused")
				}
				return nil, nil
			}
			return nil, fmt.Errorf("unexpected command %s", line)
		},
		Mount: func(dataset, target string) error {
			if dataset != "default/incus/containers/youeye-control" {
				return fmt.Errorf("unexpected dataset %s", dataset)
			}
			f.mounted = target
			if err := os.Remove(target); err != nil { // the empty mount point; os.Rename never replaces a directory
				return err
			}
			return os.Rename(f.dataset, target)
		},
		Unmount: func(target string) error {
			if target != f.mounted {
				return fmt.Errorf("unexpected unmount %s", target)
			}
			f.mounted = ""
			if err := os.Rename(target, f.dataset); err != nil {
				return err
			}
			return os.Mkdir(target, 0700)
		},
	}
	return f, host
}

func (f *rebaseFixture) root(rel string) string { return filepath.Join(f.dataset, "rootfs", rel) }

func (f *rebaseFixture) config() map[string]string { return f.instance["config"].(map[string]string) }

func TestRebaseContainerCarriesYouEyeFilesOntoTheNewRoot(t *testing.T) {
	f, host := newRebaseFixture(t)
	result, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase)
	if err != nil {
		t.Fatalf("RebaseContainer: %v", err)
	}
	if result != (RebaseResult{State: "rebased", Name: "youeye-control", From: rebaseOldBase, To: rebaseNewBase, Release: "trixie"}) {
		t.Fatalf("result = %+v", result)
	}
	if f.mounted != "" {
		t.Fatal("the dataset was left mounted")
	}
	for rel, want := range map[string]string{
		"etc/os-release":               "VERSION_ID=\"13\"\n",
		"etc/motd":                     "new motd\n",
		"etc/hostname":                 "youeye-control\n",
		"etc/youeye/cli-token":         "token",
		"etc/youeye-control.env":       "A=1\n",
		"etc/.youeye-ui.bootstrap.env": "B=2\n",
		"etc/tmpfiles.d/youeye.conf":   "d /run/youeye 0755\n",
		"etc/systemd/network/50-youeye-connections.network":             "[Match]\n",
		"etc/systemd/system/youeye-control.service":                     "[Service]\n",
		"etc/systemd/system/youeye-control.service.d/spine-socket.conf": "[Service]\n",
		"etc/apt/sources.list.d/nodesource.sources":                     "Types: deb\n",
		"etc/apt/keyrings/nodesource.gpg":                               "key",
		"usr/bin/node":                                                  "node binary", // the UI's copy of its runtime
		"opt/youeye-control/server.js":                                  "app",
		"root/.bash_history":                                            "ls\n",
		"etc/ssl/certs/ca-certificates.crt":                             "NEW BUNDLE\n" + testPEM,
		"var/lib/youeye-state/core-selection/core-release.json":         `{"release":"0.6.24"}`,
		"var/lib/myapp/state":                                           "app state",
		"var/spool/cron/crontabs/root":                                  "0 3 * * * /opt/youeye-control/nightly\n",
		"var/log/journal/0123abcd/system.journal":                       "old journal",
		"var/log/myapp/app.log":                                         "app log",
		"etc/systemd/journald.conf.d/50-youeye-limits.conf":             "[Journal]\nSystemMaxUse=128M\n",
		"etc/systemd/resolved.conf.d/youeye.conf":                       "[Resolve]\n",
	} {
		if got := readTree(t, f.root(rel)); got != want {
			t.Errorf("/%s = %q, want %q", rel, got, want)
		}
	}
	for rel, want := range map[string]string{
		"etc/systemd/system/multi-user.target.wants/youeye-control.service": "/etc/systemd/system/youeye-control.service",
		"etc/systemd/system/masked.service":                                 "/dev/null",
		"etc/ssl/certs/caddy-root.pem":                                      "/usr/local/share/ca-certificates/caddy-root.crt",
		"etc/ssl/certs/abcd1234.0":                                          "caddy-root.pem",
		"opt/youeye-control/escape":                                         "/etc/shadow",
	} {
		if got, err := os.Readlink(f.root(rel)); err != nil || got != want {
			t.Errorf("/%s links to %q (%v), want %q", rel, got, err, want)
		}
	}
	for _, rel := range []string{
		"etc/systemd/system/multi-user.target.wants/e2scrub_reap.service", // the old base's own
		"etc/ssl/certs/debian-ca.pem",
		"usr/bin/pamtester", // a Debian package of the old release is not carried
		"var/lib/dpkg/info/pamtester.list",
		// NodeSource's nodejs: a native app runs the Node.js of its own package, and the UI its copy in /usr/bin.
		"usr/lib/node_modules/npm/package.json",
		"var/lib/dpkg/info/nodejs.md5sums",
		"var/lib/dpkg/info/nodejs.list",
		"usr/share/doc/nodejs/gone",
		"var/lib/apt/lists/old_Packages", // the new base's own folder: its old entries are not carried
		"var/log/apt/history.log",
	} {
		if _, err := os.Lstat(f.root(rel)); !os.IsNotExist(err) {
			t.Errorf("/%s was carried: %v", rel, err)
		}
	}
	if status := readTree(t, f.root("var/lib/dpkg/status")); status != baseStatus {
		t.Errorf("dpkg status = %q", status)
	}
	if got := readTree(t, filepath.Join(f.dataset, "metadata.yaml")); got != "new metadata\n" {
		t.Errorf("metadata.yaml = %q", got)
	}
	if _, err := os.Stat(filepath.Join(f.dataset, "templates", "hostname.tpl")); err != nil {
		t.Errorf("the new templates are missing: %v", err)
	}
	entries, _ := os.ReadDir(f.dataset)
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	if fmt.Sprint(names) != "[metadata.yaml rootfs templates]" {
		t.Errorf("the dataset holds %v", names)
	}
	want := []string{
		"zfs get -Hp -o value mounted,available default/incus/containers/youeye-control", "unsquashfs", "tar",
		"incus config unset youeye-control image.old_only",
		"incus config set youeye-control image.os=Debian image.release=trixie image.serial=20261209_05:24",
		"incus config set youeye-control volatile.base_image=" + rebaseNewBase,
	}
	if fmt.Sprint(f.calls) != fmt.Sprint(want) {
		t.Errorf("calls:\n%s\nwant:\n%s", strings.Join(f.calls, "\n"), strings.Join(want, "\n"))
	}
}

// The base keys are the commit: when Incus refuses them the old root and metadata are back and nothing is left over.
func TestRebaseContainerPutsTheOldRootBackWhenTheCommitFails(t *testing.T) {
	f, host := newRebaseFixture(t)
	f.failSet = "volatile.base_image="
	_, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase)
	if err == nil || IsRebaseRefusal(err) || !strings.Contains(err.Error(), "recording the new base image") {
		t.Fatalf("RebaseContainer = %v, want the commit's failure", err)
	}
	if got := readTree(t, f.root("etc/os-release")); got != "VERSION_ID=\"12\"\n" {
		t.Fatalf("os-release after a failed commit = %q", got)
	}
	if got := readTree(t, filepath.Join(f.dataset, "metadata.yaml")); got != "old metadata\n" {
		t.Fatalf("metadata.yaml = %q", got)
	}
	if _, err := os.Stat(f.root("usr/bin/pamtester")); err != nil {
		t.Fatalf("the old root is not whole: %v", err)
	}
	for _, leftover := range []string{rebaseNewRoot, rebaseOldRoot, rebaseNewMetadata, rebaseMarker, "metadata.yaml" + rebaseOldSuffix} {
		if _, err := os.Lstat(filepath.Join(f.dataset, leftover)); !os.IsNotExist(err) {
			t.Errorf("%s is left over: %v", leftover, err)
		}
	}
	if f.mounted != "" {
		t.Fatal("the dataset was left mounted")
	}
}

func TestRebaseContainerRefusesBeforeChangingAnything(t *testing.T) {
	cases := map[string]struct {
		change func(f *rebaseFixture)
		want   string
	}{
		"running":      {func(f *rebaseFixture) { f.instance["status"] = "Running" }, "must be stopped"},
		"not Debian":   {func(f *rebaseFixture) { f.config()["image.os"] = "" }, "not a Debian container"},
		"a VM":         {func(f *rebaseFixture) { f.instance["type"] = "virtual-machine" }, "not a system container"},
		"shifted root": {func(f *rebaseFixture) { f.config()["volatile.last_state.idmap"] = `[{"Hostid":1000000}]` }, "not unshifted"},
		"in use":       {func(f *rebaseFixture) { f.zfs = "yes\t10737418240\n" }, "is mounted"},
		"little space": {func(f *rebaseFixture) { f.zfs = "no\t1000\n" }, "the rebase needs"},
		"a user": {func(f *rebaseFixture) {
			tree(f.t, f.root(""), map[string]string{"etc/passwd": "root:x:0:0::/root:/bin/sh\nalice:x:1000:1000::/home/alice:/bin/sh\n"})
		}, "the user alice (uid 1000) would be lost"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			f, host := newRebaseFixture(t)
			c.change(f)
			_, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase)
			if !IsRebaseRefusal(err) || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("RebaseContainer = %v, want a refusal saying %q", err, c.want)
			}
			if got := readTree(t, f.root("etc/os-release")); got != "VERSION_ID=\"12\"\n" {
				t.Fatalf("os-release = %q", got)
			}
			for _, leftover := range []string{rebaseNewRoot, rebaseNewMetadata, rebaseMarker} {
				if _, err := os.Lstat(filepath.Join(f.dataset, leftover)); !os.IsNotExist(err) {
					t.Errorf("%s is left over: %v", leftover, err)
				}
			}
			for _, call := range f.calls {
				if strings.HasPrefix(call, "incus") {
					t.Fatalf("the refusal changed the config: %v", f.calls)
				}
			}
		})
	}
}

func TestRebaseContainerOnTheBaseItRunsOnDoesNothing(t *testing.T) {
	f, host := newRebaseFixture(t)
	f.config()["volatile.base_image"] = rebaseNewBase
	result, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase)
	// It only looks for what a rebase cut short left in the dataset: nothing here.
	if err != nil || result.State != "current" || fmt.Sprint(f.calls) != "[zfs get -Hp -o value mounted,available default/incus/containers/youeye-control]" {
		t.Fatalf("RebaseContainer = %+v, %v, calls %v", result, err, f.calls)
	}
	if got := readTree(t, f.root("etc/os-release")); got != "VERSION_ID=\"12\"\n" || f.mounted != "" {
		t.Fatalf("os-release = %q, mounted %q", got, f.mounted)
	}
	// A running container on its base is not looked at.
	f.instance["status"] = "Running"
	f.calls = nil
	if result, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase); err != nil || result.State != "current" || len(f.calls) != 0 {
		t.Fatalf("running: RebaseContainer = %+v, %v, calls %v", result, err, f.calls)
	}
}

// A rebase whose commit went through and that was cut short before its old root went leaves that root behind: the
// next call, which finds the container current, removes it.
func TestRebaseContainerRemovesTheOldRootOfACommittedRebaseOnACurrentContainer(t *testing.T) {
	f, host := newRebaseFixture(t)
	f.config()["volatile.base_image"] = rebaseNewBase
	tree(t, f.dataset, map[string]string{rebaseOldRoot + "/etc/os-release": "VERSION_ID=\"12\"\n", rebaseMarker: `{"to":"` + rebaseNewBase + `","templates":true}`})
	result, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase)
	if err != nil || result.State != "current" {
		t.Fatalf("RebaseContainer = %+v, %v", result, err)
	}
	for _, leftover := range []string{rebaseOldRoot, rebaseMarker} {
		if _, err := os.Lstat(filepath.Join(f.dataset, leftover)); !os.IsNotExist(err) {
			t.Errorf("%s is left over: %v", leftover, err)
		}
	}
	if _, err := os.Stat(f.root("etc/youeye/cli-token")); err != nil || f.mounted != "" {
		t.Fatalf("the root went with it: %v (mounted %q)", err, f.mounted)
	}
	for _, call := range f.calls {
		if strings.HasPrefix(call, "incus") {
			t.Fatalf("settling changed the config: %v", f.calls)
		}
	}
}

// Running out of space before the swap is a refusal: the old root is untouched and the container keeps its base.
func TestRebaseContainerRunningOutOfSpaceBeforeTheSwapIsARefusal(t *testing.T) {
	f, host := newRebaseFixture(t)
	run := host.Run
	host.Run = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "cp" {
			return nil, fmt.Errorf("cp %s: exit status 1: cp: error writing: No space left on device", strings.Join(args, " "))
		}
		return run(ctx, name, args...)
	}
	_, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase)
	if !IsRebaseRefusal(err) || !strings.Contains(err.Error(), "ran out of space") {
		t.Fatalf("RebaseContainer = %v, want a refusal", err)
	}
	if got := readTree(t, f.root("etc/os-release")); got != "VERSION_ID=\"12\"\n" || f.mounted != "" {
		t.Fatalf("os-release = %q, mounted %q", got, f.mounted)
	}
	for _, leftover := range []string{rebaseNewRoot, rebaseNewMetadata, rebaseMarker} {
		if _, err := os.Lstat(filepath.Join(f.dataset, leftover)); !os.IsNotExist(err) {
			t.Errorf("%s is left over: %v", leftover, err)
		}
	}
	// What is carried counts: a pool with room for the image but not for the carried files refuses before unpacking.
	f, host = newRebaseFixture(t)
	tree(t, f.root(""), map[string]string{"opt/youeye-control/big": strings.Repeat("b", 4<<20)})
	f.zfs = fmt.Sprintf("no\t%d\n", int64(4*1024+256<<20+rebaseReserve+1<<20))
	if _, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase); !IsRebaseRefusal(err) || !strings.Contains(err.Error(), "the rebase needs") {
		t.Fatalf("RebaseContainer with the carried files short of space = %v", err)
	}
	if fmt.Sprint(f.calls) != "[zfs get -Hp -o value mounted,available default/incus/containers/youeye-control]" {
		t.Fatalf("calls = %v", f.calls)
	}
}

// When Incus reports the last key as failed but wrote it, the rebase is committed: the new root stays.
func TestRebaseContainerKeepsACommitWhoseAnswerWasLost(t *testing.T) {
	f, host := newRebaseFixture(t)
	f.failSet = "volatile.base_image="
	query := host.Query
	host.Query = func(ctx context.Context, p string) ([]byte, error) {
		if p == "/1.0/instances/youeye-control?project=default" && slices.Contains(f.calls, "incus config set youeye-control volatile.base_image="+rebaseNewBase) {
			f.config()["volatile.base_image"] = rebaseNewBase
		}
		return query(ctx, p)
	}
	result, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase)
	if err != nil || result.State != "rebased" {
		t.Fatalf("RebaseContainer = %+v, %v", result, err)
	}
	if got := readTree(t, f.root("etc/os-release")); got != "VERSION_ID=\"13\"\n" {
		t.Fatalf("os-release = %q", got)
	}
	if _, err := os.Lstat(filepath.Join(f.dataset, rebaseOldRoot)); !os.IsNotExist(err) {
		t.Fatalf("the old root is left over: %v", err)
	}
}

// A rebase cut short after the swap and before its commit is undone by the next one, which starts from the old root.
func TestRebaseContainerUndoesAnUncommittedSwap(t *testing.T) {
	f, host := newRebaseFixture(t)
	if err := os.Rename(filepath.Join(f.dataset, "rootfs"), filepath.Join(f.dataset, rebaseOldRoot)); err != nil {
		t.Fatal(err)
	}
	tree(t, filepath.Join(f.dataset, "rootfs"), map[string]string{"etc/os-release": "half\n"})
	tree(t, f.dataset, map[string]string{rebaseMarker: `{"to":"` + rebaseNewBase + `"}`, rebaseNewRoot + "/x": "partial"})
	if _, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase); err != nil {
		t.Fatalf("RebaseContainer: %v", err)
	}
	if got := readTree(t, f.root("etc/youeye/cli-token")); got != "token" {
		t.Fatalf("the carried token = %q: the rebase did not start from the old root", got)
	}
	if got := readTree(t, f.root("etc/os-release")); got != "VERSION_ID=\"13\"\n" {
		t.Fatalf("os-release = %q", got)
	}
	if _, err := os.Lstat(filepath.Join(f.dataset, rebaseOldRoot)); !os.IsNotExist(err) {
		t.Fatalf("the old root is left over: %v", err)
	}
}

// A rebase cut short after its commit only left its old root: the next rebase removes it and starts from the
// committed root.
func TestRebaseContainerFinishesACommittedSwap(t *testing.T) {
	f, host := newRebaseFixture(t)
	const between = "3333333333333333333333333333333333333333333333333333333333333333"
	f.config()["volatile.base_image"] = between
	tree(t, f.dataset, map[string]string{rebaseOldRoot + "/etc/os-release": "older\n", rebaseMarker: `{"to":"` + between + `"}`})
	result, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseNewBase)
	if err != nil || result.From != between {
		t.Fatalf("RebaseContainer = %+v, %v", result, err)
	}
	if got := readTree(t, f.root("etc/youeye/cli-token")); got != "token" {
		t.Fatalf("the carried token = %q", got)
	}
	if _, err := os.Lstat(filepath.Join(f.dataset, rebaseOldRoot)); !os.IsNotExist(err) {
		t.Fatalf("the old root is left over: %v", err)
	}
}

func TestRootPathStaysInsideTheRoot(t *testing.T) {
	root := t.TempDir()
	tree(t, root, map[string]string{
		"up":             "->../../../..",
		"abs":            "->/etc",
		"etc/real":       "x",
		"loop":           "->loop",
		"usr/lib/thing":  "y",
		"lib":            "->usr/lib",
		"etc/youeye/key": "k",
	})
	for rel, want := range map[string]string{
		"up/etc/real":        "etc/real",
		"abs/real":           "etc/real",
		"lib/thing":          "usr/lib/thing",
		"../../etc/real":     "etc/real",
		"etc/youeye/../real": "etc/real",
		"up":                 "up", // the last component is never followed
	} {
		got, err := rootPath(root, rel)
		if err != nil || got != filepath.Join(root, want) {
			t.Errorf("rootPath(%s) = %s, %v; want %s", rel, got, err, filepath.Join(root, want))
		}
	}
	if _, err := rootPath(root, "loop/x"); err == nil {
		t.Error("rootPath followed a loop")
	}
}

// An uncommitted swap found on a container that runs on the base it names (the pin went back) is undone: the old root
// comes back, and templates the swap moved in for a container that had none go.
func TestRebaseContainerUndoesAnUncommittedSwapOnACurrentContainer(t *testing.T) {
	f, host := newRebaseFixture(t)
	if err := os.RemoveAll(filepath.Join(f.dataset, "templates")); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(f.dataset, "rootfs"), filepath.Join(f.dataset, rebaseOldRoot)); err != nil {
		t.Fatal(err)
	}
	tree(t, f.dataset, map[string]string{
		"rootfs/etc/os-release":  "VERSION_ID=\"13\"\n",
		"templates/hostname.tpl": "new",
		rebaseMarker:             `{"to":"` + rebaseNewBase + `","templates":false}`,
	})
	result, err := RebaseContainer(context.Background(), host, "youeye-control", rebaseOldBase)
	if err != nil || result.State != "current" {
		t.Fatalf("RebaseContainer = %+v, %v", result, err)
	}
	if got := readTree(t, f.root("etc/os-release")); got != "VERSION_ID=\"12\"\n" {
		t.Fatalf("os-release = %q", got)
	}
	for _, leftover := range []string{"templates", rebaseOldRoot, rebaseMarker} {
		if _, err := os.Lstat(filepath.Join(f.dataset, leftover)); !os.IsNotExist(err) {
			t.Errorf("%s is left over: %v", leftover, err)
		}
	}
}
