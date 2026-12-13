import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	type ChatSwapState,
	chatSessionsDir,
	chatSessionWriter,
	readAutoHandoff,
	readChatSession,
	readSwapState,
	recordChatSession,
	takeSwapState,
	writeAutoHandoff,
	writeChatSession,
	writePendingSwitch,
	writeSwapState,
} from "./session-record.js";

// A flag lets one test make the next record write slow without touching the others.
const slow = vi.hoisted(() => ({ next: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...original,
		writeFile: (async (...args: Parameters<typeof original.writeFile>) => {
			const wait = slow.next;
			slow.next = 0;
			if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
			return original.writeFile(...args);
		}) as typeof original.writeFile,
	};
});

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const D = "44444444-4444-4444-8444-444444444444";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "pk-chat-sessions-"));
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

test("a new chat records its own id, in a private directory", async () => {
	expect(await recordChatSession(home, A)).toBe(A);
	expect(await readFile(join(chatSessionsDir(home), A), "utf8")).toBe(A);
	expect((await stat(chatSessionsDir(home))).mode & 0o777).toBe(0o700);
});

test("a session record is private, tightens an open directory, and leaves no temporary file", async () => {
	await mkdir(chatSessionsDir(home), { recursive: true });
	await chmod(chatSessionsDir(home), 0o755);
	await writeChatSession(home, A, B);
	await writeChatSession(home, A, C);
	expect(await readFile(join(chatSessionsDir(home), A), "utf8")).toBe(C);
	expect((await stat(join(chatSessionsDir(home), A))).mode & 0o777).toBe(0o600);
	expect((await stat(chatSessionsDir(home))).mode & 0o777).toBe(0o700);
	expect(await readdir(chatSessionsDir(home))).toEqual([A]);
});

test("a chain of three resumes keeps the first chat's session", async () => {
	await recordChatSession(home, A);
	expect(await recordChatSession(home, B, A)).toBe(A);
	expect(await recordChatSession(home, C, B)).toBe(A);
	expect(await recordChatSession(home, D, C)).toBe(A);
	expect(await readFile(join(chatSessionsDir(home), D), "utf8")).toBe(A);
});

test("a resumed tab with no record falls back to its own id", async () => {
	expect(await recordChatSession(home, B, A)).toBe(A);
});

test("a malformed record falls back to the old tab's id", async () => {
	await mkdir(chatSessionsDir(home), { recursive: true });
	await writeFile(join(chatSessionsDir(home), A), "../../etc/passwd");
	expect(await recordChatSession(home, B, A)).toBe(A);
});

test("ids that are not UUIDs are refused", async () => {
	await expect(recordChatSession(home, "../x")).rejects.toThrow();
	await expect(recordChatSession(home, A, "../x")).rejects.toThrow();
});

test("a restarted tab keeps the session /clear moved it to", async () => {
	await recordChatSession(home, A);
	await writeChatSession(home, A, B);
	expect(await recordChatSession(home, A)).toBe(B);
	expect(await recordChatSession(home, C, A)).toBe(B);
});

test("a session id that is not a UUID is refused", async () => {
	await expect(writeChatSession(home, A, "../x")).rejects.toThrow();
});

const STATE: ChatSwapState = {
	sessions: { claude: B },
	earlier: [{ type: "turn.started", at: 1 }],
	truncated: false,
	log: [{ agent: "claude", turns: [{ user: "hi", reply: "hello", tools: [] }] }],
	handoff: null,
};

test("a tab with no swaps has no swap state", async () => {
	expect(await takeSwapState(home, A, "claude")).toEqual({
		state: null,
		switched: false,
	});
});

test("a swap prepared for Codex is taken up by the Codex host, which starts a fresh thread", async () => {
	await writeChatSession(home, A, B);
	await writePendingSwitch(home, A, "codex", STATE);
	expect(await takeSwapState(home, A, "codex")).toEqual({
		state: STATE,
		switched: true,
	});
	expect(await readSwapState(home, A)).toEqual(STATE);
	// The terminal id in the record means no thread yet.
	expect(await readChatSession(home, A)).toBe(A);
	// It is taken once; a restart reads the state, not a second swap.
	expect(await takeSwapState(home, A, "codex")).toEqual({
		state: STATE,
		switched: false,
	});
	const file = join(chatSessionsDir(home), `${A}.swap.json`);
	expect((await stat(file)).mode & 0o777).toBe(0o600);
});

test("a swap back to Claude resumes Claude's own session", async () => {
	await writeChatSession(home, A, C);
	await writePendingSwitch(home, A, "claude", {
		...STATE,
		sessions: { claude: B },
	});
	expect((await takeSwapState(home, A, "claude")).switched).toBe(true);
	expect(await recordChatSession(home, A)).toBe(B);
});

test("a swap to Claude with no Claude session recorded starts a new one, not the tab's", async () => {
	await writeChatSession(home, A, C);
	await writePendingSwitch(home, A, "claude", { ...STATE, sessions: {} });
	expect((await takeSwapState(home, A, "claude")).switched).toBe(true);
	const session = await recordChatSession(home, A);
	expect([A, C]).not.toContain(session);
	expect(session).toMatch(/^[0-9a-f-]{36}$/);
});

test("a swap prepared for the other agent, which never started, is dropped", async () => {
	await writePendingSwitch(home, A, "codex", STATE);
	expect(await takeSwapState(home, A, "claude")).toEqual({
		state: null,
		switched: false,
	});
	expect(await takeSwapState(home, A, "codex")).toEqual({
		state: null,
		switched: false,
	});
});

test("a resumed chat carries the ended chat's swaps over", async () => {
	await writeSwapState(home, A, STATE);
	expect(await takeSwapState(home, B, "claude", A)).toEqual({
		state: STATE,
		switched: false,
	});
	expect(await readSwapState(home, B)).toEqual(STATE);
});

test("forgetting the swaps, as /clear does, removes them; a damaged file reads as none", async () => {
	await writeSwapState(home, A, STATE);
	await writeSwapState(home, A, null);
	expect(await readSwapState(home, A)).toBeNull();
	await writeFile(join(chatSessionsDir(home), `${A}.swap.json`), "{not json");
	expect(await readSwapState(home, A)).toBeNull();
	await writeFile(join(chatSessionsDir(home), `${A}.swap.json`), '{"sessions":{}}');
	expect(await readSwapState(home, A)).toBeNull();
});

test("a fresh-start divider is checked on load: a planted path is dropped, a good one kept", async () => {
	const good = {
		type: "handoff.fresh",
		id: B,
		path: ".portikus/handoffs/2026-11-14T10-20-30Z.md",
		hash: "a".repeat(64),
		failed: true,
	};
	const message = { type: "message", id: "u-1", role: "user", markdown: "hi" };
	await writeSwapState(home, A, {
		...STATE,
		earlier: [
			message,
			{ ...good, id: C, path: "../../.codex/auth.json" },
			{ ...good, id: D, path: "/etc/passwd" },
			{ ...good, hash: "not a hash" },
			good,
		] as never,
	});
	expect((await readSwapState(home, A))?.earlier).toEqual([message, good]);
});

test("the automatic handoff state holds paths, hashes and growth, and refuses more than 20 notices or a planted path", async () => {
	const notice = {
		id: B,
		path: ".portikus/handoffs/2026-11-14T10-20-30Z.md",
		hash: "b".repeat(64),
		after: null,
	};
	const record = {
		written: false,
		figures: null,
		growth: {
			startTokens: 20_000,
			messages: 2,
			requests: 3,
			firstMessageTokens: 26_000,
			firstMessageRequests: 2,
			doneMessages: 2,
			doneTokens: 30_000,
			doneRequests: 3,
		},
		notices: [notice],
	};
	await writeAutoHandoff(home, A, record);
	expect(await readAutoHandoff(home, A)).toEqual(record);
	// A file from before the warm-up was kept reads as no warm-up yet.
	const {
		firstMessageTokens: _t,
		firstMessageRequests: _r,
		doneMessages: _m,
		doneTokens: _d,
		doneRequests: _q,
		...olderGrowth
	} = record.growth;
	const autoPath = join(chatSessionsDir(home), `${A}.auto-handoff.json`);
	await writeFile(autoPath, JSON.stringify({ ...record, growth: olderGrowth }));
	expect((await readAutoHandoff(home, A))?.growth).toEqual({
		...olderGrowth,
		firstMessageTokens: 0,
		firstMessageRequests: 0,
		doneMessages: 0,
		doneTokens: 0,
		doneRequests: 0,
	});
	await writeAutoHandoff(home, A, {
		...record,
		notices: Array.from({ length: 21 }, () => notice),
	});
	expect(await readAutoHandoff(home, A)).toBeNull();
	await writeAutoHandoff(home, A, {
		...record,
		notices: [{ ...notice, path: "../../.codex/auth.json" }],
	});
	expect(await readAutoHandoff(home, A)).toBeNull();
});

test("a slow first write cannot land after a later one, so the record ends at the newest session", async () => {
	const record = chatSessionWriter(home, A);
	slow.next = 150;
	const first = record(B);
	const second = record(C);
	await Promise.all([first, second]);
	expect(await readChatSession(home, A)).toBe(C);
});

test("a write that fails does not stop the ones after it", async () => {
	const record = chatSessionWriter(home, A);
	const bad = record("../x");
	const good = record(B);
	await expect(bad).rejects.toThrow();
	await good;
	expect(await readChatSession(home, A)).toBe(B);
});

test("a resumed chat takes up the ended tab's automatic handoff state, so its figures come back (SPEC.md §10.8)", async () => {
	const record = {
		written: true,
		figures: {
			usedTokens: 84_000,
			windowTokens: 1_000_000,
			cache: { at: 1_000, ttlSeconds: 3600 as const },
			model: "claude-opus-5-5",
		},
		notices: [],
	};
	await recordChatSession(home, A);
	await writeAutoHandoff(home, A, record);
	await recordChatSession(home, B, A);
	expect(await readAutoHandoff(home, B)).toEqual(record);
	// A tab that already has its own keeps it.
	const own = { ...record, figures: null };
	await writeAutoHandoff(home, C, own);
	await recordChatSession(home, C, A);
	expect(await readAutoHandoff(home, C)).toEqual(own);
	// An ended tab with none leaves the new one with none.
	await writeAutoHandoff(home, C, null);
	await recordChatSession(home, D, C);
	expect(await readAutoHandoff(home, D)).toBeNull();
});
