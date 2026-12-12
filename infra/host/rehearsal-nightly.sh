#!/usr/bin/env bash
# The scheduled rehearsal run (docs/WORKFLOW.md, "Scheduled rehearsal run").
# When the newest published Portikus release is newer than the last one
# tested, it tests that release on the rehearsal VM, in one of two ways.
#
# The kept VM: the rehearsal VM and its "ready" snapshot of main are kept
# between epics.  When portikus-rehearsal exists with that snapshot, the run
# rolls it back to "ready", installs the release over main's state with apt
# (an upgrade), follows setup, runs the full smoke test with the kept VM's
# Dex sign-in file, the security suite and the load test's noisy-neighbour
# run (SPEC.md 25.2), and rolls back to "ready" again on every exit path.
# It never destroys that VM and never replaces its snapshot.
#
# No VM: it builds a fresh rehearsal VM, installs the release with apt as
# docs/INSTALL.md tells an operator to, signs in as the administrator, builds
# the workspace image, snapshots the VM, runs the same three suites, and
# destroys the VM on every exit path.
#
# A failure is reported on a GitHub issue and by Pushover.
#
# It holds the rehearsal lock (the file make rehearsal-up and make
# rehearsal-destroy also lock) for the whole run.  It skips when the lock is
# held, when the VM exists without a "ready" snapshot or the kept VM has no
# sign-in file or a hold under 12 hours old (make rehearsal-hold), and, with no VM at the start, when one appears just before
# the create.  On the kept VM it skips a release older than the snapshot's
# build rather than downgrade.  The third skip in a row sends one Pushover notice.  The make
# targets run from a clone of its own, so a developer's checkout is never
# touched.
#
# Usage: rehearsal-nightly.sh [--dry-run]
#   --dry-run  read the newest release and which way it would test, print
#              the steps a run would take, and change nothing
set -euo pipefail

# The test overrides these four with paths under a temporary directory.
STATE="${PORTIKUS_NIGHTLY_STATE:-${HOME}/.local/state/portikus/rehearsal-nightly}"
CHECKOUT="${PORTIKUS_NIGHTLY_CHECKOUT:-${HOME}/.local/share/portikus/rehearsal-nightly/checkout}"
PUSHOVER_KEYS="${PORTIKUS_NIGHTLY_PUSHOVER:-${HOME}/.config/portikus/rehearsal-pushover.json}"
# The kept VM's sign-in file: three lines (email, password, second-factor
# secret), mode 0600, saved whenever someone takes the "ready" snapshot.
KEPT_SIGNIN="${PORTIKUS_NIGHTLY_SIGNIN:-${HOME}/.config/portikus/rehearsal-signin}"
# The same file as REHEARSAL_LOCK in the Makefile.
LOCK="${REHEARSAL_LOCK:-${HOME}/.local/state/portikus/rehearsal.lock}"
# make rehearsal-hold writes it beside the lock while someone uses the kept
# VM; one older than HOLD_STALE_MINUTES was left behind and is ignored.
HOLD="$(dirname "$LOCK")/rehearsal.hold"
HOLD_STALE_MINUTES=720
# Steps run in a fresh bash that sources this file again.
SELF="$(readlink -f "${BASH_SOURCE[0]}")"

REPO=toddawhittaker/portikus
APT_BASE=https://toddawhittaker.github.io/portikus/apt
REHEARSAL_NAME=portikus-rehearsal
SNAPSHOT=ready
# The same site name and administrator as infra/tests/install-test.sh.
PUBLIC_HOST=rehearsal.portikus.thewhittakers.org
ADMIN_EMAIL="admin@${PUBLIC_HOST}"
KEEP_RUNS=14
ISSUE_TITLE="Scheduled rehearsal failed"
MAX_FAIL_LINES=50
SKIPS_BEFORE_NOTICE=3
PUSHOVER_MAX=1000

DRY_RUN=""
RUN=""
IP=""
SIGNIN_DIR=""
VM_MADE=""
# Set once the run saw no VM, just before its create begins: whatever exists
# after a failed or interrupted create is then this run's to destroy.
CREATE_FROM_EMPTY=""
# Set when the run tests on the kept VM; ROLLED once its first rollback began,
# so the VM goes back to "ready" on every exit path after that.
KEPT=""
ROLLED=""
SKIPPED=""
FAILED=()

log() { echo "[$(date '+%F %T')] $*"; }

# ── Decisions, small enough for the test to call with fakes ─────────

# Reads an apt Packages index on stdin and prints the highest portikus
# version; the file lists entries in file-name order, not version order.
newest_version() {
  local best="" v
  while read -r v; do
    if [ -z "$best" ] || dpkg --compare-versions "$v" gt "$best"; then best=$v; fi
  done < <(awk '/^Package:/ { p = ($2 == "portikus") } p && /^Version:/ { print $2 }')
  [ -n "$best" ] || return 1
  echo "$best"
}

# is_newer CANDIDATE LAST -- true when nothing was tested yet or CANDIDATE is higher.
is_newer() { [ -z "$2" ] || dpkg --compare-versions "$1" gt "$2"; }

vm_exists() { virsh -c qemu:///system dominfo "$REHEARSAL_NAME" >/dev/null 2>&1; }

# hold_is_fresh -- a hold exists and is younger than HOLD_STALE_MINUTES.
hold_is_fresh() { [ -n "$(find "$HOLD" -maxdepth 0 -mmin "-${HOLD_STALE_MINUTES}" 2>/dev/null)" ]; }

# The same check as infra/scripts/rehearsal-snapshot.sh.
has_ready_snapshot() { virsh -q -c qemu:///system snapshot-list --name "$REHEARSAL_NAME" 2>/dev/null | grep -qx "$SNAPSHOT"; }

# The commit a release was built from: build-deb.sh puts +g<short hash> in the version.
release_commit() { [[ "$1" =~ \+g([0-9a-f]{7,40})$ ]] && echo "${BASH_REMATCH[1]}"; }

# fail_lines LOG... -- the suites' FAIL lines, colour codes removed.
fail_lines() {
  local f
  for f in "$@"; do
    [ -f "$f" ] || continue
    sed 's/\x1b\[[0-9;]*m//g' "$f" | grep -E '^FAIL' || true
  done | head -n "$MAX_FAIL_LINES"
}

# check_labels LOG... -- the failed checks, each cut to its label.  The lines
# can carry response bodies, status payloads and log tails, and the labels go
# to a public issue, so everything after the label, the host name, any path
# under HOME and backticks are removed.
check_labels() {
  local line label host home
  host=$(hostname)
  home=${HOME%/}
  while IFS= read -r line; do
    label=${line#FAIL}
    label=${label#"${label%%[![:space:]]*}"}
    label=${label%% \(*}
    label=${label%%: *}
    label=${label%%\{*}
    label=${label%%\[*}
    label=${label//\`/\'}
    [ -z "$home" ] || label=${label//"$home"/<path>}
    [ -z "$host" ] || label=${label//"$host"/<host>}
    printf '%s\n' "${label:0:100}"
  done < <(fail_lines "$@")
}

# prune_runs DIR KEEP -- keep the newest KEEP run directories; names sort by date.
prune_runs() {
  local old
  find "$1" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort | head -n "-$2" | while read -r old; do
    rm -rf "${1:?}/${old}"
  done
}

# ── Steps ───────────────────────────────────────────────────────────

# STEP NAME FUNCTION ARGS... -- one step into its own log; a failure is recorded.
# The function runs in a fresh bash that sources this file, so errexit holds
# for every command in it: bash ignores errexit anywhere under a caller's
# "||" or "if", and the caller does call step that way.  It cannot set this
# shell's variables: steps hand values on through files in RUN.
step() {
  local name="$1" log rc=0
  shift
  if [ -n "$DRY_RUN" ]; then
    echo "  would run: ${name} ($*)"
    return 0
  fi
  log="${RUN}/$(printf '%02d' $(($(find "$RUN" -maxdepth 1 -name '*.log' | wc -l) + 1)))-${name//[^A-Za-z0-9.+-]/-}.log"
  log "${name}..."
  bash -c 'set -euo pipefail; . "$1"; RUN=$2; IP=$3; SIGNIN_DIR=$4; shift 4; "$@"' \
    portikus-step "$SELF" "$RUN" "$IP" "$SIGNIN_DIR" "$@" >"$log" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then
    FAILED+=("$name")
    log "${name} failed (exit ${rc}); log ${log}"
    return "$rc"
  fi
}

M() { make -C "$CHECKOUT" --no-print-directory TOFU_ENV=rehearsal-libvirt "$@"; }
vm() { ssh -n -o BatchMode=yes -o ConnectTimeout=15 "deploy@${IP}" "$@"; }
vm_stdin() { ssh -o BatchMode=yes -o ConnectTimeout=15 "deploy@${IP}" "$@"; }

# The release's own tests and image recipe, so build-workspace-image's
# recipe check matches the package.  Another commit's tests would not test
# this release, so a release whose commit is unknown fails the run.
prepare_checkout() { # VERSION
  local commit
  [ -d "${CHECKOUT}/.git" ] || git clone --quiet "https://github.com/${REPO}.git" "$CHECKOUT"
  git -C "$CHECKOUT" fetch --quiet --prune origin
  commit=$(release_commit "$1" || true)
  if [ -z "$commit" ] || ! git -C "$CHECKOUT" rev-parse --verify --quiet "${commit}^{commit}" >/dev/null; then
    echo "no commit for $1 in origin, so its tests cannot be run"
    return 1
  fi
  git -C "$CHECKOUT" reset --hard --quiet "$commit"
  git -C "$CHECKOUT" clean -fdq
  git -C "$CHECKOUT" log -1 --oneline
}

# The smoke test starts the mock LMS with pnpm from the checkout.
install_dependencies() {
  local want dir
  want=$(tr -d '[:space:]v' <"${CHECKOUT}/.nvmrc")
  dir=$(find "${NVM_DIR:-${HOME}/.nvm}/versions/node" -mindepth 1 -maxdepth 1 -name "v${want}.*" 2>/dev/null | sort -V | tail -1 || true)
  [ -n "$dir" ] || { echo "no Node ${want} under ~/.nvm; run nvm install ${want}"; return 1; }
  echo "${dir}/bin" >"${RUN}/node-bin"
  PATH="${dir}/bin:${PATH}" corepack pnpm --dir "$CHECKOUT" install --frozen-lockfile
}

create_vm() { echo yes | M rehearsal-up; }
destroy_vm() { echo yes | M rehearsal-destroy; }
rollback_vm() { M rehearsal-rollback; }

vm_address() {
  IP=$(M -s rehearsal-address || true)
  [ -n "$IP" ] || { echo "no rehearsal VM address in the OpenTofu state"; return 1; }
  ssh-keygen -R "$IP" >/dev/null 2>&1 || true
  ssh-keyscan -T 10 "$IP" 2>/dev/null >>"${HOME}/.ssh/known_hosts"
  [ "$(vm hostname)" = "$REHEARSAL_NAME" ] || { echo "${IP} is not ${REHEARSAL_NAME}"; return 1; }
  echo "$IP" >"${RUN}/vm.ip"
  echo "VM ${IP}"
}

# docs/INSTALL.md, "Add the package repository": the key must be the archive key.
add_repository() {
  local want got
  want=$(gpg --show-keys --with-colons "${CHECKOUT}/packaging/portikus-archive-keyring.asc" | awk -F: '$1 == "fpr" { print $10; exit }')
  vm "sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl gpg"
  vm "sudo curl -fsSL -o /usr/share/keyrings/portikus-archive-keyring.gpg ${APT_BASE}/portikus-archive-keyring.gpg \
    && echo 'deb [signed-by=/usr/share/keyrings/portikus-archive-keyring.gpg] ${APT_BASE} trixie main' | sudo tee /etc/apt/sources.list.d/portikus.list"
  got=$(vm "gpg --show-keys --with-colons /usr/share/keyrings/portikus-archive-keyring.gpg" | awk -F: '$1 == "fpr" { print $10; exit }')
  if [ -z "$want" ] || [ "$got" != "$want" ]; then
    echo "the fetched key ${got} is not the archive key ${want}"
    return 1
  fi
  vm "sudo apt-get update"
}

# The preseeded answers install-test.sh gives, plus the documented hand edit
# that names the SSH account the smoke test uses (docs/INSTALL.md,
# "Changing your answers").  The workspace image comes from make
# build-workspace-image later, as on every rehearsal VM.  The version is
# pinned, so a release published during the run is not the one installed.
install_package() { # VERSION
  vm_stdin "sudo install -d -m 0755 /etc/portikus && sudo tee /etc/portikus/portikus.yaml >/dev/null" <<EOF
portikus_operator_user: deploy
EOF
  vm_stdin "sudo debconf-set-selections" <<EOF
portikus portikus/public_host string ${PUBLIC_HOST}
portikus portikus/admin_email string ${ADMIN_EMAIL}
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select /dev/vdb
portikus portikus/storage_confirm boolean true
EOF
  vm "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y portikus=$1 2>&1" | tee "${RUN}/apt-install.txt"
  grep -q "Portikus setup is running in the background" "${RUN}/apt-install.txt" \
    || { echo "postinst did not start setup"; return 1; }
  vm "dpkg-query -W -f '\${Version}' portikus" >"${RUN}/installed.version"
  echo "installed $(cat "${RUN}/installed.version")"
}

# The kept VM's snapshot may hold a local build newer than the release.
# Installing the release would downgrade the code over a newer database
# schema, which no operator does, so that night is not a test: the step
# leaves the snapshot's version in RUN for the caller to skip on.
compare_versions() { # VERSION
  local held
  held=$(vm "dpkg-query -W -f '\${Version}' portikus")
  echo "the kept VM holds ${held}; the release is $1"
  if dpkg --compare-versions "$1" lt "$held"; then echo "$held" >"${RUN}/snapshot-newer"; fi
}

# The kept VM: the release, checked against the archive key by the
# release's own fetch-published-deb.sh, installed over main's state.  A
# reinstall, so a release equal to the snapshot's version still runs the
# upgrade's setup.
upgrade_package() {
  local deb="${RUN}/portikus.deb"
  bash "${CHECKOUT}/packaging/tests/fetch-published-deb.sh" "$deb"
  scp -q -o BatchMode=yes "$deb" "deploy@${IP}:/tmp/portikus-nightly.deb"
  vm "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --reinstall /tmp/portikus-nightly.deb 2>&1; rc=\$?; rm -f /tmp/portikus-nightly.deb; exit \$rc" \
    | tee "${RUN}/apt-install.txt"
  grep -q "Portikus setup is running in the background" "${RUN}/apt-install.txt" \
    || { echo "the upgrade did not start setup"; return 1; }
  vm "dpkg-query -W -f '\${Version}' portikus" >"${RUN}/installed.version"
  echo "installed $(cat "${RUN}/installed.version")"
}

follow_setup() {
  vm "sudo portikus setup --follow"
  [ "$(vm "systemctl show -p ActiveState --value portikus-setup.service")" = inactive ]
}

# The remote half is infra/tests/first-signin-remote.sh from the checkout, which
# is at the release's commit, so the flow matches the release.  This half writes
# the sign-in file: three lines, owner-only: the email, the new password and the
# second factor's secret.
first_signin() {
  local signin="${SIGNIN_DIR}/admin-signin" remote="${CHECKOUT}/infra/tests/first-signin-remote.sh"
  [ -f "$remote" ] || { echo "the release's checkout has no infra/tests/first-signin-remote.sh"; return 1; }
  (umask 077 && { echo "$ADMIN_EMAIL"; openssl rand -base64 24 | tr -d '\n'; echo; } >"$signin")
  scp -q -o BatchMode=yes "$remote" "deploy@${IP}:/tmp/first-signin.sh"
  scp -q -o BatchMode=yes "${CHECKOUT}/infra/tests/totp.py" "deploy@${IP}:/tmp/totp.py"
  sed -n 2p "$signin" | tr -d '\n' | vm_stdin "sudo bash /tmp/first-signin.sh '${PUBLIC_HOST}' '${ADMIN_EMAIL}' /root/portikus-nightly; rc=\$?; rm -f /tmp/first-signin.sh; exit \$rc"
  vm "sudo cat /root/portikus-nightly/totp" >>"$signin"
  [ "$(wc -l <"$signin")" -eq 3 ]
}

# So the smoke test's LTI checks run rather than skip (docs/OPERATIONS.md,
# "Trying it with the mock LMS").
register_mock_lms() {
  vm "sudo grep -q '^portikus_lti_platforms_file:' /etc/portikus/portikus.yaml \
    || { sudo sed -i -e '\$a\\' /etc/portikus/portikus.yaml \
      && echo 'portikus_lti_platforms_file: /etc/portikus/lti-platforms.source.json' | sudo tee -a /etc/portikus/portikus.yaml >/dev/null; }"
  M lti-mock-register
}

# So the smoke test's sign-in trial runs rather than skips; it reruns setup.
place_mock_oidc() { M rehearsal-oidc-mock; }

build_image() { M build-workspace-image; }
snapshot() { M rehearsal-snapshot; }

smoke() {
  PATH="$(cat "${RUN}/node-bin"):${PATH}" M smoke-test PORTIKUS_PUBLIC_HOST="$PUBLIC_HOST" PORTIKUS_PUBLIC_PORT=443 \
    PORTIKUS_SMOKE_SIGNIN_FILE="${SIGNIN_DIR}/admin-signin"
}

security() { M security-test PORTIKUS_PUBLIC_HOST="$PUBLIC_HOST" PORTIKUS_PUBLIC_PORT=443; }

# Four students and one abusive workspace (SPEC.md 25.2): about 20 minutes,
# most of it the shortened steady phase and the noisy phase.  The
# per-workspace memory is the measured figure, not the preflight's
# conservative default, so five fit the small rehearsal VM.
noisy_neighbour() {
  LOAD_STEADY_SECONDS=300 LOAD_NOISY_SECONDS=600 LOAD_MIB_PER_WORKSPACE=600 LOAD_OUT="$RUN" \
    M load-test N=5 PORTIKUS_PUBLIC_HOST="$PUBLIC_HOST" PORTIKUS_PUBLIC_PORT=443
}

# ── Reporting ───────────────────────────────────────────────────────

# Values for a curl config read from standard input: quoted, with
# backslashes, quotes and newlines escaped.
curl_quote() {
  local v=${1//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//$'\n'/\\n}
  printf '"%s"' "$v"
}

# pushover TITLE MESSAGE -- the keys go to curl on standard input, never
# on a command line ps can show.  Missing keys are a warning only.
pushover() {
  local token user
  if [ ! -f "$PUSHOVER_KEYS" ]; then
    log "warning: no ${PUSHOVER_KEYS}, so no Pushover notice"
    return 0
  fi
  token=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("appToken", ""))' "$PUSHOVER_KEYS" 2>/dev/null || true)
  user=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("userKey", ""))' "$PUSHOVER_KEYS" 2>/dev/null || true)
  if [ -z "$token" ] || [ -z "$user" ]; then
    log "warning: ${PUSHOVER_KEYS} lacks appToken or userKey, so no Pushover notice"
    return 0
  fi
  {
    echo "form-string = $(curl_quote "token=${token}")"
    echo "form-string = $(curl_quote "user=${user}")"
    echo "form-string = $(curl_quote "title=$1")"
    echo "form-string = $(curl_quote "message=$2")"
  } | curl -fsS -o /dev/null --max-time 30 -K - https://api.pushover.net/1/messages.json \
    || log "warning: the Pushover notice was not sent"
}

# report_text VERSION LABELS STEP... -- the short text for the issue and for
# Pushover.  The issue is public, so it names only the release, the failed
# steps and the check labels; the full lines stay in the run log.
report_text() {
  local version="${1//\`/}" labels="$2"
  shift 2
  echo "The scheduled rehearsal run failed for release ${version}."
  echo ""
  echo "Failed steps:"
  printf -- '- %s\n' "$@"
  if [ -n "$labels" ]; then
    echo ""
    echo "Failed checks:"
    echo "- ${labels//$'\n'/$'\n'- }"
  fi
  echo ""
  echo "The full lines are in the run log on the rehearsal host."
}

# report VERSION STEP... -- comment on the open issue, or open one, then Pushover.
report() {
  local version="$1" labels body number url text
  shift
  labels=$(check_labels "${RUN}"/*smoke*.log "${RUN}"/*security*.log "${RUN}"/*noisy*.log)
  body=$(report_text "$version" "$labels" "$@")
  number=$(gh issue list --repo "$REPO" --label bug --state open --search "\"${ISSUE_TITLE}\" in:title" \
    --json number,title --jq "map(select(.title == \"${ISSUE_TITLE}\")) | .[0].number // empty" 2>>"${RUN}/report.log") || number=""
  if [ -n "$number" ]; then
    url=$(printf '%s\n' "$body" | gh issue comment "$number" --repo "$REPO" --body-file - 2>>"${RUN}/report.log") || url=""
  else
    url=$(printf '%s\n' "$body" | gh issue create --repo "$REPO" --label bug --title "$ISSUE_TITLE" --body-file - 2>>"${RUN}/report.log") || url=""
  fi
  if [ -n "$url" ]; then log "reported: ${url}"; else log "warning: the GitHub report failed; see ${RUN}/report.log"; fi
  text="${body}"$'\n'"${url:-No GitHub issue was made.}"
  pushover "Portikus rehearsal failed" "${text:0:${PUSHOVER_MAX}}"
}

# ── Skips ───────────────────────────────────────────────────────────

# note_skip WHY -- count a night that did not test because a VM exists or the
# lock is held; the third one in a row sends one Pushover notice.
note_skip() {
  local n
  mkdir -p "$STATE"
  n=$(cat "${STATE}/skips" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" >"${STATE}/skips"
  if [ "$n" -eq "$SKIPS_BEFORE_NOTICE" ]; then
    pushover "Portikus rehearsal skipped" \
      "The scheduled rehearsal run has skipped ${n} nights in a row: $1. Look for a rehearsal VM left up, a stuck make rehearsal-up, or a ready snapshot newer than the release."
  fi
}

# A run that did not skip ends the streak.
reset_skips() { rm -f "${STATE}/skips"; }

# ── The run ─────────────────────────────────────────────────────────

finish() {
  local rc=$? version installed
  trap - EXIT
  set +e
  if [ -n "$KEPT" ]; then
    [ -z "$ROLLED" ] || step "roll the kept VM back to ${SNAPSHOT} (make rehearsal-rollback)" rollback_vm
  elif [ -n "$VM_MADE" ] || [ -n "$CREATE_FROM_EMPTY" ]; then
    step "destroy the rehearsal VM (make rehearsal-destroy)" destroy_vm
  fi
  [ -z "$SIGNIN_DIR" ] || rm -rf "$SIGNIN_DIR"
  # A failed final rollback leaves the kept VM off its snapshot, so it is reported even on a skipped night.
  if [ -n "$SKIPPED" ] && [ "${#FAILED[@]}" -eq 0 ]; then
    note_skip "$SKIPPED"
    exit 0
  fi
  reset_skips
  version=$(cat "${RUN}/target.version")
  installed=$(cat "${RUN}/installed.version" 2>/dev/null || true)
  # The checkout's suites tested this release only if apt installed it.
  if [ -n "$installed" ] && [ "$installed" != "$version" ]; then
    FAILED+=("the installed release ${installed} is not the release under test ${version}")
  fi
  if [ "${#FAILED[@]}" -eq 0 ] && [ "$rc" -ne 0 ]; then FAILED+=("the run script itself (exit ${rc})"); fi
  if [ "${#FAILED[@]}" -gt 0 ]; then
    report "$version" "${FAILED[@]}"
    log "FAILED: ${version}; logs in ${RUN}"
    exit 1
  fi
  echo "$version" >"${STATE}/last-tested"
  log "passed: ${version}"
  exit 0
}

run_steps() { # VERSION
  step "fetch the checkout at the release's commit" prepare_checkout "$1" || return 0
  step "install the checkout's dependencies" install_dependencies || return 0
  if [ -n "$KEPT" ]; then
    kept_steps "$1" || return 0
  else
    fresh_steps "$1" || return 0
  fi
  # Every suite runs even when an earlier one fails, so one report holds all.
  step "smoke test with a Dex sign-in (make smoke-test)" smoke || true
  step "security suite (make security-test)" security || true
  step "noisy-neighbour run (make load-test N=5)" noisy_neighbour || true
}

# The kept VM, from its "ready" snapshot of main.  A failed step, or a
# snapshot newer than the release, returns non-zero, so the suites do not run.
kept_steps() { # VERSION
  local held
  [ -n "$DRY_RUN" ] || ROLLED=1
  step "roll the kept VM back to ${SNAPSHOT} (make rehearsal-rollback)" rollback_vm || return 1
  step "check the VM and its address" vm_address || return 1
  [ -n "$DRY_RUN" ] || IP=$(cat "${RUN}/vm.ip")
  step "compare the release with the kept VM's version" compare_versions "$1" || return 1
  if [ -z "$DRY_RUN" ] && [ -f "${RUN}/snapshot-newer" ]; then
    held=$(cat "${RUN}/snapshot-newer")
    log "not tested: the kept VM holds ${held}, newer than the release $1; take a new ${SNAPSHOT} snapshot from the release or an older build to test it"
    SKIPPED="the kept VM's ${SNAPSHOT} snapshot is newer than the release"
    return 1
  fi
  step "upgrade to the release (apt install of the published package)" upgrade_package || return 1
  step "follow setup to its end" follow_setup || return 1
  # The upgrade leaves the snapshot's settings, which carry neither mock.
  # The OIDC placement reruns setup and keeps every other setting, so the LMS
  # registration goes last and both are in force for the suites.
  step "place the mock OIDC provider (make rehearsal-oidc-mock)" place_mock_oidc || return 1
  step "trust the mock LMS on the VM (make lti-mock-register)" register_mock_lms || return 1
}

# A fresh VM.  A failed step returns non-zero, so the suites do not run.
fresh_steps() { # VERSION
  if [ -z "$DRY_RUN" ]; then
    # The check at the start was minutes ago, so it is made again under the
    # lock, right before the create.
    if vm_exists; then
      log "skipped: ${REHEARSAL_NAME} appeared during the run, so someone is using the rehearsal VM"
      SKIPPED="a rehearsal VM exists"
      return 1
    fi
    CREATE_FROM_EMPTY=1
  fi
  step "create the rehearsal VM (make rehearsal-up)" create_vm || return 1
  [ -n "$DRY_RUN" ] || VM_MADE=1
  step "check the VM and its address" vm_address || return 1
  [ -n "$DRY_RUN" ] || IP=$(cat "${RUN}/vm.ip")
  step "add the published apt repository" add_repository || return 1
  step "apt install portikus" install_package "$1" || return 1
  step "follow setup to its end" follow_setup || return 1
  step "first sign-in: new password, second factor, acceptable use" first_signin || return 1
  step "trust the mock LMS on the VM (make lti-mock-register)" register_mock_lms || return 1
  step "build the workspace image (make build-workspace-image)" build_image || return 1
  step "snapshot the VM (make rehearsal-snapshot)" snapshot || return 1
}

main() {
  local newest last packages
  case "${1:-}" in
    "") ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "Usage: $0 [--dry-run]" >&2; return 2 ;;
  esac
  # Nested makes must not inherit a VM_IP that could name another VM.
  unset MAKEFLAGS MFLAGS VM_IP PORTIKUS_DEB PORTIKUS_USERS_FILE
  if [ -z "$DRY_RUN" ]; then
    mkdir -p "${STATE}/runs" "$(dirname "$LOCK")"
    exec 9>>"$LOCK"
    if ! flock -n 9; then
      log "skipped: the rehearsal lock ${LOCK} is held by another run or by a make rehearsal-up or rehearsal-destroy"
      note_skip "the rehearsal lock is held"
      return 0
    fi
    # Every make this run starts takes the same lock and must not wait on us.
    export REHEARSAL_LOCK_HELD=1
  fi
  # A VM is the kept one only with its snapshot and sign-in file; without
  # them it is someone's VM in the middle of a run, so the night is a skip.
  if vm_exists; then
    if ! has_ready_snapshot; then
      log "skipped: ${REHEARSAL_NAME} exists without a ${SNAPSHOT} snapshot, so it is not the kept VM; take one with make rehearsal-snapshot"
      [ -n "$DRY_RUN" ] || note_skip "the rehearsal VM has no ${SNAPSHOT} snapshot"
      return 0
    fi
    if [ ! -f "$KEPT_SIGNIN" ]; then
      log "skipped: the kept VM has no sign-in file ${KEPT_SIGNIN}; save the one for its ${SNAPSHOT} snapshot there, mode 0600"
      [ -n "$DRY_RUN" ] || note_skip "the kept VM has no sign-in file"
      return 0
    fi
    if hold_is_fresh; then
      log "skipped: the rehearsal VM is held ($(tr '\n' ' ' <"$HOLD")); make rehearsal-release ends the hold"
      [ -n "$DRY_RUN" ] || note_skip "the rehearsal VM is held"
      return 0
    fi
    [ ! -e "$HOLD" ] || log "ignoring the stale hold ${HOLD}, older than 12 hours: $(tr '\n' ' ' <"$HOLD")"
    KEPT=1
  fi
  # Only decides whether to test; apt checks the signatures at install.
  packages=$(curl -fsS --max-time 60 "${APT_BASE}/dists/trixie/main/binary-amd64/Packages") \
    || { log "cannot read ${APT_BASE}; trying again next time"; return 1; }
  newest=$(newest_version <<<"$packages") || { log "no portikus package in ${APT_BASE}"; return 1; }
  last=$(cat "${STATE}/last-tested" 2>/dev/null || true)
  if ! is_newer "$newest" "$last"; then
    log "nothing new: the newest release ${newest} was tested"
    return 0
  fi
  if [ -n "$KEPT" ]; then
    log "testing ${newest} on the kept VM ${REHEARSAL_NAME}; last tested ${last:-none}"
  else
    log "testing ${newest} on a new VM; last tested ${last:-none}"
  fi
  if [ -n "$DRY_RUN" ]; then
    run_steps "$newest"
    if [ -n "$KEPT" ]; then
      echo "  would run: roll the kept VM back to ${SNAPSHOT} (make rehearsal-rollback), on every exit path; never destroy it or replace its snapshot"
    else
      echo "  would run: destroy the rehearsal VM (make rehearsal-destroy), on every exit path"
    fi
    echo "  would report a failure on the open \"${ISSUE_TITLE}\" issue and by Pushover"
    return 0
  fi
  RUN="${STATE}/runs/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$RUN"
  prune_runs "${STATE}/runs" "$KEEP_RUNS"
  echo "$newest" >"${RUN}/target.version"
  SIGNIN_DIR=$(mktemp -d "${TMPDIR:-/tmp}/portikus-nightly.XXXXXX")
  chmod 0700 "$SIGNIN_DIR"
  trap finish EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  # A private copy, so the smoke test's mode check holds whatever the original's mode.
  [ -z "$KEPT" ] || install -m 0600 "$KEPT_SIGNIN" "${SIGNIN_DIR}/admin-signin"
  run_steps "$newest"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
