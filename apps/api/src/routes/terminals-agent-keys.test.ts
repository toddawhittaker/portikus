import { randomBytes } from "node:crypto";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import { createTestDb, dbTest, type TestDb } from "@portikus/db/testing";
import { createLogger } from "@portikus/observability";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { ownerAgentKey, sealAgentKey } from "../agent-keys/store.js";
import { type FakeAgent, startFakeAgent } from "../testing/fake-agent/index.js";
import { buildTestServer, PUBLIC_URL, testConfig } from "../testing/test-support.js";
import { collectSnapshot } from "../triage/snapshot.js";

/**
 * SPEC.md §10.6 and §24.8: a student's own provider key reaches only a
 * launch or chat switch in their own workspace that they make themselves, in
 * production, and never a log line, a triage snapshot or an audit row. This
 * process also holds shared keys, which still never reach a workspace. Every
 * key is built at run time; none is real.
 */

const AGENT_TOKEN = "fake-agent-token";

function key(prefix: string): string {
	return `${prefix}${randomBytes(20).toString("hex")}`;
}

const SHARED_CLAUDE = key("sk-ant-test-");
const SHARED_CODEX = key("sk-test-");

let testDb: TestDb;
let mock: MockOidcProvider;
let agent: FakeAgent;
let app: FastifyInstance;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let workspaceId: string;
let logLines: string[] = [];

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({ redirectUris: [`${PUBLIC_URL}/auth/callback`] });
	agent = await startFakeAgent(AGENT_TOKEN);
});

afterAll(async () => {
	await testDb.close();
	await mock.close();
	await agent.close();
});

beforeEach(async () => {
	vi.stubEnv("ANTHROPIC_API_KEY", SHARED_CLAUDE);
	vi.stubEnv("OPENAI_API_KEY", SHARED_CODEX);
	await testDb.truncate();
	agent.terminals.clear();
	logLines = [];
	app = buildTestServer(
		testDb.db,
		mock.issuer,
		{ AGENT_PORT: agent.port, NODE_ENV: "production" },
		createLogger({
			service: "api",
			level: "debug",
			destination: { write: (line: string) => logLines.push(line) },
		}),
	);
	await app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	bob = new CookieJar();
	carol = new CookieJar();
	await loginAs(app, "alice", alice);
	await loginAs(app, "bob", bob);
	await loginAs(app, "carol", carol);
	workspaceId = await runningWorkspace(alice);
	return async () => {
		vi.unstubAllEnvs();
		await app.close();
	};
});

async function runningWorkspace(jar: CookieJar): Promise<string> {
	const id = (
		await app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(jar, PUBLIC_URL),
		})
	).json().id;
	await testDb.db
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

async function upload(provider: "anthropic" | "openai", login: string, value: string) {
	const res = await app.inject({
		method: "POST",
		url: "/admin/agent-keys/upload",
		headers: csrfHeaders(carol, PUBLIC_URL),
		payload: { provider, csv: `login,key\r\n${login},${value}\r\n` },
	});
	expect(res.json().rows[0].outcome, res.body).toBe("issued");
}

function launch(jar: CookieJar, workspace: string, chatAgent: "claude" | "codex") {
	return app.inject({
		method: "POST",
		url: `/workspaces/${workspace}/terminals`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { kind: "chat", agent: chatAgent },
	});
}

function swap(jar: CookieJar, terminalId: string, to: "claude" | "codex") {
	return app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/terminals/${terminalId}`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { agent: to },
	});
}

async function idOf(subject: string): Promise<string> {
	const row = await testDb.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", subject)
		.executeTakeFirstOrThrow();
	return row.id;
}

async function sealedValues(): Promise<string[]> {
	const rows = await testDb.db
		.selectFrom("agent_provider_keys")
		.select("key_sealed")
		.execute();
	return rows.map((r) => r.key_sealed);
}

dbTest(
	"the owner's launch and switch carry the owner's keys, each to its own agent",
	async () => {
		const claudeKey = key("sk-ant-test-");
		const codexKey = key("sk-test-");
		await upload("anthropic", "alice@example.edu", claudeKey);
		await upload("openai", "alice@example.edu", codexKey);

		const created = await launch(alice, workspaceId, "claude");
		expect(created.statusCode, created.body).toBe(201);
		const id = created.json().id;
		expect(agent.terminals.get(id)?.institutionalEnv).toEqual({
			ANTHROPIC_API_KEY: claudeKey,
		});

		const swapped = await swap(alice, id, "codex");
		expect(swapped.statusCode, swapped.body).toBe(200);
		const after = agent.terminals.get(id);
		expect(after?.agent).toBe("codex");
		expect(after?.institutionalEnv).toEqual({ OPENAI_API_KEY: codexKey });
		expect(after?.previousInstitutionalEnv).toEqual({ ANTHROPIC_API_KEY: claudeKey });

		const sent = JSON.stringify([...agent.terminals.values()]);
		expect(sent).not.toContain(SHARED_CLAUDE);
		expect(sent).not.toContain(SHARED_CODEX);
	},
);

dbTest(
	"a student with no key gets none, and another student's key never reaches them",
	async () => {
		await upload("anthropic", "bob@example.edu", key("sk-ant-test-"));
		const created = await launch(alice, workspaceId, "claude");
		expect(created.statusCode).toBe(201);
		expect(agent.terminals.get(created.json().id)?.institutionalEnv).toBeUndefined();

		// A switch to an agent with no key carries none, and keeps the other's for a restart.
		const claudeKey = key("sk-ant-test-");
		await upload("anthropic", "alice@example.edu", claudeKey);
		const id = (await launch(alice, workspaceId, "claude")).json().id;
		await swap(alice, id, "codex");
		const after = agent.terminals.get(id);
		expect(after?.institutionalEnv).toBeUndefined();
		expect(after?.previousInstitutionalEnv).toEqual({ ANTHROPIC_API_KEY: claudeKey });
	},
);

dbTest("after a revoke the next launch carries no key", async () => {
	await upload("anthropic", "alice@example.edu", key("sk-ant-test-"));
	const revoked = await app.inject({
		method: "DELETE",
		url: `/admin/agent-keys/${await idOf("alice")}/anthropic`,
		headers: csrfHeaders(carol, PUBLIC_URL),
	});
	expect(revoked.statusCode).toBe(204);
	const created = await launch(alice, workspaceId, "claude");
	expect(created.statusCode).toBe(201);
	expect(agent.terminals.get(created.json().id)?.institutionalEnv).toBeUndefined();
});

dbTest(
	"nobody but the owner can launch in a workspace, so nobody else sends its key",
	async () => {
		await upload("anthropic", "alice@example.edu", key("sk-ant-test-"));
		const byAdmin = await launch(carol, workspaceId, "claude");
		expect(byAdmin.statusCode).toBe(404);
		const byStudent = await launch(bob, workspaceId, "claude");
		expect(byStudent.statusCode).toBe(404);
		expect(agent.terminals.size).toBe(0);
	},
);

dbTest("an owner who is no longer a student gets no key", async () => {
	await upload("anthropic", "alice@example.edu", key("sk-ant-test-"));
	await testDb.db
		.updateTable("users")
		.set({ role: "instructor", granted_role: "instructor" })
		.where("oidc_subject", "=", "alice")
		.execute();
	const owner = await idOf("alice");
	expect(
		await ownerAgentKey(
			testDb.db,
			testConfig(mock.issuer),
			{ owner_user_id: owner },
			owner,
			"claude",
		),
	).toBeUndefined();
	const created = await launch(alice, workspaceId, "claude");
	expect(created.statusCode, created.body).toBe(201);
	expect(agent.terminals.get(created.json().id)?.institutionalEnv).toBeUndefined();
});

dbTest("the key is looked up only when the caller owns the workspace", async () => {
	await upload("anthropic", "alice@example.edu", key("sk-ant-test-"));
	const owner = await idOf("alice");
	const config = testConfig(mock.issuer);
	const workspace = { owner_user_id: owner };
	expect(
		await ownerAgentKey(testDb.db, config, workspace, owner, "claude"),
	).toBeDefined();
	for (const caller of [await idOf("carol"), await idOf("bob")]) {
		expect(
			await ownerAgentKey(testDb.db, config, workspace, caller, "claude"),
		).toBeUndefined();
	}
	expect(
		await ownerAgentKey(testDb.db, config, workspace, owner, "codex"),
	).toBeUndefined();
});

dbTest(
	"a stored key equal to the server's shared key is refused at launch",
	async () => {
		// Planted past the upload check, which refuses it.
		const owner = await idOf("alice");
		await testDb.db
			.insertInto("agent_provider_keys")
			.values({
				user_id: owner,
				provider: "anthropic",
				key_sealed: sealAgentKey(
					testConfig(mock.issuer),
					owner,
					"anthropic",
					SHARED_CLAUDE,
				),
				key_hint: SHARED_CLAUDE.slice(-4),
			})
			.execute();
		const created = await launch(alice, workspaceId, "claude");
		expect(created.statusCode).toBeGreaterThanOrEqual(500);
		expect(agent.terminals.size).toBe(0);
	},
);

dbTest(
	"neither a key nor its sealed form reaches a log line, a triage snapshot or the audit list",
	async () => {
		const claudeKey = key("sk-ant-test-");
		const codexKey = key("sk-test-");
		await upload("anthropic", "alice@example.edu", claudeKey);
		await upload("openai", "alice@example.edu", codexKey);
		const id = (await launch(alice, workspaceId, "claude")).json().id;
		expect((await swap(alice, id, "codex")).statusCode).toBe(200);
		expect((await swap(alice, id, "claude")).statusCode).toBe(200);

		const audit = await app.inject({
			method: "GET",
			url: "/admin/audit",
			headers: { cookie: carol.cookieHeader() },
		});
		expect(audit.statusCode).toBe(200);
		expect(audit.body).toContain("agent_key.issued");
		const now = new Date();
		const snapshot = await collectSnapshot(
			testDb.db,
			async () => logLines,
			{ title: "Test alert", body: "body", tone: "warning", at: now },
			now,
		);

		expect(logLines.length).toBeGreaterThan(0);
		const secrets = [claudeKey, codexKey, ...(await sealedValues())];
		expect(secrets).toHaveLength(4);
		for (const text of [logLines.join("\n"), snapshot, audit.body]) {
			for (const secret of secrets) expect(text).not.toContain(secret);
		}
	},
);
