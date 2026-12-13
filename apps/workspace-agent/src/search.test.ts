import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import { AgentFailure } from "./errors.js";
import { searchProject } from "./search.js";
import { buildServer } from "./server.js";

const run = promisify(execFile);

const TOKEN = "a".repeat(64);

let app: FastifyInstance;
let homeDir: string;
let projectDir: string;

// skipIf is evaluated at collection time, so probe ripgrep here.
const haveRg = await (async () => {
	try {
		await run("rg", ["--version"]);
		return true;
	} catch {
		return false;
	}
})();

beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-search-"));
	projectDir = join(homeDir, "projects", "demo");
	await mkdir(projectDir, { recursive: true });
	const tokenPath = join(homeDir, "agent.token");
	await writeFile(tokenPath, `${TOKEN}\n`, { mode: 0o600 });

	await writeFile(
		join(projectDir, "main.txt"),
		["above", "call a.b( here", "below", "axb( decoy", "aXbX plain"].join("\n"),
	);
	// ripgrep only honours .gitignore inside a repository.
	await mkdir(join(projectDir, ".git"), { recursive: true });
	await writeFile(join(projectDir, ".gitignore"), "secret.txt\n");
	await writeFile(join(projectDir, "secret.txt"), "call a.b( hidden\n");

	// One file with more matching lines than a single search will return. It
	// lives in its own project: in `demo` it would race every other `needle`
	// test, because a search stops at the match limit and ripgrep's file
	// order is not fixed.
	const bulkText = Array.from({ length: 501 }, () => "needle").join("\n");
	const bulk = join(homeDir, "projects", "bulk");
	await mkdir(bulk, { recursive: true });
	await writeFile(join(bulk, "f0.txt"), `${bulkText}\n`);

	// Two matches two lines apart: line 11 is context for both.
	await writeFile(
		join(projectDir, "gap.txt"),
		[
			"l1",
			"l2",
			"l3",
			"l4",
			"l5",
			"l6",
			"l7",
			"l8",
			"l9",
			"gapterm ten",
			"eleven",
			"gapterm twelve",
		].join("\n"),
	);

	// A non-ASCII line, to show the column is a character offset.
	await writeFile(join(projectDir, "utf8.txt"), "café needle\n");

	// Two files where b.txt's context line number is a.txt's match line plus one.
	const pair = join(homeDir, "projects", "pair");
	await mkdir(pair, { recursive: true });
	await writeFile(join(pair, "a.txt"), "x\nneedle\n");
	await writeFile(join(pair, "b.txt"), "p\nq\ncontextline\nneedle\n");

	// One very long line, to show the returned text is cut to 300 characters.
	const wide = `${"x".repeat(200_000)}wideterm`;
	const oneWide = join(homeDir, "projects", "wide-one");
	await mkdir(oneWide, { recursive: true });
	await writeFile(join(oneWide, "wide.txt"), `${wide}\n`);
	const manyWide = join(homeDir, "projects", "wide-many");
	await mkdir(manyWide, { recursive: true });
	for (let file = 0; file < 12; file += 1) {
		await writeFile(join(manyWide, `w${file}.txt`), `${wide}\n`);
	}

	// A file whose name is not valid UTF-8; ripgrep reports its path as bytes.
	const badName = join(homeDir, "projects", "bad-name");
	await mkdir(badName, { recursive: true });
	await writeFile(
		Buffer.concat([
			Buffer.from(`${badName}/`),
			Buffer.from("bad\xff\xfename.txt", "latin1"),
		]),
		"needle\n",
	);

	// A root file whose name starts with two dots is still inside the project.
	const dotdot = join(homeDir, "projects", "dotdot");
	await mkdir(dotdot, { recursive: true });
	await writeFile(join(dotdot, "..notes.md"), "dotdotterm\n");

	// A symlinked directory pointing outside the project.
	const outside = join(homeDir, "outside");
	await mkdir(outside, { recursive: true });
	await writeFile(join(outside, "leak.txt"), "needle\n");
	const linked = join(homeDir, "projects", "linked");
	await mkdir(linked, { recursive: true });
	await symlink(outside, join(linked, "escape"));

	app = buildServer({ tmuxSocketName: "portikus-test", tokenPath, homeDir });
	await app.ready();
});

afterAll(async () => {
	await app.close();
	await rm(homeDir, { recursive: true, force: true });
});

test.skipIf(!haveRg)("matches the query literally, not as a regex", async () => {
	const result = await searchProject(homeDir, "demo", "a.b(", { hidden: false });
	expect(result.truncated).toBe(false);
	expect(result.matches).toHaveLength(1);
	const match = result.matches[0];
	expect(match?.path).toBe("main.txt");
	expect(match?.line).toBe(2);
	expect(match?.column).toBe(6);
	expect(match?.text).toBe("call a.b( here");
});

test.skipIf(!haveRg)("returns one line of context on each side", async () => {
	const result = await searchProject(homeDir, "demo", "a.b(", { hidden: false });
	expect(result.matches[0]?.before).toEqual(["above"]);
	expect(result.matches[0]?.after).toEqual(["below"]);
});

test.skipIf(!haveRg)("skips ignored files unless hidden is asked for", async () => {
	const plain = await searchProject(homeDir, "demo", "a.b(", { hidden: false });
	expect(plain.matches.map((match) => match.path)).toEqual(["main.txt"]);

	const withHidden = await searchProject(homeDir, "demo", "a.b(", { hidden: true });
	expect(withHidden.matches.map((match) => match.path).sort()).toEqual([
		"main.txt",
		"secret.txt",
	]);
});

test.skipIf(!haveRg)("stops at the match limit and reports truncation", async () => {
	const result = await searchProject(homeDir, "bulk", "needle", { hidden: false });
	expect(result.matches).toHaveLength(500);
	expect(result.truncated).toBe(true);
});

test.skipIf(!haveRg)("context never crosses a file boundary", async () => {
	const result = await searchProject(homeDir, "pair", "needle", { hidden: false });
	const a = result.matches.find((match) => match.path === "a.txt");
	const b = result.matches.find((match) => match.path === "b.txt");
	expect(a?.line).toBe(2);
	expect(a?.after).toEqual([]);
	expect(b?.line).toBe(4);
	expect(b?.before).toEqual(["contextline"]);
});

test.skipIf(!haveRg)("a line between two matches is context for both", async () => {
	const result = await searchProject(homeDir, "demo", "gapterm", { hidden: false });
	expect(result.matches).toHaveLength(2);
	expect(result.matches[0]?.after).toEqual(["eleven"]);
	expect(result.matches[1]?.before).toEqual(["eleven"]);
});

test.skipIf(!haveRg)("the column counts characters, not bytes", async () => {
	const result = await searchProject(homeDir, "demo", "needle", { hidden: false });
	const match = result.matches.find((hit) => hit.path === "utf8.txt");
	expect(match?.column).toBe(6);
});

test.skipIf(!haveRg)("a root file named with leading dots is searched", async () => {
	const result = await searchProject(homeDir, "dotdot", "dotdotterm", {
		hidden: true,
	});
	expect(result.matches.map((match) => match.path)).toEqual(["..notes.md"]);
});

test.skipIf(!haveRg)("aborting the signal kills ripgrep", async () => {
	const controller = new AbortController();
	let child: { killed: boolean } | undefined;
	const pending = searchProject(homeDir, "demo", "needle", {
		hidden: false,
		signal: controller.signal,
		onChild: (spawned) => {
			child = spawned;
			// Abort once the search has attached its abort listener.
			setImmediate(() => controller.abort());
		},
	});
	await pending;
	expect(child?.killed).toBe(true);
});

test.skipIf(!haveRg)("no match is an empty result, not an error", async () => {
	const result = await searchProject(homeDir, "demo", "zzz-nothing-here", {
		hidden: false,
	});
	expect(result).toEqual({ matches: [], truncated: false });
});

test.skipIf(!haveRg)("a regex too big to compile is an invalid pattern", async () => {
	await expect(
		searchProject(homeDir, "demo", String.raw`\w{1000}{1000}`, {
			hidden: false,
			regex: true,
		}),
	).rejects.toMatchObject({ code: "PATTERN_INVALID" });
});

test.skipIf(!haveRg)("an unknown project is not found", async () => {
	await expect(searchProject(homeDir, "nope", "a", { hidden: false })).rejects.toThrow(
		AgentFailure,
	);
	await expect(
		searchProject(homeDir, "nope", "a", { hidden: false }),
	).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND" });
});

test.skipIf(!haveRg)("the route returns matches", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/demo/search?q=a.b(",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(200);
	const body = response.json() as { matches: { path: string }[]; truncated: boolean };
	expect(body.matches.map((match) => match.path)).toEqual(["main.txt"]);
	expect(body.truncated).toBe(false);
});

test("the route rejects a search with no query", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/demo/search",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(400);
	expect(response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
});

test("the route reports an unknown project", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/missing/search?q=x",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(404);
	expect(response.json()).toMatchObject({ error: { code: "PROJECT_NOT_FOUND" } });
});

test("the route refuses a plain file under ~/projects", async () => {
	await writeFile(join(homeDir, "projects", "plain"), "not a folder");
	const response = await app.inject({
		method: "GET",
		url: "/projects/plain/search?q=x",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(404);
	expect(response.json()).toMatchObject({ error: { code: "PROJECT_NOT_FOUND" } });
});

test.skipIf(!haveRg)(
	"a very long matching line comes back cut to 300 characters",
	async () => {
		const result = await searchProject(homeDir, "wide-one", "wideterm", {
			hidden: false,
		});
		expect(result.matches).toHaveLength(1);
		expect(result.matches[0]?.text).toHaveLength(300);
		expect(result.truncated).toBe(false);
	},
);

test.skipIf(!haveRg)(
	"too much line text stops the search and reports truncation",
	async () => {
		const result = await searchProject(homeDir, "wide-many", "wideterm", {
			hidden: false,
		});
		expect(result.truncated).toBe(true);
		expect(result.matches.length).toBeLessThan(12);
		for (const match of result.matches) {
			expect(match.text.length).toBeLessThanOrEqual(300);
		}
	},
);

test.skipIf(!haveRg)("a file whose name is not valid UTF-8 is skipped", async () => {
	const result = await searchProject(homeDir, "bad-name", "needle", {
		hidden: false,
	});
	for (const match of result.matches) {
		expect(match.path.startsWith("..")).toBe(false);
		expect(match.path.startsWith("/")).toBe(false);
	}
});

test.skipIf(!haveRg)("a symlink out of the project is not followed", async () => {
	const result = await searchProject(homeDir, "linked", "needle", { hidden: false });
	expect(result.matches).toEqual([]);
});

test.skipIf(!haveRg)("hidden=false leaves ignored files hidden", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/demo/search?q=a.b(&hidden=false",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(200);
	const body = response.json() as { matches: { path: string }[] };
	expect(body.matches.map((match) => match.path)).toEqual(["main.txt"]);
});

test("the route rejects a hidden flag that is not true or false", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/demo/search?q=x&hidden=1",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(400);
});

test("the route rejects a query holding a control character", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/demo/search?q=%00bad",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(400);
	expect(response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
});

test("the route needs the bearer token", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/demo/search?q=x",
	});
	expect(response.statusCode).toBe(401);
});

/** A project with one readable match and one folder ripgrep cannot open. */
async function lockedProject(slug: string): Promise<string> {
	const dir = join(homeDir, "projects", slug);
	await mkdir(join(dir, "locked"), { recursive: true });
	await writeFile(join(dir, "open.txt"), "lockterm here\n");
	await writeFile(join(dir, "locked", "inside.txt"), "lockterm hidden\n");
	await chmod(join(dir, "locked"), 0o000);
	return dir;
}

test.skipIf(!haveRg)(
	"an unreadable folder in the project still returns the other matches",
	async () => {
		const dir = await lockedProject("locked-literal");
		try {
			const result = await searchProject(homeDir, "locked-literal", "lockterm", {
				hidden: false,
			});
			expect(result.matches.map((match) => match.path)).toEqual(["open.txt"]);
			const regex = await searchProject(homeDir, "locked-literal", "lock.erm", {
				hidden: false,
				regex: true,
			});
			expect(regex.matches.map((match) => match.path)).toEqual(["open.txt"]);
		} finally {
			await chmod(join(dir, "locked"), 0o755);
		}
	},
);

test.skipIf(!haveRg)(
	"no hits beside an unreadable folder is an empty result, not a failure",
	async () => {
		const dir = await lockedProject("locked-regex");
		try {
			for (const regex of [false, true]) {
				const result = await searchProject(homeDir, "locked-regex", "abs[e]nt", {
					hidden: false,
					regex,
				});
				expect(result).toEqual({ matches: [], truncated: false });
			}
			const response = await app.inject({
				method: "GET",
				url: "/projects/locked-regex/search?q=absent",
				headers: { authorization: `Bearer ${TOKEN}` },
			});
			expect(response.statusCode).toBe(200);
			expect(response.json().matches).toEqual([]);
		} finally {
			await chmod(join(dir, "locked"), 0o755);
		}
	},
);
