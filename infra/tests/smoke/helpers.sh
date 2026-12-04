#!/usr/bin/env bash
# SSH to the VM and the smoke test's own checks; ok, bad, check and
# check_output come from infra/tests/lib.sh.
# Sourced by infra/tests/smoke-test.sh, which sets the globals and helpers used here.
# shellcheck disable=SC2154  # set by smoke-test.sh

ssh_cmd() { vm_ssh "${SSH_USER}@${VM}" "$@"; }
ssh_cmd_stdin() { vm_ssh_stdin "${SSH_USER}@${VM}" "$@"; }

# True only when the target is the rehearsal VM its own OpenTofu state names
# (make smoke-test passes PORTIKUS_REHEARSAL_VM_IP).  Anything else may be a
# live server.
on_rehearsal_vm() {
  [ -n "${PORTIKUS_REHEARSAL_VM_IP:-}" ] && [ "$VM" = "$PORTIKUS_REHEARSAL_VM_IP" ]
}

# check_gt LABEL THRESHOLD CMD [ARGS...]
# Captures a numeric value from CMD and checks that it is greater than THRESHOLD.
check_gt() {
  local label="$1" threshold="$2"; shift 2
  local actual
  actual=$("$@" 2>/dev/null) || true
  actual="${actual:-0}"
  if [ "$actual" -gt "$threshold" ] 2>/dev/null; then
    ok "$label"
  else
    bad "$label (got: ${actual})"
  fi
}

# check_zero_lines LABEL CMD [ARGS...]
# Passes when CMD produces zero lines of output.
check_zero_lines() {
  local label="$1"; shift
  local count
  count=$("$@" 2>/dev/null | wc -l) || true
  if [ "${count:-1}" -eq 0 ] 2>/dev/null; then
    ok "$label"
  else
    bad "$label (${count} lines)"
  fi
}

# skip LABEL — a SKIP line for a check that could not run, counted so the
# summary shows the gap.
skipped=0
skip() { printf '\033[1;33mSKIP\033[0m  %s\n' "$1"; skipped=$((skipped + 1)); }

# edge_answer_is_not_cached URL [CURL_ARGS] -- two requests in a row through
# the public address (SPEC.md section 24.10).  Passes when neither answer says
# the edge served it from its cache (cf-cache-status HIT) and both say private
# or no-store.  CURL_ARGS is one string, quoted for the remote shell.
edge_answer_is_not_cached() {
  local url="$1" extra="${2:-}" headers _
  for _ in 1 2; do
    headers=$(ssh_cmd "${CURL} ${extra} -D - -o /dev/null '${url}'" | tr -d '\r' | tr '[:upper:]' '[:lower:]') || return 1
    if printf '%s\n' "$headers" | grep -qE '^cf-cache-status: *hit'; then return 1; fi
    printf '%s\n' "$headers" | grep -E '^cache-control:' | grep -qE 'private|no-store' || return 1
  done
}

# workspace_ip INSTANCE -- the address on the workspace bridge.  Callers
# have set PROJECT.
workspace_ip() { workspace_address ssh_cmd "$1" "$PROJECT"; }
