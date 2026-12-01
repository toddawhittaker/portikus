/**
 * The hook and status-line scripts the coding agents run (SPEC.md §10.8):
 * they throw away what they must not read, never block or fail the agent,
 * and send only state words and limit numbers (ADR 0012).
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TERMINAL_QUESTION_TIMEOUT_MS } from "@portikus/contracts";
import { afterEach, beforeEach, expect, test } from "vitest";

const STATE_SCRIPT = fileURLToPath(
	new URL("../scripts/portikus-agent-state", import.meta.url),
);
const STATUS_SCRIPT = fileURLToPath(
	new URL("../scripts/portikus-claude-status", import.meta.url),
);
const TERMINAL_ID = "4f7d2a8e-3b1c-4d5e-9f60-718293a4b5c6";

interface Received {
	path: string | undefined;
	body: string;
}

let server: Server;
let received: Received[];
let receiverUrl: string;
/** How the fake receiver answers; a 204 unless a test says otherwise. */
let respond: (response: ServerResponse) => void;

beforeEach(async () => {
	received = [];
	respond = (response) => response.writeHead(204).end();
	server = createServer((request: IncomingMessage, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString("utf8");
		});
		request.on("end", () => {
			received.push({ path: request.url, body });
			respond(response);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	receiverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

function run(
	script: string,
	args: string[],
	input: string,
	env: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
	const started = Date.now();
	return new Promise((resolve, reject) => {
		const child = spawn(script, args, {
			env: { PATH: process.env.PATH, TZ: "UTC", ...env },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ code, stdout, stderr, ms: Date.now() - started }),
		);
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

const SECRET_INPUT = JSON.stringify({
	prompt: "secret prompt",
	tool_input: { command: "cat ~/.ssh/id_rsa" },
	cwd: "/home/student/secret-project",
});

test("a hook posts only the terminal id, the agent and the state", async () => {
	const { code, stdout } = await run(
		STATE_SCRIPT,
		["claude", "needs-input"],
		SECRET_INPUT,
		{
			PORTIKUS_TERMINAL: `pk-${TERMINAL_ID}`,
			PORTIKUS_AGENT_RECEIVER: receiverUrl,
		},
	);
	expect(code).toBe(0);
	expect(stdout).toBe("");
	expect(received).toHaveLength(1);
	expect(received[0]?.path).toBe("/coding-agent-state");
	const body = received[0]?.body ?? "";
	const at = /"at":(\d+)}$/.exec(body)?.[1] ?? "";
	expect(body).toBe(
		JSON.stringify({
			terminal: TERMINAL_ID,
			agent: "claude",
			state: "needs-input",
		}).replace(/}$/, `,"at":${at}}`),
	);
	// Microseconds since the epoch, taken when the hook ran. The wall clock
	// can be stepped back while the test runs, so a reading a little ahead of
	// Date.now() is still right; milliseconds or nanoseconds would be off by
	// a factor of a thousand.
	const atMs = Number(BigInt(at) / 1000n);
	expect(Math.abs(atMs - Date.now())).toBeLessThan(10_000);
});

test("a hook reads its whole input, so the agent's write never fails", async () => {
	const big = "x".repeat(1024 * 1024);
	const { code } = await run(STATE_SCRIPT, ["codex", "working"], big, {
		PORTIKUS_TERMINAL: `pk-${TERMINAL_ID}`,
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
	});
	expect(code).toBe(0);
	expect(received).toHaveLength(1);
});

test("outside a Portikus terminal a hook does nothing", async () => {
	const { code } = await run(STATE_SCRIPT, ["claude", "working"], SECRET_INPUT, {
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
	});
	expect(code).toBe(0);
	expect(received).toEqual([]);
});

test("a hook refuses odd words rather than building a body from them", async () => {
	const { code } = await run(STATE_SCRIPT, ["claude", 'working","x":"y'], "", {
		PORTIKUS_TERMINAL: `pk-${TERMINAL_ID}`,
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
	});
	expect(code).toBe(0);
	expect(received).toEqual([]);
});

test("a hook exits 0 at once when the receiver is down", async () => {
	const { code, ms } = await run(STATE_SCRIPT, ["claude", "finished"], "", {
		PORTIKUS_TERMINAL: `pk-${TERMINAL_ID}`,
		PORTIKUS_AGENT_RECEIVER: "http://127.0.0.1:1",
	});
	expect(code).toBe(0);
	expect(ms).toBeLessThan(1500);
});

test("a hook exits 0 within its second when the receiver never answers", async () => {
	const held: Socket[] = [];
	const silent = createServer(() => {});
	silent.on("connection", (socket) => held.push(socket));
	await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
	try {
		const { code, ms } = await run(STATE_SCRIPT, ["claude", "finished"], "", {
			PORTIKUS_TERMINAL: `pk-${TERMINAL_ID}`,
			PORTIKUS_AGENT_RECEIVER: `http://127.0.0.1:${(silent.address() as AddressInfo).port}`,
		});
		expect(code).toBe(0);
		expect(ms).toBeLessThan(1500);
		expect(held.length).toBeGreaterThan(0);
	} finally {
		for (const socket of held) socket.destroy();
		await new Promise<void>((resolve) => silent.close(() => resolve()));
	}
});

const STATUS_INPUT = JSON.stringify({
	cwd: "/home/student/secret-project",
	model: { id: "claude-secret-model", display_name: "Secret" },
	cost: { total_cost_usd: 1.23 },
	transcript_path: "/home/student/.claude/projects/secret.jsonl",
	rate_limits: {
		five_hour: { used_percentage: 42.4, resets_at: 1_800_000_000, extra: "drop" },
		seven_day: { used_percentage: 18, resets_at: 1_800_300_000 },
		other: { used_percentage: 99 },
	},
});

test("the status line sends and prints only the two limit windows", async () => {
	const { code, stdout } = await run(STATUS_SCRIPT, [], STATUS_INPUT, {
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
	});
	expect(code).toBe(0);
	// 1_800_000_000 is 2027-01-15 08:00 UTC.
	expect(stdout.trim()).toBe("5h 42% · resets 8:00 am  7d 18%");
	expect(received).toHaveLength(1);
	expect(received[0]?.path).toBe("/claude-limits");
	expect(JSON.parse(received[0]?.body ?? "")).toEqual({
		five_hour: { used_percentage: 42.4, resets_at: 1_800_000_000 },
		seven_day: { used_percentage: 18, resets_at: 1_800_300_000 },
	});
	for (const secret of ["secret", "1.23", "transcript"]) {
		expect(received[0]?.body).not.toContain(secret);
		expect(stdout).not.toContain(secret);
	}
});

test("without rate limits the status line prints and sends nothing", async () => {
	const { code, stdout } = await run(
		STATUS_SCRIPT,
		[],
		JSON.stringify({ cwd: "/x", model: { id: "m" } }),
		{ PORTIKUS_AGENT_RECEIVER: receiverUrl },
	);
	expect(code).toBe(0);
	expect(stdout).toBe("");
	expect(received).toEqual([]);
});

test("the status line still prints, and exits 0, when the receiver is down", async () => {
	const { code, stdout } = await run(STATUS_SCRIPT, [], STATUS_INPUT, {
		PORTIKUS_AGENT_RECEIVER: "http://127.0.0.1:1",
	});
	expect(code).toBe(0);
	expect(stdout).toContain("7d 18%");
});

test("input that is not JSON prints nothing and exits 0", async () => {
	const { code, stdout } = await run(STATUS_SCRIPT, [], "not json", {
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
	});
	expect(code).toBe(0);
	expect(stdout).toBe("");
	expect(received).toEqual([]);
});

test("a window with a null or non-numeric value is dropped, the good one kept", async () => {
	for (const bad of [
		{ used_percentage: null, resets_at: 1_800_000_000 },
		{ used_percentage: 42, resets_at: null },
		{ used_percentage: "42", resets_at: 1_800_000_000 },
		{ used_percentage: 42, resets_at: "soon" },
		{ resets_at: 1_800_000_000 },
	]) {
		received = [];
		const { code, stdout } = await run(
			STATUS_SCRIPT,
			[],
			JSON.stringify({
				rate_limits: {
					five_hour: bad,
					seven_day: { used_percentage: 18, resets_at: 1_800_300_000 },
				},
			}),
			{ PORTIKUS_AGENT_RECEIVER: receiverUrl },
		);
		expect(code).toBe(0);
		expect(stdout.trim()).toBe("7d 18%");
		expect(received).toHaveLength(1);
		expect(JSON.parse(received[0]?.body ?? "")).toEqual({
			seven_day: { used_percentage: 18, resets_at: 1_800_300_000 },
		});
	}
});

test("when every window is bad the status line prints and sends nothing", async () => {
	const { code, stdout } = await run(
		STATUS_SCRIPT,
		[],
		JSON.stringify({
			rate_limits: { five_hour: { used_percentage: null, resets_at: null } },
		}),
		{ PORTIKUS_AGENT_RECEIVER: receiverUrl },
	);
	expect(code).toBe(0);
	expect(stdout).toBe("");
	expect(received).toEqual([]);
});

const SUBAGENT_SCRIPT = fileURLToPath(
	new URL("../scripts/portikus-agent-subagent", import.meta.url),
);

/** What Claude Code hands an Agent hook: the prompt and the reply must never travel. */
const AGENT_HOOK_INPUT = JSON.stringify({
	session_id: "s1",
	transcript_path: "/home/student/.claude/projects/x.jsonl",
	cwd: "/home/student/secret-project",
	hook_event_name: "PostToolUse",
	tool_name: "Agent",
	tool_use_id: "toolu_01ABC",
	tool_input: {
		description: "Find the parser",
		prompt: "secret prompt",
		subagent_type: "Explore",
		run_in_background: true,
		model: "opus",
	},
	tool_response: {
		agentId: "agent-7",
		status: "async_launched",
		content: "secret reply",
	},
});

function subagentEnv(extra: Record<string, string> = {}) {
	return {
		PORTIKUS_TERMINAL: `pk-${TERMINAL_ID}`,
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
		...extra,
	};
}

function parsedBody(): Record<string, unknown> {
	return JSON.parse(received[0]?.body ?? "{}") as Record<string, unknown>;
}

test("the subagent hook posts only the allow-listed fields of a tool call", async () => {
	const { code, stdout } = await run(
		SUBAGENT_SCRIPT,
		["post_tool_use"],
		AGENT_HOOK_INPUT,
		subagentEnv(),
	);
	expect(code).toBe(0);
	expect(stdout).toBe("");
	expect(received).toHaveLength(1);
	expect(received[0]?.path).toBe("/coding-agent-subagent");
	const { at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "post_tool_use",
		tool_use_id: "toolu_01ABC",
		description: "Find the parser",
		subagent_type: "Explore",
		run_in_background: true,
		agent_id: "agent-7",
	});
	expect(Math.abs(Number(at) / 1000 - Date.now())).toBeLessThan(10_000);
	expect(received[0]?.body).not.toContain("secret");
});

test("the subagent hook leaves out a missing or wrong-typed field and keeps the rest", async () => {
	const input = JSON.stringify({
		tool_use_id: "toolu_01ABC",
		tool_input: { description: { nested: "secret" }, prompt: "secret prompt" },
		tool_response: "secret reply",
	});
	await run(SUBAGENT_SCRIPT, ["pre_tool_use"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "pre_tool_use",
		tool_use_id: "toolu_01ABC",
	});
});

test("an Agent call Claude Code launched in the background unasked is sent as a background call", async () => {
	// Claude Code runs Agent calls in the background by default, with no flag in the input.
	const input = JSON.stringify({
		tool_use_id: "toolu_01ABC",
		tool_input: { description: "Idle", prompt: "secret prompt" },
		tool_response: { isAsync: true, status: "async_launched", agentId: "agent-7" },
	});
	await run(SUBAGENT_SCRIPT, ["post_tool_use"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "post_tool_use",
		tool_use_id: "toolu_01ABC",
		description: "Idle",
		run_in_background: true,
		agent_id: "agent-7",
	});
});

test("SubagentStop sends only the agent id", async () => {
	const input = JSON.stringify({
		agent_id: "agent-7",
		agent_type: "Explore",
		last_assistant_message: "secret reply",
		tool_use_id: "toolu_01ABC",
	});
	await run(SUBAGENT_SCRIPT, ["subagent_stop"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "subagent_stop",
		agent_id: "agent-7",
	});
});

/** A session's background jobs as Claude Code lists them in a stop: descriptions and commands must never travel. */
const BACKGROUND_TASKS = [
	{
		id: "aeeb9b0c0597e0e32",
		type: "subagent",
		status: "running",
		description: "secret task",
	},
	{
		id: "b6ujp3xql",
		type: "shell",
		status: "running",
		description: "secret sleep",
		command: "python3 -c 'secret'",
	},
	{ id: "bpending1", type: "shell", status: "pending", command: "secret" },
	{ id: "bdone0001", type: "shell", status: "completed", command: "secret" },
	{ id: "has space", type: "shell", status: "running" },
	{ id: 7, type: "shell", status: "running" },
];

test("SubagentStop from Claude Code adds only the ids of running or pending jobs", async () => {
	const input = JSON.stringify({
		agent_id: "a1d14ea27821b581c",
		agent_type: "general-purpose",
		last_assistant_message: "secret reply",
		agent_transcript_path: "/home/student/.claude/secret.jsonl",
		background_tasks: BACKGROUND_TASKS,
		session_crons: [{ prompt: "secret" }],
	});
	await run(SUBAGENT_SCRIPT, ["subagent_stop"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "subagent_stop",
		agent_id: "a1d14ea27821b581c",
		running_tasks: ["aeeb9b0c0597e0e32", "b6ujp3xql", "bpending1"],
	});
	expect(received[0]?.body).not.toContain("secret");
	expect(received[0]?.body).not.toContain("python3");
});

test("Stop sends only the running job ids, at most 64 of at most 128 characters", async () => {
	const many = Array.from({ length: 80 }, (_, i) => ({
		id: `b${i}`,
		status: "running",
		description: "secret",
	}));
	const input = JSON.stringify({
		last_assistant_message: "secret reply",
		background_tasks: [{ id: "a".repeat(129), status: "running" }, ...many],
	});
	await run(SUBAGENT_SCRIPT, ["stop"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "stop",
		running_tasks: many.slice(0, 64).map((task) => task.id),
	});
	expect(received[0]?.body).not.toContain("secret");
});

test("a background Bash job inside a subagent sends only the subagent's id and the job's id", async () => {
	const input = JSON.stringify({
		agent_id: "aeeb9b0c0597e0e32",
		agent_type: "general-purpose",
		tool_name: "Bash",
		tool_use_id: "toolu_01cSySKL",
		tool_input: {
			command: "python3 -c 'secret'",
			description: "secret sleep",
			run_in_background: true,
		},
		tool_response: { stdout: "secret out", backgroundTaskId: "b6ujp3xql" },
	});
	await run(SUBAGENT_SCRIPT, ["background_started"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "background_started",
		agent_id: "aeeb9b0c0597e0e32",
		task_id: "b6ujp3xql",
	});
	expect(received[0]?.body).not.toContain("secret");
});

test("a Monitor inside a subagent sends its task id as the subagent's job", async () => {
	const input = JSON.stringify({
		agent_id: "a91f9c8e2c81305f2",
		tool_name: "Monitor",
		tool_input: { command: "secret; echo tick", description: "secret watch" },
		tool_response: { persistent: false, taskId: "bt5azu7eq", timeoutMs: 120000 },
	});
	await run(SUBAGENT_SCRIPT, ["background_started"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "background_started",
		agent_id: "a91f9c8e2c81305f2",
		task_id: "bt5azu7eq",
	});
	expect(received[0]?.body).not.toContain("secret");
});

test("a background Agent call inside a subagent sends the child as the caller's job", async () => {
	const input = JSON.stringify({
		agent_id: "ae74feb3ea5af3743",
		tool_name: "Agent",
		tool_input: { description: "secret", prompt: "secret prompt" },
		tool_response: { isAsync: true, agentId: "aa5c4bd14a10d561e", content: "secret" },
	});
	await run(SUBAGENT_SCRIPT, ["background_started"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "background_started",
		agent_id: "ae74feb3ea5af3743",
		task_id: "aa5c4bd14a10d561e",
	});
});

test.each([
	["a foreground Bash call", { agent_id: "a1", tool_response: { stdout: "secret" } }],
	["a foreground Agent call", { agent_id: "a1", tool_response: { agentId: "a2" } }],
	["a call in the main session", { tool_response: { backgroundTaskId: "b1" } }],
	[
		"a job id outside the pattern",
		{ agent_id: "a1", tool_response: { backgroundTaskId: "b 1" } },
	],
	["a reply that is not an object", { agent_id: "a1", tool_response: "secret" }],
])("%s sends no background start", async (_name, input) => {
	const { code } = await run(
		SUBAGENT_SCRIPT,
		["background_started"],
		JSON.stringify(input),
		subagentEnv(),
	);
	expect(code).toBe(0);
	expect(received).toHaveLength(0);
});

test("an Agent call inside a subagent also names the subagent that made it", async () => {
	const input = JSON.stringify({
		agent_id: "ae74feb3ea5af3743",
		tool_use_id: "toolu_01KtQwA3",
		tool_input: { description: "Run 15-second sleep", prompt: "secret prompt" },
	});
	await run(SUBAGENT_SCRIPT, ["pre_tool_use"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "pre_tool_use",
		tool_use_id: "toolu_01KtQwA3",
		description: "Run 15-second sleep",
		parent_agent_id: "ae74feb3ea5af3743",
	});
});

test("Claude Code's SubagentStart is sent as a resume with only the agent id", async () => {
	const input = JSON.stringify({
		agent_id: "aeeb9b0c0597e0e32",
		agent_type: "general-purpose",
		prompt_id: "secret",
		transcript_path: "/home/student/.claude/secret.jsonl",
	});
	await run(SUBAGENT_SCRIPT, ["subagent_resume"], input, subagentEnv());
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "subagent_resume",
		agent_id: "aeeb9b0c0597e0e32",
	});
});

/** What Codex hands SubagentStart: the prompt, reply and transcript paths must never travel. */
const CODEX_SUBAGENT_INPUT = {
	session_id: "019a-session",
	turn_id: "turn-1",
	transcript_path: "/home/student/.codex/sessions/2027/01/15/rollout.jsonl",
	agent_transcript_path: "/home/student/.codex/sessions/2027/01/15/child.jsonl",
	cwd: "/home/student/secret-project",
	hook_event_name: "SubagentStart",
	model: "gpt-6",
	permission_mode: "default",
	agent_id: "019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2b",
	agent_type: "explorer",
	last_assistant_message: "secret reply",
};

test("SubagentStart from Codex sends only the agent id and its type", async () => {
	const { code, stdout } = await run(
		SUBAGENT_SCRIPT,
		["subagent_start"],
		JSON.stringify(CODEX_SUBAGENT_INPUT),
		subagentEnv(),
	);
	expect(code).toBe(0);
	expect(stdout).toBe("");
	expect(received).toHaveLength(1);
	expect(received[0]?.path).toBe("/coding-agent-subagent");
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "subagent_start",
		agent_id: "019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2b",
		subagent_type: "explorer",
	});
	for (const secret of ["secret", ".codex", "rollout", "gpt-6", "turn-1"]) {
		expect(received[0]?.body).not.toContain(secret);
	}
});

test("SubagentStop from Codex sends only the agent id, never the reply or transcripts", async () => {
	await run(
		SUBAGENT_SCRIPT,
		["subagent_stop"],
		JSON.stringify({ ...CODEX_SUBAGENT_INPUT, hook_event_name: "SubagentStop" }),
		subagentEnv(),
	);
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "subagent_stop",
		agent_id: "019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2b",
	});
	expect(received[0]?.body).not.toContain("secret");
	expect(received[0]?.body).not.toContain(".codex");
});

test("SubagentStart leaves out a wrong-typed field and keeps the rest", async () => {
	await run(
		SUBAGENT_SCRIPT,
		["subagent_start"],
		JSON.stringify({
			...CODEX_SUBAGENT_INPUT,
			agent_id: "agent-1",
			agent_type: { nested: "secret" },
		}),
		subagentEnv(),
	);
	const { at: _at, ...rest } = parsedBody();
	expect(rest).toEqual({
		terminal: TERMINAL_ID,
		event: "subagent_start",
		agent_id: "agent-1",
	});
});

test("SubagentStart sends nothing for input that is not JSON, and exits 0", async () => {
	const { code } = await run(SUBAGENT_SCRIPT, ["subagent_start"], "no", subagentEnv());
	expect(code).toBe(0);
	expect(received).toHaveLength(0);
});

test.each(["user_prompt_submit", "stop"])(
	"%s sends the event alone, never its prompt or reply",
	async (event) => {
		const input = JSON.stringify({
			prompt: "secret prompt",
			last_assistant_message: "secret",
		});
		const { code } = await run(SUBAGENT_SCRIPT, [event], input, subagentEnv());
		expect(code).toBe(0);
		const { at: _at, ...rest } = parsedBody();
		expect(rest).toEqual({ terminal: TERMINAL_ID, event });
	},
);

test("the subagent hook sends nothing for input that is not JSON, and exits 0", async () => {
	const { code } = await run(
		SUBAGENT_SCRIPT,
		["pre_tool_use"],
		"not json",
		subagentEnv(),
	);
	expect(code).toBe(0);
	expect(received).toHaveLength(0);
});

test("the subagent hook reads its whole input, so the agent's write never fails", async () => {
	const big = JSON.stringify({
		tool_use_id: "toolu_1",
		tool_input: { prompt: "x".repeat(1024 * 1024) },
	});
	const { code } = await run(SUBAGENT_SCRIPT, ["pre_tool_use"], big, subagentEnv());
	expect(code).toBe(0);
	expect(received).toHaveLength(1);
});

test("outside a Portikus terminal, or with an odd event, the subagent hook does nothing", async () => {
	for (const [args, env] of [
		[["pre_tool_use"], { PORTIKUS_AGENT_RECEIVER: receiverUrl }],
		[["pre-tool-use; rm"], subagentEnv()],
		[[], subagentEnv()],
	] as const) {
		const { code } = await run(SUBAGENT_SCRIPT, [...args], AGENT_HOOK_INPUT, env);
		expect(code).toBe(0);
	}
	expect(received).toHaveLength(0);
});

test("without jq the subagent hook exits 0 silently", async () => {
	const bin = mkdtempSync(join(tmpdir(), "no-jq-"));
	for (const tool of ["date", "cat", "curl", "timeout"]) {
		const found = execFileSync("bash", ["-c", `command -v ${tool}`])
			.toString()
			.trim();
		symlinkSync(found, join(bin, tool));
	}
	const { code, stdout } = await run(
		SUBAGENT_SCRIPT,
		["pre_tool_use"],
		AGENT_HOOK_INPUT,
		{
			...subagentEnv(),
			PATH: bin,
		},
	);
	expect(code).toBe(0);
	expect(stdout).toBe("");
	expect(received).toHaveLength(0);
});

test("the subagent hook exits 0 within its second when the receiver never answers", async () => {
	const silent = createServer(() => {});
	await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
	try {
		const { code, ms } = await run(
			SUBAGENT_SCRIPT,
			["pre_tool_use"],
			AGENT_HOOK_INPUT,
			{
				...subagentEnv(),
				PORTIKUS_AGENT_RECEIVER: `http://127.0.0.1:${(silent.address() as AddressInfo).port}`,
			},
		);
		expect(code).toBe(0);
		expect(ms).toBeLessThan(2500);
	} finally {
		silent.closeAllConnections();
		await new Promise<void>((resolve) => silent.close(() => resolve()));
	}
});

const QUESTION_SCRIPT = fileURLToPath(
	new URL("../scripts/portikus-agent-question", import.meta.url),
);

const QUESTION_INPUT = JSON.stringify({
	session_id: "secret-session",
	transcript_path: "/home/student/.claude/projects/secret.jsonl",
	cwd: "/home/student/secret-project",
	permission_mode: "default",
	hook_event_name: "PreToolUse",
	tool_name: "AskUserQuestion",
	tool_use_id: "toolu_01",
	tool_input: {
		questions: [
			{
				question: "Which database?",
				header: "Database",
				multiSelect: false,
				options: [
					{ label: "SQLite", description: "A file" },
					{ label: "Postgres", description: "A server" },
				],
			},
		],
	},
});

const QUESTION_ENV = { PORTIKUS_TERMINAL: `pk-${TERMINAL_ID}` };

test("the question hook posts only the tool name, call id and input", async () => {
	const { code, stdout, stderr } = await run(QUESTION_SCRIPT, [], QUESTION_INPUT, {
		...QUESTION_ENV,
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
	});
	expect(code).toBe(0);
	// A 204 lets Claude Code ask in the terminal, so the hook prints nothing.
	expect(stdout).toBe("");
	expect(stderr).toBe("");
	expect(received).toHaveLength(1);
	expect(received[0]?.path).toBe(`/coding-agent-question?terminal=${TERMINAL_ID}`);
	const input = JSON.parse(QUESTION_INPUT) as Record<string, unknown>;
	expect(JSON.parse(received[0]?.body ?? "")).toEqual({
		tool_name: input.tool_name,
		tool_use_id: input.tool_use_id,
		tool_input: input.tool_input,
	});
	expect(received[0]?.body).not.toContain("secret");
});

test("the question hook prints the receiver's reply on a 200, and only then", async () => {
	const answer = JSON.stringify({
		hookSpecificOutput: { permissionDecision: "allow" },
	});
	respond = (response) =>
		response.writeHead(200, { "content-type": "application/json" }).end(answer);
	const answered = await run(QUESTION_SCRIPT, [], QUESTION_INPUT, {
		...QUESTION_ENV,
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
	});
	expect(answered.code).toBe(0);
	expect(JSON.parse(answered.stdout)).toEqual(JSON.parse(answer));

	for (const status of [400, 413, 500]) {
		respond = (response) => response.writeHead(status).end(answer);
		const refused = await run(QUESTION_SCRIPT, [], QUESTION_INPUT, {
			...QUESTION_ENV,
			PORTIKUS_AGENT_RECEIVER: receiverUrl,
		});
		expect(refused).toMatchObject({ code: 0, stdout: "", stderr: "" });
	}
});

test("in a chat tab the question hook exits at once and posts nothing", async () => {
	const { code, stdout, stderr, ms } = await run(QUESTION_SCRIPT, [], QUESTION_INPUT, {
		...QUESTION_ENV,
		PORTIKUS_CHAT_TAB: "1",
		PORTIKUS_AGENT_RECEIVER: receiverUrl,
	});
	expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
	expect(ms).toBeLessThan(1000);
	expect(received).toEqual([]);
});

test("the question hook exits 0 within a second when no receiver listens", async () => {
	const { code, stdout, stderr, ms } = await run(QUESTION_SCRIPT, [], QUESTION_INPUT, {
		...QUESTION_ENV,
		PORTIKUS_AGENT_RECEIVER: "http://127.0.0.1:1",
	});
	expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
	expect(ms).toBeLessThan(1000);
});

test("outside a Portikus terminal, or for input that is not JSON, the question hook does nothing", async () => {
	for (const [input, env] of [
		[QUESTION_INPUT, {}],
		["not json", QUESTION_ENV],
	] as const) {
		const result = await run(QUESTION_SCRIPT, [], input, {
			...env,
			PORTIKUS_AGENT_RECEIVER: receiverUrl,
		});
		expect(result).toMatchObject({ code: 0, stdout: "", stderr: "" });
	}
	expect(received).toEqual([]);
});

test("the question hook gives up 5 seconds before Claude Code's hook timeout", () => {
	const script = readFileSync(QUESTION_SCRIPT, "utf8");
	const maxTime = Number(/--max-time (\d+)/.exec(script)?.[1]);
	expect(maxTime * 1000).toBe(TERMINAL_QUESTION_TIMEOUT_MS - 5000);
});
