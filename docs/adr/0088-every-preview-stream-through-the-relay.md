# 0088. Every preview stream goes through the API's relay

- **Status**: Accepted (Epic 94). Amends ADR 0086: owners' preview traffic now goes through the relay too.
- **Date**: 2026-12-10
- **References**: SPEC.md sections 5.1, 5.3, 14.4 and 24.7; BROWSER-HANDLING.md sections 9.2 and 10; ADR 0034, ADR 0086; issues #2728, #2832 and #2787

## Context

ADR 0086 sent a helper's preview traffic through a loopback TCP relay in the
API, so a helper's open WebSocket or event stream closes within 2 seconds of
the helper's access ending. A student's own preview went straight from Caddy
to the workspace, so nothing could close it: a student who signed out, was
disabled, met a session gate such as staff only or a closed course, or whose
workspace stopped kept every stream that was already open (#2728).

Caddy also limited open preview requests, at 512 per workspace port and per
helper relay. That count was per port, not per workspace, which can listen on
many, and Caddy forgot an address's count after an idle hour, so streams held
open longer let another 512 open (#2832, #2787).

## Decision

1. **Every preview request goes through a relay.** Every authorization answer,
   the owner's as well as a helper's, names a loopback relay in
   `X-Portikus-Relay`. Caddy has two preview proxies, plain and TLS, and both
   dial only the relay; an answer with no loopback relay is a 502.
   `X-Portikus-Viewer` is removed: nothing routes on who is looking.
   `X-Portikus-Upstream` stays for the redirect rewrite and the TLS server
   name.
2. **The relay remembers its viewer, and the re-check asks for it.** Once a
   second the API re-checks, with rows read uncached, every preview session
   that has an open relayed connection, in one batch of two queries however
   many sessions there are: the session is live, its main session's user
   matches and is not gated, the workspace is running, and the viewer is
   still the one the relay was opened for. A refusal closes the session's
   relays for either viewer, whenever it arrives, even after the deadline.
   No new check starts while the last one is still pending, so a stalled
   database gets one batch at a time, not one more query a second per
   session. The database's 5-second pool wait and 30-second statement
   timeout bound how long a check can stay pending.
3. **Owners fail open on a check that cannot be made.** A check that errors or
   misses its 900 ms deadline closes a helper's relays, as before, and leaves
   an owner's open until a check answers, as a terminal's re-check does.
   While a check is pending past its deadline, each tick also closes any
   helper's relays, since no check can be made for them either. A
   failed check cannot tell "revoked" from "database busy"; closing every
   owner's preview on a one-second stall would reload every student's page at
   once, and the reloads would fail at authorize anyway until the database
   returns. A helper's access is someone else's work, so a helper still fails
   closed. The warning for a check that missed its deadline is written once
   per check.
4. **The API counts open connections.** A relayed connection (the client
   socket and its upstream socket) counts from accept until either side
   closes, the dial to the workspace fails, or the relay is closed, released
   exactly once. One workspace may have 512 open across all its ports,
   sessions and viewers, and the whole gateway 2,048. Each workspace has a
   floor of 32 that the gateway limit never refuses, so four workspaces at
   512 cannot lock every other student out; above its floor, a workspace is
   refused while the gateway is full. The gateway's count can therefore pass
   2,048 by at most 32 per workspace with connections open. Past a limit,
   `/preview/authorize` answers 503 with a "Too many open connections" page
   and `Retry-After: 5`, and the relay destroys a connection it accepts past
   the limit. A relay that cannot start listening, such as when the API is
   out of file descriptors, gets the same answer, not the sign-in page. A refusal is logged at most once a minute per workspace, with
   the workspace and the limit only. There is no per-viewer limit: every
   viewer runs the same student's code against the same budget.
5. **Relays are bounded and their ports held.** A workspace may have at most
   64 relays. A relay with no connection and no request for 60 seconds
   closes. A closed relay's port stays bound for 10 seconds, destroying every
   connection, so no other relay can take the port while Caddy might still
   dial it from an answer given just before the close. This closes the
   port-reuse race ADR 0086 accepted, which mattered more once relays open
   and close for every student.

The limits are constants in `apps/api/src/preview/bridge.ts`, not settings.

The gateway limit was first 4,096. A rehearsal run on 2026-12-10 held 512
open streams on one workspace and measured the memory each process gained:
the API about 44 MiB and Caddy about 115 MiB. A gateway of 4,096 means eight
workspaces at 512, and 8 x 115 MiB is about 920 MiB, more than half of
Caddy's 1 GB memory cap, so the limit is 2,048 (four workspaces at 512, about
460 MiB in Caddy). The per-workspace limit of 512 and the floor of 32 are
unchanged.
Caddy's own per-port limit (`caddy_preview_stream_limit`) is removed as
superseded.

## Consequences

- Every student's preview bytes pass through the API process: one extra
  loopback hop and a Node callback per chunk, well under a millisecond per
  request. In the deliberate worst case, 2,048 connections each with a full
  read chunk and write buffer, the API holds about 165 MB.
- An API restart drops open preview streams; a development server reconnects
  and reloads the page. A restart already refused every new preview request,
  so the preview was down either way.
- A revocation during a database stall reaches an owner's open streams when
  the pending check answers, at most about 35 seconds later: a stalled check
  can leave an owner's streams unchecked for up to about 35 seconds (5 seconds
  of pool wait plus the 30-second statement timeout). Helpers still close at
  every tick.
- Caddy's idle keep-alive connections to a relay count toward the workspace's
  limit until Caddy drops them, within about 2 minutes.
- The workspace agent, the preview session and grant model, and the
  per-session request cap are unchanged.

## Alternatives rejected

- **A Portikus Caddy module in Go, counting per workspace.** Best latency and
  memory, but a new language, toolchain and CI job, and it would still need
  the API to learn when a session ends, either by asking the API every second
  per session or through a new control socket. Closing a hijacked WebSocket
  from a middleware depends on reverse-proxy internals that move between
  Caddy releases. Worth revisiting only if preview traffic outgrows one Node
  process.
- **A kernel connection limit and a host-side kill (nftables `ct count`,
  `ss -K`).** It bounds connections but cannot close one session's streams,
  since the host cannot map Caddy's upstream connections to a preview
  session, and killing sockets needs a new privileged path.
- **Relay only owners' WebSocket upgrades.** Event streams and long responses
  would stay uncut, and the count would need a second mechanism.
- **A lifetime cap on every stream.** It interrupts development servers and
  still leaves a stream open until the cap.
- **Keeping Caddy's per-port limit beside the API's count.** With every
  request on a per-session relay address it would count per session and port,
  below the workspace limit, so it never binds.
