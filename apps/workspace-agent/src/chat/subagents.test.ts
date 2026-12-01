import type { Socket } from "node:net";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "vitest";
import type { ChatSdk } from "./sdk.js";
import { SubagentStreams } from "./subagents.js";

/**
 * A subagent counts as running until it has finished its work (SPEC.md
 * §10.8). The messages below follow the order Claude Code sends them when a
 * subagent starts a background job of its own and stops to wait on it.
 */

const CALL = "toolu_agent";
const AGENT = "agent-a";
const JOB = "job-1";

function socket() {
	const lines: { type: string; event: { type: string; status?: string } }[] = [];
	const fake = {
		destroyed: false,
		write(text: string) {
			for (const line of text.split("\n").filter(Boolean)) lines.push(JSON.parse(line));
			return true;
		},
	};
	return { socket: fake as unknown as Socket, events: () => lines.map((l) => l.event) };
}

function streams() {
	const sdk = {
		subagentIds: async () => [],
		subagentMessages: async () => [],
	} as unknown as ChatSdk;
	return new SubagentStreams({
		sdk,
		projectDir: "/p",
		terminalId: "00000000-0000-4000-8000-000000000000",
		sessionId: () => "s",
	});
}

const system = (body: Record<string, unknown>) =>
	({ type: "system", ...body }) as unknown as SDKMessage;

const agentStarted = (taskId = AGENT, toolUseId = CALL, parent?: string) =>
	system({
		subtype: "task_started",
		task_id: taskId,
		tool_use_id: toolUseId,
		task_type: "local_agent",
		is_backgrounded: true,
		...(parent ? { parent_task_id: parent } : {}),
	});

const jobStarted = (jobId = JOB, owner = AGENT, background = true) =>
	system({
		subtype: "task_started",
		task_id: jobId,
		tool_use_id: `toolu_${jobId}`,
		owned_by_subagent: true,
		parent_task_id: owner,
		task_type: "local_bash",
		is_backgrounded: background,
	});

const notified = (
	taskId: string,
	toolUseId: string,
	status: "completed" | "failed" | "stopped" = "completed",
	owned = false,
) =>
	system({
		subtype: "task_notification",
		task_id: taskId,
		tool_use_id: toolUseId,
		status,
		...(owned ? { owned_by_subagent: true } : {}),
	});

async function watched(subagents: SubagentStreams, toolUseId = CALL) {
	const client = socket();
	await subagents.watch(client.socket, toolUseId);
	return client;
}

const types = (client: ReturnType<typeof socket>) =>
	client.events().map((event) => event.type);

describe("a subagent waiting on its own background job", () => {
	test("stays running through Claude Code's early completion, and ends at its real one", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(jobStarted());
		// The subagent stops to wait on its job: not its end.
		subagents.handle(notified(AGENT, CALL));
		expect(types(client)).toEqual(["snapshot", "turn.started"]);

		// A watch begun now still sees it running.
		const late = await watched(subagents);
		expect(late.events()[0]).toMatchObject({ type: "snapshot", turnRunning: true });

		// The job ends and the subagent resumes under the same task id.
		subagents.handle(notified(JOB, `toolu_${JOB}`, "completed", true));
		subagents.handle(agentStarted());
		expect(types(client)).toEqual(["snapshot", "turn.started"]);

		subagents.handle(notified(AGENT, CALL));
		expect(client.events().at(-1)).toMatchObject({
			type: "turn.finished",
			status: "done",
		});
		expect(types(client)).toEqual(["snapshot", "turn.started", "turn.finished"]);
	});

	test("its messages after the early completion still reach the view", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		subagents.handle(jobStarted());
		subagents.handle(notified(AGENT, CALL));
		const client = await watched(subagents);
		subagents.handle(notified(JOB, `toolu_${JOB}`, "completed", true));
		subagents.handle(agentStarted());
		subagents.handle({
			type: "assistant",
			parent_tool_use_id: CALL,
			message: {
				id: "m1",
				role: "assistant",
				content: [{ type: "text", text: "The job is done." }],
			},
		} as unknown as SDKMessage);
		expect(types(client)).toContain("message");
	});

	test("a job that ended before the subagent's completion does not hold it", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(jobStarted(JOB, AGENT, false));
		subagents.handle(notified(JOB, `toolu_${JOB}`, "completed", true));
		subagents.handle(notified(AGENT, CALL));
		expect(client.events().at(-1)).toMatchObject({
			type: "turn.finished",
			status: "done",
		});
	});

	test("another subagent's job does not hold this one", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(jobStarted(JOB, "agent-other"));
		subagents.handle(notified(AGENT, CALL));
		expect(client.events().at(-1)).toMatchObject({ type: "turn.finished" });
	});

	test("a nested subagent it started holds it like a job", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(agentStarted("agent-nested", "toolu_nested", AGENT));
		subagents.handle(notified(AGENT, CALL));
		expect(types(client)).toEqual(["snapshot", "turn.started"]);
		subagents.handle(notified("agent-nested", "toolu_nested"));
		subagents.handle(agentStarted());
		subagents.handle(notified(AGENT, CALL));
		expect(types(client)).toEqual(["snapshot", "turn.started", "turn.finished"]);
	});

	test.each([
		["failed", "error"],
		["stopped", "interrupted"],
	] as const)("a subagent that %s ends at once, job or not", async (status, shown) => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(jobStarted());
		subagents.handle(notified(AGENT, CALL, status));
		expect(client.events().at(-1)).toMatchObject({
			type: "turn.finished",
			status: shown,
		});
	});

	test("Claude Code stopping ends a waiting subagent", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(jobStarted());
		subagents.handle(notified(AGENT, CALL));
		subagents.ended();
		expect(client.events().at(-1)).toMatchObject({
			type: "turn.finished",
			status: "error",
		});
		// Its job's record went with it: a new run of the same id ends normally.
		subagents.handle(agentStarted());
		subagents.handle(notified(AGENT, CALL));
		expect(client.events().at(-1)).toMatchObject({
			type: "turn.finished",
			status: "done",
		});
	});
});

const level = (...tasks: Record<string, unknown>[]) =>
	system({
		subtype: "background_tasks_changed",
		tasks: tasks.map((task) => ({ task_type: "local_bash", description: "", ...task })),
	});

const mainResult = () =>
	({ type: "result", subtype: "success", is_error: false }) as unknown as SDKMessage;

describe("the background task set Claude Code sends", () => {
	test("a missed notification for a job cannot hold the subagent", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(level({ task_id: JOB, parent_task_id: AGENT }));
		subagents.handle(jobStarted());
		// The job ends, but its notification never comes; the set still says so.
		subagents.handle(level());
		subagents.handle(notified(AGENT, CALL));
		expect(client.events().at(-1)).toMatchObject({
			type: "turn.finished",
			status: "done",
		});
	});

	test("a foreground job with no notification does not hold the subagent", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(jobStarted(JOB, AGENT, false));
		subagents.handle(notified(AGENT, CALL));
		expect(client.events().at(-1)).toMatchObject({ type: "turn.finished" });
	});

	test("a job in the set holds the subagent until it leaves and the subagent resumes", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(level({ task_id: JOB, parent_task_id: AGENT }));
		subagents.handle(jobStarted());
		subagents.handle(notified(AGENT, CALL));
		// A main turn ending while the job still runs changes nothing.
		subagents.handle(mainResult());
		expect(types(client)).toEqual(["snapshot", "turn.started"]);

		subagents.handle(level());
		subagents.handle(notified(JOB, `toolu_${JOB}`, "completed", true));
		subagents.handle(level({ task_id: AGENT, task_type: "local_agent" }));
		subagents.handle(agentStarted());
		// The resumed subagent is live, so a main turn ending does not finish it.
		subagents.handle(mainResult());
		expect(types(client)).toEqual(["snapshot", "turn.started"]);

		subagents.handle(level());
		subagents.handle(notified(AGENT, CALL));
		expect(types(client)).toEqual(["snapshot", "turn.started", "turn.finished"]);
	});

	test("a stopped job the subagent is never resumed after ends it at the next main result", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(level({ task_id: JOB, parent_task_id: AGENT }));
		subagents.handle(jobStarted());
		subagents.handle(notified(AGENT, CALL));
		// TaskStop: the job leaves the set and Claude Code does not resume the subagent.
		subagents.handle(level());
		subagents.handle(notified(JOB, `toolu_${JOB}`, "stopped", true));
		expect(types(client)).toEqual(["snapshot", "turn.started"]);
		subagents.handle(mainResult());
		expect(client.events().at(-1)).toMatchObject({
			type: "turn.finished",
			status: "done",
		});

		// A resume after all starts it again, and its real end finishes it.
		subagents.handle(agentStarted());
		subagents.handle(notified(AGENT, CALL));
		expect(types(client)).toEqual([
			"snapshot",
			"turn.started",
			"turn.finished",
			"turn.started",
			"turn.finished",
		]);
	});

	test("a stopped job ends a deferred subagent even without the task set", async () => {
		const subagents = streams();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(jobStarted());
		subagents.handle(notified(AGENT, CALL));
		subagents.handle(notified(JOB, `toolu_${JOB}`, "stopped", true));
		subagents.handle(mainResult());
		expect(client.events().at(-1)).toMatchObject({
			type: "turn.finished",
			status: "done",
		});
	});

	test.each([
		["in the task set", true],
		["by its start only", false],
	])(
		"an ambient Monitor does not hold the subagent, seen %s",
		async (_how, withLevel) => {
			const subagents = streams();
			subagents.handle(agentStarted());
			const client = await watched(subagents);
			if (withLevel) {
				subagents.handle(
					level({ task_id: "monitor-1", parent_task_id: AGENT, ambient: true }),
				);
			}
			subagents.handle(
				system({
					subtype: "task_started",
					task_id: "monitor-1",
					tool_use_id: "toolu_monitor",
					parent_task_id: AGENT,
					task_type: "monitor",
					ambient: true,
				}),
			);
			subagents.handle(notified(AGENT, CALL));
			expect(client.events().at(-1)).toMatchObject({
				type: "turn.finished",
				status: "done",
			});
		},
	);

	test("a new Claude Code process starts with an empty set", async () => {
		const subagents = streams();
		subagents.handle(level({ task_id: JOB, parent_task_id: AGENT }));
		subagents.ended();
		subagents.handle(agentStarted());
		const client = await watched(subagents);
		subagents.handle(notified(AGENT, CALL));
		expect(client.events().at(-1)).toMatchObject({ type: "turn.finished" });
	});
});
