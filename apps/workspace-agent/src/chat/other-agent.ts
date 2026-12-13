import type { CodingAgent } from "@portikus/contracts";

/** The coding agent a chat swaps to from `agent` (SPEC.md §10.8). */
export function otherAgent(agent: CodingAgent): CodingAgent {
	return agent === "claude" ? "codex" : "claude";
}
