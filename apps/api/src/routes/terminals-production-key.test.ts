import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import { createTestDb, dbTest, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { type FakeAgent, startFakeAgent } from "../testing/fake-agent/index.js";
import { buildTestServer, PUBLIC_URL } from "../testing/test-support.js";

/**
 * SPEC.md §10.6: in production the launch and chat-switch bodies sent to the
 * workspace agent carry no provider key, though this process has both. The
 * synthetic keys below are not real.
 */

const AGENT_TOKEN = "fake-agent-token";
const CLAUDE_KEY = "sk-ant-synthetic-production-key";
const CODEX_KEY = "sk-synthetic-production-openai-key";

let testDb: TestDb;
let mock: MockOidcProvider;
let agent: FakeAgent;
let app: FastifyInstance;
let alice: CookieJar;
let workspaceId: string;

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
	vi.stubEnv("ANTHROPIC_API_KEY", CLAUDE_KEY);
	vi.stubEnv("OPENAI_API_KEY", CODEX_KEY);
	await testDb.truncate();
	agent.terminals.clear();
	app = buildTestServer(testDb.db, mock.issuer, {
		AGENT_PORT: agent.port,
		NODE_ENV: "production",
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(app, "alice", alice);
	workspaceId = (
		await app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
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
		.where("id", "=", workspaceId)
		.execute();
	return async () => {
		vi.unstubAllEnvs();
		await app.close();
	};
});

dbTest(
	"a production chat launch and its agent swap carry no provider key",
	async () => {
		const created = await app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/terminals`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { kind: "chat", agent: "claude" },
		});
		expect(created.statusCode).toBe(201);
		const id = created.json().id;
		const launched = agent.terminals.get(id);
		expect(launched?.agent).toBe("claude");
		expect(launched?.institutionalEnv).toBeUndefined();

		const swapped = await app.inject({
			method: "PATCH",
			url: `/workspaces/${workspaceId}/terminals/${id}`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { agent: "codex" },
		});
		expect(swapped.statusCode).toBe(200);
		const after = agent.terminals.get(id);
		expect(after?.agent).toBe("codex");
		expect(after?.institutionalEnv).toBeUndefined();
		expect(after?.previousInstitutionalEnv).toBeUndefined();
		expect(JSON.stringify([...agent.terminals.values()])).not.toContain(CLAUDE_KEY);
		expect(JSON.stringify([...agent.terminals.values()])).not.toContain(CODEX_KEY);
	},
);
