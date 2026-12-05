#!/usr/bin/env bash
# Places the mock OIDC provider (oidc-mock.py) on the rehearsal VM, or takes
# it away, so the smoke test can run the sign-in trial end to end (SPEC.md
# section 20.1, ADR 0059).  Only the rehearsal VM, which its own OpenTofu
# state names, ever gets it: while it runs, anyone who can reach the site can
# sign in through it as an administrator once a trial points Dex at it.
#
# place:
#   - installs the mock as portikus-oidc-mock.service on 127.0.0.1:PORT, with
#     a client secret made on the VM that never leaves it;
#   - adds Caddy's internal root to the VM's system authorities, so Dex and
#     setup's discovery fetch trust the site's own certificate as they would
#     a real provider's (a no-op difference when the site has a public one);
#   - sets portikus_rehearsal_oidc_mock_port in /etc/portikus/portikus.yaml,
#     which makes Caddy serve the mock at https://HOST/oidc-mock, and runs
#     setup.  The issuer is then under the site's own name, which the egress
#     proxy already lets Dex reach (ADR 0027), so nothing about the proxy
#     changes;
#   - checks the discovery document through Caddy with the system authorities.
# A place that fails part way takes away what it installed, as remove does,
# so the smoke test never finds a mock running that Caddy does not serve.
# remove undoes each of these and runs setup again.
#
# Neither runs while a sign-in or address trial is open, since a trial treats
# a changed portikus.yaml as a change made outside it.
#
# Usage: oidc-mock-place.sh place|remove VM_IP
# Environment:
#   PORTIKUS_REHEARSAL_VM_IP  the rehearsal VM's address from its OpenTofu
#                             state; VM_IP must equal it.
#   PORTIKUS_SSH_USER         the account to SSH in as (default deploy), with
#                             passwordless sudo.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "${here}/oidc-mock-names.sh"

usage() { echo "Usage: $0 place|remove VM_IP" >&2; exit 2; }
[ "$#" -eq 2 ] || usage
action=$1 vm=$2
case "$action" in place | remove) ;; *) usage ;; esac
if [ -z "${PORTIKUS_REHEARSAL_VM_IP:-}" ] || [ "$vm" != "$PORTIKUS_REHEARSAL_VM_IP" ]; then
  echo "oidc-mock-place: ${vm} is not the rehearsal VM (${PORTIKUS_REHEARSAL_VM_IP:-none in its state}); the mock signs in anyone, so only that VM gets it" >&2
  exit 2
fi
target="${PORTIKUS_SSH_USER:-deploy}@${vm}"

# ── Run as root on the VM, sent over ssh by declare -f ──────────────
# Every path is under VM_ROOT, which is unset on the VM;
# infra/tests/oidc-mock-place-test.sh runs these in a scratch directory.

vm_common() {
  set -euo pipefail
  if [ -e "${VM_ROOT:-}/var/lib/portikus/site-state/trial.json" ]; then
    echo "a sign-in or address trial is open; keep or roll it back first" >&2
    exit 1
  fi
}

# vm_setting VALUE -- sets portikus_rehearsal_oidc_mock_port, or removes it
# when VALUE is empty.  write-settings keeps every key it does not own, so a
# later trial or dpkg-reconfigure leaves this one alone.
vm_setting() {
  python3 -I - "${VM_ROOT:-}/etc/portikus/portikus.yaml" "$1" <<'PY'
import os, sys, yaml
path, value = sys.argv[1], sys.argv[2]
key = "portikus_rehearsal_oidc_mock_port"
with open(path) as f:
    text = f.read()
data = yaml.safe_load(text) or {}
if value:
    data[key] = int(value)
else:
    data.pop(key, None)
head = "".join(line for line in text.splitlines(True) if line.startswith("#"))
tmp = path + ".rehearsal-new"
with open(tmp, "w") as f:
    f.write(head)
    yaml.safe_dump(data, f, default_flow_style=False, sort_keys=True)
os.chmod(tmp, 0o644)
os.replace(tmp, path)
PY
}

# Takes away everything vm_place installs, whatever it got to, and runs
# setup so Caddy drops the route.  Every step is tried even after one fails.
vm_undo() {
  local r="${VM_ROOT:-}" failed=0
  set +e
  systemctl disable --now "$OIDC_MOCK_UNIT" 2>/dev/null
  rm -f "${r}/etc/systemd/system/${OIDC_MOCK_UNIT}"
  systemctl daemon-reload || failed=1
  rm -rf "${r}/usr/local/lib/portikus-rehearsal" "${r}$(dirname "$OIDC_MOCK_SECRET_FILE")"
  rm -f "${r}/usr/local/share/ca-certificates/portikus-rehearsal-caddy-root.crt"
  update-ca-certificates --fresh >/dev/null || failed=1
  vm_setting "" || failed=1
  portikus setup || failed=1
  set -e
  return "$failed"
}

vm_place_failed() {
  echo "placing the mock failed; taking it away" >&2
  vm_undo || echo "some of the mock may be left; run remove" >&2
}

vm_place() {
  vm_common
  local r="${VM_ROOT:-}" host
  host=$(python3 -I -c '
import json, sys
view = json.load(open(sys.argv[1]))
assert view["apt"], "the sign-in trial needs an apt install"
assert view["port"] == 443, "an OIDC issuer must be on port 443"
assert view["provider"] == "dex", "the provider in force is " + view["provider"] + ", not Dex passwords"
print(view["host"])' "${r}/etc/portikus/site-view.json")
  # From here a failure, which set -e turns into an exit, undoes the rest.
  trap '[ "$?" -eq 0 ] || vm_place_failed' EXIT
  install -d -m 0755 "${r}/usr/local/lib/portikus-rehearsal"
  install -m 0644 "${r}/tmp/portikus-oidc-mock.py" "${r}/usr/local/lib/portikus-rehearsal/oidc-mock.py"
  rm -f "${r}/tmp/portikus-oidc-mock.py"
  install -d -m 0700 "${r}$(dirname "$OIDC_MOCK_SECRET_FILE")"
  if [ ! -s "${r}${OIDC_MOCK_SECRET_FILE}" ]; then
    (umask 077; openssl rand -hex 24 >"${r}${OIDC_MOCK_SECRET_FILE}")
  fi
  cat >"${r}/etc/systemd/system/${OIDC_MOCK_UNIT}" <<UNIT
# The rehearsal VM's mock OIDC provider (infra/host/oidc-mock-place.sh).
[Unit]
Description=Mock OIDC provider for the rehearsal sign-in trial
After=network.target

[Service]
ExecStart=/usr/bin/python3 -I /usr/local/lib/portikus-rehearsal/oidc-mock.py --issuer https://${host}${OIDC_MOCK_PATH} --listen 127.0.0.1:${OIDC_MOCK_PORT} --client-id ${OIDC_MOCK_CLIENT_ID} --client-secret-file %d/client-secret --redirect-uri https://${host}/dex/callback --email trial-admin@${host} --groups ${OIDC_MOCK_ADMIN_GROUP}
LoadCredential=client-secret:${OIDC_MOCK_SECRET_FILE}
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_UNIX
IPAddressAllow=localhost
IPAddressDeny=any
Restart=on-failure

[Install]
WantedBy=multi-user.target
UNIT
  install -m 0644 "${r}/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt" \
    "${r}/usr/local/share/ca-certificates/portikus-rehearsal-caddy-root.crt"
  update-ca-certificates >/dev/null
  systemctl daemon-reload
  systemctl enable --now "$OIDC_MOCK_UNIT"
  systemctl restart "$OIDC_MOCK_UNIT"
  vm_setting "$OIDC_MOCK_PORT"
  portikus setup
  # Dex and setup read the system authorities; so does this curl.
  local doc=""
  for _ in $(seq 1 30); do
    doc=$(curl -fsS "https://${host}${OIDC_MOCK_PATH}/.well-known/openid-configuration" 2>/dev/null) && break
    sleep 1
  done
  printf '%s' "$doc" | python3 -I -c '
import json, sys
assert json.load(sys.stdin)["issuer"] == sys.argv[1], "wrong issuer"' "https://${host}${OIDC_MOCK_PATH}" \
    || { echo "the mock is not served at https://${host}${OIDC_MOCK_PATH} through Caddy" >&2; exit 1; }
  trap - EXIT
  echo "The mock OIDC provider is at https://${host}${OIDC_MOCK_PATH}"
}

vm_remove() {
  vm_common
  vm_undo
  echo "The mock OIDC provider is removed"
}

ssh_opts=(-o BatchMode=yes)
if [ "$action" = place ]; then
  scp -q "${ssh_opts[@]}" "${here}/oidc-mock.py" "${target}:/tmp/portikus-oidc-mock.py"
fi
{
  declare -p OIDC_MOCK_PORT OIDC_MOCK_UNIT OIDC_MOCK_PATH OIDC_MOCK_CLIENT_ID OIDC_MOCK_SECRET_FILE OIDC_MOCK_ADMIN_GROUP
  declare -f vm_common vm_setting vm_undo vm_place_failed vm_place vm_remove
  echo "vm_${action}"
} | ssh "${ssh_opts[@]}" "$target" sudo -n bash -s
