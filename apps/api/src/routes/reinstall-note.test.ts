import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { dbTest } from "@portikus/db/testing";
import { beforeEach, expect } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/** The student's reinstall note, passed through to the agent (SPEC.md §22.3, ADR 0042). */

const AGENT_TOKEN = "reinstall-note-token";

let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let workspaceId: string;

const world = useApiWorld({ agent: AGENT_TOKEN });

beforeEach(async () => {
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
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

async function seed(packages: string[], missing?: string[]): Promise<void> {
	await fetch(`http://127.0.0.1:${world.agent.port}/__test/reinstall-note`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, packages, missing }),
	});
}

function getNote(jar: CookieJar) {
	return world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/reinstall-note`,
		headers: { cookie: jar.cookieHeader() },
	});
}

dbTest("the owner gets the agent's note", async () => {
	await markRunning();
	await seed(["python3-venv", "htop"]);
	const response = await getNote(alice);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({
		packages: ["python3-venv", "htop"],
		missing: ["python3-venv", "htop"],
	});
});

dbTest("the list the dialog shows is passed through after a dismissal", async () => {
	await markRunning();
	await seed(["htop"], ["htop", "jq"]);
	await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/reinstall-note/dismiss`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	expect((await getNote(alice)).json()).toEqual({
		packages: [],
		missing: ["htop", "jq"],
	});
});

dbTest("a name in the list that is not a package name is refused too", async () => {
	await markRunning();
	await seed([], ["htop", "-y; reboot"]);
	const response = await getNote(alice);
	expect(response.statusCode).toBe(503);
	expect(response.body).not.toContain("reboot");
});

dbTest("another student and an administrator get 404", async () => {
	await markRunning();
	await seed(["htop"]);
	expect((await getNote(bob)).statusCode).toBe(404);
	expect((await getNote(carol)).statusCode).toBe(404);
});

dbTest("a stopped workspace has no agent to ask", async () => {
	const response = await getNote(alice);
	expect(response.statusCode).toBe(409);
});

dbTest("a name that is not a package name is refused, not shown", async () => {
	await markRunning();
	await seed(["htop", "$(id)"]);
	const response = await getNote(alice);
	expect(response.statusCode).toBe(503);
	expect(response.body).not.toContain("$(id)");
});

dbTest("dismiss is passed to the agent", async () => {
	await markRunning();
	await seed(["htop"]);
	const response = await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/reinstall-note/dismiss`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	expect(response.statusCode).toBe(204);
	expect((await getNote(alice)).json()).toEqual({ packages: [], missing: ["htop"] });
});

dbTest("dismiss by anyone else is a 404 and leaves the note", async () => {
	await markRunning();
	await seed(["htop"]);
	const response = await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/reinstall-note/dismiss`,
		headers: csrfHeaders(carol, PUBLIC_URL),
	});
	expect(response.statusCode).toBe(404);
	expect((await getNote(alice)).json()).toEqual({
		packages: ["htop"],
		missing: ["htop"],
	});
});
