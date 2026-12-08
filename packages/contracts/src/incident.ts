import { z } from "zod";
import { AuditQuery } from "./admin.js";

/**
 * The incident switches on the Settings tab (SPEC.md sections 5.1, 24.11 and
 * 20.1). All of them are browser only: no API key, MCP tool or assistant tool
 * reaches them, and each asks for its own step-up proof every time (section 5.3).
 */

/** `GET /admin/incident`: where the two switches stand now. */
export const IncidentSettings = z.object({
	/** The daily 365-day audit pruning is paused. */
	auditRetentionHold: z.boolean(),
	/** Only staff may use Portikus; every student route is refused. */
	staffOnly: z.boolean(),
});
export type IncidentSettings = z.infer<typeof IncidentSettings>;

/** The body of `PUT /admin/incident/audit-hold` and `PUT /admin/incident/staff-only`. */
export const IncidentSwitchRequest = z.object({ on: z.boolean() }).strict();
export type IncidentSwitchRequest = z.infer<typeof IncidentSwitchRequest>;

/**
 * The body of `POST /admin/audit/export`: the Audit tab's filter, without
 * paging. The answer is every matching row, newest first, one `AuditEvent` per
 * line (JSON Lines).
 */
export const AuditExportRequest = AuditQuery.omit({ before: true }).strict();
export type AuditExportRequest = z.infer<typeof AuditExportRequest>;

/** The media type of the audit export. */
export const AUDIT_EXPORT_CONTENT_TYPE = "application/x-ndjson";

/** What `POST /admin/incident/end-sessions` ended: every one but the caller's. */
export const EndSessionsResponse = z.object({
	sessions: z.number().int().nonnegative(),
	previewSessions: z.number().int().nonnegative(),
});
export type EndSessionsResponse = z.infer<typeof EndSessionsResponse>;
