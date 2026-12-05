#!/usr/bin/env bash
# The load and concurrency test (SPEC.md 25.1, 25.2).
#
# Usage: load-test.sh <vm-ip> [N] [--sweep]
#
# Makes N students as SQL rows with sessions, the way the security suite
# does, then runs infra/tests/load/driver.mjs on the VM: N workspaces start
# within the ramp and hold steady activity, and the driver reports latency
# percentiles, the footprint per workspace, and a pass or fail per criterion.
# The final phase is the noisy-neighbour run (SPEC.md 25.2): the last
# student's workspace floods its own sockets, files, disk and messages, slow
# anonymous connections hold the edge, and the others must sign in, save a
# file and open a terminal within 5 seconds each while the API's memory and
# queues stay bounded. So N is the class size plus one abusive workspace.
#
# It runs on the rehearsal VM: the target must be the address
# PORTIKUS_REHEARSAL_VM_IP names (make load-test sets it). The one exception
# is the full-class run on the production server before a class starts
# (SPEC.md 25.2, 30): PORTIKUS_LOAD_PRODUCTION_ONCE set to the target's
# address allows it once, and only while the server holds no workspace. The
# run records itself in /var/lib/portikus/load-test-production on the
# server before it creates anything, and any later run that finds that file
# is refused. It refuses while Ansible is converging the VM, and refuses when
# the VM cannot take N more workspaces. It deletes only the users it
# recorded and the workspaces they own, on any exit.
#
# Environment: LOAD_STEADY_SECONDS (900), LOAD_RAMP_SECONDS (48),
# LOAD_TICK_SECONDS (5), LOAD_RECOVERY_SECONDS (300), LOAD_NOISY_SECONDS
# (600), LOAD_PROBE_SECONDS (15), LOAD_SLOW_CLIENTS (200), LOAD_OUT
# (directory for the results JSON), PORTIKUS_PUBLIC_HOST,
# PORTIKUS_PUBLIC_PORT, PORTIKUS_REHEARSAL_VM_IP, PORTIKUS_SSH_USER
# (deploy) and PORTIKUS_LOAD_PRODUCTION_ONCE.
set -uo pipefail

VM="${1:-}"
N="${2:-25}"
SWEEP=no
[ "${3:-}" = "--sweep" ] && SWEEP=yes

ISSUER="urn:portikus:loadtest"
WORKSPACE_SCRIPT="/var/lib/portikus/incus/workspace.sh"
CA="/etc/portikus/caddy-root.crt"
RUN_ID="$(date -u +%m%d%H%M%S)"
REMOTE_DIR="/tmp/portikus-loadtest-${RUN_ID}"
LOCAL_OUT="${LOAD_OUT:-${TMPDIR:-/tmp}}"
RESULT="${LOCAL_OUT}/portikus-load-${RUN_ID}-n${N}.json"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PUBLIC_HOST="${PORTIKUS_PUBLIC_HOST:-portikus.${VM}.nip.io}"
PUBLIC_PORT="${PORTIKUS_PUBLIC_PORT:-443}"
if [ "$PUBLIC_PORT" = "443" ]; then API="https://${PUBLIC_HOST}"; else API="https://${PUBLIC_HOST}:${PUBLIC_PORT}"; fi

# Measured on the rehearsal VM (docs/CAPACITY.md): a steady workspace with the
# stand-in agent uses about 600 MiB; the reserve keeps the control plane clear.
MIB_PER_WORKSPACE="${LOAD_MIB_PER_WORKSPACE:-700}"
RESERVE_MIB=2048
GIB_PER_WORKSPACE=1
MIN_POOL_FREE_GIB=10
MAX_POOL_META_PERCENT=80
# What the abusive workspace writes: a 1 GiB file, 1 GiB overwritten in
# place, four uploads and many small files.
ABUSE_GIB=3
# On the target: the record of the one production run.
PRODUCTION_RECORD=/var/lib/portikus/load-test-production
TARGET_KIND=""
# The production server signs in as its operator, not deploy.
SSH_USER="${PORTIKUS_SSH_USER:-deploy}"

created_subjects=()
driver_pid=""

# shellcheck source=infra/tests/lib.sh
. "${HERE}/lib.sh"

ssh_vm() { vm_ssh "${SSH_USER}@${VM}" "$@"; }
ssh_vm_stdin() { vm_ssh_stdin "${SSH_USER}@${VM}" "$@"; }
psql_vm() { printf '%s\n' "$1" | ssh_vm_stdin "sudo -u postgres psql -X -q -t -A -v ON_ERROR_STOP=1 -d portikus"; }

sql_list() {
  local out="" item
  for item in "$@"; do out="${out}${out:+,}'${item}'"; done
  printf '%s' "$out"
}

# Instances and workspace ids owned by the given subjects under the load issuer.
owned_rows() {
  psql_vm "SELECT w.id || ' ' || COALESCE(w.incus_instance_name, '-') FROM workspaces w JOIN users u ON u.id = w.owner_user_id WHERE u.oidc_issuer = '${ISSUER}' AND u.oidc_subject IN ($(sql_list "$@"))"
}

# Space the thin pool has handed out, in GiB. The difference over a run is
# what its workspaces wrote; summing their volumes would count the image
# blocks the root volumes share.
pool_used_gib() {
  ssh_vm "sudo lvs --noheadings --nosuffix --units g -o lv_size,data_percent portikus-data/thinpool" \
    | awk '{ printf "%.2f", $1 * $2 / 100 }'
}

# Sets TARGET_KIND to rehearsal or production, or refuses the target.
check_target() {
  local once="${PORTIKUS_LOAD_PRODUCTION_ONCE:-}" used others
  if [ -n "${PORTIKUS_REHEARSAL_VM_IP:-}" ] && [ "$VM" = "$PORTIKUS_REHEARSAL_VM_IP" ]; then
    require_pinned_host_key "${SSH_USER}@${VM}" || return 1
    TARGET_KIND=rehearsal
    return 0
  fi
  if [ -z "$once" ]; then
    echo "preflight: ${VM} is not the rehearsal VM (${PORTIKUS_REHEARSAL_VM_IP:-none in its state}); the load test runs there only, except the one full-class run on the production server before a class (PORTIKUS_LOAD_PRODUCTION_ONCE)." >&2
    return 1
  fi
  if [ "$once" != "$VM" ]; then
    echo "preflight: PORTIKUS_LOAD_PRODUCTION_ONCE names ${once}, not ${VM}; nothing was created." >&2
    return 1
  fi
  require_pinned_host_key "${SSH_USER}@${VM}" || return 1
  used=$(ssh_vm "sudo cat ${PRODUCTION_RECORD} 2>/dev/null; true") || { echo "preflight: ${VM} does not answer SSH." >&2; return 1; }
  if [ -n "$used" ]; then
    echo "preflight: the one production load run on ${VM} was already used (${PRODUCTION_RECORD}: ${used%%$'\n'*}); nothing was created." >&2
    return 1
  fi
  others=$(psql_vm "SELECT count(*) FROM workspaces w LEFT JOIN users u ON u.id = w.owner_user_id WHERE u.oidc_issuer IS DISTINCT FROM '${ISSUER}'") \
    || { echo "preflight: could not count the workspaces on ${VM}." >&2; return 1; }
  if [ "$others" != "0" ]; then
    echo "preflight: ${VM} holds ${others} workspace(s); the production load run is only for a server that is still empty." >&2
    return 1
  fi
  TARGET_KIND=production
  echo "PORTIKUS_LOAD_PRODUCTION_ONCE: the one full-class run on the production server ${VM}."
}

# Writes the record without overwriting one, so two runs racing get one claim.
claim_production_run() {
  local version="$1"
  printf 'started %s run %s N=%s package %s\n' "$(date -u +%FT%TZ)" "$RUN_ID" "$N" "${version:-none}" \
    | ssh_vm_stdin "sudo sh -c 'set -C; umask 022; cat >${PRODUCTION_RECORD}'" \
    || { echo "preflight: could not record the production run in ${PRODUCTION_RECORD} (another run may have claimed it); nothing was created." >&2; return 1; }
  echo "Recorded the production run in ${PRODUCTION_RECORD} on ${VM}; the override cannot be used again."
}

record_production_result() {
  [ "$TARGET_KIND" = production ] || return 0
  printf 'finished %s driver status %s\n' "$(date -u +%FT%TZ)" "$1" \
    | ssh_vm_stdin "sudo sh -c 'cat >>${PRODUCTION_RECORD}'" || echo "Could not add the result to ${PRODUCTION_RECORD}."
}

preflight() {
  local host version mem_mib need_mib pool size data meta free_gib need_gib leftovers
  echo "--- Portikus load test ---"
  echo "Target: ${VM}  site: ${API}  N=${N}  run: ${RUN_ID}"
  exec {LOCK_FD}>>"${TMPDIR:-/tmp}/portikus-loadtest-${VM}.lock"
  flock -n "$LOCK_FD" || { echo "preflight: another load run against ${VM} is live; nothing was created." >&2; return 1; }

  check_target || return 1
  host=$(ssh_vm hostname) || { echo "preflight: ${VM} does not answer SSH." >&2; return 1; }
  if pgrep -af ansible-playbook | grep -q "PORTIKUS_VM_IP=${VM} " || [ -n "$(ssh_vm "pgrep -f '[a]nsible' ; true")" ]; then
    echo "preflight: Ansible is converging ${VM}; try again when it has finished." >&2
    return 1
  fi
  # A restore stops the API, and a rebuild replaces the VM.
  if pgrep -af 'restore\.sh|rebuild-exercise' | grep -q -- "${VM}"; then
    echo "preflight: a restore or rebuild is running against ${VM}; try again when it has finished." >&2
    return 1
  fi
  if [ -n "$(ssh_vm "pgrep -f '[/]tmp/portikus-loadtest-[0-9]' ; true")" ]; then
    echo "preflight: a load driver is already running on ${VM}." >&2
    return 1
  fi
  version=$(ssh_vm "dpkg-query -W -f='\${Version}' portikus" 2>/dev/null)
  echo "VM: ${host}, $(ssh_vm nproc) vCPUs, package portikus ${version:-(not installed)}"
  if ! ssh_vm systemctl is-active portikus-api portikus-worker portikus-controller caddy >/dev/null 2>&1; then
    echo "preflight: a control-plane unit is not active; nothing was created." >&2
    return 1
  fi

  leftovers=$(psql_vm "SELECT u.oidc_subject FROM users u WHERE u.oidc_issuer = '${ISSUER}' AND u.oidc_subject LIKE 'loadtest-%' ORDER BY 1")
  if [ -n "$leftovers" ]; then
    echo "Leftover load-test users from an earlier run: $(echo "$leftovers" | wc -l)"
    if [ "$SWEEP" = "yes" ]; then
      mapfile -t created_subjects <<<"$leftovers"
      cleanup
      created_subjects=()
    else
      echo "preflight: run again with --sweep (make load-test SWEEP=1) to remove them first." >&2
      return 1
    fi
  fi

  # Capacity: memory for N active workspaces plus a reserve, and thin-pool room.
  mem_mib=$(( $(ssh_vm "awk '/^MemAvailable:/ {print \$2}' /proc/meminfo") / 1024 ))
  need_mib=$(( N * MIB_PER_WORKSPACE + RESERVE_MIB ))
  echo "Memory available: ${mem_mib} MiB (need ${need_mib} for ${N} workspaces)"
  pool=$(ssh_vm "sudo lvs --noheadings --nosuffix --units g -o lv_size,data_percent,metadata_percent portikus-data/thinpool")
  read -r size data meta <<<"$pool"
  free_gib=$(awk -v s="$size" -v d="$data" 'BEGIN { printf "%d", s * (100 - d) / 100 }')
  need_gib=$(( N * GIB_PER_WORKSPACE + ABUSE_GIB + MIN_POOL_FREE_GIB ))
  POOL_BEFORE=$(pool_used_gib)
  echo "Thin pool: ${free_gib} GiB free, metadata ${meta}% (need ${need_gib} GiB, under ${MAX_POOL_META_PERCENT}%)"
  if [ "$mem_mib" -lt "$need_mib" ]; then
    echo "preflight: the VM cannot take ${N} active workspaces; nothing was created." >&2
    return 1
  fi
  if [ "$free_gib" -lt "$need_gib" ] || awk -v m="$meta" -v x="$MAX_POOL_META_PERCENT" 'BEGIN { exit !(m >= x) }'; then
    echo "preflight: the thin pool cannot take ${N} more workspaces; nothing was created." >&2
    return 1
  fi
  [ "$TARGET_KIND" != production ] || claim_production_run "$version"
}

# Users are recorded before they exist, so a run that dies still removes them.
mint_users() {
  local i key subject sql="" tokens=()
  for ((i = 1; i <= N; i++)); do
    key=$(printf '%02d' "$i")
    subject="loadtest-${RUN_ID}-${key}"
    created_subjects+=("$subject")
    mint_session_sql "$ISSUER" "$subject" "Load test ${subject}" student 3
    sql="${sql}${minted_sql};"
    tokens+=("{\"key\":\"${key}\",\"token\":\"${minted_token}\"}")
  done
  psql_vm "$sql" >/dev/null \
    || { echo "Could not create the load-test users." >&2; return 1; }
  echo "Created ${N} student users under ${ISSUER}."
  STUDENTS_JSON="[$(IFS=,; echo "${tokens[*]}")]"
}

run_driver() {
  local config
  ssh_vm "install -d -m 0700 ${REMOTE_DIR}" || return 1
  tar -C "${HERE}/load" -cf - http.mjs code-help.mjs student.mjs noisy.mjs driver.mjs | ssh_vm_stdin "tar -C ${REMOTE_DIR} -xf -" || return 1
  config=$(printf '{"api":"%s","students":%s,"rampSeconds":%s,"steadySeconds":%s,"tickSeconds":%s,"recoverySeconds":%s,"noisySeconds":%s,"probeSeconds":%s,"slowClients":%s,"drainSeconds":30,"apiPort":3000,"sampleSeconds":15,"previewPort":5173,"stopFile":"%s/stop","resultFile":"%s/result.json"}' \
    "$API" "$STUDENTS_JSON" "${LOAD_RAMP_SECONDS:-48}" "${LOAD_STEADY_SECONDS:-900}" \
    "${LOAD_TICK_SECONDS:-5}" "${LOAD_RECOVERY_SECONDS:-300}" "${LOAD_NOISY_SECONDS:-600}" \
    "${LOAD_PROBE_SECONDS:-15}" "${LOAD_SLOW_CLIENTS:-200}" "$REMOTE_DIR" "$REMOTE_DIR")
  # The configuration holds the session tokens, so it goes on standard input.
  printf '%s' "$config" | ssh_vm_stdin "cd ${REMOTE_DIR} && NODE_EXTRA_CA_CERTS=${CA} /usr/lib/portikus/node/bin/node driver.mjs" &
  driver_pid=$!
  wait "$driver_pid"
  DRIVER_STATUS=$?
  driver_pid=""
  mkdir -p "$LOCAL_OUT"
  ssh_vm "cat ${REMOTE_DIR}/result.json" >"$RESULT" 2>/dev/null || rm -f "$RESULT"
}

report_disk() {
  local after
  after=$(pool_used_gib) || return 0
  awk -v a="$after" -v b="$POOL_BEFORE" -v n="$N" \
    'BEGIN { printf "Thin pool: the run wrote %.2f GiB, %.2f GiB per workspace\n", a - b, (a - b) / n }'
}

# Deletes the recorded users, the workspaces they own and those instances.
cleanup() {
  local rows ws_ids=() instances=() ws_list subj_list owned instance i
  [ -n "$driver_pid" ] && ssh_vm "touch ${REMOTE_DIR}/stop" 2>/dev/null
  if [ -n "$driver_pid" ]; then
    for ((i = 0; i < 30; i++)); do kill -0 "$driver_pid" 2>/dev/null || break; sleep 1; done
    kill "$driver_pid" 2>/dev/null
  fi
  [ "${#created_subjects[@]}" -gt 0 ] || return 0

  echo ""
  echo "Cleaning up ${#created_subjects[@]} load-test user(s) and what they own. Nothing else is deleted."
  subj_list=$(sql_list "${created_subjects[@]}")
  owned="SELECT id FROM users WHERE oidc_issuer = '${ISSUER}' AND oidc_subject IN (${subj_list})"
  rows=$(owned_rows "${created_subjects[@]}")
  while read -r i instance; do
    [ -n "$i" ] || continue
    ws_ids+=("$i")
    [ "$instance" != "-" ] && instances+=("$instance")
  done <<<"$rows"

  # A host set up from the package has no copy of the Incus script, so the
  # cleanup brings this checkout's for the length of the loop.
  local workspace_script="${WORKSPACE_SCRIPT}" brought_script=""
  if [ "${#instances[@]}" -gt 0 ] && ! ssh_vm "test -f ${WORKSPACE_SCRIPT}"; then
    brought_script="/tmp/portikus-loadtest-workspace.sh"
    ssh_vm_stdin "cat >${brought_script}" <"${HERE}/../incus/workspace.sh"
    workspace_script="${brought_script}"
  fi
  # Instances first, so a failed run never leaves an instance no row names.
  for instance in "${instances[@]}"; do
    if [[ ! "$instance" =~ ^ws-[0-9a-f]{24}$ ]]; then
      echo "Not destroying ${instance}: not a workspace instance name."
      continue
    fi
    if [ "$(psql_vm "SELECT count(*) FROM workspaces WHERE incus_instance_name = '${instance}' AND owner_user_id NOT IN (${owned})")" != "0" ]; then
      echo "Not destroying ${instance}: another user's workspace row names it."
      continue
    fi
    ssh_vm "bash ${workspace_script} destroy ${instance}" >/dev/null 2>&1 || echo "Could not destroy ${instance}."
  done
  [ -z "${brought_script}" ] || ssh_vm "rm -f ${brought_script}" >/dev/null 2>&1
  [ "${#instances[@]}" -gt 0 ] && echo "Destroyed ${#instances[@]} instance(s) and their volumes."
  if [ "${#ws_ids[@]}" -gt 0 ]; then
    ws_list=$(sql_list "${ws_ids[@]}")
    psql_vm "DELETE FROM audit_events WHERE target IN (SELECT id::text FROM projects WHERE workspace_id IN (${ws_list}) AND workspace_id IN (SELECT id FROM workspaces WHERE owner_user_id IN (${owned})))" >/dev/null
    psql_vm "DELETE FROM workspace_connections WHERE workspace_id IN (${ws_list}) AND workspace_id IN (SELECT id FROM workspaces WHERE owner_user_id IN (${owned}))" >/dev/null
    psql_vm "DELETE FROM audit_events WHERE target IN (${ws_list}) AND target IN (SELECT id::text FROM workspaces WHERE owner_user_id IN (${owned}))" >/dev/null
    psql_vm "DELETE FROM workspaces WHERE id IN (${ws_list}) AND owner_user_id IN (${owned})" >/dev/null
    echo "Deleted ${#ws_ids[@]} workspace row(s)."
  fi
  psql_vm "DELETE FROM audit_events WHERE target IN (SELECT id::text FROM users WHERE oidc_issuer = '${ISSUER}' AND oidc_subject IN (${subj_list}))" >/dev/null
  psql_vm "DELETE FROM users u WHERE u.oidc_issuer = '${ISSUER}' AND u.oidc_subject IN (${subj_list}) AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.owner_user_id = u.id)" >/dev/null
  echo "Deleted the load-test users."
  if [[ "$REMOTE_DIR" =~ ^/tmp/portikus-loadtest-[0-9]+$ ]]; then ssh_vm "rm -rf ${REMOTE_DIR}" 2>/dev/null; fi
  created_subjects=()
}

main() {
  [ -n "$VM" ] || { echo "Usage: load-test.sh <vm-ip> [N] [--sweep]" >&2; exit 2; }
  # One abusive workspace and at least one student beside it.
  if ! [[ "$N" =~ ^[1-9][0-9]*$ ]] || [ "$N" -lt 2 ]; then
    echo "N must be a number of at least 2, not '${N}'" >&2
    exit 2
  fi
  trap cleanup EXIT
  trap 'exit 130' INT TERM

  preflight || { trap - EXIT; exit 1; }
  mint_users || exit 1
  DRIVER_STATUS=3
  run_driver
  record_production_result "$DRIVER_STATUS"
  report_disk
  [ -f "$RESULT" ] && echo "Results: ${RESULT}"
  case "$DRIVER_STATUS" in
    0) echo "--- Load test PASSED at N=${N} ---" ;;
    1) echo "--- Load test FAILED at N=${N}: a criterion was not met ---" ;;
    2) echo "--- Load test stopped early ---" ;;
    *) echo "--- Load test did not complete (driver status ${DRIVER_STATUS}) ---" ;;
  esac
  exit "$DRIVER_STATUS"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main; fi
