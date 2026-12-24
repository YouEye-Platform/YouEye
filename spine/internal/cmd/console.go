package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"

	"github.com/spf13/cobra"

	"github.com/youeye-platform/YouEye/spine/internal/consoleaccess"
)

// youeye console: admins' host accounts (console access).
var consoleCmd = &cobra.Command{
	Use:   "console",
	Short: "Console access: admins' host accounts, root password, password SSH and the box's screen",
}

func init() {
	consoleCmd.AddCommand(&cobra.Command{
		Use:   "apply",
		Short: "Build the host's account files from the image's and the console access record (boot and after changes)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if os.Geteuid() != 0 {
				return fmt.Errorf("console apply requires root")
			}
			return consoleaccess.Default().Apply()
		},
	})
	consoleCmd.AddCommand(&cobra.Command{
		Use:   "status",
		Short: "Show admins' console accounts and settings",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			status, err := consoleaccess.Default().Status()
			if err != nil {
				return err
			}
			encoder := json.NewEncoder(cmd.OutOrStdout())
			encoder.SetIndent("", "  ")
			return encoder.Encode(status)
		},
	})
	consoleCmd.AddCommand(&cobra.Command{
		Use:   "owner-reset",
		Short: "Issue a one-time owner password reset code (shown on the console; Recovery queues this)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if os.Geteuid() != 0 {
				return fmt.Errorf("owner-reset requires root")
			}
			if _, err := consoleaccess.Default().IssueResetCode(); err != nil {
				return err
			}
			// Never print the code: this runs at boot and stdout is the journal.
			fmt.Fprintln(cmd.OutOrStdout(), "Owner reset code issued; the console screen shows it (valid 24 hours, once).")
			return nil
		},
	})
	consoleCmd.AddCommand(consoleScreenCmd())
	rootCmd.AddCommand(consoleCmd)
}

// consoleScreenManager is consoleaccess.Default(); tests replace it.
var consoleScreenManager = func() consoleScreenService { return consoleaccess.Default() }

type consoleScreenService interface {
	Status() (consoleaccess.Status, error)
	Change(func(*consoleaccess.Record, map[string]bool) error) error
}

// consoleScreenSystemctl runs systemctl; tests replace it.
var consoleScreenSystemctl = func(args ...string) error {
	output, err := exec.Command("systemctl", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("systemctl %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(output)))
	}
	return nil
}

// showTextScreen puts the text console or the drawn screen on tty1 now. The
// units conflict, so starting one stops the other.
func showTextScreen(text bool) error {
	if text {
		return consoleScreenSystemctl("start", "youeye-console-status.service")
	}
	// Starts by hand count towards the unit's start limit too: without the
	// reset, a third switch within a minute is refused.
	if err := consoleScreenSystemctl("reset-failed", "youeye-screen.service"); err != nil {
		return err
	}
	return consoleScreenSystemctl("start", "youeye-screen.service")
}

// youeye console screen [--off-after never|1|5|10|30|60] [--text on|off]: when
// the box's own screen turns off, and whether it is drawn or plain text.
func consoleScreenCmd() *cobra.Command {
	var offAfter, text string
	command := &cobra.Command{
		Use:   "screen",
		Short: "Show or set when the box's own screen turns off (--off-after never|1|5|10|30|60 minutes) and whether it is plain text (--text on|off)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			manager := consoleScreenManager()
			setOffAfter, setText := cmd.Flags().Changed("off-after"), cmd.Flags().Changed("text")
			if setOffAfter || setText {
				minutes := 0
				if setOffAfter {
					var err error
					if minutes, err = parseScreenOffAfter(offAfter); err != nil {
						return err
					}
				}
				if setText && text != "on" && text != "off" {
					return fmt.Errorf("--text must be on or off")
				}
				if os.Geteuid() != 0 {
					return fmt.Errorf("changing the box's screen requires root")
				}
				if err := manager.Change(func(record *consoleaccess.Record, _ map[string]bool) error {
					if setText {
						record.TextScreen = text == "on"
					}
					if setOffAfter {
						return record.SetScreenOffAfter(minutes)
					}
					return nil
				}); err != nil {
					return err
				}
				if setText {
					if err := showTextScreen(text == "on"); err != nil {
						return fmt.Errorf("saved, but the screen did not change (it will at the next start): %w", err)
					}
				}
			}
			status, err := manager.Status()
			if err != nil {
				return err
			}
			fmt.Fprintln(cmd.OutOrStdout(), screenOffAfterText(status.ScreenOffAfterMinutes))
			if status.TextScreen {
				fmt.Fprintln(cmd.OutOrStdout(), "It shows plain text. Back to the logo: youeye console screen --text off")
			} else {
				fmt.Fprintln(cmd.OutOrStdout(), "It shows the logo and address. Plain text instead: youeye console screen --text on")
			}
			return nil
		},
	}
	command.Flags().StringVar(&offAfter, "off-after", "", "minutes without a key before the screen turns off: never, 1, 5, 10, 30 or 60")
	command.Flags().StringVar(&text, "text", "", "on: the screen shows plain text; off: the logo and address")
	return command
}

func parseScreenOffAfter(value string) (int, error) {
	if value == "never" {
		return 0, nil
	}
	minutes, err := strconv.Atoi(value)
	if err != nil || minutes == 0 || !consoleaccess.ValidScreenOffAfter(minutes) {
		return 0, fmt.Errorf("--off-after must be never, 1, 5, 10, 30 or 60")
	}
	return minutes, nil
}

func screenOffAfterText(minutes int) string {
	if minutes == 0 {
		return "The box's screen stays on. S at the box turns it off; any key turns it back on."
	}
	unit := "minutes"
	if minutes == 1 {
		unit = "minute"
	}
	return fmt.Sprintf("The box's screen turns off after %d %s without a key, once the box is set up. S at the box turns it off at once; any key turns it back on.", minutes, unit)
}
