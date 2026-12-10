#!/usr/bin/env bash
# Tests `portikus versions` (docs/SPEC.md sections 22.4 and 24.12): one line
# per component, each read with a fixed command, `unknown` and a non-zero
# exit for any component that cannot be read, and root only.  Incus, Caddy,
# Dex and Node are read from what runs (the daemon, or the executable of the
# service's main process), and a line that differs from the installed
# version names both and fails the command.  Every version
# source is a fake; the command's fixed paths are pointed at this test's
# files.  Needs no VM and no root.  `make infra-check` runs it.
# Usage: packaging/tests/versions-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
# shellcheck disable=SC2016  # the fakes are scripts, written in single quotes on purpose
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

cli="${work}/portikus"
sed -e "s|^NODE=.*|NODE=${work}/node|" \
  -e "s|^DEX=.*|DEX=${work}/dex|" \
  -e "s|^PROC=.*|PROC=${work}/proc|" \
  -e "s|^IMAGES_DIR=.*|IMAGES_DIR=${work}/images|" \
  -e "s|^CODING_AGENTS_DIR=.*|CODING_AGENTS_DIR=${work}/agents|" \
  "${REPO_ROOT}/packaging/bin/portikus" >"${cli}"
check "the command names every path the test redirects" \
  bash -c "grep -q '^DEX=' '${cli}' && grep -q '^PROC=' '${cli}' && grep -q '^IMAGES_DIR=' '${cli}' && grep -q '^CODING_AGENTS_DIR=' '${cli}'"

# fake NAME BODY -- an executable named NAME that runs BODY (shell), on PATH
# or, for the two paths the command names in full, beside them.
fake() {
  case "$1" in
    node | dex) printf '#!/bin/sh\n%s\n' "$2" >"${work}/$1"; chmod +x "${work}/$1" ;;
    *) printf '#!/bin/sh\n%s\n' "$2" >"${work}/bin/$1"; chmod +x "${work}/bin/$1" ;;
  esac
}

# running UNIT BODY -- the executable UNIT's main process runs is a fake of
# its own that runs BODY, no longer the installed file.
running() {
  local exe
  exe="${work}/proc/$(pid_of "$1")/exe"
  rm -f "${exe}"
  printf '#!/bin/sh\n%s\n' "$2" >"${exe}"
  chmod +x "${exe}"
}
pid_of() {
  case "$1" in
    caddy.service) echo 101 ;;
    portikus-dex.service) echo 102 ;;
    portikus-api.service) echo 103 ;;
  esac
}

# A host where every source answers, and every service runs the installed file.
healthy() {
  rm -rf "${work:?}/bin" "${work:?}/images" "${work:?}/agents" "${work:?}/proc"
  mkdir -p "${work}/bin" "${work}/images/2026.12.1" "${work}/agents/claude/2.1.300" "${work}/agents/codex/0.170.2" \
    "${work}/proc/101" "${work}/proc/102" "${work}/proc/103"
  fake id 'echo 0'
  fake uname '[ "$1" = -r ] && echo 6.12.57+deb13-amd64'
  fake incus '[ "$1" = version ] && printf "Client version: 6.0.4\nServer version: 6.0.4\n"'
  fake systemctl '[ "$1 $2 $3" = "show --property MainPID" ] || exit 1
case "$5" in caddy.service) echo 101 ;; portikus-dex.service) echo 102 ;; portikus-api.service) echo 103 ;; *) echo 0 ;; esac'
  fake caddy '[ "$1" = version ] && echo "v2.11.4 h1:abcdef="'
  fake dex '[ "$1" = version ] && printf "Dex Version: v2.45.1\nGo Version: go1.25.0\n"'
  fake node 'echo v24.11.0'
  fake dpkg-query '[ "$3" = "\${Version}" ] && [ "$4" = portikus ] && printf 2026.12.7-1'
  # runuser -u postgres -- CMD...: the fake keeps the command and drops the account.
  fake runuser 'shift 3; exec "$@"'
  fake psql '[ "$*" = "-Atqc SHOW server_version" ] && echo "17.6 (Debian 17.6-0+deb13u1)"'
  printf '{"default":"2026.12.1","previous":null}\n' >"${work}/images/aliases.json"
  printf '{"schema":1,"version":"2026.12.1","tools":{"node":"v24.11.0","docker":"Docker version 28.3.2, build abc1234"}}\n' \
    >"${work}/images/2026.12.1/manifest.json"
  ln -s 2.1.300 "${work}/agents/claude/current"
  ln -s 0.170.2 "${work}/agents/codex/current"
  # A file replaced on disk is what the next start runs; until then, these links.
  ln -s "${work}/bin/caddy" "${work}/proc/101/exe"
  ln -s "${work}/dex" "${work}/proc/102/exe"
  ln -s "${work}/node" "${work}/proc/103/exe"
}

# The fakes first, then the host's own PATH, or a PATH without the real
# incus (see no_real_incus) when a case needs the command absent.
run_path="${PATH}"
run() {
  env PATH="${work}/bin:${run_path}" sh "${cli}" "$@" >"${work}/out" 2>"${work}/err"
}

# Points run at a folder of the host's tools the command needs, minus incus,
# so a machine that has Incus installed still sees it missing.
no_real_incus() {
  local tool
  rm -rf "${work:?}/tools"
  mkdir -p "${work}/tools"
  for tool in sh grep sed tr wc cat readlink python3; do
    ln -s "$(command -v "${tool}")" "${work}/tools/${tool}"
  done
  run_path="${work}/tools"
}
line() { grep "^$1 " "${work}/out" | sed 's/^[^ ]* *//'; }

echo
echo "--- every source answers ---"
echo
healthy
run versions
expect_eq "it exits 0" 0 "$?"
expect_eq "it prints one line per component" 11 "$(wc -l <"${work}/out" | tr -d ' ')"
expect_eq "the kernel is uname -r" "6.12.57+deb13-amd64" "$(line kernel)"
expect_eq "Incus is its daemon's version" "6.0.4" "$(line incus)"
expect_eq "Caddy is the first field of caddy version" "v2.11.4" "$(line caddy)"
expect_eq "Dex is the version its binary reports" "v2.45.1" "$(line dex)"
expect_eq "PostgreSQL is the running server's version" "17.6" "$(line postgresql)"
expect_eq "Node is the one the application runs on" "v24.11.0" "$(line node)"
expect_eq "the application is the portikus package's version" "2026.12.7-1" "$(line portikus)"
expect_eq "the workspace image is the default's version" "2026.12.1" "$(line workspace-image)"
expect_eq "Docker is the workspace image manifest's" "28.3.2" "$(line docker)"
expect_eq "Claude Code is the version its current link names" "2.1.300" "$(line claude-code)"
expect_eq "Codex is the version its current link names" "0.170.2" "$(line codex)"
check "no line says unknown" bash -c "! grep -q unknown '${work}/out'"
expect_eq "nothing goes to standard error" "" "$(cat "${work}/err")"

echo
echo "--- a source that cannot be read ---"
echo
# unreadable NAME LABEL -- break one source; its line says unknown, the rest still print.
unreadable() {
  local name="$1" label="$2"
  run versions
  expect_eq "${label}: it exits non-zero" 1 "$?"
  expect_eq "${label}: its line says unknown" "unknown" "$(line "${name}")"
  expect_eq "${label}: every other component is still listed" 10 "$(grep -vc "^${name} .*unknown" "${work}/out" | tr -d ' ')"
}
healthy; fake uname 'exit 1';                        unreadable kernel "uname fails"
healthy; fake incus 'exit 1';                        unreadable incus "incus fails"
healthy; fake incus 'printf "Client version: 6.0.4\nServer version: unreachable\n"'
unreadable incus "the Incus daemon does not answer"
healthy; rm "${work}/bin/incus"; no_real_incus; unreadable incus "incus is not installed"
run_path="${PATH}"
healthy; fake caddy 'echo "not a version"';          unreadable caddy "caddy prints no version"
healthy; fake systemctl 'echo 0';                    unreadable caddy "Caddy has no main process"
healthy; fake systemctl 'exit 1';                    unreadable node "systemd does not answer"
healthy; rm "${work}/proc/103/exe";                  unreadable node "the API's process is gone"
healthy; fake dex 'echo "Go Version: go1.25.0"';     unreadable dex "dex prints no Dex Version"
healthy; rm "${work}/dex";                           unreadable dex "dex is missing"
healthy; fake psql 'exit 2';                         unreadable postgresql "the server does not answer"
healthy; fake node 'exit 1';                         unreadable node "node fails"
healthy; fake dpkg-query 'exit 1';                   unreadable portikus "the package is not installed"
healthy; rm "${work}/images/aliases.json";           unreadable workspace-image "there is no default image"
healthy; printf '{"default":"../../etc"}\n' >"${work}/images/aliases.json"
unreadable workspace-image "the default names a path, not a version"
healthy; rm "${work}/images/2026.12.1/manifest.json"; unreadable docker "the image has no manifest"
healthy; printf '{"tools":{"docker":null}}\n' >"${work}/images/2026.12.1/manifest.json"
unreadable docker "the manifest has no Docker version"
healthy; rm "${work}/agents/claude/current";         unreadable claude-code "Claude Code has no current version"
healthy; rm "${work}/agents/codex/current"; ln -s '../../etc' "${work}/agents/codex/current"
unreadable codex "Codex's current link is not a version folder"

echo
echo "--- a service still running the version a package replaced ---"
echo
# stale NAME LABEL RUNNING INSTALLED UNIT -- the line names both, the rest still print.
stale() {
  local name="$1" label="$2"
  run versions
  expect_eq "${label}: it exits 1" 1 "$?"
  expect_eq "${label}: its line names both and the unit to restart" \
    "$3  RESTART NEEDED: $4 is installed; restart $5" "$(line "${name}")"
  expect_eq "${label}: every other line is as healthy" 10 "$(grep -vc "^${name} " "${work}/out" | tr -d ' ')"
  check "${label}: no other line is marked" bash -c "[ \"\$(grep -c RESTART '${work}/out')\" = 1 ]"
}
healthy; running caddy.service 'echo "v2.11.3 h1:old="'
stale caddy "Caddy" v2.11.3 v2.11.4 caddy.service
healthy; running portikus-dex.service 'printf "Dex Version: v2.44.0\n"'
stale dex "Dex" v2.44.0 v2.45.1 portikus-dex.service
healthy; running portikus-api.service 'echo v24.10.0'
stale node "Node" v24.10.0 v24.11.0 portikus-api.service
healthy; fake incus '[ "$1" = version ] && printf "Client version: 6.0.5\nServer version: 6.0.4\n"'
stale incus "Incus" 6.0.4 6.0.5 incus.service
healthy; running portikus-api.service 'echo v24.11.0'; fake node 'exit 1'
stale node "an installed Node that cannot be read" v24.11.0 unknown portikus-api.service

echo
echo "--- several unreadable at once ---"
echo
healthy; fake incus 'exit 1'; fake caddy 'exit 1'
run versions
expect_eq "it still exits 1" 1 "$?"
expect_eq "both lines say unknown" 2 "$(grep -c ' unknown$' "${work}/out" | tr -d ' ')"

echo
echo "--- a hostile working directory ---"
echo
# Run as root from a folder an attacker controls, it must not import that folder's modules.
healthy
mkdir "${work}/hostile"
printf 'open(%s, "w").close()\nraise ImportError\n' "'${work}/ran-hostile-json'" >"${work}/hostile/json.py"
(cd "${work}/hostile" && run versions)
check "a json.py in the working directory is not run" bash -c "[ ! -e '${work}/ran-hostile-json' ]"
expect_eq "the versions still print" 0 "$(grep -c ' unknown$' "${work}/out" | tr -d ' ')"

echo
echo "--- who may run it ---"
echo
healthy; fake id 'echo 1000'
run versions
expect_eq "a user other than root is refused" 1 "$?"
check "with the command to run" grep -q 'sudo portikus versions' "${work}/err"
expect_eq "and nothing is listed" "" "$(cat "${work}/out")"
healthy
run versions extra
expect_eq "an argument is refused" 2 "$?"
check "with the usage" grep -q '^Usage: portikus' "${work}/err"
run --help
check "the usage names the command" grep -q 'portikus versions' "${work}/out"

echo
echo "${pass} passed, ${fail} failed"
[ "${fail}" -eq 0 ]
