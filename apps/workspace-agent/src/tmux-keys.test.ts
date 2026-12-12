import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import { recordingTmux } from "./test-support/failing-tmux.js";
import { closeSession, createSession, respawnChatHost } from "./tmux.js";

/**
 * A student's provider key reaches only the agent's process and the session's
 * environment, never a command line: the tmux server keeps the argv of the
 * command that started it for its whole life, and any process can read argv
 * (SPEC.md §10.6, §24.8). Keys are built at run time; none is real.
 */

const run = promisify(execFile);
const haveTmux = await run("tmux", ["-V"]).then(
	() => true,
	() => false,
);
/**
 * A socket for each test, so the session with the key is what starts the
 * server. Out of workspaces tmux exits after its last session closes, and a
 * client that reaches the socket while that server is still exiting fails
 * with "server exited unexpectedly": the next test must not share it.
 */
const SOCKETS: string[] = [];
function freshServer(): { socketName: string; external: false } {
	const socketName = `portikus-keys-${process.pid}-${SOCKETS.length}`;
	SOCKETS.push(socketName);
	return { socketName, external: false };
}

let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "portikus-keys-"));
});

afterAll(async () => {
	for (const socketName of SOCKETS) {
		await run("tmux", ["-L", socketName, "kill-server"]).catch(() => undefined);
	}
	await rm(dir, { recursive: true, force: true });
});

function key(prefix: string): string {
	return `${prefix}${randomBytes(18).toString("hex")}`;
}

async function tmux(
	server: { socketName: string },
	...args: string[]
): Promise<string> {
	return (await run("tmux", ["-L", server.socketName, ...args])).stdout.trim();
}

/**
 * Stands in for the agent's Node in the chat host's command while `body`
 * runs. The real command names the built `chat/main.js`, which the source tree
 * lacks, so Node would exit within milliseconds and its environment could
 * vanish between the two reads in `environOf`. The shell keeps the command's
 * arguments in its own argv and lives until the session closes.
 */
async function withLiveChatHost<T>(body: () => Promise<T>): Promise<T> {
	const host = join(dir, "chat-host");
	await writeFile(host, "#!/bin/sh\nsleep 60\n");
	await chmod(host, 0o755);
	const node = process.execPath;
	process.execPath = host;
	try {
		return await body();
	} finally {
		process.execPath = node;
	}
}

/** Every process's command line on this machine. */
async function allArgv(): Promise<string> {
	return (await run("ps", ["-eo", "args"], { maxBuffer: 16 * 1024 * 1024 })).stdout;
}

/**
 * A process's environment once it runs `program`: read between tmux's fork
 * and the exec, it would still be the tmux server's.
 */
async function environOf(pid: string, program: string): Promise<string> {
	for (let tries = 0; tries < 100; tries++) {
		const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8");
		if (cmdline.includes(program)) {
			return (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0").join("\n");
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`${pid} never ran ${program}`);
}

test.skipIf(!haveTmux)(
	"a launch and a chat swap give the agent its key with no key in any argv",
	async () => {
		const id = "00000000-0000-4000-8000-000000009501";
		const name = `pk-${id}`;
		const server = freshServer();
		const claudeKey = key("sk-ant-test-");
		const codexKey = key("sk-test-");
		const log = join(dir, "argv.log");
		const restore = await recordingTmux(log);
		try {
			await createSession(id, dir, dir, "dark", "UTC", server, {
				command: ["sleep", "60"],
				institutionalEnv: { ANTHROPIC_API_KEY: claudeKey },
			});
			await tmux(server, "set-option", "-t", name, "remain-on-exit", "on");
			const first = await tmux(
				server,
				"display-message",
				"-p",
				"-t",
				name,
				"#{pane_pid}",
			);
			expect(await environOf(first, "sleep")).toContain(
				`ANTHROPIC_API_KEY=${claudeKey}`,
			);
			expect(
				await tmux(server, "show-environment", "-t", name, "ANTHROPIC_API_KEY"),
			).toBe(`ANTHROPIC_API_KEY=${claudeKey}`);
			expect(await allArgv()).not.toContain(claudeKey);

			await withLiveChatHost(() =>
				respawnChatHost(id, "codex", { OPENAI_API_KEY: codexKey }, server),
			);
			const second = await tmux(
				server,
				"display-message",
				"-p",
				"-t",
				name,
				"#{pane_pid}",
			);
			const environ = await environOf(second, "--agent=codex");
			expect(environ).toContain(`OPENAI_API_KEY=${codexKey}`);
			expect(environ).not.toContain(claudeKey);
			const argv = await allArgv();
			expect(argv).not.toContain(claudeKey);
			expect(argv).not.toContain(codexKey);
		} finally {
			restore();
			await closeSession(id, server).catch(() => undefined);
		}
		// Not even for the moment a tmux client runs.
		const calls = await readFile(log, "utf8");
		expect(calls).toContain("source-file -");
		expect(calls).not.toContain(claudeKey);
		expect(calls).not.toContain(codexKey);
	},
);

test.skipIf(!haveTmux)(
	"a working directory with quotes, a dollar sign and a tilde survives the trip",
	async () => {
		const id = "00000000-0000-4000-8000-000000009502";
		const server = freshServer();
		const odd = join(dir, `~it's $HOME "x" \\y`);
		await run("mkdir", ["-p", odd]);
		try {
			const made = await createSession(id, odd, dir, "dark", "UTC", server, {
				command: ["sleep", "60"],
				institutionalEnv: { OPENAI_API_KEY: key("sk-test-") },
			});
			expect(made.cwd).toBe(odd);
			// The directory the process runs in, not tmux's display of it: tmux
			// 3.4 prints a backslash before each `$` in format output.
			const pid = await tmux(
				server,
				"display-message",
				"-p",
				"-t",
				`pk-${id}`,
				"#{pane_pid}",
			);
			expect(await readlink(`/proc/${pid}/cwd`)).toBe(odd);
		} finally {
			await closeSession(id, server).catch(() => undefined);
		}
	},
);

test.skipIf(!haveTmux)(
	"a line break, which would end the command tmux reads, is refused",
	async () => {
		const id = "00000000-0000-4000-8000-000000009503";
		const server = freshServer();
		const broken = join(dir, "two\nlines");
		await run("mkdir", ["-p", broken]);
		await expect(
			createSession(id, broken, dir, "dark", "UTC", server, {
				command: ["sleep", "60"],
				institutionalEnv: { OPENAI_API_KEY: key("sk-test-") },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	},
);
