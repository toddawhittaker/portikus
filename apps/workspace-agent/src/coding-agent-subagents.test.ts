/**
 * Subagent rows on the coding-agent board and the receiver route that feeds
 * them (SPEC.md §10.8, ADR 0070): keyed by Agent tool call id, ordered per
 * row, at most sixteen per terminal.
 */
import {
	type CodingAgentSubagentPost,
	MAX_CODING_AGENT_TERMINALS,
	MAX_SUBAGENT_DESCRIPTION_CHARS,
	MAX_SUBAGENTS_PER_TERMINAL,
} from "@portikus/contracts";
import { describe, expect, test, vi } from "vitest";
import { AgentLimitsStore } from "./agent-limits-route.js";
import {
	AgentUsage,
	buildAgentUsageReceiver,
	CODING_AGENT_SUBAGENT_PATH,
} from "./agent-usage.js";
import { CodingAgentBoard } from "./coding-agent-status.js";

const NOW = new Date("2027-01-15T07:00:00.000Z");
const ID = "4f7d2a8e-3b1c-4d5e-9f60-718293a4b5c6";
const OTHER = "00000000-0000-4000-8000-000000000002";

type Event = CodingAgentSubagentPost["event"];

function post(
	event: Event,
	at: number,
	fields: Partial<CodingAgentSubagentPost> = {},
): CodingAgentSubagentPost {
	return { terminal: ID, event, at, ...fields };
}

function start(
	id: string,
	at: number,
	fields: Partial<CodingAgentSubagentPost> = {},
): CodingAgentSubagentPost {
	return post("pre_tool_use", at, {
		tool_use_id: id,
		description: `Task ${id}`,
		subagent_type: "Explore",
		...fields,
	});
}

function board(): CodingAgentBoard {
	const b = new CodingAgentBoard({ now: () => NOW });
	b.set(ID, "claude", "working", 1);
	return b;
}

function rows(b: CodingAgentBoard, terminal = ID) {
	return b.current().find((t) => t.terminalId === terminal)?.subagents ?? [];
}

function states(b: CodingAgentBoard): string[] {
	return rows(b).map((row) => `${row.id}:${row.state}`);
}

describe("subagent rows", () => {
	test("a post that fired at or before SessionEnd's clear makes no stale row", () => {
		const b = board();
		b.clear(ID, 20);
		b.subagent(start("toolu_early", 15));
		b.subagent(start("toolu_same", 20));
		b.set(ID, "claude", "working", 30);
		expect(rows(b)).toEqual([]);
		// A call that started after the clear belongs to the next session.
		b.subagent(start("toolu_next", 40));
		expect(states(b)).toEqual(["toolu_next:working"]);
	});

	test("a foreground call shows working, then finished at its PostToolUse", () => {
		const b = board();
		const seen = vi.fn();
		b.subscribe(seen);
		b.subagent(start("toolu_a", 10));
		expect(rows(b)).toEqual([
			{
				id: "toolu_a",
				type: "Explore",
				description: "Task toolu_a",
				state: "working",
				since: NOW.toISOString(),
			},
		]);
		b.subagent(post("post_tool_use", 20, { tool_use_id: "toolu_a", agent_id: "ag1" }));
		expect(states(b)).toEqual(["toolu_a:finished"]);
		expect(seen).toHaveBeenCalledTimes(2);
	});

	test("a call naming no type gets Claude Code's default", () => {
		const b = board();
		b.subagent(post("pre_tool_use", 10, { tool_use_id: "toolu_a" }));
		expect(rows(b)[0]).toMatchObject({ type: "general-purpose", description: "" });
	});

	test("a background call stays working past its PostToolUse until its SubagentStop", () => {
		const b = board();
		b.subagent(start("toolu_b", 10, { run_in_background: true }));
		b.subagent(post("post_tool_use", 20, { tool_use_id: "toolu_b", agent_id: "ag1" }));
		expect(states(b)).toEqual(["toolu_b:working"]);
		b.subagent(post("stop", 25));
		expect(states(b)).toEqual(["toolu_b:working"]);
		b.subagent(post("subagent_stop", 30, { agent_id: "other" }));
		expect(states(b)).toEqual(["toolu_b:working"]);
		b.subagent(post("subagent_stop", 40, { agent_id: "ag1" }));
		expect(states(b)).toEqual(["toolu_b:finished"]);
	});

	test("a call Claude Code ran in the background unasked stays working until its SubagentStop", () => {
		// Claude Code runs Agent calls in the background by default: the input has no
		// flag, and only the PostToolUse at launch says the call went to the background.
		const b = board();
		b.subagent(start("toolu_b", 10));
		b.subagent(
			post("post_tool_use", 20, {
				tool_use_id: "toolu_b",
				agent_id: "ag1",
				run_in_background: true,
			}),
		);
		expect(states(b)).toEqual(["toolu_b:working"]);
		b.subagent(post("stop", 25));
		b.subagent(post("user_prompt_submit", 30));
		expect(states(b)).toEqual(["toolu_b:working"]);
		b.subagent(post("subagent_stop", 40, { agent_id: "ag1" }));
		expect(states(b)).toEqual(["toolu_b:finished"]);
	});

	test("a SubagentStop that arrives before the post naming its agent still finishes the row", () => {
		const b = board();
		b.subagent(start("toolu_b", 10, { run_in_background: true }));
		b.subagent(post("subagent_stop", 40, { agent_id: "ag1" }));
		expect(states(b)).toEqual(["toolu_b:working"]);
		b.subagent(post("post_tool_use", 20, { tool_use_id: "toolu_b", agent_id: "ag1" }));
		expect(states(b)).toEqual(["toolu_b:finished"]);
	});

	test("a Codex subagent shows its type, with no description, from its start to its stop", () => {
		const b = board();
		b.subagent(
			post("subagent_start", 10, { agent_id: "cx-1", subagent_type: "explorer" }),
		);
		expect(rows(b)).toEqual([
			{
				id: "cx-1",
				type: "explorer",
				description: "",
				state: "working",
				since: NOW.toISOString(),
			},
		]);
		b.subagent(post("subagent_stop", 20, { agent_id: "other" }));
		expect(states(b)).toEqual(["cx-1:working"]);
		b.subagent(post("subagent_stop", 30, { agent_id: "cx-1" }));
		expect(states(b)).toEqual(["cx-1:finished"]);
	});

	test("a Codex subagent that finishes before its start arrives is finished at once", () => {
		const b = board();
		b.subagent(post("subagent_stop", 30, { agent_id: "cx-1" }));
		b.subagent(
			post("subagent_start", 10, { agent_id: "cx-1", subagent_type: "worker" }),
		);
		expect(states(b)).toEqual(["cx-1:finished"]);
	});

	test("a repeated start for the same Codex subagent adds no second row", () => {
		const b = board();
		b.subagent(post("subagent_start", 10, { agent_id: "cx-1" }));
		b.subagent(post("subagent_start", 12, { agent_id: "cx-1" }));
		expect(states(b)).toEqual(["cx-1:working"]);
		// A start that arrives after the stop cannot bring a finished row back to work.
		b.subagent(post("subagent_stop", 20, { agent_id: "cx-1" }));
		b.subagent(post("subagent_start", 14, { agent_id: "cx-1" }));
		expect(states(b)).toEqual(["cx-1:finished"]);
	});

	test("a start with no agent id adds no row", () => {
		const b = board();
		b.subagent(post("subagent_start", 10, { subagent_type: "explorer" }));
		expect(rows(b)).toEqual([]);
	});

	test("the next prompt drops a finished Codex subagent and keeps a working one", () => {
		const b = board();
		b.subagent(post("subagent_start", 10, { agent_id: "cx-1" }));
		b.subagent(post("subagent_start", 11, { agent_id: "cx-2" }));
		b.subagent(post("subagent_stop", 15, { agent_id: "cx-2" }));
		b.subagent(post("user_prompt_submit", 30));
		expect(states(b)).toEqual(["cx-1:working"]);
	});

	test("a SubagentStop with no start adds no row", () => {
		const b = board();
		b.subagent(post("subagent_stop", 10, { agent_id: "ag1" }));
		expect(rows(b)).toEqual([]);
	});

	test("a failed call removes its row, and a late start cannot bring it back", () => {
		const b = board();
		b.subagent(start("toolu_a", 10));
		b.subagent(post("post_tool_use_failure", 20, { tool_use_id: "toolu_a" }));
		expect(rows(b)).toEqual([]);
		b.subagent(start("toolu_a", 10));
		expect(rows(b)).toEqual([]);
	});

	test("a PostToolUse that overtakes its PreToolUse leaves no stuck row", () => {
		const b = board();
		b.subagent(post("post_tool_use", 20, { tool_use_id: "toolu_a" }));
		b.subagent(start("toolu_a", 10));
		expect(rows(b)).toEqual([]);
	});

	test("Stop finishes working foreground rows that started before it", () => {
		const b = board();
		b.subagent(start("toolu_a", 10));
		b.subagent(start("toolu_late", 30));
		b.subagent(post("stop", 20));
		expect(states(b)).toEqual(["toolu_a:finished", "toolu_late:working"]);
	});

	test("UserPromptSubmit drops finished rows and keeps working ones", () => {
		const b = board();
		b.subagent(start("toolu_a", 10));
		b.subagent(post("post_tool_use", 20, { tool_use_id: "toolu_a" }));
		b.subagent(start("toolu_b", 15, { run_in_background: true }));
		b.subagent(post("user_prompt_submit", 30));
		expect(states(b)).toEqual(["toolu_b:working"]);
	});

	test("posts are ordered per row, so one terminal's late state post loses none", () => {
		const b = board();
		b.set(ID, "claude", "needs-input", 100);
		// Older than the terminal's latest state post, and still kept.
		b.subagent(start("toolu_a", 50));
		expect(states(b)).toEqual(["toolu_a:working"]);
	});

	test("rows stay hidden until the terminal has a state, then appear", () => {
		const b = new CodingAgentBoard({ now: () => NOW });
		b.subagent(start("toolu_a", 10));
		expect(b.current()).toEqual([]);
		b.set(ID, "claude", "working", 5);
		expect(states(b)).toEqual(["toolu_a:working"]);
	});

	test("each terminal keeps its own rows", () => {
		const b = board();
		b.set(OTHER, "claude", "working", 1);
		b.subagent(start("toolu_a", 10));
		b.subagent({ ...start("toolu_b", 10), terminal: OTHER });
		expect(rows(b).map((r) => r.id)).toEqual(["toolu_a"]);
		expect(rows(b, OTHER).map((r) => r.id)).toEqual(["toolu_b"]);
	});

	test("made-up terminal ids do not evict a terminal that keeps posting", () => {
		const b = board();
		b.subagent(start("toolu_real", 10));
		for (let n = 0; n <= 2 * MAX_CODING_AGENT_TERMINALS; n++) {
			const fake = `00000000-0000-4000-8000-${String(n + 100).padStart(12, "0")}`;
			b.subagent({ ...start("toolu_fake", 10), terminal: fake });
			b.subagent(post("post_tool_use", 20 + n, { tool_use_id: "toolu_poke" }));
		}
		expect(states(b)).toEqual(["toolu_real:working"]);
	});

	test("at most sixteen rows per terminal, finished ones dropped first", () => {
		const b = board();
		for (let n = 0; n < MAX_SUBAGENTS_PER_TERMINAL; n++)
			b.subagent(start(`t${n}`, 10 + n));
		b.subagent(post("post_tool_use", 100, { tool_use_id: "t5" }));
		b.subagent(start("new1", 200));
		expect(rows(b)).toHaveLength(MAX_SUBAGENTS_PER_TERMINAL);
		expect(rows(b).map((r) => r.id)).not.toContain("t5");
		b.subagent(start("new2", 201));
		expect(rows(b)).toHaveLength(MAX_SUBAGENTS_PER_TERMINAL);
		expect(rows(b).map((r) => r.id)).not.toContain("t0");
		expect(rows(b).map((r) => r.id)).toContain("new2");
	});

	test("a removed terminal takes no more rows; a cleared one starts empty", () => {
		const b = board();
		b.subagent(start("toolu_a", 10));
		b.clear(ID, 20);
		b.set(ID, "claude", "working", 30);
		expect(rows(b)).toEqual([]);
		b.remove(ID);
		b.subagent(start("toolu_b", 40));
		expect(b.current()).toEqual([]);
	});
});

/**
 * Claude Code subagents that wait on their own background jobs, replayed in
 * the order Claude Code 2.1.332 fired its hooks (SPEC.md §10.8): a row stays
 * working until its subagent is really done, and never stays working forever.
 */
describe("subagents waiting on background jobs", () => {
	/** A launch as Claude Code sends it: the call goes to the background unasked. */
	function launch(b: CodingAgentBoard, id: string, agent: string, at: number): void {
		b.subagent(start(id, at));
		b.subagent(post("subagent_resume", at + 1, { agent_id: agent }));
		b.subagent(
			post("post_tool_use", at + 2, {
				tool_use_id: id,
				agent_id: agent,
				run_in_background: true,
			}),
		);
	}
	const job = (agent: string, task: string, at: number) =>
		post("background_started", at, { agent_id: agent, task_id: task });
	const subagentStop = (agent: string, at: number, running: string[]) =>
		post("subagent_stop", at, { agent_id: agent, running_tasks: running });
	const stop = (at: number, running: string[]) =>
		post("stop", at, { running_tasks: running });

	test("the measured run: A, B, C and D each stay working until really done", () => {
		const b = board();
		const timeline: string[][] = [];
		const step = (p: CodingAgentSubagentPost) => {
			b.subagent(p);
			timeline.push(states(b));
		};
		step(post("user_prompt_submit", 100));
		launch(b, "toolu_A", "aA", 110);
		launch(b, "toolu_B", "aB", 120);
		launch(b, "toolu_C", "aC", 130);
		launch(b, "toolu_D", "aD", 140);
		step(stop(150, ["aA", "aB", "aC", "aD"]));
		// A and D background a sleep each; C starts a foreground child.
		step(job("aA", "b6ujp3xql", 160));
		step(job("aD", "bp3w76iti", 161));
		step(
			start("toolu_N", 170, {
				description: "Run 15-second sleep",
				parent_agent_id: "aC",
			}),
		);
		step(post("subagent_resume", 171, { agent_id: "aN" }));
		// D hands back while its job runs, then A pauses to wait on its job.
		step(subagentStop("aD", 180, ["aA", "aB", "aC", "aD", "b6ujp3xql", "bp3w76iti"]));
		step(post("user_prompt_submit", 181));
		step(subagentStop("aA", 190, ["aA", "aB", "aC", "b6ujp3xql", "bp3w76iti"]));
		step(stop(191, ["aB", "aC", "b6ujp3xql", "bp3w76iti"]));
		step(post("user_prompt_submit", 192));
		step(stop(200, ["aB", "aC", "b6ujp3xql", "bp3w76iti"]));
		step(post("user_prompt_submit", 201));
		expect(states(b)).toEqual([
			"toolu_A:working",
			"toolu_B:working",
			"toolu_C:working",
			"toolu_D:working",
			"toolu_N:working",
		]);
		// The child ends before its foreground launch returns.
		step(subagentStop("aN", 210, ["aB", "aC", "b6ujp3xql", "bp3w76iti"]));
		step(post("post_tool_use", 211, { tool_use_id: "toolu_N", agent_id: "aN" }));
		// A's sleep ends (no hook) and Claude Code resumes A.
		step(post("subagent_resume", 220, { agent_id: "aA" }));
		step(subagentStop("aB", 230, ["aA", "aB", "aC", "bp3w76iti"]));
		step(post("user_prompt_submit", 231));
		expect(states(b)).toEqual([
			"toolu_A:working",
			"toolu_C:working",
			"toolu_D:working",
		]);
		step(subagentStop("aC", 240, ["aA", "aC", "bp3w76iti"]));
		step(subagentStop("aA", 250, ["aA", "bp3w76iti"]));
		expect(states(b)).toEqual([
			"toolu_A:finished",
			"toolu_C:finished",
			"toolu_D:working",
		]);
		step(stop(260, ["bp3w76iti"]));
		step(post("user_prompt_submit", 261));
		expect(states(b)).toEqual(["toolu_D:working"]);
		// D's sleep ends; Claude Code resumes D, which then stops for good.
		step(post("subagent_resume", 270, { agent_id: "aD" }));
		step(stop(271, ["aD"]));
		expect(states(b)).toEqual(["toolu_D:working"]);
		step(subagentStop("aD", 280, ["aD"]));
		expect(states(b)).toEqual(["toolu_D:finished"]);
		step(post("user_prompt_submit", 281));
		step(stop(290, []));
		expect(states(b)).toEqual([]);
		// From its launch to its last stop, A was always shown working.
		const aFinishedAt = timeline.findIndex((row) => row.includes("toolu_A:finished"));
		const beforeLastStop = timeline.slice(1, aFinishedAt);
		expect(beforeLastStop.length).toBeGreaterThan(10);
		expect(beforeLastStop.every((row) => row.includes("toolu_A:working"))).toBe(true);
	});

	test("A: a subagent that waits on its backgrounded sleep stays working past a prompt", () => {
		const b = board();
		launch(b, "toolu_A", "aA", 10);
		b.subagent(job("aA", "b6ujp3xql", 20));
		b.subagent(subagentStop("aA", 30, ["aA", "b6ujp3xql"]));
		b.subagent(stop(31, ["b6ujp3xql"]));
		b.subagent(post("user_prompt_submit", 32));
		expect(states(b)).toEqual(["toolu_A:working"]);
		b.subagent(post("subagent_resume", 40, { agent_id: "aA" }));
		b.subagent(subagentStop("aA", 50, ["aA"]));
		expect(states(b)).toEqual(["toolu_A:finished"]);
	});

	test("B: a subagent with a foreground sleep finishes at its one stop", () => {
		const b = board();
		launch(b, "toolu_B", "aB", 10);
		b.subagent(subagentStop("aB", 30, ["aB", "aOther"]));
		expect(states(b)).toEqual(["toolu_B:finished"]);
	});

	test("C: a subagent with a foreground child finishes after the child", () => {
		const b = board();
		launch(b, "toolu_C", "aC", 10);
		b.subagent(start("toolu_N", 20, { parent_agent_id: "aC" }));
		// The main session's turn ends while C still waits on its child.
		b.subagent(stop(25, ["aC"]));
		b.subagent(post("user_prompt_submit", 26));
		expect(states(b)).toEqual(["toolu_C:working", "toolu_N:working"]);
		b.subagent(subagentStop("aN", 30, ["aC"]));
		b.subagent(post("post_tool_use", 31, { tool_use_id: "toolu_N", agent_id: "aN" }));
		expect(states(b)).toEqual(["toolu_C:working", "toolu_N:finished"]);
		b.subagent(subagentStop("aC", 40, ["aC"]));
		expect(states(b)).toEqual(["toolu_C:finished", "toolu_N:finished"]);
	});

	test("a Stop finishes a child whose parent it no longer lists, so the child cannot stick", () => {
		const b = board();
		b.subagent(start("toolu_N", 20, { parent_agent_id: "aC" }));
		b.subagent(stop(30, []));
		expect(states(b)).toEqual(["toolu_N:finished"]);
	});

	test("a background child counts as its parent's job", () => {
		const b = board();
		launch(b, "toolu_C", "aC", 10);
		launch(b, "toolu_N", "aN", 20);
		b.subagent(job("aC", "aN", 23));
		b.subagent(subagentStop("aC", 30, ["aC", "aN"]));
		expect(states(b)).toEqual(["toolu_C:working", "toolu_N:working"]);
		b.subagent(subagentStop("aN", 40, ["aN"]));
		b.subagent(stop(50, []));
		expect(states(b)).toEqual(["toolu_C:finished", "toolu_N:finished"]);
	});

	test("D: a subagent that hands back while its job runs stays working until its last stop", () => {
		const b = board();
		launch(b, "toolu_D", "aD", 10);
		b.subagent(job("aD", "bp3w76iti", 20));
		b.subagent(subagentStop("aD", 30, ["aD", "bp3w76iti"]));
		b.subagent(post("user_prompt_submit", 31));
		b.subagent(stop(40, ["bp3w76iti"]));
		expect(states(b)).toEqual(["toolu_D:working"]);
		b.subagent(post("subagent_resume", 50, { agent_id: "aD" }));
		b.subagent(stop(51, ["aD"]));
		expect(states(b)).toEqual(["toolu_D:working"]);
		b.subagent(subagentStop("aD", 60, ["aD"]));
		expect(states(b)).toEqual(["toolu_D:finished"]);
	});

	test("a job killed with no resume finishes its row at the next Stop", () => {
		const b = board();
		launch(b, "toolu_K", "aK", 10);
		b.subagent(job("aK", "bkilled1", 20));
		b.subagent(subagentStop("aK", 30, ["aK", "bkilled1"]));
		expect(states(b)).toEqual(["toolu_K:working"]);
		// TaskStop ends the job; no hook fires and the subagent never resumes.
		b.subagent(stop(40, []));
		expect(states(b)).toEqual(["toolu_K:finished"]);
	});

	test("a Stop that fires before the paused row's last post leaves it alone", () => {
		const b = board();
		launch(b, "toolu_K", "aK", 10);
		b.subagent(job("aK", "bjob1", 20));
		b.subagent(subagentStop("aK", 30, ["aK", "bjob1"]));
		b.subagent(stop(25, []));
		expect(states(b)).toEqual(["toolu_K:working"]);
	});

	test("a resume after the Stop that finished a paused row brings the row back", () => {
		const b = board();
		launch(b, "toolu_A", "aA", 10);
		b.subagent(job("aA", "bjob1", 20));
		b.subagent(subagentStop("aA", 30, ["aA", "bjob1"]));
		// The job ends and a Stop fires just before Claude Code resumes A.
		b.subagent(stop(40, []));
		b.subagent(post("user_prompt_submit", 41));
		expect(states(b)).toEqual([]);
		b.subagent(post("subagent_resume", 42, { agent_id: "aA" }));
		expect(rows(b)).toEqual([
			expect.objectContaining({
				id: "toolu_A",
				description: "Task toolu_A",
				state: "working",
			}),
		]);
		b.subagent(subagentStop("aA", 50, ["aA"]));
		expect(states(b)).toEqual(["toolu_A:finished"]);
	});

	test("a resume that fired before the last stop cannot reopen the row", () => {
		const b = board();
		launch(b, "toolu_A", "aA", 10);
		b.subagent(subagentStop("aA", 50, ["aA"]));
		b.subagent(post("subagent_resume", 40, { agent_id: "aA" }));
		expect(states(b)).toEqual(["toolu_A:finished"]);
	});

	test("a resume for an agent no row names adds no row", () => {
		const b = board();
		b.subagent(post("subagent_resume", 10, { agent_id: "aX" }));
		expect(states(b)).toEqual([]);
	});

	test("a job started after a resume keeps the row working at the next stop", () => {
		const b = board();
		launch(b, "toolu_A", "aA", 10);
		b.subagent(job("aA", "bjob1", 20));
		b.subagent(subagentStop("aA", 30, ["aA", "bjob1"]));
		b.subagent(post("subagent_resume", 40, { agent_id: "aA" }));
		b.subagent(job("aA", "bjob2", 41));
		b.subagent(subagentStop("aA", 50, ["aA", "bjob2"]));
		expect(states(b)).toEqual(["toolu_A:working"]);
		b.subagent(stop(60, []));
		expect(states(b)).toEqual(["toolu_A:finished"]);
	});

	test("without running jobs, from an older Claude Code, a stop finishes as before", () => {
		const b = board();
		launch(b, "toolu_A", "aA", 10);
		b.subagent(job("aA", "bjob1", 20));
		b.subagent(post("subagent_stop", 30, { agent_id: "aA" }));
		expect(states(b)).toEqual(["toolu_A:finished"]);
		b.subagent(post("user_prompt_submit", 31));
		launch(b, "toolu_B", "aB", 40);
		b.subagent(job("aB", "bjob2", 50));
		b.subagent(subagentStop("aB", 60, ["bjob2"]));
		// A Stop with no running jobs cannot judge the paused row.
		b.subagent(post("stop", 70));
		expect(states(b)).toEqual(["toolu_B:working"]);
	});

	test("a stop that arrives before the launch still waits on the subagent's job", () => {
		const b = board();
		b.subagent(start("toolu_A", 10));
		b.subagent(job("aA", "bjob1", 20));
		b.subagent(subagentStop("aA", 30, ["bjob1"]));
		b.subagent(
			post("post_tool_use", 12, {
				tool_use_id: "toolu_A",
				agent_id: "aA",
				run_in_background: true,
			}),
		);
		expect(states(b)).toEqual(["toolu_A:working"]);
		// The job is killed with no resume: the next Stop that lists neither
		// the subagent nor its job finishes the row.
		b.subagent(post("stop", 40, { running_tasks: [] }));
		expect(states(b)).toEqual(["toolu_A:finished"]);
	});

	test("an early stop's paused row clears on a resume and waits again on its next stop", () => {
		const b = board();
		b.subagent(start("toolu_A", 10));
		b.subagent(job("aA", "bjob1", 20));
		b.subagent(subagentStop("aA", 30, ["bjob1"]));
		b.subagent(
			post("post_tool_use", 12, {
				tool_use_id: "toolu_A",
				agent_id: "aA",
				run_in_background: true,
			}),
		);
		b.subagent(post("subagent_resume", 40, { agent_id: "aA" }));
		// The resume clears the pause, so a Stop cannot finish it as stranded.
		b.subagent(post("stop", 50, { running_tasks: [] }));
		expect(states(b)).toEqual(["toolu_A:working"]);
		b.subagent(subagentStop("aA", 60, []));
		expect(states(b)).toEqual(["toolu_A:finished"]);
	});

	test("SessionEnd's clear removes a paused row", () => {
		const b = board();
		launch(b, "toolu_A", "aA", 10);
		b.subagent(job("aA", "bjob1", 20));
		b.subagent(subagentStop("aA", 30, ["bjob1"]));
		b.clear(ID, 40);
		b.set(ID, "claude", "working", 50);
		expect(states(b)).toEqual([]);
	});

	test("a subagent's remembered jobs stay bounded", () => {
		const b = board();
		launch(b, "toolu_A", "aA", 10);
		for (let i = 0; i < 200; i++) b.subagent(job("aA", `bjob${i}`, 20 + i));
		// The oldest job ids are forgotten, so only a recent one keeps the row working.
		b.subagent(subagentStop("aA", 300, ["bjob0"]));
		expect(states(b)).toEqual(["toolu_A:finished"]);
	});
});

/**
 * The order Codex 0.172.0 fired the hooks this board hears (SPEC.md §10.8),
 * in tenths of a second: F ran `sleep 20` in the foreground, W started
 * `sleep 25` in a background terminal and polled it, and L started `sleep 40`
 * in a background terminal and replied at once. Codex keeps a subagent's turn
 * open while it polls its job, so each gets one SubagentStop, at its real
 * end; no hook fires when L's job ends later, and Codex never resumes L.
 */
describe("Codex subagents in the measured order", () => {
	test("each stays working until its one SubagentStop", () => {
		const b = board();
		const timeline: string[][] = [];
		const step = (p: CodingAgentSubagentPost) => {
			b.subagent(p);
			timeline.push(states(b));
		};
		step(post("user_prompt_submit", 0));
		step(post("subagent_start", 25, { agent_id: "cx-F", subagent_type: "default" }));
		step(post("subagent_start", 38, { agent_id: "cx-W", subagent_type: "default" }));
		step(post("subagent_start", 39, { agent_id: "cx-L", subagent_type: "default" }));
		step(post("subagent_stop", 77, { agent_id: "cx-L" }));
		step(post("subagent_stop", 258, { agent_id: "cx-F" }));
		step(post("subagent_stop", 311, { agent_id: "cx-W" }));
		expect(timeline).toEqual([
			[],
			["cx-F:working"],
			["cx-F:working", "cx-W:working"],
			["cx-F:working", "cx-W:working", "cx-L:working"],
			["cx-F:working", "cx-W:working", "cx-L:finished"],
			["cx-F:finished", "cx-W:working", "cx-L:finished"],
			["cx-F:finished", "cx-W:finished", "cx-L:finished"],
		]);
		// The next prompt drops them all; L's job ending sent nothing to bring it back.
		b.subagent(post("user_prompt_submit", 900));
		expect(rows(b)).toEqual([]);
	});
});

describe("POST /coding-agent-subagent", () => {
	function receiver() {
		const b = board();
		const app = buildAgentUsageReceiver(new AgentUsage(), {
			board: b,
			limits: new AgentLimitsStore(),
			now: () => NOW,
		});
		return { app, b };
	}
	const at = NOW.getTime() * 1000;

	test("a valid post adds a row and answers 204", async () => {
		const { app, b } = receiver();
		const response = await app.inject({
			method: "POST",
			url: CODING_AGENT_SUBAGENT_PATH,
			payload: {
				terminal: ID,
				event: "pre_tool_use",
				at,
				tool_use_id: "toolu_a",
				description: `  ${"d".repeat(MAX_SUBAGENT_DESCRIPTION_CHARS + 30)}`,
				subagent_type: "Explore",
				run_in_background: false,
			},
		});
		expect(response.statusCode).toBe(204);
		expect(rows(b)[0]?.description).toHaveLength(MAX_SUBAGENT_DESCRIPTION_CHARS);
	});

	test("a Codex start adds a row and answers 204; a start without an agent id answers 400", async () => {
		const { app, b } = receiver();
		const send = (payload: object) =>
			app.inject({
				method: "POST",
				url: CODING_AGENT_SUBAGENT_PATH,
				payload: { terminal: ID, event: "subagent_start", at, ...payload },
			});
		expect((await send({})).statusCode).toBe(400);
		expect(rows(b)).toEqual([]);
		const response = await send({ agent_id: "cx-1", subagent_type: "explorer" });
		expect(response.statusCode).toBe(204);
		expect(states(b)).toEqual(["cx-1:working"]);
	});

	test.each([
		["an unknown field, such as a prompt", { prompt: "secret" }],
		["a Codex reply", { last_assistant_message: "secret" }],
		["an unknown event", { event: "session_start" }],
		["a bad tool call id", { tool_use_id: "a b" }],
		["a bad terminal", { terminal: "nope" }],
		["a time too far ahead", { at: at + 3_600_000_000 }],
	])("%s is refused with 400", async (_name, change) => {
		const { app, b } = receiver();
		const response = await app.inject({
			method: "POST",
			url: CODING_AGENT_SUBAGENT_PATH,
			payload: {
				terminal: ID,
				event: "pre_tool_use",
				at,
				tool_use_id: "toolu_a",
				...change,
			},
		});
		expect(response.statusCode).toBe(400);
		expect(rows(b)).toEqual([]);
	});

	test("a stop listing 64 running jobs of the longest id fits; a bigger body is refused with 413", async () => {
		const { app } = receiver();
		const full = await app.inject({
			method: "POST",
			url: CODING_AGENT_SUBAGENT_PATH,
			payload: {
				terminal: ID,
				event: "subagent_stop",
				at,
				agent_id: "a".repeat(128),
				running_tasks: Array.from({ length: 64 }, (_, i) => `${i}`.padStart(128, "b")),
			},
		});
		expect(full.statusCode).toBe(204);
		const response = await app.inject({
			method: "POST",
			url: CODING_AGENT_SUBAGENT_PATH,
			payload: { terminal: ID, event: "stop", at, pad: "x".repeat(16 * 1024) },
		});
		expect(response.statusCode).toBe(413);
	});
});
