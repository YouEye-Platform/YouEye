#!/bin/bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
script="$(cd -- "$(dirname -- "$0")" && pwd)/bless.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

mkdir -p "$tmp/bin" "$tmp/empty-efivars"
printf 'test-boot-id\n' > "$tmp/boot-id"
: > "$tmp/first-deploy-complete"

cat > "$tmp/bin/youeye" <<'EOF'
#!/bin/sh
set -eu
if [ "$*" = "update system check-commit" ]; then
    [ "${FAIL_CORE_GATE:-0}" = 0 ]
    exit
fi
if [ "$*" = "appliance commit-healthy-slot" ]; then
    printf 'commit\n' >> "$CALL_LOG"
    if [ "${FAIL_COMMIT:-0}" = 1 ]; then
        exit 1
    fi
    exit 0
fi
if [ "$*" = "update system reconcile --json" ]; then
    printf 'reconcile\n' >> "$CALL_LOG"
    if [ "${UPDATE_TRIAL:-0}" = 1 ]; then
        printf '{"status":{"state":"trial"},"reboot_required":false}\n'
    else
        printf '{"status":{"state":"healthy"},"reboot_required":false}\n'
    fi
    exit 0
fi
if [ "$*" = "update system reconcile --health-failed --json" ]; then
    printf 'reconcile-failed\n' >> "$CALL_LOG"
    if [ "${UPDATE_TRIAL:-0}" = 1 ]; then
        printf '{"reboot_required":true}\n'
    else
        printf '{"reboot_required":false}\n'
    fi
    exit 0
fi
if [ "$*" = "update system mark-healthy --json" ]; then
    printf 'mark-healthy\n' >> "$CALL_LOG"
    printf '{"state":"healthy"}\n'
    exit 0
fi
printf 'health\n' >> "$CALL_LOG"
if [ "${FAIL_HEALTH:-0}" = 1 ]; then
    exit 1
fi
printf '{"status":"healthy"}\n'
EOF
cat > "$tmp/bin/systemctl" <<'EOF'
#!/bin/sh
set -eu
[ "$*" = "--no-block reboot" ]
printf 'reboot\n' >> "$CALL_LOG"
EOF
cat > "$tmp/bin/systemd-bless-boot" <<'EOF'
#!/bin/sh
set -eu
[ "$1" = good ]
printf 'bless\n' >> "$CALL_LOG"
if [ "${FAIL_BLESS:-0}" = 1 ]; then
    exit 1
fi
EOF
# bootctl keeps its own log: it is not a step of the bless.
cat > "$tmp/bin/bootctl" <<'EOF'
#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$CALL_LOG.menu"
[ "${FAIL_BOOTCTL:-0}" = 0 ]
: > "$EFIVARS/LoaderConfigTimeout-4a67b082-0a4c-41cf-b6c7-440b29bb8c4f"
EOF
chmod 0755 "$tmp/bin/youeye" "$tmp/bin/systemd-bless-boot" "$tmp/bin/systemctl" "$tmp/bin/bootctl"

run_bless() {
    YOUEYE_EFIVARS_DIR="$1" \
    YOUEYE_STATE_DIR="$2" \
    YOUEYE_BIN="$tmp/bin/youeye" \
    YOUEYE_BLESS_BOOT_BIN="$tmp/bin/systemd-bless-boot" \
	YOUEYE_BOOT_ID_FILE="$tmp/boot-id" \
	YOUEYE_FIRST_DEPLOY_COMPLETE="${9:-$tmp/first-deploy-complete}" \
	YOUEYE_REBOOT_BIN="$tmp/bin/systemctl" \
	YOUEYE_BOOTCTL_BIN="$tmp/bin/bootctl" \
	EFIVARS="$1" \
    CALL_LOG="$3" \
    FAIL_HEALTH="${4:-0}" \
    FAIL_BLESS="${5:-0}" \
	FAIL_COMMIT="${6:-0}" \
	UPDATE_TRIAL="${7:-0}" \
	YOUEYE_UPDATE_HEALTH_GRACE_ATTEMPTS="${8:-24}" YOUEYE_BLESS_HEALTH_WAIT_SECONDS="${YOUEYE_BLESS_HEALTH_WAIT_SECONDS:-0}" YOUEYE_BLESS_TRIAL_HEALTH_WAIT_SECONDS=0 \
		"$script"
}

if run_bless "$tmp/empty-efivars" "$tmp/incomplete-state" "$tmp/incomplete-calls" 0 0 0 0 24 "$tmp/missing-first-deploy"; then
	printf 'FAIL: incomplete first deployment was blessed\n' >&2
	exit 1
fi
test ! -s "$tmp/incomplete-calls"

run_bless "$tmp/empty-efivars" "$tmp/uncounted-state" "$tmp/uncounted-calls"
test "$(cat "$tmp/uncounted-calls")" = "$(printf 'reconcile\nhealth\ncommit\nmark-healthy\nhealth')"
jq -e '.status == "healthy" and .boot_id == "test-boot-id"' \
    "$tmp/uncounted-state/last-bless.json" >/dev/null
test ! -e "$tmp/uncounted-state/pending-bless.json"

if run_bless "$tmp/empty-efivars" "$tmp/uncounted-health-failed-state" \
    "$tmp/uncounted-health-failed-calls" 1; then
    printf 'FAIL: uncounted boot health failure was accepted\n' >&2
    exit 1
fi
test "$(cat "$tmp/uncounted-health-failed-calls")" = "$(printf 'reconcile\nhealth\nreconcile-failed')"
test ! -e "$tmp/uncounted-health-failed-state/last-bless.json"

if run_bless "$tmp/empty-efivars" "$tmp/uncounted-commit-retry-state" \
    "$tmp/uncounted-commit-retry-calls" 0 0 1; then
    printf 'FAIL: uncounted slot commit failure was accepted\n' >&2
    exit 1
fi
test "$(cat "$tmp/uncounted-commit-retry-calls")" = "$(printf 'reconcile\nhealth\ncommit')"
test ! -e "$tmp/uncounted-commit-retry-state/last-bless.json"
run_bless "$tmp/empty-efivars" "$tmp/uncounted-commit-retry-state" \
    "$tmp/uncounted-commit-retry-calls"
test "$(cat "$tmp/uncounted-commit-retry-calls")" = \
	"$(printf 'reconcile\nhealth\ncommit\nreconcile\nhealth\ncommit\nmark-healthy\nhealth')"
jq -e '.status == "healthy" and .boot_id == "test-boot-id"' \
    "$tmp/uncounted-commit-retry-state/last-bless.json" >/dev/null

mkdir -p "$tmp/counted-efivars"
: > "$tmp/counted-efivars/LoaderBootCountPath-test"
run_bless "$tmp/counted-efivars" "$tmp/healthy-state" "$tmp/healthy-calls"
test "$(cat "$tmp/healthy-calls")" = "$(printf 'reconcile\nhealth\nbless\ncommit\nmark-healthy\nhealth')"
jq -e '.status == "healthy"' "$tmp/healthy-state/last-bless-health.json" >/dev/null
jq -e '.schema == "youeye.appliance.boot-bless.v1" and .boot_id == "test-boot-id" and .status == "healthy"' \
    "$tmp/healthy-state/last-bless.json" >/dev/null

if run_bless "$tmp/counted-efivars" "$tmp/failed-state" "$tmp/failed-calls" 1; then
    printf 'FAIL: health failure was accepted\n' >&2
    exit 1
fi
test "$(cat "$tmp/failed-calls")" = "$(printf 'reconcile\nhealth\nreconcile-failed')"
test ! -e "$tmp/failed-state/last-bless.json"
test ! -e "$tmp/failed-state/pending-bless.json"

if run_bless "$tmp/counted-efivars" "$tmp/failed-bless-state" "$tmp/failed-bless-calls" 0 1; then
    printf 'FAIL: systemd blessing failure was accepted\n' >&2
    exit 1
fi
test "$(cat "$tmp/failed-bless-calls")" = "$(printf 'reconcile\nhealth\nbless')"
jq -e '.status == "healthy"' "$tmp/failed-bless-state/last-bless-health.json" >/dev/null
test ! -e "$tmp/failed-bless-state/last-bless.json"
jq -e '.status == "validated"' "$tmp/failed-bless-state/pending-bless.json" >/dev/null

if run_bless "$tmp/counted-efivars" "$tmp/retry-state" "$tmp/retry-calls" 0 0 1; then
    printf 'FAIL: slot commit failure was accepted\n' >&2
    exit 1
fi
test "$(cat "$tmp/retry-calls")" = "$(printf 'reconcile\nhealth\nbless\ncommit')"
jq -e '.status == "validated"' "$tmp/retry-state/pending-bless.json" >/dev/null
rm "$tmp/counted-efivars/LoaderBootCountPath-test"
run_bless "$tmp/counted-efivars" "$tmp/retry-state" "$tmp/retry-calls"
test "$(cat "$tmp/retry-calls")" = "$(printf 'reconcile\nhealth\nbless\ncommit\nreconcile\ncommit\nmark-healthy\nhealth')"
jq -e '.status == "healthy" and .boot_id == "test-boot-id"' "$tmp/retry-state/last-bless.json" >/dev/null
test ! -e "$tmp/retry-state/pending-bless.json"

: > "$tmp/counted-efivars/LoaderBootCountPath-test"
if run_bless "$tmp/counted-efivars" "$tmp/trial-recovered-state" "$tmp/trial-recovered-calls" 1 0 0 1 2; then
	printf 'FAIL: first transient trial health failure was accepted\n' >&2
	exit 1
fi
run_bless "$tmp/counted-efivars" "$tmp/trial-recovered-state" "$tmp/trial-recovered-calls" 0 0 0 1 2
test "$(cat "$tmp/trial-recovered-calls")" = \
	"$(printf 'reconcile\nhealth\nreconcile\nhealth\nbless\ncommit\nmark-healthy\nhealth')"
test ! -e "$tmp/trial-recovered-state/system-update-health-wait.json"
jq -e '.status == "healthy" and .boot_id == "test-boot-id"' \
	"$tmp/trial-recovered-state/last-bless.json" >/dev/null

if run_bless "$tmp/counted-efivars" "$tmp/trial-grace-state" "$tmp/trial-grace-calls" 1 0 0 1 2; then
	printf 'FAIL: transient trial health failure was accepted\n' >&2
	exit 1
fi
test "$(cat "$tmp/trial-grace-calls")" = "$(printf 'reconcile\nhealth')"
jq -e '.boot_id == "test-boot-id" and .attempts == 1' \
	"$tmp/trial-grace-state/system-update-health-wait.json" >/dev/null
run_bless "$tmp/counted-efivars" "$tmp/trial-grace-state" "$tmp/trial-grace-calls" 1 0 0 1 2
test "$(cat "$tmp/trial-grace-calls")" = \
	"$(printf 'reconcile\nhealth\nreconcile\nhealth\nreconcile-failed\nreboot')"
test ! -e "$tmp/trial-grace-state/system-update-health-wait.json"

run_bless "$tmp/counted-efivars" "$tmp/trial-failed-state" "$tmp/trial-failed-calls" 1 0 0 1 1
test "$(cat "$tmp/trial-failed-calls")" = "$(printf 'reconcile\nhealth\nreconcile-failed\nreboot')"
test ! -e "$tmp/trial-failed-state/last-bless.json"

export FAIL_CORE_GATE=1
if run_bless "$tmp/counted-efivars" "$tmp/core-held-state" "$tmp/core-held-calls"; then
    printf 'FAIL: grouped update bypassed core commit gate\n' >&2
    exit 1
fi
unset FAIL_CORE_GATE
test "$(cat "$tmp/core-held-calls")" = reconcile
test ! -e "$tmp/core-held-state/pending-bless.json"

# The start menu goes with the first healthy start, whichever way the bless ends.
menu_hidden() { [ "$(cat "$1.menu" 2>/dev/null || true)" = 'set-timeout menu-hidden' ]; }
menu_untouched() { [ ! -e "$1.menu" ]; }
menu_efivars() {
    mkdir -p "$1"
    : > "$1/LoaderBootCountPath-test"
}
menu_efivars "$tmp/menu-counted"
run_bless "$tmp/menu-counted" "$tmp/menu-state" "$tmp/menu-calls-counted"
menu_hidden "$tmp/menu-calls-counted" || { printf 'FAIL: the start menu stays after a counted start\n' >&2; exit 1; }
# Set now (by us or by a person): never written again.
run_bless "$tmp/menu-counted" "$tmp/menu-state" "$tmp/menu-calls-again"
menu_untouched "$tmp/menu-calls-again" || { printf 'FAIL: a set start menu timeout was written again\n' >&2; exit 1; }

mkdir -p "$tmp/menu-uncounted"
run_bless "$tmp/menu-uncounted" "$tmp/menu-uncounted-state" "$tmp/menu-calls-uncounted"
menu_hidden "$tmp/menu-calls-uncounted" || { printf 'FAIL: the start menu stays after an uncounted start\n' >&2; exit 1; }

# The third way out: a bless that was cut off after systemd-bless-boot.
menu_efivars "$tmp/menu-retry"
if run_bless "$tmp/menu-retry" "$tmp/menu-retry-state" "$tmp/menu-calls-cut" 0 0 1; then
    printf 'FAIL: slot commit failure was accepted\n' >&2
    exit 1
fi
menu_untouched "$tmp/menu-calls-cut" || { printf 'FAIL: the start menu was hidden before the slot was committed\n' >&2; exit 1; }
rm "$tmp/menu-retry/LoaderBootCountPath-test"
run_bless "$tmp/menu-retry" "$tmp/menu-retry-state" "$tmp/menu-calls-retry"
menu_hidden "$tmp/menu-calls-retry" || { printf 'FAIL: the start menu stays after a resumed bless\n' >&2; exit 1; }

menu_efivars "$tmp/menu-unhealthy"
if run_bless "$tmp/menu-unhealthy" "$tmp/menu-unhealthy-state" "$tmp/menu-calls-unhealthy" 1; then
    printf 'FAIL: health failure was accepted\n' >&2
    exit 1
fi
menu_untouched "$tmp/menu-calls-unhealthy" || { printf 'FAIL: an unhealthy start hid the start menu\n' >&2; exit 1; }

menu_efivars "$tmp/menu-fails"
FAIL_BOOTCTL=1 run_bless "$tmp/menu-fails" "$tmp/menu-fails-state" "$tmp/menu-calls-fails" 2>/dev/null ||
    { printf 'FAIL: a failing bootctl failed the bless\n' >&2; exit 1; }
jq -e '.status == "healthy"' "$tmp/menu-fails-state/last-bless.json" >/dev/null

printf 'PASS: health-gated appliance boot blessing and uncounted slot reconciliation\n'
