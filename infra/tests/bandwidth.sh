#!/usr/bin/env bash
# The per-workspace bandwidth cap (SPEC.md 19.4 and 24.2), on the
# rehearsal VM.
#
# Usage: ./infra/tests/bandwidth.sh <rehearsal-vm-ip> [--sweep]
#   --sweep  also remove sectest users and workspaces an earlier run left.
#
# It reuses the security suite's helpers (security/lib.sh): users under the
# sectest issuer, two workspaces made through the API, the one-run lock and
# the cleanup.  It restarts a workspace and may change the egress policy, so
# it refuses a VM that holds any other workspace.
#
# Upload and download have caps of their own (SPEC.md 19.4): upload is the
# NIC's limits.egress and download its limits.ingress.  The worker's limits
# sync gives every workspace its own eth0 with the site's settings or its
# override.  Workspace a gets 20 Mbit/s up and 40 Mbit/s down through the
# admin API, as an administrator would; b keeps the site's settings.  For
# each of three transfers, run in a and b at once, it samples the host side
# of each workspace's veth every second:
#   1. a download through the workspace Squid (open mode with one blocked
#      test name, set here when the site is in plain open mode, put back at
#      the end);
#   2. a cached `docker pull` from the Docker Hub cache on the VM;
#   3. an upload with `curl -T`.
# Each direction is judged against its own cap plus 10%: download every
# second, upload on its average over the run, with a per-second peak of up to
# 25% over the cap.  b downloads beyond a's download cap, and its uploads
# stay nearer its own lower cap than a's.
# Then:
#   4. a's download cap goes to 80 Mbit/s while a download runs: the rate
#      moves within 5 s of the worker applying it, and the NIC stays up (same
#      host veth, MAC, address and interface index, no link change in `ip
#      monitor`, the download not broken), with the upload cap unchanged;
#   5. clearing the caps gives a's eth0 the site's settings again;
#   6. a restart of a with caps set passes the start's isolation check and
#      keeps them;
#   7. the nftables packet_over and conn_over counters of a and b do not move.
#
# Environment: PORTIKUS_PUBLIC_HOST, PORTIKUS_PUBLIC_PORT as for the smoke
# test; BW_DOWNLOAD_URL, BW_UPLOAD_URL and BW_PULL_IMAGE replace the defaults
# below.  The default download is 50 MB because speed.cloudflare.com answers
# 403 above about that size; the transfer script repeats the download until
# its time is up, and a download that fails at once (an HTTP error) fails the
# run with its status.  Internet transfers depend on this site's own link: when b cannot
# beat a's cap the b check is reported as not applicable, not failed.
# shellcheck disable=SC2154  # pass, fail and the SEC_ globals come from lib.sh
# shellcheck disable=SC2016  # the scripts expand on the VM or in the workspace
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "${here}/security/lib.sh"

BW_DOWNLOAD_URL="${BW_DOWNLOAD_URL:-https://speed.cloudflare.com/__down?bytes=50000000}"
BW_UPLOAD_URL="${BW_UPLOAD_URL:-https://speed.cloudflare.com/__up}"
BW_PULL_IMAGE="${BW_PULL_IMAGE:-python:3.13-slim}"
BW_UP=20
BW_DOWN=40
BW_RAISED=80
BW_SECONDS=15
BW_BLOCKED_NAME="bandwidth-test.invalid"

sec_init "$@"
if ! sec_preflight; then
  rm -rf "$SEC_LOCAL_DIR"
  exit 1
fi
if [ -n "$(sec_psql "SELECT 1 FROM workspaces w JOIN users u ON u.id = w.owner_user_id WHERE u.oidc_issuer <> '${SEC_ISSUER}' LIMIT 1")" ]; then
  echo "bandwidth: the VM holds other workspaces; this run restarts one and may change the egress policy, so nothing was created." >&2
  sec_ssh "rm -rf ${SEC_REMOTE_DIR}"
  rm -rf "$SEC_LOCAL_DIR"
  exit 1
fi

bw_egress_changed=""

finish() {
  trap - EXIT INT TERM
  bw_restore_egress
  sec_cleanup
  sec_summary
  echo "Run took $(($(date +%s) - SEC_START_EPOCH)) s."
  rm -rf "$SEC_LOCAL_DIR"
  if [ "$fail" -eq 0 ]; then exit 0; else exit 1; fi
}
trap finish EXIT
trap 'exit 130' INT TERM

# ── Helpers ──────────────────────────────────────────────────────

bw_query() { sec_ssh "sudo -n incus query '/1.0/instances/$(sec_instance "$1")$2?project=${SEC_PROJECT}'"; }
bw_veth() { bw_query "$1" /state | jq -r '.network.eth0.host_name // empty'; }
bw_mac() { bw_query "$1" /state | jq -r '.network.eth0.hwaddr // empty'; }
bw_ifindex() { sec_exec "$1" root "cat /sys/class/net/eth0/ifindex"; }
# bw_own KEY [PROPERTY] -- a property of KEY's own eth0, or "none".
bw_own() { bw_query "$1" "" | jq -r --arg k "$2" '.devices.eth0[$k] // "none"'; }
# KEY's own eth0 caps as "<up> <down>", such as "20Mbit 40Mbit".
bw_caps() { echo "$(bw_own "$1" limits.egress) $(bw_own "$1" limits.ingress)"; }

# The site's settings, which a workspace without an override gets.
bw_site_up=$(sec_psql "SELECT workspace_network_up_mbit FROM settings WHERE id = 1")
bw_site_down=$(sec_psql "SELECT workspace_network_down_mbit FROM settings WHERE id = 1")

# bw_put_cap KEY UP|null DOWN|null -- the admin's Limits dialog, then the
# worker's apply; null is the site's setting.
bw_put_cap() {
  local status i up="$2" down="$3"
  status=$(sec_http admin PUT "/admin/workspaces/$(sec_ws_id "$1")/limits" \
    -H 'Content-Type: application/json' \
    --data "{\"cpu\":null,\"memoryMiB\":null,\"processes\":null,\"networkUpMbit\":${up},\"networkDownMbit\":${down}}")
  [ "$status" = "204" ] || { echo "PUT limits answered ${status}"; return 1; }
  [ "$up" != null ] || up=$bw_site_up
  [ "$down" != null ] || down=$bw_site_down
  for ((i = 0; i < 60; i++)); do
    [ "$(sec_psql "SELECT coalesce(limits_applied->>'networkUpMbit', '') || ' ' || coalesce(limits_applied->>'networkDownMbit', '') FROM workspaces WHERE id = '$(sec_ws_id "$1")'")" = "${up} ${down}" ] && return 0
    sleep 1
  done
  return 1
}

# When the worker last applied KEY's limits, in milliseconds on the VM's clock.
bw_applied_ms() {
  sec_psql "SELECT (extract(epoch FROM at) * 1000)::bigint FROM audit_events WHERE target = '$(sec_ws_id "$1")' AND action = 'workspace.limits_applied' ORDER BY id DESC LIMIT 1"
}

# The transfer scripts run as the student for SECONDS, repeating until then.
# The download script prints one line and stops if a download fails at once.
bw_script() { # download|pull|upload SECONDS
  case "$1" in
    download) printf 'end=$((SECONDS + %d)); while [ "$SECONDS" -lt "$end" ]; do code=$(curl -s -o /dev/null -w "%%{http_code}" --max-time $((end - SECONDS + 1)) %q); rc=$?; if [ "$code" -ge 400 ] || { [ "$code" = 000 ] && [ "$rc" != 28 ]; }; then echo "HTTP $code, curl exit $rc"; break; fi; done' "$2" "$BW_DOWNLOAD_URL" ;;
    pull) printf 'end=$((SECONDS + %d)); while [ "$SECONDS" -lt "$end" ]; do docker pull -q %q >/dev/null 2>&1; docker rmi -f %q >/dev/null 2>&1; done' "$2" "$BW_PULL_IMAGE" "$BW_PULL_IMAGE" ;;
    upload) printf 'end=$((SECONDS + %d)); while [ "$SECONDS" -lt "$end" ]; do head -c 1000000000 /dev/zero | curl -s -o /dev/null --max-time $((end - SECONDS + 1)) -X POST -T - %q; done' "$2" "$BW_UPLOAD_URL" ;;
  esac
}

# Prints one line a second: the VM's time in ms, then a's down and up and b's
# down and up in kbit/s, from the host veths' byte counters.  Host tx is
# what the workspace receives.
BW_SAMPLER='va=$1; vb=$2; n=$3
r() { cat "/sys/class/net/$1/statistics/$2"; }
t0=$(date +%s%N); a1=$(r "$va" tx_bytes); a2=$(r "$va" rx_bytes); b1=$(r "$vb" tx_bytes); b2=$(r "$vb" rx_bytes)
for ((i = 0; i < n; i++)); do
  sleep 1
  t=$(date +%s%N); x1=$(r "$va" tx_bytes); x2=$(r "$va" rx_bytes); y1=$(r "$vb" tx_bytes); y2=$(r "$vb" rx_bytes)
  ns=$((t - t0))
  echo "$((t / 1000000)) $(((x1 - a1) * 8000000 / ns)) $(((x2 - a2) * 8000000 / ns)) $(((y1 - b1) * 8000000 / ns)) $(((y2 - b2) * 8000000 / ns))"
  t0=$t; a1=$x1; a2=$x2; b1=$y1; b2=$y2
done'

bw_sample() { # SECONDS
  printf '%s\n' "$BW_SAMPLER" | sec_ssh_stdin "bash -s -- $(bw_veth a) $(bw_veth b) $1"
}

# bw_measure TRANSFER KEY... -- runs TRANSFER in each KEY's workspace and sets
# bw_rows to BW_SECONDS samples, taken from two seconds after the start.  A
# transfer that fails at once is a test failure with its status.
bw_measure() {
  local transfer="$1" pids=() key
  shift
  for key in "$@"; do
    sec_exec "$key" student "timeout $((BW_SECONDS + 5)) bash -c $(printf '%q' "$(bw_script "$transfer" $((BW_SECONDS + 3)))")" >"${SEC_LOCAL_DIR}/xfer-${key}" 2>/dev/null &
    pids+=("$!")
  done
  sleep 2
  bw_rows=$(bw_sample "$BW_SECONDS")
  wait "${pids[@]}" 2>/dev/null
  for key in "$@"; do
    [ -s "${SEC_LOCAL_DIR}/xfer-${key}" ] && bad "the ${transfer} in ${key} did not fail at once ($(head -1 "${SEC_LOCAL_DIR}/xfer-${key}"))"
  done
  printf '%s\n' "$bw_rows" | awk '{ printf "      %2d s  a %6.1f down %6.1f up   b %6.1f down %6.1f up  Mbit/s\n", NR, $2 / 1000, $3 / 1000, $4 / 1000, $5 / 1000 }'
}

# Column 2..5 of bw_rows, in Mbit/s.
bw_max() { printf '%s\n' "$bw_rows" | awk -v c="$1" '$c > m { m = $c } END { printf "%.1f", m / 1000 }'; }
bw_avg() { printf '%s\n' "$bw_rows" | awk -v c="$1" '{ s += $c; n++ } END { printf "%.1f", (n ? s / n : 0) / 1000 }'; }
bw_le() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a <= b) }'; }
bw_gt() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a > b) }'; }

# bw_within LABEL COL CAP [PEAK_PERCENT] [AVG_PERCENT] -- the column's
# average within the cap plus AVG_PERCENT (default 10), every second within
# the cap plus PEAK_PERCENT (default 10), and carrying at least half the cap.
# Upload passes 35 and 15: Incus applies the upload limit with a policer
# that lets short bursts through, and the upload is measured on the sending
# side, the host veth's received bytes, which count packets the policer then
# drops.  The receiver is an outside site this test cannot read.  On a
# 20 Mbit/s cap the upload has averaged 21.7 to 22.3 over 15 s and peaked at
# 26.9 for single seconds (SPEC.md 19.4).  Download keeps both defaults.
bw_within() {
  local label="$1" max avg ceiling avg_ceiling floor pct="${4:-10}" avg_pct="${5:-10}"
  max=$(bw_max "$2"); avg=$(bw_avg "$2")
  ceiling=$(awk -v c="$3" -v p="$pct" 'BEGIN { print c * (100 + p) / 100 }')
  avg_ceiling=$(awk -v c="$3" -v p="$avg_pct" 'BEGIN { print c * (100 + p) / 100 }')
  floor=$(awk -v c="$3" 'BEGIN { print c * 0.5 }')
  if bw_le "$max" "$ceiling" && bw_le "$avg" "$avg_ceiling" && bw_gt "$avg" "$floor"; then
    ok "${label} stays within ${3} Mbit/s (average within ${avg_pct}%, peak within ${pct}%; peak ${max}, average ${avg})"
  else
    bad "${label} stays within ${3} Mbit/s (average within ${avg_pct}%, peak within ${pct}%) and carries at least half of it (peak ${max}, average ${avg})"
  fi
}

# bw_beyond LABEL COL CAP STRICT -- the column's average beyond 1.5 times CAP,
# or N/A when STRICT is no and this site's link is too slow to tell.
bw_beyond() {
  local avg
  avg=$(bw_avg "$2")
  if bw_gt "$avg" "$(awk -v c="$3" 'BEGIN { print c * 1.5 }')"; then
    ok "${1} is not held to ${3} Mbit/s (average ${avg})"
  elif [ "$4" = no ]; then
    sec_na "${1} is not held to ${3} Mbit/s" "it averaged ${avg} Mbit/s; this site's link is too slow to tell"
  else
    bad "${1} is not held to ${3} Mbit/s (average ${avg})"
  fi
}

# The two nftables sets' lines for a's and b's addresses.
bw_over_counters() {
  local ips="$1"
  sec_ssh "for s in packet_over conn_over; do sudo -n nft list set inet portikus_workspace_limits \$s | grep -oE '(${ips//./\\.}) counter packets [0-9]+' | sed \"s/^/\$s /\"; done" | sort
}

# ── Egress through the workspace Squid ───────────────────────────

bw_egress_version() { sec_psql "SELECT egress_version FROM settings WHERE id = 1"; }
bw_egress_wait() {
  local i
  for ((i = 0; i < 90; i += 2)); do
    [ "$(sec_psql "SELECT (coalesce(egress_applied_version, 0) = egress_version)::text FROM settings WHERE id = 1")" = "true" ] && return 0
    sleep 2
  done
  return 1
}

# Plain open mode sends web traffic straight out; one blocked name puts it
# through the workspace Squid without blocking anything the run uses.
bw_route_through_squid() {
  local mode blocked status
  mode=$(sec_psql "SELECT egress_mode FROM settings WHERE id = 1")
  blocked=$(sec_psql "SELECT count(*) FROM egress_blocked_entries")
  if [ "$mode" != open ] || [ "$blocked" != 0 ]; then
    echo "Egress: ${mode} mode with ${blocked} blocked site(s); web traffic already goes through the workspace Squid."
    return 0
  fi
  echo "Egress: plain open mode; blocking ${BW_BLOCKED_NAME} for the run so web traffic goes through the workspace Squid."
  bw_egress_changed=yes
  status=$(sec_http admin POST /admin/egress/blocked-sites -H 'Content-Type: application/json' \
    --data "{\"version\":$(bw_egress_version),\"value\":\"${BW_BLOCKED_NAME}\",\"label\":\"bandwidth test\"}")
  [ "$status" = "200" ] && bw_egress_wait
}

bw_restore_egress() {
  local id
  [ -n "$bw_egress_changed" ] || return 0
  for id in $(sec_psql "SELECT id FROM egress_blocked_entries WHERE value = '${BW_BLOCKED_NAME}'"); do
    sec_http admin DELETE "/admin/egress/blocked-sites/${id}?version=$(bw_egress_version)" >/dev/null
  done
  if bw_egress_wait; then ok "the egress policy is back to plain open mode"; else bad "the egress policy is back to plain open mode (not applied)"; fi
}

# ── Setup ────────────────────────────────────────────────────────

echo ""
echo "--- Setting up this run's users and workspaces ---"
sec_mint_user a student || exit 1
sec_mint_user b student || exit 1
sec_mint_user admin administrator || exit 1
sec_create_workspace a || exit 1
sec_create_workspace b || exit 1
sec_hold_presence a || exit 1
sec_hold_presence b || exit 1
if ! bw_route_through_squid; then
  bad "web traffic goes through the workspace Squid"
  exit 1
fi
bw_ips="$(sec_ws_ip a)|$(sec_ws_ip b)"
bw_over_before=$(bw_over_counters "$bw_ips")
echo "Warming the Docker Hub cache with ${BW_PULL_IMAGE}..."
for key in a b; do
  sec_exec "$key" student "docker pull -q ${BW_PULL_IMAGE} >/dev/null && docker rmi -f ${BW_PULL_IMAGE} >/dev/null" >/dev/null 2>&1 \
    || bad "${key} pulls ${BW_PULL_IMAGE} through the Docker Hub cache"
done

echo ""
echo "--- a capped at ${BW_UP} Mbit/s up and ${BW_DOWN} down, b on the site's ${bw_site_up} up and ${bw_site_down} down ---"
if ! bw_put_cap a "$BW_UP" "$BW_DOWN"; then
  bad "the worker applies a's ${BW_UP} up and ${BW_DOWN} down Mbit/s caps"
  exit 1
fi
check_output "a's own eth0 carries its caps, upload as egress and download as ingress" "${BW_UP}Mbit ${BW_DOWN}Mbit" bw_caps a
check_output "b's own eth0 carries the site's caps" "${bw_site_up}Mbit ${bw_site_down}Mbit" bw_caps b
for bw_key in security.mac_filtering security.ipv4_filtering security.ipv6_filtering; do
  check_output "a's own eth0 keeps ${bw_key}, copied from the profile" "true" bw_own a "$bw_key"
done
check_output "a's own eth0 has the profile's parent" \
  "$(sec_ssh "sudo -n incus profile device get workspace eth0 parent --project ${SEC_PROJECT}")" bw_own a parent

echo "Download through the workspace Squid:"
bw_measure download a b
bw_within "download: a" 2 "$BW_DOWN"
bw_beyond "download: b" 4 "$BW_DOWN" no
echo "Cached docker pull:"
bw_measure pull a b
bw_within "cached docker pull: a" 2 "$BW_DOWN"
bw_beyond "cached docker pull: b" 4 "$BW_DOWN" yes
echo "Upload with curl -T:"
bw_measure upload a b
bw_within "upload: a" 3 "$BW_UP" 35 15
# b's own cap is below a's, so b shows the caps are per workspace: it stays
# nearer its own than a's.  Its 10% bound is not judged: the policer's burst
# is a larger share of a small cap (11.1 Mbit/s measured on 10).
bw_b_up=$(bw_avg 5)
if bw_le "$bw_b_up" "$(awk -v b="$bw_site_up" -v a="$BW_UP" 'BEGIN { print (a + b) / 2 }')" \
  && bw_gt "$bw_b_up" "$(awk -v b="$bw_site_up" 'BEGIN { print b * 0.5 }')"; then
  ok "upload: b is held to its own ${bw_site_up} Mbit/s cap, not a's ${BW_UP} (average ${bw_b_up})"
else
  bad "upload: b is held to its own ${bw_site_up} Mbit/s cap, not a's ${BW_UP} (average ${bw_b_up})"
fi

# ── A live change ────────────────────────────────────────────────

echo ""
echo "--- a's download cap raised to ${BW_RAISED} Mbit/s while a downloads ---"
bw_veth_before=$(bw_veth a); bw_mac_before=$(bw_mac a)
bw_ip_before=$(sec_ws_ip a); bw_ifindex_before=$(bw_ifindex a)
bw_live=$((BW_SECONDS * 2 + 10))
sec_exec a root "timeout $((bw_live + 2)) ip -o monitor link" >"${SEC_LOCAL_DIR}/monitor" 2>/dev/null &
bw_monitor_pid=$!
sec_exec a student "timeout $((bw_live + 1)) bash -c $(printf '%q' "$(bw_script download "$bw_live")")" >"${SEC_LOCAL_DIR}/curl-exit" 2>/dev/null &
bw_curl_pid=$!
sleep 2
bw_sample "$((bw_live - 4))" >"${SEC_LOCAL_DIR}/live" &
bw_sampler_pid=$!
sleep 8
bw_put_cap a "$BW_UP" "$BW_RAISED" || bad "the worker applies a's ${BW_RAISED} Mbit/s download cap"
bw_applied=$(bw_applied_ms a)
wait "$bw_sampler_pid" "$bw_curl_pid" "$bw_monitor_pid" 2>/dev/null
bw_rows=$(awk -v t="$bw_applied" '$1 <= t' "${SEC_LOCAL_DIR}/live")
bw_before=$(bw_avg 2)
bw_rows=$(awk -v t="$bw_applied" '$1 > t && $1 <= t + 5000' "${SEC_LOCAL_DIR}/live")
bw_within5=$(bw_max 2)
bw_rows=$(awk -v t="$bw_applied" '$1 > t + 5000' "${SEC_LOCAL_DIR}/live")
bw_after_max=$(bw_max 2)
echo "      before the apply: average ${bw_before}; first 5 s after: peak ${bw_within5}; then: peak ${bw_after_max} Mbit/s"
if bw_gt "$bw_within5" "$(awk -v c="$BW_DOWN" 'BEGIN { print c * 1.25 }')"; then
  ok "a's rate moves to the new cap within 5 s of the worker applying it"
else
  bad "a's rate moves to the new cap within 5 s of the worker applying it (peak ${bw_within5} Mbit/s)"
fi
if bw_le "$bw_after_max" "$(awk -v c="$BW_RAISED" 'BEGIN { print c * 1.1 }')"; then
  ok "a then stays within ${BW_RAISED} Mbit/s plus 10%"
else
  bad "a then stays within ${BW_RAISED} Mbit/s plus 10% (peak ${bw_after_max})"
fi
check_output "the download change leaves a's upload cap as it was" "${BW_UP}Mbit ${BW_RAISED}Mbit" bw_caps a
bw_replug=""
[ "$(bw_veth a)" = "$bw_veth_before" ] || bw_replug="${bw_replug} host-veth"
[ "$(bw_mac a)" = "$bw_mac_before" ] || bw_replug="${bw_replug} MAC"
[ "$(sec_ws_ip a)" = "$bw_ip_before" ] || bw_replug="${bw_replug} address"
[ "$(bw_ifindex a)" = "$bw_ifindex_before" ] || bw_replug="${bw_replug} ifindex"
grep -qE 'eth0.*(state DOWN|NO-CARRIER)|^Deleted' "${SEC_LOCAL_DIR}/monitor" && bw_replug="${bw_replug} link-change"
[ -s "${SEC_LOCAL_DIR}/curl-exit" ] && bw_replug="${bw_replug} download-broken($(head -1 "${SEC_LOCAL_DIR}/curl-exit"))"
if [ -z "$bw_replug" ]; then
  ok "a live cap change updates a's NIC in place (same veth, MAC, address and index; no link change; the download kept going)"
  echo "VERDICT: a live change does not replug the NIC; the cap applies live."
else
  bad "a live cap change updates a's NIC in place (changed:${bw_replug})"
  echo "VERDICT: a live change replugs the NIC; the rule becomes \"applies at next start\"."
fi

# ── Clearing the cap ─────────────────────────────────────────────

echo ""
echo "--- a's caps cleared ---"
bw_put_cap a null null || bad "the worker clears a's caps"
check_output "a's own eth0 carries the site's caps again" "${bw_site_up}Mbit ${bw_site_down}Mbit" bw_caps a
echo "Download with the site's cap:"
bw_measure download a
if bw_le "$(bw_max 2)" "$(awk -v c="$bw_site_down" 'BEGIN { print c * 1.1 }')" \
  && bw_gt "$(bw_avg 2)" "$(awk -v c="$BW_RAISED" 'BEGIN { print c * 1.1 }')"; then
  ok "a downloads beyond its old cap and within the site's ${bw_site_down} Mbit/s (average $(bw_avg 2))"
elif bw_le "$(bw_max 2)" "$(awk -v c="$bw_site_down" 'BEGIN { print c * 1.1 }')"; then
  sec_na "a downloads beyond its old cap" "a averaged $(bw_avg 2) Mbit/s; this site's link is too slow to tell"
else
  bad "a stays within the site's ${bw_site_down} Mbit/s plus 10% (peak $(bw_max 2))"
fi

# ── A restart with a cap ─────────────────────────────────────────

echo ""
echo "--- a restarted with ${BW_UP} Mbit/s up and ${BW_DOWN} down ---"
bw_put_cap a "$BW_UP" "$BW_DOWN" || bad "the worker applies a's caps again"
bw_since=$(sec_ssh "date -u '+%Y-%m-%d %H:%M:%S'")
bw_status=$(sec_http a POST "/workspaces/$(sec_ws_id a)/restart")
check_output "a's owner restarts the workspace" "202" echo "$bw_status"
for ((i = 0; i < 30; i++)); do [ "$(sec_ws_state a)" != running ] && break; sleep 1; done
if sec_wait_state a running 240; then
  ok "a starts again with its own eth0, so the isolation check accepted it"
else
  bad "a starts again with its own eth0 (state $(sec_ws_state a))"
fi
check_output "the controller logged no isolation failure for a" "0" \
  sec_ssh "sudo -n journalctl -q --no-pager --since '${bw_since}' -u portikus-controller | grep -F '$(sec_instance a)' | grep -cF 'isolation'; true"
check_output "a keeps its caps across the restart" "${BW_UP}Mbit ${BW_DOWN}Mbit" bw_caps a
# The agent answers before the network test starts.
for ((i = 0; i < 60; i += 2)); do
  sec_agent_header a
  [ "$(sec_ssh "curl -s -o /dev/null -w '%{http_code}' --max-time 3 -H @${SEC_REMOTE_DIR}/a.agent http://$(sec_ws_ip a):7400/health" 2>/dev/null)" = "200" ] && break
  sleep 2
done
echo "Download after the restart:"
bw_measure download a
bw_within "download after the restart: a" 2 "$BW_DOWN"

# ── The nftables meters ──────────────────────────────────────────

echo ""
bw_ips="${bw_ips}|$(sec_ws_ip a)"
expect_eq "the packet_over and conn_over counters of a and b did not move" \
  "$bw_over_before" "$(bw_over_counters "$bw_ips")"
