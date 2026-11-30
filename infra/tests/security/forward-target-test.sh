#!/usr/bin/env bash
# Checks that the security suite finds where this host forwards the public
# port, from a firewall listing, so the probe-control check can tell a forward
# to another VM from none.  No VM and no root.
#
# Usage: ./infra/tests/security/forward-target-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "${here}/lib.sh"

ruleset='table ip nat {
	chain PORTIKUS_PUBLISH {
		iifname "eno1" tcp dport 8443 counter packets 501 bytes 26052 dnat to 10.100.0.120
	}
	chain PORTIKUS_PUBLISH_LOCAL {
		ip daddr 192.168.10.48 tcp dport 8443 counter packets 624 bytes 37440 dnat to 10.100.0.120
	}
	chain DOCKER {
		ip daddr 127.0.0.1 iifname != "br-1" tcp dport 8503 counter packets 0 bytes 0 dnat to 172.24.0.7:8501
		iifname != "br-2" tcp dport 443 counter packets 5 bytes 9 dnat to 172.27.0.4:443
		ip daddr 192.168.10.99 tcp dport 9000 dnat ip to 10.9.9.9:80
	}
}'

target() { printf '%s\n' "$ruleset" | sec_dnat_target "$@"; }

expect_eq "a forward of the public port to the pilot is found" "10.100.0.120" "$(target 192.168.10.48 8443)"
expect_eq "a rule for any destination matches a port-only rule" "172.27.0.4" "$(target 192.168.10.48 443)"
expect_eq "a rule for another destination address is ignored" "" "$(target 192.168.10.48 8503)"
expect_eq "the older 'dnat ip to' form is read" "10.9.9.9" "$(target 192.168.10.99 9000)"
expect_eq "a port nothing forwards finds nothing" "" "$(target 192.168.10.48 8444)"
expect_eq "an empty ruleset finds nothing" "" "$(printf '' | sec_dnat_target 192.168.10.48 8443)"

echo "--- ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
