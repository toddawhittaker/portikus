import { once } from "node:events";
import {
	type AddressInfo,
	connect,
	createServer,
	type Server,
	type Socket,
} from "node:net";
import { hashSessionToken } from "@portikus/auth";
import { type CookieJar, csrfHeaders } from "@portikus/auth/testing";
import { LiveHelpStatus } from "@portikus/contracts";
import { dbDescribe, insertTestLtiMembership } from "@portikus/db/testing";
import { afterEach, beforeEach, expect, test } from "vitest";
import { clearPreviewLookups, createPreviewSession } from "../preview/store.js";
import {
	buildMatrixWorld,
	MATRIX_MOCK_USERS,
	type MatrixWorld,
	PUBLIC_URL,
	testConfig,
	useApiWorld,
} from "../testing/test-support.js";
import { previewRelayCheck } from "./preview-edge.js";

/**
 * The helper's previews during live help (ADR 0063, SPEC.md §24.7): the
 * owner check is widened only through an open session the requester helps
 * on, and the helper never keeps the workspace awake.
 */

const AGENT_TOKEN = "live-help-preview-agent-token";
const SUFFIX = "preview.localhost";
const COOKIE = "portikus-preview";
const PORT = 5173;

let world: MatrixWorld;
let helperId: string;

const apiWorld = useApiWorld({ agent: AGENT_TOKEN, users: MATRIX_MOCK_USERS });

beforeEach(async () => {
	await apiWorld.app.listen({ port: 0, host: "127.0.0.1" });
	world = await buildMatrixWorld(apiWorld.app, apiWorld.db, AGENT_TOKEN);
	helperId = (
		await apiWorld.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "ivy")
			.executeTakeFirstOrThrow()
	).id;
	await seedListener();
});

/** A's workspace listens on the preview port, with a secret on its command line. */
async function seedListener(
	extra: { port: number; previewReachability?: "unknown" }[] = [],
): Promise<void> {
	const key = world.a.agentToken.slice(AGENT_TOKEN.length + 1);
	const seeded = await fetch(
		`http://127.0.0.1:${apiWorld.agent.port}/__test/listening`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				key,
				services: [
					{
						port: PORT,
						process: { pid: 7, command: "node", commandLine: "node --token=s3cret" },
						container: { id: "c0ffee", name: "student-db" },
					},
					...extra,
				],
			}),
		},
	);
	expect(seeded.status).toBe(204);
	await expect
		.poll(async () => {
			const res = await apiWorld.app.inject({
				url: `/workspaces/${world.a.workspaceId}/listening`,
				headers: { cookie: world.a.jar.cookieHeader() },
			});
			const ports = (res.json().services ?? []) as { port: number }[];
			return ports.length === extra.length + 1;
		})
		.toBe(true);
}

async function startedId(): Promise<string> {
	const res = await apiWorld.app.inject({
		method: "POST",
		url: `/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}/live-help`,
		headers: csrfHeaders(world.a.jar, PUBLIC_URL),
		payload: { helperUserId: helperId, courseId: world.courseId },
	});
	expect(res.statusCode, res.body).toBe(200);
	// The gateway lets the helper in only while the student is there.
	await studentConnected();
	return LiveHelpStatus.parse(res.json()).session?.id ?? "";
}

/** The student ends live help, through the server that holds the one bridge. */
async function studentStops(): Promise<void> {
	const res = await apiWorld.app.inject({
		method: "POST",
		url: `/workspaces/${world.a.workspaceId}/live-help/stop`,
		headers: csrfHeaders(world.a.jar, PUBLIC_URL),
	});
	expect(res.statusCode, res.body).toBe(200);
}

/** A's browser counts as open while this row is fresh (SPEC.md §6.4). */
async function studentConnected(): Promise<void> {
	await apiWorld.db
		.insertInto("workspace_connections")
		.values({ workspace_id: world.a.workspaceId })
		.execute();
}

function base(sid: string): string {
	return `/courses/${world.courseId}/live-help/${sid}`;
}

function grant(jar: CookieJar, sid: string, port = PORT) {
	return apiWorld.app.inject({
		method: "POST",
		url: `${base(sid)}/preview-grants`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { port, presentation: "embedded" },
	});
}

function host(label = world.a.label): string {
	return `${label}-${PORT}.${SUFFIX}`;
}

/** The helper's grant, bootstrapped into a preview cookie. */
async function helperPreview(sid: string): Promise<string> {
	const created = await grant(world.instructor, sid);
	expect(created.statusCode, created.body).toBe(201);
	const ticket = new URL(created.json().bootstrapUrl).searchParams.get("t") ?? "";
	const done = await apiWorld.app.inject({
		url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}`,
		headers: { "x-forwarded-host": host() },
	});
	expect(done.statusCode).toBe(200);
	const cookie = (done.cookies as { name: string; value: string }[]).find(
		(one) => one.name === COOKIE,
	);
	if (!cookie) throw new Error("no preview cookie was set");
	return cookie.value;
}

function authorize(
	token: string,
	previewHost = host(),
	userStarted = false,
	uri = "/",
) {
	return apiWorld.app.inject({
		url: "/preview/authorize",
		remoteAddress: "127.0.0.1",
		headers: {
			"x-forwarded-host": previewHost,
			"x-forwarded-method": "GET",
			"x-forwarded-uri": uri,
			"x-forwarded-proto": "https",
			cookie: `${COOKIE}=${token}`,
			...(userStarted ? { "sec-fetch-dest": "document", "sec-fetch-user": "?1" } : {}),
		},
	});
}

async function userIdOf(subject: string): Promise<string> {
	return (
		await apiWorld.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", subject)
			.executeTakeFirstOrThrow()
	).id;
}

/**
 * A preview session tied to the live help session but held by someone else,
 * as if a grant had been forged for them: the gateway alone must refuse it.
 */
async function forgedSession(
	userId: string,
	sid: string,
	workspaceId = world.a.workspaceId,
	previewHost = host(),
): Promise<string> {
	const main = await apiWorld.db
		.selectFrom("sessions")
		.select("id")
		.where("user_id", "=", userId)
		.orderBy("created_at", "desc")
		.executeTakeFirstOrThrow();
	return createPreviewSession(apiWorld.db, {
		userId,
		sessionId: main.id,
		workspaceId,
		port: PORT,
		previewHost,
		liveHelpSessionId: sid,
	});
}

dbDescribe("the helper's listening list", () => {
	test("lists A's ports with no process or container details", async () => {
		const sid = await startedId();
		const res = await apiWorld.app.inject({
			url: `${base(sid)}/listening`,
			headers: { cookie: world.instructor.cookieHeader() },
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["cache-control"]).toBe("no-store");
		const services = res.json().services as { port: number; process?: object }[];
		expect(services.map((one) => one.port)).toEqual([PORT]);
		expect(services[0]).not.toHaveProperty("process");
		expect(services[0]).not.toHaveProperty("container");
		expect(res.body).not.toContain("s3cret");
		expect(res.body).not.toContain("student-db");
	});

	test("is 404 for another instructor, the owner and an administrator", async () => {
		const sid = await startedId();
		await insertTestLtiMembership(apiWorld.db, world.b.userId, { role: "instructor" });
		for (const jar of [world.b.jar, world.a.jar, world.admin]) {
			const res = await apiWorld.app.inject({
				url: `${base(sid)}/listening`,
				headers: { cookie: jar.cookieHeader() },
			});
			expect(res.statusCode).toBe(404);
		}
	});
});

dbDescribe("the helper's preview grants", () => {
	test("open a preview in view mode, audited with ids and the port", async () => {
		const sid = await startedId();
		const token = await helperPreview(sid);
		expect((await authorize(token)).statusCode).toBe(200);
		const rows = await apiWorld.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "project.live_help_preview_opened")
			.execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.metadata).toEqual({ sessionId: sid, port: PORT });
		expect(rows[0]?.target).toBe(world.a.projectId);
	});

	test("are refused to another instructor, the owner, an administrator and after the end", async () => {
		const sid = await startedId();
		await insertTestLtiMembership(apiWorld.db, world.b.userId, { role: "instructor" });
		for (const jar of [world.b.jar, world.a.jar, world.admin]) {
			expect((await grant(jar, sid)).statusCode).toBe(404);
		}
		await studentStops();
		expect((await grant(world.instructor, sid)).statusCode).toBe(404);
	});

	test("refuse a port policy denies", async () => {
		const sid = await startedId();
		expect((await grant(world.instructor, sid, 22)).statusCode).toBe(403);
	});
});

dbDescribe("the gateway's owner check", () => {
	test("never records activity for the helper's navigations", async () => {
		const sid = await startedId();
		const token = await helperPreview(sid);
		await apiWorld.db
			.updateTable("workspaces")
			.set({ last_activity_at: null })
			.where("id", "=", world.a.workspaceId)
			.execute();
		expect((await authorize(token, host(), true)).statusCode).toBe(200);
		const row = await apiWorld.db
			.selectFrom("workspaces")
			.select("last_activity_at")
			.where("id", "=", world.a.workspaceId)
			.executeTakeFirstOrThrow();
		expect(row.last_activity_at).toBeNull();
	});

	test("stops letting the helper in the moment the session ends", async () => {
		const sid = await startedId();
		const token = await helperPreview(sid);
		// Warm the two-second lookup cache first.
		expect((await authorize(token)).statusCode).toBe(200);
		await studentStops();
		expect((await authorize(token)).statusCode).not.toBe(200);
	});

	test("refuses an ended session even when the preview session survived", async () => {
		const sid = await startedId();
		const token = await forgedSession(helperId, sid);
		await apiWorld.db
			.updateTable("live_help_sessions")
			.set({ ended_at: new Date().toISOString() })
			.where("id", "=", sid)
			.execute();
		expect((await authorize(token)).statusCode).toBe(403);
	});

	test("refuses another instructor and an administrator holding the session id", async () => {
		const sid = await startedId();
		await insertTestLtiMembership(apiWorld.db, world.b.userId, { role: "instructor" });
		for (const subject of [world.b.userId, await userIdOf("carol")]) {
			const token = await forgedSession(subject, sid);
			expect((await authorize(token)).statusCode).toBe(403);
		}
	});

	test("refuses a session whose workspace is not the live help one", async () => {
		const sid = await startedId();
		const token = await forgedSession(
			helperId,
			sid,
			world.b.workspaceId,
			host(world.b.label),
		);
		expect((await authorize(token, host(world.b.label))).statusCode).toBe(403);
	});
});

dbDescribe("the gateway's live checks on the helper", () => {
	test("refuses the helper once the student closes their workspace", async () => {
		const sid = await startedId();
		const token = await helperPreview(sid);
		expect((await authorize(token)).statusCode).toBe(200);
		await apiWorld.db.deleteFrom("workspace_connections").execute();
		// Past the two-second lookup cache.
		clearPreviewLookups();
		expect((await authorize(token)).statusCode).toBe(403);
	});

	test("refuses the helper once they no longer share the course", async () => {
		const sid = await startedId();
		const token = await helperPreview(sid);
		expect((await authorize(token)).statusCode).toBe(200);
		await apiWorld.db
			.deleteFrom("lti_memberships")
			.where("user_id", "=", world.a.userId)
			.execute();
		clearPreviewLookups();
		expect((await authorize(token)).statusCode).toBe(403);
	});

	test("ending live help closes the bridge forwards the helper's preview opened", async () => {
		await seedListener([{ port: 3000, previewReachability: "unknown" }]);
		const key = world.a.agentToken.slice(AGENT_TOKEN.length + 1);
		const sid = await startedId();
		const token = await helperPreview(sid);
		const bridged = await authorize(token, host(), false, "/__portikus/ports/3000/api");
		expect(bridged.statusCode, bridged.body).toBe(200);
		expect([...(apiWorld.agent.forwards.get(key) ?? [])]).toEqual([3000]);
		await studentStops();
		await expect.poll(() => apiWorld.agent.forwards.get(key)?.size ?? 0).toBe(0);
	});
});

// ── The preview relay for a helper (SPEC.md §14.4, §24.7; BROWSER-HANDLING.md §10) ──

/** A port of A's workspace that echoes bytes back, listed as listening. */
async function echoingPort(): Promise<number> {
	const server = createServer((socket) => socket.pipe(socket));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	const port = (server.address() as AddressInfo).port;
	await seedListener([{ port }]);
	return port;
}

const servers: Server[] = [];
const clients: Socket[] = [];
afterEach(async () => {
	for (const one of clients.splice(0)) one.destroy();
	for (const one of servers.splice(0)) await new Promise((done) => one.close(done));
});

/** Connect to the relay an authorize answer named, the way Caddy would. */
async function throughRelay(relay: unknown): Promise<Socket> {
	expect(relay).toMatch(/^127\.0\.0\.1:[1-9][0-9]*$/);
	const [address, port] = String(relay).split(":");
	const socket = connect(Number(port), address);
	clients.push(socket);
	await once(socket, "connect");
	await echoes(socket);
	return socket;
}

async function echoes(socket: Socket): Promise<void> {
	const word = `ping-${Math.random()}`;
	await new Promise<void>((resolve, reject) => {
		let seen = "";
		const onData = (chunk: Buffer) => {
			seen += String(chunk);
			if (seen !== word) return;
			socket.off("data", onData).off("close", onClose);
			resolve();
		};
		const onClose = () =>
			reject(new Error(`the socket closed after ${JSON.stringify(seen)}`));
		socket.on("data", onData).once("close", onClose);
		socket.write(word);
	});
}

function closesWithin(socket: Socket, ms: number): Promise<void> {
	if (socket.closed) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`still open after ${ms} ms`)), ms);
		socket.once("close", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

dbDescribe("the helper relay", () => {
	test("the helper's answer names a loopback relay and no viewer", async () => {
		const sid = await startedId();
		const token = await helperPreview(sid);
		const res = await authorize(token);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.headers["x-portikus-viewer"]).toBeUndefined();
		expect(res.headers["x-portikus-relay"]).toMatch(/^127\.0\.0\.1:[1-9][0-9]*$/);
		// The upstream still drives Caddy's rewrites.
		expect(res.headers["x-portikus-upstream"]).toBe(`127.0.0.1:${PORT}`);
	});

	test("ending live help closes the helper's streams within 2 seconds", async () => {
		const port = await echoingPort();
		const sid = await startedId();
		const token = await helperPreview(sid);
		const bridged = await authorize(
			token,
			host(),
			false,
			`/__portikus/ports/${port}/ws`,
		);
		expect(bridged.statusCode, bridged.body).toBe(200);
		const stream = await throughRelay(bridged.headers["x-portikus-relay"]);
		await studentStops();
		await closesWithin(stream, 2000);
		// The relay is gone for good, even while the lookup cache could still answer.
		const again = await authorize(token, host(), false, `/__portikus/ports/${port}/ws`);
		expect(again.statusCode).not.toBe(200);
	});

	test("a helper's upgrade from a sibling port is relayed and closed when live help ends", async () => {
		const port = await echoingPort();
		const sid = await startedId();
		const token = await helperPreview(sid);
		const sibling = `https://${world.a.label}-${port}.${SUFFIX}:${new URL(PUBLIC_URL).port}`;
		const upgraded = await apiWorld.app.inject({
			url: "/preview/authorize",
			remoteAddress: "127.0.0.1",
			headers: {
				"x-forwarded-host": host(),
				"x-forwarded-method": "GET",
				"x-forwarded-uri": `/__portikus/ports/${port}/ws`,
				"x-forwarded-proto": "https",
				"x-portikus-upgrade": "websocket",
				origin: sibling,
				cookie: `${COOKIE}=${token}`,
			},
		});
		expect(upgraded.statusCode, upgraded.body).toBe(200);
		const stream = await throughRelay(upgraded.headers["x-portikus-relay"]);
		await studentStops();
		await closesWithin(stream, 2000);
	});

	test("revoking one helper session closes only its relays", async () => {
		const port = await echoingPort();
		const sid = await startedId();
		const first = await helperPreview(sid);
		const second = await helperPreview(sid);
		const uri = `/__portikus/ports/${port}/ws`;
		const a = await authorize(first, host(), false, uri);
		const b = await authorize(second, host(), false, uri);
		expect(a.headers["x-portikus-relay"]).not.toBe(b.headers["x-portikus-relay"]);
		const revoked = await throughRelay(a.headers["x-portikus-relay"]);
		const kept = await throughRelay(b.headers["x-portikus-relay"]);
		// Straight in the database, with no event: the re-check alone finds it.
		await apiWorld.db
			.updateTable("preview_sessions")
			.set({ revoked_at: new Date().toISOString() })
			.where("token_hash", "=", hashSessionToken(first))
			.execute();
		await closesWithin(revoked, 2000);
		await echoes(kept);
	});

	test("the relay re-check allows a helper's session only as a helper", async () => {
		const sid = await startedId();
		const token = await helperPreview(sid);
		const row = await apiWorld.db
			.selectFrom("preview_sessions")
			.select("id")
			.where("token_hash", "=", hashSessionToken(token))
			.executeTakeFirstOrThrow();
		const check = previewRelayCheck(apiWorld.db, testConfig(apiWorld.mock.issuer));
		expect(await check([{ sessionId: row.id, viewer: "helper" }])).toEqual(
			new Set([row.id]),
		);
		expect(await check([{ sessionId: row.id, viewer: "owner" }])).toEqual(new Set());
	});

	test("the relay re-check refuses the helper once the student leaves or they no longer share the course", async () => {
		const check = previewRelayCheck(apiWorld.db, testConfig(apiWorld.mock.issuer));
		const idOf = async (token: string) =>
			(
				await apiWorld.db
					.selectFrom("preview_sessions")
					.select("id")
					.where("token_hash", "=", hashSessionToken(token))
					.executeTakeFirstOrThrow()
			).id;
		const id = await idOf(await helperPreview(await startedId()));
		const asHelper = [{ sessionId: id, viewer: "helper" as const }];
		expect(await check(asHelper)).toEqual(new Set([id]));

		await apiWorld.db.deleteFrom("workspace_connections").execute();
		expect(await check(asHelper)).toEqual(new Set());
		await studentConnected();
		expect(await check(asHelper)).toEqual(new Set([id]));

		await apiWorld.db
			.deleteFrom("lti_memberships")
			.where("user_id", "=", world.a.userId)
			.execute();
		expect(await check(asHelper)).toEqual(new Set());
	});

	test("the student's own preview goes through its own relay and stays open after live help ends", async () => {
		const port = await echoingPort();
		const sid = await startedId();
		await helperPreview(sid);
		const created = await apiWorld.app.inject({
			method: "POST",
			url: `/workspaces/${world.a.workspaceId}/preview-grants`,
			headers: csrfHeaders(world.a.jar, PUBLIC_URL),
			payload: { port: PORT, presentation: "embedded" },
		});
		expect(created.statusCode, created.body).toBe(201);
		const ticket = new URL(created.json().bootstrapUrl).searchParams.get("t") ?? "";
		const done = await apiWorld.app.inject({
			url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}`,
			headers: { "x-forwarded-host": host() },
		});
		const own =
			(done.cookies as { name: string; value: string }[]).find(
				(one) => one.name === COOKIE,
			)?.value ?? "";
		const bridged = await authorize(own, host(), false, `/__portikus/ports/${port}/ws`);
		expect(bridged.statusCode, bridged.body).toBe(200);
		const stream = await throughRelay(bridged.headers["x-portikus-relay"]);
		await studentStops();
		// Several re-checks pass, and the owner's stream is still carried.
		await new Promise((resolve) => setTimeout(resolve, 2500));
		await echoes(stream);
		const res = await authorize(own);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.headers["x-portikus-relay"]).toMatch(/^127\.0\.0\.1:[1-9][0-9]*$/);
	});
});
