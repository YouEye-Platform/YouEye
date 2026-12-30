package cmd

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"

	"github.com/spf13/cobra"
)

// `youeye logs <app>` and `youeye container logs <name>`. An OCI app's container has no journalctl, so its
// log is its console output, which Incus keeps in /var/log/incus/<name>/console.log. That file is read, not
// `incus console --show-log`: on a running container that drains the console's ring buffer, so a second reader
// (another command, the diagnostics report) would see nothing. A native app (a system container) shows its journal.
// An app with sidecars (app-<id>-main, app-<id>-<sidecar>) shows its main container; `--sidecar <name>` one sidecar,
// `--all` each. `youeye container logs <app>` shows each.

var (
	logsLines   int
	logsSidecar string
	logsAll     bool
)

type logInstance struct {
	Name string
	OCI  bool
	// AppID: the app the Control Panel tagged the container with (`user.youeye.app_id`); older installs have none.
	AppID   string
	Running bool
}

var (
	logsListInstances = incusLogInstances
	logsExec          = func(w io.Writer, name string, args ...string) error {
		c := exec.Command(name, args...)
		c.Stdout, c.Stderr = w, os.Stderr
		return c.Run()
	}
	logsIncusLogRoot = incusLogRoot
)

func incusLogInstances() ([]logInstance, error) {
	// The records alone: `incus list --format json` also gathers every container's state, seconds on a box with many apps.
	out, err := exec.Command("incus", "query", "/1.0/instances?recursion=1").Output()
	if err != nil {
		return nil, fmt.Errorf("list the containers: %w", err)
	}
	var list []struct {
		Name   string            `json:"name"`
		Status string            `json:"status"`
		Config map[string]string `json:"config"`
	}
	if err := json.Unmarshal(out, &list); err != nil {
		return nil, fmt.Errorf("list the containers: %w", err)
	}
	instances := make([]logInstance, 0, len(list))
	for _, i := range list {
		instances = append(instances, logInstance{Name: i.Name, OCI: i.Config["volatile.container.oci"] == "true" || i.Config["image.type"] == "oci",
			AppID: i.Config["user.youeye.app_id"], Running: i.Status == "Running"})
	}
	return instances, nil
}

// logContainersFor finds the containers a name means: the container itself, else the app's containers.
func logContainersFor(component string, instances []logInstance) []logInstance {
	for _, i := range instances {
		if i.Name == component {
			return []logInstance{i}
		}
	}
	return appLogContainers(component, instances)
}

// appLogContainers: the app's containers, app-<id> (one container) or app-<id>-<name> (main and its sidecars). A
// container tagged with another app is not this app's (app "foo" and app "foo-bar" share the prefix).
func appLogContainers(appID string, instances []logInstance) []logInstance {
	var found []logInstance
	for _, i := range instances {
		named := i.Name == "app-"+appID || strings.HasPrefix(i.Name, "app-"+appID+"-")
		if i.AppID == appID || (named && i.AppID == "") {
			found = append(found, i)
		}
	}
	sort.Slice(found, func(a, b int) bool { return found[a].Name < found[b].Name })
	return found
}

// logRole is the container's name in the app's manifest: main, or the sidecar's name.
func logRole(appID string, i logInstance) string {
	if i.Name == "app-"+appID {
		return "main"
	}
	return strings.TrimPrefix(i.Name, "app-"+appID+"-")
}

func logRoles(appID string, containers []logInstance) string {
	roles := make([]string, 0, len(containers))
	for _, c := range containers {
		roles = append(roles, logRole(appID, c))
	}
	return strings.Join(roles, ", ")
}

// appLogTargets picks what `youeye logs <app>` shows: main, the named sidecar, or (all) every container.
func appLogTargets(component, sidecar string, all bool, instances []logInstance, notes io.Writer) ([]logInstance, error) {
	if sidecar == "" {
		for _, i := range instances {
			if i.Name == component {
				return []logInstance{i}, nil
			}
		}
	}
	containers := appLogContainers(component, instances)
	if len(containers) == 0 {
		if sidecar != "" {
			return nil, fmt.Errorf("no app %q", component)
		}
		return nil, fmt.Errorf("no container %q, app-%s or app-%s-*", component, component, component)
	}
	if all || (len(containers) == 1 && sidecar == "") {
		return containers, nil
	}
	want := sidecar
	if want == "" {
		want = "main"
	}
	for _, c := range containers {
		if logRole(component, c) != want {
			continue
		}
		if sidecar == "" {
			var others []logInstance
			for _, o := range containers {
				if o.Name != c.Name {
					others = append(others, o)
				}
			}
			fmt.Fprintf(notes, "%s also runs %s: youeye logs %s --sidecar <name>, or --all\n", component, logRoles(component, others), component)
		}
		return []logInstance{c}, nil
	}
	return nil, fmt.Errorf("%s has no container %q; its containers: %s", component, want, logRoles(component, containers))
}

func runLogs(w io.Writer, component string, lines int) error {
	return runLogsOf(w, component, "", false, lines)
}

func runLogsOf(w io.Writer, component, sidecar string, all bool, lines int) error {
	if lines <= 0 {
		lines = 100
	}
	n := fmt.Sprint(lines)
	switch component {
	case "spine", "youeye":
		return logsExec(w, "journalctl", "-u", "youeye", "-n", n, "--no-pager")
	case "control", "control-panel", "cp":
		return tailConsoleLog(w, filepath.Join(logsIncusLogRoot, "youeye-control", "console.log"), lines)
	case "id", "identity", "youeye-id":
		return tailConsoleLog(w, filepath.Join(logsIncusLogRoot, "youeye-id", "console.log"), lines)
	case "ui":
		return tailConsoleLog(w, filepath.Join(logsIncusLogRoot, "youeye-ui", "console.log"), lines)
	case "api", "youeye-api":
		return tailConsoleLog(w, filepath.Join(logsIncusLogRoot, "youeye-api", "console.log"), lines)
	case "drive", "youeye-drive":
		return tailConsoleLog(w, filepath.Join(logsIncusLogRoot, "youeye-drive", "console.log"), lines)
	}
	instances, err := logsListInstances()
	if err != nil {
		return err
	}
	targets, err := appLogTargets(component, sidecar, all, instances, os.Stderr)
	if err != nil {
		return err
	}
	return writeContainerLogs(w, targets, lines)
}

func runContainerLogs(w io.Writer, component string, lines int) error {
	if lines <= 0 {
		lines = 100
	}
	instances, err := logsListInstances()
	if err != nil {
		return err
	}
	targets := logContainersFor(component, instances)
	if len(targets) == 0 {
		return fmt.Errorf("no container %q, app-%s or app-%s-*", component, component, component)
	}
	return writeContainerLogs(w, targets, lines)
}

func writeContainerLogs(w io.Writer, targets []logInstance, lines int) error {
	var firstErr error
	for _, t := range targets {
		if len(targets) > 1 {
			fmt.Fprintf(w, "== %s ==\n", t.Name)
		}
		var err error
		if t.OCI {
			err = tailConsoleLog(w, filepath.Join(logsIncusLogRoot, t.Name, "console.log"), lines)
		} else {
			err = logsExec(w, "incus", "exec", t.Name, "--", "journalctl", "-n", fmt.Sprint(lines), "--no-pager")
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "%s: %v\n", t.Name, err)
			if firstErr == nil {
				firstErr = fmt.Errorf("%s: %w", t.Name, err)
			}
		}
	}
	return firstErr
}

// tailConsoleLog writes the last n lines of an OCI container's console log.
func tailConsoleLog(w io.Writer, path string, n int) error {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return fmt.Errorf("no console output yet (%s)", path)
		}
		return err
	}
	defer f.Close()
	// Read at most the last 4 MB: enough for n lines of any sane log, bounded for a huge one.
	const window = 4 << 20
	if info, err := f.Stat(); err == nil && info.Size() > window {
		if _, err := f.Seek(info.Size()-window, io.SeekStart); err != nil {
			return err
		}
	}
	ring := make([]string, 0, n)
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64<<10), 1<<20)
	for scanner.Scan() {
		if len(ring) == n {
			ring = ring[1:]
		}
		ring = append(ring, scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	var b bytes.Buffer
	for _, line := range ring {
		b.WriteString(line)
		b.WriteByte('\n')
	}
	_, err = w.Write(b.Bytes())
	return err
}

var containerMgmtLogsCmd = &cobra.Command{
	Use:   "logs <name>",
	Short: "Show a container's log: its journal, or an OCI container's console output",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		return runContainerLogs(os.Stdout, args[0], logsLines)
	},
}

func init() {
	logsCmd.Flags().IntVarP(&logsLines, "lines", "n", 100, "how many of the newest lines")
	logsCmd.Flags().StringVar(&logsSidecar, "sidecar", "", "an app's sidecar container, by its name in the app")
	logsCmd.Flags().BoolVar(&logsAll, "all", false, "every container of the app")
	containerMgmtLogsCmd.Flags().IntVarP(&logsLines, "lines", "n", 100, "how many of the newest lines")
	containerMgmtCmd.AddCommand(containerMgmtLogsCmd)
}
