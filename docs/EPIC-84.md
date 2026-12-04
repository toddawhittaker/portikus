# Epic 84: Security batch 2: previews, connections and browser

Epic branch `epic/84-security-previews`, cut from `main` at `a2b88cbb`.
GitHub milestone "Security batch 2: previews, connections and browser",
17 issues from the December 2026 security review. This plan lives only on
the epic branch; T10 folds it into the lasting docs and deletes it
(WORKFLOW.md, "Epic plans"). Run as an AFK epic: the maintainer approved
running it through without a plan stop.

## 1. Goal

Close the 17 findings to the maintainer's decisions of 2026-12-03 and the
SPEC.md and BROWSER-HANDLING.md text already merged for them:

- Open API sockets lose access within 2 seconds when the session or role
  behind them goes, and a helper's preview streams go through a relay the
  API can close (#2423, #2438).
- A preview WebSocket must come from its own preview's origin (#2411).
- A student's app cannot clear other cookies (#2435), and preview traffic
  has a body cap and an upstream deadline (#2436).
- A helper's browser drops the preview domain's cookies before opening a
  different student's preview. The Public Suffix List is never used
  (#2466).
- Bootstrap tickets stay away from a preview's service worker (#2463) and
  are spent only by a successful exchange (#2488).
- The blocked-cookie page no longer leaks recent activity (#2437), and
  preview host names are parsed strictly (#2487).
- The browser checks the destinations the API hands it (#2501), the picker
  wrapper talks only to Portikus (#2502, #2505), and terminal links,
  Markdown links and the PDF viewer follow their stated rules (#2462,
  #2503, #2506).
- The shared-cache policy is pinned by a Caddy test and an edge smoke
  check (#2416).

## 2. Tasks

Tasks never edit SPEC.md, BROWSER-HANDLING.md, INSTALL.md or STATUS.md
(T10 does). Each pull request body carries a proposed STATUS line and a
"Doc changes for the fold" paragraph. No database migrations.

| id | Title | Closes | Owner | Model | Files it may touch | Starts after | Playwright |
|---|---|---|---|---|---|---|---|
| T1 | Caddy edge rules, Caddy test, edge smoke | #2416, #2436; #2435 with T2 | infra | Sonnet high | `infra/ansible/roles/caddy/templates/Caddyfile.j2`, `infra/ansible/roles/caddy/defaults/main.yml`, `infra/tests/caddy-preview-test.sh`, `infra/tests/caddy-proxy-test.sh` (app-site cache cases only), `infra/tests/smoke/preview-edge.sh`, `infra/tests/smoke/sign-in.sh` | none | No |
| T2 | Playwright's Caddy stand-in follows the new edge rules | #2435 (with T1) | builder | Sonnet high | `e2e/preview-gateway.ts`, new `e2e/preview-response-headers.spec.ts` | none | Yes |
| T3 | API sockets follow the role they were opened under | #2438; API half of #2423 | builder | Sonnet high | `apps/api/src/routes/ws.ts`, `ws.test.ts`, `apps/api/src/routes/assistant.ts`, `assistant.test.ts`, `apps/api/src/security/ws-authz-matrix.test.ts` | none | No |
| T4 | Preview authorize: own-origin upgrades, strict host parsing, helper relay | #2411, #2487, #2423 | builder | Opus medium | `apps/api/src/routes/preview-edge.ts` (authorize and `signedInPreview`), `apps/api/src/preview/policy.ts`, `policy.test.ts`, `hostname-fuzz.test.ts`, `packages/contracts/src/preview.ts` (`parsePreviewHost`, refusal reasons) and its test, `apps/api/src/preview/bridge.ts`, `bridge.test.ts`, `apps/api/src/preview/store.ts` (export an uncached lookup only), `apps/api/src/server.ts` (bridge wiring), `apps/api/src/live-help/sessions.ts` (only if `closeEndedLiveHelp` must change), `apps/api/src/routes/preview.test.ts`, `apps/api/src/routes/course-live-help-preview.test.ts`, `e2e/security-preview-origin.spec.ts`, new `e2e/live-help-preview-revoke.spec.ts` | none (its Playwright run needs T2) | Yes |
| T5 | Bootstrap by fetch, one refusal for everyone, tickets spent on success, checked destinations | #2463, #2437, #2488, #2501 | builder | Opus medium | `apps/api/src/routes/preview-edge.ts` (bootstrap, `noCookiePage`, `recentEmbedded`), `apps/api/src/preview/store.ts`, `store.test.ts`, `apps/api/src/preview/pages.ts`, `pages.test.ts`, `apps/api/src/routes/preview.test.ts`, `apps/web/src/preview/grants.ts`, `PreviewLeaf.tsx`, `OpenPreviewPage.tsx` and tests, `apps/web/src/course/live/previews.ts` (checking only) and test, `packages/contracts/src/links.ts`, `apps/web/src/link/LinkStartPage.tsx`, `apps/web/src/settings/LinkedAccounts.tsx` and tests, new `apps/web/src/link/destination.ts` if needed, `e2e/preview.spec.ts`, `e2e/preview-cross-site.spec.ts`, `e2e/account-link.spec.ts`, new `e2e/preview-service-worker.spec.ts` | T4 | Yes |
| T6 | Helper switching students clears preview cookies | #2466 (with T7) | builder | Opus medium | `apps/api/src/routes/preview-edge.ts` (new `/__portikus/clear-cookies`), `apps/api/src/preview/pages.ts`, `pages.test.ts`, `packages/contracts/src/preview.ts` (`previewSiteIsSeparate`) and test, `apps/api/src/routes/preview.test.ts`, `apps/web/src/course/live/previews.ts`, `previews.test.ts`, `apps/web/src/course/live/LiveSessionPage.tsx` (only if needed), new `e2e/live-help-preview-switch.spec.ts` | T5 | Yes |
| T7 | Setup warns when previews share the app's site | part of #2466 | builder | Sonnet high | `packaging/bin/portikus` (`setup`), the existing `packaging/tests/` script for setup, or one new `packaging/tests/preview-site-warning-test.sh` wired into `make check` | none | No |
| T8 | Terminal links, Markdown links, PDF read budget | #2462, #2503, #2506 | builder | Sonnet high | `apps/web/src/links.ts`, `links.test.tsx`, `apps/web/src/terminal/useXterm.ts`, `useXterm.test.tsx`, `apps/web/src/terminal/TerminalPane.tsx`, `apps/web/src/checks/CheckOutput.tsx` and test, `apps/web/src/admin/root-shell/RootShellSession.tsx` and test, `apps/web/src/editor/MarkdownPreview.tsx` and test, `apps/web/src/work/FileViewer.tsx` and test, new `e2e/terminal-links.spec.ts`, `e2e/markdown.spec.ts`, `e2e/file-viewer.spec.ts` | none | Yes |
| T9 | Picker wrapper talks only to Portikus; picks carry an ID | #2502, #2505 | builder | Sonnet high | `apps/web/src/preview/frame/wrapper.ts`, `main.ts`, `wrapper.test.ts`, `apps/web/src/preview/pick/usePickMode.ts`, `usePickMode.test.ts`, the pick message module under `apps/web/src/preview/pick/` and `messages.test.ts`, `e2e/preview-pick.spec.ts`, `e2e/preview-pick-helpers.ts`, `e2e/preview-pick-app.ts` (not `PreviewLeaf.tsx`) | none (its Playwright run needs T2) | Yes |
| T10 | Fold: docs, ADR, STATUS, delete this plan | all issues (`Fixes` lines) | builder | Sonnet high | `docs/SPEC.md`, `docs/BROWSER-HANDLING.md`, `docs/INSTALL.md`, `docs/STATUS.md`, `docs/adr/` (new ADR on the helper relay), delete `docs/EPIC-84.md` | all others | No |

Shared files and their order: `apps/api/src/routes/preview-edge.ts` T4,
then T5, then T6. `packages/contracts/src/preview.ts` T4 then T6.
`apps/api/src/preview/pages.ts` T5 then T6. `apps/api/src/routes/preview.test.ts`
T4, T5, T6. `apps/web/src/course/live/previews.ts` T5 then T6.
`e2e/preview-gateway.ts` T2 only. The Caddy template T1 only.

Waves (for reading only; each task starts when its "starts after" PRs land):
wave one T1, T2, T3, T4, T7, T8, T9; wave two T5; wave three T6; then T10.

### Edge contract (T1 builds it in Caddy, T2 copies it into the stand-in)

| Rule | Direction | Used by |
|---|---|---|
| `X-Portikus-Upgrade`: the request's `Upgrade` value on the authorize subrequest; a client copy is stripped first. `Origin` reaches authorize unchanged. | Caddy to API | T4 (#2411) |
| `X-Portikus-Viewer: owner` or `helper`, and for a helper `X-Portikus-Relay: 127.0.0.1:<port>`, copied from the authorize answer. A helper goes to the relay address; a helper with no relay fails closed with 502. `X-Portikus-Upstream` still drives the existing rewrites. Neither header reaches the student app; client copies are stripped. | API to Caddy | T4 (#2423) |
| For `/__portikus/frame/...`, `X-Forwarded-Uri` is `/` plus the request's query string. | Caddy to API | T5 (#2437) |
| `GET /__portikus/clear-cookies` on preview hosts goes to the API like `/__portikus/reset`, outside the student-response header policy. | Caddy to API | T6 (#2466) |
| `GET /__portikus/frame/config.json` answers `{"portikusOrigin":"<public origin, with port when not 443>"}`, `Cache-Control: no-cache`, behind the wrapper's authorize. | Caddy | T9 (#2502) |
| `Clear-Site-Data` is removed from every student response: plain, TLS and bridge; ordinary, redirect and `101`. | Caddy | T1, T2 (#2435) |

## 3. Task details

**T1 (#2416, #2435, #2436).** Add `-Clear-Site-Data` to the deferred
header block in `portikus_preview_proxy` (SPEC 24.3, BROWSER-HANDLING
16.4). `request_body max_size` on app and bridge routes and
`response_header_timeout` on both transports (SPEC 24.7, BROWSER-HANDLING
10), as role defaults `caddy_preview_max_body` (100 MB) and
`caddy_preview_response_header_timeout` (2 minutes); `stream_close_delay`
unchanged so SSE and HMR are untouched. Build every edge contract row.
Caddy test first: an app's `Clear-Site-Data` is stripped while the reset
route still sends `"storage"`; oversized upload 413; stalled stub 504;
SSE streams past the timeout; the five cache cases in #2416's decision;
authorize sees `X-Portikus-Upgrade` and `Origin` and no forged copy; a
helper answer goes to the relay stub, and with no relay gets 502; the
frame query reaches authorize; `config.json` body; the host-form matrix;
a synthetic ticket on `/__portikus/bootstrap` and `/__portikus/clear-cookies`
never appears in the preview log. Smoke: fetch `/auth/me` with the
sign-in jar and a `.js` path on the smoke preview host, twice each through
the public address; fail on `cf-cache-status: HIT` and require `private`
or `no-store`. No behaviour change for #2416.

**T2.** Copy every contract row into `e2e/preview-gateway.ts`, and add
WebSocket support through `context.routeWebSocket` (authorize with
`X-Portikus-Upgrade` and `Origin`, then connect to the relay or upstream
the answer names). Test first: `e2e/preview-response-headers.spec.ts`, an
app sending `Clear-Site-Data: "cookies", "storage"` signs nobody out and
leaves a sibling preview's session, while Reset preview data still works.

**T3 (#2438, API half of #2423).** SPEC 5.3, 24.7. Each `ws.ts`
subscriber records whether it is the owner; every 1-second tick
re-checks the session and, for a non-owner, the administrator role,
before the workspace is read; close with `CloseCode.NOT_FOUND`. The
assistant socket gets a 1-second timer running the `callerNow` check.
Reuse Epic 83's session tracking (`apps/api/src/sessions/rotate.ts`); no
new registry. Tests first: demotion closes non-owner sockets before the
next update while the owner's stays open; a matrix over socket kinds and
events (logout, expiry, disable, role change, course removal, end of
live help) closes affected sockets within 2 seconds and leaves the rest;
a role changed directly in the database is caught by the re-check.

**T4 (#2411, #2487, #2423).** #2411 (SPEC 24.3, BROWSER-HANDLING 7.4,
16.1): when `x-portikus-upgrade` is present, `Origin` must equal
`previewOriginFor(host)` exactly; a missing `Origin` is refused; 403
audited `origin_mismatch` before the upstream. #2487 (BROWSER-HANDLING
8): ASCII check on the whole authority before lowercasing, refuse a
trailing dot, allow only the public port, no IDNA conversion, `xn--`
matched literally. #2423 (SPEC 14.4, 24.7, BROWSER-HANDLING 10): for
helper access, `bridge.ts` opens one loopback TCP relay per (preview
session, target port), tracks its sockets, and `closeForSession`
destroys them; authorize answers `X-Portikus-Viewer` and
`X-Portikus-Relay`; a 1-second re-check over open relays reads rows
uncached and closes relays no longer allowed. Owner traffic unchanged.
Tests first: sibling-origin upgrade refused, same-origin and bridged
allowed; revoking one session closes only its relays; host matrix;
Playwright: helper preview WebSockets, direct and bridged, close within
2 seconds of the end of live help while the student's own preview works.

**T5 (#2463, #2437, #2488, #2501).** Embedded grants bootstrap by
`fetch(url, {mode: "no-cors", credentials: "include", cache: "no-store"})`
from the Portikus page, then frame the ticket-free
`/__portikus/frame/?b=<nonce>`; the presentation check accepts
`Sec-Fetch-Dest: empty` or none. The nonce `b` is remembered with the
host for 60 seconds; only a framed request with the matching `b` gets
the blocked-cookie page, everyone else one identical refusal. Check
presentation, then spend the ticket and create the session in one
transaction. `checkedGrant()` checks scheme, origin and path of grant
URLs; account-link `redirectUrl` must be on the Portikus origin under
`/dex/`; a failed check shows an error and does nothing else. Tests
first: refused presentation leaves the ticket usable; two concurrent
valid attempts make one session; two clients behind one address get
identical refusals; Playwright: a pre-installed service worker never
sees `t=` on embedded launches in both layouts; bad destinations show an
error and make no request.

**T6 (#2466).** New `GET /__portikus/clear-cookies?t=<ticket>` on the
destination preview host: checks host and ticket characters without
looking the ticket up, returns the same 200 page to everyone (`no-store`,
`no-referrer`, `frame-ancestors 'none'`, meta refresh and link to the
bootstrap on the same host), and sends `Clear-Site-Data: "cookies"` only
when `previewSiteIsSeparate(publicHost, previewSuffix)` holds (they do
not share their last two DNS labels; an IP address is its own site).
`openLivePreview` remembers in `localStorage` which student's workspace
this browser last helped, and on a different student, or none
remembered, routes the tab through `clear-cookies`. Students' own
previews never go through it. Tests first (Playwright, cross-site
layout): student A's whole-domain cookie never reaches student B's server
after the switch and the helper stays signed in; a student moving between
own projects is never routed through it; unit tests for
`previewSiteIsSeparate` and for no `Clear-Site-Data` in the same-site
layout.

**T7 (part of #2466).** `portikus setup` warns, without stopping, when
the preview suffix is the public host, sits under it, or shares its last
two labels, pointing to INSTALL "Behind a Cloudflare Tunnel". Tests:
`preview.portikus.example.edu` and `previews.example.edu` warn;
`kitestringlabs.dev` with `portikus.kitestringlabs.org` does not.

**T8 (#2462, #2503, #2506).** One link policy in `links.ts`, called with
its surface, used by xterm's `linkHandler` (OSC 8) and detected links.
Workspace terminal: loopback goes to the preview route, file references
unchanged, a public http(s) URL that is not the Portikus origin opens a
new tab, anything else does nothing. Root shell: only the public case.
Check output: no link activation. Markdown (SPEC 13.4): fragment stays
in page, project-relative keeps today's behaviour, absolute or
protocol-relative http(s) opens a new tab with `noopener noreferrer`,
any other scheme renders as text; remote https images keep loading as
`csp.ts` already decides. PDF: keep the `Content-Length` check, count
streamed bytes, cancel past `MAX_PDF_VIEW_BYTES` and show the fallback.
Tests first: unit tables per surface; Markdown relative, fragment,
external, protocol-relative, `mailto:`, `irc:`; PDF limit minus 1, the
limit, limit plus 1; Playwright for OSC 8 and detected links and an
over-budget compressed PDF.

**T9 (#2502, #2505).** The wrapper fetches `/__portikus/frame/config.json`
at load, ignores every message until it has it, refuses picks if it
fails, accepts start and stop only from its parent window at
`portikusOrigin`, and posts only to `portikusOrigin`. The parent makes a
`pickId` at start, the wrapper echoes it, and both drop replies whose
`pickId` is not the active one; stop, a frame change or completion ends
it. Messages stay `v: 1` with `pickId` required. Tests first: right
window but wrong origin refused; replies go to the configured origin; a
late reply after cancel and restart dropped on both sides; Playwright:
foreign parent gets no pick; a delayed capture followed by a second pick
delivers only the second.

**T10.** SPEC.md 13.4, 14.6, 14.9, 24.3, 24.7; BROWSER-HANDLING.md 7.4,
8, 9.1, 9.2, 10, 12.1, 16.4, 16.5; INSTALL.md: rewrite "Planned (#2466)"
and "Planned (#2416)" in the present tense and state the preview limits;
STATUS.md entry and open items; a new ADR for the helper relay; delete
this plan.

## 4. Choices to confirm (conservative readings taken)

1. **API sockets (#2423).** No separate revocation notifier: the
   existing once-a-second re-check in each socket route, built on Epic
   83's session tracking, is widened to role and authority. That meets
   the 2-second rule for every listed event without a second registry.
2. **"Through the bridge" (#2423).** A loopback TCP relay in the API per
   helper preview session, closed when access ends. Helper bytes pass
   through the API; owners' do not. The agent protocol is unchanged.
3. **Relay re-check.** Once a second, reading rows uncached, so cache plus
   tick cannot exceed 2 seconds.
4. **Upgrade origin (#2411).** An upgrade with no `Origin` is refused; HMR
   from another port's preview host is refused (use the bridge).
5. **Limits (#2436).** 100 MB body cap and a 2-minute upstream
   response-header deadline, as Caddy role defaults, not settings.
6. **Blocked-cookie fallback (#2437).** A random code shared by the
   bootstrap and frame address, remembered 60 seconds, instead of a new
   cross-origin status endpoint.
7. **Tabs and service workers (#2463).** Previews opened in their own tab
   keep the navigation bootstrap; recorded as an accepted risk, since
   the ticket unlocks only the origin the worker's app already controls.
8. **How clearing runs (#2466).** The helper's tab navigates through
   `/__portikus/clear-cookies` on the destination host, because a
   background request cannot clear a top-level tab's cookies in the
   separate-domain layout. The API decides whether to send `"cookies"`.
   "Last student" is remembered per browser; only live-help opens count.
9. **Separate-site rule without the Public Suffix List.** Previews are
   "not separate" when they share the app's last two DNS labels. It errs
   only toward not clearing (for suffixes like `ac.uk`), never toward
   signing a helper out. The warning lives in `portikus setup`.
10. **Destination checks (#2501).** Scheme, origin and path only; the
    preview suffix is not sent to the web.
11. **Wrapper origin (#2502).** A Caddy-served `config.json`, not a
    templated wrapper page.
12. **Check output (#2462).** No clickable links in check output.
13. **Markdown images (#2503).** Remote https images keep loading
    automatically, as `csp.ts` already decides; `mailto:` is text.
14. **Edge smoke (#2416).** `/auth/me` is the signed-in page; a `.js`
    path on the smoke preview host without a grant is the preview asset.
15. **Ticket spending (#2488).** A refused presentation leaves the ticket
    usable once more within its 30 seconds.
16. **Host forms (#2487).** Refuse a trailing dot, non-ASCII text and any
    port but the public one; no IDNA conversion.

## 5. Rehearsal VM checks

One infra agent owns the rehearsal VM (8 cores, 8 GB). First run: `make
install-test KEEP_VM=1` once T1, T3 and T4 have landed, then `make
rehearsal-snapshot`; later fixes roll back and `make deploy-app`. Full
smoke with the Dex sign-in file, including T1's edge cache checks, then
`make security-test`. Prove on the VM: the Caddy test against the
rendered config; `private` or `no-store` on `/auth/me` and a preview
`.js`; a sibling-origin preview WebSocket refused while HMR and bridged
WebSockets work; helper preview WebSockets closed within 2 seconds of
the end of live help and of helper sign-out while the student's preview
keeps working; a demoted administrator's workspace socket closed within
2 seconds; an app's `Clear-Site-Data` signs nobody out; over-cap upload
413, stalled server 504, SSE past the deadline; no `t=` seen by a
service worker on embedded launches; picks still work. The helper
switch cookie check needs the separate-domain layout; if the rehearsal
VM lacks it, the Playwright cross-site test is the proof and the gap is
recorded.

## 6. Reviewers

code-reviewer over the epic head; security-reviewer (SPEC 24.3, 24.7,
24.10, 5.3), asked specifically about the loopback relay and whether the
clear-cookies page can be used as an open redirect; a11y-reviewer for T5,
T6, T8 and T9's visible changes.

## Not in this epic

Cutting a student's own preview streams; the Public Suffix List and a
domain per workspace; relaying every preview stream through Node;
admin-page settings for preview limits; protecting tab bootstraps from
service workers; HMR from another port's preview host; automating
Cloudflare cache rules.
