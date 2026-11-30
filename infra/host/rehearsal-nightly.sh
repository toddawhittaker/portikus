#!/usr/bin/env bash
# The scheduled rehearsal run (docs/WORKFLOW.md, "Scheduled rehearsal run").
# When the newest published Portikus release is newer than the last one
# tested, it builds a fresh rehearsal VM, installs that release with apt as
# docs/INSTALL.md tells an operator to, signs in as the administrator, builds
# the workspace image, snapshots the VM, runs the full smoke test with a Dex
# sign-in and the security suite, and destroys the VM on every exit path.
# A failure is reported on a GitHub issue and by Pushover.
#
# It never touches a rehearsal VM someone else made: if one exists at the
# start, the run is skipped.  The make targets run from a clone of its own,
# so a developer's checkout is never touched.
#
# Usage: rehearsal-nightly.sh [--dry-run]
#   --dry-run  read the newest release and whether a VM exists, print the
#              steps a run would take, and change nothing
set -euo pipefail

# The test overrides these three with paths under a temporary directory.
STATE="${PORTIKUS_NIGHTLY_STATE:-${HOME}/.local/state/portikus/rehearsal-nightly}"
CHECKOUT="${PORTIKUS_NIGHTLY_CHECKOUT:-${HOME}/.local/share/portikus/rehearsal-nightly/checkout}"
PUSHOVER_KEYS="${PORTIKUS_NIGHTLY_PUSHOVER:-${HOME}/.config/portikus/rehearsal-pushover.json}"

REPO=toddawhittaker/portikus
APT_BASE=https://toddawhittaker.github.io/portikus/apt
REHEARSAL_NAME=portikus-rehearsal
# The same site name and administrator as infra/tests/install-test.sh.
PUBLIC_HOST=rehearsal.portikus.thewhittakers.org
ADMIN_EMAIL="admin@${PUBLIC_HOST}"
KEEP_RUNS=14
ISSUE_TITLE="Scheduled rehearsal failed"
MAX_FAIL_LINES=50

DRY_RUN=""
RUN=""
IP=""
SIGNIN_DIR=""
VM_MADE=""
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

# prune_runs DIR KEEP -- keep the newest KEEP run directories; names sort by date.
prune_runs() {
  local old
  find "$1" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort | head -n "-$2" | while read -r old; do
    rm -rf "${1:?}/${old}"
  done
}

# ── Steps ───────────────────────────────────────────────────────────

# STEP NAME CMD... -- one step into its own log; a failure is recorded.
# The command runs in a subshell with errexit, so it cannot set this
# shell's variables: steps hand values on through files in RUN.
step() {
  local name="$1" log rc
  shift
  if [ -n "$DRY_RUN" ]; then
    echo "  would run: ${name} ($*)"
    return 0
  fi
  log="${RUN}/$(printf '%02d' $(($(find "$RUN" -maxdepth 1 -name '*.log' | wc -l) + 1)))-${name//[^A-Za-z0-9.+-]/-}.log"
  log "${name}..."
  set +e
  (set -e; "$@") >"$log" 2>&1
  rc=$?
  set -e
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
# recipe check matches the package; origin/main when the commit is unknown.
prepare_checkout() { # VERSION
  local commit
  [ -d "${CHECKOUT}/.git" ] || git clone --quiet "https://github.com/${REPO}.git" "$CHECKOUT"
  git -C "$CHECKOUT" fetch --quiet --prune origin
  commit=$(release_commit "$1" || true)
  if [ -z "$commit" ] || ! git -C "$CHECKOUT" rev-parse --verify --quiet "${commit}^{commit}" >/dev/null; then
    echo "no commit for $1 in origin; using origin/main"
    commit=origin/main
  fi
  git -C "$CHECKOUT" reset --hard --quiet "$commit"
  git -C "$CHECKOUT" clean -fdq
  git -C "$CHECKOUT" log -1 --oneline
}

# The smoke test starts the mock LMS with pnpm from the checkout.
install_dependencies() {
  local want dir
  want=$(tr -d '[:space:]v' <"${CHECKOUT}/.nvmrc")
  dir=$(find "${NVM_DIR:-${HOME}/.nvm}/versions/node" -mindepth 1 -maxdepth 1 -name "v${want}.*" 2>/dev/null | sort -V | tail -1)
  [ -n "$dir" ] || { echo "no Node ${want} under ~/.nvm; run nvm install ${want}"; return 1; }
  echo "${dir}/bin" >"${RUN}/node-bin"
  PATH="${dir}/bin:${PATH}" corepack pnpm --dir "$CHECKOUT" install --frozen-lockfile
}

create_vm() { echo yes | M rehearsal-up; }
destroy_vm() { echo yes | M rehearsal-destroy; }

vm_address() {
  IP=$(M -s rehearsal-address)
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
# build-workspace-image later, as on every rehearsal VM.
install_package() {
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
  vm "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y portikus 2>&1" | tee "${RUN}/apt-install.txt"
  grep -q "Portikus setup is running in the background" "${RUN}/apt-install.txt" \
    || { echo "postinst did not start setup"; return 1; }
  vm "dpkg-query -W -f '\${Version}' portikus" >"${RUN}/installed.version"
  echo "installed $(cat "${RUN}/installed.version")"
}

follow_setup() {
  vm "sudo portikus setup --follow"
  [ "$(vm "systemctl show -p ActiveState --value portikus-setup.service")" = inactive ]
}

# As install-test.sh's first_signin: sign in through Caddy and Dex with the
# one-time password, which never leaves the VM, choose a new password,
# enrol the second factor (SPEC.md section 24.13) and accept the
# acceptable-use statement.  The sign-in file gets three lines: the email,
# the new password and the second factor's secret, owner-only.
first_signin() {
  local signin="${SIGNIN_DIR}/admin-signin" script="${SIGNIN_DIR}/first-signin.sh"
  (umask 077 && { echo "$ADMIN_EMAIL"; openssl rand -base64 24 | tr -d '\n'; echo; } >"$signin")
  cat >"$script" <<EOF
set -euo pipefail
umask 077
t=/root/portikus-nightly
rm -rf "\$t"; mkdir "\$t"
cat >"\$t/new"
tr -d '\n' </etc/portikus/admin-password >"\$t/current"
A='https://${PUBLIC_HOST}'
C="curl -s --cacert /etc/portikus/caddy-root.crt -c \$t/jar -b \$t/jar"
page=\$(\$C -L -o /dev/null -w '%{url_effective}' "\$A/auth/login")
page=\$(\$C -L -o /dev/null -w '%{url_effective}' "\$(printf '%s' "\$page" | sed 's|/dex/auth?|/dex/auth/local?|')")
\$C -L -o /dev/null -H "Origin: \$A" --data-urlencode 'login=${ADMIN_EMAIL}' --data-urlencode "password@\$t/current" "\$page"
\$C "\$A/auth/me" | python3 -c 'import json,sys; m=json.load(sys.stdin); sys.exit(0 if m["role"] == "administrator" and m["mustChangePassword"] else 1)'
python3 -c 'import json,sys; print(json.dumps({"currentPassword": open(sys.argv[1]).read(), "newPassword": open(sys.argv[2]).read()}))' "\$t/current" "\$t/new" >"\$t/body"
code=\$(\$C -o /dev/null -w '%{http_code}' -X POST -H "Origin: \$A" -H 'Content-Type: application/json' --data-binary @"\$t/body" "\$A/me/password")
rm -f "\$t/body" "\$t/current" "\$t/new"
echo "POST /me/password: \$code"
test "\$code" = 204 || test "\$code" = 200
\$C -X POST -H "Origin: \$A" -H 'Content-Type: application/json' -d '{}' "\$A/me/second-factor/totp/start" >"\$t/enrol"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["secret"])' "\$t/enrol" >"\$t/totp"
python3 -c 'import json,sys; print(json.dumps({"token": json.load(open(sys.argv[1]))["token"], "code": sys.argv[2]}))' \
  "\$t/enrol" "\$(python3 /tmp/totp.py <"\$t/totp")" >"\$t/body"
code=\$(\$C -o /dev/null -w '%{http_code}' -X POST -H "Origin: \$A" -H 'Content-Type: application/json' --data-binary @"\$t/body" "\$A/me/second-factor/totp")
rm -f "\$t/body" "\$t/enrol"
echo "POST /me/second-factor/totp: \$code"
test "\$code" = 200
version=\$(\$C "\$A/me/acceptable-use" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')
code=\$(\$C -o /dev/null -w '%{http_code}' -X POST -H "Origin: \$A" -H 'Content-Type: application/json' -d "{\"version\":\$version}" "\$A/me/acceptable-use")
echo "POST /me/acceptable-use: \$code"
\$C "\$A/auth/me" | python3 -c 'import json,sys; m=json.load(sys.stdin); sys.exit(1 if m["mustChangePassword"] or m.get("mustAcceptUse") else 0)'
EOF
  scp -q -o BatchMode=yes "$script" "deploy@${IP}:/tmp/first-signin.sh"
  scp -q -o BatchMode=yes "${CHECKOUT}/infra/tests/totp.py" "deploy@${IP}:/tmp/totp.py"
  sed -n 2p "$signin" | tr -d '\n' | vm_stdin "sudo bash /tmp/first-signin.sh; rc=\$?; rm -f /tmp/first-signin.sh; exit \$rc"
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

build_image() { M build-workspace-image; }
snapshot() { M rehearsal-snapshot; }

smoke() {
  PATH="$(cat "${RUN}/node-bin"):${PATH}" M smoke-test PORTIKUS_PUBLIC_HOST="$PUBLIC_HOST" PORTIKUS_PUBLIC_PORT=443 \
    PORTIKUS_SMOKE_SIGNIN_FILE="${SIGNIN_DIR}/admin-signin"
}

security() { M security-test PORTIKUS_PUBLIC_HOST="$PUBLIC_HOST" PORTIKUS_PUBLIC_PORT=443; }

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

# issue_body VERSION LOGDIR FAILLINES STEP...
issue_body() {
  local version="$1" logdir="$2" lines="$3"
  shift 3
  echo "The scheduled rehearsal run on $(hostname) failed for release \`${version}\`."
  echo ""
  echo "Failed steps:"
  printf -- '- %s\n' "$@"
  echo ""
  if [ -n "$lines" ]; then
    echo "FAIL lines:"
    echo ""
    echo '```'
    echo "$lines"
    echo '```'
  else
    echo "No FAIL lines; the step's log says why."
  fi
  echo ""
  echo "Logs: \`${logdir}\` on $(hostname)."
}

# report VERSION STEP... -- comment on the open issue, or open one, then Pushover.
report() {
  local version="$1" lines body number url
  shift
  lines=$(fail_lines "${RUN}"/*smoke*.log "${RUN}"/*security*.log)
  body=$(issue_body "$version" "$RUN" "$lines" "$@")
  number=$(gh issue list --repo "$REPO" --label bug --state open --search "\"${ISSUE_TITLE}\" in:title" \
    --json number,title --jq "map(select(.title == \"${ISSUE_TITLE}\")) | .[0].number // empty" 2>>"${RUN}/report.log") || number=""
  if [ -n "$number" ]; then
    url=$(printf '%s\n' "$body" | gh issue comment "$number" --repo "$REPO" --body-file - 2>>"${RUN}/report.log") || url=""
  else
    url=$(printf '%s\n' "$body" | gh issue create --repo "$REPO" --label bug --title "$ISSUE_TITLE" --body-file - 2>>"${RUN}/report.log") || url=""
  fi
  if [ -n "$url" ]; then log "reported: ${url}"; else log "warning: the GitHub report failed; see ${RUN}/report.log"; fi
  pushover "Portikus rehearsal failed" \
    "Release ${version}: $(IFS=,; echo "$*"). $(printf '%s' "$lines" | grep -c . || true) FAIL lines. ${url:-No GitHub issue: see the log.} Logs: ${RUN} on $(hostname)"
}

# ── The run ─────────────────────────────────────────────────────────

finish() {
  local rc=$? version
  trap - EXIT
  set +e
  if [ -n "$VM_MADE" ]; then
    step "destroy the rehearsal VM (make rehearsal-destroy)" destroy_vm
  fi
  [ -z "$SIGNIN_DIR" ] || rm -rf "$SIGNIN_DIR"
  version=$(cat "${RUN}/installed.version" 2>/dev/null || cat "${RUN}/target.version")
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
  [ -n "$DRY_RUN" ] || VM_MADE=1
  step "create the rehearsal VM (make rehearsal-up)" create_vm || return 0
  step "check the VM and its address" vm_address || return 0
  [ -n "$DRY_RUN" ] || IP=$(cat "${RUN}/vm.ip")
  step "add the published apt repository" add_repository || return 0
  step "apt install portikus" install_package || return 0
  step "follow setup to its end" follow_setup || return 0
  step "first sign-in: new password, second factor, acceptable use" first_signin || return 0
  step "trust the mock LMS on the VM (make lti-mock-register)" register_mock_lms || return 0
  step "build the workspace image (make build-workspace-image)" build_image || return 0
  step "snapshot the VM (make rehearsal-snapshot)" snapshot || return 0
  # Both suites run even when the first fails, so one report holds both.
  step "smoke test with a Dex sign-in (make smoke-test)" smoke || true
  step "security suite (make security-test)" security || true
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
    mkdir -p "${STATE}/runs"
    exec 9>>"${STATE}/lock"
    flock -n 9 || { log "skipped: another run holds ${STATE}/lock"; return 0; }
  fi
  if vm_exists; then
    log "skipped: ${REHEARSAL_NAME} exists, so someone is using the rehearsal VM"
    return 0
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
  log "testing ${newest}; last tested ${last:-none}"
  if [ -n "$DRY_RUN" ]; then
    run_steps "$newest"
    echo "  would run: destroy the rehearsal VM (make rehearsal-destroy), on every exit path"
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
  run_steps "$newest"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
