/**
 * What a chat tab keeps between hosts, one set of files per tab in a
 * private directory of the student's home (SPEC.md §10.8): the Claude
 * session or Codex thread it runs, its state across agent swaps, a swap
 * prepared for the next host, and the automatic handoff's state. Kept in
 * the home so it survives a workspace restart, and a chain of resumes
 * keeps one session. It holds the student's conversation, so nothing here
 * is logged (ADR 0012).
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	ChatCacheFigures,
	ChatGrowthCounts,
	CodingAgent,
	HandoffNoteHash,
	HandoffNotePath,
	TerminalId,
} from "@portikus/contracts";
import { z } from "zod";
import type { ChatEventBody } from "./agent.js";
import { HandoffSegment } from "./handoff.js";

/** The directory of every chat tab's records. */
export function chatSessionsDir(homeDir: string): string {
	return join(homeDir, ".local", "state", "portikus", "chat-sessions");
}

async function readRecord(dir: string, tabId: string): Promise<string | null> {
	const text = await readFile(join(dir, tabId), "utf8").catch(() => null);
	const parsed = TerminalId.safeParse(text?.trim());
	return parsed.success ? parsed.data : null;
}

/** The session or thread a chat tab's running agent has recorded, if any. */
export function readChatSession(
	homeDir: string,
	tabId: string,
): Promise<string | null> {
	return readRecord(chatSessionsDir(homeDir), TerminalId.parse(tabId));
}

/**
 * The session a chat tab runs, recorded under its own id: the session of
 * the ended tab it resumes, or else the session already recorded for this
 * tab, each falling back to that tab's own id when it has no record.
 */
export async function recordChatSession(
	homeDir: string,
	tabId: string,
	resumeOf?: string,
): Promise<string> {
	const tab = TerminalId.parse(tabId);
	const old = resumeOf === undefined ? undefined : TerminalId.parse(resumeOf);
	const dir = chatSessionsDir(homeDir);
	// A restarted tab keeps the session it had moved to, such as after /clear.
	const from = old ?? tab;
	const sessionId = (await readRecord(dir, from)) ?? from;
	await writeChatSession(homeDir, tab, sessionId);
	// The resumed conversation keeps the ended tab's context figures and timer state.
	if (old !== undefined && old !== tab && !(await readAutoHandoff(homeDir, tab))) {
		const record = await readAutoHandoff(homeDir, old);
		if (record) await writeAutoHandoff(homeDir, tab, record);
	}
	return sessionId;
}

/** Write `text` to `path` in the private `dir` whole: readers see the old file or the new one. */
async function writePrivate(dir: string, path: string, text: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	const temp = `${path}.${randomUUID()}.tmp`;
	await writeFile(temp, text, { mode: 0o600 });
	await rename(temp, path);
}

/** Record that a chat tab now runs this session, replacing what it ran before. */
export async function writeChatSession(
	homeDir: string,
	tabId: string,
	sessionId: string,
): Promise<void> {
	const tab = TerminalId.parse(tabId);
	const session = TerminalId.parse(sessionId);
	const dir = chatSessionsDir(homeDir);
	await writePrivate(dir, join(dir, tab), session);
}

/**
 * A writer for one chat tab's session record that runs one write at a time,
 * so the record ends at the newest session even when an earlier write is
 * slow. A failed write rejects its own promise and never blocks the next.
 */
export function chatSessionWriter(
	homeDir: string,
	tabId: string,
): (sessionId: string) => Promise<void> {
	let last: Promise<void> = Promise.resolve();
	return (sessionId) => {
		const written = last.then(() => writeChatSession(homeDir, tabId, sessionId));
		last = written.catch(() => undefined);
		return written;
	};
}

/**
 * A fresh start's divider as kept in `earlier`. Its path is read again by a
 * resend, so a planted one is dropped on load (SPEC.md §24).
 */
const StoredFreshDivider = z.object({
	type: z.literal("handoff.fresh"),
	id: z.uuid(),
	path: HandoffNotePath,
	hash: HandoffNoteHash.optional(),
	failed: z.literal(true).optional(),
});

/** What the chat shows before the running agent's part; a malformed divider is left out. */
const EarlierEvents = z.array(z.looseObject({ type: z.string() })).transform((events) =>
	events.flatMap((event) => {
		if (event.type !== "handoff.fresh") return [event];
		const divider = StoredFreshDivider.safeParse(event);
		return divider.success ? [divider.data] : [];
	}),
);

/**
 * A chat's state across agent swaps, beside its session record (SPEC.md
 * §10.8). Absent until the first swap. It holds the student's conversation,
 * so it stays in this private directory and is never logged (ADR 0012).
 */
export const ChatSwapState = z.object({
	/** Claude's own session, kept while Codex runs; Codex always starts a fresh thread. */
	sessions: z.object({ claude: TerminalId.optional() }),
	/** What the chat shows before the running agent's part, ending in a divider. */
	earlier: EarlierEvents,
	/** Older turns than `earlier` holds exist. */
	truncated: z.boolean(),
	/** Each finished stretch of the conversation, oldest first, for the next handoff. */
	log: z.array(HandoffSegment),
	/** The handoff the running agent was given, and how many turns it left out. */
	handoff: z
		.object({
			id: z.uuid(),
			from: CodingAgent,
			droppedTurns: z.number().int().nonnegative(),
		})
		.nullable(),
});
export type ChatSwapState = Omit<z.infer<typeof ChatSwapState>, "earlier"> & {
	earlier: ChatEventBody[];
};

/** A swap the running host has prepared and the next host takes up. */
const PendingSwitch = z.object({ to: CodingAgent, state: ChatSwapState });

const swapFile = (dir: string, tab: string) => join(dir, `${tab}.swap.json`);
const switchFile = (dir: string, tab: string) => join(dir, `${tab}.switch.json`);

async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
	const text = await readFile(path, "utf8").catch(() => null);
	if (text === null) return null;
	try {
		const parsed = schema.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** The tab's swap state, or null when it never swapped or the file is unreadable. */
export async function readSwapState(
	homeDir: string,
	tabId: string,
): Promise<ChatSwapState | null> {
	const tab = TerminalId.parse(tabId);
	return readJson(
		swapFile(chatSessionsDir(homeDir), tab),
		ChatSwapState,
	) as Promise<ChatSwapState | null>;
}

/** Save the tab's swap state; null forgets it, as /clear does. */
export async function writeSwapState(
	homeDir: string,
	tabId: string,
	state: ChatSwapState | null,
): Promise<void> {
	const tab = TerminalId.parse(tabId);
	const dir = chatSessionsDir(homeDir);
	if (state === null) {
		await unlink(swapFile(dir, tab)).catch(() => undefined);
		return;
	}
	await writePrivate(dir, swapFile(dir, tab), JSON.stringify(state));
}

/** Leave a prepared swap for the host that starts next with `to`. */
export async function writePendingSwitch(
	homeDir: string,
	tabId: string,
	to: CodingAgent,
	state: ChatSwapState,
): Promise<void> {
	const tab = TerminalId.parse(tabId);
	const dir = chatSessionsDir(homeDir);
	await writePrivate(dir, switchFile(dir, tab), JSON.stringify({ to, state }));
}

/** Forget a prepared swap that no host took up. */
export async function dropPendingSwitch(homeDir: string, tabId: string): Promise<void> {
	const tab = TerminalId.parse(tabId);
	await unlink(switchFile(chatSessionsDir(homeDir), tab)).catch(() => undefined);
}

/**
 * Start a chat host for `agent`: take up a swap prepared for it, making
 * its state the tab's and pointing the session record at this agent's own
 * session, or drop one prepared for the other agent, which never started.
 * Returns the state and whether this start is the swap. A resumed tab
 * carries the ended tab's swap state over.
 */
export async function takeSwapState(
	homeDir: string,
	tabId: string,
	agent: CodingAgent,
	resumeOf?: string,
): Promise<{ state: ChatSwapState | null; switched: boolean }> {
	const tab = TerminalId.parse(tabId);
	const dir = chatSessionsDir(homeDir);
	const pending = await readJson(switchFile(dir, tab), PendingSwitch);
	await dropPendingSwitch(homeDir, tab);
	if (pending && pending.to === agent) {
		const state = pending.state as ChatSwapState;
		await writeSwapState(homeDir, tab, state);
		// Codex starts a fresh thread with the conversation (the tab id in the
		// record means no thread yet). Claude resumes its own session, or with
		// none recorded starts a new one: the tab id may name the session a
		// reset under Codex left behind, which must not come back (SPEC.md §10.2).
		const session = agent === "claude" ? (state.sessions.claude ?? randomUUID()) : tab;
		await writeChatSession(homeDir, tab, session);
		return { state, switched: true };
	}
	if (resumeOf !== undefined) {
		const state = await readSwapState(homeDir, resumeOf);
		if (state) await writeSwapState(homeDir, tab, state);
		return { state, switched: false };
	}
	return { state: await readSwapState(homeDir, tab), switched: false };
}

/** Most notices kept for replay; older ones drop out of the reload. */
export const MAX_AUTO_NOTICES = 20;

/**
 * The automatic handoff's state (SPEC.md §10.8): whether a note was written
 * in this idle period, the cache figures and conversation growth the timer
 * needs after a restart, and the notices to replay, each placed after the
 * message that asked for its note. A notice keeps its note's path and hash,
 * never its text. It stays in this private directory and is never logged
 * (ADR 0012).
 */
export const AutoHandoffRecord = z.object({
	written: z.boolean(),
	/** The latest context figures, whose cache the timer aims at. */
	figures: z
		.object({
			usedTokens: z.number().int().nonnegative(),
			windowTokens: z.number().int().positive().nullable(),
			cache: ChatCacheFigures.nullable(),
			model: z.string().optional(),
		})
		.nullable(),
	/** How the conversation has grown since it began; a file from before this was kept has none. */
	growth: ChatGrowthCounts.extend({
		// Older files have no warm-up: 0 means none recorded yet.
		firstMessageTokens: z.number().int().nonnegative().default(0),
		firstMessageRequests: z.number().int().nonnegative().default(0),
		doneMessages: z.number().int().nonnegative().default(0),
		doneTokens: z.number().int().nonnegative().default(0),
		doneRequests: z.number().int().nonnegative().default(0),
	}).optional(),
	notices: z
		.array(
			z.object({
				id: z.uuid(),
				path: HandoffNotePath,
				hash: HandoffNoteHash,
				/** The id of the message that asked for the note; null when it was not seen. */
				after: z.string().nullable(),
			}),
		)
		.max(MAX_AUTO_NOTICES),
});
export type AutoHandoffRecord = z.infer<typeof AutoHandoffRecord>;

const autoFile = (dir: string, tab: string) => join(dir, `${tab}.auto-handoff.json`);

/** The context figures an earlier host of this tab saved, for the meter on resume; null when none. */
export async function readSavedFigures(
	homeDir: string,
	tabId: string,
): Promise<AutoHandoffRecord["figures"]> {
	return (await readAutoHandoff(homeDir, tabId))?.figures ?? null;
}

/** The tab's automatic handoff state, or null when it has none or it is unreadable. */
export function readAutoHandoff(
	homeDir: string,
	tabId: string,
): Promise<AutoHandoffRecord | null> {
	const tab = TerminalId.parse(tabId);
	return readJson(autoFile(chatSessionsDir(homeDir), tab), AutoHandoffRecord);
}

/** Save the tab's automatic handoff state; null forgets it, as a new conversation does. */
export async function writeAutoHandoff(
	homeDir: string,
	tabId: string,
	record: AutoHandoffRecord | null,
): Promise<void> {
	const tab = TerminalId.parse(tabId);
	const dir = chatSessionsDir(homeDir);
	if (record === null) {
		await unlink(autoFile(dir, tab)).catch(() => undefined);
		return;
	}
	await writePrivate(dir, autoFile(dir, tab), JSON.stringify(record));
}
