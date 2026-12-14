/**
 * Stopping one of the student's processes (SPEC.md §18.3). Refusals are checked
 * against a fake `/proc`; the signals
 * against real child processes of this test.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { AgentFailure } from "./errors.js";
import {
	formatCommandLine,
	gone,
	isProtected,
	parseStatLine,
	parseStatusUids,
	protectedTree,
	readProcess,
	stopProcess,
	tmuxPidSource,
} from "./processes.js";
import { processesRoutes } from "./processes-route.js";
import { spawnLeaderlessProcess } from "./test-support/exited-processes.js";

const STUDENT = 1000;
const SELF = 4242;
const TMUX = 305;
/** One of the agent's own `tmux attach-session` clients. */
const ATTACH = 306;
let fakeProc: string;
const signals: [number, string][] = [];

function stat(
	pid: number,
	name: string,
	state: string,
	startTicks: number,
	ppid = 0,
): string {
	// Fields 3 to 22: state, ppid, then 17 fillers, then starttime.
	const after = [
		state,
		String(ppid),
		...Array.from({ length: 17 }, () => "0"),
		String(startTicks),
	];
	return `${pid} (${name}) ${after.join(" ")} 0 0\n`;
}

async function fakeProcess(
	pid: number,
	name: string,
	uid: number,
	startTicks: number,
	state = "S",
) {
	const dir = join(fakeProc, String(pid));
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "stat"), stat(pid, name, state, startTicks));
	await writeFile(
		join(dir, "status"),
		`Name:\t${name}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`,
	);
}

function fakeOptions() {
	return {
		procRoot: fakeProc,
		selfPid: SELF,
		studentUid: STUDENT,
		protectedPids: async () => new Set([TMUX, ATTACH]),
		kill: (pid: number, signal: string) => {
			signals.push([pid, signal]);
		},
		graceMs: 50,
		pollMs: 10,
	};
}

beforeAll(async () => {
	fakeProc = await mkdtemp(join(tmpdir(), "portikus-proc-"));
	await fakeProcess(1, "systemd", 0, 1);
	await fakeProcess(SELF, "node", STUDENT, 50);
	// A student's process that renamed itself; the real server is 305.
	await fakeProcess(300, "tmux: server", STUDENT, 60);
	await fakeProcess(TMUX, "tmux: server", STUDENT, 65);
	await fakeProcess(ATTACH, "tmux: client", STUDENT, 66);
	await fakeProcess(301, "sshd", 0, 70);
	await fakeProcess(302, "evil (x) y", STUDENT, 80);
	await fakeProcess(303, "defunct", STUDENT, 90, "Z");
	// Real uid is the student's, effective uid is not (a setuid program).
	await mkdir(join(fakeProc, "304"), { recursive: true });
	await writeFile(join(fakeProc, "304", "stat"), stat(304, "su", "S", 95));
	await writeFile(join(fakeProc, "304", "status"), "Name:\tsu\nUid:\t1000\t0\t0\t0\n");
});

afterAll(async () => {
	await rm(fakeProc, { recursive: true, force: true });
});

afterEach(() => {
	signals.length = 0;
});

test("the stat line is read between the first ( and the last )", () => {
	expect(parseStatLine(stat(9, "a) b (c", "R", 1234, 7))).toEqual({
		name: "a) b (c",
		state: "R",
		ppid: 7,
		session: 0,
		startTicks: 1234,
		utime: 0,
		stime: 0,
		nice: 0,
	});
	expect(parseStatLine("9 (short) S 1 2")).toBeNull();
	expect(parseStatLine("garbage")).toBeNull();
	expect(parseStatusUids("Name:\tx\nUid:\t1000\t1001\t0\t0\n")).toEqual([1000, 1001]);
	expect(parseStatusUids("Name:\tx\n")).toBeNull();
});

test("PID 1, the agent, its terminals' tmux processes and anyone else's process are protected", async () => {
	const owner = {
		selfPid: SELF,
		studentUid: STUDENT,
		protectedPids: new Set([TMUX, ATTACH]),
	};
	const protectedPids = [1, SELF, TMUX, ATTACH, 301, 304];
	for (const pid of protectedPids) {
		const facts = await readProcess(fakeProc, pid);
		expect(facts && isProtected(facts, owner), String(pid)).toBe(true);
	}
	// Protection goes by the agent's tmux PID, never by the name.
	for (const pid of [300, 302]) {
		const own = await readProcess(fakeProc, pid);
		expect(own && isProtected(own, owner), String(pid)).toBe(false);
	}
});

test("only the agent, its attach clients, tmux and its pane shells are protected", async () => {
	const root = await mkdtemp(join(tmpdir(), "portikus-tree-"));
	try {
		// [pid, ppid]: the agent 10 with an attach client 11 and a check run 13
		// whose child is 14; the tmux server 20 with pane shells 21 and 22; a
		// program 23 under a shell and its child 24; an unrelated process 30.
		const tree: [number, number][] = [
			[1, 0],
			[10, 1],
			[11, 10],
			[13, 10],
			[14, 13],
			[20, 1],
			[21, 20],
			[22, 20],
			[23, 21],
			[24, 23],
			[30, 1],
		];
		for (const [pid, ppid] of tree) {
			await mkdir(join(root, String(pid)));
			await writeFile(join(root, String(pid), "stat"), stat(pid, "x", "S", 1, ppid));
		}
		await mkdir(join(root, "self"));
		const sorted = (pids: Set<number>) => [...pids].sort((a, b) => a - b);
		expect(sorted(await protectedTree(root, 10, 20, [11]))).toEqual([
			10, 11, 20, 21, 22,
		]);
		expect(sorted(await protectedTree(root, 10, null, [11]))).toEqual([10, 11]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a process that calls itself tmux: server can be stopped", async () => {
	expect(
		await stopProcess(300, { startTicks: 60, force: false }, fakeOptions()),
	).toEqual({ pid: 300, exited: false });
	expect(signals).toEqual([[300, "SIGTERM"]]);
});

test("the tmux PID is asked for again only when that process is gone", async () => {
	let asked = 0;
	let answer: number | null = TMUX;
	const source = tmuxPidSource(fakeProc, async () => {
		asked++;
		return answer;
	});
	expect(await source()).toBe(TMUX);
	expect(await source()).toBe(TMUX);
	expect(asked).toBe(1);
	await rm(join(fakeProc, String(TMUX)), { recursive: true });
	answer = null;
	expect(await source()).toBeNull();
	expect(asked).toBe(2);
	await fakeProcess(TMUX, "tmux: server", STUDENT, 65);
});

test("a no-server answer is reused for ten seconds, except by a fresh ask", async () => {
	let asked = 0;
	let clock = 0;
	const source = tmuxPidSource(
		fakeProc,
		async () => {
			asked++;
			return null;
		},
		() => clock,
	);
	expect(await source()).toBeNull();
	clock = 9_000;
	expect(await source()).toBeNull();
	expect(asked).toBe(1);
	expect(await source(true)).toBeNull();
	expect(asked).toBe(2);
	clock = 19_500;
	expect(await source()).toBeNull();
	expect(asked).toBe(3);
});

test("a refused stop sends no signal", async () => {
	const cases: [number, number, string][] = [
		[1, 1, "PROCESS_PROTECTED"],
		[SELF, 50, "PROCESS_PROTECTED"],
		[TMUX, 65, "PROCESS_PROTECTED"],
		[ATTACH, 66, "PROCESS_PROTECTED"],
		[301, 70, "PROCESS_PROTECTED"],
		[304, 95, "PROCESS_PROTECTED"],
		[302, 81, "PROCESS_CHANGED"],
		[999, 1, "PROCESS_NOT_FOUND"],
	];
	for (const [pid, startTicks, code] of cases) {
		const error = await stopProcess(
			pid,
			{ startTicks, force: true },
			fakeOptions(),
		).catch((caught: unknown) => caught);
		expect(error, String(pid)).toBeInstanceOf(AgentFailure);
		expect((error as AgentFailure).code, String(pid)).toBe(code);
	}
	expect(signals).toEqual([]);
});

test("the start ticks are checked before the signal, not after", async () => {
	// The same PID now belongs to a process that started later.
	await expect(
		stopProcess(302, { startTicks: 79, force: false }, fakeOptions()),
	).rejects.toMatchObject({ code: "PROCESS_CHANGED" });
	expect(signals).toEqual([]);
});

test("a zombie counts as exited and is not signalled", async () => {
	expect(
		await stopProcess(303, { startTicks: 90, force: false }, fakeOptions()),
	).toEqual({
		pid: 303,
		exited: true,
	});
	expect(signals).toEqual([]);
});

test("gone: a live process is not gone, a missing one or a reused pid is", async () => {
	expect(await gone(fakeProc, 302, 80)).toBe(false);
	expect(await gone(fakeProc, 999, 80)).toBe(true);
	expect(await gone(fakeProc, 302, 79)).toBe(true);
});

test("gone: a zombie counts as gone", async () => {
	expect(await gone(fakeProc, 303, 90)).toBe(true);
});

test("gone: a stat file that cannot be read is not a missing process", async () => {
	// A directory where the file should be fails with EISDIR, not ENOENT.
	await mkdir(join(fakeProc, "399", "stat"), { recursive: true });
	expect(await gone(fakeProc, 399, 1)).toBe(false);
});

test("gone: a zombie whose other threads still run is not gone", async () => {
	const child = await spawnLeaderlessProcess();
	try {
		const pid = child.pid as number;
		const text = await readFile(`/proc/${pid}/stat`, "utf8");
		const ticks = Number(text.slice(text.lastIndexOf(")") + 2).split(" ")[19]);
		expect(await gone("/proc", pid, ticks)).toBe(false);
		// Once the last thread ends, the process is a zombie and is gone.
		child.kill("SIGKILL");
		await expect.poll(() => gone("/proc", pid, ticks), { timeout: 5000 }).toBe(true);
	} finally {
		child.kill("SIGKILL");
	}
});

test("stopProcess does not say a process whose threads still run has exited", async () => {
	const child = await spawnLeaderlessProcess();
	try {
		const pid = child.pid as number;
		const text = await readFile(`/proc/${pid}/stat`, "utf8");
		const startTicks = Number(text.slice(text.lastIndexOf(")") + 2).split(" ")[19]);
		const options = {
			...fakeOptions(),
			procRoot: "/proc",
			studentUid: process.getuid?.() as number,
			kill: () => {},
		};
		expect(await stopProcess(pid, { startTicks, force: false }, options)).toEqual({
			pid,
			exited: false,
		});
	} finally {
		child.kill("SIGKILL");
	}
});

test("a process that stays past the grace is not killed on its own", async () => {
	expect(
		await stopProcess(302, { startTicks: 80, force: false }, fakeOptions()),
	).toEqual({
		pid: 302,
		exited: false,
	});
	expect(signals).toEqual([[302, "SIGTERM"]]);
	await stopProcess(302, { startTicks: 80, force: true }, fakeOptions());
	expect(signals).toEqual([
		[302, "SIGTERM"],
		[302, "SIGKILL"],
	]);
});

/**
 * A process whose PID is reused while the protected set is read, after the
 * stop path's first check: only the start time read just before the kill
 * can catch it (SPEC.md §24).
 */
async function stopRouteWithReuse(reuse: boolean) {
	await fakeProcess(310, "server", STUDENT, 310);
	const routeApp = Fastify();
	await routeApp.register(processesRoutes, {
		...fakeOptions(),
		protectedPids: async () => {
			if (reuse) await fakeProcess(310, "stranger", STUDENT, 9999);
			return new Set([TMUX, ATTACH]);
		},
	});
	try {
		return await routeApp.inject({
			method: "POST",
			url: "/processes/310/stop",
			payload: { startTicks: 310 },
		});
	} finally {
		await routeApp.close();
	}
}

test("a stop skips the signal when the start time changed just before the kill", async () => {
	const response = await stopRouteWithReuse(true);
	expect(response.json()).toEqual({ pid: 310, exited: true });
	expect(signals).toEqual([]);
});

test("a stop sends the signal when the start time still matches just before the kill", async () => {
	const response = await stopRouteWithReuse(false);
	expect(response.json()).toEqual({ pid: 310, exited: false });
	expect(signals).toEqual([[310, "SIGTERM"]]);
});

test("command lines turn NULs into spaces and are capped", () => {
	expect(formatCommandLine("node\0server.js\0--port\x003000\0")).toBe(
		"node server.js --port 3000",
	);
	expect(formatCommandLine("")).toBeNull();
	expect(formatCommandLine(`${"a".repeat(2000)}\0`)).toHaveLength(1024);
});

// --- Real processes ---------------------------------------------------------

const children: ChildProcess[] = [];

afterAll(() => {
	for (const child of children) child.kill("SIGKILL");
});

async function startTicksOf(pid: number): Promise<number> {
	const text = await readFile(`/proc/${pid}/stat`, "utf8");
	const parsed = parseStatLine(text);
	if (!parsed) throw new Error("no stat");
	return parsed.startTicks;
}

function child(script: string): ChildProcess {
	const started = spawn("sh", ["-c", script], { stdio: "ignore" });
	children.push(started);
	return started;
}

function realOptions() {
	return {
		procRoot: "/proc",
		selfPid: process.pid,
		studentUid: process.getuid?.() ?? 0,
		protectedPids: async () => new Set<number>(),
		kill: (pid: number, signal: NodeJS.Signals) => process.kill(pid, signal),
		graceMs: 1000,
	};
}

test.skipIf(process.platform !== "linux")(
	"a student's own process is stopped",
	async () => {
		const sleeper = child("exec sleep 60");
		const pid = sleeper.pid as number;
		await new Promise((resolve) => setTimeout(resolve, 50));
		const answer = await stopProcess(
			pid,
			{ startTicks: await startTicksOf(pid), force: false },
			realOptions(),
		);
		expect(answer).toEqual({ pid, exited: true });
	},
);

test.skipIf(process.platform !== "linux")(
	"SIGTERM ignored, exited is false, then force kills it",
	async () => {
		const stubborn = child("trap '' TERM; while :; do sleep 1; done");
		const pid = stubborn.pid as number;
		await new Promise((resolve) => setTimeout(resolve, 100));
		const startTicks = await startTicksOf(pid);
		expect(await stopProcess(pid, { startTicks, force: false }, realOptions())).toEqual(
			{
				pid,
				exited: false,
			},
		);
		expect(await stopProcess(pid, { startTicks, force: true }, realOptions())).toEqual({
			pid,
			exited: true,
		});
	},
);

test.skipIf(process.platform !== "linux")(
	"the agent's own PID is refused",
	async () => {
		await expect(
			stopProcess(
				process.pid,
				{ startTicks: await startTicksOf(process.pid), force: true },
				realOptions(),
			),
		).rejects.toMatchObject({ code: "PROCESS_PROTECTED" });
	},
);

// --- The route ---------------------------------------------------------------

let app: FastifyInstance;

beforeAll(async () => {
	app = Fastify();
	await app.register(processesRoutes, fakeOptions());
});

afterAll(async () => {
	await app.close();
});

function post(pid: string, payload: unknown) {
	return app.inject({
		method: "POST",
		url: `/processes/${pid}/stop`,
		payload: payload as Record<string, unknown>,
	});
}

test("the route answers each refusal with its status", async () => {
	expect((await post("1", { startTicks: 1 })).statusCode).toBe(403);
	expect((await post("302", { startTicks: 1 })).statusCode).toBe(409);
	expect((await post("999", { startTicks: 1 })).statusCode).toBe(404);
	const ok = await post("302", { startTicks: 80, force: true });
	expect(ok.statusCode).toBe(200);
	expect(ok.json()).toEqual({ pid: 302, exited: false });
});

test("each refusal keeps its exact body", async () => {
	const protectedOne = await post("1", { startTicks: 1 });
	expect(protectedOne.json()).toEqual({
		error: { code: "PROCESS_PROTECTED", message: "this process is protected" },
	});
	const changed = await post("302", { startTicks: 1 });
	expect(changed.json()).toEqual({
		error: { code: "PROCESS_CHANGED", message: "the process id was reused" },
	});
	const missing = await post("999", { startTicks: 1 });
	expect(missing.json()).toEqual({
		error: { code: "PROCESS_NOT_FOUND", message: "no such process" },
	});
});

test("a pid that is not a positive integer is a 400", async () => {
	for (const pid of ["0", "-3", "1.5", "abc", "1e3", "99999999999"]) {
		const response = await post(pid, { startTicks: 1 });
		expect(response.statusCode, pid).toBe(400);
		expect(response.json().error.code).toBe("BAD_REQUEST");
	}
	expect((await post("302", {})).statusCode).toBe(400);
	expect((await post("302", { startTicks: -1 })).statusCode).toBe(400);
	expect((await post("302", { startTicks: 1, extra: true })).statusCode).toBe(400);
	expect(signals).toEqual([]);
});
