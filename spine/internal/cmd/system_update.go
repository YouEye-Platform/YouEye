package cmd

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/autoupdate"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

var (
	systemUpdateJSON         bool
	systemUpdateReboot       bool
	systemUpdateHealthFailed bool
	systemUpdatePolicyPath   string
	systemUpdateBundlePath   string
)

var systemUpdateStatusCmd = &cobra.Command{
	Use: "status", Short: "Show the durable appliance system update state",
	RunE: func(cmd *cobra.Command, args []string) error { return runSystemUpdateStatus(systemUpdateJSON) },
}

var systemUpdateActivateCmd = &cobra.Command{
	Use: "activate", Short: "Arm the staged slot for a counted trial boot",
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireImageUpdate(); err != nil {
			return err
		}
		manager := systemupdate.NewDefault()
		var status systemupdate.Status
		var err error
		status, err = manager.Activate(cmd.Context(), systemUpdateReboot)
		if err != nil {
			return err
		}
		return printSystemUpdateStatus(status, systemUpdateJSON)
	},
}

var systemUpdateReconcileCmd = &cobra.Command{
	Use: "reconcile", Short: "Reconcile a counted appliance trial boot", Hidden: true,
	RunE: func(cmd *cobra.Command, args []string) error {
		result, err := systemupdate.NewDefault().Reconcile(cmd.Context(), systemupdate.ReconcileOptions{HealthFailed: systemUpdateHealthFailed})
		if err != nil {
			return err
		}
		return printJSONOrSummary(result, systemUpdateJSON)
	},
}

var systemUpdateCommitGateCmd = &cobra.Command{
	Use: "check-commit", Short: "Check whether the complete release permits host commitment", Hidden: true,
	RunE: func(cmd *cobra.Command, args []string) error { return systemupdate.NewDefault().CheckCoreHostCommit() },
}

var systemUpdateMarkHealthyCmd = &cobra.Command{
	Use: "mark-healthy", Short: "Record a blessed appliance trial as healthy", Hidden: true,
	RunE: func(cmd *cobra.Command, args []string) error {
		status, err := systemupdate.NewDefault().MarkHealthy(cmd.Context())
		if err != nil {
			return err
		}
		return printSystemUpdateStatus(status, systemUpdateJSON)
	},
}

var systemUpdateConvergeCmd = &cobra.Command{
	Use: "converge", Short: "Verify the installed media against the accepted System release", Hidden: true,
	RunE: func(cmd *cobra.Command, args []string) error {
		if err := requireImageUpdate(); err != nil {
			return err
		}
		policy, err := systemupdate.LoadReleasePolicy(systemUpdatePolicyPath)
		if err != nil {
			return err
		}
		// Install the verified media baseline behind the setup gate. Core
		// first boot then freezes current discovery and uses paired updates.
		result, err := systemupdate.VerifyCoreInstalledMedia(policy, filepath.Dir(systemUpdatePolicyPath), appliance.ManifestPath, systemUpdateBundlePath)
		if err != nil {
			return err
		}
		return printJSONOrSummary(result, systemUpdateJSON)
	},
}

func init() {
	for _, command := range []*cobra.Command{systemUpdateCommitGateCmd, systemUpdateStatusCmd, systemUpdateActivateCmd, systemUpdateReconcileCmd, systemUpdateMarkHealthyCmd, systemUpdateConvergeCmd} {
		command.Flags().BoolVar(&systemUpdateJSON, "json", false, "emit machine-readable JSON")
		updateSystemCmd.AddCommand(command)
	}
	systemUpdateConvergeCmd.Flags().StringVar(&systemUpdatePolicyPath, "policy", "/var/lib/youeye-state/bootstrap/release-policy.json", "protected first-boot release policy")
	systemUpdateConvergeCmd.Flags().StringVar(&systemUpdateBundlePath, "installed-manifest", "/var/lib/youeye-state/installer/appliance-manifest.json", "installed appliance manifest")
	systemUpdateConvergeCmd.Flags().BoolVar(&systemUpdateReboot, "reboot", false, "accepted for compatibility; the media baseline never restarts")
	systemUpdateActivateCmd.Flags().BoolVar(&systemUpdateReboot, "reboot", false, "reboot immediately after activation")
	systemUpdateReconcileCmd.Flags().BoolVar(&systemUpdateHealthFailed, "health-failed", false, "record an operational health failure")
}

func requireImageUpdate() error {
	status, _, err := applianceRuntime()
	if err != nil {
		return err
	}
	if status.Kind != appliance.RuntimeApplianceImage {
		return errors.New("transactional system images are available only on a sealed appliance")
	}
	if !status.Capabilities.ImageUpdate {
		return fmt.Errorf("this appliance predates native system updates; reinstall it")
	}
	return nil
}

func runSystemUpdateStatus(asJSON bool) error {
	status, _, err := applianceRuntime()
	if err != nil {
		return err
	}
	if status.Kind != appliance.RuntimeApplianceImage {
		return errors.New("transactional system update status is available only on a sealed appliance")
	}
	result, err := systemupdate.NewDefault().Status()
	if err != nil {
		return err
	}
	if err := printSystemUpdateStatus(result, asJSON); err != nil || asJSON {
		return err
	}
	if reason := coreUndoneReason(systemupdate.CoreStatePath); reason != "" {
		fmt.Printf("  Last update: %s\n", reason)
	}
	return nil
}

// coreUndoneReason is the plain reason the last System update was undone, when Spine knows one in words.
func coreUndoneReason(root string) string {
	m := systemupdate.CoreManager{Root: root}
	j, err := m.Read()
	if err != nil || j.Phase != "rolled-back" {
		return ""
	}
	_, evidence := api.CoreStoppedStep(root, j)
	minutes, ok := systemupdate.NoHostAddressMinutes(evidence)
	if !ok {
		return ""
	}
	if settings, _, err := autoupdate.Read(autoupdate.ConfigPath); err == nil && !settings.System {
		// Nothing tries it again by itself: automatic System updates are off.
		return fmt.Sprintf("The update was undone because the box had no network address for %d minutes after its restart; install it again once the box has its address", minutes)
	}
	return fmt.Sprintf("The update was undone because the box had no network address for %d minutes after its restart; it will try again", minutes)
}

func printSystemUpdateStatus(status systemupdate.Status, asJSON bool) error {
	if asJSON {
		encoder := json.NewEncoder(os.Stdout)
		encoder.SetIndent("", "  ")
		return encoder.Encode(status)
	}
	fmt.Printf("System update: %s\n", status.State)
	// Slots only: an image's own version is internal and never printed (--json
	// keeps the record). `youeye version` names the installed release.
	fmt.Printf("  Running: System %s\n", status.ActiveSlot)
	if status.TargetImage != "" && status.CandidateSlot != "" {
		fmt.Printf("  Target:  System %s\n", status.CandidateSlot)
	}
	if status.RebootRequired {
		fmt.Println("  Reboot required: yes")
	}
	if status.Error != "" {
		fmt.Printf("  Last error: %s\n", status.Error)
	}
	return nil
}

func printJSONOrSummary(value any, asJSON bool) error {
	if asJSON {
		encoder := json.NewEncoder(os.Stdout)
		encoder.SetIndent("", "  ")
		return encoder.Encode(value)
	}
	if result, ok := value.(systemupdate.ReconcileResult); ok {
		return printSystemUpdateStatus(result.Status, false)
	}
	return json.NewEncoder(os.Stdout).Encode(value)
}
