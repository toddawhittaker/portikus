#!/usr/bin/env bash
# The one list of infrastructure and packaging checks. `make infra-check`
# runs every group; each CI step runs one group after installing or
# restoring from cache what that group needs, so the two cannot drift.
# Every check in a group runs even after a failure; the exit status says
# whether any failed.
#
# Usage: infra/tests/run-checks.sh [group...]   (no group runs them all)
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.." || exit 1

groups=(tofu ansible shell python caddy certificate backup offsite packaging debconf chat-probe apt-repo)
failed=()

check() {
  echo "+ $*"
  "$@" || failed+=("$*")
}

tofu_validate() {
  local env
  for env in dev-libvirt rehearsal-libvirt; do
    (cd "infra/tofu/environments/$env" && tofu init -backend=false -input=false >/dev/null && tofu validate) || return 1
  done
}

dex_font_matches() {
  cmp packages/ui/src/fonts/PublicSans-Variable.woff2 infra/ansible/roles/dex/files/theme/PublicSans-Variable.woff2 \
    || { echo "Dex's theme font differs from packages/ui/src/fonts; copy it over"; return 1; }
}

# Every tracked or new file that is a shell script by name or by shebang,
# and the scripts embedded in the workspace image. Ansible templates are
# Jinja, not shell, until rendered.
shell_scripts() {
  find . \( -name node_modules -o -name dist -o -name .git -o -path ./.claude -o -path ./.cache \) -prune \
    -o -type f -not -name '*.j2' -print0 |
    xargs -0 awk 'FNR == 1 { if (FILENAME ~ /\.sh$/ || /^#!.*[\/ ](ba)?sh$/) print FILENAME; nextfile }'
}

# image_scripts DIR TEST -- the extracted files whose first line passes the awk TEST, NUL-separated.
image_scripts() {
  find "$1" -type f -print0 | xargs -0 awk "FNR == 1 { if ($2) print FILENAME; nextfile }" | tr '\n' '\0'
}

shellcheck_all() {
  local image_dir status
  image_dir="$(mktemp -d)"
  python3 -B infra/tests/image-scripts.py "$image_dir" || { rm -rf "$image_dir"; return 1; }
  # Only the sourced profile.d fragments have no shebang to name their shell.
  shell_scripts | tr '\n' '\0' | xargs -0 shellcheck &&
    image_scripts "$image_dir" '/^#!/' | xargs -0 shellcheck &&
    image_scripts "$image_dir" '!/^#!/' | xargs -0 shellcheck --shell=sh
  status=$?
  rm -rf "$image_dir"
  return "$status"
}

run_group() {
  case "$1" in
    tofu)
      check tofu fmt -check -recursive infra/tofu
      check tofu_validate
      check bash infra/tests/vm-mac-test.sh
      check bash infra/tests/grow-disk-test.sh
      ;;
    # Needs the collections in infra/ansible/requirements.yml and netaddr
    # for the ansible.utils address filters.
    ansible)
      check ansible-lint infra/ansible
      check ansible-playbook infra/tests/dex-render-test.yml
      check ansible-playbook infra/tests/egress-proxy-render-test.yml
      check ansible-playbook infra/tests/workspace-egress-render-test.yml
      check ansible-playbook infra/tests/incus-reapply-test.yml
      check ansible-playbook infra/tests/setup-settings-test.yml
      check ansible-playbook infra/tests/certificate-seed-test.yml
      check ansible-playbook infra/tests/alerts-render-test.yml
      check ansible-playbook infra/tests/site-view-render-test.yml
      check ansible-playbook infra/tests/hosts-template-cleanup-test.yml
      check ansible-playbook infra/tests/firewall-render-test.yml
      check ansible-playbook infra/tests/apt-failures-test.yml
      check ansible-playbook infra/tests/workspace-image-test.yml
      check ansible-playbook infra/tests/registry-cache-size-test.yml
      check ansible-playbook infra/tests/go-rebuild-test.yml
      check python3 -B infra/tests/secret-templates-test.py
      check dex_font_matches
      ;;
    shell)
      check shellcheck_all
      check bash infra/tests/cleanup-scope-test.sh
      check bash infra/tests/shaping-status-test.sh
      check bash infra/tests/hosts-pin-test.sh
      check bash infra/tests/thinpool-status-test.sh
      check bash infra/tests/security-cleanup-scope-test.sh
      check bash infra/tests/security/forward-target-test.sh
      check bash infra/tests/security-mode-test.sh
      check bash infra/tests/clipboard-shim-test.sh
      check bash infra/tests/claude-login-test.sh
      check bash infra/tests/agent-clear-test.sh
      check bash infra/tests/apt-packages-test.sh
      check bash infra/tests/playwright-link-test.sh
      check bash infra/tests/host-hardening-test.sh
      check bash infra/tests/alert-command-test.sh
      check bash infra/tests/admin-signin-remote-test.sh
      check bash infra/tests/ssh-host-key-test.sh
      check bash infra/tests/sign-in-trial-test.sh
      check bash infra/tests/sign-in-throttle-gate-test.sh
      check bash infra/tests/oidc-mock-place-test.sh
      check bash infra/tests/load-test-override-test.sh
      check bash infra/tests/deploy-app-test.sh
      check bash infra/workspace-image/verify-key-test.sh
      ;;
    # Each suite stubs the system commands its job calls.
    python)
      check python3 -B infra/tests/totp_test.py
      check python3 -B infra/tests/oidc_mock_test.py
      check python3 -B -m unittest discover -s packaging/rootjob/tests
      check python3 -B -m unittest discover -s packaging/image/tests
      check python3 -B -m unittest discover -s packaging/registry/tests
      check python3 -B -m unittest discover -s packaging/root-shell/tests
      check python3 -B -m unittest discover -s packaging/alerts/tests
      check python3 -B -m unittest discover -s packaging/site/tests
      ;;
    # The live checks run only when CADDY names a binary or caddy is on PATH.
    caddy)
      check bash infra/tests/caddy-preview-test.sh
      check bash infra/tests/caddy-proxy-test.sh
      ;;
    # The ACME checks run only when PEBBLE, PEBBLE_CHALLTESTSRV and CADDY are set.
    certificate)
      check python3 -B -m unittest discover -s packaging/certificate/tests
      ;;
    # Needs age.
    backup)
      check bash infra/tests/lti-platforms-test.sh
      check bash infra/tests/backup-scope-test.sh
      check bash infra/tests/backup-channel-test.sh
      check bash infra/tests/backup-local-test.sh
      check bash infra/tests/rehearsal-nightly-test.sh
      ;;
    # Needs sshd and rsync; starts a throwaway sshd on 127.0.0.1.
    offsite)
      check bash infra/tests/backup-offsite-test.sh
      ;;
    packaging)
      check bash packaging/tests/settings-keys-test.sh
      check bash packaging/tests/secrets-yaml-test.sh
      check bash packaging/tests/enable-units-test.sh
      check bash packaging/tests/prerm-units-test.sh
      check bash packaging/tests/status-units-test.sh
      check bash packaging/tests/versions-test.sh
      check bash packaging/tests/systemd-hardening-test.sh
      check bash packaging/tests/incus-check-test.sh
      check bash packaging/tests/agents-links-order-test.sh
      check bash packaging/tests/worker-grants-test.sh
      check bash packaging/tests/agent-tree-check-test.sh
      check bash packaging/tests/glibc-check-test.sh
      check bash packaging/tests/preview-site-warning-test.sh
      check bash packaging/tests/rotate-secrets-test.sh
      ;;
    # Needs Docker; installs a small package in Debian 13 containers.
    debconf)
      check bash packaging/tests/debconf-test.sh
      ;;
    # Needs Node 22 or newer for its WebSocket client.
    chat-probe)
      check bash infra/tests/chat-probe-test.sh
      check node --test infra/tests/load/noisy.test.mjs
      ;;
    # Needs Docker and apt-ftparchive.
    apt-repo)
      check bash scripts/tests/publish-apt-repo-test.sh
      ;;
    *)
      echo "run-checks: unknown group '$1' (groups: ${groups[*]})"
      failed+=("group $1")
      ;;
  esac
}

if [ "$#" -eq 0 ]; then
  set -- "${groups[@]}"
fi
for group in "$@"; do
  echo "=== $group"
  run_group "$group"
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo
  echo "run-checks: ${#failed[@]} failed:"
  printf '  %s\n' "${failed[@]}"
  exit 1
fi
echo "run-checks: all passed"
