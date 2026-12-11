#!/usr/bin/env bash
# Open preview streams through the real Caddy and the API's relays
# (SPEC.md 5.1 and 24.7, ADR 0088).
#
# Sourced by infra/tests/security-test.sh once workspaces a and b are running.
# Part one holds a WebSocket and an event stream on a's preview and checks
# that each way a's access ends closes both within 2 seconds of the action's
# answer, and that a new preview works once the gate is undone.  Part two
# opens more streams than one workspace may hold and checks the limit, that
# b's preview is untouched, and that a's comes back once the streams end.
# shellcheck disable=SC2154  # pass, fail and the SEC_ globals come from lib.sh

echo ""
echo "--- Preview streams ---"

# The workspace limit of SPEC.md 24.7.
ps_limit=512
ps_attempts=600
# Pooled idle connections Caddy keeps to a relay count toward the limit, so
# a few from the modules before this one may still hold places.
ps_pool_slack=16
# SPEC.md 5.1: an open stream closes within 2 seconds of access ending.
ps_close_ms=2000
# /preview/authorize caches its lookups for 2 seconds by design (SPEC.md
# 24.7, ADR 0034), so a page asked sooner than this after an action may still be
# answered from the cache.  The old session's check waits past it.
ps_authorize_cache_s=2.5
ps_ports=(5191 5192 5193)
# Matches the server's own command line only, anchored so it cannot match the
# shell that runs the pkill, whose command line holds this text too.
ps_server_pattern='^python3 /tmp/sectest-ps-server[.]py'
ps_dir="${SEC_REMOTE_DIR}"

# A server that streams forever: an event stream at /sse, and a WebSocket
# that sends a frame every second.  Any other path answers its key.
ps_server_py='import base64, hashlib, http.server, socketserver, sys, threading, time
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def do_GET(self):
        try:
            if self.headers.get("Upgrade", "").lower() == "websocket":
                key = self.headers.get("Sec-WebSocket-Key", "") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", base64.b64encode(hashlib.sha1(key.encode()).digest()).decode())
                self.end_headers()
                while True:
                    self.wfile.write(b"\x81\x04tick"); self.wfile.flush(); time.sleep(1)
            if self.path == "/sse":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                chunk = b"data: " + b"x" * 16000 + b"\n\n"
                while True:
                    self.wfile.write(chunk); self.wfile.flush(); time.sleep(0.05)
            body = ("sectest-ps-" + sys.argv[1]).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            self.close_connection = True
    def log_message(self, *a): pass
class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    request_queue_size = 1024
servers = [S(("0.0.0.0", int(p)), H) for p in sys.argv[2:]]
for s in servers[1:]:
    threading.Thread(target=s.serve_forever, daemon=True).start()
servers[0].serve_forever()'
ps_server_b64=$(printf '%s\n' "$ps_server_py" | base64 -w0)

# The stream client, on the VM so it reaches Caddy on loopback as
# pe_get does.  "hold OUT STOP SECONDS ORIGIN COOKIE-FILE" opens one event
# stream and one WebSocket and logs when each opens and closes.  "flood OUT
# STOP SECONDS N ORIGIN COOKIE-FILE..." opens N event streams one after
# another across the origins, never reading them, logs a summary and holds
# them.  Either ends at its stop file, the run's stop-all file, or SECONDS.
# shellcheck disable=SC2016  # JavaScript, expanded by Node
ps_client_js='import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
const [mode, out, stop, seconds, ...rest] = process.argv.slice(2);
const stopAll = `${process.env.SEC_DIR}/stop-all`;
const agent = new https.Agent({ keepAlive: false, maxSockets: Infinity });
const log = (line) => fs.appendFileSync(out, `${line}\n`);
const cookieOf = (file) => fs.readFileSync(file, "utf8").trim().replace(/^Cookie:\s*/i, "");
const open = [];
function options(origin, cookie, path, extra = {}) {
	const u = new URL(origin);
	return {
		host: "127.0.0.1", port: Number(u.port || 443), servername: u.hostname, path, agent,
		headers: { host: u.host, cookie, ...extra },
	};
}
function once(fn) { let done = false; return () => { if (!done) { done = true; fn(); } }; }
function sse(origin, cookie, read, onClose) {
	return new Promise((resolve) => {
		const req = https.request(options(origin, cookie, "/sse", { accept: "text/event-stream" }), (res) => {
			if (res.statusCode !== 200) {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (c) => { if (body.length < 8192) body += c; });
				const done = once(() => resolve({ status: res.statusCode, retry: res.headers["retry-after"] ?? "-", body }));
				res.on("end", done); res.on("close", done); res.on("error", done);
				return;
			}
			if (read) res.resume(); else res.pause();
			const closed = once(onClose);
			res.on("close", closed); req.socket.on("close", closed);
			open.push(req);
			resolve({ status: 200 });
		});
		req.on("error", (e) => resolve({ status: 0, body: String(e.code ?? e.message) }));
		req.end();
	});
}
function ws(origin, cookie, onClose) {
	return new Promise((resolve) => {
		const req = https.request(options(origin, cookie, "/ws", {
			origin: new URL(origin).origin, connection: "Upgrade", upgrade: "websocket",
			"sec-websocket-version": "13", "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
		}));
		req.on("upgrade", (_res, socket) => {
			socket.resume();
			socket.on("close", once(onClose));
			open.push(socket);
			resolve({ status: 101 });
		});
		req.on("response", (res) => { res.resume(); resolve({ status: res.statusCode }); });
		req.on("error", (e) => resolve({ status: 0, body: String(e.code ?? e.message) }));
		req.end();
	});
}
function finish() {
	for (const s of open) s.destroy();
	log(`stopped ${Date.now()}`);
	process.exit(0);
}
setInterval(() => { if (fs.existsSync(stop) || fs.existsSync(stopAll)) finish(); }, 200);
setTimeout(finish, Number(seconds) * 1000);
if (mode === "hold") {
	const [origin, file] = rest;
	const cookie = cookieOf(file);
	let left = 2;
	const closed = (kind) => () => { log(`closed ${kind} ${Date.now()}`); if (--left === 0) finish(); };
	const s = await sse(origin, cookie, true, closed("sse"));
	log(s.status === 200 ? `open sse ${Date.now()}` : `refused sse ${s.status}`);
	const w = await ws(origin, cookie, closed("ws"));
	log(w.status === 101 ? `open ws ${Date.now()}` : `refused ws ${w.status}`);
} else {
	const [n, ...pairs] = rest;
	const targets = [];
	for (let i = 0; i < pairs.length; i += 2) targets.push([pairs[i], cookieOf(pairs[i + 1])]);
	let opened = 0, busy = 0, other = 0, after = 0, titled = 0, retry = "-";
	for (let i = 0; i < Number(n); i++) {
		const [origin, cookie] = targets[i % targets.length];
		const r = await sse(origin, cookie, false, () => {});
		if (r.status === 200) { opened++; if (busy + other > 0) after++; }
		else if (r.status === 503) {
			busy++;
			if (r.body.includes("Too many open connections")) titled++;
			if (retry === "-") retry = r.retry;
		} else { other++; log(`other ${r.status} ${r.body ?? ""}`.slice(0, 200)); }
	}
	log(`done opened=${opened} refused=${busy} titled=${titled} retry=${retry} other=${other} opened-after-refusal=${after}`);
}'

ps_run_remote_js() { # NAME ARGS... -- the client, detached on the VM
  local name="$1"
  shift
  sec_ssh "rm -f ${ps_dir}/${name}.out ${ps_dir}/${name}.stop; SEC_DIR=${ps_dir} NODE_EXTRA_CA_CERTS=${SEC_CA} \
    setsid nohup ${SEC_NODE} ${ps_dir}/ps-client.mjs $(sec_quote "$@") >${ps_dir}/${name}.log 2>&1 </dev/null &"
}
ps_out() { sec_ssh "cat ${ps_dir}/$1.out 2>/dev/null"; }
ps_stop_client() { sec_ssh "touch ${ps_dir}/$1.stop" >/dev/null 2>&1; }

# ps_start_server KEY PORT... -- the stream server in KEY's workspace.
ps_start_server() {
  local key="$1"
  shift
  sec_exec "$key" student "pkill -f '${ps_server_pattern}'; echo ${ps_server_b64} | base64 -d > /tmp/sectest-ps-server.py && \
    (setsid nohup python3 /tmp/sectest-ps-server.py ${key} $* >/dev/null 2>&1 &) ; sleep 1" >/dev/null 2>&1
}

# The listening registry polls every two seconds; a grant needs it to know the port.
ps_wait_listening() { # KEY PORT
  local i
  for ((i = 0; i < 30; i += 2)); do
    sec_http "$1" GET "/workspaces/$(sec_ws_id "$1")/listening" >/dev/null
    jq -e --argjson p "$2" '[.. | objects | select(.port? == $p)] | length > 0' "$SEC_LAST_BODY" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

# ps_mint_session USER-KEY COOKIE-KEY -- a new session for USER-KEY's
# account, made the way sec_mint_user makes one, in COOKIE-KEY's files.
ps_mint_session() {
  local token hash
  token=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')
  hash=$(printf '%s' "$token" | sha256sum | awk '{ print $1 }')
  sec_psql "INSERT INTO sessions (id, user_id, expires_at) VALUES ('${hash}', '${SEC_USER_ID[$1]}', now() + interval '1 hours')" >/dev/null || return 1
  printf 'Cookie: %s=%s\n' "$SEC_SESSION_COOKIE" "$token" | sec_ssh_stdin "umask 077; cat > ${ps_dir}/$2.cookie"
  printf '%s=%s' "$SEC_SESSION_COOKIE" "$token" >"${SEC_LOCAL_DIR}/$2.cookie"
}

# ps_preview COOKIE-KEY WORKSPACE-KEY PORT OUT -- a grant and its bootstrap;
# the preview cookie goes to OUT.cookie and the origin is printed.
ps_preview() {
  local origin boot host
  sec_http "$1" POST "/workspaces/$(sec_ws_id "$2")/preview-grants" \
    -H 'Content-Type: application/json' --data "{\"port\":$3,\"presentation\":\"top-level\"}" >/dev/null
  origin=$(jq -r '.previewOrigin // empty' "$SEC_LAST_BODY" 2>/dev/null)
  boot=$(jq -r '.bootstrapUrl // empty' "$SEC_LAST_BODY" 2>/dev/null)
  [ -n "$origin" ] && [ -n "$boot" ] || return 1
  host=$(printf '%s' "$boot" | sed -E 's#^https://([^:/]+).*#\1#')
  sec_http - GET "$boot" --resolve "${host}:${SEC_PUBLIC_PORT}:127.0.0.1" -H 'Sec-Fetch-Dest: document' \
    -D "${ps_dir}/ps-headers" >/dev/null
  sec_ssh "tr -d '\r' <${ps_dir}/ps-headers | grep -i '^set-cookie: __Host-portikus-preview=' \
    | sed -E 's/^[^:]*: *([^;]*).*/Cookie: \\1/' >${ps_dir}/$4.cookie; rm -f ${ps_dir}/ps-headers"
  printf '%s' "$origin"
}

# ps_page COOKIE-FILE ORIGIN -- "status body" of a preview page.
ps_page() {
  local host status
  host=$(printf '%s' "$2" | sed -E 's#^https://([^:/]+).*#\1#')
  status=$(sec_http - GET "$2/" --resolve "${host}:${SEC_PUBLIC_PORT}:127.0.0.1" -H "@${ps_dir}/$1")
  echo "${status} $(head -c 64 "$SEC_LAST_BODY")"
}

# ps_act KEY METHOD PATH [curl args] -- "STATUS MS": the answer, and the
# VM's clock when it arrived, taken in the same shell as the request.
ps_act() {
  local key="$1" method="$2" path="$3" args
  shift 3
  args=(-s --cacert "$SEC_CA" --max-time 20 -o /dev/null -w '%{http_code}' -X "$method"
    -H "@${ps_dir}/${key}.cookie" -H "Origin: ${SEC_API}" "$@" "${SEC_API}${path}")
  sec_ssh "curl $(sec_quote "${args[@]}"); echo \" \$(date +%s%3N)\""
}

ps_mem() {
  sec_ssh "systemctl show -p MemoryCurrent portikus-api caddy" \
    | awk -F= '/^MemoryCurrent=/ { n++; printf "%s%s MiB", (n > 1 ? ", Caddy " : "API "), ($2 ~ /^[0-9]+$/ ? int($2 / 1048576) : $2) }'
}

# Staff only is the whole site's, so it must not outlive the run however
# the run ends; the runner's own exit trap still runs after this one.
ps_staff_only_on=no
ps_undo_gates() {
  [ "$ps_staff_only_on" = yes ] || return 0
  sec_http admin PUT /admin/incident/staff-only -H 'Content-Type: application/json' --data '{"on":false}' >/dev/null
  if [ "$(sec_psql "SELECT staff_only FROM settings WHERE id = 1")" = "f" ]; then
    ps_staff_only_on=no
  else
    bad "staff only is off again after the preview stream checks"
  fi
}
ps_exit_trap=$(trap -p EXIT)
eval "ps_exit_words=(${ps_exit_trap:-x x x})"
ps_prev_exit="${ps_exit_words[2]:-}"
# shellcheck disable=SC2064  # the runner's handler is read now, on purpose
trap "ps_undo_gates; ${ps_prev_exit}" EXIT

printf '%s\n' "$ps_client_js" | sec_ssh_stdin "cat > ${ps_dir}/ps-client.mjs"
ps_start_server a "${ps_ports[@]}"
ps_start_server b "${ps_ports[0]}"
for ps_port in "${ps_ports[@]}"; do
  check "a's stream server on ${ps_port} shows in a's listening list (control)" ps_wait_listening a "$ps_port"
done
check "b's stream server shows in b's listening list (control)" ps_wait_listening b "${ps_ports[0]}"

# a's previews belong to a second session of a's, so signing it out leaves
# the presence socket on a's first session alone.
ps_mint_session a ps-main
ps_origins=()
for ps_port in "${ps_ports[@]}"; do
  ps_origins+=("$(ps_preview ps-main a "$ps_port" "ps-a-${ps_port}")")
done
ps_b_origin=$(ps_preview b b "${ps_ports[0]}" ps-b)

if [ "${#ps_origins[@]}" -ne 3 ] || [ -z "${ps_origins[0]}" ] || [ -z "${ps_origins[2]}" ] || [ -z "$ps_b_origin" ]; then
  bad "preview stream setup: every port got a preview origin"
else
  for ps_i in 0 1 2; do
    check_output "a sees its stream server on ${ps_ports[ps_i]} (control)" "200 sectest-ps-a" \
      ps_page "ps-a-${ps_ports[ps_i]}.cookie" "${ps_origins[ps_i]}"
  done
  check_output "b sees its own stream server (control)" "200 sectest-ps-b" ps_page ps-b.cookie "$ps_b_origin"

  # ── The connection limit (SPEC.md 24.7) ──────────────────────────
  echo "Memory with no preview streams open: $(ps_mem)"
  ps_flood_args=(flood "${ps_dir}/ps-flood.out" "${ps_dir}/ps-flood.stop" 300 "$ps_attempts")
  for ps_i in 0 1 2; do
    ps_flood_args+=("${ps_origins[ps_i]}" "${ps_dir}/ps-a-${ps_ports[ps_i]}.cookie")
  done
  ps_run_remote_js ps-flood "${ps_flood_args[@]}"
  # b's preview is asked while a's streams pile up and once they are held.
  ps_b_codes=""
  ps_done=""
  for ((ps_i = 0; ps_i < 150; ps_i++)); do
    ps_b_codes+=" $(ps_page ps-b.cookie "$ps_b_origin" | cut -d' ' -f1)"
    ps_done=$(ps_out ps-flood | grep '^done ')
    [ -n "$ps_done" ] && break
    sleep 1
  done
  echo "Streams: ${ps_done:-the client never finished}"
  echo "Memory with a's streams held: $(ps_mem)"
  ps_opened=$(printf '%s' "$ps_done" | sed -nE 's/.* opened=([0-9]+) .*/\1/p')
  if [ -n "$ps_opened" ] && [ "$ps_opened" -le "$ps_limit" ] && [ "$ps_opened" -ge $((ps_limit - ps_pool_slack)) ]; then
    ok "a's workspace holds up to ${ps_limit} open streams across its ports (${ps_opened} opened)"
  else
    bad "a's workspace holds up to ${ps_limit} open streams across its ports (got: ${ps_done:-nothing})"
  fi
  check_output "every stream past the limit gets the 503 page with a retry time, and none opens after" \
    "refused=$((ps_attempts - ${ps_opened:-0})) titled=$((ps_attempts - ${ps_opened:-0})) retry=5 other=0 opened-after-refusal=0" \
    eval "printf '%s' \"\$ps_done\" | sed -E 's/^done opened=[0-9]+ //'"
  ps_refused_page() {
    local got
    got=$(ps_page "ps-a-${ps_ports[0]}.cookie" "${ps_origins[0]}" | cut -d' ' -f1)
    echo "${got} $(grep -c 'Too many open connections' "$SEC_LAST_BODY")"
  }
  check_output "a's next page load at the limit is the too-many-connections page" "503 1" ps_refused_page
  ps_b_codes="${ps_b_codes} $(ps_page ps-b.cookie "$ps_b_origin" | cut -d' ' -f1)"
  if ! printf '%s\n' "$ps_b_codes" | tr ' ' '\n' | grep -q -v -e '^$' -e '^200$'; then
    ok "b's preview answers 200 throughout"
  else
    bad "b's preview answers 200 throughout (got:${ps_b_codes})"
  fi
  ps_stop_client ps-flood
  ps_back=no
  for ((ps_i = 0; ps_i < 20; ps_i++)); do
    ps_out ps-flood | grep -q '^stopped ' && break
    sleep 0.25
  done
  ps_t0=$(date +%s%N)
  while [ $(($(date +%s%N) - ps_t0)) -lt 5000000000 ]; do
    if [ "$(ps_page "ps-a-${ps_ports[0]}.cookie" "${ps_origins[0]}" | cut -d' ' -f1)" = 200 ]; then ps_back=yes; break; fi
    sleep 0.25
  done
  check_output "a's preview answers 200 within 5 seconds of its streams ending" yes echo "$ps_back"

  # ── Ending access closes open streams (SPEC.md 5.1) ──────────────
  ps_origin="${ps_origins[0]}"
  ps_cookie="ps-a-${ps_ports[0]}.cookie"

  # ps_restore -- after a trigger is undone: a's and b's sessions, running
  # workspaces with their servers, and a new preview for a.
  ps_restore() {
    local key restarted=no
    for key in a b; do
      if [ "$(sec_http "$key" GET "/workspaces/$(sec_ws_id "$key")")" != 200 ]; then
        ps_mint_session "$key" "$key" || return 1
        [ "$(sec_ws_state "$key")" = running ] || sec_http "$key" POST "/workspaces/$(sec_ws_id "$key")/start" >/dev/null
        sec_hold_presence "$key" || return 1
        restarted=yes
      elif [ "$(sec_ws_state "$key")" != running ]; then
        sec_http "$key" POST "/workspaces/$(sec_ws_id "$key")/start" >/dev/null
        sec_hold_presence "$key" || return 1
        restarted=yes
      fi
    done
    if [ "$restarted" = yes ]; then
      ps_start_server a "${ps_ports[0]}"
      ps_start_server b "${ps_ports[0]}"
    fi
    ps_wait_listening a "${ps_ports[0]}" || return 1
    ps_mint_session a ps-main || return 1
    ps_origin=$(ps_preview ps-main a "${ps_ports[0]}" "ps-a-${ps_ports[0]}") || return 1
  }

  # ps_hold NAME -- both streams open on a's preview, or a failure.
  ps_hold() {
    local i out
    ps_run_remote_js "$1" hold "${ps_dir}/$1.out" "${ps_dir}/$1.stop" 60 "$ps_origin" "${ps_dir}/${ps_cookie}"
    for ((i = 0; i < 40; i++)); do
      out=$(ps_out "$1")
      [ "$(printf '%s\n' "$out" | grep -c '^open ')" = 2 ] && return 0
      printf '%s\n' "$out" | grep -q '^refused ' && break
      sleep 0.25
    done
    bad "$1: a holds a WebSocket and an event stream on its preview (got: $(printf '%s' "$out" | tr '\n' ' '))"
    return 1
  }

  # ps_closes NAME ACTION-ANSWER -- "closed" when both streams closed within
  # the limit of the action's answer, else what was seen.
  ps_closes() {
    local at="${2#* }" i out last
    for ((i = 0; i < 24; i++)); do
      out=$(ps_out "$1")
      [ "$(printf '%s\n' "$out" | grep -c '^closed ')" = 2 ] && break
      sleep 0.25
    done
    ps_stop_client "$1"
    last=$(printf '%s\n' "$out" | awk '$1 == "closed" { if ($3 > m) m = $3 } END { print m + 0 }')
    if [ "$(printf '%s\n' "$out" | grep -c '^closed ')" = 2 ] && [ $((last - at)) -le "$ps_close_ms" ]; then
      echo closed
    else
      echo "answer ${2%% *}; $(printf '%s' "$out" | tr '\n' ' ')(closed $((last - at)) ms after the answer)"
    fi
  }

  # ps_trigger LABEL ACTION... UNDO... -- hold both streams, act, check they
  # closed and that the old preview session gets no page, undo, and check a
  # new preview works.  The undo is a single command string.
  ps_trigger() {
    local label="$1" undo="$2" answer
    shift 2
    if ! ps_restore; then
      bad "${label}: a's preview is set up again before the check"
      return
    fi
    ps_hold ps-hold || return
    answer=$(ps_act "$@")
    check_output "${label}: both streams close within 2 seconds" closed ps_closes ps-hold "$answer"
    sleep "$ps_authorize_cache_s"
    check "${label}: the old preview session gets no page while the gate holds" \
      test "$(ps_page "$ps_cookie" "$ps_origin" | cut -d' ' -f1)" != 200
    eval "$undo"
    if ps_restore; then
      check_output "${label}: a new preview works once the gate is undone" "200 sectest-ps-a" ps_page "$ps_cookie" "$ps_origin"
    else
      bad "${label}: a new preview works once the gate is undone (setup failed)"
    fi
  }

  # The control: with nothing changed, both streams outlive several re-checks.
  if ps_restore && ps_hold ps-control; then
    sleep 3
    check_output "with nothing changed, both streams stay open through several re-checks" 0 \
      eval "ps_out ps-control | grep -c '^closed '"
    ps_stop_client ps-control
  fi

  ps_trigger "preview reset" ":" ps-main POST "/workspaces/$(sec_ws_id a)/preview/reset"
  ps_trigger "sign out" ":" ps-main POST /auth/logout
  # Disabling also stops the workspace; it is started again only once it
  # has stopped, so a start cannot be mistaken for one still running.
  ps_trigger "account disabled" \
    "sec_http admin POST /admin/users/${SEC_USER_ID[a]}/enable >/dev/null; sec_wait_state a stopped 180" \
    admin POST "/admin/users/${SEC_USER_ID[a]}/disable"
  ps_trigger "workspace stopped" "sec_wait_state a stopped 180" a POST "/workspaces/$(sec_ws_id a)/stop"

  # Both incident switches act on the whole site.  They run only on a VM
  # with no other workspace, and End every session also only when nobody
  # else holds a session, which it would end.
  ps_others=$(sec_psql "SELECT count(*) FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.oidc_issuer <> '${SEC_ISSUER}' AND s.expires_at > now()")
  if [ "$SEC_HEAVY" != "1" ]; then
    sec_na "End every session closes open preview streams" "needs PORTIKUS_SECURITY_HEAVY=1"
    sec_na "Staff only closes open preview streams" "needs PORTIKUS_SECURITY_HEAVY=1"
  else
    if [ "$ps_others" = "0" ]; then
      ps_trigger "End every session" ":" admin POST /admin/incident/end-sessions
    else
      sec_na "End every session closes open preview streams" "${ps_others} session(s) of other users would end"
    fi
    # Staff only also closes both presence sockets, which keep the workspaces up.
    ps_staff_only_on=yes
    ps_trigger "staff only" "ps_undo_gates; sec_hold_presence a; sec_hold_presence b" \
      admin PUT /admin/incident/staff-only -H 'Content-Type: application/json' --data '{"on":true}'
  fi
  # A course needs an LMS launch to exist, and no module makes one.  The
  # API's relay check is tested against a closed course in its unit tests.
  sec_na "Closing a's only course closes open preview streams" "a sectest student belongs to no course"
fi

ps_undo_gates
trap -- "${ps_prev_exit}" EXIT
sec_ssh "touch ${ps_dir}/ps-flood.stop ${ps_dir}/ps-hold.stop ${ps_dir}/ps-control.stop; \
  rm -f ${ps_dir}/ps-*.cookie ${ps_dir}/ps-client.mjs" >/dev/null 2>&1
for key in a b; do
  sec_exec "$key" student "pkill -f '${ps_server_pattern}'; rm -f /tmp/sectest-ps-server.py" >/dev/null 2>&1
done
