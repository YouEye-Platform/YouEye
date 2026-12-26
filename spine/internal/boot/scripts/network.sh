#!/bin/sh
set -eu

kind=ethernet
profile=${YOUEYE_NETWORK_PROFILE:-/var/lib/youeye-state/bootstrap/network-profile.json}
release_policy=${YOUEYE_RELEASE_POLICY:-/var/lib/youeye-state/bootstrap/release-policy.json}
network_file=${YOUEYE_NETWORK_FILE:-/etc/systemd/network/20-youeye.network}
status_file=${YOUEYE_NETWORK_STATUS:-/var/lib/youeye-state/bootstrap/network-status.json}
last_good=${YOUEYE_NETWORK_LAST_GOOD:-/var/lib/youeye-state/bootstrap/network-last-good.network}
last_good_profile=${YOUEYE_NETWORK_LAST_GOOD_PROFILE:-/var/lib/youeye-state/bootstrap/network-last-good-profile.json}
ip_bin=${IP_BIN:-ip}
networkctl_bin=${NETWORKCTL_BIN:-networkctl}
systemctl_bin=${SYSTEMCTL_BIN:-systemctl}
getent_bin=${GETENT_BIN:-getent}
resolvectl_bin=${RESOLVECTL_BIN:-resolvectl}
curl_bin=${CURL_BIN:-curl}
date_bin=${DATE_BIN:-date}
max_attempts=${YOUEYE_NETWORK_MAX_ATTEMPTS:-6}
# An offline installer's files (on State until first deployment moves them to
# Data): with them, a box sets itself up with no internet.
offline_bundles=${YOUEYE_OFFLINE_BUNDLES:-/var/lib/youeye/offline/bundle.json /var/lib/youeye-state/offline/bundle.json}
base_delay=${YOUEYE_NETWORK_RETRY_SECONDS:-5}
# Who runs this step: "change", a network change in Settings (to check the new
# setting, or the previous one it puts back); "wait", the first start, which
# looks again and again until the network is there, so one run is one look and
# leaves alone what is already applied; "port", Spine, when the network cable
# was moved to another port of an installed box (chooses the port and applies
# it, asks nothing of the internet). Otherwise a person ran it.
network_run=${YOUEYE_NETWORK_RUN:-}
# The box may use whichever wired port has the cable: written by the
# installer's own screens when nobody chose a port. It counts only while the
# saved profile is an automatic address with no port of its own.
any_port_marker=${YOUEYE_NETWORK_ANY_PORT:-/var/lib/youeye-state/bootstrap/wired-any-port}
spare_file=${YOUEYE_NETWORK_SPARE_FILE:-/run/systemd/network/30-youeye-spare.network}
port_seconds=${YOUEYE_NETWORK_PORT_SECONDS:-12}
sysfs=${YOUEYE_NETWORK_SYSFS:-/sys/class/net}
source_seconds=30
# The first start tells a network that is not there yet (3, with its code in
# the status) from a setting that can't work (1).
not_yet=1
if [ "$network_run" = wait ]; then source_seconds=10 not_yet=3; fi

case "$max_attempts:$base_delay:$port_seconds" in
    *[!0-9:]*) exit 2 ;;
esac
[ "$max_attempts" -ge 1 ] && [ "$max_attempts" -le 20 ] || exit 2

status_dir=$(dirname "$status_file")
network_dir=$(dirname "$network_file")
install -d -m 0700 "$status_dir"
install -d -m 0755 "$network_dir"

write_status() {
    phase=$1
    code=$2
    detail=$3
    attempt=$4
    percent=$5
    internet=${6:-true}
    # The first start looks every few seconds: what it found last stays
    # readable until a look finds something else.
    if [ "$network_run" = wait ] && [ "$phase" = checking ] && [ -s "$status_file" ]; then return 0; fi
    temp="${status_file}.tmp"
    jq -n \
        --arg kind "$kind" --arg phase "$phase" --arg code "$code" --arg detail "$detail" --arg internet "$internet" \
        --arg interface "${interface:-}" --arg mode "${mode:-}" \
        --arg updated_at "$($date_bin -u +%Y-%m-%dT%H:%M:%SZ)" \
        --argjson attempt "$attempt" --argjson percent "$percent" \
        '{schema:"youeye.bootstrap-network.v1",phase:$phase,interface:$interface,kind:$kind,ipv4_mode:$mode,attempt:$attempt,percent:$percent,updated_at:$updated_at}
         + if $code != "" then {error_code:$code,detail:$detail} else {} end
         + if $internet == "false" then {internet:false,detail:$detail} else {} end' > "$temp"
    chmod 0600 "$temp"
    mv -f "$temp" "$status_file"
    sync -f "$status_dir"
}

# One GET of the box's channel index proves the release source is reachable.
# It is a small file, never a release-listing API. The official public
# channels are served from releases.youeye.me.
release_source_url() {
    jq -r '
      if .repository == "https://github.com/YouEye-Platform/YouEye" and (.channel == "beta" or .channel == "stable") then
        "https://releases.youeye.me/v1/channels/" + .channel + ".json"
      else
        (.repository // "") + "/releases/download/channel-" + (.channel // "") + "/index.json"
      end
    ' "$release_policy"
}
source_index="${status_dir}/release-index.json"

# Prints the HTTP status of $source_url, or 000 when no HTTP response arrived.
# A Wi-Fi check asks through its own interface.
fetch_source_index() {
    set --
    if [ "$kind" = wifi ]; then set -- --interface "if!$interface" --ipv4; fi
    $curl_bin "$@" --silent --show-error --location --proto '=https' --tlsv1.2 --max-time "$source_seconds" \
        --write-out '%{http_code}' --output "${source_index}.tmp" "$source_url" 2>/dev/null || true
}

# Whether the fetch's HTTP status $1 reached the release source: its channel
# index, or a 403/429 (the release host answered but refused or rate-limited
# the request: the network itself works).
source_reached() {
    case "$1" in
        403|429) return 0 ;;
        200) jq -e '.schema == "youeye.channel.v1"' "${source_index}.tmp" >/dev/null 2>&1 ;;
        *) return 1 ;;
    esac
}

jq -e '
  .schema == "youeye.network-profile.v1" and .id == "primary" and .kind == "ethernet" and
  ((keys - ["schema","id","kind","adapter_mac","ipv4"]) | length == 0) and
  ((.adapter_mac // "") | type == "string") and
  ((.adapter_mac // "") == "" or ((.adapter_mac // "") | (. != "00:00:00:00:00:00" and test("^[0-9a-f][02468ace](:[0-9a-f]{2}){5}$")))) and
  (.ipv4 | type == "object") and
  if .ipv4.mode == "dhcp" then
    ((.ipv4 | keys) == ["mode"])
  elif .ipv4.mode == "static" then
    ((.ipv4 | keys | sort) == ["address","dns","gateway","mode"]) and
    (.ipv4.address | type == "string" and contains("/")) and
    (.ipv4.gateway | type == "string") and
    (.ipv4.dns | (type == "array" and length == 1 and (.[0] | type == "string")))
  else false end
' "$profile" >/dev/null || {
    interface=
    mode=
    write_status needs_attention invalid_profile "The saved wired network profile is invalid" 1 0
    exit 1
}

# With an offline installer's files, no internet is excused (a link and an
# address are enough): in first deployment and at boot always, so a box
# installed offline sets itself up from them, also when an earlier attempt had
# internet. In a network change only when the box does not reach the release
# source on the setting in use just before the change (an offline box can
# still change its address); a box that reaches it must reach it on the new
# setting too, or the change is undone as on any box. This one check runs
# before anything here applies the new setting (the Wi-Fi join below, the
# wired file further down); it asks over the routes in use ($kind is still
# ethernet: no Wi-Fi interface), as the question is whether the box has
# internet now, by any adapter.
offline=false
for bundle in $offline_bundles; do
    if [ -f "$bundle" ]; then offline=true; fi
done
if [ "$offline" = true ] && [ "$network_run" = change ]; then
    source_url=$(release_source_url 2>/dev/null) || source_url=
    case "$source_url" in
        https://*/*)
            if source_reached "$(fetch_source_index)"; then offline=false; fi
            rm -f "${source_index}.tmp" ;;
    esac
fi

# A box on Wi-Fi stays on it.
if [ "$network_run" = port ] && [ -e "$status_dir/wifi.json" ]; then exit 0; fi

if [ -e "${YOUEYE_WIFI_MARKER:-/usr/lib/youeye/wifi}" ]; then
    if [ -e "$status_dir/wifi.json" ]; then
        kind=wifi
        status_file="$status_dir/wifi-status.json"
        mode=dhcp
        write_status checking "" "" 1 10
    fi
    if ! interface=$("${YOUEYE_BIN:-/usr/local/bin/youeye}" network connect); then
        interface=
        write_status needs_attention wifi_failed "Could not join Wi-Fi. Check the password, signal and router." 1 10
        exit "$not_yet"
    fi
fi

if [ "$kind" = ethernet ]; then
mode=$(jq -r '.ipv4.mode' "$profile")
selector=$(jq -r '.adapter_mac // ""' "$profile")
wired_ports=$($ip_bin -j link show | jq -r --arg selector "$selector" '
  [.[] |
    select(.ifname != "lo") |
    select((.ifname | test("^(wl|yeapp|incusbr|lxdbr|docker|virbr|veth|br-|fwbr|tap|tun)")) | not) |
    select((.link_type // "ether") != "bridge") |
    select($selector == "" or ((.address // "") | ascii_downcase) == $selector) |
    .ifname] | sort | .[]
' | while IFS= read -r name; do
    dev="$sysfs/$name"
    if [ ! -e "$dev/wireless" ] && [ ! -e "$dev/phy80211" ]; then
        printf '%s\n' "$name"
    fi
done)
interface=$(printf '%s\n' "$wired_ports" | head -n 1)
any_port=false
if [ -e "$any_port_marker" ] && [ "$mode" = dhcp ] && [ -z "$selector" ]; then any_port=true; fi
# A fixed address asked for without a port, on a box that may use any of them.
any_port_fixed=false
if [ -e "$any_port_marker" ] && [ "$mode" = static ] && [ -z "$selector" ] && [ "$network_run" = change ]; then any_port_fixed=true; fi
if [ "$network_run" = port ] && [ "$any_port" = false ]; then exit 0; fi
if [ -z "$interface" ]; then
    write_status needs_attention no_adapter "No supported wired Ethernet adapter was found" 1 0
    exit "$not_yet"
fi

candidate="${network_file}.candidate"
backup="${network_file}.previous"
rm -f "$candidate" "$backup"
if [ -e "$network_file" ]; then
    cp -p "$network_file" "$backup"
fi

keep_last_good() {
    cp -p "$network_file" "${last_good}.tmp"
    chmod 0600 "${last_good}.tmp"
    mv -f "${last_good}.tmp" "$last_good"
    cp -p "$profile" "${last_good_profile}.tmp"
    chmod 0600 "${last_good_profile}.tmp"
    mv -f "${last_good_profile}.tmp" "$last_good_profile"
    rm -f "$backup"
}

port_linked() {
    [ "$(cat "$sysfs/$1/carrier" 2>/dev/null || true)" = 1 ]
}

port_addressed() {
    $ip_bin -4 -j addr show dev "$1" 2>/dev/null | jq -e 'any(.[].addr_info[]?; .scope == "global" and .local != "")' >/dev/null 2>&1
}

# A port's hardware address, when the profile can name the port by it.
port_address() {
    $ip_bin -j link show | jq -r --arg name "$1" '.[] | select(.ifname == $name) | (.address // "") | ascii_downcase |
        select(. != "00:00:00:00:00:00" and test("^[0-9a-f][02468ace](:[0-9a-f]{2}){5}$"))'
}

# Writes the network file for $interface and makes systemd-networkd use it.
# The first start leaves a setting that is already applied alone, so looking
# again never takes the address away.
apply_network_file() {
network_match="Name=$interface"
if [ -n "$selector" ]; then
    network_match="MACAddress=$selector"
fi
if [ "$mode" = static ]; then
    address=$(jq -r '.ipv4.address' "$profile")
    gateway=$(jq -r '.ipv4.gateway' "$profile")
    dns=$(jq -r '.ipv4.dns[0]' "$profile")
    cat > "$candidate" <<EOF
[Match]
$network_match

[Network]
Gateway=$gateway
DNS=$dns
IPv6AcceptRA=no
LinkLocalAddressing=no

# Address conflict detection (RFC 5227): a fixed address another device
# already uses is not configured, so the check fails with address_unavailable
# instead of the box taking the other device's address.
[Address]
Address=$address
DuplicateAddressDetection=ipv4
EOF
else
    cat > "$candidate" <<EOF
[Match]
$network_match

[Network]
DHCP=ipv4
IPv6AcceptRA=no
LinkLocalAddressing=ipv4
EOF
fi
chmod 0644 "$candidate"
if [ "$network_run" = wait ] && cmp -s "$candidate" "$network_file" && [ "$($networkctl_bin --json=short status "$interface" 2>/dev/null | jq -r '.NetworkFile // ""' 2>/dev/null)" = "$network_file" ]; then
    rm -f "$candidate"
    return 0
fi
mv -f "$candidate" "$network_file"
$networkctl_bin reload
$networkctl_bin reconfigure "$interface"
applied=$interface
}

# The other ports are only switched on, without an address, so a cable in one
# of them is seen. Its name sorts after the box's own network file and the
# Wi-Fi's files, which win where they match.
write_spare_file() {
    spare="[Match]
Name=en* eth*

[Link]
ActivationPolicy=up
RequiredForOnline=no

[Network]
DHCP=no
LinkLocalAddressing=no
IPv6AcceptRA=no"
    if [ "$(cat "$spare_file" 2>/dev/null || true)" = "$spare" ]; then return 0; fi
    install -d -m 0755 "$(dirname "$spare_file")"
    printf '%s\n' "$spare" > "${spare_file}.tmp"
    chmod 0644 "${spare_file}.tmp"
    mv -f "${spare_file}.tmp" "$spare_file"
    $networkctl_bin reload
}

# Chooses the port: the one in use while its cable is in and it has an
# address, else the first with a cable that gets one. Only one port has an
# address at a time. Without any, the box stays on the port it had.
choose_port() {
    write_spare_file
    used=$(sed -n 's/^Name=//p' "$network_file" 2>/dev/null | head -n 1)
    if ! printf '%s\n' "$wired_ports" | grep -Fqx -- "${used:-.}"; then used=; fi
    if [ -n "$used" ]; then interface=$used; fi
    if [ -n "$used" ] && port_linked "$used" && port_addressed "$used"; then return 0; fi
    first=$interface
    linked=
    waited=0
    while :; do
        for port in $used $wired_ports; do
            case " $linked " in *" $port "*) continue ;; esac
            if port_linked "$port"; then linked="$linked $port"; fi
        done
        # Ports that were just switched on need a moment to see their cable.
        # The first start looks again by itself.
        if [ -n "$linked" ] || [ "$network_run" = wait ] || [ "$waited" -ge "$port_seconds" ]; then break; fi
        sleep 1
        waited=$((waited + 1))
    done
    if [ -z "$linked" ]; then return 0; fi
    before=$used
    for port in $linked; do
        interface=$port
        apply_network_file
        # The port left behind gives its address back.
        if [ -n "$before" ] && [ "$before" != "$port" ]; then $networkctl_bin reconfigure "$before" || true; fi
        before=$port
        waited=0
        while ! port_addressed "$port"; do
            if [ "$waited" -ge "$port_seconds" ] || ! port_linked "$port"; then break; fi
            sleep 1
            waited=$((waited + 1))
        done
        if port_addressed "$port"; then return 0; fi
    done
    interface=$first
    if ! port_linked "$first"; then interface=$(printf '%s\n' $linked | head -n 1); fi
    if [ "$before" != "$interface" ]; then
        apply_network_file
        $networkctl_bin reconfigure "$before" || true
    fi
}

# A fixed address belongs to one port: the one the network file names when it
# has a cable, else the first with one, else the named one. Its hardware address
# is saved in the profile before the check. Chosen here and not when the change
# is saved: on Wi-Fi the wired ports are off, and a port that is off can't tell
# whether a cable is in.
choose_fixed_port() {
    write_spare_file
    used=$(sed -n 's/^Name=//p' "$network_file" 2>/dev/null | head -n 1)
    if ! printf '%s\n' "$wired_ports" | grep -Fqx -- "${used:-.}"; then used=; fi
    linked=
    waited=0
    limit=$port_seconds
    while :; do
        if [ -n "$used" ] && port_linked "$used"; then linked=$used; break; fi
        first=
        for port in $wired_ports; do
            if port_linked "$port" && [ -n "$(port_address "$port")" ]; then first=$port; break; fi
        done
        # Ports just switched on see their cables one after the other: the
        # named one gets a moment more.
        if [ -n "$first" ] && [ -z "$linked" ] && [ "$limit" -gt $((waited + 4)) ]; then limit=$((waited + 4)); fi
        linked=$first
        if [ "$waited" -ge "$limit" ]; then break; fi
        sleep 1
        waited=$((waited + 1))
    done
    interface=${linked:-${used:-$interface}}
    selector=$(port_address "$interface")
    if [ -z "$selector" ]; then return 0; fi
    jq --arg mac "$selector" '.adapter_mac = $mac' "$profile" > "${profile}.tmp"
    chmod 0600 "${profile}.tmp"
    mv -f "${profile}.tmp" "$profile"
    sync -f "$(dirname "$profile")"
    # The port left behind gives its address back.
    if [ -n "$used" ] && [ "$used" != "$interface" ]; then
        apply_network_file
        $networkctl_bin reconfigure "$used" || true
    fi
}

applied=
if [ "$any_port" = true ]; then choose_port; fi
if [ "$any_port_fixed" = true ]; then choose_fixed_port; fi
if [ "$network_run" = port ]; then
    if port_linked "$interface" && port_addressed "$interface"; then
        keep_last_good
        if jq --arg interface "$interface" '.interface = $interface' "$status_file" > "${status_file}.tmp" 2>/dev/null; then
            chmod 0600 "${status_file}.tmp"
            mv -f "${status_file}.tmp" "$status_file"
        else
            rm -f "${status_file}.tmp"
        fi
        $systemctl_bin try-restart youeye-mdns.service >/dev/null 2>&1 || true
        printf '%s\n' "$interface"
        exit 0
    fi
    # No port gives an address: back to the port the box used, so its own
    # cable works again as soon as it is plugged in.
    if [ -n "$applied" ] && [ -e "$backup" ]; then
        mv -f "$backup" "$network_file"
        $networkctl_bin reload || true
        $networkctl_bin reconfigure "$applied" || true
    fi
    rm -f "$backup"
    exit 1
fi
if [ "$applied" != "$interface" ]; then apply_network_file; fi
fi

source_url=$(release_source_url)
case "$source_url" in
    https://*/*) ;;
    *) write_status needs_attention invalid_source "The selected release source is not a safe HTTPS repository" 1 0; exit 1 ;;
esac
source_host=$(printf '%s' "$source_url" | sed -E 's#^https://([^/:]+).*$#\1#')

# The network is ready: keep it as the last good one. $1 is false when the
# box has no internet but the offline installer's files excuse it (it sets
# itself up from them and updates once online).
network_ready() {
    if [ "$kind" = ethernet ]; then
    keep_last_good
    fi
    if [ "$1" = false ]; then
        write_status ready "" "No internet ($last_detail); YouEye sets itself up from the installer's files and updates once online" "$attempt" 100 false
    else
        write_status ready "" "" "$attempt" 100
    fi
    # youeye.local follows the adapter that now holds the default route.
    $systemctl_bin try-restart youeye-mdns.service >/dev/null 2>&1 || true
}

# The first start looks once and comes back; with an offline installer's files
# twice (below).
if [ "$network_run" = wait ]; then
    max_attempts=1
    if [ "$offline" = true ]; then max_attempts=2; fi
fi

last_code=unavailable
last_detail="Connectivity is not ready"
attempt=1
while [ "$attempt" -le "$max_attempts" ]; do
    write_status checking "" "" "$attempt" 10
    carrier=${YOUEYE_NETWORK_CARRIER:-$sysfs/$interface/carrier}
    if [ ! -r "$carrier" ] || [ "$(cat "$carrier" 2>/dev/null || true)" != 1 ]; then
        last_code=link_down
        last_detail="The adapter has no link"
    elif ! $ip_bin -4 -j addr show dev "$interface" | jq -e 'any(.[].addr_info[]?; .scope == "global" and .local != "")' >/dev/null; then
        last_code=address_unavailable
        last_detail="The adapter has no usable IPv4 address"
    elif ! $ip_bin -4 route show default dev "$interface" | grep -q '^default '; then
        last_code=route_unavailable
        last_detail="No IPv4 default route is available"
    elif [ "$kind" = wifi ] && ! "$resolvectl_bin" query -4 --cache=no --interface="$interface" -- "$source_host" >/dev/null 2>&1; then
        last_code=dns_unavailable
        last_detail="Wi-Fi DNS cannot resolve the selected release source"
    elif ! $getent_bin ahostsv4 "$source_host" >/dev/null 2>&1; then
        last_code=dns_unavailable
        last_detail="DNS cannot resolve the selected release source"
    elif [ "$($date_bin +%s)" -lt 1704067200 ]; then
        last_code=clock_unusable
        last_detail="The system clock is too old for HTTPS verification"
    elif http_status=$(fetch_source_index); [ "$http_status" = 000 ]; then
        last_code=source_unavailable
        last_detail="The selected HTTPS release source is unavailable"
    elif [ "$http_status" != 200 ] && [ "$http_status" != 403 ] && [ "$http_status" != 429 ]; then
        last_code=source_invalid
        last_detail="The selected release source has no channel index (HTTP $http_status)"
    elif [ "$http_status" = 200 ] && ! jq -e '.schema == "youeye.channel.v1"' "${source_index}.tmp" >/dev/null 2>&1; then
        last_code=source_invalid
        last_detail="The selected release source returned an invalid channel index"
    else
        # HTTP 403/429 means the release host answered but refused or
        # rate-limited the request: the network itself works.
        [ -s "${source_index}.tmp" ] || printf '{}\n' > "${source_index}.tmp"
        chmod 0600 "${source_index}.tmp"
        mv -f "${source_index}.tmp" "$source_index"
        network_ready true
        exit 0
    fi
    rm -f "${source_index}.tmp"
    # When the offline installer's files excuse no internet (above), a link and
    # an address are enough (asked twice, so a network still coming up gets its
    # chance).
    if [ "$offline" = true ] && [ "$attempt" -ge 2 ]; then
        case "$last_code" in
            route_unavailable|dns_unavailable|clock_unusable|source_unavailable|source_invalid)
                network_ready false
                exit 0 ;;
        esac
    fi
    if [ "$network_run" = wait ]; then
        case "$last_code" in link_down|address_unavailable) break ;; esac
    fi
    if [ "$attempt" -lt "$max_attempts" ]; then
        delay=$((base_delay * attempt))
        [ "$delay" -le 30 ] || delay=30
        sleep "$delay"
    fi
    attempt=$((attempt + 1))
done

if [ "$network_run" = wait ]; then
    # Nothing to put back: the setting is the only one the box has.
    rm -f "${network_file}.previous"
    if ! jq -e --arg code "$last_code" --arg interface "$interface" \
        '.phase == "needs_attention" and .error_code == $code and .interface == $interface' "$status_file" >/dev/null 2>&1; then
        write_status needs_attention "$last_code" "$last_detail" 1 10
    fi
    exit "$not_yet"
fi
if [ "$kind" = wifi ]; then
    write_status needs_attention "$last_code" "$last_detail" "$max_attempts" 10
    exit 1
fi
if [ -e "$backup" ]; then
    mv -f "$backup" "$network_file"
    $networkctl_bin reload || true
    $networkctl_bin reconfigure "$interface" || true
fi
if [ -s "$last_good_profile" ]; then
    cp -p "$last_good_profile" "${profile}.tmp"
    chmod 0600 "${profile}.tmp"
    mv -f "${profile}.tmp" "$profile"
fi
write_status needs_attention "$last_code" "$last_detail; the previous network configuration was restored where available" "$max_attempts" 10
exit 1
