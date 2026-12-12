#!/usr/bin/env bash
# Tests that `make deploy-app` takes the package install's exit status as its
# own and removes the copied package either way (docs/SPEC.md section 21).
# Needs no VM: pnpm and scp are no-ops, ssh runs its command in a local shell,
# and sudo stands in for apt-get.
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
mkdir -p "${work}/bin" "${work}/run/dist/deb" "${work}/home"
echo "9.9.9" > "${work}/run/dist/deb/VERSION"
deb="portikus_9.9.9_amd64.deb"

printf '#!/bin/sh\nexit 0\n' > "${work}/bin/pnpm"
printf '#!/bin/sh\nexit 0\n' > "${work}/bin/scp"
# Runs the remote command as ssh would: the last argument, in a shell, in the
# fake home directory.
cat > "${work}/bin/ssh" <<'STUB'
#!/bin/bash
cmd="${*: -1}"
cd "$FAKE_HOME" && exec bash -c "$cmd"
STUB
# The install: exits with FAKE_INSTALL_STATUS.
cat > "${work}/bin/sudo" <<'STUB'
#!/bin/sh
exit "${FAKE_INSTALL_STATUS:-0}"
STUB
chmod +x "${work}/bin/"*

deploy() { # prints nothing; returns make's exit status
  : > "${work}/home/${deb}"
  (cd "${work}/run" && PATH="${work}/bin:${PATH}" FAKE_HOME="${work}/home" FAKE_INSTALL_STATUS="$1" \
    make -s -f "${REPO_ROOT}/Makefile" deploy-app VM_IP=192.0.2.1 SSH_USER=deploy) > "${work}/out" 2>&1
}

echo
echo "--- make deploy-app ---"
echo

deploy 0
expect_eq "a good install exits 0" 0 $?
check "a good install removes the copied package" test ! -e "${work}/home/${deb}"

deploy 100
rc=$?
check "a failed install makes the target fail" test "${rc}" -ne 0
check "a failed install removes the copied package" test ! -e "${work}/home/${deb}"

echo
echo "--- Results: ${pass} passed, ${fail} failed ---"
[ "${fail}" -eq 0 ]
