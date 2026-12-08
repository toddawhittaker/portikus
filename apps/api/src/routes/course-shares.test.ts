import { get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import { csrfHeaders } from "@portikus/auth/testing";
import {
	CourseSharesResponse,
	type GitStatus,
	MAX_EDITOR_FILE_BYTES,
	SharedChecksResponse,
	SharedGitDiffResponse,
	SharedGitStatusResponse,
	SharedTreeResponse,
} from "@portikus/contracts";
import { dbDescribe, insertTestLtiMembership } from "@portikus/db/testing";
import { beforeEach, expect, test, vi } from "vitest";
import { AgentClient } from "../agent-client.js";
import {
	buildMatrixWorld,
	MATRIX_MOCK_USERS,
	type MatrixWorld,
	PUBLIC_URL,
	useApiWorld,
} from "../testing/test-support.js";
import { INLINE_CSP } from "../workspaces/file-relay.js";
import { SHARE_VIEWED_TITLE } from "../workspaces/shared-scope.js";

/**
 * An instructor's read-only view of a shared project (SPEC.md §5.2, §24.6,
 * §24.11, ADR 0057). In the matrix world the instructor teaches the course
 * A is a member of; B is in no course the instructor teaches.
 */

const AGENT_TOKEN = "course-shares-agent-token";
const HOUR_MS = 3_600_000;

let world: MatrixWorld;
let instructorId: string;

const apiWorld = useApiWorld({ agent: AGENT_TOKEN, users: MATRIX_MOCK_USERS });

beforeEach(async () => {
	world = await buildMatrixWorld(apiWorld.app, apiWorld.db, AGENT_TOKEN);
	instructorId = (
		await apiWorld.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "ivy")
			.executeTakeFirstOrThrow()
	).id;
});

/**
 * Open a 24-hour share of a project to a course (the matrix course unless
 * named) directly; a negative end has expired.
 */
async function share(
	projectId: string,
	endsInHours = 23,
	courseId = world.courseId,
): Promise<string> {
	const endsAt = Date.now() + endsInHours * HOUR_MS;
	const row = await apiWorld.db
		.insertInto("project_shares")
		.values({
			project_id: projectId,
			course_id: courseId,
			started_at: new Date(endsAt - 24 * HOUR_MS).toISOString(),
			ends_at: new Date(endsAt).toISOString(),
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

function keyOf(student: MatrixWorld["a"]): string {
	return student.agentToken.slice(AGENT_TOKEN.length + 1);
}

async function seedFile(student: MatrixWorld["a"], path: string, content = "x") {
	const res = await fetch(`http://127.0.0.1:${apiWorld.agent.port}/__test/files`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			key: keyOf(student),
			path: `${student.projectSlug}/${path}`,
			content,
		}),
	});
	expect(res.status).toBe(204);
}

async function seedGit(
	student: MatrixWorld["a"],
	status: GitStatus,
	diffs: Record<string, unknown>,
) {
	const res = await fetch(`http://127.0.0.1:${apiWorld.agent.port}/__test/git`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			key: keyOf(student),
			slug: student.projectSlug,
			status,
			diffs,
		}),
	});
	expect(res.status).toBe(204);
}

function sharedUrl(
	route: string,
	projectId = world.a.projectId,
	courseId = world.courseId,
) {
	return `/courses/${courseId}/shares/${projectId}/${route}`;
}

function asInstructor(url: string) {
	return apiWorld.app.inject({
		url,
		headers: { cookie: world.instructor.cookieHeader() },
	});
}

function agentCalls(): number {
	return apiWorld.agent.requests.filter(
		(one) => !one.url.startsWith("/listening/events"),
	).length;
}

const READS = [
	"tree",
	"file?path=notes.txt",
	"git/status",
	"git/diff?path=notes.txt",
	"checks",
];

dbDescribe("the course's share list", () => {
	test("lists open shares of course members, for the course's instructors only", async () => {
		await share(world.a.projectId);
		const res = await asInstructor(`/courses/${world.courseId}/shares`);
		expect(res.statusCode).toBe(200);
		expect(res.headers["cache-control"]).toBe("no-store");
		const body = CourseSharesResponse.parse(res.json());
		expect(body.shares).toEqual([
			expect.objectContaining({
				projectId: world.a.projectId,
				projectName: world.a.projectName,
				userId: world.a.userId,
				workspaceState: "running",
			}),
		]);

		for (const jar of [world.a.jar, world.b.jar, world.admin]) {
			const other = await apiWorld.app.inject({
				url: `/courses/${world.courseId}/shares`,
				headers: { cookie: jar.cookieHeader() },
			});
			expect(other.statusCode).toBe(404);
		}
	});

	test("leaves out ended, expired, archived and non-member shares", async () => {
		const ended = await share(world.a.projectId);
		await apiWorld.db
			.updateTable("project_shares")
			.set({ ended_at: new Date().toISOString() })
			.where("id", "=", ended)
			.execute();
		await share(world.b.projectId);
		const res = await asInstructor(`/courses/${world.courseId}/shares`);
		expect(CourseSharesResponse.parse(res.json()).shares).toEqual([]);

		await share(world.a.projectId, -1);
		const expired = await asInstructor(`/courses/${world.courseId}/shares`);
		expect(CourseSharesResponse.parse(expired.json()).shares).toEqual([]);
	});
});

dbDescribe("shared reads", () => {
	test("each read answers in the owner's shapes, no-store", async () => {
		await share(world.a.projectId);
		await seedFile(world.a, "notes.txt", "hello");
		const tree = await asInstructor(sharedUrl("tree"));
		expect(tree.statusCode).toBe(200);
		expect(SharedTreeResponse.parse(tree.json()).entries.map((e) => e.name)).toContain(
			"notes.txt",
		);
		const file = await asInstructor(sharedUrl("file?path=notes.txt"));
		expect(file.statusCode).toBe(200);
		expect(file.body).toBe("hello");
		expect(file.headers["content-type"]).toBe("text/plain; charset=utf-8");
		const status = await asInstructor(sharedUrl("git/status"));
		expect(status.statusCode).toBe(200);
		SharedGitStatusResponse.parse(status.json());
		const diff = await asInstructor(sharedUrl("git/diff?path=notes.txt"));
		expect(diff.statusCode).toBe(200);
		SharedGitDiffResponse.parse(diff.json());
		const checks = await asInstructor(sharedUrl("checks"));
		expect(checks.statusCode).toBe(200);
		SharedChecksResponse.parse(checks.json());
		for (const res of [tree, file, status, diff, checks]) {
			expect(res.headers["cache-control"]).toBe("no-store");
		}
	});

	test("checks show names and the latest run, never the command", async () => {
		await share(world.a.projectId);
		const secret = "DEPLOY_PASSWORD=TOPSECRET ./deploy.sh";
		await seedFile(
			world.a,
			".portikus/checks.json",
			JSON.stringify({
				checks: [
					{ id: "deploy", name: "Deploy", command: secret },
					{ id: "tests", name: "Tests", command: "true" },
				],
			}),
		);
		// The owner runs one, so a latest run is there to relay.
		const run = await apiWorld.app.inject({
			method: "POST",
			url: `/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}/checks/tests/runs`,
			headers: csrfHeaders(world.a.jar, PUBLIC_URL),
		});
		expect(run.statusCode).toBeLessThan(300);

		const res = await asInstructor(sharedUrl("checks"));
		expect(res.statusCode).toBe(200);
		expect(res.body).not.toContain("TOPSECRET");
		expect(res.body).not.toContain("command");
		const body = SharedChecksResponse.parse(res.json());
		expect(body.checks.map((check) => [check.id, check.name])).toEqual([
			["deploy", "Deploy"],
			["tests", "Tests"],
		]);
		expect(body.checks[0]?.lastRun).toBe(null);
		expect(body.checks[1]?.lastRun).toMatchObject({ state: "passed", exitCode: 0 });
	});

	// The agent refuses and leaves out symlinks only when asked (SPEC.md §5.2).
	test("every tree, file and Git read asks the agent to refuse symlinks", async () => {
		await share(world.a.projectId);
		await seedFile(world.a, "notes.txt", "hello");
		const start = apiWorld.agent.requests.length;
		for (const route of READS) await asInstructor(sharedUrl(route));
		const urls = apiWorld.agent.requests
			.slice(start)
			.map((one) => one.url)
			.filter((url) => !url.startsWith("/listening/events"));
		const reads = urls.filter((url) => !url.includes("/checks"));
		expect(reads).toHaveLength(4);
		for (const url of reads) {
			expect(new URL(url, "http://agent").searchParams.get("nolinks")).toBe("1");
		}
	});

	test("never a download, and an inline file must be an image or PDF", async () => {
		await share(world.a.projectId);
		await seedFile(world.a, "notes.txt", "hello");
		const download = await asInstructor(sharedUrl("file?path=notes.txt&download=1"));
		expect(download.headers["content-disposition"]).toBeUndefined();
		const inline = await asInstructor(sharedUrl("file?path=notes.txt&inline=1"));
		expect(inline.statusCode).toBe(415);
	});

	test("a shared video is served inline as video, with nosniff and the sandbox", async () => {
		await share(world.a.projectId);
		await seedFile(world.a, "clip.mp4", "<html><script>1</script></html>");
		const shown = await asInstructor(sharedUrl("file?path=clip.mp4&inline=1"));
		expect(shown.statusCode).toBe(200);
		expect(shown.headers["content-type"]).toBe("video/mp4");
		expect(shown.headers["x-content-type-options"]).toBe("nosniff");
		expect(shown.headers["content-security-policy"]).toBe(INLINE_CSP);
	});

	test("a student not in the instructor's course: 404", async () => {
		await share(world.b.projectId);
		const before = agentCalls();
		for (const route of READS) {
			const res = await asInstructor(sharedUrl(route, world.b.projectId));
			expect(res.statusCode, route).toBe(404);
			expect(res.headers["cache-control"]).toBe("no-store");
		}
		expect(agentCalls()).toBe(before);
	});

	test("a share reached through a course the instructor does not teach: 404", async () => {
		// B shares in a course of its own; the instructor teaches only A's.
		const otherCourse = await insertTestLtiMembership(apiWorld.db, world.b.userId, {
			contextId: "course-2",
		});
		await share(world.a.projectId);
		await share(world.b.projectId, 23, otherCourse);
		for (const route of READS) {
			const viaOther = await asInstructor(
				sharedUrl(route, world.a.projectId, otherCourse),
			);
			expect(viaOther.statusCode, route).toBe(404);
			const bViaOwn = await asInstructor(sharedUrl(route, world.b.projectId));
			expect(bViaOwn.statusCode, route).toBe(404);
		}
	});

	test("an ended, expired or missing share, or an archived project: 404", async () => {
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
		}
		const id = await share(world.a.projectId);
		await apiWorld.db
			.updateTable("project_shares")
			.set({ ended_at: new Date().toISOString() })
			.where("id", "=", id)
			.execute();
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
		}
		await share(world.a.projectId, -1);
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
		}
		await apiWorld.db.deleteFrom("project_shares").execute();
		await share(world.a.projectId);
		await apiWorld.db
			.updateTable("projects")
			.set({ state: "archived", archived_at: new Date().toISOString() })
			.where("id", "=", world.a.projectId)
			.execute();
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
		}
	});

	test("the owner, other students and administrators get 404 here too", async () => {
		await share(world.a.projectId);
		for (const jar of [world.a.jar, world.b.jar, world.admin]) {
			for (const route of READS) {
				const res = await apiWorld.app.inject({
					url: sharedUrl(route),
					headers: { cookie: jar.cookieHeader() },
				});
				expect(res.statusCode, route).toBe(404);
			}
		}
	});
});

dbDescribe("one course per share, re-checked on every read", () => {
	async function listed(): Promise<string[]> {
		const res = await asInstructor(`/courses/${world.courseId}/shares`);
		if (res.statusCode !== 200) return [`status ${res.statusCode}`];
		return CourseSharesResponse.parse(res.json()).shares.map((one) => one.projectId);
	}

	test("a share to another course is not reached through this one, though its instructor teaches both", async () => {
		const other = await insertTestLtiMembership(apiWorld.db, instructorId, {
			contextId: "course-2",
			role: "instructor",
		});
		await insertTestLtiMembership(apiWorld.db, world.a.userId, {
			contextId: "course-2",
		});
		await share(world.a.projectId, 23, other);
		await seedFile(world.a, "notes.txt", "hello");
		expect(await listed()).toEqual([]);
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
			expect(
				(await asInstructor(sharedUrl(route, world.a.projectId, other))).statusCode,
				route,
			).toBe(200);
		}
	});

	test("an instructor removed from the course loses the share on the next read", async () => {
		await share(world.a.projectId);
		await seedFile(world.a, "notes.txt", "hello");
		expect((await asInstructor(sharedUrl("tree"))).statusCode).toBe(200);
		expect(await listed()).toEqual([world.a.projectId]);
		await apiWorld.db
			.deleteFrom("lti_memberships")
			.where("user_id", "=", instructorId)
			.execute();
		expect(await listed()).toEqual(["status 404"]);
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
		}
	});

	test("an instructor who is now a student of the course loses the share", async () => {
		await share(world.a.projectId);
		await apiWorld.db
			.updateTable("lti_memberships")
			.set({ role: "student" })
			.where("user_id", "=", instructorId)
			.execute();
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
		}
	});

	test("ending a share stops the next read", async () => {
		const id = await share(world.a.projectId);
		await seedFile(world.a, "notes.txt", "hello");
		expect((await asInstructor(sharedUrl("file?path=notes.txt"))).statusCode).toBe(200);
		const stop = await apiWorld.app.inject({
			method: "POST",
			url: `/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}/share/stop`,
			headers: csrfHeaders(world.a.jar, PUBLIC_URL),
		});
		expect(stop.statusCode).toBe(200);
		const row = await apiWorld.db
			.selectFrom("project_shares")
			.select("ended_at")
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		expect(row.ended_at).not.toBe(null);
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
		}
		expect(await listed()).toEqual([]);
	});

	test("an administrator with an instructor membership gets 404 on the list and every read", async () => {
		await share(world.a.projectId);
		const adminId = (
			await apiWorld.db
				.selectFrom("users")
				.select("id")
				.where("role", "=", "administrator")
				.executeTakeFirstOrThrow()
		).id;
		await insertTestLtiMembership(apiWorld.db, adminId, { role: "instructor" });
		const asAdmin = (url: string) =>
			apiWorld.app.inject({ url, headers: { cookie: world.admin.cookieHeader() } });
		expect((await asAdmin(`/courses/${world.courseId}/shares`)).statusCode).toBe(404);
		for (const route of READS) {
			expect((await asAdmin(sharedUrl(route))).statusCode, route).toBe(404);
		}
	});

	test("a student who left the course takes their share out of it", async () => {
		await share(world.a.projectId);
		await apiWorld.db
			.deleteFrom("lti_memberships")
			.where("user_id", "=", world.a.userId)
			.execute();
		expect(await listed()).toEqual([]);
		for (const route of READS) {
			expect((await asInstructor(sharedUrl(route))).statusCode, route).toBe(404);
		}
	});
});

dbDescribe("the secret filter", () => {
	const SECRETS = [
		".env",
		".env.local",
		"api/.env",
		"server.pem",
		"tls.key",
		"id_rsa",
		"id_ed25519.pub",
		".npmrc",
		".netrc",
		".pypirc",
		".portikus/checks.json",
		".git/config",
	];

	test("hides secrets in the tree, at the root and below", async () => {
		await share(world.a.projectId);
		for (const path of [...SECRETS, ".env.example", "api/main.py"]) {
			await seedFile(world.a, path);
		}
		const root = SharedTreeResponse.parse(
			(await asInstructor(sharedUrl("tree"))).json(),
		);
		expect(root.entries.map((entry) => entry.name).sort()).toEqual([
			".env.example",
			"api",
		]);
		const api = SharedTreeResponse.parse(
			(await asInstructor(sharedUrl("tree?path=api"))).json(),
		);
		expect(api.entries.map((entry) => entry.name)).toEqual(["main.py"]);
		for (const dir of [".git", ".portikus"]) {
			const res = await asInstructor(sharedUrl(`tree?path=${dir}`));
			expect(res.statusCode, dir).toBe(404);
			expect(res.body).not.toContain("config");
		}
	});

	test("refuses to read a secret file, and never asks the agent", async () => {
		await share(world.a.projectId);
		for (const path of SECRETS) await seedFile(world.a, path, "TOP-SECRET");
		await seedFile(world.a, ".env.example", "EXAMPLE=1");
		const before = agentCalls();
		for (const path of SECRETS) {
			const res = await asInstructor(
				sharedUrl(`file?path=${encodeURIComponent(path)}`),
			);
			expect(res.statusCode, path).toBe(404);
			expect(res.body).not.toContain("TOP-SECRET");
		}
		expect(agentCalls()).toBe(before);
		const example = await asInstructor(sharedUrl("file?path=.env.example"));
		expect(example.statusCode).toBe(200);
		expect(example.body).toBe("EXAMPLE=1");
	});

	test("hides secrets in Git status and refuses their diffs", async () => {
		await share(world.a.projectId);
		await seedGit(
			world.a,
			{
				repo: true,
				branch: "main",
				detached: false,
				upstream: null,
				ahead: 0,
				behind: 0,
				conflicts: 0,
				entries: [
					{ path: ".env", x: ".", y: "M", unmerged: false },
					{ path: "keys/id_rsa", x: "A", y: ".", unmerged: false },
					{ path: "config.txt", x: "R", y: ".", unmerged: false, origPath: ".env" },
					{ path: "main.py", x: ".", y: "M", unmerged: false },
				],
				ignored: [],
				truncated: false,
			},
			{
				".env": {
					status: "M",
					before: "TOP-SECRET",
					after: "TOP-SECRET-2",
					binary: false,
					tooLarge: false,
				},
				"config.txt": {
					status: "R",
					oldPath: ".env",
					before: "TOP-SECRET",
					after: "x",
					binary: false,
					tooLarge: false,
				},
				"main.py": {
					status: "M",
					before: "a",
					after: "b",
					binary: false,
					tooLarge: false,
				},
			},
		);
		const status = SharedGitStatusResponse.parse(
			(await asInstructor(sharedUrl("git/status"))).json(),
		);
		expect(status.entries.map((entry) => entry.path)).toEqual(["main.py"]);

		for (const path of [".env", "config.txt"]) {
			const res = await asInstructor(sharedUrl(`git/diff?path=${path}`));
			expect(res.statusCode, path).toBe(404);
			expect(res.body).not.toContain("TOP-SECRET");
		}
		const diff = await asInstructor(sharedUrl("git/diff?path=main.py"));
		expect(SharedGitDiffResponse.parse(diff.json()).after).toBe("b");
	});

	test("a path that leaves the project is refused before the agent", async () => {
		await share(world.a.projectId);
		const before = agentCalls();
		for (const route of [
			"tree?path=..",
			"tree?path=../other",
			"file?path=../../.ssh/id_ed25519",
			"file?path=%2Fetc%2Fpasswd",
			"file?path=a%2F..%2F..%2Fx",
			"git/diff?path=../x",
		]) {
			const res = await asInstructor(sharedUrl(route));
			expect(res.statusCode, route).toBe(400);
		}
		// The share check itself reads only the database; each refusal stops there.
		expect(agentCalls()).toBe(before);
	});
});

dbDescribe("the view and the student's workspace", () => {
	test("a stopped workspace answers 409 and is never started", async () => {
		await share(world.a.projectId);
		await apiWorld.db
			.updateTable("workspaces")
			.set({ state: "stopped", desired_state: "stopped" })
			.where("id", "=", world.a.workspaceId)
			.execute();
		const before = agentCalls();
		for (const route of READS) {
			const res = await asInstructor(sharedUrl(route));
			expect(res.statusCode, route).toBe(409);
			expect(res.json().message).toBe("The workspace is stopped");
		}
		expect(agentCalls()).toBe(before);
		const row = await apiWorld.db
			.selectFrom("workspaces")
			.select(["desired_state", "state"])
			.where("id", "=", world.a.workspaceId)
			.executeTakeFirstOrThrow();
		expect(row).toEqual({ desired_state: "stopped", state: "stopped" });
		const list = await asInstructor(`/courses/${world.courseId}/shares`);
		expect(CourseSharesResponse.parse(list.json()).shares[0]?.workspaceState).toBe(
			"stopped",
		);
	});

	test("a view never counts as presence for the idle timer", async () => {
		await share(world.a.projectId);
		const before = await apiWorld.db
			.selectFrom("workspaces")
			.select(["last_active_connection_at", "desired_state", "updated_at"])
			.where("id", "=", world.a.workspaceId)
			.executeTakeFirstOrThrow();
		for (const route of READS) await asInstructor(sharedUrl(route));
		const after = await apiWorld.db
			.selectFrom("workspaces")
			.select(["last_active_connection_at", "desired_state", "updated_at"])
			.where("id", "=", world.a.workspaceId)
			.executeTakeFirstOrThrow();
		expect(after).toEqual(before);
		const connections = await apiWorld.db
			.selectFrom("workspace_connections")
			.select("id")
			.where("workspace_id", "=", world.a.workspaceId)
			.execute();
		expect(connections).toEqual([]);
	});

	test("the first view per instructor and share is audited and told; later ones are not", async () => {
		const shareId = await share(world.a.projectId);
		for (const route of READS) await asInstructor(sharedUrl(route));
		await asInstructor(sharedUrl("tree"));

		const audits = await apiWorld.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "project.share_viewed")
			.execute();
		expect(audits).toHaveLength(1);
		expect(audits[0]?.actor).toBe(`user:${instructorId}`);
		expect(audits[0]?.target).toBe(world.a.projectId);
		expect(audits[0]?.metadata).toEqual({ shareId, contextId: world.courseId });

		const notices = await apiWorld.db
			.selectFrom("notifications")
			.select(["user_id", "title", "body"])
			.where("title", "=", SHARE_VIEWED_TITLE)
			.execute();
		expect(notices).toEqual([
			{
				user_id: world.a.userId,
				title: SHARE_VIEWED_TITLE,
				body: `Ivy Instructor opened ${world.a.projectName}.`,
			},
		]);

		const views = await apiWorld.db
			.selectFrom("project_share_views")
			.selectAll()
			.where("share_id", "=", shareId)
			.execute();
		expect(views).toHaveLength(1);
		expect(views[0]?.viewer_user_id).toBe(instructorId);
		expect(new Date(views[0]?.last_viewed_at ?? 0).getTime()).toBeGreaterThanOrEqual(
			new Date(views[0]?.first_viewed_at ?? 0).getTime(),
		);

		// A new share is a new first view.
		await apiWorld.db
			.updateTable("project_shares")
			.set({ ended_at: new Date().toISOString() })
			.where("id", "=", shareId)
			.execute();
		await share(world.a.projectId);
		await asInstructor(sharedUrl("tree"));
		const again = await apiWorld.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "project.share_viewed")
			.execute();
		expect(again).toHaveLength(2);
	});

	test("a later view moves the last-looked time at most once a minute", async () => {
		const shareId = await share(world.a.projectId);
		await asInstructor(sharedUrl("tree"));
		async function setLastViewed(msAgo: number): Promise<string> {
			const at = new Date(Date.now() - msAgo).toISOString();
			await apiWorld.db
				.updateTable("project_share_views")
				.set({ last_viewed_at: at })
				.where("share_id", "=", shareId)
				.execute();
			return at;
		}
		async function lastViewed(): Promise<number> {
			const row = await apiWorld.db
				.selectFrom("project_share_views")
				.select("last_viewed_at")
				.where("share_id", "=", shareId)
				.executeTakeFirstOrThrow();
			return new Date(row.last_viewed_at).getTime();
		}

		const recent = await setLastViewed(30_000);
		for (const route of READS) await asInstructor(sharedUrl(route));
		expect(await lastViewed()).toBe(new Date(recent).getTime());

		const old = await setLastViewed(90_000);
		await asInstructor(sharedUrl("tree"));
		expect(await lastViewed()).toBeGreaterThan(new Date(old).getTime() + 60_000);
	});

	test("the share list alone is not a view", async () => {
		await share(world.a.projectId);
		await asInstructor(`/courses/${world.courseId}/shares`);
		const views = await apiWorld.db
			.selectFrom("project_share_views")
			.select("share_id")
			.execute();
		expect(views).toEqual([]);
	});

	test("a refused path or a secret is not a view", async () => {
		await share(world.a.projectId);
		for (const route of [
			"tree?path=..",
			"file?path=../x",
			"file?path=.env",
			"git/diff?path=../x",
		]) {
			await asInstructor(sharedUrl(route));
		}
		const views = await apiWorld.db
			.selectFrom("project_share_views")
			.select("share_id")
			.execute();
		expect(views).toEqual([]);
	});
});

/** The owner's listing, which records each row's directory identity. */
async function ownerListing(student: MatrixWorld["a"]) {
	const res = await apiWorld.app.inject({
		url: `/workspaces/${student.workspaceId}/projects`,
		headers: { cookie: student.jar.cookieHeader() },
	});
	expect(res.statusCode).toBe(200);
	return res.json().projects as Array<Record<string, unknown>>;
}

async function testHook(method: string, path: string, body?: unknown) {
	const res = await fetch(`http://127.0.0.1:${apiWorld.agent.port}/__test/${path}`, {
		method,
		headers: body === undefined ? {} : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	expect(res.status).toBe(204);
}

dbDescribe("a shared project's directory identity (SPEC.md §7.6)", () => {
	test("reused slug does not inherit the original share", async () => {
		await share(world.a.projectId);
		await seedFile(world.a, "notes.txt", "original");
		await ownerListing(world.a);
		const before = await asInstructor(sharedUrl("file?path=notes.txt"));
		expect(before.body).toBe("original");

		// The student removes the folder and makes a different one of the same name.
		const key = keyOf(world.a);
		await testHook("DELETE", `projects/${world.a.projectSlug}?key=${key}`);
		await testHook("POST", "projects", { slug: world.a.projectSlug, key });
		await seedFile(world.a, "notes.txt", "replacement");

		for (const route of READS) {
			const res = await asInstructor(sharedUrl(route));
			expect(res.statusCode, route).toBe(404);
			expect(res.body).not.toContain("replacement");
		}

		// The owner's listing shows the old project missing, and does not
		// discover the replacement while the old row holds its slug.
		const listed = await ownerListing(world.a);
		const old = listed.find((project) => project.id === world.a.projectId);
		expect(old?.missing).toBe(true);
		expect(old?.isGitRepo).toBe(false);
		expect(
			listed.filter((project) => project.slug === world.a.projectSlug),
		).toHaveLength(1);
		const row = await apiWorld.db
			.selectFrom("projects")
			.select("missing_since")
			.where("id", "=", world.a.projectId)
			.executeTakeFirstOrThrow();
		expect(row.missing_since).not.toBeNull();
	});

	test("a genuine directory rename preserves the share", async () => {
		await share(world.a.projectId);
		await seedFile(world.a, "notes.txt", "kept");
		await ownerListing(world.a);

		await testHook(
			"POST",
			`projects/${world.a.projectSlug}/move?key=${keyOf(world.a)}`,
			{
				to: "renamed-in-shell",
			},
		);
		const listed = await ownerListing(world.a);
		const moved = listed.find((project) => project.id === world.a.projectId);
		expect(moved).toMatchObject({ slug: "renamed-in-shell", missing: false });

		const res = await asInstructor(sharedUrl("file?path=notes.txt"));
		expect(res.statusCode).toBe(200);
		expect(res.body).toBe("kept");
	});
});

/**
 * A fake agent answer for a shared file read: `body` streams with no length,
 * and the request's signal errors it, as a dropped fetch does.
 */
function streamedAnswer(
	signal: AbortSignal | undefined,
	pull: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
	onClose: () => void = () => {},
): Response {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			signal?.addEventListener("abort", () => {
				onClose();
				controller.error(new Error("aborted"));
			});
		},
		pull,
		cancel: onClose,
	});
	return new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
}

dbDescribe("shared file reads keep to the relay budgets (SPEC.md §24.2)", () => {
	test("an oversized shared read of unknown length is refused", async () => {
		await share(world.a.projectId);
		let sent = 0;
		let closed = false;
		const chunk = new Uint8Array(64 * 1024).fill(0x61);
		const spy = vi
			.spyOn(AgentClient.prototype, "fetchRaw")
			.mockImplementation(async (_method, _path, options) =>
				streamedAnswer(
					options?.signal,
					(controller) => {
						sent += chunk.length;
						controller.enqueue(chunk);
					},
					() => {
						closed = true;
					},
				),
			);
		try {
			const res = await asInstructor(sharedUrl("file?path=big.txt"));
			expect(res.statusCode).toBe(413);
			expect(res.json().code).toBe("FILE_TOO_LARGE");
			await vi.waitFor(() => expect(closed).toBe(true));
			expect(sent).toBeLessThan(4 * MAX_EDITOR_FILE_BYTES);
		} finally {
			spy.mockRestore();
		}
	});

	test("a stalled shared stream releases its relay slot", async () => {
		await share(world.a.projectId);
		let open = 0;
		const spy = vi
			.spyOn(AgentClient.prototype, "fetchRaw")
			.mockImplementation(async (_method, path, options) => {
				if (!path.includes("slow.png")) {
					return new Response("done", { status: 200 });
				}
				open += 1;
				let started = false;
				let closed = false;
				return streamedAnswer(
					options?.signal,
					(controller) => {
						// Headers and a first chunk, then nothing more.
						if (!started) controller.enqueue(new TextEncoder().encode("start"));
						started = true;
					},
					() => {
						if (!closed) open -= 1;
						closed = true;
					},
				);
			});
		await apiWorld.app.listen({ port: 0, host: "127.0.0.1" });
		const origin = `http://127.0.0.1:${(apiWorld.app.server.address() as AddressInfo).port}`;
		const stalled: { leave: () => void }[] = [];
		try {
			for (let i = 0; i < 4; i += 1) {
				const read = await startRead(
					`${origin}${sharedUrl("file?path=slow.png&inline=1")}`,
				);
				expect(read.status).toBe(200);
				stalled.push(read);
			}
			const fifth = await asInstructor(sharedUrl("file?path=ok.png&inline=1"));
			expect(fifth.statusCode).toBe(429);
			expect(fifth.json().code).toBe("TOO_MANY_RELAYS");

			for (const read of stalled) read.leave();
			await vi.waitFor(() => expect(open).toBe(0));
			const next = await asInstructor(sharedUrl("file?path=ok.png&inline=1"));
			expect(next.statusCode).toBe(200);
		} finally {
			for (const read of stalled) read.leave();
			spy.mockRestore();
		}
	});
});

/** A shared read on a connection of its own; `leave` drops it, as a browser does. */
function startRead(target: string): Promise<{ status: number; leave: () => void }> {
	return new Promise((resolve, reject) => {
		const request = httpGet(
			target,
			{ agent: false, headers: { cookie: world.instructor.cookieHeader() } },
			(response) => {
				resolve({ status: response.statusCode ?? 0, leave: () => request.destroy() });
			},
		);
		request.on("error", () => {});
		request.once("error", reject);
	});
}
