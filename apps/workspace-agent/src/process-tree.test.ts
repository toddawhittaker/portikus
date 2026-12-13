/**
 * Which processes a tree stop reaches (SPEC.md §9.7, §18.1): the root, its
 * descendants, its session when it leads one, and never the agent itself.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	collectProcessTree,
	killProcessTree,
	processesWithEnv,
	readStartTime,
	stopProcesses,
} from "./process-tree.js";
import {
	spawnLeaderlessProcess,
	spawnZombie,
} from "./test-support/exited-processes.js";

test("a root that does not lead a session never pulls in the agent's session", async () => {
	// A plain child shares this process's session; only it is collected.
	const child = spawn("sleep", ["30"]);
	try {
		const tree = await collectProcessTree(child.pid as number);
		expect(tree.map((entry) => entry.pid)).toEqual([child.pid]);
	} finally {
		child.kill("SIGKILL");
	}
});

test("the agent itself is never part of a tree", async () => {
	const tree = await collectProcessTree(process.pid);
	expect(tree.map((entry) => entry.pid)).not.toContain(process.pid);
});

test("a name holding spaces and brackets does not shift the fields", async () => {
	// The parser must find the last `)`, or the parent link would be misread.
	const root = await mkdtemp(join(tmpdir(), "portikus-tree-"));
	try {
		const write = async (pid: number, name: string, ppid: number, start: number) => {
			await mkdir(join(root, String(pid)), { recursive: true });
			await writeFile(
				join(root, String(pid), "stat"),
				`${pid} (${name}) S ${ppid} 0 0 ${Array(15).fill("0").join(" ")} ${start} 0 0\n`,
			);
		};
		await write(500, "a) b (c", 1, 77);
		await write(501, "child", 500, 78);
		const tree = await collectProcessTree(500, "77", root);
		expect(tree).toEqual([
			{ pid: 500, startTime: "77" },
			{ pid: 501, startTime: "78" },
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a missing root is an empty tree", async () => {
	expect(await collectProcessTree(2 ** 22 + 1)).toEqual([]);
});

test("a process that ignores SIGTERM gets SIGKILL after the grace period", async () => {
	const stubborn = spawn("bash", ["-c", "trap '' TERM; sleep 30 & wait"], {
		detached: true,
	});
	await new Promise((resolve) => setTimeout(resolve, 200));
	const exited = new Promise((resolve) => stubborn.on("exit", resolve));
	await killProcessTree(stubborn.pid as number, undefined, 300);
	await expect(exited).resolves.toBeDefined();
});

test("a root whose start time does not match is left alone", async () => {
	const child = spawn("sleep", ["30"]);
	try {
		const pid = child.pid as number;
		const start = await readStartTime(pid);
		expect(start).not.toBeNull();
		expect(await collectProcessTree(pid, "1")).toEqual([]);
		expect((await collectProcessTree(pid, start as string)).map((e) => e.pid)).toEqual([
			pid,
		]);
	} finally {
		child.kill("SIGKILL");
	}
});

// The start time read just before each kill is the guard against a reused PID.
test("a tree stop skips a process whose start time no longer matches, and signals one that does", async () => {
	const child = spawn("sleep", ["30"]);
	try {
		const pid = child.pid as number;
		const start = (await readStartTime(pid)) as string;
		await stopProcesses([{ pid, startTime: String(Number(start) + 1) }], 0);
		expect(await readStartTime(pid)).toBe(start);
		const exited = new Promise((resolve) => child.on("exit", resolve));
		await stopProcesses([{ pid, startTime: start }], 0);
		await expect(exited).resolves.toBeDefined();
	} finally {
		child.kill("SIGKILL");
	}
});

test("a zombie counts as gone, so no SIGKILL waits on it", async () => {
	const { parent, zombie } = await spawnZombie();
	try {
		const started = Date.now();
		await stopProcesses(
			[{ pid: zombie, startTime: (await readStartTime(zombie)) as string }],
			2000,
		);
		expect(Date.now() - started).toBeLessThan(1000);
	} finally {
		parent.kill("SIGKILL");
	}
});

test("a process whose main thread exited but whose threads run is still stopped", async () => {
	const child = await spawnLeaderlessProcess();
	try {
		const exited = new Promise((resolve) => child.on("exit", resolve));
		await killProcessTree(child.pid as number, undefined, 500);
		await expect(exited).resolves.toBeDefined();
	} finally {
		child.kill("SIGKILL");
	}
});

test("a process that joins the session during the grace period is killed too", async () => {
	// The leader ignores SIGTERM and starts a new member only after it.
	const pidFile = join(tmpdir(), `late-${process.pid}-${Date.now()}`);
	const leader = spawn(
		"bash",
		[
			"-c",
			`trap 'nohup sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}' TERM; while :; do sleep 0.05; done`,
		],
		{ detached: true },
	);
	try {
		await new Promise((resolve) => setTimeout(resolve, 200));
		await killProcessTree(leader.pid as number, undefined, 500);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const late = Number.parseInt(await readFile(pidFile, "utf8"), 10);
		expect(late).toBeGreaterThan(0);
		expect(await readStartTime(late)).toBeNull();
	} finally {
		leader.kill("SIGKILL");
	}
});

test("only a process carrying the environment mark is found", async () => {
	const mark = `PORTIKUS_TERMINAL=probe-${process.pid}`;
	const marked = spawn("sleep", ["30"], {
		env: { ...process.env, PORTIKUS_TERMINAL: `probe-${process.pid}` },
	});
	const plain = spawn("sleep", ["30"]);
	try {
		await new Promise((resolve) => setTimeout(resolve, 100));
		const pids = processesWithEnv(mark).map((entry) => entry.pid);
		expect(pids).toEqual([marked.pid]);
	} finally {
		marked.kill("SIGKILL");
		plain.kill("SIGKILL");
	}
});
