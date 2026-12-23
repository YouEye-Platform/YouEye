package cmd

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"gopkg.in/yaml.v3"
)

// The diagnostics report's collectors. Each reads what is on the box now, bounded; none needs the Control
// Panel, so `youeye support report` works when it is down. What a collector returns is redacted by supportreport
// before anything is written.

const (
	supportStateRoot    = "/var/lib/youeye-state"
	supportDataState    = "/var/lib/youeye/state"
	supportYouEyeYAML   = "/var/lib/youeye/config/youeye.yaml"
	supportOperations   = "/var/lib/youeye/networks/operations"
	supportControlName  = "youeye-control"
	supportUIName       = "youeye-ui"
	supportIdentityName = "youeye-id"
	supportNamesState   = "/var/lib/youeye/control/youeye-names/lifecycle.json"
	supportJournalDays  = "-7d"
	supportRecentLines  = "500"
	// The warning sections read at most this many lines, the newest: journalctl -n reads back from the journal's end,
	// so a crash-looping unit's 200 MB week never makes a section time out before it reaches today. At about
	// 200 bytes a line it fits the sections' 8 and 12 MB tails.
	supportWarningLines = "40000"
)

var (
	supportReadFile = os.ReadFile
	supportPSQL     = func(ctx context.Context, query string) (string, error) { return supportPSQLQuery(ctx, "youeye", query) }
	// YouEye ID's own database, where its people are.
	supportIdentityPSQL = func(ctx context.Context, query string) (string, error) {
		return supportPSQLQuery(ctx, "youeye_id", query)
	}
	supportRun = supportreport.Command
)

func supportJSON(v any) ([]byte, error) { return json.Marshal(v) }

// supportSections lists the report's files in priority order: when the total cap runs out, the files at the end
// (the logs) are the ones cut.
func supportSections() []supportreport.Section {
	return []supportreport.Section{
		{Path: "system/status.json", Title: "Versions, installed release, channel, runtime and image slots", Kind: supportreport.KindJSON, Cap: 512 << 10, Collect: supportStatus},
		{Path: "system/doctor.json", Title: "youeye doctor: host, Incus, platform, apps and network checks", Kind: supportreport.KindJSON, Cap: 512 << 10, Collect: func(context.Context) ([]byte, error) { return supportJSON(runDoctor("all")) }},
		{Path: "system/appliance-health.json", Title: "Appliance health (operational profile)", Kind: supportreport.KindJSON, Cap: 256 << 10, Collect: func(context.Context) ([]byte, error) { return supportJSON(collectApplianceHealth("operational")) }},
		{Path: "system/health-issues.json", Title: "The Control Panel's health issue registry", Kind: supportreport.KindJSON, Cap: 512 << 10, Collect: supportHealthIssues},
		{Path: "updates/core-update.json", Title: "System update records: journal, receipt, requests, actions, runners", Kind: supportreport.KindJSON, Cap: 4 << 20, Collect: supportCoreUpdate},
		{Path: "updates/app-updates.json", Title: "App update and container maintenance operations, component versions", Kind: supportreport.KindJSON, Cap: 2 << 20, Collect: supportAppUpdates},
		{Path: "install/first-deploy.json", Title: "Install journal, first-deploy progress, boot bless records", Kind: supportreport.KindJSON, Cap: 1 << 20, Collect: supportFirstDeploy},
		{Path: "apps/apps.json", Title: "Installed apps, their release and state, and app install operations (kept 14 days)", Kind: supportreport.KindJSON, Cap: 3 << 20, Collect: supportApps},
		{Path: "incus/instances.json", Title: "Incus instances: state, image, resources (no environment or devices)", Kind: supportreport.KindJSON, Cap: 1 << 20, Collect: supportIncusInstances},
		{Path: "incus/incus.txt", Title: "Incus version, storage, networks, operations and warnings", Kind: supportreport.KindText, Cap: 256 << 10, Collect: supportIncusText},
		{Path: "storage/storage.txt", Title: "ZFS pool status, datasets, disks and State/Data usage", Kind: supportreport.KindText, Cap: 512 << 10, Collect: supportStorage},
		{Path: "storage/disk-health.json", Title: "Pool state, last scrub and TRIM, and the disks' health (no serial numbers)", Kind: supportreport.KindJSON, Cap: 128 << 10, Collect: supportDiskHealth},
		{Path: "network/network.json", Title: "Host network, settings, YouEye Names and TLS certificate status", Kind: supportreport.KindJSON, Cap: 512 << 10, Collect: supportNetwork},
		{Path: "network/network.txt", Title: "Addresses, routes, DNS resolver and listening ports", Kind: supportreport.KindText, Cap: 256 << 10, Collect: supportNetworkText},
		{Path: "logs/youeye-warnings.txt", Title: "YouEye host services: warnings and errors, last 7 days", Kind: supportreport.KindText, Cap: 3 << 20, KeepTail: true, Collect: supportHostJournal(true)},
		{Path: "logs/youeye-recent.txt", Title: "YouEye host services: last 500 lines", Kind: supportreport.KindText, Cap: 1 << 20, KeepTail: true, Collect: supportHostJournal(false)},
		{Path: "logs/control-warnings.txt", Title: "Control Panel and YouEye ID: warnings and errors in their console output", Kind: supportreport.KindText, Cap: 2 << 20, KeepTail: true, Collect: supportCoreConsole(true, supportControlName, supportIdentityName)},
		{Path: "logs/control-recent.txt", Title: "Control Panel and YouEye ID: last 500 lines each", Kind: supportreport.KindText, Cap: 1 << 20, KeepTail: true, Collect: supportCoreConsole(false, supportControlName, supportIdentityName)},
		{Path: "logs/ui-warnings.txt", Title: "YouEye UI (the dashboard): warnings and errors in its console output", Kind: supportreport.KindText, Cap: 1 << 20, KeepTail: true, Collect: supportCoreConsole(true, supportUIName)},
		{Path: "logs/ui-recent.txt", Title: "YouEye UI (the dashboard): last 500 lines", Kind: supportreport.KindText, Cap: 1 << 20, KeepTail: true, Collect: supportCoreConsole(false, supportUIName)},
		{Path: "logs/system-warnings.txt", Title: "Kernel, Incus and other host services: warnings and errors, last 7 days", Kind: supportreport.KindText, Cap: 2 << 20, KeepTail: true, Collect: supportSystemJournal},
		{Path: "logs/platform-consoles.txt", Title: "Caddy, PostgreSQL, the agent server and the drive server: console output, last 200 lines each", Kind: supportreport.KindText, Cap: 1 << 20, Collect: supportPlatformConsoles},
	}
}

// buildSupportReport builds the report; generator is "cli" or "api".
func buildSupportReport(ctx context.Context, generator string) (*supportreport.Report, error) {
	return supportreport.Build(ctx, supportSections(), supportreport.Options{
		Generator: generator, SpineVersion: Version, Teach: supportTeach, SectionTimeout: 25 * time.Second,
	})
}

func supportStatus(ctx context.Context) ([]byte, error) {
	out := map[string]any{"spine_version": Version, "spine_source_tree": SourceTree}
	if r, installing, err := installedRelease(); err == nil {
		out["installed_release"] = map[string]any{"version": r.Version, "tag": r.Tag, "source_tree": r.SourceTree, "sequence": r.Sequence, "installing": installing}
	} else {
		out["installed_release"] = map[string]any{"error": err.Error()}
	}
	status, manifest, detectErr := appliance.Detect()
	out["runtime"] = status
	if detectErr != nil {
		out["runtime_error"] = detectErr.Error()
	}
	if status.Kind == appliance.RuntimeApplianceImage && manifest != nil {
		persistent, err := appliance.InspectPersistentStatus(*manifest)
		out["persistent_state"] = persistent
		if err != nil {
			out["persistent_state_error"] = err.Error()
		}
	}
	out["release_policy"] = supportreport.JSONFiles(64<<10, filepath.Join(supportStateRoot, "bootstrap/release-policy.json"))
	out["host"] = map[string]any{
		"os": getOSRelease(), "kernel": strings.TrimSpace(supportFile("/proc/sys/kernel/osrelease")),
		"uptime_seconds": strings.Fields(supportFile("/proc/uptime") + " 0")[0], "boot_id": strings.TrimSpace(supportFile("/proc/sys/kernel/random/boot_id")),
		"cpus": runtime.NumCPU(), "memory": supportMeminfo(), "time": time.Now().UTC().Format(time.RFC3339),
	}
	if data, err := supportRun(ctx, 64<<10, false, nil, "systemctl", "list-units", "youeye*", "--all", "--no-pager", "--plain", "--no-legend"); err == nil {
		out["youeye_units"] = strings.Split(strings.TrimSpace(string(data)), "\n")
	}
	if data, err := supportRun(ctx, 64<<10, false, nil, "systemctl", "--failed", "--no-pager", "--plain", "--no-legend"); err == nil {
		out["failed_units"] = strings.Split(strings.TrimSpace(string(data)), "\n")
	}
	return supportJSON(out)
}

func supportFile(path string) string {
	data, err := supportreport.ReadFile(path, 64<<10)
	if err != nil {
		return ""
	}
	return string(data)
}

func supportMeminfo() map[string]int {
	raw := supportFile("/proc/meminfo")
	out := map[string]int{}
	for _, key := range []string{"MemTotal", "MemAvailable", "SwapTotal", "SwapFree"} {
		out[key+"_kb"] = parseMeminfoKB(raw, key)
	}
	return out
}

func supportCoreUpdate(context.Context) ([]byte, error) {
	root := systemupdate.CoreStatePath
	out := map[string]any{
		"files": supportreport.JSONFiles(512<<10,
			filepath.Join(root, "journal.json"), filepath.Join(root, "committed.json"), filepath.Join(root, "first-boot.json"),
			filepath.Join(root, "version-floor.json"),
			filepath.Join(supportStateRoot, "system-update/journal.json"), filepath.Join(supportStateRoot, "boot/last-system-update-reconcile.json")),
	}
	for _, dir := range []string{"requests", "actions", "runners", "services", "targets", "image-bindings", "checkpoints"} {
		out[dir] = supportreport.NewestJSONFiles(filepath.Join(root, dir), ".json", 20, 256<<10)
	}
	return supportJSON(out)
}

func supportAppUpdates(context.Context) ([]byte, error) {
	return supportJSON(map[string]any{
		"app_update_operations":          supportreport.NewestJSONFiles(filepath.Join(supportDataState, "app-updates/operations"), ".json", 50, 256<<10),
		"container_maintenance":          supportreport.NewestJSONFiles(filepath.Join(supportDataState, "container-maintenance/operations"), ".json", 50, 256<<10),
		"core_reservation":               supportreport.JSONFiles(64<<10, filepath.Join(supportDataState, "app-updates/core-reservation.json")),
		"component_versions_and_sources": supportreport.JSONFiles(256<<10, filepath.Join(supportDataState, "core-versions.json"), filepath.Join(supportDataState, "core-provenance.json"), filepath.Join(supportDataState, "pointer-release/installed.json"), filepath.Join(supportDataState, "update-status.json")),
	})
}

func supportFirstDeploy(context.Context) ([]byte, error) {
	var files []string
	for _, rel := range []string{
		"appliance-state.json", "installer/install-journal.json", "installer/core-selection.json",
		"first-deploy/progress.json", "first-deploy/convergence.json", "first-deploy/core-convergence.json", "first-deploy/health.json",
		"boot/last-bless.json", "boot/last-bless-health.json",
	} {
		files = append(files, filepath.Join(supportStateRoot, rel))
	}
	out := map[string]any{"files": supportreport.JSONFiles(256<<10, files...)}
	_, err := os.Stat(filepath.Join(supportStateRoot, "first-deploy/complete"))
	out["first_deploy_complete"] = err == nil
	return supportJSON(out)
}

func supportApps(ctx context.Context) ([]byte, error) {
	out := map[string]any{
		"installed_apps":     supportreport.JSONFiles(1<<20, filepath.Join(supportDataState, "installed-apps.json")),
		"install_operations": supportreport.NewestJSONFiles(supportOperations, ".json", 50, 256<<10),
	}
	return supportJSON(out)
}

// Incus config keys a report may show; everything else (environment, devices, idmaps, MAC addresses) stays out.
var supportIncusConfigKeys = []string{
	"image.os", "image.release", "image.version", "image.description", "image.architecture", "image.type",
	"image.serial", "volatile.base_image", "volatile.last_state.power", "boot.autostart", "limits.cpu",
	"limits.memory", "limits.cpu.priority", "security.nesting", "security.privileged",
	"user.youeye.market.image", "user.youeye.market.version",
}

func supportIncusInstances(ctx context.Context) ([]byte, error) {
	raw, err := supportRun(ctx, 32<<20, false, nil, "incus", "list", "--format", "json")
	if err != nil {
		return nil, fmt.Errorf("%v: %s", err, firstLine(string(raw)))
	}
	var list []map[string]any
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, fmt.Errorf("incus list: %w", err)
	}
	out := make([]map[string]any, 0, len(list))
	for _, inst := range list {
		item := map[string]any{}
		for _, k := range []string{"name", "type", "status", "status_code", "architecture", "created_at", "last_used_at", "ephemeral", "stateful", "profiles", "location"} {
			if v, ok := inst[k]; ok {
				item[k] = v
			}
		}
		if cfg, ok := inst["config"].(map[string]any); ok {
			picked := map[string]any{}
			for _, k := range supportIncusConfigKeys {
				if v, ok := cfg[k]; ok {
					picked[k] = v
				}
			}
			item["config"] = picked
		}
		if snaps, ok := inst["snapshots"].([]any); ok {
			item["snapshot_count"] = len(snaps)
		}
		if st, ok := inst["state"].(map[string]any); ok {
			state := map[string]any{}
			for _, k := range []string{"status", "status_code", "started_at", "processes", "memory", "cpu", "disk"} {
				if v, ok := st[k]; ok {
					state[k] = v
				}
			}
			if osInfo, ok := st["os_info"]; ok {
				state["os_info"] = osInfo
			}
			item["state"] = state
		}
		out = append(out, item)
	}
	return supportJSON(map[string]any{"instances": out})
}

func supportIncusText(ctx context.Context) ([]byte, error) {
	return supportreport.Commands(ctx, 256<<10,
		[]string{"incus", "version"},
		[]string{"incus", "list", "--format", "table", "-c", "nstSL"},
		[]string{"incus", "storage", "list"},
		[]string{"incus", "storage", "info", "default"},
		[]string{"incus", "network", "list"},
		[]string{"incus", "operation", "list"},
		[]string{"incus", "warning", "list"},
	)
}

func supportStorage(ctx context.Context) ([]byte, error) {
	return supportreport.Commands(ctx, 512<<10,
		[]string{"zpool", "status", "-v"},
		[]string{"zpool", "list", "-v"},
		[]string{"zfs", "list", "-o", "name,used,avail,refer,compressratio,mountpoint", "-t", "filesystem,volume"},
		[]string{"df", "-hT", "-x", "tmpfs", "-x", "devtmpfs", "-x", "overlay"},
		[]string{"lsblk", "-o", "NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS,RO"},
		[]string{"du", "-xsh", "/var/log/journal", "/var/log/incus", "/var/log/remote-access", supportStateRoot + "/core-update", supportStateRoot + "/system-update", supportStateRoot + "/remote-access"},
		[]string{"du", "-xh", "--max-depth=1", "/var/log/incus"},
		[]string{"journalctl", "--disk-usage"},
	)
}

func supportNetwork(ctx context.Context) ([]byte, error) {
	out := map[string]any{
		"host_network": supportreport.JSONFiles(128<<10,
			filepath.Join(supportStateRoot, "bootstrap/network-status.json"), filepath.Join(supportStateRoot, "bootstrap/network-profile.json"),
			filepath.Join(supportStateRoot, "bootstrap/network-last-good-profile.json")),
		"settings": supportSettings(),
		"names":    supportNames(ctx),
	}
	out["tls"] = supportTLSProbe(ctx)
	return supportJSON(out)
}

// supportSettings keeps the youeye.yaml keys a diagnosis needs; the domain and the site's name are hashed.
func supportSettings() map[string]any {
	raw, err := supportReadFile(supportYouEyeYAML)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	var cfg map[string]any
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		return map[string]any{"error": "youeye.yaml does not parse: " + err.Error()}
	}
	out := map[string]any{}
	for _, k := range []string{"domain", "site_name", "language", "setup_completed", "setup_steps", "setup_step_errors", "setup_step_times", "subdomains", "app_network"} {
		if v, ok := cfg[k]; ok {
			out[k] = v
		}
	}
	if extra, ok := cfg["extra"].(map[string]any); ok {
		if v, ok := extra["tls_choice"]; ok {
			out["tls_choice"] = v
		}
	}
	if id, ok := cfg["identity"].(map[string]any); ok {
		out["identity"] = map[string]any{"provider": id["provider"], "identity_name": id["name"]}
	}
	return out
}

// supportReadNamesState reads the Names lifecycle record from the Control Panel's folder on Data.
func supportReadNamesState() ([]byte, error) {
	raw, err := supportReadFile(supportNamesState)
	if err == nil && len(raw) > 128<<10 {
		return nil, fmt.Errorf("lifecycle.json is not a small file")
	}
	return raw, err
}

// supportNames reads the Names lifecycle record from the Control Panel's folder; its keys and CSR never leave.
func supportNames(ctx context.Context) map[string]any {
	raw, err := supportReadNamesState()
	if errors.Is(err, os.ErrNotExist) {
		return map[string]any{"configured": false}
	}
	if err != nil {
		return map[string]any{"error": firstLine(err.Error())}
	}
	var st map[string]any
	if err := json.Unmarshal(raw, &st); err != nil {
		return map[string]any{"error": "lifecycle.json does not parse"}
	}
	out := map[string]any{"configured": true}
	for _, k := range []string{"status", "termsVersion", "lastBrokerContactAt", "lastHeartbeatAt", "nextCheckAt", "lastError", "certificate", "fqdn"} {
		if v, ok := st[k]; ok {
			out[k] = v
		}
	}
	if svc, ok := st["service"].(map[string]any); ok {
		out["service"] = map[string]any{"managedZone": svc["managedZone"], "apiVersion": svc["apiVersion"]}
	}
	if p, ok := st["provisioning"].(map[string]any); ok {
		out["provisioning"] = map[string]any{"stage": p["stage"], "startedAt": p["startedAt"], "lastAttemptAt": p["lastAttemptAt"]}
	}
	return out
}

// supportTLSProbe asks the box's own Caddy for its certificate and reports who issued it, when it expires and
// whether it is trusted, never the names in it (only how many).
func supportTLSProbe(ctx context.Context) map[string]any {
	domain := ""
	if raw, err := supportReadFile(supportYouEyeYAML); err == nil {
		var cfg map[string]any
		if yaml.Unmarshal(raw, &cfg) == nil {
			domain, _ = cfg["domain"].(string)
		}
	}
	if domain == "" {
		return map[string]any{"checked": false, "reason": "no domain set"}
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	dctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	raw, err := dialer.DialContext(dctx, "tcp", "127.0.0.1:443")
	if err != nil {
		return map[string]any{"checked": true, "error": err.Error()}
	}
	defer raw.Close()
	_ = raw.SetDeadline(time.Now().Add(8 * time.Second))
	conn := tls.Client(raw, &tls.Config{ServerName: domain, InsecureSkipVerify: true}) // #nosec G402 -- inspected below, never trusted
	if err := conn.HandshakeContext(dctx); err != nil {
		return map[string]any{"checked": true, "error": err.Error()}
	}
	certs := conn.ConnectionState().PeerCertificates
	if len(certs) == 0 {
		return map[string]any{"checked": true, "error": "no certificate"}
	}
	leaf := certs[0]
	inter := x509.NewCertPool()
	for _, c := range certs[1:] {
		inter.AddCert(c)
	}
	_, verifyErr := leaf.Verify(x509.VerifyOptions{DNSName: domain, Intermediates: inter})
	out := map[string]any{
		"checked": true, "issuer": leaf.Issuer.CommonName, "issuer_org": strings.Join(leaf.Issuer.Organization, ", "),
		"not_before": leaf.NotBefore.UTC().Format(time.RFC3339), "not_after": leaf.NotAfter.UTC().Format(time.RFC3339),
		"days_left": int(time.Until(leaf.NotAfter).Hours() / 24), "names": len(leaf.DNSNames), "chain_length": len(certs),
		"trusted_by_system_roots": verifyErr == nil, "self_signed": leaf.Issuer.String() == leaf.Subject.String(),
	}
	if verifyErr != nil {
		out["verify_error"] = verifyErr.Error()
	}
	return out
}

func supportNetworkText(ctx context.Context) ([]byte, error) {
	return supportreport.Commands(ctx, 256<<10,
		[]string{"ip", "-brief", "address"},
		[]string{"ip", "route"},
		[]string{"ip", "-6", "route"},
		[]string{"cat", "/etc/resolv.conf"},
		[]string{"ss", "-ltnu"},
	)
}

func supportJournalArgs(warnings bool) []string {
	args := []string{"--no-pager", "-o", "short-iso", "-q"}
	if warnings {
		return append(args, "-p", "warning", "--since", supportJournalDays, "-n", supportWarningLines)
	}
	return append(args, "-n", supportRecentLines)
}

func supportHostJournal(warnings bool) func(context.Context) ([]byte, error) {
	return func(ctx context.Context) ([]byte, error) {
		args := append([]string{"-u", "youeye*"}, supportJournalArgs(warnings)...)
		return supportRun(ctx, 12<<20, true, nil, "journalctl", args...)
	}
}

// supportSystemJournal is the rest of the host at warning and above: the kernel (disk errors, OOM kills), Incus,
// ZFS, systemd. Spine's own lines are in logs/youeye-*.txt and are left out here.
func supportSystemJournal(ctx context.Context) ([]byte, error) {
	data, err := supportRun(ctx, 8<<20, true, nil, "journalctl", supportJournalArgs(true)...)
	lines := strings.SplitAfter(string(data), "\n")
	kept := lines[:0]
	for _, line := range lines {
		if !strings.Contains(line, " youeye[") {
			kept = append(kept, line)
		}
	}
	return []byte(strings.Join(kept, "")), err
}

// supportCoreConsole is the console output of core containers (the Control Panel, YouEye ID, the dashboard): the
// last 500 lines of each, or with warnings the lines of the last 4 MiB that warn or fail.
func supportCoreConsole(warnings bool, names ...string) func(context.Context) ([]byte, error) {
	return func(ctx context.Context) ([]byte, error) {
		var out bytes.Buffer
		var errs []error
		for _, name := range names {
			if len(names) > 1 {
				fmt.Fprintf(&out, "== %s\n", name)
			}
			var part bytes.Buffer
			lines := 500
			if warnings {
				lines = 100000
			}
			if err := tailConsoleLog(&part, filepath.Join(logsIncusLogRoot, name, "console.log"), lines); err != nil {
				fmt.Fprintf(&out, "[%v]\n", err)
				errs = append(errs, fmt.Errorf("%s: %w", name, err))
				continue
			}
			for _, line := range strings.SplitAfter(part.String(), "\n") {
				if !warnings || supportWarningLine.MatchString(line) {
					out.WriteString(line)
				}
			}
			if ctx.Err() != nil {
				return out.Bytes(), ctx.Err()
			}
		}
		return out.Bytes(), errors.Join(errs...)
	}
}

// supportWarningLine is a console line that warns or fails.
var supportWarningLine = regexp.MustCompile(`(?i)\b(warn(ing)?|error|fatal|unhandled|uncaught|exception|failed)\b`)

func supportPlatformConsoles(ctx context.Context) ([]byte, error) {
	var out strings.Builder
	for _, name := range []string{"youeye-caddy", "youeye-postgres", "youeye-api", "youeye-drive"} {
		if name == "youeye-api" || name == "youeye-drive" {
			// Made after an update commits: a box may not have them yet.
			if _, err := os.Stat(filepath.Join("/var/log/incus", name, "console.log")); err != nil {
				continue
			}
		}
		fmt.Fprintf(&out, "== %s (last 200 lines)\n", name)
		data, err := supportRun(ctx, 512<<10, true, nil, "tail", "-n", "200", filepath.Join("/var/log/incus", name, "console.log"))
		out.Write(data)
		if err != nil {
			fmt.Fprintf(&out, "[%v]\n", err)
		}
		out.WriteString("\n")
	}
	return []byte(out.String()), nil
}

// supportHealthIssues reads the Control Panel's health issue registry from the platform database.
func supportHealthIssues(ctx context.Context) ([]byte, error) {
	raw, err := supportPSQL(ctx, `SELECT value::text FROM health_registry_state WHERE key = 'issue-registry-v1'`)
	if err != nil {
		return nil, err
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return []byte(`{"issues":{}}`), nil
	}
	return []byte(raw), nil
}

// supportTeach tells the redactor who and what this box knows by name: its domain and site name, every YouEye ID
// account (username, email, names), the console accounts, the Names address and the host's own name.
func supportTeach(ctx context.Context, r *supportreport.Redactor) {
	if raw, err := supportReadFile(supportYouEyeYAML); err == nil {
		var cfg map[string]any
		if yaml.Unmarshal(raw, &cfg) == nil {
			if d, ok := cfg["domain"].(string); ok {
				r.AddTerm(supportreport.TermDomain, d)
			}
			if n, ok := cfg["site_name"].(string); ok {
				r.AddTerm(supportreport.TermName, n)
			}
			if id, ok := cfg["identity"].(map[string]any); ok {
				if n, ok := id["name"].(string); ok {
					r.AddTerm(supportreport.TermName, n)
				}
			}
		}
	}
	if raw, err := supportReadFile(filepath.Join(supportStateRoot, "bootstrap/console-access.json")); err == nil {
		var ca struct {
			Accounts []struct {
				Username string `json:"username"`
			} `json:"accounts"`
		}
		if json.Unmarshal(raw, &ca) == nil {
			for _, a := range ca.Accounts {
				r.AddTerm(supportreport.TermUser, a.Username)
			}
		}
	}
	if entries, err := os.ReadDir(filepath.Join(supportStateRoot, "home")); err == nil {
		for _, e := range entries {
			r.AddTerm(supportreport.TermUser, e.Name())
		}
	}
	for _, line := range strings.Split(supportFile("/etc/passwd"), "\n") {
		f := strings.Split(line, ":")
		if len(f) > 3 {
			var uid int
			if _, err := fmt.Sscanf(f[2], "%d", &uid); err == nil && uid >= 1000 && uid < 60000 {
				r.AddTerm(supportreport.TermUser, f[0])
			}
		}
	}
	if host := strings.TrimSpace(supportFile("/etc/hostname")); host != "" {
		r.AddTerm(supportreport.TermDomain, host)
	}
	// The people in YouEye ID's database.
	if raw, err := supportIdentityPSQL(ctx, `SELECT coalesce(json_agg(json_build_object('u', username, 'e', email, 'n', name, 'f', first_name, 'l', last_name)), '[]') FROM identity_users`); err == nil {
		var users []map[string]*string
		if json.Unmarshal([]byte(strings.TrimSpace(raw)), &users) == nil {
			for _, u := range users {
				for key, kind := range map[string]string{"u": supportreport.TermUser, "e": supportreport.TermEmail, "n": supportreport.TermName, "f": supportreport.TermName, "l": supportreport.TermName} {
					if v := u[key]; v != nil {
						r.AddTerm(kind, *v)
					}
				}
			}
		}
	}
	if raw, err := supportReadNamesState(); err == nil {
		var st struct {
			Name string `json:"name"`
			FQDN string `json:"fqdn"`
		}
		if json.Unmarshal(raw, &st) == nil {
			r.AddTerm(supportreport.TermDomain, st.FQDN)
			r.AddTerm(supportreport.TermName, st.Name)
		}
	}
}

// supportPSQLQuery runs one read-only query in a platform database, the password on stdin (never in argv).
func supportPSQLQuery(ctx context.Context, database, query string) (string, error) {
	pass, err := supportReadFile("/var/lib/youeye/postgres/.pg_password")
	if err != nil {
		return "", fmt.Errorf("platform database password not readable: %w", err)
	}
	qctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	out, err := supportRun(qctx, 4<<20, false, []byte(strings.TrimSpace(string(pass))+"\n"),
		"incus", "exec", "youeye-postgres", "--", "sh", "-c",
		`IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -h 127.0.0.1 -U youeye -d "$1" -v ON_ERROR_STOP=1 -tA -c "$2"`, "sh", database, query)
	if err != nil {
		return "", fmt.Errorf("%v: %s", err, firstLine(string(out)))
	}
	return string(out), nil
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}
