package cmd

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/backup"
	"github.com/youeye-platform/YouEye/spine/internal/incus"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

var apiCmd = &cobra.Command{
	Use:   "api",
	Short: "Manage API server",
}

var apiServeCmd = &cobra.Command{
	Use:   "serve",
	Short: "Start the API server",
	RunE: func(cmd *cobra.Command, args []string) error {
		return startAPIServer()
	},
}

var apiStopCmd = &cobra.Command{
	Use:   "stop",
	Short: "Stop the API server",
	RunE: func(cmd *cobra.Command, args []string) error {
		return stopAPIServer()
	},
}

func init() {
	apiCmd.AddCommand(apiServeCmd)
	apiCmd.AddCommand(apiStopCmd)
}

func startAPIServer() error {
	fmt.Printf("Starting Spine API server %s...\n", Version)
	startHostMaintenance()
	startCoreContinuationWatchdog()
	startSystemAutoUpdates()

	// Get config
	cfg := GetConfig()

	// Create socket directory from config path
	socketDir := cfg.Paths.ConfigDir
	// Actually, socket dir should be derived from socket path
	socketPath := cfg.API.SocketPath
	// Extract directory from socket path
	lastSlash := len(socketPath) - 1
	for lastSlash >= 0 && socketPath[lastSlash] != '/' {
		lastSlash--
	}
	if lastSlash > 0 {
		socketDir = socketPath[:lastSlash]
	} else {
		socketDir = "/var/run/youeye"
	}

	if err := os.MkdirAll(socketDir, 0755); err != nil {
		return fmt.Errorf("failed to create socket directory: %w", err)
	}

	// Write PID file
	pidFile := socketDir + "/youeye.pid"
	if err := os.WriteFile(pidFile, []byte(fmt.Sprintf("%d", os.Getpid())), 0644); err != nil {
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Warning: could not write PID file: %v\n", err)
	}

	// Handle shutdown
	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM)

	collector := newUsageCollector()
	go collector.Run(context.Background())

	go func() {
		<-sigChan
		fmt.Println("\nShutting down...")
		collector.Close()
		os.Remove(socketPath)
		os.Remove(pidFile)
		os.Exit(0)
	}()

	// Launch the host-IP-change check in a goroutine. It runs after a small
	// delay so its log lines don't interleave with the API server banner,
	// and it must NOT block ListenAndServe — incus-startup is waiting for
	// our socket to exist before bringing up containers, and the host-IP
	// migration depends on those containers being up.
	go runHostIPCheck(cfg)
	go recoverSharedFolderRestores()
	go convergeSystemBaseImage()
	go keepAgentServer()

	// Start server with config
	server := api.NewServer(Version, cfg)
	server.SetSourceTree(SourceTree)
	server.SetCoreUpdateOperations(coreAPIOperations{})
	server.SetNetworkChange(newNetworkChangeManager())
	server.SetSupportReport(func(ctx context.Context) (*supportreport.Report, error) { return buildSupportReport(ctx, "api") })
	server.SetAppLogs(readAppLogsRedacted)
	server.SetContainerLogs(readContainerLogRedacted)
	server.SetUsage(collector)
	return server.ListenAndServe()
}

func stopAPIServer() error {
	pidFile := "/var/run/youeye/youeye.pid"
	data, err := os.ReadFile(pidFile)
	if err != nil {
		return fmt.Errorf("API server not running (no PID file)")
	}

	// Send SIGTERM
	cmd := exec.Command("kill", string(data))
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("failed to stop API server: %w", err)
	}

	fmt.Println("API server stopped")
	return nil
}

// convergeSystemBaseImage points the youeye-debian alias at the base image this System image pins, once a
// set-up box's Spine starts: that is how a box updated from an older release gets it (first setup imports it
// itself). It never blocks the API; Incus may still be starting, so it tries a few times, and again at the next
// start.
func convergeSystemBaseImage() {
	if _, err := os.Stat(systemupdate.FirstDeployCompletePath); err != nil {
		return
	}
	const attempts = 5
	for attempt := 1; attempt <= attempts; attempt++ {
		err := incus.EnsureSystemBaseImage()
		if err == nil {
			return
		}
		if attempt == attempts {
			fmt.Printf(logging.Prefix(slog.LevelWarn)+"Base image: %v; trying again at the next start\n", err)
			return
		}
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"Base image: %v; trying again in 30 s\n", err)
		time.Sleep(30 * time.Second)
	}
}

// recoverSharedFolderRestores puts right a shared folder or Home restore that a stopped Spine left halfway (its files
// moved aside, the apps or Drive without their device on it). Incus may still be starting: it tries again for a while.
func recoverSharedFolderRestores() {
	for attempt := 0; attempt < 20; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		err := errors.Join(backup.RecoverSharedFolderRestores(ctx), backup.RecoverHomeFolderRestores(ctx))
		cancel()
		if err == nil {
			return
		}
		fmt.Printf(logging.Prefix(slog.LevelWarn)+"%v; trying again in 30 s\n", err)
		time.Sleep(30 * time.Second)
	}
}
