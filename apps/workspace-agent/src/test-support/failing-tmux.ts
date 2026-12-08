import { execFile } from "node:child_process";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Put `script` first on PATH as `tmux`; returns a function that puts PATH back. */
async function shimTmux(script: (real: string) => string): Promise<() => void> {
	const real = (await run("sh", ["-c", "command -v tmux"])).stdout.trim();
	const dir = await mkdtemp(join(tmpdir(), "pk-tmux-shim-"));
	const file = join(dir, "tmux");
	await writeFile(file, script(real));
	await chmod(file, 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${dir}:${path ?? ""}`;
	return () => {
		process.env.PATH = path;
	};
}

/**
 * Put a `tmux` first on PATH that fails any call whose arguments, or whose
 * commands read from standard input, contain `fail`, and runs the real tmux
 * for every other call. Returns a function that puts PATH back.
 */
export async function failingTmux(fail: string): Promise<() => void> {
	return shimTmux(
		(real) => `#!/bin/sh
refuse() { echo "refused by the test" >&2; exit 1; }
case " $* " in *'${fail}'*) refuse;; esac
case " $* " in *' source-file - '*)
	input=$(cat)
	case "$input" in *'${fail}'*) refuse;; esac
	printf '%s\\n' "$input" | exec '${real}' "$@";;
esac
exec '${real}' "$@"
`,
	);
}

/**
 * Put a `tmux` first on PATH that appends each call's arguments, one call
 * per line, to `log`, then runs the real tmux with the same input.
 */
export async function recordingTmux(log: string): Promise<() => void> {
	return shimTmux(
		(real) => `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
exec '${real}' "$@"
`,
	);
}
