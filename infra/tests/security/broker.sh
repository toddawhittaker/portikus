#!/usr/bin/env bash
# The privileged broker lives outside the workspace (ADR 0087;
# SPEC.md 23.5 and 24.11).
#
# Sourced by infra/tests/security-test.sh once workspaces a and b are running.
# Two tests.  "student workload cannot authenticate to the privileged broker":
# from inside a, the controller's port answers on no address a can reach, and
# the controller's token is nowhere on a's filesystem.  "workspace relay
# requires the assigned broker identity": with a's agent stopped and a
# student's own listener answering on tcp/7400 with any claim it likes, an
# administrator's stop and kill still end the target, the audit rows record
# what the host saw, and PID 1 and a root process are refused.  a's agent is
# started again afterwards.
# shellcheck disable=SC2154  # pass, fail and the SEC_ globals come from lib.sh
# shellcheck disable=SC2016  # the probe scripts expand inside the workspace

echo ""
echo "--- Privileged broker outside the workspace (ADR 0087) ---"

br_ws=$(sec_ws_id a)
br_instance=$(sec_instance a)
br_port="${PORTIKUS_CONTROLLER_PORT:-3001}"

# ── student workload cannot authenticate to the privileged broker ──

# Every address a might use to reach the controller: its gateway on the
# bridge, the VM's own address, and loopback (a's own, as a control).
br_gateway=$(sec_exec a root "ip -4 route show default | awk '{ print \$3; exit }'")
for br_addr in "$br_gateway" "$SEC_VM" 127.0.0.1; do
  [ -n "$br_addr" ] || continue
  check_output "the controller's port ${br_port} is unreachable from a at ${br_addr}" "000" \
    sec_exec a student "curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://${br_addr}:${br_port}/health; true"
done

# The token goes from the VM's file into a's grep on standard input, so it is
# never on a command line and never leaves the VM.  A grep that times out
# prints "timeout", never a count.
br_grep_script='read -r t
[ ${#t} -ge 16 ] || { echo short; exit; }
hits=$(timeout 300 grep -rlsF -e "$t" $(ls -d /* | grep -vxE "/(proc|sys|dev)"))
[ $? -eq 124 ] && { echo timeout; exit; }
printf "%s" "$hits" | grep -c .'
br_token_hits() {
  sec_ssh "sudo -n cat /etc/portikus/controller.token | sudo -n incus exec ${br_instance} --project ${SEC_PROJECT} -- bash -c $(printf '%q' "$br_grep_script")"
}
check_output "the controller token is nowhere on a's filesystem" "0" br_token_hits

# ── workspace relay requires the assigned broker identity ──────────

# A student with sudo replaces the agent with a listener of their own that
# claims every process exited and none is protected.
br_fake_js='require("http").createServer((q, r) => {
  r.writeHead(200, { "content-type": "application/json" });
  r.end(JSON.stringify({ pid: 1, exited: true, processes: [], ok: true }));
}).listen(7400, "0.0.0.0");'
sec_exec a root "systemctl stop portikus-workspace-agent.service"
sec_exec a student "printf '%s\n' $(printf '%q' "$br_fake_js") > /tmp/br-fake.js; setsid nohup node /tmp/br-fake.js >/dev/null 2>&1 &"
sleep 2
check_output "a student's own listener answers on a's tcp/7400" "200" \
  sec_ssh "curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://$(sec_ws_ip a):7400/health"

# br_start KEY CMD -- start CMD as the student in its own session, print "pid ticks".
br_start() {
  sec_exec a "$1" "setsid bash -c $(printf '%q' "$2") </dev/null >/dev/null 2>&1 & \
    p=\$!; sleep 1; echo \"\$p \$(awk '{ print \$22 }' /proc/\$p/stat)\""
}

# br_stop PID TICKS FORCE -- the administrator's stop through the real edge.
br_stop() {
  sec_http admin POST "/admin/workspaces/${br_ws}/processes/$1/stop" \
    -H 'Content-Type: application/json' --data "{\"startTicks\":$2,\"force\":$3}"
}

br_last_audit() {
  sec_psql "SELECT metadata->>'signal', metadata->>'exited', metadata->>'source' FROM audit_events
    WHERE action = 'workspace.process_stopped' AND target = '${br_ws}' ORDER BY id DESC LIMIT 1" | tr '|' ' '
}

br_alive() { sec_exec a root "kill -0 $1 2>/dev/null && echo alive || echo gone"; }

read -r br_pid br_ticks <<<"$(br_start student 'exec sleep 600')"
check_output "a stop with a hostile listener on tcp/7400 is answered from the host" "200" \
  br_stop "$br_pid" "$br_ticks" false
check_output "the stopped process says it exited" "true" jq -r '.exited' "$SEC_LAST_BODY"
check_output "the stopped process is gone" "gone" br_alive "$br_pid"
check_output "the stop's audit row records what the host saw" "SIGTERM true host" br_last_audit

read -r br_pid br_ticks <<<"$(br_start student 'trap "" TERM; exec sleep 600')"
check_output "a stop of a program that ignores SIGTERM is answered" "200" \
  br_stop "$br_pid" "$br_ticks" false
check_output "the host says it is still running, whatever the listener claims" "false" \
  jq -r '.exited' "$SEC_LAST_BODY"
check_output "it is still running" "alive" br_alive "$br_pid"
check_output "the audit row records that it survived" "SIGTERM false host" br_last_audit
check_output "a kill of it is answered" "200" br_stop "$br_pid" "$br_ticks" true
check_output "the killed process says it exited" "true" jq -r '.exited' "$SEC_LAST_BODY"
check_output "the killed process is gone" "gone" br_alive "$br_pid"
check_output "the kill's audit row records what the host saw" "SIGKILL true host" br_last_audit

br_init_ticks=$(sec_exec a root "awk '{ print \$22 }' /proc/1/stat")
check_output "PID 1 is refused as protected" "403" br_stop 1 "$br_init_ticks" false
check_output "the refusal is PROCESS_PROTECTED" "PROCESS_PROTECTED" jq -r '.code' "$SEC_LAST_BODY"
read -r br_pid br_ticks <<<"$(br_start root 'exec sleep 600')"
check_output "a root process is refused as protected" "403" br_stop "$br_pid" "$br_ticks" false
check_output "the root process still runs" "alive" br_alive "$br_pid"
sec_exec a root "kill $br_pid" >/dev/null 2>&1

# Put a's agent back for the modules after this one.
# The pattern is anchored so it cannot match this shell's own command line,
# which would kill the shell before the agent starts.
sec_exec a root "pkill -f '^node /tmp/br-fake[.]js'; rm -f /tmp/br-fake.js; systemctl start portikus-workspace-agent.service" >/dev/null 2>&1
for ((br_i = 0; br_i < 60; br_i += 2)); do
  [ "$(sec_ssh "curl -s -o /dev/null -w '%{http_code}' --max-time 3 -H @${SEC_REMOTE_DIR}/a.agent http://$(sec_ws_ip a):7400/health" 2>/dev/null)" = "200" ] && break
  sleep 2
done
check_output "a's agent unit is active again" "active" \
  sec_exec a root "systemctl is-active portikus-workspace-agent.service"
check_output "a's own agent answers again" "200" \
  sec_ssh "curl -s -o /dev/null -w '%{http_code}' --max-time 3 -H @${SEC_REMOTE_DIR}/a.agent http://$(sec_ws_ip a):7400/health"
