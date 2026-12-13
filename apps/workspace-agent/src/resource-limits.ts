/**
 * The process cap and OOM score a check or a language server runs under
 * (ADR 0035). The cap matches the terminals unit's TasksMax=1700 in
 * infra/workspace-image/portikus.yaml (SPEC.md §19.3), so a fork bomb runs
 * out of processes before the agent cannot fork. The score is well above
 * the agent's 0, so the kernel picks the student's program first when the
 * container runs out of memory; an unprivileged process may raise its own.
 */

export const MAX_PROCESSES = 1700;
export const OOM_SCORE_ADJ = "500";

// Absolute, because a student's PATH can start with a project folder such
// as .venv/bin, which must not supply its own prlimit or choom.
const PRLIMIT = "/usr/bin/prlimit";
const CHOOM = "/usr/bin/choom";

/**
 * The program and arguments that run `command` confined. prlimit and choom
 * each exec the next, so the pid spawned is the command's own.
 */
export function confinedCommand(
	command: string,
	args: readonly string[],
	maxProcesses: number = MAX_PROCESSES,
): { file: string; args: string[] } {
	return {
		file: PRLIMIT,
		args: [
			`--nproc=${maxProcesses}:${maxProcesses}`,
			"--",
			CHOOM,
			"-n",
			OOM_SCORE_ADJ,
			"--",
			command,
			...args,
		],
	};
}
