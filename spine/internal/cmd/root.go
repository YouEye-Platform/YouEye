package cmd

import (
	"fmt"
	"os"
	"os/exec"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

// Version, BuildDate and SourceTree are set at build time via ldflags:
//
//	go build -ldflags "-X github.com/youeye-platform/YouEye/spine/internal/cmd.Version=0.6.13 -X github.com/youeye-platform/YouEye/spine/internal/cmd.BuildDate=2026-11-19 -X github.com/youeye-platform/YouEye/spine/internal/cmd.SourceTree=<40 hex>"
//
// Version is the line (X.Y.Z, YOUEYE_LINE) from 0.6.13 on, never a build name:
// the release document names the build, on each channel under its own name.
// Spines up to 0.6.12 carry their build name here. Defaults are used only for
// development builds.
var Version = "0.0.0"
var BuildDate = "dev"

// SourceTree is the git tree the binary was built from (set at build time
// from YOUEYE_SOURCE_TREE; empty in development builds).
var SourceTree = ""

// Global configuration
var cfg *config.Config

// CLI flags for config override
var cfgFile string

var rootCmd = &cobra.Command{
	Use:           "youeye",
	Short:         "YouEye - Platform management CLI",
	SilenceUsage:  true,
	SilenceErrors: true,
	Long: `YouEye is the unified management tool for the YouEye platform.

It bootstraps infrastructure (Incus, Control Panel), manages apps,
users, proxy routes, and provides an API for system integration.`,
	PersistentPreRunE: func(cmd *cobra.Command, args []string) error {
		// Load configuration
		var err error
		if cfgFile != "" {
			cfg, err = config.LoadFromFile(cfgFile)
		} else {
			cfg, err = config.Load()
		}
		if err != nil {
			return fmt.Errorf("failed to load configuration: %w", err)
		}

		// Initialize structured logging based on config
		logging.Init(cfg.Logging.Level, cfg.Logging.Format)
		// A command a unit runs (first deployment, a core update step, the API) is one operation: its lines and
		// its final error carry op=<command>-<id>.
		if logging.UnderJournal() && logging.ProcessOp() == "" {
			logging.SetProcessOp(logging.NewOpID(cmd.Name()))
		}

		// Initialize Control Panel client (lazy — commands that need it call requireCP())
		controlClient = controlapi.NewClient()

		return nil
	},
}

func Execute() error {
	return rootCmd.Execute()
}

// GetConfig returns the global configuration.
// Must be called after rootCmd.Execute() starts.
func GetConfig() *config.Config {
	if cfg == nil {
		return config.Default()
	}
	return cfg
}

func init() {
	// Persistent flags (available to all subcommands)
	rootCmd.PersistentFlags().StringVar(&cfgFile, "config", "", "config file (persistent appliance config or /etc/youeye/config.yaml)")

	// Version command flags
	versionCmd.Flags().BoolVar(&versionCheckFlag, "check", false, "Check for available updates")
	versionCmd.Flags().BoolVarP(&versionVerboseFlag, "verbose", "v", false, "full release names (0.7.0-dev.5), each part's git tree and sha256")
	statusCmd.Flags().BoolVar(&statusJSON, "json", false, "emit machine-readable runtime and component status")

	// Infrastructure commands (existing)
	rootCmd.AddCommand(installCmd)
	rootCmd.AddCommand(deployCmd)
	rootCmd.AddCommand(apiCmd)
	rootCmd.AddCommand(updateCmd)
	rootCmd.AddCommand(statusCmd)
	rootCmd.AddCommand(doctorCmd)
	rootCmd.AddCommand(versionCmd)
	rootCmd.AddCommand(logsCmd)
	rootCmd.AddCommand(cleanupCmd)
	rootCmd.AddCommand(uninstallCmd)
	rootCmd.AddCommand(configCmd)
	rootCmd.AddCommand(channelCmd)
	rootCmd.AddCommand(spineCmd)
	rootCmd.AddCommand(bootCmd)
	rootCmd.AddCommand(languageCmd)
	rootCmd.AddCommand(updatesCmd)
	rootCmd.AddCommand(networkCmd)
	rootCmd.AddCommand(gpuCmd)

	// Platform management commands (merged from CLI)
	rootCmd.AddCommand(appCmd)
	rootCmd.AddCommand(marketCmd)
	rootCmd.AddCommand(userCmd)
	rootCmd.AddCommand(proxyCmd)
	rootCmd.AddCommand(domainCmd)
	rootCmd.AddCommand(servicesCmd)
	rootCmd.AddCommand(containerMgmtCmd)
	rootCmd.AddCommand(setupCmd)
	rootCmd.AddCommand(orphansCmd)
	rootCmd.AddCommand(sharedFoldersCmd)
	rootCmd.AddCommand(tlsCmd)
	rootCmd.AddCommand(namesCmd)
	rootCmd.AddCommand(backupCmd)
	rootCmd.AddCommand(restoreCmd)
	rootCmd.AddCommand(settingsCmd)
	rootCmd.AddCommand(storageCmd)
}

// versionCmd shows version info
var versionCheckFlag, versionVerboseFlag bool

var versionCmd = &cobra.Command{
	Use:   "version",
	Short: "Show all component versions",
	RunE: func(cmd *cobra.Command, args []string) error {
		runtimeStatus, _, err := applianceRuntime()
		if err != nil {
			return err
		}
		output.Header("YouEye Versions")
		if runtimeStatus.Kind == "appliance-image" {
			// The installed release's version, per part (or the release it was
			// reused from); never a build name. The details add trees and digests.
			if r, installing, err := installedRelease(); err == nil {
				for _, line := range releaseVersionLines(r, installing, versionVerboseFlag) {
					value := line.Value
					switch line.Label {
					case "Spine":
						value = shownReleaseText(runningSpineVersion(&r), versionVerboseFlag)
					case "Control Panel":
						value = shownReleaseText(getControlPanelStatus(GetConfig()), versionVerboseFlag)
					}
					output.StatusLine(line.Label, value, "")
				}
			} else {
				output.StatusLine("YouEye", "no installed release recorded", output.Yellow)
				output.StatusLine("Spine", shownReleaseText(runningSpineVersion(nil), versionVerboseFlag), "")
				output.StatusLine("Control Panel", shownReleaseText(getControlPanelStatus(GetConfig()), versionVerboseFlag), "")
			}
		} else {
			output.StatusLine("Spine", Version+" (built "+BuildDate+")", output.Cyan)
			output.StatusLine("Control Panel", getControlPanelStatus(GetConfig()), "")
		}

		// Incus version
		incusVer := getIncusVersion()
		output.StatusLine("Incus", incusVer, "")

		// App versions from unified endpoint
		if controlClient != nil && controlClient.Available() && controlClient.HasToken() {
			if data, err := controlClient.Get("/api/apps/unified"); err == nil {
				if appsRaw, ok := data["apps"].([]interface{}); ok {
					for _, a := range appsRaw {
						if app, ok := a.(map[string]interface{}); ok {
							name := firstOf(app, "displayName", "id")
							ver := firstOf(app, "version")
							// Pointer and native apps are numbered like YouEye ("0.7"); --verbose keeps the full name.
							if appNumbered(app) && !versionVerboseFlag {
								ver = releasecache.DisplayVersion(ver)
							}
							if name != "" && ver != "" {
								output.StatusLine(name, ver, "")
							}
						}
					}
				}
			}
		}

		if versionCheckFlag {
			fmt.Println()
			fmt.Println("Checking for updates...")
			if !runtimeStatus.Capabilities.SpineUpdate {
				output.StatusLine("System image", "image-managed; in-place Spine updates unavailable", output.Green)
				return nil
			}
			output.StatusLine("Updates", "run 'youeye update core check'", output.Green)
		}
		return nil
	},
}

// statusCmd shows system status
var statusCmd = &cobra.Command{
	Use:   "status",
	Short: "Show system status and available updates",
	RunE: func(cmd *cobra.Command, args []string) error {
		return runStatus()
	},
}

// logsCmd shows service logs (logs_cmd.go)
var logsCmd = &cobra.Command{
	Use:   "logs [component]",
	Short: "View logs (spine, control, ui, or app name)",
	Long: `View logs for a component. Without arguments, shows Spine logs.
  youeye logs           Spine service logs
  youeye logs control   Control Panel logs
  youeye logs ui        UI logs
  youeye logs <app>     App container logs: the journal of a native app, the console output of an OCI app;
                        for an app with sidecars, its main container
  youeye logs <app> --sidecar <name>   one of the app's sidecars (an unknown name lists them)
  youeye logs <app> --all              every container of the app`,
	Args: cobra.MaximumNArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		component := "spine"
		if len(args) > 0 {
			component = args[0]
		}
		if (logsSidecar != "" || logsAll) && len(args) == 0 {
			return fmt.Errorf("--sidecar and --all need an app name")
		}
		return runLogsOf(os.Stdout, component, logsSidecar, logsAll, logsLines)
	},
}

func execCommand(name string, args ...string) {
	cmd := exec.Command(name, args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Run()
}
