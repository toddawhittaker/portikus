import type { AddressInfo } from "node:net";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import {
	type GitDiff,
	type GitStatus,
	MAX_DIFF_REPLY_BYTES,
} from "@portikus/contracts";
import { dbTest } from "@portikus/db/testing";
import { beforeEach, expect } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * The brokered Git and search routes (SPEC.md §11.5, §12.1, §12.6). Only the
 * owner of the workspace gets through, a stopped workspace is a 409, and no
 * path leaves the control plane without being checked (SPEC.md §5.2, §24.6).
 */

const AGENT_TOKEN = "fake-agent-token";

let alice: CookieJar;
let workspaceId: string;
let projectId: string;
let slug: string;

const STATUS: GitStatus = {
	repo: true,
	branch: "main",
	detached: false,
	upstream: "origin/main",
	ahead: 1,
	behind: 0,
	conflicts: 0,
	entries: [{ path: "README.md", x: ".", y: "M", unmerged: false }],
	ignored: ["node_modules/"],
	truncated: false,
};

const DIFF: GitDiff = {
	status: "M",
	before: "old\n",
	after: "new\n",
	binary: false,
	tooLarge: false,
};

async function makeWorkspace(jar: CookieJar, running: boolean): Promise<string> {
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
			state: running ? "running" : "stopped",
			agent_address: "127.0.0.1",
			agent_token: AGENT_TOKEN,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", id)
		.execute();
	return id;
}

/** One project row, without needing a running workspace to make it. */
async function makeProject(id: string, name: string): Promise<string> {
	const row = await world.db
		.insertInto("projects")
		.values({
			workspace_id: id,
			slug: name,
			name,
			path: `/home/student/projects/${name}`,
			source: "new",
		})
		.returningAll()
		.executeTakeFirstOrThrow();
	return row.id;
}

function get(jar: CookieJar, id: string, pid: string, route: string, query = "") {
	return world.app.inject({
		method: "GET",
		url: `/workspaces/${id}/projects/${pid}/${route}${query}`,
		headers: { cookie: jar.cookieHeader() },
	});
}

const world = useApiWorld({ agent: AGENT_TOKEN });

beforeEach(async () => {
	world.agent.projects.clear();
	world.agent.files.clear();
	world.agent.git.clear();
	world.agent.search.clear();
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	workspaceId = await makeWorkspace(alice, true);
	slug = "essay";
	projectId = await makeProject(workspaceId, slug);
	world.agent.projects.set(slug, { isGitRepo: true });
	world.agent.git.set(`/${slug}`, { status: STATUS, diffs: { "README.md": DIFF } });
	world.agent.search.set(`/${slug}`, [
		{ path: "README.md", line: 3, column: 5, text: "hello", before: [], after: [] },
	]);
});

dbTest("git status comes back for the owner", async () => {
	const response = await get(alice, workspaceId, projectId, "git/status");
	expect(response.statusCode).toBe(200);
	// Ignored paths only when hidden files are shown (SPEC.md §12.1).
	expect(response.json()).toEqual({ ...STATUS, ignored: [] });

	const hidden = await get(alice, workspaceId, projectId, "git/status", "?hidden=true");
	expect(hidden.json().ignored).toEqual(["node_modules/"]);
});

dbTest("a hidden flag the contract rejects is a 400", async () => {
	const response = await get(
		alice,
		workspaceId,
		projectId,
		"git/status",
		"?hidden=yes",
	);
	expect(response.statusCode).toBe(400);
	expect(response.json().code).toBe("VALIDATION_FAILED");
});

dbTest("baseline status and diff come back for the owner", async () => {
	const object = "c".repeat(40);
	const status = await get(
		alice,
		workspaceId,
		projectId,
		"baseline-status",
		`?object=${object}`,
	);
	expect(status.statusCode).toBe(200);
	expect(status.json()).toEqual(STATUS);

	const diff = await get(
		alice,
		workspaceId,
		projectId,
		"baseline-diff",
		`?object=${object}&path=README.md`,
	);
	expect(diff.statusCode).toBe(200);
	expect(diff.json()).toEqual(DIFF);

	const missing = await get(alice, workspaceId, projectId, "baseline-status");
	expect(missing.statusCode).toBe(400);
	const escaped = await get(
		alice,
		workspaceId,
		projectId,
		"baseline-diff",
		`?object=${object}&path=../../etc/passwd`,
	);
	expect(escaped.statusCode).toBe(400);
});

dbTest("git diff comes back for the owner", async () => {
	const response = await get(
		alice,
		workspaceId,
		projectId,
		"git/diff",
		"?path=README.md",
	);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual(DIFF);
});

dbTest("a diff with both sides near the side limit still comes back", async () => {
	// Each side is within the limit, so together they pass the usual reply cap
	// of one side (SPEC.md §12.6, §24.6).
	const side = (letter: string) => `${letter.repeat(940_000)}\n`;
	const big: GitDiff = {
		status: "M",
		before: side("a"),
		after: side("b"),
		binary: false,
		tooLarge: false,
	};
	world.agent.git.set(`/${slug}`, {
		status: STATUS,
		diffs: { "package-lock.json": big },
	});
	const response = await get(
		alice,
		workspaceId,
		projectId,
		"git/diff",
		"?path=package-lock.json",
	);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual(big);
});

dbTest("a diff reply past two sides and the framing is still refused", async () => {
	const huge: GitDiff = {
		status: "M",
		before: "a".repeat(MAX_DIFF_REPLY_BYTES),
		after: "b",
		binary: false,
		tooLarge: false,
	};
	world.agent.git.set(`/${slug}`, { status: STATUS, diffs: { "huge.txt": huge } });
	const response = await get(
		alice,
		workspaceId,
		projectId,
		"git/diff",
		"?path=huge.txt",
	);
	expect(response.statusCode).toBeGreaterThanOrEqual(500);
});

dbTest("a diff of an unknown path is an empty addition", async () => {
	const response = await get(
		alice,
		workspaceId,
		projectId,
		"git/diff",
		"?path=nope.md",
	);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({
		status: "A",
		before: null,
		after: null,
		binary: false,
		tooLarge: false,
	});
});

dbTest("search comes back for the owner", async () => {
	const response = await get(alice, workspaceId, projectId, "search", "?q=hello");
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({
		matches: [
			{ path: "README.md", line: 3, column: 5, text: "hello", before: [], after: [] },
		],
		truncated: false,
	});
});

dbTest("an empty or control-character query is a 400", async () => {
	expect((await get(alice, workspaceId, projectId, "search", "?q=")).statusCode).toBe(
		400,
	);
	const control = await get(alice, workspaceId, projectId, "search", "?q=a%00b");
	expect(control.statusCode).toBe(400);
});

dbTest("a traversal path is refused before the request leaves", async () => {
	// The fake agent would have to be asked for it to have seen anything.
	const response = await get(
		alice,
		workspaceId,
		projectId,
		"git/diff",
		"?path=../../etc/passwd",
	);
	expect(response.statusCode).toBe(400);
	expect(response.json().code).toBe("VALIDATION_FAILED");
});

dbTest("another student gets a 404 on all three", async () => {
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
	const object = "a".repeat(40);
	for (const route of [
		"git/status",
		"git/diff?path=README.md",
		"search?q=hello",
		`baseline-status?object=${object}`,
		`baseline-diff?object=${object}&path=README.md`,
	]) {
		const response = await get(bob, workspaceId, projectId, route);
		expect(response.statusCode).toBe(404);
		expect(response.json().code).toBe("WORKSPACE_NOT_FOUND");
	}
});

dbTest("a stopped workspace answers 409 on all three", async () => {
	// A student has one workspace, so this is the same one, stopped.
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped", updated_at: new Date().toISOString() })
		.where("id", "=", workspaceId)
		.execute();

	const object = "a".repeat(40);
	for (const route of [
		"git/status",
		"git/diff?path=README.md",
		"search?q=hello",
		`baseline-status?object=${object}`,
		`baseline-diff?object=${object}&path=README.md`,
	]) {
		const response = await get(alice, workspaceId, projectId, route);
		expect(response.statusCode).toBe(409);
		expect(response.json().code).toBe("AGENT_UNAVAILABLE");
	}
});

dbTest(
	"a git command that takes most of the agent's budget still answers",
	async () => {
		// The agent allows GIT_TIMEOUT_MS per command, so the control plane must
		// wait at least that long rather than giving up at its own 5 s.
		const slowSlug = "slow-essay";
		const slowId = await makeProject(workspaceId, slowSlug);
		world.agent.projects.set(slowSlug, { isGitRepo: true });
		world.agent.git.set(`/${slowSlug}`, {
			status: STATUS,
			diffs: { "README.md": DIFF },
		});

		const status = await get(alice, workspaceId, slowId, "git/status");
		expect(status.statusCode).toBe(200);
		expect(status.json()).toEqual({ ...STATUS, ignored: [] });

		const diff = await get(alice, workspaceId, slowId, "git/diff", "?path=README.md");
		expect(diff.statusCode).toBe(200);
		expect(diff.json()).toEqual(DIFF);
	},
	30_000,
);

dbTest("an answer the contract rejects is a 503", async () => {
	// The agent sent something that is not a GitStatus at all.
	world.agent.git.set(`/${slug}`, {
		status: { repo: "yes" } as unknown as GitStatus,
	});
	const response = await get(alice, workspaceId, projectId, "git/status");
	expect(response.statusCode).toBe(503);
	expect(response.json().code).toBe("AGENT_UNAVAILABLE");
});

dbTest("a cancelled search cancels it at the agent too", async () => {
	const before = world.agent.searchAborted;
	const address = world.app.server.address() as AddressInfo;
	const controller = new AbortController();
	const pending = fetch(
		`http://127.0.0.1:${address.port}/workspaces/${workspaceId}/projects/${projectId}/search?q=slow`,
		{ headers: { cookie: alice.cookieHeader() }, signal: controller.signal },
	);
	// Give the request time to reach the fake agent before hanging up.
	await new Promise((resolve) => setTimeout(resolve, 200));
	controller.abort();
	await expect(pending).rejects.toThrow();

	await expect
		.poll(() => world.agent.searchAborted, { timeout: 5000 })
		.toBeGreaterThan(before);
});

dbTest("the search options reach the agent", async () => {
	const response = await get(
		alice,
		workspaceId,
		projectId,
		"search",
		"?q=hel%2Bo&regex=true&caseSensitive=true&wholeWord=false",
	);
	expect(response.statusCode).toBe(200);
	const last = await fetch(
		`http://127.0.0.1:${world.agent.port}/__test/search/last?slug=${slug}`,
	);
	expect(await last.json()).toMatchObject({
		q: "hel+o",
		regex: true,
		caseSensitive: true,
		wholeWord: false,
	});
});

dbTest("a pattern the agent refuses is a 400 the panel can name", async () => {
	const response = await get(
		alice,
		workspaceId,
		projectId,
		"search",
		"?q=(&regex=true",
	);
	expect(response.statusCode).toBe(400);
	expect(response.json()).toMatchObject({
		code: "PATTERN_INVALID",
		message: "That regular expression is not valid.",
	});
});

dbTest("a diff against a ref is relayed, and an unknown ref is a 400", async () => {
	const atRef: GitDiff = { ...DIFF, before: "older\n" };
	world.agent.git.set(`/${slug}`, {
		status: STATUS,
		diffs: { "README.md": DIFF, "v1:README.md": atRef },
	});
	const ok = await get(
		alice,
		workspaceId,
		projectId,
		"git/diff",
		"?path=README.md&ref=v1",
	);
	expect(ok.statusCode).toBe(200);
	expect(ok.json()).toEqual(atRef);

	const unknown = await get(
		alice,
		workspaceId,
		projectId,
		"git/diff",
		"?path=README.md&ref=nope",
	);
	expect(unknown.statusCode).toBe(400);
	expect(unknown.json().message).toBe("That Git ref does not name a commit.");
});

dbTest("a ref that could read as an option never leaves", async () => {
	for (const ref of ["-x", "--output=/tmp/x", "a..b", "a\nb", "x".repeat(257)]) {
		const response = await get(
			alice,
			workspaceId,
			projectId,
			"git/diff",
			`?path=README.md&ref=${encodeURIComponent(ref)}`,
		);
		expect(response.statusCode).toBe(400);
		expect(response.json()).toMatchObject({
			code: "VALIDATION_FAILED",
			message: "That Git ref is not valid.",
		});
	}
});
