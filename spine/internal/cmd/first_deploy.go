package cmd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/spine/internal/boot"
	"github.com/youeye-platform/YouEye/spine/internal/firstdeploy"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// networkNotYet is network.sh's exit code for a network that is not there yet.
const networkNotYet = 3

// runFirstDeploy is `youeye boot first-deploy` (youeye-first-deploy.service):
// it waits for what a first start needs, then runs first-deploy.sh. That
// script starts the release's own Spine and hands over to it; the hand-over
// comes back here with YOUEYE_FIRST_DEPLOY_ADOPTED and only goes on.
func runFirstDeploy(args []string) error {
	if len(args) != 0 {
		return errors.New("usage: youeye boot first-deploy")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if os.Getenv("YOUEYE_FIRST_DEPLOY_ADOPTED") != "" {
		return deployFirst(ctx)
	}
	return firstdeploy.Runner{
		Dir:        filepath.Join(applianceStateRoot, "first-deploy"),
		Confirm:    func(ctx context.Context) error { return systemupdate.InstalledFirstImage().Confirm(ctx) },
		ChangeOpen: func() bool { return firstNetworkChangeOpen(ctx) },
		Network:    lookAtNetwork,
		Choose: func(ctx context.Context) error {
			chosen, err := systemupdate.InstalledFirstChoice().Select(ctx)
			if err == nil && chosen.Changed {
				fmt.Printf("first start: YouEye %s is the release to install\n", chosen.Version)
			}
			return firstWait(err)
		},
		Image: func(ctx context.Context, progress func(string, int)) (bool, error) {
			image := systemupdate.InstalledFirstImage()
			image.Progress = progress
			result, err := image.Continue(ctx)
			if errors.Is(err, systemupdate.ErrFirstImageFailed) {
				return false, &firstdeploy.Stop{Title: "The new version did not start",
					Detail: "The current YouEye was written to this drive but did not start on this computer three times. Press Try again, or install again with the current installer."}
			}
			return result.RestartRequested, firstWait(err)
		},
		Deploy:  deployFirst,
		Links:   func() (string, bool) { return networkLinks("/sys/class/net", "/proc/net/route") },
		OnWiFi:  onWiFi,
		Radio:   func() bool { return wifi.Supported() && wifi.Radio("").State != "no-radio" },
		Chosen:  func() bool { return networkchange.PortChosen(networkchange.DefaultRoot) },
		Address: util.PrimaryIPOnce,
		Now:     time.Now,
		Sleep:   sleepFor,
		Log:     func(format string, args ...any) { fmt.Printf(format+"\n", args...) },
	}.Run(ctx)
}

func sleepFor(ctx context.Context, wait time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(wait):
		return nil
	}
}

func firstWait(err error) error {
	var wait *systemupdate.FirstWait
	if errors.As(err, &wait) {
		return &firstdeploy.Wait{Reason: wait.Reason, Detail: wait.Detail, Slower: wait.Slower, Cause: wait.Cause}
	}
	return err
}

func onWiFi() bool {
	if !wifi.Supported() {
		return false
	}
	_, err := os.Stat(filepath.Join(networkchange.DefaultRoot, wifi.ProfileName))
	return err == nil
}

// firstNetworkChangeOpen says a network change at the box is not finished. One
// whose own unit died is put back here: the guard that does it on an installed
// box runs only once the box is set up.
func firstNetworkChangeOpen(ctx context.Context) bool {
	if !networkChangeOpen() {
		return false
	}
	if !networkChangeUnitRunning() {
		if err := newNetworkChangeManager().RecoverAtStart(ctx); err != nil {
			hostIPLog("network change recovery: %v", err)
		}
	}
	return networkChangeOpen()
}

// lookAtNetwork runs the network step for one look.
func lookAtNetwork(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	run, err := bootStepCommand(ctx, "network", "YOUEYE_NETWORK_RUN=wait")
	if err != nil {
		return err
	}
	err = run.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != networkNotYet {
		return err
	}
	name := "network-status.json"
	if onWiFi() {
		name = "wifi-status.json"
	}
	var status struct {
		Code string `json:"error_code"`
	}
	raw, readErr := os.ReadFile(filepath.Join(networkchange.DefaultRoot, name))
	if readErr != nil {
		return readErr
	}
	if err := json.Unmarshal(raw, &status); err != nil {
		return err
	}
	return &firstdeploy.NetworkFailure{Code: status.Code}
}

func deployFirst(ctx context.Context) error {
	run, err := bootStepCommand(ctx, "first-deploy", "YOUEYE_FIRST_DEPLOY_LOCKED=1", "YOUEYE_FIRST_DEPLOY_NETWORK_READY=1")
	if err != nil {
		return err
	}
	err = run.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return &ExitError{Code: exit.ExitCode(), Message: ""}
	}
	return err
}

// bootStepCommand runs an embedded boot script with its programs in a group of
// their own, so the end of ctx stops all of them.
func bootStepCommand(ctx context.Context, name string, env ...string) (*exec.Cmd, error) {
	step, err := boot.Command(name, nil)
	if err != nil {
		return nil, err
	}
	run := exec.CommandContext(ctx, step.Path, step.Args[1:]...)
	run.Env = append(os.Environ(), env...)
	run.Stdout, run.Stderr = os.Stdout, os.Stderr
	run.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	run.Cancel = func() error { return syscall.Kill(-run.Process.Pid, syscall.SIGTERM) }
	run.WaitDelay = 30 * time.Second
	return run, nil
}

// networkPort is one of the computer's own network ports.
type networkPort struct {
	name     string
	linked   bool // a cable with something at its other end
	wireless bool
}

func networkPorts(sys string) []networkPort {
	entries, _ := os.ReadDir(sys)
	var ports []networkPort
	for _, entry := range entries {
		port := networkPort{name: entry.Name(), wireless: wifi.Wireless(filepath.Join(sys, entry.Name()))}
		if !port.wireless && !wiredPort(port.name) {
			continue
		}
		carrier, _ := os.ReadFile(filepath.Join(sys, port.name, "carrier"))
		port.linked = strings.TrimSpace(string(carrier)) == "1"
		ports = append(ports, port)
	}
	return ports
}

// networkLinks describes the box's network ports: which have a cable, and
// whether there is a way out. cabled: a wired one has a cable.
func networkLinks(sys, routes string) (links string, cabled bool) {
	var all []string
	for _, port := range networkPorts(sys) {
		cabled = cabled || port.linked && !port.wireless
		all = append(all, fmt.Sprintf("%s=%t", port.name, port.linked))
	}
	raw, _ := os.ReadFile(routes)
	for _, line := range strings.Split(string(raw), "\n") {
		if fields := strings.Fields(line); len(fields) > 7 && fields[1] == "00000000" && fields[7] == "00000000" {
			all = append(all, "route="+fields[0])
		}
	}
	return strings.Join(all, " "), cabled
}

// wiredPort says a network device is one of the computer's own wired ports (as
// the spare ports' file in network.sh matches them).
func wiredPort(name string) bool {
	return strings.HasPrefix(name, "en") || strings.HasPrefix(name, "eth")
}
