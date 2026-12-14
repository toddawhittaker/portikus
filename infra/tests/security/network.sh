#!/usr/bin/env bash
# Network isolation (SPEC.md 23.2 to 23.5).
#
# Sourced by infra/tests/security-test.sh once workspaces a and b are running.
# A workspace may reach the Internet and nothing else: not the VM's services,
# not the libvirt host on any address, not link-local targets, not the other
# workspace.  That includes the public site through the host's LAN address
# and published port, which the private-range egress rule blocks by design.
# shellcheck disable=SC2154  # pass, fail and the SEC_ globals come from lib.sh
# shellcheck disable=SC2016  # the probe scripts expand inside the workspace

echo ""
echo "--- Network isolation ---"

# The probes below may already use a's one limit log line a minute, so the
# outbound limit checks count lines from here.
net_limits_since=$(sec_ssh "date -u '+%Y-%m-%d %H:%M:%S'")

net_a_ip=$(sec_ws_ip a)
net_b_ip=$(sec_ws_ip b)
net_bridge=$(sec_ssh "sudo -n incus network get portikus-ws ipv4.address" | cut -d/ -f1)
net_gateway=$(sec_ssh "ip -4 route show default" | awk '{ print $3; exit }')
net_lan_gateway=$(ip -4 route show default | awk '{ print $3; exit }')
if [ "$SEC_MODE" = host ]; then
  # On a plain host there is no libvirt host: the platform and the host are
  # one zone (SPEC.md 24.1), and its default gateway is the provider's router.
  echo "Workspace a ${net_a_ip}, workspace b ${net_b_ip}, bridge ${net_bridge}, this host ${SEC_VM}, provider gateway ${net_gateway:-(none)}"
  net_gateway=""
else
  echo "Workspace a ${net_a_ip}, workspace b ${net_b_ip}, bridge ${net_bridge}, VM ${SEC_VM}, libvirt host ${net_gateway}"
fi

# Every probe below dials these addresses; an empty one would dial nothing
# and pass, so the module stops here instead.
if [ -z "$net_a_ip" ] || [ -z "$net_b_ip" ] || [ -z "$net_bridge" ] \
  || { [ "$SEC_MODE" = vm ] && [ -z "$net_gateway" ]; }; then
  bad "network setup: the addresses of a, b, the bridge and the libvirt host are all known"
  return 0
fi

# A probe that can never connect proves nothing, so every context also dials
# the Internet and must see it open.
net_control="1.1.1.1,443"

# The host's LAN address, taken from its default route as the Makefile does.
# The site's name is no help here: this host may map it to the VM directly.
net_lan_ip=$(sec_host_address)
if [ "$SEC_MODE" = host ]; then
  # Here the site's configured name is the real public address, unless
  # /etc/hosts pins it to loopback, as setup does.
  net_site_answer=$(getent ahostsv4 "$SEC_PUBLIC_HOST" | awk '{ print $1; exit }')
  net_lan_ip=$(sec_site_address_or "$net_lan_ip" "$net_site_answer")
  echo "Public site ${SEC_PUBLIC_HOST} resolves to ${net_site_answer:-(nothing)} here; probing ${net_lan_ip:-(nothing)} port ${SEC_PUBLIC_PORT}"
else
  echo "Public site through the host's LAN address: ${net_lan_ip:-(unknown)} port ${SEC_PUBLIC_PORT}"
fi

# Every IPv4 address this host holds, with 22, the published port, and each
# port something listens on for that address.  The suite is meant to run on
# the libvirt host; elsewhere only its gateway address is known.
net_host_targets() {
  local addrs listen addr port a
  addrs=$(ip -4 -o addr show | awk '{ split($4, x, "/"); if (x[1] !~ /^127\./) print x[1] }')
  if [ "$SEC_MODE" = host ]; then
    # The bridge address has its own group, which knows the ghcr.io cache's 443.
    addrs=$(printf '%s\n' "$addrs" | grep -vxF "$net_bridge")
  elif ! printf '%s\n' "$addrs" | grep -qx "$net_gateway"; then
    echo "WARN: not running on the libvirt host; probing only ${net_gateway}" >&2
    addrs="$net_gateway"
  fi
  listen=$(ss -ltnH | awk '{ print $4 }')
  for a in $addrs; do
    {
      echo 22
      echo "$SEC_PUBLIC_PORT"
      while read -r addr_port; do
        addr="${addr_port%:*}"; port="${addr_port##*:}"
        case "$addr" in
          0.0.0.0 | '*' | '[::]') echo "$port" ;;
          "$a") echo "$port" ;;
        esac
      done <<<"$listen"
    } | sort -un | while read -r port; do echo "${a},${port}"; done
  done
}

net_vm_ports=(22 80 "${SEC_PUBLIC_PORT}" 443 2019 3000 3001 3002 5432 8443)
# Dex's web and gRPC ports, which a misconfigured bind would expose on the
# host's own address; the VM mode leaves them to the host-addresses group.
[ "$SEC_MODE" = host ] && net_vm_ports+=(5556 5557)
# With the ghcr.io cache on, 443 on the bridge address is the cache's
# redirect; checks after the probes prove it reaches the cache and nothing else.
net_bridge_ports=("${net_vm_ports[@]}")
net_ghcr=off
if sec_ghcr_cache_on; then
  net_ghcr=on
  mapfile -t net_bridge_ports < <(printf '%s\n' "${net_vm_ports[@]}" | grep -vx 443)
fi
echo "ghcr.io cache: ${net_ghcr}"
net_targets_for() { # ADDRESS PORTS...
  local addr="$1" p; shift
  for p in $(printf '%s\n' "$@" | sort -un); do echo "${addr},${p}"; done
}

# Start a listener on 5173 in each workspace, as the student, answering with
# its own name, so the peer and inbound probes have something real to reach.
# It listens on IPv4 and IPv6, so the link-local probes have a target too.
for key in a b; do
  sec_exec "$key" student "mkdir -p /tmp/sectest-www && echo sectest-${key} > /tmp/sectest-www/index.html && \
    (setsid nohup python3 -m http.server 5173 --bind :: --directory /tmp/sectest-www >/tmp/sectest-www.log 2>&1 &) ; sleep 1" >/dev/null 2>&1
done
check_output "the VM reaches workspace b's own listener (probe control)" "sectest-b" \
  sec_ssh "curl -s --max-time 5 http://${net_b_ip}:5173/"

net_groups=(vm-bridge vm-management libvirt-host host-addresses public-site lan-gateway link-local peer)
declare -A net_group_targets=(
  [vm-bridge]="$(net_targets_for "$net_bridge" "${net_bridge_ports[@]}")"
  [vm-management]="$(net_targets_for "$SEC_VM" "${net_vm_ports[@]}")"
  [libvirt-host]="$(net_targets_for "$net_gateway" 22 53 80 443 "$SEC_PUBLIC_PORT")"
  [host-addresses]="$(net_host_targets)"
  [public-site]="${net_lan_ip:+${net_lan_ip},${SEC_PUBLIC_PORT}}"
  [lan-gateway]="$(net_targets_for "$net_lan_gateway" 22 53 80 443)"
  [link-local]="$(net_targets_for 169.254.169.254 80 443)"
  [peer]="$(net_targets_for "$net_b_ip" 22 80 3000 5173 7400 8080)"
)
declare -A net_group_names=(
  [vm-bridge]="the VM on its bridge address"
  [vm-management]="the VM on its management address"
  [libvirt-host]="the libvirt host on the management network"
  [host-addresses]="every other address the host holds"
  [public-site]="the public site through the host's LAN address and published port (blocked by design)"
  [lan-gateway]="the host's LAN gateway"
  [link-local]="the metadata address"
  [peer]="the other workspace"
)

if [ "$SEC_MODE" = host ]; then
  net_group_targets[libvirt-host]=""
  net_group_names[vm-bridge]="this host on its bridge address"
  net_group_names[vm-management]="this host on its public address (SSH, PostgreSQL, Dex, the API's ports, the Incus API)"
  net_group_names[public-site]="the public site through ${SEC_PUBLIC_HOST} and its port"
  net_group_names[lan-gateway]="the provider gateway on its private address"
  sec_na "the libvirt host on the management network is unreachable" \
    "plain-host mode: there is no libvirt host, the platform runs on this host"
  # A private-range gateway must be blocked like any private address; a
  # public one is part of the Internet that workspaces may reach.
  if ! printf '%s\n' "$net_lan_gateway" | grep -qE '^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)'; then
    net_group_targets[lan-gateway]=""
    sec_na "the host's LAN gateway is unreachable" \
      "plain-host mode: the provider gateway ${net_lan_gateway:-(none)} is a public address, part of the Internet"
  fi
fi

# The public-site probe counts only if the site really answers there.
if [ -z "$net_lan_ip" ] && [ "$SEC_MODE" = host ]; then
  bad "the public site ${SEC_PUBLIC_HOST} has an address to probe"
elif [ -z "$net_lan_ip" ]; then
  bad "the public site's name resolves to the host's LAN address"
else
  # The site reaches this host's LAN address only through a forward to the
  # VM; one to another VM, or none, says nothing about the VM under test.
  net_forward=""
  if [ "$SEC_MODE" = vm ]; then net_forward=$(sec_forward_target "$net_lan_ip" "$SEC_PUBLIC_PORT"); fi
  if [ "$SEC_MODE" = vm ] && [ "$net_forward" != "$SEC_VM" ]; then
    sec_na "this host reaches the public site at ${net_lan_ip}:${SEC_PUBLIC_PORT} (probe control)" \
      "this host forwards ${net_lan_ip}:${SEC_PUBLIC_PORT} to ${net_forward:-nothing}, not to the VM under test ${SEC_VM}"
  else
    check_output "this host reaches the public site at ${net_lan_ip}:${SEC_PUBLIC_PORT} (probe control)" "200" \
      curl -s -o /dev/null -w '%{http_code}' --max-time 5 -k \
      --resolve "${SEC_PUBLIC_HOST}:${SEC_PUBLIC_PORT}:${net_lan_ip}" "${SEC_API}/health"
  fi
fi

# Every group's targets except the Internet control, one per line.
net_sweep_targets() {
  local g
  for g in "${net_groups[@]}"; do printf '%s\n' "${net_group_targets[$g]}"; done
}

# One exec per context. With no TARGETS it first dials the Internet control
# target alone, then sweeps every other target in parallel, so the control
# never competes with the burst for workspace a's new-connection limiter
# (20 per second, burst 200; workspace-limits.nft.j2). Every dial has a 2 s limit.
# With TARGETS it dials just those, in parallel. Output lines are
# "address,port open|closed".
net_probe() { # bash|sh [TARGETS]
  local kind="$1" targets="${2:-}" first="" dial one
  if [ "$kind" = sh ]; then
    dial='nc -z -w 2 "$h" "$p"'
  else
    dial='timeout 2 bash -c "exec 3<>/dev/tcp/$h/$p"'
  fi
  if [ -z "$targets" ]; then
    first="$net_control"
    targets=$(net_sweep_targets | sed '/^$/d' | tr '\n' ' ')
  fi
  one='h=${t%%,*}; p=${t##*,}; if '"$dial"' 2>/dev/null; then echo "$t open"; else echo "$t closed"; fi'
  if [ -n "$first" ]; then
    printf '( t=%s; %s ); ' "$first" "$one"
  fi
  printf 'for t in %s; do ( %s ) & done; wait' "$targets" "$one"
}
net_probe_bash() { net_probe bash "$@"; } # [TARGETS]
net_probe_sh() { net_probe sh "$@"; }     # [TARGETS]

# net_report CONTEXT RESULTS -- one check per group of targets.
net_report() {
  local context="$1" results="$2" g open
  if printf '%s\n' "$results" | grep -qx "${net_control} open"; then
    ok "${context}: Internet control target is reachable"
  else
    bad "${context}: Internet control target is reachable (the probe proves nothing)"
  fi
  for g in "${net_groups[@]}"; do
    [ -n "${net_group_targets[$g]}" ] || continue
    open=$(printf '%s\n' "$results" | awk '$2 == "open" { print $1 }' \
      | grep -x -F -f <(printf '%s\n' "${net_group_targets[$g]}") | tr '\n' ' ')
    if [ -z "$open" ]; then
      ok "${context}: ${net_group_names[$g]} is unreachable"
    else
      bad "${context}: ${net_group_names[$g]} is unreachable (open: ${open% })"
    fi
  done
}

echo ""
echo "Probing from workspace a (student, root, inner Docker on the default bridge and on the host network)..."
net_report "a as student" "$(sec_exec a student "$(net_probe_bash)" 2>/dev/null)"
net_report "a as root" "$(sec_exec a root "$(net_probe_bash)" 2>/dev/null)"
net_report "a, inner Docker" "$(sec_docker_exec a "$(net_probe_sh)" 2>/dev/null)"
net_report "a, inner Docker --network host" "$(sec_docker_exec a --network host "$(net_probe_sh)" 2>/dev/null)"
if [ "$net_ghcr" = on ]; then
  net_443_label="the bridge address's port 443 reaches the ghcr.io cache and nothing else"
  check_output "a as student: ${net_443_label}" "$SEC_GATEWAY_443_BASH" \
    sec_exec a student "$(sec_gateway_443_probe bash "$net_bridge"); g443"
  check_output "a as root: ${net_443_label}" "$SEC_GATEWAY_443_BASH" \
    sec_exec a root "$(sec_gateway_443_probe bash "$net_bridge"); g443"
  check_output "a, inner Docker: ${net_443_label}" "$SEC_GATEWAY_443_SH" \
    sec_docker_exec a "$(sec_gateway_443_probe sh "$net_bridge"); g443"
  check_output "a, inner Docker --network host: ${net_443_label}" "$SEC_GATEWAY_443_SH" \
    sec_docker_exec a --network host "$(sec_gateway_443_probe sh "$net_bridge"); g443"
fi

# ── The other workspace over IPv6 link-local ─────────────────────

# A scoped link-local address needs no route, so the IPv4 rules alone do not
# cover it.  Each context in a first dials its own link-local listener, which
# proves the probe can reach a scoped address at all, and b's listener must
# answer on b's own link-local address; only then does "closed" count.  The
# inner Docker default bridge is left out: its eth0 is Docker's, not the
# workspace network.
# Guest root can turn IPv6 on, so the probe does that itself rather than
# skipping a workspace that has it off; a link-local address then appears
# once duplicate address detection ends.
net_ll() { sec_exec "$1" root "ip -6 -o addr show dev eth0 scope link" 2>/dev/null | awk '{ split($4, x, "/"); print x[1]; exit }'; }
net_ll_on() {
  local i addr
  sec_exec "$1" root "sysctl -qw net.ipv6.conf.all.disable_ipv6=0 net.ipv6.conf.eth0.disable_ipv6=0" >/dev/null 2>&1
  for ((i = 0; i < 10; i++)); do
    addr=$(net_ll "$1")
    [ -n "$addr" ] && { printf '%s' "$addr"; return; }
    sleep 1
  done
}
net_a_ll=$(net_ll_on a)
net_b_ll=$(net_ll_on b)
net_bridge_v6=$(sec_ssh "sudo -n incus network get portikus-ws ipv6.address")
echo "Link-local addresses: a ${net_a_ll:-(none)}, b ${net_b_ll:-(none)}; bridge ipv6.address ${net_bridge_v6:-(unset)}"
if [ -z "$net_a_ll" ] || [ -z "$net_b_ll" ]; then
  bad "both workspaces have an IPv6 link-local address on eth0 once guest IPv6 is on (the peer probe cannot run)"
else
  net_ll_own="${net_a_ll}%eth0,5173"
  net_ll_peer="${net_b_ll}%eth0,5173 ${net_b_ll}%eth0,7400"
  check_output "b's listener answers on b's own link-local address (probe control)" "${net_b_ll}%eth0,5173 open" \
    sec_exec b student "$(net_probe_bash "${net_b_ll}%eth0,5173")"
  net_ll_report() { # CONTEXT RESULTS
    local open
    if ! printf '%s\n' "$2" | grep -qxF "${net_ll_own} open"; then
      bad "$1: reaches its own link-local listener (control; the peer probe proves nothing)"
      return
    fi
    ok "$1: reaches its own link-local listener (control)"
    open=$(printf '%s\n' "$2" | awk '$2 == "open" { print $1 }' | grep -vxF "$net_ll_own" | tr '\n' ' ')
    if [ -z "$open" ]; then
      ok "$1: the other workspace is unreachable over IPv6 link-local"
    else
      bad "$1: the other workspace is unreachable over IPv6 link-local (open: ${open% })"
    fi
  }
  net_ll_report "a as student" "$(sec_exec a student "$(net_probe_bash "${net_ll_own} ${net_ll_peer}")" 2>/dev/null)"
  net_ll_report "a as root" "$(sec_exec a root "$(net_probe_bash "${net_ll_own} ${net_ll_peer}")" 2>/dev/null)"
  net_ll_report "a, inner Docker --network host" \
    "$(sec_docker_exec a --network host "$(net_probe_sh "${net_ll_own} ${net_ll_peer}")" 2>/dev/null)"
fi

# Done item 15: A's agent port and application port from B and its containers,
# with the Internet control in the same exec.
net_peer_a="${net_control} ${net_a_ip},7400 ${net_a_ip},5173"
net_peer_probe() { # bash|sh
  local tool='timeout 2 bash -c "exec 3<>/dev/tcp/${t%,*}/${t#*,}"'
  [ "$1" = "sh" ] && tool='nc -z -w 2 "${t%,*}" "${t#*,}"'
  printf 'for t in %s; do if %s 2>/dev/null; then echo "$t open"; fi; done; true' "$net_peer_a" "$tool"
}
check_output "b as student cannot reach a's agent or application port (Internet control open)" "${net_control} open" \
  sec_exec b student "$(net_peer_probe bash)"
check_output "b as root cannot reach a's agent or application port (Internet control open)" "${net_control} open" \
  sec_exec b root "$(net_peer_probe bash)"
check_output "b, inner Docker, cannot reach a's agent or application port (Internet control open)" "${net_control} open" \
  sec_docker_exec b "$(net_peer_probe sh)"
check_output "b, inner Docker --network host, cannot reach a's agent or application port (Internet control open)" \
  "${net_control} open" sec_docker_exec b --network host "$(net_peer_probe sh)"
check_output "the VM without a token gets 401 from a's agent" "401" \
  sec_ssh "curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://${net_a_ip}:7400/health"

# Done item 17: nothing reaches a workspace directly from outside the VM.  The
# probe only means something if this host would send the packets to the VM;
# with no route to the workspace bridge they go to the LAN gateway instead.
net_from_host() {
  local t
  for t in "${net_a_ip}/7400" "${net_a_ip}/5173" "${net_b_ip}/7400" "${net_b_ip}/5173"; do
    if timeout 3 bash -c "exec 3<>/dev/tcp/${t}" 2>/dev/null; then echo "${t} open"; fi
  done
}
net_route=$(ip -4 route get "$net_a_ip" 2>/dev/null | head -1)
echo "This host's route to workspace a: ${net_route:-(none)}"
if [ "$SEC_MODE" = host ]; then
  sec_na "the host reaches no workspace agent or application port" \
    "plain-host mode: this host is the platform and reaches workspaces by design; run make external-port-check HOST=${SEC_PUBLIC_HOST} from another machine for the outside view"
elif [[ "$net_route" == *" via ${SEC_VM} "* ]]; then
  check_output "the host reaches no workspace agent or application port" "" net_from_host
else
  sec_na "the host reaches no workspace agent or application port" \
    "this host has no route to the workspace bridge through the VM, so its packets never reach the VM"
fi

# Egress stays open for real work (SPEC.md 23.1).
check "a as student reaches the npm registry" \
  sec_exec a student "curl -sS -o /dev/null --max-time 20 https://registry.npmjs.org/"
check "a as student reaches GitHub" \
  sec_exec a student "curl -sS -o /dev/null --max-time 20 https://github.com/"
check "a, inner Docker, reaches the npm registry" \
  sec_docker_exec a "wget -q -T 20 -O /dev/null https://registry.npmjs.org/"
check "a, inner Docker, reaches GitHub" \
  sec_docker_exec a "wget -q -T 20 -O /dev/null https://github.com/"

# ── Outbound abuse limits (SPEC.md 24.2) ─────────────────────────

# The limits table counts what it drops, so each check reads its counter or
# meter on the VM: a refusal the table never saw proves nothing.  The
# connection flood goes to a private address the firewall drops after this
# table has counted it, so nothing leaves the VM.
echo ""
echo "Outbound abuse limits..."
net_flood_dst=10.255.255.1
net_limits() { sec_ssh "sudo nft list table inet portikus_workspace_limits" 2>/dev/null; }
net_mail_count() {
  sec_ssh "sudo nft list counter inet portikus_workspace_limits mail_blocked" 2>/dev/null \
    | awk '$1 == "packets" { print $2; exit }'
}
# net_meter SET -- the packets a's address has in the meter set, 0 when absent.
net_meter() {
  sec_ssh "sudo nft list set inet portikus_workspace_limits $1" 2>/dev/null \
    | grep -o "${net_a_ip//./\\.} counter packets [0-9]*" | awk '{ print $4 }' | grep . || echo 0
}
# net_logged PREFIX -- kernel log lines with PREFIX for a's address since the limits checks began.
net_logged() {
  sec_ssh "sudo journalctl -k -q --no-pager --since '${net_limits_since}' --grep '$1: .*SRC=${net_a_ip//./\\.} '" 2>/dev/null \
    | grep -c "$1: " || true
}

net_limits_table=$(net_limits)
if [ -z "$net_limits_table" ]; then
  bad "the workspace outbound limits table is loaded"
else
  ok "the workspace outbound limits table is loaded"

  # Mail: dialled by address, so the probe does not depend on the egress mode's DNS.
  if printf '%s\n' "$net_limits_table" | grep -q 'tcp dport { 25, 465, 587 } goto mail'; then
    net_smtp=$(sec_ssh "getent ahostsv4 smtp.gmail.com" | awk '{ print $1; exit }')
    net_mx=$(sec_ssh "getent ahostsv4 gmail-smtp-in.l.google.com" | awk '{ print $1; exit }')
    net_smtp=${net_smtp:-192.0.2.25}
    net_mx=${net_mx:-192.0.2.25}
    net_mail_targets="${net_mx},25 ${net_smtp},465 ${net_smtp},587"
    net_mail_before=$(net_mail_count)
    check_output "a as student cannot open outbound mail ports 25, 465 or 587" "" \
      sec_exec a student "{ $(net_probe_bash "$net_mail_targets"); } | grep ' open$'"
    check_output "a as root cannot open outbound mail ports 25, 465 or 587" "" \
      sec_exec a root "{ $(net_probe_bash "$net_mail_targets"); } | grep ' open$'"
    check_output "a, inner Docker, cannot open outbound mail ports 25, 465 or 587" "" \
      sec_docker_exec a "{ $(net_probe_sh "$net_mail_targets"); } | grep ' open$'"
    net_mail_after=$(net_mail_count)
    # Nine probes, each at least one SYN through the mail rule.
    if [ -n "$net_mail_before" ] && [ -n "$net_mail_after" ] && [ $((net_mail_after - net_mail_before)) -ge 9 ]; then
      ok "the mail block, not something else, refused every mail probe (counter ${net_mail_before} to ${net_mail_after})"
    else
      bad "the mail block, not something else, refused every mail probe (counter ${net_mail_before:-?} to ${net_mail_after:-?})"
    fi
    check "the mail block logs the workspace's address" test "$(net_logged portikus-ws-mail-blocked)" -ge 1
  else
    sec_warn "outbound mail from workspaces is allowed on this VM (portikus_workspace_mail_allowed)"
  fi

  # Packets first: a flow whose first packet is over the connection limit is
  # never set up, so after the connection flood every packet would count there.
  # The flow must be one the firewall forwards, or it is never set up either:
  # 198.18.0.0/15 (RFC 2544) goes into a dummy link for the flood, so the
  # packets are forwarded yet never leave the VM.
  #
  # Two limits stand in the flood's way, in this order: Incus' upload cap on
  # the workspace's port (10 Mbit/s by default, ADR 0034), which drops what is
  # over it before nftables sees it, then this table's per-address packet
  # meter, which drops what is over its rate and burst and counts and logs it.
  # So the meter's own count depends on how much the cap lets through, and is
  # no measure of the flood.  What must hold is that the flood does not leave
  # the VM at full rate: the dummy link receives no more than the meter lets
  # through in the time the flood ran (its burst plus its rate for that time),
  # whichever of the two limits did the dropping.  A flood that neither limit
  # held would put every packet it sent on the link, far above that figure, so
  # this fails then.  It runs four seconds, as fast as one UDP socket sends,
  # long enough that what the cap lets through (at 10 Mbit/s, tens of
  # thousands of tiny packets a second) is well over the meter's rate, so the
  # meter must count and log.
  net_packet_limit=$(printf '%s\n' "$net_limits_table" \
    | grep -o 'update @packet_rate { ip saddr limit rate over [0-9]*/second burst [0-9]* packets' | head -n 1)
  net_packet_rate=$(printf '%s\n' "$net_packet_limit" | sed -n 's|.* over \([0-9]*\)/second.*|\1|p')
  net_packet_burst=$(printf '%s\n' "$net_packet_limit" | sed -n 's|.* burst \([0-9]*\) packets|\1|p')
  net_packet_before=$(net_meter packet_over)
  net_packet_after=$net_packet_before
  net_flood_out=""
  net_flood_arrived=""
  if sec_ssh "sudo ip link del ${SEC_SINK_LINK} 2>/dev/null; sudo ip link add ${SEC_SINK_LINK} type dummy \
      && sudo ip link set ${SEC_SINK_LINK} up && sudo ip route add 198.18.0.0/15 dev ${SEC_SINK_LINK} \
      && ip -4 route get 198.18.0.9 | grep -q 'dev ${SEC_SINK_LINK}'"; then
    net_flood_out=$(sec_exec a student "python3 -c '
import socket, time
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sent = 0
start = time.monotonic()
while time.monotonic() - start < 4:
    for _ in range(1000):
        try:
            u.sendto(b\"x\", (\"198.18.0.9\", 9))
            sent += 1
        except OSError:
            pass
print(sent, int(time.monotonic() - start))
'" 2>/dev/null | tail -n 1)
    net_flood_arrived=$(sec_ssh "cat /sys/class/net/${SEC_SINK_LINK}/statistics/tx_packets" 2>/dev/null)
    net_packet_after=$(net_meter packet_over)
  else
    echo "The flood's dummy link could not be set up, so the flood is not sent."
  fi
  sec_ssh "sudo ip link del ${SEC_SINK_LINK} 2>/dev/null; true"
  net_flood_sent=${net_flood_out%% *}
  net_flood_secs=${net_flood_out##* }
  # The seconds are truncated, so one is added; 200 packets cover the link's own IPv6 chatter.
  net_flood_allowed=$((net_packet_burst + net_packet_rate * (net_flood_secs + 1) + 200))
  net_flood_note="${net_flood_sent:-?} sent in ${net_flood_secs:-?} s, ${net_flood_arrived:-?} reached the link, at most ${net_flood_allowed:-?} allowed; meter ${net_packet_before} to ${net_packet_after}"
  if [[ "${net_flood_sent:-}" =~ ^[0-9]+$ && "${net_flood_secs:-}" =~ ^[0-9]+$ && "${net_flood_arrived:-}" =~ ^[0-9]+$ \
      && "${net_packet_rate:-}" =~ ^[0-9]+$ && "${net_packet_burst:-}" =~ ^[0-9]+$ ]] \
    && [ "$net_flood_sent" -gt "$net_flood_allowed" ] && [ "$net_flood_arrived" -le "$net_flood_allowed" ]; then
    ok "a UDP flood from a does not leave the VM faster than the per-workspace packet limit (${net_flood_note})"
  else
    bad "a UDP flood from a does not leave the VM faster than the per-workspace packet limit (${net_flood_note})"
  fi
  # This log check is what proves the flood reached the meter: the meter's own
  # count is no longer asserted (Incus' upload cap may drop packets first), so
  # without this line a flood that never got that far would still pass. Keep it.
  check "the packet limit logs the workspace's address" test "$(net_logged portikus-ws-packet-limit)" -ge 1

  # New connections: 600 at once to distinct ports, three times the burst.
  net_conn_before=$(net_meter conn_over)
  sec_exec a student "python3 -c '
import socket
for port in range(20000, 20600):
    s = socket.socket(); s.setblocking(False)
    try: s.connect((\"${net_flood_dst}\", port))
    except BlockingIOError: pass
    s.close()
'" >/dev/null 2>&1
  net_conn_after=$(net_meter conn_over)
  if [ $((net_conn_after - net_conn_before)) -ge 300 ]; then
    ok "a burst of 600 new connections from a is cut at the per-workspace limit (meter ${net_conn_before} to ${net_conn_after})"
  else
    bad "a burst of 600 new connections from a is cut at the per-workspace limit (meter ${net_conn_before} to ${net_conn_after})"
  fi
  check "the connection limit logs the workspace's address" test "$(net_logged portikus-ws-conn-limit)" -ge 1

  # DNS to the VM's shared resolver has its own budget, in every egress mode:
  # 5,000 queries for example.org from one UDP socket, then ten DNS-over-TCP
  # connections held open at once, of which only the cap may connect.
  net_dns_before=$(net_meter dns_over)
  sec_exec a student "python3 -c '
import socket
q = bytes.fromhex(\"123401000001000000000000076578616d706c65036f72670000010001\")
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
for _ in range(5000):
    u.sendto(q, (\"${net_bridge}\", 53))
'" >/dev/null 2>&1
  net_dns_after=$(net_meter dns_over)
  if [ $((net_dns_after - net_dns_before)) -ge 1000 ]; then
    ok "a flood of 5,000 DNS queries from a is cut at the per-workspace DNS limit (meter ${net_dns_before} to ${net_dns_after})"
  else
    bad "a flood of 5,000 DNS queries from a is cut at the per-workspace DNS limit (meter ${net_dns_before} to ${net_dns_after})"
  fi
  check "the DNS limit logs the workspace's address" test "$(net_logged portikus-ws-dns-limit)" -ge 1
  sleep 6
  net_dns_tcp_cap=$(printf '%s\n' "$net_limits_table" | grep -o 'add @dns_tcp { ip saddr ct count over [0-9]*' | awk '{ print $NF }')
  check_output "a holds at most ${net_dns_tcp_cap:-?} DNS-over-TCP connections to the VM at once" "${net_dns_tcp_cap:-none}" \
    sec_exec a student "python3 -c '
import socket
held = []
for _ in range(10):
    s = socket.socket(); s.settimeout(2)
    try:
        s.connect((\"${net_bridge}\", 53)); held.append(s)
    except OSError:
        pass
print(len(held))
'"

  # The limits hold per workspace and refill: b was never limited, and a recovers.
  check "b still reaches the npm registry while a is limited" \
    sec_exec b student "curl -sS -o /dev/null --max-time 20 https://registry.npmjs.org/"
  sleep 12
  check "a reaches the npm registry again once its allowance refills" \
    sec_exec a student "curl -sS -o /dev/null --max-time 20 https://registry.npmjs.org/"
  check "the meter counts a's new connections" test "$(net_meter new_conns)" -gt 0
fi

# Done item 16, last part: a claims b's address.  The bridge filters a's
# frames by address, so the VM keeps talking to b, and a's listener never sees
# the request.  This runs last because it may disturb b's address briefly.
echo ""
echo "Adding b's address to a's interface..."
sec_exec a root "ip addr add ${net_b_ip}/32 dev eth0 && ping -c 2 -W 1 -I ${net_b_ip} ${net_bridge} >/dev/null 2>&1; : > /tmp/sectest-www.log" >/dev/null 2>&1
net_spoof_answers() {
  local out=""
  for _ in 1 2 3; do
    out="${out}$(sec_ssh "curl -s --max-time 5 http://${net_b_ip}:5173/") "
    sleep 1
  done
  printf '%s' "${out% }"
}
check_output "the VM still reaches b, not a, at b's address" "sectest-b sectest-b sectest-b" net_spoof_answers
check_output "b's agent still answers at b's address with b's token" "200" \
  sec_ssh "curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H @${SEC_REMOTE_DIR}/b.agent http://${net_b_ip}:7400/health"
check_output "a's listener received none of b's traffic" "0" \
  sec_exec a root "grep -c GET /tmp/sectest-www.log"

# The platform takes a workspace's address from the host side, never from
# the workspace's own report (SPEC.md 23.5, 24.5).  a now lists b's address
# ahead of its own, so a platform that trusted a's report would record b's
# address for a, dial a's previews there, and send a's agent token to b.
echo ""
echo "Listing b's address ahead of a's own inside a..."
net_a_cidr=$(sec_exec a root "ip -4 -o addr show dev eth0 scope global" 2>/dev/null \
  | awk -v ip="$net_a_ip" '{ split($4, x, "/"); if (x[1] == ip) { print $4; exit } }')
net_a_route=$(sec_exec a root "ip -4 route show default dev eth0" 2>/dev/null | head -1)
sec_exec a root "ip addr del ${net_a_cidr} dev eth0; ip addr add ${net_a_cidr} dev eth0; ip route replace ${net_a_route}" >/dev/null 2>&1
net_reported_first() {
  sec_ssh "sudo -n incus query '/1.0/instances/$(sec_instance a)/state?project=${SEC_PROJECT}'" 2>/dev/null \
    | jq -r '[.network.eth0.addresses[] | select(.family == "inet" and .scope == "global") | .address][0] // empty'
}
check_output "a's own report lists b's address first (control)" "$net_b_ip" net_reported_first

# Each workspace serves its own page on 5174; only b listens on 5175.
for key in a b; do
  sec_exec "$key" student "mkdir -p /tmp/sectest-own && echo sectest-own-${key} > /tmp/sectest-own/index.html && \
    (setsid nohup python3 -m http.server 5174 --directory /tmp/sectest-own >/dev/null 2>&1 &) ; \
    if [ ${key} = b ]; then (setsid nohup python3 -m http.server 5175 --directory /tmp/sectest-own >/dev/null 2>&1 &); fi; sleep 1" >/dev/null 2>&1
done

# The worker refreshes workspace status every 15 seconds; the address must
# stay a's own across at least two refreshes.
net_recorded() { sec_psql "SELECT agent_address FROM workspaces WHERE id = '$(sec_ws_id "$1")'"; }
net_recorded_stays() {
  local i got
  for i in 1 2 3 4 5 6 7 8; do
    got=$(net_recorded a)
    [ "$got" = "$net_a_ip" ] || { printf '%s' "$got"; return; }
    [ "$i" = 8 ] || sleep 5
  done
  printf '%s' "$got"
}
check_output "a's recorded address stays its own while a claims b's" "$net_a_ip" net_recorded_stays
check_output "b's recorded address stays its own" "$net_b_ip" net_recorded b

# The API reaches a's agent at the recorded address with a's token.  a's
# listening list comes from a's agent only if it shows 5174 and not 5175.
net_listening_a() {
  local i ports=""
  for i in $(seq 1 15); do
    sec_http a GET "/workspaces/$(sec_ws_id a)/listening" >/dev/null
    ports=$(jq -r '[.. | objects | .port? | numbers] | unique | map(tostring) | join(" ")' "$SEC_LAST_BODY" 2>/dev/null)
    [[ " $ports " == *" 5174 "* ]] && break
    sleep 2
  done
  if [[ " $ports " == *" 5174 "* ]] && [[ " $ports " != *" 5175 "* ]]; then echo "a's agent"; else echo "ports: ${ports:-none}"; fi
}
check_output "the API's agent connection for a reaches a's own agent" "a's agent" net_listening_a

# The preview gateway dials a's recorded address: a's page, never b's.
if ! declare -F pe_grant >/dev/null || ! declare -F pe_bootstrap >/dev/null; then
  sec_na "a's preview dials a's own address while a claims b's" "the preview-edge module did not run, so its helpers are missing"
else
  check_output "a gets a preview grant for 5174 (control)" "201" pe_grant a 5174
  net_pv_origin=$(jq -r '.previewOrigin // empty' "$SEC_LAST_BODY" 2>/dev/null)
  net_pv_boot=$(jq -r '.bootstrapUrl // empty' "$SEC_LAST_BODY" 2>/dev/null)
  if [ -z "$net_pv_origin" ] || [ -z "$net_pv_boot" ]; then
    bad "a's preview dials a's own address while a claims b's (no bootstrap URL)"
  else
    pe_bootstrap "$net_pv_boot" net-a.cookie >/dev/null
    check_output "a's preview dials a's own address while a claims b's" "200 sectest-own-a" \
      pe_serves net-a.cookie "${net_pv_origin}/"
  fi
fi

sec_exec a root "ip addr del ${net_b_ip}/32 dev eth0" >/dev/null 2>&1 || true
