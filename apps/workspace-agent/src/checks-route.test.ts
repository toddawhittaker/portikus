/**
 * Project checks in the workspace agent (SPEC.md §18.1): the definitions come
 * from the project's own `.portikus/checks.json`, a run is a real command,
 * only one run of a check goes at a time, and the output kept for replay is
 * capped.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CHECK_OUTPUT_BYTES } from "@portikus/contracts";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { HIGH_WATER_BYTES, LOW_WATER_BYTES } from "./backpressure.js";
import { CheckRunner, MAX_CHECKS_FILE_BYTES, readChecksFile } from "./checks-route.js";
import { buildServer } from "./server.js";
import { userTaskCount } from "./test-support/user-tasks.js";

const TOKEN = "d".repeat(64);
const SLUG = "essay";

let app: FastifyInstance;
let homeDir: string;
let port: number;

const CHECKS = {
	checks: [
		{ id: "tests", name: "Tests", command: "echo hello" },
		{ id: "lint", name: "Lint", command: "exit 3" },
	],
};

/** A logger that writes nothing, which is all the runner needs. */
const quietLog = {
	error: () => {},
	debug: () => {},
	info: () => {},
} as unknown as FastifyBaseLogger;

async function writeChecks(contents: string): Promise<void> {
	await mkdir(join(homeDir, "projects", SLUG, ".portikus"), { recursive: true });
	await writeFile(
		join(homeDir, "projects", SLUG, ".portikus", "checks.json"),
		contents,
	);
}

function call(method: string, url: string) {
	return app.inject({
		method: method as "GET",
		url,
		headers: { authorization: `Bearer ${TOKEN}` },
	});
}

// Each test gets its own server, so a run one test starts (or leaves
// running) is never in the next test's list of runs.
beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "pk-checks-"));
	await writeFile(join(homeDir, "token"), TOKEN);
});

afterAll(async () => {
	await rm(homeDir, { recursive: true, force: true });
});

beforeEach(async () => {
	await rm(join(homeDir, "projects"), { recursive: true, force: true });
	await mkdir(join(homeDir, "projects", SLUG), { recursive: true });
	app = buildServer({
		tmuxSocketName: "portikus-test",
		tokenPath: join(homeDir, "token"),
		homeDir,
		checkMaxProcesses: (await userTaskCount()) + 2000,
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	port = (app.server.address() as { port: number }).port;
	expect(port).toBeGreaterThan(0);
});

afterEach(async () => {
	await app.close();
});

test("a project with no checks file has no checks and no error", async () => {
	const response = await call("GET", `/projects/${SLUG}/checks`);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({ checks: [], error: null, runs: [] });
});

test("a broken checks file is reported rather than thrown", async () => {
	await writeChecks("{ not json");
	const response = await call("GET", `/projects/${SLUG}/checks`);
	expect(response.statusCode).toBe(200);
	expect(response.json().checks).toEqual([]);
	expect(response.json().error).toContain("not valid JSON");
});

test("a checks file of the wrong shape is reported rather than thrown", async () => {
	await writeChecks(JSON.stringify({ checks: [{ id: "A B", name: "", command: "" }] }));
	const body = (await call("GET", `/projects/${SLUG}/checks`)).json();
	expect(body.checks).toEqual([]);
	expect(body.error).toContain("does not look like a list of checks");
});

test("a repeated id is reported rather than thrown", async () => {
	await writeChecks(
		JSON.stringify({
			checks: [
				{ id: "tests", name: "One", command: "true" },
				{ id: "tests", name: "Two", command: "true" },
			],
		}),
	);
	expect((await call("GET", `/projects/${SLUG}/checks`)).json().error).toContain(
		"more than once",
	);
});

test("a checks file that is valid is read back", async () => {
	await writeChecks(JSON.stringify(CHECKS));
	const file = await readChecksFile(homeDir, SLUG);
	expect(file).toEqual({ checks: CHECKS.checks, error: null });
});

test("checks loader rejects non-regular and oversized inputs", async () => {
	const checksPath = join(homeDir, "projects", SLUG, ".portikus", "checks.json");
	await mkdir(join(homeDir, "projects", SLUG, ".portikus"), { recursive: true });
	execFileSync("mkfifo", [checksPath]);
	const pipe = await call("GET", `/projects/${SLUG}/checks`);
	expect(pipe.statusCode).toBe(200);
	expect(pipe.json()).toMatchObject({
		checks: [],
		error: expect.stringContaining("not a regular file"),
	});

	await rm(checksPath);
	await writeChecks(" ".repeat(MAX_CHECKS_FILE_BYTES) + JSON.stringify(CHECKS));
	const big = await call("GET", `/projects/${SLUG}/checks`);
	expect(big.statusCode).toBe(200);
	expect(big.json()).toMatchObject({
		checks: [],
		error: expect.stringContaining("too large"),
	});

	// The agent still answers.
	await writeChecks(JSON.stringify(CHECKS));
	expect((await call("GET", `/projects/${SLUG}/checks`)).json().checks).toEqual(
		CHECKS.checks,
	);
});

test("a checks file that is a folder says so", async () => {
	await mkdir(join(homeDir, "projects", SLUG, ".portikus", "checks.json"), {
		recursive: true,
	});
	expect((await call("GET", `/projects/${SLUG}/checks`)).json().error).toContain(
		"is a folder",
	);
});

test("reading the checks of a project that does not exist is a 404", async () => {
	const response = await call("GET", "/projects/missing/checks");
	expect(response.statusCode).toBe(404);
	expect(response.json().error.code).toBe("PROJECT_NOT_FOUND");
});

test("a plain file under ~/projects has no checks and cannot run one", async () => {
	await writeFile(join(homeDir, "projects", "plain"), "not a folder");
	const read = await call("GET", "/projects/plain/checks");
	expect(read.statusCode).toBe(404);
	expect(read.json().error.code).toBe("PROJECT_NOT_FOUND");
	const run = await call("POST", "/projects/plain/checks/tests/runs");
	expect(run.statusCode).toBe(404);
	expect(run.json().error.code).toBe("PROJECT_NOT_FOUND");
});

test("a command that succeeds passes and one that fails carries its exit code", async () => {
	await writeChecks(JSON.stringify(CHECKS));
	const started = await call("POST", `/projects/${SLUG}/checks/tests/runs`);
	expect(started.statusCode).toBe(201);
	expect(started.json().state).toBe("running");

	await vi.waitFor(
		async () => {
			const runs = (await call("GET", `/projects/${SLUG}/checks`)).json().runs;
			expect(runs[0].state).toBe("passed");
			expect(runs[0].exitCode).toBe(0);
		},
		{ timeout: 10_000 },
	);

	await call("POST", `/projects/${SLUG}/checks/lint/runs`);
	await vi.waitFor(
		async () => {
			const runs = (await call("GET", `/projects/${SLUG}/checks`)).json().runs;
			const lint = runs.find((run: { checkId: string }) => run.checkId === "lint");
			expect(lint.state).toBe("failed");
			expect(lint.exitCode).toBe(3);
		},
		{ timeout: 10_000 },
	);
});

test("running a check that is not configured is a 404", async () => {
	await writeChecks(JSON.stringify(CHECKS));
	const response = await call("POST", `/projects/${SLUG}/checks/nope/runs`);
	expect(response.statusCode).toBe(404);
	expect(response.json().error.code).toBe("CHECK_NOT_FOUND");
});

test("a second run of the same check while one is going is a 409", async () => {
	await writeChecks(
		JSON.stringify({ checks: [{ id: "slow", name: "Slow", command: "sleep 30" }] }),
	);
	expect((await call("POST", `/projects/${SLUG}/checks/slow/runs`)).statusCode).toBe(
		201,
	);
	const second = await call("POST", `/projects/${SLUG}/checks/slow/runs`);
	expect(second.statusCode).toBe(409);
	expect(second.json().error.code).toBe("CHECK_RUNNING");

	// Stopping it lets the next run start.
	expect(
		(await call("DELETE", `/projects/${SLUG}/checks/slow/runs/current`)).statusCode,
	).toBe(204);
	await vi.waitFor(
		async () => {
			const runs = (await call("GET", `/projects/${SLUG}/checks`)).json().runs;
			expect(
				runs.find((r: { checkId: string }) => r.checkId === "slow").state,
			).not.toBe("running");
		},
		{ timeout: 10_000 },
	);
	const stopped = (await call("GET", `/projects/${SLUG}/checks`))
		.json()
		.runs.find((run: { checkId: string }) => run.checkId === "slow");
	expect(stopped.state).toBe("stopped");
	expect(stopped.exitCode).not.toBe(0);
});

test("stopping a check that is not running is a 404", async () => {
	await writeChecks(JSON.stringify(CHECKS));
	const response = await call("DELETE", `/projects/${SLUG}/checks/tests/runs/current`);
	expect(response.statusCode).toBe(404);
	expect(response.json().error.code).toBe("CHECK_NOT_RUNNING");
});

test("the buffer keeps the newest megabyte and drops the oldest bytes", async () => {
	// A fake PTY, so the buffer can be filled without really running anything.
	const handlers: { data?: (text: string) => void } = {};
	const fakePty = {
		onData: (fn: (text: string) => void) => {
			handlers.data = fn;
		},
		onExit: () => {},
		kill: () => {},
	};
	const runner = new CheckRunner(
		quietLog,
		(() => fakePty) as unknown as Parameters<typeof CheckRunner.prototype.start>[0] &
			never,
	);
	runner.start({
		slug: SLUG,
		check: { id: "noisy", name: "Noisy", command: "yes" },
		cwd: homeDir,
	});

	// The first chunk is the oldest, so it is the one that has to go.
	handlers.data?.("a".repeat(600_000));
	handlers.data?.("b".repeat(600_000));

	const frames: string[] = [];
	const socket = {
		readyState: 1,
		OPEN: 1,
		send: (text: string) => frames.push(text),
		close: () => {},
		on: () => {},
	};
	runner.attach(SLUG, "noisy", socket as never);

	const kept = frames
		.map((frame) => Buffer.from(JSON.parse(frame).data, "base64").toString("utf8"))
		.join("");
	expect(kept.length).toBe(MAX_CHECK_OUTPUT_BYTES);
	// Every "b" survived; the overflow came out of the leading "a"s.
	expect(kept.endsWith("b".repeat(600_000))).toBe(true);
	expect(kept.startsWith("a")).toBe(true);
});

test("the output socket replays what a finished run printed", async () => {
	await writeChecks(
		JSON.stringify({
			checks: [{ id: "greet", name: "Greet", command: "echo hello-from-check" }],
		}),
	);
	await call("POST", `/projects/${SLUG}/checks/greet/runs`);
	await vi.waitFor(
		async () => {
			const runs = (await call("GET", `/projects/${SLUG}/checks`)).json().runs;
			expect(runs[0].state).toBe("passed");
		},
		{ timeout: 10_000 },
	);

	const ws = new WebSocket(
		`ws://127.0.0.1:${port}/projects/${SLUG}/checks/greet/runs/current`,
		{ headers: { authorization: `Bearer ${TOKEN}` } } as unknown as string[],
	);
	const frames: Record<string, unknown>[] = [];
	ws.addEventListener("message", (event) => {
		frames.push(JSON.parse(event.data as string));
	});
	await new Promise<void>((resolve) => {
		ws.addEventListener("close", () => resolve(), { once: true });
	});

	const text = frames
		.filter((frame) => frame.type === "output")
		.map((frame) => Buffer.from(frame.data as string, "base64").toString("utf8"))
		.join("");
	expect(text).toContain("hello-from-check");
	expect(frames.at(-1)).toEqual({ type: "exit", exitCode: 0 });
});

test("the output socket of a check that never ran closes with 4404", async () => {
	await writeChecks(JSON.stringify(CHECKS));
	const ws = new WebSocket(
		`ws://127.0.0.1:${port}/projects/${SLUG}/checks/never-run/runs/current`,
		{ headers: { authorization: `Bearer ${TOKEN}` } } as unknown as string[],
	);
	const code = await new Promise<number>((resolve) => {
		ws.addEventListener("close", (event) => resolve(event.code), { once: true });
	});
	expect(code).toBe(4404);
});

test("a run ended by a Stop request is stopped, keeping the signal's exit code", () => {
	let exit: ((status: { exitCode: number; signal?: number }) => void) | undefined;
	const fakePty = {
		pid: 0,
		onData: () => {},
		onExit: (fn: typeof exit) => {
			exit = fn;
		},
		kill: () => {},
	};
	const runner = new CheckRunner(
		quietLog,
		(() => fakePty) as unknown as Parameters<typeof CheckRunner.prototype.start>[0] &
			never,
	);
	runner.start({
		slug: SLUG,
		check: { id: "slow", name: "Slow", command: "sleep 300" },
		cwd: homeDir,
	});
	runner.kill(SLUG, "slow");
	exit?.({ exitCode: 0, signal: 15 });
	expect(runner.current(SLUG, "slow")).toMatchObject({
		state: "stopped",
		exitCode: 143,
	});
});

test("a run ended by a Stop request is stopped even when the command trapped the signal and exited 143", () => {
	let exit: ((status: { exitCode: number; signal?: number }) => void) | undefined;
	const fakePty = {
		pid: 0,
		onData: () => {},
		onExit: (fn: typeof exit) => {
			exit = fn;
		},
		kill: () => {},
	};
	const runner = new CheckRunner(
		quietLog,
		(() => fakePty) as unknown as Parameters<typeof CheckRunner.prototype.start>[0] &
			never,
	);
	runner.start({
		slug: SLUG,
		check: { id: "slow", name: "Slow", command: "sleep 300" },
		cwd: homeDir,
	});
	runner.kill(SLUG, "slow");
	exit?.({ exitCode: 143 });
	expect(runner.current(SLUG, "slow")).toMatchObject({
		state: "stopped",
		exitCode: 143,
	});
});

test("a run ended by a signal is failed with the shell's 128 plus signal code when nobody asked for a Stop", () => {
	let exit: ((status: { exitCode: number; signal?: number }) => void) | undefined;
	const fakePty = {
		onData: () => {},
		onExit: (fn: typeof exit) => {
			exit = fn;
		},
		kill: () => {},
	};
	const runner = new CheckRunner(
		quietLog,
		(() => fakePty) as unknown as Parameters<typeof CheckRunner.prototype.start>[0] &
			never,
	);
	runner.start({
		slug: SLUG,
		check: { id: "slow", name: "Slow", command: "sleep 300" },
		cwd: homeDir,
	});
	// node-pty reports exit code 0 for a process a signal killed.
	exit?.({ exitCode: 0, signal: 15 });
	expect(runner.current(SLUG, "slow")).toMatchObject({
		state: "failed",
		exitCode: 143,
	});
});

test("a long-lived agent forgets its oldest finished runs", () => {
	const exits: Array<(status: { exitCode: number }) => void> = [];
	const fakePty = {
		onData: () => {},
		onExit: (fn: (status: { exitCode: number }) => void) => {
			exits.push(fn);
		},
		kill: () => {},
	};
	const runner = new CheckRunner(
		quietLog,
		(() => fakePty) as unknown as Parameters<typeof CheckRunner.prototype.start>[0] &
			never,
	);

	// Sixty checks, each run once and each finishing straight away.
	for (let index = 0; index < 60; index += 1) {
		runner.start({
			slug: SLUG,
			check: { id: `check-${index}`, name: `Check ${index}`, command: "true" },
			cwd: homeDir,
		});
		exits[index]?.({ exitCode: 0 });
	}

	const remembered = runner.runsFor(SLUG);
	expect(remembered).toHaveLength(50);
	// The oldest went, the newest stayed.
	expect(runner.current(SLUG, "check-0")).toBeUndefined();
	expect(runner.current(SLUG, "check-9")).toBeUndefined();
	expect(runner.current(SLUG, "check-10")).toBeDefined();
	expect(runner.current(SLUG, "check-59")).toBeDefined();
});

/** Whether a pid is still running (and not a zombie waiting to be reaped). */
async function running(pid: number): Promise<boolean> {
	try {
		const stat = await readFile(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
	} catch {
		return false;
	}
}

test("stopping a check stops its setsid and nohup children too", async () => {
	const pidFile = join(homeDir, "check-children");
	await writeChecks(
		JSON.stringify({
			checks: [
				{
					id: "forks",
					name: "Forks",
					command: `setsid sleep 311 & a=$!; nohup sleep 312 >/dev/null 2>&1 & echo "$a $!" > ${pidFile}; wait`,
				},
			],
		}),
	);
	await call("POST", `/projects/${SLUG}/checks/forks/runs`);
	const pids = await vi.waitFor(
		async () => {
			const text = (await readFile(pidFile, "utf8")).trim();
			expect(text).toMatch(/^\d+ \d+$/);
			return text.split(" ").map(Number);
		},
		{ timeout: 10_000 },
	);
	expect(
		(await call("DELETE", `/projects/${SLUG}/checks/forks/runs/current`)).statusCode,
	).toBe(204);
	await vi.waitFor(
		async () => {
			for (const pid of pids) expect(await running(pid)).toBe(false);
		},
		{ timeout: 10_000 },
	);
});

test("a check's output pauses under a slow watcher and resumes when it drains", async () => {
	vi.useFakeTimers();
	try {
		const handlers: { data?: (text: string) => void } = {};
		const fakePty = {
			paused: false,
			onData: (fn: (text: string) => void) => {
				handlers.data = fn;
			},
			onExit: () => {},
			kill: () => {},
			pause() {
				this.paused = true;
			},
			resume() {
				this.paused = false;
			},
		};
		const runner = new CheckRunner(
			quietLog,
			(() => fakePty) as unknown as Parameters<typeof CheckRunner.prototype.start>[0] &
				never,
		);
		runner.start({
			slug: SLUG,
			check: { id: "flood", name: "Flood", command: "yes" },
			cwd: homeDir,
		});
		const slow = {
			bufferedAmount: 0,
			readyState: 1,
			OPEN: 1,
			send: () => {},
			close: () => {},
			on: () => {},
		};
		runner.attach(SLUG, "flood", slow as never);

		handlers.data?.("x");
		expect(fakePty.paused).toBe(false);

		slow.bufferedAmount = HIGH_WATER_BYTES + 1;
		handlers.data?.("x");
		expect(fakePty.paused).toBe(true);

		// Still above the low-water mark: stays paused.
		slow.bufferedAmount = LOW_WATER_BYTES;
		await vi.advanceTimersByTimeAsync(200);
		expect(fakePty.paused).toBe(true);

		slow.bufferedAmount = 0;
		await vi.advanceTimersByTimeAsync(200);
		expect(fakePty.paused).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});

test("a check with no watchers never pauses", () => {
	let paused = false;
	const handlers: { data?: (text: string) => void } = {};
	const fakePty = {
		onData: (fn: (text: string) => void) => {
			handlers.data = fn;
		},
		onExit: () => {},
		kill: () => {},
		pause: () => {
			paused = true;
		},
	};
	const runner = new CheckRunner(
		quietLog,
		(() => fakePty) as unknown as Parameters<typeof CheckRunner.prototype.start>[0] &
			never,
	);
	runner.start({
		slug: SLUG,
		check: { id: "alone", name: "Alone", command: "yes" },
		cwd: homeDir,
	});
	handlers.data?.("x".repeat(2 * HIGH_WATER_BYTES));
	expect(paused).toBe(false);
});

test("a check starts under the terminals' process cap and a raised OOM score so it dies before the agent", () => {
	const calls: Array<{ file: string; args: string[] }> = [];
	const fakePty = { pid: 0, onData: () => {}, onExit: () => {}, kill: () => {} };
	const launcher = ((file: string, args: string[]) => {
		calls.push({ file, args });
		return fakePty;
	}) as unknown as Parameters<typeof CheckRunner.prototype.start>[0] & never;
	const runner = new CheckRunner(quietLog, launcher);
	runner.start({
		slug: SLUG,
		check: { id: "mem", name: "Mem", command: "npm test" },
		cwd: homeDir,
	});
	expect(calls).toEqual([
		{
			file: "/usr/bin/prlimit",
			args: [
				"--nproc=1700:1700",
				"--",
				"/usr/bin/choom",
				"-n",
				"500",
				"--",
				"bash",
				"-lc",
				"npm test",
			],
		},
	]);
});

test("a real check runs with oom_score_adj 500", async () => {
	// The check passes only if its own shell sees the raised score.
	await writeChecks(
		JSON.stringify({
			checks: [
				{
					id: "oom",
					name: "OOM",
					command: 'test "$(cat /proc/self/oom_score_adj)" = 500',
				},
			],
		}),
	);
	await call("POST", `/projects/${SLUG}/checks/oom/runs`);
	const oomRun = async () =>
		(await call("GET", `/projects/${SLUG}/checks`))
			.json()
			.runs.find((run: { checkId: string }) => run.checkId === "oom");
	await vi.waitFor(
		async () => {
			expect(["passed", "failed"]).toContain((await oomRun())?.state);
		},
		{ timeout: 10_000 },
	);
	expect((await oomRun()).state).toBe("passed");
});

test("a check that forks past its cap fails while the agent keeps running", async () => {
	await writeChecks(
		JSON.stringify({
			checks: [
				{
					id: "bomb",
					name: "Bomb",
					// Forks sleepers until the kernel refuses, then exits 11
					// (EAGAIN); a cap that never bites would exit 0. The loop
					// runs to the cap itself, not a fixed count, because the
					// user's other processes come and go on a busy host and
					// the room under the cap moves with them (SPEC.md 19.3).
					command: `exec python3 -c '
import os, resource, sys, time
cap = resource.getrlimit(resource.RLIMIT_NPROC)[0]
if cap == resource.RLIM_INFINITY or cap > 100000:
    sys.exit(0)
kids = []
try:
    for _ in range(cap + 1):
        pid = os.fork()
        if pid == 0:
            time.sleep(30)
            os._exit(0)
        kids.append(pid)
except BlockingIOError as error:
    print(error)
    code = 11
else:
    code = 0
for pid in kids:
    os.kill(pid, 9)
sys.exit(code)'`,
				},
			],
		}),
	);
	const tokenPath = join(homeDir, "token");
	const capped = buildServer({
		tmuxSocketName: "portikus-test-capped",
		tokenPath,
		homeDir,
		checkMaxProcesses: (await userTaskCount()) + 100,
	});
	try {
		const capCall = (method: string, url: string) =>
			capped.inject({
				method: method as "GET",
				url,
				headers: { authorization: `Bearer ${TOKEN}` },
			});
		await capCall("POST", `/projects/${SLUG}/checks/bomb/runs`);
		const bombRun = async () =>
			(await capCall("GET", `/projects/${SLUG}/checks`))
				.json()
				.runs.find((run: { checkId: string }) => run.checkId === "bomb");
		await vi.waitFor(
			async () => {
				expect(["passed", "failed"]).toContain((await bombRun())?.state);
			},
			{ timeout: 20_000 },
		);
		expect(await bombRun()).toMatchObject({ state: "failed", exitCode: 11 });
		// The agent has no such limit, so it can still start processes.
		await writeChecks(JSON.stringify(CHECKS));
		const fine = await call("POST", `/projects/${SLUG}/checks/tests/runs`);
		expect(fine.statusCode).toBeLessThan(300);
	} finally {
		await capped.close();
	}
}, 30_000);

test("the finished runs of a project are served for the control plane", async () => {
	await writeChecks(JSON.stringify(CHECKS));
	// Earlier tests share this agent and may still finish runs of their own,
	// so the run is found by its id rather than by its place in the list.
	const started = (await call("POST", `/projects/${SLUG}/checks/lint/runs`)).json();
	await vi.waitFor(
		async () => {
			const runs: { id: string }[] = (
				await call("GET", `/projects/${SLUG}/checks/finished`)
			).json().runs;
			expect(runs.find((run) => run.id === started.id)).toMatchObject({
				checkId: "lint",
				state: "failed",
				exitCode: 3,
			});
		},
		{ timeout: 10_000 },
	);
}, 15_000);

test("the finished runs can be narrowed to one check and a time", async () => {
	await writeChecks(JSON.stringify(CHECKS));
	const started = (await call("POST", `/projects/${SLUG}/checks/lint/runs`)).json();
	let endedAt = "";
	await vi.waitFor(
		async () => {
			const runs: { id: string; endedAt: string }[] = (
				await call("GET", `/projects/${SLUG}/checks/finished?checkId=lint`)
			).json().runs;
			const found = runs.find((run) => run.id === started.id);
			expect(found).toBeDefined();
			endedAt = found?.endedAt ?? "";
		},
		{ timeout: 10_000 },
	);
	const only = await call("GET", `/projects/${SLUG}/checks/finished?checkId=lint`);
	expect(
		only.json().runs.every((run: { checkId: string }) => run.checkId === "lint"),
	).toBe(true);
	const at = (
		await call("GET", `/projects/${SLUG}/checks/finished?checkId=lint&after=${endedAt}`)
	).json().runs;
	expect(at.map((run: { id: string }) => run.id)).toContain(started.id);
	const later = new Date(Date.parse(endedAt) + 1).toISOString();
	const none = (
		await call("GET", `/projects/${SLUG}/checks/finished?checkId=lint&after=${later}`)
	).json().runs;
	expect(none.map((run: { id: string }) => run.id)).not.toContain(started.id);
	expect(
		(await call("GET", `/projects/${SLUG}/checks/finished?checkId=Bad_Id`)).statusCode,
	).toBe(400);
	expect(
		(await call("GET", `/projects/${SLUG}/checks/finished?after=yesterday`)).statusCode,
	).toBe(400);
}, 15_000);

test("a real check gets no NODE_ENV from the agent's own environment", async () => {
	// The agent runs with NODE_ENV=production; a dev server a check starts
	// must not (SPEC.md §18.1). The check passes only if its shell sees none.
	vi.stubEnv("NODE_ENV", "production");
	try {
		await writeChecks(
			JSON.stringify({
				checks: [{ id: "env", name: "Env", command: "! printenv NODE_ENV" }],
			}),
		);
		await call("POST", `/projects/${SLUG}/checks/env/runs`);
		const envRun = async () =>
			(await call("GET", `/projects/${SLUG}/checks`))
				.json()
				.runs.find((run: { checkId: string }) => run.checkId === "env");
		await vi.waitFor(
			async () => {
				expect(["passed", "failed"]).toContain((await envRun())?.state);
			},
			{ timeout: 10_000 },
		);
		expect((await envRun()).state).toBe("passed");
	} finally {
		vi.unstubAllEnvs();
	}
});
