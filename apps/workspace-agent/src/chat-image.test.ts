import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CHAT_IMAGE_BYTES } from "@portikus/contracts";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { readChatImage, sniffImageType } from "./chat-image.js";
import { filesRoutes } from "./files-route.js";

/** Run once, just before the next open of a file named `shot.png`; a test arms it to swap a folder. */
const beforeShotOpen = vi.hoisted(() => ({
	run: null as (() => Promise<void>) | null,
}));

vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		open: async (...args: Parameters<typeof real.open>) => {
			if (String(args[0]).endsWith("shot.png")) {
				const run = beforeShotOpen.run;
				beforeShotOpen.run = null;
				await run?.();
			}
			return real.open(...args);
		},
	};
});

/**
 * SPEC.md §24.1: an assistant reply may show png, jpeg, gif or webp files
 * from the project or the student's home folder, and nothing else.
 */

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "portikus-chat-image-"));
	home = join(root, "home");
	project = join(home, "projects", "demo");
	await mkdir(join(project, ".portikus"), { recursive: true });
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function code(path: string): Promise<string> {
	try {
		await readChatImage(home, "demo", path);
		return "served";
	} catch (error) {
		return (error as { code: string }).code;
	}
}

test("a project-relative image is served with its type", async () => {
	await writeFile(join(project, ".portikus", "shot.png"), PNG);
	const image = await readChatImage(home, "demo", ".portikus/shot.png");
	expect(image.contentType).toBe("image/png");
	expect(image.body.equals(PNG)).toBe(true);
});

test("an absolute path anywhere under the home folder is served", async () => {
	await writeFile(join(home, "portfolio-screenshot.png"), PNG);
	expect(await code(join(home, "portfolio-screenshot.png"))).toBe("served");
});

test("a path outside the home folder is refused", async () => {
	await writeFile(join(root, "outside.png"), PNG);
	expect(await code(join(root, "outside.png"))).toBe("PATH_INVALID");
	expect(await code("../../../outside.png")).toBe("PATH_INVALID");
});

test("a symlink that leaves the home folder is refused", async () => {
	await writeFile(join(root, "secret.png"), PNG);
	await symlink(join(root, "secret.png"), join(project, "link.png"));
	await symlink(root, join(home, "out"));
	expect(await code("link.png")).toBe("PATH_INVALID");
	expect(await code(join(home, "out", "secret.png"))).toBe("PATH_INVALID");
});

test("SVG is refused, even renamed to .png", async () => {
	const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>';
	await writeFile(join(project, "logo.svg"), svg);
	await writeFile(join(project, "logo.png"), svg);
	expect(await code("logo.svg")).toBe("BAD_REQUEST");
	expect(await code("logo.png")).toBe("BAD_REQUEST");
});

test("an image past the 5 MiB cap is refused, and one at the cap is served", async () => {
	const big = Buffer.alloc(MAX_CHAT_IMAGE_BYTES + 1);
	PNG.copy(big);
	await writeFile(join(project, "big.png"), big);
	await writeFile(join(project, "edge.png"), big.subarray(0, MAX_CHAT_IMAGE_BYTES));
	expect(await code("big.png")).toBe("FILE_TOO_LARGE");
	expect(await code("edge.png")).toBe("served");
});

test("a missing file and a directory are refused", async () => {
	await mkdir(join(project, "dir.png"));
	expect(await code("missing.png")).toBe("FILE_NOT_FOUND");
	expect(await code("dir.png")).toBe("BAD_REQUEST");
});

test("a named pipe is refused at once instead of waiting for a writer", async () => {
	execFileSync("mkfifo", [join(project, "pipe.png")]);
	expect(await code("pipe.png")).toBe("BAD_REQUEST");
}, 2000);

test("a small image is read whole", async () => {
	await writeFile(join(project, "small.png"), PNG);
	const image = await readChatImage(home, "demo", "small.png");
	expect(image.body.length).toBe(PNG.length);
});

test("the bytes are sniffed for each allowed type", () => {
	expect(sniffImageType(PNG)).toBe("image/png");
	expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
	expect(sniffImageType(Buffer.from("GIF89a"))).toBe("image/gif");
	expect(sniffImageType(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
	expect(sniffImageType(Buffer.from("<html>"))).toBeNull();
});

test("the route serves an image and maps a refusal to its status", async () => {
	await writeFile(join(project, "shot.png"), PNG);
	const app = Fastify();
	await app.register(filesRoutes, { homeDir: home });
	const ok = await app.inject({ url: "/projects/demo/image?path=shot.png" });
	expect(ok.statusCode).toBe(200);
	expect(ok.headers["content-type"]).toBe("image/png");
	expect(ok.rawPayload.equals(PNG)).toBe(true);
	const missing = await app.inject({ url: "/projects/demo/image?path=nope.png" });
	expect(missing.statusCode).toBe(404);
	await app.close();
});

// SPEC.md §24.1, §24.6: a folder swapped for a link between the home-folder
// check and the open never serves a file from outside the home folder.
async function swapForOutside(folder: string): Promise<Buffer> {
	const outside = join(root, "outside");
	await mkdir(outside, { recursive: true });
	const secret = Buffer.concat([PNG, Buffer.from("outside")]);
	await writeFile(join(outside, "shot.png"), secret);
	beforeShotOpen.run = async () => {
		await rename(folder, `${folder}-held`);
		await symlink(outside, folder);
	};
	return secret;
}

test("an absolute path's folder swapped for a link after the check is never followed out", async () => {
	await mkdir(join(home, "pics"));
	await writeFile(join(home, "pics", "shot.png"), PNG);
	const secret = await swapForOutside(join(home, "pics"));
	const served = await readChatImage(
		home,
		"demo",
		join(home, "pics", "shot.png"),
	).catch(() => null);
	expect(served?.body.equals(secret)).not.toBe(true);
});

test("a project folder swapped for a link after the check is never followed out", async () => {
	await mkdir(join(project, "img"));
	await writeFile(join(project, "img", "shot.png"), PNG);
	const secret = await swapForOutside(join(project, "img"));
	const served = await readChatImage(home, "demo", "img/shot.png").catch(() => null);
	expect(served?.body.equals(secret)).not.toBe(true);
});

test("a link inside the home folder is still followed", async () => {
	await mkdir(join(home, "pics"));
	await writeFile(join(home, "pics", "real.png"), PNG);
	await symlink(join(home, "pics", "real.png"), join(project, "abs.png"));
	await symlink("../../pics/real.png", join(project, "rel.png"));
	await symlink(join(home, "pics"), join(home, "pics-link"));
	expect(await code("abs.png")).toBe("served");
	expect(await code("rel.png")).toBe("served");
	expect(await code(join(home, "pics-link", "real.png"))).toBe("served");
});
