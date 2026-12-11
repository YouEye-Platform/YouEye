#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
script="$root/appliance/scripts/youeye-incus-wait"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

fail() {
    printf 'FAIL: %s\n' "$*" >&2
    exit 1
}

# A fake curl: answers a path once its file says "ok", after counting the probe.
mkdir -p "$tmp/bin"
cat > "$tmp/bin/curl" <<'FAKE'
#!/bin/sh
url=
socket=
while [ "$#" -gt 0 ]; do
    case "$1" in
    --unix-socket) socket=$2; shift 2 ;;
    --max-time | --output) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
    esac
done
[ "$socket" = "$FAKE_DIR/unix.socket" ] || exit 7
case "$url" in
http://incus/1.0) file=answering ;;
http://incus/internal/ready) file=ready ;;
*) exit 22 ;;
esac
count=$(cat "$FAKE_DIR/$file.count" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$FAKE_DIR/$file.count"
after=$(cat "$FAKE_DIR/$file.after" 2>/dev/null || echo 1000000)
[ "$count" -ge "$after" ] || exit 22
FAKE
chmod +x "$tmp/bin/curl"

run() {
    rm -f "$tmp"/*.count
    PATH="$tmp/bin:$PATH" FAKE_DIR="$tmp" YOUEYE_INCUS_SOCKET="$tmp/unix.socket" YOUEYE_INCUS_WAIT_INTERVAL=0.01 \
        "$script" "$@" > "$tmp/stdout" 2> "$tmp/stderr"
}

# answering: returns once the API answers, without waiting for readiness.
echo 3 > "$tmp/answering.after"
rm -f "$tmp/ready.after"
run answering 60 || fail "answering: an answering daemon was not accepted"
[ "$(cat "$tmp/answering.count")" = 3 ] || fail "answering: probed $(cat "$tmp/answering.count") times, want 3"
[ ! -e "$tmp/ready.count" ] || fail "answering: waited for readiness"
grep -q '^youeye-incus-wait: the Incus daemon answered after [0-9][0-9]* s$' "$tmp/stdout" \
    || fail "answering: no line saying how long the wait took: $(cat "$tmp/stdout")"

# answering: a daemon that never answers fails after the bound, and only after it (a second at least, about 100
# probes 0.01 s apart).
rm -f "$tmp/answering.after"
if run answering 2; then
    fail "answering: a silent daemon was accepted"
fi
grep -q 'did not answer within 2 s' "$tmp/stderr" || fail "answering: no reason given: $(cat "$tmp/stderr")"
[ "$(cat "$tmp/answering.count")" -ge 20 ] || fail "answering: gave up after $(cat "$tmp/answering.count") probes"

# Wrong use is refused.
for args in "" "answering" "answering x" "answering 1 2" "ready" "other"; do
    # shellcheck disable=SC2086
    if run $args; then
        fail "usage: '$args' was accepted"
    fi
done

printf 'youeye-incus-wait tests passed\n'
