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

func startConsoleChange(cmd *cobra.Command, req networkchange.Request) error {
	m := cliNetworkChangeManager()
	var lock *os.File
	if !deployed() {
		// Never race a deployment. A retry after an exhausted attempt starts
		// only once the replacement network has been checked and kept.
		dir := filepath.Dir(systemupdate.FirstDeployCompletePath)
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
		var err error
		lock, err = os.OpenFile(filepath.Join(dir, "lock"), os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW, 0600)
		if err != nil {
			return err
		}
		defer lock.Close()
		// While the box waits for its network the lock is taken only for a
		// look at a time.
		for deadline, told := time.Now().Add(firstDeployLockWait), false; syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil; time.Sleep(200 * time.Millisecond) {
			if time.Now().After(deadline) || firstdeploy.Deploying(dir) {
				return errors.New("YouEye is being set up right now. Try again when it stops or waits.")
			}
			if !told {
				fmt.Fprintln(cmd.OutOrStdout(), "One moment: the box is checking its connection…")
				told = true
			}
		}
	}
	record, err := m.Start(req, "console")
	if err != nil {
		return err
	}
	if err := followNetworkChange(cmd, record.ID); err != nil {
		return err
	}
	if !deployed() {
		latest, err := networkchange.ReadRecord(networkchange.DefaultRoot)
		if err != nil {
			return err
		}
		if latest.ID == record.ID && latest.Phase == networkchange.PhaseKept {
			// The new attempt takes the same lock. Drop ours before starting it.
			if lock != nil {
				if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_UN); err != nil {
					return err
				}
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 15*time.Second)
			defer cancel()
			return retryFirstDeploy(ctx)
		}
	}
	return nil
}
