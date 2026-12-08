#!/usr/bin/env bash
# Reports hand-pinned components that are behind upstream (SPEC.md section 24).
# Dependabot covers GitHub Actions and npm only, so the Caddy, xcaddy and
# caddy-dns pins in the Ansible play and the Debian image URL in the OpenTofu
# module are checked here. It only reports; it never edits a pin.
#
# Usage:
#   pinned-versions.sh pins   SITE_YML VARIABLES_TF        print each pin as a tab-separated line
#   pinned-versions.sh fetch  SITE_YML VARIABLES_TF DIR    save upstream's answers into DIR
#   pinned-versions.sh report SITE_YML VARIABLES_TF DIR    print an issue body, or nothing if all are current
#   pinned-versions.sh sync   BODY_FILE                    open, rewrite or close the issue to match BODY_FILE
set -euo pipefail

die() {
  echo "pinned-versions: $*" >&2
  exit 1
}

# One line per pin: kind, name, module ("-" unless a plugin), current version.
pins() {
  local site=$1 variables=$2 caddy xcaddy image
  caddy="$(sed -nE 's/^ *caddy_version: *([^ #]+).*/\1/p' "$site")"
  xcaddy="$(sed -nE 's/^ *caddy_xcaddy_version: *([^ #]+).*/\1/p' "$site")"
  image="$(sed -nE 's#.*cloud\.debian\.org/images/cloud/trixie/([0-9]{8}-[0-9]+)/.*#\1#p' "$variables")"
  [[ -n "$caddy" ]] || die "no caddy_version in $site"
  [[ -n "$xcaddy" ]] || die "no caddy_xcaddy_version in $site"
  [[ -n "$image" ]] || die "no dated Debian image URL in $variables"
  printf 'caddy\tcaddy\t-\t%s\n' "$caddy"
  printf 'xcaddy\txcaddy\t-\t%s\n' "$xcaddy"
  sed -nE 's/^ *- \{ name: ([^ ,]+), module: ([^ ,]+), version: ([^ ,}]+) \}.*/plugin\t\1\t\2\t\3/p' "$site"
  printf 'image\tdebian\t-\t%s\n' "$image"
}

fetch() {
  local site=$1 variables=$2 dir=$3 kind name module current
  mkdir -p "$dir"
  while IFS=$'\t' read -r kind name module current; do
    case "$kind" in
      caddy) gh api repos/caddyserver/caddy/releases/latest >"$dir/caddy.json" ;;
      xcaddy) gh api repos/caddyserver/xcaddy/releases/latest >"$dir/xcaddy.json" ;;
      plugin) curl -fsS --retry 3 "https://proxy.golang.org/$module/@latest" >"$dir/plugin-$name.json" ;;
      image) curl -fsS --retry 3 "https://cloud.debian.org/images/cloud/trixie/" >"$dir/debian.html" ;;
    esac
  done < <(pins "$site" "$variables")
}

# True when LATEST is a different, higher version than CURRENT.
behind() {
  local current=$1 latest=$2
  [[ "$current" != "$latest" ]] \
    && [[ "$(printf '%s\n%s\n' "$current" "$latest" | sort -V | tail -n 1)" == "$latest" ]]
}

json_field() {
  local field=$1 file=$2 value
  [[ -s "$file" ]] || die "missing upstream answer $file"
  value="$(grep -oE "\"$field\": *\"[^\"]+\"" "$file" | head -n 1 | sed -E 's/.*: *"([^"]+)"/\1/' || true)"
  [[ -n "$value" ]] || die "no $field in $file"
  printf '%s' "$value"
}

latest_image() {
  local value
  value="$(grep -oE 'href="[0-9]{8}-[0-9]+/"' "$1" | sed -E 's/href="([^/]+)\/"/\1/' | sort -V | tail -n 1 || true)"
  [[ -n "$value" ]] || die "no dated image directory in $1"
  printf '%s' "$value"
}

# A plugin's release notes live on its GitHub releases page; a pseudo-version
# (no release tag yet) has none, so link the commits instead.
plugin_link() {
  local module=$1 version=$2 repo
  repo="$(sed -E 's#^github\.com/([^/]+/[^/]+).*#\1#' <<<"$module")"
  if [[ "$version" =~ -[0-9]{14}- ]]; then
    printf 'https://github.com/%s/commits' "$repo"
  else
    printf 'https://github.com/%s/releases/tag/%s' "$repo" "$version"
  fi
}

report() {
  local site=$1 variables=$2 dir=$3 kind name module current latest where link
  local lines=""
  while IFS=$'\t' read -r kind name module current; do
    case "$kind" in
      caddy)
        latest="$(json_field tag_name "$dir/caddy.json")"
        where="\`caddy_version\` in \`infra/ansible/site.yml\`"
        link="https://github.com/caddyserver/caddy/releases/tag/$latest"
        name=Caddy
        ;;
      xcaddy)
        latest="$(json_field tag_name "$dir/xcaddy.json")"
        where="\`caddy_xcaddy_version\` in \`infra/ansible/site.yml\`"
        link="https://github.com/caddyserver/xcaddy/releases/tag/$latest"
        name=xcaddy
        ;;
      plugin)
        latest="$(json_field Version "$dir/plugin-$name.json")"
        where="\`caddy_dns_plugins\` in \`infra/ansible/site.yml\`"
        link="$(plugin_link "$module" "$latest")"
        name="caddy-dns $name"
        ;;
      image)
        latest="$(latest_image "$dir/debian.html")"
        where="\`base_image_url\` in \`infra/tofu/modules/platform-vm/variables.tf\`"
        link="https://cloud.debian.org/images/cloud/trixie/$latest/"
        name='Debian cloud image'
        ;;
    esac
    if behind "$current" "$latest"; then
      lines+="- **$name** ($where): pinned $current, latest $latest. [Release notes]($link)"$'\n'
    fi
  done < <(pins "$site" "$variables")
  [[ -n "$lines" ]] || return 0
  cat <<BODY
These hand-pinned components are behind upstream. A monthly workflow rewrites this list; it only reports and never edits a pin.

$lines
A Caddy bump is a hand-made pull request that changes the version and the \`.deb\` SHA-512. A Debian image bump also changes \`base_image_sha512\`.
BODY
}

# Needs gh, with GH_TOKEN and GH_REPO set. An empty BODY_FILE means every pin
# is current, so an open issue is closed rather than left with a stale list.
sync() {
  local body=$1 title="Hand-pinned components behind upstream" number
  number="$(gh issue list --state open --label dependencies --limit 100 --json number,title \
    --jq "map(select(.title == \"$title\")) | .[0].number // empty")"
  if [[ -s "$body" ]]; then
    if [[ -n "$number" ]]; then
      gh issue edit "$number" --body-file "$body"
    else
      gh issue create --title "$title" --label dependencies --body-file "$body"
    fi
  elif [[ -n "$number" ]]; then
    gh issue close "$number" --comment "Every hand-pinned component is current."
  else
    echo "Every hand-pinned component is current."
  fi
}

case "${1:-}" in
  pins) [[ $# -eq 3 ]] || die "usage: pins SITE_YML VARIABLES_TF"; pins "$2" "$3" ;;
  fetch) [[ $# -eq 4 ]] || die "usage: fetch SITE_YML VARIABLES_TF DIR"; fetch "$2" "$3" "$4" ;;
  report) [[ $# -eq 4 ]] || die "usage: report SITE_YML VARIABLES_TF DIR"; report "$2" "$3" "$4" ;;
  sync) [[ $# -eq 2 ]] || die "usage: sync BODY_FILE"; sync "$2" ;;
  *) die "usage: pins | fetch | report | sync" ;;
esac
