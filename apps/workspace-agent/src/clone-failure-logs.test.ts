import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildServer } from "./server.js";

const TOKEN = "c".repeat(64);

let homeDir: string;
let fakeBin: string;
let realPath: string | undefined;
let app: FastifyInstance;
let logs: ReturnType<typeof collectingLogger>;

/** A git that prints `stderr` and fails every command. */
async function fakeGit(stderr: string): Promise<void> {
	const script = join(fakeBin, "git");
	await writeFile(script, `#!/bin/sh\ncat >&2 <<'EOF'\n${stderr}\nEOF\nexit 128\n`);
	await chmod(script, 0o755);
}

beforeEach(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-clone-logs-"));
	fakeBin = await mkdtemp(join(tmpdir(), "portikus-clone-logs-bin-"));
	await mkdir(join(homeDir, "projects"));
	const tokenPath = join(homeDir, "agent.token");
	await writeFile(tokenPath, `${TOKEN}\n`, { mode: 0o600 });
	realPath = process.env.PATH;
	process.env.PATH = `${fakeBin}:${realPath}`;
	logs = collectingLogger("debug");
	app = buildServer({
		tmuxSocketName: "portikus-clone-logs",
		tokenPath,
		homeDir,
		logger: logs.logger,
	});
	await app.ready();
});

afterEach(async () => {
	process.env.PATH = realPath;
	await app.close();
	await rm(homeDir, { recursive: true, force: true });
	await rm(fakeBin, { recursive: true, force: true });
});

// Git can echo a URL or a helper's diagnostics; none of it may reach a log
// line or the reply (SPEC.md §24.8, STACK.md §15, ADR 0012).
test.each([
	[
		"the repository needs a sign-in",
		"fatal: Authentication failed for",
		"GIT_AUTH_REQUIRED",
	],
	["no repository was found", "remote: Repository not found.", "GIT_REPO_NOT_FOUND"],
	["the address is unreachable", "fatal: Could not resolve host:", "GIT_UNREACHABLE"],
	["anything else", "fatal: helper broke:", "GIT_FAILED"],
])(
	"clone failures omit sensitive diagnostics from logs: %s",
	async (_name, said, code) => {
		const marker = `private-${Math.random().toString(36).slice(2)}`;
		await fakeGit(`${said} ${marker}`);
		for (const source of ["clone", "template"]) {
			const response = await app.inject({
				method: "POST",
				url: "/projects",
				headers: { authorization: `Bearer ${TOKEN}` },
				payload: {
					slug: `p-${source}`,
					source,
					url: "https://git.example/a/repo.git",
					gitInit: true,
				},
			});
			expect(response.json().error.code).toBe(code);
			expect(response.body).not.toContain(marker);
		}
		const written = logs.lines.map((line) => JSON.stringify(line)).join("\n");
		expect(written).toContain(code);
		expect(written).not.toContain(marker);
	},
);

test("a git init failure keeps Git's text out of the reply and the logs", async () => {
	const marker = `private-${Math.random().toString(36).slice(2)}`;
	await mkdir(join(homeDir, "projects", "plain"));
	await fakeGit(`fatal: ${marker}`);
	const response = await app.inject({
		method: "POST",
		url: "/projects/plain/git-init",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.json().error.code).toBe("GIT_FAILED");
	expect(response.body).not.toContain(marker);
	expect(JSON.stringify(logs.lines)).not.toContain(marker);
});
