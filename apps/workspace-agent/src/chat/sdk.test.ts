import { afterEach, expect, test, vi } from "vitest";

const calls = vi.hoisted(() => [] as { options?: { env?: Record<string, string> } }[]);
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
	query: (params: { options?: { env?: Record<string, string> } }) => {
		calls.push(params);
		return {};
	},
	getSessionInfo: vi.fn(),
	getSessionMessages: vi.fn(),
	getSubagentMessages: vi.fn(),
	listSubagents: vi.fn(),
	renameSession: vi.fn(),
}));

const { realSdk } = await import("./sdk.js");

afterEach(() => {
	calls.length = 0;
	vi.unstubAllEnvs();
});

test("Claude Code starts with the student's environment, not the agent's NODE_ENV", () => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("PORTIKUS_CHAT_TAB", "1");
	realSdk.query({ prompt: "hi", options: { cwd: "/tmp" } });
	const env = calls[0]?.options?.env;
	expect(env).toBeDefined();
	expect(env?.NODE_ENV).toBeUndefined();
	// Set by the chat host on purpose, so it must still reach Claude Code.
	expect(env?.PORTIKUS_CHAT_TAB).toBe("1");
	expect(env?.PATH).toBe(process.env.PATH);
});

test("a caller's own env cannot replace the student's environment", () => {
	vi.stubEnv("NODE_ENV", "production");
	realSdk.query({
		prompt: "hi",
		options: { cwd: "/tmp", env: { NODE_ENV: "production", ONLY: "1" } },
	});
	const env = calls[0]?.options?.env;
	expect(env?.NODE_ENV).toBeUndefined();
	expect(env?.ONLY).toBeUndefined();
	expect(env?.PATH).toBe(process.env.PATH);
});
