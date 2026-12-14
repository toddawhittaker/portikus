/**
 * The access class of every route the API registers (SPEC.md sections
 * 5, 20.2, and 24). The catalog and the MCP server read it at run time, so it
 * must not live under `security/`, which the package leaves out.
 * `security/authz-matrix.test.ts` fails when a registered route is missing
 * here, or when an entry here names a route that no longer exists.
 *
 * Keys are `"<METHOD> <url pattern>"`, exactly as Fastify registers them,
 * including the automatic HEAD twin of every GET.
 */

import type { StepUpNeed, StepUpPurpose } from "@portikus/contracts";

export type AccessClass =
	/** Anyone, signed in or not. */
	| "public"
	/** Any signed-in user, acting only on their own account. */
	| "self"
	/** Only the workspace's owner; everyone else gets 404. */
	| "owner"
	/** The owner or an administrator; other students get 404. */
	| "owner-or-admin"
	/** Administrators only; students and instructors get 403. */
	| "admin"
	/** Administrators and instructors, acting on their own account; students get 403. */
	| "staff"
	/** A course's instructors; everyone else sees no course, or a 404. */
	| "course-instructor"
	/** Preview host paths: only a preview session counts, never a main cookie. */
	| "preview-edge"
	/** An administrator's or instructor's API key only; a browser session gets 401. */
	| "api-key";

export type RoutePolicy = {
	access: AccessClass;
	/** A browser socket; `ws-authz-matrix.test.ts` probes its upgrade. */
	websocket?: boolean;
} & (
	| {
			/**
			 * A listed sensitive action (SPEC.md section 5.3): a second-factor
			 * proof made in this session within 30 minutes, checked by the
			 * preHandler `server.ts` adds after the route's own.
			 */
			stepUp?: "window";
	  }
	| {
			/** A proof made for this purpose just before, used up by the action. */
			stepUp: "every_time";
			stepUpPurpose: StepUpPurpose;
	  }
);

/** What a route's policy asks of the session's step-up proof, or null for nothing. */
export function stepUpNeedOf(policy: RoutePolicy | undefined): StepUpNeed | null {
	if (policy?.stepUp === "window") return { kind: "window" };
	if (policy?.stepUp === "every_time") {
		return { kind: "every_time", purpose: policy.stepUpPurpose };
	}
	return null;
}

const stepUpWindow = { stepUp: "window" } as const;
const adminStepUp: RoutePolicy = { access: "admin", ...stepUpWindow };
const selfStepUp: RoutePolicy = { access: "self", ...stepUpWindow };

const owner: RoutePolicy = { access: "owner" };
const ownerSocket: RoutePolicy = { access: "owner", websocket: true };

export const ROUTE_POLICY: Record<string, RoutePolicy> = {
	"GET /health": { access: "public" },
	// Only the GET is exempt from sign-in; hardening.test.ts pins that.
	"HEAD /health": { access: "self" },
	"GET /auth/login": { access: "public" },
	"HEAD /auth/login": { access: "public" },
	"GET /auth/callback": { access: "public" },
	"HEAD /auth/callback": { access: "public" },
	// Every /auth/ route is exempt; signing out with no session is a harmless
	// redirect, and the CSRF check still applies.
	"POST /auth/logout": { access: "public" },
	// Forgotten password by email; a single-use emailed token authorizes the completion (SPEC.md 5.3).
	"POST /auth/password-reset": { access: "public" },
	"POST /auth/password-reset/complete": { access: "public" },
	// Loopback only; Caddy asks it before each Dex sign-in page.
	"GET /edge/signin-throttle": { access: "public" },
	"HEAD /edge/signin-throttle": { access: "public" },
	// Loopback only; Caddy hands it Dex's password posts (SPEC.md 24.13).
	"POST /dex/auth/*": { access: "public" },
	// Loopback only; Caddy's on-demand TLS asks it (SPEC.md 20.1).
	"GET /edge/certificate-ask": { access: "public" },
	"HEAD /edge/certificate-ask": { access: "public" },
	// Answers only a live pre-flight nonce, which only an administrator's pre-flight makes.
	"GET /.well-known/portikus-preflight/:nonce": { access: "public" },
	"HEAD /.well-known/portikus-preflight/:nonce": { access: "public" },

	// LTI 1.3 login and launch; the two POSTs are CSRF-exempt
	// (ADR 0025). With no platforms file every one answers 404.
	"GET /lti/login": { access: "public" },
	"HEAD /lti/login": { access: "public" },
	"POST /lti/login": { access: "public" },
	"POST /lti/launch": { access: "public" },
	// The Deep Linking picker's submit; its single-use handle is the
	// authorization, and it starts no session (ADR 0058).
	"POST /lti/deep-link": { access: "public" },
	"GET /lti/jwks": { access: "public" },
	"HEAD /lti/jwks": { access: "public" },

	"GET /auth/me": { access: "self" },
	"HEAD /auth/me": { access: "self" },
	"GET /me/settings": { access: "self" },
	"HEAD /me/settings": { access: "self" },
	"PUT /me/settings": { access: "self" },
	"GET /me/profile": { access: "self" },
	"HEAD /me/profile": { access: "self" },
	"PUT /me/profile": { access: "self" },
	"GET /me/picture": { access: "self" },
	"HEAD /me/picture": { access: "self" },
	"PUT /me/picture": { access: "self" },
	"DELETE /me/picture": { access: "self" },
	// Every notification query is scoped to the caller (ADR 0033).
	"GET /me/notifications": { access: "self" },
	"HEAD /me/notifications": { access: "self" },
	"POST /me/notifications": { access: "self" },
	"DELETE /me/notifications": { access: "self" },
	"PATCH /me/notifications/:id": { access: "self" },
	"POST /me/notifications/read-all": { access: "self" },
	"POST /workspaces": { access: "self" },
	// Account linking (ADR 0026); each checks its own state.
	"GET /me/links": { access: "self" },
	"HEAD /me/links": { access: "self" },
	"POST /me/links/start": { access: "self" },
	"GET /me/links/pending": { access: "self" },
	"HEAD /me/links/pending": { access: "self" },
	"POST /me/links/passkey/start": { access: "self" },
	"POST /me/links/confirm": { access: "self" },
	"POST /me/links/:courseUserId/unlink": { access: "self" },
	// Settings, Password (SPEC.md section 5.3); 404 without Dex's gRPC API.
	"POST /me/password": { access: "self" },
	// The acceptable-use gate's own routes (SPEC.md section 5.1).
	"GET /me/acceptable-use": { access: "self" },
	"HEAD /me/acceptable-use": { access: "self" },
	"POST /me/acceptable-use": { access: "self" },
	// Two-step sign-in for Dex local passwords (SPEC.md section 24.13).
	"GET /me/second-factor": { access: "self" },
	"HEAD /me/second-factor": { access: "self" },
	// Adding, renaming or removing a factor, or new recovery codes, needs a
	// recent proof from an existing factor; a first enrolment owes none
	// (SPEC.md section 24.13).
	"POST /me/second-factor/totp/start": selfStepUp,
	"POST /me/second-factor/totp": selfStepUp,
	"POST /me/second-factor/verify": { access: "self" },
	"POST /me/second-factor/webauthn/start": selfStepUp,
	"POST /me/second-factor/webauthn": selfStepUp,
	"POST /me/second-factor/webauthn/verify/start": { access: "self" },
	"POST /me/second-factor/webauthn/verify": { access: "self" },
	"POST /me/second-factor/recovery-codes": selfStepUp,
	// The step-up proof for sensitive actions (SPEC.md section 5.3).
	"GET /me/step-up": { access: "self" },
	"HEAD /me/step-up": { access: "self" },
	"POST /me/step-up": { access: "self" },
	"POST /me/step-up/passkey/start": { access: "self" },
	"PATCH /me/second-factor/:id": selfStepUp,
	"DELETE /me/second-factor/:id": selfStepUp,

	// API keys (SPEC.md section 24.13): the owner's own, in a signed-in browser.
	"GET /me/api-keys": { access: "staff" },
	"HEAD /me/api-keys": { access: "staff" },
	// Create and rotate check the step-up in the handler, which also takes a code in the body.
	"POST /me/api-keys": { access: "staff" },
	"POST /me/api-keys/passkey/start": { access: "staff" },
	"POST /me/api-keys/:id/renew": { access: "staff", ...stepUpWindow },
	"POST /me/api-keys/:id/rotate": { access: "staff" },
	"POST /me/api-keys/:id/revoke": { access: "staff" },
	"GET /me/api-keys/:id/staff-changes": { access: "staff" },
	"HEAD /me/api-keys/:id/staff-changes": { access: "staff" },
	// The MCP server signs in by key alone (SPEC.md section 24.8).
	"GET /mcp": { access: "api-key" },
	"POST /mcp": { access: "api-key" },
	// A key, or a signed-in administrator or instructor (SPEC.md section 27).
	"GET /openapi.json": { access: "staff" },
	"HEAD /openapi.json": { access: "staff" },
	"GET /admin/api-keys": { access: "admin" },
	"HEAD /admin/api-keys": { access: "admin" },
	"GET /admin/api-keys/staff-changes": { access: "admin" },
	"HEAD /admin/api-keys/staff-changes": { access: "admin" },
	"POST /admin/api-keys/:id/expire": { access: "admin" },
	"POST /admin/api-keys/:id/revoke": { access: "admin" },
	"POST /admin/users/:id/api-keys/expire": { access: "admin" },
	"POST /admin/users/:id/api-keys/revoke": { access: "admin" },
	"POST /admin/api-keys/expire-all": { access: "admin" },
	"POST /admin/api-keys/revoke-all": { access: "admin" },

	"GET /workspaces/:id": { access: "owner-or-admin" },
	"HEAD /workspaces/:id": { access: "owner-or-admin" },
	"POST /workspaces/:id/start": { access: "owner-or-admin" },
	"POST /workspaces/:id/stop": { access: "owner-or-admin" },
	"POST /workspaces/:id/restart": { access: "owner-or-admin" },
	"PUT /workspaces/:id/keep-running": owner,
	"DELETE /workspaces/:id/keep-running": owner,
	"GET /workspaces/:id/ws": { access: "owner-or-admin", websocket: true },

	"GET /workspaces/:id/usage": owner,
	"HEAD /workspaces/:id/usage": owner,
	"GET /workspaces/:id/agent-meter": owner,
	"HEAD /workspaces/:id/agent-meter": owner,
	"GET /workspaces/:id/listening": owner,
	"HEAD /workspaces/:id/listening": owner,
	"POST /workspaces/:id/listening/:port/stop": owner,
	"POST /workspaces/:id/processes/:pid/stop": owner,
	"POST /workspaces/:id/processes/:pid/stop-tree": owner,
	"POST /workspaces/:id/processes/:pid/lower-priority": owner,
	"POST /workspaces/:id/preview-grants": owner,
	"GET /workspaces/:id/preview/embeddable": owner,
	"HEAD /workspaces/:id/preview/embeddable": owner,
	"POST /workspaces/:id/preview/reset": owner,

	"GET /workspaces/:id/terminals": owner,
	"HEAD /workspaces/:id/terminals": owner,
	"POST /workspaces/:id/terminals": owner,
	"PATCH /workspaces/:id/terminals/:tid": owner,
	"DELETE /workspaces/:id/terminals/:tid": owner,
	"POST /workspaces/:id/terminals/:tid/question": owner,
	"GET /workspaces/:id/terminals/:tid/ws": ownerSocket,
	"GET /workspaces/:id/terminals/:tid/chat": ownerSocket,

	"GET /workspaces/:id/projects": owner,
	"HEAD /workspaces/:id/projects": owner,
	"GET /workspaces/:id/projects/templates": owner,
	"HEAD /workspaces/:id/projects/templates": owner,
	"POST /workspaces/:id/projects": owner,
	"POST /workspaces/:id/projects/starter": owner,
	"GET /workspaces/:id/project-operation": owner,
	"HEAD /workspaces/:id/project-operation": owner,
	"PATCH /workspaces/:id/projects/:pid": owner,
	"DELETE /workspaces/:id/projects/:pid": owner,
	"POST /workspaces/:id/projects/:pid/duplicate": owner,
	"POST /workspaces/:id/projects/:pid/git-init": owner,
	"GET /workspaces/:id/projects/:pid/download": owner,
	"HEAD /workspaces/:id/projects/:pid/download": owner,
	"GET /workspaces/:id/projects/:pid/layout": owner,
	"HEAD /workspaces/:id/projects/:pid/layout": owner,
	"PUT /workspaces/:id/projects/:pid/layout": owner,
	"GET /workspaces/:id/projects/:pid/chat-settings": owner,
	"HEAD /workspaces/:id/projects/:pid/chat-settings": owner,
	"PUT /workspaces/:id/projects/:pid/chat-settings": owner,
	"GET /workspaces/:id/projects/:pid/events": ownerSocket,
	// Owner only, with no administrator, instructor, share or live-help way in (SPEC.md §13.6).
	"GET /workspaces/:id/projects/:pid/language-servers/:server": ownerSocket,
	"GET /workspaces/:id/projects/:pid/share": owner,
	"HEAD /workspaces/:id/projects/:pid/share": owner,
	"POST /workspaces/:id/projects/:pid/share": owner,
	"POST /workspaces/:id/projects/:pid/share/stop": owner,

	"GET /workspaces/:id/projects/:pid/tree": owner,
	"HEAD /workspaces/:id/projects/:pid/tree": owner,
	"GET /workspaces/:id/projects/:pid/file": owner,
	"HEAD /workspaces/:id/projects/:pid/file": owner,
	"GET /workspaces/:id/projects/:pid/image": owner,
	"HEAD /workspaces/:id/projects/:pid/image": owner,
	"PUT /workspaces/:id/projects/:pid/file": owner,
	"DELETE /workspaces/:id/projects/:pid/file": owner,
	"POST /workspaces/:id/projects/:pid/mkdir": owner,
	"POST /workspaces/:id/projects/:pid/move": owner,
	"POST /workspaces/:id/projects/:pid/extract": owner,
	"GET /workspaces/:id/projects/:pid/extract/progress": owner,
	"HEAD /workspaces/:id/projects/:pid/extract/progress": owner,

	"GET /workspaces/:id/projects/:pid/git/status": owner,
	"HEAD /workspaces/:id/projects/:pid/git/status": owner,
	"GET /workspaces/:id/projects/:pid/git/diff": owner,
	"HEAD /workspaces/:id/projects/:pid/git/diff": owner,
	"GET /workspaces/:id/projects/:pid/baseline-status": owner,
	"HEAD /workspaces/:id/projects/:pid/baseline-status": owner,
	"GET /workspaces/:id/projects/:pid/baseline-diff": owner,
	"HEAD /workspaces/:id/projects/:pid/baseline-diff": owner,
	"GET /workspaces/:id/projects/:pid/search": owner,
	"HEAD /workspaces/:id/projects/:pid/search": owner,
	"POST /workspaces/:id/projects/:pid/file-search": owner,

	"GET /workspaces/:id/projects/:pid/checks": owner,
	"HEAD /workspaces/:id/projects/:pid/checks": owner,
	"POST /workspaces/:id/projects/:pid/checks/:checkId/runs": owner,
	"DELETE /workspaces/:id/projects/:pid/checks/:checkId/runs/current": owner,
	"GET /workspaces/:id/projects/:pid/checks/:checkId/runs/current": ownerSocket,
	"GET /workspaces/:id/projects/:pid/checks/:checkId/history": owner,
	"HEAD /workspaces/:id/projects/:pid/checks/:checkId/history": owner,
	"GET /workspaces/:id/projects/:pid/checks/:checkId/history/:runId/output": owner,
	"HEAD /workspaces/:id/projects/:pid/checks/:checkId/history/:runId/output": owner,

	"GET /workspaces/:id/projects/:pid/recovery-points": owner,
	"HEAD /workspaces/:id/projects/:pid/recovery-points": owner,
	"POST /workspaces/:id/projects/:pid/recovery-points": owner,
	"POST /workspaces/:id/projects/:pid/recovery-points/:rpid/restore": owner,
	"GET /workspaces/:id/projects/:pid/recovery-points/:rpid/diff": owner,
	"HEAD /workspaces/:id/projects/:pid/recovery-points/:rpid/diff": owner,
	"GET /workspaces/:id/projects/:pid/recovery-asides": owner,
	"HEAD /workspaces/:id/projects/:pid/recovery-asides": owner,
	"DELETE /workspaces/:id/projects/:pid/recovery-asides/:rpid": owner,
	"POST /workspaces/:id/reset-docker": { access: "owner-or-admin" },

	"GET /courses": { access: "course-instructor" },
	"HEAD /courses": { access: "course-instructor" },
	"GET /courses/:courseId/members": { access: "course-instructor" },
	"HEAD /courses/:courseId/members": { access: "course-instructor" },
	"POST /courses/:courseId/members/:userId/remove": { access: "course-instructor" },
	"POST /courses/:courseId/members/:userId/lift": { access: "course-instructor" },
	"POST /courses/:courseId/close": { access: "course-instructor" },
	"POST /courses/:courseId/reopen": { access: "course-instructor" },
	"PUT /courses/:courseId/profile": { access: "course-instructor" },
	"POST /courses/:courseId/roster/sync": { access: "course-instructor" },
	// A student's shared project, read-only (ADR 0057); only the reads below exist.
	// Live help (ADR 0063): the student's routes, then the helper's.
	"GET /workspaces/:id/live-help": owner,
	"HEAD /workspaces/:id/live-help": owner,
	"POST /workspaces/:id/projects/:pid/live-help": owner,
	"POST /workspaces/:id/live-help/typing": owner,
	"POST /workspaces/:id/live-help/stop": owner,
	"GET /courses/:courseId/live-help": { access: "course-instructor" },
	"HEAD /courses/:courseId/live-help": { access: "course-instructor" },
	"GET /courses/:courseId/live-help/:sid": { access: "course-instructor" },
	"HEAD /courses/:courseId/live-help/:sid": { access: "course-instructor" },
	"POST /courses/:courseId/live-help/:sid/leave": { access: "course-instructor" },
	"GET /courses/:courseId/live-help/:sid/listening": { access: "course-instructor" },
	"HEAD /courses/:courseId/live-help/:sid/listening": { access: "course-instructor" },
	"POST /courses/:courseId/live-help/:sid/preview-grants": {
		access: "course-instructor",
	},
	"GET /courses/:courseId/live-help/:sid/terminals/:tid/ws": {
		access: "course-instructor",
		websocket: true,
	},
	"GET /courses/:courseId/shares": { access: "course-instructor" },
	"HEAD /courses/:courseId/shares": { access: "course-instructor" },
	"GET /courses/:courseId/shares/:projectId/tree": { access: "course-instructor" },
	"HEAD /courses/:courseId/shares/:projectId/tree": { access: "course-instructor" },
	"GET /courses/:courseId/shares/:projectId/file": { access: "course-instructor" },
	"HEAD /courses/:courseId/shares/:projectId/file": { access: "course-instructor" },
	"GET /courses/:courseId/shares/:projectId/git/status": {
		access: "course-instructor",
	},
	"HEAD /courses/:courseId/shares/:projectId/git/status": {
		access: "course-instructor",
	},
	"GET /courses/:courseId/shares/:projectId/git/diff": { access: "course-instructor" },
	"HEAD /courses/:courseId/shares/:projectId/git/diff": { access: "course-instructor" },
	"GET /courses/:courseId/shares/:projectId/checks": { access: "course-instructor" },
	"HEAD /courses/:courseId/shares/:projectId/checks": { access: "course-instructor" },
	"GET /courses/:courseId/agent-usage": { access: "course-instructor" },
	"HEAD /courses/:courseId/agent-usage": { access: "course-instructor" },
	"GET /courses/:courseId/stuck": { access: "course-instructor" },
	"HEAD /courses/:courseId/stuck": { access: "course-instructor" },
	"GET /admin/agent-usage": { access: "admin" },
	"HEAD /admin/agent-usage": { access: "admin" },

	"GET /admin/workspaces": { access: "admin" },
	// Root shells (ADR 0051); the socket has no HEAD twin.
	"GET /admin/root-shell": { access: "admin" },
	"HEAD /admin/root-shell": { access: "admin" },
	"GET /admin/root-shell/ws": {
		access: "admin",
		websocket: true,
		stepUp: "every_time",
		stepUpPurpose: "root_shell",
	},
	"HEAD /admin/workspaces": { access: "admin" },
	"GET /admin/settings": { access: "admin" },
	"HEAD /admin/settings": { access: "admin" },
	"PUT /admin/settings": { access: "admin" },
	"GET /admin/users": { access: "admin" },
	"HEAD /admin/users": { access: "admin" },
	"PUT /admin/users/:id/settings": { access: "admin" },
	"PUT /admin/users/:id/retention-hold": { access: "admin" },
	"POST /admin/users/:id/disable": { access: "admin" },
	"POST /admin/users/:id/remove": { access: "admin" },
	// Re-enabling a staff account checks the step-up in the route.
	"POST /admin/users/:id/enable": { access: "admin" },
	"POST /admin/users/:id/promote": adminStepUp,
	"POST /admin/users/:id/demote": { access: "admin" },
	"POST /admin/users/:id/make-instructor": adminStepUp,
	"POST /admin/users/:id/remove-instructor": { access: "admin" },
	"GET /admin/users/:id/links": { access: "admin" },
	"HEAD /admin/users/:id/links": { access: "admin" },
	"POST /admin/users/:id/links": adminStepUp,
	"DELETE /admin/users/:id/links/:courseUserId": adminStepUp,
	// Creating a staff account checks the step-up in the route.
	"POST /admin/dex-users": { access: "admin" },
	"POST /admin/dex-users/:id/reset-password": adminStepUp,
	"POST /admin/dex-users/:id/reset-second-factor": adminStepUp,
	"POST /admin/dex-users/:id/remove": { access: "admin" },
	"POST /admin/dex-users/:id/send-reset-link": adminStepUp,
	"PATCH /admin/dex-users/:id": adminStepUp,
	"GET /admin/signin": { access: "admin" },
	"HEAD /admin/signin": { access: "admin" },
	"POST /admin/signin": adminStepUp,
	"POST /admin/signin/keep": adminStepUp,
	"POST /admin/signin/rollback": adminStepUp,
	"POST /admin/signin/ldap-carry-over": adminStepUp,
	"POST /admin/signin/test": { access: "admin" },
	"GET /admin/invitations": { access: "admin" },
	"HEAD /admin/invitations": { access: "admin" },
	// A staff invitation checks the step-up in the route; so does an import with staff rows.
	"POST /admin/invitations": { access: "admin" },
	"POST /admin/invitations/:id/revoke": { access: "admin" },
	"POST /admin/invitations/:id/send": { access: "admin" },
	"POST /admin/accounts/import/preview": { access: "admin" },
	"POST /admin/accounts/import": { access: "admin" },
	"GET /admin/workspaces/:id": { access: "admin" },
	"HEAD /admin/workspaces/:id": { access: "admin" },
	"POST /admin/workspaces/:id/archive": { access: "admin" },
	"POST /admin/workspaces/:id/unarchive": { access: "admin" },
	"PUT /admin/workspaces/:id/quota": { access: "admin" },
	"PUT /admin/workspaces/:id/guard": { access: "admin" },
	"POST /admin/workspaces/:id/lift-throttle": { access: "admin" },
	"POST /admin/workspaces/:id/lift-network-throttle": { access: "admin" },
	"POST /admin/workspaces/:id/clear-memory-flag": { access: "admin" },
	"POST /admin/workspaces/:id/rebuild": { access: "admin" },
	// Per-workspace limits and re-provision (SPEC.md section 20.1).
	"PUT /admin/workspaces/:id/limits": { access: "admin" },
	"POST /admin/workspaces/:id/reprovision": { access: "admin" },
	// The administrator's process list and stop (ADR 0037).
	"GET /admin/workspaces/:id/processes": { access: "admin" },
	"HEAD /admin/workspaces/:id/processes": { access: "admin" },
	"POST /admin/workspaces/:id/processes/refresh": { access: "admin" },
	"POST /admin/workspaces/:id/processes/:pid/stop": { access: "admin" },
	"GET /admin/workspaces/:id/agent-log": { access: "admin" },
	"HEAD /admin/workspaces/:id/agent-log": { access: "admin" },
	// The workspace egress policy.
	"GET /admin/egress": { access: "admin" },
	"HEAD /admin/egress": { access: "admin" },
	"PUT /admin/egress/mode": { access: "admin" },
	"PUT /admin/egress/presets": { access: "admin" },
	"PUT /admin/egress/ports": { access: "admin" },
	"POST /admin/egress/entries": { access: "admin" },
	"PUT /admin/egress/entries/:id": { access: "admin" },
	"DELETE /admin/egress/entries/:id": { access: "admin" },
	"POST /admin/egress/blocked-sites": { access: "admin" },
	"PUT /admin/egress/blocked-sites/:id": { access: "admin" },
	"DELETE /admin/egress/blocked-sites/:id": { access: "admin" },
	// Page-added proxy hosts and LMS platforms (ADR 0059).
	"GET /admin/proxy-hosts": { access: "admin" },
	"HEAD /admin/proxy-hosts": { access: "admin" },
	"PUT /admin/proxy-hosts": { access: "admin" },
	// The built-in AI's settings, key and notice (SPEC.md section 20.4).
	"GET /admin/ai": { access: "admin" },
	"HEAD /admin/ai": { access: "admin" },
	"PUT /admin/ai": { access: "admin" },
	"POST /admin/ai/notice": { access: "admin" },
	"POST /admin/ai/test": { access: "admin" },
	"GET /admin/ai/models": { access: "admin" },
	"HEAD /admin/ai/models": { access: "admin" },
	// Per-student provider keys (SPEC.md sections 10.6 and 24.8): secrets, so a fresh proof to change.
	"GET /admin/agent-keys": { access: "admin" },
	"HEAD /admin/agent-keys": { access: "admin" },
	"POST /admin/agent-keys/upload": adminStepUp,
	"DELETE /admin/agent-keys/:userId/:provider": adminStepUp,
	"GET /admin/ai-usage": { access: "admin" },
	"HEAD /admin/ai-usage": { access: "admin" },
	// The model price table and its checks (SPEC.md sections 10.8 and 20.4).
	"GET /admin/pricing": { access: "admin" },
	"HEAD /admin/pricing": { access: "admin" },
	"POST /admin/pricing/refresh": { access: "admin" },
	"POST /admin/pricing/proposals/:id/decision": { access: "admin" },
	"POST /admin/pricing/rows": { access: "admin" },
	"PUT /admin/pricing/rows/:id": { access: "admin" },
	"DELETE /admin/pricing/rows/:id": { access: "admin" },
	"GET /pricing": { access: "self" },
	"HEAD /pricing": { access: "self" },
	// The built-in assistant: staff in a signed-in browser, each on their own conversations (SPEC.md section 20.4).
	"GET /assistant/status": { access: "staff" },
	"HEAD /assistant/status": { access: "staff" },
	"POST /assistant/conversations": { access: "staff" },
	"GET /assistant/conversations": { access: "staff" },
	"HEAD /assistant/conversations": { access: "staff" },
	"DELETE /assistant/conversations/:id": { access: "staff" },
	"GET /assistant/conversations/:id/socket": { access: "staff", websocket: true },
	"GET /admin/courses": { access: "admin" },
	"HEAD /admin/courses": { access: "admin" },
	"PUT /admin/courses/:courseId/profile": { access: "admin" },
	"POST /admin/courses/:courseId/close": { access: "admin" },
	"POST /admin/courses/:courseId/reopen": { access: "admin" },
	"GET /admin/courses/:courseId/removals": { access: "admin" },
	"HEAD /admin/courses/:courseId/removals": { access: "admin" },
	"POST /admin/courses/:courseId/members/:userId/lift": { access: "admin" },
	"GET /admin/lms": { access: "admin" },
	"HEAD /admin/lms": { access: "admin" },
	"PUT /admin/lms": adminStepUp,
	"GET /admin/audit": { access: "admin" },
	"HEAD /admin/audit": { access: "admin" },
	// The incident actions (SPEC.md sections 5.3 and 24.11): each takes its own proof every time.
	"GET /admin/incident": { access: "admin" },
	"HEAD /admin/incident": { access: "admin" },
	"POST /admin/audit/export": {
		access: "admin",
		stepUp: "every_time",
		stepUpPurpose: "audit_export",
	},
	"PUT /admin/incident/audit-hold": {
		access: "admin",
		stepUp: "every_time",
		stepUpPurpose: "audit_hold",
	},
	"POST /admin/incident/end-sessions": {
		access: "admin",
		stepUp: "every_time",
		stepUpPurpose: "end_sessions",
	},
	"PUT /admin/incident/staff-only": {
		access: "admin",
		stepUp: "every_time",
		stepUpPurpose: "staff_only",
	},
	"GET /admin/logs": { access: "admin" },
	"HEAD /admin/logs": { access: "admin" },
	"GET /admin/logs/counts": { access: "admin" },
	"HEAD /admin/logs/counts": { access: "admin" },
	"POST /admin/alerts/test": { access: "admin" },
	"POST /admin/alerts/test-site-alert": { access: "admin" },
	"GET /admin/notifications": { access: "admin" },
	"HEAD /admin/notifications": { access: "admin" },
	"PUT /admin/notifications": adminStepUp,
	"GET /admin/health": { access: "admin" },
	"HEAD /admin/health": { access: "admin" },
	"GET /admin/health/series": { access: "admin" },
	"HEAD /admin/health/series": { access: "admin" },
	// Backups from the admin page (SPEC.md section 24.9, ADR 0024).
	"GET /admin/backups": { access: "admin" },
	"HEAD /admin/backups": { access: "admin" },
	"GET /admin/restore-notice": { access: "admin" },
	"HEAD /admin/restore-notice": { access: "admin" },
	"POST /admin/restore-notice/dismiss": { access: "admin" },
	"POST /admin/backups/run": { access: "admin" },
	"DELETE /admin/backups/sets/:stamp": { access: "admin" },
	"DELETE /admin/backups/dumps/:file": { access: "admin" },
	"POST /admin/backups/restores": { access: "admin" },
	"POST /admin/backups/restores/:id/replace-home": { access: "admin" },
	"DELETE /admin/backups/snapshots/:volume/:snapshot": { access: "admin" },
	"DELETE /admin/backups/kept-homes/:volume": { access: "admin" },
	// The server-held backup key on an apt-installed host (ADR 0044).
	"GET /admin/backups/key": { access: "admin" },
	"HEAD /admin/backups/key": { access: "admin" },
	// Replacing the key checks the step-up in the route.
	"POST /admin/backups/key": { access: "admin" },
	"POST /admin/backups/key/download": {
		access: "admin",
		stepUp: "every_time",
		stepUpPurpose: "backup_key_export",
	},
	// The Workspace image section (docs/SPEC.md section 22.4, ADR 0030).
	"GET /admin/image": { access: "admin" },
	"HEAD /admin/image": { access: "admin" },
	"GET /admin/image/diff": { access: "admin" },
	"HEAD /admin/image/diff": { access: "admin" },
	"POST /admin/image/jobs": { access: "admin" },
	"GET /admin/image/jobs/:id": { access: "admin" },
	"HEAD /admin/image/jobs/:id": { access: "admin" },
	"GET /admin/certificate": { access: "admin" },
	"HEAD /admin/certificate": { access: "admin" },
	"GET /admin/certificate/jobs/:id": { access: "admin" },
	"HEAD /admin/certificate/jobs/:id": { access: "admin" },
	"POST /admin/certificate/jobs": { access: "admin" },
	"POST /admin/certificate/preflight": { access: "admin" },
	"GET /admin/certificate/root.crt": { access: "admin" },
	"HEAD /admin/certificate/root.crt": { access: "admin" },
	"GET /admin/address": { access: "admin" },
	"HEAD /admin/address": { access: "admin" },
	"POST /admin/address/plan": { access: "admin" },
	"POST /admin/address/preflight": { access: "admin" },
	"POST /admin/address/apply": { access: "admin" },
	"POST /admin/address/keep": { access: "admin" },
	"POST /admin/address/rollback": { access: "admin" },
	// Shared Docker pull storage.
	"GET /admin/docker": { access: "admin" },
	"HEAD /admin/docker": { access: "admin" },
	"PUT /admin/docker/settings": { access: "admin" },
	"PUT /admin/docker/hub-credential": { access: "admin" },
	"DELETE /admin/docker/hub-credential": { access: "admin" },
	"POST /admin/docker/cache/clear": { access: "admin" },
	"PUT /admin/docker/seed/images": { access: "admin" },
	"POST /admin/docker/seed/jobs": { access: "admin" },
	"POST /admin/docker/seed/match": { access: "admin" },
	"GET /admin/docker/seed/jobs": { access: "admin" },
	"HEAD /admin/docker/seed/jobs": { access: "admin" },
	"GET /admin/docker/usage": { access: "admin" },
	"HEAD /admin/docker/usage": { access: "admin" },
	// The package survey and the student's reinstall note (ADR 0042).
	"GET /admin/packages": { access: "admin" },
	"HEAD /admin/packages": { access: "admin" },
	"GET /workspaces/:id/reinstall-note": owner,
	"HEAD /workspaces/:id/reinstall-note": owner,
	"POST /workspaces/:id/reinstall-note/dismiss": owner,

	"GET /__portikus/bootstrap": { access: "preview-edge" },
	"HEAD /__portikus/bootstrap": { access: "preview-edge" },
	"GET /__portikus/reset": { access: "preview-edge" },
	"HEAD /__portikus/reset": { access: "preview-edge" },
	"GET /__portikus/clear-cookies": { access: "preview-edge" },
	"HEAD /__portikus/clear-cookies": { access: "preview-edge" },
	"GET /preview/authorize": { access: "preview-edge" },
	"HEAD /preview/authorize": { access: "preview-edge" },
};

/** Split a policy key back into its method and URL pattern. */
export function splitKey(key: string): { method: string; url: string } {
	const space = key.indexOf(" ");
	return { method: key.slice(0, space), url: key.slice(space + 1) };
}
