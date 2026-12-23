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
# "change" when a network change in Settings runs this step (to check the new
# setting, or the previous one it puts back); otherwise it is first deployment
# or boot.
network_run=${YOUEYE_NETWORK_RUN:-}

case "$max_attempts:$base_delay" in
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
    $curl_bin "$@" --silent --show-error --location --proto '=https' --tlsv1.2 --max-time 30 \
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
        exit 1
    fi
fi

if [ "$kind" = ethernet ]; then
mode=$(jq -r '.ipv4.mode' "$profile")
selector=$(jq -r '.adapter_mac // ""' "$profile")
interface=$($ip_bin -j link show | jq -r --arg selector "$selector" '
  [.[] |
    select(.ifname != "lo") |
    select((.ifname | test("^(wl|incusbr|lxdbr|docker|virbr|veth|br-|fwbr|tap|tun)")) | not) |
    select((.link_type // "ether") != "bridge") |
    select($selector == "" or ((.address // "") | ascii_downcase) == $selector) |
    .ifname] | sort | .[]
' | while IFS= read -r name; do
    dev="${YOUEYE_NETWORK_SYSFS:-/sys/class/net}/$name"
    if [ ! -e "$dev/wireless" ] && [ ! -e "$dev/phy80211" ]; then
        printf '%s\n' "$name"
        break
    fi
done)
if [ -z "$interface" ]; then
    write_status needs_attention no_adapter "No supported wired Ethernet adapter was found" 1 0
    exit 1
fi

candidate="${network_file}.candidate"
backup="${network_file}.previous"
rm -f "$candidate" "$backup"
if [ -e "$network_file" ]; then
    cp -p "$network_file" "$backup"
fi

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
mv -f "$candidate" "$network_file"
$networkctl_bin reload
$networkctl_bin reconfigure "$interface"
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
    cp -p "$network_file" "${last_good}.tmp"
    chmod 0600 "${last_good}.tmp"
    mv -f "${last_good}.tmp" "$last_good"
    cp -p "$profile" "${last_good_profile}.tmp"
    chmod 0600 "${last_good_profile}.tmp"
    mv -f "${last_good_profile}.tmp" "$last_good_profile"
    rm -f "$backup"
    fi
    if [ "$1" = false ]; then
        write_status ready "" "No internet ($last_detail); YouEye sets itself up from the installer's files and updates once online" "$attempt" 100 false
    else
        write_status ready "" "" "$attempt" 100
    fi
    # youeye.local follows the adapter that now holds the default route.
    $systemctl_bin try-restart youeye-mdns.service >/dev/null 2>&1 || true
}

last_code=unavailable
last_detail="Connectivity is not ready"
attempt=1
while [ "$attempt" -le "$max_attempts" ]; do
    write_status checking "" "" "$attempt" 10
    carrier=${YOUEYE_NETWORK_CARRIER:-/sys/class/net/$interface/carrier}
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
    if [ "$attempt" -lt "$max_attempts" ]; then
        delay=$((base_delay * attempt))
        [ "$delay" -le 30 ] || delay=30
        sleep "$delay"
    fi
    attempt=$((attempt + 1))
done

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
