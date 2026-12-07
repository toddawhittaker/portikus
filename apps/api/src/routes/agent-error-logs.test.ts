import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { dbTest } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect } from "vitest";
import { settleOperation } from "../testing/project-operation.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * Text an agent sends with a failure can carry what the workspace wrote, such
 * as Git's output echoing a URL. It reaches neither the browser nor a log
 * line at info or debug (SPEC.md §24.8, STACK.md §15, ADR 0012).
 */

const AGENT_TOKEN = "agent-error-logs-token";

const world = useApiWorld({ agent: AGENT_TOKEN });

let app: FastifyInstance;
let logs: ReturnType<typeof collectingLogger>;
let alice: CookieJar;
let workspaceId: string;
/** Built at run time, so no fixed string can pass the test by accident. */
let marker: string;

beforeEach(async () => {
	marker = `private-${Math.random().toString(36).slice(2)}`;
	logs = collectingLogger("debug");
	app = buildTestServer(
		world.db,
		world.mock.issuer,
		{ AGENT_PORT: world.agent.port },
		logs.logger,
	);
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
	await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			agent_token: `${AGENT_TOKEN}:${workspaceId}`,
		})
		.where("id", "=", workspaceId)
		.execute();
});

afterEach(async () => {
	await app.close();
});

function written(): string {
	return logs.lines.map((line) => JSON.stringify(line)).join("\n");
}

dbTest("agent response text stays out of API logs", async () => {
	for (const [path, code, words] of [
		["git-auth", "GIT_FAILED", "needs a sign-in"],
		["git-missing", "GIT_FAILED", "No repository was found"],
		["git-unreachable", "GIT_FAILED", "could not reach that address"],
		["git-timeout", "GIT_FAILED", "took too long"],
		["git-output", "GIT_FAILED", "printed more"],
		["fail", "GIT_FAILED", "Git could not finish"],
		["diskfull", "STORAGE_FULL", "home folder is full"],
	] as const) {
		// The fake agent echoes the url in its message, as Git does.
		const started = await app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/projects`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: {
				name: `p ${path}`,
				source: "clone",
				url: `https://git.example/${path}/${marker}.git`,
			},
		});
		const settled = await settleOperation(
			app,
			alice.cookieHeader(),
			workspaceId,
			started,
		);
		expect(settled.json().code).toBe(code);
		expect(settled.json().message).toContain(words);
		expect(settled.body).not.toContain(marker);
	}
	expect(written()).not.toContain(marker);
});

dbTest("reinstall_note_errors_keep_agent_text_out_of_logs", async () => {
	await fetch(`http://127.0.0.1:${world.agent.port}/__test/reinstall-note`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			key: workspaceId,
			packages: [],
			fail: { code: "INTERNAL", message: `apt said ${marker}` },
		}),
	});
	const note = await app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/reinstall-note`,
		headers: { cookie: alice.cookieHeader() },
	});
	const dismissed = await app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/reinstall-note/dismiss`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	for (const response of [note, dismissed]) {
		expect(response.statusCode).toBe(500);
		expect(response.json()).toEqual({
			code: "INTERNAL",
			message: "The workspace could not complete that request.",
		});
	}
	expect(written()).toContain("INTERNAL");
	expect(written()).not.toContain(marker);
});
