import { expect, test } from "vitest";
import { otherAgent } from "./other-agent.js";

test("each coding agent's other is the one it is not", () => {
	expect(otherAgent("claude")).toBe("codex");
	expect(otherAgent("codex")).toBe("claude");
});
