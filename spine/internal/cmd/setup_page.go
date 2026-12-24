package cmd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/boxca"
	"github.com/youeye-platform/YouEye/spine/internal/mdns"
	"github.com/youeye-platform/YouEye/spine/internal/setuppage"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/wsd"
)

const applianceStateRoot = "/var/lib/youeye-state"

// goBootSteps are boot steps written in Go (the others are embedded scripts).
var goBootSteps = map[string]func(args []string) error{
	"setup-page":   runSetupPage,
	"first-deploy": runFirstDeploy, // waits, then runs the script of that name
}

// runSetupPage serves the Preparing page (youeye-setup-page.service) until
// first deployment stops it or completes.
func runSetupPage(args []string) error {
	if len(args) != 0 {
		return errors.New("usage: youeye boot setup-page")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	return setuppage.Run(ctx, setuppage.Config{
		StateRoot:    applianceStateRoot,
		CADir:        boxca.DefaultDir,
		CaddyDataDir: boxca.DefaultCaddyDataDir,
		HTTPAddr:     "0.0.0.0:47080",
		HTTPSAddr:    "0.0.0.0:47443",
		Journal:      firstDeployJournal,
		Retry:        retryFirstDeploy,
		LocalName:    publishedLocalName,
		LANAddress:   lanIPv4Address,
	})
}

func firstDeployJournal(ctx context.Context) []string {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "journalctl", "--unit=youeye-first-deploy.service", "--boot",
		"--lines=30", "--output=cat", "--no-pager", "--quiet").Output()
	if err != nil && len(out) == 0 {
		return nil
	}
	return strings.Split(strings.TrimRight(string(out), "\n"), "\n")
}

// retryFirstDeploy starts first deployment again after it stopped at
// needs_attention: a fresh attempt count (first-deploy.sh refuses to run past
// its last attempt) and a cleared systemd start limit.
func retryFirstDeploy(ctx context.Context) error {
	if err := systemupdate.InstalledFirstImage().Retry(); err != nil {
		return err
	}
	path := filepath.Join(applianceStateRoot, "first-deploy/progress.json")
	record := map[string]any{
		"schema": firstDeployProgressSchema, "operation": "first-deploy", "state": "retrying",
		"stage": "retrying", "detail": "Retrying first deployment", "percent": 0, "attempt": 0,
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	}
	raw, err := json.Marshal(record)
	if err != nil {
		return err
	}
	tmp := path + ".retry"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	_ = exec.CommandContext(ctx, "systemctl", "reset-failed", "youeye-first-deploy.service").Run()
	return exec.CommandContext(ctx, "systemctl", "restart", "--no-block", "youeye-first-deploy.service").Run()
}

func publishedLocalName(ctx context.Context) string {
	name, err := mdns.PublishedName(ctx)
	if err != nil {
		return ""
	}
	return name
}

// lanIPv4Address is the address of the adapter holding the default route.
func lanIPv4Address() string {
	routes, err := os.Open("/proc/net/route")
	if err != nil {
		return ""
	}
	defer routes.Close()
	name, err := mdns.LANInterface(routes)
	if err != nil {
		return ""
	}
	iface, err := net.InterfaceByName(name)
	if err != nil {
		return ""
	}
	addresses, err := iface.Addrs()
	if err != nil {
		return ""
	}
	for _, address := range addresses {
		if ip, _, err := net.ParseCIDR(address.String()); err == nil && ip.To4() != nil && !ip.IsLinkLocalUnicast() {
			return ip.String()
		}
	}
	return ""
}

// youeye mdns: youeye.local on the LAN (youeye-mdns.service).
var mdnsCmd = &cobra.Command{
	Use:   "mdns",
	Short: "Publish the box as youeye.local on the LAN (Avahi, LAN adapter only)",
}

func init() {
	mdnsCmd.AddCommand(&cobra.Command{
		Use:   "run",
		Short: "Write the Avahi configuration for the LAN adapter and run avahi-daemon",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			iface, err := mdns.WriteConfig(mdns.ConfigPath)
			if err != nil {
				return err
			}
			fmt.Printf("Publishing %s on %s\n", mdns.DefaultName, iface)
			return runDiscovery(cmd.Context(), iface)
		},
	})
	mdnsCmd.AddCommand(&cobra.Command{
		Use:   "name",
		Short: "Print the published mDNS name (youeye.local, or youeye-2.local … after a conflict)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			name, err := mdns.PublishedName(cmd.Context())
			if err != nil {
				return err
			}
			fmt.Println(name)
			return nil
		},
	})
	rootCmd.AddCommand(mdnsCmd)
}

// Avahi reads the service files over symlinks into /run. Keep its normal
// privilege drop, but let it follow those links outside /etc/avahi.
func runDiscovery(parent context.Context, iface string) error {
	ctx, stop := signal.NotifyContext(parent, syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	dir := filepath.Dir(mdns.ConfigPath)
	own, ownKnown := mdns.HostName, false
	current := mdns.Current(lanIPv4Address(), own)
	if _, err := current.Publish(dir); err != nil {
		return err
	}
	daemon := exec.Command("/usr/sbin/avahi-daemon", "--no-chroot", "--no-rlimits", "--file="+mdns.ConfigPath)
	daemon.Stdout, daemon.Stderr = os.Stdout, os.Stderr
	if err := daemon.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- daemon.Wait() }()
	defer daemon.Process.Signal(syscall.SIGTERM)
	// The box's name as a host of its own (`<name>.local`). Avahi's hosts file would register a second reverse record for
	// the LAN address and refuse the name with it, so a forward-only registration is kept alive here. Windows discovery
	// names the box so only while that record is held (mdns.HostRecord).
	var record mdns.HostRecord
	alias := &aliasRun{}
	stopAlias := func() {
		if alias.cmd != nil {
			alias.cmd.Process.Signal(syscall.SIGTERM)
			<-alias.exited
			alias = &aliasRun{}
		}
	}
	defer stopAlias()
	started := time.Now()
	var ownAfter, wsdAfter time.Time
	var closeWSD func()
	var wsdName, wsdIP string
	stopWSD := func() {
		if closeWSD != nil {
			closeWSD()
			closeWSD = nil
		}
	}
	defer stopWSD()
	tick := time.NewTicker(3 * time.Second)
	defer tick.Stop()
	for {
		now := time.Now()
		host := ""
		if current.SMB && current.Host != own {
			host = current.Host
		}
		if record.Want(host, current.IP, now) {
			stopAlias()
		}
		if alias.cmd == nil && record.Due(now) {
			if run, err := publishAlias(ctx, host, current.IP); err != nil {
				fmt.Fprintln(os.Stderr, "LAN alias:", err)
				record.Failed(now)
			} else {
				alias = run
			}
		}
		name := ""
		if current.SMB {
			avahi := own
			if !ownKnown && now.Sub(started) < mdns.DecideWithin {
				avahi = ""
			}
			name = record.WindowsName(avahi, now)
		}
		if name != wsdName || current.IP != wsdIP {
			stopWSD()
			wsdName, wsdIP, wsdAfter = name, current.IP, time.Time{}
		}
		if name != "" && closeWSD == nil && now.After(wsdAfter) {
			var err error
			closeWSD, err = wsd.Start(iface, current.IP, name)
			if err != nil {
				fmt.Fprintln(os.Stderr, "Windows discovery:", err)
				wsdAfter = now.Add(time.Minute)
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case err := <-done:
			return err
		case <-alias.exited:
			alias = &aliasRun{}
			record.Ended(time.Now())
			continue
		case <-alias.held:
			record.Held()
			continue
		case <-tick.C:
		}
		routes, err := os.Open("/proc/net/route")
		if err != nil {
			return err
		}
		replaceIface, err := mdns.LANInterface(routes)
		routes.Close()
		if err != nil || replaceIface != iface {
			return errors.New("LAN adapter changed")
		}
		next := mdns.Current(lanIPv4Address(), own)
		// Avahi's own name changes only on a conflict: asked while Drive is announced, twice a minute.
		if next.SMB && time.Now().After(ownAfter) {
			if name, err := mdns.PublishedName(ctx); err == nil {
				own, ownKnown = strings.TrimSuffix(name, ".local"), true
				ownAfter = time.Now().Add(30 * time.Second)
				next = mdns.Current(lanIPv4Address(), own)
			}
		}
		if next == current {
			continue
		}
		changed, err := next.Publish(dir)
		if err != nil {
			return err
		}
		if changed {
			if err := daemon.Process.Signal(syscall.SIGHUP); err != nil {
				return err
			}
		}
		current = next
	}
}

// aliasRun is a running registration of `<host>.local`: `held` receives when Avahi holds the name, `exited` once at the end.
type aliasRun struct {
	cmd    *exec.Cmd
	held   chan struct{}
	exited chan error
}

func publishAlias(ctx context.Context, host, ip string) (*aliasRun, error) {
	cmd := exec.CommandContext(ctx, "avahi-publish", "-a", "-R", "-f", host+".local", ip)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	output, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	run := &aliasRun{cmd: cmd, held: make(chan struct{}, 1), exited: make(chan error, 1)}
	go func() {
		mdns.WatchPublish(output, os.Stderr, func() {
			select {
			case run.held <- struct{}{}:
			default: // already told
			}
		})
		run.exited <- cmd.Wait()
	}()
	return run, nil
}
