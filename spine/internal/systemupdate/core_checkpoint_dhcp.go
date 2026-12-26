package systemupdate

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"time"
)

// A connection between two apps (and Caddy's way to an app) is a network interface added to a running container.
// Incus's own DHCP client serves only the interfaces present at a container's start, so the Control Panel starts one
// for it (control-panel/src/lib/incus/app-network-caddy-nic.ts). That client belongs to no service of the app: on an
// image whose PID 1 is Incus's own init it keeps the container Running after a clean stop, until the stop's time limit.
// The Control Panel ends these clients before each stop of its own (stopConnectionDhcpClients); the checkpoint, the
// recovery fence and the update's own restarts do the same here.

// coreNICInterface is an interface the Control Panel names itself (`eth-` and 11 hex digits of a sha256).
var coreNICInterface = regexp.MustCompile(`^eth-[0-9a-f]{11}$`)

// coreNICDhcpStopLimit is the script's time limit: it takes 6 s at most (5 s for the clients to go, then the kill).
var coreNICDhcpStopLimit = 8 * time.Second

// coreNICDhcpStopScript is the Control Panel's appNICDhcpStopScript with anyInterface, __NICS__ standing for the
// container's interfaces. control-panel/tests/spine-dhcp-stop-script.spec.ts compares the two.
const coreNICDhcpStopScript = `HOOK='/tmp/youeye-app-nic.udhcpc'; NICS='__NICS__'; ANY='1'; DH=dhclient
pids=''
for d in /proc/[0-9]*; do
  p=${d#/proc/}; [ "$p" = "$$" ] && continue
  cmd=$(tr '\000' ' ' 2>/dev/null < "$d/cmdline") || continue
  hit=''
  [ -n "$ANY" ] && case "$cmd" in "udhcpc -i eth-"*" -s $HOOK "*|"$DH eth-"???????????" "*|/*"/$DH eth-"???????????" "*) hit=1 ;; esac
  for IF in $NICS; do
    case "$cmd" in "udhcpc -i $IF -s $HOOK "*|"$DH $IF "*|/*"/$DH $IF "*) hit=1 ;; esac
  done
  [ -n "$hit" ] && kill "$p" 2>/dev/null && pids="$pids $p"
done
rm -f '/tmp'/youeye-udhcpc-eth-*.pid
alive() { for p in $pids; do [ -n "$(tr -d '\000' 2>/dev/null < "/proc/$p/cmdline")" ] && return 0; done; return 1; }
i=0; while alive && [ "$i" -lt 5 ]; do sleep 1; i=$((i+1)); done
alive && for p in $pids; do kill -9 "$p" 2>/dev/null; done
set -- $pids; echo "stopped $#"
exit 0`

// endConnectionDhcpClients ends the DHCP clients of name's hot-plugged interfaces before its stop. Only a running
// container that has such an interface is entered. It never fails and never holds the stop up beyond its limit: a
// container without a shell, a script that fails or hangs, or an Incus that does not answer leaves the stop as it was.
func (p NativeCoreCheckpoint) endConnectionDhcpClients(ctx context.Context, name string) {
	limited, cancel := context.WithTimeout(ctx, coreNICDhcpStopLimit)
	defer cancel()
	raw, err := p.run(limited, coreNICDhcpStopLimit, true, "incus", "query", "/1.0/instances/"+name)
	if err != nil {
		return
	}
	var instance struct {
		Status          string                       `json:"status"`
		Devices         map[string]map[string]string `json:"devices"`
		ExpandedDevices map[string]map[string]string `json:"expanded_devices"`
	}
	if json.Unmarshal(raw, &instance) != nil || instance.Status != "Running" {
		return
	}
	names := coreNICInterfaces(instance.ExpandedDevices, instance.Devices)
	if len(names) == 0 {
		return
	}
	script := strings.Replace(coreNICDhcpStopScript, "__NICS__", strings.Join(names, " "), 1)
	out, err := p.run(limited, coreNICDhcpStopLimit, true, "incus", "exec", name, "--user", "0", "--group", "0", "--", "sh", "-c", script)
	if err != nil {
		coreCheckpointNotice(slog.LevelWarn, fmt.Sprintf("%s: the DHCP clients of its app connections could not be ended (%v); its stop goes on", name, err))
		return
	}
	if ended, ok := strings.CutPrefix(strings.TrimSpace(string(out)), "stopped "); ok && ended != "0" {
		coreCheckpointNotice(slog.LevelInfo, fmt.Sprintf("%s: ended %s DHCP client(s) of its app connections before its stop", name, ended))
	}
}

// coreNICInterfaces are the interfaces of an instance the Control Panel added to it, from its Incus record; an
// instance's own device replaces the profile's of the same name.
func coreNICInterfaces(expanded, own map[string]map[string]string) []string {
	devices := map[string]map[string]string{}
	for _, from := range []map[string]map[string]string{expanded, own} {
		for key, device := range from {
			devices[key] = device
		}
	}
	seen, names := map[string]bool{}, []string{}
	for _, device := range devices {
		if name := device["name"]; device["type"] == "nic" && coreNICInterface.MatchString(name) && !seen[name] {
			seen[name] = true
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}
