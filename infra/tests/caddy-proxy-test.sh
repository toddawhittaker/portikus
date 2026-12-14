#!/usr/bin/env bash
# Tests Portikus behind a reverse proxy such as a Cloudflare Tunnel
# (docs/SPEC.md sections 24.10, 24.11 and 24.13).
#
# Renders infra/ansible/roles/caddy/templates/Caddyfile.j2 three ways (no
# trusted proxy, loopback trusted, a trusted range loopback is not in) and
# runs each on loopback in front of a stand-in API and a stand-in student
# application, which echo the forwarded headers they were sent.  It checks
# the address the API sees, that a forged X-Forwarded-For is never
# believed, that a WebSocket keeps the real address, and the preview's
# Cache-Control.  It also renders the host firewall with and without a
# trusted proxy.  Needs no VM; the live part needs a caddy binary (on PATH,
# or named by CADDY).
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

caddy_bin="${CADDY:-$(command -v caddy || true)}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEMPLATE="${REPO_ROOT}/infra/ansible/roles/caddy/templates/Caddyfile.j2"
PUBLIC_HOST="portikus.192.0.2.10.nip.io"
PREVIEW_SUFFIX="preview.${PUBLIC_HOST}"
# The address the stand-in proxy claims for its client, and the one a client forges.
REAL=203.0.113.7
FORGED=198.51.100.9

# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"

command -v ansible >/dev/null || {
  echo "error: ansible is needed to render the templates (docs/WORKFLOW.md)" >&2
  exit 1
}

work="$(mktemp -d)"
caddy_pid=""
stubs_pid=""
trap 'kill ${caddy_pid} ${stubs_pid} 2>/dev/null; rm -rf "${work}"' EXIT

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

# The role's own defaults, as an install gets them.
role_default() { sed -n "s/^$1: *//p" "${REPO_ROOT}/infra/ansible/roles/caddy/defaults/main.yml"; }

# render DEST PUBLIC_PORT API_PORT TRUSTED_JSON [TUNNEL]
# render_extra, when set, is one more JSON object of variables.
render_extra='{}'
render() {
  ansible localhost -c local -m ansible.builtin.template \
    -a "src=${TEMPLATE} dest=${1} mode=0644" \
    -e "portikus_public_host=${PUBLIC_HOST}" \
    -e "portikus_preview_suffix=${PREVIEW_SUFFIX}" \
    -e "portikus_public_port=${2}" \
    -e "portikus_api_port=${3}" \
    -e "caddy_admin_socket=/var/lib/caddy/admin.sock" \
    -e "dex_port=5556" \
    -e "caddy_preview_max_body=$(role_default caddy_preview_max_body)" \
    -e "caddy_preview_response_header_timeout=$(role_default caddy_preview_response_header_timeout)" \
    -e "caddy_certificate_dir=${work}/certificate" \
    -e "caddy_challenge_port=8796" \
    -e "{\"portikus_trusted_proxies\": ${4}, \"portikus_tunnel\": ${5:-false}}" \
    -e "${render_extra}" >"${work}/render.log" 2>&1 || {
    echo "error: rendering ${TEMPLATE} failed" >&2
    cat "${work}/render.log" >&2
    exit 1
  }
}

echo "--- The proxy settings render only when a proxy is trusted ---"

render "${work}/off" 8443 3000 '[]'
render "${work}/on" 8443 3000 '["192.0.2.0/24", "2001:db8::/32"]'
if grep -qE 'trusted_proxies|client_ip_headers' "${work}/off"; then
  bad "with no trusted proxy, Caddy trusts no client address header"
else
  ok "with no trusted proxy, Caddy trusts no client address header"
fi
check "a trusted proxy's ranges are listed" \
  grep -qE '^[[:space:]]+trusted_proxies static 192\.0\.2\.0/24 2001:db8::/32$' "${work}/on"
check "only CF-Connecting-IP is read for the client address" \
  grep -qE '^[[:space:]]+client_ip_headers CF-Connecting-IP$' "${work}/on"
# Every proxy but the ACME challenge's sends the client address and drops
# the proxy's header.  The two student application proxies (plain and TLS,
# both through the relay) share one import.
proxies="$(grep -cE '^[[:space:]]*(reverse_proxy|forward_auth) ' "${work}/on")"
imports="$(grep -c 'import portikus_client_address' "${work}/on")"
expect_eq "every proxy but the challenge's sends only the client address" "$((proxies - 2))" "${imports}"

echo ""
echo "--- Behind a tunnel every site checks the connector's CF-Connecting-IP ---"

render "${work}/tunnel" 8443 3000 '["192.0.2.0/24", "2001:db8::/32"]' true
render "${work}/proxy" 8443 3000 '["192.0.2.0/24", "2001:db8::/32"]' false
expect_eq "without the tunnel answer, the site is as before" "" "$(diff "${work}/on" "${work}/proxy")"
sites="$(grep -cE '^https?://' "${work}/tunnel")"
checks="$(grep -cE '^[[:space:]]+import portikus_connector_check$' "${work}/tunnel")"
expect_eq "every site block refuses an unsure connector request" "${sites}" "${checks}"
check "the check matches the connector by the connection's own address" \
  grep -qE '^[[:space:]]+remote_ip 192\.0\.2\.0/24 2001:db8::/32$' "${work}/tunnel"

echo ""
echo "--- The rehearsal's mock OIDC route renders only when its port is set ---"

# The application site block alone, from its address line to the next site's.
app_block() { awk -v site="https://${PUBLIC_HOST}:" 'index($0, site) == 1 { on = 1; print; next } on && /^https?:\/\// { on = 0 } on' "$1"; }
render_extra='{"portikus_rehearsal_oidc_mock_port": ""}'
render "${work}/mock-empty" 8443 3000 '[]'
render_extra='{"portikus_rehearsal_oidc_mock_port": 5590}'
render "${work}/mock" 8443 3000 '[]'
render "${work}/mock-tunnel" 8443 3000 '["192.0.2.0/24"]' true
render_extra='{}'
check "with no setting, there is no mock route" bash -c "! grep -q oidc-mock '${work}/off'"
expect_eq "an empty setting renders as no setting" "" "$(diff "${work}/off" "${work}/mock-empty")"
expect_eq "with the port set, only the mock route is added" \
  "> 	handle /oidc-mock/* {
> 		reverse_proxy 127.0.0.1:5590 {
> 			import portikus_client_address
> 		}
> 	}" "$(diff "${work}/off" "${work}/mock" | grep '^[<>]' | grep -vE '^>[[:space:]]*(#.*)?$')"
expect_eq "the mock route is in the application site only" "1 1" \
  "$(grep -c 'handle /oidc-mock/' "${work}/mock") $(app_block "${work}/mock" | grep -c 'handle /oidc-mock/')"
expect_eq "behind a tunnel the connector check comes first in that site" "import portikus_connector_check" \
  "$(app_block "${work}/mock-tunnel" | grep -m1 -oE 'import portikus_connector_check|handle /oidc-mock/')"

echo ""
echo "--- The host firewall exempts only a trusted proxy from the per-source cap ---"

# firewall TRUSTED_JSON — the rendered firewall's rules for the web ports.
firewall() {
  cat >"${work}/firewall.yml" <<EOF
- hosts: localhost
  connection: local
  gather_facts: false
  vars:
    site_vars: "{{ (lookup('ansible.builtin.file', '${REPO_ROOT}/infra/ansible/site.yml') | from_yaml)[0].vars }}"
    firewall_defaults: "{{ lookup('ansible.builtin.file', '${REPO_ROOT}/infra/ansible/roles/firewall/defaults/main.yml') | from_yaml }}"
    firewall_shaping_workspace_mark: "{{ firewall_defaults.firewall_shaping_workspace_mark }}"
    firewall_shaping_tunnel_mark: "{{ firewall_defaults.firewall_shaping_tunnel_mark }}"
    workspace_egress_http_port: "{{ site_vars.workspace_egress_http_port }}"
    workspace_egress_https_port: "{{ site_vars.workspace_egress_https_port }}"
    workspace_egress_dns_port: "{{ site_vars.workspace_egress_dns_port }}"
    workspace_egress_denied_ranges: "{{ site_vars.workspace_egress_denied_ranges }}"
    egress_proxy_port: "{{ site_vars.egress_proxy_port }}"
    portikus_preview_port_min: 1024
    portikus_preview_port_max: 65535
    incus_network_name: "{{ site_vars.incus_network_name }}"
    incus_network_cidr: "{{ site_vars.incus_network_cidr }}"
    portikus_controller_port: "{{ site_vars.portikus_controller_port }}"
    caddy_challenge_port: "{{ site_vars.caddy_challenge_port }}"
    registry_cache_hub_port: "{{ site_vars.registry_cache_hub_port }}"
    registry_cache_ghcr_port: "{{ site_vars.registry_cache_ghcr_port }}"
    registry_cache_connections_per_source: "{{ site_vars.registry_cache_connections_per_source }}"
    management_cidr: 10.100.0.0/24
    portikus_agent_port: 7400
    portikus_public_port: 8443
    ansible_default_ipv4: {interface: enp1s0}
    firewall_ssh_ports: [22]
    portikus_trusted_proxies: ${1}
  tasks:
    - ansible.builtin.copy:
        dest: ${work}/nft
        content: "{{ lookup('ansible.builtin.template', '${REPO_ROOT}/infra/ansible/roles/firewall/templates/nftables.conf.j2') }}"
        mode: "0644"
EOF
  ansible-playbook "${work}/firewall.yml" >"${work}/firewall.log" 2>&1 || {
    echo "error: rendering the firewall failed" >&2
    cat "${work}/firewall.log" >&2
    return 1
  }
  grep -E 'tcp dport \{ 80, 8443 \}' "${work}/nft" | grep -v iifname | sed 's/^[[:space:]]*//'
}

expect_eq "with no trusted proxy, every source is capped as before" \
  "tcp dport { 80, 8443 } ct state new add @web_conns4 { ip saddr ct count over 8192 } reject with tcp reset
tcp dport { 80, 8443 } ct state new add @web_conns6 { ip6 saddr & ffff:ffff:ffff:ffff:: ct count over 8192 } reject with tcp reset
tcp dport { 80, 8443 } accept" "$(firewall '[]')"
expect_eq "a trusted proxy is accepted before the cap, by address family" \
  "tcp dport { 80, 8443 } ip saddr { 192.0.2.0/24, 10.20.30.1/32 } accept
tcp dport { 80, 8443 } ip6 saddr { 2001:db8::/32 } accept
tcp dport { 80, 8443 } ct state new add @web_conns4 { ip saddr ct count over 8192 } reject with tcp reset
tcp dport { 80, 8443 } ct state new add @web_conns6 { ip6 saddr & ffff:ffff:ffff:ffff:: ct count over 8192 } reject with tcp reset
tcp dport { 80, 8443 } accept" "$(firewall '["192.0.2.0/24", "2001:db8::/32", "10.20.30.1/32"]')"
expect_eq "an IPv4-only list adds no IPv6 rule" \
  "tcp dport { 80, 8443 } ip saddr { 127.0.0.1/32 } accept" \
  "$(firewall '["127.0.0.1/32"]' | grep saddr | grep -v 'ct count')"

echo ""
echo "--- site.yml refuses a trusted list that would trust everyone ---"

# site.yml's own check, copied out as a task file once.
cat >"${work}/extract.yml" <<EOF
- hosts: localhost
  connection: local
  gather_facts: false
  tasks:
    - ansible.builtin.copy:
        dest: ${work}/trusted-check.yml
        content: "{{ [(lookup('ansible.builtin.file', '${REPO_ROOT}/infra/ansible/site.yml') | from_yaml)[0].pre_tasks
                      | selectattr('name', 'defined') | selectattr('name', 'search', 'trusted proxies') | first] | to_nice_yaml }}"
        mode: "0644"
EOF
ansible-playbook "${work}/extract.yml" >"${work}/extract.log" 2>&1 || { cat "${work}/extract.log" >&2; exit 1; }

# accepts TRUSTED_JSON — whether site.yml's trusted proxies check passes.
accepts() {
  cat >"${work}/accepts.yml" <<EOF
- hosts: localhost
  connection: local
  gather_facts: false
  vars:
    portikus_trusted_proxies: ${1}
  tasks:
    - ansible.builtin.include_tasks: ${work}/trusted-check.yml
EOF
  ansible-playbook "${work}/accepts.yml" >"${work}/accepts.log" 2>&1 && echo yes || echo no
}
expect_eq "a /32 and a /64 are accepted" yes "$(accepts '["10.20.20.10/32", "2001:db8::/64"]')"
expect_eq "an empty list is accepted" yes "$(accepts '[]')"
expect_eq "0.0.0.0/0 is refused" no "$(accepts '["10.20.20.10/32", "0.0.0.0/0"]')"
expect_eq "::/0 is refused" no "$(accepts '["::/0"]')"
expect_eq "a bare address is refused" no "$(accepts '["10.20.20.10"]')"

if [ -z "${caddy_bin}" ]; then
  echo ""
  echo "SKIP  the live proxy checks: no caddy binary (set CADDY to one)"
  echo ""
  echo "${pass} passed, ${fail} failed"
  [ "${fail}" = 0 ]
  exit
fi

# The stand-in API logs every path it is asked for and echoes the forwarded
# headers it was sent, on any path and
# over a WebSocket, and authorizes every preview to the stand-in
# application, which it also names as the relay: the edge needs one, and
# what the relay does is caddy-preview-test.sh's to check.  The application
# echoes the same headers and sends the Cache-Control its path names.
cat >"${work}/stubs.py" <<'PY'
import base64, hashlib, http.server, sys, threading

api_port, app_port = sys.argv[1:3]
CACHE = {"/cc/public": "public, max-age=60", "/cc/Public": "Public", "/cc/nostore": "no-store",
         "/cc/private": "private, max-age=5", "/cc/vite": "max-age=31536000,immutable",
         "/cc/shared": "public, s-maxage=600, max-age=60", "/cc/onlyshared": "s-maxage=600",
         "/cc/fields": 'private="Set-Cookie", max-age=5', "/me/cached": "max-age=5"}
# Cache directions meant for a CDN, which no preview response may carry.
CDN = ("CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Surrogate-Control")

def seen(h):
    return "xff=%s cf=%s xfh=%s xfp=%s" % (h.get("X-Forwarded-For"), h.get("CF-Connecting-IP"),
                                           h.get("X-Forwarded-Host"), h.get("X-Forwarded-Proto"))

def handler(name):
    class H(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def do_GET(self):
            if name == "api":
                with open(sys.argv[4], "a") as f:
                    f.write(self.path + "\n")
            if self.headers.get("Upgrade", "").lower() == "websocket":
                return self.websocket()
            if name == "api" and self.path.startswith("/preview/authorize"):
                with open(sys.argv[3], "w") as f:
                    f.write(seen(self.headers))
                self.send_response(200)
                self.send_header("X-Portikus-Upstream", "127.0.0.1:" + app_port)
                self.send_header("X-Portikus-Relay", "127.0.0.1:" + app_port)
                self.send_header("Content-Length", "0"); self.end_headers(); return
            body = ("%s %s" % (name, seen(self.headers))).encode()
            self.send_response(200)
            if self.path in CACHE:
                self.send_header("Cache-Control", CACHE[self.path])
            if self.path == "/cc/cdn":
                for h in CDN:
                    self.send_header(h, "max-age=600")
            self.send_header("Content-Length", str(len(body))); self.end_headers()
            self.wfile.write(body)
        def websocket(self):
            accept = base64.b64encode(hashlib.sha1((self.headers["Sec-WebSocket-Key"] +
                "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
            self.send_response(101)
            self.send_header("Upgrade", "websocket"); self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", accept); self.end_headers()
            reply = ("%s %s" % (name, seen(self.headers))).encode()
            self.wfile.write(bytes([0x81, len(reply)]) + reply); self.wfile.flush()
            self.close_connection = True
        def log_message(self, *a): pass
    return H

api = http.server.ThreadingHTTPServer(("127.0.0.1", int(api_port)), handler("api"))
app = http.server.ThreadingHTTPServer(("127.0.0.1", int(app_port)), handler("app"))
threading.Thread(target=app.serve_forever, daemon=True).start()
api.serve_forever()
PY

# ws.py HOST PORT PATH [HEADER...] — upgrade through Caddy, print the first frame's text.
cat >"${work}/ws.py" <<'PY'
import socket, ssl, sys
host, port, path = sys.argv[1], int(sys.argv[2]), sys.argv[3]
extra = "".join(h + "\r\n" for h in sys.argv[4:])
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
s = ctx.wrap_socket(socket.create_connection(("127.0.0.1", port), timeout=5), server_hostname=host)
s.sendall(("GET %s HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n%s\r\n"
           % (path, host, port, extra)).encode())
head = b""
while b"\r\n\r\n" not in head:
    chunk = s.recv(1)
    if not chunk: sys.exit("closed before the upgrade answer")
    head += chunk
if not head.startswith(b"HTTP/1.1 101"): sys.exit(head.split(b"\r\n")[0].decode())
frame = s.recv(2); print(s.recv(frame[1] & 0x7F).decode())
PY

read -r public http api_port app_port < <(python3 -c '
import socket
held = [socket.socket() for _ in range(4)]
for s in held:
    s.bind(("127.0.0.1", 0))
print(*(s.getsockname()[1] for s in held))')
python3 "${work}/stubs.py" "${api_port}" "${app_port}" "${work}/authorize-seen" "${work}/api-paths" >"${work}/stubs.log" 2>&1 &
stubs_pid=$!

# A stand-in for the browser bundle the Caddyfile serves from /usr/lib/portikus/web.
mkdir -p "${work}/web/assets"
echo '<!doctype html><title>portikus</title>' >"${work}/web/index.html"
echo 'console.log(1)' >"${work}/web/assets/app-3fa9c1.js"

# start TRUSTED_JSON [TUNNEL] — a live Caddy on loopback with that trusted list.
start() {
  [ -n "${caddy_pid}" ] && { kill "${caddy_pid}" 2>/dev/null; wait "${caddy_pid}" 2>/dev/null; }
  render "${work}/Caddyfile.live" "${public}" "${api_port}" "$1" "${2:-false}"
  awk -v data="${work}/caddy-data" -v port="${http}" -v web="${work}/web" '
    /^[[:space:]]*root \* \/usr\/lib\/portikus\/web$/ { print "\troot * " web; next }
    /^[[:space:]]*admin unix\// {
      printf "\tadmin off\n\tskip_install_trust\n\tstorage file_system %s\n\thttp_port %s\n", data, port
      next
    }
    { print }
  ' "${work}/Caddyfile.live" >"${work}/Caddyfile.run"
  "${caddy_bin}" run --adapter caddyfile --config "${work}/Caddyfile.run" >"${work}/caddy.log" 2>&1 &
  caddy_pid=$!
  for _ in $(seq 50); do
    [ "$(app /health -o /dev/null -w '%{http_code}' -H "CF-Connecting-IP: ${REAL}")" = 200 ] && return
    sleep 0.2
  done
  echo "error: the test Caddy did not start" >&2
  cat "${work}/caddy.log" >&2
  exit 1
}

# app PATH [CURL ARGS...] and preview PATH [CURL ARGS...] — a request to that host.
app() {
  local p="$1"; shift
  curl -sk --max-time 5 --resolve "${PUBLIC_HOST}:${public}:127.0.0.1" "$@" "https://${PUBLIC_HOST}:${public}${p}"
}
preview() {
  local h="web-5173.${PREVIEW_SUFFIX}" p="$1"; shift
  curl -sk --max-time 5 --resolve "${h}:${public}:127.0.0.1" "$@" "https://${h}:${public}${p}"
}
# xff TEXT — the X-Forwarded-For a stand-in reported.
xff() { sed -E 's/.*xff=([^ ]*).*/\1/' <<<"$1"; }

forged=(-H "CF-Connecting-IP: ${REAL}" -H "X-Forwarded-For: ${FORGED}" -H "X-Forwarded-Host: evil.example" -H "X-Forwarded-Proto: http")

# A client's own headers are never believed, whatever the list says.
for mode in off untrusted trusted; do
  case "${mode}" in
    off) start '[]'; want=127.0.0.1 ;;
    untrusted) start '["192.0.2.0/24"]'; want=127.0.0.1 ;;
    trusted) start '["127.0.0.1/32"]'; want="${REAL}" ;;
  esac
  echo ""
  echo "--- Live: ${mode} (the API should see ${want}) ---"

  out="$(app /health "${forged[@]}")"
  expect_eq "${mode}: the API sees the one client address" "${want}" "$(xff "${out}")"
  case "${out}" in
    *"cf=None"*) ok "${mode}: CF-Connecting-IP does not reach the API" ;;
    *) bad "${mode}: CF-Connecting-IP does not reach the API (${out})" ;;
  esac
  case "${out}" in
    *"xfh=${PUBLIC_HOST}:${public} xfp=https"*) ok "${mode}: a forged X-Forwarded-Host and -Proto are replaced" ;;
    *) bad "${mode}: a forged X-Forwarded-Host and -Proto are replaced (${out})" ;;
  esac
  expect_eq "${mode}: a request without the header is the peer's" "127.0.0.1" "$(xff "$(app /health -H "X-Forwarded-For: ${FORGED}")")"

  out="$(python3 "${work}/ws.py" "${PUBLIC_HOST}" "${public}" /workspaces/w1/ws \
    "CF-Connecting-IP: ${REAL}" "X-Forwarded-For: ${FORGED}" 2>&1)"
  expect_eq "${mode}: a WebSocket upgrade keeps the client address" "${want}" "$(xff "${out}")"

  rm -f "${work}/authorize-seen"
  out="$(preview /plain "${forged[@]}")"
  expect_eq "${mode}: the student application sees the one client address" "${want}" "$(xff "${out}")"
  case "${out}" in
    *"cf=None"*) ok "${mode}: CF-Connecting-IP does not reach the student application" ;;
    *) bad "${mode}: CF-Connecting-IP does not reach the student application (${out})" ;;
  esac
  expect_eq "${mode}: the preview authorization sees the one client address" "${want}" \
    "$(xff "$(cat "${work}/authorize-seen" 2>/dev/null)")"
  out="$(python3 "${work}/ws.py" "web-5173.${PREVIEW_SUFFIX}" "${public}" /socket \
    "CF-Connecting-IP: ${REAL}" "X-Forwarded-For: ${FORGED}" 2>&1)"
  expect_eq "${mode}: a preview WebSocket keeps the client address" "${want}" "$(xff "${out}")"
done

echo ""
echo "--- Live: behind a tunnel a connector sends exactly one valid CF-Connecting-IP ---"

# Loopback is the connector here.  code HOST-FUNCTION [CURL ARGS...] — the status of /health.
code() { local f="$1"; shift; "${f}" /health -o /dev/null -w '%{http_code}' "$@"; }
start '["127.0.0.1/32"]' true
for f in app preview; do
  expect_eq "${f}: a connector request without the header is refused" 400 "$(code "${f}")"
  expect_eq "${f}: a connector request with an empty header is refused" 400 "$(code "${f}" -H 'CF-Connecting-IP;')"
  expect_eq "${f}: a connector request with the header twice is refused" 400 \
    "$(code "${f}" -H "CF-Connecting-IP: ${REAL}" -H "CF-Connecting-IP: ${FORGED}")"
  for bad in "${REAL}, ${FORGED}" "${REAL},${FORGED}" not-an-address 256.1.1.1 1.2.3 01.2.3.4 "${REAL}:443" \
    "[2001:db8::7]" "2001:db8::7%eth0" 2001:db8:::7 "${REAL}/32" unknown; do
    expect_eq "${f}: a connector request with CF-Connecting-IP '${bad}' is refused" 400 \
      "$(code "${f}" -H "CF-Connecting-IP: ${bad}")"
  done
done
expect_eq "the clearing host refuses a connector request without the header" 400 \
  "$(curl -sk --max-time 5 --resolve "clear.${PREVIEW_SUFFIX}:${public}:127.0.0.1" -o /dev/null -w '%{http_code}' \
    "https://clear.${PREVIEW_SUFFIX}:${public}/__portikus/clear-cookies")"
: >"${work}/api-paths"
app /health -o /dev/null
preview /plain -o /dev/null
expect_eq "a refused request never reaches the API" "" "$(cat "${work}/api-paths")"
expect_eq "one valid IPv4 address is the client address" "${REAL}" \
  "$(xff "$(app /health -H "CF-Connecting-IP: ${REAL}" -H "X-Forwarded-For: ${FORGED}")")"
expect_eq "one valid IPv6 address is the client address" "2001:db8::7" \
  "$(xff "$(app /health -H "CF-Connecting-IP: 2001:db8::7")")"
expect_eq "a full IPv6 address is accepted" 200 "$(code app -H "CF-Connecting-IP: 2001:0db8:0000:0000:0000:ff00:0042:8329")"
expect_eq "the preview sees the one valid address" "${REAL}" "$(xff "$(preview /plain -H "CF-Connecting-IP: ${REAL}")")"
out="$(python3 "${work}/ws.py" "${PUBLIC_HOST}" "${public}" /workspaces/w1/ws "CF-Connecting-IP: ${REAL}" 2>&1)"
expect_eq "a WebSocket from the connector keeps the client address" "${REAL}" "$(xff "${out}")"
out="$(python3 "${work}/ws.py" "${PUBLIC_HOST}" "${public}" /workspaces/w1/ws 2>&1)"
expect_eq "a WebSocket from the connector without the header is refused" "HTTP/1.1 400 Bad Request" "${out}"

echo ""
echo "--- Live: behind a tunnel the header from any other source is ignored ---"

# Loopback is not the connector here.
start '["192.0.2.0/24"]' true
expect_eq "a request without the header is answered" 200 "$(code app)"
for h in "${REAL}" "${REAL}, ${FORGED}" not-an-address; do
  expect_eq "CF-Connecting-IP '${h}' from another source is ignored" 127.0.0.1 \
    "$(xff "$(app /health -H "CF-Connecting-IP: ${h}")")"
done
expect_eq "the header twice from another source is ignored" 127.0.0.1 \
  "$(xff "$(preview /plain -H "CF-Connecting-IP: ${REAL}" -H "CF-Connecting-IP: ${FORGED}")")"
start '["127.0.0.1/32"]'

echo ""
echo "--- Live: no outside request reaches the routes only Caddy may call ---"

# The API trusts these routes to any loopback peer, and every request Caddy
# proxies comes from loopback (SPEC.md sections 24.7 and 24.10).
edge_only=(/preview/authorize /edge/certificate-ask?domain=evil.example /edge/signin-throttle?scope=start)
for p in "${edge_only[@]}"; do
  : >"${work}/api-paths"
  expect_eq "the site answers ${p%%\?*} with 404" 404 "$(app "${p}" -o /dev/null -w '%{http_code}')"
  expect_eq "the site answers a page request for ${p%%\?*} with 404" 404 \
    "$(app "${p}" -o /dev/null -w '%{http_code}' -H 'Accept: text/html')"
  app "/workspaces/..${p}" --path-as-is -o /dev/null
  if grep -q "^${p%%\?*}" "${work}/api-paths"; then
    bad "a request for ${p%%\?*} on the site never reaches the API"
  else
    ok "a request for ${p%%\?*} on the site never reaches the API"
  fi
  : >"${work}/api-paths"
  out="$(preview "${p}")"
  expect_eq "a request for ${p%%\?*} on a preview host goes to the student application" app "${out%% *}"
  if grep -v '^/preview/authorize$' "${work}/api-paths" | grep -q "^${p%%\?*}"; then
    bad "a request for ${p%%\?*} on a preview host never reaches the API"
  else
    ok "a request for ${p%%\?*} on a preview host never reaches the API"
  fi
done

echo ""
echo "--- Live: preview responses are cacheable only by the browser ---"

# cc PATH — the Cache-Control a preview response arrived with.
cc() { preview "$1" -D - -o /dev/null | tr -d '\r' | sed -n 's/^cache-control: //Ip'; }
expect_eq "no Cache-Control from the application becomes private" "private" "$(cc /plain)"
expect_eq "public becomes private, the rest kept" "private, max-age=60" "$(cc /cc/public)"
expect_eq "public in any case becomes private" "private" "$(cc /cc/Public)"
expect_eq "no-store is kept, private added" "private, no-store" "$(cc /cc/nostore)"
expect_eq "private is kept" "private, max-age=5" "$(cc /cc/private)"
expect_eq "a Vite asset is cached by the browser alone" "private, max-age=31536000, immutable" "$(cc /cc/vite)"
expect_eq "s-maxage is dropped" "private, max-age=60" "$(cc /cc/shared)"
expect_eq "s-maxage alone leaves private" "private" "$(cc /cc/onlyshared)"
expect_eq "private naming fields becomes plain private" "private, max-age=5" "$(cc /cc/fields)"
cdn="$(preview /cc/cdn -D - -o /dev/null | tr -d '\r' | grep -ci -E '^(cdn-cache-control|cloudflare-cdn-cache-control|surrogate-control):' || true)"
expect_eq "no CDN cache direction reaches the browser" "0" "${cdn}"

echo ""
echo "--- Live: API responses are never stored by a shared cache ---"
# acc PATH — the Cache-Control an application-host response arrived with.
acc() { app "$1" -D - -o /dev/null | tr -d '\r' | sed -n 's/^cache-control: //Ip'; }
# One path for each way a request reaches the API on the application host.
for p in /health /auth/me /me/settings /workspaces/w1/files/a.txt /admin/settings /courses /lti/launch /mcp \
  /openapi.json /assistant/conversations /pricing /.well-known/portikus-preflight/abc123; do
  expect_eq "an API response to ${p} without Cache-Control is private, no-store" "private, no-store" "$(acc "${p}")"
done
expect_eq "an API response's own Cache-Control is kept" "max-age=5" "$(acc /me/cached)"

echo ""
echo "--- Live: the application host limits devices and its opener (SPEC 24.3, 24.10) ---"
# ah PATH NAME — the value of that header on an application-host response.
ah() { app "$1" -D - -o /dev/null | tr -d '\r' | sed -n "s/^$2: //Ip"; }
# A page, an API answer, a download path and the LMS launch: one header set for the site.
for p in / /me/settings /workspaces/w1/files/a.txt /lti/launch; do
  expect_eq "${p}: only the page itself may use the microphone; no camera or location" \
    "camera=(), microphone=(self), geolocation=()" "$(ah "${p}" Permissions-Policy)"
  expect_eq "${p}: an opener page cannot script it, and it keeps its own popups" \
    "same-origin-allow-popups" "$(ah "${p}" Cross-Origin-Opener-Policy)"
done
expect_eq "a preview response carries neither" "0" \
  "$(preview /plain -D - -o /dev/null | tr -d '\r' | grep -ciE '^(permissions-policy|cross-origin-opener-policy):' || true)"

echo ""
echo "--- Live: the browser bundle is cached by file name, the page is always checked ---"
expect_eq "a hashed bundle file is cached for a year" "public, max-age=31536000, immutable" "$(acc /assets/app-3fa9c1.js)"
expect_eq "the entry page is checked on every load" "no-cache" "$(acc /index.html)"
expect_eq "the site root is checked on every load" "no-cache" "$(acc /)"
expect_eq "a single-page route falls back to a page that is checked" "no-cache" "$(acc /projects/p1)"
expect_eq "a missing bundle file is never cached as immutable" "no-cache" "$(acc /assets/app-old000.js)"
expect_eq "the page that shares an API path is never stored" "no-store" "$(app /workspaces/w1 -H 'Accept: text/html' -D - -o /dev/null | tr -d '\r' | sed -n 's/^cache-control: //Ip')"
expect_eq "an API response is still private, no-store beside it" "private, no-store" "$(acc /me/settings)"
expect_eq "a preview response is still private beside it" "private" "$(cc /plain)"

echo ""
echo "--- Live: the mock OIDC route reaches only its loopback port ---"
# The stand-in API is the mock here; it logs the path it was asked for.
: >"${work}/api-paths"
expect_eq "with no setting, /oidc-mock/ is the browser bundle" "no-cache" "$(acc /oidc-mock/keys)"
expect_eq "with no setting, the API is not asked" "" "$(cat "${work}/api-paths")"
render_extra="{\"portikus_rehearsal_oidc_mock_port\": ${api_port}}"
start '["127.0.0.1/32"]' true
: >"${work}/api-paths"
expect_eq "behind a tunnel a connector request to the mock without the header is refused" 400 \
  "$(app /oidc-mock/keys -o /dev/null -w '%{http_code}')"
expect_eq "the refused request never reaches the mock" "" "$(cat "${work}/api-paths")"
start '[]'
expect_eq "with the port set, /oidc-mock/ reaches the mock" "api" \
  "$(app /oidc-mock/.well-known/openid-configuration | cut -d' ' -f1)"
expect_eq "the mock sees the whole path" "/oidc-mock/.well-known/openid-configuration" "$(tail -n 1 "${work}/api-paths")"
render_extra='{}'

echo ""
echo "${pass} passed, ${fail} failed"
[ "${fail}" = 0 ]
