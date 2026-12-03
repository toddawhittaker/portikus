import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { StarterProjectResponse } from "@portikus/contracts";
import { dbDescribe } from "@portikus/db/testing";
import { beforeEach, expect, test } from "vitest";
import { settleOperation, waitForOperation } from "../testing/project-operation.js";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";
import { folderExistsMessage } from "../workspaces/create-project.js";

/**
 * The starter route behind a Deep Linking link (ADR 0058, SPEC.md §7.2): it
 * creates the project once, opens it after that, and never overwrites.
 */

const AGENT_TOKEN = "fake-agent-token";
const TEMPLATE = { name: "Starter", url: "https://example.com/starter.git" };

let alice: CookieJar;
let aliceId: string;
let workspaceId: string;

const world = useApiWorld({
	agent: AGENT_TOKEN,
	config: {
		PROJECT_TEMPLATES: `${TEMPLATE.name}=${TEMPLATE.url}`,
		projectTemplates: [TEMPLATE],
	},
});

async function userId(sub: string): Promise<string> {
	const row = await world.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", sub)
		.executeTakeFirstOrThrow();
	return row.id;
}

async function makeWorkspace(
	jar: CookieJar,
	state: "running" | "stopped",
): Promise<string> {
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
			state,
			agent_address: "127.0.0.1",
			agent_token: AGENT_TOKEN,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", id)
		.execute();
	return id;
}

beforeEach(async () => {
	world.agent.projects.clear();
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	aliceId = await userId("alice");
	workspaceId = await makeWorkspace(alice, "running");
});

async function addStarter(
	owner: string,
	source: { template: string } | { repository_url: string },
	options: { name?: string; expiresInMs?: number } = {},
): Promise<string> {
	const row = await world.db
		.insertInto("lti_starter_launches")
		.values({
			user_id: owner,
			project_name: options.name ?? "Lab One",
			template: "template" in source ? source.template : null,
			repository_url: "repository_url" in source ? source.repository_url : null,
			expires_at: new Date(Date.now() + (options.expiresInMs ?? 60_000)).toISOString(),
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

function startStarter(starterId: unknown, jar = alice, id = workspaceId) {
	return world.app.inject({
		method: "POST",
		url: `/workspaces/${id}/projects/starter`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { starterId },
	});
}

/**
 * A starter followed to its end. A created project comes back as the route
 * answered before 202: 201 with `{ project, created: true }`.
 */
async function useStarter(starterId: unknown, jar = alice, id = workspaceId) {
	const settled = await settleOperation(
		world.app,
		jar.cookieHeader(),
		id,
		await startStarter(starterId, jar, id),
	);
	if (settled.statusCode !== 201) return settled;
	const body = JSON.stringify({ project: settled.json(), created: true });
	return { ...settled, body, json: () => JSON.parse(body) };
}

async function starterCount(): Promise<number> {
	return (await world.db.selectFrom("lti_starter_launches").selectAll().execute())
		.length;
}

dbDescribe("POST /workspaces/:id/projects/starter", () => {
	test("creates the template project once, then the starter is used up", async () => {
		const id = await addStarter(aliceId, { template: "Starter" });
		const res = await useStarter(id);
		expect(res.statusCode).toBe(201);
		const body = StarterProjectResponse.parse(res.json());
		expect(body.created).toBe(true);
		expect(body.project).toMatchObject({
			slug: "lab-one",
			name: "Lab One",
			source: "template",
		});
		expect(world.agent.projects.has("lab-one")).toBe(true);
		expect(await starterCount()).toBe(0);
		expect((await useStarter(id)).statusCode).toBe(404);
	});

	test("a repository starter clones it", async () => {
		const id = await addStarter(aliceId, {
			repository_url: "https://github.com/owner/oracle.git",
		});
		const res = await useStarter(id);
		expect(res.statusCode).toBe(201);
		expect(res.json().project.source).toBe("clone");
	});

	test("an existing project of that slug is opened as it is, never overwritten", async () => {
		const made = await world.app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/projects`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { name: "Lab One", source: "new" },
		});
		expect(made.statusCode).toBe(201);
		const before = world.agent.projects.get("lab-one");

		const res = await useStarter(await addStarter(aliceId, { template: "Starter" }));
		expect(res.statusCode).toBe(200);
		const body = StarterProjectResponse.parse(res.json());
		expect(body).toMatchObject({
			created: false,
			project: { id: made.json().id, source: "new", state: "active" },
		});
		expect(world.agent.projects.get("lab-one")).toBe(before);
		expect(await starterCount()).toBe(0);
	});

	test("an archived project of that slug comes back archived, not recreated", async () => {
		const made = await world.app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/projects`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { name: "Lab One", source: "new" },
		});
		await world.db
			.updateTable("projects")
			.set({ state: "archived", archived_at: new Date().toISOString() })
			.where("id", "=", made.json().id)
			.execute();
		const res = await useStarter(await addStarter(aliceId, { template: "Starter" }));
		expect(res.statusCode).toBe(200);
		expect(res.json()).toMatchObject({
			created: false,
			project: { id: made.json().id, state: "archived" },
		});
	});

	test("a folder already on disk with no row is refused by the agent and the starter is kept", async () => {
		world.agent.projects.set("lab-one", { isGitRepo: false });
		const res = await useStarter(await addStarter(aliceId, { template: "Starter" }));
		expect(res.statusCode).toBe(409);
		expect(res.json().code).toBe("PROJECT_EXISTS");
		// Says why: the folder is there, so nothing new can be made over it.
		expect(res.json().message).toBe(folderExistsMessage("lab-one"));
		expect(world.agent.projects.get("lab-one")).toEqual({ isGitRepo: false });
		expect(await starterCount()).toBe(1);
	});

	test("another user's starter is 404 and stays theirs", async () => {
		const bob = new CookieJar();
		await loginAs(world.app, "bob", bob);
		const id = await addStarter(await userId("bob"), { template: "Starter" });
		const res = await useStarter(id);
		expect(res.statusCode).toBe(404);
		expect(await starterCount()).toBe(1);
		expect(world.agent.projects.size).toBe(0);
	});

	test("an expired starter is 404", async () => {
		const id = await addStarter(
			aliceId,
			{ template: "Starter" },
			{ expiresInMs: -1000 },
		);
		expect((await useStarter(id)).statusCode).toBe(404);
		expect(world.agent.projects.size).toBe(0);
	});

	test("an unknown id is 404 and a malformed one 400", async () => {
		expect((await useStarter("00000000-0000-4000-8000-000000000000")).statusCode).toBe(
			404,
		);
		expect((await useStarter("not-a-uuid")).statusCode).toBe(400);
	});

	test("another student's workspace is 404", async () => {
		const bob = new CookieJar();
		await loginAs(world.app, "bob", bob);
		const bobWorkspace = await makeWorkspace(bob, "running");
		const id = await addStarter(aliceId, { template: "Starter" });
		expect((await useStarter(id, alice, bobWorkspace)).statusCode).toBe(404);
		expect(await starterCount()).toBe(1);
	});

	test("a stopped workspace is 409 and keeps the starter for later", async () => {
		await world.db
			.updateTable("workspaces")
			.set({ state: "stopped" })
			.where("id", "=", workspaceId)
			.execute();
		const res = await useStarter(await addStarter(aliceId, { template: "Starter" }));
		expect(res.statusCode).toBe(409);
		expect(await starterCount()).toBe(1);
	});
});

dbDescribe("a starter that clones slowly", () => {
	test("answers 202 at once, a repeat joins it, and it finishes as before", async () => {
		const id = await addStarter(aliceId, {
			repository_url: "https://example.com/slow.git",
		});
		const started = await startStarter(id);
		expect(started.statusCode).toBe(202);
		const operation = started.json();
		expect(operation).toMatchObject({ kind: "create", state: "running" });
		// A reload sends the same starter again while it runs: it joins.
		const repeat = await startStarter(id);
		expect(repeat.statusCode).toBe(202);
		expect(repeat.json().id).toBe(operation.id);
		// Not used up until the project exists.
		expect(await starterCount()).toBe(1);

		const done = await waitForOperation(
			world.app,
			alice.cookieHeader(),
			workspaceId,
			operation.id,
		);
		expect(done.state).toBe("succeeded");
		expect(done.project).toMatchObject({ slug: "lab-one", source: "clone" });
		expect(await starterCount()).toBe(0);
	});

	test("a failed clone keeps the starter and reports the agent's error", async () => {
		const id = await addStarter(aliceId, {
			repository_url: "https://example.com/fail.git",
		});
		const settled = await useStarter(id);
		expect(settled.statusCode).toBe(400);
		expect(settled.json().code).toBe("GIT_FAILED");
		expect(await starterCount()).toBe(1);
	});
});
