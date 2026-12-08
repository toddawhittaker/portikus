/**
 * An administrator's stop and kill through Incus exec (ADR 0087; SPEC.md
 * §20.1, §23.5). The process is found, checked and judged protected on the
 * host, and only the host's /proc says whether it ended: an exec that lies,
 * fails or hangs changes nothing it reports.
 */
import { silentLogger } from "@portikus/observability";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	type FakeHost,
	IDMAP,
	INIT,
	makeFakeHost,
	proc,
	TERMINALS,
} from "./fake-proc.js";
import type { IncusClient } from "./incus.js";
import { IncusError } from "./incus.js";
import { KILL_PATH, signalInstanceProcess } from "./process-signal.js";
import type { ProviderHost } from "./provider-host.js";

const TMUX = proc({ hostPid: 6012, nsPid: 92, start: 30, cgroup: TERMINALS });
const SHELL = proc({
	hostPid: 6013,
	nsPid: 93,
	start: 50,
	cgroup: TERMINALS,
	ppid: 6012,
});
const MINER = proc({ hostPid: 6016, nsPid: 96, start: 60, ppid: 6013, name: "miner" });
const ROOTED = proc({ hostPid: 6015, nsPid: 95, uid: 0 });

interface ExecCall {
	instance: string;
	command: string[];
	opts: { timeoutSeconds: number; user?: number };
}

let fake: FakeHost;
let execs: ExecCall[];
/** What the fake exec does to the host and answers; the default lies and does nothing. */
let onExec: () => Promise<{ status: number | null }>;
let state: { status: string; pid: number };

function host(): ProviderHost {
	const client = {
		project: "p",
		async get(path: string) {
			if (path.endsWith("/state")) return state;
			return {
				config: { "volatile.idmap.current": JSON.stringify(IDMAP) },
				expanded_config: {},
			};
		},
		async exec(
			instance: string,
			command: string[],
			opts: { timeoutSeconds: number; user?: number },
		) {
			execs.push({ instance, command, opts });
			const { status } = await onExec();
			return { status, stdout: Buffer.alloc(0), tooLarge: false };
		},
	} as unknown as IncusClient;
	return {
		client,
		procRoot: fake.procRoot,
		cgroupRoot: fake.cgroupDir.replace(/\/lxc\.payload\.p_ws$/, ""),
		hostCpuCount: 4,
		log: silentLogger(),
	} as unknown as ProviderHost;
}

beforeEach(() => {
	fake = makeFakeHost();
	fake.writeTree([INIT, TMUX, SHELL, MINER, ROOTED], 1000);
	execs = [];
	onExec = async () => ({ status: 0 });
	state = { status: "Running", pid: INIT.hostPid };
});

afterEach(() => fake.remove());

const signal = (
	pid: number,
	startTicks: number,
	sig: "SIGTERM" | "SIGKILL" = "SIGTERM",
) =>
	signalInstanceProcess(host(), "ws", pid, { startTicks, signal: sig }, undefined, {
		pollMs: 5,
	});

test("a stop sends kill as the student through exec and the host sees the process end", async () => {
	onExec = async () => {
		fake.writeStat({ ...MINER, state: "Z" });
		return { status: 0 };
	};
	expect(await signal(96, 60)).toEqual({ outcome: "exited" });
	expect(execs).toEqual([
		{
			instance: "ws",
			command: [KILL_PATH, "-s", "TERM", "--", "96"],
			opts: { timeoutSeconds: 5, user: 1000 },
		},
	]);
});

test("a kill sends KILL", async () => {
	onExec = async () => {
		fake.writeStat({ ...MINER, start: 999 });
		return { status: 0 };
	};
	expect(await signal(96, 60, "SIGKILL")).toEqual({ outcome: "exited" });
	expect(execs[0]?.command).toEqual([KILL_PATH, "-s", "KILL", "--", "96"]);
});

test("an exec that says it worked while the process lives is answered running", async () => {
	onExec = async () => ({ status: 0 });
	expect(await signal(96, 60, "SIGKILL")).toEqual({ outcome: "running" });
});

test("an exec that says it failed while the process ended is answered exited", async () => {
	onExec = async () => {
		fake.writeStat({ ...MINER, start: 61 });
		return { status: 1 };
	};
	expect(await signal(96, 60, "SIGKILL")).toEqual({ outcome: "exited" });
});

test("an exec Incus could not run is answered failed, unless the process ended anyway", async () => {
	onExec = async () => {
		throw new IncusError("TIMEOUT", "exec timed out");
	};
	expect(await signal(96, 60, "SIGKILL")).toEqual({ outcome: "failed" });
	onExec = async () => {
		fake.writeStat({ ...MINER, state: "X" });
		throw new IncusError("TIMEOUT", "exec timed out");
	};
	expect(await signal(96, 60, "SIGKILL")).toEqual({ outcome: "exited" });
});

test("a PID not in the instance is not_found, a reused one changed, and neither is signalled", async () => {
	expect(await signal(4242, 1)).toEqual({ outcome: "not_found" });
	expect(await signal(96, 61)).toEqual({ outcome: "changed" });
	expect(execs).toEqual([]);
});

test("PID 1, a root process, the tmux server and a pane shell are protected and not signalled", async () => {
	expect(await signal(1, INIT.start)).toEqual({ outcome: "protected" });
	expect(await signal(95, ROOTED.start)).toEqual({ outcome: "protected" });
	expect(await signal(92, TMUX.start)).toEqual({ outcome: "protected" });
	expect(await signal(93, SHELL.start)).toEqual({ outcome: "protected" });
	expect(execs).toEqual([]);
});

test("an instance that is not running is refused before anything is read", async () => {
	state = { status: "Stopped", pid: 0 };
	await expect(signal(96, 60)).rejects.toThrow(/not running/);
	expect(execs).toEqual([]);
});

test("an abandoned call stops at once rather than watching on", async () => {
	const ac = new AbortController();
	onExec = async () => {
		ac.abort(new Error("caller left"));
		throw new Error("aborted");
	};
	await expect(
		signalInstanceProcess(
			host(),
			"ws",
			96,
			{ startTicks: 60, signal: "SIGTERM" },
			ac.signal,
		),
	).rejects.toThrow("caller left");
});

test("a call abandoned while the host is watched answers what the host shows so far", async () => {
	const ac = new AbortController();
	onExec = async () => {
		setTimeout(() => ac.abort(new Error("caller left")), 20);
		return { status: 0 };
	};
	await expect(
		signalInstanceProcess(
			host(),
			"ws",
			96,
			{ startTicks: 60, signal: "SIGTERM" },
			ac.signal,
			{ pollMs: 5 },
		),
	).resolves.toEqual({ outcome: "running" });
});

test("a call abandoned as the process ends is answered exited", async () => {
	const ac = new AbortController();
	onExec = async () => {
		setTimeout(() => {
			fake.writeStat({ ...MINER, state: "Z" });
			ac.abort(new Error("caller left"));
		}, 20);
		return { status: 0 };
	};
	await expect(
		signalInstanceProcess(
			host(),
			"ws",
			96,
			{ startTicks: 60, signal: "SIGTERM" },
			ac.signal,
			{ pollMs: 5 },
		),
	).resolves.toEqual({ outcome: "exited" });
});

test("a call abandoned after an exec that failed is answered failed", async () => {
	const ac = new AbortController();
	onExec = async () => {
		setTimeout(() => ac.abort(new Error("caller left")), 20);
		throw new IncusError("TIMEOUT", "exec timed out");
	};
	await expect(
		signalInstanceProcess(
			host(),
			"ws",
			96,
			{ startTicks: 60, signal: "SIGTERM" },
			ac.signal,
			{ pollMs: 5 },
		),
	).resolves.toEqual({ outcome: "failed" });
});
