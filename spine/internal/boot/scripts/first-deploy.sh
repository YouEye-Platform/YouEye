#!/bin/sh
set -eu

state_dir=${YOUEYE_FIRST_DEPLOY_STATE_DIR:-/var/lib/youeye-state/first-deploy}
journal="$state_dir/progress.json"
complete="$state_dir/complete"
lock="$state_dir/lock"
# These run from Spine (`youeye boot …`), so they change with a Spine release.
setup_gate=${YOUEYE_SETUP_GATE:-/usr/local/bin/youeye boot setup-gate}
bootstrap_network=${YOUEYE_BOOTSTRAP_NETWORK:-/usr/local/bin/youeye boot network}
release_policy=${YOUEYE_RELEASE_POLICY:-/var/lib/youeye-state/bootstrap/release-policy.json}
sealed_release=${YOUEYE_FIRST_DEPLOY_SEALED_RELEASE:-/usr/lib/youeye/appliance-release}
youeye=${YOUEYE_BIN:-/usr/local/bin/youeye}
incus=${INCUS_BIN:-incus}
curl_bin=${CURL_BIN:-curl}
systemctl_bin=${SYSTEMCTL_BIN:-systemctl}
# The Preparing page (youeye boot setup-page) answers on ports 80/443 through
# the setup gate's redirect until setup opens.
setup_page_unit=youeye-setup-page.service
control_secret=${YOUEYE_CONTROL_SECRET:-/var/lib/youeye/control/.deploy_secret}
max_attempts=${YOUEYE_FIRST_DEPLOY_MAX_ATTEMPTS:-8}

install -d -m 0700 "$state_dir"
# A re-run from the adopted Spine (see below) is the child of the run that
# exec'd into that Spine and still holds the lock on fd 9, so it must not
# take the lock again (flock -n would fail and end first deployment silently).
# So does the run Spine starts once it has waited for the network: Spine holds
# the lock itself (YOUEYE_FIRST_DEPLOY_LOCKED) and has checked the network
# (YOUEYE_FIRST_DEPLOY_NETWORK_READY).
if [ -z "${YOUEYE_FIRST_DEPLOY_ADOPTED:-}" ] && [ -z "${YOUEYE_FIRST_DEPLOY_LOCKED:-}" ]; then
    exec 9>"$lock"
    flock -n 9 || exit 0
fi

# A local console can disappear while its transient change unit continues.
# Do not start a deployment on an unconfirmed transport.
change="$state_dir/../bootstrap/network-change.json"
if [ -f "$change" ] && ! jq -e '.phase=="kept" or .phase=="undone" or .phase=="failed"' "$change" >/dev/null; then
    exit 1
fi

if [ -e "$complete" ]; then
    exit 0
fi

attempt=1
previous_stage=
if [ -s "$journal" ]; then
    attempt="$(jq -r '.attempt // 0' "$journal" 2>/dev/null || printf '0')"
    previous_stage="$(jq -r '.stage // ""' "$journal" 2>/dev/null || true)"
    attempt=$((attempt + 1))
    # A re-run from the adopted Spine (below) continues the same attempt.
    if [ -n "${YOUEYE_FIRST_DEPLOY_ADOPTED:-}" ] && [ "$attempt" -gt 1 ]; then
        attempt=$((attempt - 1))
    fi
fi

if [ "$previous_stage" = needs_attention ] && [ "$attempt" -gt "$max_attempts" ]; then
    exit 0
fi

write_progress() {
    stage=$1
    detail=$2
    percent=$3
    state=${4:-running}
    previous_percent=0
    if [ -s "$journal" ]; then
        previous_percent=$(jq -r '.percent // 0' "$journal" 2>/dev/null || printf '0')
    fi
    [ "$percent" -ge "$previous_percent" ] || percent=$previous_percent
    tmp="${journal}.tmp"
    jq -n \
        --arg schema youeye.installer.progress.v1 \
        --arg stage "$stage" \
        --arg detail "$detail" \
        --arg state "$state" \
        --arg updated_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        --argjson attempt "$attempt" \
        --argjson percent "$percent" \
        '{schema:$schema,operation:"first-deploy",state:$state,stage:$stage,detail:$detail,percent:$percent,attempt:$attempt,updated_at:$updated_at}' > "$tmp"
    chmod 0600 "$tmp"
    mv -f "$tmp" "$journal"
    sync -f "$state_dir"
}

current_stage=preparing
on_exit() {
    status=$?
    trap - EXIT
    if [ "$status" -ne 0 ]; then
        if [ "$attempt" -ge "$max_attempts" ]; then
            write_progress needs_attention "First deployment stopped after $attempt attempts during $current_stage; inspect the journal and retry from Recovery" 99 needs_attention
            exit 0
        fi
        write_progress retrying "Attempt $attempt failed during $current_stage; the appliance will retry" 0 retrying
    fi
    exit "$status"
}
trap on_exit EXIT

write_progress network "Checking the saved network connection" 5
current_stage=network
if [ -z "${YOUEYE_FIRST_DEPLOY_NETWORK_READY:-}" ]; then $bootstrap_network; fi

core_initialized=false
if ! jq -e '.core_manifest_sha256 | type == "string" and length == 64' "$release_policy" >/dev/null 2>&1; then
    current_stage=core_selection
    printf '%s\n' 'This appliance requires its complete System selection; recover the original installer answer before retrying.' >&2
    exit 1
fi

# Run the installed release's Spine on this slot (a trial that commits when
# healthy); the image's seed may be older. When it changed, continue first
# deployment from that Spine, so its boot orchestration is the one that runs.
if [ -z "${YOUEYE_FIRST_DEPLOY_ADOPTED:-}" ]; then
    current_stage=adopting_spine
    write_progress adopting_spine "Starting the system service of the installed release" 8
    adopted="$("$youeye" spine adopt)"
    printf '%s\n' "$adopted"
    case "$adopted" in
        *"is now current"*)
            trap - EXIT
            YOUEYE_FIRST_DEPLOY_ADOPTED=1 exec "$youeye" boot first-deploy ;;
    esac
fi

# Running from the newly adopted Spine: the image's seed closed the setup gate
# and started the Preparing page at boot. Use this Spine's gate rules and page
# server, so fixes to them ship as Spine releases.
if [ -n "${YOUEYE_FIRST_DEPLOY_ADOPTED:-}" ]; then
    $setup_gate close || true
    $systemctl_bin try-restart --no-block "$setup_page_unit" 2>/dev/null || true
fi

current_stage=core_convergence
write_progress core_convergence "Checking the installed System release" 12
core_convergence="$state_dir/core-convergence.json"
"$youeye" update core first-boot --policy "$release_policy" --resume-only > "${core_convergence}.tmp"
chmod 0600 "${core_convergence}.tmp"
mv -f "${core_convergence}.tmp" "$core_convergence"
if jq -e '.reboot_requested == true' "$core_convergence" >/dev/null; then
    write_progress system_restart "Continuing the frozen System release after restart" 96
    trap - EXIT
    exit 0
fi
if jq -e '.initialized == true' "$core_convergence" >/dev/null; then
    jq -e '.converged == true' "$core_convergence" >/dev/null
    core_initialized=true
fi

if [ "$core_initialized" != true ]; then
current_stage=release_convergence
write_progress release_convergence "Verifying the installed System release" 18
convergence="$state_dir/convergence.json"
"$youeye" update system converge --policy "$release_policy" --reboot --json > "${convergence}.tmp"
chmod 0600 "${convergence}.tmp"
mv -f "${convergence}.tmp" "$convergence"
if jq -e '.reboot_requested == true' "$convergence" >/dev/null; then
    write_progress system_restart "A newer System was written to the inactive slot; restarting to continue" 28
    trap - EXIT
    exit 0
fi

write_progress preparing "Preparing the verified installation selection" 30
control_state="$($incus list youeye-control -c s --format csv 2>/dev/null || true)"
if [ -n "$control_state" ]; then
    if [ "$control_state" != RUNNING ]; then
        if ! "$incus" start youeye-control; then
            # incus-startup may win the race between the state read and the
            # explicit start. Accept that narrow race only after readback.
            control_state="$($incus list youeye-control -c s --format csv 2>/dev/null || true)"
            [ "$control_state" = RUNNING ] || exit 1
        fi
    fi
    # The Control Panel and YouEye ID are made whole from their images (no shell in either): each records the image
    # it was made from once it is complete.
    if [ -n "$("$incus" config get youeye-control user.youeye.core.image 2>/dev/null)" ] \
        && [ -n "$("$incus" config get youeye-id user.youeye.core.image 2>/dev/null)" ] \
        && [ -s "$control_secret" ]; then
        current_stage=resuming
        write_progress server_interface "Reconciling an interrupted complete platform deployment" 52
        YOUEYE_FIRST_DEPLOY_PROGRESS_PATH="$journal" YOUEYE_FIRST_DEPLOY_ATTEMPT="$attempt" "$youeye" deploy --resume
    else
        current_stage=continuing
        write_progress server_interface "Continuing an interrupted Server interface transaction" 52
        YOUEYE_FIRST_DEPLOY_PROGRESS_PATH="$journal" YOUEYE_FIRST_DEPLOY_ATTEMPT="$attempt" "$youeye" deploy
    fi
else
    current_stage=deploying
    write_progress storage "Starting persistent storage and platform deployment" 36
    YOUEYE_FIRST_DEPLOY_PROGRESS_PATH="$journal" YOUEYE_FIRST_DEPLOY_ATTEMPT="$attempt" "$youeye" deploy
fi

fi # the verified initialized core resumes without redeploying its media baseline

current_stage=verifying
write_progress verifying "Running durable appliance health checks" 94
"$youeye" appliance health --profile=operational --json > "$state_dir/health.json.tmp"
chmod 0600 "$state_dir/health.json.tmp"
mv -f "$state_dir/health.json.tmp" "$state_dir/health.json"

if [ "$core_initialized" != true ]; then
    "$youeye" update core initialize --policy "$release_policy"
    current_stage=core_convergence
    write_progress core_convergence "Accepting the frozen complete System release before opening setup" 96
    "$youeye" update core first-boot --policy "$release_policy" > "${core_convergence}.tmp"
    chmod 0600 "${core_convergence}.tmp"
    mv -f "${core_convergence}.tmp" "$core_convergence"
    if jq -e '.reboot_requested == true' "$core_convergence" >/dev/null; then
        write_progress system_restart "Restarting to accept the frozen System release" 96
        trap - EXIT
        exit 0
    fi
    jq -e '.initialized == true and .converged == true' "$core_convergence" >/dev/null
    "$youeye" appliance health --profile=operational --json > "$state_dir/health.json.tmp"
    chmod 0600 "$state_dir/health.json.tmp"
    mv -f "$state_dir/health.json.tmp" "$state_dir/health.json"
fi

write_progress setup "Opening first setup after all health gates passed" 98
# Stopping the page server closes its connections, so browsers reconnect
# and reach the claim page once the gate is open.
$systemctl_bin stop "$setup_page_unit" 2>/dev/null || true
restore_setup_page() {
    $setup_gate close || true
    $systemctl_bin start --no-block "$setup_page_unit" 2>/dev/null || true
}
if ! $setup_gate open; then
    restore_setup_page
    exit 1
fi
current_stage=https
if ! "$curl_bin" --fail --silent --show-error --insecure --max-time 30 --output /dev/null https://127.0.0.1/; then
    restore_setup_page
    exit 1
fi
install -m 0600 /dev/null "$complete"
sync -f "$state_dir"
write_progress complete "Exact platform release is healthy and first setup is reachable over HTTPS" 100 complete
trap - EXIT
