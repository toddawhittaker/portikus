#!/usr/bin/env bash
# Proves from outside that only SSH, HTTP and HTTPS answer on a Portikus
# server (docs/SPEC.md section 24.1).  Run it from another machine on the
# internet, never on the server itself, where loopback services answer.
#
#   scripts/external-port-check.sh [--ports RANGE] [--no-nmap] HOST
#
# Scans every TCP port, and with nmap run as root a set of UDP ports, and
# fails when anything answers that is not in ALLOWED_PORTS (default
# "22 80 443"; add the SSH or site port if the server uses another one).
# HOST is a name or one address.  A name is scanned at every IPv4 and IPv6
# address it resolves to (through getent), and each address must answer.
# A server reached through a tunnel has an origin address too: run the
# check against that address as well.
# Uses nmap when installed, otherwise bash's /dev/tcp for TCP only, which
# cannot tell a closed port from a filtered one, so it never passes.
#
# Exit status: 0 only allowed ports answer, 1 another port answers,
# 2 bad usage or a name that does not resolve, 3 an address answered
# nothing, so nothing was proved there, 4 a scan did not finish, or
# nmap was not used and the coverage is partial.
set -euo pipefail

usage() { echo "usage: $0 [--ports RANGE] [--no-nmap] HOST" >&2; exit 2; }

ports="1-65535"
use_nmap=1
host=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ports) [ $# -ge 2 ] || usage; ports="$2"; shift 2 ;;
    --no-nmap) use_nmap=0; shift ;;
    -*) usage ;;
    *) [ -z "${host}" ] || usage; host="$1"; shift ;;
  esac
done
[ -n "${host}" ] || usage
[[ "${ports}" =~ ^[0-9]+-[0-9]+$ ]] || { echo "--ports takes a range such as 1-65535" >&2; exit 2; }
read -r -a allowed <<<"${ALLOWED_PORTS:-22 80 443}"
command -v nmap >/dev/null || use_nmap=0

# Services a misconfigured server most often exposes over UDP: DNS, DHCP,
# NTP, SNMP, IPsec, mDNS, SSDP, memcached, WireGuard, HTTP/3, and the
# workspace egress resolver.
udp_ports="53,67,68,69,111,123,137,161,443,500,1900,4500,5300,5353,11211,51820"

# A literal address is scanned as given; a name at each of its addresses.
# getent's IPv6 lookup also returns IPv4-mapped addresses, which are the
# IPv4 ones again.
if [[ "${host}" == *:* || "${host}" =~ ^[0-9.]+$ ]]; then
  addresses=("${host}")
else
  command -v getent >/dev/null || {
    echo "getent is missing: run the check once for each address ${host} has" >&2; exit 2; }
  mapfile -t addresses < <(
    { getent ahostsv4 "${host}" || true; getent ahostsv6 "${host}" || true; } \
      | awk '{print $1}' | grep -v '^::ffff:' | awk '!seen[$0]++')
  [ "${#addresses[@]}" -gt 0 ] || { echo "${host} does not resolve" >&2; exit 2; }
fi

is_allowed() {
  local p
  for p in "${allowed[@]}"; do [ "$p" = "$1" ] && return 0; done
  return 1
}

udp_checked=0
[ "${use_nmap}" = 1 ] && [ "$(id -u)" = 0 ] && udp_checked=1

# nmap's own exit status decides whether a scan counts, so a scan that
# stops partway never reads as a clean one.
scan() { # scan tcp|udp ADDRESS: prints the open port numbers
  local family=() kind=(-sT -p "${ports}")
  [[ "$2" == *:* ]] && family=(-6)
  # A connect scan needs no root; -Pn scans even a host that ignores
  # nmap's discovery probes.  Only "open" counts for UDP: a dropped UDP
  # probe shows as open|filtered.
  [ "$1" = udp ] && kind=(-sU -p "${udp_ports}")
  local out
  out="$(nmap "${family[@]}" -Pn "${kind[@]}" -T4 --open -oG - "$2")" || return 1
  grep -oE "[0-9]+/open/$1" <<<"${out}" | cut -d/ -f1 || true
}

status=0
incomplete=0
silent=0
for address in "${addresses[@]}"; do
  open_tcp=()
  open_udp=()
  if [ "${use_nmap}" = 1 ]; then
    if ! mapfile -t open_tcp < <(scan tcp "${address}") || ! wait "$!"; then
      echo "FAIL  the tcp scan of ${address} did not finish"; incomplete=1
    fi
    if [ "${udp_checked}" = 1 ]; then
      if ! mapfile -t open_udp < <(scan udp "${address}") || ! wait "$!"; then
        echo "FAIL  the udp scan of ${address} did not finish"; incomplete=1
      fi
    fi
  else
    first="${ports%-*}"
    last="${ports#*-}"
    # Parallel probes: a dropped port costs the whole timeout.  The inner
    # script expands $0 itself.
    # shellcheck disable=SC2016
    mapfile -t open_tcp < <(
      seq "${first}" "${last}" | xargs -P 512 -I{} bash -c \
        'timeout 3 bash -c "exec 3<>/dev/tcp/$0/{}" 2>/dev/null && echo {}' "${address}" | sort -n)
  fi
  for port in "${open_tcp[@]}"; do
    if is_allowed "${port}"; then echo "ok    tcp/${port} answers on ${address} (allowed)"
    else echo "FAIL  tcp/${port} answers on ${address} and is not allowed"; status=1; fi
  done
  for port in "${open_udp[@]}"; do
    if is_allowed "${port}"; then echo "ok    udp/${port} answers on ${address} (allowed)"
    else echo "FAIL  udp/${port} answers on ${address} and is not allowed"; status=1; fi
  done
  if [ $(( ${#open_tcp[@]} + ${#open_udp[@]} )) -eq 0 ]; then
    echo "FAIL  nothing answered on ${address}; check the address and that this machine can reach it."
    silent=1
  fi
done

if [ "${udp_checked}" = 1 ]; then
  echo "note  UDP checked only ports ${udp_ports}; read the server's firewall rules for the rest."
else
  echo "note  UDP was not checked: it needs nmap, run as root."
fi
[ "${status}" = 0 ] || exit 1
[ "${incomplete}" = 0 ] || exit 4
[ "${silent}" = 0 ] || exit 3
if [ "${use_nmap}" = 0 ]; then
  echo "INCOMPLETE  only ${allowed[*]} answered on ${addresses[*]} (TCP ${ports}), but coverage is partial: without nmap a closed port and a filtered one look the same. Install nmap for a full check."
  exit 4
fi
echo "PASS  only ${allowed[*]} answer on ${addresses[*]} (TCP ${ports})."
