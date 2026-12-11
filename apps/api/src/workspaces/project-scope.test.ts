import {
	AgentErrorCode,
	NOT_A_REPOSITORY_MESSAGE,
	UNKNOWN_REF_MESSAGE,
} from "@portikus/contracts";
import type { FastifyReply } from "fastify";
import { describe, expect, test, vi } from "vitest";
import { AgentCallError } from "../agent-client.js";
import { sendAgentError } from "./project-scope.js";

function fakeReply() {
	const reply = { status: vi.fn(), send: vi.fn() };
	reply.status.mockReturnValue(reply);
	return reply;
}

describe("sendAgentError", () => {
	test("reports an agent-side INTERNAL failure as a 500, not as unreachable", () => {
		const reply = fakeReply();
		sendAgentError(
			reply as unknown as FastifyReply,
			new AgentCallError("INTERNAL", "boom"),
		);
		expect(reply.status).toHaveBeenCalledWith(500);
		expect(reply.send).toHaveBeenCalledWith({
			code: "INTERNAL",
			message: "The workspace could not complete that request.",
		});
	});

	test("never relays the agent's own message, for any code", () => {
		// Built at run time: the marker stands for text a workspace wrote.
		const marker = `marker-${Math.random().toString(36).slice(2)}`;
		for (const code of AgentErrorCode.options) {
			const reply = fakeReply();
			sendAgentError(
				reply as unknown as FastifyReply,
				new AgentCallError(code, `fatal: ${marker}`),
			);
			expect(JSON.stringify(reply.send.mock.calls)).not.toContain(marker);
		}
	});

	test.each([UNKNOWN_REF_MESSAGE, NOT_A_REPOSITORY_MESSAGE])(
		"relays the agent's fixed message %j, which carries no workspace text",
		(message) => {
			const reply = fakeReply();
			sendAgentError(
				reply as unknown as FastifyReply,
				new AgentCallError("BAD_REQUEST", message),
			);
			expect(reply.send).toHaveBeenCalledWith({ code: "VALIDATION_FAILED", message });
		},
	);

	test("replaces any other BAD_REQUEST message, even one that starts like a fixed one", () => {
		const reply = fakeReply();
		sendAgentError(
			reply as unknown as FastifyReply,
			new AgentCallError(
				"BAD_REQUEST",
				`${NOT_A_REPOSITORY_MESSAGE} /home/student/secret`,
			),
		);
		const body = reply.send.mock.calls[0]?.[0] as { code: string; message: string };
		expect(body.code).toBe("VALIDATION_FAILED");
		expect(body.message).not.toContain("secret");
		expect(body.message).not.toBe(NOT_A_REPOSITORY_MESSAGE);
	});

	test.each([
		["GIT_AUTH_REQUIRED", "That repository needs a sign-in."],
		["GIT_REPO_NOT_FOUND", "No repository was found at that address."],
		["GIT_UNREACHABLE", "The workspace could not reach that address."],
		["GIT_TIMED_OUT", "Git took too long"],
		["GIT_OUTPUT_TOO_LARGE", "Git printed more"],
		["GIT_FAILED", "Git could not finish"],
	] as const)("a %s clone failure reads as a useful GIT_FAILED", (code, words) => {
		const reply = fakeReply();
		sendAgentError(reply as unknown as FastifyReply, new AgentCallError(code, "x"));
		expect(reply.status).toHaveBeenCalledWith(400);
		const body = reply.send.mock.calls[0]?.[0] as { code: string; message: string };
		expect(body.code).toBe("GIT_FAILED");
		expect(body.message).toContain(words);
	});

	test("a COPY_FAILED duplicate failure says the copy failed, not that Git did", () => {
		const reply = fakeReply();
		sendAgentError(
			reply as unknown as FastifyReply,
			new AgentCallError("COPY_FAILED", "cp: /home/student/secret: Permission denied"),
		);
		expect(reply.status).toHaveBeenCalledWith(500);
		const body = reply.send.mock.calls[0]?.[0] as { code: string; message: string };
		expect(body.code).toBe("COPY_FAILED");
		expect(body.message).toContain("could not be copied");
		expect(body.message).not.toContain("Git");
		expect(body.message).not.toContain("secret");
	});

	test("still reports an unreachable agent as AGENT_UNAVAILABLE", () => {
		const reply = fakeReply();
		sendAgentError(
			reply as unknown as FastifyReply,
			new AgentCallError("AGENT_UNAVAILABLE", "timed out"),
		);
		expect(reply.status).toHaveBeenCalledWith(503);
	});
});
