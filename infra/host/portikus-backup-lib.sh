# Sourced by the backup scripts beside it, never run (ADR 0024, ADR 0044).
# shellcheck shell=bash disable=SC2034 # its variables are read by the scripts that source it
#
# vm CMD and vm_in CMD run CMD on deploy@$VM, vm_in with standard input.
# OPERATOR, when set, is the account whose SSH key the VM trusts; empty
# means the caller's own.  VM_CALL_TIMEOUT bounds every vm call in seconds
# (0, the default, means no limit).  use_local_vm runs the same commands on
# this machine instead.

# A workspace's Incus instance name, as the controller makes it.
WS_NAME='ws-[0-9a-f]{24}'
INSTANCE_PATTERN="^${WS_NAME}\$"

# Every line backup.sh writes in a set's MANIFEST, and nothing else; both
# restore scripts refuse a MANIFEST with any other line.
MANIFEST_LINE='^(portikus-backup 1|created [0-9]{8}T[0-9]{6}Z|vm [0-9.]+|package [0-9A-Za-z.+~:-]+|counts users [0-9]+ workspaces [0-9]+ projects [0-9]+|workspace [0-9a-f-]{36} ('"${WS_NAME}"'|-)|file (db\.dump|dex\.dump|users\.json|second-factor\.key|notify\.json) [0-9]+ [0-9a-f]{64}|volume '"${WS_NAME}"'-(home|recovery) [0-9]+ [0-9a-f]{64} (-|\[[][{}":,A-Za-z0-9]*\])|index '"${WS_NAME}"'-(home|recovery) [0-9]+ [0-9a-f]{64}|failed '"${WS_NAME}"'-(home|recovery)|skipped [0-9]{1,7}|seconds [0-9]+)$'

# The backup limits (ADR 0039), here only, so the nightly run and the
# channel always agree.  A unit's environment may override each one.
MIN_AGE_DAYS="${PORTIKUS_BACKUP_MIN_AGE_DAYS:-14}"
[[ "$MIN_AGE_DAYS" =~ ^[0-9]{1,4}$ ]] || MIN_AGE_DAYS=14
KEEP_COMPLETE="${PORTIKUS_BACKUP_KEEP_COMPLETE:-3}"
[[ "$KEEP_COMPLETE" =~ ^[0-9]{1,3}$ ]] || KEEP_COMPLETE=3
MIN_FREE_MB="${PORTIKUS_BACKUP_MIN_FREE_MB:-1024}"
[[ "$MIN_FREE_MB" =~ ^[0-9]{1,9}$ ]] || MIN_FREE_MB=1024
MAX_INDEX_ENTRIES="${PORTIKUS_BACKUP_MAX_INDEX_ENTRIES:-1000000}"
[[ "$MAX_INDEX_ENTRIES" =~ ^[0-9]{1,9}$ ]] || MAX_INDEX_ENTRIES=1000000
MAX_REQUESTED="${PORTIKUS_BACKUP_MAX_REQUESTED:-3}"
[[ "$MAX_REQUESTED" =~ ^[0-9]{1,3}$ ]] || MAX_REQUESTED=3
MIN_GAP_MINUTES="${PORTIKUS_BACKUP_MIN_GAP_MINUTES:-60}"
[[ "$MIN_GAP_MINUTES" =~ ^[0-9]{1,4}$ ]] || MIN_GAP_MINUTES=60

# A hung connection is cut after a minute without an answer from sshd,
# however long the remote command itself runs.
PORTIKUS_SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
VM_CALL_TIMEOUT=0
# Never taken from the environment: only a caller's own option sets it.
OPERATOR=""

# with_limit SECONDS CMD... -- CMD, killed after SECONDS; 0 means no limit.
with_limit() {
  local t=$1
  shift
  if [ "$t" = 0 ]; then "$@"; else timeout -k 5 "$t" "$@"; fi
}

# vm_ssh SECONDS [-n] CMD... -- ssh to the VM within SECONDS.
vm_ssh() {
  local t=$1 ssh_cmd=(ssh)
  shift
  if [ "${1:-}" = -n ]; then ssh_cmd+=(-n); shift; fi
  ssh_cmd+=("${PORTIKUS_SSH_OPTS[@]}" "deploy@${VM}")
  if [ -n "${OPERATOR:-}" ]; then
    with_limit "$t" runuser -u "$OPERATOR" -- "${ssh_cmd[@]}" "$@"
  else
    with_limit "$t" "${ssh_cmd[@]}" "$@"
  fi
}
vm() { vm_ssh "$VM_CALL_TIMEOUT" -n "$@"; }
# vm_stream SECONDS CMD -- a stream from standard input, with its own time limit.
vm_stream() { local t=$1; shift; vm_ssh "$t" "$@"; }
vm_in() { vm_stream 0 "$@"; }

# shellcheck disable=SC2317,SC2329  # the stubs are only called once use_local_vm runs
use_local_vm() {
  # The same commands as over SSH, run here; this is already root, so sudo is a no-op.
  sudo() { "$@"; }
  export -f sudo
  vm() { with_limit "$VM_CALL_TIMEOUT" bash -c "$*" </dev/null; }
  vm_stream() { local t=$1; shift; with_limit "$t" bash -c "$*"; }
}

# "<bytes> <sha256>" of standard input, as backup.sh records it; with a file
# argument, standard input also goes on to standard output and the sum to it.
# shellcheck disable=SC2120
size_sum() {
  python3 -c 'import hashlib, sys
h, n = hashlib.sha256(), 0
out = sys.stdout.buffer if len(sys.argv) > 1 else None
for b in iter(lambda: sys.stdin.buffer.read(1 << 20), b""):
    h.update(b); n += len(b)
    if out: out.write(b)
line = f"{n} {h.hexdigest()}\n"
if out:
    out.flush()
    open(sys.argv[1], "w").write(line)
else:
    sys.stdout.write(line)' "$@"
}

# enough_free_space -- is there room in BACKUP_DIR for one more set: the
# newest complete set's size plus a fifth, and at least MIN_FREE_MB? Reads
# HOST_DIR, SET_PATTERN, MIN_FREE_MB and BACKUP_DIR from the caller (ADR 0039).
enough_free_space() {
  local s newest="" size need avail
  for s in $(find "$HOST_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' 2>/dev/null | grep -E "$SET_PATTERN" | sort -r); do
    [ -e "${HOST_DIR}/${s}/FAILED" ] || { newest=$s; break; }
  done
  need=$((MIN_FREE_MB * 1048576))
  if [ -n "$newest" ]; then
    size=$(du -sb "${HOST_DIR}/${newest}" | cut -f1)
    [ $((size * 6 / 5)) -le "$need" ] || need=$((size * 6 / 5))
  fi
  avail=$(df -B1 --output=avail "$BACKUP_DIR" | tail -1 | tr -d ' ')
  [ "$avail" -ge "$need" ]
}

# earns_credit KEYFILE SET-DIR -- whether a set counts as complete for
# retention and the delete floor (SPEC.md section 24.9).  Its MAC must
# verify with KEYFILE or with a key the helper replaced, kept beside it as
# KEYFILE.replaced-<unix time>.  With an age identity the MANIFEST is also
# opened: it must name the set's folder, list no failed volume, and every
# payload it lists must be there, no smaller than its plain text.  A MAC key
# file, all a VM host's backup account holds, can check the MAC alone.  The
# FAILED and REQUESTED markers are not signed, so they can withhold credit
# (the callers check them) but never grant it.
BACKUP_MAC_CMD="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/portikus-backup-mac"
earns_credit() {
  [ -n "$1" ] || return 1
  python3 -c '
import glob, hmac, importlib.machinery, importlib.util, os, re, stat, subprocess, sys
# The MAC script itself, so the check and portikus-backup-mac never drift
# apart; no bytecode is written beside it, under /usr/lib.
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("backup_mac", sys.argv[1])
mac = importlib.util.module_from_spec(importlib.util.spec_from_loader("backup_mac", loader))
loader.exec_module(mac)
key_file, set_dir = sys.argv[2], sys.argv[3]
PAYLOAD = {"file": ".age", "volume": ".age", "index": ".index.age"}

def payloads_present(key_path):
    out = subprocess.run(["age", "-d", "-i", key_path, os.path.join(set_dir, "MANIFEST.age")],
                         stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    if out.returncode != 0 or len(out.stdout) > 4 << 20:
        return False
    lines = out.stdout.decode("utf-8", "replace").splitlines()
    if [ln for ln in lines if ln.startswith("created ")] != ["created " + os.path.basename(os.path.normpath(set_dir))]:
        return False
    for ln in lines:
        words = ln.split(" ")
        if words[0] == "failed":
            return False
        if words[0] not in PAYLOAD or len(words) < 3 or "/" in words[1] or not words[2].isdigit():
            continue
        try:
            st = os.lstat(os.path.join(set_dir, words[1] + PAYLOAD[words[0]]))
        except OSError:
            return False
        if not stat.S_ISREG(st.st_mode) or st.st_size <= int(words[2]):
            return False
    return True

def credited(key_path):
    try:
        key, _ = mac.read_key(key_path)
        want = mac.mac_of(key, set_dir)
        stored = mac.read_regular(os.path.join(set_dir, "MANIFEST.mac"), 256)
        m = mac.MAC_LINE.fullmatch(stored.decode("ascii", "replace")) if stored else None
        if want is None or m is None or not hmac.compare_digest(m.group(1), want):
            return False
        return not mac.identity_file(key_path) or payloads_present(key_path)
    except (SystemExit, OSError, subprocess.TimeoutExpired):
        return False

kept = [k for k in sorted(glob.glob(glob.escape(key_file) + ".replaced-*"))
        if re.fullmatch(r"[0-9]{1,12}", k.rsplit("-", 1)[1]) and stat.S_ISREG(os.lstat(k).st_mode)]
sys.exit(0 if any(credited(k) for k in [key_file] + kept) else 1)
' "$BACKUP_MAC_CMD" "$1" "$2" 2>/dev/null
}

# age_bound BYTES -- the most an age file of BYTES of plaintext can take:
# its header, and a 16-byte tag for each 64 KiB chunk.
age_bound() { echo $(($1 + ($1 / 65536 + 1) * 16 + 65536)); }

# private_stage DIR PREFIX -- a new 0700 directory in DIR for the encrypted
# copy of a set that a restore checks and then reads (SPEC.md section 24.9).  Beside
# the set, since /tmp may be too small.  The caller works inside it by
# relative paths, so another account that can write DIR cannot swap it out.
private_stage() { (umask 077 && mktemp -d -p "$1" "${2}.XXXXXX"); }

# private_runtime -- a new 0700 directory on the runtime tmpfs (/run for
# root, the account's own runtime folder otherwise) for a restore's key copy
# and decrypted scratch, so a crash or power loss never leaves either on a
# disk, least of all beside the sets the key opens (SPEC.md section 24.9).
private_runtime() {
  local base=/run
  [ "$EUID" = 0 ] || base=${XDG_RUNTIME_DIR:-/run/user/${EUID}}
  (umask 077 && mktemp -d -p "$base" portikus-restore.XXXXXX)
}

# room_for DIR BYTES -- whether DIR's filesystem has BYTES free, so a
# restore refuses up front rather than failing part way through its copy.
room_for() { [ "$(df -B1 --output=avail "$1" | tail -1 | tr -d ' ')" -ge "$2" ]; }

# stage_file SRC DEST LIMIT -- copy SRC to a new DEST, only when SRC is a
# regular file of at most LIMIT bytes, opened without following a link.
# What a restore checks and then consumes is DEST, never SRC again.
stage_file() {
  python3 -c 'import os, stat, sys
src, dest, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
try:
    fd = os.open(src, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
except OSError as e:
    sys.exit(f"{src}: {e.strerror}")
st = os.fstat(fd)
if not stat.S_ISREG(st.st_mode):
    sys.exit(f"{src} is not a regular file")
if st.st_size > limit:
    sys.exit(f"{src} is larger than {limit} bytes")
out = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
copied = 0
while copied <= limit:
    want = min(limit + 1 - copied, 1 << 30)
    try:
        # Clones the blocks where the filesystem can (ZFS, btrfs, XFS).
        n = os.copy_file_range(fd, out, want)
    except OSError:
        data = os.read(fd, min(want, 1 << 20))
        n = len(data)
        view = memoryview(data)
        while view:
            view = view[os.write(out, view):]
    if n == 0:
        break
    copied += n
if copied > limit:
    os.unlink(dest)
    sys.exit(f"{src} grew past {limit} bytes while it was copied")' "$@"
}
