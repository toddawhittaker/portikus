import {
	CookieJar,
	csrfHeaders,
	loginAs,
	openWorkspaceSocket,
} from "@portikus/auth/testing";
import {
	type HealthSample,
	QUOTA_SHRINK_MESSAGE,
	THROTTLE_LIFTED_TITLE,
	type WorkspaceState,
} from "@portikus/contracts";
import { dbTest, hasTestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { type KyselyPlugin, sql } from "kysely";
import { beforeEach, describe, expect, test } from "vitest";
import { type ImageFacts, toImageVersion } from "../admin/workspace-summary.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * The admin workspace detail, archive and storage routes (SPEC.md §20.1,
 * §20.2).
 */

const skip = !hasTestDb();
const AGENT_TOKEN = "admin-detail-token";

let app: FastifyInstance;
let alice: CookieJar;
let carol: CookieJar;
let workspaceId: string;

const world = useApiWorld({ agent: AGENT_TOKEN, server: false });

async function start(overrides: { AGENT_PORT?: number } = {}): Promise<void> {
	app = buildTestServer(world.db, world.mock.issuer, {
		AGENT_PORT: world.agent.port,
		...overrides,
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(app, "alice", alice);
	carol = new CookieJar();
	await loginAs(app, "carol", carol);
	workspaceId = (
		await app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
		})
	).json().id;
}

beforeEach(async () => {
	if (skip) return;
	// The worker seeds this row; the detail reads the platform guard values from it.
	await world.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600 })
		.execute();
	return async () => {
		await app?.close();
	};
});

async function markRunning(): Promise<void> {
	await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			agent_token: `${AGENT_TOKEN}:${workspaceId}`,
		})
		.where("id", "=", workspaceId)
		.execute();
}

function detail() {
	return app.inject({
		method: "GET",
		url: `/admin/workspaces/${workspaceId}`,
		headers: { cookie: carol.cookieHeader() },
	});
}

function post(jar: CookieJar, url: string) {
	return app.inject({ method: "POST", url, headers: csrfHeaders(jar, PUBLIC_URL) });
}

function putQuota(payload: unknown) {
	return app.inject({
		method: "PUT",
		url: `/admin/workspaces/${workspaceId}/quota`,
		headers: csrfHeaders(carol, PUBLIC_URL),
		payload: payload as Record<string, unknown>,
	});
}

async function auditActions(): Promise<
	{ action: string; actor: string; metadata: unknown }[]
> {
	return world.db
		.selectFrom("audit_events")
		.select(["action", "actor", "metadata"])
		.where("target", "=", workspaceId)
		.orderBy("id")
		.execute();
}

async function carolId(): Promise<string> {
	const row = await world.db
		.selectFrom("users")
		.select("id")
		.where("display_name", "like", "Carol%")
		.executeTakeFirstOrThrow();
	return row.id;
}

function sample(overrides: Partial<HealthSample["host"] & object> = {}): HealthSample {
	return {
		controller: { reachable: true, errorCode: null },
		host: {
			observedAt: new Date().toISOString(),
			loadAverage: [0.1, 0.2, 0.3],
			cpuCount: 4,
			memory: { usedBytes: 1, totalBytes: 2 },
			pool: { name: "default", usedBytes: 1, totalBytes: 2, metadataPercent: null },
			profileLimits: { cpu: "2", memory: "4GiB", processes: "2000" },
			image: { fingerprint: "newfingerprint0000", serial: "2026.09.9" },
			instances: [],
			rates: null,
			volumes: null,
			shaping: null,
			...overrides,
		},
		runningWorkspaces: null,
	};
}

describe("toImageVersion", () => {
	const sampledAt = new Date("2026-12-13T03:37:19.000Z");
	const before = new Date("2026-12-13T03:36:35.000Z");
	const after = new Date("2026-12-13T03:38:00.000Z");
	const facts: ImageFacts = {
		currentFingerprint: "aaaa1111bbbb2222",
		observedAt: sampledAt,
		instances: new Map([
			["ws-new", { fingerprint: "aaaa1111bbbb2222", serial: "2026.09.9" }],
			["ws-old", { fingerprint: "cccc3333dddd4444", serial: null }],
		]),
	};

	test("an instance on the current image shows its serial and is current", () => {
		expect(toImageVersion("ws-new", null, before, facts)).toEqual({
			label: "2026.09.9",
			fingerprint: "aaaa1111bbbb2222",
			current: true,
		});
	});

	test("an instance without a serial falls back to the fingerprint prefix", () => {
		expect(toImageVersion("ws-old", null, before, facts)).toEqual({
			label: "cccc3333dddd",
			fingerprint: "cccc3333dddd4444",
			current: false,
		});
	});

	test("a newer sample wins even when it disagrees with the stored fingerprint", () => {
		expect(toImageVersion("ws-old", "aaaa1111bbbb2222", before, facts)).toEqual({
			label: "cccc3333dddd",
			fingerprint: "cccc3333dddd4444",
			current: false,
		});
	});

	test("a sample older than the row's last change loses to the stored fingerprint", () => {
		expect(toImageVersion("ws-old", "aaaa1111bbbb2222", after, facts)).toEqual({
			label: "aaaa1111bbbb",
			fingerprint: "aaaa1111bbbb2222",
			current: true,
		});
	});

	test("an older sample that agrees with the stored fingerprint still supplies the serial", () => {
		expect(toImageVersion("ws-new", "aaaa1111bbbb2222", after, facts)).toEqual({
			label: "2026.09.9",
			fingerprint: "aaaa1111bbbb2222",
			current: true,
		});
	});

	test("an older sample that disagrees is dropped, and the stored fingerprint is labelled by its hash", () => {
		expect(toImageVersion("ws-new", "cccc3333dddd4444", after, facts)).toEqual({
			label: "cccc3333dddd",
			fingerprint: "cccc3333dddd4444",
			current: false,
		});
	});

	test("a sample taken at the very moment of the change does not outrank it", () => {
		expect(toImageVersion("ws-old", "aaaa1111bbbb2222", sampledAt, facts)).toEqual({
			label: "aaaa1111bbbb",
			fingerprint: "aaaa1111bbbb2222",
			current: true,
		});
	});

	test("without a sample, the stored fingerprint is shown and currency is unknown", () => {
		expect(toImageVersion("ws-new", "eeee5555ffff6666", before, null)).toEqual({
			label: "eeee5555ffff",
			fingerprint: "eeee5555ffff6666",
			current: null,
		});
	});
});

dbTest("a stopped workspace shows Stopped and no live usage", async () => {
	await start();
	const res = await detail();
	expect(res.statusCode).toBe(200);
	const body = res.json();
	expect(body.workspace.id).toBe(workspaceId);
	expect(body.owner.displayName).toMatch(/Alice/);
	expect(body.agent).toBe("stopped");
	expect(body.usage).toBeNull();
	expect(body.storage).toBeNull();
	expect(body.ports).toEqual([]);
	// The maintenance routes are registered, so both buttons are on.
	expect(body.capabilities).toEqual({ rebuild: true, resetDocker: true });
});

dbTest("the detail fills storage from the agent's per-class figures", async () => {
	await start();
	await markRunning();
	const gib = 1024 ** 3;
	world.agent.storage.set(workspaceId, {
		home: { usedBytes: 5 * gib, totalBytes: 25 * gib },
		docker: { usedBytes: 2 * gib, totalBytes: 20 * gib },
		recovery: { usedBytes: gib, totalBytes: 3 * gib },
	});
	try {
		const body = (await detail()).json();
		expect(body.storage).toEqual({
			home: { usedBytes: 5 * gib, limitBytes: 25 * gib },
			docker: { usedBytes: 2 * gib, limitBytes: 20 * gib },
			recovery: { usedBytes: gib, limitBytes: 3 * gib },
		});

		// A class the agent could not measure leaves the whole figure null.
		world.agent.storage.set(workspaceId, {
			home: { usedBytes: 5 * gib, totalBytes: 25 * gib },
			docker: null,
			recovery: { usedBytes: gib, totalBytes: 3 * gib },
		});
		expect((await detail()).json().storage).toBeNull();
	} finally {
		world.agent.storage.delete(workspaceId);
	}
});

dbTest(
	"an administrator's rebuild shows as the detail's pending operation",
	async () => {
		await start();
		const res = await app.inject({
			method: "POST",
			url: `/admin/workspaces/${workspaceId}/rebuild`,
			headers: csrfHeaders(carol, PUBLIC_URL),
			payload: { resetDocker: false },
		});
		expect(res.statusCode).toBe(202);
		expect((await detail()).json().workspace.pendingOperation).toBe("rebuild");
		expect((await auditActions()).map((a) => a.action)).toContain(
			"workspace.rebuild_requested",
		);
	},
);

dbTest("the detail is 404, not 500, before platform settings exist", async () => {
	await start();
	await world.db.deleteFrom("settings").execute();
	const res = await detail();
	expect(res.statusCode).toBe(404);
	expect(res.json()).toMatchObject({
		code: "NOT_FOUND",
		message: "Platform settings are not set yet",
	});
});

dbTest("an unknown workspace is 404", async () => {
	await start();
	const res = await app.inject({
		method: "GET",
		url: `/admin/workspaces/${crypto.randomUUID()}`,
		headers: { cookie: carol.cookieHeader() },
	});
	expect(res.statusCode).toBe(404);
	expect(res.json().code).toBe("WORKSPACE_NOT_FOUND");
});

dbTest(
	"a running workspace shows live usage, ports and preview sessions, and nothing secret",
	async () => {
		await start();
		await markRunning();
		world.agent.listening.set(workspaceId, [
			{
				port: 3000,
				addresses: ["0.0.0.0"],
				protocolHint: "http",
				process: {
					pid: 9,
					command: "node",
					commandLine: "node server.js --token=hunter2",
				},
				previewReachability: "reachable",
				system: false,
				observedAt: new Date().toISOString(),
			},
		]);
		const session = await world.db
			.selectFrom("sessions")
			.innerJoin("users", "users.id", "sessions.user_id")
			.select(["sessions.id", "sessions.user_id"])
			.where("users.display_name", "like", "Alice%")
			.executeTakeFirstOrThrow();
		await world.db
			.insertInto("preview_sessions")
			.values({
				token_hash: "hash-1",
				user_id: session.user_id,
				session_id: session.id,
				workspace_id: workspaceId,
				port: 3000,
				preview_host: "x.preview.localhost",
			})
			.execute();

		// The registry connects to the agent within a few polls.
		let body = (await detail()).json();
		for (let i = 0; i < 100 && body.ports.length === 0; i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			body = (await detail()).json();
		}

		expect(body.agent).toBe("answering");
		expect(body.usage).toEqual({
			cpuPercent: 1.5,
			memory: { usedBytes: 100, totalBytes: 200 },
			disk: { usedBytes: 300, totalBytes: 400 },
		});
		expect(body.ports).toEqual([
			{ port: 3000, command: "node", previewReachability: "reachable", system: false },
		]);
		expect(body.previewSessions).toHaveLength(1);
		expect(body.previewSessions[0].port).toBe(3000);

		const text = JSON.stringify(body);
		for (const key of [
			"commandLine",
			"processes",
			"agent_token",
			"agentToken",
			"hunter2",
		]) {
			expect(text).not.toContain(key);
		}
	},
);

dbTest(
	"an administrator's workspace socket never carries listening services",
	async () => {
		await start();
		await markRunning();
		world.agent.listening.set(workspaceId, [
			{
				port: 3000,
				addresses: ["0.0.0.0"],
				protocolHint: "http",
				process: { pid: 9, command: "node", commandLine: "node s.js --token=hunter2" },
				container: { id: "abc", name: "secret-db" },
				previewReachability: "reachable",
				system: false,
				observedAt: new Date().toISOString(),
			},
		]);
		const admin = await openWorkspaceSocket(app, workspaceId, carol, PUBLIC_URL);
		const owner = await openWorkspaceSocket(app, workspaceId, alice, PUBLIC_URL);
		// The owner seeing the list proves the registry has it.
		for (let i = 0; i < 100; i++) {
			const seen = owner.messages.some(
				(m) => m.type === "listening-services" && m.services.length > 0,
			);
			if (seen) break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(
			owner.messages.some(
				(m) => m.type === "listening-services" && m.services.length > 0,
			),
		).toBe(true);
		expect(admin.messages.some((m) => m.type === "listening-services")).toBe(false);
		const text = JSON.stringify(admin.messages);
		for (const key of ["commandLine", "hunter2", "secret-db", "pid"]) {
			expect(text).not.toContain(key);
		}
		await admin.close();
		await owner.close();
	},
);

dbTest(
	"a layout save is announced to the owner's sockets and never an administrator's",
	async () => {
		await start();
		const project = await world.db
			.insertInto("projects")
			.values({
				workspace_id: workspaceId,
				slug: "synced",
				name: "synced",
				path: "/home/student/projects/synced",
				source: "new",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		const admin = await openWorkspaceSocket(app, workspaceId, carol, PUBLIC_URL);
		const owner = await openWorkspaceSocket(app, workspaceId, alice, PUBLIC_URL);
		const isLayout = (m: { type: string }) => m.type === "layout";
		// A new owner socket hears the current version at once.
		for (let i = 0; i < 100 && !owner.messages.some(isLayout); i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(owner.messages.filter(isLayout)).toEqual([
			{ type: "layout", projectId: project.id, version: 0 },
		]);

		const saved = await app.inject({
			method: "PUT",
			url: `/workspaces/${workspaceId}/projects/${project.id}/layout`,
			headers: { ...csrfHeaders(alice, PUBLIC_URL), "if-match": '"0"' },
			payload: {
				tabs: [
					{ id: "tab-1", root: { type: "leaf", terminalId: crypto.randomUUID() } },
				],
			},
		});
		expect(saved.statusCode).toBe(204);
		for (let i = 0; i < 100 && owner.messages.filter(isLayout).length < 2; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(owner.messages.filter(isLayout).at(-1)).toEqual({
			type: "layout",
			projectId: project.id,
			version: 1,
		});
		expect(admin.messages.some(isLayout)).toBe(false);
		await admin.close();
		await owner.close();
	},
);

dbTest("a running workspace whose agent is down says so", async () => {
	await start({ AGENT_PORT: 1 });
	await markRunning();
	const body = (await detail()).json();
	expect(body.agent).toBe("not_answering");
	expect(body.usage).toBeNull();
});

dbTest("the detail asks the agent once, through /usage only", async () => {
	await start();
	await markRunning();
	const before = world.agent.healthHits;
	const body = (await detail()).json();
	expect(body.agent).toBe("answering");
	expect(body.usage).not.toBeNull();
	expect(world.agent.healthHits).toBe(before);
});

dbTest("the image version comes from the newest health sample", async () => {
	await start();
	const row = await world.db
		.selectFrom("workspaces")
		.select("incus_instance_name")
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	await world.db
		.insertInto("health_samples")
		.values({
			sample: JSON.stringify(
				sample({
					instances: [
						{
							name: row.incus_instance_name as string,
							imageFingerprint: "newfingerprint0000",
							imageSerial: "2026.09.9",
						},
					],
				}),
			),
		})
		.execute();

	expect((await detail()).json().image).toEqual({
		label: "2026.09.9",
		fingerprint: "newfingerprint0000",
		current: true,
	});
});

dbTest(
	"an administrator stops another user's workspace and the audit names them",
	async () => {
		await start();
		const res = await post(carol, `/workspaces/${workspaceId}/stop`);
		expect(res.statusCode).toBe(202);

		const body = (await detail()).json();
		expect(body.workspace.desiredState).toBe("stopped");
		const stop = body.recentAudit.find(
			(event: { action: string }) => event.action === "workspace.stop_requested",
		);
		expect(stop.actor).toBe(`user:${await carolId()}`);
		expect(stop.actorName).toMatch(/Carol/);
		// The detail's audit rows carry the same arrival fields as the Audit tab's.
		expect(stop).toMatchObject({ via: "session", apiKeyId: null });
	},
);

dbTest(
	"the recent audit leaves out API key use, which the Audit list still shows",
	async () => {
		await start();
		const owner = await world.db
			.selectFrom("users")
			.select("id")
			.where("display_name", "like", "Alice%")
			.executeTakeFirstOrThrow();
		await world.db
			.insertInto("audit_events")
			.values([
				{
					actor: `user:${owner.id}`,
					target: owner.id,
					action: "api_key.used",
					result: "ok",
					metadata: null,
				},
				{
					actor: `user:${owner.id}`,
					target: workspaceId,
					action: "workspace.restart_requested",
					result: "ok",
					metadata: null,
				},
			])
			.execute();

		const recent: { action: string }[] = (await detail()).json().recentAudit;
		expect(recent.map((event) => event.action)).toContain(
			"workspace.restart_requested",
		);
		expect(recent.map((event) => event.action)).not.toContain("api_key.used");

		const full = await app.inject({
			method: "GET",
			url: "/admin/audit?action=api_key.used",
			headers: { cookie: carol.cookieHeader() },
		});
		expect(full.json().events).toHaveLength(1);
	},
);

dbTest("archive stops the workspace and refuses start and restart", async () => {
	await start();
	await world.db
		.updateTable("workspaces")
		.set({ desired_state: "running" })
		.where("id", "=", workspaceId)
		.execute();

	const archived = await post(carol, `/admin/workspaces/${workspaceId}/archive`);
	expect(archived.statusCode).toBe(200);
	expect(archived.json().archivedAt).not.toBeNull();
	expect(archived.json().desiredState).toBe("stopped");

	for (const jar of [alice, carol]) {
		for (const action of ["start", "restart"]) {
			const res = await post(jar, `/workspaces/${workspaceId}/${action}`);
			expect(res.statusCode).toBe(409);
			expect(res.json()).toEqual({
				code: "WORKSPACE_ARCHIVED",
				message: "This workspace was archived by an administrator.",
			});
		}
	}
	expect((await post(alice, `/workspaces/${workspaceId}/stop`)).statusCode).toBe(202);

	// Archiving twice writes one audit row.
	await post(carol, `/admin/workspaces/${workspaceId}/archive`);

	const unarchived = await post(carol, `/admin/workspaces/${workspaceId}/unarchive`);
	expect(unarchived.statusCode).toBe(200);
	expect(unarchived.json().archivedAt).toBeNull();
	expect((await post(alice, `/workspaces/${workspaceId}/start`)).statusCode).toBe(202);

	const actions = (await auditActions()).map((row) => row.action);
	expect(actions.filter((a) => a === "workspace.archived")).toHaveLength(1);
	expect(actions.filter((a) => a === "workspace.unarchived")).toHaveLength(1);
	const archiveRow = (await auditActions()).find(
		(r) => r.action === "workspace.archived",
	);
	expect(archiveRow?.actor).toBe(`user:${await carolId()}`);
});

dbTest(
	"a start that read the workspace before an archive does not undo it",
	async () => {
		await start();
		// The start's read of the workspace is held while an administrator archives it.
		let held = false;
		const archiveDuringRead: KyselyPlugin = {
			transformQuery: (args) => args.node,
			transformResult: async (args) => {
				const row = args.result.rows[0] as
					| { id?: unknown; archived_at?: unknown }
					| undefined;
				if (!held && row?.id === workspaceId && row?.archived_at === null) {
					held = true;
					const archived = await post(
						carol,
						`/admin/workspaces/${workspaceId}/archive`,
					);
					expect(archived.statusCode).toBe(200);
				}
				return args.result;
			},
		};
		const racing = buildTestServer(
			world.db.withPlugin(archiveDuringRead),
			world.mock.issuer,
			{
				AGENT_PORT: world.agent.port,
			},
		);
		await racing.ready();
		try {
			const res = await racing.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/start`,
				headers: csrfHeaders(alice, PUBLIC_URL),
			});
			expect(held).toBe(true);
			expect(res.statusCode).toBe(409);
			expect(res.json().code).toBe("WORKSPACE_ARCHIVED");
		} finally {
			await racing.close();
		}
		const row = await world.db
			.selectFrom("workspaces")
			.select("desired_state")
			.where("id", "=", workspaceId)
			.executeTakeFirstOrThrow();
		expect(row.desired_state).toBe("stopped");
		const actions = (await auditActions()).map((r) => r.action);
		expect(actions).not.toContain("workspace.start_requested");
	},
);

for (const action of ["start", "stop"]) {
	dbTest(`a ${action} whose workspace is deleted after the read is 404`, async () => {
		await start();
		let held = false;
		const deleteDuringRead: KyselyPlugin = {
			transformQuery: (args) => args.node,
			transformResult: async (args) => {
				const row = args.result.rows[0] as
					| { id?: unknown; archived_at?: unknown }
					| undefined;
				if (!held && row?.id === workspaceId && row?.archived_at === null) {
					held = true;
					await world.db
						.deleteFrom("workspaces")
						.where("id", "=", workspaceId)
						.execute();
				}
				return args.result;
			},
		};
		const racing = buildTestServer(
			world.db.withPlugin(deleteDuringRead),
			world.mock.issuer,
			{ AGENT_PORT: world.agent.port },
		);
		await racing.ready();
		try {
			const res = await racing.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/${action}`,
				headers: csrfHeaders(alice, PUBLIC_URL),
			});
			expect(held).toBe(true);
			expect(res.statusCode).toBe(404);
			expect(res.json().code).toBe("WORKSPACE_NOT_FOUND");
		} finally {
			await racing.close();
		}
	});
}

dbTest("archive and unarchive of an unknown workspace are 404", async () => {
	await start();
	for (const action of ["archive", "unarchive"]) {
		const res = await post(carol, `/admin/workspaces/${crypto.randomUUID()}/${action}`);
		expect(res.statusCode).toBe(404);
	}
	expect((await post(carol, "/admin/workspaces/not-a-uuid/archive")).statusCode).toBe(
		400,
	);
});

dbTest("storage grows, is audited, and shows as pending", async () => {
	await start();
	// As the worker records it once the volumes exist.
	await world.db
		.updateTable("workspaces")
		.set({
			state: "stopped",
			quota_applied: JSON.stringify({ homeGiB: 25, dockerGiB: 20 }),
		})
		.where("id", "=", workspaceId)
		.execute();
	const res = await putQuota({ homeGiB: 40, dockerGiB: 20 });
	expect(res.statusCode).toBe(200);
	// The recovery size rides along untouched.
	expect(res.json().quotaConfig).toEqual({
		homeGiB: 40,
		dockerGiB: 20,
		recoveryGiB: 3,
	});

	const row = (await auditActions()).find(
		(r) => r.action === "workspace.quota_updated",
	);
	expect(row?.actor).toBe(`user:${await carolId()}`);
	expect(row?.metadata).toEqual({
		from: { homeGiB: 25, dockerGiB: 20 },
		to: { homeGiB: 40, dockerGiB: 20 },
	});

	// The worker has not applied it yet, so applied and wanted differ.
	const body = (await detail()).json();
	expect(body.workspace.quotaConfig).toEqual({
		homeGiB: 40,
		dockerGiB: 20,
		recoveryGiB: 3,
	});
	expect(body.quotaApplied).toEqual({ homeGiB: 25, dockerGiB: 20 });

	// The same sizes again change nothing and write no row.
	await putQuota({ homeGiB: 40, dockerGiB: 20 });
	const rows = (await auditActions()).filter(
		(r) => r.action === "workspace.quota_updated",
	);
	expect(rows).toHaveLength(1);
});

/** Put the workspace past provisioning with the given stored quota. */
async function setStoredQuota(quota: Record<string, number>): Promise<void> {
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped", quota_config: JSON.stringify(quota) })
		.where("id", "=", workspaceId)
		.execute();
}

async function storedQuota(): Promise<unknown> {
	const row = await world.db
		.selectFrom("workspaces")
		.select("quota_config")
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	return row.quota_config;
}

dbTest("a quota change keeps recoveryGiB", async () => {
	await start();
	await setStoredQuota({ homeGiB: 25, dockerGiB: 20, recoveryGiB: 10 });
	const res = await putQuota({ homeGiB: 40, dockerGiB: 20 });
	expect(res.statusCode).toBe(200);
	expect(await storedQuota()).toEqual({ homeGiB: 40, dockerGiB: 20, recoveryGiB: 10 });
});

dbTest("a quota change is refused while the workspace is provisioning", async () => {
	await start();
	const res = await putQuota({ homeGiB: 40, dockerGiB: 20 });
	expect(res.statusCode).toBe(409);
	expect(res.json().code).toBe("OPERATION_IN_PROGRESS");
});

dbTest("two administrators changing a quota at once: only one lands", async () => {
	await start();
	await setStoredQuota({ homeGiB: 25, dockerGiB: 20 });
	// Hold the row so both requests read the old sizes and queue on the update.
	let pending: Promise<Awaited<ReturnType<typeof putQuota>>[]> | undefined;
	let waited = 0;
	await world.db.transaction().execute(async (trx) => {
		await sql`select 1 from workspaces where id = ${workspaceId} for update`.execute(
			trx,
		);
		pending = Promise.all([
			putQuota({ homeGiB: 40, dockerGiB: 20 }),
			putQuota({ homeGiB: 30, dockerGiB: 20 }),
		]);
		for (let i = 0; i < 200; i++) {
			const waiting = await sql<{ n: number }>`
					select count(*)::int as n from pg_stat_activity
					where wait_event_type = 'Lock' and datname = current_database()`.execute(
				world.db,
			);
			waited = waiting.rows[0]?.n ?? 0;
			if (waited === 2) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	});
	expect(waited).toBe(2);
	const results = await (pending as NonNullable<typeof pending>);
	expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
	const loser = results.find((r) => r.statusCode === 409);
	expect(loser?.json().code).toBe("OPERATION_IN_PROGRESS");
	const rows = (await auditActions()).filter(
		(r) => r.action === "workspace.quota_updated",
	);
	expect(rows).toHaveLength(1);
	const winner = rows[0]?.metadata as { to: unknown } | undefined;
	expect(await storedQuota()).toEqual(winner?.to);
});

dbTest("storage cannot shrink or pass the cap", async () => {
	await start();
	await setStoredQuota({ homeGiB: 25, dockerGiB: 20 });
	const shrink = await putQuota({ homeGiB: 10, dockerGiB: 20 });
	expect(shrink.statusCode).toBe(400);
	expect(shrink.json()).toEqual({
		code: "VALIDATION_FAILED",
		message: QUOTA_SHRINK_MESSAGE,
	});
	expect((await putQuota({ homeGiB: 2000, dockerGiB: 20 })).statusCode).toBe(400);
	expect((await putQuota({ homeGiB: 30 })).statusCode).toBe(400);

	const missing = await app.inject({
		method: "PUT",
		url: `/admin/workspaces/${crypto.randomUUID()}/quota`,
		headers: csrfHeaders(carol, PUBLIC_URL),
		payload: { homeGiB: 30, dockerGiB: 30 },
	});
	expect(missing.statusCode).toBe(404);
});

// SPEC.md section 19.4: with no stored sizes, the site's settings are what the workspace has.
dbTest("a workspace with no stored sizes cannot shrink below the site's", async () => {
	await start();
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped", quota_config: null })
		.where("id", "=", workspaceId)
		.execute();
	await world.db
		.updateTable("settings")
		.set({ workspace_home_gib: 40, workspace_docker_gib: 30 })
		.execute();
	expect((await putQuota({ homeGiB: 35, dockerGiB: 30 })).statusCode).toBe(400);
	expect((await putQuota({ homeGiB: 40, dockerGiB: 30 })).statusCode).toBe(200);
});

// --- Resource guard overrides, lift and clear (ADR 0032, SPEC.md §24.11) ---

function putGuard(payload: unknown, jar: CookieJar = carol) {
	return app.inject({
		method: "PUT",
		url: `/admin/workspaces/${workspaceId}/guard`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: payload as Record<string, unknown>,
	});
}

async function storedGuard(): Promise<unknown> {
	const row = await world.db
		.selectFrom("workspaces")
		.select("guard_config")
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	return row.guard_config;
}

const THROTTLE = {
	at: "2026-09-25T12:00:00.000Z",
	averagePercent: 97.5,
	thresholdPercent: 80,
	windowMinutes: 30,
	sharePercent: 25,
	allowance: "100ms/100ms",
};

const MEMORY_FLAG = {
	at: "2026-09-25T12:00:00.000Z",
	averagePercent: 93.1,
	thresholdPercent: 90,
	windowMinutes: 30,
};

async function addSamples(id: string, count: number): Promise<void> {
	for (let i = 0; i < count; i++) {
		await world.db
			.insertInto("workspace_usage_samples")
			.values({
				workspace_id: id,
				observed_at: new Date(Date.now() - i * 60_000).toISOString(),
				cpu_usage_ns: 1_000_000 * i,
				cpu_limit: 4,
				memory_bytes: 1024,
				memory_limit_bytes: 4096,
			})
			.execute();
	}
}

async function sampleCount(id: string): Promise<number> {
	const row = await world.db
		.selectFrom("workspace_usage_samples")
		.select((eb) => eb.fn.countAll<string>().as("n"))
		.where("workspace_id", "=", id)
		.executeTakeFirstOrThrow();
	return Number(row.n);
}

describe("guard overrides", () => {
	beforeEach(async () => {
		await start();
	});

	dbTest("overrides merge, show in the detail, and audit from and to", async () => {
		expect((await putGuard({ cpuThresholdPercent: 95 })).statusCode).toBe(204);
		expect((await putGuard({ idleStopMinutes: 0 })).statusCode).toBe(204);
		expect(await storedGuard()).toEqual({
			cpuThresholdPercent: 95,
			idleStopMinutes: 0,
		});

		const body = (await detail()).json();
		expect(body.guardConfig).toEqual({ cpuThresholdPercent: 95, idleStopMinutes: 0 });
		expect(body.effectiveGuard).toEqual({
			cpuThresholdPercent: 95,
			memoryThresholdPercent: 90,
			windowMinutes: 30,
			throttleSharePercent: 25,
			idleStopMinutes: 0,
		});

		const audits = (await auditActions()).filter(
			(row) => row.action === "workspace.guard_updated",
		);
		expect(audits).toHaveLength(2);
		expect(audits[0]?.actor).toBe(`user:${await carolId()}`);
		expect(audits[1]?.metadata).toEqual({
			from: { cpuThresholdPercent: 95 },
			to: { cpuThresholdPercent: 95, idleStopMinutes: 0 },
		});
	});

	dbTest("null clears one key, and clearing the last leaves no overrides", async () => {
		await putGuard({ windowMinutes: 10, throttleSharePercent: 50 });
		await putGuard({ windowMinutes: null });
		expect(await storedGuard()).toEqual({ throttleSharePercent: 50 });
		await putGuard({ throttleSharePercent: null });
		expect(await storedGuard()).toBeNull();
		expect((await detail()).json().effectiveGuard.windowMinutes).toBe(30);
	});

	dbTest("a request that changes nothing writes no audit row", async () => {
		await putGuard({ memoryThresholdPercent: 99 });
		await putGuard({ memoryThresholdPercent: 99 });
		await putGuard({ idleStopMinutes: null });
		const audits = (await auditActions()).filter(
			(row) => row.action === "workspace.guard_updated",
		);
		expect(audits).toHaveLength(1);
	});

	dbTest("out-of-range and unknown overrides are refused", async () => {
		for (const payload of [
			{},
			{ cpuThresholdPercent: 0 },
			{ memoryThresholdPercent: 101 },
			{ windowMinutes: 4 },
			{ windowMinutes: 241 },
			{ throttleSharePercent: 4 },
			{ idleStopMinutes: 5 },
			{ idleStopMinutes: 1441 },
			{ idleStopMinutes: "0" },
			{ somethingElse: 1 },
		]) {
			const res = await putGuard(payload);
			expect(res.statusCode, JSON.stringify(payload)).toBe(400);
			expect(res.json().code).toBe("VALIDATION_FAILED");
		}
		expect(await storedGuard()).toBeNull();
	});

	dbTest(
		"a student cannot set overrides, and an unknown workspace is 404",
		async () => {
			expect((await putGuard({ idleStopMinutes: 0 }, alice)).statusCode).toBe(403);
			expect(await storedGuard()).toBeNull();
			const res = await app.inject({
				method: "PUT",
				url: `/admin/workspaces/${crypto.randomUUID()}/guard`,
				headers: csrfHeaders(carol, PUBLIC_URL),
				payload: { idleStopMinutes: 0 },
			});
			expect(res.statusCode).toBe(404);
		},
	);
});

describe("lift throttle and clear memory flag", () => {
	beforeEach(async () => {
		await start();
	});

	// ADR 0089: an administrator's network lift is audited, tells the owner, and keeps the samples.
	dbTest(
		"lifting a network throttle keeps the samples and the CPU throttle",
		async () => {
			const networkThrottle = {
				at: "2026-12-13T10:00:00.000Z",
				windowMinutes: 15,
				up: { averageMbit: 9, thresholdMbit: 5, rateMbit: 2 },
				down: null,
			};
			await world.db
				.updateTable("workspaces")
				.set({
					cpu_throttle: JSON.stringify(THROTTLE),
					network_throttle: JSON.stringify(networkThrottle),
				})
				.where("id", "=", workspaceId)
				.execute();
			await addSamples(workspaceId, 5);
			expect((await detail()).json().workspace.networkThrottle).toEqual(
				networkThrottle,
			);

			const res = await post(
				carol,
				`/admin/workspaces/${workspaceId}/lift-network-throttle`,
			);
			expect(res.statusCode).toBe(204);

			const row = await world.db
				.selectFrom("workspaces")
				.select(["cpu_throttle", "network_throttle", "owner_user_id"])
				.where("id", "=", workspaceId)
				.executeTakeFirstOrThrow();
			expect(row.network_throttle).toBeNull();
			expect(row.cpu_throttle).toEqual(THROTTLE);
			expect(await sampleCount(workspaceId)).toBe(5);
			expect(
				(await auditActions()).filter(
					(a) => a.action === "workspace.network_throttle_lifted",
				),
			).toEqual([
				{
					action: "workspace.network_throttle_lifted",
					actor: `user:${await carolId()}`,
					metadata: { reason: "administrator" },
				},
			]);
			const notes = await world.db
				.selectFrom("notifications")
				.select(["user_id", "title", "body"])
				.execute();
			expect(notes).toEqual([
				{
					user_id: row.owner_user_id,
					title: THROTTLE_LIFTED_TITLE,
					body: "An administrator lifted its network limit.",
				},
			]);

			const again = await post(
				carol,
				`/admin/workspaces/${workspaceId}/lift-network-throttle`,
			);
			expect(again.statusCode).toBe(409);
			expect(again.json().code).toBe("NOT_THROTTLED");
			expect(
				(await post(alice, `/admin/workspaces/${workspaceId}/lift-network-throttle`))
					.statusCode,
			).toBe(403);
			expect(
				(
					await post(
						carol,
						`/admin/workspaces/${crypto.randomUUID()}/lift-network-throttle`,
					)
				).statusCode,
			).toBe(404);
		},
	);

	dbTest("lifting clears the throttle, deletes samples, and audits", async () => {
		await world.db
			.updateTable("workspaces")
			.set({
				cpu_throttle: JSON.stringify(THROTTLE),
				memory_flag: JSON.stringify(MEMORY_FLAG),
			})
			.where("id", "=", workspaceId)
			.execute();
		await addSamples(workspaceId, 5);
		expect((await detail()).json().cpuThrottle).toEqual(THROTTLE);

		const res = await post(carol, `/admin/workspaces/${workspaceId}/lift-throttle`);
		expect(res.statusCode).toBe(204);

		const row = await world.db
			.selectFrom("workspaces")
			.select(["cpu_throttle", "memory_flag"])
			.where("id", "=", workspaceId)
			.executeTakeFirstOrThrow();
		expect(row.cpu_throttle).toBeNull();
		// The memory flag is its own mark and stays.
		expect(row.memory_flag).toEqual(MEMORY_FLAG);
		expect(await sampleCount(workspaceId)).toBe(0);
		const audits = (await auditActions()).filter(
			(a) => a.action === "workspace.cpu_throttle_lifted",
		);
		expect(audits).toEqual([
			{
				action: "workspace.cpu_throttle_lifted",
				actor: `user:${await carolId()}`,
				metadata: { reason: "administrator" },
			},
		]);
		// The owner learns of the lift even with no page open (SPEC.md 19.4).
		const owner = await world.db
			.selectFrom("workspaces")
			.select("owner_user_id")
			.where("id", "=", workspaceId)
			.executeTakeFirstOrThrow();
		const notes = await world.db
			.selectFrom("notifications")
			.select(["user_id", "tone", "title", "body"])
			.execute();
		expect(notes).toEqual([
			{
				user_id: owner.owner_user_id,
				tone: "success",
				title: THROTTLE_LIFTED_TITLE,
				body: "An administrator lifted its processor limit.",
			},
		]);

		// Nothing left to lift.
		const again = await post(carol, `/admin/workspaces/${workspaceId}/lift-throttle`);
		expect(again.statusCode).toBe(409);
		expect(again.json().code).toBe("NOT_THROTTLED");
	});

	dbTest(
		"clearing the memory flag clears it, deletes samples, and audits",
		async () => {
			await world.db
				.updateTable("workspaces")
				.set({ memory_flag: JSON.stringify(MEMORY_FLAG) })
				.where("id", "=", workspaceId)
				.execute();
			await addSamples(workspaceId, 3);

			const res = await post(
				carol,
				`/admin/workspaces/${workspaceId}/clear-memory-flag`,
			);
			expect(res.statusCode).toBe(204);
			expect((await detail()).json().memoryFlag).toBeNull();
			expect(await sampleCount(workspaceId)).toBe(0);
			const audits = (await auditActions()).filter(
				(a) => a.action === "workspace.memory_flag_cleared",
			);
			expect(audits).toHaveLength(1);
			expect(audits[0]?.metadata).toEqual({ reason: "administrator" });

			const again = await post(
				carol,
				`/admin/workspaces/${workspaceId}/clear-memory-flag`,
			);
			expect(again.statusCode).toBe(409);
			expect(again.json().code).toBe("NOT_FLAGGED");
		},
	);

	dbTest("nothing to lift is 409 and keeps the samples", async () => {
		await addSamples(workspaceId, 2);
		const lift = await post(carol, `/admin/workspaces/${workspaceId}/lift-throttle`);
		expect(lift.statusCode).toBe(409);
		expect(lift.json().code).toBe("NOT_THROTTLED");
		const clear = await post(
			carol,
			`/admin/workspaces/${workspaceId}/clear-memory-flag`,
		);
		expect(clear.statusCode).toBe(409);
		expect(clear.json().code).toBe("NOT_FLAGGED");
		expect(await sampleCount(workspaceId)).toBe(2);
		const guardAudits = (await auditActions()).filter((a) => a.action.includes("_"));
		expect(guardAudits.map((a) => a.action)).toEqual(["workspace.provision_requested"]);
	});

	dbTest("another workspace's samples are untouched", async () => {
		const bob = new CookieJar();
		await loginAs(app, "bob", bob);
		const other = (
			await app.inject({
				method: "POST",
				url: "/workspaces",
				headers: csrfHeaders(bob, PUBLIC_URL),
			})
		).json().id as string;
		await addSamples(other, 4);
		await world.db
			.updateTable("workspaces")
			.set({ cpu_throttle: JSON.stringify(THROTTLE) })
			.where("id", "=", workspaceId)
			.execute();
		await post(carol, `/admin/workspaces/${workspaceId}/lift-throttle`);
		expect(await sampleCount(other)).toBe(4);
	});

	dbTest("a student cannot lift, and an unknown workspace is 404", async () => {
		await world.db
			.updateTable("workspaces")
			.set({ cpu_throttle: JSON.stringify(THROTTLE) })
			.where("id", "=", workspaceId)
			.execute();
		expect(
			(await post(alice, `/admin/workspaces/${workspaceId}/lift-throttle`)).statusCode,
		).toBe(403);
		expect((await detail()).json().cpuThrottle).toEqual(THROTTLE);
		for (const action of ["lift-throttle", "clear-memory-flag"]) {
			const res = await post(
				carol,
				`/admin/workspaces/${crypto.randomUUID()}/${action}`,
			);
			expect(res.statusCode).toBe(404);
		}
	});
});

// --- Per-workspace limits and re-provision (SPEC.md section 20.1, section 24.11) ---

function putLimits(payload: unknown, jar: CookieJar = carol, id = workspaceId) {
	return app.inject({
		method: "PUT",
		url: `/admin/workspaces/${id}/limits`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: payload as Record<string, unknown>,
	});
}

async function storedLimits() {
	return world.db
		.selectFrom("workspaces")
		.select(["limits_config", "limits_applied", "cpu_throttle"])
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
}

const NO_LIMITS = { cpu: null, memoryMiB: null, processes: null };

describe("per-workspace limits", () => {
	beforeEach(async () => {
		await start();
	});

	dbTest(
		"limits are stored, shown pending in the detail, and audited from and to",
		async () => {
			const res = await putLimits({ cpu: 2, memoryMiB: 4096, processes: null });
			expect(res.statusCode).toBe(204);
			expect((await storedLimits()).limits_config).toEqual({ cpu: 2, memoryMiB: 4096 });

			const body = (await detail()).json();
			expect(body.limitsConfig).toEqual({ cpu: 2, memoryMiB: 4096 });
			expect(body.limitsApplied).toBeNull();

			expect((await putLimits({ ...NO_LIMITS, processes: 1000 })).statusCode).toBe(204);
			const audits = (await auditActions()).filter(
				(row) => row.action === "workspace.limits_updated",
			);
			expect(audits).toEqual([
				{
					action: "workspace.limits_updated",
					actor: `user:${await carolId()}`,
					metadata: { from: {}, to: { cpu: 2, memoryMiB: 4096 } },
				},
				{
					action: "workspace.limits_updated",
					actor: `user:${await carolId()}`,
					metadata: { from: { cpu: 2, memoryMiB: 4096 }, to: { processes: 1000 } },
				},
			]);
		},
	);

	dbTest("all null stores no limits; an unchanged set is not audited", async () => {
		await putLimits({ ...NO_LIMITS, cpu: 2 });
		expect((await putLimits(NO_LIMITS)).statusCode).toBe(204);
		expect((await storedLimits()).limits_config).toBeNull();
		expect((await putLimits(NO_LIMITS)).statusCode).toBe(204);
		const audits = (await auditActions()).filter(
			(row) => row.action === "workspace.limits_updated",
		);
		expect(audits).toHaveLength(2);
	});

	dbTest("out-of-range, partial and unknown bodies are refused", async () => {
		for (const bad of [
			{ ...NO_LIMITS, cpu: 0 },
			{ ...NO_LIMITS, memoryMiB: 100 },
			{ ...NO_LIMITS, processes: 40000 },
			{ cpu: 2 },
			{ ...NO_LIMITS, disk: 1 },
		]) {
			const res = await putLimits(bad);
			expect(res.statusCode).toBe(400);
			expect(res.json().code).toBe("VALIDATION_FAILED");
		}
		expect((await storedLimits()).limits_config).toBeNull();
	});

	// SPEC.md 19.4: upload and download caps, each in the same limits set.
	dbTest(
		"upload and download caps are stored, kept by a body without them, cleared by null, and shown in effect",
		async () => {
			const caps = async () => {
				const w = (await detail()).json().workspace;
				return [w.networkUpMbit, w.networkDownMbit];
			};
			// The site's values from Settings.
			expect(await caps()).toEqual([10, 200]);

			const both = { ...NO_LIMITS, networkUpMbit: 5, networkDownMbit: 20 };
			expect((await putLimits(both)).statusCode).toBe(204);
			const stored = { networkUpMbit: 5, networkDownMbit: 20 };
			expect((await storedLimits()).limits_config).toEqual(stored);
			expect((await detail()).json().limitsConfig).toEqual(stored);
			expect(await caps()).toEqual([5, 20]);

			// A body without the fields, as an older dialog sends, keeps the caps.
			expect((await putLimits({ ...NO_LIMITS, cpu: 2 })).statusCode).toBe(204);
			expect((await storedLimits()).limits_config).toEqual({ cpu: 2, ...stored });

			// Each direction clears on its own.
			expect((await putLimits({ ...NO_LIMITS, networkUpMbit: null })).statusCode).toBe(
				204,
			);
			expect((await storedLimits()).limits_config).toEqual({ networkDownMbit: 20 });
			expect(await caps()).toEqual([10, 20]);
			expect(
				(await putLimits({ ...NO_LIMITS, networkDownMbit: null })).statusCode,
			).toBe(204);
			expect((await storedLimits()).limits_config).toBeNull();

			for (const key of ["networkUpMbit", "networkDownMbit", "networkMbit"]) {
				for (const value of [0, 10001, 2.5, "20"]) {
					const res = await putLimits({ ...NO_LIMITS, [key]: value });
					expect(res.statusCode).toBe(400);
				}
			}
			expect((await putLimits({ ...NO_LIMITS, networkUpMbit: 10000 })).statusCode).toBe(
				204,
			);
			expect((await putLimits({ ...NO_LIMITS, networkDownMbit: 1 })).statusCode).toBe(
				204,
			);
		},
	);

	// SPEC.md section 19.4: Incus refuses the whole request when one limit is too large.
	dbTest(
		"more memory than the host has is refused; an unknown host is not checked",
		async () => {
			expect((await putLimits({ ...NO_LIMITS, memoryMiB: 262144 })).statusCode).toBe(
				204,
			);
			await world.db
				.insertInto("health_samples")
				.values({
					sample: JSON.stringify(
						sample({ memory: { usedBytes: 1, totalBytes: 8 * 2 ** 30 } }),
					),
				})
				.execute();
			const res = await putLimits({ ...NO_LIMITS, memoryMiB: 8193 });
			expect(res.statusCode).toBe(400);
			expect(res.json().message).toBe("This host has only 8192 MiB of memory.");
			expect((await putLimits({ ...NO_LIMITS, memoryMiB: 8192 })).statusCode).toBe(204);
		},
	);

	dbTest("more CPUs than the host has are refused", async () => {
		await world.db
			.insertInto("health_samples")
			.values({ sample: JSON.stringify(sample({ cpuCount: 4 })) })
			.execute();
		const res = await putLimits({ ...NO_LIMITS, cpu: 5 });
		expect(res.statusCode).toBe(400);
		expect(res.json().message).toBe("This host has only 4 CPUs.");
		expect((await putLimits({ ...NO_LIMITS, cpu: 4 })).statusCode).toBe(204);
	});

	dbTest(
		"a CPU change while throttled rewrites the allowance from its share",
		async () => {
			await world.db
				.insertInto("health_samples")
				.values({ sample: JSON.stringify(sample({ cpuCount: 8 })) })
				.execute();
			await world.db
				.updateTable("workspaces")
				.set({ cpu_throttle: JSON.stringify(THROTTLE) })
				.where("id", "=", workspaceId)
				.execute();

			await putLimits({ ...NO_LIMITS, cpu: 8 });
			// 25% of 8 CPUs.
			expect((await storedLimits()).cpu_throttle).toEqual({
				...THROTTLE,
				allowance: "200ms/100ms",
			});

			// A memory change leaves the allowance alone.
			await putLimits({ ...NO_LIMITS, cpu: 8, memoryMiB: 2048 });
			expect((await storedLimits()).cpu_throttle?.allowance).toBe("200ms/100ms");

			// Back to the site's 2 CPUs.
			await putLimits(NO_LIMITS);
			expect((await storedLimits()).cpu_throttle?.allowance).toBe("50ms/100ms");
		},
	);

	dbTest(
		"clearing the CPU override takes the throttle's share of the site's CPU count",
		async () => {
			await world.db
				.insertInto("health_samples")
				.values({ sample: JSON.stringify(sample({ cpuCount: 8 })) })
				.execute();
			await world.db.updateTable("settings").set({ workspace_cpu: 4 }).execute();
			await world.db
				.updateTable("workspaces")
				.set({ cpu_throttle: JSON.stringify(THROTTLE) })
				.where("id", "=", workspaceId)
				.execute();
			await putLimits({ ...NO_LIMITS, cpu: 2 });
			await putLimits(NO_LIMITS);
			// 25% of the site's 4 CPUs.
			expect((await storedLimits()).cpu_throttle?.allowance).toBe("100ms/100ms");
		},
	);

	dbTest("a student cannot set limits, and an unknown workspace is 404", async () => {
		const forbidden = await putLimits({ ...NO_LIMITS, cpu: 2 }, alice);
		expect(forbidden.statusCode).toBe(403);
		expect((await storedLimits()).limits_config).toBeNull();
		const missing = await putLimits(NO_LIMITS, carol, crypto.randomUUID());
		expect(missing.statusCode).toBe(404);
		expect(missing.json().code).toBe("WORKSPACE_NOT_FOUND");
		expect((await putLimits(NO_LIMITS, carol, "not-a-uuid")).statusCode).toBe(400);
	});
});

describe("re-provision", () => {
	beforeEach(async () => {
		await start();
	});

	async function setState(state: WorkspaceState): Promise<void> {
		await world.db
			.updateTable("workspaces")
			.set({
				state,
				error_code: "OPERATION_FAILED",
				error_message: "The workspace could not be created.",
				limits_config: JSON.stringify({ cpu: 2 }),
				limits_applied: JSON.stringify({ cpu: 2 }),
			})
			.where("id", "=", workspaceId)
			.execute();
	}

	dbTest(
		"a workspace in error goes back to provisioning, cleared, and is audited",
		async () => {
			await setState("error");
			const res = await post(carol, `/admin/workspaces/${workspaceId}/reprovision`);
			expect(res.statusCode).toBe(200);
			expect(res.json().state).toBe("provisioning");

			const row = await world.db
				.selectFrom("workspaces")
				.select([
					"state",
					"error_code",
					"error_message",
					"limits_config",
					"limits_applied",
				])
				.where("id", "=", workspaceId)
				.executeTakeFirstOrThrow();
			// The limits stay wanted and are applied again to the new instance.
			expect(row).toEqual({
				state: "provisioning",
				error_code: null,
				error_message: null,
				limits_config: { cpu: 2 },
				limits_applied: null,
			});
			const audits = (await auditActions()).filter(
				(a) => a.action === "workspace.reprovision_requested",
			);
			expect(audits).toEqual([
				{
					action: "workspace.reprovision_requested",
					actor: `user:${await carolId()}`,
					metadata: null,
				},
			]);

			// It is no longer in error, so a second press is refused.
			const again = await post(carol, `/admin/workspaces/${workspaceId}/reprovision`);
			expect(again.statusCode).toBe(409);
			expect(again.json().code).toBe("NOT_IN_ERROR");
		},
	);

	dbTest("every state but error is refused and nothing changes", async () => {
		for (const state of [
			"running",
			"stopped",
			"starting",
			"stopping",
			"provisioning",
		] as const) {
			await setState(state);
			const res = await post(carol, `/admin/workspaces/${workspaceId}/reprovision`);
			expect(res.statusCode).toBe(409);
			expect(res.json().code).toBe("NOT_IN_ERROR");
			const row = await world.db
				.selectFrom("workspaces")
				.select(["state", "error_code"])
				.where("id", "=", workspaceId)
				.executeTakeFirstOrThrow();
			expect(row).toEqual({ state, error_code: "OPERATION_FAILED" });
		}
		expect(
			(await auditActions()).filter(
				(a) => a.action === "workspace.reprovision_requested",
			),
		).toEqual([]);
	});

	dbTest("a student cannot re-provision, and an unknown workspace is 404", async () => {
		await setState("error");
		expect(
			(await post(alice, `/admin/workspaces/${workspaceId}/reprovision`)).statusCode,
		).toBe(403);
		const missing = await post(
			carol,
			`/admin/workspaces/${crypto.randomUUID()}/reprovision`,
		);
		expect(missing.statusCode).toBe(404);
		expect((await post(carol, "/admin/workspaces/nope/reprovision")).statusCode).toBe(
			400,
		);
		const row = await world.db
			.selectFrom("workspaces")
			.select("state")
			.where("id", "=", workspaceId)
			.executeTakeFirstOrThrow();
		expect(row.state).toBe("error");
	});
});
