# Portikus Browser Handling Specification

**Status:** Design specification; phases A to C are built (section 24)  
**Audience:** Software-development agents and human implementers  
**Related documents:** `SPEC.md`, `STACK.md`  
**Priority:** Application preview is P0 (Epic 8); URL brokering and provider-aware authentication are P0 (Epic 9). A remote-browser fallback is not planned.

## 1. Purpose and authority

This document defines how Portikus handles two different browser problems:

1. displaying a web application running inside a student workspace; and
2. responding when a command-line tool in that remote workspace wants to open a browser, especially for authentication.

The two cases must not be implemented as one generic remote-desktop feature. Application previews use the student's existing browser and an authenticated reverse proxy. CLI browser requests use the student's browser through a URL broker. Portikus runs no browser on the server. A flow that can only finish by calling back to the workspace's own loopback interface is unsupported; both P0 coding agents have an out-of-band login path, so a remote browser is not planned.

This document refines the preview and coding-agent requirements in `SPEC.md` and the Caddy, Fastify, TypeScript, and workspace-agent choices in `STACK.md`. Where those documents contain a less specific browser-handling example, this document controls. It does not change their broader product or infrastructure decisions.

## 2. Design decisions

The implementation must follow these decisions unless a later architecture decision record explicitly replaces one.

| Area | Decision |
| --- | --- |
| Student application preview | Authenticated hostname-based HTTP/WebSocket proxy rendered in an iframe or separate browser tab |
| Rendering location | The student's browser; no server-side browser is involved |
| Preview routing | One origin per workspace/port using a wildcard preview namespace, named by the workspace label from `SPEC.md` Epic 8 |
| Edge | Caddy terminates TLS, performs an authorization subrequest, and sends preview traffic to the API's loopback relay |
| Control plane | Fastify issues preview grants, answers authorization questions, and runs a loopback relay that carries every preview stream to the workspace as plain TCP, without parsing application bytes (ADR 0088) |
| Main session cookie | Host-only `__Host-` cookie on the exact Portikus application hostname |
| Preview authorization | Short-lived, single-use bootstrap ticket exchanged for a host-only preview session cookie that lives as long as the main Portikus session |
| Same-domain deployment | Supported baseline using `portikus.school.edu` and `*.preview.portikus.school.edu` |
| Separate preview domain | Preferred higher-isolation option, with partitioned-cookie/browser-compatibility work described below |
| CLI URL requests | `BROWSER`/`xdg-open` shim sends an `open-url` event to the Portikus UI |
| Loopback-only services | The workspace agent forwards an approved port from the container interface to `127.0.0.1`, so students need not change bind addresses |
| Authentication order | Provider-supported device/out-of-band flow, then external browser, then institutional credentials; no server-side browser |
| Remote browser, full desktop, VNC | Out of scope |

## 3. Goals

The browser subsystem must:

- let a student interact with a running application using normal clicks, hover behavior, forms, JavaScript, storage, streaming responses, and WebSockets;
- require no SSH tunnel, local port-forwarding tool, locally installed IDE, or desktop agent;
- keep untrusted student JavaScript outside the trusted Portikus origin;
- authenticate every preview request and WebSocket upgrade;
- prevent one student from reaching another student's services;
- convert terminal URLs such as `http://localhost:5173` into authorized preview actions;
- let remote CLI tools ask the Portikus UI to open an HTTPS URL in the student's browser;
- favor device-code or other out-of-band authentication for headless coding-agent logins;
- keep credentials, authorization URLs, callback parameters, and cookies out of ordinary logs;
- remain portable across institutional deployments that control only a namespace beneath an existing `.edu` domain.

## 4. Non-goals

P0 does not provide:

- a remotely displayed Linux desktop;
- general VNC/noVNC service;
- a public deployment URL for student applications;
- arbitrary TCP forwarding to the student's computer;
- transparent rewriting of every hard-coded `localhost` URL found in JavaScript or HTML;
- browser DevTools for the preview iframe;
- credential entry or MFA automation;
- a general web-browsing service inside the workspace;
- a server-side browser of any kind;
- silent bypass of a student application's `frame-ancestors` or `X-Frame-Options` policy.

## 5. Terminology

**Portikus origin**  
The trusted application origin, for example `https://portikus.school.edu`.

**Preview origin**  
An origin assigned to one workspace and one target port, for example `https://tw7-5173.preview.portikus.school.edu`.

**Preview gateway**  
The Caddy-facing data plane that validates preview sessions and forwards HTTP and WebSocket traffic to an approved workspace target.

**Preview grant**  
A short-lived authorization record for a user, workspace, port, and preview host.

**Bootstrap ticket**  
A single-use, short-lived bearer value used only to establish a preview-host session. It is not a general Portikus session token.

**URL broker**  
The workspace-agent and UI path that turns a request such as `xdg-open https://...` into a user-visible action in the student's own browser.

**External browser**  
The student's ordinary local browser, outside the remote workspace.

**Loopback forward**  
A listener the workspace agent opens on the container's workspace-reachable interface that forwards to `127.0.0.1:<port>` inside the same container, so a service bound only to loopback is reachable by the preview gateway.

## 6. Browser subsystem overview

```mermaid
flowchart TD
    A["Browser request"] --> B{"Purpose"}
    B -->|"View student app"| C["Preview gateway"]
    B -->|"Open CLI URL"| D["URL broker"]
    D --> F["Student browser"]
```

The two execution paths share typed contracts, authorization, auditing, and UI conventions. They do not share cookies or data-plane processes.

# Part I — Student application preview

## 7. Required deployment shapes

### 7.1 Same-site institutional deployment

This is the required baseline because many institutions can create DNS records beneath an existing domain but will not purchase or delegate another registrable domain.

```text
Portikus UI:        portikus.school.edu
Preview wildcard:  *.preview.portikus.school.edu
Example preview:   tw7-5173.preview.portikus.school.edu
```

The deployment requires:

- a dedicated Portikus hostname;
- wildcard DNS for the preview namespace, resolving only to the preview ingress;
- a wildcard TLS certificate for the preview namespace, or an equivalent automated certificate arrangement;
- an explicit configured preview suffix; and
- host-only Portikus cookies.

These hosts are different origins but the same browser site. Same-origin policy protects DOM, local storage, IndexedDB, and service-worker boundaries. `SameSite` cookies do not create a security boundary between them because the hosts are still same-site.

### 7.2 Separate registrable preview domain

This is the preferred higher-isolation deployment when an institution can provide it.

```text
Portikus UI:        portikus.school.edu
Preview wildcard:  *.portikus-preview.net
```

It reduces related-domain risks, including parent-domain cookie planting and same-site request behavior. It also makes the embedded preview cross-site, which creates a browser-storage complication: ordinary preview cookies may be blocked as third-party cookies.

Cross-site deployments must use a tested partitioned-cookie strategy for embedded previews:

```http
Set-Cookie: __Host-portikus-preview=<opaque>;
            Secure;
            HttpOnly;
            SameSite=None;
            Partitioned;
            Path=/
```

Top-level preview tabs may use an unpartitioned host-only cookie. The embedded and top-level cases may therefore need separate preview sessions. Portikus must run browser-compatibility tests before declaring this mode supported in a release. If a supported browser cannot establish the embedded partitioned session, Portikus must offer **Open in new tab** rather than weakening origin isolation.

Added by Epic 76 (ADR 0085): this mode is supported. The cookie is chosen from the request's `Sec-Fetch-Site`: a cross-site embedded bootstrap gets `SameSite=None; Partitioned`, and every other case keeps `SameSite=Strict`. A refused cookie shows "Preview blocked by your browser" with **Open in new tab**. Real Safari is expected to take that fallback and has not been tried; STATUS.md keeps it as an open item.

The embedded preview tells a blocked cookie from an ended session by what the request carries, not by timing alone. The API remembers each embedded bootstrap for 60 seconds, keyed on the preview host and a random code `b` that the Portikus page puts on the bootstrap fetch and the frame address (SPEC.md section 14.6). A framed request (`Sec-Fetch-Dest: iframe`) with no preview cookie at all, whose host and `b` match a remembered bootstrap, is shown "Preview blocked by your browser" with **Open in new tab**. A session that really ended still sends its revoked cookie and keeps "Preview session ended". Any request without a matching host and code, or after the 60 seconds, for example when the frame is reloaded later, gets the plain "Preview needs a Portikus sign-in" page.

Added by the 2026-12 security review (#2466): an internet-facing production install puts previews on a registrable domain separate from the application's and used for nothing else, and setup warns when it is not. The same-site layout of section 7.1 stays supported for installs that cannot issue a second domain.

Added by Epic 84: `sudo portikus setup` prints that warning, and carries on, when the preview suffix is the public host, sits under it, or shares its last two DNS labels; an IP address is a site of its own. The blocked-cookie memory above is keyed on the preview host and a random code the Portikus page puts on the bootstrap fetch and the frame address, not on the client address, so only that frame can be shown "Preview blocked by your browser" (section 9.1).

### 7.3 Prohibited deployment shape

Student applications must not be mounted below the trusted application host as paths:

```text
https://portikus.school.edu/preview/workspace/port/
```

Cookie `Path` is not a security boundary, and student scripts served from the same origin would inherit the trusted origin. Path-prefix proxying also breaks applications that assume they are mounted at `/`.

### 7.4 Remaining risks

These are accepted and not fixed by the gateway. A student's preview page is hostile code (section 16.2), and a browser treats every preview under one preview suffix as one site. The Public Suffix List cannot change that (see below).

- **Script-set cookies.** A page can run `document.cookie = "x=1; Domain=<suffix>; Path=/"`. The browser stores that cookie for the whole suffix and sends it to every other preview it opens, framed or in a tab. The gateway removes `Domain` only from cookies a server sets with `Set-Cookie`; it cannot see script. Only a browser that loads that student's preview is exposed, chiefly an instructor in live help, and Portikus clears the preview domain's cookies in a helper's browser before it opens a different student's preview (below). The Portikus session is not at risk: its `__Host-` prefix forbids `Domain`, and `HttpOnly` stops script overwriting it. A student application that trusts a cookie another preview could have planted is exposed to it.
- **Cookie-jar pressure.** A browser caps cookies per registrable domain, so one preview's page can fill the jar and push out other previews' cookies, including another preview's `__Host-portikus-preview`. The victim's preview then asks for a fresh bootstrap. This is a nuisance, not a leak.
- **A separate registrable preview domain** (section 7.2) keeps both risks among previews, away from the Portikus application's own domain, but does not remove them.
- **The Public Suffix List is not available.** Its guidelines decline projects serving fewer than thousands of users, and single-organisation or lab use (publicsuffix/list wiki, Guidelines, https://github.com/publicsuffix/list/wiki/Guidelines, checked 2026-12-03). Do not propose it. A registrable domain for each workspace was considered and not chosen.

Added by the 2026-12 security review (#2466). Previews under one preview domain are one site to browsers, so Portikus mitigates that in the helper's browser:

- a helper opening a different student's preview first has every cookie on the preview domain cleared in their browser (section 16.4);
- preview WebSocket upgrades must come from a preview of the destination's own workspace (#2411, #2569; section 16.1), which is permanent work and not a stopgap; and
- preview tickets never appear in Caddy, tunnel or CDN logs (section 16.5).

Cross-student cookie sharing can only happen in a browser that opens several students' previews, which means an instructor or a live-help helper. A student only ever views their own previews. The accepted costs are that a helper switching students loses the previous student's preview session, including any sign-in inside that student's app, which is set up again when reopened, and that two students' previews cannot stay open side by side in one browser. The application's own cookies are on a different registrable domain and are not affected.

Added by Epic 84: how the helper switch is built. The live-help Open in new tab sends the helper's tab through `/__portikus/clear-cookies` on the clearing host `clear.<preview suffix>`, which then goes on to the destination preview host's bootstrap (section 16.4). A background request cannot clear a top-level tab's cookies when the preview domain is a separate site, so the tab itself navigates through the page. The clearing host can never be a preview host, because `clear` has no `-<port>`, and no student content is ever served there, so no student service worker can answer that stop. "The last student" is the workspace label in the preview host, remembered per browser in `localStorage`. Every preview a signed-in user opens of their own workspace writes it too, so a helper's own preview counts as a switch; only live-help opens read it. A different workspace, none remembered, or blocked storage all clear, and another port of the same workspace does not. The API sends `Clear-Site-Data: "cookies"` only when the preview suffix is a separate site from the public host, judged without the Public Suffix List: they are one site when the names are equal, the suffix sits under the host, or they share their last two DNS labels. That rule errs only toward not clearing, for suffixes such as `ac.uk`, never toward signing a helper out. In the same-site layout nothing is cleared and the script-set cookie risk above stays accepted.

## 8. Hostname format and routing identity

Use one DNS label per preview origin so a conventional wildcard certificate covers it:

```text
<workspace-label>-<port>.<preview-suffix>
```

Example:

```text
tw7-5173.preview.portikus.school.edu
```

The workspace label is the one `SPEC.md` Epic 8 defines: derived once, at workspace creation, from the identity provider's `preferred_username`, lowercased and reduced to a DNS label, stored on the workspace row, and pushed into the container as its hostname. Students see the same name in their shell prompt and in their preview URLs. The label may itself contain hyphens, so the parser takes the port from the text after the last hyphen.

Requirements:

- the workspace label is a routing name only; it identifies which workspace row to look up and is never evidence that the requester may reach it;
- the label parser must be strict and reject extra labels, Unicode ambiguity, invalid ports, overflow, signs, and alternate numeric forms;
- a syntactically valid hostname is never sufficient authorization;
- the gateway must resolve the label through the control plane to a currently valid workspace and approved target;
- the requested port must be an integer in the configured preview range and normally `1024-65535`;
- reserved workspace-agent, SSH, database, Docker, control, and management ports must be denied even if listening;
- DNS must not expose or encode internal IP addresses; and
- the gateway must never accept an upstream IP, hostname, or port directly from a query parameter or request header.

The preview host stays stable for the workspace/port pair for the life of the workspace, so browser storage and development sessions behave predictably. Deleting and recreating a workspace keeps the same label; the preview sessions of the old workspace are revoked with it.

Added by Epic 84: the host is read strictly. The whole authority must be ASCII before it is lowercased, so a character such as the Kelvin sign cannot lowercase into a label. A trailing dot, non-ASCII text and any port but the public one (the port of the public address, or 443) are refused; a host with no port is accepted. There is no IDNA conversion, and `xn--` labels are matched literally.

## 9. Preview request flow

```mermaid
sequenceDiagram
    participant UI as Portikus UI
    participant API as Fastify API
    participant Edge as Caddy
    participant App as Workspace app
    UI->>API: Request preview grant
    API-->>UI: Host + single-use bootstrap ticket
    UI->>Edge: Fetch bootstrap URL (embedded) or open it in a tab
    Edge->>API: Exchange ticket
    API-->>Edge: Approved preview session
    Edge-->>UI: Set host-only preview cookie; 200 page
    UI->>Edge: Frame /__portikus/frame/?b=code, or go on to /
    UI->>Edge: Request app with preview cookie
    Edge->>API: Authorization subrequest
    API-->>Edge: Approved internal target
    Edge->>App: Proxy HTTP/WebSocket
```

### 9.1 Grant creation

The UI requests a grant from the trusted Portikus API:

```http
POST /api/workspaces/{workspaceId}/preview-grants
Content-Type: application/json

{
  "port": 5173,
  "presentation": "embedded"
}
```

The API must:

1. authenticate the Portikus session;
2. enforce the same-origin check of section 16.1 (a write the browser marks as same-origin, or, when it sends no such mark, one whose `Origin` is exactly the Portikus origin);
3. authorize the user for the workspace;
4. verify that the workspace is running;
5. validate the port against policy;
6. optionally verify current listener discovery state;
7. calculate the expected preview hostname server-side;
8. create a single-use bootstrap ticket with a default lifetime no longer than 30 seconds; and
9. return the complete preview URL and expiry.

Suggested response:

```json
{
  "previewOrigin": "https://tw7-5173.preview.portikus.school.edu",
  "bootstrapUrl": "https://tw7-5173.preview.portikus.school.edu/__portikus/bootstrap?t=<opaque>",
  "expiresAt": "2026-09-19T20:15:30Z"
}
```

The bootstrap ticket must be random, stored hashed if persisted, bound to the authenticated user, workspace, port, exact preview host, and presentation mode, and invalid after first successful use. It must not be a self-contained copy of the main session cookie.

The ticket appears briefly in a URL, so the bootstrap endpoint must set `Referrer-Policy: no-referrer`, return `Cache-Control: no-store`, consume the ticket before it answers, and ensure edge/application access logs omit the query string. No page content or external subresource may be served before the browser moves on from the ticket's address.

After the cookie is set, the bootstrap answers 200 with a small page whose meta refresh moves the browser on, not a 303 redirect: a redirect chain that began on the Portikus page counts as cross-site and would withhold the new `Strict` cookie (ADR 0085). The target is `/` for a `top-level` grant and `/__portikus/frame/` for an `embedded` one (section 12.1). Since Epic 84 an embedded preview's frame opens `/__portikus/frame/?b=<code>` itself after the fetch below, and never loads the bootstrap.

The bootstrap answer's `frame-ancestors` also binds the ticket to its presentation, in every browser: `'none'` for a tab grant, the Portikus origin alone for an embedded one (SPEC.md section 24.3).

Added by Epic 84: how a ticket is spent. The web checks every grant before using it: the preview origin must be a bare https origin on another host than the Portikus page, and the bootstrap URL must be that origin's `/__portikus/bootstrap` carrying only the ticket. An embedded ticket is spent by a `fetch` from the Portikus page with `mode: "no-cors"`, `credentials: "include"` and `cache: "no-store"`, to which the page adds a random code `b`; the API accepts it only with `Sec-Fetch-Dest: empty` or none. The frame then opens the ticket-free `/__portikus/frame/?b=<code>`, so the ticket never reaches a frame a preview's service worker could control (section 16.4). A tab ticket is spent by the tab's own navigation and accepted only with `Sec-Fetch-Dest: document` or none. Only a successful exchange spends a ticket: the presentation check, the spending and the creation of the preview session are one transaction, so a refused presentation leaves the ticket usable once more within its 30 seconds. The embedded bootstrap still answers the same 200 page, which the fetch never reads.

### 9.2 Preview session

After consuming a bootstrap ticket, set a random preview-host session cookie:

```http
Set-Cookie: __Host-portikus-preview=<opaque>;
            Secure;
            HttpOnly;
            SameSite=Strict;
            Path=/
```

For a separate registrable preview domain embedded in Portikus, use the partitioned form described in section 7.2.

The preview session must:

- be valid only for the exact preview host;
- be bound server-side to user, workspace, port, presentation context, and the main Portikus session that created it;
- live as long as that main session: it ends when the main session expires, is logged out, or is revoked, and it is not renewed on its own schedule;
- stop working immediately when the user loses workspace authorization;
- stop working when the workspace is deleted or its preview identity rotates;
- be re-established through a fresh bootstrap from the trusted Portikus UI after the main session is renewed, without exposing the main session;
- be revocable independently of the main Portikus session (reset preview data, workspace deletion); and
- contain no username, internal address, or provider token.

Added by the 2026-12 security review (#2423): "immediately" above covers new requests and a helper's streams, which close within 2 seconds through the session-tracked bridge (section 10). Since Epic 94 (ADR 0088) a student's own preview streams are re-checked too, through the same relay (section 10).

Added by Epic 84 (ADR 0086): a helper's streams run through a loopback relay in the API that ending live help, a preview reset or a failed once-a-second re-check closes, with its sockets (section 10).

Changed by Epic 94 (ADR 0088): the student's own preview traffic goes through the same relay, so their open streams also close within 2 seconds when their access ends (sign-out, an ended or expired session, a disabled account, a session gate, a stopped workspace, a preview reset), and are never cut while it holds.

### 9.3 Main Portikus session cookie

The main Portikus session must use a host-only cookie on the exact application host:

```http
Set-Cookie: __Host-portikus-session=<opaque>;
            Secure;
            HttpOnly;
            SameSite=Lax;
            Path=/
```

There must be no `Domain` attribute. No Portikus authentication cookie may be scoped to `.school.edu`, `.portikus.school.edu`, the preview suffix, or another parent domain.

The `__Host-` prefix protects the session name from being recreated as a parent-domain cookie by preview content. Same-site preview hosts can still attempt parent-domain cookie planting under other names and may create cookie-jar pressure. These are residual risks of a shared registrable domain (section 7.4) and must be covered by threat-model documentation and tests. A separate registrable preview domain remains the stronger deployment.

## 10. Edge authorization and proxy data plane

Caddy should own TLS, browser-facing HTTP, WebSocket forwarding, streaming, and response delivery. Fastify should answer authorization and target-resolution questions.

Conceptual request path:

```text
Browser
  → Caddy preview virtual host
  → authorization subrequest to Fastify
  → resolved internal workspace target
  → Caddy reverse proxy
  → workspace service
```

The authorization response may return a trusted internal routing identifier or internal upstream selected from a server-side registry. Caddy must not construct an upstream from unchecked request text.

Every HTTP request and WebSocket upgrade must be authorized. Authorization must verify:

- preview session validity;
- exact requested host;
- user/workspace association;
- target port association;
- current account and enrollment policy;
- workspace state; and
- target compliance with deny rules.

As built (Epic 17): the endpoint keeps the three database rows behind a
preview cookie (preview session, main-session user, workspace) for 2
seconds, so a page of hundreds of assets costs three queries instead of
three per asset. Every check above still runs on each request from those
rows. The cost is that any removal of authorization (sign-out, account
disable, session expiry, a workspace stop or delete, a session gate)
takes effect up to 2 seconds late; a preview reset takes effect at once. A cookie
that matches no live session is never kept. One preview session may make
2,000 authorized requests per 10 seconds; past that it gets a 429 "Too many
requests" page with `Retry-After` (SPEC.md section 24.7).

Added by the 2026-12 security review (#2423): the authorization answer says whether the viewer is the owner or a helper (live help, instructors). A helper's traffic, both requests and WebSocket upgrades, is always routed through the session-tracked bridge (`apps/api/src/preview/bridge.ts`), which tracks helper connections by preview session and closes only those, within 2 seconds, when that access ends; other authorized streams to the same port stay open. Changed by Epic 94 (ADR 0088): the owner's streams go through the relay as well and close when the owner's access ends (signed out, disabled, gated, or the workspace stopped). A check that cannot be made leaves an owner's streams open, because development servers such as Vite reload the whole page when their socket drops.

Added by Epic 84 (ADR 0086): how the edge and the API split this work. The session-tracked bridge for a helper is a loopback relay in the API, not the workspace agent's bridge path.

| Header | Direction | Meaning |
|---|---|---|
| `X-Portikus-Upgrade` | Caddy to API | The request's `Upgrade` value, or `websocket` for any CONNECT, because Caddy forwards an HTTP/2 or HTTP/3 extended CONNECT WebSocket as an HTTP/1.1 upgrade. A client's copy is stripped first; `Origin` reaches the API unchanged. An empty value counts as no upgrade. |
| `X-Portikus-Relay` | API to Caddy | `127.0.0.1:<port>`, on every 200 answer since Epic 94 (ADR 0088). Caddy sends the request and any upgrade there and nowhere else; an answer without it, or naming anything but a loopback address and port, is a 502. |

`X-Portikus-Upstream` still drives the existing rewrites and the TLS server name; Caddy never dials it. Epic 94 removed `X-Portikus-Viewer`: nothing routes on who is looking. None of these headers reaches the student's app, and a client's copies are stripped.

The API opens one loopback TCP listener per helper preview session and target port, pipes it to the workspace address and port, and tracks every socket. It is a plain TCP pipe, so for an https upstream Caddy's TLS runs across it, still checked against the workspace's host name. Ending live help or a preview reset closes the session's relays and sockets at once, and an ended session never gets another relay; a workspace stop, a sign-out or any other loss of access is caught by the re-check. Once a second while any relay is open, the API re-checks each relay's session in parallel with rows read uncached (session live, main-session user matching and not gated, workspace running, viewer still a helper). A check that refuses, errors or has not answered within 900 ms closes that session's relays, which keeps the 2-second bound; it does not bar a new relay, so a brief database error does not lock a helper out. The server closes every relay when it shuts down.

Changed by Epic 94 (ADR 0088): every preview session gets relays, the owner's as well as a helper's, and the relay records which viewer it was opened for. The re-check runs only for sessions with an open relayed connection, and asks whether the viewer is still the one the relay was opened for. A check that refuses closes the session's relays for either viewer; one that errors or misses the 900 ms deadline closes a helper's relays and leaves an owner's open until a check answers, as a terminal's re-check does, so a one-second database stall does not reload every student's preview. A relay with no connection and no request for 60 seconds closes, a workspace may have at most 64 relays, and a closed relay's port stays bound for 10 seconds, refusing every connection, so no other relay can take the port while Caddy might still dial it from an answer given just before the close. An API restart drops open preview streams; a dev server reconnects and reloads the page.

The authorization endpoint must be reachable only from the edge/service network. It must not accept a client-supplied identity header as proof of authentication.

The data plane must support:

- HTTP/1.1;
- WebSocket upgrades;
- streaming responses and server-sent events;
- development-server HMR;
- request bodies large enough for ordinary coursework, under configurable limits;
- long requests under a configurable development timeout; and
- backpressure without buffering an entire response in the control plane.

Added by Epic 84: the limits are Caddy role defaults, not settings. A request body to the app or the bridge is capped at 100 MB (`caddy_preview_max_body`) and answered 413 past it; an upstream that sends no response headers within 2 minutes (`caddy_preview_response_header_timeout`) is answered 504. A stream already begun, such as server-sent events or HMR, is not cut. Changed by Epic 94 (ADR 0088): the API counts the preview connections open now through its relays, WebSockets and event streams included for as long as they stay open, released when either side closes or the dial to the workspace fails. One workspace may have 512 open across all its ports, sessions and viewers, and the whole gateway 2,048. Each workspace also has a floor of 32 that the gateway limit never refuses, so the gateway's count can pass 2,048 by at most 32 for each workspace with connections open, and four workspaces at 512 cannot lock every other student out. Past either limit, `/preview/authorize` answers 503 with a "Too many open connections" page and `Retry-After: 5`, and the relay refuses the connection, which Caddy answers 502. Live reload is unaffected below the limit. Caddy keeps no stream count of its own. A refusal is logged at most once a minute per workspace, with the workspace and the limit only.

## 11. Reaching services inside the workspace

### 11.1 P0 reachability rule

Caddy runs on the platform VM and can reach only services bound to a workspace-reachable interface, but Vite, Next, Flask, Django, and most other development servers bind to `127.0.0.1` by default. Students are not asked to change that. The workspace agent already runs inside the container on an authenticated channel, so when the control plane approves a preview for a port that is listening only on loopback, the agent opens a loopback forward: a listener on the workspace-reachable interface that copies bytes to and from `127.0.0.1:<port>`. The gateway targets that forward exactly as it would target a directly reachable service.

The loopback forward must:

- be opened only on the control plane's instruction, for a port that passed the same allow/deny policy as any other preview target;
- forward to `127.0.0.1` on the same port in the same container and nothing else; it is not a general TCP proxy;
- be reported to the control plane so the gateway's registry, not the agent, decides what Caddy may reach;
- close when the preview grant, the workspace, or the loopback listener goes away; and
- be invisible to the student except as the preview working.

Services already bound to `0.0.0.0` or the workspace interface are reached directly. The API's relay is not a solution to loopback reachability: it dials the same workspace-reachable address the gateway would, which for a loopback-only server is the agent's forward.

Listener discovery must record at least:

```ts
type ListeningService = {
  workspaceId: string;
  port: number;
  addresses: string[];
  protocolHint: "http" | "https" | "unknown";
  process?: { pid?: number; command?: string };
  container?: { id?: string; name?: string };
  previewReachability: "reachable" | "forwarded" | "denied" | "unknown";
  observedAt: string;
};
```

`protocolHint` is `https` when the agent's probe of a student listener (port 1024 or above) settles on TLS; otherwise it keeps the label from the port number. The probe asks in plain HTTP first (two seconds), and only when the answer is not an HTTP status line, or is a 400, tries one TLS handshake (one second, certificate checks off). The API waits 3.5 seconds for the whole probe. The agent probes only the first time a preview of the port is requested, never during discovery, and caches the answer by socket inode. A failed or unsettled probe is not retried for 30 seconds; the port keeps its guessed protocol meanwhile. For an `https` listener the gateway speaks TLS to the upstream, with certificate checks off on that hop only, from a scheme header the registry sets (SPEC.md section 14.5, ADR 0041); section 16.3 still holds.

`forwarded` means the service is loopback-only and a loopback forward is open for it. If a forward cannot be opened (the port is denied, or the agent cannot bind the interface), the UI must not simply fail; it explains what happened and offers the next action.

### 11.2 What the forward is not

The forward is not a relay to other hosts, other containers, or other ports, and it does not carry traffic in the other direction. A student process cannot ask the control plane for one; only the control plane's registry decides what the gateway may reach. (The agent runs as the student and its token is readable by that user, so a student can open a forward on their own container's interface directly; it reaches only the platform VM and grants nothing the student does not already have. Recorded as an accepted open item in STATUS.md.)

## 12. Preview UI behavior

The center pane must provide a Preview tab with:

- current preview URL or workspace/port label;
- reload;
- back/forward where the iframe history model permits it. The frame is cross-origin, so its own history cannot be read; the tab pushes one anchor entry of its own when it opens and steps the browser tab's joint history only while that history has grown past the anchor, which is what a frame navigation does, so Back can never walk off the front of the preview and unload the Portikus page;
- open in separate tab;
- copy preview URL, with a warning that the URL still requires authorization;
- viewport size controls useful for responsive testing;
- current state: connecting, available, inactive, unauthorized, blocked from embedding, or error;
- a direct link to the Running surface; and
- reset preview data.

The iframe is a normal interactive browser frame. It must accept pointer, keyboard, focus, form, and hover interaction.

Recommended baseline iframe policy:

```html
<iframe
  sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"
  referrerpolicy="no-referrer"
  allow="clipboard-read 'none'; clipboard-write 'self'; camera 'none'; microphone 'none'; geolocation 'none'"
/>
```

The exact sandbox and Permissions Policy must be compatibility-tested. Do not add `allow-top-navigation` or broad device permissions by default. Because the preview is on a different origin, `allow-same-origin` preserves ordinary application storage and cookie behavior without granting access to the Portikus DOM.

If the student application sends `X-Frame-Options` or a CSP `frame-ancestors` directive that blocks embedding, Portikus must preserve the application's policy and offer **Open in new tab**. It must not silently strip security headers in the default mode.

The Portikus page cannot detect that refusal for itself: Chromium fires the frame's `load` event even for a navigation it refused, and a parent may not read a cross-origin frame's response headers. So the control plane asks on the student's behalf. `GET /workspaces/{id}/preview/embeddable?port=N` sends one `HEAD /` to the application (falling back to `GET /` with the body discarded if HEAD is refused, with a three-second timeout) and answers `{ embeddable, reason? }`, where `reason` is `x-frame-options`, `frame-ancestors` or `unreachable`. `DENY` and `SAMEORIGIN` both count as refusals, because the preview host is never the Portikus origin, and a `frame-ancestors` list counts as a refusal unless it names the Portikus origin or `*`. A refusal puts the tab straight into the blocked state with **Open in new tab**; an unreachable application keeps the eight-second load timeout, which remains the fallback.

This is the one place where the control plane speaks HTTP to a student application. The address probed comes from the workspace row and the listening registry, exactly as `/preview/authorize` takes it, never from anything the request carries, so the caller chooses a workspace and a port and never a host: server-side request forgery is not possible here. Only the two framing headers are read, with two exceptions, both matched against the fixed text a development server prints for a host it does not allow (section 14): when the application answers 400 or 403, the probe reads up to four kilobytes of the body and stops, recognising Vite, webpack-dev-server, Django and Rails; and when it answers 200 with a body of exactly 19 bytes, the probe makes one `GET /` to check for webpack-dev-server 4's bare `Invalid Host header`. No other 200 body is read. This is how a refused preview host is told apart from an ordinary error, and it adds a third reason, `host-refused`. Nothing of the body itself leaves the probe: the answer carries only which server matched and the host that was refused, and no application content is returned, stored or logged.

Reserved edge paths beginning with `/__portikus/` must be handled before proxying and must never reach the student application. They include at least bootstrap, health/error rendering, cross-port routing, and reset-preview-data functions. That precedence holds at the edge, but a service worker the application registered at the root of the preview origin can answer a navigation the frame makes before the request leaves the browser. Reset preview data is therefore driven from the Portikus page, which no such worker controls, rather than by navigating the frame.

One reserved path answers without a preview sign-in: `/__portikus/ping`. Caddy itself replies `200` with the body `ok` and `Cache-Control: no-store` to an exact match, for every preview name except `clear.<suffix>` (which has its own site block and answers 404), so an uptime check can test the wildcard DNS record, the tunnel's wildcard rule, the preview certificate and Caddy's preview block. It is safe without sign-in because the answer is fixed: it is the same for a name that belongs to a running workspace, a stopped one and one that does not exist, so it reveals nothing about which names exist or run, and it never reaches the API or the application. It does not exercise the API's preview sign-in.

### 12.1 The Portikus wrapper page and pick mode

An embedded preview (grant `presentation` of `embedded`) does not land on `/`. Its frame opens the reserved path `/__portikus/frame/` on the preview origin (section 9.1). That page belongs to Portikus. It holds the student's application in a full-size inner frame whose address is `/`, and it carries the code that lets a student pick an element (ADR 0084). A preview opened in its own tab (`top-level`) is unchanged and goes straight to `/`. The wrapper makes no inner frame when it is the top window.

This is how pick mode keeps section 13's rule: the application's HTML is never rewritten, and no script tag is inserted into it. The picker runs in the wrapper's own document, beside the application's frame, not inside the application's page.

Request rules, enforced by Caddy for `/__portikus/frame/*`:

- The route sits behind the same preview login check as the application. Caddy does not rewrite the request's path; it tells the check that the address is `/` plus the request's query string (`X-Forwarded-Uri`), so the frame code `b` (section 9.1) reaches the check. A request without a valid preview session gets the same refusal as the application would give. A stopped workspace shows the usual stopped page inside the frame.
- The wrapper page, and only the page, is refused when its `Sec-Fetch-Dest` header is present and is not `iframe`. Otherwise another site could open the wrapper as an ordinary tab, and its inner frame would carry the preview cookie and run the application outside the sandbox. The request is the one a student's own click causes, so it carries `Sec-Fetch-User` and activity (ADR 0032) still counts. The page's script and style files under `assets/` are fetched with other `Sec-Fetch-Dest` values, so they accept any value, and they still pass the login check.
- Only GET and HEAD are allowed.
- `GET /__portikus/frame/config.json` is answered by Caddy itself, behind the same login check, with `{"portikusOrigin":"<the public origin, with its port when not 443>"}` and `Cache-Control: private, no-cache`.
- Headers: a Content Security Policy that allows only the wrapper's own scripts and styles, images from itself, `data:` and `blob:`, frames from itself, connections to itself (`connect-src 'self'`, which the screenshot library's file fetches need), no base URI and no form posts, with `frame-ancestors` set to the Portikus origin (with its port when not 443); `Cache-Control: private, no-cache` on the HTML page and `private, max-age=31536000, immutable` on the hashed asset files. Every wrapper response has passed the login check, so, like the application's own responses (SPEC.md 24.7), only the browser may keep it.
- The application's catch-all route refuses any path beginning `/__portikus/` (case-insensitive, after dot segments are cleaned) with a 404, so a path such as `/__portikus/frame/../x` never reaches the student's application.
- The files are served from `/usr/lib/portikus/preview-frame`, which the Debian package installs from `apps/web/dist-frame`. It is kept out of the main site's bundle so the main site never serves it. `apps/web/vite.frame.config.ts` builds it from `apps/web/preview-frame.html`, with the code in `apps/web/src/preview/frame/`.

The wrapper holds no token, path or terminal list. It sends no message when it loads: the preview's eight-second load fallback keys on the outer frame's own load event, which fires at the same moment. The inner frame copies the outer frame's `allow` list, and the outer frame's sandbox is unchanged.

Messages from the Portikus page. The wrapper fetches `config.json` when it loads and ignores every message until it has the Portikus origin from it; if the fetch fails it refuses picks. It acts on a start or stop message only when `event.source` is its own parent window and `event.origin` is that Portikus origin, and it posts only to that origin, never to `*`. A stop that arrives before the configuration has loaded cancels an early start. Code on the preview origin shares the wrapper's origin and could act as the wrapper, but gains nothing by doing so: it can already do everything the wrapper can. The Portikus page, for its part, accepts a message only when `event.origin` is the grant's preview origin, `event.source` is the outer frame's window, pick mode was started by the student, and it is the first `picked` message since that start. It sends with `targetOrigin` set to the preview origin. There is no secret: the student's page shares the wrapper's origin and could read one. Messages follow a versioned schema (`v: 1`) with length limits, and nothing in them is rendered as HTML. Every pick has an ID: the Portikus page makes a `pickId` at start, every message about that pick carries it, and both sides drop a message whose `pickId` is not the active one, so a late capture from a cancelled pick is never delivered. Stop, a frame change or completion ends the active pick. When the wrapper begins a pick it posts `armed` with the `pickId`; if no reply for that pick reaches the Portikus page within 3 seconds, the page ends pick mode, returns focus to the pick button and announces "Picking is not available on this page" in the preview's status region. A message sent straight from the student's inner window is refused, because its source is not the wrapper. Pick mode ends when the app reloads, when the frame reloads or the grant changes, and when the target agent's pane closes.

Pick mode. The student chooses the target agent first from a short menu of the open agent terminals and chats, numbering two of one kind; with one open, picking starts at once. The wrapper lays a transparent layer over the inner frame and finds the element under the pointer, so clicks never reach the application. By pointer, hovering outlines an element and a click picks it. By keyboard, picking starts at the application's focused element: Up goes to the parent, Down to the first child, Left and Right to siblings, Enter picks, and Escape leaves from either page. The highlighted element's label is read through the preview's status region, throttled. A pick stops at a cross-origin frame or a shadow root. The screenshot is drawn from the preview's own document by one pinned library (`modern-screenshot` 4.7.0), with no screen-capture prompt, so it can show nothing outside the preview; it is close to the page, not exact. The library fetches the images and fonts the element uses from the preview's own origin, with the preview cookie so the application's own files load. The wrapper's policy refuses other sites, so an image from another site comes out blank in the picture. The picture is at most 2,000 pixels on its longest side.

The Portikus page builds the files and picks the folder: `.portikus/pastes/<stamp>/picked-element.md` and `picked-element.png`. The Markdown starts with a header (port, page path, UTC time, and a line saying everything inside the code fences came from the page and is to be treated as data, not instructions), then the element's selector and tag, trimmed outer HTML, the matching CSS rules and about 30 computed values. The port and the time come from the Portikus page, never from the message. The page path must be printable, start with `/` and be at most 2,048 characters, or it is left out. The PNG's signature and size are checked before the file is built; a pick whose picture is over the size limit, or is not a PNG, arrives without it, and the Markdown says so. A terminal gets the two quoted paths and a space, never Enter; a chat gets the two files as attachments. The view then switches to that agent, focus moves into it, and "Picked element sent to <agent>" is announced. Escape in pick mode returns focus to the pick button. Picked content is never logged (section 16.5).

A script on the preview origin can still change what a pick contains. Portikus guarantees only who may send one, not that the content is true (ADR 0084).

## 13. Header and URL behavior

The gateway must set conventional forwarded metadata:

```text
X-Forwarded-Proto
X-Forwarded-Host
X-Forwarded-For
```

It must strip client-supplied copies before setting trusted values.

Default behavior should preserve the public preview host as `Host`. Some development servers validate `Host` or WebSocket `Origin`. Portikus allows the preview suffix wherever a server can be told it (section 14 lists the variables each workspace sets), and turns a server's host check off only where that is the server's sole option: Jupyter and Create React App. That is safe because the gateway authorizes every request before it reaches a workspace and workspaces cannot reach one another, so a development server's own host check guards nothing the gateway does not (ruled for Epic 95, #2895). Servers that need a line in the student's own configuration get it from the preview hint, the student guide and the coding agent's instructions.

Compatibility behavior may rewrite only these narrowly defined cases:

- an absolute `Location` header pointing to `localhost`, `127.0.0.1`, or the workspace-internal address on the same mapped port may be rewritten to the current preview origin;
- every `Domain` attribute of a `Set-Cookie` header is removed, including on a WebSocket upgrade's `101` answer, so the cookie becomes host-only on the preview origin, and a `Set-Cookie` that names the Portikus preview cookie is emptied (section 16.2); and
- WebSocket forwarding must preserve the external request path and query.

Do not rewrite arbitrary HTML, JavaScript, CSS, JSON, external redirects, OAuth redirect URIs, or application-generated URLs. Content rewriting is brittle, changes the application being tested, and can create security flaws. Pick mode honours this through the wrapper page (section 12.1), which adds no script to the application's HTML.

## 14. Multi-port applications

JavaScript rendered on the student's computer interprets `localhost` as the student's computer. Therefore this code is not portable through the preview gateway:

```js
fetch("http://localhost:8000/api/users")
```

Portikus must support three deliberate patterns:

1. **Preferred:** the frontend uses relative URLs such as `/api`, and its development server proxies those requests to the backend inside the workspace.
2. **Same-origin Portikus bridge:** the frontend uses `/__portikus/ports/8000/api/users`; the edge authorizes the second port, strips the reserved prefix, and proxies it within the same workspace.
3. **Sibling preview origin:** the application uses the API port's preview origin and configures CORS intentionally. A WebSocket to a sibling port of the same workspace is accepted too (section 16.1); one from another workspace's preview is refused.

The same-origin bridge must:

- remain inside the current workspace;
- validate the target port through the same allow/deny policy;
- authorize each request and WebSocket upgrade;
- reserve its namespace at the edge;
- make no arbitrary host or protocol selectable by the application; and
- return an understandable inactive-port response.

Templates may receive generated environment variables such as:

```text
PORTIKUS_PREVIEW=true
PORTIKUS_PREVIEW_ORIGIN=https://tw7-5173.preview.portikus.school.edu
PORTIKUS_PORT_BRIDGE_PREFIX=/__portikus/ports
```

Do not inject long-lived credentials into these values.

Two of these are provided today: the workspace controller writes
`/etc/profile.d/portikus.sh` and `/etc/portikus/workspace.env` into the
container on every start. Every login shell exports, and the workspace
agent's unit (and so the coding agent's chat) sets, `PORTIKUS_PREVIEW=true`
and `PORTIKUS_PREVIEW_HOST_SUFFIX=<suffix>`, along with the variables
development servers read to accept the preview host without a Host rewrite
(section 13): `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.<suffix>` (Vite),
`NG_ALLOWED_HOSTS=*.<suffix>` (Angular server-side rendering),
`RAILS_DEVELOPMENT_HOSTS=.<suffix>` (Rails), `WDS_SOCKET_PORT=0` (Create
React App hot reload), `DANGEROUSLY_DISABLE_HOST_CHECK=true` (Create React
App with a `package.json` `"proxy"` refuses the preview host without it;
only `react-scripts` reads it, and the gateway authorizes every request, so
this is not the global switch off that section 13 rules out) and
`FORWARDED_ALLOW_IPS=*` (uvicorn's https URLs; only the gateway reaches a
workspace port). The workspace image adds
`/etc/jupyter/jupyter_server_config.json` with
`{"ServerApp": {"allow_remote_access": true}}` for Jupyter. Next.js 16,
webpack-dev-server, Django and Laravel take one config line each, which the
coding agent's instructions and the student guide give (SPEC.md 14.5). An
operator's `/etc/portikus/agent.env` is read after `workspace.env` and
wins.

## 15. Terminal URL detection

The terminal linkifier must recognize URLs whose host is exactly:

- `localhost`;
- `127.0.0.1`;
- `[::1]`; or
- a workspace-local hostname explicitly reported by the workspace agent.

For eligible HTTP/HTTPS ports, clicking the link requests a preview grant and opens a Preview tab. It must not mechanically substitute strings in terminal output with a privileged URL.

The parser must reject:

- user-info syntax such as `localhost@evil.example`;
- suffix tricks such as `localhost.evil.example`;
- invalid or denied ports;
- non-HTTP schemes for preview handling; and
- URLs that resolve to platform management endpoints.

## 16. Preview security requirements

### 16.1 Portikus API protection

Because preview hosts can be same-site with Portikus, the main API does not rely on `SameSite` cookies as its CSRF defense. It checks where the browser says a state-changing request (`POST`, `PUT`, `PATCH` or `DELETE`) came from, and there is no CSRF token. The check runs before the session is read, in this order:

1. If the request carries the browser's `Sec-Fetch-Site` header, that header alone decides. `same-origin` and `none` (a request the person started themselves) pass. `same-site` and `cross-site` are refused, and a matching `Origin` header does not rescue them. A sibling preview host is `same-site` to Portikus, so a request made by preview code is refused even though the preview may share the Portikus site.
2. Only when `Sec-Fetch-Site` is absent, as in an older browser, the `Origin` header must equal the Portikus origin exactly: same scheme, host and port. A missing `Origin`, `null`, a preview origin, or any other origin is refused.

A refused write answers 403 and runs nothing. A browser sets both headers itself and page script cannot change them, so a preview page cannot forge either.

A WebSocket upgrade is stricter. It is a `GET` that a cross-site page can open, so its `Origin` must equal the Portikus origin exactly, and Fetch Metadata is never enough. Preview upgrades are checked against the destination's workspace instead (section 7.4). Added by Epic 84: the preview authorization check sees the upgrade through `X-Portikus-Upgrade` (section 10), and a forwarded CONNECT also counts as one. Changed by Epic 90: `Origin` must then be a preview host of the same workspace, exactly `https://<label>-<port>.<suffix>` with the public port, where the label equals the destination's workspace label exactly and the port is allowed, so a student's own ports may open sockets to each other. A missing, `null` or any other `Origin`, another workspace's preview host included, gets 403, audited with reason `origin_mismatch`, before any upstream is named. A helper's sibling socket still goes through the relay (section 10).

These are the only exceptions:

- A request that carries an API key (`Authorization: Bearer portikus_...`) skips the browser check. It sends no cookie that counts, since the cookie is ignored, and a page cannot add that header cross-site without a preflight the API never answers. A key never opens a WebSocket.
- The two cross-site `POST`s an LMS makes during an LTI launch, `/lti/login` and `/lti/launch`, skip it. The platform's signed token, `state` and `nonce` guard them instead (ADR 0025). Every other route, including the other LTI routes and `/auth/` and Dex sign-in posts, is checked.
- `GET` and `HEAD` requests are not checked, because they change nothing.

CORS must never grant `*.school.edu` or the preview wildcard general access to the Portikus API.

### 16.2 Browser isolation

Student preview code must be treated as hostile. It must not receive:

- the main Portikus session cookie;
- institutional OIDC tokens;
- preview routing secrets for another workspace;
- workspace-agent credentials;
- control-plane internal headers; or
- API responses through permissive CORS.

Cookies are not isolated by site. Every preview host under one preview suffix
is one site for cookies, so a student's
application could otherwise send `Domain=` the suffix and every other
student's preview would receive the cookie ("cookie tossing"). The gateway
therefore keeps a cookie that a student's server sets in a `Set-Cookie`
header on the preview host that set it: Caddy removes every `Domain`
attribute, whatever its value or case. It does so in a deferred `header`
rule that wraps each route that proxies to a student's server, the plain
path and the bridge (section 14), so that the `101 Switching Protocols`
answer to a WebSocket upgrade is rewritten too; a `header_down` rule would
miss it, because Caddy sends the `101` before those run. A `Set-Cookie` the
application names `portikus-preview` or `__Host-portikus-preview` is
emptied, which a browser ignores, so the application cannot replace the
preview session even on its own host. Portikus's own preview cookie is
`__Host-` prefixed on every https deployment (section 7.2), which browsers
refuse to let any other host set, and it is `HttpOnly`, so script cannot
overwrite it. Caddy still cuts the Portikus preview cookie out of the
`Cookie` header before a request reaches the application.

This is not complete isolation. Script on a preview page can run
`document.cookie = "x=1; Domain=<suffix>"` and the browser keeps that cookie
for every preview under the suffix; one preview's page can also fill the
browser's cookie jar and crowd out others' cookies. The gateway cannot
prevent either, so they are listed as remaining risks (section 7.4). The
Public Suffix List is not available for Portikus preview domains, so a
helper's browser is protected another way: before a helper opens a different
student's preview, the preview domain's cookies are cleared (section 16.4).
Preview WebSocket upgrades must come from a preview host of the same
workspace (SPEC.md section 24.3, #2411), so another student's preview
cannot ride this host's cookie into a socket.

Nothing more is filtered inbound. A `Cookie` header does not say which host
set each cookie, so the gateway cannot tell a planted one from the host's
own. Server-set cookies stay host-only only while every name under the
preview suffix, and the suffix itself, resolves to this gateway and nothing
else (docs/INSTALL.md). A student application that shared a cookie between
two of its own ports through `Domain` loses that sharing; the same-origin
bridge (section 14) keeps a second port on the same host for that.

### 16.3 Network isolation

The preview gateway may target only registered workspace services. It must not reach:

- the host or hypervisor;
- Incus control interfaces;
- cloud metadata endpoints;
- the control-plane database;
- another workspace;
- arbitrary private addresses; or
- an address supplied by student content.

### 16.4 Service workers and stored state

Service workers are scoped to the preview origin. Edge-owned `/__portikus/` paths must take precedence over the upstream, even if a service worker exists. A worker whose scope covers the origin can still answer requests made by pages it controls, the preview frame among them, so Portikus must not rely on a frame navigation to reach a reserved path.

The wrapper path `/__portikus/frame/` is also reserved and is served by Caddy, but a student's service worker can answer for it too, as it can for any page on the origin. That gains it nothing: the wrapper holds no token or secret, a worker already controls the whole origin and the application inside the frame, and the Portikus page accepts a pick only under the checks in section 12.1.

Reset preview data therefore runs in three steps from the Portikus page: revoke the workspace's preview sessions through the control plane, then fetch `/__portikus/reset` on the preview origin from the Portikus document, then take a fresh grant and bootstrap the frame again. The worker does not control the Portikus document, so that fetch reaches the edge.

What the reset answer clears, exactly:

- `Clear-Site-Data: "storage"` drops the preview origin's local storage, session storage, IndexedDB, cache storage and service worker registrations.
- A `Set-Cookie` expires the Portikus preview cookie for that origin.
- One further `Set-Cookie` per cookie name the request carried expires that name with `Path=/`, `Max-Age=0`, and `Secure` where the site is https. The fetch is made with credentials, so in the same-site deployment it carries the preview origin's cookies; Caddy strips only the Portikus preview cookie before the API sees the request, so what is left is the student application's own cookies. A cookie the application set on a narrower path, or for a parent domain, is not cleared: nothing in the request says which it was.

The reset answer never sends the `"cookies"` directive: browsers apply it to the whole registrable domain, which in a same-site deployment the Portikus host shares with the preview hosts, so it would delete the student's Portikus session cookie and sign them out. Only the helper-switch answer below sends it, and only on a preview domain that is a registrable domain separate from the Portikus host. The reset response is the same whether or not a preview cookie came with the request, so an unauthenticated caller can at most clear its own browser's data for that one origin.

Added by the 2026-12 security review (#2466): when a helper (an instructor in live help) opens a preview for a different student than the last one, the web app first calls a small gateway endpoint on the preview domain. It answers from a page Portikus controls with `Clear-Site-Data: "cookies"`, which browsers apply to the whole preview domain. This is exactly why student apps may not send that header themselves (#2435), so anything one student's app planted is gone before the next student's app loads. The Portikus application's own cookies are on a different registrable domain and are not affected. The endpoint is separate from the reset above, which clears storage only. A student's own previews are not reset when they move between their own projects. Where the preview suffix is not a registrable domain separate from the application's, the endpoint is not used, because the same answer would sign the helper out of Portikus. Linked: #2463 keeps the preview ticket away from a preview's service worker.

Added by Epic 84: how this is built.

- **Clear-cookies.** The helper's tab, not a background request, goes through `GET https://clear.<suffix>[:public port]/__portikus/clear-cookies?h=<destination preview host>&t=<ticket>`, because in the separate-site layout a background request cannot clear a top-level tab's cookies. It is on a reserved clearing host, not the destination preview host, because a student's service worker on that host could answer the navigation from its cache and `Clear-Site-Data` would never arrive. Caddy sends only that path on the clearing host to the API, like `/__portikus/reset`: forged `X-Portikus-*` headers stripped, no authorization subrequest, outside the student-response header policy; every other path there is a 404, and preview hosts have no clear-cookies route. The API answers only on the clearing host and takes exactly `h` and `t`: `h` must parse as a preview host under the suffix, with no port, and `t` may hold only ticket characters. Anything else gets the refused page. It does not look the ticket up or spend it, and returns the same 200 page to every well-formed request: `no-store`, `no-referrer`, `frame-ancestors 'none'`, with a meta refresh and a link to `https://<h>[:public port]/__portikus/bootstrap?t=<ticket>`, built only from the checked host, the public port and the encoded ticket. It adds `Clear-Site-Data: "cookies"` only when the preview suffix is a separate site from the public host (section 7.4) and the request is a top-level navigation from another site: `Sec-Fetch-Mode: navigate` with `Sec-Fetch-Dest: document`, or neither header, and a `Sec-Fetch-Site` that is not `same-site` or `same-origin`. Background requests (fetch, images, frames) and same-site navigations therefore never clear. A visible top-level navigation that arrives cross-site still clears, including one a preview page bounces off another site, and a browser that sends no Fetch Metadata headers is treated as a navigation. Both are accepted because clearing only removes cookies and signs the helper out of preview sessions; it never plants anything. The on-demand certificate ask answers yes for exactly the clearing host. Clear-cookies clears cookies across the whole preview domain; reset clears storage and named cookies for one origin.
- **Student responses.** Caddy removes `Clear-Site-Data` from every response of a student's app, on the plain path, the TLS path and the bridge, for ordinary answers, redirects and a WebSocket upgrade's `101`, in the same deferred header rule that removes `Domain` (section 16.2). The reset and clear-cookies pages are Portikus's own and keep theirs.
- **Service workers and tickets.** An embedded preview's ticket is spent by a fetch from the Portikus page, which no preview worker controls, and the frame then opens a ticket-free address (section 9.1), so a worker never sees an embedded ticket. A preview opened in its own tab still bootstraps by navigation, and a worker its app registered earlier can see that ticket. This is accepted: the ticket unlocks only the origin that worker's app already controls.

### 16.5 Logging

Preview logs may include user ID, workspace ID, port, request method, the request path without its query, status, byte counts, and timing. They must not include:

- bootstrap tickets;
- preview session cookies;
- query strings by default;
- request or response bodies;
- authorization headers;
- student application cookies; or
- full URLs known to contain provider authentication data;
- request or response headers.

Added by the 2026-12 security review (#2466): a preview ticket never appears in Caddy's logs, a tunnel's logs or a CDN's logs. docs/INSTALL.md lists the tunnel and Cloudflare log settings that keep query strings out of logs.

Changed by Epic 93 (#2758): the preview and clearing-host access logs drop every request and response header (an application's own key header, or a sign-in code in a redirect's `Location`, never reaches them), and keep the path as requested, without its query. Caddy's error logger, which writes a failed proxy's full request to the default log that no site's log block reaches, goes through a global filter on that default log: no query string and no request headers, for every site. The Caddy test stops the stand-in API and checks that no ticket sent to either ticket route, a preview page or the sign-in callback reaches any Caddy output, and that a synthetic credential in an application request header, a redirect `Location` and an application response header is not logged.

Added by Epic 84: the Caddy test sends a synthetic ticket to `/__portikus/bootstrap` and `/__portikus/clear-cookies` and checks that it never appears in the preview log. Picked content is never logged (section 12.1), and a slow relay re-check is logged with its duration only, without session or workspace IDs.

## 17. Preview data model and contracts

Suggested persisted records:

```ts
type PreviewGrant = {
  id: string;
  userId: string;
  workspaceId: string;
  port: number;
  previewHost: string;
  presentation: "embedded" | "top-level";
  sessionId: string; // the main Portikus session the grant was issued in
  ticketHash: string;
  expiresAt: string;
  consumedAt?: string;
};

type PreviewSession = {
  id: string;
  tokenHash: string;
  userId: string;
  sessionId: string; // the main Portikus session it lives with
  workspaceId: string;
  port: number;
  previewHost: string;
  createdAt: string;
  revokedAt?: string;
};
```

The implementation may use signed opaque tokens instead of database lookup only if revocation, host binding, replay prevention, and secret rotation remain enforceable. Bootstrap tickets still require single-use state.

Suggested shared event:

```ts
type ListeningServicesChanged = {
  type: "workspace.listening-services.changed";
  workspaceId: string;
  services: ListeningService[];
  observedAt: string;
};
```

# Part II — CLI browser requests and authentication

## 18. URL broker

Programs in a remote workspace commonly attempt to open the default browser. Portikus must intercept the request rather than installing a desktop browser in every workspace.

The workspace image must provide a `portikus-open` command and arrange supported launch paths to use it:

```text
BROWSER=/usr/local/bin/portikus-open
```

The image should also provide an `xdg-open` integration or wrapper whose browser-URL behavior delegates to `portikus-open` while preserving documented non-URL behavior where needed. Do not assume every CLI honors `BROWSER`; test supported agents individually.

Flow:

```text
CLI process
  → portikus-open / xdg-open
  → workspace agent
  → authenticated control WebSocket
  → Portikus UI prompt
  → student opens the link in their own browser, copies it, or cancels
```

The shim sends the complete URL through the protected workspace-agent channel but does not print or log it beyond the terminal behavior of the invoking CLI.

Suggested contract:

```ts
type OpenUrlRequest = {
  type: "browser.open.request";
  requestId: string;
  workspaceId: string;
  terminalId?: string;
  url: string;
  source?: {
    executable?: string;
    pid?: number;
    cwd?: string;
  };
  requestedAt: string;
};

type OpenUrlDecision = {
  type: "browser.open.decision";
  requestId: string;
  decision: "external" | "copy" | "deny";
  decidedAt: string;
};
```

The UI must show:

- the destination origin prominently;
- the initiating terminal or executable when known;
- a warning if the URL is plain HTTP and not a loopback URL;
- **Open in my browser** as the normal action;
- **Copy link**; and
- **Cancel**.

Only `http:` and `https:` URLs may be brokered. Reject `javascript:`, `data:`, `file:`, custom schemes, embedded credentials, malformed hosts, control characters, and URLs exceeding a configured length. A loopback HTTP URL is converted into a preview action (section 15); it is never opened in the student's browser as is, because `localhost` there means the student's computer.

Browser popup blockers make silent tab creation unreliable and surprising. The UI should require a user click unless a direct user action in Portikus initiated the CLI launch and the browser permits the resulting navigation.

Added by the 2026-12 security review (#2468): the broker shows the destination, requires the owner's click, and never stores or logs sign-in URLs, codes or tokens.

## 19. Authentication strategy

Use this order for coding-agent and developer-tool authentication:

1. provider-supported device-code or comparable out-of-band login;
2. external browser flow that does not depend on a callback to the workspace loopback interface;
3. API key, enterprise access token, or institution-provided credential mechanism when permitted by product and institutional policy (`SPEC.md` Epic 9, institutional credential injection);
4. fail with an explanation if the only remaining flow requires a callback to the workspace's loopback interface, an unsupported local authenticator, hardware key, file picker, download, or browser capability. Section 20 explains why that flow cannot be served without a server-side browser.

The provider adapter must decide among supported methods. Do not infer behavior solely by searching an authorization URL for the string `localhost`.

### 19.1 Codex

For remote/headless Codex CLI login, Portikus should prefer:

```bash
codex login --device-auth
```

The UI may recognize the device URL and make it easy to open, but the code remains visible in the terminal and the provider remains responsible for login. Device-code availability may depend on personal or workspace settings; Portikus must preserve the normal CLI error when it is disabled.

Codex also supports API-key login and, in eligible managed environments, access-token approaches. These belong to the credential policy, not the browser broker. Portikus must not copy a user's local `auth.json` into a workspace automatically.

### 19.2 Claude Code

Claude Code must be handled through an adapter based on its installed version and documented login behavior. Its browser login prints an authorization URL and accepts the resulting code pasted back into the terminal, which is an external-browser flow with no loopback callback and is the path the adapter selects. When Claude Code believes a browser is available, which a set `BROWSER` makes it believe, it also opens a second URL whose redirect is a localhost callback in the workspace; the student's browser cannot reach that callback (issue #848). The image therefore ships `/etc/claude-code/managed-settings.json` with `"env": {"BROWSER": ""}`, so Claude Code opens nothing and shows only the paste-code URL. Managed settings take precedence over a student's own settings and reach every way Claude Code is started, while other programs keep `BROWSER=/usr/local/bin/portikus-open`. Because an agent running inside Claude Code sees the empty `BROWSER`, the platform's coding-agent instructions (SPEC.md section 3) tell agents to open a URL by running `/usr/local/bin/portikus-open <url>` directly, not through `$BROWSER`. The image job's health check and the smoke test run `claude auth login` up to its prompt, never logging in, and fail if it opens a browser or prints no paste-code URL. The API-key and institutional-credential paths remain available under credential policy. Portikus must not claim that Claude Code supports a Codex-style device command unless the installed version's official documentation and behavior establish it. The login checks run on every image, whichever Claude Code version it installs.

The URL broker remains useful even when the provider asks the user to copy a code back into the terminal.

### 19.3 Other tools

Additional CLI tools may define adapters with:

```ts
type BrowserAuthAdapter = {
  id: string;
  matchesProcess(command: string, argv: string[]): boolean;
  preferredModes(context: AuthContext): Array<"device" | "external" | "token">;
  buildLaunch?(context: AuthContext): CommandSpec;
  classifyOpenUrl?(url: URL): "device" | "external" | "loopback-required" | "unknown";
};
```

Unknown tools use the generic URL broker and require the student to choose. Provider-specific adapters must remain small and version-tested; the terminal system must not depend on undocumented agent internals.

Added by the 2026-12 security review (#2468, ADR 0079): MCP servers used inside a workspace sign in through the CLI there, which keeps the token in the workspace. The URL broker shows the destination, requires the owner's click, and never stores or logs sign-in URLs, codes or tokens. Portikus's own MCP server accepts only scoped Portikus API keys until #2070 adds sign-in (SPEC.md section 20.4).

## 20. Why external browsers cannot satisfy every loopback flow

If a CLI in the workspace listens on:

```text
http://127.0.0.1:43127/callback
```

and its registered OAuth redirect sends the browser to that URL, opening the authorization page in the student's computer causes `127.0.0.1` to refer to the student's computer, not the workspace.

Portikus cannot safely fix this by editing the OAuth `redirect_uri`; authorization servers validate registered redirects. It also cannot intercept the final navigation from a cross-origin page in the student's browser. An SSH tunnel or local desktop agent could bridge it, but both violate the browser-only Portikus requirement.

A browser running on the server whose loopback network is the workspace's network would close this gap, but it is the most expensive and security-sensitive piece considered for Portikus, and neither P0 coding agent needs it: Codex has device-code login and Claude Code accepts its code pasted back into the terminal. It is not planned and is not part of any epic. Until then such a flow fails with the explanation in section 19.

## 21. Browser handling security model

### 21.1 Threats

The implementation must account for:

- hostile student preview JavaScript attacking Portikus APIs;
- cross-user preview access;
- guessed or replayed preview grants;
- cookie tossing from a related preview subdomain;
- same-site CSRF;
- proxy SSRF into management networks;
- malicious terminal output creating deceptive links;
- a compromised CLI asking the user to open a phishing URL;
- authorization URLs containing bearer values in query or fragment;
- a loopback forward being turned into a general proxy; and
- login pages that require unsupported local authenticators or loopback callbacks.

### 21.2 User confirmation

An `open-url` event is a request, not permission. Portikus must show the destination origin and require a user decision. Provider adapters may improve the explanation but must not hide or replace the destination.

### 21.3 Secrets and telemetry

At all boundaries, redact URL query strings and fragments unless the protocol needs them in transit. Metrics should name the provider adapter and outcome, not the full URL. Errors shown to the student may include the public origin and a correlation ID but must not echo tokens. Sign-in URLs, codes and tokens, including those of MCP servers that sign in through a CLI in the workspace, are never stored or logged (section 19.3).

## 22. Suggested service boundaries

The coding agent should preserve the repository conventions in `STACK.md`. A likely package/service split is:

```text
apps/web
  preview tab
  open-url prompt

apps/api
  preview-grant routes
  preview authorization endpoint
  open-url request coordination

apps/workspace-agent
  listening-service discovery
  loopback forwards
  portikus-open request transport

packages/contracts
  Zod schemas and TypeScript types, including the provider adapters'
  types; the Codex, Claude Code, and generic adapters live beside the
  launcher code in apps/ until a second consumer needs them

infra/ansible/roles/caddy
  wildcard preview routing
  bootstrap/reserved-path handling
  authorization subrequests

infra/ (workspace image)
  portikus-open
  BROWSER and xdg-open integration
```

`STACK.md` section 2 is the authority on layout. Shared Zod contracts are defined once and reused across browser, API, and workspace agent. No new package is added for this work.

## 23. Configuration

Browser behavior must be configuration-driven. The settings, as built in `packages/config`:

```text
PUBLIC_URL
PREVIEW_SUFFIX
PREVIEW_PORT_MIN=1024
PREVIEW_PORT_MAX=65535
PREVIEW_DENIED_PORTS=22,2375,2376,5432
PREVIEW_TICKET_TTL_SECONDS=30
```

There is no site-mode setting. Whether previews are a separate site is judged from `PUBLIC_URL` and `PREVIEW_SUFFIX` (section 7.4), and the cookie from each request's `Sec-Fetch-Site` (section 7.2). The preview session has no lifetime setting of its own; it lives with the main session (section 9.2).

Production startup must fail if:

- application and preview hosts are identical;
- a cookie domain broadens the Portikus session;
- the preview suffix is missing or malformed;
- wildcard routing would accept the application hostname;
- management CIDR deny rules are absent.

As built, the configuration check refuses a production start when `PREVIEW_SUFFIX` is unset, is not a lowercase DNS name of at least two labels, or equals or contains the `PUBLIC_URL` host, and when the port range is invalid. The session cookie is `__Host-` prefixed in code, so no setting can broaden it.

## 24. Delivery phases

### Phase A — Preview architecture proof

Implement and prove:

- wildcard hostname routing;
- preview-grant bootstrap and host-only session;
- Caddy authorization subrequest;
- forwarding to one workspace service, both directly reachable and loopback-only through the agent's forward;
- WebSocket/HMR support;
- embedded and top-level preview;
- the same-origin write check on Portikus APIs (section 16.1); and
- cross-user denial.

Do this before substantial Preview-tab polish.

### Phase B — Preview product completion

Add:

- listener discovery and Running surface integration;
- terminal linkification;
- inactive-port handling;
- multi-port bridge;
- reset preview data;
- header/redirect compatibility rules;
- browser test matrix; and
- same-site deployment threat-model tests.

### Phase C — URL broker and agent authentication

Add:

- `portikus-open` and `xdg-open` integration;
- typed workspace-agent event;
- user-confirmation UI;
- Codex device-auth launcher/profile;
- version-tested Claude Code adapter;
- URL validation and secret-safe logs; and
- documented key/token alternatives governed by credential policy.

Phases A and B are `SPEC.md` Epic 8; phase C is Epic 9. There is no remote-browser phase.

All three phases are built. Later epics added the element picker (Epic 75, ADR 0084), the separate preview domain (Epic 76, ADR 0085), and the helper relay and cookie clearing (Epic 84, ADR 0086).

## 25. Acceptance criteria

### 25.1 Application preview

- A React/Vite application on port 5173 renders inside Portikus with click, hover, form, JavaScript, and HMR behavior intact.
- A WebSocket application remains connected through the preview gateway.
- Opening the preview in a separate tab works without making it public.
- A second student receives no application content, headers, or existence detail from the first student's preview host.
- Expired, replayed, wrong-host, wrong-port, and consumed bootstrap tickets fail closed.
- The Portikus main session cookie is absent from preview requests.
- Preview JavaScript cannot read Portikus DOM or storage.
- A state-changing Portikus API request initiated by preview code fails the same-origin write check (section 16.1) even though the preview may be same-site.
- Parent-domain cookie planting cannot replace the `__Host-portikus-session` cookie.
- Malformed hostnames and denied ports never produce an arbitrary upstream connection.
- `localhost.evil.example`, user-info URL tricks, encoded hostnames, and invalid numeric ports are not converted into previews.
- Vite or equivalent HMR succeeds through a supported host-validation configuration.
- An app bound only to loopback previews without any change to its bind address, through the agent's loopback forward, and the forward reaches nothing else.
- A preview session ends when the main Portikus session ends, and a fresh bootstrap restores it after login.
- The multi-port bridge reaches only another authorized port in the same workspace.
- An application that blocks framing is offered in a top-level tab without its security headers being silently removed.
- A stopped workspace or inactive service produces a Portikus-owned explanation, not a raw proxy error. The more specific cause wins: when the workspace is not running, the student sees "This workspace is not running" even if stopping has already revoked the preview session.
- Reset preview data clears supported stored state and establishes a fresh preview session.
- An embedded preview loads through `/__portikus/frame/` and the application inside it behaves as before, including an application with a service worker at `/`; a preview in its own tab goes straight to `/`.
- The wrapper page opened as an ordinary tab, without a preview session, or with a `Sec-Fetch-Dest` other than `iframe`, is refused; its asset files accept any `Sec-Fetch-Dest` and still need the preview session.
- The bootstrap answers 200 with a meta-refresh page, never a 303 (ADR 0085); the browser tests' stand-in gateway passes the bootstrap to the API as Caddy does.
- A pick sent from another origin, from the student's inner window, outside pick mode, or twice is refused.

### 25.2 URL broker

- A CLI honoring `BROWSER` creates one user-visible open request.
- A CLI invoking `xdg-open` creates the same request.
- HTTPS URLs open in the student's browser only after a user action.
- The prompt shows the true normalized destination origin.
- `javascript:`, `data:`, `file:`, embedded-credential, malformed, and overlong URLs are rejected.
- Query strings, fragments, codes, and tokens do not appear in application or audit logs.
- Duplicate requests are deduplicated by request ID and short time window.
- A request from an inactive or unauthorized workspace is rejected.
- `codex login --device-auth` can be completed entirely in the student's own browser when device authentication is enabled by the provider/workspace.
- Claude Code authentication follows the behavior verified for the installed version and does not rely on an invented device-flow command.
- A flow that requires a callback to the workspace loopback fails with an explanation and a recommendation, not a hang.

## 26. Required automated tests

At minimum, add:

- unit tests for hostname, URL, port, and origin parsing;
- property/fuzz tests for preview hostname and terminal URL parsers;
- authorization matrix tests covering user, workspace, port, host, session, and lifecycle state;
- CSRF and CORS tests from a same-site preview origin;
- bootstrap replay and expiry tests;
- WebSocket authorization and HMR tests;
- SSRF tests against loopback, link-local, management CIDRs, alternate IP encodings, IPv6, DNS rebinding, and redirects;
- Playwright tests for embedded preview, top-level preview, cookies, storage, service workers, forms, hover, popup behavior, and inactive services;
- browser-compatibility tests for partitioned preview cookies when cross-site mode is supported;
- workspace-agent tests for `BROWSER` and `xdg-open` interception;
- workspace-agent tests that a loopback forward reaches only `127.0.0.1` on the approved port and closes with its grant;
- preview-session tests that logout and session expiry end the preview; and
- secret-redaction tests for URLs and headers.

## 27. Observability

Metrics should include:

- preview grant creation, consumption, rejection reason, and latency;
- preview authorization allow/deny counts;
- active preview sessions by deployment mode;
- proxied HTTP/WebSocket connections and duration;
- inactive or unreachable-port errors;
- URL-broker requests and user decisions by provider adapter;
- device/external authentication outcomes without account identifiers or URLs;
- open loopback forwards per workspace; and
- rejected management-network connection attempts.

Use bounded-cardinality labels. Do not put workspace IDs, usernames, URLs, tokens, terminal contents, or provider account IDs in metric labels.

## 28. Open decisions requiring a spike or ADR

The coding agent may begin phases A to C without resolving every item below. It must not silently choose one for production.

1. **Cross-site embedded session compatibility:** confirm partitioned-cookie behavior in supported browsers and document the top-level fallback. Settled by ADR 0085, except that real Safari is untried (section 7.2).
2. **Dynamic Caddy upstream integration:** choose between trusted response metadata, a small Caddy module, or controlled dynamic configuration without allowing request-derived arbitrary upstreams. Settled: the authorization answer carries trusted response metadata (`X-Portikus-Upstream`, section 10).
3. **Iframe permissions:** validate the minimum sandbox and Permissions Policy that supports course applications without granting unnecessary device access.

## 29. Implementation rules for coding agents

When implementing this specification:

- read `SPEC.md` and `STACK.md` before changing repository structure;
- preserve TypeScript strict mode and shared Zod contracts;
- keep Caddy in the preview data path and Fastify in the authorization/control path;
- do not add a server-side browser, VNC, noVNC, a desktop environment, Redis, or a second application framework without an approved ADR;
- do not weaken host-only cookie, exact-origin, CSRF, CORS, workspace-isolation, or port-deny requirements to make a demo pass;
- keep provider adapters versioned and covered by behavior tests;
- surface compatibility failures to the student with a next action;
- add threat-model tests alongside the feature; and
- stop and document a security boundary that cannot be implemented as specified rather than papering over it.

## 30. References

- [OpenAI Codex authentication](https://developers.openai.com/codex/auth) — current Codex CLI browser, API-key, device-code, credential-storage, and headless-login guidance.
- [Claude Code documentation](https://code.claude.com/docs) — current Claude Code installation and login behavior; consult the version-specific documentation during adapter work.
- [OAuth 2.0 for Native Apps (RFC 8252)](https://www.rfc-editor.org/rfc/rfc8252) — loopback redirect behavior and native-app authorization guidance.
- [Caddy `forward_auth`](https://caddyserver.com/docs/caddyfile/directives/forward_auth) — authorization subrequest behavior.
- [Caddy `reverse_proxy`](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) — streaming, headers, transports, and dynamic upstream behavior.
- [Cookies Having Independent Partitioned State](https://developer.chrome.com/docs/privacy-sandbox/chips/) — partitioned cookies for cross-site embedded contexts; verify support across the Portikus browser matrix.
