// Package apihost does on the host what youeye-api needs: the container (from the Control Panel's image, the one
// youeye-id runs), its folder, its network rules and its keys for YouEye ID and the dashboard.
//
// youeye-api is the box's API for AI agents (/mcp; api/ in the repository). It holds no state, no Incus certificate,
// no Spine socket and no data folder: only its folder (corepart.APIEtc) and the people's app keys (corepart.VaultDir,
// which the Control Panel writes), both mounted read-only. Its network rules let it reach YouEye ID, the dashboard, the
// Control Panel's agent door and the app networks (an agent's call to an app the person allowed it, as the person). It
// is never part of a
// System update: an update's checkpoint stops it with the other parts and gives its power state back, and Spine makes
// it again from the new image once the update committed (Ensure, every minute from Spine's start). A box where it
// cannot be made works on: only agents cannot connect, and Settings → Keys and access and `youeye doctor` say so.
package apihost

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/incus"
)

const (
	// ACLName is youeye-api's network ACL.
	ACLName = "ye-api"
	// Port is where youeye-api serves /mcp; Caddy dials it.
	Port = 3005
	// IdentityPort, UIPort and ControlPort are YouEye ID's, the dashboard's and the Control Panel's ports.
	IdentityPort = 3001
	UIPort       = 3000
	ControlPort  = 3000

	// identityTokenName and uiTokenName are youeye-api's keys in its own folder.
	identityTokenName = "identity-token"
	uiTokenName       = "ui-token"
	// controlTokenName is youeye-api's key for the Control Panel's agent door (an admin's agent managing the box:
	// control-panel src/app/api/internal/agent-admin); controlAgentDoorToken is its copy in the Control Panel's folder.
	controlTokenName      = "control-token"
	controlAgentDoorToken = "agent-door-token"
	// identityAPIToken and identityAPIAddress are their copies in youeye-id's folder: YouEye ID answers youeye-api's
	// few operations only with that key and from that address (control-panel src/lib/identity/internal-api.ts).
	identityAPIToken   = "api-token"
	identityAPIAddress = "api-address"
	// uiAgentBridgeToken is the dashboard's copy (ui src/lib/agents/bridge-token.ts).
	uiAgentBridgeToken = "agent-bridge-token"

	bridge = "incusbr0"
)

// NetworkState is the Control Panel's record of the app networks (control-panel src/lib/incus/app-network-ipam.ts):
// its `leases` are the apps' networks, each with its subnet and its gateway (the host's address on that bridge).
var NetworkState = "/var/lib/youeye/networks/ipam.json"

// ErrBusy: youeye-id is being replaced (a System update, a try, a recovery); youeye-api follows once it settled.
var ErrBusy = errors.New("youeye-id is being replaced")

// HoldLimit is the most one Ensure of Spine's loop may take, the platform's ordinary admission held: a System update
// asked for meanwhile waits at most 60 s for it (systemupdate's BeginContext), and a youeye-api that does not answer
// must never be the reason an update cannot begin. RestoreLimit is what giving the old one back may take after that.
var (
	HoldLimit    = 40 * time.Second
	RestoreLimit = 15 * time.Second
)

// LockPath is held by Ensure: Spine's loop and an install's step (another process) never change youeye-api at once.
var LockPath = "/run/youeye/youeye-api.lock"

// lock takes LockPath, waiting while another Ensure holds it, until ctx ends.
func lock(ctx context.Context) (func(), error) {
	if err := os.MkdirAll(filepath.Dir(LockPath), 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(LockPath, os.O_CREATE|os.O_RDWR|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, err
	}
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN); _ = f.Close() }, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			f.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			f.Close()
			return nil, fmt.Errorf("another change of youeye-api is still running: %w", ctx.Err())
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// Outcome is what Ensure found or did.
type Outcome string

const (
	// Absent: there is no youeye-id (an install not that far yet): nothing to make youeye-api from.
	Absent Outcome = "absent"
	// Running: youeye-api runs from youeye-id's image.
	Running Outcome = "running"
)

// Host runs the commands; tests replace them.
type Host struct {
	// Parts reads and makes the containers.
	Parts corepart.Parts
	// IP is a system container's static incusbr0 address.
	IP func(name string) (string, error)
	// Run runs one command (incus query, for the network rules and the bridge's address).
	Run func(ctx context.Context, name string, args ...string) ([]byte, error)
	// HTTP checks youeye-api's health.
	HTTP *http.Client
	// Folders are the host folders (corepart.APIEtc, IdentityEtc, UIEtc, ControlEtc); tests point them elsewhere.
	APIEtc, IdentityEtc, UIEtc, ControlEtc string
	// Vault is the people's app keys (corepart.VaultDir), mounted read-only into youeye-api.
	Vault string
	// AppNetworks are the apps' networks (NetworkState's leases), which youeye-api may reach, and their gateways, which
	// it may not.
	AppNetworks func() AppNetworks
	// ReadyWait is how long a new or restarted youeye-api may take to answer.
	ReadyWait time.Duration
}

// Native is the host's own.
func Native() Host {
	return Host{
		Parts: corepart.Native(), IP: incus.GetSystemContainerIP, Run: runCommand,
		HTTP:   &http.Client{Timeout: 5 * time.Second},
		APIEtc: corepart.APIEtc(), IdentityEtc: corepart.IdentityEtc(), UIEtc: corepart.UIEtc(), ControlEtc: corepart.ControlEtc(),
		Vault: corepart.VaultDir, AppNetworks: func() AppNetworks { return ReadAppNetworks(NetworkState) },
		// Inside HoldLimit, with time for the replacement before it.
		ReadyWait: 20 * time.Second,
	}
}

func runCommand(ctx context.Context, name string, args ...string) ([]byte, error) {
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		text := strings.TrimSpace(string(out))
		if len(text) > 2048 {
			text = text[:2048]
		}
		return out, fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, text)
	}
	return out, nil
}

// identityImage is the image youeye-id runs (the Control Panel's): youeye-api follows it.
func (h Host) identityImage(ctx context.Context) (corepart.Image, bool, error) {
	instance, found, err := h.Parts.Inspect(ctx, corepart.Identity)
	if err != nil || !found {
		return corepart.Image{}, found, err
	}
	pending, err := h.Parts.Pending(ctx, corepart.Identity)
	if err != nil {
		return corepart.Image{}, true, err
	}
	if corepart.Held(instance) {
		return corepart.Image{}, true, ErrBusy
	}
	if pending {
		// A replacement not committed yet (a System update, a recovery) is waited out. A tried image (`youeye core
		// try`, test boxes) keeps the release's container beside it until --keep or --undo: youeye-api follows it
		// once the try itself has finished.
		if !corepart.IsTry(instance) {
			return corepart.Image{}, true, ErrBusy
		}
		release, err := corepart.LockTry()
		if err != nil {
			return corepart.Image{}, true, ErrBusy
		}
		release()
	}
	image := corepart.Image{Fingerprint: instance.Config["volatile.base_image"], Digest: instance.Config[corepart.KeyImage]}
	if image.Fingerprint == "" || image.Digest == "" {
		return corepart.Image{}, true, fmt.Errorf("youeye-id has no record of its image")
	}
	return image, true, nil
}

// key is a folder's key, made once: 32 random bytes as 64 hex characters.
func key(path string) (string, error) {
	if raw, err := os.ReadFile(path); err == nil {
		if value := strings.TrimSpace(string(raw)); validKey(value) {
			return value, nil
		}
	} else if !os.IsNotExist(err) {
		return "", err
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	value := hex.EncodeToString(buf)
	if _, err := corepart.WriteFile(path, []byte(value+"\n")); err != nil {
		return "", err
	}
	return value, nil
}

func validKey(value string) bool {
	if len(value) != 64 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil && strings.ToLower(value) == value
}

// WriteFolders writes youeye-api's folder (its env file and keys) and its keys' copies in youeye-id's, the
// dashboard's and the Control Panel's folders, with youeye-api's address for YouEye ID. YouEye ID, the dashboard, the
// Control Panel and youeye-api read the keys at each call; restart says whether a running youeye-api must restart to
// read its env file.
func (h Host) WriteFolders() (restart bool, err error) {
	identityIP, err := h.IP(corepart.Identity)
	if err != nil {
		return false, err
	}
	uiIP, err := h.IP(corepart.UI)
	if err != nil {
		return false, err
	}
	apiIP, err := h.IP(corepart.AgentServer)
	if err != nil {
		return false, err
	}
	controlIP, err := h.IP(corepart.Control)
	if err != nil {
		return false, err
	}
	if err := os.MkdirAll(h.APIEtc, 0o700); err != nil {
		return false, err
	}
	identityToken, err := key(filepath.Join(h.APIEtc, identityTokenName))
	if err != nil {
		return false, fmt.Errorf("youeye-api's key for YouEye ID: %w", err)
	}
	uiToken, err := key(filepath.Join(h.APIEtc, uiTokenName))
	if err != nil {
		return false, fmt.Errorf("youeye-api's key for the dashboard: %w", err)
	}
	controlToken, err := key(filepath.Join(h.APIEtc, controlTokenName))
	if err != nil {
		return false, fmt.Errorf("youeye-api's key for the Control Panel: %w", err)
	}
	restart, err = corepart.WriteEnv(filepath.Join(h.APIEtc, filepath.Base(corepart.APIEnv)), corepart.Env{
		{"LISTEN", fmt.Sprintf(":%d", Port)},
		{"IDENTITY_URL", "http://" + net.JoinHostPort(identityIP, fmt.Sprint(IdentityPort))},
		{"UI_URL", "http://" + net.JoinHostPort(uiIP, fmt.Sprint(UIPort))},
		{"IDENTITY_TOKEN_FILE", "/etc/youeye-api/" + identityTokenName},
		{"UI_TOKEN_FILE", "/etc/youeye-api/" + uiTokenName},
		{"CONTROL_URL", "http://" + net.JoinHostPort(controlIP, fmt.Sprint(ControlPort))},
		{"CONTROL_TOKEN_FILE", "/etc/youeye-api/" + controlTokenName},
	})
	if err != nil {
		return false, err
	}
	for path, value := range map[string]string{
		filepath.Join(h.IdentityEtc, identityAPIToken):     identityToken,
		filepath.Join(h.IdentityEtc, identityAPIAddress):   apiIP,
		filepath.Join(h.UIEtc, uiAgentBridgeToken):         uiToken,
		filepath.Join(h.ControlEtc, controlAgentDoorToken): controlToken,
	} {
		if _, err := corepart.WriteFile(path, []byte(value+"\n")); err != nil {
			return false, fmt.Errorf("write %s: %w", path, err)
		}
	}
	return restart, nil
}

// AppNetworks are what youeye-api's rules let it reach in the apps' networks.
type AppNetworks struct {
	// Subnets are the apps' networks, each a private IPv4 CIDR.
	Subnets []string
	// Gateways are the host's own addresses on those networks: never reached, so the host's SSH, DNS and web ports
	// stay out of youeye-api's reach.
	Gateways []string
}

// ReadAppNetworks reads the apps' networks as the Control Panel recorded them (path: its ipam.json), every lease
// (being made, in use or being removed). No record, or one that cannot be read, is no app network: youeye-api reaches
// no app until it can be read. A lease's network is allowed only when all of it is private IPv4 and its gateway is in
// it.
func ReadAppNetworks(path string) AppNetworks {
	var state struct {
		Leases []struct {
			CIDR    string `json:"cidr"`
			Gateway string `json:"gateway"`
		} `json:"leases"`
	}
	raw, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(raw, &state) != nil {
		return AppNetworks{}
	}
	subnets, gateways := map[string]bool{}, map[string]bool{}
	for _, lease := range state.Leases {
		// A lease counts only with its gateway inside its own private network: a gateway elsewhere (YouEye ID's
		// address, say) is never written as a reject rule, and that lease's network is not allowed either.
		cidr, ok := privateNetwork(lease.CIDR)
		gateway := net.ParseIP(strings.TrimSpace(lease.Gateway)).To4()
		if !ok || gateway == nil {
			continue
		}
		if _, network, _ := net.ParseCIDR(cidr); !network.Contains(gateway) {
			continue
		}
		subnets[cidr] = true
		gateways[gateway.String()+"/32"] = true
	}
	return AppNetworks{Subnets: sortedKeys(subnets), Gateways: sortedKeys(gateways)}
}

// privateNetwork is the IPv4 network of `value` when all of it is private (172.16.0.0/8 holds public addresses) and
// it is no wider than a /8.
func privateNetwork(value string) (string, bool) {
	ip, network, err := net.ParseCIDR(strings.TrimSpace(value))
	if err != nil || ip.To4() == nil {
		return "", false
	}
	first := network.IP.To4()
	last := make(net.IP, 4)
	for i := range last {
		last[i] = first[i] | ^network.Mask[len(network.Mask)-4+i]
	}
	if ones, _ := network.Mask.Size(); ones < 8 || !first.IsPrivate() || !last.IsPrivate() {
		return "", false
	}
	return network.String(), true
}

func sortedKeys(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for key := range set {
		out = append(out, key)
	}
	sort.Strings(out)
	return out
}

func (h Host) vault() string {
	if h.Vault != "" {
		return h.Vault
	}
	return corepart.VaultDir
}

// ensureVault makes the vault's folder when the Control Panel has not yet (no app key so far): its parent's owner
// (the Control Panel writes there as that user), root's alone otherwise, never readable by others.
func (h Host) ensureVault() error {
	vault := h.vault()
	if info, err := os.Lstat(vault); err == nil {
		if !info.IsDir() {
			return fmt.Errorf("%s is not a folder", vault)
		}
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	parent, err := os.Stat(filepath.Dir(vault))
	if err != nil {
		return err
	}
	if err := os.Mkdir(vault, 0o700); err != nil && !os.IsExist(err) {
		return err
	}
	if owner, ok := parent.Sys().(*syscall.Stat_t); ok && os.Geteuid() == 0 {
		if err := os.Lchown(vault, int(owner.Uid), int(owner.Gid)); err != nil {
			return err
		}
	}
	return nil
}

// gateway is the host's own address on the bridge (Spine's health check comes from there).
func (h Host) gateway(ctx context.Context) (string, error) {
	out, err := h.Run(ctx, "incus", "query", "/1.0/networks/"+bridge)
	if err != nil {
		return "", err
	}
	var network struct {
		Config map[string]string `json:"config"`
	}
	if err := json.Unmarshal(out, &network); err != nil {
		return "", fmt.Errorf("read %s: %w", bridge, err)
	}
	ip, _, err := net.ParseCIDR(network.Config["ipv4.address"])
	if err != nil || ip.To4() == nil {
		return "", fmt.Errorf("%s has no IPv4 address", bridge)
	}
	return ip.String(), nil
}

// aclRules are youeye-api's network rules: in, only its port from Caddy (agents' requests) and from the host (the
// health check); out, only YouEye ID's port (every credential is checked there), the dashboard's (the person's apps
// and notifications), the Control Panel's (its agent door, for an admin's agent managing the box; the Control Panel
// answers there only with youeye-api's key and from youeye-api's address) and TCP to the apps' networks but not their
// gateways (an app the person allowed the agent to use, at the address YouEye ID gives with each call). DNS and DHCP
// to the bridge stay open by Incus.
func (h Host) aclRules(ctx context.Context) (map[string]any, error) {
	addresses := map[string]string{}
	for _, name := range []string{"youeye-caddy", corepart.Identity, corepart.UI, corepart.Control} {
		ip, err := h.IP(name)
		if err != nil {
			return nil, err
		}
		addresses[name] = ip
	}
	host, err := h.gateway(ctx)
	if err != nil {
		return nil, err
	}
	port := fmt.Sprint(Port)
	egress := []map[string]string{
		{"action": "allow", "state": "enabled", "protocol": "tcp", "destination": addresses[corepart.Identity] + "/32", "destination_port": fmt.Sprint(IdentityPort), "description": "YouEye ID"},
		{"action": "allow", "state": "enabled", "protocol": "tcp", "destination": addresses[corepart.UI] + "/32", "destination_port": fmt.Sprint(UIPort), "description": "dashboard"},
		{"action": "allow", "state": "enabled", "protocol": "tcp", "destination": addresses[corepart.Control] + "/32", "destination_port": fmt.Sprint(ControlPort), "description": "Control Panel agent door"},
	}
	var apps AppNetworks
	if h.AppNetworks != nil {
		apps = h.AppNetworks()
	}
	// Incus applies every reject rule before any allow rule: the gateways stay out of the apps' networks.
	if len(apps.Gateways) > 0 {
		egress = append(egress, map[string]string{"action": "reject", "state": "enabled", "destination": strings.Join(apps.Gateways, ","), "description": "never the host, on an app network"})
	}
	if len(apps.Subnets) > 0 {
		egress = append(egress, map[string]string{"action": "allow", "state": "enabled", "protocol": "tcp", "destination": strings.Join(apps.Subnets, ","), "description": "apps, as the person"})
	}
	return map[string]any{
		"description": "youeye-api: in only to its port from Caddy and the host, out only to YouEye ID, the dashboard, the Control Panel's agent door and the apps",
		"ingress": []map[string]string{
			{"action": "allow", "state": "enabled", "protocol": "tcp", "source": addresses["youeye-caddy"] + "/32", "destination_port": port, "description": "agents through Caddy"},
			{"action": "allow", "state": "enabled", "protocol": "tcp", "source": host + "/32", "destination_port": port, "description": "Spine's health check"},
		},
		"egress": egress,
		"config": map[string]string{},
	}, nil
}

// sameRules compares an ACL as Incus answers it with the wanted one (only the fields set here).
func sameRules(have, want map[string]any) bool {
	normal := func(value any) string {
		raw, _ := json.Marshal(value)
		var rules []map[string]string
		_ = json.Unmarshal(raw, &rules)
		out := make([]string, 0, len(rules))
		for _, rule := range rules {
			out = append(out, strings.Join([]string{rule["action"], rule["state"], rule["protocol"], rule["source"], rule["destination"], rule["destination_port"], rule["description"]}, "|"))
		}
		return strings.Join(out, "\n")
	}
	return have["description"] == want["description"] && normal(have["ingress"]) == normal(want["ingress"]) && normal(have["egress"]) == normal(want["egress"])
}

func (h Host) ensureACL(ctx context.Context) error {
	want, err := h.aclRules(ctx)
	if err != nil {
		return err
	}
	out, err := h.Run(ctx, "incus", "query", "/1.0/network-acls/"+ACLName)
	if err != nil {
		create := map[string]any{"name": ACLName}
		for key, value := range want {
			create[key] = value
		}
		raw, _ := json.Marshal(create)
		_, err = h.Run(ctx, "incus", "query", "-X", "POST", "/1.0/network-acls", "--data", string(raw))
		return err
	}
	var have map[string]any
	if json.Unmarshal(out, &have) == nil && sameRules(have, want) {
		return nil
	}
	raw, _ := json.Marshal(want)
	_, err = h.Run(ctx, "incus", "query", "-X", "PUT", "/1.0/network-acls/"+ACLName, "--data", string(raw))
	return err
}

// Ready waits until youeye-api answers its health check.
func (h Host) Ready(ctx context.Context) error {
	ip, err := h.IP(corepart.AgentServer)
	if err != nil {
		return err
	}
	wait := h.ReadyWait
	if wait <= 0 {
		wait = 20 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	url := "http://" + net.JoinHostPort(ip, fmt.Sprint(Port)) + "/healthz"
	var last error
	for {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return err
		}
		response, err := h.HTTP.Do(request)
		if err == nil {
			response.Body.Close()
			if response.StatusCode == http.StatusNoContent || response.StatusCode == http.StatusOK {
				return nil
			}
			err = fmt.Errorf("its health check answered %d", response.StatusCode)
		}
		last = err
		select {
		case <-ctx.Done():
			return fmt.Errorf("youeye-api did not answer: %w", last)
		case <-time.After(time.Second):
		}
	}
}

// settle is the context that ends a replacement, either way, also when ctx ended (HoldLimit): its own RestoreLimit,
// so a replacement is never left half done (the next Ensure would undo a good one) and the hold stays bounded.
func settle(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), RestoreLimit)
}

// giveBack restores the youeye-api that ran before a replacement.
func (h Host) giveBack(ctx context.Context) error {
	restore, cancel := settle(ctx)
	defer cancel()
	return h.Parts.Restore(restore, corepart.AgentServer, true)
}

// keep commits a replacement that answered.
func (h Host) keep(ctx context.Context) error {
	commit, cancel := settle(ctx)
	defer cancel()
	return h.Parts.Commit(commit, corepart.AgentServer)
}

// lacksDevice is true when the container lacks a device spec mounts, or mounts it from elsewhere.
func lacksDevice(instance corepart.Instance, spec corepart.Spec) bool {
	for name, want := range spec.Devices {
		have, ok := instance.Devices[name]
		if !ok || have["source"] != want["source"] || have["path"] != want["path"] {
			return true
		}
	}
	return false
}

// Ensure makes youeye-api from youeye-id's image, or starts it, restarts it (its env file changed) or replaces it (a
// new image: an update committed). It does nothing more when youeye-api runs youeye-id's image with its folder as it
// is. Absent when there is no youeye-id yet; ErrBusy while youeye-id is being replaced.
func (h Host) Ensure(ctx context.Context) (Outcome, error) {
	unlock, err := lock(ctx)
	if err != nil {
		return "", err
	}
	defer unlock()
	image, found, err := h.identityImage(ctx)
	if err != nil {
		return "", err
	}
	if !found {
		return Absent, nil
	}
	restart, err := h.WriteFolders()
	if err != nil {
		return "", err
	}
	if err := h.ensureACL(ctx); err != nil {
		return "", fmt.Errorf("youeye-api's network rules: %w", err)
	}
	ip, err := h.IP(corepart.AgentServer)
	if err != nil {
		return "", err
	}
	spec := corepart.APISpec(image, ip, ACLName)
	if vault := spec.Devices["youeye-vault"]; vault != nil {
		vault["source"] = h.vault()
	}
	if err := h.ensureVault(); err != nil {
		return "", fmt.Errorf("youeye-api's view of the app keys: %w", err)
	}
	if err := corepart.EnsureFolders(spec); err != nil {
		return "", err
	}
	// A replacement cut short (Spine stopped midway) is undone first: the one that ran comes back.
	if pending, err := h.Parts.Pending(ctx, corepart.AgentServer); err != nil {
		return "", err
	} else if pending {
		if err := h.giveBack(ctx); err != nil {
			return "", err
		}
	}
	instance, found, err := h.Parts.Inspect(ctx, corepart.AgentServer)
	if err != nil {
		return "", err
	}
	replaced := false
	switch {
	case !found:
		err = h.Parts.Create(ctx, spec)
	case instance.Config[corepart.KeyImage] != image.Digest || lacksDevice(instance, spec):
		// A new image, or one made before a folder it now mounts (the app keys, on a box whose Spine came after its
		// image).
		replaced = true
		err = h.Parts.Replace(ctx, spec)
	case restart:
		err = h.Parts.Restart(ctx, corepart.AgentServer)
	case !instance.Running():
		err = h.Parts.Start(ctx, corepart.AgentServer)
	default:
		return Running, nil
	}
	if err != nil {
		if replaced {
			_ = h.giveBack(ctx)
		}
		return "", err
	}
	if err := h.Ready(ctx); err != nil {
		if replaced {
			if restoreErr := h.giveBack(ctx); restoreErr != nil {
				return "", fmt.Errorf("%w; the one that ran before did not come back: %v", err, restoreErr)
			}
		}
		return "", err
	}
	if replaced {
		if err := h.keep(ctx); err != nil {
			return "", err
		}
	}
	return Running, nil
}
