package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/container"
)

var statusJSON bool

func runStatus() error {
	cfg := GetConfig()
	runtimeStatus, manifest, runtimeErr := appliance.Detect()
	if statusJSON {
		return writeStatusJSON(cfg, runtimeStatus, manifest, runtimeErr)
	}
	if runtimeErr != nil {
		return fmt.Errorf("appliance runtime requires recovery: %w", runtimeErr)
	}

	fmt.Println("========================================")
	fmt.Println("  YouEye Platform Status")
	fmt.Println("========================================")
	fmt.Println("")

	// Spine/image version. Appliance images never run package/release checks for
	// image-owned components.
	if runtimeStatus.Kind == appliance.RuntimeApplianceImage {
		// The installed release's version, per part; never a build name.
		if r, installing, err := installedRelease(); err == nil {
			youeye := releasecache.DisplayVersion(r.Version)
			if installing {
				youeye += " (installing)"
			}
			fmt.Printf("YouEye:          %s\n", youeye)
			fmt.Printf("System Image:    %s (image-managed)\n", shownReleaseText(rolePartVersion(r, "appliance"), false))
			fmt.Printf("Spine:           %s\n", shownReleaseText(runningSpineVersion(&r), false))
		} else {
			fmt.Printf("System Image:    image-managed (no installed release recorded)\n")
			fmt.Printf("Spine:           %s\n", shownReleaseText(runningSpineVersion(nil), false))
		}
	} else {
		fmt.Printf("Spine:           %s\n", statusVersion(Version, true))
	}

	// Host system
	osRelease := getOSRelease()
	fmt.Printf("Host System:     %s", osRelease)
	if !runtimeStatus.Capabilities.SystemUpdate {
		fmt.Print(" (system image)")
	}
	fmt.Println("")

	// Incus
	incusVer := getIncusVersion()
	fmt.Printf("Incus:           %s\n", incusVer)

	// Control Panel
	controlStatus := shownReleaseText(getControlPanelStatus(cfg), false)
	fmt.Printf("Control Panel:   %s\n", controlStatus)

	// Caddy
	caddyStatus := getAppStatus("youeye-caddy")
	fmt.Printf("Caddy:           %s\n", caddyStatus)

	// Pi-Hole
	piholeStatus := getAppStatus("youeye-pihole")
	fmt.Printf("Pi-Hole:         %s\n", piholeStatus)
	fmt.Println("")

	// Container count
	containers := getContainerCount()
	fmt.Printf("Containers:      %s\n", containers)

	// API server status
	apiStatus := "Not running"
	if _, err := os.Stat(cfg.API.SocketPath); err == nil {
		apiStatus = fmt.Sprintf("Running (Unix socket: %s)", cfg.API.SocketPath)
	}
	fmt.Printf("API Server:      %s\n", apiStatus)
	fmt.Println("")

	// Services (from Control Panel)
	if controlClient != nil && controlClient.Available() && controlClient.HasToken() {
		fmt.Println("Services:")
		svcList, err := controlClient.GetArray("/api/health/services")
		if err == nil && len(svcList) > 0 {
			for _, s := range svcList {
				if svc, ok := s.(map[string]interface{}); ok {
					name := firstOf(svc, "name", "slug")
					health := firstOf(svc, "status", "health")
					ver := statusVersion(firstOf(svc, "version"), releaseNumberedServices[firstOf(svc, "slug")])
					if ver != "" {
						fmt.Printf("  %-16s %s (%s)\n", name, health, ver)
					} else {
						fmt.Printf("  %-16s %s\n", name, health)
					}
				}
			}
		}
		fmt.Println()

		// All apps from unified endpoint
		if uData, uErr := controlClient.Get("/api/apps/unified"); uErr == nil {
			if appsRaw, ok := uData["apps"].([]interface{}); ok && len(appsRaw) > 0 {
				// Group by category
				system := []map[string]interface{}{}
				infra := []map[string]interface{}{}
				user := []map[string]interface{}{}
				for _, a := range appsRaw {
					if app, ok := a.(map[string]interface{}); ok {
						switch firstOf(app, "category") {
						case "system":
							system = append(system, app)
						case "infrastructure":
							infra = append(infra, app)
						case "user":
							user = append(user, app)
						}
					}
				}
				if len(system) > 0 {
					fmt.Println("System Apps:")
					for _, app := range system {
						name := firstOf(app, "displayName", "id")
						ver := statusVersion(firstOf(app, "version"), appNumbered(app))
						status := firstOf(app, "status")
						if ver != "" {
							fmt.Printf("  %-16s %s (%s)\n", name, status, ver)
						} else {
							fmt.Printf("  %-16s %s\n", name, status)
						}
					}
					fmt.Println()
				}
				if len(infra) > 0 {
					fmt.Println("Infrastructure:")
					for _, app := range infra {
						name := firstOf(app, "displayName", "id")
						ver := statusVersion(firstOf(app, "version"), appNumbered(app))
						status := firstOf(app, "status")
						if ver != "" {
							fmt.Printf("  %-16s %s (%s)\n", name, status, ver)
						} else {
							fmt.Printf("  %-16s %s\n", name, status)
						}
					}
					fmt.Println()
				}
				if len(user) > 0 {
					fmt.Println("Installed Apps:")
					for _, app := range user {
						name := firstOf(app, "displayName", "id")
						ver := statusVersion(firstOf(app, "version"), appNumbered(app))
						status := firstOf(app, "status")
						if ver != "" {
							fmt.Printf("  %-16s %s (%s)\n", name, status, ver)
						} else {
							fmt.Printf("  %-16s %s\n", name, status)
						}
					}
					fmt.Println()
				}

				// The box's own containers that are not apps (youeye-api, youeye-drive)
				all := getIncusContainers()
				if system := systemContainers(all); len(system) > 0 {
					fmt.Println("System Containers:")
					for _, c := range system {
						fmt.Printf("  %-16s %s\n", c.Name, c.Status)
					}
					fmt.Println()
				}

				// Show untracked containers (security: nothing should be invisible)
				tracked := trackedContainerNames(appsRaw)
				untracked := withAddresses(untrackedContainers(tracked, all))
				if len(untracked) > 0 {
					fmt.Println("\033[33mUntracked Containers:\033[0m")
					for _, c := range untracked {
						if c.IP != "" {
							fmt.Printf("  %-24s %s (%s)\n", c.Name, c.Status, c.IP)
						} else {
							fmt.Printf("  %-24s %s\n", c.Name, c.Status)
						}
					}
					fmt.Printf("\n  \033[33m⚠ %d container(s) not tracked by Control Panel\033[0m\n\n", len(untracked))
				}
			}
		}
	}

	return nil
}

func writeStatusJSON(cfg *config.Config, runtimeStatus appliance.RuntimeStatus, manifest *appliance.Manifest, runtimeErr error) error {
	status := map[string]interface{}{
		"schema_version": 1,
		"runtime":        runtimeStatus,
		"components": map[string]interface{}{
			"spine":         map[string]string{"version": Version},
			"incus":         map[string]string{"version": getIncusVersion()},
			"control_panel": map[string]string{"status": getControlPanelStatus(cfg)},
			"caddy":         map[string]string{"status": getAppStatus("youeye-caddy")},
			"pihole":        map[string]string{"status": getAppStatus("youeye-pihole")},
		},
		"host": map[string]interface{}{
			"os": getOSRelease(), "api_socket_present": pathExists(cfg.API.SocketPath),
		},
	}
	if runtimeStatus.Kind == appliance.RuntimeApplianceImage && manifest != nil {
		persistent, err := appliance.InspectPersistentStatus(*manifest)
		status["persistent_state"] = persistent
		if err != nil {
			status["warning"] = persistent.ErrorCode
		}
	}
	if runtimeErr != nil {
		status["warning"] = "appliance_recovery_required"
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(status); err != nil {
		return err
	}
	if runtimeErr != nil {
		return &ExitError{Code: healthExitUnhealthy, Message: "appliance runtime requires recovery"}
	}
	return nil
}

func pathExists(path string) bool { _, err := os.Stat(path); return err == nil }

func getOSRelease() string {
	data, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return "Unknown"
	}

	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "PRETTY_NAME=") {
			return strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), "\"")
		}
	}
	return "Linux"
}

func getIncusVersion() string {
	out, err := exec.Command("incus", "version").Output()
	if err != nil {
		return "Not installed"
	}
	// Parse "Client version: 6.0.4"
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "Client version:") {
			return strings.TrimSpace(strings.TrimPrefix(line, "Client version:"))
		}
	}
	return strings.TrimSpace(string(out))
}

func getControlPanelStatus(cfg *config.Config) string {
	containerName := cfg.Deployment.Container.Name
	appDir := cfg.Deployment.ControlPanel.AppDir

	// Check if container exists
	out, err := exec.Command("incus", "list", "^"+containerName+"$", "--format", "csv", "-c", "s").Output()
	if err != nil {
		return "Not deployed"
	}

	status := strings.TrimSpace(string(out))
	if status == "" {
		return "Not deployed"
	}

	if strings.ToUpper(status) == "RUNNING" {
		// Try to get version
		if pkg := container.GetInstalledIdentity(containerName, appDir); pkg.Version != "" {
			var installed *releasecache.CoreRelease
			if r, _, err := installedRelease(); err == nil {
				installed = &r
			}
			if shown := containerRelease(installed, "cp", pkg.Version, pkg.SourceTree); shown != "" {
				return "Running (" + shown + ")"
			}
		}
		return "Running"
	}

	return status
}

func getContainerCount() string {
	out, err := exec.Command("incus", "list", "--format", "csv", "-c", "s").Output()
	if err != nil {
		return "0 running, 0 stopped"
	}

	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	running := 0
	stopped := 0
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if strings.ToUpper(strings.TrimSpace(line)) == "RUNNING" {
			running++
		} else {
			stopped++
		}
	}
	return fmt.Sprintf("%d running, %d stopped", running, stopped)
}

// getAppStatus returns a brief status for an app container via Incus CLI.
func getAppStatus(containerName string) string {
	out, err := exec.Command("incus", "list", "^"+containerName+"$", "--format", "csv", "-c", "s").Output()
	if err != nil {
		return "not installed"
	}
	status := strings.TrimSpace(string(out))
	if status == "" {
		return "not installed"
	}
	return strings.ToLower(status)
}

// releaseNumberedServices are the Control Panel's services numbered like YouEye: Spine, the Control Panel, the UI
// and YouEye AI (Pointer).
var releaseNumberedServices = map[string]bool{"spine": true, "control-panel": true, "ui": true, "pointer": true}

// appNumbered says whether an app from the Control Panel is numbered like YouEye (its own parts, Pointer, native apps).
func appNumbered(app map[string]interface{}) bool {
	numbered, _ := app["releaseNumbering"].(bool)
	return numbered || firstOf(app, "integration") == "native" || firstOf(app, "type") == "native"
}

// statusVersion is a version in a status list: one numbered like YouEye in its display form ("0.7 Dev 5"), any
// other with a "v" ("v18.7"); "" stays "".
func statusVersion(version string, numbered bool) string {
	switch {
	case version == "":
		return ""
	case numbered:
		return releasecache.DisplayVersion(version)
	default:
		return "v" + version
	}
}
