#!/usr/bin/env bash
# Backups on an apt-installed server, with no separate host
# (docs/adr/0044-backups-on-the-server.md).  Fakes stand in for incus,
# PostgreSQL's commands, systemctl and the portikus command; age is real.
#
#   - backup.sh --local runs the real export script on this machine, never
#     SSH, and writes a complete set under <dir>/local that restore.sh
#     --check opens; it refuses to run as anyone but root;
#   - backup-channel.sh --local asks the local portikus command for
#     requests, still refuses a malformed one, runs a backup and a restore
#     in local mode, and never uses SSH or another account;
#   - hand-copied sets are listed whatever their owner and modes, while a
#     symbolic link named like a set, a badly named directory and a linked
#     volume file are not, and a restore from a linked set is refused;
#   - restore-copy.sh --local unpacks the home inside the workspace as the
#     student, on this machine;
#   - the key helper hands out the key only on stdout, installs only a real
#     age identity, refuses to replace a different key without consent,
#     keeps its files root-only, and waits for a running backup; an export
#     during a replacement hands out a key whose recipient is the one it
#     reports;
#   - backup.sh --local's retention gives a set credit only when its MAC
#     verifies with the server's key or a replaced one, its MANIFEST names
#     its folder and lists no failed volume, and every payload is there;
#   - a run short of space, at the start or at its byte budget, removes the
#     sets retention could remove anyway, incomplete ones first, and tries
#     once more; it removes nothing when the floor protects every set.
#
# Usage: ./infra/tests/backup-local-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "${here}/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

command -v age-keygen >/dev/null || { echo "backup-local-test: age is not installed"; exit 1; }

# shellcheck source=/dev/null
. "${here}/lib.sh"
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

INST=ws-0123456789abcdef01234567
WS_ID=11111111-2222-3333-4444-555555555555
ID=0b6f5c3e-8d2a-4c1e-9f7a-1234567890ab

fakes="${work}/fake"
log="${fakes}/calls.log"
backups="${work}/backups"
sets="${backups}/local"
keydir="${work}/etc"
key="${keydir}/age-key.txt"
state="${work}/state"
mkdir -p "${work}/bin" "$fakes" "$keydir"
chmod 0700 "$keydir"
(umask 077 && age-keygen -o "$key" 2>/dev/null)
age-keygen -y "$key" >"${keydir}/recipients.txt"
export FAKE_DIR="$fakes"
# Where a restore keeps its key copy and plain text, in place of /run/user/<uid>.
export XDG_RUNTIME_DIR="${work}/run"
mkdir -m 0700 "$XDG_RUNTIME_DIR"

# A home volume as Incus exports it: backup/volume/<files>.
mkdir -p "${work}/tree/backup/volume/project/.git/refs/heads"
echo "hello from the server" >"${work}/tree/backup/volume/project/notes.txt"
echo "ref: refs/heads/main" >"${work}/tree/backup/volume/project/.git/HEAD"
printf '%040d\n' 7 >"${work}/tree/backup/volume/project/.git/refs/heads/main"
tar -czf "${work}/home.tar.gz" -C "${work}/tree" backup

# ssh must never run on a local server.
cat >"${work}/bin/ssh" <<'EOF'
#!/usr/bin/env bash
printf 'ssh %s\n' "$*" >>"$FAKE_DIR/calls.log"
exit 255
EOF
# id -u says root, for the scripts that insist on it.
cat >"${work}/bin/id" <<'EOF'
#!/usr/bin/env bash
if [ "$*" = "-u" ] && [ -n "${FAKE_ROOT:-}" ]; then echo 0; else exec /usr/bin/id "$@"; fi
EOF
# incus: the workspace's volumes and instance, an export, and a student's shell.
cat >"${work}/bin/incus" <<EOF
#!/usr/bin/env bash
printf 'incus %s\n' "\$*" >>"\$FAKE_DIR/calls.log"
case "\$*" in
  *"storage volume list"*) printf '%s\n' custom,${INST}-home custom,${INST}-docker ;;
  *"list --format csv --columns ns"* | *"--format csv --columns ns"*) echo "${INST},RUNNING" ;;
  *"list --format csv --columns n"*) echo "${INST}" ;;
  *"storage volume export"*) cat "${work}/home.tar.gz" ;;
  *"config get storage.backups_volume"*) echo "" ;;
  *"volatile.idmap.last"*) echo '[{"Isuid":true,"Hostid":1000000,"Nsid":0,"Maprange":65536}]' ;;
  *" -- test -e "*) exit 1 ;;
  *" -- df "*) printf 'Avail\n%s\n' 1000000000 ;;
  *" -- tar "*) cat >"\$FAKE_DIR/stream"
    # What a power loss now would leave beside the sets.
    find "${sets}" -path '*/.restore-copy.*' -type f >"\$FAKE_DIR/beside-sets" ;;
esac
exit 0
EOF
# runuser -u postgres -- ...: the database's answers.
cat >"${work}/bin/runuser" <<EOF
#!/usr/bin/env bash
printf 'runuser %s\n' "\$*" >>"\$FAKE_DIR/calls.log"
case "\$*" in
  *"pg_dump -Fc portikus"*) printf 'PGDMP fake dump' ;;
  *"pg_dump -Fc dex"*) printf 'PGDMP fake dex dump' ;;
  *"datname = 'dex'"*) echo 1 ;;
  *"'users '"*) echo "users 1 workspaces 1 projects 1" ;;
  *"FROM workspaces ORDER BY id"*) echo "${WS_ID} ${INST}" ;;
esac
EOF
cat >"${work}/bin/dpkg-query" <<'EOF'
#!/usr/bin/env bash
printf '0.1.700'
EOF
# With FAKE_CAPACITY, a folder of that size: what the sets do not use is free.
cat >"${work}/bin/df" <<'EOF'
#!/usr/bin/env bash
if [ -n "${FAKE_CAPACITY:-}" ]; then
  printf 'Avail\n%s\n' $((FAKE_CAPACITY - $(du -sb "$FAKE_QUOTA_DIR" | cut -f1)))
else
  printf 'Avail\n%s\n' 107374182400
fi
EOF
# The local portikus command: pull prints the waiting request once, report keeps the document.
cat >"${work}/bin/portikus" <<'EOF'
#!/usr/bin/env bash
printf 'portikus %s\n' "$*" >>"$FAKE_DIR/calls.log"
case "$*" in
  "backup-channel pull") if [ -f "$FAKE_DIR/pull" ]; then cat "$FAKE_DIR/pull"; rm -f "$FAKE_DIR/pull"; fi ;;
  "backup-channel report") cat >"$FAKE_DIR/last-report.json" ;;
esac
EOF
cat >"${work}/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  is-active*) exit 3 ;;
  *) : ;;
esac
EOF
cat >"${work}/bin/journalctl" <<'EOF'
#!/usr/bin/env bash
:
EOF
# Stand-ins the channel starts, which log how they were called.
cat >"${work}/bin/fake-backup" <<'EOF'
#!/usr/bin/env bash
printf 'backup %s\n' "$*" >>"$FAKE_DIR/calls.log"
mkdir -p "$PORTIKUS_BACKUP_DIR/local/20260928T120000Z"
EOF
cat >"${work}/bin/fake-restore-copy" <<'EOF'
#!/usr/bin/env bash
printf 'restore-copy %s\n' "$*" >>"$FAKE_DIR/calls.log"
EOF
# age: the real one; when asked, its first run, the MAC check's, is followed
# by another account swapping files into the set.
cat >"${work}/bin/age" <<EOF
#!/usr/bin/env bash
$(command -v age) "\$@"
rc=\$?
if [ -n "\${FAKE_SWAP_SET:-}" ] && [ ! -e "\$FAKE_DIR/swapped" ]; then
  cp "\$FAKE_SWAP_FROM"/* "\$FAKE_SWAP_SET"/ && : >"\$FAKE_DIR/swapped"
fi
exit \$rc
EOF
chmod +x "${work}/bin/"*

echo "--- backup.sh --local ---"
# The real script beside the real export, as the package installs them.
lib="${work}/lib"
mkdir -p "$lib"
cp "${repo}/infra/host/backup.sh" "${lib}/portikus-backup"
cp "${repo}/infra/host/portikus-backup-export" "${lib}/portikus-backup-export"
cp "${repo}/infra/host/portikus-backup-mac" "${lib}/portikus-backup-mac"
cp "${repo}/infra/host/portikus-backup-lib.sh" "${lib}/portikus-backup-lib.sh"
mkdir -p "$sets"
chmod 0700 "$backups"
run_backup() {
  PATH="${work}/bin:${PATH}" PORTIKUS_BACKUP_DIR="$backups" \
    PORTIKUS_BACKUP_RECIPIENTS="${keydir}/recipients.txt" PORTIKUS_BACKUP_MAC_KEY="$key" \
    bash "${lib}/portikus-backup" "$@" >"${work}/out" 2>&1
}
: >"$log"
FAKE_ROOT=1 run_backup --local
rc=$?
stamp=$(find "$sets" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | head -1)
expect "a local backup succeeds" "[ $rc = 0 ]"
expect "it writes one set under <dir>/local" "[ -n '$stamp' ] && [ -f '${sets}/${stamp}/MANIFEST.age' ]"
expect "it never uses SSH" "! grep -q '^ssh ' '$log'"
expect "the export ran here, reading the volume through incus" "grep -q 'storage volume export workspace-data backup-${INST}-home' '$log'"
expect "the database was dumped here as postgres" "grep -q 'runuser -u postgres -- pg_dump -Fc portikus' '$log'"
age -d -i "$key" "${sets}/${stamp}/MANIFEST.age" >"${work}/manifest" 2>/dev/null
expect "the MANIFEST names this machine by its loopback address" "grep -qx 'vm 127.0.0.1' '${work}/manifest'"
expect "the MANIFEST lists the home volume with its ID map" "grep -q '^volume ${INST}-home [0-9]* [0-9a-f]\{64\} \[' '${work}/manifest'"
expect "the Docker volume is not backed up" "! grep -q docker '${work}/manifest' && [ ! -e '${sets}/${stamp}/${INST}-docker.age' ]"
PORTIKUS_BACKUP_IDENTITY="$key" bash "${repo}/infra/host/restore.sh" --check "${sets}/${stamp}" >"${work}/check" 2>&1
expect "restore.sh --check opens the set with the server's key" "[ $? = 0 ]"
: >"$log"
run_backup --local
expect "a local backup refuses to run as anyone but root" "[ $? != 0 ] && grep -q 'must run as root' '${work}/out' && [ ! -s '$log' ]"
FAKE_ROOT=1 run_backup --local --vm-name portikus
expect "--local takes no VM name" "[ $? != 0 ] && grep -q 'takes no other option' '${work}/out'"

echo "--- backup-channel.sh --local ---"
# Keep the real set to copy around.
cp -r "${sets}/${stamp}" "${work}/keep-set"
# clone STAMP -- the real set as if this server had made it at STAMP: its
# MANIFEST names the folder (the MAC does not), signed with the server's key.
clone() {
  rm -rf "${sets:?}/$1"
  cp -r "${work}/keep-set" "${sets}/$1"
  age -d -i "$key" "${work}/keep-set/MANIFEST.age" | sed "s/^created .*/created $1/" \
    | age -R "${keydir}/recipients.txt" -o "${sets}/$1/MANIFEST.age"
  python3 "${repo}/infra/host/portikus-backup-mac" sign "$key" "${sets}/$1"
}
run_channel() {
  PATH="${work}/bin:${PATH}" PORTIKUS_BACKUP_DIR="$backups" PORTIKUS_BACKUP_KEY="$key" \
    PORTIKUS_BACKUP_CHANNEL_STATE="$state" PORTIKUS_BACKUP_NIGHTLY="" \
    PORTIKUS_BACKUP_CMD="${work}/bin/fake-backup" PORTIKUS_RESTORE_COPY_CMD="${work}/bin/fake-restore-copy" \
    PORTIKUS_BACKUP_MIN_AGE_DAYS=0 PORTIKUS_BACKUP_KEEP_COMPLETE=1 \
    bash "${repo}/infra/host/backup-channel.sh" "$@" >"${work}/out" 2>&1
}
pull() { printf '%s\n' "$1" >"${fakes}/pull"; }
field() { python3 -c "import json; r = json.load(open('${fakes}/last-report.json')); print($1)"; }

: >"$log"
pull ""
run_channel --local
expect "with no request, a local run reports the status" "[ $? = 0 ] && [ \"\$(field \"r['status']['vm']\")\" = local ]"
expect "it lists the set in <dir>/local" "[ \"\$(field \"[s['stamp'] for s in r['status']['sets']]\")\" = \"['${stamp}']\" ]"
expect "it asked the local portikus command, not SSH" "grep -qx 'portikus backup-channel pull' '$log' && ! grep -q '^ssh ' '$log'"

: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
run_channel --local
expect "a requested backup runs backup.sh --local, as root" "grep -qx 'backup --local' '$log' && ! grep -q '^runuser ' '$log'"
expect "and reports it done" "[ \"\$(field \"r['request']['state']\")\" = done ]"

: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"restore_copy\",\"args\":{\"stamp\":\"${stamp}\",\"instance\":\"${INST}\",\"dir\":\"restored-${stamp:0:4}-${stamp:4:2}-${stamp:6:2}-${stamp:9:4}\"}}"
run_channel --local
expect "a requested restore runs restore-copy.sh --local on this machine" \
  "grep -q '^restore-copy --local copy 127.0.0.1 ${sets}/${stamp} ${INST} restored-' '$log'"

for bad_request in \
  "{\"id\":\"${ID}\",\"kind\":\"shell\",\"args\":{}}" \
  "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"../../etc\"}}" \
  "{\"id\":\"${ID}\",\"kind\":\"restore_copy\",\"args\":{\"stamp\":\"${stamp}\",\"instance\":\"${INST}; rm -rf /\",\"dir\":\"x\"}}"; do
  : >"$log"
  pull "$bad_request"
  run_channel --local
  expect "a malformed request from the worker is refused and runs nothing: ${bad_request:0:60}" \
    "[ \"\$(field \"r['request']['state']\")\" = failed ] && ! grep -qE '^(backup|restore-copy|incus) ' '$log'"
done
run_channel --local --vm-name portikus 127.0.0.1
expect "--local takes no VM name or address" "[ $? != 0 ] && grep -q 'takes no other option' '${work}/out'"

echo "--- hand-copied sets ---"
# An administrator copied these in by hand: a set with loose modes and
# another owner's name, a link named like a set, and a badly named directory.
copied=20260915T023000Z
clone "$copied"
chmod -R a+rX "${sets}/${copied}"
ln -s "${sets}/${copied}" "${sets}/20260916T023000Z"
cp -r "${work}/keep-set" "${sets}/not-a-set"
# A set whose volume file is a link: its instance must not be listed.
linked=20260917T023000Z
mkdir "${sets}/${linked}"
cp "${work}/keep-set/MANIFEST.age" "${sets}/${linked}/"
ln -s "${work}/keep-set/${INST}-home.age" "${sets}/${linked}/${INST}-home.age"
: >"$log"
pull ""
run_channel --local
expect "a hand-copied set is listed with its instance" \
  "[ \"\$(field \"[s['instances'] for s in r['status']['sets'] if s['stamp'] == '${copied}']\")\" = \"[['${INST}']]\" ]"
expect "a link named like a set and a badly named directory are not listed" \
  "[ \"\$(field \"sorted({s['stamp'] for s in r['status']['sets']} & {'20260916T023000Z', 'not-a-set', '${copied}'})\")\" = \"['${copied}']\" ]"
expect "a linked volume file is not counted as an instance" \
  "[ \"\$(field \"[s['instances'] for s in r['status']['sets'] if s['stamp'] == '${linked}']\")\" = '[[]]' ]"
expect "a hand-copied set this key made is listed as verified" \
  "[ \"\$(field \"[s['verified'] for s in r['status']['sets'] if s['stamp'] == '${copied}']\")\" = '[True]' ]"
expect "a set without a MAC is listed as not verified" \
  "[ \"\$(field \"[s['verified'] for s in r['status']['sets'] if s['stamp'] == '${linked}']\")\" = '[False]' ]"
: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"20260916T023000Z\"}}"
run_channel --local
expect "deleting the link is refused and removes nothing" \
  "[ \"\$(field \"r['request']['state']\")\" = failed ] && [ -L '${sets}/20260916T023000Z' ] && [ -d '${sets}/${copied}' ]"

PORTIKUS_BACKUP_IDENTITY="$key" bash "${repo}/infra/host/restore.sh" --check "${sets}/${copied}" >"${work}/out" 2>&1
expect "a whole-server restore checks a hand-copied set and opens it" "[ $? = 0 ]"
for linked_set in "${sets}/20260916T023000Z" "${sets}/${linked}"; do
  PORTIKUS_BACKUP_IDENTITY="$key" bash "${repo}/infra/host/restore.sh" --check "$linked_set" >"${work}/out" 2>&1
  rc=$?
  expect "a whole-server restore refuses a set that is or holds a link: ${linked_set##*/}" \
    "[ $rc != 0 ] && grep -q 'symbolic link' '${work}/out'"
done

echo "--- restore-copy.sh --local ---"
run_copy() {
  PATH="${work}/bin:${PATH}" PORTIKUS_BACKUP_KEY="$key" \
    bash "${repo}/infra/host/restore-copy.sh" "$@" >"${work}/out" 2>&1
}
dir="restored-${copied:0:4}-${copied:4:2}-${copied:6:2}-${copied:9:4}"
: >"$log"
run_copy --local copy 127.0.0.1 "${sets}/${copied}" "$INST" "$dir"
expect "a side copy from a hand-copied set succeeds" "[ $? = 0 ]"
expect "the home arrives inside the workspace, unpacked as the student" \
  "cmp -s '${fakes}/stream' '${work}/home.tar.gz' && grep -q 'incus exec ${INST} --project portikus --user 1000 --group 1000 .* -- tar -xz' '$log'"
expect "nothing used SSH or another account" "! grep -qE '^(ssh|runuser) ' '$log'"
expect "mid-copy, only the encrypted copies and the index's size line are beside the set: no key or MANIFEST" \
  "grep -q '\\.age\$' '${fakes}/beside-sets' && ! grep -vqE '(\\.(age|mac)|/index\\.sum)\$' '${fakes}/beside-sets'"
expect "and the private runtime folder is empty once it ends" "[ -z \"\$(ls -A '$XDG_RUNTIME_DIR')\" ]"
: >"$log"
run_copy --local copy 127.0.0.1 "${sets}/20260916T023000Z" "$INST" "restored-2026-09-16-0230"
expect "a side copy from a linked set is refused before any command" \
  "[ $? != 0 ] && grep -q 'no set' '${work}/out' && ! grep -q '^incus ' '$log'"
: >"$log"
run_copy --local copy 127.0.0.1 "${sets}/${linked}" "$INST" "restored-2026-09-17-0230"
expect "a side copy from a set whose volume is a link is refused" \
  "[ $? != 0 ] && ! grep -q -- ' -- tar ' '$log'"
run_copy --local --operator root copy 127.0.0.1 "${sets}/${copied}" "$INST" "$dir"
expect "--local takes no operator" "[ $? != 0 ] && grep -q 'takes no --operator' '${work}/out'"

echo "--- restore.sh --local ---"
PATH="${work}/bin:${PATH}" bash "${repo}/infra/host/restore.sh" --local "${sets}/${copied}" >"${work}/out" 2>&1
expect "a whole-server restore refuses to run as anyone but root" "[ $? != 0 ] && grep -q 'must run as root' '${work}/out'"
FAKE_ROOT=1 PATH="${work}/bin:${PATH}" bash "${repo}/infra/host/restore.sh" --local --target-name x "${sets}/${copied}" >"${work}/out" 2>&1
expect "and takes no target name" "[ $? != 0 ] && grep -q 'takes only --start-check' '${work}/out'"
requested=20260914T023000Z
clone "$requested"
: >"${sets}/${requested}/REQUESTED"
FAKE_ROOT=1 PATH="${work}/bin:${PATH}" PORTIKUS_BACKUP_IDENTITY="$key" \
  bash "${repo}/infra/host/restore.sh" --local "${sets}/${requested}" >"${work}/out" 2>&1
expect "a whole-server restore drops a copied-in set's REQUESTED marker" "[ ! -e '${sets}/${requested}/REQUESTED' ]"

echo "--- authenticated sets (ADR 0044) ---"
mac="${repo}/infra/host/portikus-backup-mac"
recipient=$(cat "${keydir}/recipients.txt")
check_set() { # SET [OPTION] -- restore.sh --check with the server's key
  PATH="${work}/bin:${PATH}" PORTIKUS_BACKUP_IDENTITY="$key" \
    bash "${repo}/infra/host/restore.sh" --check ${2:+"$2"} "$1" >"${work}/out" 2>&1
}
# copy_set NAME -- a copy of the genuine set, in the set directory, for one test to spoil.
copy_set() { clone "$1"; }
expect "a local backup signs its set with a MAC" \
  "[ -f '${sets}/${stamp}/MANIFEST.mac' ] && python3 '$mac' verify '$key' '${sets}/${stamp}'"
check_set "${sets}/${copied}"
expect "a genuine set passes the check" "[ $? = 0 ] && grep -q \"MAC matches\" '${work}/out'"

# What someone who knows only the public recipient can make: the same
# MANIFEST, or any other, encrypted again, beside the genuine MAC.
forged=20260910T023000Z
copy_set "$forged"
age -d -i "$key" "${sets}/${forged}/MANIFEST.age" | age -r "$recipient" -o "${sets}/${forged}/MANIFEST.age.new"
mv "${sets}/${forged}/MANIFEST.age.new" "${sets}/${forged}/MANIFEST.age"
check_set "${sets}/${forged}"
expect "a forged set is refused" "[ $? != 0 ] && grep -q 'failed verification' '${work}/out'"
# ... and a MAC made with a key of their own.
(umask 077 && age-keygen -o "${work}/attacker.txt" 2>/dev/null)
python3 "$mac" sign "${work}/attacker.txt" "${sets}/${forged}"
check_set "${sets}/${forged}"
expect "a set signed with another key is refused" "[ $? != 0 ] && grep -q 'failed verification' '${work}/out'"
tampered=20260911T023000Z
copy_set "$tampered"
# Its last digit changed, so it is still well formed.
sed -i -E 's/0$/1/; t; s/[0-9a-f]$/0/' "${sets}/${tampered}/MANIFEST.mac"
check_set "${sets}/${tampered}"
expect "a set whose MAC was changed is refused" "[ $? != 0 ] && grep -q 'failed verification' '${work}/out'"
old=20260912T023000Z
copy_set "$old"
rm "${sets}/${old}/MANIFEST.mac"
check_set "${sets}/${old}"
expect "a set with no MAC is refused without --unverified" "[ $? != 0 ] && grep -q 'has no MAC' '${work}/out'"
check_set "${sets}/${old}" --unverified
expect "--unverified is for root only" "[ $? != 0 ] && grep -q 'only as root' '${work}/out'"
FAKE_ROOT=1 check_set "${sets}/${old}" --unverified
expect "as root, --unverified opens a set with no MAC, with a warning" "[ $? = 0 ] && grep -q 'WARNING: .* has no MAC' '${work}/out'"
FAKE_ROOT=1 check_set "${sets}/${forged}" --unverified
expect "--unverified never accepts a wrong MAC" "[ $? != 0 ] && grep -q 'failed verification' '${work}/out'"
# A genuine set, MANIFEST and MAC untouched, renamed to look like a newer night's.
renamed=20261001T023000Z
rm -rf "${sets:?}/${renamed}"
cp -r "${sets}/${copied}" "${sets}/${renamed}"
check_set "${sets}/${renamed}"
expect "a genuine set renamed to another time is refused" "[ $? != 0 ] && grep -q 'named for another time' '${work}/out'"

: >"$log"
pull ""
run_channel --local
expect "the listing shows forged, changed and MAC-less sets as not verified" \
  "[ \"\$(field \"sorted((s['stamp'], s['verified']) for s in r['status']['sets'] if s['stamp'] in ('${forged}', '${tampered}', '${old}', '${copied}', '${renamed}'))\")\" = \"[('${forged}', False), ('${tampered}', False), ('${old}', False), ('${copied}', True), ('${renamed}', False)]\" ]"

for bad in "$forged" "$tampered" "$old" "$renamed"; do
  : >"$log"
  run_copy --local copy 127.0.0.1 "${sets}/${bad}" "$INST" "restored-${bad:0:4}-${bad:4:2}-${bad:6:2}-${bad:9:4}"
  expect "a side copy from set ${bad} is refused before any command" \
    "[ $? != 0 ] && grep -qE 'not verified|failed verification|named for another time' '${work}/out' && ! grep -q '^incus ' '$log'"
done
rm -rf "${sets:?}/${renamed}"
# A genuine MAC and MANIFEST around a home that is not the one it lists.
swapped=20260913T023000Z
copy_set "$swapped"
echo "not the home" | age -r "$recipient" -o "${sets}/${swapped}/${INST}-home.age"
: >"$log"
run_copy --local copy 127.0.0.1 "${sets}/${swapped}" "$INST" "restored-2026-09-13-0230"
expect "a side copy of a home the MANIFEST does not list is refused before anything is made or unpacked" \
  "[ $? != 0 ] && grep -q 'not the one its MANIFEST lists' '${work}/out' && ! grep -qE -- '-- (mkdir|tar) ' '$log'"
expect "and its checked copy is gone" "[ -z \"\$(find '${sets}' -name '.restore-copy.*')\" ]"
check_set "${sets}/${swapped}"
expect "and the whole-server check refuses it too" "[ $? != 0 ] && grep -q 'the MANIFEST says' '${work}/out'"

# restore_uses_only_verified_bytes, for one workspace: right after the MAC
# check, a MANIFEST encrypted to the public recipient that lists another
# home replaces the genuine one, and that home goes in beside it.
raced=20260908T023000Z
copy_set "$raced"
mkdir "${work}/race-in"
printf 'not the home' | gzip >"${work}/race-home"
age -r "$recipient" -o "${work}/race-in/${INST}-home.age" "${work}/race-home"
age -d -i "$key" "${sets}/${raced}/MANIFEST.age" \
  | sed -E "s/^(volume ${INST}-home) [0-9]+ [0-9a-f]+ /\1 $(stat -c %s "${work}/race-home") $(sha256sum <"${work}/race-home" | cut -d' ' -f1) /" \
  | age -r "$recipient" -o "${work}/race-in/MANIFEST.age"
rm -f "${fakes}/stream" "${fakes}/swapped"
FAKE_SWAP_SET="${sets}/${raced}" FAKE_SWAP_FROM="${work}/race-in" \
  run_copy --local copy 127.0.0.1 "${sets}/${raced}" "$INST" "restored-2026-09-08-0230"
rc=$?
# The checked MANIFEST lists the genuine home, so the swapped one is refused.
expect "restore_uses_only_verified_bytes: a MANIFEST swapped in after the MAC check is never read" \
  "[ -e '${fakes}/swapped' ] && [ $rc != 0 ] && grep -q 'not the one its MANIFEST lists' '${work}/out' && [ ! -e '${fakes}/stream' ]"
expect "and the private copy is gone" "[ -z \"\$(find '${sets}' -name '.restore-copy.*')\" ]"
rm -rf "${sets:?}/${raced}"

echo "--- portikus restore --key ---"
# The host command, with its fixed paths pointed at this test's files.
cli="${work}/bin/portikus-cli"
sed -e "s|^BACKUP_SETS=.*|BACKUP_SETS=${sets}|" -e "s|^BACKUP_KEY=.*|BACKUP_KEY=${key}|" \
  -e "s|^RESTORE=.*|RESTORE=${work}/bin/fake-restore|" "${repo}/packaging/bin/portikus" >"$cli"
cat >"${work}/bin/fake-restore" <<'EOF'
#!/usr/bin/env bash
printf 'restore %s identity=%s\n' "$*" "$PORTIKUS_BACKUP_IDENTITY" >>"$FAKE_DIR/calls.log"
EOF
chmod +x "$cli" "${work}/bin/fake-restore"
run_cli() { : >"$log"; FAKE_ROOT=1 PATH="${work}/bin:${PATH}" sh "$cli" restore "$@" >"${work}/out" 2>&1; }
kept="${key}.replaced-1790000000"
cp "$key" "$kept"
run_cli --check "$copied"
expect "restore opens a set with the server's key by default" "[ $? = 0 ] && grep -qx 'restore --check ${sets}/${copied} identity=${key}' '$log'"
run_cli --check --key "$kept" "$copied"
expect "--key passes a replaced key to the restore" "[ $? = 0 ] && grep -qx 'restore --check ${sets}/${copied} identity=${kept}' '$log'"
run_cli --key "$kept" "$copied"
expect "and to a whole-server restore" "[ $? = 0 ] && grep -qx 'restore --local ${sets}/${copied} identity=${kept}' '$log'"
ln -s "$key" "${key}.replaced-1790000001"
for bad in /etc/shadow "${key}.replaced-" "${key}.replaced-1/../../x" "${key}.replaced-1790000001" "${key}.replaced-1790000002" "${keydir}/age-keyXtxt.replaced-1"; do
  run_cli --check --key "$bad" "$copied"
  expect "--key refuses ${bad#"${work}"/} and runs nothing" "[ $? = 2 ] && grep -q 'takes a replaced key' '${work}/out' && [ ! -s '$log' ]"
done
rm -f "$kept" "${key}.replaced-1790000001"

echo "--- the backup key helper ---"
helper="${repo}/packaging/backup/backup-key"
hdir="${work}/helper"
lockfile="${work}/backups-lock"
run_helper() { # VERB [INPUT FILE]
  local input=${2:-/dev/null}
  { printf '%s\n' "$1"; cat "$input"; } | PORTIKUS_BACKUP_KEY_DIR="$hdir" PORTIKUS_BACKUP_LOCK="$lockfile" \
    bash "$helper" >"${work}/answer" 2>"${work}/helper-err"
}
fresh_helper() {
  rm -rf "$hdir"
  install -d -m 0700 "$hdir"
  (umask 077 && age-keygen -o "${hdir}/age-key.txt" 2>/dev/null)
  age-keygen -y "${hdir}/age-key.txt" >"${hdir}/recipients.txt"
}
fresh_helper
server_recipient=$(cat "${hdir}/recipients.txt")
server_secret=$(grep -o 'AGE-SECRET-KEY-[A-Z0-9]*' "${hdir}/age-key.txt")
(umask 077 && age-keygen -o "${work}/offsite.txt" 2>/dev/null)
offsite_recipient=$(age-keygen -y "${work}/offsite.txt")
offsite_secret=$(grep -o 'AGE-SECRET-KEY-[A-Z0-9]*' "${work}/offsite.txt")

run_helper status
expect "status: installed, its recipient, never handed out" \
  "[ \"\$(head -1 '${work}/answer')\" = ok ] && python3 -c \"import json,sys; d=json.loads(open('${work}/answer').read().split('\\n')[1]); sys.exit(0 if d == {'installed': True, 'recipient': '${server_recipient}', 'handedOutRecipient': None, 'handedOutAt': None} else 1)\""
run_helper export
expect "export: ok with the recipient, then the key file" \
  "[ \"\$(head -1 '${work}/answer')\" = 'ok ${server_recipient}' ] && grep -qx '${server_secret}' '${work}/answer'"
expect "the key never reaches standard error, the journal" "! grep -q AGE-SECRET-KEY '${work}/helper-err' && grep -q 'handed the backup key for ${server_recipient}' '${work}/helper-err'"
run_helper status
expect "export alone records no download, since the file may never arrive" "grep -q '\"handedOutRecipient\":null' '${work}/answer'"
run_helper "mark-downloaded ${offsite_recipient}"
expect "a download of a key that is not installed is not recorded" \
  "[ \"\$(cat '${work}/answer')\" = 'error not-installed' ] && [ ! -e '${hdir}/handed-out' ]"
run_helper "mark-downloaded ${server_recipient}"
run_helper status
expect "once the API has sent the file, the download is recorded against that recipient" \
  "grep -q '\"handedOutRecipient\":\"${server_recipient}\"' '${work}/answer'"

printf 'not a key\n' >"${work}/junk"
printf '%s\n%s\n' "$offsite_secret" "$server_secret" >"${work}/two"
printf '%s\nextra text\n' "$offsite_secret" >"${work}/extra"
printf '%s\n' "$offsite_recipient" >"${work}/public"
head -c 5000 /dev/zero | tr '\0' '#' >"${work}/big"
printf '\n%s\n' "$offsite_secret" >>"${work}/big"
for input in junk two extra public big; do
  run_helper import-replace "${work}/${input}"
  expect "import refuses ${input} and keeps the key" \
    "grep -qE '^error (invalid|too-large)\$' '${work}/answer' && grep -qx '${server_secret}' '${hdir}/age-key.txt' && [ \"\$(cat '${hdir}/recipients.txt')\" = '${server_recipient}' ]"
done
expect "no upload is left behind" "[ -z \"\$(find '$hdir' -name '.upload.*')\" ]"

run_helper import "${work}/offsite.txt"
expect "a different key is refused without consent" "[ \"\$(cat '${work}/answer')\" = 'error exists' ] && grep -qx '${server_secret}' '${hdir}/age-key.txt'"
exec {held}>>"$lockfile"
flock -n "$held"
run_helper import-replace "${work}/offsite.txt"
expect "a replace waits while a backup holds the lock" "[ \"\$(cat '${work}/answer')\" = 'error busy' ] && grep -qx '${server_secret}' '${hdir}/age-key.txt'"
exec {held}>&-
tr '\n' '\r' <"${work}/offsite.txt" | sed 's/\r/\r\n/g' >"${work}/offsite-crlf.txt"
run_helper import-replace "${work}/offsite-crlf.txt"
expect "with consent it replaces the key and the recipients together" \
  "[ \"\$(cat '${work}/answer')\" = 'ok installed ${offsite_recipient} ${server_recipient}' ] && grep -qx '${offsite_secret}' '${hdir}/age-key.txt' && [ \"\$(cat '${hdir}/recipients.txt')\" = '${offsite_recipient}' ]"
expect "the installed key and recipients are owner-only" \
  "[ \"\$(stat -c %a '${hdir}/age-key.txt')\" = 600 ] && [ \"\$(stat -c %a '${hdir}/recipients.txt')\" = 600 ]"
expect "the installed key still opens what the uploader's key encrypted" \
  "echo secret | age -r '${offsite_recipient}' | age -d -i '${hdir}/age-key.txt' | grep -qx secret"
kept=$(find "$hdir" -maxdepth 1 -name 'age-key.txt.replaced-*' -printf '%f\n')
expect "the replaced key is kept beside it, root-only, under its replacement time" \
  "[[ '$kept' =~ ^age-key\\.txt\\.replaced-[0-9]{10}\$ ]] && grep -qx '${server_secret}' '${hdir}/${kept}' && [ \"\$(stat -c %a '${hdir}/${kept}')\" = 600 ]"
run_helper status
expect "an upload is not a download: the reminder stays" \
  "! grep -q '\"handedOutRecipient\":\"${offsite_recipient}\"' '${work}/answer'"
run_helper import "${work}/offsite.txt"
expect "the same key again is unchanged" "[ \"\$(cat '${work}/answer')\" = 'ok unchanged ${offsite_recipient}' ]"
run_helper status
expect "and still not a download" "! grep -q '\"handedOutRecipient\":\"${offsite_recipient}\"' '${work}/answer'"
# A second replace in the same second must not overwrite the first kept key.
mkdir -p "${work}/samesecond"
printf '#!/usr/bin/env bash\necho %s\n' "${kept##*-}" >"${work}/samesecond/date"
chmod +x "${work}/samesecond/date"
{ printf 'import-replace\n'; cat "${hdir}/${kept}"; } | PATH="${work}/samesecond:${PATH}" \
  PORTIKUS_BACKUP_KEY_DIR="$hdir" PORTIKUS_BACKUP_LOCK="$lockfile" bash "$helper" >"${work}/answer" 2>/dev/null
expect "a replace that would overwrite a kept key is refused, and both keys stay" \
  "[ \"\$(cat '${work}/answer')\" = 'error busy' ] && grep -qx '${server_secret}' '${hdir}/${kept}' && grep -qx '${offsite_secret}' '${hdir}/age-key.txt'"

echo "--- the backup key helper keeps the key and recipients together (SPEC.md 24.9) ---"
# The nightly backup refuses to start unless the key it signs with is one of
# the recipients, so every outcome below ends with a real backup start.
pair_matches() { # the installed key's public half is in the recipients file
  grep -qxF "$(age-keygen -y "${hdir}/age-key.txt")" "${hdir}/recipients.txt"
}
backup_starts() { # a backup runs to the end; its set is kept in last-set, and removed by the next call
  rm -rf "${sets:?}/$(cat "${work}/last-set" 2>/dev/null)"
  : >"${work}/last-set"
  : >"${work}/before-backup"
  FAKE_ROOT=1 PATH="${work}/bin:${PATH}" PORTIKUS_BACKUP_DIR="$backups" \
    PORTIKUS_BACKUP_RECIPIENTS="${hdir}/recipients.txt" PORTIKUS_BACKUP_MAC_KEY="${hdir}/age-key.txt" \
    bash "${lib}/portikus-backup" --local >"${work}/out" 2>&1 || return 1
  find "$sets" -mindepth 1 -maxdepth 1 -type d -name '20*' -newer "${work}/before-backup" -printf '%f\n' | sort | tail -1 >"${work}/last-set"
  [ -s "${work}/last-set" ]
}
# A real age-keygen that pauses after reading the installed key, which holds
# one helper between its read and its writes while another request arrives.
real_keygen=$(command -v age-keygen)
mkdir -p "${work}/stall"
cat >"${work}/stall/age-keygen" <<EOF
#!/usr/bin/env bash
"$real_keygen" "\$@"
rc=\$?
if [ -n "\${STALL_FOR:-}" ] && [ "\${*: -1}" = "\${STALL_KEY:-}" ]; then sleep "\$STALL_FOR"; fi
exit \$rc
EOF
chmod +x "${work}/stall/age-keygen"
stalled_helper() { # VERB FILE ANSWER -- the helper, paused after it reads the installed key
  { printf '%s\n' "$1"; cat "$2"; } | PATH="${work}/stall:${PATH}" STALL_FOR=2 STALL_KEY="${hdir}/age-key.txt" \
    PORTIKUS_BACKUP_KEY_DIR="$hdir" PORTIKUS_BACKUP_LOCK="$lockfile" bash "$helper" >"$3" 2>/dev/null &
}

# A same-key upload and a replacement arrive together, in each order.
fresh_helper
cp "${hdir}/age-key.txt" "${work}/server.txt"
stalled_helper import "${work}/server.txt" "${work}/slow-answer"
sleep 0.7
run_helper import-replace "${work}/offsite.txt"
fast=$(cat "${work}/answer")
wait
expect "concurrent_same_key_upload_and_replacement: a same-key upload held over its read leaves one matching pair" \
  "pair_matches && [ \"\$(wc -l <'${hdir}/recipients.txt')\" = 1 ] && [[ '$fast' == 'ok installed '* || '$fast' == 'error busy' ]]"
expect "...and a backup starts" "backup_starts"
run_helper import-replace "${work}/offsite.txt"
expect "...and the replacement, tried again, lands" \
  "[[ \"\$(cat '${work}/answer')\" == 'ok '* ]] && pair_matches && grep -qx '${offsite_recipient}' '${hdir}/recipients.txt' && backup_starts"
fresh_helper
held_recipient=$(cat "${hdir}/recipients.txt")
stalled_helper import-replace "${work}/offsite.txt" "${work}/slow-answer"
sleep 0.7
run_helper import "${work}/server.txt"
fast=$(cat "${work}/answer")
wait
expect "concurrent_same_key_upload_and_replacement: a replacement held over its read leaves one matching pair" \
  "pair_matches && [ \"\$(cat '${work}/slow-answer')\" = 'ok installed ${offsite_recipient} ${held_recipient}' ] && [ '$fast' = 'error busy' ] && [ \"\$(cat '${hdir}/recipients.txt')\" = '${offsite_recipient}' ]"
expect "...and a backup starts" "backup_starts"

# An export paused after it works out the recipient, while a replacement
# lands: the key it hands out must be the one whose recipient it reports.
answer_matches() { # FILE -- the "ok RECIPIENT" line names the key that follows it
  local said
  said=$(head -1 "$1")
  [[ "$said" == "ok age1"* ]] && [ "${said#ok }" = "$(tail -n +2 "$1" | age-keygen -y 2>/dev/null)" ]
}
for stall_on in "${hdir}/age-key.txt" -y; do
  fresh_helper
  { printf 'export\n'; } | PATH="${work}/stall:${PATH}" STALL_FOR=2 STALL_KEY="$stall_on" \
    PORTIKUS_BACKUP_KEY_DIR="$hdir" PORTIKUS_BACKUP_LOCK="$lockfile" bash "$helper" >"${work}/slow-answer" 2>/dev/null &
  sleep 0.7
  run_helper import-replace "${work}/offsite.txt"
  wait
  expect "concurrent_export_and_replacement: the key handed out matches the recipient reported (paused on ${stall_on##*/})" \
    "answer_matches '${work}/slow-answer'"
done

# The replacement is killed just before each of its steps (the link to the
# kept key, then the renames): the pair stays usable and a retry lands.
cat >"${work}/stall/step" <<'EOF'
#!/usr/bin/env bash
# step REAL ARGS... -- run the real command, unless it is the numbered step to die at.
n=$(($(cat "$STEP_COUNT" 2>/dev/null || echo 0) + 1))
echo "$n" >"$STEP_COUNT"
real=$1; shift
# The step itself does not run either, as when the machine stops there.
[ "$n" != "${DIE_AT:-0}" ] || { kill -9 "$PPID"; exit 137; }
exec "$real" "$@"
EOF
chmod +x "${work}/stall/step"
for name in ln mv; do
  # shellcheck disable=SC2016  # the wrapper expands these when it runs
  printf '#!/usr/bin/env bash\nexec "%s/stall/step" "$(PATH=/usr/bin:/bin command -v %s)" "$@"\n' "$work" "$name" >"${work}/stall/${name}"
  chmod +x "${work}/stall/${name}"
done
for die_at in 1 2 3 4; do
  fresh_helper
  : >"${work}/steps"
  { printf 'import-replace\n'; cat "${work}/offsite.txt"; } | PATH="${work}/stall:${PATH}" DIE_AT=$die_at STEP_COUNT="${work}/steps" \
    PORTIKUS_BACKUP_KEY_DIR="$hdir" PORTIKUS_BACKUP_LOCK="$lockfile" bash "$helper" >"${work}/answer" 2>/dev/null
  expect "interrupted_key_replacement_keeps_a_usable_pair: killed before step ${die_at}, the pair matches" "pair_matches"
  expect "...a backup starts" "backup_starts"
  sleep 1
  run_helper import-replace "${work}/offsite.txt"
  expect "...and the replacement, tried again, lands with one recipient" \
    "[[ \"\$(cat '${work}/answer')\" == 'ok '* ]] && pair_matches && [ \"\$(cat '${hdir}/recipients.txt')\" = '${offsite_recipient}' ] && backup_starts"
done

# Killed after the new key is in place but before the recipients file
# drops the old one: the next backup must not still encrypt to the old key.
fresh_helper
cp "${hdir}/age-key.txt" "${work}/replaced.txt"
: >"${work}/steps"
{ printf 'import-replace\n'; cat "${work}/offsite.txt"; } | PATH="${work}/stall:${PATH}" DIE_AT=4 STEP_COUNT="${work}/steps" \
  PORTIKUS_BACKUP_KEY_DIR="$hdir" PORTIKUS_BACKUP_LOCK="$lockfile" bash "$helper" >"${work}/answer" 2>/dev/null
expect "killed before the last rename, the old key is still listed" "[ \"\$(wc -l <'${hdir}/recipients.txt')\" = 2 ]"
backup_starts
expect "...and the next backup encrypts only to the installed key" \
  "[ \"\$(grep -ac '^-> X25519 ' '${sets}/$(cat "${work}/last-set")/MANIFEST.age')\" = 1 ] && ! age -d -i '${work}/replaced.txt' '${sets}/$(cat "${work}/last-set")/MANIFEST.age' >/dev/null 2>&1"

# What the code does with replaced keys: it keeps every one, root-only, and
# never deletes it, so a set made before a replacement still restores.
fresh_helper
cp "${hdir}/age-key.txt" "${work}/server.txt"
backup_starts
made=$(cat "${work}/last-set")
run_helper import-replace "${work}/offsite.txt"
kept_old=$(find "$hdir" -maxdepth 1 -name 'age-key.txt.replaced-*' | head -1)
copy_with() { # KEY -- restore-copy.sh --local of the set made before the replacement
  : >"$log"
  PATH="${work}/bin:${PATH}" PORTIKUS_BACKUP_KEY="$1" \
    bash "${repo}/infra/host/restore-copy.sh" --local copy 127.0.0.1 "${sets}/${made}" "$INST" "restored-${made:0:4}-${made:4:2}-${made:6:2}-${made:9:4}" >"${work}/out" 2>&1
}
copy_with "${hdir}/age-key.txt"
expect "the replacement key cannot open a set made before the replacement" "[ $? != 0 ] && ! grep -q 'does not match' '${work}/out'"
copy_with "$kept_old"
expect "a set made before a replacement restores through restore-copy.sh with the kept key" \
  "[ $? = 0 ] && cmp -s '${fakes}/stream' '${work}/home.tar.gz'"
fresh_helper
for _ in 1 2; do
  run_helper import-replace "${work}/offsite.txt"
  sleep 1
  run_helper import-replace "${work}/server.txt"
  sleep 1
done
expect "no replaced key is ever deleted: four replacements leave four kept keys" \
  "[ \"\$(find '$hdir' -maxdepth 1 -name 'age-key.txt.replaced-*' | wc -l)\" = 4 ]"

rm -rf "$hdir"
install -d -m 0700 "$hdir"
run_helper export
expect "with no key, export answers no-key" "[ \"\$(cat '${work}/answer')\" = 'error no-key' ]"
run_helper import "${work}/offsite.txt"
expect "onto a server with no key, an upload installs without consent" "[ \"\$(cat '${work}/answer')\" = 'ok installed ${offsite_recipient} -' ]"
run_helper 'rm -rf /'
expect "an unknown verb is refused" "[ \"\$(cat '${work}/answer')\" = 'error unknown-verb' ]"
rm -rf "$hdir"
ln -s "$keydir" "$hdir"
run_helper export
expect "a key directory that is a link is refused" "[ \"\$(cat '${work}/answer')\" = 'error no-key-dir' ]"
rm -f "$hdir"

echo "--- only a verified, whole set earns retention credit (SPEC.md 24.9) ---"
ago() { date -u -d "-$1 days" +%Y%m%dT%H%M%SZ; }
local_retention() { # a local backup with KEEP 1 and a floor of three sets, no age floor
  FAKE_ROOT=1 PORTIKUS_BACKUP_KEEP=1 PORTIKUS_BACKUP_KEEP_COMPLETE=3 PORTIKUS_BACKUP_MIN_AGE_DAYS=0 run_backup --local
}
rm -rf "$sets"
mkdir -p "$sets"
v2=$(ago 20) v1=$(ago 10)
u_mac=$(ago 6) u_tamper=$(ago 5) u_payload=$(ago 4) u_failed=$(ago 3) u_name=$(ago 2) u_bare=$(ago 1)
for st in "$v2" "$v1" "$u_mac" "$u_tamper" "$u_payload" "$u_failed"; do clone "$st"; done
rm -f "${sets}/${u_mac}/MANIFEST.mac"
age -d -i "$key" "${sets}/${u_tamper}/MANIFEST.age" | age -R "${keydir}/recipients.txt" -o "${work}/remade" && mv "${work}/remade" "${sets}/${u_tamper}/MANIFEST.age"
rm -f "${sets}/${u_payload}/db.dump.age"
age -d -i "$key" "${sets}/${u_failed}/MANIFEST.age" | sed '$a failed '"${INST}"'-recovery' \
  | age -R "${keydir}/recipients.txt" -o "${sets}/${u_failed}/MANIFEST.age"
python3 "${repo}/infra/host/portikus-backup-mac" sign "$key" "${sets}/${u_failed}"
cp -r "${sets}/${v1}" "${sets}/${u_name}"
mkdir "${sets}/${u_bare}"
local_retention
expect "older_verified_sets_kept: the two older verified sets keep their place in the floor" "[ $? = 0 ] && [ -d '${sets}/${v2}' ] && [ -d '${sets}/${v1}' ]"
expect "...while newer sets with no MAC, a changed MANIFEST, a missing payload, a failed volume, another folder's MANIFEST or nothing earn no credit" \
  "[ ! -e '${sets}/${u_mac}' ] && [ ! -e '${sets}/${u_tamper}' ] && [ ! -e '${sets}/${u_payload}' ] && [ ! -e '${sets}/${u_failed}' ] && [ ! -e '${sets}/${u_name}' ] && [ ! -e '${sets}/${u_bare}' ]"
# Sets made before the server's key was replaced keep their credit.
rm -rf "$sets"
mkdir -p "$sets"
for st in "$v2" "$v1"; do clone "$st"; done
mv "$key" "${key}.replaced-1790000000"
(umask 077 && age-keygen -o "$key" 2>/dev/null)
age-keygen -y "$key" >"${keydir}/recipients.txt"
local_retention
expect "replaced_key_sets_keep_credit: sets signed by a kept replaced key stay in the floor beside the new key's set" \
  "[ $? = 0 ] && [ -d '${sets}/${v2}' ] && [ -d '${sets}/${v1}' ] && [ \"\$(find '$sets' -mindepth 1 -maxdepth 1 -type d | wc -l)\" = 3 ]"

echo "--- a run short of space makes room (SPEC.md section 21) ---"
# Sets of about 2 MiB, so the run's own overheads stay small beside them.
mkdir -p "${work}/bigtree/backup/volume"
head -c 2M /dev/urandom >"${work}/bigtree/backup/volume/noise"
tar -czf "${work}/home.tar.gz" -C "${work}/bigtree" backup
rm -rf "$sets"
mkdir -p "$sets"
FAKE_ROOT=1 run_backup --local
made=$(find "$sets" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | head -1)
rm -rf "${work}/keep-set"
mv "${sets}/${made}" "${work}/keep-set"
size=$(du -sb "${work}/keep-set" | cut -f1)
# short_run SPARE -- a local backup into a folder with SPARE bytes free
# beyond the sets already in it; sets older than 7 days, past the newest
# complete one, are retention's to remove.
short_run() {
  local cap=$(( $(du -sb "$backups" | cut -f1) + $1 ))
  FAKE_ROOT=1 FAKE_CAPACITY=$cap FAKE_QUOTA_DIR="$backups" PORTIKUS_BACKUP_MIN_FREE_MB=0 \
    PORTIKUS_BACKUP_MIN_AGE_DAYS=7 PORTIKUS_BACKUP_KEEP_COMPLETE=1 PORTIKUS_BACKUP_KEEP=14 run_backup --local
}
count_sets() { find "$sets" -mindepth 1 -maxdepth 1 -type d -name '20*' | wc -l; }
fresh() { rm -rf "$sets"; mkdir -p "$sets"; for st in "$@"; do clone "$st"; done; }

o1=$(ago 20) o2=$(ago 15) n1=$(ago 1)
fresh "$o1" "$o2" "$n1"
short_run $((size / 2))
expect "space_pruned_at_start: a full folder with old sets makes room and the run succeeds" \
  "[ $? = 0 ] && [ \"\$(count_sets)\" = 3 ] && [ -d '${sets}/${o2}' ] && [ -d '${sets}/${n1}' ]"
expect "...removing only the oldest set, which retention could remove anyway" "[ ! -e '${sets}/${o1}' ]"
expect "...and it logs the set and says so in the run's result" \
  "grep -q 'short of space: removing old set ${o1}' '${work}/out' && grep -q 'made room by removing 1 old set' '${work}/out'"

y1=$(ago 3) y2=$(ago 2)
fresh "$o1" "$y1" "$y2" "$n1"
echo "${INST}-home" >"${sets}/${y1}/FAILED"
echo "${INST}-home" >"${sets}/${y2}/FAILED"
echo "${INST}-home" >"${sets}/${n1}/FAILED"
# shellcheck disable=SC2034  # read by the check expect evaluates
before=$(find "$sets" ! -name .lock | sort)
short_run $((size / 2))
expect "space_floor_protects: when the floor protects every set, the run still fails" \
  "[ $? != 0 ] && grep -q 'FAIL: refused by the host: not enough free space' '${work}/out'"
expect "...and removes nothing" "[ \"\$(find '$sets' ! -name .lock | sort)\" = \"\$before\" ]"

fresh "$o1" "$o2" "$n1"
echo "${INST}-home" >"${sets}/${o2}/FAILED"
short_run $((size / 2))
expect "space_incomplete_first: an incomplete set goes before an older complete one" \
  "[ $? = 0 ] && [ ! -e '${sets}/${o2}' ] && [ -d '${sets}/${o1}' ]"

# The newest set is small, so the run starts, then passes its byte budget.
n2=$(ago 2)
fresh "$o1" "$o2" "$n2" "$n1"
rm -f "${sets}/${n1}/${INST}-home.age"
short_run $((size / 2))
expect "space_pruned_at_budget: a run stopped at its byte budget makes room and tries once more" \
  "[ $? = 0 ] && grep -q 'passed its byte budget' '${work}/out' && grep -q 'trying once more' '${work}/out'"
expect "...removing the oldest set retention could remove" \
  "[ ! -e '${sets}/${o1}' ] && [ -d '${sets}/${o2}' ] && [ -d '${sets}/${n2}' ] && [ \"\$(count_sets)\" = 4 ]"

echo ""
echo "--- backup local: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
