import { z } from "zod";

/**
 * Per-student coding-agent provider keys (SPEC.md sections 10.6 and 24.8). An
 * administrator uploads a CSV of `login,key` pairs for one provider; each key
 * is sealed and never read back. Only its last four characters are shown.
 */

/** The two providers a key can be for. */
export const AgentKeyProvider = z.enum(["anthropic", "openai"]);
export type AgentKeyProvider = z.infer<typeof AgentKeyProvider>;

/** At most this many bytes per upload. */
export const AGENT_KEY_UPLOAD_MAX_BYTES = 64 * 1024;

/** At most this many rows per upload. */
export const AGENT_KEY_UPLOAD_MAX_ROWS = 2000;

/** The upload file's header, in order. */
export const AGENT_KEY_COLUMNS = ["login", "key"] as const;

/** Each launcher's provider and the variable its key travels in (SPEC.md section 10.6). */
export const AGENT_KEY_TARGET = {
	claude: { provider: "anthropic", variable: "ANTHROPIC_API_KEY" },
	codex: { provider: "openai", variable: "OPENAI_API_KEY" },
} as const;

/** One stored key as the admin page lists it. */
export const AgentKeyRow = z.object({
	userId: z.string().uuid(),
	name: z.string(),
	/** The account's email, which a CSV login column may name. */
	email: z.string().nullable(),
	provider: AgentKeyProvider,
	/** The last four characters of the key. */
	keyHint: z.string().length(4),
	issuedAt: z.string().datetime(),
});
export type AgentKeyRow = z.infer<typeof AgentKeyRow>;

/** `GET /admin/agent-keys`. */
export const AgentKeyList = z.object({ keys: z.array(AgentKeyRow) });
export type AgentKeyList = z.infer<typeof AgentKeyList>;

/**
 * The body of `POST /admin/agent-keys/upload`: one provider and the file's
 * text, a `login,key` header and one row for each student.
 */
export const AgentKeyUploadRequest = z
	.object({
		provider: AgentKeyProvider,
		csv: z.string().max(AGENT_KEY_UPLOAD_MAX_BYTES),
	})
	.strict();
export type AgentKeyUploadRequest = z.infer<typeof AgentKeyUploadRequest>;

/** What the upload did with one row; it never carries the key. */
export const AgentKeyUploadRow = z.object({
	/** The record number in the file, counting the header as 1. */
	line: z.number().int().positive(),
	login: z.string(),
	outcome: z.enum(["issued", "replaced", "refused"]),
	/** The last four characters of the stored key; null when refused. */
	keyHint: z.string().length(4).nullable(),
	/** Why the row was refused; null otherwise. */
	reason: z.string().nullable(),
});
export type AgentKeyUploadRow = z.infer<typeof AgentKeyUploadRow>;

export const AgentKeyUploadResult = z.object({ rows: z.array(AgentKeyUploadRow) });
export type AgentKeyUploadResult = z.infer<typeof AgentKeyUploadResult>;
