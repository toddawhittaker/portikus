import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { dbTest } from "@portikus/db/testing";
import { beforeEach, expect } from "vitest";
import { FAKE_AGENT_LOG } from "../testing/fake-agent/index.js";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/** `GET /admin/workspaces/:id/agent-log` (SPEC.md 20.1, ADR 0060). */

const AGENT_TOKEN = "agent-log-token";

let alice: CookieJar;
let carol: CookieJar;
let workspaceId: string;

const world = useApiWorld({ agent: AGENT_TOKEN });

beforeEach(async () => {
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	carol = new CookieJar();
	await loginAs(world.app, "carol", carol);
	workspaceId = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
		})
	).json().id;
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

function readLog(jar: CookieJar, id = workspaceId) {
	return world.app.inject({
		method: "GET",
		url: `/admin/workspaces/${id}/agent-log`,
		headers: { cookie: jar.cookieHeader() },
	});
}

dbTest("an administrator reads a running agent's log", async () => {
	await markRunning();
	const res = await readLog(carol);
	expect(res.statusCode).toBe(200);
	expect(res.json()).toEqual({ lines: FAKE_AGENT_LOG });
});

dbTest("a workspace that is not running is 409", async () => {
	const res = await readLog(carol);
	expect(res.statusCode).toBe(409);
	expect(res.json().code).toBe("WORKSPACE_NOT_RUNNING");
});

dbTest("a student, even the owner, is 403", async () => {
	await markRunning();
	const res = await readLog(alice);
	expect(res.statusCode).toBe(403);
});

dbTest("an unknown workspace is 404", async () => {
	const res = await readLog(carol, "00000000-0000-4000-8000-000000000000");
	expect(res.statusCode).toBe(404);
});

dbTest("an unreachable agent is 503", async () => {
	await markRunning();
	await world.db
		.updateTable("workspaces")
		.set({ agent_token: "wrong-token" })
		.where("id", "=", workspaceId)
		.execute();
	const res = await readLog(carol);
	expect(res.statusCode).toBe(503);
});
