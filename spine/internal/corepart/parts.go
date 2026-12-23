package corepart

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The core containers.
const (
	Control  = "youeye-control"
	Identity = "youeye-id"
	UI       = "youeye-ui"
	// AgentServer is youeye-api, the box's API for AI agents (/mcp): made from the Control Panel's image after a System
	// update commits and at Spine's start (spine/internal/apihost), never inside an update.
	AgentServer = "youeye-api"
	// Drive is youeye-drive (the people's files over WebDAV, SMB and drive.<domain>): the Control Panel's keeper makes
	// it, Spine only knows its name.
	Drive = "youeye-drive"
)

// Host folders. Each core container's own files live on the host and are mounted read-only; nothing is written
// into a container after it is made. The Control Panel's and YouEye ID's are on State, which the Control Panel
// does not see (YouEye ID's login and token stay out of its reach); the dashboard's is on Data, where the Control
// Panel writes the dashboard's release files.
var (
	StateRoot = "/var/lib/youeye-state/core"
	DataRoot  = "/var/lib/youeye/core"
	// ReleaseCache is the host's release cache, which the Control Panel reads.
	ReleaseCache = "/var/lib/youeye-state/release-cache"
)

// ControlEtc is the Control Panel's /etc/youeye: control.env, sso.env, cli-token, ui-bridge-token, the Incus client
// certificate and key, core-component.json.
func ControlEtc() string { return filepath.Join(StateRoot, "control", "etc") }

// ControlSelection is the Control Panel's /var/lib/youeye-state/core-selection: the selected core-release.json.
func ControlSelection() string { return filepath.Join(StateRoot, "control", "selection") }

// IdentityEtc is YouEye ID's /etc/youeye-id: id.env, database.url, service-token, control-address.
func IdentityEtc() string { return filepath.Join(StateRoot, "id", "etc") }

// UIEtc is the dashboard's /etc/youeye: ui.env, ui-bridge-token, agent-bridge-token, core-component.json, release.json.
func UIEtc() string { return filepath.Join(DataRoot, "ui", "etc") }

// APIEtc is youeye-api's /etc/youeye-api: api.env and its keys for YouEye ID and the dashboard.
func APIEtc() string { return filepath.Join(StateRoot, "api", "etc") }

// VaultDir is the people's app keys (one folder per app, one file per person), which the Control Panel writes;
// youeye-api reads it at APIVault, so an agent's call to an app carries the person's own key.
var VaultDir = "/var/lib/youeye/vault"

// APIVault is where youeye-api reads the vault.
const APIVault = "/var/lib/youeye-api/vault"

// Paths inside the containers.
const (
	// AppDir is where an image built from a standalone folder carries it.
	AppDir = "/opt/app"
	// Node is the folder's own Node.js.
	Node = AppDir + "/.youeye-runtime/node"
	// RunDir is a small tmpfs in each container for the sockets Incus proxies in (the images have no /run of
	// their own to rely on). The Control Panel's image carries the empty folder (.youeye/build/control-panel
	// --dir): Incus mounts its own tmpfs over an empty or missing /run on an OCI container's first start, after
	// the container's devices, which hid this one and failed the proxy devices' listen.
	RunDir = "/run/youeye"
	// SpineSocket is Spine's socket in the Control Panel.
	SpineSocket = RunDir + "/youeye.sock"
	// DoorSocket is Spine's narrow door in YouEye ID.
	DoorSocket = RunDir + "/spine.sock"
	// ControlEnv, SSOEnv, IdentityEnv and UIEnv are the env files the start commands read.
	ControlEnv  = "/etc/youeye/control.env"
	SSOEnv      = "/etc/youeye/sso.env"
	IdentityEnv = "/etc/youeye-id/id.env"
	UIEnv       = "/etc/youeye/ui.env"
	// APIEnv is youeye-api's env file; APIBinary the static binary the Control Panel's image carries beside its Node.js.
	APIEnv    = "/etc/youeye-api/api.env"
	APIBinary = AppDir + "/.youeye-runtime/youeye-api"
)

func nodeCommand(envFiles ...string) string {
	parts := []string{Node}
	for _, file := range envFiles {
		parts = append(parts, "--env-file-if-exists="+file)
	}
	return strings.Join(append(parts, AppDir+"/server.js"), " ")
}

// ControlCommand, IdentityCommand and UICommand are the start commands.
var (
	ControlCommand  = nodeCommand(ControlEnv, SSOEnv)
	IdentityCommand = nodeCommand(IdentityEnv)
	UICommand       = nodeCommand(UIEnv)
	APICommand      = APIBinary + " serve --config " + APIEnv
)

func readOnly(source, path string) map[string]string {
	return map[string]string{"type": "disk", "source": source, "path": path, "readonly": "true", "shift": "true"}
}

// HostFlock is the host's flock(1), mounted read-only at the same path in the Control Panel: its image has no
// util-linux, and its locks on Data (core-lifecycle.flock, core-admission.flock and the app update locks) are the
// ones Spine takes on the host, so it takes them with the host's tool (it needs only the C library, which the image's
// base has).
const HostFlock = "/usr/bin/flock"

func runDir() map[string]string {
	return map[string]string{"type": "disk", "source": "tmpfs:", "path": RunDir}
}

// Image is a loaded image.
type Image struct {
	Fingerprint string
	Digest      string
}

// ControlSpec is youeye-control: the data disk, its folders, the host's memory and route files, Spine's socket and
// the localhost port Spine and the CLI call.
func ControlSpec(image Image, ip, hostSocket string, port int) Spec {
	return Spec{
		Name: Control, Fingerprint: image.Fingerprint, Digest: image.Digest, IP: ip, Command: ControlCommand,
		Devices: map[string]map[string]string{
			"youeye-data":          {"type": "disk", "source": "/var/lib/youeye", "path": "/var/lib/youeye", "shift": "true"},
			"youeye-etc":           readOnly(ControlEtc(), "/etc/youeye"),
			"youeye-selection":     readOnly(ControlSelection(), "/var/lib/youeye-state/core-selection"),
			"youeye-release-cache": readOnly(ReleaseCache, "/var/lib/youeye-state/release-cache"),
			"host-meminfo":         {"type": "disk", "source": "/proc/meminfo", "path": "/host/proc/meminfo"},
			"host-flock":           {"type": "disk", "source": HostFlock, "path": HostFlock, "readonly": "true"},
			// Read-only: the Control Panel refuses a route view it could write (`hostRouteCIDRs` in lib/incus/app-network.ts),
			// and with it every app network.
			"youeye-host-ipv4-routes": {"type": "disk", "source": "/proc/net/route", "path": "/host/proc/net/route", "readonly": "true"},
			"youeye-run":              runDir(),
			"youeye-socket": {"type": "proxy", "bind": "container", "connect": "unix:" + hostSocket,
				"listen": "unix:" + SpineSocket, "uid": "0", "gid": "0", "mode": "0600"},
			fmt.Sprintf("port%d", port): {"type": "proxy", "bind": "host",
				"listen": fmt.Sprintf("tcp:127.0.0.1:%d", port), "connect": fmt.Sprintf("tcp:127.0.0.1:%d", port)},
		},
	}
}

// IdentitySpec is youeye-id: its folder and Spine's narrow door only, behind its network rules (acl).
func IdentitySpec(image Image, ip, hostDoor, acl string) Spec {
	return Spec{
		Name: Identity, Fingerprint: image.Fingerprint, Digest: image.Digest, IP: ip, Command: IdentityCommand,
		NIC: map[string]string{"security.acls": acl,
			"security.acls.default.ingress.action": "reject", "security.acls.default.egress.action": "reject"},
		Devices: map[string]map[string]string{
			"youeye-etc": readOnly(IdentityEtc(), "/etc/youeye-id"),
			"youeye-run": runDir(),
			"spine-door": {"type": "proxy", "bind": "container", "connect": "unix:" + hostDoor,
				"listen": "unix:" + DoorSocket, "uid": "0", "gid": "0", "mode": "0600"},
		},
	}
}

// APISpec is youeye-api: its own folder and the people's app keys, both read-only (no Incus certificate, no Spine
// socket, no other data), behind its network rules (acl).
func APISpec(image Image, ip, acl string) Spec {
	return Spec{
		Name: AgentServer, Fingerprint: image.Fingerprint, Digest: image.Digest, IP: ip, Command: APICommand,
		Config: map[string]string{"limits.memory": "128MiB", "limits.cpu.priority": "5"},
		NIC: map[string]string{"security.acls": acl,
			"security.acls.default.ingress.action": "reject", "security.acls.default.egress.action": "reject"},
		Devices: map[string]map[string]string{
			"youeye-etc":   readOnly(APIEtc(), "/etc/youeye-api"),
			"youeye-vault": readOnly(VaultDir, APIVault),
		},
	}
}

// UIDataDir is the dashboard's data folder, the same path on the host and in the container.
const UIDataDir = "/var/lib/youeye/ui-data"

// UISpec is youeye-ui: its data folder and its own folder.
func UISpec(image Image, ip string) Spec {
	return Spec{
		Name: UI, Fingerprint: image.Fingerprint, Digest: image.Digest, IP: ip, Command: UICommand,
		Config: map[string]string{"boot.autostart.priority": "90", "limits.cpu.priority": "10"},
		Devices: map[string]map[string]string{
			"volume0":    {"type": "disk", "source": UIDataDir, "path": UIDataDir, "shift": "true"},
			"youeye-etc": readOnly(UIEtc(), "/etc/youeye"),
		},
	}
}

// EnsureFolders makes the host folders a spec mounts (root's alone; read-only in the container).
func EnsureFolders(spec Spec) error {
	for _, device := range spec.Devices {
		if device["type"] != "disk" || strings.HasPrefix(device["source"], "tmpfs:") || strings.HasPrefix(device["source"], "/proc/") ||
			device["source"] == HostFlock {
			continue
		}
		mode := os.FileMode(0o755)
		if device["readonly"] == "true" {
			mode = 0o700
		}
		if err := os.MkdirAll(device["source"], mode); err != nil {
			return err
		}
	}
	return nil
}

// WriteFile replaces a file in a host folder at once (written beside, then renamed), root's alone. It changes
// nothing when the file already has these bytes.
func WriteFile(path string, data []byte) (bool, error) {
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, data) {
		return false, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return false, err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".new-")
	if err != nil {
		return false, err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return false, err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return false, err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return false, err
	}
	if err := tmp.Close(); err != nil {
		return false, err
	}
	if err := os.Rename(name, path); err != nil {
		return false, err
	}
	if dir, err := os.Open(filepath.Dir(path)); err == nil {
		_ = dir.Sync()
		dir.Close()
	}
	return true, nil
}

// Env is an env file's variables, in order.
type Env [][2]string

// Get is a variable's value.
func (e Env) Get(name string) (string, bool) {
	for _, pair := range e {
		if pair[0] == name {
			return pair[1], true
		}
	}
	return "", false
}

// Set replaces or adds a variable.
func (e Env) Set(name, value string) Env {
	for i, pair := range e {
		if pair[0] == name {
			e[i][1] = value
			return e
		}
	}
	return append(e, [2]string{name, value})
}

// Render writes the env file Node's --env-file reads. A value is single-quoted (taken as it is); one holding a
// single quote or a line break is refused.
func (e Env) Render() ([]byte, error) {
	var b strings.Builder
	for _, pair := range e {
		name, value := pair[0], pair[1]
		if name == "" || strings.ContainsAny(name, "= \t\r\n'\"#") {
			return nil, fmt.Errorf("env name %q is not allowed", name)
		}
		if strings.ContainsAny(value, "'\r\n") {
			return nil, fmt.Errorf("env value of %s holds a quote or a line break", name)
		}
		fmt.Fprintf(&b, "%s='%s'\n", name, value)
	}
	return []byte(b.String()), nil
}

// ParseEnv reads an env file Render wrote (also unquoted and double-quoted values, and comments).
func ParseEnv(data []byte) Env {
	var env Env
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		name, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		name, value = strings.TrimSpace(name), strings.TrimSpace(value)
		if len(value) >= 2 && (value[0] == '\'' && value[len(value)-1] == '\'' || value[0] == '"' && value[len(value)-1] == '"') {
			value = value[1 : len(value)-1]
		}
		env = env.Set(name, value)
	}
	return env
}

// ReadEnv reads an env file; a missing one is empty.
func ReadEnv(path string) (Env, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return ParseEnv(data), nil
}

// WriteEnv writes an env file; changed is false when it already held this.
func WriteEnv(path string, env Env) (bool, error) {
	data, err := env.Render()
	if err != nil {
		return false, err
	}
	return WriteFile(path, data)
}

// imagesDir maps release files to the images they hold: a file named by a release file's sha256 holds the OCI
// manifest digest of the image in it, written when Spine loads it. A check of an installed part compares that digest
// with the one its container was made from.
func imagesDir() string { return filepath.Join(StateRoot, "images") }

func validHex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// SaveArtifactDigest records that the release file artifact (its sha256) holds the image digest.
func SaveArtifactDigest(artifact, digest string) error {
	if !validHex(artifact) || !strings.HasPrefix(digest, "sha256:") || !validHex(strings.TrimPrefix(digest, "sha256:")) {
		return fmt.Errorf("invalid release file or image digest")
	}
	_, err := WriteFile(filepath.Join(imagesDir(), artifact), []byte(digest+"\n"))
	return err
}

// ArtifactDigest is the image digest a release file holds; "" when Spine never loaded it on this box.
func ArtifactDigest(artifact string) (string, error) {
	if !validHex(artifact) {
		return "", fmt.Errorf("invalid release file digest")
	}
	raw, err := os.ReadFile(filepath.Join(imagesDir(), artifact))
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	digest := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(digest, "sha256:") || !validHex(strings.TrimPrefix(digest, "sha256:")) {
		return "", fmt.Errorf("the image record of a release file is unreadable")
	}
	return digest, nil
}
