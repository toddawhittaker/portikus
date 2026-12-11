import type { AddressInfo } from "node:net";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type OpenSocket,
	openWorkspaceSocket,
} from "@portikus/auth/testing";
import type { WorkspaceState } from "@portikus/contracts";
import { dbTest } from "@portikus/db/testing";
import { beforeEach, expect, vi } from "vitest";
import NodeWebSocket from "ws";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";
import { MAX_WORKSPACE_SOCKETS_PER_USER } from "./ws.js";

// Lets one test make the socket's first workspace read throw.
const failRead = vi.hoisted(() => ({ on: false }));
vi.mock("../workspaces/workspace-view.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../workspaces/workspace-view.js")>();
	return {
		...real,
		workspaceView: async (...args: Parameters<typeof real.workspaceView>) => {
			if (failRead.on) throw new Error("read failed");
			return real.workspaceView(...args);
		},
	};
});

let alice: CookieJar;
let workspaceId: string;

/** Resolve with the close code the server used. */
function nextClose(socket: OpenSocket): Promise<number> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no close")), 5000);
		socket.ws.addEventListener(
			"close",
			(event) => {
				clearTimeout(timer);
				resolve(event.code);
			},
			{ once: true },
		);
	});
}

async function countConnections(): Promise<number> {
	const rows = await world.db.selectFrom("workspace_connections").selectAll().execute();
	return rows.length;
}

const world = useApiWorld();

beforeEach(async () => {
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	workspaceId = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
		})
	).json().id;
});

dbTest("the owner receives a workspace message and is counted present", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	const message = (await socket.next()) as Record<string, unknown>;

	expect(message.type).toBe("workspace");
	expect((message.workspace as { id: string }).id).toBe(workspaceId);
	expect(await countConnections()).toBe(1);

	const row = await world.db
		.selectFrom("workspaces")
		.selectAll()
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	expect(row.desired_state).toBe("running");
	expect(row.last_active_connection_at).not.toBeNull();

	await socket.close();
});

dbTest(
	"a socket dropped while setup reads the layout versions leaves no presence row behind",
	async () => {
		// Hold the owner's layout-version read until the browser has gone.
		let reached: () => void = () => {};
		const reading = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const select = world.db.selectFrom.bind(world.db);
		const held = (builder: object): object =>
			new Proxy(builder, {
				get(target, key) {
					const value = Reflect.get(target, key);
					if (typeof value !== "function") return value;
					if (key === "execute") {
						return async () => {
							reached();
							await gate;
							return value.call(target);
						};
					}
					return (...args: unknown[]) => held(value.apply(target, args));
				},
			});
		const spy = vi
			.spyOn(world.db, "selectFrom")
			.mockImplementation(((table: Parameters<typeof select>[0]) =>
				table === "projects" ? held(select(table)) : select(table)) as never);
		try {
			const { port } = world.app.server.address() as AddressInfo;
			const socket = new NodeWebSocket(
				`ws://127.0.0.1:${port}/workspaces/${workspaceId}/ws`,
				{
					headers: { origin: new URL(PUBLIC_URL).origin, cookie: alice.cookieHeader() },
				},
			);
			await reading;
			expect(await countConnections()).toBe(1);
			// The tab is gone without a closing handshake, as when a laptop sleeps.
			const closed = new Promise((resolve) => socket.once("close", resolve));
			socket.terminate();
			await closed;
			// Let the server see the dropped connection before setup goes on.
			await new Promise((resolve) => setTimeout(resolve, 100));
			release();
			// Presence is the owner's open socket only (SPEC.md §20.2).
			await vi.waitFor(async () => expect(await countConnections()).toBe(0));
		} finally {
			release();
			spy.mockRestore();
		}
	},
);

dbTest("a heartbeat refreshes last_seen_at", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	// Seed an hour back so a heartbeat in the same millisecond cannot tie.
	const past = new Date(Date.now() - 60 * 60 * 1000);
	await world.db
		.updateTable("workspace_connections")
		.set({ last_seen_at: past.toISOString() })
		.execute();

	socket.ws.send(JSON.stringify({ type: "heartbeat" }));
	await vi.waitFor(async () => {
		const after = await world.db
			.selectFrom("workspace_connections")
			.selectAll()
			.executeTakeFirstOrThrow();
		expect(new Date(after.last_seen_at).getTime()).toBeGreaterThan(past.getTime());
	});

	await socket.close();
});

dbTest("a malformed frame is ignored", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	socket.ws.send("not json at all");
	await new Promise((resolve) => setTimeout(resolve, 200));
	expect(socket.ws.readyState).toBe(WebSocket.OPEN);

	await socket.close();
});

dbTest("a revoked session closes the socket with 4401", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	await world.db.deleteFrom("sessions").execute();
	const closed = nextClose(socket);
	socket.ws.send(JSON.stringify({ type: "heartbeat" }));

	expect(await closed).toBe(4401);
});

dbTest("closing the socket removes the connection row", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();
	expect(await countConnections()).toBe(1);

	await socket.close();
	await new Promise((resolve) => setTimeout(resolve, 300));
	expect(await countConnections()).toBe(0);
});

dbTest("another student cannot open the socket", async () => {
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);

	await expect(
		openWorkspaceSocket(world.app, workspaceId, bob, PUBLIC_URL),
	).rejects.toMatchObject({ status: 404 });
	expect(await countConnections()).toBe(0);
});

dbTest("an unauthenticated upgrade is refused", async () => {
	await expect(
		openWorkspaceSocket(world.app, workspaceId, new CookieJar(), PUBLIC_URL),
	).rejects.toMatchObject({ status: 401 });
	expect(await countConnections()).toBe(0);
});

dbTest("an upgrade from another origin is refused", async () => {
	await expect(
		openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL, {
			origin: "https://evil.example.com",
		}),
	).rejects.toMatchObject({ status: 403 });
	expect(await countConnections()).toBe(0);
});

dbTest("a state change is broadcast to open sockets", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	const update = socket.nextOf("workspace");
	await world.db
		.updateTable("workspaces")
		.set({ state: "running", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();

	const message = await update;
	expect(message.workspace.state).toBe("running");

	await socket.close();
});

dbTest("archiving and unarchiving reach an open socket", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	for (const archivedAt of [new Date().toISOString(), null]) {
		const update = socket.nextOf("workspace");
		// Only archived_at changes, so nothing else could trigger the push.
		await world.db
			.updateTable("workspaces")
			.set({ archived_at: archivedAt })
			.where("id", "=", workspaceId)
			.execute();
		const message = await update;
		expect(message.workspace.archivedAt === null).toBe(archivedAt === null);
	}

	await socket.close();
});

dbTest("shutting the server down closes sockets with 1001", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	const closed = nextClose(socket);
	await world.app.close();
	expect(await closed).toBe(1001);
});

dbTest(
	"deleting the session closes an idle socket with 4401 within a second",
	async () => {
		const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
		await socket.next();

		const closed = nextClose(socket);
		await world.db.deleteFrom("sessions").execute();

		// No heartbeat is sent; the watcher tick has to notice on its own.
		expect(await closed).toBe(4401);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await countConnections()).toBe(0);
	},
);

dbTest("a workspace refuses more than sixteen connections", async () => {
	const open: Array<Awaited<ReturnType<typeof openWorkspaceSocket>>> = [];
	try {
		for (let i = 0; i < 16; i += 1) {
			const socket = await openWorkspaceSocket(
				world.app,
				workspaceId,
				alice,
				PUBLIC_URL,
			);
			await socket.next();
			open.push(socket);
		}
		expect(await countConnections()).toBe(16);

		await expect(
			openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL),
		).rejects.toMatchObject({ status: 429 });
	} finally {
		for (const socket of open) {
			await socket.close();
		}
	}
});

dbTest(
	"an administrator's socket on a student's workspace is not presence",
	async () => {
		const carol = new CookieJar();
		await loginAs(world.app, "carol", carol);
		const socket = await openWorkspaceSocket(world.app, workspaceId, carol, PUBLIC_URL);
		const message = (await socket.next()) as Record<string, unknown>;
		expect(message.type).toBe("workspace");
		socket.ws.send(JSON.stringify({ type: "heartbeat" }));
		await new Promise((resolve) => setTimeout(resolve, 200));

		expect(await countConnections()).toBe(0);
		const row = await world.db
			.selectFrom("workspaces")
			.select(["desired_state", "last_active_connection_at"])
			.where("id", "=", workspaceId)
			.executeTakeFirstOrThrow();
		expect(row.desired_state).toBe("stopped");
		expect(row.last_active_connection_at).toBeNull();

		await socket.close();
	},
);

dbTest("an administrator is capped at sixteen sockets too", async () => {
	const carol = new CookieJar();
	await loginAs(world.app, "carol", carol);
	const open: OpenSocket[] = [];
	try {
		for (let i = 0; i < 16; i += 1) {
			const socket = await openWorkspaceSocket(
				world.app,
				workspaceId,
				carol,
				PUBLIC_URL,
			);
			await socket.next();
			open.push(socket);
		}
		await expect(
			openWorkspaceSocket(world.app, workspaceId, carol, PUBLIC_URL),
		).rejects.toMatchObject({ status: 429 });

		// Closing one frees a slot.
		await open.pop()?.close();
		await new Promise((resolve) => setTimeout(resolve, 100));
		const again = await openWorkspaceSocket(world.app, workspaceId, carol, PUBLIC_URL);
		await again.next();
		open.push(again);
	} finally {
		for (const socket of open) {
			await socket.close();
		}
	}
});

dbTest(
	"an administrator socket whose first read throws still releases its slot",
	async () => {
		const carol = new CookieJar();
		await loginAs(world.app, "carol", carol);
		failRead.on = true;
		try {
			for (let i = 0; i < 16; i += 1) {
				const socket = await openWorkspaceSocket(
					world.app,
					workspaceId,
					carol,
					PUBLIC_URL,
				);
				expect(await nextClose(socket)).toBe(1011);
			}
		} finally {
			failRead.on = false;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
		// Had any slot leaked, sixteen leaks would refuse this with 429.
		const socket = await openWorkspaceSocket(world.app, workspaceId, carol, PUBLIC_URL);
		await socket.next();
		await socket.close();
	},
);

dbTest(
	"a user at the event socket cap across workspaces is refused with 4429, and closing frees a slot (SPEC.md 24.13)",
	async () => {
		const carol = new CookieJar();
		await loginAs(world.app, "carol", carol);
		const bob = new CookieJar();
		await loginAs(world.app, "bob", bob);
		// Carol's own workspace is the third, so her count spans owner and admin sockets.
		const workspaces = [workspaceId];
		for (const jar of [bob, carol]) {
			const res = await world.app.inject({
				method: "POST",
				url: "/workspaces",
				headers: csrfHeaders(jar, PUBLIC_URL),
			});
			workspaces.push(res.json().id);
		}
		const open: OpenSocket[] = [];
		try {
			for (let i = 0; i < MAX_WORKSPACE_SOCKETS_PER_USER; i += 1) {
				const id = workspaces[Math.floor(i / 16)] as string;
				const socket = await openWorkspaceSocket(world.app, id, carol, PUBLIC_URL);
				await socket.next();
				open.push(socket);
			}
			const third = workspaces[2] as string;
			const refused = await openWorkspaceSocket(world.app, third, carol, PUBLIC_URL);
			expect(await nextClose(refused)).toBe(4429);
			// Alice is not held to carol's count.
			const alices = await openWorkspaceSocket(
				world.app,
				workspaceId,
				alice,
				PUBLIC_URL,
			);
			await alices.next();
			open.push(alices);

			await open.shift()?.close();
			await new Promise((resolve) => setTimeout(resolve, 100));
			const again = await openWorkspaceSocket(world.app, third, carol, PUBLIC_URL);
			await again.next();
			open.push(again);
		} finally {
			for (const socket of open) await socket.close();
		}
	},
);

async function archive(state: WorkspaceState): Promise<void> {
	await world.db
		.updateTable("workspaces")
		.set({ state, desired_state: "stopped", archived_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();
}

async function desiredState(): Promise<string> {
	const row = await world.db
		.selectFrom("workspaces")
		.select("desired_state")
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	return row.desired_state;
}

dbTest("a reconnect right after archive does not undo the stop", async () => {
	await archive("running");
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();
	expect(await desiredState()).toBe("stopped");
	await socket.close();
});

dbTest("opening a stopped archived workspace does not start it", async () => {
	await archive("stopped");
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();
	expect(await desiredState()).toBe("stopped");
	await socket.close();
});

// --- Activity and the resource guard fields (ADR 0032) ---

async function activityRow(): Promise<{
	last_activity_at: Date | null;
	idle_stop_at: Date | null;
}> {
	return world.db
		.selectFrom("workspaces")
		.select(["last_activity_at", "idle_stop_at"])
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
}

dbTest(
	"the owner's activity message records activity and answers Still working",
	async () => {
		const idleStopAt = new Date(Date.now() + 5 * 60_000).toISOString();
		await world.db
			.updateTable("workspaces")
			.set({ idle_stop_at: idleStopAt })
			.where("id", "=", workspaceId)
			.execute();
		const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
		await socket.next();

		socket.ws.send(JSON.stringify({ type: "activity" }));
		await vi.waitFor(async () => {
			const row = await activityRow();
			expect(row.last_activity_at).not.toBeNull();
			expect(row.idle_stop_at).toBeNull();
		});

		// A second message inside the minute writes nothing.
		const seeded = new Date(Date.now() - 30_000).toISOString();
		await world.db
			.updateTable("workspaces")
			.set({ last_activity_at: seeded, idle_stop_at: idleStopAt })
			.where("id", "=", workspaceId)
			.execute();
		socket.ws.send(JSON.stringify({ type: "activity" }));
		socket.ws.send(JSON.stringify({ type: "heartbeat" }));
		await new Promise((resolve) => setTimeout(resolve, 300));
		const row = await activityRow();
		expect(row.last_activity_at?.toISOString()).toBe(seeded);
		expect(row.idle_stop_at?.toISOString()).toBe(idleStopAt);

		await socket.close();
	},
);

dbTest("a heartbeat is not activity", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();
	socket.ws.send(JSON.stringify({ type: "heartbeat" }));
	await new Promise((resolve) => setTimeout(resolve, 300));
	expect((await activityRow()).last_activity_at).toBeNull();
	await socket.close();
});

dbTest(
	"an administrator's activity message is not the student's activity",
	async () => {
		const idleStopAt = new Date(Date.now() + 5 * 60_000).toISOString();
		await world.db
			.updateTable("workspaces")
			.set({ idle_stop_at: idleStopAt })
			.where("id", "=", workspaceId)
			.execute();
		const carol = new CookieJar();
		await loginAs(world.app, "carol", carol);
		const socket = await openWorkspaceSocket(world.app, workspaceId, carol, PUBLIC_URL);
		await socket.next();

		socket.ws.send(JSON.stringify({ type: "activity" }));
		await new Promise((resolve) => setTimeout(resolve, 300));
		const row = await activityRow();
		expect(row.last_activity_at).toBeNull();
		expect(row.idle_stop_at?.toISOString()).toBe(idleStopAt);
		expect(socket.ws.readyState).toBe(WebSocket.OPEN);

		await socket.close();
	},
);

dbTest(
	"throttle and idle-stop changes reach an open socket",
	async () => {
		const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
		await socket.next();

		const throttle = {
			at: "2026-09-25T12:00:00.000Z",
			averagePercent: 98,
			thresholdPercent: 80,
			windowMinutes: 30,
			sharePercent: 25,
			allowance: "100ms/100ms",
		};
		let update = socket.nextOf("workspace");
		// Only cpu_throttle changes, so nothing else could trigger the push.
		await world.db
			.updateTable("workspaces")
			.set({ cpu_throttle: JSON.stringify(throttle) })
			.where("id", "=", workspaceId)
			.execute();
		let message = await update;
		// The student sees the numbers, never the allowance or the average; with no
		// settings row there are no lift facts.
		expect(message.workspace.cpuThrottle).toEqual({
			at: throttle.at,
			thresholdPercent: 80,
			windowMinutes: 30,
			sharePercent: 25,
			idleLiftMinutes: null,
			idleLiftPercent: null,
		});

		const idleStopAt = new Date(Date.now() + 5 * 60_000).toISOString();
		update = socket.nextOf("workspace");
		await world.db
			.updateTable("workspaces")
			.set({ idle_stop_at: idleStopAt })
			.where("id", "=", workspaceId)
			.execute();
		message = await update;
		expect(message.workspace.idleStopAt).toBe(idleStopAt);

		update = socket.nextOf("workspace");
		await world.db
			.updateTable("workspaces")
			.set({ idle_stop_at: null, cpu_throttle: null })
			.where("id", "=", workspaceId)
			.execute();
		message = await update;
		expect(message.workspace.idleStopAt).toBeNull();
		expect(message.workspace.cpuThrottle).toBeNull();

		// The memory flag alone must push too, when set and when cleared.
		const flag = {
			at: "2026-09-25T12:00:00.000Z",
			averagePercent: 93.2,
			thresholdPercent: 90,
			windowMinutes: 30,
		};
		update = socket.nextOf("workspace");
		await world.db
			.updateTable("workspaces")
			.set({ memory_flag: JSON.stringify(flag) })
			.where("id", "=", workspaceId)
			.execute();
		message = await update;
		expect(message.workspace.memoryFlag).toEqual(flag);
		update = socket.nextOf("workspace");
		await world.db
			.updateTable("workspaces")
			.set({ memory_flag: null })
			.where("id", "=", workspaceId)
			.execute();
		message = await update;
		expect(message.workspace.memoryFlag).toBeNull();

		await socket.close();
	},
	15_000,
);

// --- Sockets follow the role they were opened under (SPEC.md sections 5.3, 24.7) ---

async function carolWithOwnWorkspace(): Promise<{ carol: CookieJar; ownId: string }> {
	const carol = new CookieJar();
	await loginAs(world.app, "carol", carol);
	const created = await world.app.inject({
		method: "POST",
		url: "/workspaces",
		headers: csrfHeaders(carol, PUBLIC_URL),
	});
	return { carol, ownId: created.json().id };
}

function demoteCarol(): Promise<unknown> {
	return world.db
		.updateTable("users")
		.set({ role: "student" })
		.where("oidc_subject", "=", "carol")
		.execute();
}

function touchWorkspace(id: string, state: WorkspaceState): Promise<unknown> {
	return world.db
		.updateTable("workspaces")
		.set({ state, updated_at: new Date().toISOString() })
		.where("id", "=", id)
		.execute();
}

dbTest(
	"a demoted administrator's socket on another student's workspace closes with 4404 before the next update, and their own stays open",
	async () => {
		const { carol, ownId } = await carolWithOwnWorkspace();
		const theirs = await openWorkspaceSocket(world.app, workspaceId, carol, PUBLIC_URL);
		const mine = await openWorkspaceSocket(world.app, ownId, carol, PUBLIC_URL);
		await theirs.next();
		await mine.next();
		const seen: string[] = [];
		theirs.ws.addEventListener("message", (event) => seen.push(String(event.data)));

		const closed = nextClose(theirs);
		const started = Date.now();
		// A role changed straight in the database: no event announces it.
		await demoteCarol();
		await touchWorkspace(workspaceId, "running");

		expect(await closed).toBe(4404);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(seen).toEqual([]);

		// The same account's own workspace keeps working.
		const update = mine.nextOf("workspace");
		await touchWorkspace(ownId, "running");
		expect((await update).workspace.state).toBe("running");
		expect(mine.ws.readyState).toBe(WebSocket.OPEN);

		await mine.close();
	},
);

dbTest(
	"a demoted administrator's heartbeat on another student's workspace closes the socket with 4404",
	async () => {
		const { carol } = await carolWithOwnWorkspace();
		const theirs = await openWorkspaceSocket(world.app, workspaceId, carol, PUBLIC_URL);
		await theirs.next();

		const closed = nextClose(theirs);
		await demoteCarol();
		theirs.ws.send(JSON.stringify({ type: "heartbeat" }));

		expect(await closed).toBe(4404);
	},
);

dbTest("a student's own socket stays open when their role is lowered", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	await world.db
		.updateTable("users")
		.set({ role: "instructor" })
		.where("oidc_subject", "=", "alice")
		.execute();
	await new Promise((resolve) => setTimeout(resolve, 1500));

	expect(socket.ws.readyState).toBe(WebSocket.OPEN);
	await socket.close();
});
