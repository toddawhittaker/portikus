import type { AddressInfo } from "node:net";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import {
	MAX_DOWNLOAD_BYTES,
	MAX_DOWNLOAD_PATHS,
	MAX_LAYOUT_BYTES_PER_USER,
} from "@portikus/contracts";
import { dbTest } from "@portikus/db/testing";
import { sql } from "kysely";
import { beforeEach, expect, vi } from "vitest";
import { AgentCallError, AgentClient } from "../agent-client.js";
import { releaseHeld } from "../testing/fake-agent/slow-motion.js";
import { settleOperation, waitForOperation } from "../testing/project-operation.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * Project routes (SPEC.md §7, §26). The row is the record; the directory
 * belongs to the workspace agent.
 */

const AGENT_TOKEN = "fake-agent-token";
const TEMPLATES = "Starter=https://example.com/starter.git";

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

const world = useApiWorld({
	agent: AGENT_TOKEN,
	config: {
		PROJECT_TEMPLATES: TEMPLATES,
		projectTemplates: [{ name: "Starter", url: "https://example.com/starter.git" }],
	},
});

beforeEach(async () => {
	world.agent.terminals.clear();
	world.agent.projects.clear();
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	workspaceId = await makeRunningWorkspace(alice);
});

function startCreate(jar: CookieJar, id: string, payload: Record<string, unknown>) {
	return world.app.inject({
		method: "POST",
		url: `/workspaces/${id}/projects`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
}

/** A create followed to its end, answered as the request did before 202. */
async function createProject(
	jar: CookieJar,
	id: string,
	payload: Record<string, unknown>,
) {
	return settleOperation(
		world.app,
		jar.cookieHeader(),
		id,
		await startCreate(jar, id, payload),
	);
}

function startDuplicate(jar: CookieJar, id: string, pid: string, name: string) {
	return world.app.inject({
		method: "POST",
		url: `/workspaces/${id}/projects/${pid}/duplicate`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { name },
	});
}

async function duplicateProject(jar: CookieJar, id: string, pid: string, name: string) {
	return settleOperation(
		world.app,
		jar.cookieHeader(),
		id,
		await startDuplicate(jar, id, pid, name),
	);
}

function listProjects(jar: CookieJar, id: string, query = "") {
	return world.app.inject({
		method: "GET",
		url: `/workspaces/${id}/projects${query}`,
		headers: { cookie: jar.cookieHeader() },
	});
}

dbTest("create a new project, then list it", async () => {
	const created = await createProject(alice, workspaceId, {
		name: "My First Project",
		source: "new",
	});
	expect(created.statusCode).toBe(201);
	const project = created.json();
	expect(project.slug).toBe("my-first-project");
	expect(project.path).toBe("/home/student/projects/my-first-project");
	expect(project.source).toBe("new");
	expect(project.isGitRepo).toBe(true);
	expect(world.agent.projects.has("my-first-project")).toBe(true);

	const listed = await listProjects(alice, workspaceId);
	expect(listed.statusCode).toBe(200);
	expect(listed.json().projects).toHaveLength(1);
	expect(listed.json().projects[0].missing).toBe(false);
});

dbTest("a name with no usable characters is refused", async () => {
	const created = await createProject(alice, workspaceId, {
		name: "!!!",
		source: "new",
	});
	expect(created.statusCode).toBe(400);
	expect(created.json().code).toBe("INVALID_SLUG");
});

dbTest("a duplicate slug is refused", async () => {
	await createProject(alice, workspaceId, { name: "notes", source: "new" });
	const again = await createProject(alice, workspaceId, {
		name: "Notes",
		source: "new",
	});
	expect(again.statusCode).toBe(409);
	expect(again.json().code).toBe("PROJECT_EXISTS");
});

dbTest("a clone url the platform will not accept is refused", async () => {
	const created = await createProject(alice, workspaceId, {
		name: "sneaky",
		source: "clone",
		url: "file:///etc/passwd",
	});
	expect(created.statusCode).toBe(400);
	expect(created.json().code).toBe("VALIDATION_FAILED");
});

dbTest("a clone that fails leaves no project row", async () => {
	const created = await createProject(alice, workspaceId, {
		name: "broken",
		source: "clone",
		url: "https://example.com/fail.git",
	});
	expect(created.statusCode).toBe(400);
	expect(created.json().code).toBe("GIT_FAILED");
	const rows = await world.db.selectFrom("projects").selectAll().execute();
	expect(rows).toHaveLength(0);
});

dbTest(
	"a clone takes the repository's own name only when asked, and keeps its folder",
	async () => {
		// The fake agent's clone of a "readme" url suggests "The Fixture Repository".
		const asked = await createProject(alice, workspaceId, {
			name: "Readme Repo",
			source: "clone",
			url: "https://example.com/readme-repo.git",
			nameFromRepository: true,
		});
		expect(asked.statusCode).toBe(201);
		expect(asked.json()).toMatchObject({
			slug: "readme-repo",
			name: "The Fixture Repository",
		});

		const typed = await createProject(alice, workspaceId, {
			name: "Typed Name",
			source: "clone",
			url: "https://example.com/readme-other.git",
			nameFromRepository: false,
		});
		expect(typed.json()).toMatchObject({ slug: "typed-name", name: "Typed Name" });
	},
);

dbTest("templates are listed and instantiated by name", async () => {
	const templates = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects/templates`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(templates.statusCode).toBe(200);
	expect(templates.json().templates).toEqual([
		{ name: "Starter", url: "https://example.com/starter.git" },
	]);

	const created = await createProject(alice, workspaceId, {
		name: "from template",
		source: "template",
		template: "Starter",
	});
	expect(created.statusCode).toBe(201);
	expect(created.json().source).toBe("template");

	const unknown = await createProject(alice, workspaceId, {
		name: "nope",
		source: "template",
		template: "Missing",
	});
	expect(unknown.statusCode).toBe(400);
	expect(unknown.json().code).toBe("VALIDATION_FAILED");
});

dbTest(
	"discovery adds a row for a Git directory and marks a vanished one missing",
	async () => {
		world.agent.projects.set("found", { isGitRepo: true });
		world.agent.projects.set("plain", { isGitRepo: false });

		const listed = await listProjects(alice, workspaceId);
		const projects = listed.json().projects as Array<Record<string, unknown>>;
		const first = projects[0] as Record<string, unknown>;
		expect(projects.map((p) => p.slug)).toEqual(["found"]);
		expect(first.source).toBe("discovered");
		// The folder name read as a title.
		expect(first.name).toBe("Found");
		expect(first.isGitRepo).toBe(true);

		// The directory goes away: the row stays, marked missing.
		world.agent.projects.delete("found");
		const after = await listProjects(alice, workspaceId);
		expect(after.json().projects[0].missing).toBe(true);
		expect(after.json().projects[0].isGitRepo).toBe(false);
	},
);

/**
 * `mv olddir newdir` in the shell keeps the project. The marker
 * is the directory's identity, which a rename preserves.
 */
dbTest("a project renamed in the shell follows its directory", async () => {
	world.agent.projects.set("todo-api", { isGitRepo: true, directoryId: "7001" });

	const first = await listProjects(alice, workspaceId);
	const before = first.json().projects[0] as Record<string, unknown>;
	expect(before.slug).toBe("todo-api");

	// The student renames the folder: same directory, new name.
	world.agent.projects.delete("todo-api");
	world.agent.projects.set("todo-service", { isGitRepo: true, directoryId: "7001" });

	const second = await listProjects(alice, workspaceId);
	const projects = second.json().projects as Array<Record<string, unknown>>;
	expect(projects).toHaveLength(1);
	const after = projects[0] as Record<string, unknown>;
	expect(after.id).toBe(before.id);
	expect(after.slug).toBe("todo-service");
	expect(after.path).toBe("/home/student/projects/todo-service");
	expect(after.missing).toBe(false);
	// The title follows the folder, because the folder is the project.
	expect(after.name).toBe("Todo Service");
});

/** A row that did not move keeps the name the student chose. */
dbTest("a project that did not move keeps its name", async () => {
	const created = await createProject(alice, workspaceId, {
		name: "Kept Name",
		source: "new",
	});
	expect(created.statusCode).toBe(201);
	world.agent.projects.set("kept-name", { isGitRepo: true, directoryId: "7101" });

	await listProjects(alice, workspaceId);
	const listed = await listProjects(alice, workspaceId);
	const project = (listed.json().projects as Array<Record<string, unknown>>).find(
		(row) => row.slug === "kept-name",
	);
	expect(project?.name).toBe("Kept Name");
});

dbTest(
	"a directory that is not the one a project named becomes its own project",
	async () => {
		world.agent.projects.set("alpha", { isGitRepo: true, directoryId: "8001" });
		await listProjects(alice, workspaceId);

		// A different directory appears while alpha is still there.
		world.agent.projects.set("beta", { isGitRepo: true, directoryId: "8002" });

		const listed = await listProjects(alice, workspaceId);
		const slugs = (listed.json().projects as Array<Record<string, unknown>>)
			.map((project) => project.slug)
			.sort();
		expect(slugs).toEqual(["alpha", "beta"]);
	},
);

dbTest("a folder renamed and its old name reused keeps the two apart", async () => {
	world.agent.projects.set("foo", { isGitRepo: true, directoryId: "9101" });
	const first = await listProjects(alice, workspaceId);
	const original = first.json().projects[0] as Record<string, unknown>;

	// `mv foo bar` and then a fresh repository at `foo`: the row must
	// follow its own directory, not be transplanted onto the new one.
	world.agent.projects.set("bar", { isGitRepo: true, directoryId: "9101" });
	world.agent.projects.set("foo", { isGitRepo: true, directoryId: "9102" });

	const listed = await listProjects(alice, workspaceId);
	expect(listed.statusCode).toBe(200);
	const projects = listed.json().projects as Array<Record<string, unknown>>;
	const bar = projects.find((project) => project.slug === "bar");
	const foo = projects.find((project) => project.slug === "foo");
	expect(bar?.id).toBe(original.id);
	expect(foo?.id).not.toBe(original.id);
	expect(projects.map((project) => project.slug).sort()).toEqual(["bar", "foo"]);
});

dbTest(
	"a second directory claiming an archived row's identity does not break listing",
	async () => {
		world.agent.projects.set("old-work", { isGitRepo: true, directoryId: "9201" });
		const first = await listProjects(alice, workspaceId);
		const project = first.json().projects[0] as Record<string, unknown>;
		const archived = await world.app.inject({
			method: "PATCH",
			url: `/workspaces/${workspaceId}/projects/${project.id as string}`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { state: "archived" },
		});
		expect(archived.statusCode).toBe(200);

		// A second directory reports the identity the archived row still holds.
		// Discovery must not try to write a row that claims it as well.
		world.agent.projects.set("clone-work", { isGitRepo: true, directoryId: "9201" });

		const listed = await listProjects(alice, workspaceId);
		expect(listed.statusCode).toBe(200);
	},
);

dbTest(
	"a directory claiming an identity another row holds does not break listing",
	async () => {
		world.agent.projects.set("taken", { isGitRepo: true, directoryId: "9301" });
		await listProjects(alice, workspaceId);

		// A project made here has no identity yet, and the directory it names
		// reports one another row already holds. Recording it must not fail.
		const created = await createProject(alice, workspaceId, {
			name: "blank",
			source: "new",
		});
		expect(created.statusCode).toBe(201);
		world.agent.projects.set("blank", { isGitRepo: true, directoryId: "9301" });

		const listed = await listProjects(alice, workspaceId);
		expect(listed.statusCode).toBe(200);
		expect(
			(listed.json().projects as Array<Record<string, unknown>>)
				.map((project) => project.slug)
				.sort(),
		).toEqual(["blank", "taken"]);
	},
);

dbTest("a project whose directory is gone for good stays missing", async () => {
	world.agent.projects.set("gone", { isGitRepo: true, directoryId: "9001" });
	await listProjects(alice, workspaceId);

	// Deleted, not renamed: nothing on disk carries its identity.
	world.agent.projects.delete("gone");
	world.agent.projects.set("fresh", { isGitRepo: true, directoryId: "9002" });

	const listed = await listProjects(alice, workspaceId);
	const projects = listed.json().projects as Array<Record<string, unknown>>;
	const old = projects.find((project) => project.slug === "gone");
	expect(old?.missing).toBe(true);
	expect(projects.map((project) => project.slug).sort()).toEqual(["fresh", "gone"]);
});

dbTest("an archived slug is never re-added by discovery", async () => {
	const created = await createProject(alice, workspaceId, {
		name: "old work",
		source: "new",
	});
	const project = created.json();

	const archived = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/projects/${project.id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { state: "archived" },
	});
	expect(archived.statusCode).toBe(200);
	expect(archived.json().archivedAt).not.toBeNull();

	const events = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "project.archived")
		.execute();
	expect(events).toHaveLength(1);
	expect(events[0]?.target).toBe(project.id);

	// The directory is still there, so discovery could be tempted to re-add it.
	const active = await listProjects(alice, workspaceId);
	expect(active.json().projects).toHaveLength(0);
	const rows = await world.db.selectFrom("projects").selectAll().execute();
	expect(rows).toHaveLength(1);

	const archivedList = await listProjects(alice, workspaceId, "?state=archived");
	expect(archivedList.json().projects).toHaveLength(1);

	const back = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/projects/${project.id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { state: "active" },
	});
	expect(back.statusCode).toBe(200);
	expect(back.json().archivedAt).toBeNull();
});

dbTest("rename moves the directory and rewrites terminal cwds", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "essay", source: "new" })
	).json();

	const terminal = (
		await world.app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/terminals`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { projectId: project.id },
		})
	).json();
	expect(terminal.cwd).toBe("/home/student/projects/essay");
	expect(terminal.projectId).toBe(project.id);

	// A terminal deeper inside the project moves with it too.
	await world.db
		.updateTable("terminals")
		.set({ cwd: "/home/student/projects/essay/src" })
		.where("id", "=", terminal.id)
		.execute();

	const renamed = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/projects/${project.id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { name: "Final Essay" },
	});
	expect(renamed.statusCode).toBe(200);
	expect(renamed.json().slug).toBe("final-essay");
	expect(renamed.json().path).toBe("/home/student/projects/final-essay");
	expect(world.agent.projects.has("final-essay")).toBe(true);
	expect(world.agent.projects.has("essay")).toBe(false);

	const row = await world.db
		.selectFrom("terminals")
		.selectAll()
		.where("id", "=", terminal.id)
		.executeTakeFirstOrThrow();
	expect(row.cwd).toBe("/home/student/projects/final-essay/src");
});

function deleteProject(jar: CookieJar, id: string, projectId: string, slug: string) {
	return world.app.inject({
		method: "DELETE",
		url: `/workspaces/${id}/projects/${projectId}`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { slug },
	});
}

dbTest("delete removes the row, its terminals and the directory", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "doomed", source: "new" })
	).json();
	const inside = (
		await world.app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/terminals`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { projectId: project.id },
		})
	).json();
	// A terminal elsewhere in the workspace must survive.
	const elsewhere = (
		await world.app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/terminals`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { cwd: "/home/student" },
		})
	).json();

	const deleted = await deleteProject(alice, workspaceId, project.id, "doomed");
	expect(deleted.statusCode).toBe(204);
	expect(world.agent.projects.has("doomed")).toBe(false);
	expect(
		await world.db
			.selectFrom("projects")
			.selectAll()
			.where("id", "=", project.id)
			.executeTakeFirst(),
	).toBeUndefined();

	const rows = await world.db.selectFrom("terminals").selectAll().execute();
	const ended = rows.find((row) => row.id === inside.id);
	expect(ended?.ended_at).not.toBeNull();
	expect(world.agent.terminals.has(inside.id)).toBe(false);
	expect(rows.find((row) => row.id === elsewhere.id)?.ended_at).toBeNull();

	const audit = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "project.deleted")
		.executeTakeFirstOrThrow();
	expect(audit.target).toBe(project.id);
	expect(audit.metadata).toMatchObject({ slug: "doomed", name: "doomed" });
	expect(typeof (audit.metadata as { ip: string }).ip).toBe("string");
});

dbTest("a slug that does not match deletes nothing", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "keeper", source: "new" })
	).json();

	const wrong = await deleteProject(alice, workspaceId, project.id, "keepers");
	expect(wrong.statusCode).toBe(400);
	expect(wrong.json().code).toBe("VALIDATION_FAILED");
	expect(wrong.json().message).toBe("The slug you typed does not match");
	expect(world.agent.projects.has("keeper")).toBe(true);
	expect(await world.db.selectFrom("projects").selectAll().execute()).toHaveLength(1);
	expect(
		await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "project.deleted")
			.execute(),
	).toHaveLength(0);
});

dbTest("a project whose directory is already gone still deletes", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "ghost", source: "new" })
	).json();
	world.agent.projects.delete("ghost");

	const deleted = await deleteProject(alice, workspaceId, project.id, "ghost");
	expect(deleted.statusCode).toBe(204);
	expect(await world.db.selectFrom("projects").selectAll().execute()).toHaveLength(0);
});

dbTest("rename onto an existing slug is refused", async () => {
	const first = (
		await createProject(alice, workspaceId, { name: "one", source: "new" })
	).json();
	await createProject(alice, workspaceId, { name: "two", source: "new" });

	const renamed = await world.app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/projects/${first.id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { name: "Two" },
	});
	expect(renamed.statusCode).toBe(409);
	expect(renamed.json().code).toBe("PROJECT_EXISTS");
	expect(world.agent.projects.has("one")).toBe(true);
});

// The three routes that take a new slug (create, rename, duplicate) refuse the
// same two inputs the same way: a name with no letter or digit, and a slug any
// row of the workspace holds, discovered rows included (SPEC.md §7.2, §7.3, §7.6).
const RENAME_URL = (pid: string) => `/workspaces/${workspaceId}/projects/${pid}`;

dbTest("rename to a name with no usable characters is refused", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "one", source: "new" })
	).json();

	const renamed = await world.app.inject({
		method: "PATCH",
		url: RENAME_URL(project.id),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { name: "!!!" },
	});
	expect(renamed.statusCode).toBe(400);
	expect(renamed.json()).toMatchObject({
		code: "INVALID_SLUG",
		message: "The project name must contain a letter or a digit.",
	});
	expect(world.agent.projects.has("one")).toBe(true);
});

dbTest("rename onto a discovered row's slug is refused", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "one", source: "new" })
	).json();
	world.agent.projects.set("found", { isGitRepo: true });
	await listProjects(alice, workspaceId);

	const renamed = await world.app.inject({
		method: "PATCH",
		url: RENAME_URL(project.id),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { name: "Found" },
	});
	expect(renamed.statusCode).toBe(409);
	expect(renamed.json()).toMatchObject({
		code: "PROJECT_EXISTS",
		message: "A project called found already exists.",
	});
	expect(world.agent.projects.has("one")).toBe(true);
});

dbTest("rename keeping the same slug changes only the name", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "one", source: "new" })
	).json();

	const renamed = await world.app.inject({
		method: "PATCH",
		url: RENAME_URL(project.id),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { name: "One!" },
	});
	expect(renamed.statusCode).toBe(200);
	expect(renamed.json()).toMatchObject({ slug: "one", name: "One!" });
});

dbTest("duplicate to a name with no usable characters is refused", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "lab", source: "new" })
	).json();

	const copy = await startDuplicate(alice, workspaceId, project.id, "!!!");
	expect(copy.statusCode).toBe(400);
	expect(copy.json()).toMatchObject({
		code: "INVALID_SLUG",
		message: "The project name must contain a letter or a digit.",
	});
});

dbTest("duplicate onto a taken or discovered slug is refused", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "lab", source: "new" })
	).json();
	await createProject(alice, workspaceId, { name: "taken", source: "new" });
	world.agent.projects.set("found", { isGitRepo: true });
	await listProjects(alice, workspaceId);

	for (const name of ["Taken", "Found"]) {
		const copy = await startDuplicate(alice, workspaceId, project.id, name);
		expect(copy.statusCode).toBe(409);
		expect(copy.json()).toMatchObject({
			code: "PROJECT_EXISTS",
			message: `A project called ${name.toLowerCase()} already exists.`,
		});
	}
});

dbTest("create onto a discovered row's slug is refused", async () => {
	world.agent.projects.set("found", { isGitRepo: true });
	await listProjects(alice, workspaceId);

	const created = await startCreate(alice, workspaceId, {
		name: "Found",
		source: "new",
	});
	expect(created.statusCode).toBe(409);
	expect(created.json()).toMatchObject({
		code: "PROJECT_EXISTS",
		message: "A project called found already exists.",
	});
});

dbTest("duplicate copies the directory into a new project", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "lab", source: "new" })
	).json();

	const copy = await duplicateProject(alice, workspaceId, project.id, "Lab copy");
	expect(copy.statusCode).toBe(201);
	expect(copy.json().slug).toBe("lab-copy");
	expect(world.agent.projects.has("lab-copy")).toBe(true);

	const again = await duplicateProject(alice, workspaceId, project.id, "Lab copy");
	expect(again.statusCode).toBe(409);
});

dbTest(
	"a duplicate keeps the chosen name when a poll lists the copy mid-copy",
	async () => {
		const project = (
			await createProject(alice, workspaceId, { name: "lab", source: "new" })
		).json();
		const spy = vi
			.spyOn(AgentClient.prototype, "duplicateProject")
			.mockImplementation(async (_slug: string, to: string) => {
				// The project poll lists the half-copied folder and discovers it.
				world.agent.projects.set(to, { isGitRepo: true, directoryId: "9001" });
				const listed = await listProjects(alice, workspaceId);
				expect(listed.json().projects.map((p: { slug: string }) => p.slug)).toContain(
					to,
				);
			});
		try {
			const copy = await duplicateProject(alice, workspaceId, project.id, "Lab copy");
			expect(copy.statusCode).toBe(201);
			expect(copy.json()).toMatchObject({
				slug: "lab-copy",
				name: "Lab copy",
				source: "new",
			});
		} finally {
			spy.mockRestore();
		}

		const rows = await world.db
			.selectFrom("projects")
			.select(["slug", "name", "source"])
			.where("slug", "=", "lab-copy")
			.execute();
		expect(rows).toEqual([{ slug: "lab-copy", name: "Lab copy", source: "new" }]);
	},
);

dbTest("Initialize Git turns a plain directory into a repository", async () => {
	const project = (
		await createProject(alice, workspaceId, {
			name: "plain",
			source: "new",
			gitInit: false,
		})
	).json();
	expect(project.isGitRepo).toBe(false);

	const initialized = await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/projects/${project.id}/git-init`,
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	expect(initialized.statusCode).toBe(200);
	expect(initialized.json().isGitRepo).toBe(true);
	expect(world.agent.projects.get("plain")?.isGitRepo).toBe(true);
});

/** Poll until a condition holds. */
async function until(check: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("condition never held");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

dbTest("download streams a zip named after the slug", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "report", source: "new" })
	).json();
	const before = Date.now() - 1;

	const downloaded = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects/${project.id}/download`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(downloaded.statusCode).toBe(200);
	expect(downloaded.headers["content-type"]).toBe("application/zip");
	expect(downloaded.headers["content-disposition"]).toBe(
		`attachment; filename="report.zip"; filename*=UTF-8''report.zip`,
	);
	// "PK" is the zip magic number.
	expect(downloaded.rawPayload.subarray(0, 2).toString()).toBe("PK");
	// The stream held presence, so the idle stop waited for it, and gave it
	// back once it ended (SPEC.md §6.4).
	const seen = await world.db
		.selectFrom("workspaces")
		.select("last_active_connection_at")
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	expect(seen.last_active_connection_at?.getTime()).toBeGreaterThan(before);
	await until(async () => {
		const rows = await world.db
			.selectFrom("workspace_connections")
			.select("id")
			.where("workspace_id", "=", workspaceId)
			.execute();
		return rows.length === 0;
	});
});

dbTest(
	"a size check answers 204 under the cap and FILE_TOO_LARGE over it (#399)",
	async () => {
		const project = (
			await createProject(alice, workspaceId, { name: "big", source: "new" })
		).json();
		world.agent.files.set("big/small", { type: "dir" });
		world.agent.files.set("big/small/a.txt", {
			type: "file",
			content: Buffer.from("a"),
		});
		world.agent.files.set("big/huge.bin", {
			type: "file",
			content: Buffer.alloc(0),
			apparentSize: MAX_DOWNLOAD_BYTES + 1,
		});
		const check = (query: string) =>
			world.app.inject({
				method: "GET",
				url: `/workspaces/${workspaceId}/projects/${project.id}/download?check=1${query}`,
				headers: { cookie: alice.cookieHeader() },
			});
		expect((await check("&path=small")).statusCode).toBe(204);
		const whole = await check("");
		expect(whole.statusCode).toBe(413);
		expect(whole.json().code).toBe("FILE_TOO_LARGE");
		const download = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/projects/${project.id}/download`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(download.statusCode).toBe(413);
	},
);

dbTest(
	"a size check the browser hangs up on is cancelled at the agent too",
	async () => {
		const project = (
			await createProject(alice, workspaceId, { name: "slow-check", source: "new" })
		).json();
		const before = world.agent.downloadChecksAborted;
		const address = world.app.server.address() as AddressInfo;
		const controller = new AbortController();
		const pending = fetch(
			`http://127.0.0.1:${address.port}/workspaces/${workspaceId}/projects/${project.id}/download?check=1`,
			{ headers: { cookie: alice.cookieHeader() }, signal: controller.signal },
		);
		// Give the request time to reach the fake agent before hanging up.
		await new Promise((resolve) => setTimeout(resolve, 300));
		controller.abort();
		await expect(pending).rejects.toThrow();

		await expect
			.poll(() => world.agent.downloadChecksAborted, { timeout: 3000 })
			.toBeGreaterThan(before);
	},
);

dbTest(
	"a selection download sends every path, checks them, and caps the count",
	async () => {
		const project = (
			await createProject(alice, workspaceId, { name: "pick", source: "new" })
		).json();
		world.agent.files.set("pick/a.txt", { type: "file", content: Buffer.from("a") });
		world.agent.files.set("pick/c.txt", { type: "file", content: Buffer.from("c") });
		world.agent.files.set("pick/b.bin", {
			type: "file",
			content: Buffer.alloc(0),
			apparentSize: MAX_DOWNLOAD_BYTES,
		});
		const get = (query: string) =>
			world.app.inject({
				method: "GET",
				url: `/workspaces/${workspaceId}/projects/${project.id}/download?${query}`,
				headers: { cookie: alice.cookieHeader() },
			});
		const zipped = await get("path=a.txt&path=c.txt");
		expect(zipped.statusCode).toBe(200);
		expect(zipped.headers["content-disposition"]).toContain('filename="pick.zip"');
		// The two sizes add up past the cap.
		const over = await get("path=a.txt&path=b.bin&check=1");
		expect(over.statusCode).toBe(413);
		expect((await get("path=a.txt&path=../x&check=1")).statusCode).toBe(400);
		const tooMany = Array.from(
			{ length: MAX_DOWNLOAD_PATHS + 1 },
			(_, n) => `path=f${n}`,
		).join("&");
		expect((await get(`${tooMany}&check=1`)).statusCode).toBe(400);
	},
);

dbTest("a layout is stored and read back", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "layout", source: "new" })
	).json();

	const empty = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects/${project.id}/layout`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(empty.statusCode).toBe(204);

	const layout = {
		tabs: [
			{
				id: "tab-1",
				root: { type: "leaf", terminalId: crypto.randomUUID() },
			},
		],
	};
	const saved = await world.app.inject({
		method: "PUT",
		url: `/workspaces/${workspaceId}/projects/${project.id}/layout`,
		headers: { ...csrfHeaders(alice, PUBLIC_URL), "if-match": '"0"' },
		payload: layout,
	});
	expect(saved.statusCode).toBe(204);

	const read = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects/${project.id}/layout`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(read.statusCode).toBe(200);
	expect(read.json()).toEqual(layout);

	const bad = await world.app.inject({
		method: "PUT",
		url: `/workspaces/${workspaceId}/projects/${project.id}/layout`,
		headers: { ...csrfHeaders(alice, PUBLIC_URL), "if-match": '"1"' },
		payload: { tabs: [{ id: "tab-1", root: { type: "leaf" } }] },
	});
	expect(bad.statusCode).toBe(400);
});

dbTest("a layout save must name the current version", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "versioned", source: "new" })
	).json();
	const url = `/workspaces/${workspaceId}/projects/${project.id}/layout`;
	const layout = {
		tabs: [{ id: "tab-1", root: { type: "leaf", terminalId: crypto.randomUUID() } }],
	};
	const get = () =>
		world.app.inject({ method: "GET", url, headers: { cookie: alice.cookieHeader() } });
	const put = (ifMatch?: string) =>
		world.app.inject({
			method: "PUT",
			url,
			headers: {
				...csrfHeaders(alice, PUBLIC_URL),
				...(ifMatch === undefined ? {} : { "if-match": ifMatch }),
			},
			payload: layout,
		});

	const empty = await get();
	expect(empty.statusCode).toBe(204);
	expect(empty.headers.etag).toBe('"0"');

	const missing = await put();
	expect(missing.statusCode).toBe(412);
	expect(missing.json().code).toBe("LAYOUT_CHANGED");
	expect((await put("*")).statusCode).toBe(412);

	const first = await put('"0"');
	expect(first.statusCode).toBe(204);
	expect(first.headers.etag).toBe('"1"');

	const stale = await put('"0"');
	expect(stale.statusCode).toBe(412);
	expect(stale.json().code).toBe("LAYOUT_CHANGED");

	// Two saves from the same version: exactly one lands.
	const raced = await Promise.all([put('"1"'), put('"1"')]);
	expect(raced.map((r) => r.statusCode).sort()).toEqual([204, 412]);

	const read = await get();
	expect(read.statusCode).toBe(200);
	expect(read.headers.etag).toBe('"2"');
	// A proxy that compresses the read (Cloudflare) weakens the etag to W/"2",
	// the client cannot read the version, and every save is refused (ADR 0063).
	expect(read.headers["cache-control"]).toContain("no-transform");
});

dbTest("a save past the user's total layout limit is refused", async () => {
	const big = (
		await createProject(alice, workspaceId, { name: "big", source: "new" })
	).json();
	const small = (
		await createProject(alice, workspaceId, { name: "small", source: "new" })
	).json();
	// Stored straight in the column: one request cannot carry this much.
	await world.db
		.updateTable("projects")
		.set({
			layout: JSON.stringify({ pad: "x".repeat(MAX_LAYOUT_BYTES_PER_USER - 50) }),
		})
		.where("id", "=", big.id)
		.execute();
	const layout = {
		tabs: [{ id: "tab-1", root: { type: "leaf", terminalId: crypto.randomUUID() } }],
	};
	const put = (projectId: string) =>
		world.app.inject({
			method: "PUT",
			url: `/workspaces/${workspaceId}/projects/${projectId}/layout`,
			headers: { ...csrfHeaders(alice, PUBLIC_URL), "if-match": '"0"' },
			payload: layout,
		});

	const refused = await put(small.id);
	expect(refused.statusCode).toBe(413);
	expect(refused.json().code).toBe("LAYOUT_LIMIT");
	const stored = await world.db
		.selectFrom("projects")
		.select("layout")
		.where("id", "=", small.id)
		.executeTakeFirstOrThrow();
	expect(stored.layout).toBeNull();

	// Replacing the big layout itself frees its bytes, so that save fits.
	expect((await put(big.id)).statusCode).toBe(204);
	expect((await put(small.id)).statusCode).toBe(204);
});

dbTest("a saved layout is measured as the limit later counts it", async () => {
	const big = (
		await createProject(alice, workspaceId, { name: "big", source: "new" })
	).json();
	const small = (
		await createProject(alice, workspaceId, { name: "small", source: "new" })
	).json();
	const layout = {
		tabs: [{ id: "tab-1", root: { type: "leaf", terminalId: crypto.randomUUID() } }],
	};
	// The other layouts leave exactly the request body's length free.
	const free = Buffer.byteLength(JSON.stringify(layout));
	await world.db
		.updateTable("projects")
		.set({ layout: JSON.stringify({ pad: "" }) })
		.where("id", "=", big.id)
		.execute();
	const total = async () =>
		Number(
			(
				await sql<{
					n: string;
				}>`select coalesce(sum(octet_length(layout::text)), 0) as n
					from projects`.execute(world.db)
			).rows[0]?.n,
		);
	const padding = MAX_LAYOUT_BYTES_PER_USER - free - (await total());
	await world.db
		.updateTable("projects")
		.set({ layout: JSON.stringify({ pad: "x".repeat(padding) }) })
		.where("id", "=", big.id)
		.execute();
	expect(await total()).toBe(MAX_LAYOUT_BYTES_PER_USER - free);

	const saved = await world.app.inject({
		method: "PUT",
		url: `/workspaces/${workspaceId}/projects/${small.id}/layout`,
		headers: { ...csrfHeaders(alice, PUBLIC_URL), "if-match": '"0"' },
		payload: layout,
	});
	// Whatever the answer, what is stored stays within the limit.
	expect([204, 413]).toContain(saved.statusCode);
	expect(await total()).toBeLessThanOrEqual(MAX_LAYOUT_BYTES_PER_USER);
});

dbTest("the listing still works when the agent is down", async () => {
	await createProject(alice, workspaceId, { name: "offline", source: "new" });
	// A port nothing listens on stands in for an agent that is not answering.
	const lonely = buildTestServer(world.db, world.mock.issuer, { AGENT_PORT: 1 });
	await lonely.listen({ port: 0, host: "127.0.0.1" });
	const jar = new CookieJar();
	await loginAs(lonely, "alice", jar);

	const listed = await lonely.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects`,
		headers: { cookie: jar.cookieHeader() },
	});
	expect(listed.statusCode).toBe(200);
	expect(listed.json().projects).toHaveLength(1);
	expect(listed.json().projects[0].isGitRepo).toBeNull();
	expect(listed.json().projects[0].missing).toBeNull();
	await lonely.close();
});

dbTest("the listing still works when the agent's reply cannot be read", async () => {
	await createProject(alice, workspaceId, { name: "garbled", source: "new" });
	const listProjects = vi
		.spyOn(AgentClient.prototype, "listProjects")
		.mockRejectedValue(new AgentCallError("AGENT_UNAVAILABLE", "bad answer"));
	const listed = await getListing();
	listProjects.mockRestore();
	expect(listed.statusCode).toBe(200);
	expect(listed.json().projects).toHaveLength(1);
	expect(listed.json().projects[0].isGitRepo).toBeNull();
});

dbTest("a listing failure that is not an agent failure is not hidden", async () => {
	const listProjects = vi
		.spyOn(AgentClient.prototype, "listProjects")
		.mockRejectedValue(new TypeError("a bug"));
	const listed = await getListing();
	listProjects.mockRestore();
	expect(listed.statusCode).toBe(500);
});

dbTest("a create whose agent answer cannot be read is a 503, not a 500", async () => {
	const realFetch = globalThis.fetch;
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
		const target = input instanceof Request ? input.url : String(input);
		if (init?.method === "POST" && target.endsWith(`:${world.agent.port}/projects`)) {
			return Promise.resolve(Response.json({ unexpected: true }));
		}
		return realFetch(input, init);
	});
	const created = await startCreate(alice, workspaceId, {
		name: "garbled",
		source: "new",
	});
	fetchSpy.mockRestore();
	expect(created.statusCode).toBe(503);
	expect(created.json().code).toBe("AGENT_UNAVAILABLE");
});

function getListing() {
	return world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects`,
		headers: { cookie: alice.cookieHeader() },
	});
}

dbTest(
	"another student and an administrator get 404 on every project route",
	async () => {
		const project = (
			await createProject(alice, workspaceId, { name: "private", source: "new" })
		).json();

		const bob = new CookieJar();
		await loginAs(world.app, "bob", bob);
		const carol = new CookieJar();
		await loginAs(world.app, "carol", carol);

		for (const jar of [bob, carol]) {
			expect((await listProjects(jar, workspaceId)).statusCode).toBe(404);
			expect(
				(await createProject(jar, workspaceId, { name: "theirs", source: "new" }))
					.statusCode,
			).toBe(404);
			const templates = await world.app.inject({
				method: "GET",
				url: `/workspaces/${workspaceId}/projects/templates`,
				headers: { cookie: jar.cookieHeader() },
			});
			expect(templates.statusCode).toBe(404);
			const patched = await world.app.inject({
				method: "PATCH",
				url: `/workspaces/${workspaceId}/projects/${project.id}`,
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { state: "archived" },
			});
			expect(patched.statusCode).toBe(404);
			expect(
				(await deleteProject(jar, workspaceId, project.id, "private")).statusCode,
			).toBe(404);
			const duplicated = await duplicateProject(jar, workspaceId, project.id, "stolen");
			expect(duplicated.statusCode).toBe(404);
			const initialized = await world.app.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/projects/${project.id}/git-init`,
				headers: csrfHeaders(jar, PUBLIC_URL),
			});
			expect(initialized.statusCode).toBe(404);
			const downloaded = await world.app.inject({
				method: "GET",
				url: `/workspaces/${workspaceId}/projects/${project.id}/download`,
				headers: { cookie: jar.cookieHeader() },
			});
			expect(downloaded.statusCode).toBe(404);
			const layout = await world.app.inject({
				method: "GET",
				url: `/workspaces/${workspaceId}/projects/${project.id}/layout`,
				headers: { cookie: jar.cookieHeader() },
			});
			expect(layout.statusCode).toBe(404);
		}
	},
);

dbTest("a project of another workspace is not a terminal's project", async () => {
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
	const bobWorkspace = await makeRunningWorkspace(bob);
	const foreign = (
		await createProject(bob, bobWorkspace, { name: "bobs", source: "new" })
	).json();

	const terminal = await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { projectId: foreign.id },
	});
	expect(terminal.statusCode).toBe(404);
	expect(terminal.json().code).toBe("PROJECT_NOT_FOUND");
});

dbTest("the terminal listing can be filtered by project", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "filtered", source: "new" })
	).json();
	await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { projectId: project.id },
	});
	await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: {},
	});

	const all = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(all.json().terminals).toHaveLength(2);

	const filtered = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/terminals?projectId=${project.id}`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(filtered.json().terminals).toHaveLength(1);
	expect(filtered.json().terminals[0].projectId).toBe(project.id);
});

dbTest("the test hooks seed and remove a directory", async () => {
	const seeded = await fetch(`http://127.0.0.1:${world.agent.port}/__test/projects`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ slug: "seeded", isGitRepo: true }),
	});
	expect(seeded.status).toBe(204);
	expect((await listProjects(alice, workspaceId)).json().projects).toHaveLength(1);

	const removed = await fetch(
		`http://127.0.0.1:${world.agent.port}/__test/projects/seeded`,
		{
			method: "DELETE",
		},
	);
	expect(removed.status).toBe(204);
	expect((await listProjects(alice, workspaceId)).json().projects[0].missing).toBe(
		true,
	);
});

dbTest("concurrent listings discover the same directory once", async () => {
	world.agent.projects.set("shared", { isGitRepo: true });

	const listings = await Promise.all([
		listProjects(alice, workspaceId),
		listProjects(alice, workspaceId),
		listProjects(alice, workspaceId),
		listProjects(alice, workspaceId),
	]);
	for (const listing of listings) {
		expect(listing.statusCode).toBe(200);
	}
	const rows = await world.db.selectFrom("projects").selectAll().execute();
	expect(rows).toHaveLength(1);
});

dbTest("a listing past the discovery cap is truncated", async () => {
	// Slugs are padded so sorting by slug and sorting as numbers agree.
	for (let index = 0; index < 250; index += 1) {
		world.agent.projects.set(`dir-${String(index).padStart(3, "0")}`, {
			isGitRepo: true,
		});
	}

	const listed = await listProjects(alice, workspaceId);
	expect(listed.statusCode).toBe(200);
	const rows = await world.db.selectFrom("projects").select("slug").execute();
	expect(rows).toHaveLength(200);
	expect(rows.map((row) => row.slug)).toContain("dir-000");
	expect(rows.map((row) => row.slug)).not.toContain("dir-249");
});

dbTest("an archived listing discovers nothing", async () => {
	world.agent.projects.set("ondisk", { isGitRepo: true });

	const listed = await listProjects(alice, workspaceId, "?state=archived");
	expect(listed.statusCode).toBe(200);
	expect(listed.json().projects).toHaveLength(0);
	expect(await world.db.selectFrom("projects").selectAll().execute()).toHaveLength(0);
});

dbTest("a second clone on the same workspace is refused", async () => {
	const first = createProject(alice, workspaceId, {
		name: "first clone",
		source: "clone",
		url: "https://example.com/slow.git",
	});
	// Let the first request reach the agent before the second arrives.
	await new Promise((resolve) => setTimeout(resolve, 50));
	const second = await createProject(alice, workspaceId, {
		name: "second clone",
		source: "clone",
		url: "https://example.com/slow.git",
	});

	expect(second.statusCode).toBe(409);
	expect(second.json().code).toBe("OPERATION_IN_PROGRESS");
	expect((await first).statusCode).toBe(201);

	// The slot is released, so the next clone goes through.
	const third = await createProject(alice, workspaceId, {
		name: "third clone",
		source: "clone",
		url: "https://example.com/slow.git",
	});
	expect(third.statusCode).toBe(201);
});

dbTest("a running workspace with no agent token answers 503", async () => {
	await world.db
		.updateTable("workspaces")
		.set({ agent_token: "" })
		.where("id", "=", workspaceId)
		.execute();

	const created = await createProject(alice, workspaceId, {
		name: "nowhere",
		source: "new",
	});
	expect(created.statusCode).toBe(503);
	expect(created.json().code).toBe("AGENT_UNAVAILABLE");
	expect(created.json().message).toBe("The workspace agent is not reachable.");
});

dbTest("delete waits for another long operation to finish", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "doomed", source: "new" })
	).json();

	const clone = createProject(alice, workspaceId, {
		name: "slow clone",
		source: "clone",
		url: "https://example.com/slow.git",
	});
	// Let the clone reach the agent and take the slot before the delete arrives.
	await new Promise((resolve) => setTimeout(resolve, 50));
	const refused = await deleteProject(alice, workspaceId, project.id, "doomed");

	expect(refused.statusCode).toBe(409);
	expect(refused.json().code).toBe("OPERATION_IN_PROGRESS");
	expect(refused.json().message).toBe(
		"Another project operation is already running on this workspace.",
	);
	expect(world.agent.projects.has("doomed")).toBe(true);
	expect((await clone).statusCode).toBe(201);

	// The slot is released, so the delete goes through.
	const deleted = await deleteProject(alice, workspaceId, project.id, "doomed");
	expect(deleted.statusCode).toBe(204);
	expect(world.agent.projects.has("doomed")).toBe(false);

	// The delete released its own slot too, so the next one is not refused.
	const second = (
		await createProject(alice, workspaceId, { name: "also doomed", source: "new" })
	).json();
	const again = await deleteProject(alice, workspaceId, second.id, "also-doomed");
	expect(again.statusCode).toBe(204);
});

dbTest("a listing with nothing new writes nothing", async () => {
	world.agent.projects.set("already-here", { isGitRepo: true });
	// The first listing adopts the directory; the second must not write again.
	expect((await listProjects(alice, workspaceId)).statusCode).toBe(200);

	const insertInto = vi.spyOn(world.db, "insertInto");
	try {
		const again = await listProjects(alice, workspaceId);
		expect(again.statusCode).toBe(200);
		expect(again.json().projects).toHaveLength(1);
		expect(insertInto).not.toHaveBeenCalled();
	} finally {
		insertInto.mockRestore();
	}
});

/** Renames a project with the database write failing after the folder moved. */
async function renameWithDbFailure(id: string, name: string) {
	const transaction = vi.spyOn(world.db, "transaction").mockImplementationOnce(
		() =>
			({
				execute: () => Promise.reject(new Error("database went away")),
			}) as never,
	);
	try {
		return await world.app.inject({
			method: "PATCH",
			url: `/workspaces/${workspaceId}/projects/${id}`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { name },
		});
	} finally {
		transaction.mockRestore();
	}
}

dbTest(
	"a rename that crashes before the row update heals on the next listing",
	async () => {
		// Created and never listed, so the row has no directory identity yet.
		const project = (
			await createProject(alice, workspaceId, { name: "draft", source: "new" })
		).json();
		const failed = await renameWithDbFailure(project.id, "Final");
		expect(failed.statusCode).toBe(500);
		expect(world.agent.projects.has("final")).toBe(true);

		const listed = (await listProjects(alice, workspaceId)).json().projects;
		expect(listed).toHaveLength(1);
		expect(listed[0].id).toBe(project.id);
		expect(listed[0].slug).toBe("final");
	},
);

dbTest(
	"a folder moved by a crashed rename is not discovered as a second project",
	async () => {
		const project = (
			await createProject(alice, workspaceId, { name: "notes", source: "new" })
		).json();
		await renameWithDbFailure(project.id, "Notes Two");

		await listProjects(alice, workspaceId);
		const listed = (await listProjects(alice, workspaceId)).json().projects;
		expect(listed.map((p: { id: string }) => p.id)).toEqual([project.id]);
		expect(listed[0].missing).toBe(false);
	},
);

dbTest(
	"a clone answers 202 at once, a repeat joins it, and a reload finds it",
	async () => {
		const payload = {
			name: "slow lab",
			source: "clone",
			url: "https://example.com/slow.git",
		};
		const started = await startCreate(alice, workspaceId, payload);
		expect(started.statusCode).toBe(202);
		const operation = started.json();
		expect(operation).toMatchObject({
			kind: "create",
			state: "running",
			project: null,
		});
		expect(started.headers["cache-control"]).toBeUndefined();

		// The same request again is the double submit of a reload: it joins.
		const repeat = await startCreate(alice, workspaceId, payload);
		expect(repeat.statusCode).toBe(202);
		expect(repeat.json().id).toBe(operation.id);
		// A different slow request still waits its turn.
		const other = await startCreate(alice, workspaceId, {
			...payload,
			name: "other lab",
		});
		expect(other.statusCode).toBe(409);
		expect(other.json().code).toBe("OPERATION_IN_PROGRESS");

		const read = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/project-operation`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(read.statusCode).toBe(200);
		expect(read.headers["cache-control"]).toBe("no-store");
		expect(read.json().operation.id).toBe(operation.id);

		const done = await waitForOperation(
			world.app,
			alice.cookieHeader(),
			workspaceId,
			operation.id,
		);
		expect(done.state).toBe("succeeded");
		expect(done.project?.slug).toBe("slow-lab");
		expect(world.agent.projects.has("slow-lab")).toBe(true);
		// Still there after it finished, for a browser that reloads late.
		const later = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/project-operation`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(later.json().operation).toMatchObject({
			id: operation.id,
			state: "succeeded",
		});
	},
);

dbTest(
	"a clone of another url under the same name does not join the running one",
	async () => {
		const payload = {
			name: "lab",
			source: "clone",
			url: "https://example.com/held-sameName.git",
		};
		const started = await startCreate(alice, workspaceId, payload);
		expect(started.statusCode).toBe(202);

		// Only a true retry joins (SPEC.md §7.3); these are different requests.
		for (const other of [
			{ ...payload, url: "https://example.com/another.git" },
			{ name: "lab", source: "template", template: "Starter" },
		]) {
			const refused = await startCreate(alice, workspaceId, other);
			expect(refused.statusCode).toBe(409);
			expect(refused.json().code).toBe("OPERATION_IN_PROGRESS");
		}

		releaseHeld("sameName");
		const done = await waitForOperation(
			world.app,
			alice.cookieHeader(),
			workspaceId,
			started.json().id,
		);
		expect(done.state).toBe("succeeded");
	},
);

dbTest(
	"a create that differs in git, naming or display name does not join the running one",
	async () => {
		const payload = {
			name: "lab",
			source: "clone",
			url: "https://example.com/held-sameFields.git",
		};
		const started = await startCreate(alice, workspaceId, payload);
		expect(started.statusCode).toBe(202);

		// Each of these changes what the project is, so none is a retry (SPEC.md §7.3).
		for (const other of [
			{ ...payload, gitInit: false },
			{ ...payload, nameFromRepository: true },
			{ ...payload, name: "LAB" },
		]) {
			const refused = await startCreate(alice, workspaceId, other);
			expect(refused.statusCode).toBe(409);
			expect(refused.json().code).toBe("OPERATION_IN_PROGRESS");
		}
		// The default gitInit is true, so spelling it out is the same request.
		const repeat = await startCreate(alice, workspaceId, {
			...payload,
			gitInit: true,
		});
		expect(repeat.statusCode).toBe(202);
		expect(repeat.json().id).toBe(started.json().id);

		releaseHeld("sameFields");
		const done = await waitForOperation(
			world.app,
			alice.cookieHeader(),
			workspaceId,
			started.json().id,
		);
		expect(done.state).toBe("succeeded");
	},
);

dbTest("a repeated duplicate joins the copy already running", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "held-dupretry", source: "new" })
	).json();
	const started = await startDuplicate(alice, workspaceId, project.id, "lab copy");
	expect(started.statusCode).toBe(202);

	// The copy's row is reserved while it runs; a retry still joins (SPEC.md §7.3).
	const repeat = await startDuplicate(alice, workspaceId, project.id, "lab copy");
	expect(repeat.statusCode).toBe(202);
	expect(repeat.json().id).toBe(started.json().id);

	releaseHeld("dupretry");
	const done = await waitForOperation(
		world.app,
		alice.cookieHeader(),
		workspaceId,
		started.json().id,
	);
	expect(done.project).toMatchObject({ slug: "lab-copy" });
});

dbTest("a clone's refusal is the operation's error, with the same text", async () => {
	const started = await startCreate(alice, workspaceId, {
		name: "broken",
		source: "clone",
		url: "https://example.com/fail.git",
	});
	expect(started.statusCode).toBe(202);
	const done = await waitForOperation(
		world.app,
		alice.cookieHeader(),
		workspaceId,
		started.json().id,
	);
	expect(done).toMatchObject({ state: "failed", project: null });
	expect(done.error?.status).toBe(400);
	expect(done.error?.code).toBe("GIT_FAILED");
});

dbTest("a new empty project still answers 201 at once", async () => {
	const created = await startCreate(alice, workspaceId, {
		name: "quick",
		source: "new",
	});
	expect(created.statusCode).toBe(201);
	expect(created.json().slug).toBe("quick");
});

dbTest("another user cannot read a workspace's operation", async () => {
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
	const read = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/project-operation`,
		headers: { cookie: bob.cookieHeader() },
	});
	expect(read.statusCode).toBe(404);
});

dbTest("a duplicate answers 202 and its operation names the source", async () => {
	const project = (
		await createProject(alice, workspaceId, { name: "orig", source: "new" })
	).json();
	const started = await startDuplicate(alice, workspaceId, project.id, "orig copy");
	expect(started.statusCode).toBe(202);
	expect(started.json()).toMatchObject({ kind: "duplicate", projectId: project.id });
	const done = await waitForOperation(
		world.app,
		alice.cookieHeader(),
		workspaceId,
		started.json().id,
	);
	expect(done.project).toMatchObject({ slug: "orig-copy", source: "new" });
});

dbTest(
	"an owner's destructive operation on a replaced directory is refused",
	async () => {
		const project = (
			await createProject(alice, workspaceId, { name: "lab", source: "new" })
		).json();
		// The listing records the directory's identity on the row.
		await listProjects(alice, workspaceId);
		// The folder is removed and a different one made under the same name.
		world.agent.projects.set("lab", { isGitRepo: false, directoryId: "replacement" });

		const base = `/workspaces/${workspaceId}/projects/${project.id}`;
		const attempts = [
			{ method: "PUT", url: `${base}/file?path=a.txt`, payload: "x", ct: "text/plain" },
			{ method: "POST", url: `${base}/git-init` },
			{ method: "PATCH", url: base, payload: { name: "Renamed" } },
			{ method: "GET", url: `${base}/download` },
			{ method: "POST", url: `${base}/move`, payload: { from: "a", to: "b" } },
		] as const;
		for (const attempt of attempts) {
			const res = await world.app.inject({
				method: attempt.method,
				url: attempt.url,
				headers: {
					...csrfHeaders(alice, PUBLIC_URL),
					...("ct" in attempt
						? { "content-type": attempt.ct, "if-none-match": "*" }
						: {}),
				},
				...("payload" in attempt ? { payload: attempt.payload } : {}),
			});
			expect(res.statusCode, attempt.url).toBe(404);
		}
		const copy = await duplicateProject(alice, workspaceId, project.id, "Lab copy");
		expect(copy.statusCode).toBe(404);
		expect(world.agent.projects.has("lab-copy")).toBe(false);
		expect(world.agent.projects.get("lab")?.isGitRepo).toBe(false);
		expect(world.agent.projects.has("renamed")).toBe(false);

		// Deleting the project removes its row and leaves the replacement alone.
		const deleted = await world.app.inject({
			method: "DELETE",
			url: base,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { slug: "lab" },
		});
		expect(deleted.statusCode).toBe(204);
		expect(world.agent.projects.get("lab")?.directoryId).toBe("replacement");
	},
);

dbTest("a row whose directory was replaced reads as missing", async () => {
	world.agent.projects.set("lab", { isGitRepo: true, directoryId: "7701" });
	const first = (await listProjects(alice, workspaceId)).json().projects[0];
	world.agent.projects.set("lab", { isGitRepo: true, directoryId: "7702" });

	const listed = (await listProjects(alice, workspaceId)).json().projects as Array<
		Record<string, unknown>
	>;
	expect(listed).toHaveLength(1);
	expect(listed[0]).toMatchObject({ id: first.id, missing: true, isGitRepo: false });

	// Once the old row is gone the replacement is discovered as a new project.
	await world.app.inject({
		method: "DELETE",
		url: `/workspaces/${workspaceId}/projects/${first.id}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { slug: "lab" },
	});
	const after = (await listProjects(alice, workspaceId)).json().projects as Array<
		Record<string, unknown>
	>;
	expect(after).toHaveLength(1);
	expect(after[0]?.id).not.toBe(first.id);
	expect(after[0]).toMatchObject({ slug: "lab", missing: false });
});

/** Set a row's stored identity to the inode alone, as rows written before the creation time joined it hold. */
async function storeLegacyIdentity(projectId: unknown, inode: string): Promise<void> {
	await world.db
		.updateTable("projects")
		.set({ directory_id: inode })
		.where("id", "=", projectId as string)
		.execute();
}

async function storedIdentity(projectId: unknown): Promise<string | null> {
	const row = await world.db
		.selectFrom("projects")
		.select("directory_id")
		.where("id", "=", projectId as string)
		.executeTakeFirstOrThrow();
	return row.directory_id;
}

dbTest(
	"an inode-only identity is upgraded at the next listing, and a replacement on the same inode then reads as missing",
	async () => {
		world.agent.projects.set("lab", { isGitRepo: true, directoryId: "7801:111" });
		const first = (await listProjects(alice, workspaceId)).json().projects[0];
		await storeLegacyIdentity(first.id, "7801");

		const upgraded = (await listProjects(alice, workspaceId)).json().projects;
		expect(upgraded[0]).toMatchObject({ id: first.id, missing: false });
		expect(await storedIdentity(first.id)).toBe("7801:111");

		// Deleted and made again: the inode comes back, the creation time does not.
		world.agent.projects.set("lab", { isGitRepo: true, directoryId: "7801:222" });
		const listed = (await listProjects(alice, workspaceId)).json().projects;
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ id: first.id, missing: true });
	},
);

dbTest("an inode-only identity on a different inode is not adopted", async () => {
	world.agent.projects.set("lab", { isGitRepo: true, directoryId: "7901:111" });
	const first = (await listProjects(alice, workspaceId)).json().projects[0];
	await storeLegacyIdentity(first.id, "790");

	const listed = (await listProjects(alice, workspaceId)).json().projects;
	expect(listed[0]).toMatchObject({ id: first.id, missing: true });
	expect(await storedIdentity(first.id)).toBe("790");
});

dbTest(
	"a project renamed in the shell before the upgrade still follows its directory",
	async () => {
		world.agent.projects.set("old-name", { isGitRepo: true, directoryId: "7951:111" });
		const first = (await listProjects(alice, workspaceId)).json().projects[0];
		await storeLegacyIdentity(first.id, "7951");

		world.agent.projects.delete("old-name");
		world.agent.projects.set("new-name", { isGitRepo: true, directoryId: "7951:111" });
		const listed = (await listProjects(alice, workspaceId)).json().projects;
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ id: first.id, slug: "new-name", missing: false });
		expect(await storedIdentity(first.id)).toBe("7951:111");
	},
);

dbTest(
	"a failed copy still reports the agent's error when removing the reserved row fails",
	async () => {
		const project = (
			await createProject(alice, workspaceId, { name: "lab", source: "new" })
		).json();
		const deletes = vi.spyOn(world.db, "deleteFrom");
		const copying = vi
			.spyOn(AgentClient.prototype, "duplicateProject")
			.mockImplementation(async () => {
				// Only the clean-up after this failure finds the database gone.
				deletes.mockImplementationOnce(
					() =>
						({
							where: () => ({
								execute: () => Promise.reject(new Error("connection lost")),
							}),
						}) as unknown as ReturnType<typeof world.db.deleteFrom>,
				);
				throw new AgentCallError("STORAGE_FULL", "no space left");
			});
		try {
			const copy = await duplicateProject(alice, workspaceId, project.id, "Lab copy");
			expect(copy.json()).toMatchObject({ code: "STORAGE_FULL" });
			expect(deletes).toHaveBeenCalled();
		} finally {
			copying.mockRestore();
			deletes.mockRestore();
		}
	},
);
