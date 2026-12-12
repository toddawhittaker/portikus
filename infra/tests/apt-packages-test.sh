#!/usr/bin/env bash
# Tests the workspace image's /usr/local/sbin/portikus-apt-packages, which
# records the packages a student added with apt (SPEC.md 22.3): it lists
# them under the image's header without the image's own packages, and a
# failed apt-mark leaves the record as it was rather than emptying it.  The
# file is embedded in the image definition, so the test extracts it and runs
# it with stand-ins for apt-mark, getent, stat and runuser.  Needs no VM.
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# The image's fixed paths point into the scratch directory.
image_file /usr/local/sbin/portikus-apt-packages \
  | sed -e "s|/usr/share/portikus/image-packages.txt|${work}/image-packages.txt|" \
    -e "s|/etc/portikus-image-version|${work}/image-version|" >"${work}/apt-packages"
grep -q 'apt-mark showmanual' "${work}/apt-packages" || { echo "error: could not extract portikus-apt-packages from portikus.yaml" >&2; exit 1; }

mkdir -p "${work}/bin" "${work}/home"
printf 'git\nvim\n' >"${work}/image-packages.txt"
echo 2026.12.1 >"${work}/image-version"
cat >"${work}/bin/apt-mark" <<EOF
#!/bin/sh
[ ! -e "${work}/apt-mark-fails" ] || exit 100
printf 'vim\nhtop\ngit\njq\n'
EOF
printf '#!/bin/sh\necho "student:x:1000:1000::%s/home:/bin/sh"\n' "${work}" >"${work}/bin/getent"
printf '#!/bin/sh\necho student\n' >"${work}/bin/stat"
# runuser -u student -- CMD...: runs CMD as this user.
printf '#!/bin/sh\nshift 3\nexec "$@"\n' >"${work}/bin/runuser"
chmod +x "${work}/bin/"*

run() { PATH="${work}/bin:${PATH}" sh "${work}/apt-packages"; }
list="${work}/home/.portikus/apt-packages.txt"

run
expect_eq "the student's packages are listed under the image's header, without the image's own" \
  "$(printf '# portikus-image: 2026.12.1\nhtop\njq')" "$(cat "$list" 2>/dev/null)"

cp "$list" "${work}/before"
touch "${work}/apt-mark-fails"
run
check "a failed apt-mark leaves the record as it was" cmp "$list" "${work}/before"

printf '\n%d passed, %d failed\n' "${pass}" "${fail}"
[ "${fail}" -eq 0 ]
