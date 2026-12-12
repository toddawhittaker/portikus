import { type AddressInfo, connect, createServer, Server, type Socket } from "node:net";
import { hashSessionToken } from "@portikus/auth";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	openWorkspaceSocket,
} from "@portikus/auth/testing";
import { dbTest, insertTestLtiMembership } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { beforeEach, expect, vi } from "vitest";
import {
	PREVIEW_CONNECTIONS_PER_WORKSPACE,
	RELAYS_PER_WORKSPACE,
} from "../preview/bridge.js";
import { createPreviewSession, PREVIEW_LOOKUP_TTL_MS } from "../preview/store.js";
import { endSessions } from "../sessions/end-sessions.js";
import {
	buildTestServer,
	PUBLIC_URL,
	testConfig,
	useApiWorld,
} from "../testing/test-support.js";
import { PREVIEW_SESSION_CAP, previewRelayCheck } from "./preview-edge.js";

const AGENT_TOKEN = "preview-agent-token";
const SUFFIX = "preview.localhost";
const COOKIE = "portikus-preview";

let alice: CookieJar;
let bob: CookieJar;
let workspaceId: string;
let label: string;

/** Revocations reach /preview/authorize up to this late (ADR 0034 ruling 11). */
async function waitOutLookupCache(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, PREVIEW_LOOKUP_TTL_MS + 50));
}

/** Poll until a condition holds, so a registry tick does not need a sleep. */
async function until(check: () => Promise<boolean> | boolean): Promise<void> {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("condition never held");
}

/** Tell the fake agent what this workspace is listening on. */
async function seedListening(
	services: {
		port: number;
		addresses?: string[];
		protocolHint?: "http" | "https" | "unknown";
		previewReachability?: "reachable" | "forwarded" | "unknown";
		system?: boolean;
		process?: { pid?: number; command?: string };
	}[],
): Promise<void> {
	const response = await fetch(
		`http://127.0.0.1:${world.agent.port}/__test/listening`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key: workspaceId, services }),
		},
	);
	expect(response.status).toBe(204);
}

/** A port that was free a moment ago and has nothing listening on it now. */
async function closedPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

function previewHostFor(port: number, name = label): string {
	return `${name}-${port}.${SUFFIX}`;
}

async function grant(
	jar: CookieJar,
	id: string,
	port: number,
	extra: Record<string, string> = {},
	presentation: "embedded" | "top-level" = "embedded",
) {
	return world.app.inject({
		method: "POST",
		url: `/workspaces/${id}/preview-grants`,
		headers: { ...csrfHeaders(jar, PUBLIC_URL), ...extra },
		payload: { port, presentation },
	});
}

/** The ticket out of a bootstrap URL. */
function ticketOf(bootstrapUrl: string): string {
	return new URL(bootstrapUrl).searchParams.get("t") ?? "";
}

async function bootstrap(
	host: string,
	ticket: string,
	extra: Record<string, string> = {},
) {
	return world.app.inject({
		method: "GET",
		url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}`,
		headers: { "x-forwarded-host": host, ...extra },
	});
}

/** The preview cookie a bootstrap response set. */
function previewCookie(response: { cookies: unknown[] }): string {
	const cookie = (response.cookies as { name: string; value: string }[]).find(
		(one) => one.name === COOKIE,
	);
	if (!cookie) throw new Error("no preview cookie was set");
	return cookie.value;
}

async function authorize(
	token: string | null,
	host: string,
	options: { remoteAddress?: string; extra?: Record<string, string> } = {},
) {
	return world.app.inject({
		method: "GET",
		url: "/preview/authorize",
		remoteAddress: options.remoteAddress ?? "127.0.0.1",
		headers: {
			"x-forwarded-host": host,
			"x-forwarded-method": "GET",
			"x-forwarded-uri": "/",
			"x-forwarded-proto": "https",
			...(token === null ? {} : { cookie: `${COOKIE}=${token}` }),
			...options.extra,
		},
	});
}

/** The whole happy path: a grant, its bootstrap, and the cookie it set. */
async function openPreview(
	port: number,
	jar: CookieJar = alice,
	id: string = workspaceId,
	name?: string,
): Promise<string> {
	const created = await grant(jar, id, port);
	expect(created.statusCode).toBe(201);
	const done = await bootstrap(
		previewHostFor(port, name),
		ticketOf(created.json().bootstrapUrl),
	);
	expect(done.statusCode).toBe(200);
	return previewCookie(done);
}

/** A second running workspace, Bob's, with the fake agent behind it. */
async function bobsWorkspace(): Promise<{ id: string; label: string }> {
	const id = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(bob, PUBLIC_URL),
		})
	).json().id;
	const row = await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			agent_token: `${AGENT_TOKEN}:${id}`,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", id)
		.returning("label")
		.executeTakeFirstOrThrow();
	return { id, label: row.label };
}

const world = useApiWorld({ agent: AGENT_TOKEN });

beforeEach(async () => {
	world.agent.listening.clear();
	world.agent.forwards.clear();
	world.agent.probes.clear();
	world.agent.failForward = false;
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	bob = new CookieJar();
	await loginAs(world.app, "alice", alice);
	await loginAs(world.app, "bob", bob);
	workspaceId = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
		})
	).json().id;
	const row = await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			// The fake agent keeps one listing per key, so each workspace of a
			// run gets its own.
			agent_token: `${AGENT_TOKEN}:${workspaceId}`,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", workspaceId)
		.returning("label")
		.executeTakeFirstOrThrow();
	label = row.label;
	await seedListening([{ port: 5173 }]);
	// The registry needs one tick to open its socket to the agent.
	await until(async () => {
		const seen = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/listening`,
			headers: { cookie: alice.cookieHeader() },
		});
		return seen.json().services.length === 1;
	});
});

// ── The listening registry (BROWSER-HANDLING.md §11.1, §17) ──

dbTest("usage is proxied for the owner and hidden from everyone else", async () => {
	const response = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/usage`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(response.statusCode).toBe(200);
	expect(response.json()).toMatchObject({
		cpuPercent: 1.5,
		processes: [{ pid: 7, command: "node" }],
	});

	const denied = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/usage`,
		headers: { cookie: bob.cookieHeader() },
	});
	expect(denied.statusCode).toBe(404);
});

dbTest(
	"usage is served in the error state while the agent still answers (SPEC.md §28)",
	async () => {
		await world.db
			.updateTable("workspaces")
			.set({ state: "error", error_code: "STORAGE_FULL" })
			.where("id", "=", workspaceId)
			.execute();
		const response = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/usage`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({ cpuPercent: 1.5 });
	},
);

dbTest(
	"usage never calls the recorded agent of a workspace whose instance is missing (SPEC.md §24)",
	async () => {
		await world.db
			.updateTable("workspaces")
			.set({ state: "error", error_code: "INSTANCE_MISSING" })
			.where("id", "=", workspaceId)
			.execute();
		const before = world.agent.requests.length;
		const response = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/usage`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(response.statusCode).toBe(409);
		expect(response.json().code).toBe("AGENT_UNAVAILABLE");
		expect(world.agent.requests.length).toBe(before);
	},
);

dbTest(
	"usage answers 409 for an error workspace whose instance has no address (SPEC.md §24, §28)",
	async () => {
		await world.db
			.updateTable("workspaces")
			.set({ state: "error", error_code: "START_FAILED", agent_address: null })
			.where("id", "=", workspaceId)
			.execute();
		const before = world.agent.requests.length;
		const response = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/usage`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(response.statusCode).toBe(409);
		expect(response.json().code).toBe("AGENT_UNAVAILABLE");
		expect(world.agent.requests.length).toBe(before);
	},
);

dbTest("usage fails in the error state when the agent does not answer", async () => {
	await world.db
		.updateTable("workspaces")
		.set({ state: "error", agent_address: "127.0.0.1", agent_token: "wrong" })
		.where("id", "=", workspaceId)
		.execute();
	const refused = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/usage`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(refused.statusCode).toBe(503);
	expect(refused.json().code).toBe("AGENT_UNAVAILABLE");

	const port = await closedPort();
	const unreachable = buildTestServer(world.db, world.mock.issuer, {
		AGENT_PORT: port,
	});
	try {
		const response = await unreachable.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/usage`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(response.statusCode).toBe(503);
		expect(response.json().code).toBe("AGENT_UNAVAILABLE");
	} finally {
		await unreachable.close();
	}

	await world.db
		.updateTable("workspaces")
		.set({ agent_address: null, agent_token: null })
		.where("id", "=", workspaceId)
		.execute();
	const noAgent = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/usage`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(noAgent.statusCode).toBe(409);
});

dbTest("the registry stamps the workspace id on every service", async () => {
	const response = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/listening`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(response.statusCode).toBe(200);
	expect(response.json().services).toEqual([
		expect.objectContaining({
			workspaceId,
			port: 5173,
			previewReachability: "reachable",
		}),
	]);
});

dbTest("a denied port is marked denied however the agent reports it", async () => {
	await seedListening([
		{ port: 22, previewReachability: "reachable" },
		{ port: 5432, previewReachability: "reachable" },
		{ port: 5173 },
	]);
	await until(async () => {
		const seen = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/listening`,
			headers: { cookie: alice.cookieHeader() },
		});
		return seen.json().services.length === 3;
	});
	const response = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/listening`,
		headers: { cookie: alice.cookieHeader() },
	});
	const byPort = new Map<number, string>(
		response
			.json()
			.services.map((one: { port: number; previewReachability: string }) => [
				one.port,
				one.previewReachability,
			]),
	);
	expect(byPort.get(22)).toBe("denied");
	expect(byPort.get(5432)).toBe("denied");
	expect(byPort.get(5173)).toBe("reachable");
});

// ── Stopping a listener (SPEC.md 18.2) ──

/** Wait until the API reports exactly these ports for the workspace. */
async function untilPorts(ports: number[]): Promise<void> {
	await until(async () => {
		const seen = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/listening`,
			headers: { cookie: alice.cookieHeader() },
		});
		const found = seen.json().services.map((one: { port: number }) => one.port);
		return JSON.stringify(found.sort()) === JSON.stringify([...ports].sort());
	});
}

async function stop(jar: CookieJar, id: string, port: number) {
	return world.app.inject({
		method: "POST",
		url: `/workspaces/${id}/listening/${port}/stop`,
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
}

dbTest("the owner can stop a listener and the row goes away", async () => {
	await seedListening([{ port: 5173, process: { pid: 4242, command: "node" } }]);
	await untilPorts([5173]);
	const response = await stop(alice, workspaceId, 5173);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({ port: 5173, stopped: true });
	await untilPorts([]);
});

dbTest("another user cannot stop a listener", async () => {
	await seedListening([{ port: 5173 }]);
	await untilPorts([5173]);
	const response = await stop(bob, workspaceId, 5173);
	expect(response.statusCode).toBe(404);
	// The listener is untouched.
	await untilPorts([5173]);
});

dbTest("a system listener is refused", async () => {
	await seedListening([{ port: 5355, system: true }, { port: 5173 }]);
	await untilPorts([5355, 5173]);
	const response = await stop(alice, workspaceId, 5355);
	expect(response.statusCode).toBe(403);
	expect(response.json().code).toBe("LISTENER_IS_SYSTEM");
});

dbTest("a listener owned by a protected process is refused", async () => {
	world.agent.processes.set(workspaceId, [
		{
			pid: 4242,
			command: "node",
			cpuPercent: 0,
			residentBytes: 0,
			startTicks: 1,
			stoppable: false,
			commandLine: null,
		},
	]);
	await seedListening([{ port: 5173, process: { pid: 4242, command: "node" } }]);
	await untilPorts([5173]);
	const response = await stop(alice, workspaceId, 5173);
	expect(response.statusCode).toBe(403);
	expect(response.json().code).toBe("PROCESS_PROTECTED");
	await untilPorts([5173]);
});

/**
 * Stopping makes the control plane work for the student, so it shares the
 * grant and probe budget rather than being free.
 */
dbTest(
	"stops come out of the same per-minute budget as grants and probes",
	async () => {
		await seedListening([{ port: 5173 }]);
		await untilPorts([5173]);
		for (let made = 0; made < 30; made += 1) {
			expect((await grant(alice, workspaceId, 5173)).statusCode).toBe(201);
		}
		const refused = await stop(alice, workspaceId, 5173);
		expect(refused.statusCode).toBe(429);
		expect(refused.json().code).toBe("PREVIEW_RATE_LIMITED");
		// The refusal names what was asked for: a stop opens no preview.
		expect(refused.json().message).not.toMatch(/previews were opened/);
		expect(refused.json().message).toMatch(/stop/i);
		// The listener is untouched, and another student's budget is their own.
		await untilPorts([5173]);
	},
	20_000,
);

/** One stop at a time per workspace. */
dbTest("a second stop while one is running is refused", async () => {
	await seedListening([{ port: 5173 }, { port: 5174 }]);
	await untilPorts([5173, 5174]);
	// The fake agent holds the first stop, so the second arrives while it runs.
	const hold = world.agent.holdNextStop();
	const firstStop = stop(alice, workspaceId, 5173);
	await hold.reached;
	const second = await stop(alice, workspaceId, 5174);
	hold.release();
	const first = await firstStop;
	expect([first.statusCode, second.statusCode]).toEqual([200, 409]);
	expect(second.json().code).toBe("STOP_IN_PROGRESS");
	// Once the first has answered, stopping works again.
	const again = await stop(alice, workspaceId, 5174);
	expect(again.statusCode).toBe(200);
});

dbTest("stopping a port nothing is listening on is a 404", async () => {
	await seedListening([{ port: 5173 }]);
	await untilPorts([5173]);
	const response = await stop(alice, workspaceId, 4321);
	expect(response.statusCode).toBe(404);
	expect(response.json().code).toBe("LISTENER_NOT_FOUND");
});

dbTest("another user cannot read a workspace's listening ports", async () => {
	const response = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/listening`,
		headers: { cookie: bob.cookieHeader() },
	});
	expect(response.statusCode).toBe(404);
});

dbTest("the workspace socket carries the listening list and its changes", async () => {
	const socket = await openWorkspaceSocket(world.app, workspaceId, alice, PUBLIC_URL);
	try {
		await until(() =>
			socket.messages.some(
				(message) =>
					message.type === "listening-services" &&
					message.services.some((one) => one.port === 5173),
			),
		);
		await seedListening([{ port: 5173 }, { port: 22 }]);
		await until(() =>
			socket.messages.some(
				(message) =>
					message.type === "listening-services" &&
					message.services.some((one) => one.previewReachability === "denied"),
			),
		);
		const frames = socket.messages.filter(
			(message) => message.type === "listening-services",
		);
		for (const frame of frames) {
			for (const service of frame.services) {
				expect(service.workspaceId).toBe(workspaceId);
			}
		}
	} finally {
		socket.ws.close();
	}
});

// ── Grants (BROWSER-HANDLING.md §9.1) ──

dbTest("a grant names the preview host the server computed", async () => {
	const response = await grant(alice, workspaceId, 5173);
	expect(response.statusCode).toBe(201);
	const body = response.json();
	expect(body.previewOrigin).toBe(`https://${label}-5173.${SUFFIX}:5173`);
	expect(
		body.bootstrapUrl.startsWith(`${body.previewOrigin}/__portikus/bootstrap?t=`),
	).toBe(true);
	expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
	expect(response.headers["cache-control"]).toBe("no-store");
});

dbTest("a student cannot ask for grants without end", async () => {
	for (let asked = 0; asked < 30; asked += 1) {
		expect((await grant(alice, workspaceId, 5173)).statusCode).toBe(201);
	}
	const refused = await grant(alice, workspaceId, 5173);
	expect(refused.statusCode).toBe(429);
	expect(refused.json().code).toBe("PREVIEW_RATE_LIMITED");

	// The limit is the student's own; it does not spill onto anyone else.
	const bobs = await bobsWorkspace();
	expect((await grant(bob, bobs.id, 5173)).statusCode).toBe(201);
});

dbTest("asking for a grant clears preview sessions nobody can use", async () => {
	const bobs = await bobsWorkspace();
	await fetch(`http://127.0.0.1:${world.agent.port}/__test/listening`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: bobs.id, services: [{ port: 5173 }] }),
	});
	const live = await openPreview(5173, bob, bobs.id, bobs.label);

	// One of Alice's was revoked two days ago; the other is still open but
	// her main session has run out.
	const revoked = await openPreview(5173);
	await world.db
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date(Date.now() - 2 * 86_400_000).toISOString() })
		.where("token_hash", "=", hashSessionToken(revoked))
		.execute();
	const orphan = await openPreview(5173);
	const aliceId = (
		await world.db
			.selectFrom("preview_sessions")
			.select("user_id")
			.where("token_hash", "=", hashSessionToken(orphan))
			.executeTakeFirstOrThrow()
	).user_id;
	await world.db
		.updateTable("sessions")
		.set({ expires_at: new Date(Date.now() - 1000).toISOString() })
		.where("user_id", "=", aliceId)
		.execute();

	expect((await grant(bob, bobs.id, 5173)).statusCode).toBe(201);

	const hashes = (
		await world.db.selectFrom("preview_sessions").select("token_hash").execute()
	).map((row) => row.token_hash);
	expect(hashes).not.toContain(hashSessionToken(revoked));
	expect(hashes).not.toContain(hashSessionToken(orphan));
	expect(hashes).toContain(hashSessionToken(live));
});

dbTest("a denied or out-of-range port gets no grant", async () => {
	expect((await grant(alice, workspaceId, 22)).statusCode).toBe(403);
	expect((await grant(alice, workspaceId, 80)).statusCode).toBe(403);
	expect((await grant(alice, workspaceId, 7400)).statusCode).toBe(403);
	expect((await grant(alice, workspaceId, 0)).statusCode).toBe(400);
});

dbTest("a stopped workspace gets no grant", async () => {
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();
	const response = await grant(alice, workspaceId, 5173);
	expect(response.statusCode).toBe(409);
	expect(response.json().code).toBe("WORKSPACE_NOT_RUNNING");
});

dbTest("another user gets no grant for this workspace", async () => {
	expect((await grant(bob, workspaceId, 5173)).statusCode).toBe(404);
});

dbTest("a loopback-only port gets a forward before the grant is issued", async () => {
	await seedListening([{ port: 3000, previewReachability: "unknown" }]);
	await until(() => world.agent.listening.get(workspaceId)?.length === 1);
	const response = await grant(alice, workspaceId, 3000);
	expect(response.statusCode).toBe(201);
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([3000]);
});

dbTest("a forward the agent refuses answers 409", async () => {
	await seedListening([{ port: 3000, previewReachability: "unknown" }]);
	await until(() => world.agent.listening.get(workspaceId)?.length === 1);
	world.agent.failForward = true;
	const response = await grant(alice, workspaceId, 3000);
	expect(response.statusCode).toBe(409);
	expect(response.json().code).toBe("PREVIEW_FORWARD_FAILED");
});

dbTest(
	"a grant asked for from a preview origin is refused (BROWSER-HANDLING 16.1)",
	async () => {
		const response = await world.app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/preview-grants`,
			headers: {
				cookie: alice.cookieHeader(),
				origin: `https://${previewHostFor(5173)}`,
				"sec-fetch-site": "same-site",
			},
			payload: { port: 5173, presentation: "embedded" },
		});
		expect(response.statusCode).toBe(403);
	},
);

// ── Bootstrap (BROWSER-HANDLING.md §9.1, §9.2) ──

/** Where a bootstrap page sends the browser on, from its meta refresh. */
function targetOf(response: { body: string }): string | null {
	return (
		/<meta http-equiv="refresh" content="0; url=([^"]*)">/.exec(response.body)?.[1] ??
		null
	);
}

dbTest("bootstrap sets a host-only cookie and moves on", async () => {
	const created = await grant(alice, workspaceId, 5173);
	const response = await bootstrap(
		previewHostFor(5173),
		ticketOf(created.json().bootstrapUrl),
	);
	// A page, not a redirect: the next request then starts on the preview
	// site, so a SameSite=Strict cookie goes with it (BROWSER-HANDLING.md §7.2).
	expect(response.statusCode).toBe(200);
	expect(response.headers.location).toBeUndefined();
	// An embedded preview opens Portikus's wrapper page, which frames the app.
	expect(targetOf(response)).toBe("/__portikus/frame/");
	expect(response.body).toContain('<a href="/__portikus/frame/">');
	expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
	expect(response.headers["cache-control"]).toBe("no-store");
	expect(response.headers["referrer-policy"]).toBe("no-referrer");
	const header = String(response.headers["set-cookie"]);
	expect(header).toContain("HttpOnly");
	expect(header).toContain("SameSite=Strict");
	expect(header).toContain("Path=/");
	expect(header).not.toContain("Domain=");
	// Nothing of the ticket may survive into the response.
	expect(response.body).not.toContain(ticketOf(created.json().bootstrapUrl));
});

dbTest("a preview opened in its own tab goes straight to the app", async () => {
	const tab = await grant(alice, workspaceId, 5173, {}, "top-level");
	const response = await bootstrap(
		previewHostFor(5173),
		ticketOf(tab.json().bootstrapUrl),
		{ "sec-fetch-dest": "document" },
	);
	expect(response.statusCode).toBe(200);
	expect(targetOf(response)).toBe("/");
	expect(response.headers["referrer-policy"]).toBe("no-referrer");
	expect(response.headers["cache-control"]).toBe("no-store");
	expect(String(response.headers["set-cookie"])).toContain("SameSite=Strict");
});

// ── Embedded previews on another site (BROWSER-HANDLING.md §7.2) ──

dbTest(
	"an embedded bootstrap from another site gets a partitioned cookie",
	async () => {
		const framed = await grant(alice, workspaceId, 5173);
		const response = await bootstrap(
			previewHostFor(5173),
			ticketOf(framed.json().bootstrapUrl),
			{ "sec-fetch-dest": "empty", "sec-fetch-site": "cross-site" },
		);
		expect(response.statusCode).toBe(200);
		const header = String(response.headers["set-cookie"]);
		expect(header).toContain("SameSite=None");
		expect(header).toContain("Secure");
		expect(header).toContain("Partitioned");
		expect(header).toContain("HttpOnly");
		expect(header).not.toContain("Domain=");
		expect(
			(await authorize(previewCookie(response), previewHostFor(5173))).statusCode,
		).toBe(200);
	},
);

dbTest("every other bootstrap keeps its strict, unpartitioned cookie", async () => {
	const cases: {
		presentation: "embedded" | "top-level";
		headers: Record<string, string>;
	}[] = [
		{ presentation: "embedded", headers: { "sec-fetch-site": "same-site" } },
		{ presentation: "embedded", headers: { "sec-fetch-site": "same-origin" } },
		{ presentation: "embedded", headers: {} },
		{ presentation: "top-level", headers: { "sec-fetch-site": "cross-site" } },
		{ presentation: "top-level", headers: {} },
	];
	for (const one of cases) {
		const created =
			one.presentation === "embedded"
				? await grant(alice, workspaceId, 5173)
				: await grant(alice, workspaceId, 5173, {}, "top-level");
		const response = await bootstrap(
			previewHostFor(5173),
			ticketOf(created.json().bootstrapUrl),
			one.headers,
		);
		expect(response.statusCode).toBe(200);
		const header = String(response.headers["set-cookie"]);
		expect(header).toContain("SameSite=Strict");
		expect(header).not.toContain("Partitioned");
	}
});

dbTest("a ticket is only good where it was meant to open", async () => {
	// An embedded ticket is spent by the Portikus page's own fetch, never by
	// a navigation a preview's service worker could answer (BROWSER-HANDLING.md
	// §16.4): opened as a page or inside a frame, it is refused.
	for (const dest of ["document", "iframe", "script"]) {
		const framed = await grant(alice, workspaceId, 5173);
		const refused = await bootstrap(
			previewHostFor(5173),
			ticketOf(framed.json().bootstrapUrl),
			{ "sec-fetch-dest": dest },
		);
		expect(refused.statusCode).toBe(403);
		expect(refused.headers["set-cookie"]).toBeUndefined();
	}

	// A ticket for a tab, fetched or opened inside a frame.
	for (const dest of ["iframe", "empty"]) {
		const tab = await grant(alice, workspaceId, 5173, {}, "top-level");
		const refused = await bootstrap(
			previewHostFor(5173),
			ticketOf(tab.json().bootstrapUrl),
			{ "sec-fetch-dest": dest },
		);
		expect(refused.statusCode).toBe(403);
		expect(refused.headers["set-cookie"]).toBeUndefined();
	}

	expect(
		await world.db.selectFrom("preview_sessions").selectAll().execute(),
	).toHaveLength(0);
});

dbTest("a refused presentation leaves the ticket usable once", async () => {
	const framed = await grant(alice, workspaceId, 5173);
	const ticket = ticketOf(framed.json().bootstrapUrl);
	const refused = await bootstrap(previewHostFor(5173), ticket, {
		"sec-fetch-dest": "iframe",
	});
	expect(refused.statusCode).toBe(403);

	const accepted = await bootstrap(previewHostFor(5173), ticket, {
		"sec-fetch-dest": "empty",
	});
	expect(accepted.statusCode).toBe(200);
	expect(
		(await authorize(previewCookie(accepted), previewHostFor(5173))).statusCode,
	).toBe(200);

	// Spent by that success, so it never works again.
	const replay = await bootstrap(previewHostFor(5173), ticket, {
		"sec-fetch-dest": "empty",
	});
	expect(replay.statusCode).toBe(403);
	expect(replay.headers["set-cookie"]).toBeUndefined();
});

dbTest("two racing bootstraps of one ticket make one session", async () => {
	const framed = await grant(alice, workspaceId, 5173);
	const ticket = ticketOf(framed.json().bootstrapUrl);
	const answers = await Promise.all(
		Array.from({ length: 4 }, () =>
			bootstrap(previewHostFor(5173), ticket, { "sec-fetch-dest": "empty" }),
		),
	);
	expect(answers.map((one) => one.statusCode).sort()).toEqual([200, 403, 403, 403]);
	expect(
		await world.db.selectFrom("preview_sessions").selectAll().execute(),
	).toHaveLength(1);
});

dbTest(
	"the bootstrap page may be framed only as its grant was made (SPEC.md section 24.3)",
	async () => {
		const tab = await grant(alice, workspaceId, 5173, {}, "top-level");
		const tabAnswer = await bootstrap(
			previewHostFor(5173),
			ticketOf(tab.json().bootstrapUrl),
		);
		expect(tabAnswer.statusCode).toBe(200);
		expect(tabAnswer.headers["content-security-policy"]).toContain(
			"frame-ancestors 'none'",
		);

		const framed = await grant(alice, workspaceId, 5173);
		const framedAnswer = await bootstrap(
			previewHostFor(5173),
			ticketOf(framed.json().bootstrapUrl),
		);
		expect(framedAnswer.statusCode).toBe(200);
		const policy = String(framedAnswer.headers["content-security-policy"]);
		expect(policy).toMatch(
			new RegExp(`frame-ancestors ${new URL(PUBLIC_URL).origin}$`),
		);
		expect(policy).not.toContain("'self'");
	},
);

dbTest("a refused bootstrap keeps the preview page policy", async () => {
	const refused = await bootstrap(previewHostFor(5173), "not-a-ticket");
	expect(refused.statusCode).toBe(403);
	expect(refused.headers["content-security-policy"]).toContain(
		`frame-ancestors 'self' ${new URL(PUBLIC_URL).origin}`,
	);
});

dbTest("a ticket opened the way it asked for is accepted", async () => {
	const framed = await grant(alice, workspaceId, 5173);
	expect(
		(
			await bootstrap(previewHostFor(5173), ticketOf(framed.json().bootstrapUrl), {
				"sec-fetch-dest": "empty",
			})
		).statusCode,
	).toBe(200);

	const tab = await grant(alice, workspaceId, 5173, {}, "top-level");
	expect(
		(
			await bootstrap(previewHostFor(5173), ticketOf(tab.json().bootstrapUrl), {
				"sec-fetch-dest": "document",
			})
		).statusCode,
	).toBe(200);

	// A browser that sends no Sec-Fetch-Dest is still let in.
	const quiet = await grant(alice, workspaceId, 5173);
	expect(
		(await bootstrap(previewHostFor(5173), ticketOf(quiet.json().bootstrapUrl)))
			.statusCode,
	).toBe(200);
});

dbTest("an unknown ticket is refused", async () => {
	const response = await bootstrap(previewHostFor(5173), "not-a-ticket");
	expect(response.statusCode).toBe(403);
	expect(response.headers["content-type"]).toContain("text/html");
});

// ── Authorization (BROWSER-HANDLING.md §10, ADR 0018) ──
// The refusal matrix a hostile request meets lives in threat-model.test.ts;
// what a student sees when a preview is simply not there lives here.

dbTest("an authorized request names the workspace's own upstream", async () => {
	const token = await openPreview(5173);
	const response = await authorize(token, previewHostFor(5173));
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:5173");
	expect(response.body).toBe("");
});

// SPEC.md 24.7: the address dialled and the listener it serves come from
// one agent. Here the edge still holds the workspace's old address while the
// registry has already taken its list from the new one.
dbTest(
	"a preview is refused while its address and its listener list disagree",
	async () => {
		const token = await openPreview(5173);
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);

		await world.db
			.updateTable("workspaces")
			.set({ agent_address: "localhost" })
			.where("id", "=", workspaceId)
			.execute();
		// A few registry ticks to move to the new address, then its list again.
		await new Promise((resolve) => setTimeout(resolve, 250));
		await until(async () => {
			const seen = await world.app.inject({
				method: "GET",
				url: `/workspaces/${workspaceId}/listening`,
				headers: { cookie: alice.cookieHeader() },
			});
			return seen.json().services.length === 1;
		});

		const response = await authorize(token, previewHostFor(5173));
		expect(response.statusCode).toBe(503);
		expect(response.headers["x-portikus-upstream"]).toBeUndefined();
	},
);

dbTest("no preview cookie is 401, saying a Portikus sign-in is needed", async () => {
	const response = await authorize(null, previewHostFor(5173));
	expect(response.statusCode).toBe(401);
	expect(response.headers["x-portikus-upstream"]).toBeUndefined();
	expect(response.body).toContain("Preview needs a Portikus sign-in");
	expect(response.body).toContain(`href="${PUBLIC_URL}/help#student-preview-api"`);
	expect(response.body).not.toContain("Preview session ended");
});

dbTest("an ended preview cookie is 401 and still says the session ended", async () => {
	const token = await openPreview(5173);
	await world.db
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.where("token_hash", "=", hashSessionToken(token))
		.execute();
	const response = await authorize(token, previewHostFor(5173));
	expect(response.statusCode).toBe(401);
	expect(response.body).toContain("Preview session ended");
	expect(response.body).not.toContain("Preview needs a Portikus sign-in");
	// A made-up cookie is not a missing one either.
	const made = await authorize("synthetic-not-a-real-session", previewHostFor(5173));
	expect(made.statusCode).toBe(401);
	expect(made.body).toContain("Preview session ended");
});

dbTest(
	"made-up preview cookies are limited per address, on their own count",
	async () => {
		const host = previewHostFor(5173);
		const from = (ip: string) => ({ extra: { "x-forwarded-for": ip } });
		for (let i = 0; i < 600; i += 1) {
			const miss = await authorize(`made-up-${i}`, host, from("198.51.100.40"));
			expect(miss.statusCode).toBe(401);
		}
		const refused = await authorize("made-up-last", host, from("198.51.100.40"));
		expect(refused.statusCode).toBe(429);
		expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
		// Another address is unaffected, and so are the address's public routes.
		expect((await authorize("made-up", host, from("198.51.100.41"))).statusCode).toBe(
			401,
		);
		const jwks = await world.app.inject({
			url: "/lti/jwks",
			headers: { "x-forwarded-for": "198.51.100.40" },
		});
		expect(jwks.statusCode).not.toBe(429);
	},
);

dbTest("a revoked preview cookie is not counted as made up", async () => {
	const host = previewHostFor(5173);
	const from = { extra: { "x-forwarded-for": "198.51.100.42" } };
	const token = await openPreview(5173);
	await world.db
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.execute();
	for (let i = 0; i < 601; i += 1) {
		expect((await authorize(token, host, from)).statusCode).toBe(401);
	}
	expect((await authorize("made-up", host, from)).statusCode).toBe(401);
});

dbTest(
	"past the miss limit, any real cookie still works and a made-up one gets the network page",
	async () => {
		const host = previewHostFor(5173);
		const from = (ip: string) => ({ extra: { "x-forwarded-for": ip } });
		const inUse = await openPreview(5173);
		const idle = await openPreview(5173);
		for (let i = 0; i < 600; i += 1) {
			await authorize(`made-up-${i}`, host, from("198.51.100.43"));
		}
		// Used a moment ago from elsewhere, so its lookup is held.
		expect((await authorize(inUse, host, from("198.51.100.44"))).statusCode).toBe(200);
		expect((await authorize(inUse, host, from("198.51.100.43"))).statusCode).toBe(200);
		// Not looked up in the last two seconds, but real: still let through.
		expect((await authorize(idle, host, from("198.51.100.43"))).statusCode).toBe(200);
		const guess = await authorize("made-up-again", host, from("198.51.100.43"));
		expect(guess.statusCode).toBe(429);
		expect(guess.body).toContain(
			"Too many preview requests came from your network just now. Wait a minute, then reload this preview.",
		);
	},
);

dbTest("an unknown or revoked preview session is 401", async () => {
	expect((await authorize("nonsense", previewHostFor(5173))).statusCode).toBe(401);

	const token = await openPreview(5173);
	await world.db
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.execute();
	const response = await authorize(token, previewHostFor(5173));
	expect(response.statusCode).toBe(401);
	expect(response.headers["x-portikus-upstream"]).toBeUndefined();
});

dbTest("a preview session dies with its main session", async () => {
	const token = await openPreview(5173);
	expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);

	await world.app.inject({
		method: "POST",
		url: "/auth/logout",
		headers: csrfHeaders(alice, PUBLIC_URL),
	});

	// Sign-out reaches the gateway once the lookup cache window has passed.
	await waitOutLookupCache();
	const response = await authorize(token, previewHostFor(5173));
	expect(response.statusCode).toBe(401);
});

dbTest(
	"an account that must change its password gets no preview (SPEC.md section 5.3)",
	async () => {
		const token = await openPreview(5173);
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);

		await world.db
			.updateTable("users")
			.set({ must_change_password: true })
			.where("oidc_subject", "=", "alice")
			.execute();

		await waitOutLookupCache();
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(403);
	},
);

dbTest(
	"an account that has not accepted the current statement gets no preview (SPEC.md section 5.1)",
	async () => {
		const token = await openPreview(5173);
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);

		await world.db
			.updateTable("users")
			.set({ acceptable_use_version: null })
			.where("oidc_subject", "=", "alice")
			.execute();

		await waitOutLookupCache();
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(403);
	},
);

dbTest(
	"a student gets no preview while the site is staff only, and gets it back after (SPEC.md section 5.1)",
	async () => {
		const token = await openPreview(5173);
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);

		await world.db
			.insertInto("settings")
			.values({ id: 1, shutdown_grace_seconds: 900, staff_only: true })
			.execute();
		try {
			await waitOutLookupCache();
			expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(403);
			await world.db.updateTable("settings").set({ staff_only: false }).execute();
			await waitOutLookupCache();
			expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);
		} finally {
			await world.db.deleteFrom("settings").execute();
		}
	},
);

dbTest(
	"a student whose only course closes gets no preview (SPEC.md section 5.2)",
	async () => {
		const aliceId = (
			await world.db
				.selectFrom("users")
				.select("id")
				.where("oidc_subject", "=", "alice")
				.executeTakeFirstOrThrow()
		).id;
		const courseId = await insertTestLtiMembership(world.db, aliceId);
		const token = await openPreview(5173);
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);

		await world.db
			.updateTable("lti_contexts")
			.set({ closed_at: new Date().toISOString() })
			.where("id", "=", courseId)
			.execute();

		await waitOutLookupCache();
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(403);
	},
);

dbTest("a preview cookie is worthless on another host", async () => {
	const token = await openPreview(5173);
	// Another port of the same workspace, and another workspace's label.
	expect((await authorize(token, previewHostFor(3000))).statusCode).toBe(403);
	expect((await authorize(token, `someone-5173.${SUFFIX}`)).statusCode).toBe(403);
	expect((await authorize(token, "127.0.0.1")).statusCode).toBe(403);
	expect((await authorize(token, `${label}-5173.evil.example`)).statusCode).toBe(403);
});

dbTest("a 403 refusal is audited as preview.denied, once a minute", async () => {
	const token = await openPreview(5173);
	for (let i = 0; i < 3; i++) {
		expect((await authorize(token, previewHostFor(3000))).statusCode).toBe(403);
	}
	// A refusal for a second reason gets its own row.
	const bridged = await authorize(token, previewHostFor(5173), {
		extra: { "x-forwarded-uri": "/__portikus/ports/nope/" },
	});
	expect(bridged.statusCode).toBe(403);
	// 401 answers are the ordinary "sign in first" and are not audited.
	expect((await authorize(null, previewHostFor(5173))).statusCode).toBe(401);

	const rows = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "preview.denied")
		.orderBy("id")
		.execute();
	expect(rows.map((row) => row.metadata)).toEqual([
		{ reason: "host_mismatch", workspaceId, count: 3 },
		{ reason: "invalid_bridge_path", workspaceId, count: 1 },
	]);
	expect(rows.every((row) => row.target === workspaceId)).toBe(true);
	expect(rows.every((row) => row.result === "denied")).toBe(true);
	// No cookie, ticket, host or path reaches the audit row (STACK.md §15).
	const serialized = JSON.stringify(rows.map((row) => row.metadata));
	expect(serialized).not.toContain(token);
	expect(serialized).not.toContain(SUFFIX);
});

dbTest("a workspace that changed hands stops authorizing", async () => {
	const token = await openPreview(5173);
	const bobId = (
		await world.db
			.selectFrom("users")
			.select("id")
			.where("display_name", "!=", "")
			.orderBy("created_at")
			.execute()
	).at(-1)?.id;
	await world.db
		.updateTable("workspaces")
		.set({ owner_user_id: bobId ?? "", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();
	expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(403);
});

dbTest("a stopped workspace explains itself", async () => {
	const token = await openPreview(5173);
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();
	const response = await authorize(token, previewHostFor(5173));
	expect(response.statusCode).toBe(503);
	expect(response.headers["content-type"]).toContain("text/html");
	expect(response.body).toContain("not running");
});

dbTest(
	"a stopped workspace explains itself after its sessions are revoked",
	async () => {
		// Stopping revokes the preview sessions too; the more specific cause wins.
		const token = await openPreview(5173);
		await world.db
			.updateTable("workspaces")
			.set({ state: "stopped", updated_at: new Date().toISOString() })
			.where("id", "=", workspaceId)
			.execute();
		await world.db
			.updateTable("preview_sessions")
			.set({ revoked_at: new Date().toISOString() })
			.execute();
		const response = await authorize(token, previewHostFor(5173));
		expect(response.statusCode).toBe(503);
		expect(response.body).toContain("not running");
		expect(response.headers["x-portikus-upstream"]).toBeUndefined();

		// The revoked cookie proves nothing on another host.
		expect((await authorize(token, previewHostFor(3000))).statusCode).toBe(401);

		// A student who signed out is told to sign in, not about the workspace.
		await world.app.inject({
			method: "POST",
			url: "/auth/logout",
			headers: csrfHeaders(alice, PUBLIC_URL),
		});
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(401);
	},
);

dbTest("a port with nothing listening explains itself", async () => {
	const token = await openPreview(5173);
	await seedListening([]);
	await until(async () => {
		const response = await authorize(token, previewHostFor(5173));
		return response.statusCode === 503;
	});
	const response = await authorize(token, previewHostFor(5173));
	expect(response.body).toContain("Nothing is currently listening on port 5173");
	expect(response.body).toContain("Start your application to reconnect this preview");
});

// ── A listener speaking HTTPS (ADR 0041) ──

const SCHEME = "x-portikus-upstream-scheme";

dbTest("a port speaking HTTPS is authorized with the https scheme", async () => {
	const token = await openPreview(5173);
	await seedListening([{ port: 5173, protocolHint: "https" }]);
	await until(
		async () =>
			(await authorize(token, previewHostFor(5173))).headers[SCHEME] === "https",
	);
	const response = await authorize(token, previewHostFor(5173));
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:5173");
	expect(response.body).toBe("");
});

dbTest("a plain HTTP port is authorized with the http scheme", async () => {
	const token = await openPreview(5173);
	await seedListening([{ port: 5173, protocolHint: "http" }]);
	await until(
		async () => (await authorize(token, previewHostFor(5173))).statusCode === 200,
	);
	const response = await authorize(token, previewHostFor(5173));
	expect(response.headers[SCHEME]).toBe("http");
});

dbTest("an unknown protocol hint previews over http", async () => {
	const token = await openPreview(5173);
	await seedListening([{ port: 5173, protocolHint: "unknown" }]);
	await until(
		async () => (await authorize(token, previewHostFor(5173))).statusCode === 200,
	);
	expect((await authorize(token, previewHostFor(5173))).headers[SCHEME]).toBe("http");
});

dbTest("the scheme follows the listener as it changes", async () => {
	const token = await openPreview(5173);
	await seedListening([{ port: 5173, protocolHint: "https" }]);
	await until(
		async () =>
			(await authorize(token, previewHostFor(5173))).headers[SCHEME] === "https",
	);
	await seedListening([{ port: 5173, protocolHint: "http" }]);
	await until(
		async () =>
			(await authorize(token, previewHostFor(5173))).headers[SCHEME] === "http",
	);
});

dbTest("a client-sent scheme header is never trusted", async () => {
	const token = await openPreview(5173);
	await seedListening([{ port: 5173, protocolHint: "http" }]);
	await until(
		async () => (await authorize(token, previewHostFor(5173))).statusCode === 200,
	);
	const forged = await authorize(token, previewHostFor(5173), {
		extra: { [SCHEME]: "https", "x-portikus-upstream": "10.9.9.9:443" },
	});
	expect(forged.headers[SCHEME]).toBe("http");
	expect(forged.headers["x-portikus-upstream"]).toBe("127.0.0.1:5173");
});

dbTest("a bridge to a port speaking HTTPS names the https scheme", async () => {
	await seedListening([
		{ port: 5173 },
		{ port: 3000, protocolHint: "https", previewReachability: "unknown" },
	]);
	await listeningPorts(2);
	const token = await openPreview(5173);
	const response = await authorize(token, previewHostFor(5173), {
		extra: { "x-forwarded-uri": "/__portikus/ports/3000/api" },
	});
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:3000");
	expect(response.headers[SCHEME]).toBe("https");
	expect(world.agent.forwards.get(workspaceId)).toContain(3000);
});

dbTest("an HTTPS port is never authorized for the wrong caller", async () => {
	const token = await openPreview(5173);
	await seedListening([{ port: 5173, protocolHint: "https" }]);
	await until(
		async () =>
			(await authorize(token, previewHostFor(5173))).headers[SCHEME] === "https",
	);
	// No cookie, a forged cookie, another port's host, and a remote caller.
	for (const response of [
		await authorize(null, previewHostFor(5173)),
		await authorize("nonsense", previewHostFor(5173)),
		await authorize(token, previewHostFor(3000)),
		await authorize(token, previewHostFor(5173), { remoteAddress: "10.1.2.3" }),
	]) {
		expect(response.statusCode).toBeGreaterThanOrEqual(400);
		expect(response.headers["x-portikus-upstream"]).toBeUndefined();
		expect(response.headers[SCHEME]).toBeUndefined();
	}
});

dbTest("only loopback may ask for an authorization", async () => {
	const token = await openPreview(5173);
	const response = await authorize(token, previewHostFor(5173), {
		remoteAddress: "10.1.2.3",
	});
	expect(response.statusCode).toBe(403);
	expect(response.headers["x-portikus-upstream"]).toBeUndefined();
});

dbTest("a preview session of one user never serves another", async () => {
	// Bob gets his own running workspace and preview.
	const bobWorkspace = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(bob, PUBLIC_URL),
		})
	).json().id;
	await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			agent_token: `${AGENT_TOKEN}:${bobWorkspace}`,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", bobWorkspace)
		.execute();

	const aliceToken = await openPreview(5173);
	const bobLabel = (
		await world.db
			.selectFrom("workspaces")
			.select("label")
			.where("id", "=", bobWorkspace)
			.executeTakeFirstOrThrow()
	).label;

	// Alice's cookie on Bob's preview host resolves to nothing.
	const response = await authorize(aliceToken, previewHostFor(5173, bobLabel));
	expect(response.statusCode).toBe(403);
	expect(response.headers["x-portikus-upstream"]).toBeUndefined();
});

// ── The framing probe (BROWSER-HANDLING.md §12) ──

/** Start a real application inside the fake agent and wait for the registry. */
async function startApp(
	frameOptions?: string,
	delayMs = 0,
	https = false,
): Promise<number> {
	const created = await fetch(`http://127.0.0.1:${world.agent.port}/__test/app`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			key: workspaceId,
			title: "Framing",
			frameOptions,
			delayMs,
			https,
		}),
	});
	expect(created.status).toBe(201);
	const { port } = (await created.json()) as { port: number };
	await until(async () => {
		const seen = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/listening`,
			headers: { cookie: alice.cookieHeader() },
		});
		return (seen.json().services as { port: number }[]).some(
			(one) => one.port === port,
		);
	});
	return port;
}

async function embeddable(
	port: number,
	id: string = workspaceId,
	jar: CookieJar = alice,
) {
	return world.app.inject({
		method: "GET",
		url: `/workspaces/${id}/preview/embeddable?port=${port}`,
		headers: { cookie: jar.cookieHeader() },
	});
}

// ── The TLS probe runs only when a preview asks ──

dbTest("discovering a port does not probe it", async () => {
	const port = await startApp(undefined, 0, true);
	const listed = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/listening`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(listed.statusCode).toBe(200);
	expect(world.agent.probes.get(workspaceId)).toBeUndefined();
	expect(
		(listed.json().services as { port: number; protocolHint: string }[]).find(
			(one) => one.port === port,
		)?.protocolHint,
	).toBe("unknown");
});

dbTest(
	"the gateway's first request probes the port once and later ones reuse it",
	async () => {
		const port = await startApp(undefined, 0, true);
		const token = await openPreview(port);
		expect(world.agent.probes.get(workspaceId)).toBeUndefined();
		const first = await authorize(token, previewHostFor(port));
		expect(first.statusCode).toBe(200);
		expect(first.headers[SCHEME]).toBe("https");
		const second = await authorize(token, previewHostFor(port));
		expect(second.headers[SCHEME]).toBe("https");
		expect(world.agent.probes.get(workspaceId)).toEqual([port]);
	},
);

dbTest(
	"the Preview tab's first look probes the port and reaches it over TLS",
	async () => {
		const port = await startApp(undefined, 0, true);
		const response = await embeddable(port);
		expect(response.json()).toEqual({ embeddable: true });
		await embeddable(port);
		expect(world.agent.probes.get(workspaceId)).toEqual([port]);
	},
);

dbTest("an ordinary application is reported as embeddable", async () => {
	const port = await startApp();
	const response = await embeddable(port);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({ embeddable: true });
});

dbTest("an HTTPS application is probed over HTTPS", async () => {
	const port = await startApp("DENY", 0, true);
	const response = await embeddable(port);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({ embeddable: false, reason: "x-frame-options" });
});

dbTest(
	"an application that refuses framing is reported as not embeddable",
	async () => {
		const port = await startApp("DENY");
		const response = await embeddable(port);
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({
			embeddable: false,
			reason: "x-frame-options",
		});
	},
);

dbTest("the probe never returns anything the application served", async () => {
	const port = await startApp();
	const response = await embeddable(port);
	// The test app's page says "Framing"; only the verdict comes back.
	expect(response.body).not.toContain("Framing");
	expect(Object.keys(response.json())).toEqual(["embeddable"]);
});

dbTest(
	"a port the registry does not vouch for is unreachable, not probed",
	async () => {
		// 5174 is not in the registry at all, so no upstream can be named.
		const response = await embeddable(5174);
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ embeddable: false, reason: "unreachable" });
	},
);

dbTest("an application that does not answer is unreachable", async () => {
	// A port this test bound and closed, so nothing else on the machine answers it.
	const port = await closedPort();
	await seedListening([{ port }]);
	await until(async () => {
		const seen = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/listening`,
			headers: { cookie: alice.cookieHeader() },
		});
		return seen.json().services.some((one: { port: number }) => one.port === port);
	});
	const response = await embeddable(port);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({ embeddable: false, reason: "unreachable" });
});

dbTest("the probe refuses a port policy does not allow", async () => {
	const response = await embeddable(22);
	expect(response.statusCode).toBe(403);
});

dbTest("one student cannot probe another's workspace", async () => {
	const bobs = await bobsWorkspace();
	const response = await embeddable(5173, bobs.id);
	expect(response.statusCode).toBe(404);
});

dbTest(
	"grants and probes share one per-minute budget",
	async () => {
		// The probe does real work on the student's behalf — it holds an
		// outbound socket for up to three seconds — so it is counted with the
		// grants rather than being free. Each test builds a fresh server, so
		// the window starts empty here.
		// 5174 is not in the registry, so each probe answers at once.
		for (let made = 0; made < 30; made += 1) {
			expect((await embeddable(5174)).statusCode).toBe(200);
		}
		const probe = await embeddable(5174);
		expect(probe.statusCode).toBe(429);
		expect(probe.json().code).toBe("PREVIEW_RATE_LIMITED");
		// The grant route shares the same spent budget.
		expect((await grant(alice, workspaceId, 5173)).statusCode).toBe(429);
		// Another student's budget is their own.
		const bobs = await bobsWorkspace();
		expect((await embeddable(5174, bobs.id, bob)).statusCode).toBe(200);
	},
	20_000,
);

dbTest(
	"two probes of the same port at once ask the application once",
	async () => {
		const port = await startApp(undefined, 300);
		world.agent.appHits.set(port, 0);
		const [first, second] = await Promise.all([embeddable(port), embeddable(port)]);
		expect(first.statusCode).toBe(200);
		expect(second.statusCode).toBe(200);
		expect(first.json()).toEqual({ embeddable: true });
		expect(second.json()).toEqual(first.json());
		expect(world.agent.appHits.get(port)).toBe(1);
	},
	20_000,
);

dbTest(
	"two probes of different ports at once are answered one at a time",
	async () => {
		const open = await startApp(undefined, 300);
		const refusing = await startApp("DENY", 300);
		world.agent.appHits.set(open, 0);
		world.agent.appHits.set(refusing, 0);
		const [first, second] = await Promise.all([embeddable(open), embeddable(refusing)]);
		// Each port gets its own answer; neither reuses the other's.
		expect(first.json()).toEqual({ embeddable: true });
		expect(second.json()).toEqual({
			embeddable: false,
			reason: "x-frame-options",
		});
		expect(world.agent.appHits.get(open)).toBe(1);
		expect(world.agent.appHits.get(refusing)).toBe(1);
	},
	20_000,
);

dbTest("the probe needs a session", async () => {
	const response = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/preview/embeddable?port=5173`,
	});
	expect(response.statusCode).toBe(401);
});

dbTest(
	"a student holds at most fifty live preview sessions",
	async () => {
		// Nothing else bounds how many previews one main session can open, so
		// the oldest gives way rather than the table growing without limit.
		// The sessions are made through the store so the grant rate limit,
		// which is a separate guard, does not decide this test.
		const first = await openPreview(5173);
		const row = await world.db
			.selectFrom("preview_sessions")
			.select(["user_id", "session_id"])
			.executeTakeFirstOrThrow();

		const tokens = [first];
		for (let opened = 0; opened < 51; opened += 1) {
			tokens.push(
				await createPreviewSession(world.db, {
					userId: row.user_id,
					sessionId: row.session_id,
					workspaceId,
					port: 5173,
					previewHost: previewHostFor(5173),
				}),
			);
		}

		const live = await world.db
			.selectFrom("preview_sessions")
			.select("id")
			.where("revoked_at", "is", null)
			.execute();
		expect(live.length).toBe(50);

		// The oldest gave way; the newest still opens the preview.
		expect(
			(await authorize(tokens[0] as string, previewHostFor(5173))).statusCode,
		).toBe(401);
		expect(
			(await authorize(tokens[51] as string, previewHostFor(5173))).statusCode,
		).toBe(200);
	},
	30_000,
);

// ── Reset (BROWSER-HANDLING.md §16.4) ──

dbTest("reset expires the application's own cookies as well as ours", async () => {
	const token = await openPreview(5173);
	const response = await world.app.inject({
		method: "GET",
		url: "/__portikus/reset",
		headers: {
			"x-forwarded-host": previewHostFor(5173),
			cookie: `${COOKIE}=${token}; session=abc; cart=42`,
		},
	});
	expect(response.statusCode).toBe(200);
	// Clear-Site-Data cannot clear cookies without signing the student out
	// of Portikus, so each name that arrived is sent back expired.
	expect(response.headers["clear-site-data"]).toBe('"storage"');
	const names = (response.cookies as { name: string; value: string }[]).map(
		(one) => one.name,
	);
	expect(names).toContain("session");
	expect(names).toContain("cart");
	expect(names).toContain(COOKIE);
	for (const cookie of response.cookies as { value: string }[]) {
		expect(cookie.value).toBe("");
	}
	const raw = response.headers["set-cookie"] as string[];
	expect(raw.some((one) => one.startsWith("session=; Path=/; Max-Age=0"))).toBe(true);
});

dbTest(
	"a reset from another site expires the application's partitioned cookies",
	async () => {
		const expiries = async (site: string) => {
			const response = await world.app.inject({
				method: "GET",
				url: "/__portikus/reset",
				headers: {
					"x-forwarded-host": previewHostFor(5173),
					"sec-fetch-site": site,
					cookie: "session=abc",
				},
			});
			return (response.headers["set-cookie"] as string[]).filter((one) =>
				one.startsWith("session="),
			);
		};
		// A cookie set inside a cross-site frame is partitioned and SameSite=None,
		// and a browser ignores an expiry that does not carry the same attributes.
		const [crossSite] = await expiries("cross-site");
		expect(crossSite).toContain("Max-Age=0");
		expect(crossSite).toContain("SameSite=None");
		expect(crossSite).toContain("Partitioned");
		expect(crossSite).toContain("Secure");

		const [sameSite] = await expiries("same-site");
		expect(sameSite).toContain("Max-Age=0");
		expect(sameSite).not.toContain("SameSite=None");
		expect(sameSite).not.toContain("Partitioned");
	},
);

dbTest("resetting a workspace's previews revokes its sessions", async () => {
	const token = await openPreview(5173);
	const response = await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/preview/reset`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	expect(response.statusCode).toBe(204);
	expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(401);
});

dbTest("reset closes the workspace's loopback forwards", async () => {
	await seedListening([{ port: 3000, previewReachability: "unknown" }]);
	await until(() => world.agent.listening.get(workspaceId)?.length === 1);
	expect((await grant(alice, workspaceId, 3000)).statusCode).toBe(201);
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([3000]);

	await until(async () => {
		const seen = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/listening`,
			headers: { cookie: alice.cookieHeader() },
		});
		return seen.json().services[0]?.previewReachability === "forwarded";
	});

	await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/preview/reset`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([]);
});

dbTest("the reset page clears the cookie and stored data", async () => {
	const token = await openPreview(5173);
	const response = await world.app.inject({
		method: "GET",
		url: "/__portikus/reset",
		headers: {
			"x-forwarded-host": previewHostFor(5173),
			cookie: `${COOKIE}=${token}`,
		},
	});
	expect(response.statusCode).toBe(200);
	expect(response.headers["clear-site-data"]).toBe('"storage"');
	expect(String(response.headers["set-cookie"])).toContain(`${COOKIE}=`);
	expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(401);
});

dbTest("a reset from another site clears the partitioned cookie", async () => {
	const response = await world.app.inject({
		method: "GET",
		url: "/__portikus/reset",
		headers: {
			"x-forwarded-host": previewHostFor(5173),
			"sec-fetch-site": "cross-site",
		},
	});
	const header = String(response.headers["set-cookie"]);
	expect(header).toContain(`${COOKIE}=`);
	expect(header).toContain("SameSite=None");
	expect(header).toContain("Partitioned");

	const sameSite = await world.app.inject({
		method: "GET",
		url: "/__portikus/reset",
		headers: {
			"x-forwarded-host": previewHostFor(5173),
			"sec-fetch-site": "same-site",
		},
	});
	expect(String(sameSite.headers["set-cookie"])).toContain("SameSite=Strict");
	expect(String(sameSite.headers["set-cookie"])).not.toContain("Partitioned");
});

dbTest("the reset page clears browser data even with no preview cookie", async () => {
	// An unauthenticated caller gets the same answer, so the most it can do
	// is clear its own browser's data for this origin
	// (BROWSER-HANDLING.md §16.4).
	const response = await world.app.inject({
		method: "GET",
		url: "/__portikus/reset",
		headers: { "x-forwarded-host": previewHostFor(5173) },
	});
	expect(response.statusCode).toBe(200);
	expect(response.headers["clear-site-data"]).toBe('"storage"');
	expect(String(response.headers["set-cookie"])).toContain(`${COOKIE}=`);
	expect(response.headers["cache-control"]).toBe("no-store");
	expect(response.headers["referrer-policy"]).toBe("no-referrer");
});

dbTest("a reset with no cookie leaves another browser's session alone", async () => {
	const token = await openPreview(5173);
	await world.app.inject({
		method: "GET",
		url: "/__portikus/reset",
		headers: { "x-forwarded-host": previewHostFor(5173) },
	});
	expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);
});

// ── Lifecycle (BROWSER-HANDLING.md §9.2) ──

dbTest("a workspace leaving running revokes its previews", async () => {
	const token = await openPreview(5173);
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();
	await until(async () => {
		const rows = await world.db
			.selectFrom("preview_sessions")
			.select("revoked_at")
			.execute();
		return rows.every((row) => row.revoked_at !== null);
	});
	// The preview stops working; the student is told why (the stopped page).
	const stopped = await authorize(token, previewHostFor(5173));
	expect(stopped.statusCode).toBe(503);
	expect(stopped.headers["x-portikus-upstream"]).toBeUndefined();
	// The Preview tab frames this page through the wrapper, so its policy names the wrapper's origin and the control plane.
	expect(stopped.headers["content-security-policy"]).toContain(
		`frame-ancestors 'self' ${new URL(PUBLIC_URL).origin}`,
	);

	// Starting the workspace again does not bring the revoked session back.
	await world.db
		.updateTable("workspaces")
		.set({ state: "running", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();
	expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(401);
});

dbTest("the grant is bound to the session that asked for it", async () => {
	const created = await grant(alice, workspaceId, 5173);
	const grants = await world.db
		.selectFrom("preview_grants")
		.select(["session_id", "user_id", "preview_host", "port"])
		.execute();
	expect(grants).toHaveLength(1);
	expect(grants[0]?.preview_host).toBe(previewHostFor(5173));
	expect(grants[0]?.port).toBe(5173);
	// The row carries the hash of the session cookie, never the cookie.
	expect(grants[0]?.session_id).toHaveLength(64);
	expect(grants[0]?.session_id).not.toBe(ticketOf(created.json().bootstrapUrl));
});

dbTest("no request line carries a bootstrap ticket or a preview cookie", async () => {
	// A logger of its own, so only this app's lines are read.
	const { logger, lines } = collectingLogger();
	const logged = buildTestServer(
		world.db,
		world.mock.issuer,
		{ AGENT_PORT: world.agent.port },
		logger,
	);
	await logged.listen({ port: 0, host: "127.0.0.1" });
	try {
		const jar = new CookieJar();
		await loginAs(logged, "alice", jar);
		const created = await logged.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/preview-grants`,
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { port: 5173, presentation: "embedded" },
		});
		const ticket = ticketOf(created.json().bootstrapUrl);
		const done = await logged.inject({
			method: "GET",
			url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}`,
			headers: { "x-forwarded-host": previewHostFor(5173) },
		});
		const token = previewCookie(done);
		await logged.inject({
			method: "GET",
			url: "/preview/authorize",
			remoteAddress: "127.0.0.1",
			headers: {
				"x-forwarded-host": previewHostFor(5173),
				cookie: `${COOKIE}=${token}`,
			},
		});

		const text = JSON.stringify(lines);
		expect(text).not.toContain(ticket);
		expect(text).not.toContain(token);
		expect(text).not.toContain("?t=");
	} finally {
		await logged.close();
	}
});

dbTest("only the hash of a ticket and a token is stored", async () => {
	const created = await grant(alice, workspaceId, 5173);
	const ticket = ticketOf(created.json().bootstrapUrl);
	const done = await bootstrap(previewHostFor(5173), ticket);
	const token = previewCookie(done);

	const storedTicket = await world.db
		.selectFrom("preview_grants")
		.select("ticket_hash")
		.executeTakeFirstOrThrow();
	expect(storedTicket.ticket_hash).toBe(hashSessionToken(ticket));
	expect(storedTicket.ticket_hash).not.toBe(ticket);

	const storedToken = await world.db
		.selectFrom("preview_sessions")
		.select("token_hash")
		.executeTakeFirstOrThrow();
	expect(storedToken.token_hash).toBe(hashSessionToken(token));
	expect(storedToken.token_hash).not.toBe(token);
});

// ── The same-origin port bridge (BROWSER-HANDLING.md §14, pattern 2) ──

/** Authorize a request whose path asks the bridge for another port. */
async function bridge(token: string, uri: string) {
	return authorize(token, previewHostFor(5173), {
		extra: { "x-forwarded-uri": uri },
	});
}

/** Wait until the registry lists this many ports for the workspace. */
async function listeningPorts(count: number): Promise<void> {
	await until(async () => {
		const seen = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/listening`,
			headers: { cookie: alice.cookieHeader() },
		});
		return seen.json().services.length === count;
	});
}

dbTest("the bridge authorizes another port of the same workspace", async () => {
	await seedListening([{ port: 5173 }, { port: 8000 }]);
	await listeningPorts(2);
	const token = await openPreview(5173);

	const response = await bridge(token, "/__portikus/ports/8000/api/users?q=1");
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:8000");
});

dbTest("a request without the prefix still serves the session's own port", async () => {
	await seedListening([{ port: 5173 }, { port: 8000 }]);
	await listeningPorts(2);
	const token = await openPreview(5173);

	const response = await bridge(token, "/api/users");
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:5173");
});

dbTest("the bridge refuses a denied port", async () => {
	await seedListening([{ port: 5173 }, { port: 22 }]);
	await listeningPorts(2);
	const token = await openPreview(5173);

	const response = await bridge(token, "/__portikus/ports/22/");
	expect(response.statusCode).toBe(403);
	expect(response.headers["x-portikus-upstream"]).toBeUndefined();
});

dbTest("the bridge explains a port with nothing listening", async () => {
	const token = await openPreview(5173);
	const response = await bridge(token, "/__portikus/ports/4000/api");
	expect(response.statusCode).toBe(503);
	expect(response.body).toContain("Nothing is currently listening on port 4000");
	expect(response.headers["x-portikus-upstream"]).toBeUndefined();
});

dbTest("the bridge never reaches another workspace's port", async () => {
	const bobWorkspace = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(bob, PUBLIC_URL),
		})
	).json().id;
	await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			agent_token: `${AGENT_TOKEN}:${bobWorkspace}`,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", bobWorkspace)
		.execute();
	await fetch(`http://127.0.0.1:${world.agent.port}/__test/listening`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: bobWorkspace, services: [{ port: 9000 }] }),
	});
	await until(async () => {
		const seen = await world.app.inject({
			method: "GET",
			url: `/workspaces/${bobWorkspace}/listening`,
			headers: { cookie: bob.cookieHeader() },
		});
		return seen.json().services.length === 1;
	});

	const token = await openPreview(5173);
	const response = await bridge(token, "/__portikus/ports/9000/api");
	expect(response.statusCode).toBe(503);
	expect(response.headers["x-portikus-upstream"]).toBeUndefined();
});

dbTest("a malformed bridge path is refused", async () => {
	await seedListening([{ port: 5173 }, { port: 8000 }]);
	await listeningPorts(2);
	const token = await openPreview(5173);

	for (const uri of [
		"/__portikus/ports/08000/api",
		"/__portikus/ports/+8000/api",
		"/__portikus/ports/-8000/api",
		"/__portikus/ports/8000x/api",
		"/__portikus/ports/8e3/api",
		"/__portikus/ports/65536/api",
		"/__portikus/ports/0/api",
		"/__portikus/ports/8000",
		"/__portikus/ports/",
	]) {
		const response = await bridge(token, uri);
		expect({ uri, status: response.statusCode }).toEqual({ uri, status: 403 });
		expect(response.headers["x-portikus-upstream"]).toBeUndefined();
	}
});

dbTest(
	"the bridge upstream still comes only from the workspace row (SPEC 24.7)",
	async () => {
		await seedListening([{ port: 5173 }, { port: 8000 }]);
		await listeningPorts(2);
		const token = await openPreview(5173);

		const response = await authorize(token, previewHostFor(5173), {
			extra: {
				"x-forwarded-uri": "/__portikus/ports/8000/api",
				"x-portikus-upstream": "169.254.169.254:80",
				"x-forwarded-for": "169.254.169.254",
				host: "169.254.169.254",
			},
		});
		expect(response.statusCode).toBe(200);
		expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:8000");
	},
);

dbTest("a loopback-only bridge port gets a forward", async () => {
	await seedListening([{ port: 5173 }, { port: 3000, previewReachability: "unknown" }]);
	await listeningPorts(2);
	const token = await openPreview(5173);

	const response = await bridge(token, "/__portikus/ports/3000/api");
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:3000");
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([3000]);
});

dbTest("a workspace may not hold open forwards without end", async () => {
	const ports = [3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009];
	await seedListening([
		{ port: 5173 },
		...ports.map((port) => ({ port, previewReachability: "unknown" as const })),
	]);
	await listeningPorts(ports.length + 1);
	const token = await openPreview(5173);

	for (const port of ports.slice(0, 8)) {
		expect((await bridge(token, `/__portikus/ports/${port}/api`)).statusCode).toBe(200);
	}
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toHaveLength(8);

	// The ninth is refused, and the student is told rather than proxied.
	const refused = await bridge(token, "/__portikus/ports/3009/api");
	expect(refused.statusCode).toBe(503);
	expect(refused.headers["x-portikus-upstream"]).toBeUndefined();

	// A grant for that port is refused the same way.
	const denied = await grant(alice, workspaceId, 3009);
	expect(denied.statusCode).toBe(409);
	expect(denied.json().code).toBe("PREVIEW_FORWARD_FAILED");
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toHaveLength(8);
});

dbTest("a bridge forward closes when the port stops listening", async () => {
	await seedListening([{ port: 5173 }, { port: 3000, previewReachability: "unknown" }]);
	await listeningPorts(2);
	const token = await openPreview(5173);
	expect((await bridge(token, "/__portikus/ports/3000/api")).statusCode).toBe(200);
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([3000]);

	await seedListening([{ port: 5173 }]);
	await until(() => (world.agent.forwards.get(workspaceId)?.size ?? 0) === 0);
});

dbTest("a bridge forward stays open while another session is using it", async () => {
	await seedListening([{ port: 5173 }, { port: 3000, previewReachability: "unknown" }]);
	await listeningPorts(2);
	const first = await openPreview(5173);
	const second = await openPreview(5173);
	expect((await bridge(first, "/__portikus/ports/3000/api")).statusCode).toBe(200);
	expect((await bridge(second, "/__portikus/ports/3000/api")).statusCode).toBe(200);
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([3000]);

	// The first session ends; the second is still bridging that port.
	const reset = await world.app.inject({
		method: "GET",
		url: "/__portikus/reset",
		headers: {
			"x-forwarded-host": previewHostFor(5173),
			cookie: `${COOKIE}=${first}`,
		},
	});
	expect(reset.statusCode).toBe(200);
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([3000]);
	expect((await bridge(second, "/__portikus/ports/3000/api")).statusCode).toBe(200);
});

dbTest("a bridge forward closes when the preview session ends", async () => {
	await seedListening([{ port: 5173 }, { port: 3000, previewReachability: "unknown" }]);
	await listeningPorts(2);
	const token = await openPreview(5173);
	expect((await bridge(token, "/__portikus/ports/3000/api")).statusCode).toBe(200);
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([3000]);

	const reset = await world.app.inject({
		method: "GET",
		url: "/__portikus/reset",
		headers: {
			"x-forwarded-host": previewHostFor(5173),
			cookie: `${COOKIE}=${token}`,
		},
	});
	expect(reset.statusCode).toBe(200);
	expect([...(world.agent.forwards.get(workspaceId) ?? [])]).toEqual([]);
	expect((await bridge(token, "/__portikus/ports/3000/api")).statusCode).toBe(401);
});

// ── Activity for idle stop (ADR 0032) ──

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

async function pendingIdleStop(): Promise<void> {
	await world.db
		.updateTable("workspaces")
		.set({
			last_activity_at: null,
			idle_stop_at: new Date(Date.now() + 5 * 60_000).toISOString(),
		})
		.where("id", "=", workspaceId)
		.execute();
}

dbTest(
	"assets, fetches, sockets and script reloads in a preview are not activity",
	async () => {
		const token = await openPreview(5173);
		await pendingIdleStop();
		const cases: Record<string, string>[] = [
			{ "sec-fetch-dest": "script" },
			{ "sec-fetch-dest": "style" },
			{ "sec-fetch-dest": "image", "sec-fetch-user": "?1" },
			{ "sec-fetch-dest": "empty" },
			{ "sec-fetch-dest": "iframe" },
			// A reload the page started by script carries no Sec-Fetch-User.
			{ "sec-fetch-dest": "document" },
			{ "sec-fetch-dest": "document", "sec-fetch-user": "?0" },
			{},
		];
		for (const extra of cases) {
			const response = await authorize(token, previewHostFor(5173), { extra });
			expect(response.statusCode).toBe(200);
		}
		const row = await activityRow();
		expect(row.last_activity_at).toBeNull();
		expect(row.idle_stop_at).not.toBeNull();
	},
);

dbTest("a refused page load is not activity", async () => {
	const token = await openPreview(5173);
	await pendingIdleStop();
	const response = await authorize(token, previewHostFor(3000), {
		extra: { "sec-fetch-dest": "document", "sec-fetch-user": "?1" },
	});
	expect(response.statusCode).toBe(403);
	expect((await activityRow()).last_activity_at).toBeNull();
});

dbTest(
	"a user-started page load in a preview is activity, at most once a minute",
	async () => {
		const token = await openPreview(5173);
		await pendingIdleStop();
		const load = () =>
			authorize(token, previewHostFor(5173), {
				extra: { "sec-fetch-dest": "document", "sec-fetch-user": "?1" },
			});

		expect((await load()).statusCode).toBe(200);
		let row = await activityRow();
		expect(row.last_activity_at).not.toBeNull();
		expect(row.idle_stop_at).toBeNull();

		// A second load inside the minute writes nothing.
		await pendingIdleStop();
		expect((await load()).statusCode).toBe(200);
		row = await activityRow();
		expect(row.last_activity_at).toBeNull();
		expect(row.idle_stop_at).not.toBeNull();
	},
);

dbTest("a user-started load in the Preview tab iframe is activity", async () => {
	const token = await openPreview(5173);
	await pendingIdleStop();
	const response = await authorize(token, previewHostFor(5173), {
		extra: { "sec-fetch-dest": "iframe", "sec-fetch-user": "?1" },
	});
	expect(response.statusCode).toBe(200);
	const row = await activityRow();
	expect(row.last_activity_at).not.toBeNull();
	expect(row.idle_stop_at).toBeNull();
});

dbTest(
	"the wrapper page's request is the activity, and the app frame inside it adds none",
	async () => {
		const token = await openPreview(5173);
		await pendingIdleStop();

		// Caddy authorizes the wrapper request with its path rewritten to `/`; a
		// user opening or reloading the Preview tab makes it a user navigation.
		const wrapper = await authorize(token, previewHostFor(5173), {
			extra: { "sec-fetch-dest": "iframe", "sec-fetch-user": "?1" },
		});
		expect(wrapper.statusCode).toBe(200);
		let row = await activityRow();
		expect(row.last_activity_at).not.toBeNull();
		expect(row.idle_stop_at).toBeNull();

		// The wrapper's own frame loads the app: an iframe request the user did
		// not start, so it is authorized and writes nothing.
		await pendingIdleStop();
		const inner = await authorize(token, previewHostFor(5173), {
			extra: { "sec-fetch-dest": "iframe" },
		});
		expect(inner.statusCode).toBe(200);
		expect(inner.headers["x-portikus-upstream"]).toBeDefined();
		row = await activityRow();
		expect(row.last_activity_at).toBeNull();
		expect(row.idle_stop_at).not.toBeNull();
	},
);

// ── Load limits (ADR 0034 rulings 10 to 12) ──

dbTest(
	"a stopped workspace is refused once the lookup cache window passes",
	async () => {
		const token = await openPreview(5173);
		// Fills the cache with the running workspace.
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);
		await world.db
			.updateTable("workspaces")
			.set({ state: "stopped", updated_at: new Date().toISOString() })
			.where("id", "=", workspaceId)
			.execute();
		await waitOutLookupCache();
		const response = await authorize(token, previewHostFor(5173));
		expect(response.statusCode).toBe(503);
		expect(response.headers["x-portikus-upstream"]).toBeUndefined();
	},
);

dbTest(
	"cached rows still get every request check: another host is refused",
	async () => {
		const token = await openPreview(5173);
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);
		expect((await authorize(token, previewHostFor(3000))).statusCode).toBe(403);
		expect(
			(await authorize(token, previewHostFor(5173), { remoteAddress: "10.1.2.3" }))
				.statusCode,
		).toBe(403);
	},
);

dbTest(
	"one preview session gets 2,000 requests per 10 seconds, then a 429 page",
	async () => {
		const token = await openPreview(5173);
		const other = await openPreview(5173);
		for (let i = 0; i < PREVIEW_SESSION_CAP; i++) {
			const ok = await authorize(token, previewHostFor(5173));
			if (ok.statusCode !== 200) throw new Error(`request ${i} got ${ok.statusCode}`);
		}
		const refused = await authorize(token, previewHostFor(5173));
		expect(refused.statusCode).toBe(429);
		expect(refused.body).toContain("Too many requests");
		expect(refused.headers["x-portikus-upstream"]).toBeUndefined();
		expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
		// Another preview session of the same student is not held.
		expect((await authorize(other, previewHostFor(5173))).statusCode).toBe(200);
	},
	60_000,
);

// ── A browser that blocks the embedded cookie (BROWSER-HANDLING.md §7.2) ──

/** The code an embedded bootstrap shares with the frame address that follows it. */
const FRAME_CODE = "Zr4Lq0w9sJ2mV7cY1nP5xA";

/** An embedded bootstrap fetched with the frame code, as the Portikus page does. */
async function embeddedBootstrap(host: string, code: string, extra = {}) {
	const created = await grant(alice, workspaceId, 5173);
	const ticket = ticketOf(created.json().bootstrapUrl);
	return world.app.inject({
		method: "GET",
		url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}&b=${code}`,
		headers: { "x-forwarded-host": host, "sec-fetch-dest": "empty", ...extra },
	});
}

/** A cookie-less load of the wrapper page, as Caddy asks about it. */
async function framedWithoutCookie(host: string, uri: string, from = "127.0.0.1") {
	return authorize(null, host, {
		extra: {
			"sec-fetch-dest": "iframe",
			"x-forwarded-uri": uri,
			"x-forwarded-for": from,
		},
	});
}

dbTest(
	"a framed request with the bootstrap's code and no cookie says the browser blocked it",
	async () => {
		const host = previewHostFor(5173);
		expect((await embeddedBootstrap(host, FRAME_CODE)).statusCode).toBe(200);
		const response = await framedWithoutCookie(host, `/?b=${FRAME_CODE}`);
		expect(response.statusCode).toBe(401);
		expect(response.body).toContain("blocked");
		expect(response.body).not.toContain("Preview session ended");
		// The way out opens the same preview in its own tab, from Portikus.
		expect(response.body).toContain(
			`href="${PUBLIC_URL}/workspaces/${workspaceId}/preview/5173/open"`,
		);
		expect(response.body).toContain('target="_blank"');
		expect(response.body).toContain("Open in new tab");
	},
);

dbTest(
	"two clients behind one address get identical refusals (SPEC.md §24.7)",
	async () => {
		const host = previewHostFor(5173);
		const campus = "198.51.100.90";
		expect(
			(await embeddedBootstrap(host, FRAME_CODE, { "x-forwarded-for": campus }))
				.statusCode,
		).toBe(200);
		// A second client on the same network knows neither the cookie nor the
		// code: a just-opened preview and a name nobody opened look the same.
		const answers = [
			await framedWithoutCookie(host, "/", campus),
			await framedWithoutCookie(host, "/?b=someone-elses-guess-00", campus),
			await framedWithoutCookie(previewHostFor(3000), "/", campus),
			await authorize(null, host, {
				extra: { "sec-fetch-dest": "document", "x-forwarded-for": campus },
			}),
		];
		for (const answer of answers) {
			expect(answer.statusCode).toBe(401);
			expect(answer.body).toBe(answers[0]?.body);
			expect(answer.body).toContain("Preview needs a Portikus sign-in");
			expect(answer.body).not.toContain(workspaceId);
		}
	},
);

dbTest("the code works only on its own host and only framed", async () => {
	const host = previewHostFor(5173);
	await embeddedBootstrap(host, FRAME_CODE);
	expect(
		(await framedWithoutCookie(previewHostFor(3000), `/?b=${FRAME_CODE}`)).body,
	).toContain("Preview needs a Portikus sign-in");
	const page = await authorize(null, host, {
		extra: { "sec-fetch-dest": "document", "x-forwarded-uri": `/?b=${FRAME_CODE}` },
	});
	expect(page.body).toContain("Preview needs a Portikus sign-in");
});

dbTest("a tab bootstrap does not count as a blocked embedded cookie", async () => {
	const tab = await grant(alice, workspaceId, 5173, {}, "top-level");
	const ticket = ticketOf(tab.json().bootstrapUrl);
	await world.app.inject({
		method: "GET",
		url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}&b=${FRAME_CODE}`,
		headers: { "x-forwarded-host": previewHostFor(5173), "sec-fetch-dest": "document" },
	});
	const response = await framedWithoutCookie(previewHostFor(5173), `/?b=${FRAME_CODE}`);
	expect(response.body).toContain("Preview needs a Portikus sign-in");
});

// ── WebSocket upgrades come from a preview of the same workspace (SPEC.md §24.3) ──

/** The origin a page on this preview host has: https, with the public port. */
function originOf(host: string): string {
	return `https://${host}:${new URL(PUBLIC_URL).port}`;
}

/** Authorize a WebSocket upgrade the way Caddy asks about one. */
async function upgrade(
	token: string,
	origin: string | null,
	extra: Record<string, string> = {},
) {
	return authorize(token, previewHostFor(5173), {
		extra: {
			"x-portikus-upgrade": "websocket",
			...(origin === null ? {} : { origin }),
			...extra,
		},
	});
}

async function deniedReasons(): Promise<unknown[]> {
	const rows = await world.db
		.selectFrom("audit_events")
		.select("metadata")
		.where("action", "=", "preview.denied")
		.execute();
	return rows.map((row) => (row.metadata as { reason: string }).reason);
}

dbTest(
	"an upgrade from another workspace's preview is refused and audited",
	async () => {
		const token = await openPreview(5173);
		const response = await upgrade(token, originOf(previewHostFor(3000, "someone")));
		expect(response.statusCode).toBe(403);
		// Refused before the upstream is named, so Caddy never contacts it.
		expect(response.headers["x-portikus-upstream"]).toBeUndefined();
		expect(await deniedReasons()).toEqual(["origin_mismatch"]);
	},
);

dbTest("an upgrade from another port of the same workspace is authorized", async () => {
	const token = await openPreview(5173);
	for (const port of [3000, 5173, 8000, 1024, 65535]) {
		const response = await upgrade(token, originOf(previewHostFor(port)));
		expect(response.statusCode, String(port)).toBe(200);
		expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:5173");
	}
	expect(await deniedReasons()).toEqual([]);
});

dbTest("an upgrade with no Origin, or a null one, is refused and audited", async () => {
	const token = await openPreview(5173);
	for (const origin of [null, "null"]) {
		const response = await upgrade(token, origin);
		expect(response.statusCode, String(origin)).toBe(403);
		expect(response.headers["x-portikus-upstream"]).toBeUndefined();
	}
	// One throttled row counts both refusals (SPEC.md §24.11).
	const rows = await world.db
		.selectFrom("audit_events")
		.select("metadata")
		.where("action", "=", "preview.denied")
		.execute();
	expect(rows.map((row) => row.metadata)).toEqual([
		expect.objectContaining({ reason: "origin_mismatch", count: 2 }),
	]);
});

dbTest(
	"an upgrade whose Origin is not exactly a preview of this workspace is refused",
	async () => {
		const token = await openPreview(5173);
		const publicPort = new URL(PUBLIC_URL).port;
		const sibling = previewHostFor(3000);
		const own = originOf(previewHostFor(5173));
		for (const origin of [
			"",
			`${own}/`,
			`${originOf(sibling)}/`,
			own.toUpperCase(),
			originOf(sibling).toUpperCase(),
			`http://${sibling}:${publicPort}`,
			`https://${sibling}`,
			`https://${sibling}:443`,
			`https://${sibling}:8443`,
			`https://${sibling}:${publicPort}:${publicPort}`,
			`https://user@${sibling}:${publicPort}`,
			`https://${sibling}.:${publicPort}`,
			`https://x.${sibling}:${publicPort}`,
			new URL(PUBLIC_URL).origin,
			// Labels that only start or end like this workspace's.
			originOf(previewHostFor(3000, `${label}x`)),
			originOf(previewHostFor(3000, `x${label}`)),
			originOf(previewHostFor(3000, `${label}-3000`)),
			originOf(`${label}.${SUFFIX}`),
			// Ports outside the allowed range or on the deny list.
			originOf(previewHostFor(22)),
			originOf(previewHostFor(1023)),
			originOf(`${label}-03000.${SUFFIX}`),
			originOf(`${label}-70000.${SUFFIX}`),
			// Another suffix, or the clearing host.
			originOf(`${label}-3000.other.localhost`),
			originOf(`${label}-3000.x${SUFFIX}`),
			originOf(`clear.${SUFFIX}`),
		]) {
			const response = await upgrade(token, origin);
			expect(response.statusCode, origin).toBe(403);
		}
	},
);

dbTest("a same-origin upgrade is authorized, as HMR needs", async () => {
	const token = await openPreview(5173);
	const response = await upgrade(token, originOf(previewHostFor(5173)));
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:5173");
});

dbTest("a bridged upgrade from the preview's own origin is authorized", async () => {
	await seedListening([{ port: 5173 }, { port: 8000 }]);
	await listeningPorts(2);
	const token = await openPreview(5173);
	const response = await upgrade(token, originOf(previewHostFor(5173)), {
		"x-forwarded-uri": "/__portikus/ports/8000/socket",
	});
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-upstream"]).toBe("127.0.0.1:8000");
});

dbTest("an ordinary request is not held to the upgrade's origin rule", async () => {
	const token = await openPreview(5173);
	const response = await authorize(token, previewHostFor(5173), {
		extra: { origin: originOf(previewHostFor(3000, "someone")) },
	});
	expect(response.statusCode).toBe(200);
});

dbTest("the owner's answer names a loopback relay and no viewer", async () => {
	const token = await openPreview(5173);
	const response = await authorize(token, previewHostFor(5173));
	expect(response.statusCode).toBe(200);
	expect(response.headers["x-portikus-relay"]).toMatch(/^127\.0\.0\.1:[1-9][0-9]*$/);
	expect(response.headers["x-portikus-viewer"]).toBeUndefined();
	// The same session and port keep one relay.
	const again = await authorize(token, previewHostFor(5173));
	expect(again.headers["x-portikus-relay"]).toBe(response.headers["x-portikus-relay"]);
});

dbTest("a host with a port other than the public one is refused", async () => {
	const token = await openPreview(5173);
	expect((await authorize(token, `${previewHostFor(5173)}:8443`)).statusCode).toBe(403);
	expect((await authorize(token, `${previewHostFor(5173)}.`)).statusCode).toBe(403);
	expect(
		(await authorize(token, `${previewHostFor(5173)}:${new URL(PUBLIC_URL).port}`))
			.statusCode,
	).toBe(200);
});

dbTest(
	"an upgrade Caddy forwards as CONNECT is held to the origin rule without the upgrade header",
	async () => {
		const token = await openPreview(5173);
		const response = await authorize(token, previewHostFor(5173), {
			extra: {
				"x-forwarded-method": "CONNECT",
				origin: originOf(previewHostFor(3000, "someone")),
			},
		});
		expect(response.statusCode).toBe(403);
		expect(response.headers["x-portikus-upstream"]).toBeUndefined();
		expect(await deniedReasons()).toEqual(["origin_mismatch"]);

		const own = await authorize(token, previewHostFor(5173), {
			extra: {
				"x-forwarded-method": "CONNECT",
				origin: originOf(previewHostFor(5173)),
			},
		});
		expect(own.statusCode).toBe(200);
	},
);

// ── The preview connection limits (SPEC.md §24.7, ADR 0088) ──

/** A TCP server on a free port that holds every connection open and says nothing. */
async function holdingServer(): Promise<{ port: number; close(): Promise<void> }> {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => undefined);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		port: (server.address() as AddressInfo).port,
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

/** Open `count` connections to a relay address and resolve once all are up. */
async function holdConnections(address: string, count: number): Promise<Socket[]> {
	const [host, port] = address.split(":");
	return Promise.all(
		Array.from(
			{ length: count },
			() =>
				new Promise<Socket>((resolve, reject) => {
					const socket = connect(Number(port), host);
					socket.once("connect", () => resolve(socket));
					socket.once("error", reject);
				}),
		),
	);
}

dbTest(
	"a workspace with as many preview connections open as it may gets the too-many-connections page, and gets its preview back when they close",
	async () => {
		const app = await holdingServer();
		try {
			await seedListening([{ port: 5173 }, { port: app.port }]);
			await listeningPorts(2);
			const token = await openPreview(app.port);
			const first = await authorize(token, previewHostFor(app.port));
			expect(first.statusCode).toBe(200);
			const relay = String(first.headers["x-portikus-relay"]);

			const held = await holdConnections(relay, PREVIEW_CONNECTIONS_PER_WORKSPACE);
			try {
				let refused = await authorize(token, previewHostFor(app.port));
				await until(async () => {
					refused = await authorize(token, previewHostFor(app.port));
					return refused.statusCode === 503;
				});
				expect(refused.headers["retry-after"]).toBe("5");
				expect(refused.headers["cache-control"]).toBe("no-store");
				expect(refused.headers["x-portikus-relay"]).toBeUndefined();
				expect(refused.headers["x-portikus-upstream"]).toBeUndefined();
				expect(refused.body).toContain("<title>Too many open connections</title>");

				// Another workspace's preview is not held to this one's limit.
				const other = await bobsWorkspace();
				await fetch(`http://127.0.0.1:${world.agent.port}/__test/listening`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ key: other.id, services: [{ port: 5173 }] }),
				});
				const bobToken = await openPreview(5173, bob, other.id, other.label);
				await until(
					async () =>
						(await authorize(bobToken, previewHostFor(5173, other.label)))
							.statusCode === 200,
				);
				expect((await authorize(token, previewHostFor(app.port))).statusCode).toBe(503);
			} finally {
				for (const socket of held) socket.destroy();
			}
			await until(
				async () =>
					(await authorize(token, previewHostFor(app.port))).statusCode === 200,
			);
		} finally {
			await app.close();
		}
	},
);

dbTest(
	"a workspace with as many relays as it may gets the too-many-connections page for another",
	async () => {
		// The session's own port, then one bridge port per relay after it.
		const bridged = Array.from({ length: RELAYS_PER_WORKSPACE }, (_, n) => 9001 + n);
		await seedListening([{ port: 5173 }, ...bridged.map((port) => ({ port }))]);
		await listeningPorts(1 + bridged.length);
		const token = await openPreview(5173);
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);
		for (const port of bridged.slice(0, -1)) {
			expect((await bridge(token, `/__portikus/ports/${port}/`)).statusCode).toBe(200);
		}
		const refused = await bridge(token, `/__portikus/ports/${bridged.at(-1)}/`);
		expect(refused.statusCode).toBe(503);
		expect(refused.headers["retry-after"]).toBe("5");
		expect(refused.body).toContain("<title>Too many open connections</title>");
	},
);

dbTest(
	"a session whose relays were closed on purpose still gets the sign-in page",
	async () => {
		const token = await openPreview(5173);
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);
		const reset = await world.app.inject({
			method: "GET",
			url: "/__portikus/reset",
			headers: {
				"x-forwarded-host": previewHostFor(5173),
				cookie: `${COOKIE}=${token}`,
			},
		});
		expect(reset.statusCode).toBe(200);
		const after = await authorize(token, previewHostFor(5173));
		expect(after.statusCode).toBe(401);
		expect(after.body).toContain("Preview session ended");
	},
);

// ── The relay re-check uses the same session checks as authorize (SPEC.md §24.7) ──

/** The id of the preview session behind a preview cookie. */
async function previewSessionId(token: string): Promise<string> {
	const row = await world.db
		.selectFrom("preview_sessions")
		.select("id")
		.where("token_hash", "=", hashSessionToken(token))
		.executeTakeFirstOrThrow();
	return row.id;
}

async function aliceId(): Promise<string> {
	const row = await world.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", "alice")
		.executeTakeFirstOrThrow();
	return row.id;
}

/** The relay re-check asked about one session, as one viewer. */
function relayCheck(db: typeof world.db = world.db) {
	const check = previewRelayCheck(db, testConfig(world.mock.issuer));
	return async (sessionId: string, viewer: "owner" | "helper") =>
		(await check([{ sessionId, viewer }])).has(sessionId);
}

dbTest("the relay re-check allows a live owner only as the owner", async () => {
	const check = relayCheck();
	const id = await previewSessionId(await openPreview(5173));
	expect(await check(id, "owner")).toBe(true);
	expect(await check(id, "helper")).toBe(false);
	expect(await check("00000000-0000-4000-8000-000000000000", "owner")).toBe(false);
});

dbTest(
	"the relay re-check asks about every session in the same few statements, however many there are",
	async () => {
		let statements = 0;
		const counted = world.db.withPlugin({
			transformQuery: (args) => {
				statements += 1;
				return args.node;
			},
			transformResult: async (args) => args.result,
		});
		const check = previewRelayCheck(counted, testConfig(world.mock.issuer));
		const ids: string[] = [];
		for (let i = 0; i < 6; i += 1) {
			ids.push(await previewSessionId(await openPreview(5173)));
		}

		statements = 0;
		const one = await check([{ sessionId: ids[0] ?? "", viewer: "owner" }]);
		const forOne = statements;
		expect([...one]).toEqual([ids[0]]);

		statements = 0;
		const all = await check([
			...ids.map((sessionId) => ({ sessionId, viewer: "owner" as const })),
			{ sessionId: "00000000-0000-4000-8000-000000000000", viewer: "owner" },
		]);
		expect(new Set(all)).toEqual(new Set(ids));
		expect(statements).toBe(forOne);
		expect(forOne).toBeLessThanOrEqual(2);
		// A batch that asks for one session as the wrong viewer refuses only it.
		const mixed = await check([
			{ sessionId: ids[0] ?? "", viewer: "helper" },
			{ sessionId: ids[1] ?? "", viewer: "owner" },
		]);
		expect([...mixed]).toEqual([ids[1]]);
	},
);

dbTest(
	"one batch with a live, an expired and a disabled user's session allows only the live one and deletes the expired session",
	async () => {
		const check = previewRelayCheck(world.db, testConfig(world.mock.issuer));
		const bobs = await bobsWorkspace();
		const live = await previewSessionId(await openPreview(5173));
		const bobsToken = await openPreview(5173, bob, bobs.id, bobs.label);
		const bobsPreview = await previewSessionId(bobsToken);
		// Alice signed in a second time, from another browser, and let it lapse.
		const lapsed = new CookieJar();
		await loginAs(world.app, "alice", lapsed);
		const lapsedToken = await openPreview(5174, lapsed);
		const lapsedPreview = await previewSessionId(lapsedToken);
		const lapsedSession = (
			await world.db
				.selectFrom("preview_sessions")
				.select("session_id")
				.where("id", "=", lapsedPreview)
				.executeTakeFirstOrThrow()
		).session_id;

		await world.db
			.updateTable("sessions")
			.set({ expires_at: new Date(Date.now() - 1000).toISOString() })
			.where("id", "=", lapsedSession)
			.execute();
		await world.db
			.updateTable("users")
			.set({ disabled_at: new Date().toISOString() })
			.where("oidc_subject", "=", "bob")
			.execute();

		const allowed = await check([
			{ sessionId: lapsedPreview, viewer: "owner" },
			{ sessionId: bobsPreview, viewer: "owner" },
			{ sessionId: live, viewer: "owner" },
		]);
		expect([...allowed]).toEqual([live]);
		// The expired sign-in is deleted by the check, not left to the next one.
		const left = await world.db
			.selectFrom("sessions")
			.select("id")
			.where("id", "=", lapsedSession)
			.execute();
		expect(left).toEqual([]);
		// The live session is still allowed next time, and the others still are not.
		expect([
			...(await check([
				{ sessionId: lapsedPreview, viewer: "owner" },
				{ sessionId: bobsPreview, viewer: "owner" },
				{ sessionId: live, viewer: "owner" },
			])),
		]).toEqual([live]);
	},
);

dbTest(
	"a relay that cannot listen gets the too-many-connections page, not the sign-in page",
	async () => {
		const token = await openPreview(5173);
		const listen = vi
			.spyOn(Server.prototype, "listen")
			.mockImplementationOnce(function (this: Server) {
				const error = Object.assign(new Error("listen EMFILE"), { code: "EMFILE" });
				process.nextTick(() => this.emit("error", error));
				return this;
			});
		try {
			const refused = await authorize(token, previewHostFor(5173));
			expect(refused.statusCode).toBe(503);
			expect(refused.headers["retry-after"]).toBe("5");
			expect(refused.headers["x-portikus-relay"]).toBeUndefined();
			expect(refused.body).toContain("<title>Too many open connections</title>");
			expect(refused.body).not.toContain("Preview session ended");
		} finally {
			listen.mockRestore();
		}
		// The session was not closed: the next request gets a relay.
		expect((await authorize(token, previewHostFor(5173))).statusCode).toBe(200);
	},
);

/**
 * Each way access can end, which the re-check must see uncached: the rows
 * change, and the very next check says no (SPEC.md §5.1, §24.7).
 */
const accessEnds: [string, () => Promise<unknown>][] = [
	[
		"the preview session is reset",
		() =>
			world.db
				.updateTable("preview_sessions")
				.set({ revoked_at: new Date().toISOString() })
				.execute(),
	],
	[
		"the student signs out",
		() =>
			world.app.inject({
				method: "POST",
				url: "/auth/logout",
				headers: csrfHeaders(alice, PUBLIC_URL),
			}),
	],
	[
		"an administrator ends every session",
		async () => endSessions(world.db, { userId: await aliceId() }),
	],
	[
		"the account is disabled",
		() =>
			world.db
				.updateTable("users")
				.set({ disabled_at: new Date().toISOString() })
				.where("oidc_subject", "=", "alice")
				.execute(),
	],
	[
		"the site is switched to staff only",
		() =>
			world.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 900, staff_only: true })
				.execute(),
	],
	[
		"the student's only course closes",
		async () => {
			const courseId = await insertTestLtiMembership(world.db, await aliceId());
			await world.db
				.updateTable("lti_contexts")
				.set({ closed_at: new Date().toISOString() })
				.where("id", "=", courseId)
				.execute();
		},
	],
	[
		"a password change is required",
		() =>
			world.db
				.updateTable("users")
				.set({ must_change_password: true })
				.where("oidc_subject", "=", "alice")
				.execute(),
	],
	[
		"the workspace stops",
		() =>
			world.db
				.updateTable("workspaces")
				.set({ state: "stopped", updated_at: new Date().toISOString() })
				.where("id", "=", workspaceId)
				.execute(),
	],
];

for (const [when, end] of accessEnds) {
	dbTest(`the relay re-check refuses the owner at once when ${when}`, async () => {
		const check = relayCheck();
		const id = await previewSessionId(await openPreview(5173));
		expect(await check(id, "owner")).toBe(true);
		try {
			await end();
			expect(await check(id, "owner")).toBe(false);
		} finally {
			await world.db.deleteFrom("settings").execute();
		}
	});
}

// ── A helper switching students clears preview cookies (SPEC.md §24.3, BROWSER-HANDLING.md §7.4) ──

/** A ticket-shaped value no grant ever issued. */
const SYNTHETIC_TICKET = "synthetic-ticket_0123456789abcdefghijklmnopqrstuv";

/** The reserved host the clearing page is served on. */
const CLEARING_HOST = `clear.${SUFFIX}`;

/** The headers of a helper's tab navigating there from the Portikus page. */
const TOP_LEVEL_NAVIGATION = {
	"sec-fetch-mode": "navigate",
	"sec-fetch-dest": "document",
	"sec-fetch-site": "cross-site",
};

/** The clearing page's query for a destination preview host and a ticket. */
function clearQuery(destination: string, ticket: string): string {
	return `?h=${encodeURIComponent(destination)}&t=${ticket}`;
}

async function clearCookies(
	server: { inject: typeof world.app.inject },
	host: string,
	query: string,
	extra: Record<string, string> = TOP_LEVEL_NAVIGATION,
) {
	return server.inject({
		method: "GET",
		url: `/__portikus/clear-cookies${query}`,
		headers: { "x-forwarded-host": host, ...extra },
	});
}

dbTest(
	"clear-cookies on the clearing host clears preview cookies and sends the tab to the destination's bootstrap",
	async () => {
		const response = await clearCookies(
			world.app,
			CLEARING_HOST,
			clearQuery(previewHostFor(5173), SYNTHETIC_TICKET),
		);
		expect(response.statusCode).toBe(200);
		expect(response.headers["clear-site-data"]).toBe('"cookies"');
		expect(response.headers["cache-control"]).toBe("no-store");
		expect(response.headers["referrer-policy"]).toBe("no-referrer");
		expect(String(response.headers["content-security-policy"])).toContain(
			"frame-ancestors 'none'",
		);
		expect(response.headers.location).toBeUndefined();
		const target = `${originOf(previewHostFor(5173))}/__portikus/bootstrap?t=${SYNTHETIC_TICKET}`;
		expect(response.body).toContain(
			`<meta http-equiv="refresh" content="0; url=${target}">`,
		);
		expect(response.body).toContain(`<a href="${target}">`);
		// The ticket appears nowhere but in the destination's bootstrap address.
		expect(response.body.split(SYNTHETIC_TICKET)).toHaveLength(3);
		expect(response.body.split(target)).toHaveLength(3);
		for (const [name, value] of Object.entries(response.headers)) {
			expect(String(value), name).not.toContain(SYNTHETIC_TICKET);
		}
	},
);

dbTest("clear-cookies clears for a browser that sends no Fetch Metadata", async () => {
	const response = await clearCookies(
		world.app,
		CLEARING_HOST,
		clearQuery(previewHostFor(5173), SYNTHETIC_TICKET),
		{},
	);
	expect(response.statusCode).toBe(200);
	expect(response.headers["clear-site-data"]).toBe('"cookies"');
});

dbTest(
	"clear-cookies clears only for a top-level navigation from another site",
	async () => {
		const query = clearQuery(previewHostFor(5173), SYNTHETIC_TICKET);
		const target = `${originOf(previewHostFor(5173))}/__portikus/bootstrap?t=${SYNTHETIC_TICKET}`;
		for (const headers of <Record<string, string>[]>[
			// A preview page's background request, with or without credentials.
			{
				"sec-fetch-mode": "no-cors",
				"sec-fetch-dest": "empty",
				"sec-fetch-site": "same-site",
			},
			{
				"sec-fetch-mode": "cors",
				"sec-fetch-dest": "empty",
				"sec-fetch-site": "same-site",
			},
			// An image or a frame pointed at it from any site.
			{
				"sec-fetch-mode": "no-cors",
				"sec-fetch-dest": "image",
				"sec-fetch-site": "cross-site",
			},
			{
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "iframe",
				"sec-fetch-site": "cross-site",
			},
			// A preview page navigating its own tab there: same site as the clearing host.
			{
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "document",
				"sec-fetch-site": "same-site",
			},
			{
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "document",
				"sec-fetch-site": "same-origin",
			},
			// Only one of the two headers that mark a navigation.
			{ "sec-fetch-dest": "document" },
			{ "sec-fetch-mode": "navigate" },
			{ "sec-fetch-mode": "navigate", "sec-fetch-dest": "empty" },
		]) {
			const label = JSON.stringify(headers);
			const response = await clearCookies(world.app, CLEARING_HOST, query, headers);
			expect(response.statusCode, label).toBe(200);
			expect(response.headers["clear-site-data"], label).toBeUndefined();
			// The tab still goes on, uncleared.
			expect(response.body, label).toContain(`<a href="${target}">`);
		}
		// A user typing the address or using a bookmark sends `none`.
		const typed = await clearCookies(world.app, CLEARING_HOST, query, {
			...TOP_LEVEL_NAVIGATION,
			"sec-fetch-site": "none",
		});
		expect(typed.headers["clear-site-data"]).toBe('"cookies"');
	},
);

dbTest("clear-cookies does not spend or look up the ticket", async () => {
	const created = await grant(alice, workspaceId, 5173, {}, "top-level");
	const ticket = ticketOf(created.json().bootstrapUrl);
	const cleared = await clearCookies(
		world.app,
		CLEARING_HOST,
		clearQuery(previewHostFor(5173), ticket),
	);
	expect(cleared.statusCode).toBe(200);
	const spent = await bootstrap(previewHostFor(5173), ticket, {
		"sec-fetch-dest": "document",
	});
	expect(spent.statusCode).toBe(200);
	// The same page for a caller with a preview cookie and one with none.
	const withCookie = await clearCookies(
		world.app,
		CLEARING_HOST,
		clearQuery(previewHostFor(5173), ticket),
		{ ...TOP_LEVEL_NAVIGATION, cookie: `${COOKIE}=${previewCookie(spent)}` },
	);
	expect(withCookie.body).toBe(cleared.body);
	expect(withCookie.headers["clear-site-data"]).toBe('"cookies"');
});

dbTest(
	"clear-cookies refuses anything but a preview host and a ticket on the clearing host",
	async () => {
		const host = encodeURIComponent(previewHostFor(5173));
		for (const query of [
			"",
			`?t=${SYNTHETIC_TICKET}`,
			`?h=${host}`,
			`?h=${host}&t=`,
			`?h=${host}&t=${encodeURIComponent('"><script>alert(1)</script>')}`,
			`?h=${host}&t=${encodeURIComponent("//evil.example/x")}`,
			`?h=${host}&t=${SYNTHETIC_TICKET}&t=${SYNTHETIC_TICKET}`,
			`?h=${host}&h=${host}&t=${SYNTHETIC_TICKET}`,
			`?h=${host}&t=${SYNTHETIC_TICKET}&next=https://evil.example/`,
			`?h=${host}&t=${"a".repeat(201)}`,
			`?h=evil.example&t=${SYNTHETIC_TICKET}`,
			`?h=${encodeURIComponent(`${previewHostFor(5173)}:443`)}&t=${SYNTHETIC_TICKET}`,
			`?h=${encodeURIComponent(`${previewHostFor(5173)}.evil.example`)}&t=${SYNTHETIC_TICKET}`,
			`?h=${encodeURIComponent(`evil.example/${previewHostFor(5173)}`)}&t=${SYNTHETIC_TICKET}`,
			`?h=${encodeURIComponent(`evil.example#.${SUFFIX}`)}&t=${SYNTHETIC_TICKET}`,
			`?h=${encodeURIComponent(CLEARING_HOST)}&t=${SYNTHETIC_TICKET}`,
			`?h=${encodeURIComponent("127.0.0.1")}&t=${SYNTHETIC_TICKET}`,
		]) {
			const response = await clearCookies(world.app, CLEARING_HOST, query);
			expect(response.statusCode, query).toBe(403);
			expect(response.headers["clear-site-data"], query).toBeUndefined();
			expect(response.body, query).not.toContain("evil");
			expect(response.body, query).not.toContain("/__portikus/bootstrap");
		}
		// Only the clearing host answers; a preview host, the old place, does not.
		for (const requestHost of [
			previewHostFor(5173),
			"127.0.0.1",
			"evil.example",
			`${CLEARING_HOST}.evil.example`,
			`x.${CLEARING_HOST}`,
		]) {
			const response = await clearCookies(
				world.app,
				requestHost,
				clearQuery(previewHostFor(5173), SYNTHETIC_TICKET),
			);
			expect(response.statusCode, requestHost).toBe(403);
			expect(response.headers["clear-site-data"], requestHost).toBeUndefined();
			expect(response.body, requestHost).not.toContain("/__portikus/bootstrap");
		}
	},
);

dbTest(
	"clear-cookies never sends Clear-Site-Data where previews share the Portikus site",
	async () => {
		const suffix = "preview.portikus.example.edu";
		const sameSite = buildTestServer(world.db, world.mock.issuer, {
			PUBLIC_URL: "https://portikus.example.edu",
			PREVIEW_SUFFIX: suffix,
		});
		try {
			const response = await clearCookies(
				sameSite,
				`clear.${suffix}`,
				clearQuery(`${label}-5173.${suffix}`, SYNTHETIC_TICKET),
			);
			expect(response.statusCode).toBe(200);
			expect(response.headers["clear-site-data"]).toBeUndefined();
			expect(response.body).toContain(
				`https://${label}-5173.${suffix}/__portikus/bootstrap?t=${SYNTHETIC_TICKET}`,
			);
		} finally {
			await sameSite.close();
		}
	},
);
