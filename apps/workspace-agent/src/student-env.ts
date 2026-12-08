import { AgentConfigSchema } from "@portikus/config";

/**
 * Variables that configure the agent itself and mean something else to a
 * student's tools: every setting the agent's config reads (NODE_ENV,
 * PORT, LOG_LEVEL and the rest) and the private run directory systemd
 * gives the agent's unit. A dev server that inherits NODE_ENV=production
 * runs as a production build.
 */
export const AGENT_ONLY_VARIABLES: readonly string[] = [
	...Object.keys(AgentConfigSchema.shape),
	"RUNTIME_DIRECTORY",
];

/**
 * The environment a process the agent starts for the student gets: the
 * agent's own, less the agent-only variables, so it matches what a student
 * terminal sees (SPEC.md §18.1).
 */
export function studentEnv(
	source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(source)) {
		if (value !== undefined && !AGENT_ONLY_VARIABLES.includes(name)) env[name] = value;
	}
	return env;
}
