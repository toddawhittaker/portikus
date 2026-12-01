/**
 * A Codex subagent's panel stays working until the subagent is really done
 * (SPEC.md §10.8). The notifications follow the order Codex 0.172.0's app
 * server sent for a subagent that started `sleep 25; echo finished` in a
 * background terminal and then polled it: one child turn spans the start,
 * the polls and the reply, and no turn ends while the job runs.
 */
import type { Socket } from "node:net";
import { describe, expect, test } from "vitest";
import { CodexSubagents } from "./subagents.js";

const CHILD = "00000000-0000-7000-8000-000000000005";
const TURN = { id: "00000000-0000-7000-8000-000000000006" };

function command(status: string) {
	return {
		type: "commandExecution",
		id: "00000000-0000-7000-8000-000000000007",
		command: "/bin/bash -lc 'sleep 25; echo finished'",
		cwd: "/workspace/project",
		status,
		commandActions: [{ type: "unknown", command: "sleep 25; echo finished" }],
		aggregatedOutput: status === "completed" ? "finished\n" : null,
		exitCode: status === "completed" ? 0 : null,
	};
}

/** The child thread's notifications in the measured order, split where the job runs. */
const BEFORE_JOB_ENDS: [string, unknown][] = [
	["turn/started", { threadId: CHILD, turn: { ...TURN, status: "inProgress" } }],
	["item/started", { threadId: CHILD, turnId: TURN.id, item: command("inProgress") }],
];
const AFTER_JOB_ENDS: [string, unknown][] = [
	["item/completed", { threadId: CHILD, turnId: TURN.id, item: command("completed") }],
	["turn/completed", { threadId: CHILD, turn: { ...TURN, status: "completed" } }],
];

function socket(): { socket: Socket; kinds: () => string[] } {
	const written: string[] = [];
	const fake = { destroyed: false, write: (line: string) => written.push(line) };
	return {
		socket: fake as unknown as Socket,
		kinds: () =>
			written.map((line) => {
				const frame = JSON.parse(line);
				return frame.event.type === "snapshot"
					? `snapshot:${frame.event.turnRunning}`
					: frame.event.type;
			}),
	};
}

function play(subagents: CodexSubagents, notes: [string, unknown][]): void {
	for (const [method, params] of notes) subagents.notification(CHILD, method, params);
}

describe("a Codex subagent waiting on its own background job", () => {
	test("its panel stays working until the turn that outlives the job ends", async () => {
		const subagents = new CodexSubagents({ terminalId: "t", turns: async () => [] });
		const watcher = socket();
		await subagents.watch(watcher.socket, CHILD);
		play(subagents, BEFORE_JOB_ENDS);
		expect(watcher.kinds()).toEqual(["snapshot:false", "turn.started", "tool.started"]);
		expect(watcher.kinds()).not.toContain("turn.finished");
		play(subagents, AFTER_JOB_ENDS);
		expect(watcher.kinds().at(-1)).toBe("turn.finished");
		expect(watcher.kinds().filter((kind) => kind === "turn.finished")).toHaveLength(1);
	});

	test("a panel opened while the job runs shows the subagent working", async () => {
		const subagents = new CodexSubagents({ terminalId: "t", turns: async () => [] });
		play(subagents, BEFORE_JOB_ENDS);
		const watcher = socket();
		await subagents.watch(watcher.socket, CHILD);
		expect(watcher.kinds()).toEqual(["snapshot:true", "turn.started"]);
		play(subagents, AFTER_JOB_ENDS);
		expect(watcher.kinds().at(-1)).toBe("turn.finished");
	});
});
