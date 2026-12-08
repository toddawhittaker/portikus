import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAX_CHAT_SHELL_COMMAND_CHARS,
	MAX_CHAT_SHELL_OUTPUT_CHARS,
} from "@portikus/contracts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	bashInputText,
	bashOutputText,
	capOutputForModel,
	MAX_MODEL_SHELL_OUTPUT_CHARS,
	parseBashInput,
	parseBashOutput,
	runShellCommand,
	shellRefusal,
	shellTranscript,
} from "./shell-command.js";

/** A `!` command runs as the student, in the project, within limits (ADR 0073). */

let dir: string;
beforeEach(async () => {
	dir = await realpath(await mkdtemp(join(tmpdir(), "pk-shell-")));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("running a command", () => {
	test("it gets no NODE_ENV from the agent's own environment", async () => {
		vi.stubEnv("NODE_ENV", "production");
		try {
			const run = await runShellCommand("printenv NODE_ENV || echo unset", {
				cwd: dir,
				shell: "/bin/bash",
			});
			expect(run.output).toBe("unset\n");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("it runs in the project folder and keeps stdout and stderr in arrival order", async () => {
		const run = await runShellCommand("pwd; echo out; echo err >&2; echo again", {
			cwd: dir,
			shell: "/bin/bash",
		});
		expect(run).toEqual({
			output: `${dir}\nout\nerr\nagain\n`,
			exitCode: 0,
			stopped: false,
			signal: null,
			truncated: false,
			timedOut: false,
		});
	});

	test("a failing command reports its exit code", async () => {
		const run = await runShellCommand("exit 3", { cwd: dir, shell: "/bin/bash" });
		expect(run.exitCode).toBe(3);
	});

	test("output past the cap is cut and marked, and the command still finishes", async () => {
		const run = await runShellCommand(
			"head -c 5000 /dev/zero | tr '\\0' x; echo; exit 0",
			{
				cwd: dir,
				shell: "/bin/bash",
				maxChars: 100,
			},
		);
		expect(run.output).toBe("x".repeat(100));
		expect(run.truncated).toBe(true);
		expect(run.exitCode).toBe(0);
	});

	test("a command past the time limit is killed with its whole process group", async () => {
		const marker = join(dir, "survived");
		const started = Date.now();
		const run = await runShellCommand(
			`echo begun; (sleep 4; touch ${marker}) & sleep 30`,
			{
				cwd: dir,
				shell: "/bin/bash",
				timeoutMs: 2000,
			},
		);
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(run).toMatchObject({ output: "begun\n", exitCode: null, timedOut: true });
		await new Promise((resolve) => setTimeout(resolve, 3000));
		expect(existsSync(marker)).toBe(false);
	}, 20_000);

	test("aborting stops the command and its process group at once", async () => {
		const marker = join(dir, "survived");
		const stop = new AbortController();
		const started = Date.now();
		const running = runShellCommand(`(sleep 3; touch ${marker}) & sleep 600`, {
			cwd: dir,
			shell: "/bin/bash",
			signal: stop.signal,
		});
		setTimeout(() => stop.abort(), 300);
		const run = await running;
		expect(Date.now() - started).toBeLessThan(5000);
		expect(run).toMatchObject({ exitCode: null, stopped: true, timedOut: false });
		expect(bashOutputText(run)).toContain("<bash-stderr>Stopped</bash-stderr>");
		await new Promise((resolve) => setTimeout(resolve, 3500));
		expect(existsSync(marker)).toBe(false);
	}, 20_000);

	test("a command killed by a signal is recorded as stopped by it", async () => {
		const run = await runShellCommand("kill -USR1 $$", {
			cwd: dir,
			shell: "/bin/bash",
		});
		expect(run).toMatchObject({ exitCode: null, signal: "SIGUSR1", stopped: false });
		expect(bashOutputText(run)).toContain("Stopped by signal SIGUSR1");
		expect(parseBashOutput(bashOutputText(run))).toMatchObject({ exitCode: null });
	});

	test("a background job left running does not hold the command open", async () => {
		const started = Date.now();
		const run = await runShellCommand("sleep 30 & echo done", {
			cwd: dir,
			shell: "/bin/bash",
			timeoutMs: 10_000,
		});
		expect(Date.now() - started).toBeLessThan(5000);
		expect(run).toMatchObject({ output: "done\n", exitCode: 0, timedOut: false });
	});

	test("a process that leaves the group with setsid does not hold the run open", async () => {
		const started = Date.now();
		const run = await runShellCommand("setsid sleep 30 & echo started; exit 5", {
			cwd: dir,
			shell: "/bin/bash",
			timeoutMs: 20_000,
		});
		expect(Date.now() - started).toBeLessThan(8000);
		expect(run).toMatchObject({ output: "started\n", exitCode: 5, timedOut: false });
	}, 20_000);

	test("the time limit holds even when an escaped process keeps the pipe", async () => {
		const started = Date.now();
		const run = await runShellCommand("setsid sleep 30 & sleep 30", {
			cwd: dir,
			shell: "/bin/bash",
			timeoutMs: 1000,
		});
		expect(Date.now() - started).toBeLessThan(8000);
		expect(run).toMatchObject({ exitCode: null, timedOut: true });
	}, 20_000);

	test("a shell that cannot start is reported, not thrown", async () => {
		const run = await runShellCommand("true", {
			cwd: dir,
			shell: join(dir, "no-shell"),
		});
		expect(run.exitCode).toBeNull();
		expect(run.output).toContain("could not start");
	});
});

describe("the transcript form", () => {
	test("a command and its output read back as they were", () => {
		expect(parseBashInput(bashInputText("ls -la"))).toBe("ls -la");
		const ok = { output: "a\n", exitCode: 0, truncated: false, timedOut: false };
		expect(parseBashOutput(bashOutputText(ok))).toEqual({
			output: "a\n",
			exitCode: 0,
			truncated: false,
		});
		const failed = { output: "", exitCode: 2, truncated: true, timedOut: false };
		expect(bashOutputText(failed)).toContain("Exit code 2");
		expect(parseBashOutput(bashOutputText(failed))).toEqual({
			output: "",
			exitCode: 2,
			truncated: true,
		});
		const stopped = { output: "x", exitCode: null, truncated: false, timedOut: true };
		expect(parseBashOutput(bashOutputText(stopped))).toMatchObject({ exitCode: null });
		const byStudent = { ...stopped, timedOut: false, stopped: true };
		expect(parseBashOutput(bashOutputText(byStudent))).toEqual({
			output: "x",
			exitCode: null,
			truncated: false,
		});
	});

	test("Claude Code's own bash-mode stderr is shown with the output", () => {
		expect(
			parseBashOutput(
				"<bash-stdout>a\n</bash-stdout><bash-stderr>oops\n</bash-stderr>",
			),
		).toEqual({ output: "a\noops\n", exitCode: 0, truncated: false });
	});

	test("ordinary text is neither", () => {
		expect(parseBashInput("hello")).toBeNull();
		expect(parseBashOutput("<bash-stdout>x</bash-stdout>")).toBeNull();
	});

	test("both appends start no turn, and the command keeps the item's id", () => {
		const [input, output] = shellTranscript("id-1", "ls", {
			output: "",
			exitCode: 0,
			truncated: false,
			timedOut: false,
		});
		expect(input).toMatchObject({
			uuid: "id-1",
			shouldQuery: false,
			parent_tool_use_id: null,
			message: { role: "user", content: "<bash-input>ls</bash-input>" },
		});
		expect(output?.shouldQuery).toBe(false);
		expect(output?.uuid).not.toBe("id-1");
	});
});

/** Claude reads at most 30,000 characters of a command's output; the student sees all of it (SPEC.md 10.2, ADR 0073). */
describe("the output Claude reads", () => {
	const cutNote = /^\[\.\.\. (\d+) lines cut \.\.\.\]$/m;
	/** `seq`-like text: one numbered line each, cut to exactly `size` characters. */
	const lines = (size: number) => {
		let text = "";
		for (let n = 1; text.length < size; n++) text += `${n}\n`;
		return text.slice(0, size);
	};

	test("the limit is 30,000 characters", () => {
		expect(MAX_MODEL_SHELL_OUTPUT_CHARS).toBe(30_000);
	});

	test("output of exactly 30,000 characters passes through unchanged", () => {
		const text = lines(30_000);
		expect(capOutputForModel(text)).toBe(text);
		expect(capOutputForModel("")).toBe("");
	});

	test("one character more is cut, keeping the start and the end", () => {
		const text = lines(30_001);
		const capped = capOutputForModel(text);
		expect(capped).not.toBe(text);
		expect(capped).toMatch(cutNote);
		expect(capped.startsWith(text.slice(0, 13_000))).toBe(true);
		expect(capped.endsWith(text.slice(-13_000))).toBe(true);
	});

	test("65,536 characters come to at most 30,000 plus the note, with a correct count", () => {
		const text = lines(MAX_CHAT_SHELL_OUTPUT_CHARS);
		const capped = capOutputForModel(text);
		const note = cutNote.exec(capped)?.[0] ?? "";
		expect(note).not.toBe("");
		expect(capped.length - note.length - 1).toBeLessThanOrEqual(30_000);
		const [head, tail] = capped.split(`${note}\n`) as [string, string];
		expect(head.endsWith("\n")).toBe(true);
		// The kept parts are whole lines of the original, in order.
		expect(text.startsWith(head)).toBe(true);
		expect(text.endsWith(tail)).toBe(true);
		const count = (part: string) => part.split("\n").length - 1;
		expect(note).toBe(`[... ${count(text) - count(head) - count(tail)} lines cut ...]`);
	});

	test("a cut inside a long line counts the partial lines at both ends", () => {
		// No line break within 1,000 characters of either cut point.
		const text = `${"a".repeat(20_000)}\n${"b".repeat(20_000)}\n`;
		expect(capOutputForModel(text)).toBe(
			`${"a".repeat(15_000)}\n[... 2 lines cut ...]\n${"b".repeat(14_999)}\n`,
		);
	});

	test("a cut is moved inward to a line break within 1,000 characters", () => {
		const text = `${"a".repeat(14_500)}\n${"b".repeat(40_000)}\n${"c".repeat(500)}\n${"d".repeat(14_000)}`;
		expect(capOutputForModel(text)).toBe(
			`${"a".repeat(14_500)}\n[... 1 lines cut ...]\n${"c".repeat(500)}\n${"d".repeat(14_000)}`,
		);
	});

	test("a surrogate pair at a cut point stays whole", () => {
		const pair = "\u{1F600}";
		// The head cut at 15,000 would land between the two halves.
		const atHead = `${"a".repeat(14_999)}${pair}${"a".repeat(20_000)}${"z".repeat(15_000)}`;
		// The tail cut, 15,000 from the end, would land between the two halves.
		const atTail = `${"z".repeat(35_000)}${pair}${"a".repeat(14_999)}`;
		for (const text of [atHead, atTail]) {
			const capped = capOutputForModel(text);
			expect(capped).toMatch(cutNote);
			expect(capped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
			expect(capped).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
		}
	});

	test("the transcript is capped but the run, and so the shell event, keeps all of it", async () => {
		const run = await runShellCommand("seq 1 20000", { cwd: dir, shell: "/bin/bash" });
		expect(run.output).toHaveLength(MAX_CHAT_SHELL_OUTPUT_CHARS);
		const text = bashOutputText(run);
		expect(text).toContain("lines cut ...]");
		expect(text.length).toBeLessThan(30_300);
		expect(run.output).toHaveLength(MAX_CHAT_SHELL_OUTPUT_CHARS);
	});
});

describe("when a command is refused", () => {
	test("the busy message names the agent, and the other refusals are the same for both", () => {
		expect(shellRefusal("Claude", "ls", 0, true)).toBe(
			"A shell command cannot run while Claude is working. Wait, or stop it first.",
		);
		expect(shellRefusal("Codex", "ls", 0, true)).toBe(
			"A shell command cannot run while Codex is working. Wait, or stop it first.",
		);
		for (const name of ["Claude", "Codex"]) {
			expect(shellRefusal(name, "ls", 1, false)).toBe(
				"A shell command cannot carry attachments.",
			);
			expect(
				shellRefusal(name, "x".repeat(MAX_CHAT_SHELL_COMMAND_CHARS + 1), 0, false),
			).toBe("That shell command is too long.");
			expect(shellRefusal(name, "ls", 0, false)).toBeNull();
		}
	});
});
