// Package appexec is the Docker API stand-in for apps whose manifest has `exec:`.
//
// An app such as Nod runs commands in its own sidecars through a Docker API. YouEye never gives an app Docker or the
// Incus API: Spine listens on the app's own gateway (`<gateway>:2375`) for the apps the Control Panel registers, accepts
// connections from the app's main container only, and answers exactly the Docker calls `docker exec` makes
// (`/_ping`, `/version`, container inspect, exec create, exec start, exec inspect) for the sidecars the manifest names.
// The command runs as `incus exec` in that sidecar, with its streams and exit code; everything else is refused (403).
package appexec

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
)

// Ownership tags every Incus object an install creates carries (control-panel/src/lib/market/instance-ownership.ts).
const (
	AppTag          = "user.youeye.app_id"
	InstallationTag = "user.youeye.installation_id"
)

// Instance is what the stand-in needs of an Incus instance.
type Instance struct {
	Name    string
	Config  map[string]string
	Running bool
	// NICs are the instance's network devices (expanded_devices) with the IPv4 addresses its state reports on each.
	NICs []NIC
}

// NIC is one network device of an instance: the Incus network it is attached to and the IPv4 addresses on it.
type NIC struct {
	Device  string
	Network string
	IPv4    []string
}

// IPv4On returns the instance's IPv4 addresses on the NICs attached to the Incus network `network`, never those of
// another NIC (an app on the home network has `lan0` on `yelan`, whose address anyone on the LAN can take).
func (i Instance) IPv4On(network string) []string {
	var ips []string
	for _, nic := range i.NICs {
		if network != "" && nic.Network == network {
			ips = append(ips, nic.IPv4...)
		}
	}
	return ips
}

// Network is what the stand-in needs of an app's Incus bridge.
type Network struct {
	Name   string
	Config map[string]string
}

// ExecSpec is one command for `incus exec`.
type ExecSpec struct {
	Instance string
	UID      uint32
	GID      uint32
	Cwd      string
	Env      []string
	Argv     []string
}

// Runtime is the Incus side of the stand-in; tests replace it.
type Runtime interface {
	Instance(ctx context.Context, name string) (Instance, error)
	Network(ctx context.Context, name string) (Network, error)
	// ReadFile reads a file of a container (at most max bytes); os.ErrNotExist when it has none.
	ReadFile(ctx context.Context, instance, path string, max int64) ([]byte, error)
	// Command returns the process that runs spec; the caller wires its streams and starts it.
	Command(ctx context.Context, spec ExecSpec) *exec.Cmd
}

// ErrNotFound is returned for an instance or network Incus does not have.
var ErrNotFound = errors.New("not found")

// CLIRuntime is the Runtime of a box: the `incus` command line.
type CLIRuntime struct{}

func (CLIRuntime) query(ctx context.Context, path string, into any) error {
	cmd := exec.CommandContext(ctx, "incus", "query", path)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		message := strings.TrimSpace(stderr.String())
		if strings.Contains(message, "not found") || strings.Contains(message, "Not Found") {
			return ErrNotFound
		}
		return fmt.Errorf("incus query %s: %v: %s", path, err, message)
	}
	return json.Unmarshal(out, into)
}

func (r CLIRuntime) Instance(ctx context.Context, name string) (Instance, error) {
	var info instanceInfo
	if err := r.query(ctx, "/1.0/instances/"+name, &info); err != nil {
		return Instance{}, err
	}
	var state instanceState
	if err := r.query(ctx, "/1.0/instances/"+name+"/state", &state); err != nil {
		return Instance{}, err
	}
	return instanceFrom(name, info, state), nil
}

type instanceInfo struct {
	Config          map[string]string            `json:"config"`
	ExpandedConfig  map[string]string            `json:"expanded_config"`
	ExpandedDevices map[string]map[string]string `json:"expanded_devices"`
}

type instanceState struct {
	Status  string `json:"status"`
	Network map[string]struct {
		Hwaddr    string `json:"hwaddr"`
		Addresses []struct {
			Family  string `json:"family"`
			Address string `json:"address"`
		} `json:"addresses"`
	} `json:"network"`
}

// instanceFrom pairs each NIC device with the interface its state reports: the interface is the device's `name`
// (the device's own name when unset), and when Incus recorded the device's MAC address the interface must have it,
// so addresses are never credited to a NIC they are not on.
func instanceFrom(name string, info instanceInfo, state instanceState) Instance {
	instance := Instance{Name: name, Config: info.Config, Running: state.Status == "Running"}
	devices := make([]string, 0, len(info.ExpandedDevices))
	for device := range info.ExpandedDevices {
		devices = append(devices, device)
	}
	sort.Strings(devices)
	for _, device := range devices {
		config := info.ExpandedDevices[device]
		if config["type"] != "nic" {
			continue
		}
		iface := config["name"]
		if iface == "" {
			iface = device
		}
		nic := NIC{Device: device, Network: config["network"]}
		if seen, ok := state.Network[iface]; ok && iface != "lo" {
			hwaddr := info.ExpandedConfig["volatile."+device+".hwaddr"]
			if hwaddr == "" {
				hwaddr = config["hwaddr"]
			}
			if hwaddr == "" || strings.EqualFold(hwaddr, seen.Hwaddr) {
				for _, address := range seen.Addresses {
					if address.Family == "inet" {
						nic.IPv4 = append(nic.IPv4, address.Address)
					}
				}
			}
		}
		instance.NICs = append(instance.NICs, nic)
	}
	return instance
}

func (r CLIRuntime) Network(ctx context.Context, name string) (Network, error) {
	var info struct {
		Config map[string]string `json:"config"`
	}
	if err := r.query(ctx, "/1.0/networks/"+name, &info); err != nil {
		return Network{}, err
	}
	return Network{Name: name, Config: info.Config}, nil
}

func (CLIRuntime) ReadFile(ctx context.Context, instance, path string, max int64) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "incus", "file", "pull", instance+path, "-")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	data, readErr := io.ReadAll(io.LimitReader(stdout, max+1))
	_, _ = io.Copy(io.Discard, stdout)
	waitErr := cmd.Wait()
	if readErr != nil {
		return nil, readErr
	}
	if waitErr != nil {
		message := strings.TrimSpace(stderr.String())
		if strings.Contains(message, "no such file") || strings.Contains(message, "not found") || strings.Contains(message, "Not Found") {
			return nil, fmt.Errorf("%s in %s: %w", path, instance, os.ErrNotExist)
		}
		return nil, fmt.Errorf("read %s from %s: %v: %s", path, instance, waitErr, message)
	}
	if int64(len(data)) > max {
		return nil, fmt.Errorf("%s in %s is larger than %d bytes", path, instance, max)
	}
	return data, nil
}

// CommandArgs is the `incus exec` argv for spec (without the leading "incus").
func CommandArgs(spec ExecSpec) []string {
	args := []string{
		"exec", spec.Instance, "--force-noninteractive",
		"--user", strconv.FormatUint(uint64(spec.UID), 10),
		"--group", strconv.FormatUint(uint64(spec.GID), 10),
		"--cwd", spec.Cwd,
	}
	for _, variable := range spec.Env {
		args = append(args, "--env", variable)
	}
	args = append(args, "--")
	return append(args, spec.Argv...)
}

func (CLIRuntime) Command(ctx context.Context, spec ExecSpec) *exec.Cmd {
	return exec.CommandContext(ctx, "incus", CommandArgs(spec)...)
}
