package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"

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

// youeye console screen [--off-after never|1|5|10|30|60]: the box's own screen
// turns off after that many minutes without a key, once set up.
func consoleScreenCmd() *cobra.Command {
	var offAfter string
	command := &cobra.Command{
		Use:   "screen",
		Short: "Show or set when the box's own screen turns off (--off-after never|1|5|10|30|60 minutes)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			manager := consoleScreenManager()
			if cmd.Flags().Changed("off-after") {
				minutes, err := parseScreenOffAfter(offAfter)
				if err != nil {
					return err
				}
				if os.Geteuid() != 0 {
					return fmt.Errorf("console screen --off-after requires root")
				}
				if err := manager.Change(func(record *consoleaccess.Record, _ map[string]bool) error {
					return record.SetScreenOffAfter(minutes)
				}); err != nil {
					return err
				}
			}
			status, err := manager.Status()
			if err != nil {
				return err
			}
			fmt.Fprintln(cmd.OutOrStdout(), screenOffAfterText(status.ScreenOffAfterMinutes))
			return nil
		},
	}
	command.Flags().StringVar(&offAfter, "off-after", "", "minutes without a key before the screen turns off: never, 1, 5, 10, 30 or 60")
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
