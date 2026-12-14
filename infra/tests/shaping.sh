#!/usr/bin/env bash
# Traffic shaping on the VM's uplink (SPEC.md section 23.6), on the rehearsal
# VM.
#
# Usage: ./infra/tests/shaping.sh <rehearsal-vm-ip> [--sweep]
#   --sweep  also remove sectest users and workspaces an earlier run left.
#
# It reuses the security suite's helpers (security/lib.sh): users under the
# sectest issuer, workspaces made through the API, the one-run lock and the
# cleanup.  It changes the egress policy and reboots the VM, so it refuses a
# VM that holds any other workspace.  It sets the rates in
# /etc/portikus/shaping.env, the file setup writes from the two answers, and
# puts the file back at the end.
#
#   1. In allow-list mode a workspace's upload goes through the workspace
#      Squid, which sends it from the VM itself: with a 6 Mbit/s budget the
#      workspace class's queue carries at least half the budget and no more
#      than the budget plus 10%, and the default class carries under a tenth
#      of that.  The queues are judged, not the workspace's own rate, because
#      Squid takes in each POST faster than it sends it on.  It runs first,
#      before the heavy phase can make the upload target refuse the run.
#   2. Four workspaces upload at once under a 20 Mbit/s budget, each capped at
#      the site's upload setting: together they stay within the budget plus
#      10%, and each gets 25% of what they send, give or take 10 points.
#   3. Behind a tunnel, with this host as the connector, a terminal echo
#      through the edge gains under 100 ms (median) while four downloads
#      through the edge fill the tunnel class, which holds its 20 Mbit/s
#      rate.  It needs the site set up with tunnel true and this host's
#      address on the VM's network in trusted_proxies; otherwise it is N/A.
#   4. The status file holds both classes' rates and counts and no address.
#   5. Both values off removes the root qdisc.
#   6. The nftables filter chains set no mark, and the shaping chains hook
#      forward and output at mangle priority.
#   7. The qdisc is back after a reboot.
#
# Environment: PORTIKUS_PUBLIC_HOST, PORTIKUS_PUBLIC_PORT as for the smoke
# test; SH_UPLOAD_URL and SH_UPLOAD_HOST replace the upload target, which the
# allow-list phase lists for the run.
# shellcheck disable=SC2154  # pass, fail and the SEC_ globals come from lib.sh
# shellcheck disable=SC2016  # the scripts expand on the VM or in the workspace
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "${here}/security/lib.sh"

SH_UPLOAD_URL="${SH_UPLOAD_URL:-https://speed.cloudflare.com/__up}"
SH_UPLOAD_HOST="${SH_UPLOAD_HOST:-speed.cloudflare.com}"
SH_BUDGET=20
SH_SQUID_BUDGET=6
SH_TUNNEL=20
SH_SECONDS=20
SH_KEYS=(a b c d)
SH_ENV=/etc/portikus/shaping.env

sec_init "$@"
if ! sec_preflight; then
  rm -rf "$SEC_LOCAL_DIR"
  exit 1
fi
if [ -n "$(sec_psql "SELECT 1 FROM workspaces w JOIN users u ON u.id = w.owner_user_id WHERE u.oidc_issuer <> '${SEC_ISSUER}' LIMIT 1")" ]; then
  echo "shaping: the VM holds other workspaces; this run reboots the VM and changes the egress policy, so nothing was created." >&2
  sec_ssh "rm -rf ${SEC_REMOTE_DIR}"
  rm -rf "$SEC_LOCAL_DIR"
  exit 1
fi

sh_env_saved=$(sec_ssh "cat ${SH_ENV}")
sh_uplink=$(sed -n 's/^UPLINK=//p' <<<"$sh_env_saved")
sh_egress_mode=""
sh_load_pids=()

finish() {
  trap - EXIT INT TERM
  local pid
  for pid in "${sh_load_pids[@]}"; do kill "$pid" 2>/dev/null; done
  sh_restore_egress
  if [ -n "$sh_env_saved" ]; then
    printf '%s\n' "$sh_env_saved" | sec_ssh_stdin "sudo -n tee ${SH_ENV} >/dev/null && sudo -n systemctl restart portikus-traffic-shaping && sudo -n systemctl start portikus-shaping-status"
  fi
  sec_cleanup
  sec_summary
  echo "Run took $(($(date +%s) - SEC_START_EPOCH)) s."
  rm -rf "$SEC_LOCAL_DIR"
  if [ "$fail" -eq 0 ]; then exit 0; else exit 1; fi
}
trap finish EXIT
trap 'exit 130' INT TERM

# ── Helpers ──────────────────────────────────────────────────────

# sh_rates WORKSPACE_MBIT TUNNEL_MBIT -- blank is off; applies them now.
sh_rates() {
  sec_ssh "sudo -n sed -i -e 's/^WORKSPACE_MBIT=.*/WORKSPACE_MBIT=$1/' -e 's/^TUNNEL_MBIT=.*/TUNNEL_MBIT=$2/' ${SH_ENV} \
    && sudo -n systemctl restart portikus-traffic-shaping && sudo -n systemctl start portikus-shaping-status"
}

# The root qdisc's kind and handle, such as "htb 1:".
sh_root() { sec_ssh "/usr/sbin/tc -j qdisc show dev ${sh_uplink} root" | jq -r '.[0] | "\(.kind) \(.handle)"'; }
# The kind of the queue under a class, such as "cake".
sh_leaf() { sec_ssh "/usr/sbin/tc -j qdisc show dev ${sh_uplink}" | jq -r --arg p "$1" '[.[] | select(.parent == $p) | .kind][0] // "none"'; }
# The filter chains' hook lines, in order.
sh_policies() { grep -E '^\s*type ' <<<"$sh_filter" | sed 's/^\s*//'; }
# A class's rate as tc reports it, such as "20Mbit".
sh_class_rate() {
  sec_ssh "/usr/sbin/tc -j class show dev ${sh_uplink} classid $1" \
    | jq -r 'if .[0].rate then "\(.[0].rate / 125000 | floor)Mbit" else "none" end'
}

# sh_counters VETH... -- one line: the VM's time in ns, each veth's received
# bytes (what its workspace sent), then the tunnel, workspace and default
# queues' bytes sent.
sh_counters() {
  sec_ssh "date +%s%N; for v in $*; do cat /sys/class/net/\$v/statistics/rx_bytes; done; \
    /usr/sbin/tc -s -j qdisc show dev ${sh_uplink} | jq -r '(\"10:\", \"20:\", \"30:\") as \$h | [.[] | select(.handle == \$h) | .bytes][0] // 0'" | paste -sd' '
}

# sh_mbit BEFORE AFTER FIELD -- Mbit/s of one counter between two lines.
sh_mbit() {
  awk -v a="$1" -v b="$2" -v f="$3" 'BEGIN { split(a, x, " "); split(b, y, " ")
    printf "%.2f", (y[f] - x[f]) * 8000 / (y[1] - x[1]) }'
}
sh_le() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a <= b) }'; }
sh_ge() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a >= b) }'; }

sh_veth() { sec_ssh "sudo -n incus query '/1.0/instances/$(sec_instance "$1")/state?project=${SEC_PROJECT}'" | jq -r '.network.eth0.host_name // empty'; }

# The upload runs as the student, 25 MB at a time until SECONDS have passed.
# It prints the first answer that was not a success, such as "HTTP 429" (a
# 1xx is an upload its time limit cut after "100 Continue"), so
# a target that refuses the run is told apart from a stalled upload.
sh_upload() { # KEY SECONDS
  sec_exec "$1" student "end=\$((SECONDS + $2)); said=; while [ \"\$SECONDS\" -lt \"\$end\" ]; do code=\$(head -c 25000000 /dev/zero | curl -s -o /dev/null -w '%{http_code}' --max-time \$((end - SECONDS + 1)) -X POST -T - $(printf '%q' "$SH_UPLOAD_URL")); case \$code in 1*|2*|000) ;; *) [ -n \"\$said\" ] || echo \"HTTP \$code\"; said=1; sleep 1 ;; esac; done" 2>/dev/null
}
# sh_refused KEY... -- what the upload target answered each, if not success.
sh_refused() {
  local key out=""
  for key in "$@"; do
    [ -s "${SEC_LOCAL_DIR}/up-${key}" ] && out="${out} ${key}: $(head -1 "${SEC_LOCAL_DIR}/up-${key}")"
  done
  printf '%s' "$out"
}

# ── Egress in allow-list mode ────────────────────────────────────

sh_egress_version() { sec_psql "SELECT egress_version FROM settings WHERE id = 1"; }
sh_egress_wait() {
  local i
  for ((i = 0; i < 90; i += 2)); do
    [ "$(sec_psql "SELECT (coalesce(egress_applied_version, 0) = egress_version)::text FROM settings WHERE id = 1")" = "true" ] && return 0
    sleep 2
  done
  return 1
}
sh_egress_put() { # PATH JSON-with-@VERSION@
  [ "$(sec_http admin "$1" "$2" -H 'Content-Type: application/json' --data "${3//@VERSION@/$(sh_egress_version)}")" = 200 ]
}

sh_allow_list() {
  sh_egress_mode=$(sec_psql "SELECT egress_mode FROM settings WHERE id = 1")
  sh_egress_put POST /admin/egress/entries "{\"version\":@VERSION@,\"kind\":\"host\",\"value\":\"${SH_UPLOAD_HOST}\",\"label\":\"shaping test\"}" \
    && sh_egress_put PUT /admin/egress/mode '{"version":@VERSION@,"mode":"allow-list"}' \
    && sh_egress_wait
}

sh_restore_egress() {
  local id
  [ -n "$sh_egress_mode" ] || return 0
  sh_egress_put PUT /admin/egress/mode "{\"version\":@VERSION@,\"mode\":\"${sh_egress_mode}\"}" || true
  for id in $(sec_psql "SELECT id FROM egress_entries WHERE value = '${SH_UPLOAD_HOST}' AND label = 'shaping test'"); do
    sec_http admin DELETE "/admin/egress/entries/${id}?version=$(sh_egress_version)" >/dev/null
  done
  if sh_egress_wait; then ok "the egress policy is back to ${sh_egress_mode} mode"; else bad "the egress policy is back to ${sh_egress_mode} mode (not applied)"; fi
  sh_egress_mode=""
}

# ── Setup ────────────────────────────────────────────────────────

echo ""
echo "--- Setting up this run's users and workspaces ---"
echo "Uplink: ${sh_uplink}"
sec_mint_user admin administrator || exit 1
for key in "${SH_KEYS[@]}"; do
  sec_mint_user "$key" student || exit 1
  sec_create_workspace "$key" || exit 1
done
for key in "${SH_KEYS[@]}"; do
  sec_hold_presence "$key" || exit 1
done
sh_veths=()
for key in "${SH_KEYS[@]}"; do sh_veths+=("$(sh_veth "$key")"); done
sh_site_up=$(sec_psql "SELECT workspace_network_up_mbit FROM settings WHERE id = 1")
echo "Each workspace's upload cap: ${sh_site_up} Mbit/s (the site's setting)"

# ── 1. Squid's uploads count against the budget ─────────────────

echo ""
echo "--- An upload through the workspace Squid in allow-list mode, under a ${SH_SQUID_BUDGET} Mbit/s budget ---"
if ! sh_allow_list; then
  bad "the administrator switches to allow-list mode with ${SH_UPLOAD_HOST} listed, and it is applied"
else
  ok "the administrator switches to allow-list mode with ${SH_UPLOAD_HOST} listed, and it is applied"
  sh_rates "$SH_SQUID_BUDGET" ""
  sh_upload a $((SH_SECONDS + 8)) >"${SEC_LOCAL_DIR}/up-a" & sh_load_pids+=("$!")
  sleep 4
  sh_before=$(sh_counters "${sh_veths[@]}")
  sleep "$SH_SECONDS"
  sh_after=$(sh_counters "${sh_veths[@]}")
  wait "${sh_load_pids[@]}" 2>/dev/null
  sh_load_pids=()
  sh_a=$(sh_mbit "$sh_before" "$sh_after" 2)
  sh_queue=$(sh_mbit "$sh_before" "$sh_after" 7)
  sh_default=$(sh_mbit "$sh_before" "$sh_after" 8)
  echo "      a sent ${sh_a} Mbit/s to Squid; the workspace queue sent ${sh_queue} Mbit/s, the default queue ${sh_default}"
  if sh_ge "$sh_queue" "$(awk -v c="$SH_SQUID_BUDGET" 'BEGIN { print c / 2 }')" \
    && sh_le "$sh_queue" "$(awk -v c="$SH_SQUID_BUDGET" 'BEGIN { print c * 1.1 }')"; then
    ok "an upload through Squid fills the workspace class within the ${SH_SQUID_BUDGET} Mbit/s budget plus 10% (${sh_queue})"
  else
    bad "an upload through Squid fills the workspace class within the ${SH_SQUID_BUDGET} Mbit/s budget plus 10% (${sh_queue}; target refused:$(sh_refused a))"
  fi
  if sh_le "$sh_default" "$(awk -v q="$sh_queue" 'BEGIN { print q / 10 }')"; then
    ok "Squid's upload does not leak into the default class (${sh_default} Mbit/s)"
  else
    bad "Squid's upload does not leak into the default class (${sh_default} of ${sh_queue} Mbit/s)"
  fi
  sh_restore_egress
fi

# ── 2. Four workspaces share the budget ──────────────────────────

echo ""
echo "--- Four workspaces uploading under a ${SH_BUDGET} Mbit/s budget ---"
sh_rates "$SH_BUDGET" ""
check_output "the root qdisc is HTB" "htb 1:" sh_root
check_output "the workspace class runs at the budget" "${SH_BUDGET}Mbit" sh_class_rate 1:20
check_output "the workspace class queues with cake" "cake" sh_leaf 1:20
check_output "the rest goes at line rate through fq_codel" "fq_codel" sh_leaf 1:30
check_output "with the tunnel value off there is no tunnel class" "none" sh_class_rate 1:10
for key in "${SH_KEYS[@]}"; do sh_upload "$key" $((SH_SECONDS + 8)) >"${SEC_LOCAL_DIR}/up-${key}" & sh_load_pids+=("$!"); done
sleep 4
sh_before=$(sh_counters "${sh_veths[@]}")
sleep "$SH_SECONDS"
sh_after=$(sh_counters "${sh_veths[@]}")
wait "${sh_load_pids[@]}" 2>/dev/null
sh_load_pids=()
sh_rates_each=()
for i in 1 2 3 4; do
  sh_rates_each+=("$(sh_mbit "$sh_before" "$sh_after" $((i + 1)))")
done
sh_total=$(printf '%s\n' "${sh_rates_each[@]}" | awk '{ s += $1 } END { printf "%.2f", s }')
sh_queue=$(sh_mbit "$sh_before" "$sh_after" 7)
echo "      a ${sh_rates_each[0]}, b ${sh_rates_each[1]}, c ${sh_rates_each[2]}, d ${sh_rates_each[3]}; together ${sh_total}; the workspace queue sent ${sh_queue} Mbit/s"
sh_limit=$(awk -v c="$SH_BUDGET" 'BEGIN { print c * 1.1 }')
if sh_le "$sh_queue" "$sh_limit" && sh_le "$sh_total" "$sh_limit"; then
  ok "four uploads together stay within the ${SH_BUDGET} Mbit/s budget plus 10%"
else
  bad "four uploads together stay within the ${SH_BUDGET} Mbit/s budget plus 10% (queue ${sh_queue}, workspaces ${sh_total})"
fi
if [ -n "$(sh_refused "${SH_KEYS[@]}")" ]; then
  bad "the upload target took every upload (refused$(sh_refused "${SH_KEYS[@]}"))"
fi
if ! sh_ge "$sh_total" "$(awk -v c="$SH_BUDGET" 'BEGIN { print c * 0.6 }')"; then
  sec_na "each workspace gets 25% of the budget, give or take 10 points" "together they sent ${sh_total} Mbit/s; this site's uplink is too slow to fill the budget"
else
  for i in 0 1 2 3; do
    sh_share=$(awk -v r="${sh_rates_each[$i]}" -v t="$sh_total" 'BEGIN { printf "%.1f", r * 100 / t }')
    sh_key=${SH_KEYS[$i]}
    if sh_ge "$sh_share" 15 && sh_le "$sh_share" 35; then
      ok "${sh_key} gets ${sh_share}% of the uploads, within 25% give or take 10 points"
    else
      bad "${sh_key} gets ${sh_share}% of the uploads, outside 25% give or take 10 points"
    fi
  done
fi

# ── 3. A terminal echo through the tunnel class ──────────────────

echo ""
echo "--- A terminal echo through the edge while downloads fill the ${SH_TUNNEL} Mbit/s tunnel class ---"
sh_host_ip=$(sec_ssh 'echo "${SSH_CONNECTION%% *}"')
if ! sec_ssh "sudo -n nft list chain inet filter shaping_output" | grep -F "${sh_host_ip}" | grep -q 'mark'; then
  sec_na "the tunnel class keeps a terminal echo quick" "the site is not set up with tunnel true and this host (${sh_host_ip}) in trusted_proxies"
else
  sh_rates "$SH_BUDGET" "$SH_TUNNEL"
  check_output "the tunnel class runs at its rate" "${SH_TUNNEL}Mbit" sh_class_rate 1:10
  sec_ssh "cat ${SEC_CA}" >"${SEC_LOCAL_DIR}/ca.crt"
  # The edge accepts the connector only with one visitor address.
  sh_visitor="198.51.100.7"
  sh_asset=$(sec_ssh "cd /usr/lib/portikus/web && find . -type f -name '*.js' -printf '%s %P\n' | sort -n | tail -1 | cut -d' ' -f2")
  echo "Downloading /${sh_asset} through the edge as the connector."
  # This host reaches the site's name at the VM's address, as a connector
  # would, whatever the name resolves to here.
  sh_get() {
    curl -s -o /dev/null --cacert "${SEC_LOCAL_DIR}/ca.crt" -H "CF-Connecting-IP: ${sh_visitor}" \
      --resolve "${SEC_PUBLIC_HOST}:${SEC_PUBLIC_PORT}:${SEC_VM}" "$@"
  }
  cat >"${SEC_LOCAL_DIR}/pin.cjs" <<'JS'
const dns = require("node:dns");
const [host, address] = (process.env.SH_PIN || "").split("=");
const original = dns.lookup;
dns.lookup = (name, options, callback) => {
	if (name !== host) return original(name, options, callback);
	if (typeof options === "function") callback = options;
	if (options && options.all) return callback(null, [{ address, family: 4 }]);
	return callback(null, address, 4);
};
JS
  check_output "this host reaches the edge as the connector" "200" \
    sh_get -w '%{http_code}' "${SEC_API}/${sh_asset}"
  if [ "$(sec_http b POST "/workspaces/$(sec_ws_id b)/terminals" -H 'Content-Type: application/json' --data '{}')" = "201" ]; then
    sh_tid=$(jq -r '.id // empty' "$SEC_LAST_BODY" 2>/dev/null)
  else
    sh_tid=""
  fi
  # The marker is typed in two quoted halves, so only the command's output
  # holds it whole.  Prints "max median" in ms.
  cat >"${SEC_LOCAL_DIR}/echo.mjs" <<'JS'
import fs from "node:fs";
const [url, origin, visitor, rounds] = process.argv.slice(2);
const cookie = fs.readFileSync(0, "utf8").trim();
const ws = new WebSocket(url, { headers: { origin, cookie, "cf-connecting-ip": visitor } });
ws.binaryType = "arraybuffer";
let screen = "", round = -1, want = "", sentAt = 0;
const times = [];
function next() {
	round++;
	if (round >= Number(rounds)) {
		times.sort((x, y) => x - y);
		console.log(`${Math.round(times.at(-1))} ${Math.round(times[times.length >> 1])}`);
		process.exit(0);
	}
	screen = "";
	want = `E${round}Q${round}Z`;
	sentAt = performance.now();
	ws.send(JSON.stringify({ type: "input", data: `echo E${round}Q"${round}Z"\r` }));
}
ws.addEventListener("message", (event) => {
	if (round === -1 && sentAt === 0) {
		sentAt = 1;
		setTimeout(next, 1000);
		return;
	}
	screen += typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
	if (want && screen.includes(want)) {
		want = "";
		times.push(performance.now() - sentAt);
		setTimeout(next, 250);
	}
});
ws.addEventListener("error", () => process.exit(1));
setTimeout(() => process.exit(1), 60000);
JS
  sh_echo() {
    SH_PIN="${SEC_PUBLIC_HOST}=${SEC_VM}" NODE_EXTRA_CA_CERTS="${SEC_LOCAL_DIR}/ca.crt" \
      node --require "${SEC_LOCAL_DIR}/pin.cjs" "${SEC_LOCAL_DIR}/echo.mjs" \
      "${SEC_API/https/wss}/workspaces/$(sec_ws_id b)/terminals/${sh_tid}/ws" "${SEC_API}" "$sh_visitor" 15 \
      <"${SEC_LOCAL_DIR}/b.cookie" 2>/dev/null
  }
  sh_quiet=$(sh_echo)
  echo "      quiet: terminal echo max and median ${sh_quiet:-none} ms"
  check "a terminal echo through the edge works while the tunnel is quiet (control)" test -n "$sh_quiet"
  for i in 1 2 3 4; do
    (end=$((SECONDS + 40)); while [ "$SECONDS" -lt "$end" ]; do sh_get --max-time 20 "${SEC_API}/${sh_asset}"; done) &
    sh_load_pids+=("$!")
  done
  sleep 4
  sh_before=$(sh_counters "${sh_veths[@]}")
  sh_loaded=$(sh_echo)
  sh_after=$(sh_counters "${sh_veths[@]}")
  for pid in "${sh_load_pids[@]}"; do kill "$pid" 2>/dev/null; done
  wait "${sh_load_pids[@]}" 2>/dev/null
  sh_load_pids=()
  sh_tunnel=$(sh_mbit "$sh_before" "$sh_after" 6)
  echo "      loaded: terminal echo max and median ${sh_loaded:-none} ms; the tunnel queue sent ${sh_tunnel} Mbit/s"
  if [ -n "$sh_quiet" ] && [ -n "$sh_loaded" ] && [ $((${sh_loaded#* } - ${sh_quiet#* })) -lt 100 ]; then
    ok "four downloads through the tunnel class add under 100 ms to a terminal echo (median ${sh_quiet#* } to ${sh_loaded#* } ms)"
  else
    bad "four downloads through the tunnel class add under 100 ms to a terminal echo (quiet ${sh_quiet:-none}, loaded ${sh_loaded:-none})"
  fi
  if sh_le "$sh_tunnel" "$(awk -v c="$SH_TUNNEL" 'BEGIN { print c * 1.1 }')" && sh_ge "$sh_tunnel" "$(awk -v c="$SH_TUNNEL" 'BEGIN { print c * 0.8 }')"; then
    ok "the tunnel class holds its ${SH_TUNNEL} Mbit/s rate under load (${sh_tunnel})"
  else
    bad "the tunnel class holds its ${SH_TUNNEL} Mbit/s rate under load, within 80% to 110% (${sh_tunnel})"
  fi
fi

# ── 4. The status file ───────────────────────────────────────────

echo ""
echo "--- The status file ---"
sh_rates "$SH_BUDGET" "$SH_TUNNEL"
sh_status=$(sec_ssh "cat /run/portikus-shaping.json")
echo "      ${sh_status}"
check_output "the status file is world-readable and root's" "644 root" sec_ssh "stat -c '%a %U' /run/portikus-shaping.json"
# shellcheck disable=SC2016  # jq, not shell
check "the status file is fresh and holds both classes' rates, bytes and drops" \
  jq -e --argjson w "$SH_BUDGET" --argjson t "$SH_TUNNEL" \
  '(now - (.observedAt | fromdateiso8601)) < 120
   and .classes.workspaces.rateMbit == $w and .classes.tunnel.rateMbit == $t
   and ([.classes[] | .sentBytes, .drops] | all(type == "number" and . >= 0))' <<<"$sh_status"
if jq -r 'del(.observedAt) | .. | scalars | tostring' <<<"$sh_status" | grep -Eq '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|[0-9a-fA-F]*:[0-9a-fA-F]*:'; then
  bad "the status file holds no address"
else
  ok "the status file holds no address"
fi

# ── 5. Both values off ───────────────────────────────────────────

echo ""
echo "--- Both values off ---"
sh_rates "" ""
sh_default=$(sh_root)
if [ "${sh_default#* }" != "1:" ] && [ "${sh_default% *}" != htb ]; then
  ok "both values off remove the root qdisc (${sh_default} is the uplink's default)"
else
  bad "both values off remove the root qdisc (still ${sh_default})"
fi
check "the status file says both classes are off" \
  sec_ssh "jq -e '.classes.workspaces == null and .classes.tunnel == null' /run/portikus-shaping.json"

# ── 6. The filter chains ─────────────────────────────────────────

echo ""
echo "--- The nftables chains ---"
sh_ruleset=$(sec_ssh "sudo -n nft list table inet filter")
sh_filter=$(awk '/^\tchain (input|forward|output) \{/, /^\t\}/' <<<"$sh_ruleset")
check "the filter chains are there" test -n "$sh_filter"
if grep -q 'mark' <<<"$sh_filter"; then bad "the filter chains set no mark"; else ok "the filter chains set no mark"; fi
check_output "the filter chains keep their hooks and policies" \
  "$(printf '%s\n' 'type filter hook input priority filter; policy drop;' 'type filter hook forward priority filter; policy drop;' 'type filter hook output priority filter; policy accept;')" \
  sh_policies
check "the forward marks run at mangle priority" grep -q 'type filter hook forward priority mangle; policy accept;' <<<"$sh_ruleset"
check "the output marks run in a route chain at mangle priority" grep -q 'type route hook output priority mangle; policy accept;' <<<"$sh_ruleset"

# ── 7. A reboot ──────────────────────────────────────────────────

echo ""
echo "--- The qdisc after a reboot ---"
sh_rates "$SH_BUDGET" ""
# The workspaces go first; the cleanup at the end finds nothing more to do.
sec_cleanup
sec_ssh "sudo -n systemctl reboot" >/dev/null 2>&1 || true
sleep 15
for ((i = 0; i < 60; i++)); do sec_ssh true >/dev/null 2>&1 && break; sleep 5; done
sec_ssh "mkdir -p ${SEC_REMOTE_DIR}" >/dev/null 2>&1
for ((i = 0; i < 30; i++)); do [ "$(sec_ssh 'systemctl is-active portikus-traffic-shaping' 2>/dev/null)" = active ] && break; sleep 2; done
check_output "the root qdisc is HTB again after a reboot" "htb 1:" sh_root
check_output "the workspace class has its budget after a reboot" "${SH_BUDGET}Mbit" sh_class_rate 1:20
check "the forward marks are back after a reboot" sec_ssh "sudo -n nft list chain inet filter shaping_forward | grep -q 'mark set'"
