#!/bin/bash
set -euo pipefail

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
script="$root/appliance/scripts/youeye-incus-stop"
tmp=$(mktemp -d)
started=()
cleanup() {
    [ "${#started[@]}" -eq 0 ] || kill -KILL "${started[@]}" 2>/dev/null || true
    rm -rf "$tmp"
}
trap cleanup EXIT INT TERM

fail() {
    printf 'FAIL: %s\n' "$*" >&2
    exit 1
}

mkdir -p "$tmp/bin" "$tmp/proc"

# Fakes for what looks at the whole machine: the tests must never see, or signal, a process they did not start.
cat > "$tmp/bin/pgrep" <<'FAKE'
#!/bin/sh
# -P <monitor>: its children; -f <pattern>: the test's monitors, or its forklxc; --ns <init>: whether it is a database.
found=1
list=
case "$1 $2" in
"--ns "*) list=$(cat "$FAKE_DIR/database.$2" 2>/dev/null) ;;
"-P "*) list=$(cat "$FAKE_DIR/children.$2" 2>/dev/null) ;;
*'lxc monitor'*) list=$(cat "$FAKE_DIR/monitors" 2>/dev/null) ;;
*'incusd forklxc '*) list=$(cat "$FAKE_DIR/forklxc" 2>/dev/null) ;;
esac
for pid in $list; do
    kill -0 "$pid" 2>/dev/null && echo "$pid" && found=0
done
exit "$found"
FAKE
cat > "$tmp/bin/pkill" <<'FAKE'
#!/bin/sh
echo "pkill $*" >> "$FAKE_DIR/calls"
FAKE
cat > "$tmp/bin/systemctl" <<'FAKE'
#!/bin/sh
[ -e "$FAKE_DIR/incus-active" ]
FAKE
cat > "$tmp/bin/curl" <<'FAKE'
#!/bin/sh
case "$*" in
*/internal/ready) [ ! -e "$FAKE_DIR/starting" ] || exit 22; exit 0 ;;
esac
count=$(($(cat "$FAKE_DIR/curl.count" 2>/dev/null || echo 0) + 1))
echo "$count" > "$FAKE_DIR/curl.count"
[ "$count" -le "$(cat "$FAKE_DIR/operations")" ] || { echo '{"metadata":{}}'; exit 0; }
echo '{"metadata":{"running":["/1.0/operations/one"]}}'
FAKE
cat > "$tmp/bin/incusd" <<'FAKE'
#!/bin/sh
echo "incusd $*" >> "$FAKE_DIR/calls"
FAKE
chmod +x "$tmp"/bin/*

run() {
    PATH="$tmp/bin:$PATH" FAKE_DIR="$tmp" YOUEYE_PROC="$tmp/proc" YOUEYE_INCUSD="$tmp/bin/incusd" \
        YOUEYE_INCUS_STOP_INTERVAL="${interval:-0.05}" "$script" "$@" > "$tmp/stdout" 2> "$tmp/stderr"
}

# container <name> <signal its init ends on, or none> <SigBlk>: a monitor with an init below it, as Incus runs them.
# The init writes the signals it gets to <name>.got.
container() {
    local name=$1 signal=$2 blocked=$3 monitor init
    rm -f "$tmp/$name.pid" "$tmp/$name.got"
    bash -c '
        tmp=$1 name=$2 signal=$3
        (
            trap "echo PWR >> $tmp/$name.got; [ $signal != PWR ] || exit 0" PWR
            trap "echo RTMIN+3 >> $tmp/$name.got; [ $signal != RTMIN+3 ] || exit 0" RTMIN+3
            echo "$BASHPID" > "$tmp/$name.pid"
            while :; do sleep 0.02; done
        ) &
        wait
    ' monitor "$tmp" "$name" "$signal" 2>/dev/null &
    monitor=$!
    disown "$monitor"
    until [ -s "$tmp/$name.pid" ]; do sleep 0.01; done
    init=$(cat "$tmp/$name.pid")
    started+=("$monitor" "$init")
    echo "$monitor" >> "$tmp/monitors"
    echo "$init" > "$tmp/children.$monitor"
    mkdir -p "$tmp/proc/$monitor" "$tmp/proc/$init"
    printf '[lxc monitor] /var/lib/incus/containers %s\0' "$name" > "$tmp/proc/$monitor/cmdline"
    printf 'NSpid:\t%s\t1\nSigBlk:\t%s\n' "$init" "$blocked" > "$tmp/proc/$init/status"
}

running() {
    kill -0 "$1" 2>/dev/null
}

reset() {
    rm -f "$tmp"/monitors "$tmp"/children.* "$tmp"/database.* "$tmp"/starting "$tmp"/calls "$tmp"/curl.count "$tmp"/forklxc "$tmp"/incus-active
    echo 0 > "$tmp/operations"
}

# ask: nothing to ask when the daemon does not run; its stop must not fail the unit.
reset
run ask || fail "ask: failed without a daemon"
[ ! -e "$tmp/calls" ] || fail "ask: did something without a daemon: $(cat "$tmp/calls")"

# ask: a daemon that still starts instances is not asked: it could not see one stop.
reset
touch "$tmp/incus-active" "$tmp/starting"
run ask || fail "ask: failed while the daemon starts instances"
[ ! -e "$tmp/calls" ] || fail "ask: asked a daemon that still starts instances: $(cat "$tmp/calls")"
grep -q 'still starting apps' "$tmp/stdout" || fail "ask: did not say why: $(cat "$tmp/stdout")"

# ask: ends the connections' DHCP clients, lets a running operation end, then has the daemon stop every instance.
reset
touch "$tmp/incus-active"
echo 3 > "$tmp/operations"
run ask || fail "ask: $(cat "$tmp/stderr")"
[ "$(cat "$tmp/curl.count")" = 4 ] || fail "ask: asked for operations $(cat "$tmp/curl.count") times, want 4"
[ "$(sed -n '$p' "$tmp/calls")" = 'incusd shutdown --force' ] || fail "ask: $(cat "$tmp/calls")"
[ "$(sed -n 1p "$tmp/calls" | cut -c1-14)" = 'pkill -KILL -f' ] || fail "ask: $(cat "$tmp/calls")"

# The pattern of those clients: the two command lines YouEye starts, and nothing an app runs itself.
pattern=$(sed -n '1s/^pkill -KILL -f //p' "$tmp/calls")
nic_helper=$(grep -rhoE '[^ "'\''`]*/youeye-app-nic\.udhcpc' "$root/control-panel/src/lib" | sort -u | sed -n 1p)
[ -n "$nic_helper" ] || fail 'the Control Panel no longer uses youeye-app-nic.udhcpc: look at the pattern in youeye-incus-stop'
for line in "udhcpc -i eth-0123456789a -s $nic_helper -b" "/sbin/udhcpc -i eth-0123456789a -s $nic_helper" \
    'dhclient eth-0123456789a' '/usr/sbin/dhclient eth-0123456789a'; do
    printf '%s\n' "$line" | grep -Eq -- "$pattern" || fail "ask: would leave '$line' running"
done
for line in 'udhcpc -i eth0 -s /usr/share/udhcpc/default.script' 'dhclient eth0' \
    'sh -c udhcpc -i eth-0123456789a' 'postgres: checkpointer'; do
    if printf '%s\n' "$line" | grep -Eq -- "$pattern"; then fail "ask: would kill '$line'"; fi
done

# rest: nothing runs, nothing is said.
reset
run rest 5 || fail "rest: failed with nothing running"
[ ! -s "$tmp/stdout" ] || fail "rest: spoke with nothing running: $(cat "$tmp/stdout")"

# rest: each init gets the signal it stops on, and the script returns as soon as they have ended.
reset
container app-plain PWR 0000000000000000
container app-systemd RTMIN+3 7be3c0fe28014a03
before=$SECONDS
run rest 20 || fail "rest: $(cat "$tmp/stderr")"
[ $((SECONDS - before)) -lt 10 ] || fail "rest: went on after every container had stopped"
[ "$(sort -u "$tmp/app-plain.got")" = PWR ] || fail "rest: app-plain got $(cat "$tmp/app-plain.got")"
[ "$(sort -u "$tmp/app-systemd.got")" = RTMIN+3 ] || fail "rest: app-systemd got $(cat "$tmp/app-systemd.got")"
grep -qx 'youeye-incus-stop: stopping the containers Incus left running: 2' "$tmp/stdout" || fail "rest: $(cat "$tmp/stdout")"
grep -Eqx 'youeye-incus-stop: done after [0-9]+ s' "$tmp/stdout" || fail "rest: $(cat "$tmp/stdout")"
if grep -q killed "$tmp/stdout"; then fail "rest: killed a container that stopped: $(cat "$tmp/stdout")"; fi

# rest: a container that does not stop is asked again, then killed ten seconds before the limit, by name; a database
# gets those ten seconds, to end once its clients are gone.
reset
container app-stuck none 0000000000000000
stuck=("${started[@]: -2}")
container app-stuck-postgres none 0000000000000000
database=("${started[@]: -2}")
echo "${database[1]}" > "$tmp/database.${database[1]}"
interval=0.1 run rest 12 &
rest=$!
for _ in $(seq 90); do running "${stuck[0]}" || running "${stuck[1]}" || break; sleep 0.1; done
if running "${stuck[0]}" || running "${stuck[1]}"; then fail "rest: left a stuck container running"; fi
running "${database[1]}" || fail "rest: killed a database with the apps"
# It ends by itself now.
kill -KILL "${database[1]}"
wait "$rest" || fail "rest: $(cat "$tmp/stderr")"
if running "${stuck[0]}" || running "${stuck[1]}"; then fail "rest: left a stuck container running"; fi
[ "$(wc -l < "$tmp/app-stuck.got")" -ge 2 ] || fail "rest: asked a container only once"
grep -qx 'youeye-incus-stop: did not stop within [0-9]* s, killed: app-stuck' "$tmp/stdout" || fail "rest: $(cat "$tmp/stdout")"

[ "$(grep -c killed "$tmp/stdout")" = 1 ] || fail "rest: $(cat "$tmp/stdout")"

# rest: at the limit a database goes too.
reset
container app-stuck-postgres none 0000000000000000
database=("${started[@]: -2}")
echo "${database[1]}" > "$tmp/database.${database[1]}"
interval=0.1 run rest 2 || fail "rest: $(cat "$tmp/stderr")"
sleep 0.2
if running "${database[0]}" || running "${database[1]}"; then fail "rest: went past its limit"; fi

# rest: a container that is still being started is waited for, and its start ended at the limit.
reset
sleep 60 &
forklxc=$!
disown "$forklxc"
started+=("$forklxc")
echo "$forklxc" > "$tmp/forklxc"
before=$SECONDS
run rest 2 || fail "rest: $(cat "$tmp/stderr")"
[ $((SECONDS - before)) -ge 1 ] || fail "rest: did not wait for a container being started"
grep -Fqx 'pkill -KILL -f ^[^ ]*incusd forklxc ' "$tmp/calls" || fail "rest: left a start running: $(cat "$tmp/calls")"

# rest: a monitor whose container has ended holds nothing: it goes after a few rounds, long before the limit.
reset
sleep 60 &
monitor=$!
disown "$monitor"
started+=("$monitor")
echo "$monitor" > "$tmp/monitors"
before=$SECONDS
run rest 30 || fail "rest: $(cat "$tmp/stderr")"
[ $((SECONDS - before)) -lt 10 ] || fail "rest: waited for a monitor without a container"
if running "$monitor"; then fail "rest: left a monitor without a container"; fi

# Wrong use is refused.
for args in "" "ask 1" "rest" "rest x" "rest 1 2" "other"; do
    # shellcheck disable=SC2086
    if run $args; then fail "usage: '$args' was accepted"; fi
done

# The build machine holds the script to its units: the limit it is given ends before systemd's.
units="$root/appliance/systemd"
limit=$(sed -n 's/^ExecStop=.* rest \([0-9]*\)$/\1/p' "$units/youeye-incus-stop.service")
unit_limit=$(sed -n 's/^TimeoutStopSec=\([0-9]*\)s$/\1/p' "$units/youeye-incus-stop.service")
[ "$limit" -lt "$unit_limit" ] || fail "systemd would end youeye-incus-stop ($unit_limit s) before its own limit ($limit s)"

printf 'youeye-incus-stop tests passed\n'
