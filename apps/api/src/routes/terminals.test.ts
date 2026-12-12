import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { MAX_TERMINALS_PER_WORKSPACE, redactUrl } from "@portikus/contracts";
import { dbTest, hasTestDb } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { KyselyPlugin } from "kysely";
import { beforeEach, expect, test, vi } from "vitest";
import { AgentClient } from "../agent-client.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * Terminal metadata routes (SPEC.md §9.3, §9.6, §9.7). The API owns the
 * durable row; the agent owns the tmux session.
 */

const skip = !hasTestDb();
const AGENT_TOKEN = "fake-agent-token";

let alice: CookieJar;
let workspaceId: string;

async function makeRunningWorkspace(jar: CookieJar): Promise<string> {
	const id = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(jar, PUBLIC_URL),
		})
	).json().id;
	await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			agent_token: AGENT_TOKEN,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", id)
		.execute();
	return id;
}

const world = useApiWorld({ agent: AGENT_TOKEN });

beforeEach(async () => {
	if (skip) return;
	world.agent.terminals.clear();
	world.agent.creates.length = 0;
	world.agent.baselineReply = { baselineObjectId: null, baselineHead: null };
	world.agent.received.length = 0;
	world.agent.failCreateWith = null;
	world.agent.refusedCwds.clear();
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	workspaceId = await makeRunningWorkspace(alice);
});

async function create(
	jar: CookieJar,
	id: string,
	payload: Record<string, unknown> = {},
) {
	return await world.app.inject({
		method: "POST",
		url: `/workspaces/${id}/terminals`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
}

dbTest("create, list, rename, and delete a terminal", async () => {
	const created = await create(alice, workspaceId);
	expect(created.statusCode).toBe(201);
	const terminal = created.json();
	expect(terminal.name).toBe("Terminal 1");
	expect(terminal.cwd).toBe("/home/student/projects");
	expect(terminal.endedAt).toBeNull();
	expect(world.agent.terminals.has(terminal.id)).toBe(true);
	expect(terminal.agent).toBeNull();
	expect(terminal.baselineObjectId).toBeNull();
	expect(terminal.baselineHead).toBeNull();

	const listed = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(listed.statusCode).toBe(200);
	expect(listed.json().terminals).toHaveLength(1);

	const renamed = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/terminals/${terminal.id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { name: "build" },
	});
	expect(renamed.statusCode).toBe(200);
	expect(renamed.json().name).toBe("build");

	const deleted = await world.app.inject({
		method: "DELETE",
		url: `/workspaces/${workspaceId}/terminals/${terminal.id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	expect(deleted.statusCode).toBe(204);
	expect(world.agent.terminals.has(terminal.id)).toBe(false);

	// Closing is a user action, so the terminal goes away (SPEC.md section 9.3).
	const after = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(after.json().terminals).toHaveLength(0);
	const rows = await world.db.selectFrom("terminals").selectAll().execute();
	expect(rows).toHaveLength(0);
});

/**
 * A terminal carries its own colour scheme. It starts
 * in whatever the user chose in their settings, the agent is told so it can
 * set COLORFGBG, and the pane menu can change it afterwards.
 */
dbTest("a terminal starts in the user's scheme and can change", async () => {
	const dark = await create(alice, workspaceId);
	expect(dark.json().theme).toBe("dark");
	expect(world.agent.terminals.get(dark.json().id)?.theme).toBe("dark");

	// The user switches their default, and the next terminal starts light.
	const saved = await world.app.inject({
		method: "PUT",
		url: "/me/settings",
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { terminalTheme: "light" },
	});
	expect(saved.statusCode).toBe(200);
	const light = await create(alice, workspaceId);
	expect(light.json().theme).toBe("light");
	expect(world.agent.terminals.get(light.json().id)?.theme).toBe("light");

	// An outright request wins over the user's default.
	const asked = await create(alice, workspaceId, { theme: "dark" });
	expect(asked.json().theme).toBe("dark");

	// The pane menu switches one terminal, and the row remembers it.
	const switched = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/terminals/${dark.json().id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { theme: "light" },
	});
	expect(switched.statusCode).toBe(200);
	expect(switched.json().theme).toBe("light");
	expect(switched.json().name).toBe("Terminal 1");
	const row = await world.db
		.selectFrom("terminals")
		.select("theme")
		.where("id", "=", dark.json().id)
		.executeTakeFirstOrThrow();
	expect(row.theme).toBe("light");

	// A request that changes nothing, and an unknown scheme, are refused.
	for (const payload of [{}, { theme: "sepia" }]) {
		const refused = await world.app.inject({
			method: "PATCH",
			url: `/workspaces/${workspaceId}/terminals/${dark.json().id}`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload,
		});
		expect(refused.statusCode).toBe(400);
	}
});

/**
 * A new terminal is told the owner's zone, so a shell opened
 * after the setting changed runs in it without a workspace restart.
 */
dbTest("a new terminal carries the user's timezone", async () => {
	const first = await create(alice, workspaceId);
	expect(world.agent.terminals.get(first.json().id)?.timezone).toBe("America/New_York");

	const saved = await world.app.inject({
		method: "PUT",
		url: "/me/settings",
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { timezone: "Europe/Berlin" },
	});
	expect(saved.statusCode).toBe(200);

	const second = await create(alice, workspaceId);
	expect(world.agent.terminals.get(second.json().id)?.timezone).toBe("Europe/Berlin");
});

dbTest("an administrator is refused on every terminal route", async () => {
	const created = await create(alice, workspaceId);
	const terminalId = created.json().id;

	// Administrators may list workspaces but must not read or drive a
	// student's terminal (SPEC.md section 20.2).
	const carol = new CookieJar();
	await loginAs(world.app, "carol", carol);

	const listed = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: { cookie: carol.cookieHeader() },
	});
	expect(listed.statusCode).toBe(404);

	expect((await create(carol, workspaceId)).statusCode).toBe(404);

	const renamed = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/terminals/${terminalId}`,
		headers: csrfHeaders(carol, PUBLIC_URL),
		payload: { name: "watched" },
	});
	expect(renamed.statusCode).toBe(404);

	const deleted = await world.app.inject({
		method: "DELETE",
		url: `/workspaces/${workspaceId}/terminals/${terminalId}`,
		headers: csrfHeaders(carol, PUBLIC_URL),
	});
	expect(deleted.statusCode).toBe(404);
	expect(world.agent.terminals.has(terminalId)).toBe(true);
});

dbTest("the listing keeps every open terminal and 20 ended ones", async () => {
	const open = (await create(alice, workspaceId)).json().id;

	// Terminals the platform ended, the way a workspace stop leaves them.
	for (let i = 0; i < 25; i += 1) {
		await world.db
			.insertInto("terminals")
			.values({
				id: crypto.randomUUID(),
				workspace_id: workspaceId,
				name: `old ${i}`,
				cwd: "/home/student/projects",
				position: i + 1,
				ended_at: new Date(Date.now() - (25 - i) * 60_000).toISOString(),
			})
			.execute();
	}

	const listed = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: { cookie: alice.cookieHeader() },
	});
	const terminals = listed.json().terminals as Array<{
		id: string;
		name: string;
		endedAt: string | null;
	}>;
	expect(terminals).toHaveLength(21);
	expect(terminals.filter((t) => t.endedAt === null).map((t) => t.id)).toEqual([open]);
	// The five oldest ended terminals are dropped, the newest kept.
	const names = terminals.map((t) => t.name);
	expect(names).not.toContain("old 0");
	expect(names).toContain("old 24");
});

dbTest("a terminal that ends while the list is read is listed once", async () => {
	const id = (await create(alice, workspaceId)).json().id;
	// The read of open terminals is held while a stop ends the terminal.
	let held = false;
	const holdOpenRead: KyselyPlugin = {
		transformQuery: (args) => args.node,
		transformResult: async (args) => {
			const row = args.result.rows[0] as
				| { id?: unknown; ended_at?: unknown }
				| undefined;
			if (!held && row?.id === id && row?.ended_at === null) {
				held = true;
				await world.db
					.updateTable("terminals")
					.set({ ended_at: new Date().toISOString() })
					.where("id", "=", id)
					.execute();
			}
			return args.result;
		},
	};
	const app = buildTestServer(world.db.withPlugin(holdOpenRead), world.mock.issuer, {
		AGENT_PORT: world.agent.port,
	});
	await app.ready();
	try {
		const listed = await app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/terminals`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(held).toBe(true);
		const ids = (listed.json().terminals as Array<{ id: string }>).map((t) => t.id);
		expect(ids).toEqual([id]);
	} finally {
		await app.close();
	}
});

dbTest("a chosen name and working directory are kept", async () => {
	const created = await create(alice, workspaceId, {
		name: "tests",
		cwd: "/home/student/projects/demo",
	});
	expect(created.statusCode).toBe(201);
	expect(created.json().name).toBe("tests");
	expect(world.agent.terminals.get(created.json().id)?.cwd).toBe(
		"/home/student/projects/demo",
	);
});

dbTest("another student sees 404 on every terminal route", async () => {
	const created = await create(alice, workspaceId);
	const terminalId = created.json().id;

	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);

	const listed = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: { cookie: bob.cookieHeader() },
	});
	expect(listed.statusCode).toBe(404);

	expect((await create(bob, workspaceId)).statusCode).toBe(404);

	const renamed = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/terminals/${terminalId}`,
		headers: csrfHeaders(bob, PUBLIC_URL),
		payload: { name: "stolen" },
	});
	expect(renamed.statusCode).toBe(404);

	const deleted = await world.app.inject({
		method: "DELETE",
		url: `/workspaces/${workspaceId}/terminals/${terminalId}`,
		headers: csrfHeaders(bob, PUBLIC_URL),
	});
	expect(deleted.statusCode).toBe(404);
	expect(world.agent.terminals.has(terminalId)).toBe(true);
});

async function countRows(): Promise<number> {
	const rows = await world.db.selectFrom("terminals").select("id").execute();
	return rows.length;
}

async function endedTerminal(
	jar: CookieJar,
	id: string,
	payload: Record<string, unknown>,
) {
	const made = await create(jar, id, payload);
	expect(made.statusCode).toBe(201);
	const terminalId = made.json().id as string;
	// The platform ends a terminal by marking the row; closing one deletes it.
	await world.db
		.updateTable("terminals")
		.set({ ended_at: new Date().toISOString() })
		.where("id", "=", terminalId)
		.execute();
	return terminalId;
}

dbTest(
	"a chat resumes an ended chat of the same workspace and the agent hears the old id",
	async () => {
		const old = await endedTerminal(alice, workspaceId, {
			kind: "chat",
			agent: "claude",
		});
		world.agent.creates.length = 0;
		const resumed = await create(alice, workspaceId, {
			kind: "chat",
			agent: "claude",
			resumeChatOf: old,
		});
		expect(resumed.statusCode).toBe(201);
		expect(world.agent.creates).toHaveLength(1);
		expect(world.agent.creates[0]).toMatchObject({
			id: resumed.json().id,
			kind: "chat",
			resumeChatOf: old,
		});
	},
);

dbTest(
	"resuming anything but an ended chat of this workspace is 404 and creates nothing",
	async () => {
		const bob = new CookieJar();
		await loginAs(world.app, "bob", bob);
		const bobsWorkspace = await makeRunningWorkspace(bob);
		const bobsChat = await endedTerminal(bob, bobsWorkspace, {
			kind: "chat",
			agent: "claude",
		});
		const liveChat = (
			await create(alice, workspaceId, { kind: "chat", agent: "claude" })
		).json().id as string;
		const endedShell = await endedTerminal(alice, workspaceId, {});
		world.agent.creates.length = 0;

		for (const resumeChatOf of [bobsChat, liveChat, endedShell, crypto.randomUUID()]) {
			const refused = await create(alice, workspaceId, {
				kind: "chat",
				agent: "claude",
				resumeChatOf,
			});
			expect(refused.statusCode).toBe(404);
			expect(refused.json().code).toBe("TERMINAL_NOT_FOUND");
		}
		expect(world.agent.creates).toHaveLength(0);
	},
);

dbTest(
	"a chat cannot resume a chat of the other agent, and nothing is created",
	async () => {
		const claudeChat = await endedTerminal(alice, workspaceId, {
			kind: "chat",
			agent: "claude",
		});
		const codexChat = await endedTerminal(alice, workspaceId, {
			kind: "chat",
			agent: "codex",
		});
		world.agent.creates.length = 0;
		const rowsBefore = await countRows();

		for (const [resumeAgent, resumeChatOf] of [
			["codex", claudeChat],
			["claude", codexChat],
		] as const) {
			const refused = await create(alice, workspaceId, {
				kind: "chat",
				agent: resumeAgent,
				resumeChatOf,
			});
			expect(refused.statusCode).toBe(400);
			expect(refused.json().code).toBe("VALIDATION_FAILED");
			expect(refused.json().message).toMatch(/same agent/i);
		}
		expect(world.agent.creates).toHaveLength(0);
		expect(await countRows()).toBe(rowsBefore);

		// The same agent still resumes, for Codex as for Claude.
		const resumed = await create(alice, workspaceId, {
			kind: "chat",
			agent: "codex",
			resumeChatOf: codexChat,
		});
		expect(resumed.statusCode).toBe(201);
		expect(world.agent.creates[0]).toMatchObject({ resumeChatOf: codexChat });
	},
);

dbTest("resumeChatOf is refused on a plain terminal", async () => {
	const old = await endedTerminal(alice, workspaceId, {
		kind: "chat",
		agent: "claude",
	});
	const refused = await create(alice, workspaceId, { resumeChatOf: old });
	expect(refused.statusCode).toBe(400);
});

dbTest("the terminal past the limit is refused", async () => {
	for (let i = 0; i < MAX_TERMINALS_PER_WORKSPACE; i += 1) {
		expect((await create(alice, workspaceId)).statusCode).toBe(201);
	}
	const extra = await create(alice, workspaceId);
	expect(MAX_TERMINALS_PER_WORKSPACE).toBe(20);
	expect(extra.statusCode).toBe(409);
	expect(extra.json().code).toBe("TERMINAL_LIMIT");
});

dbTest("concurrent creates never pass the limit", async () => {
	const results = await Promise.all(
		Array.from({ length: MAX_TERMINALS_PER_WORKSPACE + 5 }, () =>
			create(alice, workspaceId),
		),
	);
	const codes = results.map((r) => r.statusCode);
	expect(codes.filter((c) => c === 201)).toHaveLength(MAX_TERMINALS_PER_WORKSPACE);
	expect(codes.filter((c) => c === 409)).toHaveLength(5);
	const open = await world.db
		.selectFrom("terminals")
		.select(["id", "name", "position"])
		.where("workspace_id", "=", workspaceId)
		.where("ended_at", "is", null)
		.execute();
	expect(open).toHaveLength(MAX_TERMINALS_PER_WORKSPACE);
	expect(new Set(open.map((t) => t.name)).size).toBe(MAX_TERMINALS_PER_WORKSPACE);
	expect(new Set(open.map((t) => t.position)).size).toBe(MAX_TERMINALS_PER_WORKSPACE);
});

dbTest("a closed terminal frees a slot", async () => {
	const ids: string[] = [];
	for (let i = 0; i < MAX_TERMINALS_PER_WORKSPACE; i += 1) {
		ids.push((await create(alice, workspaceId)).json().id);
	}
	await world.app.inject({
		method: "DELETE",
		url: `/workspaces/${workspaceId}/terminals/${ids[0]}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	expect((await create(alice, workspaceId)).statusCode).toBe(201);
});

dbTest("a workspace that is not running cannot create a terminal", async () => {
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();

	const refused = await create(alice, workspaceId);
	expect(refused.statusCode).toBe(409);
	expect(refused.json().code).toBe("AGENT_UNAVAILABLE");
});

dbTest("an unreachable agent gives 503 and leaves no row", async () => {
	// Point the workspace at an address nothing is listening on.
	await world.db
		.updateTable("workspaces")
		.set({ agent_address: "127.0.0.127", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();

	const refused = await create(alice, workspaceId);
	expect(refused.statusCode).toBe(503);
	expect(refused.json().code).toBe("AGENT_UNAVAILABLE");

	const rows = await world.db.selectFrom("terminals").selectAll().execute();
	expect(rows).toHaveLength(0);
});

dbTest(
	"a terminal closed while it was being created is 404 and leaves no session",
	async () => {
		const original = AgentClient.prototype.createTerminal;
		const spy = vi
			.spyOn(AgentClient.prototype, "createTerminal")
			.mockImplementation(async function (this: AgentClient, input) {
				// The row goes while the create is still in flight, as a close does.
				await world.db.deleteFrom("terminals").execute();
				return await original.call(this, input);
			});
		try {
			const response = await create(alice, workspaceId);
			expect(response.statusCode).toBe(404);
			expect(response.json().code).toBe("TERMINAL_NOT_FOUND");
			expect(world.agent.terminals.size).toBe(0);
		} finally {
			spy.mockRestore();
		}
	},
);

dbTest("a bad working directory is a 400 and leaves no row", async () => {
	world.agent.failCreateWith = "INVALID_CWD";
	const refused = await create(alice, workspaceId, { cwd: "/etc" });
	expect(refused.statusCode).toBe(400);
	expect(refused.json().code).toBe("VALIDATION_FAILED");

	const rows = await world.db.selectFrom("terminals").selectAll().execute();
	expect(rows).toHaveLength(0);
});

// The agent is student-controlled, so its words never reach the browser
// (SPEC.md §24.1, §24.8): the API answers with its own.
dbTest(
	"a refused working directory answers in the API's words, not the agent's",
	async () => {
		const sentinel = "AGENT-SENTINEL-cwd-7f3a OPENAI_API_KEY=leaked";
		world.agent.refusedCwds.set("/home/student/projects/gone", sentinel);
		const refused = await create(alice, workspaceId, {
			cwd: "/home/student/projects/gone",
		});
		expect(refused.statusCode).toBe(400);
		expect(refused.json()).toEqual({
			code: "VALIDATION_FAILED",
			message: "That folder is not available in your workspace.",
		});
		expect(refused.body).not.toContain("AGENT-SENTINEL");
	},
);

dbTest("renaming a terminal that does not exist is 404", async () => {
	const renamed = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/terminals/${crypto.randomUUID()}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { name: "ghost" },
	});
	expect(renamed.statusCode).toBe(404);
	expect(renamed.json().code).toBe("TERMINAL_NOT_FOUND");
});

async function makeProject(name: string): Promise<string> {
	const row = await world.db
		.insertInto("projects")
		.values({
			workspace_id: workspaceId,
			slug: name,
			name,
			path: `/home/student/projects/${name}`,
			source: "new",
		})
		.returningAll()
		.executeTakeFirstOrThrow();
	return row.id;
}

/** Mark every terminal of the workspace ended, the way a stop leaves them (SPEC.md §9.7). */
async function endAllTerminals(): Promise<void> {
	await world.db
		.updateTable("terminals")
		.set({ ended_at: new Date().toISOString() })
		.where("workspace_id", "=", workspaceId)
		.execute();
}

dbTest("terminals created after a stop start at 1 again (SPEC.md §9.7)", async () => {
	const projectId = await makeProject("alpha");
	expect((await create(alice, workspaceId, { projectId })).json().name).toBe(
		"Terminal 1",
	);
	expect((await create(alice, workspaceId, { projectId })).json().name).toBe(
		"Terminal 2",
	);

	await endAllTerminals();

	expect((await create(alice, workspaceId, { projectId })).json().name).toBe(
		"Terminal 1",
	);
	expect((await create(alice, workspaceId, { projectId })).json().name).toBe(
		"Terminal 2",
	);
});

dbTest("a second project numbers its terminals from 1", async () => {
	const alpha = await makeProject("alpha");
	const beta = await makeProject("beta");
	await create(alice, workspaceId, { projectId: alpha });
	await create(alice, workspaceId, { projectId: alpha });

	const first = await create(alice, workspaceId, { projectId: beta });
	expect(first.json().name).toBe("Terminal 1");
});

dbTest("a closed terminal frees its number", async () => {
	const projectId = await makeProject("alpha");
	const first = (await create(alice, workspaceId, { projectId })).json();
	await create(alice, workspaceId, { projectId });

	await world.app.inject({
		method: "DELETE",
		url: `/workspaces/${workspaceId}/terminals/${first.id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});

	const replacement = await create(alice, workspaceId, { projectId });
	expect(replacement.json().name).toBe("Terminal 1");
});

dbTest(
	"a revived terminal keeps the name of the ended terminal it replaces",
	async () => {
		const projectId = await makeProject("alpha");
		const build = (await create(alice, workspaceId, { projectId })).json();
		await world.app.inject({
			method: "PATCH",
			url: `/workspaces/${workspaceId}/terminals/${build.id}`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { name: "build" },
		});
		await create(alice, workspaceId, { projectId });

		await endAllTerminals();

		// The chosen name comes back first; the default-named one is renumbered.
		expect((await create(alice, workspaceId, { projectId })).json().name).toBe("build");
		expect((await create(alice, workspaceId, { projectId })).json().name).toBe(
			"Terminal 1",
		);
	},
);

dbTest("a chosen name still wins over the numbering", async () => {
	const projectId = await makeProject("alpha");
	const created = await create(alice, workspaceId, { projectId, name: "watch" });
	expect(created.json().name).toBe("watch");
});

const BASELINE = "a".repeat(40);
const HEAD = "b".repeat(64);

dbTest("an unknown agent kind is rejected", async () => {
	const response = await create(alice, workspaceId, { agent: "gemini" });
	expect(response.statusCode).toBe(400);
	expect(response.json().code).toBe("VALIDATION_FAILED");
	expect(world.agent.creates).toHaveLength(0);
});

dbTest("a command field is rejected", async () => {
	const response = await create(alice, workspaceId, {
		agent: "claude",
		command: "claude",
	});
	expect(response.statusCode).toBe(400);
	expect(response.json().code).toBe("VALIDATION_FAILED");
	expect(world.agent.creates).toHaveLength(0);
});

dbTest("another student's workspace is rejected", async () => {
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
	const response = await create(bob, workspaceId, { agent: "codex" });
	expect(response.statusCode).toBe(404);
	expect(response.json().code).toBe("WORKSPACE_NOT_FOUND");
});

dbTest("a stopped workspace is rejected", async () => {
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();
	const response = await create(alice, workspaceId, { agent: "claude" });
	expect(response.statusCode).toBe(409);
	expect(response.json().code).toBe("AGENT_UNAVAILABLE");
	expect(world.agent.creates).toHaveLength(0);
});

dbTest(
	"a launcher stores the baseline and forwards only the matching key",
	async () => {
		const secret = "sk-ant-institutional-test-value";
		vi.stubEnv("ANTHROPIC_API_KEY", secret);
		vi.stubEnv("OPENAI_API_KEY", "sk-openai-should-not-be-sent");
		world.agent.baselineReply = { baselineObjectId: BASELINE, baselineHead: HEAD };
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
			await loginAs(logged, "carol", jar);
			const id = (
				await logged.inject({
					method: "POST",
					url: "/workspaces",
					headers: csrfHeaders(jar, PUBLIC_URL),
				})
			).json().id;
			await world.db
				.updateTable("workspaces")
				.set({
					state: "running",
					agent_address: "127.0.0.1",
					agent_token: AGENT_TOKEN,
					updated_at: new Date().toISOString(),
				})
				.where("id", "=", id)
				.execute();

			const response = await logged.inject({
				method: "POST",
				url: `/workspaces/${id}/terminals`,
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { agent: "claude" },
			});
			expect(response.statusCode).toBe(201);
			const body = response.json();
			expect(body.agent).toBe("claude");
			expect(body.baselineObjectId).toBe(BASELINE);
			expect(body.baselineHead).toBe(HEAD);
			const text = `${JSON.stringify(body)}\n${JSON.stringify(lines)}`;
			expect(text).not.toContain(secret);
			expect(text).not.toContain("sk-openai-should-not-be-sent");

			const forwarded = world.agent.creates.at(-1);
			expect(forwarded?.agent).toBe("claude");
			expect(forwarded?.institutionalEnv).toEqual({ ANTHROPIC_API_KEY: secret });

			const row = await world.db
				.selectFrom("terminals")
				.select(["agent", "baseline_object_id", "baseline_head"])
				.where("id", "=", body.id)
				.executeTakeFirstOrThrow();
			expect(row).toEqual({
				agent: "claude",
				baseline_object_id: BASELINE,
				baseline_head: HEAD,
			});
		} finally {
			vi.unstubAllEnvs();
			await logged.close();
		}
	},
);

test("a log line about a broker URL contains the origin and not the query", () => {
	const { logger, lines } = collectingLogger();
	const raw = "https://auth.example.com/device?code=super-secret-query";
	logger.info({ url: redactUrl(raw) }, "broker URL");
	const text = JSON.stringify(lines);
	expect(text).toContain("broker URL");
	expect(text).toContain("https://auth.example.com");
	expect(text).not.toContain("super-secret-query");
	expect(text).not.toContain("code=");
});
