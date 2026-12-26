// Package incus — static IP management for system containers on incusbr0.
//
// System containers get deterministic IPs in the .10–.29 range of whatever
// /24 subnet Incus auto-assigns to incusbr0. DHCP is restricted to .100–.254
// so app containers never collide with the static range.
//
// This eliminates the failure mode where proxy devices (baked at install time
// with a system container's DHCP IP) break silently when the system container
// restarts and gets a different IP.
package incus

import (
	"fmt"
	"net"
	"os/exec"
	"sort"
	"strings"

	"github.com/youeye-platform/YouEye/spine/internal/util"
)

// SystemContainerIPOffsets maps system container names to their static IP offset
// within the incusbr0 /24 subnet. Full IP = {subnet_base}.{offset}.
var SystemContainerIPOffsets = map[string]int{
	"youeye-postgres": 10,
	"youeye-caddy":    13,
	"youeye-pihole":   14,
	"youeye-ui":       15,
	"youeye-control":  16,
	"youeye-pointer":  17,
	"youeye-id":       18,
	"youeye-api":      19,
	"youeye-drive":    20,
}

// BridgeAddress is incusbr0's IPv4 address with its prefix ("10.75.26.1/24") as the host has it; "" when it has none.
func BridgeAddress() string {
	bridge, err := net.InterfaceByName("incusbr0")
	if err != nil {
		return ""
	}
	addrs, err := bridge.Addrs()
	if err != nil {
		return ""
	}
	return bridgeIPv4(addrs)
}

// bridgeIPv4 is the one IPv4 address among an interface's; "" when it has none, or several (Incus says which is its).
func bridgeIPv4(addrs []net.Addr) string {
	found := ""
	for _, addr := range addrs {
		ipnet, ok := addr.(*net.IPNet)
		if !ok || ipnet.IP.To4() == nil || ipnet.IP.IsLinkLocalUnicast() {
			continue
		}
		if found != "" {
			return ""
		}
		found = ipnet.String()
	}
	return found
}

// GetSubnetBase reads the incusbr0 bridge configuration and returns the subnet
// base (e.g., "10.75.26" from "10.75.26.1/24").
//
// The bridge's own address says it: this is asked many times a minute, and each `incus network get` makes Incus go
// through every container for the bridge's users. Incus is asked while the bridge has no address (Incus not started).
func GetSubnetBase() (string, error) {
	addr := BridgeAddress()
	if addr == "" {
		out, err := exec.Command("incus", "network", "get", "incusbr0", "ipv4.address").Output()
		if err != nil {
			return "", fmt.Errorf("failed to read incusbr0 subnet: %w", err)
		}
		addr = strings.TrimSpace(string(out))
	}

	// Parse "10.75.26.1/24" → "10.75.26"
	ip := strings.Split(addr, "/")[0]
	parts := strings.Split(ip, ".")
	if len(parts) != 4 {
		return "", fmt.Errorf("unexpected incusbr0 address format: %s", addr)
	}
	return strings.Join(parts[:3], "."), nil
}

// GetSystemContainerIP returns the static IP for a system container.
func GetSystemContainerIP(containerName string) (string, error) {
	offset, ok := SystemContainerIPOffsets[containerName]
	if !ok {
		return "", fmt.Errorf("no static IP offset defined for %s", containerName)
	}

	base, err := GetSubnetBase()
	if err != nil {
		return "", err
	}

	return fmt.Sprintf("%s.%d", base, offset), nil
}

// ConfigureSystemDHCP restricts DHCP allocation on incusbr0 to .100–.254,
// reserving .1–.99 for static system container IPs. Called after Incus init.
func ConfigureSystemDHCP() error {
	base, err := GetSubnetBase()
	if err != nil {
		return err
	}

	dhcpRange := fmt.Sprintf("%s.100-%s.254", base, base)
	if err := exec.Command("incus", "network", "set", "incusbr0",
		"ipv4.dhcp.ranges", dhcpRange).Run(); err != nil {
		return fmt.Errorf("failed to set DHCP range: %w", err)
	}

	fmt.Printf("✓ DHCP range restricted to %s (static IPs: %s.10–%s.29)\n", dhcpRange, base, base)
	return nil
}

// ConfigureSystemDNS writes host-record entries into incusbr0's raw.dnsmasq
// config so that all system containers are resolvable by name (e.g.
// youeye-caddy.youeye) regardless of whether the container OS runs a DHCP
// client. Alpine-based containers (caddy, postgres, pihole) don't send DHCP
// requests, so dnsmasq never creates a lease and the hostname stays
// unresolvable without explicit host-record entries.
//
// Called alongside ConfigureSystemDHCP — both are needed for static IPs to
// be fully functional (reachable by IP AND by name). The other lines of
// raw.dnsmasq stay (SystemDNS).
func ConfigureSystemDNS() error {
	base, err := GetSubnetBase()
	if err != nil {
		return err
	}
	out, err := exec.Command("incus", "network", "get", "incusbr0", "raw.dnsmasq").Output()
	if err != nil {
		return fmt.Errorf("failed to read raw.dnsmasq: %w", err)
	}
	raw := SystemDNS(strings.TrimRight(string(out), "\n"), base)
	if err := exec.Command("incus", "network", "set", "incusbr0",
		"raw.dnsmasq="+raw).Run(); err != nil {
		return fmt.Errorf("failed to set raw.dnsmasq host records: %w", err)
	}

	fmt.Printf("✓ DNS host-records set for %d system containers\n", len(SystemContainerIPOffsets))
	return nil
}

// SystemDNS is incusbr0's raw.dnsmasq for a subnet base: a host-record for each
// system container (<name>.youeye), then the host-records of other names
// current has (the identity record the Control Panel writes: YouEye ID's public
// name at Caddy, for YouEye AI; control-panel src/lib/incus/static-ips.ts),
// pointed at Caddy's address of this subnet, then current's other lines as
// they are.
func SystemDNS(current, base string) string {
	const domain = "youeye" // must match incusbr0 dns.domain
	names := make([]string, 0, len(SystemContainerIPOffsets))
	for name := range SystemContainerIPOffsets {
		names = append(names, name)
	}
	sort.Strings(names)
	var system, identity, kept []string
	for _, name := range names {
		system = append(system, fmt.Sprintf("host-record=%s.%s,%s.%d", name, domain, base, SystemContainerIPOffsets[name]))
	}
	caddy := fmt.Sprintf("%s.%d", base, SystemContainerIPOffsets["youeye-caddy"])
	seen := map[string]bool{}
	for _, line := range strings.Split(current, "\n") {
		line = strings.TrimSpace(line)
		switch {
		case line == "":
		case strings.HasPrefix(line, "host-record="):
			name := strings.SplitN(strings.TrimPrefix(line, "host-record="), ",", 2)[0]
			if name == "" || strings.HasSuffix(name, "."+domain) || seen[name] {
				continue
			}
			seen[name] = true
			identity = append(identity, fmt.Sprintf("host-record=%s,%s", name, caddy))
		default:
			kept = append(kept, line)
		}
	}
	return strings.Join(append(append(system, identity...), kept...), "\n")
}

// SetContainerStaticIP sets a static IP device override on a system container's
// eth0 NIC. Works on both running and stopped containers. Idempotent.
func SetContainerStaticIP(containerName string) error {
	ip, err := GetSystemContainerIP(containerName)
	if err != nil {
		return err
	}

	// Try device override first (works when eth0 comes purely from the default profile)
	overrideErr := exec.Command("incus", "config", "device", "override",
		containerName, "eth0", "ipv4.address="+ip).Run()

	if overrideErr != nil {
		// Device already overridden at instance level — use set instead
		if setErr := exec.Command("incus", "config", "device", "set",
			containerName, "eth0", "ipv4.address", ip).Run(); setErr != nil {
			return fmt.Errorf("failed to set static IP %s on %s: override=%v, set=%v",
				ip, containerName, overrideErr, setErr)
		}
	}

	util.LogSuccess(fmt.Sprintf("Static IP %s assigned to %s", ip, containerName))
	return nil
}
