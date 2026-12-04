import type { WebSocket } from "@fastify/websocket";
import {
	createTestDb,
	dbDescribe,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createAssistantHub } from "./hub.js";
import { createConversation } from "./store.js";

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
});
