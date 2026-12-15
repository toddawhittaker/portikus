import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CHAT_IMAGE_BYTES } from "@portikus/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { userContent } from "../attachments.js";
import { codexInput } from "./input.js";

/** Codex takes the same chat images as Claude, and no others (SPEC.md §9.7, §24.6). */

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

let home: string;
let project: string;

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "pk-codex-input-"));
	project = join(home, "projects", "demo");
	await mkdir(join(project, "folder.png"), { recursive: true });
	await writeFile(
		join(project, "ok.png"),
		Buffer.concat([PNG_SIGNATURE, Buffer.alloc(8)]),
	);
	await writeFile(join(project, "text.png"), "just some text");
	await writeFile(
		join(project, "exact.png"),
		Buffer.concat([PNG_SIGNATURE, Buffer.alloc(MAX_CHAT_IMAGE_BYTES - 8)]),
	);
	await writeFile(
		join(project, "huge.png"),
		Buffer.concat([PNG_SIGNATURE, Buffer.alloc(MAX_CHAT_IMAGE_BYTES - 7)]),
	);
	execFileSync("mkfifo", [join(project, "pipe.png")]);
});

afterAll(async () => {
	await rm(home, { recursive: true, force: true });
});

describe("Codex image attachments", () => {
	test("an image Claude accepts is handed to Codex by path", async () => {
		const input = await codexInput(home, project, "look", [{ path: "ok.png" }]);
		expect(input).toEqual([
			{ type: "text", text: "look\n\nAttached file: ok.png", text_elements: [] },
			{ type: "localImage", path: join(project, "ok.png") },
		]);
	});

	test("an image of exactly the size cap is accepted", async () => {
		await expect(
			codexInput(home, project, "", [{ path: "exact.png" }]),
		).resolves.toHaveLength(2);
	});

	test.each([
		["huge.png", /too large/],
		["text.png", /not the image/],
		["folder.png", /too large/],
		["pipe.png", /too large/],
	])("%s is refused with the Claude chat's error", async (path, message) => {
		await expect(codexInput(home, project, "", [{ path }])).rejects.toThrow(message);
		await expect(userContent(home, project, "", [{ path }])).rejects.toThrow(message);
	});
});
