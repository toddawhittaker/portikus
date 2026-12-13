import {
	getSessionInfo,
	getSessionMessages,
	getSubagentMessages,
	listSubagents,
	type Query,
	query,
	renameSession,
	type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { studentEnv } from "../student-env.js";

/** The SDK calls the host makes, so tests can stand in for them. */
export interface ChatSdk {
	query: typeof query;
	sessionExists: (id: string, dir: string) => Promise<boolean>;
	sessionMessages: (id: string, dir: string) => Promise<SessionMessage[]>;
	/** The session's title: the student's own, else Claude Code's summary. */
	sessionTitle: (id: string, dir: string) => Promise<string | null>;
	renameSession: (id: string, title: string, dir: string) => Promise<void>;
	/** The ids of the subagents whose transcripts the session keeps. */
	subagentIds: (id: string, dir: string) => Promise<string[]>;
	subagentMessages: (
		id: string,
		agentId: string,
		dir: string,
		limit?: number,
	) => Promise<SessionMessage[]>;
}

export const realSdk: ChatSdk = {
	// Claude Code and the commands it runs get the student's environment,
	// not the agent's, whatever env a caller passes.
	query: (params) =>
		query({ ...params, options: { ...params.options, env: studentEnv() } }),
	sessionExists: async (id, dir) => (await getSessionInfo(id, { dir })) !== undefined,
	sessionMessages: (id, dir) => getSessionMessages(id, { dir }),
	sessionTitle: async (id, dir) => {
		const info = await getSessionInfo(id, { dir });
		return info?.customTitle || info?.summary || null;
	},
	renameSession: (id, title, dir) => renameSession(id, title, { dir }),
	subagentIds: (id, dir) => listSubagents(id, { dir }),
	subagentMessages: (id, agentId, dir, limit) =>
		getSubagentMessages(id, agentId, limit === undefined ? { dir } : { dir, limit }),
};

/** A side question's answer, as Claude Code gives it. */
interface SideAnswer {
	response: string;
}

/**
 * Asks Claude a side question about the session as it stands, without
 * adding to its transcript, or null when the answer was cut off.
 */
export type SideQuestion = (
	question: string,
	options: { history: { question: string; response: string }[]; signal: AbortSignal },
) => Promise<SideAnswer | null>;

/**
 * The SDK's `Query.askSideQuestion`, which Claude Code's own /btw uses but
 * the SDK does not declare (ADR 0083). Null when this SDK has no such
 * method, so the chat offers no /btw. claude-real.test.ts pins its shape.
 */
export function sideQuestionOf(session: Query): SideQuestion | null {
	const ask = (session as unknown as { askSideQuestion?: unknown }).askSideQuestion;
	if (typeof ask !== "function") return null;
	return async (question, options) => {
		const answer: unknown = await ask.call(session, question, options);
		if (answer === null || answer === undefined) return null;
		const { response } = answer as { response?: unknown };
		if (typeof response !== "string")
			throw new Error("Claude Code gave no side answer.");
		return { response };
	};
}

/**
 * The SDK's `Query.renameSession`, which tells the running Claude Code the
 * student's own title, but which the SDK does not declare. A title only
 * appended to the transcript is not known to the running Claude Code, which
 * keeps appending its own summary; once a turn adds more than the 64 KB that
 * `getSessionInfo` reads from the end, the summary shows through. Null when
 * this SDK has no such method.
 */
export function liveRenameOf(
	session: Query,
): ((title: string, sessionId: string) => Promise<void>) | null {
	// Checked against @anthropic-ai/claude-agent-sdk 0.3.332.
	const rename = (session as unknown as { renameSession?: unknown }).renameSession;
	if (typeof rename !== "function") return null;
	return async (title, sessionId) => {
		await rename.call(session, title, sessionId);
	};
}
