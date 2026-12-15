#!/usr/bin/env bash
# The image build's verify_key (the post-unpack action in portikus.yaml)
# trusts a downloaded signing key only when the file holds exactly one primary
# key and it is the pinned one; apt would otherwise accept packages signed by
# any other key in the same file (SPEC.md section 24).  Runs the function
# taken from the recipe, with throwaway keys and file:// URLs.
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

# run_verify FILE EXPECTED [dearmor] -- verify_key in a subshell, as the build runs it.
run_verify() {
  (
    set -eu
    # shellcheck source=/dev/null
    . "${work}/verify_key.sh"
    verify_key "file://${1}" "$2" "${work}/out.gpg" "${3:-}"
  ) >"${work}/log" 2>&1
}

pinned=$(cat "${work}/pinned.fpr")
cat "${work}/pinned.asc" "${work}/other.asc" >"${work}/both.asc"
cat "${work}/other.asc" "${work}/pinned.asc" >"${work}/both-reversed.asc"

rm -f "${work}/out.gpg"
check "a file with only the pinned key (and its subkey) passes" run_verify "${work}/pinned.asc" "$pinned"
check "and is installed" test -s "${work}/out.gpg"
rm -f "${work}/out.gpg"
check "a dearmored single key passes" run_verify "${work}/pinned.asc" "$pinned" dearmor
expect_eq "and the installed keyring holds exactly one primary key" 1 \
  "$(gpg --batch --show-keys --with-colons "${work}/out.gpg" 2>/dev/null | grep -c '^pub:')"

# refused LABEL FILE EXPECTED -- verify_key exits non-zero, says so, and installs nothing.
refused() {
  rm -f "${work}/out.gpg"
  if run_verify "$2" "$3"; then bad "$1"; return; fi
  if grep -q 'FATAL: key fingerprint mismatch' "${work}/log" && [ ! -e "${work}/out.gpg" ]; then ok "$1"; else bad "$1"; fi
}
refused "the pinned key first, then a second primary key, fails" "${work}/both.asc" "$pinned"
refused "a second primary key first, then the pinned key, fails" "${work}/both-reversed.asc" "$pinned"
refused "only the wrong key fails" "${work}/other.asc" "$pinned"
refused "a file that is not a key fails" "${here}/verify-key-test.sh" "$pinned"

echo
echo "verify-key-test: ${pass} passed, ${fail} failed"
[ "$fail" -eq 0 ]
