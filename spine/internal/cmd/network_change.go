package cmd

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"golang.org/x/term"

	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/boot"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
	"github.com/youeye-platform/YouEye/spine/internal/networkstatus"
	"github.com/youeye-platform/YouEye/spine/internal/output"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// networkStepTimeout bounds one run of the boot network step (its own retries
// take about two minutes at most).
const networkStepTimeout = 10 * time.Minute

// networkChangeMoveWait bounds how long a change's move waits for a host-IP move that was already running (a
// steady-state repair or the boot pass waits up to 10 minutes for Incus, then for the Control Panel).
var networkChangeMoveWait = 20 * time.Minute

// migrateForNetworkChange runs the change's move, waiting (up to wait, polling every poll) while another host-IP move
// holds the lock, so a move that started before the change does not make the change fail and undo a setting that
// works. Any other error, or the context's end, ends it.
func migrateForNetworkChange(ctx context.Context, move func() error, wait, poll time.Duration) error {
	deadline := time.Now().Add(wait)
	logged := false
	for {
		err := move()
		if !errors.Is(err, errHostIPMigrationRunning) || !time.Now().Add(poll).Before(deadline) {
			return err
		}
		if !logged {
			hostIPLog("network change: another host-IP move is running; the change's move waits for it")
			logged = true
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(poll):
		}
	}
}

// newNetworkChangeManager is the box's network change manager: the boot
// network step, the host-IP migration, a transient unit per change.
func newNetworkChangeManager() *networkchange.Manager {
	m := &networkchange.Manager{
		Root:        networkchange.DefaultRoot,
		NetworkFile: networkchange.DefaultNetworkFile,
		NetworkStep: runBootNetworkStep,
		Migrate: func(ctx context.Context) error {
			if !deployed() {
				return nil
			}
			return migrateForNetworkChange(ctx, func() error {
				_, err := runHostIPMigration(hostIPMigrationOptions{Force: true, Reason: "network change"})
				return err
			}, networkChangeMoveWait, 10*time.Second)
		},
		Address:     primaryAddress,
		Launch:      launchNetworkChange,
		UnitRunning: networkChangeUnitRunning,
		Busy:        networkChangeBusy,
		SetUp: func() bool {
			_, err := os.Stat(systemupdate.FirstDeployCompletePath)
			return err == nil
		},
		Log: func(format string, args ...any) { hostIPLog(format, args...) },
	}
	if wifi.Supported() {
		m.NewWiFi = wifi.New
	}
	return m
}

// cliNetworkChangeManager is the manager for a command a person runs: its own
// words say what happened, so the service's log lines stay off the terminal
// (the change's unit logs each step to the journal).
func cliNetworkChangeManager() *networkchange.Manager {
	m := newNetworkChangeManager()
	m.Log = nil
	return m
}

func primaryAddress() string {
	ip := util.GetPrimaryIP()
	if ip == "<your-ip>" {
		return ""
	}
	return ip
}

func runBootNetworkStep(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, networkStepTimeout)
	defer cancel()
	run, err := networkChangeStepCommand(ctx)
	if err != nil {
		return err
	}
	return run.Run()
}

// networkChangeStepCommand is the boot network step as a network change runs it
// (to check the new setting, or the previous one it puts back):
// YOUEYE_NETWORK_RUN=change tells the step, so the offline installer's files
// excuse no internet only when the box does not reach the release source on
// the setting in use just before it applies the change.
func networkChangeStepCommand(ctx context.Context) (*exec.Cmd, error) {
	step, err := boot.Command("network", nil)
	if err != nil {
		return nil, err
	}
	run := exec.CommandContext(ctx, step.Path, step.Args[1:]...)
	run.Env = append(os.Environ(), "YOUEYE_NETWORK_RUN=change")
	run.Stdout, run.Stderr = os.Stdout, os.Stderr
	return run, nil
}

func launchNetworkChange(id string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	out, err := exec.Command("systemd-run", "--quiet", "--no-ask-password", "--collect", "--unit="+networkchange.Unit,
		"--description=YouEye network change", "--service-type=exec", "--uid=root", "--working-directory=/",
		"--property=KillMode=control-group", "--property=Restart=no", "--property=TimeoutStopSec=90s",
		"--property=RuntimeMaxSec="+networkChangeUnitLimit().String(), "--property=UMask=0077",
		"--", self, "network", "change-run", id).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// networkChangeUnitLimit is the change unit's RuntimeMaxSec: above the host check's wait for a Control Panel restart
// (controlRestartWait, app work that started after Busy's look), so a wait that runs out ends the move with its
// reason and an orderly undo, and systemd never kills the unit under it (that read as "interrupted").
func networkChangeUnitLimit() time.Duration {
	return networkChangeMoveWait + controlRestartWait + time.Hour
}

func networkChangeUnitRunning() bool {
	out, err := exec.Command("systemctl", "show", "--property=ActiveState", "--value", networkchange.Unit+".service").Output()
	if err != nil {
		// Unknown is taken as running: the guard never undoes a change under a
		// live unit; it looks again on its next pass.
		return true
	}
	switch strings.TrimSpace(string(out)) {
	case "active", "activating", "deactivating", "reloading":
		return true
	}
	return false
}

// networkChangePlatformIdle says whether no app install, update or other platform work and no backup runs now (the
// restarter's own look; a variable so tests can stand in for it).
var networkChangePlatformIdle = func() (bool, error) {
	return api.PlatformIdle(systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}, systemAutoBackupLock)
}

// networkChangeBusy refuses a change while a System update (staged or
// running), a recovery or a copy of the box owns the platform: the update
// binds to the box's address. It also refuses while apps are installed or
// updated or a backup runs: moving the box's services restarts the Control
// Panel, which waits for that work, and the change would sit in "moving"
// with the box's names still on the old address.
func networkChangeBusy() error {
	lifecycle := systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}
	release, err := lifecycle.AdmitOrdinary()
	if err != nil {
		return &networkchange.ConflictError{Code: "busy", Message: "A System update, a recovery or a copy of this box is running: change the network once it is finished."}
	}
	release()
	journal, err := (systemupdate.CoreManager{Root: systemupdate.CoreStatePath}).Read()
	if err == nil {
		if refusal := networkChangeUpdateRefusal(journal.Phase); refusal != nil {
			return refusal
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return &networkchange.ConflictError{Code: "busy", Message: "The System update record is unreadable: " + err.Error()}
	}
	if !deployed() {
		return nil
	}
	return networkChangeAppWorkRefusal(networkChangePlatformIdle())
}

// networkChangeAppWorkRefusal is the refusal while app work or a backup runs (idle false), or when that cannot be
// told (err): change the network once it is finished.
func networkChangeAppWorkRefusal(idle bool, err error) error {
	if err != nil {
		return &networkchange.ConflictError{Code: "app_work", Message: "Spine could not tell whether apps are being installed or a backup runs (" + err.Error() + "): try again in a minute."}
	}
	if !idle {
		return &networkchange.ConflictError{Code: "app_work", Message: "Apps are being installed or updated, or a backup is running: change the network once it is finished."}
	}
	return nil
}

// networkChangeOpen says whether a network change is unfinished (its record readable and not final): the
// steady-state guard leaves the box's address alone meanwhile, the change moves it (a variable for tests).
var networkChangeOpen = func() bool {
	record, err := networkchange.ReadRecord(networkchange.DefaultRoot)
	return err == nil && !networkchange.Final(record.Phase)
}

// networkChangeUpdateRefusal is the refusal for a System update whose journal
// is in phase: none once it is finished. A staged update (prepared) waits for
// the person and never clears by itself, so it has its own code and says what
// to do; one that is applying, restarting or being recovered is busy and
// clears once it is finished.
func networkChangeUpdateRefusal(phase string) error {
	switch phase {
	case "committed", "cancelled", "rolled-back":
		return nil
	case "prepared":
		return &networkchange.ConflictError{Code: "update_pending", Message: "A System update is waiting to be installed: install or cancel it first, then change the network."}
	}
	return &networkchange.ConflictError{Code: "busy", Message: "A System update is running or being recovered: change the network once it is finished."}
}

// recoverNetworkChange puts the previous setting back when the box or Spine
// restarted while a change was unfinished.
func recoverNetworkChange() {
	if err := newNetworkChangeManager().RecoverAtStart(context.Background()); err != nil {
		hostIPLog("network change recovery: %v", err)
	}
}

var networkShowJSON bool

var networkShowCmd = &cobra.Command{
	Use:   "show",
	Short: "Show the box's network setting and the last change",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		status, err := networkstatus.NewDefault().Status()
		if err != nil {
			return err
		}
		if networkShowJSON {
			encoder := json.NewEncoder(cmd.OutOrStdout())
			encoder.SetIndent("", "  ")
			return encoder.Encode(status)
		}
		out := cmd.OutOrStdout()
		address := status.IPv4Address
		if address == "" {
			address = "none"
		} else if status.IPv4Prefix > 0 {
			address = fmt.Sprintf("%s/%d", address, status.IPv4Prefix)
		}
		if status.Kind == "wifi" {
			fmt.Fprintf(out, "Wi-Fi:    %s\n", status.SSID)
		}
		fmt.Fprintf(out, "Adapter:  %s (%s)\n", orNone(status.Adapter), status.Phase)
		fmt.Fprintf(out, "Address:  %s\n", address)
		fmt.Fprintf(out, "Gateway:  %s\n", orNone(status.IPv4Gateway))
		fmt.Fprintf(out, "DNS:      %s\n", orNone(status.IPv4DNS))
		if status.SavedIPv4 != nil {
			label := "Setting"
			if status.Kind == "wifi" {
				label = "Saved Ethernet"
			}
			fmt.Fprintf(out, "%s:  %s\n", label, settingText(*status.SavedIPv4))
		}
		if change := status.Change; change != nil {
			fmt.Fprintf(out, "Last change: %s, %s\n", settingText(change.Requested), changeText(*change))
		}
		return nil
	},
}

func orNone(value string) string {
	if value == "" {
		return "none"
	}
	return value
}

func settingText(setting networkchange.IPv4) string {
	if setting.Mode == "dhcp" {
		return "automatic (DHCP)"
	}
	return fmt.Sprintf("fixed %s, gateway %s, DNS %s", setting.Address, setting.Gateway, setting.DNS)
}

func changeText(change networkchange.Record) string {
	switch change.Phase {
	case networkchange.PhaseWaitingKeep:
		return "waiting for Keep until " + localTime(change.KeepBy)
	case networkchange.PhaseKept:
		return "kept"
	case networkchange.PhaseUndone:
		return "undone: " + networkchange.Reason(change.ErrorCode)
	case networkchange.PhaseFailed:
		detail := change.Detail
		if detail == "" {
			detail = networkchange.Reason(change.ErrorCode)
		}
		return "failed, the previous setting is back: " + detail
	}
	return change.Phase
}

func localTime(value string) string {
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return value
	}
	return parsed.Local().Format("15:04:05")
}

var (
	networkSetAddress string
	networkSetGateway string
	networkSetDNS     string
	networkSetKeep    bool
)

var networkSetCmd = &cobra.Command{
	Use:   "set dhcp|static",
	Short: "Change the box's network setting: an automatic (DHCP) or a fixed address",
	Long: `Change the box's IPv4 setting. The box checks the new setting (its gateway,
DNS and the internet), moves its services to the new address, and waits 5
minutes for "youeye network keep" (or Keep in Settings); without it, the
previous setting comes back. A setting that fails its checks never stays.

  youeye network set dhcp
  youeye network set static --address 192.168.1.50/24 --gateway 192.168.1.1 --dns 192.168.1.1

When you are connected over SSH to the box's old address, the connection
drops when the address changes: connect to the new one and run
"youeye network keep" within 5 minutes.`,
	Args:      cobra.ExactArgs(1),
	ValidArgs: []string{"dhcp", "static"},
	RunE: func(cmd *cobra.Command, args []string) error {
		request := networkchange.Request{IPv4: networkchange.IPv4{Mode: args[0]}, Keep: networkSetKeep}
		switch args[0] {
		case "dhcp":
			if networkSetAddress != "" || networkSetGateway != "" || networkSetDNS != "" {
				return fmt.Errorf("--address, --gateway and --dns are for a fixed address (set static)")
			}
		case "static":
			for flag, value := range map[string]string{"--address": networkSetAddress, "--gateway": networkSetGateway, "--dns": networkSetDNS} {
				if value == "" {
					return fmt.Errorf("a fixed address needs --address, --gateway and --dns (%s is missing)", flag)
				}
			}
			request.IPv4.Address, request.IPv4.Gateway, request.IPv4.DNS = networkSetAddress, networkSetGateway, networkSetDNS
		default:
			return fmt.Errorf("choose dhcp or static")
		}
		manager := cliNetworkChangeManager()
		record, err := manager.Start(request, "cli")
		if err != nil {
			var field *networkchange.FieldError
			if errors.As(err, &field) {
				return fmt.Errorf("--%s: %s", field.Field, field.Message)
			}
			return err
		}
		out := cmd.OutOrStdout()
		fmt.Fprintf(out, "Changing to %s (was %s).\n", settingText(record.Requested), settingText(record.Previous))
		if record.Requested.Mode == "static" && record.PreviousAddress != "" && !strings.HasPrefix(record.Requested.Address, record.PreviousAddress+"/") {
			fmt.Fprintf(out, "Connected over SSH to %s? The connection drops: connect to %s and run youeye network keep within 5 minutes.\n",
				record.PreviousAddress, strings.SplitN(record.Requested.Address, "/", 2)[0])
		}
		return followNetworkChange(cmd, record.ID)
	},
}

// followNetworkChange prints the change's phases until it waits for Keep or
// ends, then asks to keep it on a terminal.
func followNetworkChange(cmd *cobra.Command, id string) error {
	out := cmd.OutOrStdout()
	shown := ""
	deadline := time.Now().Add(networkStepTimeout*2 + 5*time.Minute)
	for time.Now().Before(deadline) {
		record, err := networkchange.ReadRecord(networkchange.DefaultRoot)
		if err != nil {
			return err
		}
		if record.ID != id {
			return fmt.Errorf("another network change replaced this one")
		}
		if record.Phase != shown {
			shown = record.Phase
			switch record.Phase {
			case networkchange.PhaseChecking:
				fmt.Fprintln(out, "Checking the new setting…")
			case networkchange.PhaseMoving:
				fmt.Fprintf(out, "The new setting works (address %s); moving the box's services…\n", orNone(record.NewAddress))
			case networkchange.PhaseUndoing:
				fmt.Fprintf(out, "Putting the previous setting back: %s\n", networkchange.Reason(record.ErrorCode))
			case networkchange.PhaseKept:
				output.Success(fmt.Sprintf("Kept: the box now uses %s (address %s).", settingText(record.Requested), orNone(record.NewAddress)))
				return nil
			case networkchange.PhaseUndone, networkchange.PhaseFailed:
				return fmt.Errorf("%s", strings.TrimSuffix(changeText(record), "."))
			case networkchange.PhaseWaitingKeep:
				return askKeep(cmd, record)
			}
		}
		time.Sleep(time.Second)
	}
	return fmt.Errorf("the change is still running: see youeye network show")
}

func askKeep(cmd *cobra.Command, record networkchange.Record) error {
	out := cmd.OutOrStdout()
	fmt.Fprintf(out, "The box now uses address %s.\n", orNone(record.NewAddress))
	if !term.IsTerminal(int(os.Stdin.Fd())) {
		fmt.Fprintf(out, "It goes back to the previous setting at %s unless you run youeye network keep (or press Keep in Settings).\n", localTime(record.KeepBy))
		return nil
	}
	if record.WiFi && !record.BothSlots {
		fmt.Fprintln(out, "An older System slot may need Ethernet. Keep the cable connected until both slots support Wi-Fi.")
	}
	deadline, err := time.Parse(time.RFC3339, record.KeepBy)
	if err != nil {
		return err
	}
	type response struct {
		answer string
		err    error
	}
	input := make(chan response, 1)
	go func() { s, err := bufio.NewReader(os.Stdin).ReadString('\n'); input <- response{s, err} }()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var reply response
wait:
	for {
		left := time.Until(deadline).Round(time.Second)
		if left <= 0 {
			return errors.New("Time expired. The previous connection will be restored.")
		}
		fmt.Fprintf(out, "\rKeep this setting? [y/N]  %d:%02d left ", int(left.Minutes()), int(left.Seconds())%60)
		select {
		case reply = <-input:
			break wait
		case <-cmd.Context().Done():
			return cmd.Context().Err()
		case <-ticker.C:
		}
	}
	answer, readErr := reply.answer, reply.err
	if readErr != nil {
		// No answer (the SSH session closed as the address moved, or Ctrl-D):
		// nothing is decided here; Keep from the new address, or it goes back.
		fmt.Fprintf(out, "\nNo answer: it goes back at %s unless youeye network keep runs from the new address.\n", localTime(record.KeepBy))
		return nil
	}
	manager := cliNetworkChangeManager()
	if strings.EqualFold(strings.TrimSpace(answer), "y") || strings.EqualFold(strings.TrimSpace(answer), "yes") {
		if _, err := manager.Keep(); err != nil {
			return err
		}
		output.Success("Kept.")
		return nil
	}
	if _, err := manager.Undo(); err != nil {
		return err
	}
	fmt.Fprintln(out, "Putting the previous setting back.")
	return nil
}

var networkKeepCmd = &cobra.Command{
	Use:   "keep",
	Short: "Keep the network change that waits for it",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		record, err := cliNetworkChangeManager().Keep()
		if err != nil {
			return err
		}
		output.Success(fmt.Sprintf("Kept: the box uses %s.", settingText(record.Requested)))
		return nil
	},
}

var networkUndoCmd = &cobra.Command{
	Use:   "undo",
	Short: "Go back to the previous network setting now",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, args []string) error {
		record, err := cliNetworkChangeManager().Undo()
		if err != nil {
			return err
		}
		fmt.Fprintf(cmd.OutOrStdout(), "Going back to %s.\n", settingText(record.Previous))
		return nil
	},
}

// change-run is what the transient unit runs.
var networkChangeRunCmd = &cobra.Command{
	Use:    "change-run <id>",
	Hidden: true,
	Args:   cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		return newNetworkChangeManager().Run(cmd.Context(), args[0])
	},
}

func init() {
	networkShowCmd.Flags().BoolVar(&networkShowJSON, "json", false, "print the status as JSON")
	networkSetCmd.Flags().StringVar(&networkSetAddress, "address", "", "the fixed address with its prefix, such as 192.168.1.50/24")
	networkSetCmd.Flags().StringVar(&networkSetGateway, "gateway", "", "the gateway (usually your router), such as 192.168.1.1")
	networkSetCmd.Flags().StringVar(&networkSetDNS, "dns", "", "one DNS server, such as your router")
	networkSetCmd.Flags().BoolVar(&networkSetKeep, "keep", false, "keep the setting as soon as its checks pass, without waiting")
	networkCmd.AddCommand(networkShowCmd, networkSetCmd, networkKeepCmd, networkUndoCmd, networkChangeRunCmd)
}
