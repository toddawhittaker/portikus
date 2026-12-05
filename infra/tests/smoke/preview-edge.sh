#!/usr/bin/env bash
# The preview edge in Caddy.
# Sourced by infra/tests/smoke-test.sh, which sets the globals and helpers used here.
# shellcheck disable=SC2154  # set by smoke-test.sh and the files sourced before this one
# shellcheck disable=SC2034  # read by the files sourced after this one

# BROWSER-HANDLING.md 7.1, 10 and 12.
# These checks need only Caddy, not a preview session, so they run whether
# or not the control plane is up.
echo "--- Preview edge ---"

PREVIEW_SUFFIX="${PORTIKUS_PREVIEW_SUFFIX:-preview.${PUBLIC_HOST}}"
PREVIEW_HOST="smoke-5173.${PREVIEW_SUFFIX}"
if [ "${PUBLIC_PORT}" = "443" ]; then
  PREVIEW_AUTHORITY="${PREVIEW_HOST}"
else
  PREVIEW_AUTHORITY="${PREVIEW_HOST}:${PUBLIC_PORT}"
fi
# The VM resolves the application host to loopback but knows nothing about
# preview names, so point curl at loopback, or the edge proxy, by hand.
PREVIEW_RESOLVE="--resolve ${PREVIEW_HOST}:${PUBLIC_PORT}:${SMOKE_EDGE}"

preview_status() { # PATH [EXTRA_CURL_ARGS]
  ssh_cmd "${CURL} ${PREVIEW_RESOLVE} ${2:-} -o /dev/null -w '%{http_code}' 'https://${PREVIEW_AUTHORITY}$1'"
}

# The clearing host is its own name beside the wildcard (BROWSER-HANDLING 16.4).
CLEAR_HOST="clear.${PREVIEW_SUFFIX}"
if [ "${PUBLIC_PORT}" = "443" ]; then
  CLEAR_AUTHORITY="${CLEAR_HOST}"
else
  CLEAR_AUTHORITY="${CLEAR_HOST}:${PUBLIC_PORT}"
fi
CLEAR_RESOLVE="--resolve ${CLEAR_HOST}:${PUBLIC_PORT}:${SMOKE_EDGE}"

clear_status() { # PATH
  ssh_cmd "${CURL} ${CLEAR_RESOLVE} -o /dev/null -w '%{http_code}' 'https://${CLEAR_AUTHORITY}$1'"
}

# A wildcard certificate from the internal authority covers every preview
# name, so curl's verification succeeds without -k.
check "wildcard TLS is served for a preview host" \
  ssh_cmd "${CURL} ${PREVIEW_RESOLVE} -o /dev/null 'https://${PREVIEW_AUTHORITY}/__portikus/nothing'"
check_output "an unknown reserved path is 404 from Caddy" "404" \
  preview_status /__portikus/nothing
# The clearing host answers clear-cookies from the API: a host that is not a
# preview host is refused there (403), not by Caddy and not as a missing page.
# Anything else on the clearing host is a 404 from Caddy.
check "TLS is served for the clearing host" \
  ssh_cmd "${CURL} ${CLEAR_RESOLVE} -o /dev/null 'https://${CLEAR_AUTHORITY}/__portikus/nothing'"
check_output "clear-cookies with a bad host parameter is refused by the API" "403" \
  clear_status "/__portikus/clear-cookies?h=not-a-preview-host&t=smoke"
check_output "another path on the clearing host is 404 from Caddy" "404" \
  clear_status /
check_output "a preview path on the clearing host is 404 from Caddy" "404" \
  clear_status /__portikus/bootstrap
check_output "clear-cookies on an ordinary preview host is 404 from Caddy" "404" \
  preview_status "/__portikus/clear-cookies?h=${PREVIEW_HOST}&t=smoke"
# Only the application site sends X-Frame-Options; the preview gateway's own
# pages carry a frame-ancestors the Preview tab may frame (SPEC.md 24.3).
check "the preview host is not the application site" \
  ssh_cmd "! ${CURL} ${PREVIEW_RESOLVE} -I 'https://${PREVIEW_AUTHORITY}/' | grep -qi '^x-frame-options'"
unauthorized_preview_is_refused() {
  [ "$(preview_status /)" != "200" ]
}
check "an unauthorized preview request is never served" unauthorized_preview_is_refused
# A preview response is one student's page, so no shared cache between the
# browser and Caddy may keep it, even a file type Cloudflare caches by default
# (SPEC.md section 24.10).  The path has no grant, so the API's refusal is
# what comes back; it must not be stored either.
check "a preview .js file is never served from a shared cache" \
  edge_answer_is_not_cached "https://${PREVIEW_AUTHORITY}/portikus-smoke-edge-cache.js" "${PREVIEW_RESOLVE}"
# Caddy's admin interface can load any configuration, so only root and the
# caddy user may reach it: a socket, and no loopback port.
CADDY_ADMIN="--max-time 5 -o /dev/null --unix-socket /var/lib/caddy/admin.sock http://localhost/config/"
check "nothing listens on Caddy's old admin port 2019" \
  ssh_cmd "! ss -Htln 'sport = :2019' | grep -q ."
check "root reaches Caddy's admin socket (control)" \
  ssh_cmd "sudo curl -sf ${CADDY_ADMIN}"
check "the portikus account cannot open Caddy's admin socket" \
  ssh_cmd "! sudo runuser -u portikus -- curl -s ${CADDY_ADMIN}"
check "an unprivileged account cannot open Caddy's admin socket" \
  ssh_cmd "! sudo runuser -u nobody -- curl -s ${CADDY_ADMIN}"
echo ""
