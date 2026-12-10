# 0086. A helper's preview traffic goes through a relay in the API

- **Status**: Accepted (Epic 84). Amended by ADR 0088: owners' traffic now goes through the relay too, the relay counts open connections, and a closed relay's port is held for 10 seconds.
- **Date**: 2026-12-04
- **References**: SPEC.md sections 5.3, 14.4 and 24.7; BROWSER-HANDLING.md sections 9.2 and 10; ADR 0063, ADR 0085; issues #2423 and #2438

## Context

An instructor or live-help helper can open a student's preview. Their access
ends when live help ends, when they sign out or lose their role, or when the
student's workspace stops. The preview gateway checks every new request, with
facts at most 2 seconds old, but a WebSocket or a streamed response that is
already open goes straight from Caddy to the workspace. Nothing in the API
could close it, so a helper's open stream outlived the access that allowed it.

SPEC.md section 5.3 requires every socket the API is answerable for to close
within 2 seconds of its access ending. A student's own preview streams are a
different case: a development server such as Vite reloads the whole page when
its socket drops, so cutting the owner's streams on a timer would interrupt
their work and protect them only from their own data.

## Decision

1. **Helpers go through a relay; owners do not.** The preview authorization
   answer names the viewer (`X-Portikus-Viewer: owner` or `helper`). For a
   helper it also names a loopback address (`X-Portikus-Relay:
   127.0.0.1:<port>`), and Caddy sends the helper's requests and upgrades only
   there. A helper answer with no relay, or an answer with no viewer, is a
   502. An owner's traffic is unchanged.
2. **One TCP relay per helper preview session and port, inside the API.** The
   API listens on a loopback port, pipes each connection to the workspace
   address and port, and tracks every socket. It is a plain TCP pipe, so
   Caddy's TLS to an https upstream passes through it and is still checked
   against the workspace's host name. The workspace agent's protocol is
   unchanged.
3. **Closed by events and by a re-check.** Ending live help or a preview reset
   closes the session's relays and sockets at once, and an ended session never
   gets another relay. Once a second while any relay is open, the API
   re-checks each relay's session with rows read uncached, in parallel. A check
   that refuses, errors, or has not answered within 900 ms closes that
   session's relays. One tick to start the check plus 900 ms to answer stays
   within the 2-second bound. A failed check does not bar new relays, so a
   brief database error does not lock a helper out; the next request is
   authorized afresh.
4. **No separate notifier for API sockets.** The API's own sockets meet the
   same bound by re-checking their session and authority once a second,
   reusing the session tracking that already exists, rather than through a
   registry that every revoking event must remember to call.

## Consequences

- A helper's preview bytes pass through the API process; a student's own do
  not. Live help has one helper per session, so the added load is small.
- A student's own preview streams are not cut once open. They end when the
  page closes.
- Accepted risk: a relay port is a loopback port the operating system hands
  out. If a relay closes and another workspace's relay gets the same port in
  the milliseconds between an authorize answer and Caddy's connect, one helper
  request can reach the other workspace's app. It needs one relay to close and
  another to open on the same port inside that window, and the next request is
  authorized again, so the risk is accepted.
- The Playwright stand-in for Caddy cannot show a page's `Origin` on a
  socket, so some edge rules are proved by API tests and on the rehearsal VM.

## Alternatives rejected

- **Relay every preview stream through Node.** It would put every student's
  traffic through the API and cut owners' streams, which the decision on
  #2423 ruled out.
- **A lifetime cap on every preview stream.** It interrupts development
  servers and still leaves a helper's stream open until the cap.
- **Fix only the API's own sockets.** It leaves a helper's open preview
  stream running after live help ends.
- **Close helper streams inside the workspace agent.** It would change the
  agent's protocol, and the agent runs in the student's container, whose
  claims the control plane does not trust.
