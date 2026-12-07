#!/bin/sh
# Runs on the machine that holds a Portikus server's off-site copies, from
# that machine's own cron or timer, as the account the server copies into
# (SPEC.md section 24.9, ADR 0044).  The server may only add files to
# DIR/incoming; this script alone moves and removes sets, so a server that
# is broken into can neither delete nor replace a kept copy.
#
# Usage: portikus-offsite-prune DIR [KEEP]
#
# Each run:
#   - moves a set in DIR/incoming that has its <set>.done marker into DIR,
#     at most one set per UTC day: the first finished set of a day is kept,
#     and later ones from that day wait in incoming and are dropped once
#     they are a day old.  So a broken-into server can add at most one set
#     a day, and its junk cannot push the genuine copies out any faster.
#     A set already in DIR is never replaced: the second copy is dropped.
#     So is a set dated more than a day ahead of this clock, which would
#     otherwise never age out;
#   - drops sets in DIR/incoming that never finished and are more than
#     KEEP days old or dated more than a day ahead;
#   - drops a newly kept set that holds hard-linked files, which the
#     backup's rsync never makes, and warns when a newly kept set uses more
#     than twice the disk of the median kept set before it;
#   - empties incoming, finished sets waiting their day included, and
#     warns on stderr, when it uses more than twice the disk of the median
#     kept set (at least 1 GiB) or holds more than ten times its entries
#     (at least 100,000), or cannot be measured.  The median, not the
#     largest, so one huge set a broken-into server got kept cannot raise
#     the limit.  This bounds only the steady use of incoming between
#     runs: a filesystem quota on this account is the real limit on a
#     burst within the hour and on kept sets growing (docs/INSTALL.md).
#     A large set takes longer than an hour to send, so two things are
#     spared and left out of the measure: the newest unfinished set (named
#     up to an hour ahead) until it is KEEP days old, even while its upload
#     stalls or when it starts late, with a warning when it passes four
#     times the median, and, until a first set is kept, every set, since
#     there is no median to size one by;
#   - records in DIR/promoted the UTC time each set moved into DIR (a set
#     it has no time for, as on the first run after an upgrade, is given
#     this run's time, which only delays removal);
#   - removes a set from DIR only when it is more than KEEP days old and
#     newer sets moved in on KEEP different UTC days, so a server that
#     stops sending leaves the last KEEP sets in place, and sets it names
#     for past days, sent together, count as one day, not several;
#   - on a run that adds a set, warns when quota shows no disk or no file
#     limit for this account on DIR's filesystem, or is not installed.
# KEEP defaults to 7.  Outside incoming, nothing but set folders and
# DIR/promoted is touched.
set -eu
# find fails when the caller's directory is unreadable to this account.
cd /

die() { printf 'portikus-offsite-prune: %s\n' "$*" >&2; exit 1; }
warn() { printf 'portikus-offsite-prune: warning: %s\n' "$*" >&2; }

case $# in
  1 | 2) ;;
  *) die "usage: portikus-offsite-prune DIR [KEEP]" ;;
esac
dir=${1%/}
keep=${2:-7}
case "$keep" in
  '' | *[!0-9]*) die "KEEP must be a whole number of at least 1" ;;
esac
[ "$keep" -ge 1 ] || die "KEEP must be a whole number of at least 1"
[ -d "${dir}/incoming" ] || die "${dir}/incoming does not exist"

# Set names are UTC timestamps; without the T and Z they compare as numbers.
cutoff=$(date -u -d "-${keep} days" +%Y%m%d%H%M%S)
ahead=$(date -u -d '+1 day' +%Y%m%d%H%M%S)
dayago=$(date -u -d '-1 day' +%Y%m%d%H%M%S)
num() { printf '%s' "$1" | tr -d TZ; }
# A pattern, not grep, so a name with a newline in it cannot match.
is_set() {
  case "$1" in
    [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z) return 0 ;;
  esac
  return 1
}
# A real folder, not a symlink the server left to point elsewhere.
is_dir() { [ -d "$1" ] && [ ! -L "$1" ]; }
# A finished set in incoming: a set folder with a plain-file marker.
is_finished() {
  is_set "${1##*/}" && is_dir "$1" && [ -f "${1}.done" ] && [ ! -L "${1}.done" ]
}
# remove PATH -- the server can send folders of mode 000, so open them
# first.  Neither command follows a symlink inside the tree, and a symlink
# at PATH itself is removed, not followed.
remove() {
  if is_dir "$1"; then
    chmod -R u+rwX -- "$1" 2>/dev/null || true
  fi
  rm -rf --one-file-system -- "$1" || warn "could not remove ${1}"
}
# kib PATH -- disk use in KiB; fails when du cannot read all of PATH.
kib() {
  _s=$(du -sxk -- "$1" 2>/dev/null) || return 1
  printf '%s\n' "${_s%%[!0-9]*}"
}
# entries PATH -- files and folders in PATH, itself included; fails like kib.
entries() {
  _n=$( (find "$1" -xdev -printf '\n' 2>/dev/null || echo fail) \
    | awk '/fail/ { f = 1 } END { print f ? "fail" : NR }')
  [ "$_n" != fail ] || return 1
  printf '%s\n' "$_n"
}
# median MEASURE -- MEASURE (kib or entries) of the median kept set; the
# lower middle of an even count, 0 with none.
median() {
  find "$dir" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*T*Z' -print \
    | while IFS= read -r d; do
        if is_set "${d##*/}"; then "$1" "$d" || true; fi
      done \
    | sort -n | awk '{ v[NR] = $1 } END { print NR ? v[int((NR + 1) / 2)] : 0 }'
}
# check_quota -- warns when this account has no disk or no file limit on
# DIR's filesystem, the only real bound on a burst (docs/INSTALL.md).
# quota exits non-zero when over a limit, so only its output is read.
check_quota() {
  command -v quota >/dev/null 2>&1 || {
    warn "cannot check this account's filesystem quota: install the quota package"
    return 0
  }
  _mnt=$(stat -c %m -- "$dir") || { warn "cannot find the filesystem of ${dir}"; return 0; }
  _missing=$(quota -u -w -p -f "$_mnt" 2>/dev/null | awk '
    NF >= 9 && $1 != "Filesystem" {
      seen = 1
      if ($3 + 0 == 0 && $4 + 0 == 0) b = 1
      if ($7 + 0 == 0 && $8 + 0 == 0) i = 1
    }
    END {
      if (!seen || (b && i)) print "disk or file"
      else if (b) print "disk"
      else if (i) print "file"
    }') || true
  [ -z "$_missing" ] \
    || warn "this account has no ${_missing} limit on ${_mnt}; set one with setquota (docs/INSTALL.md)"
}
# day_kept YYYYMMDD -- DIR already holds a set from that UTC day.
day_kept() {
  for e in "${dir}/${1}"T*Z; do
    is_set "$(basename "$e")" && is_dir "$e" && return 0
  done
  return 1
}

before=$(median kib)
added=""
for marker in "${dir}"/incoming/*.done; do
  [ -e "$marker" ] || [ -L "$marker" ] || continue
  name=${marker##*/}
  name=${name%.done}
  # Anything but a plain file is not a marker; rm -f would fail on a folder.
  if ! is_finished "${dir}/incoming/${name}"; then
    remove "$marker"
    continue
  fi
  if [ -e "${dir}/${name}" ] || [ -L "${dir}/${name}" ]; then
    echo "dropping a second copy of ${name}; the first is kept"
    remove "${dir}/incoming/${name}"
    remove "$marker"
  elif [ "$(num "$name")" -gt "$ahead" ]; then
    echo "dropping ${name}: it is dated in the future"
    remove "${dir}/incoming/${name}"
    remove "$marker"
  elif day_kept "${name%%T*}"; then
    # The marker stays, so the next run looks at it again.
    if [ "$(num "$name")" -lt "$dayago" ]; then
      echo "dropping ${name}: a set from that day is already kept"
      remove "${dir}/incoming/${name}"
      remove "$marker"
    else
      echo "not adding ${name}: a set from that day is already kept"
    fi
  else
    rm -f -- "$marker"
    mv -- "${dir}/incoming/${name}" "${dir}/${name}"
    # Open first: the server can send folders of mode 000.
    chmod -R u+rwX -- "${dir}/${name}" || warn "could not open ${name}"
    # A hard link hides disk use from du; a failed search drops the set too.
    links=$(find "${dir}/${name}" ! -type d -links +1 -print -quit 2>/dev/null) || links=unreadable
    if [ -n "$links" ]; then
      warn "dropping ${name}: it holds hard-linked or unreadable files"
      remove "${dir}/${name}"
      continue
    fi
    # Read-only, so a slip on this machine does not change it either.
    chmod -R a-w -- "${dir}/${name}" || warn "could not make ${name} read-only"
    echo "added ${name}"
    added=1
    if size=$(kib "${dir}/${name}") && [ "$before" -gt 0 ] && [ "$size" -gt $((2 * before)) ]; then
      warn "${name} uses ${size} KiB, more than twice the median kept set (${before} KiB)"
    fi
  fi
done

for d in "${dir}"/incoming/*; do
  name=$(basename "$d")
  if is_set "$name" && is_dir "$d" && [ "$(num "$name")" -lt "$cutoff" ]; then
    echo "dropping ${name}: it never finished arriving"
    remove "$d"
  elif is_set "$name" && is_dir "$d" && [ "$(num "$name")" -gt "$ahead" ]; then
    echo "dropping ${name}: it is dated in the future"
    remove "$d"
  fi
done

max_kib=$((2 * $(median kib)))
[ "$max_kib" -ge 1048576 ] || max_kib=1048576
max_entries=$((10 * $(median entries)))
[ "$max_entries" -ge 100000 ] || max_entries=100000
# Each measurement is tried twice: rsync renaming a file mid-walk can fail one.
twice() { "$@" || "$@"; }
kept=$(find "$dir" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | grep -Exc '[0-9]{8}T[0-9]{6}Z' || true)
# The newest unfinished set, at most an hour ahead for clock skew.  Not
# only while it changes: an upload can stall, or start a day late, and
# still be the genuine set.  The loop above drops it at KEEP days old.
soon=$(date -u -d '+1 hour' +%Y%m%d%H%M%S)
uploading=""
for d in "${dir}"/incoming/*; do
  name=${d##*/}
  if is_set "$name" && is_dir "$d" && [ ! -e "${d}.done" ] && [ "$(num "$name")" -le "$soon" ]; then
    uploading=$name
  fi
done
# Spared sets are listed by name, which never holds a space.  Before any set
# is kept there is no median to size a set by, so every set is spared and
# only the rest is limited.
spared=$uploading
if [ "$kept" -eq 0 ]; then
  spared=""
  for d in "${dir}"/incoming/*; do
    if is_set "${d##*/}" && is_dir "$d"; then spared="${spared} ${d##*/}"; fi
  done
elif [ -n "$uploading" ] && up_kib=$(twice kib "${dir}/incoming/${uploading}"); then
  big=$((4 * $(median kib)))
  [ "$up_kib" -le "$big" ] || warn "${uploading} is still uploading and uses ${up_kib} KiB, over ${big} KiB"
fi
is_spared() {
  for s in $spared; do
    if [ "$1" = "$s" ] || [ "$1" = "${s}.done" ]; then return 0; fi
  done
  return 1
}

over=""
# Spared sets are measured first, so growth during the run counts against
# the rest.  One that cannot be measured stays spared and subtracts nothing.
spared_kib=0
spared_entries=0
for s in $spared; do
  if s_kib=$(twice kib "${dir}/incoming/${s}") && s_entries=$(twice entries "${dir}/incoming/${s}"); then
    spared_kib=$((spared_kib + s_kib))
    spared_entries=$((spared_entries + s_entries))
  elif [ "$kept" -eq 0 ]; then
    over="a set in it cannot be measured"
  fi
done
if [ -z "$over" ] && ! used=$(twice kib "${dir}/incoming"); then
  over="its disk use cannot be measured"
fi
if [ -z "$over" ] && [ $((used - spared_kib)) -gt "$max_kib" ]; then
  over="it uses $((used - spared_kib)) KiB, over its limit of ${max_kib} KiB"
fi
if [ -z "$over" ] && ! count=$(twice entries "${dir}/incoming"); then
  over="its entries cannot be counted"
fi
if [ -z "$over" ] && [ $((count - spared_entries)) -gt "$max_entries" ]; then
  over="it holds $((count - spared_entries)) entries, over its limit of ${max_entries}"
fi
if [ -n "$over" ]; then
  warn "emptying ${dir}/incoming: ${over}${spared:+; sets still arriving are left}"
  # The dot patterns catch hidden names; any left unmatched fail the test below.
  for e in "${dir}"/incoming/* "${dir}"/incoming/.[!.]* "${dir}"/incoming/..?*; do
    [ -e "$e" ] || [ -L "$e" ] || continue
    is_spared "${e##*/}" || remove "$e"
  done
fi

# Each kept set, newest name first, with the time it moved into DIR.  The
# server names sets and can backdate them; only this machine's clock says
# when one arrived.
promoted="${dir}/promoted"
now=$(date -u +%Y%m%dT%H%M%SZ)
times=$(find "$dir" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | grep -Ex '[0-9]{8}T[0-9]{6}Z' | sort -r \
  | awk -v now="$now" -v file="$promoted" '
      BEGIN {
        set = "^[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z$"
        while ((getline line < file) > 0)
          if (split(line, f, " ") == 2 && f[1] ~ set && f[2] ~ set) t[f[1]] = f[2]
      }
      { print $1, ($1 in t ? t[$1] : now) }')
# A set goes once it is old and newer sets arrived on KEEP different days,
# so however many dates a batch names, it pushes out at most one a day.
gone=$(printf '%s\n' "$times" | awk -v keep="$keep" -v cutoff="$cutoff" '
  NF == 2 {
    n = $1; gsub(/[TZ]/, "", n)
    if (days >= keep && n + 0 < cutoff + 0) print $1
    day = substr($2, 1, 8)
    if (!(day in seen)) { seen[day] = 1; days++ }
  }')
for d in $gone; do
  echo "removing ${d}"
  chmod -R u+rwX -- "${dir}/${d}" || warn "could not open ${d}"
  rm -rf -- "${dir:?}/${d}" || warn "could not remove ${d}"
done
# Renamed into place, so a run cut short leaves the last whole record, and
# a set missing from it is given a later time, never an earlier one.  A
# removed set's line goes on the next run.
if ! { printf '%s\n' "$times" >"${promoted}.new" && mv -f -- "${promoted}.new" "$promoted"; }; then
  warn "could not record when sets moved in, in ${promoted}"
fi

# Only on runs that add a set, so cron mails this about once a day.
[ -z "$added" ] || check_quota
