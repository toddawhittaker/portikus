import {
	type AuditExportRequest,
	EndSessionsResponse,
	IncidentSettings,
	type StepUpPurpose,
} from "@portikus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiError, request, sendJson, toApiError } from "../../api/request.js";
import { downloadBlob } from "../../common/download.js";
import { confirmFirst } from "../../step-up/stepUpStatus.js";
import type { AuditFilters } from "../audit/queries.js";

const incidentKey = ["admin", "incident"] as const;

/** Where the audit hold and staff-only switches stand (SPEC.md section 20.1). */
export function useIncidentSettings() {
	return useQuery({
		queryKey: incidentKey,
		queryFn: () => request(IncidentSettings, "/admin/incident"),
	});
}

/** The two switches, each saved on its own, each behind its own every-time proof. */
export const SWITCHES = {
	auditHold: { url: "/admin/incident/audit-hold", purpose: "audit_hold" },
	staffOnly: { url: "/admin/incident/staff-only", purpose: "staff_only" },
} as const satisfies Record<string, { url: string; purpose: StepUpPurpose }>;

/**
 * Set one switch. The API refuses it until a proof made for its purpose is
 * given; `request` then asks for that proof and sends it once more.
 */
export function useSetIncidentSwitch(which: keyof typeof SWITCHES) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (on: boolean) =>
			sendJson(z.unknown(), SWITCHES[which].url, { on }, "PUT"),
		onSettled: () => {
			void client.invalidateQueries({ queryKey: ["admin"] });
		},
	});
}

/** End every session but the caller's; answers what it ended. */
export function useEndAllSessions() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: () =>
			sendJson(EndSessionsResponse, "/admin/incident/end-sessions", {}, "POST"),
		onSettled: () => {
			void client.invalidateQueries({ queryKey: ["admin"] });
		},
	});
}

/** What an export that broke off, before or while it was read, says; no file is saved. */
export const EXPORT_INCOMPLETE =
	"The export did not complete, so no file was saved. Try again.";

/** The name the file is saved under when the answer names none. */
const FALLBACK_FILE_NAME = "portikus-audit.jsonl";

/** The file name the API gave in `Content-Disposition`. */
export function exportFileName(response: Response): string {
	const header = response.headers.get("content-disposition") ?? "";
	return /filename="([^"/\\]+)"/.exec(header)?.[1] ?? FALLBACK_FILE_NAME;
}

/** The filter as the export takes it: only what is set, without paging. */
export function exportBody(filters: AuditFilters): AuditExportRequest {
	return {
		...(filters.workspace ? { workspace: filters.workspace } : {}),
		...(filters.user ? { user: filters.user } : {}),
		...(filters.action ? { action: filters.action } : {}),
	};
}

/**
 * Save the audit trail that matches `filters` as a JSON Lines file. The proof
 * comes first, every time, and the answer is kept in memory and handed to the
 * browser as a file (SPEC.md section 24.11); nothing keeps a copy.
 */
export function useExportAudit() {
	return useMutation({
		mutationFn: async (filters: AuditFilters): Promise<string> => {
			await confirmFirst("audit_export");
			// A connection that drops, or a stream the server aborts part way, is a
			// failure: a partial file would read as a whole audit trail.
			const response = await fetch("/admin/audit/export", {
				method: "POST",
				credentials: "same-origin",
				cache: "no-store",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(exportBody(filters)),
			}).catch(() => {
				throw new ApiError(502, EXPORT_INCOMPLETE);
			});
			if (!response.ok) throw await toApiError(response);
			const file = await response.blob().catch(() => {
				throw new ApiError(502, EXPORT_INCOMPLETE);
			});
			const name = exportFileName(response);
			downloadBlob(name, file);
			return name;
		},
	});
}
