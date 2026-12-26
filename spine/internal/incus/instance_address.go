package incus

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"os/exec"
	"sort"
	"time"
)

// instanceStateTimeout bounds one state read: Incus looks into that one container.
const instanceStateTimeout = 10 * time.Second

// QueryInstanceState answers `incus query` of an instance's state (a variable so tests can answer it).
var QueryInstanceState = func(ctx context.Context, name string) ([]byte, error) {
	return exec.CommandContext(ctx, "incus", "query", "/1.0/instances/"+url.PathEscape(name)+"/state").Output()
}

// InstanceIPv4 is the IPv4 address a running instance has: eth0's, else its first other interface's.
//
// It reads that instance's state (some 20 ms). Never ask `incus list` for an address column, also not for one name:
// Incus then gathers the whole list with every instance's state and snapshots, 8 seconds and more with 60 apps.
func InstanceIPv4(name string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), instanceStateTimeout)
	defer cancel()
	raw, err := QueryInstanceState(ctx, name)
	if err != nil {
		return "", fmt.Errorf("read the state of %s: %w", name, err)
	}
	address, err := stateIPv4(raw)
	if err != nil {
		return "", fmt.Errorf("read the state of %s: %w", name, err)
	}
	if address == "" {
		return "", fmt.Errorf("%s has no IPv4 address", name)
	}
	return address, nil
}

// stateIPv4 picks the address from an instance state answer; "" when it has none (a stopped instance has no network).
func stateIPv4(raw []byte) (string, error) {
	var state struct {
		Network map[string]struct {
			Addresses []struct {
				Family  string `json:"family"`
				Address string `json:"address"`
				Scope   string `json:"scope"`
			} `json:"addresses"`
		} `json:"network"`
	}
	if err := json.Unmarshal(raw, &state); err != nil {
		return "", err
	}
	interfaces := make([]string, 0, len(state.Network))
	for name := range state.Network {
		interfaces = append(interfaces, name)
	}
	sort.Slice(interfaces, func(i, j int) bool {
		if first := interfaces[i] == "eth0"; first != (interfaces[j] == "eth0") {
			return first
		}
		return interfaces[i] < interfaces[j]
	})
	for _, name := range interfaces {
		for _, address := range state.Network[name].Addresses {
			ip := net.ParseIP(address.Address)
			if address.Family == "inet" && address.Scope == "global" && ip != nil && ip.To4() != nil {
				return ip.String(), nil
			}
		}
	}
	return "", nil
}
