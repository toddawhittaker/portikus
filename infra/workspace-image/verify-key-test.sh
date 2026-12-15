#!/usr/bin/env bash
# The image build's verify_key (the post-unpack action in portikus.yaml)
# requires the pinned fingerprint among a downloaded file's primary keys and
# installs only that key and its subkeys, so apt never trusts another key in
# the same file (SPEC.md section 24).  Real vendor files, GitHub's among them,
# hold more than one primary key.  Runs the function taken from the recipe,
# with throwaway keys and file:// URLs.
#
# Usage: ./infra/workspace-image/verify-key-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "${here}/../tests/lib.sh"

for t in gpg curl awk; do
  command -v "$t" >/dev/null || { echo "verify-key-test: $t is not installed"; exit 1; }
done

work="$(mktemp -d)"
trap 'gpgconf --homedir "${work}/gnupg" --kill gpg-agent >/dev/null 2>&1; rm -rf "$work"' EXIT
export GNUPGHOME="${work}/gnupg"
mkdir -m 700 "$GNUPGHOME"

# The function as the recipe has it, without its indentation.
sed -n '/^    verify_key() {$/,/^    }$/p' "${here}/portikus.yaml" | sed 's/^    //' >"${work}/verify_key.sh"
[ -s "${work}/verify_key.sh" ] || { echo "verify-key-test: verify_key is not in portikus.yaml"; exit 1; }

make_key() { # NAME -- a primary key with a subkey, exported armored to NAME.asc
  gpg --batch --quiet --passphrase '' --quick-generate-key "$1 <${1}@example.invalid>" ed25519 sign never >/dev/null 2>&1
  fpr=$(gpg --batch --with-colons --list-keys "${1}@example.invalid" 2>/dev/null | awk -F: '/^fpr:/{print $10; exit}')
  gpg --batch --quiet --passphrase '' --quick-add-key "$fpr" cv25519 encrypt never 2>/dev/null
  gpg --batch --armor --export "$fpr" >"${work}/${1}.asc"
  printf '%s\n' "$fpr" >"${work}/${1}.fpr"
}
make_key pinned
make_key other

# run_verify FILE EXPECTED -- verify_key in a subshell, as the build runs it.
run_verify() {
  (
    set -eu
    # shellcheck source=/dev/null
    . "${work}/verify_key.sh"
    verify_key "file://${1}" "$2" "${work}/out.gpg"
  ) >"${work}/log" 2>&1
}
# primaries FILE -- the primary-key fingerprints of a keyring, one per line.
primaries() {
  gpg --batch --show-keys --with-colons "$1" 2>/dev/null | awk -F: '/^pub:/{want=1; next} /^fpr:/{if (want) {print $10; want=0}}'
}

pinned=$(cat "${work}/pinned.fpr")
cat "${work}/pinned.asc" "${work}/other.asc" >"${work}/both.asc"
cat "${work}/other.asc" "${work}/pinned.asc" >"${work}/both-reversed.asc"
gpg --batch --export "$pinned" >"${work}/pinned.bin"

rm -f "${work}/out.gpg"
check "a file with only the pinned key (and its subkey) passes" run_verify "${work}/pinned.asc" "$pinned"
expect_eq "and the installed keyring holds that one primary key" "$pinned" "$(primaries "${work}/out.gpg")"
expect_eq "and its subkey" 1 "$(gpg --batch --show-keys --with-colons "${work}/out.gpg" 2>/dev/null | grep -c '^sub:')"
rm -f "${work}/out.gpg"
check "a binary key file passes too" run_verify "${work}/pinned.bin" "$pinned"
expect_eq "and installs the same key" "$pinned" "$(primaries "${work}/out.gpg")"

for f in both both-reversed; do
  rm -f "${work}/out.gpg"
  check "the pinned key with a second primary key (${f}) passes" run_verify "${work}/${f}.asc" "$pinned"
  expect_eq "and only the pinned key is installed (${f})" "$pinned" "$(primaries "${work}/out.gpg")"
  expect_eq "and it keeps its subkey (${f})" 1 "$(gpg --batch --show-keys --with-colons "${work}/out.gpg" 2>/dev/null | grep -c '^sub:')"
done

# refused LABEL FILE EXPECTED MESSAGE -- verify_key exits non-zero, names the failed check, and installs nothing.
refused() {
  rm -f "${work}/out.gpg"
  if run_verify "$2" "$3"; then bad "$1"; return; fi
  if grep -q "$4" "${work}/log" && [ ! -e "${work}/out.gpg" ]; then ok "$1"; else bad "$1"; fi
}
refused "a file without the pinned key fails" "${work}/other.asc" "$pinned" 'no primary key with the expected fingerprint'
refused "a pin that is only a subkey fingerprint fails" "${work}/pinned.asc" \
  "$(gpg --batch --show-keys --with-colons "${work}/pinned.asc" 2>/dev/null | awk -F: '/^sub:/{want=1; next} /^fpr:/{if (want) {print $10; exit}}')" \
  'no primary key with the expected fingerprint'
refused "a file that is not a key fails" "${here}/verify-key-test.sh" "$pinned" 'could not read a key'
refused "a download that fails stops the build" "${work}/missing.asc" "$pinned" 'could not download'

echo
echo "verify-key-test: ${pass} passed, ${fail} failed"
[ "$fail" -eq 0 ]
