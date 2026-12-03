import { afterAll, beforeAll, expect } from "vitest";
import WebSocket from "ws";
import { type FakeAgent, startFakeAgent } from "./index.js";

const TOKEN = "fake-chat-token";

/** A fake agent for this test file, and a client for its chat sockets. */
export function useFakeChatAgent() {
	let agent: FakeAgent;
	beforeAll(async () => {
		agent = await startFakeAgent(TOKEN);
	});
	afterAll(async () => {
		await agent.close();
	});

	return {
		get port() {
			return agent.port;
		},

		/** A fresh chat of its own, so a test that answers its cards leaves the others alone. */
		async newChat(
			id: string,
			codingAgent: "claude" | "codex" = "claude",
		): Promise<void> {
			await fetch(`http://127.0.0.1:${agent.port}/terminals`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${TOKEN}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					id,
					cwd: "/home/student",
					theme: "dark",
					timezone: "UTC",
					agent: codingAgent,
					kind: "chat",
				}),
			});
		},

		connect(id: string): Promise<{ ws: WebSocket; frames: string[] }> {
			const ws = new WebSocket(`ws://127.0.0.1:${agent.port}/terminals/${id}/chat`, {
				headers: { authorization: `Bearer ${TOKEN}` },
			});
			const frames: string[] = [];
			ws.on("message", (data) => frames.push(data.toString()));
			return new Promise((resolve) => ws.once("open", () => resolve({ ws, frames })));
		},
	};
}

export const types = (frames: string[]) =>
	frames.map((one) => JSON.parse(one).type as string);

/** Wait for the last frame every attach sends; sign-in and context follow it only when set. */
export const untilAttached = (client: { frames: string[] }) =>
	expect.poll(() => types(client.frames).includes("mcp")).toBe(true);
