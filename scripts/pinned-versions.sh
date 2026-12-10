#!/usr/bin/env bash
# Reports hand-pinned components that are behind upstream (SPEC.md section 24).
# Dependabot covers GitHub Actions and npm only, so the Caddy, xcaddy and
# caddy-dns pins, Dex and the distrobuilder commit in the Ansible play, the
# Debian image URL in the OpenTofu module, the Go toolchain pins in the dex and
# caddy role defaults (under roles/ next to SITE_YML), and the bundled Node in
# the package build script are checked here. It only reports; it never edits a pin.
#
# Usage:
#   pinned-versions.sh pins   SITE_YML VARIABLES_TF BUILD_DEB       print each pin as a tab-separated line
#   pinned-versions.sh fetch  SITE_YML VARIABLES_TF BUILD_DEB DIR   save upstream's answers into DIR
#   pinned-versions.sh report SITE_YML VARIABLES_TF BUILD_DEB DIR   print an issue body, or nothing if all are current
#   pinned-versions.sh sync   BODY_FILE                             open, rewrite or close the issue to match BODY_FILE
set -euo pipefail

die() {
  echo "pinned-versions: $*" >&2
  exit 1
}

# One line per pin: kind, name, module ("-" unless a plugin), current version.
pins() {
  local site=$1 variables=$2 build_deb=$3 caddy xcaddy image dex distrobuilder node roles go_dex go_caddy
  roles="$(dirname "$site")/roles"
  caddy="$(sed -nE 's/^ *caddy_version: *([^ #]+).*/\1/p' "$site")"
  xcaddy="$(sed -nE 's/^ *caddy_xcaddy_version: *([^ #]+).*/\1/p' "$site")"
  image="$(sed -nE 's#.*cloud\.debian\.org/images/cloud/trixie/([0-9]{8}-[0-9]+)/.*#\1#p' "$variables")"
  dex="$(sed -nE 's/^ *dex_version: *([^ #]+).*/\1/p' "$site")"
  distrobuilder="$(sed -nE 's/^ *image_builder_distrobuilder_commit: *"?([0-9a-f]{40})"?.*/\1/p' "$site")"
  go_dex="$(sed -nE 's/^dex_go_toolchain: *(go[0-9.]+).*/\1/p' "$roles/dex/defaults/main.yml" 2>/dev/null || true)"
  go_caddy="$(sed -nE 's/^caddy_go_toolchain: *(go[0-9.]+).*/\1/p' "$roles/caddy/defaults/main.yml" 2>/dev/null || true)"
  node="$(sed -nE 's/^NODE_VERSION="([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' "$build_deb")"
  [[ -n "$caddy" ]] || die "no caddy_version in $site"
  [[ -n "$xcaddy" ]] || die "no caddy_xcaddy_version in $site"
  [[ -n "$image" ]] || die "no dated Debian image URL in $variables"
  [[ -n "$dex" ]] || die "no dex_version in $site"
  [[ -n "$distrobuilder" ]] || die "no image_builder_distrobuilder_commit in $site"
  [[ -n "$go_dex" ]] || die "no dex_go_toolchain in $roles/dex/defaults/main.yml"
  [[ -n "$go_caddy" ]] || die "no caddy_go_toolchain in $roles/caddy/defaults/main.yml"
  [[ -n "$node" ]] || die "no NODE_VERSION in $build_deb"
  printf 'caddy\tcaddy\t-\t%s\n' "$caddy"
  printf 'xcaddy\txcaddy\t-\t%s\n' "$xcaddy"
  sed -nE 's/^ *- \{ name: ([^ ,]+), module: ([^ ,]+), version: ([^ ,}]+) \}.*/plugin\t\1\t\2\t\3/p' "$site"
  printf 'image\tdebian\t-\t%s\n' "$image"
  printf 'dex\tdex\t-\t%s\n' "$dex"
  printf 'go\tdex\t-\t%s\n' "$go_dex"
  printf 'go\tcaddy\t-\t%s\n' "$go_caddy"
  printf 'node\tnode\t-\t%s\n' "$node"
  printf 'distrobuilder\tdistrobuilder\t-\t%s\n' "$distrobuilder"
}

fetch() {
  local site=$1 variables=$2 build_deb=$3 dir=$4 kind name module current tag
  mkdir -p "$dir"
  while IFS=$'\t' read -r kind name module current; do
    case "$kind" in
      caddy) gh api repos/caddyserver/caddy/releases/latest >"$dir/caddy.json" ;;
      xcaddy) gh api repos/caddyserver/xcaddy/releases/latest >"$dir/xcaddy.json" ;;
      plugin) curl -fsS --retry 3 "https://proxy.golang.org/$module/@latest" >"$dir/plugin-$name.json" ;;
      image) curl -fsS --retry 3 "https://cloud.debian.org/images/cloud/trixie/" >"$dir/debian.html" ;;
      dex) gh api repos/dexidp/dex/releases/latest >"$dir/dex.json" ;;
      go) curl -fsS --retry 3 "https://go.dev/dl/?mode=json" >"$dir/go.json" ;;
      node) curl -fsS --retry 3 "https://nodejs.org/dist/index.json" >"$dir/node.json" ;;
      distrobuilder)
        gh api repos/lxc/distrobuilder/releases/latest >"$dir/distrobuilder.json"
        tag="$(json_field tag_name "$dir/distrobuilder.json")"
        # Where the pinned commit stands against the latest release tag.
        gh api "repos/lxc/distrobuilder/compare/$tag...$current" >"$dir/distrobuilder-compare.json"
        ;;
    esac
  done < <(pins "$site" "$variables" "$build_deb")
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

# The newest release of MAJOR's line (an entry of the Node release index, such as
# "version":"v24.22.2"); a prerelease has a suffix, so it never matches.
latest_node() {
  local major=$1 file=$2 value
  [[ -s "$file" ]] || die "missing upstream answer $file"
  value="$(grep -oE "\"version\": *\"v$major\.[0-9]+\.[0-9]+\"" "$file" | sed -E 's/.*"v([^"]+)"/\1/' | sort -V | tail -n 1 || true)"
  [[ -n "$value" ]] || die "no Node $major release in $file"
  printf '%s' "$value"
}

# The newest release of CURRENT's minor line from go.dev's stable list (an entry
# such as "version": "go1.27.5"; a line's first release has no patch number, and
# a release candidate has a suffix, so it never matches).
latest_go() {
  local current=$1 file=$2 line value
  [[ -s "$file" ]] || die "missing upstream answer $file"
  line="$(sed -E 's/^go([0-9]+\.[0-9]+).*/\1/' <<<"$current")"
  value="$(grep -oE "\"version\": *\"go${line//./\\.}(\.[0-9]+)?\"" "$file" | sed -E 's/.*"(go[^"]+)"/\1/' | sort -V | tail -n 1 || true)"
  [[ -n "$value" ]] || die "no Go $line release in $file"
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
  local site=$1 variables=$2 build_deb=$3 dir=$4 kind name module current latest where link status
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
      dex)
        latest="$(json_field tag_name "$dir/dex.json")"
        where="\`dex_version\` in \`infra/ansible/site.yml\`"
        link="https://github.com/dexidp/dex/releases/tag/$latest"
        name=Dex
        ;;
      go)
        latest="$(latest_go "$current" "$dir/go.json")"
        where="\`${name}_go_toolchain\` in \`infra/ansible/roles/$name/defaults/main.yml\`"
        link="https://go.dev/doc/devel/release#$latest"
        name="Go for the ${name^} build"
        ;;
      node)
        latest="$(latest_node "${current%%.*}" "$dir/node.json")"
        where="\`NODE_VERSION\` in \`scripts/build-deb.sh\`"
        link="https://nodejs.org/en/blog/release/v$latest"
        name="Node ${current%%.*}"
        ;;
      distrobuilder)
        # Compared with the latest release tag, not every new commit upstream.
        latest="$(json_field tag_name "$dir/distrobuilder.json")"
        status="$(json_field status "$dir/distrobuilder-compare.json")"
        if [[ "$status" == behind || "$status" == diverged ]]; then
          lines+="- **distrobuilder** (\`image_builder_distrobuilder_commit\` in \`infra/ansible/site.yml\`): pinned commit ${current:0:12} does not contain latest release $latest. [Release notes](https://github.com/lxc/distrobuilder/releases/tag/$latest)"$'\n'
        fi
        continue
        ;;
    esac
    if behind "$current" "$latest"; then
      lines+="- **$name** ($where): pinned $current, latest $latest. [Release notes]($link)"$'\n'
    fi
  done < <(pins "$site" "$variables" "$build_deb")
  [[ -n "$lines" ]] || return 0
  cat <<BODY
These hand-pinned components are behind upstream. A monthly workflow rewrites this list; it only reports and never edits a pin.

$lines
A Caddy bump is a hand-made pull request that changes the version and the \`.deb\` SHA-512. A Debian image bump also changes \`base_image_sha512\`. A Dex bump changes \`dex_version\` and \`dex_commit\` together. A Node bump changes \`NODE_VERSION\` and \`NODE_SHA256\` (and \`.nvmrc\` if the major changes). A Go bump changes the toolchain pin in the role's defaults, and the next configuration run rebuilds the binary. A distrobuilder bump moves the pinned commit to the release's commit.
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
  pins) [[ $# -eq 4 ]] || die "usage: pins SITE_YML VARIABLES_TF BUILD_DEB"; pins "$2" "$3" "$4" ;;
  fetch) [[ $# -eq 5 ]] || die "usage: fetch SITE_YML VARIABLES_TF BUILD_DEB DIR"; fetch "$2" "$3" "$4" "$5" ;;
  report) [[ $# -eq 5 ]] || die "usage: report SITE_YML VARIABLES_TF BUILD_DEB DIR"; report "$2" "$3" "$4" "$5" ;;
  sync) [[ $# -eq 2 ]] || die "usage: sync BODY_FILE"; sync "$2" ;;
  *) die "usage: pins | fetch | report | sync" ;;
esac
