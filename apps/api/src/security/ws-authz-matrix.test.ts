import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiKey } from "@portikus/auth";
import {
	csrfHeaders,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { ApiKeyScope } from "@portikus/contracts";
import { createTestDb, dbDescribe, hasTestDb, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import WebSocket from "ws";
import { ROUTE_POLICY, splitKey } from "../route-policy.js";
import { type FakeAgent, startFakeAgent } from "../testing/fake-agent/index.js";
import { startFakeRootShell } from "../testing/fake-root-shell.js";
import {
	buildMatrixWorld,
	buildTestServer,
	MATRIX_MOCK_USERS,
	type MatrixWorld,
	PUBLIC_URL,
} from "../testing/test-support.js";

/**
 * The browser sockets of the authorization matrix (SPEC.md sections 5.3, 5.4, 20.2, 24.3). A refused socket is refused
 * with an HTTP status before the upgrade, and the agent never hears of it.
 */

const skip = !hasTestDb();
if (skip && process.env.CI) {
	throw new Error("the authorization matrix must run in CI: set TEST_DATABASE_URL");
}

const AGENT_TOKEN = "ws-matrix-agent-token";
const PUBLIC_ORIGIN = new URL(PUBLIC_URL).origin;

let testDb: TestDb;
let mock: MockOidcProvider;
let agent: FakeAgent;

beforeAll(async () => {
	if (skip) return;
	testDb = await createTestDb();
	mock = await startMockOidcProvider({
		users: MATRIX_MOCK_USERS,
	});
	agent = await startFakeAgent(AGENT_TOKEN);
});

afterAll(async () => {
	if (skip) return;
	await testDb.close();
	await mock.close();
	await agent.close();
});

async function withWorld(
	run: (app: FastifyInstance, world: MatrixWorld) => Promise<void>,
): Promise<void> {
	await testDb.truncate();
	const app = buildTestServer(testDb.db, mock.issuer, { AGENT_PORT: agent.port });
	await app.listen({ port: 0, host: "127.0.0.1" });
	try {
		await run(app, await buildMatrixWorld(app, testDb.db, AGENT_TOKEN));
	} finally {
		await app.close();
	}
}

function agentCalls(): string[] {
	return agent.requests
		.filter((one) => !one.url.startsWith("/listening/events"))
		.map((one) => `${one.method} ${one.url}`);
}

/**
 * Try the upgrade. Resolves 101 when the socket opened (and closes it), or
 * the HTTP status the server refused it with.
 */
async function upgrade(
	app: FastifyInstance,
	path: string,
	headers: Record<string, string>,
): Promise<{ status: number; calls: string[] }> {
	const before = agentCalls().length;
	const { port } = app.server.address() as AddressInfo;
	const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
	const status = await new Promise<number>((resolve) => {
		socket.once("open", () => {
			socket.close();
			resolve(101);
		});
		socket.once("unexpected-response", (_request, response) => {
			resolve(response.statusCode ?? 0);
			socket.terminate();
		});
		socket.once("error", () => resolve(0));
	});
	return { status, calls: agentCalls().slice(before) };
}

type Refusal = [string, Record<string, string>, number];

/**
 * A valid API key of every scope for the administrator and the instructor
 * opens no socket (SPEC.md sections 24.1 and 24.13): alone, or with the
 * cookie of someone who may open it, the upgrade is a 403 before it starts.
 */
async function keyRefusals(cookie: string): Promise<Refusal[]> {
	const refusals: Refusal[] = [];
	for (const [who, subject] of [
		["administrator", "carol"],
		["instructor", "ivy"],
	] as const) {
		const owner = await testDb.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", subject)
			.executeTakeFirstOrThrow();
		for (const scope of [
			"read",
			"write",
			"destructive",
		] as const satisfies ApiKeyScope[]) {
			const made = await createApiKey(testDb.db, owner.id, {
				name: "Socket matrix key",
				scope,
				periodDays: 30,
			});
			if (!made.ok) throw new Error(`no key for ${subject}: ${made.reason}`);
			const authorization = `Bearer ${made.secret}`;
			refusals.push([
				`the ${who}'s ${scope} key`,
				{ origin: PUBLIC_ORIGIN, authorization },
				403,
			]);
			refusals.push([
				`the ${who}'s ${scope} key with a valid cookie`,
				{ origin: PUBLIC_ORIGIN, cookie, authorization },
				403,
			]);
		}
	}
	return refusals;
}

/** Close or reopen a course; a student with no other open course is post-course (SPEC.md section 5.2). */
const closeCourse = (courseId: string, closed = true) =>
	testDb.db
		.updateTable("lti_contexts")
		.set({ closed_at: closed ? new Date().toISOString() : null })
		.where("id", "=", courseId)
		.execute();

function pathFor(
	pattern: string,
	ids: { workspaceId: string; projectId: string; terminalId: string },
): string {
	return pattern
		.replace(":id", ids.workspaceId)
		.replace(":pid", ids.projectId)
		.replace(":tid", ids.terminalId)
		.replace(":checkId", "lint")
		.replace(":server", "python");
}

const socketKeys = Object.keys(ROUTE_POLICY).filter(
	(key) => ROUTE_POLICY[key]?.websocket && key.startsWith("GET "),
);

const workspaceSocketKeys = socketKeys.filter((key) => {
	const access = ROUTE_POLICY[key]?.access;
	return access !== "admin" && access !== "course-instructor" && access !== "staff";
});
const courseSocketKeys = socketKeys.filter(
	(key) => ROUTE_POLICY[key]?.access === "course-instructor",
);
const adminSocketKeys = socketKeys.filter(
	(key) => ROUTE_POLICY[key]?.access === "admin",
);
const staffSocketKeys = socketKeys.filter(
	(key) => ROUTE_POLICY[key]?.access === "staff",
);

test("the nine browser sockets are all in the matrix", () => {
	expect(socketKeys).toHaveLength(9);
	expect(staffSocketKeys).toEqual(["GET /assistant/conversations/:id/socket"]);
	expect(courseSocketKeys).toEqual([
		"GET /courses/:courseId/live-help/:sid/terminals/:tid/ws",
	]);
	expect(adminSocketKeys).toEqual(["GET /admin/root-shell/ws"]);
});

dbDescribe("every browser socket refuses the wrong caller", () => {
	for (const key of workspaceSocketKeys) {
		const { url: pattern } = splitKey(key);
		const access = ROUTE_POLICY[key]?.access;

		test(`${key} (${access})`, () =>
			withWorld(async (app, world) => {
				// The chat socket answers only for a chat tab, so it needs one.
				const chat = key.endsWith("/chat")
					? await app.inject({
							method: "POST",
							url: `/workspaces/${world.a.workspaceId}/terminals`,
							headers: csrfHeaders(world.a.jar, PUBLIC_URL),
							payload: {
								kind: "chat",
								agent: "claude",
								projectId: world.a.projectId,
							},
						})
					: null;
				const path = pathFor(pattern, {
					...world.a,
					terminalId: chat ? (chat.json().id as string) : world.a.terminalId,
				});
				const cookieA = world.a.jar.cookieHeader();
				const refusals: Array<[string, Record<string, string>, number]> = [
					["anonymous", { origin: PUBLIC_ORIGIN }, 401],
					[
						"the disabled user",
						{ origin: PUBLIC_ORIGIN, cookie: world.disabled.cookieHeader() },
						401,
					],
					[
						"A's agent token with no cookie",
						{ origin: PUBLIC_ORIGIN, authorization: `Bearer ${world.a.agentToken}` },
						401,
					],
					[
						"student B",
						{ origin: PUBLIC_ORIGIN, cookie: world.b.jar.cookieHeader() },
						404,
					],
					[
						"an instructor of A's course",
						{ origin: PUBLIC_ORIGIN, cookie: world.instructor.cookieHeader() },
						404,
					],
					["A with no Origin", { cookie: cookieA }, 403],
					[
						"A from a preview Origin",
						{
							cookie: cookieA,
							origin: `https://${world.a.label}-5173.preview.localhost`,
						},
						403,
					],
				];
				if (access === "owner") {
					refusals.push([
						"the administrator",
						{ origin: PUBLIC_ORIGIN, cookie: world.admin.cookieHeader() },
						404,
					]);
				}
				refusals.push(...(await keyRefusals(cookieA)));
				for (const [who, headers, status] of refusals) {
					const result = await upgrade(app, path, headers);
					expect(result.status, `${key} for ${who}`).toBe(status);
					expect(result.calls, `${key} for ${who} reached the agent`).toEqual([]);
				}

				// While A's only course is closed, A is post-course and gets no
				// socket; reopening it lifts that (SPEC.md section 5.2).
				await closeCourse(world.courseId, true);
				const closed = await upgrade(app, path, {
					origin: PUBLIC_ORIGIN,
					cookie: cookieA,
				});
				expect(closed.status, `${key} for post-course A`).toBe(403);
				expect(closed.calls, `${key} for post-course A reached the agent`).toEqual([]);
				await closeCourse(world.courseId, false);

				// The right caller does get through: the refusals above are not
				// just a broken route.
				const allowed = [cookieA];
				if (access === "owner-or-admin") allowed.push(world.admin.cookieHeader());
				for (const cookie of allowed) {
					const result = await upgrade(app, path, { origin: PUBLIC_ORIGIN, cookie });
					expect(
						result.status === 101 || result.calls.length > 0,
						`${key} for its owner answered ${result.status}`,
					).toBe(true);
				}
			}));
	}
});

dbDescribe("an administrator socket refuses everyone else", () => {
	for (const key of adminSocketKeys) {
		test(key, async () => {
			await testDb.truncate();
			const dir = mkdtempSync(join(tmpdir(), "portikus-ws-matrix-"));
			const helper = await startFakeRootShell(join(dir, "root-shell.sock"));
			const app = buildTestServer(testDb.db, mock.issuer, {
				AGENT_PORT: agent.port,
				ROOT_SHELL_SOCKET: helper.socketPath,
			});
			await app.listen({ port: 0, host: "127.0.0.1" });
			try {
				const world = await buildMatrixWorld(app, testDb.db, AGENT_TOKEN);
				const path = splitKey(key).url;
				const admin = world.admin.cookieHeader();
				const refusals: Array<[string, Record<string, string>, number]> = [
					["anonymous", { origin: PUBLIC_ORIGIN }, 401],
					[
						"the disabled user",
						{ origin: PUBLIC_ORIGIN, cookie: world.disabled.cookieHeader() },
						401,
					],
					[
						"an agent token with no cookie",
						{ origin: PUBLIC_ORIGIN, authorization: `Bearer ${world.a.agentToken}` },
						401,
					],
					[
						"a student",
						{ origin: PUBLIC_ORIGIN, cookie: world.a.jar.cookieHeader() },
						403,
					],
					[
						"an instructor",
						{ origin: PUBLIC_ORIGIN, cookie: world.instructor.cookieHeader() },
						403,
					],
					["the administrator with no Origin", { cookie: admin }, 403],
					[
						"the administrator from a preview Origin",
						{
							cookie: admin,
							origin: `https://${world.a.label}-5173.preview.localhost`,
						},
						403,
					],
				];
				refusals.push(...(await keyRefusals(admin)));
				for (const [who, headers, status] of refusals) {
					const result = await upgrade(app, path, headers);
					expect(result.status, `${key} for ${who}`).toBe(status);
				}
				expect(helper.connections, "a refused caller reached the helper").toEqual([]);

				const allowed = await upgrade(app, path, {
					origin: PUBLIC_ORIGIN,
					cookie: admin,
				});
				expect(allowed.status).toBe(101);
			} finally {
				await app.close();
				await helper.close();
			}
		});
	}
});

dbDescribe("a staff socket opens only for its owner", () => {
	for (const key of staffSocketKeys) {
		test(key, () =>
			withWorld(async (app, world) => {
				// The administrator's own conversation: nobody else may open it.
				const owner = await testDb.db
					.selectFrom("users")
					.select("id")
					.where("oidc_subject", "=", "carol")
					.executeTakeFirstOrThrow();
				const conversation = await testDb.db
					.insertInto("assistant_conversations")
					.values({ user_id: owner.id })
					.returning("id")
					.executeTakeFirstOrThrow();
				const path = splitKey(key).url.replace(":id", conversation.id);
				const admin = world.admin.cookieHeader();
				const refusals: Array<[string, Record<string, string>, number]> = [
					["anonymous", { origin: PUBLIC_ORIGIN }, 401],
					[
						"the disabled user",
						{ origin: PUBLIC_ORIGIN, cookie: world.disabled.cookieHeader() },
						401,
					],
					[
						"an agent token with no cookie",
						{ origin: PUBLIC_ORIGIN, authorization: `Bearer ${world.a.agentToken}` },
						401,
					],
					[
						"a student",
						{ origin: PUBLIC_ORIGIN, cookie: world.a.jar.cookieHeader() },
						403,
					],
					[
						"another staff member",
						{ origin: PUBLIC_ORIGIN, cookie: world.instructor.cookieHeader() },
						404,
					],
					["the owner with no Origin", { cookie: admin }, 403],
					[
						"the owner from a preview Origin",
						{
							cookie: admin,
							origin: `https://${world.a.label}-5173.preview.localhost`,
						},
						403,
					],
				];
				refusals.push(...(await keyRefusals(admin)));
				for (const [who, headers, status] of refusals) {
					const result = await upgrade(app, path, headers);
					expect(result.status, `${key} for ${who}`).toBe(status);
				}
				const allowed = await upgrade(app, path, {
					origin: PUBLIC_ORIGIN,
					cookie: admin,
				});
				expect(allowed.status).toBe(101);

				// The instructor's own conversation: the administrator, who just
				// opened theirs, gets a 404 on it, and its owner gets in.
				const helper = await testDb.db
					.selectFrom("users")
					.select("id")
					.where("oidc_subject", "=", "ivy")
					.executeTakeFirstOrThrow();
				const theirs = await testDb.db
					.insertInto("assistant_conversations")
					.values({ user_id: helper.id })
					.returning("id")
					.executeTakeFirstOrThrow();
				const theirPath = splitKey(key).url.replace(":id", theirs.id);
				const foreign = await upgrade(app, theirPath, {
					origin: PUBLIC_ORIGIN,
					cookie: admin,
				});
				expect(
					foreign.status,
					"the administrator on the instructor's conversation",
				).toBe(404);
				const instructor = world.instructor.cookieHeader();
				const own = await upgrade(app, theirPath, {
					origin: PUBLIC_ORIGIN,
					cookie: instructor,
				});
				expect(own.status, "the instructor on their own conversation").toBe(101);
				// No key opens it either, with its owner's cookie or without.
				for (const [who, headers, status] of await keyRefusals(instructor)) {
					const result = await upgrade(app, theirPath, headers);
					expect(result.status, `${key} for ${who} on their own conversation`).toBe(
						status,
					);
				}
			}),
		);
	}
});

dbDescribe("a socket with A's workspace and B's child id is a 404", () => {
	// The live help socket's own test checks its mixed terminal.
	for (const key of workspaceSocketKeys.filter((one) => /:(pid|tid)/.test(one))) {
		test(key, () =>
			withWorld(async (app, world) => {
				const path = pathFor(splitKey(key).url, {
					workspaceId: world.a.workspaceId,
					projectId: world.b.projectId,
					terminalId: world.b.terminalId,
				});
				const result = await upgrade(app, path, {
					origin: PUBLIC_ORIGIN,
					cookie: world.a.jar.cookieHeader(),
				});
				expect(result.status).toBe(404);
				expect(result.calls).toEqual([]);
			}),
		);
	}
});

/**
 * A's live help with the course's instructor, and A's browser open, so the
 * helper's socket would open (ADR 0063). Returns the socket path for `terminalId`.
 */
async function openLiveHelp(world: MatrixWorld, terminalId: string): Promise<string> {
	const helper = await testDb.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", "ivy")
		.executeTakeFirstOrThrow();
	const session = await testDb.db
		.insertInto("live_help_sessions")
		.values({
			workspace_id: world.a.workspaceId,
			project_id: world.a.projectId,
			helper_user_id: helper.id,
			course_id: world.courseId,
			ends_at: new Date(Date.now() + 3_600_000).toISOString(),
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	await testDb.db
		.insertInto("workspace_connections")
		.values({ workspace_id: world.a.workspaceId })
		.execute();
	return `/courses/${world.courseId}/live-help/${session.id}/terminals/${terminalId}/ws`;
}

dbDescribe("a live help socket refuses everyone but the helper", () => {
	for (const key of courseSocketKeys) {
		test(key, () =>
			withWorld(async (app, world) => {
				const path = await openLiveHelp(world, world.a.terminalId);
				const helper = world.instructor.cookieHeader();
				const refusals: Array<[string, Record<string, string>, number]> = [
					["anonymous", { origin: PUBLIC_ORIGIN }, 401],
					[
						"the disabled user",
						{ origin: PUBLIC_ORIGIN, cookie: world.disabled.cookieHeader() },
						401,
					],
					[
						"A's agent token with no cookie",
						{ origin: PUBLIC_ORIGIN, authorization: `Bearer ${world.a.agentToken}` },
						401,
					],
					[
						"student A, the owner",
						{ origin: PUBLIC_ORIGIN, cookie: world.a.jar.cookieHeader() },
						404,
					],
					[
						"student B",
						{ origin: PUBLIC_ORIGIN, cookie: world.b.jar.cookieHeader() },
						404,
					],
					[
						"the administrator",
						{ origin: PUBLIC_ORIGIN, cookie: world.admin.cookieHeader() },
						404,
					],
					["the helper with no Origin", { cookie: helper }, 403],
					[
						"the helper from a preview Origin",
						{
							cookie: helper,
							origin: `https://${world.a.label}-5173.preview.localhost`,
						},
						403,
					],
				];
				refusals.push(...(await keyRefusals(helper)));
				for (const [who, headers, status] of refusals) {
					const result = await upgrade(app, path, headers);
					expect(result.status, `${key} for ${who}`).toBe(status);
					expect(result.calls, `${key} for ${who} reached the agent`).toEqual([]);
				}

				// B's terminal under A's session is outside the session's project.
				const mixed = await upgrade(
					app,
					path.replace(world.a.terminalId, world.b.terminalId),
					{ origin: PUBLIC_ORIGIN, cookie: helper },
				);
				expect(mixed.status).toBe(404);
				expect(mixed.calls).toEqual([]);

				const allowed = await upgrade(app, path, {
					origin: PUBLIC_ORIGIN,
					cookie: helper,
				});
				expect(
					allowed.status === 101 || allowed.calls.length > 0,
					`${key} for the helper answered ${allowed.status}`,
				).toBe(true);
			}),
		);
	}
});

/** How long an access change has to reach an open socket (SPEC.md sections 5.3, 24.7). */
const CLOSE_WITHIN_MS = 2000;

interface HeldSocket {
	ws: WebSocket;
	closeCode: number | null;
}

/** Open a socket and keep watching it; rejects with the HTTP status of a refusal. */
function hold(
	app: FastifyInstance,
	path: string,
	headers: Record<string, string>,
): Promise<HeldSocket> {
	const { port } = app.server.address() as AddressInfo;
	const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
	const held: HeldSocket = { ws, closeCode: null };
	ws.on("close", (code) => {
		held.closeCode = code;
	});
	return new Promise((resolve, reject) => {
		ws.once("open", () => resolve(held));
		ws.once("unexpected-response", (_request, response) => {
			reject(new Error(`${path} answered ${response.statusCode}`));
			ws.terminate();
		});
		ws.once("error", reject);
	});
}

type SocketName =
	| "the owner's workspace socket"
	| "the owner's terminal"
	| "another student's workspace socket"
	| "an administrator on that student's workspace"
	| "the administrator's root shell"
	| "the administrator's assistant"
	| "the instructor's assistant"
	| "the instructor's live help terminal";

type Change = (app: FastifyInstance, world: MatrixWorld) => Promise<unknown>;

const setUserColumn = (subject: string, values: Record<string, unknown>) =>
	testDb.db
		.updateTable("users")
		.set(values)
		.where("oidc_subject", "=", subject)
		.execute();

const subjectsId = async (subject: string): Promise<string> =>
	(
		await testDb.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", subject)
			.executeTakeFirstOrThrow()
	).id;

const accessChanges: Array<[string, Change, SocketName[]]> = [
	[
		"the administrator signs out",
		(app, world) =>
			app.inject({
				method: "POST",
				url: "/auth/logout",
				headers: csrfHeaders(world.admin, PUBLIC_URL),
			}),
		[
			"an administrator on that student's workspace",
			"the administrator's root shell",
			"the administrator's assistant",
		],
	],
	[
		"the student's session runs out",
		async (_app, world) =>
			testDb.db
				.updateTable("sessions")
				.set({ expires_at: new Date(Date.now() - 5000).toISOString() })
				.where("user_id", "=", world.a.userId)
				.execute(),
		["the owner's workspace socket", "the owner's terminal"],
	],
	[
		"the student's only course closes",
		(_app, world) => closeCourse(world.courseId),
		["the owner's workspace socket", "the owner's terminal"],
	],
	[
		"the instructor's account is disabled",
		() => setUserColumn("ivy", { disabled_at: new Date().toISOString() }),
		["the instructor's assistant", "the instructor's live help terminal"],
	],
	[
		"the administrator is demoted, straight in the database",
		() => setUserColumn("carol", { role: "student" }),
		[
			"an administrator on that student's workspace",
			"the administrator's root shell",
			"the administrator's assistant",
		],
	],
	[
		"the instructor is removed from the course",
		async () =>
			testDb.db
				.deleteFrom("lti_memberships")
				.where("user_id", "=", await subjectsId("ivy"))
				.execute(),
		["the instructor's live help terminal"],
	],
	[
		"live help ends",
		() =>
			testDb.db
				.updateTable("live_help_sessions")
				.set({ ended_at: new Date().toISOString(), end_reason: "stopped" })
				.execute(),
		["the instructor's live help terminal"],
	],
];

dbDescribe("open sockets follow the access they were opened under", () => {
	for (const [event, change, closes] of accessChanges) {
		test(`${event}: the affected sockets close within 2 seconds, the rest stay open`, async () => {
			await testDb.truncate();
			const dir = mkdtempSync(join(tmpdir(), "portikus-ws-matrix-"));
			const helper = await startFakeRootShell(join(dir, "root-shell.sock"));
			const app = buildTestServer(testDb.db, mock.issuer, {
				AGENT_PORT: agent.port,
				ROOT_SHELL_SOCKET: helper.socketPath,
			});
			await app.listen({ port: 0, host: "127.0.0.1" });
			const open: Record<string, HeldSocket> = {};
			try {
				const world = await buildMatrixWorld(app, testDb.db, AGENT_TOKEN);
				const adminConversation = await testDb.db
					.insertInto("assistant_conversations")
					.values({ user_id: await subjectsId("carol") })
					.returning("id")
					.executeTakeFirstOrThrow();
				const instructorConversation = await testDb.db
					.insertInto("assistant_conversations")
					.values({ user_id: await subjectsId("ivy") })
					.returning("id")
					.executeTakeFirstOrThrow();
				const liveHelpPath = await openLiveHelp(world, world.a.terminalId);
				const as = (jar: { cookieHeader(): string }) => ({
					origin: PUBLIC_ORIGIN,
					cookie: jar.cookieHeader(),
				});
				const plan: Array<[SocketName, string, { cookieHeader(): string }]> = [
					[
						"the owner's workspace socket",
						`/workspaces/${world.a.workspaceId}/ws`,
						world.a.jar,
					],
					[
						"the owner's terminal",
						`/workspaces/${world.a.workspaceId}/terminals/${world.a.terminalId}/ws`,
						world.a.jar,
					],
					[
						"another student's workspace socket",
						`/workspaces/${world.b.workspaceId}/ws`,
						world.b.jar,
					],
					[
						"an administrator on that student's workspace",
						`/workspaces/${world.a.workspaceId}/ws`,
						world.admin,
					],
					["the administrator's root shell", "/admin/root-shell/ws", world.admin],
					[
						"the administrator's assistant",
						`/assistant/conversations/${adminConversation.id}/socket`,
						world.admin,
					],
					[
						"the instructor's assistant",
						`/assistant/conversations/${instructorConversation.id}/socket`,
						world.instructor,
					],
					["the instructor's live help terminal", liveHelpPath, world.instructor],
				];
				for (const [name, path, jar] of plan) {
					open[name] = await hold(app, path, as(jar));
				}
				// Give the terminal pipes a moment to prove they stay up unprompted.
				await new Promise((resolve) => setTimeout(resolve, 300));
				for (const [name, held] of Object.entries(open)) {
					expect(held.ws.readyState, `${name} before the change`).toBe(WebSocket.OPEN);
				}

				const started = Date.now();
				await change(app, world);
				await new Promise((resolve) =>
					setTimeout(resolve, Math.max(0, started + CLOSE_WITHIN_MS - Date.now())),
				);

				for (const [name, held] of Object.entries(open)) {
					const shouldClose = (closes as string[]).includes(name);
					expect(
						held.closeCode !== null,
						`${name} ${shouldClose ? "closed" : "stayed open"} (${event})`,
					).toBe(shouldClose);
				}
			} finally {
				for (const held of Object.values(open)) held.ws.terminate();
				await app.close();
				await helper.close();
			}
		});
	}
});
