// Package container makes YouEye's core containers on the host: the Control Panel, YouEye ID and the dashboard
// (core_oci.go), from the images of the selected release.
package container

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/apihost"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/identityhost"
	"github.com/youeye-platform/YouEye/spine/internal/incus"
	"github.com/youeye-platform/YouEye/spine/internal/releases"
	"github.com/youeye-platform/YouEye/spine/internal/update"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// incusGatewayIP returns the incusbr0 gateway address the Control Panel uses to
// reach the Incus HTTPS API.
func incusGatewayIP() string {
	addr := incus.BridgeAddress()
	if addr == "" {
		out, err := util.RunCmdCapture("incus", "network", "get", "incusbr0", "ipv4.address")
		addr = strings.TrimSpace(out)
		if err != nil || addr == "" {
			return "10.87.209.1"
		}
	}
	if i := strings.Index(addr, "/"); i > 0 {
		addr = addr[:i]
	}
	return addr
}

// setupIncusHTTPS enables the Incus HTTPS API on the bridge and makes the Control Panel's trusted client
// certificate on the host (WriteControlFolder copies it into the Control Panel's folder).
func setupIncusHTTPS() (string, string, error) {
	gw := incusGatewayIP()
	if cmdOut, err := util.RunCmdCapture("incus", "config", "set", "core.https_address", gw+":8443"); err != nil {
		return "", "", fmt.Errorf("enable https listener: %w: %s", err, strings.TrimSpace(cmdOut))
	}
	if err := os.MkdirAll(incusClientDir, 0o700); err != nil {
		return "", "", err
	}
	crt := incusClientDir + "/cp.crt"
	key := incusClientDir + "/cp.key"
	if _, err := os.Stat(crt); err != nil {
		if cmdOut, err := util.RunCmdCapture("openssl", "req", "-x509", "-newkey", "rsa:2048",
			"-keyout", key, "-out", crt, "-days", "3650", "-nodes",
			"-subj", "/CN=youeye-control-cp"); err != nil {
			return "", "", fmt.Errorf("generate client cert: %w: %s", err, strings.TrimSpace(cmdOut))
		}
	}
	// Trust the client cert (a duplicate add is harmless).
	util.RunCmdCapture("incus", "config", "trust", "add-certificate", crt)
	return crt, key, nil
}

func controlPanelPortProxyArgs(containerName string, port int) []string {
	return []string{"config", "device", "add", containerName, fmt.Sprintf("port%d", port), "proxy",
		"bind=host",
		fmt.Sprintf("listen=tcp:127.0.0.1:%d", port),
		fmt.Sprintf("connect=tcp:127.0.0.1:%d", port)}
}

// RepairControlPanelPortProxy makes the raw Control Panel host proxy
// localhost-only. Existing installs previously exposed this on 0.0.0.0:3000;
// update/reconcile paths call this to repair that drift in place.
//
// It verifies first and changes nothing when the device is already right.
// Removing and adding the device restarts Incus' proxy process and cuts every
// connection through it: the CLI's event streams ("unexpected EOF") and the
// dashboard's requests. This runs at every start of the API service (the
// host-IP check: every boot, every Spine update) and in every steady-state
// repair, where it used to do that each time.
func RepairControlPanelPortProxy(containerName string, port int) error {
	if VerifyControlPanelPortProxy(containerName, port) == nil {
		return nil
	}
	deviceName := fmt.Sprintf("port%d", port)
	_ = exec.Command("incus", "config", "device", "remove", containerName, deviceName).Run()

	if cmdOut, err := util.RunCmdCapture("incus", controlPanelPortProxyArgs(containerName, port)...); err != nil {
		util.LogError(fmt.Sprintf("Failed to add localhost port proxy: %s", strings.TrimSpace(cmdOut)))
		return fmt.Errorf("failed to add localhost port %d proxy: %w", port, err)
	}

	return VerifyControlPanelPortProxy(containerName, port)
}

func VerifyControlPanelPortProxy(containerName string, port int) error {
	out, err := util.RunCmdCapture("incus", "config", "device", "show", containerName)
	if err != nil {
		return fmt.Errorf("read %s devices: %w: %s", containerName, err, strings.TrimSpace(out))
	}
	// `incus config device show` prints one YAML map per device: the name at
	// the start of a line, its keys indented below. Read this device's own keys.
	device := map[string]string{}
	found, inside := false, false
	for _, line := range strings.Split(out, "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if !strings.HasPrefix(line, " ") {
			inside = strings.TrimSpace(line) == fmt.Sprintf("port%d:", port)
			found = found || inside
			continue
		}
		if key, value, ok := strings.Cut(strings.TrimSpace(line), ":"); ok && inside {
			device[key] = strings.Trim(strings.TrimSpace(value), `"'`)
		}
	}
	if !found {
		return fmt.Errorf("%s has no port%d proxy device", containerName, port)
	}
	address := fmt.Sprintf("tcp:127.0.0.1:%d", port)
	for key, want := range map[string]string{"type": "proxy", "bind": "host", "listen": address, "connect": address} {
		if device[key] != want {
			if key == "listen" && strings.HasPrefix(device[key], "tcp:0.0.0.0:") {
				return fmt.Errorf("%s proxy still listens on all interfaces", containerName)
			}
			return fmt.Errorf("%s proxy %s is %q, want %q", containerName, key, device[key], want)
		}
	}
	return nil
}

// recordControlProvenance records the installed Control Panel release.
func recordControlProvenance(cfg *config.Config, containerName, appDir string) {
	_, member, err := releases.SelectedCoreArtifact("cp")
	if err != nil {
		util.LogDebug(fmt.Sprintf("provenance: selected Control Panel unknown: %v", err))
		return
	}
	if err := update.WriteProvenance("control", update.ProvenanceEntry{
		Version:        GetInstalledVersion(containerName, appDir),
		ArtifactSHA256: member.Artifact.SHA256,
	}); err != nil {
		util.LogDebug(fmt.Sprintf("provenance: write control failed: %v", err))
	}
}

// GetInstalledIdentity reads version.json, which the build writes into the
// package (package.json carries only a placeholder). An unreadable file gives
// an empty identity, which matches no release member.
func GetInstalledIdentity(containerName, appDir string) InstalledIdentity {
	// The images have no shell or cat: read the file through Incus' file API.
	out, err := exec.Command("incus", "file", "pull", containerName+appDir+"/version.json", "-").Output()
	if err != nil || len(out) > 1<<20 {
		return InstalledIdentity{}
	}
	return ParseInstalledIdentity(out)
}

// ParseInstalledIdentity reads a version.json.
func ParseInstalledIdentity(raw []byte) InstalledIdentity {
	var identity InstalledIdentity
	if json.Unmarshal(raw, &identity) != nil {
		return InstalledIdentity{}
	}
	identity.Version, identity.SourceTree = strings.TrimSpace(identity.Version), strings.ToLower(strings.TrimSpace(identity.SourceTree))
	if !releasecache.ValidGitTree(identity.SourceTree) {
		identity.SourceTree = ""
	}
	return identity
}

// GetInstalledVersion is the version in version.json, or "unknown".
func GetInstalledVersion(containerName, appDir string) string {
	if version := GetInstalledIdentity(containerName, appDir).Version; version != "" {
		return version
	}
	return "unknown"
}

// InstallIdentity makes youeye-id from the Control Panel's image once YouEye ID's database and logins exist (the
// infrastructure step), and waits until it answers: a fresh install's, and a resumed deployment's.
func InstallIdentity(fresh bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	image, _, err := LoadSelectedCoreImage(ctx, "cp")
	if err != nil {
		return err
	}
	util.LogSubStep("Starting YouEye ID in its own container...")
	if err := identityhost.Native().Install(ctx, image); err != nil {
		return fmt.Errorf("start YouEye ID in its own container: %w", err)
	}
	// The agent server (youeye-api) from the same image. Agents are no part of setting up the box: when it does not
	// start now, Spine keeps trying (cmd/agent_server.go), and Settings → Keys and access says so meanwhile.
	util.LogSubStep("Starting the agent server in its own container...")
	outcome, err := apihost.Native().Ensure(ctx)
	apihost.Record(outcome, err, false, time.Now())
	if err != nil {
		util.LogError("The agent server did not start yet; YouEye tries again: " + err.Error())
	}
	return nil
}
