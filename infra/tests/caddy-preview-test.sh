#!/usr/bin/env bash
# Tests the preview virtual host in the Caddy role's template
# (docs/BROWSER-HANDLING.md sections 7.1, 8, 10, 12, 13, 14, 16.2 and 16.5).
#
# It renders infra/ansible/roles/caddy/templates/Caddyfile.j2 with the
# pilot's variables and asserts the properties the preview edge and the
# sign-in provider routes depend on.
# Needs no VM.  When a caddy binary is found (on PATH, or named by CADDY),
# the rendered file is also run through `caddy validate`, and a live Caddy
# on loopback proxies to stand-in plain and TLS upstreams (ADR 0041).
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

caddy_bin="${CADDY:-$(command -v caddy || true)}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEMPLATE="${REPO_ROOT}/infra/ansible/roles/caddy/templates/Caddyfile.j2"
SITE_YML="${REPO_ROOT}/infra/ansible/site.yml"

PUBLIC_HOST="portikus.192.0.2.10.nip.io"
PREVIEW_SUFFIX="preview.${PUBLIC_HOST}"
PUBLIC_PORT=8443
API_PORT=3000
CHALLENGE_PORT=8796
ADMIN_SOCKET=/var/lib/caddy/admin.sock
CADDY_DEFAULTS="${REPO_ROOT}/infra/ansible/roles/caddy/defaults/main.yml"
# The role's own defaults, so the static checks pin what an install gets.
MAX_BODY="$(sed -n 's/^caddy_preview_max_body: *//p' "${CADDY_DEFAULTS}")"
HEADER_TIMEOUT="$(sed -n 's/^caddy_preview_response_header_timeout: *//p' "${CADDY_DEFAULTS}")"
# The live Caddy runs with a small body cap and a short deadline, so the
# checks need no large upload and no long wait.
LIVE_MAX_BODY=1MB
LIVE_HEADER_TIMEOUT=1s

# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"

# has LABEL PATTERN FILE — the file contains a line matching PATTERN.
has() {
  if grep -qE -- "$2" "$3"; then ok "$1"; else bad "$1"; fi
}

# lacks LABEL PATTERN FILE — no directive of the file matches PATTERN.
# Comments are skipped: they are allowed to name what is deliberately absent.
lacks() {
  if grep -vE '^[[:space:]]*#' "$3" | grep -qE -- "$2"; then bad "$1"; else ok "$1"; fi
}

# count_is LABEL N PATTERN FILE — exactly N lines of the file match PATTERN.
count_is() {
  if [ "$(grep -cE -- "$3" "$4")" = "$2" ]; then ok "$1"; else bad "$1"; fi
}

# Caddy's `*` in a site address matches exactly one DNS label.  So a host is
# covered by *.<suffix> when dropping its first label leaves the suffix.
# This is the rule site.yml asserts before any role runs.
covered_by_wildcard() { # HOST SUFFIX
  [ "${1#*.}" = "$2" ]
}

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

command -v ansible >/dev/null || {
  echo "error: ansible is needed to render the template (docs/WORKFLOW.md)" >&2
  exit 1
}

# render DEST [ARGS...] — the template as site.yml would render it, with
# any further -e settings.
render() {
  ansible localhost -c local -m ansible.builtin.template \
    -a "src=${TEMPLATE} dest=${1} mode=0644" \
    -e "portikus_public_host=${PUBLIC_HOST}" \
    -e "portikus_preview_suffix=${PREVIEW_SUFFIX}" \
    -e "portikus_public_port=${PUBLIC_PORT}" \
    -e "portikus_api_port=${API_PORT}" \
    -e "caddy_admin_socket=${ADMIN_SOCKET}" \
    -e "dex_port=5556" \
    -e "caddy_preview_max_body=${MAX_BODY}" \
    -e "caddy_preview_response_header_timeout=${HEADER_TIMEOUT}" \
    -e "caddy_certificate_dir=${work}/certificate" \
    -e "caddy_challenge_port=${CHALLENGE_PORT}" "${@:2}" >"${work}/render.log" 2>&1 || {
    echo "error: rendering ${TEMPLATE} failed" >&2
    cat "${work}/render.log" >&2
    exit 1
  }
}

# The Caddyfile imports the snippet the root job writes, so caddy validate
# needs one: the internal authority's, as packaging/certificate's tests pin it.
mkdir -p "${work}/certificate"
cat >"${work}/certificate/tls.caddy" <<'EOF'
(portikus_tls_global) {
}
(portikus_tls_site) {
	tls internal
}
(portikus_tls_preview) {
	tls internal
}
EOF

rendered="${work}/Caddyfile"
render "${rendered}"

# Split the rendered file into the application block and the preview block,
# so each set of assertions can only see its own virtual host.  The snippets
# at the top of the file count as preview: only the preview host imports
# them, which an assertion on the application block below checks.
awk -v out="${work}" '
  /^\(portikus_/ { block = out "/preview" ; inblock = 1 }
  /^https:\/\/\*\./ { block = out "/preview" ; inblock = 1 }
  /^https:\/\/clear\./ { block = out "/clearing" ; inblock = 1 }
  /^https:\/\/[^*c]/ { block = out "/app"     ; inblock = 1 }
  inblock { print > block }
  /^}$/ { inblock = 0 }
' "${rendered}"

app="${work}/app"
preview="${work}/preview"
clearing="${work}/clearing"

# The element picker's wrapper page (ADR 0084) is Portikus's own
# page with its own framing policy; everything else on the preview host is
# the student application's and must carry none.
frame="${work}/frame"
preview_app="${work}/preview-app"
awk '/^\thandle \/__portikus\/frame\/\* \{$/ { f = 1 } f { print } f && /^\t\}$/ { f = 0 }' "${preview}" > "${frame}"
awk '/^\thandle \/__portikus\/frame\/\* \{$/ { f = 1 } !f { print } f && /^\t\}$/ { f = 0 }' "${preview}" > "${preview_app}"

for f in "${app}" "${preview}" "${clearing}" "${frame}" "${preview_app}"; do
  [ -s "${f}" ] || { echo "error: no $(basename "${f}") virtual host in the rendered file" >&2; exit 1; }
done

echo "--- The wildcard cannot serve the application host ---"

if covered_by_wildcard "${PUBLIC_HOST}" "${PREVIEW_SUFFIX}"; then
  bad "the default preview suffix does not cover the application host"
else
  ok "the default preview suffix does not cover the application host"
fi

# The rule itself, over the cases that matter: the parent domain and the
# application host's own name are both rejected, a dedicated child is not.
if covered_by_wildcard "${PUBLIC_HOST}" "192.0.2.10.nip.io"; then
  ok "a parent-domain suffix is recognised as covering the application host"
else
  bad "a parent-domain suffix is recognised as covering the application host"
fi

has "site.yml refuses a preview suffix equal to the application host" \
  'portikus_preview_suffix != portikus_public_host' "${SITE_YML}"
has "site.yml refuses a preview suffix whose wildcard covers the application host" \
  "portikus_public_host\.split\('\.', 1\) \| last != portikus_preview_suffix" "${SITE_YML}"

echo "--- The admin interface ---"

# Loopback port 2019 is open to every local account; the socket is not.
has "the admin interface is a socket only its owner may open" \
  "^[[:space:]]+admin unix/${ADMIN_SOCKET}\\|0600$" "${rendered}"
if [ "$(grep -cE '^[[:space:]]*admin ' "${rendered}")" = 1 ]; then
  ok "no other admin address is set"
else
  bad "no other admin address is set"
fi

has "the preview virtual host is the wildcard on the public port" \
  "^https://\*\.${PREVIEW_SUFFIX}:${PUBLIC_PORT} \{$" "${rendered}"
has "the application virtual host keeps its own exact name" \
  "^https://${PUBLIC_HOST}:${PUBLIC_PORT} \{$" "${rendered}"

echo ""
echo "--- Preview virtual host ---"

has "the preview host takes its certificate from the preview snippet" \
  '^[[:space:]]+import portikus_tls_preview$' "${preview}"
lacks "the preview host has no certificate of Ansible's own" '^[[:space:]]+tls [^{]' "${preview}"
has "the pre-flight nonce is answered by the API before any authorization" \
  'handle /\.well-known/portikus-preflight/\* \{' "${preview}"
lacks "no compression on preview responses" 'encode gzip' "${preview}"
lacks "no frame-ancestors policy of our own on preview" 'frame-ancestors' "${preview_app}"
has "Caddy's Server banner is removed" '^[[:space:]]+-Server$' "${preview}"

has "bootstrap is answered by the API" \
  "handle /__portikus/bootstrap \{" "${preview}"
has "reset preview data is answered by the API" \
  "handle /__portikus/reset \{" "${preview}"
lacks "a preview host no longer answers clear-cookies; it moved to the clearing host" \
  'clear-cookies' "${preview}"
has "any other reserved path is a 404 from Caddy" \
  "handle /__portikus/\* \{" "${preview}"
has "the reserved-path 404 needs no API call" '^[[:space:]]+respond 404$' "${preview}"
has "the ping path is answered by Caddy itself" \
  'handle /__portikus/ping \{' "${preview}"
has "the ping answer is a fixed ok" '^[[:space:]]+respond "ok" 200$' "${preview}"
ping_line="$(grep -n 'handle /__portikus/ping' "${preview}" | head -1 | cut -d: -f1)"
ping_boot_line="$(grep -n 'handle /__portikus/bootstrap' "${preview}" | head -1 | cut -d: -f1)"
if [ -n "${ping_line}" ] && [ -n "${ping_boot_line}" ] && [ "${ping_line}" -lt "${ping_boot_line}" ]; then
  ok "the ping path is matched with the reserved paths, before any proxying"
else
  bad "the ping path is matched with the reserved paths, before any proxying"
fi

has "a client-supplied upstream header is deleted" \
  '^[[:space:]]+request_header -X-Portikus-Upstream$' "${preview}"
for h in For Proto Host Method Uri; do
  has "a client-supplied X-Forwarded-${h} is deleted" \
    "^[[:space:]]+request_header -X-Forwarded-${h}\$" "${preview}"
done

# The API decides which preview host a request is for from X-Forwarded-Host,
# so the routes that only talk to the API must throw the client's copy
# away as well.  Each of the five routes imports the same snippet.
has "the forwarded headers are forgotten in one place" \
  '^\(portikus_forget_forwarded\) \{$' "${preview}"
if [ "$(grep -c 'import portikus_forget_forwarded' "${preview}")" = "4" ]; then
  ok "bootstrap, reset, the pre-flight nonce and the application path all forget them"
else
  bad "bootstrap, reset, the pre-flight nonce and the application path all forget them"
fi
if [ "$(grep -c 'import portikus_forget_forwarded' "${clearing}")" = "1" ]; then
  ok "the clearing host's one API route forgets them too"
else
  bad "the clearing host's one API route forgets them too"
fi
for h in Upgrade Relay; do
  has "a client-supplied X-Portikus-${h} is deleted" \
    "^[[:space:]]+request_header -X-Portikus-${h}\$" "${preview}"
done

has "every request is authorized by the API" \
  "forward_auth 127\.0\.0\.1:${API_PORT} \{" "${preview}"
has "the authorization subrequest asks /preview/authorize" '^[[:space:]]+uri /preview/authorize$' "${preview}"
has "the upstream, its scheme and the relay are copied off the authorization response" \
  '^[[:space:]]+copy_headers X-Portikus-Upstream X-Portikus-Upstream-Scheme X-Portikus-Relay$' "${preview}"
# Nothing routes on who is looking any more: every viewer goes to a relay.
if grep -q 'X-Portikus-Viewer' "${TEMPLATE}"; then
  bad "the template never names a viewer header, not even in a comment"
else
  ok "the template never names a viewer header, not even in a comment"
fi
has "the application never sees the relay header" \
  '^[[:space:]]+header_up -X-Portikus-Relay$' "${preview}"
has "a client-supplied upstream scheme header is deleted" \
  '^[[:space:]]+request_header -X-Portikus-Upstream-Scheme$' "${preview}"
has "the application never sees the upstream scheme header" \
  '^[[:space:]]+header_up -X-Portikus-Upstream-Scheme$' "${preview}"
has "only an https answer selects the TLS proxy" \
  '^[[:space:]]+@portikus_tls_upstream header X-Portikus-Upstream-Scheme https$' "${preview}"
has "the TLS proxy is chosen by the scheme answer" \
  '^[[:space:]]+reverse_proxy @portikus_tls_upstream \{$' "${preview}"
# Every preview request goes to the API's relay, which counts and cuts open
# connections (SPEC 24.7); nothing dials the workspace directly.
count_is "there are exactly two preview proxies, plain and TLS" 2 \
  '^[[:space:]]+reverse_proxy (@portikus_tls_upstream )?\{$' "${preview}"
count_is "both preview proxies dial the authorized relay's address and port" 2 \
  '^[[:space:]]+dynamic a \{portikus_relay_host\} \{portikus_relay_port\} \{$' "${preview}"
lacks "no preview proxy dials the workspace's address directly" \
  'dynamic a \{portikus_upstream_host\}' "${preview}"
count_is "every lookup takes the literal IPv4 address and nothing else" 2 '^[[:space:]]+versions ipv4$' "${preview}"
has "the upstream's address and port come only from the authorization answer" \
  '^[[:space:]]+map \{http\.request\.header\.X-Portikus-Upstream\} \{portikus_upstream_host\} \{portikus_upstream_port\} \{$' "${preview}"
has "the relay's address and port come only from the authorization answer, on loopback only" \
  '^[[:space:]]+~\^\(127\\\.0\\\.0\\\.1\):\(\[0-9\]\{1,5\}\)\$ "\$\{1\}" "\$\{2\}"$' "${preview}"
has "an answer with no loopback relay is matched" \
  '^[[:space:]]+@portikus_without_relay not header_regexp X-Portikus-Relay \^127\\\.0\\\.0\\\.1:\[0-9\]\{1,5\}\$$' "${preview}"
has "an answer with no loopback relay is a 502" '^[[:space:]]+respond @portikus_without_relay 502$' "${preview}"
# The refusal has to come before both proxies, or a request would fall
# through to one of them with no relay to dial.
no_relay_line="$(grep -n 'respond @portikus_without_relay 502' "${preview}" | head -1 | cut -d: -f1)"
first_proxy_line="$(grep -nE '^[[:space:]]+reverse_proxy (@portikus_tls_upstream )?\{$' "${preview}" | head -1 | cut -d: -f1)"
if [ -n "${no_relay_line}" ] && [ -n "${first_proxy_line}" ] && [ "${no_relay_line}" -lt "${first_proxy_line}" ]; then
  ok "the no-relay 502 comes before both proxies"
else
  bad "the no-relay 502 comes before both proxies"
fi
has "the TLS server name across the relay is the workspace's" \
  '^[[:space:]]+tls_server_name \{portikus_upstream_host\}$' "${preview}"
# The connection limits live in the API's relay, not in Caddy (SPEC 24.7).
lacks "Caddy keeps no stream count of its own" 'unhealthy_request_count' "${preview}"
if grep -q 'caddy_preview_stream_limit' "${CADDY_DEFAULTS}"; then
  bad "the role defaults hold no stream limit"
else
  ok "the role defaults hold no stream limit"
fi
# Certificate checks are off for the student's hop and nowhere else.
if [ "$(grep -cE '^[[:space:]]+tls_insecure_skip_verify$' "${rendered}")" = "1" ] &&
  [ "$(grep -cE '^[[:space:]]+tls_insecure_skip_verify$' "${preview}")" = "1" ]; then
  ok "certificate checks are skipped only on the TLS preview hop"
else
  bad "certificate checks are skipped only on the TLS preview hop"
fi
if [ "$(grep -c 'import portikus_preview_proxy_rules' "${preview}")" = "2" ]; then
  ok "the plain and TLS proxies share one set of header rules"
else
  bad "the plain and TLS proxies share one set of header rules"
fi
has "the authorization subrequest is a plain request, not an upgrade" \
  '^[[:space:]]+header_up -Upgrade$' "${preview}"
lacks "no preview proxy dials a header directly" 'reverse_proxy .*\{http\.request\.header' "${preview}"

has "preview access logs drop the query string" \
  'request>uri regexp' "${preview}"
has "preview access logs drop every request header" \
  '^[[:space:]]+request>headers delete$' "${preview}"
has "preview access logs drop every response header" \
  '^[[:space:]]+resp_headers delete$' "${preview}"
# Caddy's error loggers write to the default log, which no site's log block
# reaches, so the default log has its own filter (BROWSER-HANDLING 16.5).
global="${work}/global"
awk '/^\{$/ { on = 1 } on { print } on && /^\}$/ { exit }' "${rendered}" >"${global}"
has "the default log is filtered" '^[[:space:]]+log default \{$' "${global}"
has "the default log drops the query string" '^[[:space:]]+request>uri regexp "\\\?\.\*" ""$' "${global}"
has "the default log drops every request header" '^[[:space:]]+request>headers delete$' "${global}"

echo ""
echo "--- The preview session cookie never reaches the application (16.2) ---"

has "the preview cookie pair is cut out of the Cookie header" \
  'request_header Cookie "\(\^\|;.s\*\)\(__Host-\)\?portikus-preview=\[\^;\]\*" ""' "${preview}"
has "the cookie name must start the header or follow a separator" \
  'request_header Cookie "\(\^\|;' "${preview}"
has "a leading separator left behind is cleaned up" \
  'request_header Cookie "\^.s\*;.s\*" ""' "${preview}"
has "a trailing separator left behind is cleaned up" \
  'request_header Cookie ";.s\*\$" ""' "${preview}"
has "a Cookie header left with nothing in it is deleted" \
  'request_header @portikus_empty_cookie -Cookie' "${preview}"
has "the empty-Cookie matcher is defined on the preview host" \
  '@portikus_empty_cookie header_regexp Cookie \^\$' "${preview}"

# The cut has to happen after the authorization subrequest, which needs the
# cookie, and before the proxy, which must never see it.
authorize_line="$(grep -n 'forward_auth 127' "${preview}" | head -1 | cut -d: -f1)"
cut_line="$(grep -n 'request_header Cookie' "${preview}" | head -1 | cut -d: -f1)"
proxy_line="$(grep -n 'dynamic a {portikus_' "${preview}" | head -1 | cut -d: -f1)"
if [ -n "${authorize_line}" ] && [ -n "${cut_line}" ] && [ -n "${proxy_line}" ] &&
  [ "${authorize_line}" -lt "${cut_line}" ] && [ "${cut_line}" -lt "${proxy_line}" ]; then
  ok "the cookie is cut after the authorization and before the proxy"
else
  bad "the cookie is cut after the authorization and before the proxy"
fi

echo ""
echo "--- The same-origin multi-port bridge (14) ---"

has "the bridge prefix has a route of its own" \
  'handle /__portikus/ports/\* \{' "${preview}"
has "a bridge path the API would refuse is a 404 here first" \
  'respond @portikus_bad_bridge 404' "${preview}"
# Caddy has to accept exactly the shape the API's parser accepts: a port
# with no leading zero, followed by a slash.  A leading zero or a missing
# slash is a 404 at the edge rather than a refusal from the API.
has "only a port with no leading zero, followed by a slash, is a bridge path" \
  'not path_regexp \^/__portikus/ports/\[1-9\]\[0-9\]\*/$' "${preview}"
has "the bridge strips its prefix before the application sees the request" \
  'uri path_regexp \^/__portikus/ports/\[1-9\]\[0-9\]\*/ /' "${preview}"
has "the bridge runs the same authorization step" \
  'import portikus_preview_authorize' "${preview}"
has "a rewritten redirect on the bridge keeps the bridge prefix" \
  'import portikus_preview_proxy "/__portikus/ports/\{portikus_upstream_port\}"' "${preview}"

# The API reads the wanted port out of X-Forwarded-Uri, so the prefix must
# still be on the URI when the authorization subrequest runs.
strip_line="$(grep -n 'uri path_regexp' "${preview}" | head -1 | cut -d: -f1)"
bridge_auth_line="$(grep -n 'import portikus_preview_authorize' "${preview}" | head -1 | cut -d: -f1)"
bridge_proxy_line="$(grep -n 'import portikus_preview_proxy "' "${preview}" | head -1 | cut -d: -f1)"
if [ -n "${strip_line}" ] && [ -n "${bridge_auth_line}" ] && [ -n "${bridge_proxy_line}" ] &&
  [ "${bridge_auth_line}" -lt "${strip_line}" ] && [ "${strip_line}" -lt "${bridge_proxy_line}" ]; then
  ok "the prefix is still on the URI when the API is asked"
else
  bad "the prefix is still on the URI when the API is asked"
fi

echo ""
echo "--- Compatibility rewrites, and nothing wider (13) ---"

has "the workspace address and port are taken from the authorization answer" \
  'map \{http.request.header.X-Portikus-Upstream\} \{portikus_upstream_host\} \{portikus_upstream_port\}' "${preview}"
has "only redirect responses are inspected" \
  '@portikus_redirect status 3xx' "${preview}"
has "a redirect to the same port on localhost is rewritten" \
  'portikus_redirect_origin\} == "localhost:" \+ \{portikus_upstream_port\}' "${preview}"
has "a redirect to the same port on 127.0.0.1 is rewritten" \
  'portikus_redirect_origin\} == "127.0.0.1:" \+ \{portikus_upstream_port\}' "${preview}"
has "a redirect to the same port on the workspace address is rewritten" \
  'portikus_redirect_origin\} == \{portikus_upstream_host\} \+ ":" \+ \{portikus_upstream_port\}' "${preview}"
has "the rewrite points at the preview origin and keeps path and query" \
  'Location "https://\{http.request.hostport\}\{args\[0\]\}\{portikus_redirect_tail\}"' "${preview}"

lacks "no blanket rewrite of the Location header" 'header_down Location' "${preview}"
lacks "no response body is rewritten" '(^|[[:space:]])replace([[:space:]]|$)' "${preview}"
lacks "no CORS header is added for the application" 'Access-Control-Allow' "${preview}"

echo ""
echo "--- Cookies stay on the preview host that set them (SPEC 24.3, 16.2) ---"

# The behaviour itself is proved against a live Caddy further down.
has "every Domain attribute an application sends is removed, whatever its value" \
  '^[[:space:]]+Set-Cookie "\(\?i\);\\s\*domain\\s\*=\[\^;\]\*" ""$' "${preview}"
has "an application cookie named like the Portikus preview cookie is emptied" \
  '^[[:space:]]+Set-Cookie "\(\?i\)\^\\s\*\(__Host-\)\?portikus-preview\\s\*=\.\*\$" ""$' "${preview}"
# A WebSocket upgrade's 101 is answered before header_down rules run, so
# the rewrites must be a deferred header, never a header_down.
lacks "the cookie rewrites are not header_down rules, which skip a 101" 'header_down Set-Cookie' "${preview}"
has "the cookie rewrites are a deferred header" '^[[:space:]]+defer$' "${preview}"
lacks "no Domain is kept for some values only" 'domain=\(localhost' "${preview}"

echo ""
echo "--- Limits and Clear-Site-Data on student traffic (SPEC 24.3, 24.7) ---"

has "the role defaults cap a preview request body at 100 MB" '^caddy_preview_max_body: 100MB$' "${CADDY_DEFAULTS}"
has "the role defaults wait 2 minutes for a preview's response headers" \
  '^caddy_preview_response_header_timeout: 2m$' "${CADDY_DEFAULTS}"
has "a preview request body is capped" "^[[:space:]]+max_size ${MAX_BODY}\$" "${preview}"
if [ "$(grep -cE "^[[:space:]]+response_header_timeout ${HEADER_TIMEOUT}\$" "${preview}")" = 2 ]; then
  ok "the plain and TLS transports give up on an upstream that sends no headers"
else
  bad "the plain and TLS transports give up on an upstream that sends no headers"
fi
# A 101 is answered before header_down rules run, so the removal has to be
# in the deferred block, which covers it.
awk '/^\theader \{$/ { buf = ""; on = 1 } on { buf = buf $0 "\n" } on && /^\t\}$/ { if (buf ~ /defer/) printf "%s", buf; on = 0 }' \
  "${preview}" >"${work}/deferred-block"
has "a student response's Clear-Site-Data is removed in the deferred header block" \
  '^[[:space:]]+-Clear-Site-Data$' "${work}/deferred-block"
lacks "Clear-Site-Data is not removed by a header_down rule, which skips a 101" 'header_down -Clear-Site-Data' "${preview}"

echo ""
echo "--- The wrapper's configuration names the public origin (BROWSER-HANDLING 10) ---"

render "${work}/Caddyfile.443" -e portikus_public_port=443
has "the public origin has no port when the site is on 443" \
  "\"portikusOrigin\":\"https://${PUBLIC_HOST}\"[\\\\]}" "${work}/Caddyfile.443"
has "the public origin names the port when the site is not on 443" \
  "\"portikusOrigin\":\"https://${PUBLIC_HOST}:${PUBLIC_PORT}\"[\\\\]}" "${rendered}"

echo ""
echo "--- Application virtual host is unchanged ---"

has "the control plane still refuses to be framed" "frame-ancestors 'none'" "${app}"
# Voice input in chat records on the main origin; nothing else needs a device.
has "the control plane allows the microphone to itself alone, no camera or location" \
  '^[[:space:]]+Permissions-Policy "camera=\(\), microphone=\(self\), geolocation=\(\)"$' "${app}"
# Not same-origin: the page keeps handles on the preview and linked-account tabs it opens.
has "the control plane is isolated from a page that opened it" \
  '^[[:space:]]+Cross-Origin-Opener-Policy same-origin-allow-popups$' "${app}"

echo ""
echo "--- LTI launch and the Course page (ADR 0025) ---"

# Everything but /lti/* keeps frame-ancestors 'none'; the API sends the
# platforms' own frame-ancestors on /lti/*, and two policies would conflict.
has "only /lti/* is left out of the frame policy" \
  '^[[:space:]]+@not_lti not path /lti/\*$' "${app}"
has "the frame policy is applied through that matcher" \
  "^[[:space:]]+header @not_lti Content-Security-Policy \"frame-ancestors 'none'\"\$" "${app}"
if [ "$(grep -vE '^[[:space:]]*#' "${app}" | grep -c 'frame-ancestors')" = "$(grep -c 'header @not_lti Content-Security-Policy' "${app}")" ]; then
  ok "no frame policy is set without the /lti/* exception"
else
  bad "no frame policy is set without the /lti/* exception"
fi
has "/lti/* reaches the API" '^[[:space:]]+@api path .* /lti/\* ' "${app}"
has "the course list and members reach the API" '^[[:space:]]+@api path .* /courses\* ' "${app}"
has "/mcp reaches the API" '^[[:space:]]+@api path .* /mcp ' "${app}"
has "/openapi.json reaches the API" '^[[:space:]]+@api path .* /openapi\.json ' "${app}"
has "the assistant's REST paths reach the API" '^[[:space:]]+@api path .* /assistant\* ' "${app}"
has "the public price list reaches the API, by its exact path" '^[[:space:]]+@api path .* /pricing ' "${app}"
# The setup code is gone (ADR 0031); /setup is only a page.
lacks "no /setup route reaches the API" 'handle /setup' "${app}"
lacks "the /course pages are not sent to the API" 'handle /course[^s]' "${app}"
# /admin/<tab> is both a page and the API's data, so a stored page could
# answer the next fetch of the same URL with HTML (SPEC.md section 20.1).
app_page="${work}/app_page"
awk '/^[[:space:]]+handle @app_page \{$/ { on = 1 } on { print } on && /^[[:space:]]+}$/ { exit }' "${app}" > "${app_page}"
has "a page that shares its URL with API data is never stored" \
  '^[[:space:]]+header Cache-Control no-store$' "${app_page}"
has "the control plane is still compressed" '^[[:space:]]+encode gzip$' "${app}"
lacks "the control plane has no preview routes" '__portikus' "${app}"
lacks "the control plane does not import the preview steps" 'import portikus_preview' "${app}"

echo ""
echo "--- Sign-in provider routes (docs/adr/0023) ---"

has "Dex is served under /dex on the application host" \
  '^[[:space:]]+handle /dex/\* \{$' "${app}"
has "Dex keeps the /dex prefix and listens on loopback" \
  '^[[:space:]]+reverse_proxy 127\.0\.0\.1:5556( \{)?$' "${app}"
has "only password form posts, local and LDAP, are matched for the throttle" \
  '^[[:space:]]+path /dex/auth/local/login\* /dex/auth/ldap/login\*$' "${app}"
# Caddy matches a path pattern without escapes against the decoded path, so
# POST /dex/auth/loc%61l/login is caught too.  A % in the pattern would switch
# Caddy to matching the raw path and let encoded spellings past.
lacks "the throttle also catches an encoded post such as /dex/auth/loc%61l/login" \
  '^[[:space:]]+path /dex/.*%' "${app}"
has "the throttle matcher is for POST only" '^[[:space:]]+method POST$' "${app}"
# The API counts it per address and per account and passes it on to Dex
# (SPEC.md section 24.13).
has "a password post goes to the API, which relays it to Dex" \
  "^[[:space:]]+reverse_proxy @dex_password_post 127\.0\.0\.1:${API_PORT}( \{)?\$" "${app}"
# Caddy keeps the client's query when the forward_auth URI has none, so a
# client could add ?scope=password to a sign-in start.  Every ask names its scope.
lacks "no throttle ask leaves the client's query in place" \
  '^[[:space:]]+uri /edge/signin-throttle$' "${app}"
# Dex stores every /dex/auth request for ten minutes, so each one is counted
# as a sign-in start and what it can store is capped (security review, 12b).
has "a GET under /dex/auth is matched as a sign-in start" \
  '^[[:space:]]+@dex_signin_start \{$' "${app}"
has "a /dex/auth request asks the throttle as a sign-in start" \
  "forward_auth @dex_signin_start 127\.0\.0\.1:${API_PORT} \{" "${app}"
has "the sign-in start is asked at /edge/signin-throttle?scope=start" \
  '^[[:space:]]+uri /edge/signin-throttle\?scope=start$' "${app}"
# The public callback and token endpoints count against the anonymous limit
# (SPEC.md section 24.13); the API's own code exchange arrives from loopback.
has "the public Dex callback and token are matched for the throttle" \
  '^[[:space:]]+path /dex/callback\* /dex/token$' "${app}"
has "the API's own token exchange, from loopback, is left out" \
  '^[[:space:]]+not client_ip 127\.0\.0\.1/8 ::1$' "${app}"
has "the callback and token ask the throttle" \
  "forward_auth @dex_protocol 127\.0\.0\.1:${API_PORT} \{" "${app}"
has "the callback and token are asked at /edge/signin-throttle?scope=protocol" \
  '^[[:space:]]+uri /edge/signin-throttle\?scope=protocol$' "${app}"
has "a Dex URI longer than 1024 bytes is refused" \
  '^[[:space:]]+@dex_long_uri expression \{http\.request\.uri\}\.size\(\) > 1024$' "${app}"
has "the long-URI refusal is a 414" '^[[:space:]]+respond @dex_long_uri 414$' "${app}"
has "a Dex request body is capped" '^[[:space:]]+max_size 16KB$' "${app}"
# Dex reads an auth request from a POST body too, so /dex/auth takes only GET,
# apart from the password post.
has "/dex/auth takes other methods only for the password post" \
  '^[[:space:]]+not method GET$' "${app}"
has "any other method on /dex/auth is a 405" \
  '^[[:space:]]+respond @dex_auth_other_method 405$' "${app}"
# Dex serves more than Portikus uses; POST /dex/device/code stores 16 KB for five
# minutes with no throttle.  Only the paths the sign-in flow uses get through.
has "Dex paths Portikus does not use are a 404" \
  '^[[:space:]]+respond @dex_unused 404$' "${app}"
dex_allowed="$(grep -E '^[[:space:]]+@dex_unused not path ' "${app}" | head -1)"
for used in '/dex/auth*' /dex/token /dex/userinfo /dex/keys '/dex/.well-known/*' \
  '/dex/static/*' '/dex/theme/*' '/dex/callback*'; do
  case " ${dex_allowed} " in
    *" ${used} "*) ok "the sign-in flow's ${used} is let through" ;;
    *) bad "the sign-in flow's ${used} is let through" ;;
  esac
done
case " ${dex_allowed} " in
  "  "|*device*|*" /dex/* "*) bad "/dex/device/code is not let through" ;;
  *) ok "/dex/device/code is not let through" ;;
esac
line_of() { grep -n -- "$1" "${app}" | head -1 | cut -d: -f1; }
dex_proxy_line="$(line_of 'reverse_proxy 127.0.0.1:5556')"
for step in 'respond @dex_unused' 'respond @dex_long_uri' 'respond @dex_auth_other_method' \
  'max_size 16KB' 'reverse_proxy @dex_password_post' 'forward_auth @dex_signin_start' \
  'forward_auth @dex_protocol'; do
  step_line="$(line_of "${step}")"
  if [ -n "${step_line}" ] && [ -n "${dex_proxy_line}" ] && [ "${step_line}" -lt "${dex_proxy_line}" ]; then
    ok "${step} runs before the request reaches Dex"
  else
    bad "${step} runs before the request reaches Dex"
  fi
done
has "the Dex theme files are served with Cache-Control no-cache" \
  '^[[:space:]]+header @dex_theme Cache-Control no-cache$' "${app}"
lacks "the /edge routes are never proxied on the public site" 'handle /edge' "${rendered}"

# The API trusts any /edge request from loopback, and everything Caddy
# proxies arrives from loopback.  So every route that proxies to the API
# must have a path matcher that cannot cover /edge: this lists the handle
# matcher above each API proxy and compares it with
# the known routes.  A bare `handle {` or a broader prefix fails here.
api_routes() {
  awk -v api="reverse_proxy 127.0.0.1:${API_PORT}" '
    /^\t@[a-z_]+ path / { paths[$1] = $0; sub(/^\t@[a-z_]+ path /, "", paths[$1]) }
    /^\thandle / { m = $0; sub(/^\thandle /, "", m); sub(/ \{$/, "", m); if (m in paths) m = paths[m] }
    index($0, api) { n = split(m, p, " "); for (i = 1; i <= n; i++) print p[i] }
  ' "$1" | sort -u
}
edge_open=0
[ -n "$(api_routes "${rendered}")" ] || { bad "no API route was found in the Caddyfile"; edge_open=1; }
while IFS= read -r m; do
  case "${m}" in
    /auth/\* | /workspaces\* | /admin\* | /lti/\* | /courses\* | /me/\* | /health | /mcp | /openapi.json | \
      /.well-known/portikus-preflight/\* | /__portikus/bootstrap | /__portikus/reset | /__portikus/clear-cookies | /admin/root-shell/ws | \
      /assistant\* | /pricing | /assistant/conversations/\*/socket) ;;
    *)
      bad "the route '${m}' proxies to the API and could cover /edge"
      edge_open=1
      ;;
  esac
done < <(api_routes "${rendered}")
[ "${edge_open}" = 1 ] || ok "every route that proxies to the API has a path that cannot cover /edge"
# A proxy with its own matcher is outside the list above; the only one is
# the Dex password post, whose paths cannot cover /edge.
if [ "$(grep -oE '^[[:space:]]+reverse_proxy @[a-z_]+ 127\.0\.0\.1:'"${API_PORT}"'( \{)?$' "${rendered}" \
  | awk '{ print $2 }' | sort -u)" = "@dex_password_post" ]; then
  ok "the only API proxy with its own matcher is the Dex password post"
else
  bad "the only API proxy with its own matcher is the Dex password post"
fi
# /__portikus/ports/* reaches the API only through forward_auth, whose fixed
# uri replaces the client's path; so does every other forward_auth.
if [ "$(grep -cE '^[[:space:]]+forward_auth .*127\.0\.0\.1:'"${API_PORT}"' \{$' "${rendered}")" = \
  "$(grep -cE '^[[:space:]]+uri /(preview/authorize|edge/signin-throttle\?scope=(password|start|protocol))$' "${rendered}")" ]; then
  ok "every authorization subrequest to the API names its own fixed path"
else
  bad "every authorization subrequest to the API names its own fixed path"
fi

echo ""
echo "--- The API is told which suffix Caddy serves ---"

has "PREVIEW_SUFFIX is written beside PUBLIC_URL" \
  '^PREVIEW_SUFFIX=\{\{ portikus_preview_suffix \}\}$' \
  "${REPO_ROOT}/infra/ansible/roles/portikus/templates/api.env.j2"

echo ""
echo "--- The certificate is the admin page's (docs/SPEC.md section 21.12) ---"

has "the certificate snippet file is imported before the global options" \
  "^import ${work}/certificate/tls\.caddy$" "${rendered}"
if [ "$(grep -nE '^import .*/tls\.caddy$' "${rendered}" | cut -d: -f1)" -lt "$(grep -nE '^\{$' "${rendered}" | head -1 | cut -d: -f1)" ]; then
  ok "the import comes first, so its snippets exist when used"
else
  bad "the import comes first, so its snippets exist when used"
fi
has "the global options take on-demand TLS from the snippet, asking the API on loopback" \
  "^[[:space:]]+import portikus_tls_global http://127\.0\.0\.1:${API_PORT}/edge/certificate-ask$" "${rendered}"
has "the application host takes its certificate from the site snippet" \
  '^[[:space:]]+import portikus_tls_site$' "${app}"
lacks "Ansible renders no tls directive of its own" '^[[:space:]]+tls [^{]' "${rendered}"
lacks "no secret reaches Caddy through its environment" '\{env\.' "${rendered}"
awk '/^\{$/ { on = 1 } on { print } on && /^\}$/ { exit }' "${rendered}" >"${work}/global-block"
has "the global options keep Caddy's internal authority, so its root exists whatever the source" \
  '^[[:space:]]+ca local$' "${work}/global-block"

echo ""
echo "--- Reloads keep WebSockets open ---"

count_is "the API's WebSocket proxies and the preview proxies delay closing streams on a reload" 4 \
  '^[[:space:]]+stream_close_delay 1h$' "${rendered}"
awk '/^\thandle \/workspaces\* \{$/ { on = 1 } on { print } on && /^\t\}$/ { exit }' "${app}" >"${work}/workspaces-block"
has "the /workspaces proxy, which carries every API WebSocket, has the delay" \
  '^[[:space:]]+stream_close_delay 1h$' "${work}/workspaces-block"
awk '/^\thandle @root_shell_ws \{$/ { on = 1 } on { print } on && /^\t\}$/ { exit }' "${app}" >"${work}/root-shell-block"
has "the root-shell proxy has the delay, so a reload does not end a shell" \
  '^[[:space:]]+stream_close_delay 1h$' "${work}/root-shell-block"
if [ "$(awk '/^\thandle @root_shell_ws \{$/ { print NR }' "${app}")" -lt "$(awk '/^\thandle @api \{$/ { print NR }' "${app}")" ]; then
  ok "the root-shell handle comes ahead of @api, which would take it"
else
  bad "the root-shell handle comes ahead of @api, which would take it"
fi
awk '/^\thandle @assistant_ws \{$/ { on = 1 } on { print } on && /^\t\}$/ { exit }' "${app}" >"${work}/assistant-block"
has "the assistant's socket proxy has the delay, so a reload does not cut a conversation" \
  '^[[:space:]]+stream_close_delay 1h$' "${work}/assistant-block"
if [ "$(awk '/^\thandle @assistant_ws \{$/ { print NR }' "${app}")" -lt "$(awk '/^\thandle @api \{$/ { print NR }' "${app}")" ]; then
  ok "the assistant socket handle comes ahead of @api, which would take it"
else
  bad "the assistant socket handle comes ahead of @api, which would take it"
fi
has "the assistant socket is matched by its exact path shape" \
  '^[[:space:]]+@assistant_ws path /assistant/conversations/\*/socket$' "${app}"
has "the preview proxies' shared rules have the delay" \
  '^[[:space:]]+stream_close_delay 1h$' "${preview}"

echo ""
echo "--- Slow clients (SPEC 24.13) ---"

awk '/^\tservers \{$/ { on = 1 } on { print } on && /^\t\}$/ { exit }' "${work}/global-block" >"${work}/servers-block"
has "a client has 10 seconds to send its headers" '^[[:space:]]+read_header 10s$' "${work}/servers-block"
# The largest upload is MAX_UPLOAD_BYTES (50 MiB); 15 minutes fits it at 0.5 Mbit/s.
has "a request body may take 15 minutes, so a large upload is never cut off" \
  '^[[:space:]]+read_body 15m$' "${work}/servers-block"
has "an idle keep-alive connection closes after 2 minutes" '^[[:space:]]+idle 2m$' "${work}/servers-block"
has "request headers are capped at 64 KB" '^[[:space:]]+max_header_size 64KB$' "${work}/servers-block"
# A write timeout would cut long downloads; upgraded WebSockets ignore the rest.
lacks "no write timeout, which would cut a long download" '^[[:space:]]+write ' "${work}/servers-block"
count_is "the limits are set once, for every site" 1 '^[[:space:]]+servers \{$' "${rendered}"

echo ""
echo "--- Framing and content sniffing (SPEC 24.3) ---"

has "older browsers are told the same: no framing outside /lti/*" \
  '^[[:space:]]+header @not_lti X-Frame-Options DENY$' "${app}"
count_is "X-Frame-Options is only ever sent through the /lti/* exception" 1 'X-Frame-Options' "${app}"
lacks "the header policy holds only frame-ancestors; the page's meta policy has the rest" \
  'Content-Security-Policy "[^"]*(script-src|default-src)' "${app}"
has "preview responses are never content-sniffed" '^[[:space:]]+X-Content-Type-Options nosniff$' "${preview}"
lacks "previews carry no frame-ancestors, so the Preview tab can embed them" 'frame-ancestors' "${preview_app}"

echo ""
echo "--- The clearing host (BROWSER-HANDLING 16.4; Epic 84 F8) ---"

has "the clearing host is its own site on the public port, an exact name beside the wildcard" \
  "^https://clear\.${PREVIEW_SUFFIX}:${PUBLIC_PORT} \{\$" "${rendered}"
has "the clearing host takes its certificate from the preview snippet" \
  '^[[:space:]]+import portikus_tls_preview$' "${clearing}"
lacks "the clearing host has no certificate of Ansible's own" '^[[:space:]]+tls [^{]' "${clearing}"
has "clear-cookies is answered by the API" 'handle /__portikus/clear-cookies \{' "${clearing}"
has "clear-cookies takes GET and HEAD only" '^[[:space:]]+@portikus_clear_method not method GET HEAD$' "${clearing}"
has "any other method on clear-cookies is a 404" '^[[:space:]]+respond @portikus_clear_method 404$' "${clearing}"
has "the API proxy comes from the preview host's own shape: forget, then forward" \
  '^[[:space:]]+reverse_proxy 127\.0\.0\.1:'"${API_PORT}"' \{$' "${clearing}"
has "every other path on the clearing host is a 404 from Caddy" '^[[:space:]]+handle \{$' "${clearing}"
has "the clearing host's catch-all is a plain 404" '^[[:space:]]+respond 404$' "${clearing}"
lacks "the clearing host runs no login check" 'forward_auth|portikus_preview_authorize' "${clearing}"
lacks "no student upstream is reachable from the clearing host" \
  'portikus_preview_proxy|X-Portikus-Upstream[^$]|copy_headers|header_up X-Portikus-Upstream' "${clearing}"
lacks "the clearing host adds no student-response policy" 'portikus_preview_proxy_rules|Clear-Site-Data|header_down' "${clearing}"
lacks "the clearing host never deletes the API's Clear-Site-Data" '-Clear-Site-Data' "${clearing}"
lacks "the clearing host serves no files" 'file_server|root \*' "${clearing}"
if [ "$(grep -c 'reverse_proxy' "${clearing}")" = "1" ]; then
  ok "the clearing host has exactly one proxy"
else
  bad "the clearing host has exactly one proxy"
fi
has "the clearing host's log keeps no query string" 'request>uri regexp "\\\?\.\*" ""' "${clearing}"
has "the clearing host's log drops every request header" '^[[:space:]]+request>headers delete$' "${clearing}"
has "the clearing host's log drops every response header" '^[[:space:]]+resp_headers delete$' "${clearing}"

echo ""
echo "--- The element picker's wrapper page (ADR 0084, SPEC 24) ---"
has "the wrapper is answered before the reserved-prefix 404" \
  '__portikus/frame/\*' <(sed -n '1,/handle \/__portikus\/\* {/p' "${preview}")
has "the wrapper without its slash redirects to it" '^[[:space:]]+redir \* /__portikus/frame/ 308$' "${preview}"
has "the wrapper allows GET and HEAD only" '^[[:space:]]+@portikus_frame_method not method GET HEAD$' "${frame}"
has "a request that is not for a frame is refused" '^[[:space:]]+not header Sec-Fetch-Dest iframe$' "${frame}"
has "a wrapper path is told apart from the application's" \
  '^[[:space:]]+~\(\?i\)\^/__portikus/frame/ "yes"$' "${preview}"
has "the wrapper is asked about as / in the login check" '^[[:space:]]+~\^yes\\\?\$ "/"$' "${preview}"
has "the wrapper's query string is kept in the login check" '^[[:space:]]+~\^yes\\\?\(\.\+\)\$ "/\?\$\{1\}"$' "${preview}"
lacks "the wrapper's request is never rewritten" 'rewrite' "${frame}"
has "an unclean reserved path never reaches the application" '^[[:space:]]+respond @portikus_reserved_unclean 404$' "${preview}"
has "the wrapper runs the preview login check" '^[[:space:]]+import portikus_preview_authorize$' "${frame}"
lacks "the wrapper never reaches the student application" 'portikus_preview_proxy|reverse_proxy' "${frame}"
has "the wrapper is served from the package" '^[[:space:]]+root \* /usr/lib/portikus/preview-frame$' "${frame}"
lacks "the wrapper lists no directories" 'browse' "${frame}"
has "only the Portikus origin may frame the wrapper" \
  "frame-ancestors https://${PUBLIC_HOST}:${PUBLIC_PORT}\"\$" "${frame}"
has "the wrapper's policy allows nothing by default" "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none';" "${frame}"
has "the hashed assets are cached for good, by the browser alone" 'Cache-Control "private, max-age=31536000, immutable"' "${frame}"
has "the page itself is never cached stale, by the browser alone" '^[[:space:]]+header @portikus_frame_page Cache-Control "private, no-cache"$' "${frame}"
lacks "previews carry no X-Frame-Options of Portikus's own" 'X-Frame-Options' "${preview}"

echo ""
echo "--- Plain HTTP on port 80 ---"

has "the site and the preview names have a plain HTTP block" \
  "^http://${PUBLIC_HOST}, http://\*\.${PREVIEW_SUFFIX} \{$" "${rendered}"
has "plain HTTP redirects to the public HTTPS port" \
  "^[[:space:]]+redir https://\{host\}:${PUBLIC_PORT}\{uri\} 308$" "${rendered}"
count_is "the pre-flight nonce is answered on the preview names and plain HTTP" 2 \
  'handle /\.well-known/portikus-preflight/\* \{' "${rendered}"
has "the site answers the pre-flight nonce" '^[[:space:]]+@api path .* /\.well-known/portikus-preflight/\*$' "${app}"
awk '/^http:\/\// { on = 1 } on { print } on && /^\}$/ { exit }' "${rendered}" >"${work}/plain-block"
count_is "only plain HTTP passes ACME challenges on" 1 'handle /\.well-known/acme-challenge/\* \{' "${rendered}"
awk '/handle \/\.well-known\/acme-challenge\/\* \{/ { on = 1; next } on && /^\t\}$/ { exit } on { print }' \
  "${work}/plain-block" >"${work}/challenge-block"
has "challenges Caddy did not start go to the certificate job's throwaway Caddy" \
  "^[[:space:]]+reverse_proxy 127\.0\.0\.1:${CHALLENGE_PORT}$" "${work}/challenge-block"
count_is "the challenge route proxies nowhere else" 1 'reverse_proxy' "${work}/challenge-block"
lacks "plain HTTP sends nothing to the API's /edge routes" '/edge' "${work}/plain-block"

if [ -z "${caddy_bin}" ]; then
  echo ""
  echo "SKIP  caddy validate and the live proxy checks: no caddy binary (set CADDY to one)"
else
  echo ""
  if "${caddy_bin}" validate --adapter caddyfile --config "${rendered}" >"${work}/validate.log" 2>&1; then
    ok "caddy validate accepts the configuration"
  else
    bad "caddy validate accepts the configuration"
    cat "${work}/validate.log" >&2
  fi

  echo ""
  echo "--- Live: TLS and plain upstreams behind the preview host (ADR 0041) ---"

  # A stand-in API answers /preview/authorize by the first label of the
  # preview host, as the real API answers from its registry: "tls" names a
  # self-signed HTTPS upstream, "plain" a plain one, "old" a plain one with
  # no scheme header at all.  Each answer names a stand-in relay, a TCP pipe
  # to that upstream, and an upstream address no one can dial, so a request
  # that arrives proves it went through the relay.  Each upstream echoes
  # what it was sent.
  cat >"${work}/stubs.py" <<'PY'
import base64, hashlib, http.server, socket, ssl, sys, threading, time

api_port, plain_port, tls_port, cert, key, seen, challenge_port, dex_port, relay_port, relay_tls_port = sys.argv[1:11]
# The stand-in for the API's anonymous limit: each client's first three
# throttle asks pass, later ones are refused.
ASK_BUDGET = 3
asks = {}
# label -> upstream port, scheme and relay the authorization answer names.
RELAY = "127.0.0.1:" + relay_port
RELAY_TLS = "127.0.0.1:" + relay_tls_port
# The workspace's own name, which does not resolve here: only a relay
# reaches the upstream, and the TLS hop's server name is this.
WORKSPACE_NAME = "ws-test.internal"
UPSTREAMS = {
    "tls": (tls_port, "https", RELAY_TLS), "plain": (plain_port, "http", RELAY),
    "old": (plain_port, None, RELAY),
    "norelay": (plain_port, "http", None), "badrelay": (plain_port, "http", "10.0.0.5:80"),
    "nearrelay": (plain_port, "http", "127.0.0.2:" + relay_port),
}

class Api(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        # Every path the API is sent, for the /edge checks.
        with open(seen, "a") as f:
            f.write(self.path + "\n")
        with open(seen + ".uri", "a") as f:
            f.write(self.headers.get("X-Forwarded-Uri", "") + "\n")
        if self.path.startswith("/preview/authorize"):
            # What the edge tells the API about the request it is asking for.
            with open(seen + ".authz", "a") as f:
                f.write("host=%s upgrade=%s origin=%s uri=%s\n" % (
                    self.headers.get("X-Forwarded-Host", "none"), self.headers.get("X-Portikus-Upgrade", "none"),
                    self.headers.get("Origin", "none"), self.headers.get("X-Forwarded-Uri", "none")))
        if self.path.startswith("/edge/signin-throttle"):
            return self.throttle()
        if self.path.startswith("/__portikus/clear-cookies"):
            # The clearing host's page: the API answers it, and it alone may
            # send the cookies directive.  The log shows what the edge sent.
            with open(seen + ".clear", "a") as f:
                f.write("host=%s xfh=%s path=%s upstream=%s\n" % (
                    self.headers.get("Host", "none"), self.headers.get("X-Forwarded-Host", "none"),
                    self.path, self.headers.get("X-Portikus-Upstream", "none")))
            body = b"api-clear-page"
            self.send_response(200); self.send_header("Clear-Site-Data", '"cookies"')
            self.send_header("Cache-Control", "no-store"); self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Length", str(len(body))); self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
            return
        if self.path.startswith("/__portikus/"):
            # The edge-owned pages: the reset answer carries the one
            # Clear-Site-Data a response may send.
            body = b"api-edge-page"
            self.send_response(200); self.send_header("Clear-Site-Data", '"storage"')
            self.send_header("Content-Length", str(len(body))); self.end_headers()
            self.wfile.write(body); return
        label = self.headers.get("X-Forwarded-Host", "").split("-")[0]
        if label == "deny":
            body = b"api-refused"
            self.send_response(403); self.send_header("Content-Length", str(len(body))); self.end_headers()
            self.wfile.write(body); return
        port, scheme, relay = UPSTREAMS.get(label, (None, None, None))
        if not self.path.startswith("/preview/authorize") or port is None:
            self.send_response(403); self.send_header("Content-Length", "0"); self.end_headers(); return
        self.send_response(200)
        self.send_header("X-Portikus-Upstream", "%s:%s" % (WORKSPACE_NAME, port))
        if scheme:
            self.send_header("x-portikus-upstream-scheme", scheme)
        if relay:
            self.send_header("X-Portikus-Relay", relay)
        self.send_header("Content-Length", "0"); self.end_headers()
    def do_HEAD(self):
        self.do_GET()
    def throttle(self):
        client = self.headers.get("X-Forwarded-For", "")
        with open(seen + ".asks", "a") as f:
            f.write("%s client=%s uri=%s\n" % (self.path, client, self.headers.get("X-Forwarded-Uri", "")))
        asks[client] = asks.get(client, 0) + 1
        if asks[client] <= ASK_BUDGET:
            self.send_response(204); self.end_headers(); return
        body = b"api-throttled"
        self.send_response(429); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass

class Dex(http.server.BaseHTTPRequestHandler):
    """Echoes what reached it, so a test sees whether a request got through whole."""
    def do_POST(self):
        self.do_GET()
    def do_GET(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0") or 0)).decode()
        line = "dex method=%s path=%s body=%s" % (self.command, self.path, body)
        with open(seen + ".dex", "a") as f:
            f.write(line + "\n")
        reply = (line + "\n").encode()
        self.send_response(200); self.send_header("Content-Length", str(len(reply))); self.end_headers()
        self.wfile.write(reply)
    def log_message(self, *a): pass

def upstream(name, port):
    class Up(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def do_POST(self):
            # An upload: the answer counts the body bytes that arrived.
            with open(seen + ".app", "a") as f:
                f.write(self.path + "\n")
            total = 0
            try:
                if "chunked" in self.headers.get("Transfer-Encoding", "").lower():
                    while True:
                        size = int(self.rfile.readline().strip() or b"0", 16)
                        if size == 0:
                            self.rfile.readline(); break
                        total += len(self.rfile.read(size)); self.rfile.readline()
                else:
                    left = int(self.headers.get("Content-Length", "0") or 0)
                    while left:
                        chunk = self.rfile.read(min(65536, left))
                        if not chunk: break
                        total += len(chunk); left -= len(chunk)
                body = ("upstream=%s uploaded=%d\n" % (name, total)).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
                self.wfile.write(body)
            except (OSError, ValueError):
                self.close_connection = True
        def do_GET(self):
            # Every request the application is sent, for the wrapper checks.
            with open(seen + ".app", "a") as f:
                f.write(self.path + "\n")
            if self.headers.get("Upgrade", "").lower() == "websocket":
                return self.websocket()
            if self.path == "/stall":
                # Never answers within a short deadline.
                time.sleep(4)
                body = b"too late"
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    pass
                return
            if self.path == "/sse":
                # The headers come at once, the events over longer than the deadline.
                self.send_response(200); self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close"); self.end_headers()
                try:
                    for i in range(1, 4):
                        self.wfile.write(("data: event-%d\n\n" % i).encode()); self.wfile.flush()
                        time.sleep(0.7)
                except OSError:
                    pass
                self.close_connection = True
                return
            if self.path.startswith("/csd"):
                # An application trying to clear every cookie of the site.
                self.send_response(302 if self.path == "/csd-redirect" else 200)
                if self.path == "/csd-redirect":
                    self.send_header("Location", "http://localhost:%s/landed" % port)
                self.send_header("Clear-Site-Data", '"cookies", "storage"')
                self.send_header("Content-Length", "0"); self.end_headers(); return
            if self.path.startswith("/cc/"):
                # What an application may say to a shared cache.
                self.send_response(200)
                if self.path == "/cc/public":
                    self.send_header("Cache-Control", "public, max-age=60, s-maxage=600")
                if self.path == "/cc/cdn":
                    for h in ("CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Surrogate-Control"):
                        self.send_header(h, "max-age=600")
                self.send_header("Content-Length", "0"); self.end_headers(); return
            if self.path.startswith("/redirect-secret?c="):
                # An application's sign-in redirect elsewhere, carrying a code
                # in its Location and a token in a header of its own.
                secret = self.path.split("=", 1)[1]
                self.send_response(302)
                self.send_header("Location", "https://auth.example.test/callback?code=" + secret)
                self.send_header("X-App-Token", secret)
                self.send_header("Content-Length", "0"); self.end_headers(); return
            if self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "http://localhost:%s/landed" % port)
                self.send_header("Content-Length", "0"); self.end_headers(); return
            if self.path in ("/redirect-query", "/redirect-fragment"):
                # A redirect to the application's own origin with no path.
                tail = "?next=/x" if self.path == "/redirect-query" else "#top"
                self.send_response(302)
                self.send_header("Location", "http://localhost:%s%s" % (port, tail))
                self.send_header("Content-Length", "0"); self.end_headers(); return
            if self.path == "/cookies":
                # Cookies a hostile application tries to share with every
                # other preview host, and to plant as the Portikus session.
                suffix = self.headers.get("Host", "").split(":")[0].split(".", 1)[1]
                parent = suffix.split(".", 1)[1]
                self.send_response(200)
                for cookie in ("tossed=1; Path=/; Domain=" + suffix,
                               "dotted=1; Domain=." + suffix + "; Secure",
                               "shouty=1; DOMAIN = " + parent + " ;Path=/",
                               "twice=1; Domain=" + suffix + ";domain=" + parent + "; HttpOnly",
                               "hostonly=1; Path=/; HttpOnly",
                               "__Host-portikus-preview=planted; Path=/; Secure",
                               "portikus-preview=planted; Path=/",
                               "my-portikus-preview=1; Path=/"):
                    self.send_header("Set-Cookie", cookie)
                self.send_header("Content-Length", "0"); self.end_headers(); return
            body = ("upstream=%s path=%s scheme-header=%s upstream-header=%s cookie=%s relay-header=%s upgrade-header=%s\n" % (
                name, self.path,
                self.headers.get("X-Portikus-Upstream-Scheme", "none"),
                self.headers.get("X-Portikus-Upstream", "none"),
                self.headers.get("Cookie", "none"),
                self.headers.get("X-Portikus-Relay", "none"),
                self.headers.get("X-Portikus-Upgrade", "none"))).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body))); self.end_headers()
            self.wfile.write(body)
        def websocket(self):
            accept = base64.b64encode(hashlib.sha1((self.headers["Sec-WebSocket-Key"] +
                "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
            self.send_response(101)
            # What the application was sent, for the upgrade checks.
            self.send_header("X-Seen-Portikus", "upgrade=%s relay=%s" % (
                self.headers.get("X-Portikus-Upgrade", "none"), self.headers.get("X-Portikus-Relay", "none")))
            if self.path.startswith("/socket-csd"):
                self.send_header("Clear-Site-Data", '"cookies"')
            if self.path.startswith("/socket-cookies"):
                # A dev server's upgrade answer with cookies a hostile
                # application tries to share, and to plant as the session.
                suffix = self.headers.get("X-Forwarded-Host", "").split(":")[0].split(".", 1)[1]
                for cookie in ("tossed=1; Path=/; Domain=" + suffix,
                               "shouty=1; DOMAIN = ." + suffix + " ;Path=/",
                               "hostonly=1; Path=/; HttpOnly",
                               "__Host-portikus-preview=planted; Path=/; Secure",
                               "portikus-preview=planted; Path=/"):
                    self.send_header("Set-Cookie", cookie)
            self.send_header("Upgrade", "websocket"); self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", accept); self.end_headers(); self.wfile.flush()
            head = self.rfile.read(2); length = head[1] & 0x7F
            mask = self.rfile.read(4)
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(length)))
            if self.path.startswith("/socket-late"):
                # Silent for longer than the response-header deadline.
                time.sleep(2)
            reply = (name + ":").encode() + data
            self.wfile.write(bytes([0x81, len(reply)]) + reply); self.wfile.flush()
            self.close_connection = True
        def log_message(self, *a): pass
    return Up

servers = [http.server.ThreadingHTTPServer(("127.0.0.1", int(api_port)), Api),
           http.server.ThreadingHTTPServer(("127.0.0.1", int(plain_port)), upstream("plain", plain_port)),
           http.server.ThreadingHTTPServer(("127.0.0.1", int(tls_port)), upstream("tls", tls_port)),
           http.server.ThreadingHTTPServer(("127.0.0.1", int(dex_port)), Dex),
           http.server.ThreadingHTTPServer(("127.0.0.1", int(challenge_port)), upstream("challenge", challenge_port))]
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(cert, key)

def log_sni(sock, name, context):
    # The name each TLS client asked for, so the relay path can be checked.
    with open(seen + ".sni", "a") as f:
        f.write((name or "none") + "\n")
ctx.sni_callback = log_sni

def pipe(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    for end in (src, dst):
        try:
            end.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

def relay_pipe(listen_port, target_port):
    """The API's relay: bytes in, the same bytes to the workspace, nothing read."""
    srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", int(listen_port))); srv.listen()
    def run():
        while True:
            client, _ = srv.accept()
            # Every connection a relay takes, so a test can tell none arrived.
            with open(seen + ".relay", "a") as f:
                f.write(listen_port + "\n")
            target = socket.create_connection(("127.0.0.1", int(target_port)))
            threading.Thread(target=pipe, args=(client, target), daemon=True).start()
            threading.Thread(target=pipe, args=(target, client), daemon=True).start()
    threading.Thread(target=run, daemon=True).start()
relay_pipe(relay_port, plain_port)
relay_pipe(relay_tls_port, tls_port)
servers[2].socket = ctx.wrap_socket(servers[2].socket, server_side=True)
for s in servers[:-1]:
    threading.Thread(target=s.serve_forever, daemon=True).start()
servers[-1].serve_forever()
PY

  # A WebSocket client: upgrade through Caddy, send one masked text frame,
  # print the echoed frame's text.  With a third argument it asks for that
  # path and prints the upgrade answer's header lines instead, unless
  # WS_ECHO is set; further arguments are extra request header lines.
  cat >"${work}/ws.py" <<'PY'
import os, socket, ssl, sys, time
host, port = sys.argv[1], int(sys.argv[2])
path = sys.argv[3] if len(sys.argv) > 3 else "/socket"
extra = "".join(h + "\r\n" for h in sys.argv[4:])
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
s = ctx.wrap_socket(socket.create_connection(("127.0.0.1", port), timeout=5), server_hostname=host)
s.sendall(("GET %s HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n%s\r\n" % (path, host, port, extra)).encode())
head = b""
while b"\r\n\r\n" not in head:
    chunk = s.recv(1)
    if not chunk: sys.exit("closed before the upgrade answer")
    head += chunk
if not head.startswith(b"HTTP/1.1 101"): sys.exit(head.split(b"\r\n")[0].decode())
if len(sys.argv) > 3 and not os.environ.get("WS_ECHO"):
    print(head.decode().replace("\r", ""), end="")
    sys.exit(0)
mask = os.urandom(4); payload = b"ping"
s.sendall(bytes([0x81, 0x80 | len(payload)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
frame = s.recv(2); print(s.recv(frame[1] & 0x7F).decode())
PY

  # xconnect.py HOST PORT PATH [HEADER...] — a WebSocket opened the HTTP/2
  # way (RFC 8441): a CONNECT carrying :protocol websocket, which Caddy turns
  # into an HTTP/1.1 upgrade on its way to the application.  Standard
  # library only, so it runs wherever the test does.  It prints whether the
  # server offered extended CONNECT, the answer, and the echoed message.
  cat >"${work}/xconnect.py" <<'PY'
import os, socket, ssl, struct, sys
# An RFC 8441 WebSocket over HTTP/2: CONNECT with :protocol websocket, the
# way a browser opens one when the server offers extended CONNECT.
host, port, path = sys.argv[1], int(sys.argv[2]), sys.argv[3]
extra = [h.split(": ", 1) for h in sys.argv[4:]]
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
ctx.set_alpn_protocols(["h2"])
s = ctx.wrap_socket(socket.create_connection(("127.0.0.1", port), timeout=5), server_hostname=host)
if s.selected_alpn_protocol() != "h2": sys.exit("no h2")
def frame(kind, flags, stream, payload=b""):
    return struct.pack(">I", len(payload))[1:] + bytes([kind, flags]) + struct.pack(">I", stream) + payload
def read_frame():
    head = b""
    while len(head) < 9:
        chunk = s.recv(9 - len(head))
        if not chunk: sys.exit("closed")
        head += chunk
    length = int.from_bytes(head[:3], "big"); body = b""
    while len(body) < length:
        chunk = s.recv(length - len(body))
        if not chunk: sys.exit("closed")
        body += chunk
    return head[3], head[4], int.from_bytes(head[5:9], "big") & 0x7FFFFFFF, body
def literal(name, value):
    # HPACK literal without indexing, new name, no Huffman (RFC 7541 6.2.2).
    out = b"\x00"
    for t in (name.encode(), value.encode()):
        assert len(t) < 127
        out += bytes([len(t)]) + t
    return out
s.sendall(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n" + frame(4, 0, 0))
offered = False
while True:
    kind, flags, _, body = read_frame()
    if kind == 4 and not flags & 1:
        for i in range(0, len(body), 6):
            ident, value = struct.unpack(">HI", body[i:i + 6])
            if ident == 8 and value == 1: offered = True
        s.sendall(frame(4, 1, 0))
        break
print("extended-connect=%s" % ("offered" if offered else "not-offered"))
if not offered: sys.exit(0)
fields = [(":method", "CONNECT"), (":protocol", "websocket"), (":scheme", "https"),
          (":path", path), (":authority", "%s:%d" % (host, port)), ("sec-websocket-version", "13")] + extra
s.sendall(frame(1, 4, 1, b"".join(literal(n.lower(), v) for n, v in fields)))
while True:
    kind, flags, stream, body = read_frame()
    if kind == 1 and stream == 1:
        # Caddy's encoder sends 200 as the static table's entry 8; anything
        # else is reported as a refusal without decoding it.
        print("status=%s" % ("200" if body[:1] == b"\x88" else "refused"))
        if body[:1] != b"\x88": sys.exit(0)
        break
    if kind == 3 and stream == 1: print("status=reset"); sys.exit(0)
    if kind == 7: print("status=goaway"); sys.exit(0)
mask = os.urandom(4); payload = b"ping"
ws = bytes([0x81, 0x80 | len(payload)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
s.sendall(frame(0, 0, 1, ws))
got = b""
while len(got) < 2 or len(got) < 2 + (got[1] & 0x7F):
    kind, flags, stream, body = read_frame()
    if kind == 0 and stream == 1: got += body
    if kind == 3 and stream == 1: sys.exit("reset before the echo")
print("echo=%s" % got[2:2 + (got[1] & 0x7F)].decode())
PY

  # All nine sockets stay open until all are chosen: the kernel may hand a just-closed port straight back.
  read -r live_public live_http live_api live_plain live_tls live_challenge live_dex live_relay live_relay_tls < <(python3 -c '
import socket
held = [socket.socket() for _ in range(9)]
for s in held:
    s.bind(("127.0.0.1", 0))
print(*(s.getsockname()[1] for s in held))')

  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
    -keyout "${work}/up.key" -out "${work}/up.crt" >/dev/null 2>&1
  python3 "${work}/stubs.py" "${live_api}" "${live_plain}" "${live_tls}" \
    "${work}/up.crt" "${work}/up.key" "${work}/api-paths" "${live_challenge}" "${live_dex}" "${live_relay}" "${live_relay_tls}" >"${work}/stubs.log" 2>&1 &
  stubs_pid=$!

  ansible localhost -c local -m ansible.builtin.template \
    -a "src=${TEMPLATE} dest=${work}/Caddyfile.live mode=0644" \
    -e "portikus_public_host=${PUBLIC_HOST}" \
    -e "portikus_preview_suffix=${PREVIEW_SUFFIX}" \
    -e "portikus_public_port=${live_public}" \
    -e "portikus_api_port=${live_api}" \
    -e "caddy_admin_socket=${ADMIN_SOCKET}" \
    -e "dex_port=${live_dex}" \
    -e "caddy_preview_max_body=${LIVE_MAX_BODY}" \
    -e "caddy_preview_response_header_timeout=${LIVE_HEADER_TIMEOUT}" \
    -e '{"portikus_trusted_proxies": ["127.0.0.1/32"]}' \
    -e "caddy_certificate_dir=${work}/certificate" \
    -e "caddy_challenge_port=${live_challenge}" >"${work}/render.log" 2>&1
  # Keep the test Caddy's admin, certificates and ports out of the host's
  # own, in the template's one global block.
  mkdir -p "${work}/preview-frame/assets"
  echo "<!doctype html><title>wrapper-index</title>" >"${work}/preview-frame/index.html"
  echo "console.log('wrapper-asset')" >"${work}/preview-frame/assets/app-1234.js"
  awk -v data="${work}/caddy-data" -v port="${live_http}" -v frame_dir="${work}" '
    /^[[:space:]]*admin unix\// {
      printf "\tadmin off\n\tskip_install_trust\n\tstorage file_system %s\n\thttp_port %s\n", data, port
      next
    }
    /^[[:space:]]*root \* \/usr\/lib\/portikus\/preview-frame$/ {
      printf "\t\t\troot * %s/preview-frame\n", frame_dir
      next
    }
    { print }
  ' "${work}/Caddyfile.live" >"${work}/Caddyfile.run"
  # HTTP/3 always offers extended CONNECT; Go's HTTP/2 server offers it only
  # with this setting.  It is on here so the WebSocket-over-CONNECT path can
  # be driven over HTTP/2, which needs no QUIC client.
  GODEBUG=http2xconnect=1 "${caddy_bin}" run --adapter caddyfile --config "${work}/Caddyfile.run" >"${work}/caddy.log" 2>&1 &
  caddy_pid=$!
  trap 'kill "${caddy_pid}" "${stubs_pid}" 2>/dev/null; rm -rf "${work}"' EXIT

  # get LABEL PATH [CURL ARGS...] — a request to a preview host of that label.
  get() {
    local h="$1-5173.${PREVIEW_SUFFIX}" p="$2"
    shift 2
    curl -sk --max-time 5 --resolve "${h}:${live_public}:127.0.0.1" "$@" "https://${h}:${live_public}${p}"
  }
  for _ in $(seq 50); do
    [ "$(get plain / -o /dev/null -w '%{http_code}')" = 200 ] && break
    sleep 0.2
  done

  expect() { # LABEL EXPECTED ACTUAL
    case "$3" in
      *"$2"*) ok "$1" ;;
      *) bad "$1 (got: $3)" ;;
    esac
  }

  expect "an HTTPS upstream with a self-signed certificate is proxied" \
    "upstream=tls path=/page" "$(get tls /page)"
  expect "a plain upstream is still proxied" \
    "upstream=plain path=/page" "$(get plain /page)"
  expect "an answer with no scheme header still goes to the plain upstream" \
    "upstream=plain" "$(get old /)"
  expect "neither the scheme nor the upstream header reaches the application" \
    "scheme-header=none upstream-header=none" "$(get tls /)"
  expect "the bridge path reaches an HTTPS upstream with its prefix stripped" \
    "upstream=tls path=/inner" "$(get tls /__portikus/ports/5174/inner)"
  expect "a redirect over the TLS hop is rewritten to the preview origin" \
    "location: https://tls-5173.${PREVIEW_SUFFIX}:${live_public}/landed" \
    "$(get tls /redirect -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  expect "a redirect with a query and no path is rewritten to the preview origin" \
    "location: https://tls-5173.${PREVIEW_SUFFIX}:${live_public}?next=/x" \
    "$(get tls /redirect-query -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  expect "a redirect with a fragment and no path is rewritten to the preview origin" \
    "location: https://tls-5173.${PREVIEW_SUFFIX}:${live_public}#top" \
    "$(get tls /redirect-fragment -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"

  # A forged header changes nothing: the plain upstream would fail a TLS
  # handshake and the TLS upstream a plain request, so either leak would
  # show up as a 502 instead of the page.
  expect "a client-sent https scheme header does not turn TLS on" \
    "upstream=plain path=/ scheme-header=none" "$(get plain / -H 'X-Portikus-Upstream-Scheme: https')"
  expect "a client-sent https scheme header is ignored when the API sends none" \
    "upstream=plain path=/ scheme-header=none" "$(get old / -H 'X-Portikus-Upstream-Scheme: https')"
  expect "a client-sent http scheme header does not turn TLS off" \
    "upstream=tls path=/ scheme-header=none" "$(get tls / -H 'X-Portikus-Upstream-Scheme: http')"
  expect "a client-sent upstream header does not move the target" \
    "upstream=tls" "$(get tls / -H "X-Portikus-Upstream: 127.0.0.1:${live_plain}")"

  preview_headers="$(get plain / -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  expect "a preview response is marked nosniff" "x-content-type-options: nosniff" "${preview_headers}"
  case "${preview_headers}" in
    *frame-ancestors* | *x-frame-options*) bad "a preview response carries no framing policy of Portikus's own" ;;
    *) ok "a preview response carries no framing policy of Portikus's own" ;;
  esac

  expect "a WebSocket works over the TLS hop" \
    "tls:ping" "$(python3 "${work}/ws.py" "tls-5173.${PREVIEW_SUFFIX}" "${live_public}" 2>&1)"
  expect "a WebSocket still works over the plain hop" \
    "plain:ping" "$(python3 "${work}/ws.py" "plain-5173.${PREVIEW_SUFFIX}" "${live_public}" 2>&1)"

  echo ""
  echo "--- Live: cookies stay on the preview host that set them (SPEC 24.3) ---"

  # What the browser is sent: one Set-Cookie line per cookie, none with a
  # Domain, none named as the Portikus preview cookie.  A dropped cookie
  # leaves an empty Set-Cookie line, which a browser ignores.
  set_cookies="$(get plain /cookies -D - -o /dev/null | tr -d '\r' | grep -i '^set-cookie:' | sed -E 's/^[^:]*: ?//')"
  set_cookie() { # LABEL LINE -- the browser is sent exactly this Set-Cookie value
    if printf '%s\n' "${set_cookies}" | grep -qxF -- "$2"; then ok "$1"; else bad "$1 (got: ${set_cookies})"; fi
  }
  set_cookie "a Domain naming the preview suffix is removed" "tossed=1; Path=/"
  set_cookie "a Domain with a leading dot is removed" "dotted=1; Secure"
  set_cookie "a Domain in capitals, with spaces, naming a parent is removed" "shouty=1;Path=/"
  set_cookie "every Domain attribute in one cookie is removed" "twice=1; HttpOnly"
  set_cookie "a cookie with no Domain is passed on untouched" "hostonly=1; Path=/; HttpOnly"
  set_cookie "a cookie whose name merely ends in the Portikus name is kept" "my-portikus-preview=1; Path=/"
  case "${set_cookies}" in
    *[Dd][Oo][Mm][Aa][Ii][Nn]*) bad "no Set-Cookie reaches the browser with a Domain (got: ${set_cookies})" ;;
    *) ok "no Set-Cookie reaches the browser with a Domain" ;;
  esac
  if printf '%s\n' "${set_cookies}" | grep -qiE '^\s*(__Host-)?portikus-preview\s*='; then
    bad "the application cannot set the Portikus preview cookie (got: ${set_cookies})"
  else
    ok "the application cannot set the Portikus preview cookie"
  fi

  # A WebSocket upgrade is answered with a 101 before the proxy's response
  # rules run, so the same cookies on a 101 must be rewritten too, on the
  # plain path and the bridge path, over the plain and the TLS hop.
  ws_cookie_case() { # LABEL HOST PATH
    local heads
    heads="$(python3 "${work}/ws.py" "$2" "${live_public}" "$3" 2>&1)"
    case "${heads}" in
      "HTTP/1.1 101"*) ok "$1: the upgrade is answered" ;;
      *) bad "$1: the upgrade is answered (got: ${heads})"; return ;;
    esac
    heads="$(printf '%s\n' "${heads}" | grep -i '^set-cookie:' | sed -E 's/^[^:]*: ?//')"
    case "${heads}" in
      *[Dd][Oo][Mm][Aa][Ii][Nn]*) bad "$1: no Set-Cookie on the 101 has a Domain (got: ${heads})" ;;
      *) ok "$1: no Set-Cookie on the 101 has a Domain" ;;
    esac
    if printf '%s\n' "${heads}" | grep -qiE '^\s*(__Host-)?portikus-preview\s*='; then
      bad "$1: the application cannot set the Portikus preview cookie on a 101 (got: ${heads})"
    else
      ok "$1: the application cannot set the Portikus preview cookie on a 101"
    fi
    if printf '%s\n' "${heads}" | grep -qxF 'hostonly=1; Path=/; HttpOnly'; then
      ok "$1: a host-only cookie on the 101 is passed on"
    else
      bad "$1: a host-only cookie on the 101 is passed on (got: ${heads})"
    fi
  }
  ws_cookie_case "a WebSocket upgrade over the plain hop" "plain-5173.${PREVIEW_SUFFIX}" /socket-cookies
  ws_cookie_case "a WebSocket upgrade over the TLS hop" "tls-5173.${PREVIEW_SUFFIX}" /socket-cookies
  ws_cookie_case "a WebSocket upgrade on the bridge path" "plain-5173.${PREVIEW_SUFFIX}" /__portikus/ports/5174/socket-cookies

  # The same through a cookie jar, as a browser keeps one: what plain's
  # application set does not reach the application behind another preview
  # host, and the Portikus session the jar already holds is not replaced.
  jar="${work}/jar"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "plain-5173.${PREVIEW_SUFFIX}" FALSE / TRUE 0 \
    __Host-portikus-preview real-session >"${jar}"
  get plain /cookies -b "${jar}" -c "${jar}" -o /dev/null
  expect "the other preview host is sent none of plain's cookies" \
    "upstream=plain path=/ scheme-header=none upstream-header=none cookie=none" "$(get old / -b "${jar}")"
  expect "plain's own host is sent its host-only cookies back" \
    "tossed=1" "$(get plain / -b "${jar}")"
  if grep -q 'portikus-preview	planted' "${jar}" || ! grep -q '__Host-portikus-preview	real-session' "${jar}"; then
    bad "the Portikus session in the jar is unchanged (jar: $(grep -v '^#' "${jar}" | tr '\t\n' ' |'))"
  else
    ok "the Portikus session in the jar is unchanged"
  fi

  echo ""
  echo "--- Live: the element picker's wrapper page (ADR 0084, SPEC 24) ---"

  # frame_case LABEL WANT-STATUS... -- PREVIEW-LABEL PATH [CURL ARGS...]
  # The status must be one of those wanted, and the application must not
  # have been sent anything.
  frame_case() {
    local label="$1" wants="" got
    shift
    while [ "$1" != "--" ]; do wants="${wants} $1"; shift; done
    shift
    : >"${work}/api-paths.app"
    got="$(get "$@" -o "${work}/frame-body" -w '%{http_code}')"
    case " ${wants} " in
      *" ${got} "*) ok "${label} (${got})" ;;
      *) bad "${label} (got ${got}, wanted${wants})" ;;
    esac
    if [ -s "${work}/api-paths.app" ]; then
      bad "${label}: the application was sent nothing (got: $(tr '\n' ' ' <"${work}/api-paths.app"))"
    else
      ok "${label}: the application was sent nothing"
    fi
  }

  frame_case "a document request for the wrapper is refused" 403 -- \
    plain /__portikus/frame/ -H 'Sec-Fetch-Dest: document'
  frame_case "a POST to the wrapper is refused" 405 -- \
    plain /__portikus/frame/ -X POST -H 'Sec-Fetch-Dest: iframe'
  frame_case "an authorize refusal stops the wrapper" 403 -- \
    deny /__portikus/frame/ -H 'Sec-Fetch-Dest: iframe'
  expect "the refusal carries the API's own page" "api-refused" "$(cat "${work}/frame-body")"
  case "$(cat "${work}/frame-body")" in
    *wrapper-index*) bad "a refusal carries no wrapper page" ;;
    *) ok "a refusal carries no wrapper page" ;;
  esac

  : >"${work}/api-paths.uri"
  frame_case "the wrapper page is served inside a frame" 200 -- \
    plain /__portikus/frame/ -H 'Sec-Fetch-Dest: iframe' -H 'Sec-Fetch-User: ?1'
  expect "the wrapper page is index.html" "wrapper-index" "$(cat "${work}/frame-body")"
  if [ "$(head -1 "${work}/api-paths.uri")" = "/" ]; then ok "the login check sees exactly /"; else bad "the login check sees exactly / (got: $(head -1 "${work}/api-paths.uri"))"; fi
  frame_headers="$(get plain /__portikus/frame/ -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  expect "the wrapper page carries its policy" \
    "content-security-policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://${PUBLIC_HOST}:${live_public}" \
    "${frame_headers}"
  expect "the wrapper page is never cached stale" "cache-control: private, no-cache" "${frame_headers}"
  frame_case "a wrapper asset is served" 200 -- plain /__portikus/frame/assets/app-1234.js
  expect "the asset is the file on disk" "wrapper-asset" "$(cat "${work}/frame-body")"
  expect "a wrapper asset is cached for good" "cache-control: private, max-age=31536000, immutable" \
    "$(get plain /__portikus/frame/assets/app-1234.js -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  for dest in script style document; do
    frame_case "a wrapper asset fetched as ${dest} is served" 200 -- \
      plain /__portikus/frame/assets/app-1234.js -H "Sec-Fetch-Dest: ${dest}"
    expect "a wrapper asset fetched as ${dest} is cached for good" "cache-control: private, max-age=31536000, immutable" \
      "$(get plain /__portikus/frame/assets/app-1234.js -H "Sec-Fetch-Dest: ${dest}" -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  done
  frame_case "the wrapper page fetched as a script is refused" 403 -- \
    plain /__portikus/frame/index.html -H 'Sec-Fetch-Dest: script'
  expect "the wrapper without its slash redirects to it" "location: /__portikus/frame/" \
    "$(get plain /__portikus/frame -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"

  for p in /__portikus/frame/../../etc/passwd /__portikus/frame/%2e%2e%2f%2e%2e%2fetc%2fpasswd \
    /__portikus/frame/%252e%252e%252f%252e%252e%252fetc%252fpasswd /__portikus/frame/assets/%2e%2e/%2e%2e/%2e%2e/etc/passwd; do
    frame_case "${p} stays inside the wrapper's files" 404 200 -- plain "${p}" --path-as-is
    case "$(cat "${work}/frame-body")" in
      *root:* | *upstream=*) bad "${p} does not read a file outside the wrapper" ;;
      *) ok "${p} does not read a file outside the wrapper" ;;
    esac
  done
  # Caddy's path matchers ignore case, so the upper-case spelling is the
  # wrapper route too; either way it is never the application.
  frame_case "an upper-case spelling never reaches the application" 200 404 -- \
    plain /__PORTIKUS/FRAME/ -H 'Sec-Fetch-Dest: iframe'

  # The API trusts any /edge request from loopback, and everything Caddy
  # proxies comes from loopback, so no outside request may reach /edge.
  site() {
    local p="$1"
    shift
    curl -sk --max-time 5 --resolve "${PUBLIC_HOST}:${live_public}:127.0.0.1" "$@" \
      "https://${PUBLIC_HOST}:${live_public}${p}" -o /dev/null
  }
  site_headers="$(site /health -D - | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  expect "the control plane refuses framing by CSP" "content-security-policy: frame-ancestors 'none'" "${site_headers}"
  expect "the control plane refuses framing for older browsers" "x-frame-options: deny" "${site_headers}"
  lti_headers="$(site /lti/launch -D - | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  case "${lti_headers}" in
    *frame-ancestors* | *x-frame-options*) bad "an LTI launch is left to the API's own framing policy" ;;
    *) ok "an LTI launch is left to the API's own framing policy" ;;
  esac

  get plain /edge/certificate-ask?domain=evil.example -o /dev/null
  get plain /workspaces/../edge/certificate-ask?domain=evil.example --path-as-is -o /dev/null
  site /edge/certificate-ask?domain=evil.example
  site /workspaces/../edge/certificate-ask?domain=evil.example --path-as-is
  site /edge/signin-throttle?scope=start
  get plain /.well-known/portikus-preflight/0123abcd -o /dev/null
  if grep -q '/edge' "${work}/api-paths"; then
    bad "no request from outside reaches the API's /edge routes (got: $(grep '/edge' "${work}/api-paths" | head -3 | tr '\n' ' '))"
  else
    ok "no request from outside reaches the API's /edge routes"
  fi
  expect "a preview host sends the pre-flight nonce to the API as it is" \
    "/.well-known/portikus-preflight/0123abcd" "$(cat "${work}/api-paths")"

  # plain URL [CURL ARGS...] — a plain HTTP request to the port-80 block.
  plain() {
    local url="$1"
    shift
    curl -s --max-time 5 --path-as-is "$@" "http://127.0.0.1:${live_http}${url}"
  }
  expect "a site challenge Caddy did not start reaches the throwaway Caddy's port" \
    "upstream=challenge path=/.well-known/acme-challenge/tok-site" \
    "$(plain /.well-known/acme-challenge/tok-site -H "Host: ${PUBLIC_HOST}")"
  expect "a preview challenge reaches the throwaway Caddy's port" \
    "upstream=challenge path=/.well-known/acme-challenge/tok-preview" \
    "$(plain /.well-known/acme-challenge/tok-preview -H "Host: plain-5173.${PREVIEW_SUFFIX}")"
  expect "the /edge routes on plain HTTP only redirect" "308" \
    "$(plain /edge/certificate-ask?domain=evil.example -H "Host: ${PUBLIC_HOST}" -o /dev/null -w '%{http_code}')"
  expect "a path that climbs out of the challenge prefix only redirects" "308" \
    "$(plain /.well-known/acme-challenge/../../edge/certificate-ask -H "Host: ${PUBLIC_HOST}" -o /dev/null -w '%{http_code}')"
  if grep -q '/edge' "${work}/api-paths"; then
    bad "no plain HTTP request reaches the API's /edge routes"
  else
    ok "no plain HTTP request reaches the API's /edge routes"
  fi

  echo ""
  echo "--- Live: the public Dex endpoints count against the anonymous limit (SPEC.md 24.13) ---"

  # These run after the /edge checks above, because the throttle asks they
  # cause are /edge requests too.  The test Caddy trusts loopback as a proxy,
  # so a request naming CF-Connecting-IP comes from that outside client, and
  # one without it is this machine, as the API's own code exchange is.
  # dex PATH CLIENT [CURL ARGS...]; an empty CLIENT is this machine.
  dex() {
    local p="$1" client="$2"
    shift 2
    curl -sk --max-time 5 --resolve "${PUBLIC_HOST}:${live_public}:127.0.0.1" \
      ${client:+-H "CF-Connecting-IP: ${client}"} "$@" "https://${PUBLIC_HOST}:${live_public}${p}"
  }
  token_form='grant_type=authorization_code&code=c1&redirect_uri=x'
  lab=203.0.113.5
  # A sign-in from the lab's address: the start, the upstream connector's
  # callback, and the code exchange, each within the address's budget.
  expect "a sign-in start reaches Dex" "dex method=GET path=/dex/auth?client_id=portikus" \
    "$(dex '/dex/auth?client_id=portikus' "${lab}")"
  expect "a callback within the budget reaches Dex" "dex method=GET path=/dex/callback?code=c1&state=s1" \
    "$(dex '/dex/callback?code=c1&state=s1' "${lab}")"
  expect "the API's own code exchange reaches Dex with its form whole" \
    "dex method=POST path=/dex/token body=${token_form}" "$(dex /dex/token '' --data "${token_form}")"
  expect "a token request within the budget reaches Dex with its form whole" \
    "dex method=POST path=/dex/token body=${token_form}" "$(dex /dex/token "${lab}" --data "${token_form}")"
  # The lab's three asks are spent.
  reached_before="$(wc -l <"${work}/api-paths.dex")"
  expect "a callback past the budget gets the API's 429" "429 api-throttled" \
    "$(dex '/dex/callback?code=c2&state=s2' "${lab}" -w ' %{http_code}' | awk '{ print $NF, $1 }')"
  expect "a token request past the budget gets the API's 429" "429 api-throttled" \
    "$(dex /dex/token "${lab}" --data "${token_form}" -w ' %{http_code}' | awk '{ print $NF, $1 }')"
  expect "a refused request never reaches Dex" "${reached_before}" "$(wc -l <"${work}/api-paths.dex")"
  expect "the API's own code exchange still reaches Dex" \
    "dex method=POST path=/dex/token body=${token_form}" "$(dex /dex/token '' --data "${token_form}")"
  expect "another address's callback still reaches Dex" "dex method=GET path=/dex/callback?code=c3" \
    "$(dex '/dex/callback?code=c3' 203.0.113.6)"
  expect "the callback and token asks name the protocol scope and the request" \
    "/edge/signin-throttle?scope=protocol client=${lab} uri=/dex/token" "$(cat "${work}/api-paths.asks")"
  expect "the sign-in start still asks as a start" \
    "/edge/signin-throttle?scope=start client=${lab} uri=/dex/auth?client_id=portikus" "$(cat "${work}/api-paths.asks")"
  if grep -qE 'client=(127\.|::1)' "${work}/api-paths.asks"; then
    bad "the API's own code exchange is never counted"
  else
    ok "the API's own code exchange is never counted"
  fi

  # What the stand-ins and the edge said, for the checks below.
  # heads LABEL PATH [CURL ARGS...] — the response header lines, as sent.
  heads() { get "$@" -D - -o /dev/null | tr -d '\r'; }
  # header_count NAME TEXT — how many header lines of that name the text holds.
  header_count() { printf '%s\n' "$2" | grep -ciE "^$1:" || true; }
  S="${PREVIEW_SUFFIX}"

  echo ""
  echo "--- Live: the authorization request carries the upgrade and the origin (BROWSER-HANDLING 10) ---"

  : >"${work}/api-paths.authz"
  upgrade_head="$(python3 "${work}/ws.py" "plain-5173.${S}" "${live_public}" /socket \
    "Origin: https://other-5173.${S}:${live_public}" "X-Portikus-Upgrade: forged" 2>&1)"
  expect "the upgrade is answered" "HTTP/1.1 101" "${upgrade_head}"
  expect "authorize is told the request's own Upgrade value" "upgrade=websocket" "$(tail -1 "${work}/api-paths.authz")"
  expect "a forged X-Portikus-Upgrade is replaced, not passed on" "origin=https://other-5173.${S}:${live_public}" \
    "$(tail -1 "${work}/api-paths.authz")"
  case "$(tail -1 "${work}/api-paths.authz")" in
    *forged*) bad "a client copy of X-Portikus-Upgrade never reaches authorize" ;;
    *) ok "a client copy of X-Portikus-Upgrade never reaches authorize" ;;
  esac
  expect "the application never sees X-Portikus-Upgrade on an upgrade" "upgrade=none" \
    "$(printf '%s\n' "${upgrade_head}" | grep -i '^x-seen-portikus:')"

  : >"${work}/api-paths.authz"
  page="$(get plain /page -H 'X-Portikus-Upgrade: websocket')"
  expect "a plain request with a forged X-Portikus-Upgrade asks authorize with none" "upgrade=none" \
    "$(tail -1 "${work}/api-paths.authz")"
  expect "the application never sees X-Portikus-Upgrade on a plain request" "upgrade-header=none" "${page}"

  # A WebSocket over HTTP/2 or HTTP/3 is a CONNECT with :protocol websocket and
  # no Upgrade header, yet Caddy hands it to the application as an HTTP/1.1
  # upgrade, so authorize must be told it is one (SPEC 24.3).
  : >"${work}/api-paths.authz"
  xconnect="$(python3 "${work}/xconnect.py" "plain-5173.${S}" "${live_public}" /socket \
    "Origin: https://other-5173.${S}:${live_public}" "X-Portikus-Upgrade: forged" 2>&1)"
  expect "the preview host offers extended CONNECT over HTTP/2" "extended-connect=offered" "${xconnect}"
  expect "a CONNECT WebSocket is answered" "status=200" "${xconnect}"
  expect "a CONNECT WebSocket reaches the application as an upgrade" "echo=plain:ping" "${xconnect}"
  expect "authorize is told a CONNECT is a WebSocket upgrade" "upgrade=websocket" "$(tail -1 "${work}/api-paths.authz")"
  expect "authorize sees a CONNECT's Origin unchanged" "origin=https://other-5173.${S}:${live_public}" \
    "$(tail -1 "${work}/api-paths.authz")"
  case "$(tail -1 "${work}/api-paths.authz")" in
    *forged*) bad "a client copy of X-Portikus-Upgrade on a CONNECT never reaches authorize" ;;
    *) ok "a client copy of X-Portikus-Upgrade on a CONNECT never reaches authorize" ;;
  esac
  : >"${work}/api-paths.app"
  expect "a CONNECT WebSocket authorize refuses is not opened" "status=refused" \
    "$(python3 "${work}/xconnect.py" "deny-5173.${S}" "${live_public}" /socket 2>&1)"
  if [ -s "${work}/api-paths.app" ]; then
    bad "a refused CONNECT never reaches the application (got: $(tr '\n' ' ' <"${work}/api-paths.app"))"
  else
    ok "a refused CONNECT never reaches the application"
  fi
  : >"${work}/api-paths.authz"
  get plain /page -H "Origin: https://other-5173.${S}:${live_public}" -o /dev/null
  expect "authorize sees a plain request's Origin unchanged" "origin=https://other-5173.${S}:${live_public}" \
    "$(tail -1 "${work}/api-paths.authz")"

  echo ""
  echo "--- Live: every request goes through the relay the answer names (SPEC 24.7, BROWSER-HANDLING 10) ---"

  none_seen() { # LABEL — the application was sent nothing
    if [ -s "${work}/api-paths.app" ]; then
      bad "$1: nothing reached the application (got: $(tr '\n' ' ' <"${work}/api-paths.app"))"
    else
      ok "$1: nothing reached the application"
    fi
  }
  no_relay_dialled() { # LABEL — no relay took a connection
    if [ -s "${work}/api-paths.relay" ]; then
      bad "$1: no relay was dialled (got: $(tr '\n' ' ' <"${work}/api-paths.relay"))"
    else
      ok "$1: no relay was dialled"
    fi
  }
  # The answers name an upstream that does not resolve, so every request
  # that arrives went through a relay; the relays' logs say which.
  expect "a page goes through the relay to the application" "upstream=plain path=/page" "$(get plain /page)"
  if grep -qx "${live_relay}" "${work}/api-paths.relay"; then
    ok "the plain relay took connections"
  else
    bad "the plain relay took connections"
  fi
  expect "the relay header never reaches the application" "relay-header=none" "$(get plain /page)"
  # The relay is a plain TCP pipe, so TLS runs across it, under the workspace's
  # name.  Caddy reuses its connections, so every handshake so far is checked.
  expect "an https application is reached through the relay, in TLS" "upstream=tls path=/page" "$(get tls /page)"
  expect_eq "every TLS handshake across the relay names the workspace, not the relay" "ws-test.internal" \
    "$(sort -u "${work}/api-paths.sni" | tr '\n' ' ' | sed 's/ $//')"
  if grep -qx "${live_relay_tls}" "${work}/api-paths.relay"; then
    ok "the TLS relay took connections"
  else
    bad "the TLS relay took connections"
  fi
  expect "the bridge path reaches an https application through the relay" "upstream=tls path=/inner" \
    "$(get tls /__portikus/ports/5174/inner)"
  expect "the bridge path goes through the relay with the prefix stripped" "upstream=plain path=/inner" \
    "$(get plain /__portikus/ports/5174/inner)"
  expect "a WebSocket echo goes through the relay" "plain:ping" \
    "$(python3 "${work}/ws.py" "plain-5173.${S}" "${live_public}" 2>&1)"
  expect "a WebSocket echo goes through the TLS relay" "tls:ping" \
    "$(python3 "${work}/ws.py" "tls-5173.${S}" "${live_public}" 2>&1)"
  expect "a redirect through the relay is still rewritten from the upstream port" \
    "location: https://plain-5173.${S}:${live_public}/landed" \
    "$(heads plain /redirect | tr '[:upper:]' '[:lower:]')"
  # A client's own relay header is thrown away: sent to the TLS relay, a
  # plain request would fail there.
  expect "a client-sent relay does not move the target" "upstream=plain path=/page" \
    "$(get plain /page -H "X-Portikus-Relay: 127.0.0.1:${live_relay_tls}")"
  # Fail closed: an answer with no relay, or one off loopback, never dials anything.
  for label in norelay badrelay nearrelay; do
    : >"${work}/api-paths.app"
    : >"${work}/api-paths.relay"
    expect "${label}: an answer with no loopback relay gets 502" "502" \
      "$(get "${label}" /page -o /dev/null -w '%{http_code}')"
    none_seen "${label}"
    no_relay_dialled "${label}"
  done
  : >"${work}/api-paths.app"
  : >"${work}/api-paths.relay"
  expect "a client-sent relay does not stand in for a missing one" "502" \
    "$(get norelay /page -H "X-Portikus-Relay: 127.0.0.1:${live_relay}" -o /dev/null -w '%{http_code}')"
  none_seen "a client-sent relay on an answer with none"
  no_relay_dialled "a client-sent relay on an answer with none"
  : >"${work}/api-paths.app"
  : >"${work}/api-paths.relay"
  expect "an upgrade with no relay in the answer gets no WebSocket" "502" \
    "$(python3 "${work}/ws.py" "norelay-5173.${S}" "${live_public}" / 2>&1 | head -1)"
  none_seen "an upgrade with no relay in the answer"
  no_relay_dialled "an upgrade with no relay in the answer"

  echo ""
  echo "--- Live: no student response clears another origin's cookies (SPEC 24.3, BROWSER-HANDLING 16.4) ---"

  # csd_case LABEL VIEWER-LABEL PATH — the application's Clear-Site-Data does not reach the browser.
  csd_case() {
    expect "$1" "clear-site-data-lines=0" "clear-site-data-lines=$(header_count clear-site-data "$(heads "$2" "$3")")"
  }
  csd_case "an ordinary response over the plain hop" plain /csd
  csd_case "an ordinary response over the TLS hop" tls /csd
  csd_case "an ordinary response on the bridge path" plain /__portikus/ports/5174/csd
  csd_case "an ordinary response on the bridge path over the TLS hop" tls /__portikus/ports/5174/csd
  csd_case "a redirect over the plain hop" plain /csd-redirect
  csd_case "a redirect over the TLS hop" tls /csd-redirect
  csd_case "a redirect on the bridge path" plain /__portikus/ports/5174/csd-redirect
  for socket in "plain-5173.${S} /socket-csd" "tls-5173.${S} /socket-csd" "plain-5173.${S} /__portikus/ports/5174/socket-csd"; do
    # shellcheck disable=SC2086  # host and path are two words
    expect "a 101 from ${socket% *} ${socket#* }" "clear-site-data-lines=0" \
      "clear-site-data-lines=$(header_count clear-site-data "$(python3 "${work}/ws.py" ${socket% *} "${live_public}" ${socket#* } 2>&1)")"
  done
  # The edge-owned reset page keeps the one directive a page may send, which
  # clears this preview's own storage and nothing else.
  expect "Reset preview data still sends storage" 'clear-site-data: "storage"' \
    "$(heads plain /__portikus/reset | tr '[:upper:]' '[:lower:]')"

  echo ""
  echo "--- Live: the clearing host (BROWSER-HANDLING 16.4; Epic 84 F8) ---"

  # getc PATH [CURL ARGS...] and headsc — a request to the clearing host.
  clear_host="clear.${S}"
  getc() {
    local p="$1"
    shift
    curl -sk --max-time 5 --resolve "${clear_host}:${live_public}:127.0.0.1" "$@" "https://${clear_host}:${live_public}${p}"
  }
  headsc() { getc "$@" -D - -o /dev/null | tr -d '\r'; }

  : >"${work}/api-paths.app"
  : >"${work}/api-paths.clear"
  clear_h="smoke-5173.${S}"
  clear_body="$(getc "/__portikus/clear-cookies?h=${clear_h}&t=abc_DEF-123")"
  expect_eq "clear-cookies on the clearing host is answered by the API" "api-clear-page" "${clear_body}"
  expect_eq "the API sees the clearing host, the path and the query as sent" \
    "host=${clear_host}:${live_public} xfh=${clear_host}:${live_public} path=/__portikus/clear-cookies?h=${clear_h}&t=abc_DEF-123 upstream=none" \
    "$(tail -1 "${work}/api-paths.clear")"
  clear_heads="$(headsc "/__portikus/clear-cookies?h=${clear_h}&t=abc" | tr '[:upper:]' '[:lower:]')"
  expect "the API's Clear-Site-Data passes through the clearing host" 'clear-site-data: "cookies"' "${clear_heads}"
  expect "the API's own Cache-Control is kept" "cache-control: no-store" "${clear_heads}"
  expect "the API's own Referrer-Policy is kept" "referrer-policy: no-referrer" "${clear_heads}"
  expect "the clearing host's response is marked nosniff" "x-content-type-options: nosniff" "${clear_heads}"
  expect "HEAD is answered like GET" 'clear-site-data: "cookies"' \
    "$(getc "/__portikus/clear-cookies?h=${clear_h}&t=abc" -I | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  expect_eq "a client-sent upstream header reaches the API as nothing, and no application is sent anything" \
    "upstream=none" \
    "upstream=$(: >"${work}/api-paths.clear"; getc "/__portikus/clear-cookies?h=${clear_h}&t=abc" -o /dev/null \
      -H "X-Portikus-Upstream: 127.0.0.1:${live_plain}" -H 'X-Portikus-Upstream-Scheme: https' \
      -H "X-Portikus-Relay: 127.0.0.1:${live_relay}" \
      -H 'X-Forwarded-Host: plain-5173.'"${S}"; tail -1 "${work}/api-paths.clear" | sed -E 's/.* upstream=//')"
  expect "a forged forwarded host never reaches the API as the clearing host's own" "xfh=${clear_host}:${live_public}" \
    "$(tail -1 "${work}/api-paths.clear")"
  none_seen "a forged upstream on the clearing host"

  for p in / /page /__portikus/bootstrap /__portikus/reset /__portikus/frame/ /__portikus/ports/5174/inner \
    /__portikus/nothing /__portikus/clear-cookies/ /.well-known/portikus-preflight/abc /preview/authorize /edge/certificate-ask; do
    : >"${work}/api-paths.app"
    : >"${work}/api-paths"
    expect_eq "${p} on the clearing host is a 404 from Caddy" "404" "$(getc "${p}" -o /dev/null -w '%{http_code}')"
    none_seen "${p} on the clearing host"
    if [ -s "${work}/api-paths" ]; then
      bad "${p} on the clearing host never reaches the API (got: $(tr '\n' ' ' <"${work}/api-paths"))"
    else
      ok "${p} on the clearing host never reaches the API"
    fi
  done
  : >"${work}/api-paths"
  expect_eq "a POST to clear-cookies on the clearing host is a 404 and goes nowhere" "404" \
    "$(getc "/__portikus/clear-cookies?h=${clear_h}&t=abc" -X POST -o /dev/null -w '%{http_code}')"
  expect_eq "a DELETE to clear-cookies on the clearing host goes nowhere" "404" \
    "$(getc "/__portikus/clear-cookies?h=${clear_h}&t=abc" -X DELETE -o /dev/null -w '%{http_code}')"
  if [ -s "${work}/api-paths" ]; then
    bad "a refused method never reaches the API (got: $(tr '\n' ' ' <"${work}/api-paths"))"
  else
    ok "a refused method never reaches the API"
  fi
  # A preview host no longer has the route: it is a reserved path, a 404
  # from Caddy, and the API is never asked.
  : >"${work}/api-paths.app"
  : >"${work}/api-paths"
  : >"${work}/api-paths.clear"
  expect_eq "clear-cookies on an ordinary preview host is a 404" "404" \
    "$(get plain "/__portikus/clear-cookies?h=${clear_h}&t=abc" -o /dev/null -w '%{http_code}')"
  expect_eq "clear-cookies on a preview host never reaches the API" "" "$(cat "${work}/api-paths")"
  expect_eq "clear-cookies on a preview host is never answered by the API's page" "" "$(cat "${work}/api-paths.clear")"
  none_seen "clear-cookies on a preview host"
  expect_eq "a preview host that refuses is not a way to the page either" "404" \
    "$(get deny "/__portikus/clear-cookies" -o /dev/null -w '%{http_code}')"

  echo ""
  echo "--- Live: /__portikus/ping is one fixed answer from Caddy (SPEC 24.7, BROWSER-HANDLING 12) ---"

  : >"${work}/api-paths"
  : >"${work}/api-paths.authz"
  : >"${work}/api-paths.app"
  : >"${work}/api-paths.relay"
  # Status, body and the sorted header names and values, minus Date.
  ping_of() { # LABEL [CURL ARGS...]
    local label="$1"
    shift
    {
      get "${label}" /__portikus/ping -D - "$@" | tr -d '\r' | grep -vi '^date:' | sort
    }
  }
  ping_plain="$(ping_of plain)"
  expect "ping on a workspace's preview name is 200 with the body ok" "HTTP/2 200" "${ping_plain}"
  expect "ping's body is ok" "ok" "$(get plain /__portikus/ping)"
  expect "ping is not cached" "cache-control: no-store" "$(printf '%s' "${ping_plain}" | tr '[:upper:]' '[:lower:]')"
  expect_eq "ping on a name the API refuses is the same answer" "${ping_plain}" "$(ping_of deny)"
  expect_eq "ping on a made-up name is the same answer" "${ping_plain}" "$(ping_of nosuchname)"
  expect_eq "ping on a name that reaches the TLS upstream is the same answer" "${ping_plain}" "$(ping_of tls)"
  expect_eq "ping on a name the API answers old-style is the same answer" "${ping_plain}" "$(ping_of old)"
  if printf '%s\n' "${ping_plain}" | grep -qi '^set-cookie:'; then
    bad "ping sets no cookie"
  else
    ok "ping sets no cookie"
  fi
  expect_eq "ping answers a HEAD with 200" "200" "$(get plain /__portikus/ping -I -o /dev/null -w '%{http_code}')"
  expect_eq "ping sends no Cookie-dependent answer" "${ping_plain}" "$(ping_of plain -H 'Cookie: portikus-preview=forged; __Host-portikus-preview=forged')"
  if [ -s "${work}/api-paths" ] || [ -s "${work}/api-paths.authz" ]; then
    bad "no ping request reaches the API (got: $(cat "${work}/api-paths" "${work}/api-paths.authz" | tr '\n' ' '))"
  else
    ok "no ping request reaches the API"
  fi
  none_seen "ping"
  if [ -s "${work}/api-paths.relay" ]; then
    bad "no ping request dials a relay"
  else
    ok "no ping request dials a relay"
  fi
  # Only the exact path: anything longer is still a reserved path, a 404.
  expect_eq "a path under ping is not the ping" "404" "$(get plain /__portikus/ping/x -o /dev/null -w '%{http_code}')"
  expect_eq "ping with a trailing slash is not the ping" "404" "$(get plain /__portikus/ping/ -o /dev/null -w '%{http_code}')"
  expect_eq "ping with a query is still the ping" "200" "$(get plain '/__portikus/ping?x=1' -o /dev/null -w '%{http_code}')"
  : >"${work}/api-paths"
  : >"${work}/api-paths.authz"
  : >"${work}/api-paths.app"

  echo ""
  echo "--- Live: a body cap and an upstream deadline on both transports (SPEC 24.7, BROWSER-HANDLING 10) ---"

  head -c 100000 /dev/zero >"${work}/small-upload"
  head -c 2000000 /dev/zero >"${work}/big-upload"
  for hop in "plain /" "tls /" "plain /__portikus/ports/5174/" "tls /__portikus/ports/5174/"; do
    hop_label="${hop% *}"
    hop_prefix="${hop#* }"
    case "${hop_prefix}" in / ) hop_name="${hop_label} hop" ;; *) hop_name="${hop_label} hop on the bridge path" ;; esac
    expect "an upload under the cap goes through, ${hop_name}" "uploaded=100000" \
      "$(get "${hop_label}" "${hop_prefix}upload" -X POST -H 'Expect:' --data-binary @"${work}/small-upload")"
    expect "an upload over the cap is a 413, ${hop_name}" "413" \
      "$(get "${hop_label}" "${hop_prefix}upload" -X POST -H 'Expect:' --data-binary @"${work}/big-upload" -o /dev/null -w '%{http_code}')"
    expect "a chunked upload over the cap is a 413, ${hop_name}" "413" \
      "$(get "${hop_label}" "${hop_prefix}upload" -X POST -H 'Expect:' -H 'Transfer-Encoding: chunked' --data-binary @"${work}/big-upload" -o /dev/null -w '%{http_code}')"
    expect "an upstream that never answers is a 504, ${hop_name}" "504" \
      "$(get "${hop_label}" "${hop_prefix}stall" -o /dev/null -w '%{http_code}')"
    expect "a stream that outlasts the deadline is delivered whole, ${hop_name}" "data: event-3" \
      "$(get "${hop_label}" "${hop_prefix}sse" -N)"
  done
  expect "a WebSocket that is quiet past the deadline still works, plain hop" "plain:ping" \
    "$(WS_ECHO=1 python3 "${work}/ws.py" "plain-5173.${S}" "${live_public}" /socket-late 2>&1)"
  expect "a WebSocket that is quiet past the deadline still works, TLS hop" "tls:ping" \
    "$(WS_ECHO=1 python3 "${work}/ws.py" "tls-5173.${S}" "${live_public}" /socket-late 2>&1)"

  echo ""
  echo "--- Live: the wrapper's authorize query and config.json (BROWSER-HANDLING 10) ---"

  : >"${work}/api-paths.uri"
  get plain "/__portikus/frame/?a=1&b=two" -H 'Sec-Fetch-Dest: iframe' -o /dev/null
  get plain "/__portikus/frame/assets/app-1234.js?v=2" -o /dev/null
  get plain "/__portikus/frame/" -H 'Sec-Fetch-Dest: iframe' -o /dev/null
  get plain "/__PORTIKUS/FRAME/?q=1" -H 'Sec-Fetch-Dest: iframe' -o /dev/null
  expect_eq "the login check sees / and the query of the wrapper page" "/?a=1&b=two" "$(sed -n 1p "${work}/api-paths.uri")"
  expect_eq "the login check sees / and the query of a wrapper asset" "/?v=2" "$(sed -n 2p "${work}/api-paths.uri")"
  expect_eq "a wrapper request with no query is asked about as exactly /" "/" "$(sed -n 3p "${work}/api-paths.uri")"
  expect_eq "an upper-case spelling is asked about the same way" "/?q=1" "$(sed -n 4p "${work}/api-paths.uri")"

  cfg_heads="$(heads plain /__portikus/frame/config.json -H 'Sec-Fetch-Dest: empty' | tr '[:upper:]' '[:lower:]')"
  expect_eq "config.json names the public origin" "{\"portikusOrigin\":\"https://${PUBLIC_HOST}:${live_public}\"}" \
    "$(get plain /__portikus/frame/config.json -H 'Sec-Fetch-Dest: empty')"
  expect "config.json is JSON" "content-type: application/json" "${cfg_heads}"
  expect "config.json is checked on every load" "cache-control: private, no-cache" "${cfg_heads}"
  expect "config.json is served to the wrapper's own fetch" "200" \
    "$(get plain /__portikus/frame/config.json -H 'Sec-Fetch-Dest: empty' -o /dev/null -w '%{http_code}')"
  expect "config.json is refused when authorize refuses" "403 api-refused" \
    "$(get deny /__portikus/frame/config.json -H 'Sec-Fetch-Dest: empty' -w ' %{http_code}' | awk '{ print $NF, $1 }')"
  expect "config.json takes GET and HEAD only" "405" \
    "$(get plain /__portikus/frame/config.json -X POST -o /dev/null -w '%{http_code}')"

  echo ""
  echo "--- Live: a bootstrap or clear-cookies ticket never reaches the preview log, on the clearing host too (BROWSER-HANDLING 16.5) ---"

  ticket="ticket-for-the-log-check"
  get plain "/__portikus/bootstrap?t=${ticket}" -o /dev/null
  getc "/__portikus/clear-cookies?t=${ticket}" -o /dev/null
  get plain "/page?t=${ticket}" -o /dev/null
  for _ in $(seq 25); do
    grep -q '/page' "${work}/caddy.log" && break
    sleep 0.2
  done
  expect "the preview log holds the bootstrap request" "/__portikus/bootstrap" "$(cat "${work}/caddy.log")"
  expect "the preview log holds the clear-cookies request" "/__portikus/clear-cookies" "$(cat "${work}/caddy.log")"
  if grep -q "${ticket}" "${work}/caddy.log"; then
    bad "no ticket reaches the preview log"
  else
    ok "no ticket reaches the preview log"
  fi

  echo ""
  echo "--- Live: an application's credentials never reach the preview log (BROWSER-HANDLING 16.5) ---"

  # Made up at run time, so the marker can only be in the log if Caddy wrote it.
  secret="app-secret-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  expect "a redirect elsewhere keeps its Location" "location: https://auth.example.test/callback?code=${secret}" \
    "$(get plain "/redirect-secret?c=${secret}" -H "X-App-Key: ${secret}" -D - -o /dev/null | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  get plain "/redirect-secret?c=${secret}" -o /dev/null
  for _ in $(seq 25); do
    [ "$(grep -c '/redirect-secret' "${work}/caddy.log")" -ge 2 ] && break
    sleep 0.2
  done
  expect "the preview log holds the redirect request" "/redirect-secret" "$(cat "${work}/caddy.log")"
  if grep -q "${secret}" "${work}/caddy.log"; then
    bad "no request header, Location or response header value reaches the preview log"
  else
    ok "no request header, Location or response header value reaches the preview log"
  fi

  echo ""
  echo "--- Live: a preview response is private on both transports and every path (SPEC 24.7, 24.10) ---"

  cache_control() { heads "$@" | sed -n 's/^cache-control: //Ip'; }
  for hop in "plain /" "tls /" "plain /__portikus/ports/5174/" "tls /__portikus/ports/5174/"; do
    hop_label="${hop% *}"
    hop_prefix="${hop#* }"
    case "${hop_prefix}" in / ) hop_name="${hop_label}" ;; *) hop_name="${hop_label} on the bridge path" ;; esac
    expect_eq "${hop_name}: public and s-maxage become private" "private, max-age=60" "$(cache_control "${hop_label}" "${hop_prefix}cc/public")"
    expect_eq "${hop_name}: no Cache-Control becomes private" "private" "$(cache_control "${hop_label}" "${hop_prefix}page")"
    expect_eq "${hop_name}: no CDN-only direction reaches the browser" "cdn-lines=0" \
      "cdn-lines=$(heads "${hop_label}" "${hop_prefix}cc/cdn" | grep -ciE '^(cdn-cache-control|cloudflare-cdn-cache-control|surrogate-control):' || true)"
  done
  expect_eq "a redirect is private too" "private" "$(cache_control plain /redirect)"
  expect_eq "the API's refusal page is private too" "private" "$(cache_control deny /page)"


  echo ""
  echo "--- Live: host forms reach authorize as sent (SPEC 24.7, BROWSER-HANDLING 8) ---"

  # A request whose TLS name is a valid preview host and whose Host header is
  # the form under test.  The edge does not normalize; the API's strict parser
  # (packages/contracts, parsePreviewHost) decides what each form means.
  cat >"${work}/hostform.py" <<'PY'
import os, socket, ssl, sys
sni, port, host = sys.argv[1], int(sys.argv[2]), os.fsencode(sys.argv[3])
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
s = ctx.wrap_socket(socket.create_connection(("127.0.0.1", port), timeout=5), server_hostname=sni)
s.sendall(b"GET /page HTTP/1.1\r\nHost: " + host + b"\r\nConnection: close\r\n\r\n")
data = b""
while True:
    chunk = s.recv(4096)
    if not chunk: break
    data += chunk
print(data.split(b"\r\n")[0].decode(errors="replace"))
PY
  # host_form HOST-HEADER — the status line, then the host authorize was told
  # (nothing when it was never asked).
  host_form() {
    : >"${work}/api-paths.authz"
    printf '%s | %s\n' "$(python3 "${work}/hostform.py" "plain-5173.${S}" "${live_public}" "$1" 2>&1)" \
      "$(tail -1 "${work}/api-paths.authz" | sed -E 's/^host=([^ ]*) .*/\1/')"
  }
  expect_eq "the exact form is asked about as sent" "HTTP/1.1 200 OK | plain-5173.${S}:${live_public}" \
    "$(host_form "plain-5173.${S}:${live_public}")"
  # Nothing is folded to lower case, so the API's parser sees what the client sent.
  expect_eq "an upper-case name is asked about as sent" "HTTP/1.1 403 Forbidden | PLAIN-5173.${S}:${live_public}" \
    "$(host_form "PLAIN-5173.${S}:${live_public}")"
  expect_eq "a port that is not the public one is asked about as sent" "HTTP/1.1 200 OK | plain-5173.${S}:1" \
    "$(host_form "plain-5173.${S}:1")"
  expect_eq "a name with no port is asked about as sent" "HTTP/1.1 200 OK | plain-5173.${S}" \
    "$(host_form "plain-5173.${S}")"
  # These never reach authorize: no site answers them, or Caddy refuses the header.
  expect_eq "a trailing dot is never asked about" "HTTP/1.1 200 OK | " "$(host_form "plain-5173.${S}.:${live_public}")"
  expect_eq "non-ASCII text is never asked about" "HTTP/1.1 400 Bad Request: malformed Host header | " \
    "$(host_form "plän-5173.${S}:${live_public}")"
  expect_eq "an extra label is never asked about" "HTTP/1.1 200 OK | " "$(host_form "a.plain-5173.${S}:${live_public}")"

  echo ""
  echo "--- Live: with the API down, no ticket reaches Caddy's error log (BROWSER-HANDLING 16.5, SPEC 24.7) ---"

  # Last, because it stops every stand-in.  A proxy failure is logged by
  # Caddy's error logger, which no site's log block reaches.
  kill "${stubs_pid}" 2>/dev/null
  wait "${stubs_pid}" 2>/dev/null
  ticket="ticket-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  : >"${work}/down-codes"
  for p in "/__portikus/bootstrap?t=${ticket}" "/page?t=${ticket}"; do
    get plain "${p}" -H "Authorization: Bearer ${ticket}" -o /dev/null -w '%{http_code}\n' >>"${work}/down-codes"
  done
  getc "/__portikus/clear-cookies?t=${ticket}" -H "Cookie: c=${ticket}" -o /dev/null -w '%{http_code}\n' >>"${work}/down-codes"
  curl -sk --max-time 5 --resolve "${PUBLIC_HOST}:${live_public}:127.0.0.1" -H "Cookie: c=${ticket}" \
    -o /dev/null -w '%{http_code}\n' "https://${PUBLIC_HOST}:${live_public}/auth/callback?code=${ticket}" >>"${work}/down-codes"
  expect_eq "every request fails at the proxy" "502 502 502 502" "$(tr '\n' ' ' <"${work}/down-codes" | sed 's/ $//')"
  for _ in $(seq 25); do
    [ "$(grep -c '"logger":"http.log.error' "${work}/caddy.log")" -ge 4 ] && break
    sleep 0.2
  done
  expect "the error log holds the failed bootstrap" '"uri":"/__portikus/bootstrap"' "$(grep '"logger":"http.log.error' "${work}/caddy.log")"
  expect "the error log holds the failed sign-in callback" '"uri":"/auth/callback"' "$(grep '"logger":"http.log.error' "${work}/caddy.log")"
  if grep -q "${ticket}" "${work}/caddy.log"; then
    bad "no ticket, cookie or authorization reaches any Caddy log with the API down"
  else
    ok "no ticket, cookie or authorization reaches any Caddy log with the API down"
  fi

  if [ "${fail}" -gt 0 ]; then
    echo "--- caddy log ---" >&2
    tail -n 30 "${work}/caddy.log" >&2
  fi
fi

echo ""
echo "${pass} passed, ${fail} failed"
[ "${fail}" -eq 0 ]
