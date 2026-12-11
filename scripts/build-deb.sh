#!/usr/bin/env bash
# Build the portikus control-plane Debian package (ADR 0007).
# Prints the package version as the last line of stdout.
# PORTIKUS_VERSION overrides the version; PORTIKUS_ARCHIVE_KEYRING, an
# ASCII-armored public key, replaces the shipped archive key (rehearsals only).
set -euo pipefail

NFPM_VERSION="2.47.0"
NFPM_SHA256="0660ca602b2d2d2ae4781a06c692b3eeb9d437ffea05b831d76e41f4a3188783"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

version="${PORTIKUS_VERSION:-0.1.$(git rev-list --count HEAD)+g$(git rev-parse --short HEAD)}"

# Downloads URL to ARCHIVE unless the file there already has the pinned
# SHA256, then checks it again, so the cached file is re-checked on every run.
fetch_pinned() { # LABEL URL SHA256 ARCHIVE
	local label="$1" url="$2" sha="$3" archive="$4"
	if ! echo "${sha}  ${archive}" | sha256sum -c --status - >/dev/null 2>&1; then
		echo "Downloading ${label}..." >&2
		mkdir -p "$(dirname "$archive")"
		rm -f "$archive"
		curl -fsSL "$url" -o "$archive"
		echo "${sha}  ${archive}" | sha256sum -c - >&2
	fi
}

# Always use the pinned release, never whatever nfpm happens to be on PATH, so
# the package is reproducible.
find_nfpm() {
	local cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/portikus/nfpm/$NFPM_VERSION"
	local tarball="nfpm_${NFPM_VERSION}_Linux_x86_64.tar.gz"
	fetch_pinned "nfpm ${NFPM_VERSION}" \
		"https://github.com/goreleaser/nfpm/releases/download/v${NFPM_VERSION}/${tarball}" \
		"$NFPM_SHA256" "$cache_dir/$tarball"
	# Extracted every run, so the binary always comes from the verified archive.
	tar -xzf "$cache_dir/$tarball" -C "$cache_dir" nfpm
	echo "$cache_dir/nfpm"
}

nfpm_bin="$(find_nfpm)"

# The Node the units run, bundled so the package needs nothing outside Debian
# (docs/SPEC.md section 21.12). Keep the major in step with .nvmrc.
NODE_VERSION="24.24.0"
NODE_SHA256="e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17"

if [ "${NODE_VERSION%%.*}" != "$(tr -d '[:space:]v' < .nvmrc)" ]; then
	echo "NODE_VERSION ${NODE_VERSION} does not match .nvmrc" >&2
	exit 1
fi

# Python Format's language server (docs/SPEC.md section 13.6). The gnu build
# needs only glibc 2.17, which every workspace image has.
RUFF_VERSION="0.16.10"
RUFF_SHA256="9567ff1201e2fb3da31ff04c35587d768c66d6cb42dfa84de474e2bfe360b608"

# The collections setup needs, downloaded at build time so the host never
# fetches them (ADR 0029). Cached by the requirements file's hash.
fetch_collections() {
	local key
	key="$(sha256sum infra/ansible/requirements.yml | cut -c1-16)"
	local cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/portikus/collections/$key"
	if [ ! -f "$cache_dir/.complete" ]; then
		echo "Downloading Ansible collections..." >&2
		rm -rf "$cache_dir"
		mkdir -p "$cache_dir"
		ansible-galaxy collection install -r infra/ansible/requirements.yml \
			-p "$cache_dir" </dev/null >&2
		touch "$cache_dir/.complete"
	fi
	echo "$cache_dir"
}

node_tarball="node-v${NODE_VERSION}-linux-x64.tar.xz"
node_archive="${XDG_CACHE_HOME:-$HOME/.cache}/portikus/node/$node_tarball"
fetch_pinned "Node ${NODE_VERSION}" "https://nodejs.org/dist/v${NODE_VERSION}/${node_tarball}" \
	"$NODE_SHA256" "$node_archive"
ruff_tarball="ruff-x86_64-unknown-linux-gnu.tar.gz"
ruff_archive="${XDG_CACHE_HOME:-$HOME/.cache}/portikus/ruff/$RUFF_VERSION/$ruff_tarball"
fetch_pinned "ruff ${RUFF_VERSION}" "https://github.com/astral-sh/ruff/releases/download/${RUFF_VERSION}/${ruff_tarball}" \
	"$RUFF_SHA256" "$ruff_archive"
collections_dir="$(fetch_collections)"

pnpm install --frozen-lockfile
pnpm exec tsc -b

# The web bundle imports the ui package's theme and fonts from its dist,
# which tsc does not copy, so build the ui package first.
pnpm --filter @portikus/ui build

# Caddy serves this bundle from /usr/lib/portikus/web, and the element
# picker's wrapper from /usr/lib/portikus/preview-frame.
pnpm --filter @portikus/web build
chmod -R u=rwX,go=rX apps/web/dist apps/web/dist-frame

rm -rf dist/deploy dist/deb
pnpm --filter @portikus/api deploy --prod --legacy dist/deploy/api
pnpm --filter @portikus/worker deploy --prod --legacy dist/deploy/worker
pnpm --filter @portikus/workspace-controller deploy --prod --legacy dist/deploy/controller
# Runs inside each workspace container, bind-mounted read-only from
# /usr/lib/portikus/workspace-agent by the Incus workspace profile.
pnpm --filter @portikus/workspace-agent deploy --prod --legacy dist/deploy/workspace-agent
# pnpm deploy rewrites the checkout's install record as production-only, and
# the next pnpm script run here (the smoke test's mock LMS) would then prune
# the dev tools to match it. Reinstalling restores the record; nothing is fetched.
pnpm install --frozen-lockfile

# pnpm deploy copies the whole package directory. Drop what the runtime never
# reads: TypeScript sources, tsconfigs, build caches, and the lockfile copies.
prune_tree() {
	local tree="$1"
	find "$tree" -name '*.tsbuildinfo' -delete
	rm -f "$tree/pnpm-lock.yaml" "$tree/pnpm-workspace.yaml" "$tree/tsconfig.json"
	rm -rf "$tree/src"
	find "$tree" -type d -path '*/@portikus/*' -name src -prune -exec rm -rf {} +
	find "$tree" -type f -path '*/@portikus/*' -name tsconfig.json -delete
	# Some dependencies ship type-test files; nothing at runtime reads .ts.
	find "$tree" -type f -name '*.ts' ! -name '*.d.ts' -delete
	# Never ship local secrets, registry credentials, tests, or source maps.
	find "$tree" -name '.env*' -prune -exec rm -rf {} +
	find "$tree" -type f \( -name '.npmrc' -o -name '*.test.js' \
		-o -name '*.test.d.ts' -o -name '*.js.map' -o -name '*.d.ts.map' \) -delete
	# Test doubles and test helpers, the mock identity provider included, at
	# any depth of our own dist trees (the app's and each @portikus package's),
	# never inside a third-party dependency.
	rm -rf "$tree/dist/security"
	find "$tree" \( -path "$tree/dist/*" -o -path '*/@portikus/*/dist/*' \) \
		! -path '*/@portikus/*/node_modules/*' \
		\( -name 'fake-*' -o -name 'test-support' -o -name 'test-support.*' -o -name 'test-fixtures' \
		-o -name testing -o -name 'testing.*' -o -name 'migrate-testing.*' \) \
		-prune -exec rm -rf {} +
	# The package ships read-only files owned by root.
	chmod -R u=rwX,go=rX "$tree"
}

for name in api worker controller workspace-agent; do
	prune_tree "dist/deploy/$name"
done

# The built-in assistant answers Portikus questions from these guides, which it
# reads from guides/ beside the API's dist/ (docs/SPEC.md section 20.5). A
# missing guide fails the build, and so does a package that lacks one below.
guides=(ADMIN-GUIDE.md OPERATIONS.md INSTALL.md INSTRUCTOR-GUIDE.md)
mkdir -p dist/deploy/api/guides
for guide in "${guides[@]}"; do
	cp "docs/$guide" dist/deploy/api/guides/
done
chmod -R u=rwX,go=rX dist/deploy/api/guides

# systemd inside the container starts the agent through this shim, so the
# unit does not need to know where node lives or how the tree is laid out.
mkdir -p dist/deploy/workspace-agent/bin
cat > dist/deploy/workspace-agent/bin/workspace-agent <<'SHIM'
#!/bin/sh
exec /usr/bin/node /opt/portikus/workspace-agent/dist/index.js
SHIM
chmod 0755 dist/deploy/workspace-agent/bin dist/deploy/workspace-agent/bin/workspace-agent

# The agent looks for ruff here (RUFF_PATH in language-server-table.ts).
tar -xzf "$ruff_archive" -C dist/deploy/workspace-agent/bin --strip-components=1 \
	ruff-x86_64-unknown-linux-gnu/ruff
chmod 0755 dist/deploy/workspace-agent/bin/ruff

# The language servers read these at run time, so pruning must never take
# them: TypeScript's lib .d.ts files, pyright's typeshed stubs, and the
# executables the agent starts.
agent_modules=dist/deploy/workspace-agent/node_modules
for needed in \
	"$agent_modules/.pnpm/@typescript+typescript-linux-x64@"*/node_modules/@typescript/typescript-linux-x64/lib/lib.es5.d.ts \
	"$agent_modules/pyright/dist/typeshed-fallback/stdlib/builtins.pyi"; do
	if [ ! -f "$needed" ]; then
		echo "build-deb: the agent tree lacks $needed" >&2
		exit 1
	fi
done
if [ ! -x dist/deploy/workspace-agent/bin/ruff ]; then
	echo "build-deb: the agent tree's ruff is missing or not executable" >&2
	exit 1
fi
# The agent finds TypeScript's native server the way the package itself does,
# so ask that same lookup inside the deployed tree.
agent_tsc=$(node --input-type=module -e '
	const { default: getExePath } = await import(process.argv[1]);
	console.log(getExePath());
' "$PWD/$agent_modules/typescript/lib/getExePath.js")
case "$agent_tsc" in
"$PWD/$agent_modules/"*) ;;
*)
	echo "build-deb: TypeScript's lookup found $agent_tsc, outside the agent tree" >&2
	exit 1
	;;
esac
if [ ! -x "$agent_tsc" ]; then
	echo "build-deb: $agent_tsc is not executable" >&2
	exit 1
fi

bash scripts/check-agent-tree.sh dist/deploy/workspace-agent

mkdir -p dist/deploy/node
tar -xJf "$node_archive" -C dist/deploy/node --strip-components=1
# Nothing on the server runs npm or npx, and npm's own dependencies are what
# scanners flag in the runtime (SPEC.md 24.12). Corepack stays.
rm -rf dist/deploy/node/lib/node_modules/npm dist/deploy/node/bin/npm dist/deploy/node/bin/npx
chmod -R u=rwX,go=rX dist/deploy/node

# The play, its roles and collections, run by `portikus setup` (ADR 0029).
mkdir -p dist/deploy/ansible
cp -r infra/ansible/site.yml infra/ansible/ansible.cfg infra/ansible/inventory-local.ini \
	infra/ansible/roles dist/deploy/ansible/
cp -r "$collections_dir" dist/deploy/ansible/collections
rm -f dist/deploy/ansible/collections/.complete
# The collections' own test suites are never run on the host.
rm -rf dist/deploy/ansible/collections/ansible_collections/*/*/tests
chmod -R u=rwX,go=rX dist/deploy/ansible

# A rehearsal package trusts a throwaway key instead of the real archive key,
# so upgrades and image checks work against a local repository (install-test.sh).
keyring="${PORTIKUS_ARCHIVE_KEYRING:-packaging/portikus-archive-keyring.asc}"
if [ "$keyring" != packaging/portikus-archive-keyring.asc ]; then
	echo "build-deb: this package trusts $keyring, not the Portikus archive key" >&2
fi
gpg --dearmor < "$keyring" > dist/deploy/portikus-archive-keyring.gpg
# The Claude Code release key, which the image job checks Claude Code's manifest against (SPEC.md 22.4).
gpg --dearmor < packaging/image/claude-code-keyring.asc > dist/deploy/claude-code.gpg

mkdir -p dist/deb
echo "$version" > dist/deb/VERSION
PORTIKUS_VERSION="$version" "$nfpm_bin" package \
	--config packaging/nfpm.yaml \
	--packager deb \
	--target "dist/deb/portikus_${version}_amd64.deb"

# Fail the build if a test-only module reached the package. Only our own code
# is checked: the app trees and the @portikus packages they depend on.
deb="dist/deb/portikus_${version}_amd64.deb"
listing="$(dpkg-deb -c "$deb" | awk '{ print $6 }')"
ours="$({
	grep -v 'node_modules/' <<<"$listing"
	grep 'node_modules/@portikus/' <<<"$listing" | grep -v 'node_modules/@portikus/[^/]*/node_modules/'
} || true)"
test_only='/dist/(.*/)?(fake-|test-support(/|\.|$)|test-fixtures(/|$)|migrate-testing\.|testing(/|\.|$))|/dist/security(/|$)|\.test\.(js|d\.ts)$'
found="$(grep -E "$test_only" <<<"$ours" || true)"
if [ -n "$found" ]; then
	echo "Test-only files are in the package:" >&2
	echo "$found" >&2
	exit 1
fi

for guide in "${guides[@]}"; do
	if ! grep -qxF "./usr/lib/portikus/api/guides/$guide" <<<"$listing"; then
		echo "The package lacks the assistant's guide $guide" >&2
		exit 1
	fi
done

# npm left out of the bundled Node must stay out (SPEC.md 24.12).
npm_files="$(grep -E '^\./usr/lib/portikus/node/(lib/node_modules/npm(/|$)|bin/(npm|npx)$)' <<<"$listing" || true)"
if [ -n "$npm_files" ]; then
	echo "npm is in the package's Node:" >&2
	echo "$npm_files" | head -5 >&2
	exit 1
fi

# The mock LMS signs launches as anyone, so it must never reach the VM
# (ADR 0025). Nothing depends on it; this proves it.
mock_lms="$(grep -E 'mock-lms' <<<"$listing" || true)"
if [ -n "$mock_lms" ]; then
	echo "The mock LMS is in the package:" >&2
	echo "$mock_lms" >&2
	exit 1
fi

# Dex password hashes live only in the users file and the VM's rendered Dex
# config (docs/adr/0023). Fail if anything in the package holds one.
unpacked="$(mktemp -d)"
trap 'rm -rf "$unpacked"' EXIT
dpkg-deb -x "$deb" "$unpacked"
# shellcheck disable=SC2016 # a literal pattern, not an expansion
leaked="$(grep -rlE 'staticPasswords|\$2[aby]\$[0-9]{2}\$' "$unpacked" || true)"
if [ -n "$leaked" ]; then
	echo "Files in the package hold Dex users or a bcrypt hash:" >&2
	echo "${leaked//$unpacked/}" >&2
	exit 1
fi

echo "$version"
