/**
 * The home's instruction files belong to the student; only the platform's
 * own leftovers are removed (SPEC.md §3).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readFile,
	readlink,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	CLAUDE_INSTRUCTIONS,
	CODEX_INSTRUCTIONS,
	returnHomeInstructions,
} from "./agent-instructions.js";

/**
 * Lets a test swap the Claude file between the agent's read and its write,
 * which a student with a shell in the workspace can do.
 */
const swap = vi.hoisted(() => ({
	after: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("./bounded-read.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("./bounded-read.js")>();
	return {
		...original,
		readBounded: async (...args: Parameters<typeof original.readBounded>) => {
			const read = await original.readBounded(...args);
			await swap.after?.();
			return read;
		},
	};
});

let root: string;
let home: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "portikus-agent-instructions-"));
	home = join(root, "home");
	await mkdir(join(home, ".codex"), { recursive: true });
	await mkdir(join(home, ".claude"), { recursive: true });
});

afterEach(async () => {
	swap.after = undefined;
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
	return lstat(path).then(
		() => true,
		() => false,
	);
}

describe("returnHomeInstructions", () => {
	test("an empty home is left alone", async () => {
		await rm(join(home, ".codex"), { recursive: true });
		expect(await returnHomeInstructions(home)).toEqual([]);
		expect(await exists(join(home, ".codex"))).toBe(false);
	});

	test("a Claude file holding only the import line is removed", async () => {
		await writeFile(join(home, CLAUDE_INSTRUCTIONS), "@~/.codex/AGENTS.md\n");
		expect(await returnHomeInstructions(home)).toEqual([CLAUDE_INSTRUCTIONS]);
		expect(await exists(join(home, CLAUDE_INSTRUCTIONS))).toBe(false);
	});

	test("only the exact import line goes; the student's lines stay", async () => {
		await writeFile(
			join(home, CLAUDE_INSTRUCTIONS),
			"@~/.codex/AGENTS.md\nmy rule\n  @~/.codex/AGENTS.md\n@~/.codex/AGENTS.md extra\n",
		);
		await returnHomeInstructions(home);
		expect(await readFile(join(home, CLAUDE_INSTRUCTIONS), "utf8")).toBe(
			"my rule\n  @~/.codex/AGENTS.md\n@~/.codex/AGENTS.md extra\n",
		);
	});

	test("a Claude file without the import line is untouched", async () => {
		await writeFile(join(home, CLAUDE_INSTRUCTIONS), "only mine\n");
		expect(await returnHomeInstructions(home)).toEqual([]);
		expect(await readFile(join(home, CLAUDE_INSTRUCTIONS), "utf8")).toBe("only mine\n");
	});

	test("an unchanged copy of a past template is removed", async () => {
		const text = "old platform template\n";
		const hash = createHash("sha256").update(text).digest("hex");
		await writeFile(join(home, CODEX_INSTRUCTIONS), text);
		expect(await returnHomeInstructions(home, [hash])).toEqual([CODEX_INSTRUCTIONS]);
		expect(await exists(join(home, CODEX_INSTRUCTIONS))).toBe(false);
	});

	test("an edited Codex file survives", async () => {
		await writeFile(join(home, CODEX_INSTRUCTIONS), "student's AGENTS.md\n");
		expect(await returnHomeInstructions(home)).toEqual([]);
		expect(await readFile(join(home, CODEX_INSTRUCTIONS), "utf8")).toBe(
			"student's AGENTS.md\n",
		);
	});

	test("the import line goes with a removed past-template Codex copy", async () => {
		const text = "old platform template\n";
		const hash = createHash("sha256").update(text).digest("hex");
		await writeFile(join(home, CODEX_INSTRUCTIONS), text);
		await writeFile(join(home, CLAUDE_INSTRUCTIONS), "@~/.codex/AGENTS.md\nmine\n");
		expect(await returnHomeInstructions(home, [hash])).toEqual([
			CODEX_INSTRUCTIONS,
			CLAUDE_INSTRUCTIONS,
		]);
		expect(await readFile(join(home, CLAUDE_INSTRUCTIONS), "utf8")).toBe("mine\n");
	});

	test("the import line stays while the student's edited Codex file is kept", async () => {
		await writeFile(join(home, CODEX_INSTRUCTIONS), "student's AGENTS.md\n");
		await writeFile(join(home, CLAUDE_INSTRUCTIONS), "@~/.codex/AGENTS.md\nmine\n");
		expect(await returnHomeInstructions(home)).toEqual([]);
		expect(await readFile(join(home, CLAUDE_INSTRUCTIONS), "utf8")).toBe(
			"@~/.codex/AGENTS.md\nmine\n",
		);
	});

	test("a named pipe where a file belongs is skipped without blocking", async () => {
		const codex = join(home, CODEX_INSTRUCTIONS);
		const claude = join(home, CLAUDE_INSTRUCTIONS);
		execFileSync("mkfifo", [codex]);
		execFileSync("mkfifo", [claude]);
		expect(await returnHomeInstructions(home)).toEqual([]);
		expect((await lstat(codex)).isFIFO()).toBe(true);
		expect((await lstat(claude)).isFIFO()).toBe(true);
	});

	test("a named pipe in the Claude file alone is skipped without blocking", async () => {
		const claude = join(home, CLAUDE_INSTRUCTIONS);
		execFileSync("mkfifo", [claude]);
		expect(await returnHomeInstructions(home)).toEqual([]);
		expect((await lstat(claude)).isFIFO()).toBe(true);
	});

	test("a file far past any template's size is left alone and not read whole", async () => {
		const probe = await open(join(root, "probe"), "w");
		await probe.close();
		const readWhole = vi.spyOn(Object.getPrototypeOf(probe) as FileHandle, "readFile");
		const big = Buffer.alloc(10 * 1024 * 1024, 0x61);
		await writeFile(join(home, CODEX_INSTRUCTIONS), big);
		await writeFile(
			join(home, CLAUDE_INSTRUCTIONS),
			Buffer.concat([big, Buffer.from("\n")]),
		);
		expect(await returnHomeInstructions(home)).toEqual([]);
		expect((await lstat(join(home, CODEX_INSTRUCTIONS))).size).toBe(big.length);
		expect((await lstat(join(home, CLAUDE_INSTRUCTIONS))).size).toBe(big.length + 1);
		expect(readWhole).not.toHaveBeenCalled();
	});

	test("symbolic links are never followed or replaced", async () => {
		const target = join(root, "elsewhere.md");
		await writeFile(target, "@~/.codex/AGENTS.md\n");
		await symlink(target, join(home, CLAUDE_INSTRUCTIONS));
		await symlink(target, join(home, CODEX_INSTRUCTIONS));
		expect(await returnHomeInstructions(home)).toEqual([]);
		expect(await readlink(join(home, CLAUDE_INSTRUCTIONS))).toBe(target);
		expect(await readlink(join(home, CODEX_INSTRUCTIONS))).toBe(target);
		expect(await readFile(target, "utf8")).toBe("@~/.codex/AGENTS.md\n");
	});

	describe("a file swapped in between the read and the write", () => {
		const claude = () => join(home, CLAUDE_INSTRUCTIONS);

		async function swapInPipe(): Promise<void> {
			await unlink(claude());
			execFileSync("mkfifo", [claude()]);
		}

		/** Fail the test, not the run, if the agent blocks on the pipe. */
		async function withinTime<T>(work: Promise<T>): Promise<T | "hung"> {
			let timer: NodeJS.Timeout | undefined;
			const hung = new Promise<"hung">((resolve) => {
				timer = setTimeout(() => resolve("hung"), 2000);
			});
			try {
				return await Promise.race([work, hung]);
			} finally {
				clearTimeout(timer);
				// Opening the read end lets a blocked writer go, so a failure cannot hang the run.
				const reader = await open(claude(), constants.O_RDONLY | constants.O_NONBLOCK);
				await reader.close();
			}
		}

		test("a named pipe with no reader is skipped without blocking", async () => {
			await writeFile(claude(), "@~/.codex/AGENTS.md\nmine\n");
			swap.after = swapInPipe;
			expect(await withinTime(returnHomeInstructions(home))).toEqual([]);
			expect((await lstat(claude())).isFIFO()).toBe(true);
		});

		test("a named pipe with a reader is skipped and nothing is written to it", async () => {
			await writeFile(claude(), "@~/.codex/AGENTS.md\nmine\n");
			let reader: FileHandle | undefined;
			swap.after = async () => {
				await swapInPipe();
				reader = await open(claude(), constants.O_RDONLY | constants.O_NONBLOCK);
			};
			try {
				expect(await withinTime(returnHomeInstructions(home))).toEqual([]);
				const { bytesRead } = await (reader as FileHandle).read(
					Buffer.alloc(16),
					0,
					16,
				);
				expect(bytesRead).toBe(0);
			} finally {
				await reader?.close();
			}
		});

		test("an import-only file swapped for a pipe before its removal is skipped and not listed as changed", async () => {
			await writeFile(claude(), "@~/.codex/AGENTS.md\n");
			swap.after = swapInPipe;
			expect(await withinTime(returnHomeInstructions(home))).toEqual([]);
			expect((await lstat(claude())).isFIFO()).toBe(true);
		});

		test("a symbolic link is skipped and its target is left alone", async () => {
			const target = join(root, "elsewhere.md");
			await writeFile(target, "keep\n");
			await writeFile(claude(), "@~/.codex/AGENTS.md\nmine\n");
			swap.after = async () => {
				await unlink(claude());
				await symlink(target, claude());
			};
			expect(await returnHomeInstructions(home)).toEqual([]);
			expect(await readlink(claude())).toBe(target);
			expect(await readFile(target, "utf8")).toBe("keep\n");
		});
	});
});
