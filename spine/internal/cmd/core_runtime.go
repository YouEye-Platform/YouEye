package cmd

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/container"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/identityhost"
	"github.com/youeye-platform/YouEye/spine/internal/spineselect"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// coreSelectionRoot holds the installer-recorded release policy. Tests point it
// at a fixture.
var coreSelectionRoot = systemupdate.CoreBootstrapPath
var coreReceiptRoot = systemupdate.CoreStatePath

// currentCoreSelection is the host-owned System update source: the box's
// repository and channel from the protected installer-recorded release policy
// (youeye.yaml release channels, writable by the Control Panel through the
// Spine API, never participate), plus the installed release from the committed
// receipt, which decides stepping stones. Only a box without a receipt (before
// first deployment recorded one) is a fresh install; a receipt that cannot be
// read is an error, never "nothing installed".
func currentCoreSelection() (systemupdate.CoreReleaseSelection, error) {
	selection, err := systemupdate.PolicyCoreSelection(coreSelectionRoot)
	if err != nil {
		return selection, err
	}
	receipt, err := (systemupdate.CoreManager{Root: coreReceiptRoot}).ReadReceipt()
	switch {
	case err == nil:
		return selection.WithInstalled(receipt.Release), nil
	case errors.Is(err, os.ErrNotExist):
		selection.FreshInstall = true
		return selection, nil
	}
	return selection, fmt.Errorf("the installed release record cannot be read: %w", err)
}

func installedCoreRuntime() (systemupdate.NativeCoreRuntime, error) {
	var r systemupdate.NativeCoreRuntime
	if os.Geteuid() != 0 {
		return r, fmt.Errorf("native core operation requires root")
	}
	if err := requireImageUpdate(); err != nil {
		return r, err
	}
	cfg := GetConfig()
	if cfg.Deployment.Container.Name != "youeye-control" || cfg.Deployment.UI.ContainerName != "youeye-ui" || cfg.Deployment.UI.Port != 3000 {
		return r, fmt.Errorf("core runtime requires the installed appliance service contract")
	}
	if cfg.Deployment.ControlPanel.Port < 1 || cfg.Deployment.ControlPanel.Port > 65535 {
		return r, fmt.Errorf("invalid installed CP port")
	}
	checkpoint := systemupdate.NativeCoreCheckpoint{Root: systemupdate.CoreStatePath, DataRoot: "/var/lib/youeye", StatePath: appliance.StatePath, Bridge: cfg.Deployment.Incus.Network,
		Parts:        coreHostParts(),
		IngressPorts: []uint16{80, 443, uint16(cfg.Deployment.ControlPanel.Port), 3001},
		StartKeptDNS: startPiholeForCoreHealth,
		DNSHostAddress: func(ctx context.Context) (string, error) {
			// A router may answer DHCP minutes after the update's restart (or give a new
			// address): wait for it within the patience before judging.
			return systemupdate.HostAddressWait{Look: assignedHostAddress, BootedAt: bootedAt()}.Wait(ctx)
		}}
	cache := systemupdate.NewRuntimeCoreArtifactCache(filepath.Join(checkpoint.DataRoot, "cache", "core-update"))
	services := systemupdate.NativeCoreServices{Checkpoint: checkpoint, Cache: cache, CPPort: cfg.Deployment.ControlPanel.Port}
	authority := systemupdate.NativeCoreAuthority{Checkpoint: checkpoint, Client: cache.Client}
	host := systemupdate.NewDefault()
	r = systemupdate.NativeCoreRuntime{Root: checkpoint.Root, Host: host, Cache: cache, Services: services, Checkpoint: checkpoint,
		Runner: systemupdate.CoreSystemdRunner{Root: checkpoint.Root, Executable: coreBakedExecutable}, AuthorizeTarget: authority.AuthorizeTarget, AuthorizePrevious: authority.AuthorizePrevious,
		HostHealth: func(ctx context.Context, j systemupdate.CoreJournal) (string, error) {
			if err := ctx.Err(); err != nil {
				return "", err
			}
			_, image, err := applianceRuntime()
			if err != nil || image == nil {
				return "", fmt.Errorf("running immutable host unavailable")
			}
			if err = systemupdate.BindCoreImage(j.Target, *image); err != nil {
				return "", err
			}
			health := collectApplianceHealth("base")
			if health.ExitCode != healthExitHealthy {
				return "", fmt.Errorf("selected immutable host/storage health failed")
			}
			return "selected immutable host, persistent partition identity, ZFS and baked prerequisites", nil
		},
		AuthenticatedHealth: func(ctx context.Context, j systemupdate.CoreJournal, recovery bool) (string, error) {
			evidence, err := services.Health(ctx, j.RequestID, recovery)
			if err != nil {
				return "", err
			}
			health := collectApplianceHealth("operational")
			if health.ExitCode != healthExitHealthy {
				return "", fmt.Errorf("platform operational health failed")
			}
			ip, err := util.ReadStoredHostIP()
			if err != nil || ip == "" {
				return "", fmt.Errorf("installed host address unavailable")
			}
			if err = verifyDeploymentCompletion(ip); err != nil {
				return "", fmt.Errorf("platform service/credential binding failed")
			}
			return evidence + "; native operational and service/credential bindings", nil
		},
		Parts: corePartsRuntime(cfg),
		RecoverHost: func(ctx context.Context, j systemupdate.CoreJournal, observe bool) (systemupdate.CoreActionObservation, error) {
			return host.RecoverCoreHost(ctx, j.RequestID, observe)
		},
	}
	r.SpineTrial, r.SelectSpine, r.RestoreSpine = coreSpineHooks(cache)
	r.SettleSpine = settleSlotSpine
	r.SpineRoot, r.SpineRunning = spineRoot, runningSpineDigests
	r.RemoveOffline = releasecache.RemoveOfflineAfterUpdate
	return r, r.Validate()
}

// corePartsRuntime is how a System update makes the core containers: images loaded from release files, each
// part's host folder written before its container is made, and YouEye ID's readiness.
func corePartsRuntime(cfg *config.Config) systemupdate.CoreParts {
	identity := identityhost.Native()
	return systemupdate.CoreParts{
		Parts: coreHostParts(),
		Load: func(ctx context.Context, file string) (corepart.Image, error) {
			image, _, err := container.LoadCoreImageFile(ctx, file)
			return image, err
		},
		Spec: func(ctx context.Context, name string, image corepart.Image) (corepart.Spec, error) {
			switch name {
			case corepart.Control:
				return container.ControlPartSpec(cfg, image)
			case corepart.UI:
				return container.UIPartSpec(image)
			case corepart.Identity:
				if _, err := identity.WriteFolder(); err != nil {
					return corepart.Spec{}, err
				}
				spec, err := identity.Spec(ctx, image)
				if err != nil {
					return spec, err
				}
				return spec, corepart.EnsureFolders(spec)
			}
			return corepart.Spec{}, fmt.Errorf("%s is not a core part", name)
		},
		IdentityReady: func(ctx context.Context) error { return identity.Ready(ctx) },
	}
}

// runningSpineDigests are the digests of the Spines running now: this process
// and the API service. The pruning never removes their payloads, whatever the
// selection record says.
func runningSpineDigests() []string {
	paths := []string{"/proc/self/exe"}
	if out, err := exec.Command("systemctl", "show", "-p", "MainPID", "--value", "youeye.service").Output(); err == nil {
		if pid, err := strconv.Atoi(strings.TrimSpace(string(out))); err == nil && pid > 1 {
			paths = append(paths, fmt.Sprintf("/proc/%d/exe", pid))
		}
	}
	var digests []string
	for _, path := range paths {
		if digest, err := spineselect.FileDigest(path); err == nil {
			digests = append(digests, digest)
		}
	}
	return digests
}

// assignedHostAddress is the box's primary IPv4 address when it is assigned to
// one of its interfaces.
func assignedHostAddress() (string, error) {
	ip := util.PrimaryIPOnce()
	parsed := net.ParseIP(ip)
	if parsed == nil || parsed.To4() == nil || !parsed.IsGlobalUnicast() {
		return "", fmt.Errorf("current host address unavailable")
	}
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		return "", err
	}
	for _, a := range addresses {
		if n, ok := a.(*net.IPNet); ok && n.IP.Equal(parsed) {
			return ip, nil
		}
	}
	return "", fmt.Errorf("host address is not assigned")
}

// bootedAt is when the box last booted (zero when /proc/uptime is unreadable:
// the wait is then its shortest).
func bootedAt() time.Time {
	raw, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return time.Time{}
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return time.Time{}
	}
	seconds, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return time.Time{}
	}
	return time.Now().Add(-time.Duration(seconds * float64(time.Second)))
}
