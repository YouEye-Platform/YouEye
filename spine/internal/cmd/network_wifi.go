package cmd

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/spine/internal/firstdeploy"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"golang.org/x/term"
)

func init() {
	networkCmd.AddCommand(
		&cobra.Command{Use: "prepare", Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
			if err := newNetworkChangeManager().RestoreBeforeDHCP(); err != nil {
				return err
			}
			if err := networkchange.PrepareSparePorts(networkchange.DefaultRoot, networkchange.SparePortsFile); err != nil {
				return err
			}
			p, err := wifi.Load(networkchange.DefaultRoot)
			if os.IsNotExist(err) {
				return nil
			}
			if err != nil {
				return err
			}
			return wifi.PrepareBoot(cmd.Context(), p)
		}},
		&cobra.Command{Use: "detect", Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
			p, err := wifi.Load(networkchange.DefaultRoot)
			if err != nil {
				return err
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 10*time.Second)
			defer cancel()
			return wifi.LateRadio(ctx, p)
		}},
		&cobra.Command{Use: "connect", Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
			ctx, cancel := context.WithTimeout(cmd.Context(), wifi.JoinLimit)
			defer cancel()
			p, err := wifi.Load(networkchange.DefaultRoot)
			if os.IsNotExist(err) {
				return wifi.Ethernet(ctx)
			}
			if err != nil {
				return err
			}
			var name string
			if os.Getenv("YOUEYE_NETWORK_RUN") == "wait" {
				name, err = wifi.Look(ctx, p)
			} else {
				name, err = wifi.Join(ctx, p, func(string) {})
			}
			if err != nil {
				return err
			}
			fmt.Fprintln(cmd.OutOrStdout(), name)
			return nil
		}},
		&cobra.Command{Use: "console", Hidden: true, Args: cobra.NoArgs, RunE: consoleNetwork},
	)
}

func deployed() bool { _, err := os.Stat(systemupdate.FirstDeployCompletePath); return err == nil }

// The installer has already enforced the physical console / admin gate.
// Retain the existing wired editor, including its multiple-adapter selector.
func consoleNetwork(cmd *cobra.Command, args []string) error {
	if os.Geteuid() != 0 || !term.IsTerminal(int(os.Stdin.Fd())) {
		return errors.New("Sign in on the box and use sudo.")
	}
	reader := bufio.NewReader(os.Stdin)
	ask := func(prompt string) string {
		fmt.Fprint(cmd.OutOrStdout(), prompt)
		s, _ := reader.ReadString('\n')
		return strings.TrimRight(s, "\r\n")
	}
	var req networkchange.Request
	req.IPv4.Mode = "dhcp"
	prompt := "E  Saved Ethernet    A  Ethernet address    Enter  Cancel\nChoose a connection: "
	wireless := wifi.Supported() && wifi.Radio("").State != "no-radio"
	if wireless {
		prompt = "W  Wi-Fi    " + prompt
	}
	switch ask(prompt) {
	case "W", "w":
		if !wireless {
			return errors.New(wifi.Reason("no-radio"))
		}
		for {
			fmt.Fprintln(cmd.OutOrStdout(), "Looking for Wi-Fi networks…")
			result := wifi.Scan(cmd.Context())
			if result.State == "no-radio" || result.State == "blocked" {
				return errors.New(wifi.Reason(result.State))
			}
			if result.State != "ready" {
				fmt.Fprintln(cmd.OutOrStdout(), wifi.Reason(result.State))
			}
			for i, n := range result.Networks {
				fmt.Fprintf(cmd.OutOrStdout(), "%d  %s  %s  %d dBm\n", i+1, n.SSID, n.Security, n.Signal)
			}
			choice := ask("Network number, H for hidden, R to rescan, or Enter to cancel: ")
			if strings.EqualFold(choice, "r") {
				continue
			}
			if choice == "" {
				return nil
			}
			var c wifi.Credentials
			if strings.EqualFold(choice, "h") {
				c.SSID = ask("Wi-Fi name: ")
			} else {
				i, err := strconv.Atoi(choice)
				if err != nil || i < 1 || i > len(result.Networks) {
					continue
				}
				n := result.Networks[i-1]
				c.SSID, c.Security = n.SSID, n.Security
			}
			fmt.Fprint(cmd.OutOrStdout(), "Wi-Fi password: ")
			pass, err := term.ReadPassword(int(os.Stdin.Fd()))
			fmt.Fprintln(cmd.OutOrStdout())
			if err != nil {
				return errors.New("Could not read the Wi-Fi password.")
			}
			c.Password = string(pass)
			clear(pass)
			req.WiFi = &c
			break
		}
	case "e", "E":
		raw, err := os.ReadFile(filepath.Join(networkchange.DefaultRoot, "network-profile.json"))
		if err != nil {
			return err
		}
		var saved struct {
			IPv4 struct {
				Mode, Address, Gateway string
				DNS                    []string
			}
		}
		if json.Unmarshal(raw, &saved) != nil {
			return errors.New("Cannot read the saved Ethernet setting.")
		}
		req.IPv4 = networkchange.IPv4{Mode: saved.IPv4.Mode, Address: saved.IPv4.Address, Gateway: saved.IPv4.Gateway, DNS: strings.Join(saved.IPv4.DNS, ",")}
	case "a", "A":
		return editEthernet(cmd, ask)
	default:
		return nil
	}
	return startConsoleChange(cmd, req)
}

func editEthernet(cmd *cobra.Command, ask func(string) string) error {
	var req networkchange.Request
	entries, _ := os.ReadDir("/sys/class/net")
	var adapters []string
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), "en") && !strings.HasPrefix(e.Name(), "eth") {
			continue
		}
		dir := filepath.Join("/sys/class/net", e.Name())
		if wifi.Wireless(dir) {
			continue
		}
		if mac, err := os.ReadFile(dir + "/address"); err == nil {
			adapters = append(adapters, strings.TrimSpace(string(mac)))
			fmt.Fprintf(cmd.OutOrStdout(), "%d  %s  %s\n", len(adapters), e.Name(), adapters[len(adapters)-1])
		}
	}
	if len(adapters) > 0 {
		i, err := strconv.Atoi(ask("Ethernet adapter number: "))
		if err != nil || i < 1 || i > len(adapters) {
			return errors.New("Choose an Ethernet adapter.")
		}
		req.AdapterMAC = adapters[i-1]
	}
	switch strings.ToLower(ask("D for DHCP or S for a fixed address: ")) {
	case "d":
		req.IPv4.Mode = "dhcp"
	case "s":
		req.IPv4 = networkchange.IPv4{Mode: "static", Address: ask("Address with prefix: "), Gateway: ask("Gateway: "), DNS: ask("DNS server: ")}
	default:
		return nil
	}
	return startConsoleChange(cmd, req)
}

// firstDeployLockWait is longer than one look at the network takes; joining a
// Wi-Fi is the longest one.
const firstDeployLockWait = wifi.JoinLimit + 30*time.Second

// consoleChanges is what a network change asked for at the box itself needs,
// for the text prompts (network console) and the box's drawn screen (network
// screen). Tests replace its parts.
type consoleChanges struct {
	manager *networkchange.Manager
	// firstDeploy is the first setup's folder, with its lock and its record.
	firstDeploy string
	lockWait    time.Duration
	// retry starts the first setup again on the network that was kept.
	retry func(context.Context) error
	// poll is how often a running change's record is read.
	poll time.Duration
}

// boxConsoleChanges are the box's own (a variable for tests).
var boxConsoleChanges = func() consoleChanges {
	return consoleChanges{
		manager:     cliNetworkChangeManager(),
		firstDeploy: filepath.Dir(systemupdate.FirstDeployCompletePath),
		lockWait:    firstDeployLockWait,
		retry:       retryFirstDeploy,
		poll:        time.Second,
	}
}

func (c consoleChanges) deployed() bool {
	_, err := os.Stat(filepath.Join(c.firstDeploy, "complete"))
	return err == nil
}

// errBeingSetUp refuses a change while the first setup installs things.
var errBeingSetUp = errors.New("YouEye is being set up right now. Try again when it stops or waits.")

// hold keeps the first setup from starting while the network changes: never
// race a deployment. An installed box needs nothing. waiting is called once
// when the box is just checking its connection: while it waits for its network
// the lock is taken only for a look at a time.
func (c consoleChanges) hold(ctx context.Context, waiting func()) (release func(), err error) {
	if c.deployed() {
		return func() {}, nil
	}
	if err := os.MkdirAll(c.firstDeploy, 0700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(filepath.Join(c.firstDeploy, "lock"), os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	for deadline, told := time.Now().Add(c.lockWait), false; syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil; {
		if time.Now().After(deadline) || firstdeploy.Deploying(c.firstDeploy) {
			lock.Close()
			return nil, errBeingSetUp
		}
		if !told {
			waiting()
			told = true
		}
		select {
		case <-ctx.Done():
			lock.Close()
			return nil, ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
	return func() { lock.Close() }, nil
}

// follow calls show with each new phase of change id until show stops it, the
// change ends or limit is over.
func (c consoleChanges) follow(ctx context.Context, id string, limit time.Duration, show func(networkchange.Record) (stop bool, err error)) error {
	shown := ""
	for deadline := time.Now().Add(limit); time.Now().Before(deadline); {
		record, err := networkchange.ReadRecord(c.manager.Root)
		if err != nil {
			return err
		}
		if record.ID != id {
			return errors.New("another network change replaced this one")
		}
		if record.Phase != shown {
			shown = record.Phase
			if stop, err := show(record); stop || err != nil {
				return err
			}
			if networkchange.Final(record.Phase) {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(c.poll):
		}
	}
	return errors.New("the change is still running: see youeye network show")
}

// goOn starts the first setup again on the network that was just kept. An
// attempt that ran out starts only once the new network has been checked and
// kept. Release what hold holds first: the new attempt takes the same lock.
func (c consoleChanges) goOn(ctx context.Context) error {
	if c.deployed() {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return c.retry(ctx)
}

func startConsoleChange(cmd *cobra.Command, req networkchange.Request) error {
	changes := boxConsoleChanges()
	release, err := changes.hold(cmd.Context(), func() {
		fmt.Fprintln(cmd.OutOrStdout(), "One moment: the box is checking its connection…")
	})
	if err != nil {
		return err
	}
	defer release()
	record, err := changes.manager.Start(req, "console")
	if err != nil {
		return err
	}
	if err := followNetworkChange(cmd, record.ID); err != nil {
		return err
	}
	if changes.deployed() {
		return nil
	}
	latest, err := networkchange.ReadRecord(changes.manager.Root)
	if err != nil {
		return err
	}
	if latest.ID != record.ID || latest.Phase != networkchange.PhaseKept {
		return nil
	}
	release()
	return changes.goOn(cmd.Context())
}
