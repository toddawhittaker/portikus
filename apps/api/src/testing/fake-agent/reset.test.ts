import { afterAll, beforeAll, expect, test } from "vitest";
import WebSocket from "ws";
import { type FakeAgent, startFakeAgent } from "./index.js";

/** `reset` is what lets every API suite start on an agent as new (STACK.md section 13). */

const TOKEN = "reset-test-token";
let agent: FakeAgent;

beforeAll(async () => {
	agent = await startFakeAgent(TOKEN);
});

afterAll(async () => {
	await agent.close();
});

test("reset forgets what a test seeded, recorded and switched, and keeps the agent answering", async () => {
	agent.projects.set("seeded", { isGitRepo: true });
	agent.files.set("seeded/a.txt", { type: "file", content: Buffer.from("x") });
	agent.terminals.set("t1", { cwd: "/", theme: "dark", timezone: "UTC" });
	agent.listening.set("key", []);
	agent.processes.set("", []);
	agent.logLevels.push("debug");
	agent.failCreateWith = "INVALID_CWD";
	agent.failForward = true;
	agent.eventLimit = true;
	agent.baselineReply = { baselineObjectId: "abc", baselineHead: "main" };
	await fetch(`http://127.0.0.1:${agent.port}/health`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(agent.requests).toHaveLength(1);

	agent.reset();

	expect(agent.projects.size).toBe(0);
	expect(agent.files.size).toBe(0);
	expect(agent.terminals.size).toBe(0);
	expect(agent.listening.size).toBe(0);
	expect(agent.processes.size).toBe(0);
	expect(agent.logLevels).toEqual([]);
	expect(agent.requests).toEqual([]);
	expect(agent.failCreateWith).toBeNull();
	expect(agent.failForward).toBe(false);
	expect(agent.eventLimit).toBe(false);
	expect(agent.baselineReply).toEqual({ baselineObjectId: null, baselineHead: null });
	const health = await fetch(`http://127.0.0.1:${agent.port}/health`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(health.status).toBe(200);
});

test("reset forgets a chat's received messages, so a later test starts on a chat as new", async () => {
	const id = "550e8400-e29b-41d4-a716-4466554400f5";
	const base = `http://127.0.0.1:${agent.port}`;
	const created = await fetch(`${base}/terminals`, {
		method: "POST",
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify({
			id,
			cwd: "/home/student",
			theme: "dark",
			timezone: "UTC",
			agent: "claude",
			kind: "chat",
		}),
	});
	expect(created.ok).toBe(true);
	const ws = new WebSocket(`ws://127.0.0.1:${agent.port}/terminals/${id}/chat`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	await new Promise((resolve) => ws.once("open", resolve));
	ws.send(JSON.stringify({ type: "send", text: "hello", attachments: [] }));
	const received = async () =>
		(
			(await (await fetch(`${base}/__test/chats/${id}/received`)).json()) as {
				received: string[];
			}
		).received;
	await expect.poll(async () => (await received()).length).toBe(1);
	ws.close();

	agent.reset();

	expect(await received()).toEqual([]);
});
