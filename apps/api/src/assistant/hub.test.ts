import type { WebSocket } from "@fastify/websocket";
import {
	createTestDb,
	dbDescribe,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createAssistantHub } from "./hub.js";
import { createConversation, loadEvents } from "./store.js";

/** Every open socket of a conversation gets each event (SPEC.md section 20.4). */

let t: TestDb;

beforeAll(async () => {
	t = await createTestDb();
});
afterAll(async () => {
	await t?.close();
});
beforeEach(async () => {
	await t.truncate();
});

function fakeSocket(): { socket: WebSocket; sent: unknown[] } {
	const sent: unknown[] = [];
	const socket = {
		OPEN: 1,
		readyState: 1,
		send: (data: string) => sent.push(JSON.parse(data)),
	} as unknown as WebSocket;
	return { socket, sent };
}

dbDescribe("assistant hub", () => {
	test("a socket that closes while another is attaching does not cut the other off", async () => {
		const user = await insertTestUser(t.db);
		const { id } = await createConversation(t.db, {
			userId: user,
			courseId: null,
			context: null,
			readOnly: false,
		});
		const hub = createAssistantHub(t.db);
		// A browser opens a socket, drops it before it is set up, and opens another.
		const first = fakeSocket();
		const second = fakeSocket();
		const firstAttach = hub.attach(id, first.socket);
		const secondAttach = hub.attach(id, second.socket);
		hub.detach(id, first.socket);
		await Promise.all([firstAttach, secondAttach]);
		hub.detach(id, first.socket);

		await hub.emit(id, { type: "turn.started", at: 1 });

		expect(second.sent.map((event) => (event as { type: string }).type)).toEqual([
			"snapshot",
			"turn.started",
		]);
	});

	test("a card carries the server's clock as each frame is sent, never in the stored event (SPEC.md section 20.5, Cards)", async () => {
		const user = await insertTestUser(t.db);
		const { id } = await createConversation(t.db, {
			userId: user,
			courseId: null,
			context: null,
			readOnly: false,
		});
		const hub = createAssistantHub(t.db);
		const live = fakeSocket();
		await hub.attach(id, live.socket);
		const card = {
			type: "permission.requested" as const,
			id: "call_1",
			toolName: "users_update",
			title: "Update a user",
			input: {},
			options: [{ id: "allow", label: "Approve" }],
			expiresAt: Date.now() + 30 * 60_000,
		};
		const before = Date.now();
		await hub.emit(id, card);
		const sent = live.sent.at(-1) as { now?: number };
		expect(sent.now).toBeGreaterThanOrEqual(before);
		expect(sent.now).toBeLessThanOrEqual(Date.now());
		const [stored] = await loadEvents(t.db, id);
		expect(stored?.event).not.toHaveProperty("now");

		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 20 * 60_000 });
		try {
			const later = fakeSocket();
			await hub.attach(id, later.socket);
			const [snapshot, replayed] = later.sent as [
				{ cards: { now?: number }[] },
				{ now?: number },
			];
			expect(snapshot.cards[0]?.now).toBe(Date.now());
			expect(replayed.now).toBe(Date.now());
		} finally {
			vi.useRealTimers();
		}
	});
});
