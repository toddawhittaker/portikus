import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { dbTest, insertTestLtiMembership, insertTestUser } from "@portikus/db/testing";
import { sql } from "kysely";
import { beforeEach, expect, vi } from "vitest";
import { AgentClient } from "../agent-client.js";
import { settleOperation } from "../testing/project-operation.js";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";
import {
	lockedProjectRoom,
	MAX_PROJECT_ROWS,
	PROJECT_LIMIT_MESSAGE,
} from "../workspaces/project-budget.js";
import { rowsInState } from "../workspaces/project-discovery.js";

/**
 * One workspace holds a bounded number of project rows, discovered and made
 * alike, and a discovered row long gone with nothing of the student's in it
 * is removed (SPEC.md §7.6, §24.2).
 */

const AGENT_TOKEN = "fake-agent-token";

const world = useApiWorld({
	agent: AGENT_TOKEN,
	config: {
		PROJECT_TEMPLATES: "Starter=https://example.com/starter.git",
		projectTemplates: [{ name: "Starter", url: "https://example.com/starter.git" }],
	},
});

let alice: CookieJar;
let workspaceId: string;

beforeEach(async () => {
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	workspaceId = (
		await world.app.inject({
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
			agent_token: AGENT_TOKEN,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", workspaceId)
		.execute();
});

function listProjects() {
	return world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects`,
		headers: { cookie: alice.cookieHeader() },
	});
}

async function post(url: string, payload: Record<string, unknown>) {
	return settleOperation(
		world.app,
		alice.cookieHeader(),
		workspaceId,
		await world.app.inject({
			method: "POST",
			url,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload,
		}),
	);
}

/** `count` discovered rows whose directories the agent does not list. */
async function seedRows(count: number, prefix = "seed"): Promise<void> {
	await sql`insert into projects (workspace_id, slug, name, path, source)
		select ${workspaceId}, ${prefix} || '-' || lpad(i::text, 4, '0'), 'Seed',
			'/home/student/projects/' || ${prefix} || '-' || lpad(i::text, 4, '0'), 'discovered'
		from generate_series(1, ${count}) as i`.execute(world.db);
}

async function rowCount(): Promise<number> {
	const { count } = await world.db
		.selectFrom("projects")
		.select((eb) => eb.fn.countAll<string>().as("count"))
		.where("workspace_id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	return Number(count);
}

function showRepos(prefix: string, count: number): void {
	world.agent.projects.clear();
	for (let index = 0; index < count; index += 1) {
		world.agent.projects.set(`${prefix}-${index}`, { isGitRepo: true });
	}
}

dbTest("discovery respects a cumulative budget across changing listings", async () => {
	await seedRows(MAX_PROJECT_ROWS - 12);

	// Each listing is a valid batch well under the per-listing cap, but the
	// student swaps the directories between them.
	for (const prefix of ["first", "second", "third"]) {
		showRepos(prefix, 8);
		const listed = await listProjects();
		expect(listed.statusCode).toBe(200);
		expect(await rowCount()).toBeLessThanOrEqual(MAX_PROJECT_ROWS);
	}
	expect(await rowCount()).toBe(MAX_PROJECT_ROWS);

	// Past the budget the listing still answers with every row it holds.
	const listed = await listProjects();
	expect(listed.statusCode).toBe(200);
	expect(listed.json().projects).toHaveLength(MAX_PROJECT_ROWS);
});

dbTest("concurrent discovery cannot overshoot the budget", async () => {
	await seedRows(MAX_PROJECT_ROWS - 5);
	// Every listing sees a different set of directories, so only the lock
	// stops them all from filling the same last places.
	let call = 0;
	const spy = vi
		.spyOn(AgentClient.prototype, "listProjects")
		.mockImplementation(async () => {
			call += 1;
			const batch = call;
			return {
				projects: Array.from({ length: 10 }, (_, index) => ({
					slug: `batch${batch}-${index}`,
					isGitRepo: true,
				})),
			};
		});
	try {
		const listings = await Promise.all(Array.from({ length: 6 }, () => listProjects()));
		for (const listing of listings) expect(listing.statusCode).toBe(200);
	} finally {
		spy.mockRestore();
	}
	expect(await rowCount()).toBe(MAX_PROJECT_ROWS);
});

dbTest("an explicit create at the budget answers PROJECT_LIMIT", async () => {
	await seedRows(MAX_PROJECT_ROWS - 1);
	const made = await post(`/workspaces/${workspaceId}/projects`, {
		name: "last",
		source: "new",
	});
	expect(made.statusCode).toBe(201);
	expect(await rowCount()).toBe(MAX_PROJECT_ROWS);

	for (const payload of [
		{ name: "one more", source: "new" },
		{ name: "cloned", source: "clone", url: "https://example.com/repo.git" },
		{ name: "from template", source: "template", template: "Starter" },
	]) {
		const refused = await post(`/workspaces/${workspaceId}/projects`, payload);
		expect(refused.statusCode).toBe(409);
		expect(refused.json()).toMatchObject({
			code: "PROJECT_LIMIT",
			message: PROJECT_LIMIT_MESSAGE,
		});
	}
	const duplicate = await post(
		`/workspaces/${workspaceId}/projects/${made.json().id}/duplicate`,
		{ name: "copy" },
	);
	expect(duplicate.statusCode).toBe(409);
	expect(duplicate.json().code).toBe("PROJECT_LIMIT");
	expect(await rowCount()).toBe(MAX_PROJECT_ROWS);
	// The refusal comes before the agent makes a folder.
	expect(world.agent.projects.has("one-more")).toBe(false);
});

dbTest("concurrent creates cannot overshoot the budget", async () => {
	await seedRows(MAX_PROJECT_ROWS - 1);
	const made = await Promise.all(
		["a", "b", "c", "d"].map((name) =>
			post(`/workspaces/${workspaceId}/projects`, { name, source: "new" }),
		),
	);
	expect(made.filter((reply) => reply.statusCode === 201)).toHaveLength(1);
	expect(made.filter((reply) => reply.statusCode === 409)).toHaveLength(3);
	expect(await rowCount()).toBe(MAX_PROJECT_ROWS);
});

dbTest("a create the budget refuses leaves no folder without a row", async () => {
	await seedRows(MAX_PROJECT_ROWS - 1);
	const names = ["a", "b", "c", "d"];
	const made = await Promise.all(
		names.map((name) =>
			post(`/workspaces/${workspaceId}/projects`, { name, source: "new" }),
		),
	);
	expect(made.filter((reply) => reply.statusCode === 201)).toHaveLength(1);
	// Every folder on disk has its row, so none is stranded past the budget.
	const rows = await world.db
		.selectFrom("projects")
		.select("slug")
		.where("slug", "in", names)
		.execute();
	expect(names.filter((name) => world.agent.projects.has(name))).toEqual(
		rows.map((row) => row.slug),
	);
});

dbTest(
	"a refused create keeps its folder once a listing has made it a project",
	async () => {
		await seedRows(MAX_PROJECT_ROWS - 2);
		const create = AgentClient.prototype.createProject;
		// Between the folder appearing and the locked check, a listing adds it
		// as a row and the last place is taken.
		const spy = vi
			.spyOn(AgentClient.prototype, "createProject")
			.mockImplementation(async function (this: AgentClient, request) {
				const made = await create.call(this, request);
				await seedRows(1, "filler");
				await world.db
					.insertInto("projects")
					.values({
						workspace_id: workspaceId,
						slug: request.slug,
						name: "Raced",
						path: `/home/student/projects/${request.slug}`,
						source: "discovered",
					})
					.execute();
				return made;
			});
		try {
			const refused = await post(`/workspaces/${workspaceId}/projects`, {
				name: "raced",
				source: "new",
			});
			expect(refused.statusCode).toBe(409);
			expect(refused.json().code).toBe("PROJECT_LIMIT");
		} finally {
			spy.mockRestore();
		}
		// The row the listing wrote still has its directory.
		expect(world.agent.projects.has("raced")).toBe(true);
	},
);

dbTest("a create whose folder the agent refuses leaves no row", async () => {
	world.agent.projects.set("taken", { isGitRepo: false });
	// The folder is not a repository, so no listing has made it a project.
	const refused = await post(`/workspaces/${workspaceId}/projects`, {
		name: "taken",
		source: "new",
	});
	expect(refused.statusCode).toBe(409);
	expect(refused.json().code).toBe("PROJECT_EXISTS");
	expect(await rowCount()).toBe(0);
});

dbTest(
	"a listing records when a directory went missing and when it came back",
	async () => {
		world.agent.projects.set("comes-and-goes", { isGitRepo: true });
		await listProjects();
		const missingSince = async () =>
			(
				await world.db
					.selectFrom("projects")
					.select("missing_since")
					.where("slug", "=", "comes-and-goes")
					.executeTakeFirstOrThrow()
			).missing_since;
		expect(await missingSince()).toBeNull();

		world.agent.projects.delete("comes-and-goes");
		await listProjects();
		const first = await missingSince();
		expect(first).not.toBeNull();
		// A later listing keeps the first date.
		await listProjects();
		expect(await missingSince()).toEqual(first);

		world.agent.projects.set("comes-and-goes", { isGitRepo: true });
		await listProjects();
		expect(await missingSince()).toBeNull();
	},
);

dbTest("a truncated listing marks nothing missing", async () => {
	await seedRows(1, "kept");
	for (let index = 0; index < 250; index += 1) {
		world.agent.projects.set(`dir-${String(index).padStart(3, "0")}`, {
			isGitRepo: false,
		});
	}
	await listProjects();
	const row = await world.db
		.selectFrom("projects")
		.select("missing_since")
		.where("slug", "=", "kept-0001")
		.executeTakeFirstOrThrow();
	expect(row.missing_since).toBeNull();
});

dbTest(
	"a row past a truncated listing is neither shown missing nor removed",
	async () => {
		// Its directory sorts after the listing's cut, and an older listing
		// marked it missing long ago.
		await world.db
			.insertInto("projects")
			.values({
				workspace_id: workspaceId,
				slug: "zz-late",
				name: "Late",
				path: "/home/student/projects/zz-late",
				source: "discovered",
				missing_since: new Date(Date.now() - 31 * 86_400_000).toISOString(),
			})
			.execute();
		for (let index = 0; index < 250; index += 1) {
			world.agent.projects.set(`dir-${String(index).padStart(3, "0")}`, {
				isGitRepo: false,
			});
		}
		world.agent.projects.set("zz-late", { isGitRepo: true });

		const listed = await listProjects();
		expect(listed.statusCode).toBe(200);
		const late = listed
			.json()
			.projects.find((p: { slug: string }) => p.slug === "zz-late");
		// The listing cannot tell, so it does not say missing.
		expect(late?.missing).toBeNull();
		expect(await rowCount()).toBe(1);
	},
);

dbTest(
	"retention deletes only long-missing discovered rows that hold nothing of the student's",
	async () => {
		const slugs = [
			"empty",
			"recent",
			"made",
			"recovery",
			"share",
			"check",
			"help",
			"layout",
			"terminal",
		];
		const ids = new Map<string, string>();
		for (const slug of slugs) {
			const row = await world.db
				.insertInto("projects")
				.values({
					workspace_id: workspaceId,
					slug,
					name: slug,
					path: `/home/student/projects/${slug}`,
					source: slug === "made" ? "new" : "discovered",
					missing_since: new Date(
						Date.now() - (slug === "recent" ? 10 : 31) * 86_400_000,
					).toISOString(),
					layout: slug === "layout" ? JSON.stringify({ tabs: [] }) : null,
				})
				.returning("id")
				.executeTakeFirstOrThrow();
			ids.set(slug, row.id);
		}
		const id = (slug: string) => ids.get(slug) as string;
		const now = Date.now();
		await world.db
			.insertInto("recovery_points")
			.values({
				id: crypto.randomUUID(),
				project_id: id("recovery"),
				workspace_id: workspaceId,
				reason: "manual",
				created_by: "worker",
				size_bytes: 1,
				sha256: "0".repeat(64),
				fingerprint: "f",
				expires_at: new Date(now + 86_400_000).toISOString(),
			})
			.execute();
		const helper = await insertTestUser(world.db);
		const courseId = await insertTestLtiMembership(world.db, helper, {
			role: "instructor",
		});
		// An ended share still keeps the row.
		await world.db
			.insertInto("project_shares")
			.values({
				project_id: id("share"),
				course_id: courseId,
				ends_at: new Date(now - 1000).toISOString(),
				ended_at: new Date(now - 1000).toISOString(),
				started_at: new Date(now - 60_000).toISOString(),
			})
			.execute();
		await world.db
			.insertInto("check_runs")
			.values({
				project_id: id("check"),
				check_id: "lint",
				agent_run_id: "run-1",
				state: "passed",
				started_at: new Date(now - 2000).toISOString(),
				ended_at: new Date(now - 1000).toISOString(),
				exit_code: 0,
			})
			.execute();
		await world.db
			.insertInto("live_help_sessions")
			.values({
				workspace_id: workspaceId,
				project_id: id("help"),
				helper_user_id: helper,
				course_id: courseId,
				started_at: new Date(now - 60_000).toISOString(),
				ends_at: new Date(now - 1000).toISOString(),
				ended_at: new Date(now - 1000).toISOString(),
			})
			.execute();
		await world.db
			.insertInto("terminals")
			.values({
				workspace_id: workspaceId,
				name: "shell",
				cwd: "/home/student/projects/terminal",
				project_id: id("terminal"),
			})
			.execute();

		const listed = await listProjects();
		expect(listed.statusCode).toBe(200);
		const left = await world.db
			.selectFrom("projects")
			.select("slug")
			.where("workspace_id", "=", workspaceId)
			.orderBy("slug")
			.execute();
		expect(left.map((row) => row.slug)).toEqual(
			slugs.filter((slug) => slug !== "empty").sort(),
		);
	},
);

dbTest("a listing of exactly the budget is not truncated", async () => {
	await seedRows(MAX_PROJECT_ROWS);
	const full = await rowsInState(world.db, workspaceId, "active");
	expect(full).toMatchObject({ truncated: false });
	expect(full.rows).toHaveLength(MAX_PROJECT_ROWS);

	await seedRows(1, "extra");
	const over = await rowsInState(world.db, workspaceId, "active");
	expect(over).toMatchObject({ truncated: true });
	expect(over.rows).toHaveLength(MAX_PROJECT_ROWS);
});

dbTest("a duplicate never leaves a copy on disk that the budget refuses", async () => {
	const project = await post(`/workspaces/${workspaceId}/projects`, {
		name: "lab",
		source: "new",
	});
	expect(project.statusCode).toBe(201);
	await seedRows(MAX_PROJECT_ROWS - 2);

	// Another create tries for the last free place, under the budget lock,
	// while the copy runs.
	let racerFitted = false;
	const copy = AgentClient.prototype.duplicateProject;
	const spy = vi
		.spyOn(AgentClient.prototype, "duplicateProject")
		.mockImplementation(async function (this: AgentClient, slug, to) {
			racerFitted = await world.db.transaction().execute(async (trx) => {
				if ((await lockedProjectRoom(trx, workspaceId)) <= 0) return false;
				await sql`insert into projects (workspace_id, slug, name, path, source)
					values (${workspaceId}, 'racer', 'Racer', '/home/student/projects/racer', 'new')`.execute(
					trx,
				);
				return true;
			});
			return copy.call(this, slug, to);
		});
	try {
		const duplicated = await post(
			`/workspaces/${workspaceId}/projects/${project.json().id}/duplicate`,
			{ name: "lab copy" },
		);
		// The place was reserved before the copy began, so the copy keeps it.
		expect(duplicated.statusCode).toBe(201);
	} finally {
		spy.mockRestore();
	}
	const row = await world.db
		.selectFrom("projects")
		.select("source")
		.where("slug", "=", "lab-copy")
		.executeTakeFirst();
	expect(row?.source).toBe("new");
	expect(world.agent.projects.has("lab-copy")).toBe(true);
	expect(racerFitted).toBe(false);
	expect(await rowCount()).toBe(MAX_PROJECT_ROWS);

	// At the limit the duplicate is refused before anything is copied.
	const refused = await post(
		`/workspaces/${workspaceId}/projects/${project.json().id}/duplicate`,
		{ name: "lab copy two" },
	);
	expect(refused.statusCode).toBe(409);
	expect(world.agent.projects.has("lab-copy-two")).toBe(false);
});

dbTest("a duplicate whose copy fails leaves no row", async () => {
	const project = await post(`/workspaces/${workspaceId}/projects`, {
		name: "lab",
		source: "new",
	});
	world.agent.projects.set("lab-copy", { isGitRepo: true });
	const before = await rowCount();
	const duplicated = await post(
		`/workspaces/${workspaceId}/projects/${project.json().id}/duplicate`,
		{ name: "lab copy" },
	);
	expect(duplicated.statusCode).toBe(409);
	expect(await rowCount()).toBe(before);
});
