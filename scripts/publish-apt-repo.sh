#!/usr/bin/env bash
# Build a signed static apt repository (suite trixie, component main, amd64)
# for GitHub Pages or a local rehearsal (docs/SPEC.md section 21.13).
#
# Usage: APT_SIGNING_KEY="<ASCII-armored private key>" \
#          scripts/publish-apt-repo.sh <repo-dir> [new.deb ...]
#
# <repo-dir> may already hold pool/main/p/portikus/*.deb from earlier runs;
# the new packages are added, the ten newest versions of the current
# major.minor line and the newest version of each earlier line are kept, and the
# indexes, Release, InRelease, Release.gpg and the public key are rewritten.
# The key comes from the environment, never the command line, and is imported
# into a throwaway GNUPGHOME that is removed on exit. The signatures are checked
# against the archive key committed in packaging/portikus-archive-keyring.asc
# (the key servers trust), or the key named by PORTIKUS_ARCHIVE_KEY, before the
# script reports the repository ready.
set -euo pipefail

KEEP=10
SUITE=trixie
COMPONENT=main
ARCH=amd64
# Valid-Until, 30 days: apt refuses an older index, so a mirror cannot hold
# back updates.  The release workflow re-signs weekly to stay inside it.
VALID_SECONDS=$((30 * 86400))

if [[ $# -lt 1 ]]; then
  echo "usage: APT_SIGNING_KEY=... $0 <repo-dir> [new.deb ...]" >&2
  exit 2
fi
if [[ -z "${APT_SIGNING_KEY:-}" ]]; then
  echo "error: APT_SIGNING_KEY is not set" >&2
  exit 1
fi
ARCHIVE_KEY="${PORTIKUS_ARCHIVE_KEY:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/packaging/portikus-archive-keyring.asc}"
[[ -r "$ARCHIVE_KEY" ]] || { echo "error: archive key $ARCHIVE_KEY is not readable" >&2; exit 1; }
for tool in apt-ftparchive dpkg-deb gpg gpgv; do
  command -v "$tool" >/dev/null || { echo "error: $tool is required" >&2; exit 1; }
done

REPO="$1"
shift
POOL="$REPO/pool/$COMPONENT/p/portikus"
DIST="$REPO/dists/$SUITE"
mkdir -p "$POOL" "$DIST/$COMPONENT/binary-$ARCH"

for deb in "$@"; do
  [[ "$(dpkg-deb -f "$deb" Package)" == portikus ]] || { echo "error: $deb is not the portikus package" >&2; exit 1; }
  cp "$deb" "$POOL/"
done

# Keep the newest $KEEP versions of the newest major.minor line and the newest
# version of every earlier line, ordered the way dpkg orders them.
mapfile -t debs < <(find "$POOL" -maxdepth 1 -name '*.deb' -printf '%p\n')
mapfile -t ordered < <(
  for deb in "${debs[@]}"; do
    printf '%s %s\n' "$(dpkg-deb -f "$deb" Version)" "$deb"
  done | sort -k1,1 -V -r
)
current=""
kept_current=0
declare -A seen_line=()
for entry in "${ordered[@]}"; do
  version="${entry%% *}"
  old="${entry#* }"
  line="$(cut -d. -f1,2 <<<"$version")"
  [[ -n "$current" ]] || current="$line"
  if [[ "$line" == "$current" ]]; then
    if ((kept_current < KEEP)); then
      kept_current=$((kept_current + 1))
      continue
    fi
  elif [[ -z "${seen_line[$line]:-}" ]]; then
    seen_line[$line]=1
    continue
  fi
  echo "pruning $(basename "$old")"
  rm -f "$old"
done

GNUPGHOME="$(mktemp -d)"
export GNUPGHOME
trap 'gpgconf --kill all >/dev/null 2>&1 || true; rm -rf "$GNUPGHOME"' EXIT
printf '%s\n' "$APT_SIGNING_KEY" | gpg --batch --quiet --import 2>/dev/null
FPR="$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')"
[[ -n "$FPR" ]] || { echo "error: APT_SIGNING_KEY holds no secret key" >&2; exit 1; }

(
  cd "$REPO"
  apt-ftparchive packages "pool/$COMPONENT" > "dists/$SUITE/$COMPONENT/binary-$ARCH/Packages"
  gzip -9nkf "dists/$SUITE/$COMPONENT/binary-$ARCH/Packages"
  apt-ftparchive \
    -o "APT::FTPArchive::Release::Origin=Portikus" \
    -o "APT::FTPArchive::Release::Label=Portikus" \
    -o "APT::FTPArchive::Release::Suite=$SUITE" \
    -o "APT::FTPArchive::Release::Codename=$SUITE" \
    -o "APT::FTPArchive::Release::Components=$COMPONENT" \
    -o "APT::FTPArchive::Release::Architectures=$ARCH" \
    -o "APT::FTPArchive::Release::ValidTime=$VALID_SECONDS" \
    release "dists/$SUITE" > "dists/$SUITE/Release.tmp"
  mv "dists/$SUITE/Release.tmp" "dists/$SUITE/Release"
)

gpg --batch --yes --local-user "$FPR" --clearsign -o "$DIST/InRelease" "$DIST/Release"
gpg --batch --yes --local-user "$FPR" --armor --detach-sign -o "$DIST/Release.gpg" "$DIST/Release"
# Servers trust only the committed archive key, so a secret that signs with
# another key, or lists two keys in another order, must stop the release here.
gpg --batch --dearmor < "$ARCHIVE_KEY" > "$GNUPGHOME/archive-key.gpg"
verify() { # SIGNATURE [SIGNED_FILE]
  gpgv --keyring "$GNUPGHOME/archive-key.gpg" "$@" >/dev/null 2>&1 \
    || { echo "error: $1 does not verify against the archive key $ARCHIVE_KEY (APT_SIGNING_KEY signed with $FPR)" >&2; exit 1; }
}
verify "$DIST/InRelease"
verify "$DIST/Release.gpg" "$DIST/Release"
gpg --batch --yes --armor --export "$FPR" > "$REPO/portikus-archive-keyring.asc"
gpg --batch --yes --export "$FPR" > "$REPO/portikus-archive-keyring.gpg"

echo "apt repository ready in $REPO (signed by $FPR)"
