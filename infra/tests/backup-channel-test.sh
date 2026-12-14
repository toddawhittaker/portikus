#!/usr/bin/env bash
# Feeds the host half of the backup channel a lying VM, with fakes for ssh,
# runuser, systemctl and journalctl and a real age key.  No VM involved
# (docs/adr/0039-backup-channel-and-host-held-key.md).
#
#   - a request of an unknown kind, extra or missing fields, a stamp, file,
#     instance or folder with "..", "/", a newline or shell syntax, an
#     oversized, malformed or multi-line document is reported "refused by the
#     host", and nothing runs: no backup, no delete, no decryption, no command
#     beyond pull and report reaches the VM;
#   - a delete never removes the newest nightly set, a symbolic link, or
#     anything outside this VM's directory, and keeps the host's retention
#     floor (the newest complete sets not made on request; a hand delete has
#     no age floor); only a set whose MAC verifies with the installed key or
#     a replaced one, and whose MANIFEST names its folder, lists no failed
#     volume and every payload is there, counts toward the floor, and only
#     such a set is reported complete (and verified, under the installed key);
#   - a restore into an instance whose home is not in the set, or onto a VM
#     with another hostname, is refused; a side copy runs as uid 1000 inside
#     the workspace, refuses an existing folder and a copy larger than the
#     free space, cuts a VM call that hangs, and is the only way decrypted
#     data leaves the host;
#   - the private key never reaches the VM, and counts as installed only when
#     it is owner-only in an owner-only directory;
#   - the status report has the contract's shape and stays under 256 KiB;
#   - on a server that backs itself up (--local), the report says whether
#     the off-site copy is set up and gives its last push's result, time,
#     newest set and target host, each checked, and nothing else from its
#     files; a VM's report has no off-site part;
#   - a result the VM did not take is sent again on the next run.
#
# Usage: ./infra/tests/backup-channel-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "${here}/../.." && pwd)"
channel="${repo}/infra/host/backup-channel.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

command -v age-keygen >/dev/null || { echo "backup-channel-test: age is not installed"; exit 1; }

# shellcheck source=/dev/null
. "${here}/lib.sh"
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

VM_NAME=portikus
VM_IP=10.100.0.120
INST=ws-0123456789abcdef01234567
OTHER=ws-fedcba9876543210fedcba98
ID=0b6f5c3e-8d2a-4c1e-9f7a-1234567890ab
OLD=20260923T023000Z
GOOD=20260924T023000Z
NEWEST=20260926T023000Z
BROKEN=20260927T023000Z

backups="${work}/backups"
sets="${backups}/${VM_NAME}"
keydir="${work}/etc"
key="${keydir}/age-key.txt"
state="${work}/state"
fakes="${work}/fake"
log="${fakes}/calls.log"
mkdir -p "${work}/bin" "$fakes" "$keydir"
chmod 0700 "$keydir"
(umask 077 && age-keygen -o "$key" 2>/dev/null)
age-keygen -y "$key" >"${work}/recipients"
secret=$(grep -o 'AGE-SECRET-KEY-[A-Z0-9]*' "$key")

# ssh: logs each command; stdin it reads is kept under fake/stdin.N.
cat >"${work}/bin/ssh" <<'EOF'
#!/usr/bin/env bash
f=$FAKE_DIR
while [ $# -gt 0 ] && [[ "$1" != deploy@* ]]; do shift; done
shift
cmd="$*"
printf 'ssh %s\n' "$cmd" >>"$f/calls.log"
n=$(wc -l <"$f/calls.log")
case "$cmd" in
  "sudo portikus backup-channel pull")
    [ -z "${FAKE_SSH_FAIL:-}" ] || exit 255
    # A claimed request is gone: queued ones first, in order, then the single pull answer.
    first=$(ls "$f/queue" 2>/dev/null | head -1)
    if [ -n "$first" ]; then cat "$f/queue/$first"; rm -f "$f/queue/$first"
    else cat "$f/pull" 2>/dev/null; rm -f "$f/pull"; fi ;;
  "sudo portikus backup-channel report")
    [ -z "${FAKE_SSH_FAIL:-}" ] || exit 255
    cat >"$f/report.$n.json"
    cp "$f/report.$n.json" "$f/last-report.json"
    [ ! -e "$f/report-refuse" ] || { rm -f "$f/report-refuse"; exit 1; } ;;
  hostname) echo "${FAKE_HOSTNAME:-portikus}" ;;
  *"incus list"*) echo "${FAKE_INSTANCE_STATE:-ws-0123456789abcdef01234567,RUNNING}" ;;
  *" -- test -e "*)
    [ -z "${FAKE_HANG:-}" ] || exec sleep 30
    [ -n "${FAKE_DIR_EXISTS:-}" ] ;;
  *" -- df "*) printf 'Avail\n%s\n' "${FAKE_AVAIL:-1000000000}" ;;
  *" -- tar "* | *"storage volume import"*) cat >"$f/stream"; cp "$f/stream" "$f/stdin.$n" ;;
  *"storage volume show"*) [ -n "${FAKE_IMPORT_EXISTS:-}" ] ;;
  *) : ;;
esac
EOF
# runuser -u USER -- CMD...: records the user and runs CMD as this user.
cat >"${work}/bin/runuser" <<'EOF'
#!/usr/bin/env bash
printf 'runuser %s\n' "$2" >>"$FAKE_DIR/calls.log"
shift 3
exec "$@"
EOF
cat >"${work}/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "is-active --quiet portikus-backup.service") [ -n "${FAKE_NIGHTLY_ACTIVE:-}" ] ;;
  *"portikus-backup.timer"*) echo "Mon 2026-09-28 02:30:00 UTC" ;;
  *"portikus-backup.service"*)
    echo "ActiveState=${FAKE_NIGHTLY_ACTIVE:+active}"
    echo "Result=${FAKE_NIGHTLY_RESULT:-success}"
    echo "ExecMainStartTimestamp=@1790475000"
    echo "ExecMainExitTimestamp=@1790475600" ;;
esac
EOF
cat >"${work}/bin/journalctl" <<'EOF'
#!/usr/bin/env bash
echo "[backup] volume ws-0123456789abcdef01234567-home"
echo "[backup] FAIL: 1 of 2 volumes failed to export"
EOF
# The backup: logs how it was called and makes a new set stamped like a real
# run, now, so the set stays young however long ago this test was written.
cat >"${work}/bin/fake-backup" <<'EOF'
#!/usr/bin/env bash
printf 'backup %s dir=%s\n' "$*" "$PORTIKUS_BACKUP_DIR" >>"$FAKE_DIR/calls.log"
echo "${PORTIKUS_BACKUP_MIN_AGE_DAYS:-unset} ${PORTIKUS_BACKUP_KEEP_COMPLETE:-unset} ${PORTIKUS_BACKUP_KEEP:-unset}" >"$FAKE_DIR/floor"
[ -z "${FAKE_BACKUP_FAILS:-}" ] || { echo "[backup] FAIL: vm said no" >&2; exit 1; }
mkdir -p "$PORTIKUS_BACKUP_DIR/portikus/$FAKE_BACKUP_STAMP"
# As backup.sh does, before its rename.
if [ "${PORTIKUS_BACKUP_REQUESTED:-}" = 1 ]; then : >"$PORTIKUS_BACKUP_DIR/portikus/$FAKE_BACKUP_STAMP/REQUESTED"; fi
EOF
# df: fixed free space, so no test depends on this host's disk.  It reports
# FAKE_FREE_BYTES (default 100 GiB) less the size of FAKE_USED_FILE, if any.
cat >"${work}/bin/df" <<'EOF'
#!/usr/bin/env bash
free=${FAKE_FREE_BYTES:-107374182400}
if [ -n "${FAKE_USED_FILE:-}" ] && [ -e "$FAKE_USED_FILE" ]; then
  free=$((free - $(stat -c %s "$FAKE_USED_FILE")))
fi
printf 'Avail\n%s\n' "$free"
EOF
# date: +%s moves FAKE_CLOCK_STEP seconds on per read when set; every other call is the real date.
cat >"${work}/bin/date" <<'EOF'
#!/usr/bin/env bash
if [ "$*" = "+%s" ] && [ -n "${FAKE_CLOCK_STEP:-}" ]; then
  n=$(cat "$FAKE_DIR/clock" 2>/dev/null || echo 1790000000)
  echo "$n"
  echo $((n + FAKE_CLOCK_STEP)) >"$FAKE_DIR/clock"
else
  exec /usr/bin/date "$@"
fi
EOF
# rm: fails on FAKE_RM_FAIL_FILE, so a delete can break part-way; everything else is the real rm.
cat >"${work}/bin/rm" <<'EOF'
#!/usr/bin/env bash
if [ -n "${FAKE_RM_FAIL_FILE:-}" ]; then
  for a in "$@"; do [ "${a##*/}" != "$FAKE_RM_FAIL_FILE" ] || exit 1; done
fi
exec /usr/bin/rm "$@"
EOF
# awk: fails without output on FAKE_AWK_FAIL_FILE, as on a full disk; with
# FAKE_LOG_READONLY it leaves the rewritten log read-only, so the next append
# fails as on a full disk; everything else is the real awk.
real_awk=$(command -v awk)
cat >"${work}/bin/awk" <<EOF
#!/usr/bin/env bash
if [ -n "\${FAKE_AWK_FAIL_FILE:-}" ]; then
  for a in "\$@"; do [ "\${a##*/}" != "\$FAKE_AWK_FAIL_FILE" ] || exit 2; done
fi
if [ -n "\${FAKE_LOG_READONLY:-}" ]; then
  ${real_awk} "\$@" || exit
  for a in "\$@"; do [ "\${a##*/}" != requested-runs ] || chmod a-w "\$a.new"; done
  exit 0
fi
exec ${real_awk} "\$@"
EOF
# portikus: the server's own CLI, as --local calls it through sudo.
cat >"${work}/bin/portikus" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "backup-channel pull") cat "$FAKE_DIR/pull" 2>/dev/null; rm -f "$FAKE_DIR/pull" ;;
  "backup-channel report") cat >"$FAKE_DIR/last-report.json" ;;
esac
EOF
chmod +x "${work}/bin/"*
export FAKE_DIR="$fakes"
FAKE_BACKUP_STAMP=$(date -u +%Y%m%dT%H%M%SZ)
export FAKE_BACKUP_STAMP

# A tarball as an Incus volume export holds it: backup/volume/<files>.
mkdir -p "${work}/tree/backup/volume/project"
echo "hello from the backup" >"${work}/tree/backup/volume/project/notes.txt"
tar -czf "${work}/home.tar.gz" -C "${work}/tree" backup
enc() { age -r "$(cat "${work}/recipients")" -o "$2"; }

# make_set STAMP [FAILED] -- a set holding INST's home and recovery volumes.
make_set() {
  local d="${sets}/$1"
  mkdir -p "$d"
  {
    echo "portikus-backup 1"
    echo "created $1"
    echo "vm ${VM_IP}"
    echo "package 0.1.600"
    echo "counts users 2 workspaces 1 projects 1"
    echo "workspace 11111111-2222-3333-4444-555555555555 ${INST}"
    echo "file db.dump 10 $(printf '0%.0s' {1..64})"
    echo "volume ${INST}-home $(stat -c %s "${work}/home.tar.gz") $(sha256sum <"${work}/home.tar.gz" | cut -d' ' -f1) [{\"Isuid\":true,\"Hostid\":1000000,\"Nsid\":0,\"Maprange\":65536}]"
    echo "volume ${INST}-recovery 100 $(printf 'b%.0s' {1..64}) -"
    [ -z "${SET_SKIPPED:-}" ] || echo "skipped ${SET_SKIPPED}"
    [ -z "${SET_FAILED:-}" ] || echo "failed ${SET_FAILED}"
    echo "seconds 5"
  } | enc - "${d}/MANIFEST.age"
  enc - "${d}/${INST}-home.age" <"${work}/home.tar.gz"
  printf '{"f": "project/notes.txt", "size": 22, "sha256": "%s"}\n' "$(printf 'c%.0s' {1..64})" | enc - "${d}/${INST}-home.index.age"
  echo x | enc - "${d}/${INST}-recovery.age"
  echo x | enc - "${d}/db.dump.age"
  [ -z "${2:-}" ] || echo "${OTHER}-home" >"${d}/FAILED"
  python3 "${repo}/infra/host/portikus-backup-mac" sign "$key" "$d"
}

reset() {
  rm -rf "$backups" "$state" "$fakes"
  mkdir -p "$sets/dumps" "$fakes"
  chmod 0700 "$backups" "$sets"
  make_set "$OLD"
  make_set "$GOOD"
  make_set "$NEWEST"
  make_set "$BROKEN" failed
  echo dump >"${sets}/dumps/portikus-pre-epic24.dump"
  echo dump >"${sets}/dumps/portikus-pre-older.dump"
  touch -d '2026-09-20' "${sets}/dumps/portikus-pre-older.dump"
  : >"$log"
  unset FAKE_SSH_FAIL FAKE_HOSTNAME FAKE_INSTANCE_STATE FAKE_DIR_EXISTS FAKE_AVAIL FAKE_IMPORT_EXISTS
  unset FAKE_NIGHTLY_ACTIVE FAKE_NIGHTLY_RESULT FAKE_BACKUP_FAILS FAKE_HANG FAKE_CLOCK_STEP FAKE_RM_FAIL_FILE FAKE_AWK_FAIL_FILE FAKE_LOG_READONLY
}

run_channel() {
  PATH="${work}/bin:${PATH}" \
    PORTIKUS_BACKUP_DIR="$backups" PORTIKUS_BACKUP_RECIPIENTS="${work}/recipients" \
    PORTIKUS_BACKUP_KEY="$key" PORTIKUS_BACKUP_CHANNEL_STATE="$state" \
    PORTIKUS_BACKUP_CMD="${work}/bin/fake-backup" PORTIKUS_RESTORE_COPY_CMD="${repo}/infra/host/restore-copy.sh" \
    PORTIKUS_BACKUP_MIN_AGE_DAYS="${MIN_AGE-0}" PORTIKUS_BACKUP_KEEP_COMPLETE="${KEEP-1}" \
    PORTIKUS_BACKUP_KEEP="${SETS_KEPT-}" \
    bash "$channel" --operator "$(id -un)" --vm-name "$VM_NAME" "$VM_IP" >"${work}/out" 2>&1
}

# pull LINE -- what the VM answers to the next pull; later pulls get nothing.
pull() { printf '%s\n' "$1" >"${fakes}/pull"; }
# queue LINE... -- the VM's pending requests, one per pull, in order.
queue() {
  local n=0 line
  mkdir -p "${fakes}/queue"
  for line in "$@"; do n=$((n + 1)); printf '%s\n' "$line" >"${fakes}/queue/$(printf '%03d' "$n")"; done
}
# delete_dump_req N -- a request to delete dump portikus-pre-dN.dump.
delete_dump_req() { printf '{"id":"0b6f5c3e-8d2a-4c1e-9f7a-%012d","kind":"delete_dump","args":{"file":"portikus-pre-d%s.dump"}}' "$1" "$1"; }

# field EXPR -- a Python expression over the last report, as r.
field() { python3 -c "import json; r = json.load(open('${fakes}/last-report.json')); print($1)"; }

# first_request_field EXPR -- like field, over the first report that carried a request.
first_request_field() {
  python3 -c "
import glob, json, re
files = sorted(glob.glob('${fakes}/report.*.json'), key=lambda f: int(re.search(r'report\.(\d+)\.json', f).group(1)))
r = next(r for r in map(lambda f: json.load(open(f)), files) if r.get('request'))
print($1)"
}

# Everything the VM was asked besides pull and report.
vm_commands() { grep '^ssh ' "$log" | grep -v 'backup-channel \(pull\|report\)$' || true; }
nothing_ran() {
  [ -z "$(vm_commands)" ] && ! grep -q '^backup ' "$log" \
    && [ -d "${sets}/${OLD}" ] && [ -d "${sets}/${GOOD}" ] && [ -d "${sets}/${NEWEST}" ] \
    && [ -f "${sets}/dumps/portikus-pre-epic24.dump" ] && [ ! -e "${fakes}/stream" ]
}
refused() { [ "$(field "r['request']['state']")" = failed ] && field "r['request']['error']" | grep -q '^refused by the host'; }

# The report's shape, with the patterns of packages/contracts/src/backups.ts.
CHECK_SHAPE='
import json, re, sys
raw = open(sys.argv[1]).read()
assert len(raw.encode()) <= 262144, "over 256 KiB"
r = json.loads(raw)
assert set(r) == {"request", "status"}
s = r["status"]
assert set(s) - {"offsite"} == {"vm", "reportedAt", "nextRunAt", "lastRun", "lastFailure", "running", "keyInstalled", "sets", "dumps", "floor"}, set(s)
assert set(s["floor"]) == {"keepComplete", "keep"}
assert isinstance(s["floor"]["keepComplete"], int) and 0 <= s["floor"]["keepComplete"] <= 999
assert isinstance(s["floor"]["keep"], int) and 0 <= s["floor"]["keep"] <= 999
ts = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?([+-]\d\d:\d\d|Z)")
assert re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", s["vm"])
assert ts.fullmatch(s["reportedAt"])
assert s["nextRunAt"] is None or ts.fullmatch(s["nextRunAt"])
assert isinstance(s["keyInstalled"], bool)
assert len(s["sets"]) <= 60 and len(s["dumps"]) <= 200
for x in s["sets"]:
    assert set(x) == {"stamp", "complete", "sizeBytes", "instances", "failedVolumes", "skippedVolumes", "verified", "requested"}
    assert isinstance(x["requested"], bool)
    assert isinstance(x["skippedVolumes"], int) and x["skippedVolumes"] >= 0
    assert isinstance(x["verified"], bool)
    assert re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", x["stamp"]) and isinstance(x["complete"], bool)
    assert isinstance(x["sizeBytes"], int) and x["sizeBytes"] >= 0
    assert all(re.fullmatch(r"ws-[0-9a-f]{24}", i) for i in x["instances"])
    assert all(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,80}", v) for v in x["failedVolumes"])
for d in s["dumps"]:
    assert set(d) == {"file", "sizeBytes", "modifiedAt"} and ts.fullmatch(d["modifiedAt"])
    assert re.fullmatch(r"portikus-pre-[a-z0-9][a-z0-9-]{0,62}\.dump", d["file"])
if s["lastRun"] is not None:
    assert set(s["lastRun"]) == {"startedAt", "endedAt", "result"} and s["lastRun"]["result"] in ("success", "failed")
if s["lastFailure"] is not None:
    assert set(s["lastFailure"]) == {"at", "reason"} and len(s["lastFailure"]["reason"]) <= 300
assert s["running"] is None or s["running"] == "nightly" or re.fullmatch(r"[0-9a-f-]{36}", s["running"])
if "offsite" in s:
    o = s["offsite"]
    assert set(o) == {"setUp", "lastPush"} and isinstance(o["setUp"], bool)
    p = o["lastPush"]
    if p is not None:
        assert set(p) == {"result", "finishedAt", "newestSet", "host"} and p["result"] in ("success", "failed")
        assert ts.fullmatch(p["finishedAt"])
        assert p["newestSet"] is None or re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", p["newestSet"])
        assert p["host"] is None or re.fullmatch(r"[A-Za-z0-9]([A-Za-z0-9.-]{0,252}[A-Za-z0-9])?", p["host"])
q = r["request"]
if q is not None:
    assert set(q) == {"id", "state", "error", "stamp"} and q["state"] in ("done", "failed")
    assert q["error"] is None or len(q["error"]) <= 500
'
shape_ok() { python3 -c "$CHECK_SHAPE" "${fakes}/last-report.json"; }

echo "--- status only ---"
reset
pull ""
run_channel
rc=$?
expect "with no request the run exits cleanly" "[ $rc = 0 ]"
expect "it reports once, with no request" "[ \"\$(field \"r['request']\")\" = None ]"
expect "the report has the contract's shape" shape_ok
expect "it lists the four sets, newest first" "[ \"\$(field \"[s['stamp'] for s in r['status']['sets']]\")\" = \"['${BROKEN}', '${NEWEST}', '${GOOD}', '${OLD}']\" ]"
expect "a set with a FAILED file is incomplete and names the volume, and stays verified so one workspace can still be copied from it" "[ \"\$(field \"(r['status']['sets'][0]['complete'], r['status']['sets'][0]['failedVolumes'], r['status']['sets'][0]['verified'])\")\" = \"(False, ['${OTHER}-home'], True)\" ]"
echo 2 >"${sets}/${NEWEST}/SKIPPED"
run_channel
expect "a set's SKIPPED count is reported, and 0 without one" "[ \"\$(field \"[s['skippedVolumes'] for s in r['status']['sets']]\")\" = '[0, 2, 0, 0]' ]"
rm -f "${sets}/${NEWEST}/SKIPPED"
expect "instances come from the volume file names" "[ \"\$(field \"r['status']['sets'][1]['instances']\")\" = \"['${INST}']\" ]"
expect "dumps are listed newest first" "[ \"\$(field \"[d['file'] for d in r['status']['dumps']]\")\" = \"['portikus-pre-epic24.dump', 'portikus-pre-older.dump']\" ]"
expect "the next nightly run is reported" "[ \"\$(field \"r['status']['nextRunAt']\")\" = 2026-09-28T02:30:00+00:00 ]"
expect "the last nightly run is reported" "[ \"\$(field \"r['status']['lastRun']['result']\")\" = success ]"
expect "the key counts as installed when owner-only" "[ \"\$(field \"r['status']['keyInstalled']\")\" = True ]"
expect "a VM's report has no off-site part" "[ \"\$(field \"'offsite' in r['status']\")\" = False ]"
expect "every VM command ran as the operator" "! grep '^runuser' '$log' | grep -vqx \"runuser \$(id -un)\""

reset
pull ""
chmod 0644 "$key"
run_channel
expect "a key readable by others does not count as installed" "[ \"\$(field \"r['status']['keyInstalled']\")\" = False ]"
chmod 0600 "$key"
chmod 0755 "$keydir"
run_channel
expect "a key in an open directory does not count as installed" "[ \"\$(field \"r['status']['keyInstalled']\")\" = False ]"
chmod 0700 "$keydir"

reset
pull ""
FAKE_NIGHTLY_ACTIVE=1 FAKE_NIGHTLY_RESULT=exit-code run_channel
expect "a running nightly backup is reported as running" "[ \"\$(field \"r['status']['running']\")\" = nightly ]"
FAKE_NIGHTLY_RESULT=exit-code run_channel
expect "a failed nightly becomes the last failure, with its FAIL line" \
  "field \"r['status']['lastFailure']['reason']\" | grep -q '1 of 2 volumes failed'"

reset
pull ""
# Enough instance names to push the report past 256 KiB.
for i in $(seq 10 69); do
  d="${sets}/2025$(printf '%02d' $((i % 12 + 1)))$(printf '%02d' $((i % 28 + 1)))T0000${i}Z"
  mkdir -p "$d"
  for j in $(seq 1 160); do : >"${d}/ws-$(printf '%024x' $((i * 1000 + j)))-home.age"; done
done
run_channel
expect "at most 60 sets are reported, and the report stays under 256 KiB" shape_ok

echo "--- the off-site copy, on a server that backs itself up ---"
offsite_conf="${work}/offsite"
offsite_state="${work}/offsite-state"
run_local() {
  PATH="${work}/bin:${PATH}" \
    PORTIKUS_BACKUP_DIR="$backups" PORTIKUS_BACKUP_KEY="$key" PORTIKUS_BACKUP_CHANNEL_STATE="$state" \
    PORTIKUS_BACKUP_CMD="${work}/bin/fake-backup" PORTIKUS_BACKUP_MIN_AGE_DAYS=0 PORTIKUS_BACKUP_KEEP_COMPLETE=1 \
    PORTIKUS_OFFSITE_DIR="$offsite_conf" PORTIKUS_OFFSITE_STATE="$offsite_state" \
    bash "$channel" --local >"${work}/out" 2>&1
}
offsite() { field "r['status']['offsite']"; }
last_push() { field "r['status']['offsite']['lastPush']"; }
reset
rm -f "${fakes}/last-report.json"
run_local
expect "with no settings, the off-site copy is not set up" \
  "[ \"\$(offsite)\" = \"{'setUp': False, 'lastPush': None}\" ] && shape_ok"
mkdir -p "$offsite_conf" "$offsite_state"
printf 'target=\nport=22\nbwlimit=0\n' >"${offsite_conf}/config"
printf 'result=success\nfinished_at=1790475600\nnewest_set=%s\nhost=backup.example.org\n' "$NEWEST" >"${offsite_state}/result"
run_local
expect "with an empty target it is not set up, and an old result is not passed on" \
  "[ \"\$(offsite)\" = \"{'setUp': False, 'lastPush': None}\" ]"
printf 'target=copies@backup.example.org:/srv/portikus\nport=22\nbwlimit=0\n' >"${offsite_conf}/config"
rm -f "${offsite_state}/result"
run_local
expect "set up with no push yet, there is no last push" \
  "[ \"\$(offsite)\" = \"{'setUp': True, 'lastPush': None}\" ]"
printf 'result=success\nfinished_at=1790475600\nnewest_set=%s\nhost=backup.example.org\n' "$NEWEST" >"${offsite_state}/result"
run_local
expect "a push that succeeded is reported with its time, newest set and host" \
  "[ \"\$(last_push)\" = \"{'result': 'success', 'finishedAt': '2026-09-27T02:20:00+00:00', 'newestSet': '${NEWEST}', 'host': 'backup.example.org'}\" ] && shape_ok"
expect "and nothing of the target's user or path" "! grep -qE 'copies|/srv/portikus' '${fakes}/last-report.json'"
printf 'result=failed\nfinished_at=1790475600\nnewest_set=\nhost=127.0.0.1\n' >"${offsite_state}/result"
run_local
expect "a failed push is reported failed, with no set yet" \
  "[ \"\$(field \"(r['status']['offsite']['lastPush']['result'], r['status']['offsite']['lastPush']['newestSet'])\")\" = \"('failed', None)\" ]"
printf 'result=failed\nfinished_at=1790475600\nnewest_set=../x\nhost=copies@backup:/srv\nerror=rsync said secret\nuser=copies\n' >"${offsite_state}/result"
run_local
expect "a host or set out of form is dropped, and other lines are never passed on" \
  "[ \"\$(last_push)\" = \"{'result': 'failed', 'finishedAt': '2026-09-27T02:20:00+00:00', 'newestSet': None, 'host': None}\" ] \
    && ! grep -qE 'secret|copies|srv' '${fakes}/last-report.json' && shape_ok"
for bad in 'result=maybe\nfinished_at=1790475600' 'result=success\nfinished_at=soon' \
  'result=success\nfinished_at=\xc2\xb2' 'result=success\nfinished_at=1234567890123' 'result=success'; do
  # shellcheck disable=SC2059  # the escapes in bad are meant
  printf "${bad}\n" >"${offsite_state}/result"
  run_local
  expect "a result out of form gives no last push: ${bad}" "[ \"\$(last_push)\" = None ]"
done
rm -rf "$offsite_conf" "$offsite_state"

echo "--- a lying VM: the request is refused and nothing runs ---"
lie() {
  local name=$1 line=$2
  reset
  pull "$line"
  run_channel
  if refused && nothing_ran && shape_ok; then ok "$name"; else bad "$name"; cat "${work}/out"; fi
}
lie "an unknown kind" "{\"id\":\"${ID}\",\"kind\":\"shell\",\"args\":{}}"
lie "a VM-side kind the host does not run" "{\"id\":\"${ID}\",\"kind\":\"delete_snapshot\",\"args\":{\"volume\":\"${INST}-home\",\"snapshot\":\"pre-x\"}}"
lie "an extra top-level field" "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{},\"cmd\":\"rm -rf /\"}"
lie "an extra argument" "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${OLD}\",\"path\":\"/\"}}"
lie "a missing argument" "{\"id\":\"${ID}\",\"kind\":\"restore_copy\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"${INST}\"}}"
lie "a stamp with .." "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"..\"}}"
lie "a stamp with a slash" "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${OLD}/../${GOOD}\"}}"
lie "a stamp with a newline" "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${OLD}\\n\"}}"
lie "a stamp with shell syntax" "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"\$(touch ${work}/pwned)\"}}"
lie "a stamp that is not a string" "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":[\"${OLD}\"]}}"
lie "a dump file with .." "{\"id\":\"${ID}\",\"kind\":\"delete_dump\",\"args\":{\"file\":\"portikus-pre-x/../../../${GOOD}.dump\"}}"
lie "a dump file that is not a pre-change dump" "{\"id\":\"${ID}\",\"kind\":\"delete_dump\",\"args\":{\"file\":\"MANIFEST.age\"}}"
lie "an instance with shell syntax" "{\"id\":\"${ID}\",\"kind\":\"import_home\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"${INST};reboot\"}}"
lie "an instance with upper-case hex" "{\"id\":\"${ID}\",\"kind\":\"import_home\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"ws-0123456789ABCDEF01234567\"}}"
lie "a restore folder that does not match the set" "{\"id\":\"${ID}\",\"kind\":\"restore_copy\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"${INST}\",\"dir\":\"restored-2026-09-26-0230\"}}"
lie "a restore folder with a path" "{\"id\":\"${ID}\",\"kind\":\"restore_copy\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"${INST}\",\"dir\":\"../../root/.ssh\"}}"
lie "a restore of an instance the set does not hold" "{\"id\":\"${ID}\",\"kind\":\"restore_copy\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"${OTHER}\",\"dir\":\"restored-2026-09-24-0230\"}}"
lie "an import of an instance the set does not hold" "{\"id\":\"${ID}\",\"kind\":\"import_home\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"${OTHER}\"}}"
lie "a restore from a set that does not exist" "{\"id\":\"${ID}\",\"kind\":\"import_home\",\"args\":{\"stamp\":\"20200101T000000Z\",\"instance\":\"${INST}\"}}"
lie "a delete of the newest complete set" "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${NEWEST}\"}}"
lie "a delete of a set that does not exist" "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"20200101T000000Z\"}}"
lie "a delete of a dump that does not exist" "{\"id\":\"${ID}\",\"kind\":\"delete_dump\",\"args\":{\"file\":\"portikus-pre-nope.dump\"}}"
expect "no shell syntax from the VM ever ran" "[ ! -e '${work}/pwned' ]"

# No usable id: nothing to report failed, so only the status goes back.
lie_no_id() {
  local name=$1
  reset
  cp "$2" "${fakes}/pull"
  run_channel
  if [ "$(field "r['request']")" = None ] && nothing_ran && grep -q 'refused a request' "${work}/out"; then ok "$name"; else bad "$name"; cat "${work}/out"; fi
}
printf 'not json at all\n' >"${work}/p1"
lie_no_id "malformed JSON is refused" "${work}/p1"
printf '{"id":"not-a-uuid","kind":"backup","args":{}}\n' >"${work}/p2"
lie_no_id "an id that is not a UUID is refused" "${work}/p2"
python3 -c "print('{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{},\"pad\":\"' + 'x' * 5000 + '\"}')" >"${work}/p3"
lie_no_id "an oversized request is refused" "${work}/p3"
python3 -c "print('[' * 3000 + ']' * 3000)" >"${work}/p4"
lie_no_id "a deeply nested document is refused" "${work}/p4"
printf '"\xff\xfe"\n' >"${work}/p5"
lie_no_id "a request that is not UTF-8 is refused" "${work}/p5"
printf '{"id":"%s","kind":"delete_set","args":{"stamp":"%s","stamp":"../.."}}\n' "$ID" "$OLD" >"${work}/p6"
lie_no_id "a duplicated key is refused" "${work}/p6"
printf '{"id":"%s","kind":"backup","args":{}}\n{"id":"%s","kind":"backup","args":{}}\n' "$ID" "$ID" >"${work}/p7"
lie_no_id "two requests on two lines are refused" "${work}/p7"

echo "--- symbolic links and sets outside this VM's directory ---"
reset
ln -s "${sets}/${GOOD}" "${sets}/20260101T000000Z"
pull "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"20260101T000000Z\"}}"
run_channel
expect "a set that is a symbolic link is not deleted, nor what it points to" "refused && [ -d '${sets}/${GOOD}/' ] && [ -L '${sets}/20260101T000000Z' ]"
reset
ln -s "${work}/recipients" "${sets}/dumps/portikus-pre-link.dump"
pull "{\"id\":\"${ID}\",\"kind\":\"delete_dump\",\"args\":{\"file\":\"portikus-pre-link.dump\"}}"
run_channel
expect "a dump that is a symbolic link is not deleted" "refused && [ -L '${sets}/dumps/portikus-pre-link.dump' ] && [ -f '${work}/recipients' ]"
reset
mkdir -p "${backups}/portikus-rehearsal/${OLD}"
pull "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${OLD}\"}}"
run_channel
expect "a delete touches only this VM's directory" "[ -d '${backups}/portikus-rehearsal/${OLD}' ] && [ ! -e '${sets}/${OLD}' ]"

echo "--- the kinds that run ---"
reset
pull "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${GOOD}\"}}"
run_channel
expect "an older complete set is deleted, and only it" "[ ! -e '${sets}/${GOOD}' ] && [ -d '${sets}/${OLD}' ] && [ -d '${sets}/${NEWEST}' ] && [ -d '${sets}/${BROKEN}' ]"
expect "the result is done, and the VM ran nothing" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ -z \"\$(vm_commands)\" ]"
expect "the fresh status no longer lists it" "! field \"[s['stamp'] for s in r['status']['sets']]\" | grep -q '${GOOD}'"

reset
pull "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${BROKEN}\"}}"
run_channel
expect "an incomplete set newer than the newest complete one can be deleted" "[ ! -e '${sets}/${BROKEN}' ] && [ \"\$(field \"r['request']['state']\")\" = done ]"

reset
pull "{\"id\":\"${ID}\",\"kind\":\"delete_dump\",\"args\":{\"file\":\"portikus-pre-epic24.dump\"}}"
run_channel
expect "a dump is deleted, and only it" "[ ! -e '${sets}/dumps/portikus-pre-epic24.dump' ] && [ -f '${sets}/dumps/portikus-pre-older.dump' ] && [ \"\$(field \"r['request']['state']\")\" = done ]"

reset
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
run_channel
expect "a backup runs backup.sh as the operator for this VM's name" \
  "grep -qx 'backup --vm-name ${VM_NAME} ${VM_IP} dir=${backups}' '$log' && grep -B1 '^backup ' '$log' | grep -qx \"runuser \$(id -un)\""
expect "its result names the new set" "[ \"\$(field \"(r['request']['state'], r['request']['stamp'])\")\" = \"('done', '${FAKE_BACKUP_STAMP}')\" ]"
expect "it becomes the last run" "[ \"\$(field \"r['status']['lastRun']['result']\")\" = success ]"
expect "the backup gets the host's retention floor, not the VM's" "[ \"\$(cat '${fakes}/floor')\" = '0 1 14' ]"
# A compromised VM must not queue backups back to back (ADR 0039).
: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
run_channel
expect "a second requested backup within the gap is refused" \
  "[ \"\$(field \"r['request']['error']\")\" = 'refused by the host: a backup ran 0 minutes ago' ] && ! grep -q '^backup ' '$log'"
echo "$(( $(date +%s) - 7200 )) $(( $(date +%s) - 3660 )) success" >"${state}/last-run"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
run_channel
expect "a requested backup after the gap runs" "[ \"\$(field \"r['request']['state']\")\" = done ] && grep -q '^backup ' '$log'"
expect "the backup is told it was requested, so the set carries the marker" "[ -f '${sets}/${FAKE_BACKUP_STAMP}/REQUESTED' ]"
# With a minimum age of 0 the earlier run has left the window, so one line stays.
expect "the requested run is logged in the host's state" "[ \"\$(cat '${state}/requested-runs')\" -ge \"\$(( \$(date +%s) - 60 ))\" ]"

# Requested runs hold the host-wide backup lock, so a VM may ask for only a
# few within the minimum age, counted from the host's log (ADR 0039).
reset
mkdir -p "$state"
now=$(date +%s)
printf '%s\n' "$((now - 86400))" "$((now - 20 * 86400))" "junk" >"${state}/requested-runs"
: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
MIN_AGE=14 run_channel
expect "one young logged run, an old one and a junk line still allow a request" "[ \"\$(field \"r['request']['state']\")\" = done ] && grep -q '^backup ' '$log'"
expect "old and junk lines are dropped from the log" "[ \"\$(wc -l <'${state}/requested-runs')\" = 2 ]"
# Deleting the requested sets does not free the cap.
rm -rf "${sets:?}/${FAKE_BACKUP_STAMP}"
rm -f "${state}/last-run"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
MIN_AGE=14 run_channel
expect "a third request runs" "[ \"\$(field \"r['request']['state']\")\" = done ]"
del_req="{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${FAKE_BACKUP_STAMP}\"}}"
pull "$del_req"
MIN_AGE=14 run_channel
expect "the requested set is deleted at once" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ ! -e '${sets}/${FAKE_BACKUP_STAMP}' ]"
rm -f "${state}/last-run"
: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
MIN_AGE=14 run_channel
expect "after request, delete, request, the next request within the window is refused" \
  "[ \"\$(field \"r['request']['error']\")\" = 'refused by the host: 3 requested backups in the last 14 days' ] && ! grep -q '^backup ' '$log'"
# A log the host cannot rewrite (a full disk) keeps its lines and refuses the request.
: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
FAKE_AWK_FAIL_FILE=requested-runs MIN_AGE=14 run_channel
expect "a requested-run log that cannot be pruned is kept, and the request is refused" \
  "[ \"\$(wc -l <'${state}/requested-runs')\" = 3 ] && refused && ! grep -q '^backup ' '$log'"

# A run the log cannot record would not count toward the cap, so it is refused.
reset
mkdir -p "$state"
: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
: >"${state}/requested-runs"
FAKE_LOG_READONLY=1 run_channel
expect "a requested run the log cannot record is refused before the backup starts" \
  "[ \"\$(field \"r['request']['error']\")\" = 'refused by the host: the requested-backup log could not be updated' ] && ! grep -q '^backup ' '$log'"

reset
: >"$log"
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
PORTIKUS_BACKUP_MIN_FREE_MB=999999999 run_channel
expect "a requested backup without enough free space is refused" \
  "[ \"\$(field \"r['request']['error']\")\" = 'refused by the host: not enough free space' ] && ! grep -q '^backup ' '$log'"

reset
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
FAKE_BACKUP_FAILS=1 run_channel
expect "a failed backup reports its FAIL line and becomes the last failure" \
  "[ \"\$(field \"(r['request']['state'], r['request']['error'])\")\" = \"('failed', 'vm said no')\" ] && field \"r['status']['lastFailure']['reason']\" | grep -q 'vm said no'"

reset
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
FAKE_NIGHTLY_ACTIVE=1 run_channel
expect "a backup is refused while the nightly one runs" "[ \"\$(field \"r['request']['state']\")\" = failed ] && ! grep -q '^backup ' '$log'"

echo "--- the host's retention floor ---"
reset
pull ""
MIN_AGE=9 KEEP=4 SETS_KEPT=30 run_channel
expect "the report carries the unit's floor and the sets it keeps" "[ \"\$(field \"r['status']['floor']\")\" = \"{'keepComplete': 4, 'keep': 30}\" ]"
MIN_AGE='' KEEP='' run_channel
expect "the reported floor is the defaults when the unit sets none" "[ \"\$(field \"r['status']['floor']\")\" = \"{'keepComplete': 3, 'keep': 14}\" ]"
MIN_AGE=abc KEEP=-1 SETS_KEPT=1000 run_channel
expect "a malformed floor is reported as the defaults the host enforces" "[ \"\$(field \"r['status']['floor']\")\" = \"{'keepComplete': 3, 'keep': 14}\" ]"
reset
pull "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}"
SETS_KEPT=30 run_channel
expect "a requested backup keeps the unit's number of sets" "[ \"\$(cut -d' ' -f3 '${fakes}/floor')\" = 30 ]"
ago() { date -u -d "-$1 days" +%Y%m%dT%H%M%SZ; }
floor_refused() { refused && field "r['request']['error']" | grep -q '^refused by the host: retention floor ('; }
del() { pull "{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"$1\"}}"; }
reset
del "$OLD"
KEEP=3 run_channel
expect "one of the newest three complete sets is kept" "floor_refused && [ -d '${sets}/${OLD}' ]"
reset
young=$(ago 2)
make_set "$young"
make_set "$(ago 1)"
del "$young"
MIN_AGE=7 KEEP=1 run_channel
expect "a young set outside the newest complete ones is deleted; a hand delete has no age floor" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ ! -e '${sets}/${young}' ]"
# With the unit's defaults (7 days, 3 sets) and four old complete sets, only the oldest can go.
reset
rm -rf "${sets:?}/${OLD}" "${sets:?}/${GOOD}" "${sets:?}/${NEWEST}" "${sets:?}/${BROKEN}"
oldest=$(ago 40)
third=$(ago 20)
for st in "$oldest" "$(ago 30)" "$third" "$(ago 10)"; do make_set "$st"; done
del "$oldest"
MIN_AGE='' KEEP='' run_channel
expect "with the defaults an old set beyond the newest three is deleted" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ ! -e '${sets}/${oldest}' ]"
del "$third"
MIN_AGE='' KEEP='' run_channel
expect "with the defaults the third newest complete set is kept" "floor_refused && [ -d '${sets}/${third}' ]"
# Requested sets do not count toward the floor, so asking for backups cannot
# push nightly sets out of it (ADR 0039).
reset
rm -rf "${sets:?}/${OLD}" "${sets:?}/${GOOD}" "${sets:?}/${NEWEST}" "${sets:?}/${BROKEN}"
n3=$(ago 30); n2=$(ago 20); n1=$(ago 10)
for st in "$n3" "$n2" "$n1"; do make_set "$st"; done
r1=$(ago 3); r2=$(ago 2); r3=$(ago 1)
for st in "$r1" "$r2" "$r3"; do make_set "$st"; touch "${sets}/${st}/REQUESTED"; done
pull ""
KEEP=3 run_channel
expect "the report marks which sets were made on request" "[ \"\$(field \"[s['requested'] for s in r['status']['sets']]\")\" = '[True, True, True, False, False, False]' ]"
del "$n3"
KEEP=3 run_channel
expect "three newer requested sets do not push the third nightly set out of the floor" "floor_refused && [ -d '${sets}/${n3}' ]"
del "$r2"
KEEP=3 run_channel
expect "a requested set among the newest three overall can be deleted" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ ! -e '${sets}/${r2}' ]"
del "$r3"
KEEP=0 run_channel
expect "the newest set, made on request, can be deleted even with no floor" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ ! -e '${sets}/${r3}' ]"
del "$n1"
KEEP=0 run_channel
expect "the newest nightly set is always kept" "field \"r['request']['error']\" | grep -q '^refused by the host: ${n1} is the newest nightly set' && [ -d '${sets}/${n1}' ]"
# With no complete nightly set, the newest complete set of any kind is kept.
reset
rm -rf "${sets:?}/${OLD}" "${sets:?}/${GOOD}" "${sets:?}/${NEWEST}" "${sets:?}/${BROKEN}"
q1=$(ago 3); q2=$(ago 2); nf=$(ago 1)
for st in "$q1" "$q2"; do make_set "$st"; touch "${sets}/${st}/REQUESTED"; done
make_set "$nf" failed
del "$q2"
KEEP=3 run_channel
expect "with no complete nightly set, the newest complete requested set is kept" "field \"r['request']['error']\" | grep -q 'newest complete one when no nightly set is complete' && [ -d '${sets}/${q2}' ]"
del "$q1"
KEEP=3 run_channel
expect "and an older requested set can still go" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ ! -e '${sets}/${q1}' ]"
# Only a set whose signed MANIFEST verifies, and whose payloads are all
# there, earns a place in the floor; the markers can withhold it, never
# grant it (SPEC.md section 24.9).
only_sets() { # STAMP... -- this VM's directory holds only these sets, made fresh
  rm -rf "${sets:?}"/20*
  local st
  for st in "$@"; do make_set "$st"; done
}
v3=$(ago 30); v2=$(ago 20); v1=$(ago 10)
u_mac=$(ago 6); u_tamper=$(ago 5); u_payload=$(ago 4); u_failed=$(ago 3); u_name=$(ago 2); u_bare=$(ago 1)
reset
only_sets "$v3" "$v2" "$v1" "$u_mac" "$u_tamper" "$u_payload"
SET_FAILED="${INST}-recovery" make_set "$u_failed"
rm -f "${sets}/${u_mac}/MANIFEST.mac"
echo "created ${u_tamper}" | enc - "${sets}/${u_tamper}/MANIFEST.age"
rm -f "${sets}/${u_payload}/${INST}-recovery.age"
cp -r "${sets}/${v1}" "${sets}/${u_name}"
mkdir "${sets}/${u_bare}"
del "$v3"
KEEP=3 run_channel
expect "unverified_sets_earn_no_credit: newer sets with no MAC, a changed MANIFEST, a missing payload, a failed volume, another folder's MANIFEST or nothing at all do not push the third verified set out of the floor" \
  "floor_refused && [ -d '${sets}/${v3}' ]"
set_flags() { # STAMP... -- each set's [complete, verified] in the last report
  local st out=""
  for st in "$@"; do out+="$(field "[[x['complete'], x['verified']] for x in r['status']['sets'] if x['stamp'] == '${st}']") "; done
  echo "$out"
}
expect "unverified_sets_report_no_credit: the report marks those sets neither complete nor verified, and the three signed ones both" \
  "[ \"\$(set_flags '$u_bare' '$u_name' '$u_failed' '$u_payload' '$u_tamper' '$u_mac' '$v1' '$v2' '$v3')\" = '[[False, False]] [[False, False]] [[False, False]] [[False, False]] [[False, False]] [[False, False]] [[True, True]] [[True, True]] [[True, True]] ' ]"
del "$u_bare"
KEEP=3 run_channel
expect "...and the newest of them, unverified, is not kept as the newest nightly set" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ ! -e '${sets}/${u_bare}' ]"
# Sets made before the key was replaced keep their credit with the kept key.
cp -p "$key" "${work}/key-before"
cp -p "${work}/recipients" "${work}/recipients-before"
reset
only_sets "$v3" "$v2" "$v1"
mv "$key" "${key}.replaced-1790000000"
(umask 077 && age-keygen -o "$key" 2>/dev/null)
age-keygen -y "$key" >"${work}/recipients"
make_set "$u_name"
del "$v3"
KEEP=4 run_channel
expect "replaced_key_sets_keep_credit: a set signed by a kept replaced key still counts toward the floor" "floor_refused && [ -d '${sets}/${v3}' ]"
expect "...and the report marks it complete but not verified, since a restore checks the current key only" \
  "[ \"\$(set_flags '$v3' '$u_name')\" = '[[True, False]] [[True, True]] ' ]"
rm -f "${key}.replaced-1790000000"
del "$v3"
KEEP=4 run_channel
expect "...and without that key it earns none" "[ \"\$(field \"r['request']['state']\")\" = done ] && [ ! -e '${sets}/${v3}' ]"
cp -p "${work}/key-before" "$key"
cp -p "${work}/recipients-before" "${work}/recipients"
# With no key to check a set, the host cannot tell the floor, so it deletes nothing.
reset
chmod 0644 "$key"
del "$OLD"
KEEP=0 run_channel
expect "with no installed key a delete is refused and the set stays" \
  "refused && field \"r['request']['error']\" | grep -q 'no backup key to check the sets with' && [ -d '${sets}/${OLD}' ]"
chmod 0600 "$key"

echo "--- side copy ---"
copy_req="{\"id\":\"${ID}\",\"kind\":\"restore_copy\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"${INST}\",\"dir\":\"restored-2026-09-24-0230\"}}"
reset
pull "$copy_req"
run_channel
expect "a side copy is done" "[ \"\$(field \"r['request']['state']\")\" = done ]"
expect "it checks the VM's hostname first" "vm_commands | head -1 | grep -qx 'ssh hostname'"
expect "every command inside the workspace runs as uid and gid 1000" \
  "! vm_commands | grep 'incus exec' | grep -v -- '--user 1000 --group 1000 --cwd /home/student' | grep -q ."
expect "it extracts into the derived folder as the student" \
  "vm_commands | grep -q -- '--user 1000 --group 1000 --cwd /home/student --env HOME=/home/student -- tar -xz --same-permissions --strip-components=2 -C /home/student/restored-2026-09-24-0230 backup/volume'"
expect "the workspace receives the decrypted home" "cmp -s '${fakes}/stream' '${work}/home.tar.gz'"
reset
rm -rf "${sets:?}/${GOOD}"
SET_SKIPPED=2 make_set "$GOOD"
pull "$copy_req"
run_channel
expect "a side copy from a set that skipped volumes is done" \
  "[ \"\$(field \"r['request']['state']\")\" = done ] && cmp -s '${fakes}/stream' '${work}/home.tar.gz'"
expect "the private key never reaches the VM" "! grep -rq '${secret}' '${fakes}'"

reset
pull "$copy_req"
FAKE_DIR_EXISTS=1 run_channel
expect "an existing folder is refused, with its message" \
  "[ \"\$(field \"r['request']['error']\")\" = '~/restored-2026-09-24-0230 already exists. Rename or delete it, then try again.' ] && [ ! -e '${fakes}/stream' ] && ! vm_commands | grep -q -- '-- mkdir'"

reset
pull "$copy_req"
# shellcheck disable=SC2034 # read inside the expect string
started=$(date +%s)
FAKE_HANG=1 PORTIKUS_RESTORE_CALL_TIMEOUT=2 run_channel
expect "a VM call that hangs is cut by the host's time limit and nothing is copied" \
  "[ \$((\$(date +%s) - started)) -lt 20 ] && field \"r['request']['error']\" | grep -q 'could not check' && [ ! -e '${fakes}/stream' ]"

reset
pull "$copy_req"
FAKE_AVAIL=22 run_channel
expect "a copy larger than the free space less 5% is refused" \
  "field \"r['request']['error']\" | grep -q 'not enough room' && [ ! -e '${fakes}/stream' ]"

reset
pull "$copy_req"
FAKE_INSTANCE_STATE="${INST},STOPPED" run_channel
expect "a stopped workspace is refused" "field \"r['request']['error']\" | grep -q 'not running' && [ ! -e '${fakes}/stream' ]"

reset
pull "$copy_req"
FAKE_HOSTNAME=portikus-rehearsal run_channel
expect "a VM with another hostname gets nothing" "refused && [ ! -e '${fakes}/stream' ] && [ \"\$(vm_commands)\" = 'ssh hostname' ]"

reset
pull "$copy_req"
chmod 0640 "$key"
run_channel
expect "a key that is not owner-only is not used" "field \"r['request']['error']\" | grep -q 'not root-only' && [ -z \"\$(vm_commands)\" ]"
chmod 0600 "$key"

echo "--- import for replace home ---"
import_req="{\"id\":\"${ID}\",\"kind\":\"import_home\",\"args\":{\"stamp\":\"${GOOD}\",\"instance\":\"${INST}\"}}"
reset
pull "$import_req"
run_channel
expect "an import is done" "[ \"\$(field \"r['request']['state']\")\" = done ]"
expect "it imports as <instance>-home-import, never over the live home" \
  "vm_commands | grep -qx 'ssh sudo incus storage volume import workspace-data /dev/stdin ${INST}-home-import --project portikus -q' && ! vm_commands | grep -q 'volume import workspace-data /dev/stdin ${INST}-home '"
expect "it sets the backup's ID map, quoted" "vm_commands | grep -q 'volume set workspace-data ${INST}-home-import --project portikus volatile.idmap.last=\\\\\\[\\\\{'"
expect "the import receives the decrypted volume" "cmp -s '${fakes}/stream' '${work}/home.tar.gz'"
reset
pull "$import_req"
FAKE_IMPORT_EXISTS=1 run_channel
expect "a leftover import is replaced, by its exact name" "vm_commands | grep -qx 'ssh sudo incus storage volume delete workspace-data ${INST}-home-import --project portikus'"
# A genuine MAC and MANIFEST beside a home that is not the one it lists (ADR 0044).
reset
echo "not the home" | enc - "${sets}/${GOOD}/${INST}-home.age"
pull "$import_req"
run_channel
expect "an import of a home its MANIFEST does not list is refused before anything is imported" \
  "refused && field \"r['request']['error']\" | grep -q 'not the one its MANIFEST lists' && ! vm_commands | grep -q 'volume import' && [ ! -s '${fakes}/stream' ] && ! vm_commands | grep -q 'volatile.idmap.last'"
expect "and its checked copy is gone" "[ -z \"\$(find '${sets}' -name '.restore-copy.*')\" ]"
reset
rm "${sets}/${GOOD}/MANIFEST.mac"
pull "$import_req"
run_channel
expect "an import from a set with no MAC is refused before the VM is asked anything" \
  "field \"r['request']['error']\" | grep -q 'not verified' && [ -z \"\$(vm_commands)\" ]"

echo "--- deletes in a row, one request at a time ---"
make_dumps() { local i; for i in $(seq 1 "$1"); do echo dump >"${sets}/dumps/portikus-pre-d${i}.dump"; done; }
# dumps_left -- how many of the numbered dumps are still there.
dumps_left() { find "${sets}/dumps" -name 'portikus-pre-d*.dump' | wc -l; }
queue_left() { find "${fakes}/queue" -type f | wc -l; }
# reported_requests -- reports that carried a request result.
reported_requests() { grep -l '"request": {' "${fakes}"/report.*.json | wc -l; }
pulls() { grep -c 'backup-channel pull$' "$log"; }
# queue_dumps N -- queue deletes of dumps 1 to N.
queue_dumps() {
  local i lines=()
  for i in $(seq 1 "$1"); do lines+=("$(delete_dump_req "$i")"); done
  queue "${lines[@]}"
}

reset
make_dumps 3
queue "$(delete_dump_req 1)" \
  "{\"id\":\"0b6f5c3e-8d2a-4c1e-9f7a-0000000000a1\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"${OLD}\"}}" \
  "$(delete_dump_req 2)" "$(delete_dump_req 3)"
run_channel
expect "queued deletes all run in one invocation" \
  "[ \$(dumps_left) = 0 ] && [ ! -e '${sets}/${OLD}' ] && [ \$(queue_left) = 0 ]"
expect "each delete is reported on its own, and the last report has the contract's shape" \
  "[ \$(reported_requests) = 4 ] && [ \$(grep -c 'backup-channel report\$' '$log') = 4 ] && [ ! -e '${state}/pending.json' ] && shape_ok"
expect "after the last delete one more claim finds nothing and ends the run" "[ \$(pulls) = 5 ]"
expect "the last report no longer lists the deleted set" \
  "[ \"\$(field \"'${OLD}' in [s['stamp'] for s in r['status']['sets']]\")\" = False ]"

reset
make_dumps 25
queue_dumps 25
run_channel
expect "the drain stops after 20 requests, leaving the rest unclaimed" \
  "[ \$(dumps_left) = 5 ] && [ \$(queue_left) = 5 ] && [ \$(reported_requests) = 20 ] && [ \$(pulls) = 20 ]"

# Each fake clock read moves 10 seconds on, so the third request ends the 25 seconds.
reset
make_dumps 10
queue_dumps 10
FAKE_CLOCK_STEP=10 run_channel
expect "the drain claims nothing new once 25 seconds have passed" \
  "[ \$(dumps_left) = 7 ] && [ \$(queue_left) = 7 ] && [ \$(reported_requests) = 3 ]"

reset
make_dumps 4
queue "$(delete_dump_req 1)" "$(delete_dump_req 2)" "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}" \
  "$(delete_dump_req 3)" "$(delete_dump_req 4)"
run_channel
expect "a backup after deletes runs, and the run ends after reporting it" \
  "grep -q '^backup ' '$log' && [ \$(dumps_left) = 2 ] && [ \$(queue_left) = 2 ] && [ \$(reported_requests) = 3 ] \
    && [ \"\$(field \"(r['request']['id'], r['request']['state'])\")\" = \"('${ID}', 'done')\" ]"
expect "and its report names the new set" "[ \"\$(field \"r['request']['stamp']\")\" = '${FAKE_BACKUP_STAMP}' ]"

reset
make_dumps 2
queue "{\"id\":\"${ID}\",\"kind\":\"backup\",\"args\":{}}" "$(delete_dump_req 1)"
run_channel
expect "a first request that is not a delete runs alone" \
  "grep -q '^backup ' '$log' && [ \$(dumps_left) = 2 ] && [ \$(queue_left) = 1 ] && [ \$(reported_requests) = 1 ]"

reset
make_dumps 3
queue "$(delete_dump_req 1)" "{\"id\":\"${ID}\",\"kind\":\"shell\",\"args\":{}}" "$(delete_dump_req 2)"
run_channel
expect "a refused request ends the drain, and is reported failed" \
  "refused && [ \$(dumps_left) = 2 ] && [ \$(queue_left) = 1 ] && [ \$(reported_requests) = 2 ]"

reset
make_dumps 2
queue "$(delete_dump_req 1)" "$(delete_dump_req 7)" "$(delete_dump_req 2)"
run_channel
expect "a failed delete ends the run, and the next queued request stays unclaimed" \
  "[ \$(dumps_left) = 1 ] && [ \$(queue_left) = 1 ] && [ \$(reported_requests) = 2 ] && [ \$(pulls) = 2 ] \
    && [ \"\$(field \"(r['request']['state'], 'there is no dump' in r['request']['error'])\")\" = \"('failed', True)\" ]"
expect "a delete that succeeded before it is reported done, with no error from the failure after it" \
  "[ \"\$(first_request_field \"(r['request']['state'], r['request']['error'])\")\" = \"('done', None)\" ]"

# A hostile VM can answer every pull with the same delete of a set that is not there.
reset
bogus="{\"id\":\"${ID}\",\"kind\":\"delete_set\",\"args\":{\"stamp\":\"20200101T000000Z\"}}"
bogus_lines=()
for _ in $(seq 1 30); do bogus_lines+=("$bogus"); done
queue "${bogus_lines[@]}"
run_channel
expect "the same bogus delete served on every pull is handled once per run" \
  "[ \$(pulls) = 1 ] && [ \$(reported_requests) = 1 ] && [ \$(queue_left) = 29 ] && [ -d '${sets}/${OLD}' ] \
    && [ \"\$(field \"r['request']['state']\")\" = failed ]"

reset
make_dumps 4
queue_dumps 4
FAKE_RM_FAIL_FILE=portikus-pre-d2.dump run_channel
rc=$?
expect "a command that fails inside a drained request still aborts the run, and nothing further is claimed" \
  "[ $rc != 0 ] && [ \$(queue_left) = 2 ] && [ \$(reported_requests) = 1 ] && [ -e '${sets}/dumps/portikus-pre-d2.dump' ]"

echo "--- a result the VM did not take ---"
reset
pull "{\"id\":\"${ID}\",\"kind\":\"delete_dump\",\"args\":{\"file\":\"portikus-pre-epic24.dump\"}}"
touch "${fakes}/report-refuse"
run_channel
expect "a report the VM refused keeps the result for later" "[ -s '${state}/pending.json' ]"
pull ""
: >"$log"
run_channel
expect "the next run sends it first, then pulls" \
  "[ ! -e '${state}/pending.json' ] && grep '^ssh' '$log' | head -2 | tr '\n' ' ' | grep -q 'report ssh sudo portikus backup-channel pull'"
expect "and the result reached the VM" "grep -l '\"state\": \"done\"' '${fakes}'/report.*.json | grep -q ."

reset
pull "$copy_req"
FAKE_SSH_FAIL=1 run_channel
expect "an unreachable VM runs nothing" "[ ! -e '${fakes}/stream' ] && grep -q 'could not pull' '${work}/out'"

echo
echo "${pass} passed, ${fail} failed"
[ "$fail" -eq 0 ]
