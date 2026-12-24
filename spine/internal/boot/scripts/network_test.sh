#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
script="$(cd -- "$(dirname -- "$0")" && pwd)/network.sh"
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT HUP INT TERM
mkdir -p "$temp/bin" "$temp/state" "$temp/network" "$temp/sys"
printf '1\n' > "$temp/sys/carrier"
mkdir -p "$temp/sys/adapter0/phy80211"

cat > "$temp/bin/ip" <<'EOF'
#!/bin/sh
case "$*" in
  "-j link show") printf '[{"ifname":"adapter0","link_type":"ether"},{"ifname":"lo","link_type":"loopback"},{"ifname":"incusbr0","link_type":"bridge"},{"ifname":"ens19","link_type":"ether","address":"02:00:00:00:00:19"},{"ifname":"ens18","link_type":"ether","address":"02:00:00:00:00:18"}]\n' ;;
  "-4 -j addr show dev wlan0"|"-4 -j addr show dev ens18") printf '[{"addr_info":[{"scope":"global","local":"192.0.2.10"}]}]\n' ;;
  "-4 route show default dev wlan0") echo "default via 192.0.2.1 dev wlan0" ;;
  "-4 route show default dev ens18") printf 'default via 192.0.2.1 dev ens18\n' ;;
  "-4 -j addr show dev ens19") printf '[{"addr_info":[{"scope":"global","local":"192.0.2.11"}]}]\n' ;;
  "-4 route show default dev ens19") printf 'default via 192.0.2.1 dev ens19\n' ;;
  *) exit 1 ;;
esac
EOF
cat > "$temp/bin/networkctl" <<'EOF'
#!/bin/sh
exit 0
EOF
cat > "$temp/bin/getent" <<'EOF'
#!/bin/sh
[ "${FAKE_DNS_FAIL:-0}" != 1 ]
EOF
# Every call is one line in $FAKE_CURL_CALLS; FAKE_SOURCE_FAIL_AFTER=n fails
# the calls after the first n (the source lost after the change).
cat > "$temp/bin/curl" <<'EOF'
#!/bin/sh
calls=0
[ ! -s "$FAKE_CURL_CALLS" ] || calls=$(wc -l < "$FAKE_CURL_CALLS")
printf '%s\n' "$*" >> "$FAKE_CURL_CALLS"
# No HTTP answer: curl's --write-out prints 000.
if [ "${FAKE_SOURCE_FAIL:-0}" = 1 ] || { [ -n "${FAKE_SOURCE_FAIL_AFTER:-}" ] && [ "$calls" -ge "$FAKE_SOURCE_FAIL_AFTER" ]; }; then
  printf 000
  exit 6
fi
for arg do
  case "$arg" in https://api.github.com/*|*/api/v1/repos/*) echo "release API called: $arg" >&2; exit 99 ;; esac
done
printf '%s\n' "$*" > "$FAKE_CURL_LOG"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --output ]; then shift; printf '{"schema":"youeye.channel.v1"}\n' > "$1"; printf '%s' "${FAKE_HTTP_STATUS:-200}"; exit 0; fi
  shift
done
exit 1
EOF
chmod +x "$temp/bin/"*

cat > "$temp/state/network-profile.json" <<'EOF'
{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"dhcp"}}
EOF
cat > "$temp/state/release-policy.json" <<'EOF'
{"schema":"youeye.release-policy.v1","repository":"https://github.com/YouEye-Platform/YouEye","channel":"stable","core_manifest_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
EOF

run_network() {
    env \
        YOUEYE_NETWORK_PROFILE="$temp/state/network-profile.json" \
        YOUEYE_RELEASE_POLICY="$temp/state/release-policy.json" \
        YOUEYE_NETWORK_FILE="$temp/network/20-youeye.network" \
        YOUEYE_NETWORK_STATUS="$temp/state/network-status.json" \
        YOUEYE_NETWORK_LAST_GOOD="$temp/state/network-last-good.network" \
        YOUEYE_NETWORK_LAST_GOOD_PROFILE="$temp/state/network-last-good-profile.json" \
        YOUEYE_NETWORK_SYSFS="$temp/sys" YOUEYE_NETWORK_CARRIER="$temp/sys/carrier" \
        YOUEYE_NETWORK_MAX_ATTEMPTS=1 YOUEYE_NETWORK_RETRY_SECONDS=0 \
        YOUEYE_OFFLINE_BUNDLES="$temp/no-offline/bundle.json" \
        IP_BIN="$temp/bin/ip" NETWORKCTL_BIN="$temp/bin/networkctl" SYSTEMCTL_BIN=true \
        GETENT_BIN="$temp/bin/getent" CURL_BIN="$temp/bin/curl" FAKE_CURL_LOG="$temp/curl.log" FAKE_CURL_CALLS="$temp/curl.calls" \
        "$@" "$script"
}

run_network
grep -Fqx 'Name=ens18' "$temp/network/20-youeye.network"
grep -Fqx 'DHCP=ipv4' "$temp/network/20-youeye.network"
jq -e '.phase == "ready" and .interface == "ens18" and .ipv4_mode == "dhcp"' "$temp/state/network-status.json" >/dev/null
test "$(stat -c %a "$temp/state/network-last-good-profile.json")" = 600
grep -Fq 'https://releases.youeye.me/v1/channels/stable.json' "$temp/curl.log"

# A rate-limited release host still proves the network works.
run_network FAKE_HTTP_STATUS=429
jq -e '.phase == "ready"' "$temp/state/network-status.json" >/dev/null
# A missing index is a source problem, not a network one.
if run_network FAKE_HTTP_STATUS=404; then
    echo 'missing channel index unexpectedly passed' >&2
    exit 1
fi
jq -e '.error_code == "source_invalid"' "$temp/state/network-status.json" >/dev/null
# An offline installer's files: in first deployment a link and an address are
# enough, asked twice, and the status says there is no internet. Without them,
# or with no link, the gate stops as before.
mkdir -p "$temp/offline"
printf '{}\n' > "$temp/offline/bundle.json"
offline_run() { run_network YOUEYE_OFFLINE_BUNDLES="$temp/absent.json $temp/offline/bundle.json" "$@"; }
rm -f "$temp/state/network-status.json"
if offline_run FAKE_DNS_FAIL=1; then
    echo 'offline files made a single attempt ready' >&2
    exit 1
fi
# A first start: no status yet. First deployment never asks the release source
# before it checks the network.
rm -f "$temp/state/network-status.json" "$temp/curl.calls"
if ! offline_run FAKE_DNS_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2; then
    echo 'a first start with the offline files stopped (an earlier online check left a record?)' >&2
    cat "$temp/state/network-status.json" >&2
    exit 1
fi
jq -e '.phase == "ready" and .internet == false and (.detail | contains("installer'"'"'s files"))' "$temp/state/network-status.json" >/dev/null
test ! -e "$temp/curl.calls"
# Only ever offline: the last status says internet:false.
offline_run FAKE_SOURCE_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2
jq -e '.phase == "ready" and .internet == false' "$temp/state/network-status.json" >/dev/null
if run_network FAKE_DNS_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2; then
    echo 'no internet passed without offline files' >&2
    exit 1
fi
# A network change on a box without the files needs the internet too.
if run_network YOUEYE_NETWORK_RUN=change FAKE_DNS_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2; then
    echo 'no internet passed a network change without offline files' >&2
    exit 1
fi
jq -e '.phase == "needs_attention" and .error_code == "dns_unavailable"' "$temp/state/network-status.json" >/dev/null
printf '0\n' > "$temp/sys/carrier"
if offline_run YOUEYE_NETWORK_MAX_ATTEMPTS=2; then
    echo 'offline files passed with the link down' >&2
    exit 1
fi
jq -e '.error_code == "link_down"' "$temp/state/network-status.json" >/dev/null
printf '1\n' > "$temp/sys/carrier"
# A box only ever offline whose check failed (the previous setting's check
# after a failed change, which runs as a change too) still sets itself up
# from the files.
offline_run FAKE_DNS_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2
jq -e '.phase == "ready" and .internet == false' "$temp/state/network-status.json" >/dev/null
offline_run YOUEYE_NETWORK_RUN=change FAKE_SOURCE_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2
jq -e '.phase == "ready" and .internet == false' "$temp/state/network-status.json" >/dev/null
# First deployment whose earlier attempt reached the internet (its status ready
# and online, a had-internet record beside it as an older check left one) and
# lost it on the retry still goes on from the files: the box holds all it needs.
offline_run YOUEYE_NETWORK_MAX_ATTEMPTS=2
jq -e '.phase == "ready" and (has("internet") | not)' "$temp/state/network-status.json" >/dev/null
: > "$temp/state/had-internet"
if ! offline_run FAKE_DNS_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2; then
    echo 'first deployment that had internet on an earlier attempt stopped though the offline files are there' >&2
    cat "$temp/state/network-status.json" >&2
    exit 1
fi
jq -e '.phase == "ready" and .internet == false' "$temp/state/network-status.json" >/dev/null
rm -f "$temp/state/had-internet"

# A network change (Settings) with the offline files: the step first asks the
# release source once on the setting in use. A box that reaches it now must
# reach it on the new setting too, or the change is undone as on any box; a
# box that does not (an offline box) is still excused, so it can change its
# address.
cp "$temp/network/20-youeye.network" "$temp/network/before"
static_profile() {
    cat > "$temp/state/network-profile.json" <<'EOF'
{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"static","address":"192.0.2.10/24","gateway":"192.0.2.1","dns":["192.0.2.99"]}}
EOF
}
offline_change_undone() {
    name=$1
    code=$2
    shift 2
    static_profile
    rm -f "$temp/curl.calls"
    if offline_run YOUEYE_NETWORK_RUN=change YOUEYE_NETWORK_MAX_ATTEMPTS=2 "$@"; then
        echo "offline files kept a box with internet on a setting without it ($name)" >&2
        cat "$temp/state/network-status.json" >&2
        exit 1
    fi
    jq -e --arg code "$code" '.phase == "needs_attention" and .error_code == $code and (has("internet") | not)' "$temp/state/network-status.json" >/dev/null
    cmp -s "$temp/network/before" "$temp/network/20-youeye.network"
    jq -e '.ipv4.mode == "dhcp"' "$temp/state/network-profile.json" >/dev/null
}
# The last status says no internet (installed offline, the internet came later
# with nothing checking it), the source answers on the setting in use, and the
# new fixed address's DNS server does not answer: undone, one call to the
# source made before the change.
if ! offline_run FAKE_DNS_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2; then
    echo 'an offline box stopped with the offline files' >&2
    exit 1
fi
jq -e '.phase == "ready" and .internet == false' "$temp/state/network-status.json" >/dev/null
offline_change_undone 'status offline, internet now' dns_unavailable FAKE_DNS_FAIL=1
test "$(wc -l < "$temp/curl.calls")" = 1
if grep -Fq -- '--interface' "$temp/curl.calls"; then exit 1; fi
# The same once more after that failed change (status needs_attention).
offline_change_undone 'after a failed change' dns_unavailable FAKE_DNS_FAIL=1
# The new setting resolves but no longer reaches the source.
offline_change_undone 'source lost after the change' source_unavailable FAKE_SOURCE_FAIL_AFTER=1
# A change that reaches the source on both settings is simply ready.
offline_run YOUEYE_NETWORK_RUN=change YOUEYE_NETWORK_MAX_ATTEMPTS=2
jq -e '.phase == "ready" and (has("internet") | not)' "$temp/state/network-status.json" >/dev/null
# An offline box (the source answers neither before nor after the change), even
# one whose last status was online, still changes its address.
static_profile
offline_run YOUEYE_NETWORK_RUN=change FAKE_SOURCE_FAIL=1 FAKE_DNS_FAIL=1 YOUEYE_NETWORK_MAX_ATTEMPTS=2
jq -e '.phase == "ready" and .internet == false' "$temp/state/network-status.json" >/dev/null
grep -Fqx 'DNS=192.0.2.99' "$temp/network/20-youeye.network"
# Nothing records internet any more.
test ! -e "$temp/state/had-internet"
cat > "$temp/state/network-profile.json" <<'EOF'
{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"dhcp"}}
EOF
run_network

# Another repository is read from its own release downloads.
cp "$temp/state/release-policy.json" "$temp/state/policy.saved"
jq '.repository = "https://forge.example.test/owner/YouEye" | .channel = "dev"' "$temp/state/policy.saved" > "$temp/state/release-policy.json"
run_network
grep -Fq 'https://forge.example.test/owner/YouEye/releases/download/channel-dev/index.json' "$temp/curl.log"
cp "$temp/state/policy.saved" "$temp/state/release-policy.json"

cat > "$temp/state/network-profile.json" <<'EOF'
{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","adapter_mac":"02:00:00:00:00:19","ipv4":{"mode":"dhcp"}}
EOF
run_network
grep -Fqx 'MACAddress=02:00:00:00:00:19' "$temp/network/20-youeye.network"
jq -e '.phase == "ready" and .interface == "ens19"' "$temp/state/network-status.json" >/dev/null

cp "$temp/network/20-youeye.network" "$temp/network/before"
cat > "$temp/state/network-profile.json" <<'EOF'
{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"static","address":"192.0.2.10/24","gateway":"192.0.2.1","dns":["192.0.2.53"]}}
EOF
if run_network FAKE_DNS_FAIL=1; then
    echo 'DNS failure unexpectedly passed' >&2
    exit 1
fi
cmp -s "$temp/network/before" "$temp/network/20-youeye.network"
jq -e '.ipv4.mode == "dhcp"' "$temp/state/network-profile.json" >/dev/null || {
    echo 'failed candidate profile was not rolled back' >&2
    cat "$temp/state/network-profile.json" >&2
    exit 1
}
jq -e '.phase == "needs_attention" and .error_code == "dns_unavailable"' "$temp/state/network-status.json" >/dev/null

cat > "$temp/state/network-profile.json" <<'EOF'
{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","adapter_mac":"01:00:5e:00:00:01","ipv4":{"mode":"dhcp"}}
EOF
if run_network; then
    echo 'multicast adapter selector unexpectedly passed' >&2
    exit 1
fi
jq -e '.error_code == "invalid_profile"' "$temp/state/network-status.json" >/dev/null

cat > "$temp/state/network-profile.json" <<'EOF'
{"schema":"youeye.network-profile.v1","id":"primary","kind":"wifi","ipv4":{"mode":"dhcp"}}
EOF
if run_network; then
    echo 'unsupported Wi-Fi profile unexpectedly passed' >&2
    exit 1
fi
jq -e '.error_code == "invalid_profile"' "$temp/state/network-status.json" >/dev/null

# A fixed address: gateway and DNS in [Network], the address in its own
# [Address] section with conflict detection, so an address another device
# already uses is never taken.
cat > "$temp/state/network-profile.json" <<'EOF'
{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","adapter_mac":"02:00:00:00:00:19","ipv4":{"mode":"static","address":"192.0.2.11/24","gateway":"192.0.2.1","dns":["192.0.2.53"]}}
EOF
run_network
cat > "$temp/expected.network" <<'EOF'
[Match]
MACAddress=02:00:00:00:00:19

[Network]
Gateway=192.0.2.1
DNS=192.0.2.53
IPv6AcceptRA=no
LinkLocalAddressing=no

# Address conflict detection (RFC 5227): a fixed address another device
# already uses is not configured, so the check fails with address_unavailable
# instead of the box taking the other device's address.
[Address]
Address=192.0.2.11/24
DuplicateAddressDetection=ipv4
EOF
cmp "$temp/expected.network" "$temp/network/20-youeye.network" || {
    echo 'static network file differs' >&2
    diff -u "$temp/expected.network" "$temp/network/20-youeye.network" >&2 || true
    exit 1
}
cmp -s "$temp/network/20-youeye.network" "$temp/state/network-last-good.network"
jq -e '.phase == "ready"' "$temp/state/network-status.json" >/dev/null

# A wireless boot does not touch either the wired status or the wired
# configuration. A previous System without the marker can still use them.
cp "$temp/state/network-profile.json" "$temp/wired-profile"
cp "$temp/state/network-status.json" "$temp/wired-status"
printf '%s\n' '{"password":"fixture-secret"}' > "$temp/state/wifi.json"
cat > "$temp/bin/youeye" <<'EOF'
#!/bin/sh
[ "$*" = "network connect" ] || exit 2
[ "${AP_OFFLINE:-0}" != 1 ] || exit 1
echo wlan0
EOF
cat > "$temp/bin/resolvectl" <<'EOF'
#!/bin/sh
case "$*" in *--interface=wlan0*) exit 0;; *) exit 1;; esac
EOF
chmod +x "$temp/bin/youeye" "$temp/bin/resolvectl"
touch "$temp/marker"
wireless() {
    run_network YOUEYE_WIFI_MARKER="$temp/marker" YOUEYE_BIN="$temp/bin/youeye" RESOLVECTL_BIN="$temp/bin/resolvectl" "$@"
}
if wireless AP_OFFLINE=1; then exit 1; fi
jq -e '.error_code=="wifi_failed"' "$temp/state/wifi-status.json" >/dev/null
wireless
jq -e '.kind=="wifi" and .phase=="ready" and .interface=="wlan0" and .ipv4_mode=="dhcp"' "$temp/state/wifi-status.json" >/dev/null
grep -Fq -- '--interface if!wlan0' "$temp/curl.log"
# A Wi-Fi change with the offline files asks the source before it joins the new
# network, over the routes in use; the check after it asks through Wi-Fi, and a
# box that had internet must have it there too.
rm -f "$temp/curl.calls"
wireless YOUEYE_NETWORK_RUN=change YOUEYE_OFFLINE_BUNDLES="$temp/offline/bundle.json"
test "$(wc -l < "$temp/curl.calls")" = 2
if sed -n 1p "$temp/curl.calls" | grep -Fq -- '--interface'; then exit 1; fi
sed -n 2p "$temp/curl.calls" | grep -Fq -- '--interface if!wlan0'
rm -f "$temp/curl.calls"
if wireless YOUEYE_NETWORK_RUN=change YOUEYE_OFFLINE_BUNDLES="$temp/offline/bundle.json" YOUEYE_NETWORK_MAX_ATTEMPTS=2 FAKE_SOURCE_FAIL_AFTER=1; then
    echo 'offline files kept a Wi-Fi change that lost the internet' >&2
    exit 1
fi
jq -e '.kind=="wifi" and .phase=="needs_attention" and .error_code=="source_unavailable"' "$temp/state/wifi-status.json" >/dev/null
wireless
if grep -q fixture-secret "$temp/state/wifi-status.json" "$temp/curl.log"; then exit 1; fi
cmp "$temp/wired-profile" "$temp/state/network-profile.json"
cmp "$temp/wired-status" "$temp/state/network-status.json"
cmp "$temp/expected.network" "$temp/network/20-youeye.network"
run_network YOUEYE_WIFI_MARKER="$temp/absent"
jq -e '.kind=="ethernet" and .phase=="ready"' "$temp/state/network-status.json" >/dev/null

# Whichever wired port has the cable. This box has three ports, eno1 to eno3;
# a port has an address only while the network file names it, its cable is in
# (its carrier) and a router answers there (dhcp-<port>).
box="$temp/box"
mkdir -p "$box/bin" "$box/state" "$box/network" "$box/run"
for port in eno1 eno2 eno3; do mkdir -p "$box/sys/$port"; printf '0\n' > "$box/sys/$port/carrier"; done
cat > "$box/bin/ip" <<'EOF'
#!/bin/sh
port=${*##* }
addressed() {
  grep -Fqx "Name=$port" "$BOX/network/20-youeye.network" && [ "$(cat "$BOX/sys/$port/carrier")" = 1 ] && [ -e "$BOX/dhcp-$port" ]
}
case "$*" in
  "-j link show") printf '[{"ifname":"lo"},{"ifname":"eno1","address":"02:00:00:00:00:01"},{"ifname":"eno2","address":"02:00:00:00:00:02"},{"ifname":"eno3","address":"02:00:00:00:00:03"}]\n' ;;
  "-4 -j addr show dev "*) if addressed; then printf '[{"addr_info":[{"scope":"global","local":"192.0.2.10"}]}]\n'; else echo '[]'; fi ;;
  "-4 route show default dev "*) if addressed; then echo "default via 192.0.2.1 dev $port"; fi ;;
  *) exit 1 ;;
esac
EOF
cat > "$box/bin/networkctl" <<'EOF'
#!/bin/sh
case "$1" in
  --json=short) printf '{"NetworkFile":"%s"}\n' "$BOX/network/20-youeye.network" ;;
  *) printf '%s\n' "$*" >> "$BOX/networkctl.log" ;;
esac
EOF
chmod +x "$box/bin/"*
cp "$temp/state/release-policy.json" "$box/state/"
automatic() { printf '%s\n' '{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"dhcp"}}' > "$box/state/network-profile.json"; }
box_network() {
    rm -f "$box/networkctl.log"
    env BOX="$box" \
        YOUEYE_NETWORK_PROFILE="$box/state/network-profile.json" YOUEYE_RELEASE_POLICY="$box/state/release-policy.json" \
        YOUEYE_NETWORK_FILE="$box/network/20-youeye.network" YOUEYE_NETWORK_STATUS="$box/state/network-status.json" \
        YOUEYE_NETWORK_LAST_GOOD="$box/state/network-last-good.network" \
        YOUEYE_NETWORK_LAST_GOOD_PROFILE="$box/state/network-last-good-profile.json" \
        YOUEYE_NETWORK_ANY_PORT="$box/state/wired-any-port" YOUEYE_NETWORK_SPARE_FILE="$box/run/30-youeye-spare.network" \
        YOUEYE_NETWORK_SYSFS="$box/sys" YOUEYE_NETWORK_PORT_SECONDS=1 YOUEYE_NETWORK_RETRY_SECONDS=0 YOUEYE_NETWORK_MAX_ATTEMPTS=1 \
        YOUEYE_OFFLINE_BUNDLES="$temp/no-offline/bundle.json" \
        IP_BIN="$box/bin/ip" NETWORKCTL_BIN="$box/bin/networkctl" SYSTEMCTL_BIN=true \
        GETENT_BIN="$temp/bin/getent" CURL_BIN="$temp/bin/curl" FAKE_CURL_LOG="$temp/curl.log" FAKE_CURL_CALLS="$temp/curl.calls" \
        "$@" "$script"
}
used_port() { sed -n 's/^Name=//p' "$box/network/20-youeye.network"; }
plug() { printf '1\n' > "$box/sys/$1/carrier"; }
unplug() { printf '0\n' > "$box/sys/$1/carrier"; }
fail_box() { echo "$1" >&2; cat "$box/state/network-status.json" "$box/network/20-youeye.network" >&2; exit 1; }
automatic

# Without the marker the first port is used, wherever the cable is, and no
# other port is touched.
plug eno2; touch "$box/dhcp-eno2"
if box_network YOUEYE_NETWORK_RUN=wait; then fail_box 'a box with a chosen port went to another one'; fi
test "$(used_port)" = eno1
test ! -e "$box/run/30-youeye-spare.network"
jq -e '.error_code == "link_down"' "$box/state/network-status.json" >/dev/null
test "$(box_network YOUEYE_NETWORK_RUN=port)" = ''
test "$(used_port)" = eno1

# With it, the port with the cable is used and the others only switched on.
touch "$box/state/wired-any-port"
box_network YOUEYE_NETWORK_RUN=wait
test "$(used_port)" = eno2 || fail_box 'the port with the cable was not chosen'
jq -e '.phase == "ready" and .interface == "eno2"' "$box/state/network-status.json" >/dev/null
grep -Fqx 'DHCP=no' "$box/run/30-youeye-spare.network"
grep -Fqx 'Name=en* eth*' "$box/run/30-youeye-spare.network"
grep -Fqx 'reconfigure eno1' "$box/networkctl.log"
# Looking again leaves the applied setting alone.
box_network YOUEYE_NETWORK_RUN=wait
test ! -e "$box/networkctl.log" || fail_box 'a second look applied the same setting again'
# Two cables: the port in use stays, and only it is named.
plug eno1; touch "$box/dhcp-eno1"
box_network YOUEYE_NETWORK_RUN=wait
test "$(used_port)" = eno2 || fail_box 'a second cable moved the box'
# The cable moves; a port with a link but no router is passed over.
unplug eno2; rm "$box/dhcp-eno1"; plug eno3; touch "$box/dhcp-eno3"
box_network YOUEYE_NETWORK_RUN=wait
test "$(used_port)" = eno3 || fail_box 'a port without a router stopped the search'
# No port gives an address: said as such, and the box stays where it was.
rm "$box/dhcp-eno3"
status=0
box_network YOUEYE_NETWORK_RUN=wait || status=$?
test "$status" = 3 || fail_box 'no address did not end as "not yet"'
test "$(used_port)" = eno3
jq -e '.error_code == "address_unavailable"' "$box/state/network-status.json" >/dev/null

# An installed box whose cable was moved: only the port changes, nothing is
# asked of the internet, and without an address there the old port stays set.
touch "$box/dhcp-eno3"
box_network YOUEYE_NETWORK_RUN=wait
unplug eno3; plug eno1
if box_network YOUEYE_NETWORK_RUN=port > /dev/null; then fail_box 'a port without an address was kept'; fi
test "$(used_port)" = eno3 || fail_box 'the port in use was lost'
touch "$box/dhcp-eno1"
rm -f "$temp/curl.calls"
test "$(box_network YOUEYE_NETWORK_RUN=port)" = eno1
test "$(used_port)" = eno1
test ! -e "$temp/curl.calls"
jq -e '.phase == "ready" and .interface == "eno1"' "$box/state/network-status.json" >/dev/null
cmp -s "$box/network/20-youeye.network" "$box/state/network-last-good.network"
test ! -e "$box/network/20-youeye.network.previous"
# On Wi-Fi the wired ports are left alone.
unplug eno1; plug eno2
printf '{}\n' > "$box/state/wifi.json"
test "$(box_network YOUEYE_NETWORK_RUN=port)" = ''
test "$(used_port)" = eno1
rm "$box/state/wifi.json"

# A chosen port or a fixed address ends it, marker or not.
printf '%s\n' '{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","adapter_mac":"02:00:00:00:00:01","ipv4":{"mode":"dhcp"}}' > "$box/state/network-profile.json"
if box_network YOUEYE_NETWORK_RUN=wait; then fail_box 'a chosen port moved'; fi
grep -Fqx 'MACAddress=02:00:00:00:00:01' "$box/network/20-youeye.network"
test "$(box_network YOUEYE_NETWORK_RUN=port)" = ''
# A network change back to an automatic address finds the cable too.
automatic
box_network YOUEYE_NETWORK_RUN=change
test "$(used_port)" = eno2

# The first start's looks: one each, what was found stays readable, and
# nothing is put back.
unplug eno2
if box_network YOUEYE_NETWORK_RUN=wait YOUEYE_NETWORK_MAX_ATTEMPTS=6 YOUEYE_NETWORK_RETRY_SECONDS=30; then exit 1; fi
jq -e '.phase == "needs_attention" and .error_code == "link_down" and .detail == "The adapter has no link"' "$box/state/network-status.json" >/dev/null
cp -p "$box/state/network-status.json" "$box/status.before"
if box_network YOUEYE_NETWORK_RUN=wait; then exit 1; fi
test "$box/status.before" -ot "$box/state/network-status.json" && fail_box 'the same finding was written again'
plug eno2
box_network YOUEYE_NETWORK_RUN=wait
# With an offline installer's files a cable and an address are enough.
if box_network YOUEYE_NETWORK_RUN=wait FAKE_DNS_FAIL=1; then exit 1; fi
jq -e '.error_code == "dns_unavailable"' "$box/state/network-status.json" >/dev/null
box_network YOUEYE_NETWORK_RUN=wait FAKE_DNS_FAIL=1 YOUEYE_OFFLINE_BUNDLES="$temp/offline/bundle.json"
jq -e '.phase == "ready" and .internet == false' "$box/state/network-status.json" >/dev/null

echo 'youeye-bootstrap-network tests passed'
