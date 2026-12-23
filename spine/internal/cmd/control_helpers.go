package cmd

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// incusContainer holds basic container info from Incus CLI.
type incusContainer struct {
	Name   string
	Status string
	IP     string
}

// getIncusContainers returns all containers from Incus via CLI.
func getIncusContainers() []incusContainer {
	out, err := exec.Command("incus", "list", "--format", "csv", "-c", "ns4").Output()
	if err != nil {
		return nil
	}
	var result []incusContainer
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, ",", 3)
		if len(parts) < 2 {
			continue
		}
		name := strings.TrimSpace(parts[0])
		status := strings.ToLower(strings.TrimSpace(parts[1]))
		ip := ""
		if len(parts) >= 3 {
			ipField := strings.TrimSpace(parts[2])
			if idx := strings.Index(ipField, " "); idx > 0 {
				ip = ipField[:idx]
			} else {
				ip = ipField
			}
		}
		result = append(result, incusContainer{Name: name, Status: status, IP: ip})
	}
	return result
}

// trackedContainerNames extracts all container names from unified app data.
func trackedContainerNames(appsRaw []interface{}) map[string]bool {
	// The box's own containers are never untracked: the core ones Spine runs (YouEye ID is not among the Control
	// Panel's apps and `youeye status` shows it under Services), youeye-api and youeye-drive. A replace's leftover
	// (youeye-api-previous) is not one of them, so it shows.
	tracked := map[string]bool{corepart.Control: true, corepart.Identity: true, corepart.UI: true,
		corepart.AgentServer: true, corepart.Drive: true}
	for _, a := range appsRaw {
		app, ok := a.(map[string]interface{})
		if !ok {
			continue
		}
		containers, ok := app["containers"].([]interface{})
		if !ok {
			continue
		}
		for _, c := range containers {
			if ctr, ok := c.(map[string]interface{}); ok {
				name := firstOf(ctr, "name")
				if name != "" {
					tracked[name] = true
				}
			}
		}
	}
	return tracked
}

// systemContainers returns the box's own containers that are not apps and that no other view lists (youeye-api,
// youeye-drive), with their state from Incus, so the CLI still shows them although they are never untracked.
func systemContainers(all []incusContainer) []incusContainer {
	var found []incusContainer
	for _, want := range []string{corepart.AgentServer, corepart.Drive} {
		for _, c := range all {
			if c.Name == want {
				found = append(found, c)
			}
		}
	}
	return found
}

// untrackedContainers returns Incus containers not present in the tracked set.
func untrackedContainers(tracked map[string]bool) []incusContainer {
	all := getIncusContainers()
	var untracked []incusContainer
	for _, c := range all {
		if !tracked[c.Name] {
			untracked = append(untracked, c)
		}
	}
	return untracked
}

// groupUntrackedAsApps groups untracked containers into inferred app entries.
// Containers sharing a common prefix (e.g. app-searxng-main, app-searxng-redis → "searxng")
// are grouped under one app.
func groupUntrackedAsApps(containers []incusContainer) []untrackedApp {
	if len(containers) == 0 {
		return nil
	}
	// Build list of stripped names for prefix matching
	stripped := make([]string, len(containers))
	for i, c := range containers {
		s := c.Name
		if strings.HasPrefix(s, "app-") {
			s = strings.TrimPrefix(s, "app-")
		} else if strings.HasPrefix(s, "youeye-") {
			s = strings.TrimPrefix(s, "youeye-")
		}
		stripped[i] = s
	}

	assigned := make(map[int]bool)
	var apps []untrackedApp

	for i, c := range containers {
		if assigned[i] {
			continue
		}
		parts := strings.Split(stripped[i], "-")
		appName := stripped[i]
		group := []incusContainer{c}
		assigned[i] = true

		// Try to find siblings with the same prefix (only if multi-part name)
		if len(parts) > 1 {
			prefix := parts[0]
			for j, other := range containers {
				if assigned[j] {
					continue
				}
				if strings.HasPrefix(stripped[j], prefix+"-") {
					group = append(group, other)
					assigned[j] = true
					appName = prefix
				}
			}
		}

		apps = append(apps, untrackedApp{
			Name:       appName,
			Containers: group,
		})
	}
	return apps
}

type untrackedApp struct {
	Name       string
	Containers []incusContainer
}

// controlClient is the global Control Panel API client, initialized in PersistentPreRunE.
var controlClient *controlapi.Client

// requireCP prints why and returns an exit error (status 1, nothing more printed) if CP is unreachable or has no
// token, so scripts see the command fail instead of a silent success.
func requireCP() error {
	if controlClient == nil {
		controlClient = controlapi.NewClient()
	}
	// A Control Panel that restarts (Spine restarts it once app work has ended) or starts (after a boot) is waited
	// for, here and by every request of the command, instead of failing the command.
	controlClient.SetRestartWait(cliRestartWait())
	if !controlClient.Available() && !controlClient.AwaitRestart() {
		output.Error("Control Panel is unreachable.")
		fmt.Println("  Check that YouEye is deployed and running: youeye status")
		return &ExitError{Code: 1}
	}
	if !controlClient.HasToken() {
		output.Warn("CLI token not found at " + controlapi.CLITokenPath)
		fmt.Println("  Run: sudo youeye deploy (or provision the CLI token manually)")
		return &ExitError{Code: 1}
	}
	return nil
}

// str gets a string value from a map.
func str(m map[string]interface{}, key string) string {
	if v, ok := m[key]; ok {
		return fmt.Sprintf("%v", v)
	}
	return ""
}

// firstOf returns the first non-empty, non-nil value from multiple possible key names.
func firstOf(m map[string]interface{}, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			s := fmt.Sprintf("%v", v)
			if s != "" && s != "<nil>" {
				return s
			}
		}
	}
	return ""
}

// statusColor returns an ANSI color code for a status string.
func statusColor(s string) string {
	switch s {
	case "running", "Running", "healthy", "ok":
		return output.Green
	case "stopped", "Stopped", "error", "unhealthy", "failed":
		return output.Red
	case "unknown":
		return output.Yellow
	default:
		return ""
	}
}

// truncate shortens a string with "..." suffix.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n-3] + "..."
}

// sseHandler formats SSE progress events for terminal output.
func sseHandler(event controlapi.SSEEvent) {
	status := event.Status
	if status == "" {
		status = event.Stage
	}
	output.SSEProgress(event.Step, event.TotalSteps, status, event.Message)
	if event.Detail != "" && (status == "error" || status == "failed") {
		fmt.Printf("    %s%s%s\n", output.Red, event.Detail, output.Reset)
	}
}

// findUnifiedApp looks up an app by id or displayName from /api/apps/unified.
func findUnifiedApp(name string) map[string]interface{} {
	data, err := controlClient.Get("/api/apps/unified")
	if err != nil {
		return nil
	}
	appsRaw, ok := data["apps"].([]interface{})
	if !ok {
		return nil
	}
	nameLower := strings.ToLower(name)
	for _, a := range appsRaw {
		app, ok := a.(map[string]interface{})
		if !ok {
			continue
		}
		id := strings.ToLower(firstOf(app, "id"))
		display := strings.ToLower(firstOf(app, "displayName"))
		if id == nameLower || display == nameLower {
			return app
		}
	}
	return nil
}

// capitalize returns s with the first letter uppercased.
func capitalize(s string) string {
	if s == "" {
		return s
	}
	return string(s[0]-32) + s[1:]
}

// How the CLI waits for a Control Panel that restarts or starts (variables so tests can shorten them).
var (
	cpRestartWaitLimit = 3 * time.Minute
	cpRestartPoll      = 2 * time.Second
	cpComing           = controlPanelComing
	cpRestartOwed      = func() bool { return restartComing(GetConfig().API.SocketPath) }
	// Only a restart Spine's API service says is coming is waited for: with that service down its record alone makes
	// no restart, and waiting for it would hold every command for the whole limit.
	restartComing = api.ControlRestartComing
)

func cliRestartWait() *controlapi.RestartWait {
	return &controlapi.RestartWait{
		Limit:  cpRestartWaitLimit,
		Poll:   cpRestartPoll,
		Coming: func() bool { return cpComing() },
		Owed:   func() bool { return cpRestartOwed() },
		Say:    func() { output.Info(controlapi.RestartWaitLine) },
	}
}

// controlPanelComing reports that the Control Panel is restarting or starting, so a moment without an answer is not
// a failure: a restart Spine's API service holds or makes now, the box started less than ten minutes ago, Incus does
// not answer yet, or the Control Panel's container is running, starting or stopping. A container that is stopped or
// missing is not coming back by itself.
func controlPanelComing() bool {
	if restartComing(GetConfig().API.SocketPath) {
		return true
	}
	if data, err := os.ReadFile("/proc/uptime"); err == nil {
		if fields := strings.Fields(string(data)); len(fields) > 0 {
			if seconds, err := strconv.ParseFloat(fields[0], 64); err == nil && seconds < 600 {
				return true
			}
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "incus", "list", "^"+corepart.Control+"$", "--format", "csv", "-c", "s").Output()
	if errors.Is(err, exec.ErrNotFound) {
		return false
	}
	if err != nil {
		// Incus itself is starting (after a boot or its own update).
		return true
	}
	switch strings.TrimSpace(string(out)) {
	case "RUNNING", "STARTING", "STOPPING", "RESTARTING":
		return true
	}
	return false
}
