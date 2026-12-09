import {
	createServer,
	get as httpGet,
	type RequestListener,
	type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import {
	MAX_CHAT_IMAGE_BYTES,
	MAX_EDITOR_FILE_BYTES,
	MAX_TREE_ENTRIES,
	MAX_UPLOAD_BYTES,
} from "@portikus/contracts";
import { dbTest, hasTestDb } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { beforeEach, expect, test, vi } from "vitest";
import { oneFileZip } from "../testing/fake-agent/index.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";
import { INLINE_CSP, inlineType } from "../workspaces/file-relay.js";

/**
 * File routes (SPEC.md §11.1, §11.2, §13.5). The control plane brokers every
 * call to the workspace agent and no one but the owner gets through
 * (SPEC.md §5.2, §24.6).
 */

const skip = !hasTestDb();
const AGENT_TOKEN = "fake-agent-token";

let alice: CookieJar;
let workspaceId: string;
let projectId: string;

/** The sha256 the fake agent uses as an etag, so a test can predict one. */
async function etagOf(content: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(content),
	);
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

async function makeRunningWorkspace(jar: CookieJar): Promise<string> {
	const id = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(jar, PUBLIC_URL),
		})
	).json().id;
	await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			agent_token: AGENT_TOKEN,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", id)
		.execute();
	return id;
}

/** Put a file straight into the fake agent's filesystem, parents and all. */
function seed(slug: string, path: string, content: string) {
	let walked = "";
	for (const part of path.split("/").slice(0, -1)) {
		walked = walked === "" ? part : `${walked}/${part}`;
		world.agent.files.set(`${slug}/${walked}`, { type: "dir" });
	}
	world.agent.files.set(`${slug}/${path}`, {
		type: "file",
		content: Buffer.from(content, "utf8"),
	});
}

function url(route: string, query = ""): string {
	return `/workspaces/${workspaceId}/projects/${projectId}/${route}${query}`;
}

function get(jar: CookieJar, route: string, query = "") {
	return world.app.inject({
		method: "GET",
		url: url(route, query),
		headers: { cookie: jar.cookieHeader() },
	});
}

/**
 * A stand-in upstream that is not the fake agent: a plain HTTP server the
 * test drives directly, so a wedged, rude or dead agent can be tried.
 */
async function startStub(handler: RequestListener): Promise<Server> {
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	return server;
}

/** An API server whose workspaces talk to `agentPort`, listening on its own. */
async function appAgainst(agentPort: number): Promise<{
	origin: string;
	close: () => Promise<void>;
}> {
	const other = buildTestServer(world.db, world.mock.issuer, { AGENT_PORT: agentPort });
	await other.listen({ port: 0, host: "127.0.0.1" });
	const port = (other.server.address() as AddressInfo).port;
	return { origin: `http://127.0.0.1:${port}`, close: () => other.close() };
}

const world = useApiWorld({ agent: AGENT_TOKEN });

beforeEach(async () => {
	if (skip) return;
	world.agent.projects.clear();
	world.agent.files.clear();
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	workspaceId = await makeRunningWorkspace(alice);
	projectId = (
		await world.app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/projects`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { name: "lab", source: "new" },
		})
	).json().id;
});

dbTest("the owner reads a tree and a file with its etag", async () => {
	seed("lab", "README.md", "# lab\n");
	seed("lab", "src/main.ts", "export {};\n");

	const tree = await get(alice, "tree");
	expect(tree.statusCode).toBe(200);
	// Directories come first, then files, both alphabetical (SPEC.md §11.2).
	expect(tree.json().entries.map((entry: { name: string }) => entry.name)).toEqual([
		"src",
		"README.md",
	]);
	expect(tree.json().truncated).toBe(false);

	const nested = await get(alice, "tree", "?path=src");
	expect(nested.json().entries).toEqual([
		{ name: "main.ts", type: "file", size: 11, mtimeMs: 0 },
	]);

	const file = await get(alice, "file", "?path=README.md");
	expect(file.statusCode).toBe(200);
	expect(file.body).toBe("# lab\n");
	expect(file.headers.etag).toBe(await etagOf("# lab\n"));
	// The editor saves conditionally on that etag, so no proxy in front of the
	// API may rewrite it: Caddy's gzip compression appends "-gzip" to an etag
	// it compresses, and the next save would then be refused as a conflict
	// nobody caused (SPEC.md §13.5).
	expect(file.headers["cache-control"]).toBe("private, no-store, no-transform");
	expect(file.headers["content-type"]).toBe("text/plain; charset=utf-8");
	expect(file.headers["content-length"]).toBe("6");
});

dbTest("a long listing continues from the token it ends with", async () => {
	for (let index = 0; index <= MAX_TREE_ENTRIES; index++) {
		seed("lab", `f${String(index).padStart(5, "0")}.txt`, "");
	}
	const first = (await get(alice, "tree")).json();
	expect(first.entries).toHaveLength(MAX_TREE_ENTRIES);
	expect(first.truncated).toBe(true);

	const rest = await get(alice, "tree", `?after=${encodeURIComponent(first.next)}`);
	expect(rest.statusCode).toBe(200);
	expect(rest.json().entries.map((entry: { name: string }) => entry.name)).toEqual([
		`f${String(MAX_TREE_ENTRIES).padStart(5, "0")}.txt`,
	]);
	expect(rest.json().truncated).toBe(false);

	const bad = await get(alice, "tree", "?after=..%2Fx");
	expect(bad.statusCode).toBe(400);
});

dbTest("a missing file is a 404 and a directory is a 400", async () => {
	seed("lab", "src/main.ts", "export {};\n");
	const missing = await get(alice, "file", "?path=nope.txt");
	expect(missing.statusCode).toBe(404);
	expect(missing.json().code).toBe("FILE_NOT_FOUND");

	const directory = await get(alice, "tree", "?path=src/main.ts");
	expect(directory.statusCode).toBe(400);
	expect(directory.json().code).toBe("NOT_A_DIRECTORY");
});

dbTest("another student and an administrator get 404 on every file route", async () => {
	seed("lab", "README.md", "# lab\n");
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
	const carol = new CookieJar();
	await loginAs(world.app, "carol", carol);

	for (const jar of [bob, carol]) {
		expect((await get(jar, "tree")).statusCode).toBe(404);
		expect((await get(jar, "file", "?path=README.md")).statusCode).toBe(404);
		expect((await get(jar, "image", "?path=shot.png")).statusCode).toBe(404);
		const written = await world.app.inject({
			method: "PUT",
			url: url("file", "?path=README.md"),
			headers: {
				...csrfHeaders(jar, PUBLIC_URL),
				"content-type": "text/plain",
				"if-none-match": "*",
			},
			payload: "theirs",
		});
		expect(written.statusCode).toBe(404);
		const removed = await world.app.inject({
			method: "DELETE",
			url: url("file", "?path=README.md"),
			headers: csrfHeaders(jar, PUBLIC_URL),
		});
		expect(removed.statusCode).toBe(404);
		const made = await world.app.inject({
			method: "POST",
			url: url("mkdir"),
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { path: "theirs" },
		});
		expect(made.statusCode).toBe(404);
		const moved = await world.app.inject({
			method: "POST",
			url: url("move"),
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { from: "README.md", to: "stolen.md" },
		});
		expect(moved.statusCode).toBe(404);
	}
	// Nothing they tried changed the file.
	expect(world.agent.files.get("lab/README.md")).toBeDefined();
});

dbTest("a stopped workspace answers 409 rather than calling out", async () => {
	await world.db
		.updateTable("workspaces")
		.set({ state: "stopped" })
		.where("id", "=", workspaceId)
		.execute();

	const tree = await get(alice, "tree");
	expect(tree.statusCode).toBe(409);
	expect(tree.json().code).toBe("AGENT_UNAVAILABLE");
	const file = await get(alice, "file", "?path=README.md");
	expect(file.statusCode).toBe(409);
});

dbTest("a pasted picture is written without its bytes reaching the log", async () => {
	// STACK.md §15.
	const { logger, lines } = collectingLogger("debug");
	const logged = buildTestServer(
		world.db,
		world.mock.issuer,
		{ AGENT_PORT: world.agent.port },
		logger,
	);
	try {
		for (const dir of [".portikus", ".portikus/pastes"]) {
			const made = await logged.inject({
				method: "POST",
				url: url("mkdir"),
				headers: csrfHeaders(alice, PUBLIC_URL),
				payload: { path: dir },
			});
			expect(made.statusCode).toBeLessThan(300);
		}
		const bytes = Buffer.from("\u0089PNG image-bytes-marker");
		const written = await logged.inject({
			method: "PUT",
			url: url("file", "?path=.portikus/pastes/2026-09-22T13-40-00.png"),
			headers: {
				...csrfHeaders(alice, PUBLIC_URL),
				"content-type": "application/octet-stream",
				"if-none-match": "*",
			},
			payload: bytes,
		});
		expect(written.statusCode).toBe(200);
		expect(
			world.agent.files.get("lab/.portikus/pastes/2026-09-22T13-40-00.png"),
		).toEqual({
			type: "file",
			content: bytes,
		});
		expect(lines.length).toBeGreaterThan(0);
		expect(JSON.stringify(lines)).not.toContain("image-bytes-marker");
	} finally {
		await logged.close();
	}
});

dbTest("If-None-Match creates a file and refuses a second time", async () => {
	const created = await world.app.inject({
		method: "PUT",
		url: url("file", "?path=notes.md"),
		headers: {
			...csrfHeaders(alice, PUBLIC_URL),
			"content-type": "text/plain",
			"if-none-match": "*",
		},
		payload: "first\n",
	});
	expect(created.statusCode).toBe(200);
	expect(created.json()).toEqual({ etag: await etagOf("first\n"), size: 6 });
	expect(created.headers.etag).toBe(await etagOf("first\n"));
	// The next save is conditional on this etag too.
	expect(created.headers["cache-control"]).toBe("private, no-store, no-transform");
	expect(world.agent.files.get("lab/notes.md")).toEqual({
		type: "file",
		content: Buffer.from("first\n"),
	});

	const again = await world.app.inject({
		method: "PUT",
		url: url("file", "?path=notes.md"),
		headers: {
			...csrfHeaders(alice, PUBLIC_URL),
			"content-type": "text/plain",
			"if-none-match": "*",
		},
		payload: "second\n",
	});
	expect(again.statusCode).toBe(409);
	expect(again.json().code).toBe("FILE_EXISTS");
});

dbTest("a stale If-Match is refused with the current etag", async () => {
	seed("lab", "notes.md", "on disk\n");
	const current = await etagOf("on disk\n");

	const stale = await world.app.inject({
		method: "PUT",
		url: url("file", "?path=notes.md"),
		headers: {
			...csrfHeaders(alice, PUBLIC_URL),
			"content-type": "text/plain",
			"if-match": `"${await etagOf("what the browser had\n")}"`,
		},
		payload: "overwrite\n",
	});
	expect(stale.statusCode).toBe(412);
	expect(stale.json().code).toBe("FILE_CHANGED");
	expect(stale.headers.etag).toBe(current);
	// The write did not happen.
	expect(world.agent.files.get("lab/notes.md")).toEqual({
		type: "file",
		content: Buffer.from("on disk\n"),
	});

	const fresh = await world.app.inject({
		method: "PUT",
		url: url("file", "?path=notes.md"),
		headers: {
			...csrfHeaders(alice, PUBLIC_URL),
			"content-type": "text/plain",
			"if-match": `"${current}"`,
		},
		payload: "kept\n",
	});
	expect(fresh.statusCode).toBe(200);
	expect(world.agent.files.get("lab/notes.md")).toEqual({
		type: "file",
		content: Buffer.from("kept\n"),
	});
});

dbTest("a write past the editor cap is refused", async () => {
	const tooBig = "x".repeat(MAX_EDITOR_FILE_BYTES + 1);
	const written = await world.app.inject({
		method: "PUT",
		url: url("file", "?path=huge.txt"),
		headers: {
			...csrfHeaders(alice, PUBLIC_URL),
			"content-type": "text/plain",
			"if-none-match": "*",
		},
		payload: tooBig,
	});
	expect(written.statusCode).toBe(413);
	expect(written.json().code).toBe("FILE_TOO_LARGE");
});

dbTest("delete, mkdir and move work on the project tree", async () => {
	seed("lab", "old.md", "text\n");

	const made = await world.app.inject({
		method: "POST",
		url: url("mkdir"),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { path: "docs" },
	});
	expect(made.statusCode).toBe(201);
	expect(world.agent.files.get("lab/docs")).toEqual({ type: "dir" });

	const moved = await world.app.inject({
		method: "POST",
		url: url("move"),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { from: "old.md", to: "docs/new.md" },
	});
	expect(moved.statusCode).toBe(204);
	expect(world.agent.files.has("lab/old.md")).toBe(false);
	expect(world.agent.files.get("lab/docs/new.md")).toEqual({
		type: "file",
		content: Buffer.from("text\n"),
	});

	const clash = await world.app.inject({
		method: "POST",
		url: url("mkdir"),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { path: "docs" },
	});
	expect(clash.statusCode).toBe(409);
	expect(clash.json().code).toBe("FILE_EXISTS");

	const removed = await world.app.inject({
		method: "DELETE",
		url: url("file", "?path=docs"),
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	expect(removed.statusCode).toBe(204);
	expect(world.agent.files.has("lab/docs")).toBe(false);
	expect(world.agent.files.has("lab/docs/new.md")).toBe(false);
});

dbTest("a move replaces a file only when asked to", async () => {
	seed("lab", "a.md", "new\n");
	seed("lab", "b.md", "old\n");
	const move = (payload: object) =>
		world.app.inject({
			method: "POST",
			url: url("move"),
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload,
		});

	const refused = await move({ from: "a.md", to: "b.md" });
	expect(refused.statusCode).toBe(409);
	expect(refused.json().code).toBe("FILE_EXISTS");

	const replaced = await move({ from: "a.md", to: "b.md", replace: true });
	expect(replaced.statusCode).toBe(204);
	expect(world.agent.files.has("lab/a.md")).toBe(false);
	expect(world.agent.files.get("lab/b.md")).toEqual({
		type: "file",
		content: Buffer.from("new\n"),
	});

	// A folder in the way has its own code, so no replace is offered.
	world.agent.files.set("lab/docs", { type: "dir" });
	const onFolder = await move({ from: "b.md", to: "docs", replace: true });
	expect(onFolder.statusCode).toBe(409);
	expect(onFolder.json().code).toBe("DIRECTORY_EXISTS");
});

dbTest("extract progress is relayed from the agent", async () => {
	const progress = await world.app.inject({
		method: "GET",
		url: url("extract/progress"),
		headers: { cookie: alice.cookieHeader() },
	});
	expect(progress.statusCode).toBe(200);
	expect(progress.json()).toEqual({ done: 0, total: 0 });
});

dbTest("extract unpacks a zip into a new folder and relays a refusal", async () => {
	world.agent.files.set("lab/starter.zip", {
		type: "file",
		content: oneFileZip("src/app.js", "console.log(1);\n"),
	});
	world.agent.files.set("lab/starter", { type: "dir" });
	const extracted = await world.app.inject({
		method: "POST",
		url: url("extract"),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { path: "starter.zip" },
	});
	expect(extracted.statusCode).toBe(201);
	// The taken name gets a number rather than a merge.
	expect(extracted.json()).toEqual({ path: "starter-2" });
	expect(world.agent.files.get("lab/starter-2/src/app.js")).toEqual({
		type: "file",
		content: Buffer.from("console.log(1);\n"),
	});

	world.agent.files.set("lab/evil.zip", {
		type: "file",
		content: oneFileZip("../x", "x"),
	});
	const refused = await world.app.inject({
		method: "POST",
		url: url("extract"),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { path: "evil.zip" },
	});
	expect(refused.statusCode).toBe(422);
	expect(refused.json().code).toBe("ARCHIVE_INVALID");

	const invalid = await world.app.inject({
		method: "POST",
		url: url("extract"),
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { path: "../outside.zip" },
	});
	expect(invalid.statusCode).toBe(400);
});

dbTest("a file download is named after its basename", async () => {
	seed("lab", "docs/report.txt", "content\n");
	const downloaded = await get(alice, "file", "?path=docs/report.txt&download=1");
	expect(downloaded.statusCode).toBe(200);
	expect(downloaded.headers["content-disposition"]).toBe(
		`attachment; filename="report.txt"; filename*=UTF-8''report.txt`,
	);
	expect(downloaded.body).toBe("content\n");
});

dbTest(
	"an inline image is served with its real type and a sandbox policy (#816)",
	async () => {
		seed(
			"lab",
			"img/logo.svg",
			'<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>',
		);
		const shown = await get(alice, "file", "?path=img/logo.svg&inline=1&v=abc");
		expect(shown.statusCode).toBe(200);
		expect(shown.headers["content-type"]).toBe("image/svg+xml");
		expect(shown.headers["x-content-type-options"]).toBe("nosniff");
		expect(shown.headers["content-security-policy"]).toBe(INLINE_CSP);
		expect(String(shown.headers["content-security-policy"])).toMatch(/^sandbox;/);
		// Shown in the page, so never an attachment.
		expect(shown.headers["content-disposition"]).toBeUndefined();
		expect(shown.body).toContain("<svg");
	},
);

// SPEC.md §24.1: an assistant reply may show the owner's own images, and
// the control plane refuses anything that is not an image path first.
dbTest("a chat image is served to the owner with a pinned type", async () => {
	world.agent.files.set("lab/shot.png", {
		type: "file",
		content: Buffer.from("png-bytes"),
	});
	const shown = await get(alice, "image", "?path=shot.png");
	expect(shown.statusCode).toBe(200);
	expect(shown.headers["content-type"]).toBe("image/png");
	expect(shown.headers["x-content-type-options"]).toBe("nosniff");
	expect(shown.headers["content-security-policy"]).toBe(INLINE_CSP);
	expect(shown.body).toBe("png-bytes");
	expect((await get(alice, "image", "?path=missing.png")).statusCode).toBe(404);
});

dbTest("a chat image path that is not an image or traverses is refused", async () => {
	for (const path of [
		"logo.svg",
		"page.html",
		"../other/shot.png",
		"/home/student/../x.png",
		"",
	]) {
		const refused = await get(alice, "image", `?path=${encodeURIComponent(path)}`);
		expect(refused.statusCode, path).toBe(400);
	}
});

// SPEC.md §24.3: the type comes from the name and is never sniffed, so an
// HTML page renamed to .mp3 is only ever audio to the browser, and the
// sandbox keeps it from running if it is opened on its own.
dbTest(
	"an inline audio file is pinned to its type with nosniff and the sandbox",
	async () => {
		seed("lab", "sounds/page.mp3", "<html><script>parent.ran = true</script></html>");
		const shown = await get(alice, "file", "?path=sounds/page.mp3&inline=1");
		expect(shown.statusCode).toBe(200);
		expect(shown.headers["content-type"]).toBe("audio/mpeg");
		expect(shown.headers["x-content-type-options"]).toBe("nosniff");
		expect(shown.headers["content-security-policy"]).toBe(INLINE_CSP);
		expect(String(shown.headers["content-security-policy"])).toMatch(
			/^sandbox; default-src 'none'/,
		);
		expect(shown.headers["content-disposition"]).toBeUndefined();
	},
);

dbTest("an inline PDF past the editor limit still streams (#816)", async () => {
	seed("lab", "brief.pdf", `%PDF-1.4\n${"x".repeat(MAX_EDITOR_FILE_BYTES + 1)}`);
	const shown = await get(alice, "file", "?path=brief.pdf&inline=1");
	expect(shown.statusCode).toBe(200);
	expect(shown.headers["content-type"]).toBe("application/pdf");
	expect(shown.headers["content-security-policy"]).toBe(INLINE_CSP);
});

dbTest("only images and PDFs are served inline, never HTML (#816)", async () => {
	seed("lab", "page.html", "<script>alert(1)</script>");
	const refused = await get(alice, "file", "?path=page.html&inline=1");
	expect(refused.statusCode).toBe(415);
	expect(refused.headers["content-type"]).toMatch(/^application\/json/);
	// The ordinary read of the same file is still plain text.
	const read = await get(alice, "file", "?path=page.html");
	expect(read.headers["content-type"]).toBe("text/plain; charset=utf-8");
	expect(read.headers["content-security-policy"]).toBeUndefined();
});

test("the inline type comes from the file name, and only for known types", () => {
	expect(inlineType("a/b/Shot.PNG")).toBe("image/png");
	expect(inlineType("x.jpg")).toBe("image/jpeg");
	expect(inlineType("x.jpeg")).toBe("image/jpeg");
	expect(inlineType("x.gif")).toBe("image/gif");
	expect(inlineType("x.webp")).toBe("image/webp");
	expect(inlineType("x.svg")).toBe("image/svg+xml");
	expect(inlineType("x.pdf")).toBe("application/pdf");
	expect(inlineType("public/favicon.ico")).toBe("image/x-icon");
	expect(inlineType("x.bmp")).toBe("image/bmp");
	expect(inlineType("x.avif")).toBe("image/avif");
	expect(inlineType("x.apng")).toBe("image/apng");
	expect(inlineType("x.mp3")).toBe("audio/mpeg");
	expect(inlineType("x.wav")).toBe("audio/wav");
	expect(inlineType("x.ogg")).toBe("audio/ogg");
	expect(inlineType("x.oga")).toBe("audio/ogg");
	expect(inlineType("x.m4a")).toBe("audio/mp4");
	expect(inlineType("x.flac")).toBe("audio/flac");
	expect(inlineType("Demo.MP4")).toBe("video/mp4");
	expect(inlineType("x.webm")).toBe("video/webm");
	expect(inlineType("x.ogv")).toBe("video/ogg");
	// No decoder in most browsers, or a codec they may lack.
	for (const ext of ["tiff", "heic", "mov", "mkv", "avi"]) {
		expect(inlineType(`x.${ext}`), ext).toBeNull();
	}
	expect(inlineType("x.html")).toBeNull();
	expect(inlineType("x.svgz")).toBeNull();
	expect(inlineType(".png")).toBeNull();
	expect(inlineType("dir.png/file")).toBeNull();
});

dbTest("a non-ASCII filename also gets an RFC 5987 name", async () => {
	seed("lab", "résumé.txt", "content\n");
	const downloaded = await get(alice, "file", "?path=r%C3%A9sum%C3%A9.txt&download=1");
	expect(downloaded.statusCode).toBe(200);
	expect(downloaded.headers["content-disposition"]).toBe(
		`attachment; filename="r_sum_.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9.txt`,
	);
});

dbTest("a directory download streams a zip named after it", async () => {
	seed("lab", "docs/report.txt", "content\n");
	const downloaded = await get(alice, "download", "?path=docs");
	expect(downloaded.statusCode).toBe(200);
	expect(downloaded.headers["content-type"]).toBe("application/zip");
	expect(downloaded.headers["content-disposition"]).toBe(
		`attachment; filename="docs.zip"; filename*=UTF-8''docs.zip`,
	);
	// "PK" is the zip magic number.
	expect(downloaded.rawPayload.subarray(0, 2).toString()).toBe("PK");
});

dbTest("a path that leaves the project never reaches the agent", async () => {
	seed("lab", "README.md", "# lab\n");
	for (const path of ["../secrets", "/etc/passwd", "a/../../b"]) {
		const tree = await get(alice, "tree", `?path=${encodeURIComponent(path)}`);
		expect(tree.statusCode).toBe(400);
		expect(tree.json().code).toBe("VALIDATION_FAILED");

		const file = await get(alice, "file", `?path=${encodeURIComponent(path)}`);
		expect(file.statusCode).toBe(400);
		expect(file.json().code).toBe("VALIDATION_FAILED");

		const made = await world.app.inject({
			method: "POST",
			url: url("mkdir"),
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { path },
		});
		expect(made.statusCode).toBe(400);

		const archived = await get(alice, "download", `?path=${encodeURIComponent(path)}`);
		expect(archived.statusCode).toBe(400);
	}
});

dbTest("the agent's own refusal of a bad path becomes a 400 PATH_INVALID", async () => {
	// The contract stops a `..` before the agent sees it, so ask the fake
	// directly for the answer the real agent would give (SPEC.md §11.1).
	const refused = await fetch(
		`http://127.0.0.1:${world.agent.port}/projects/lab/tree?path=${encodeURIComponent("../etc")}`,
		{ headers: { authorization: `Bearer ${AGENT_TOKEN}` } },
	);
	expect(refused.status).toBe(400);
	expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
		"PATH_INVALID",
	);
});

dbTest("a binary file is served as octet-stream", async () => {
	world.agent.files.set("lab/logo.png", {
		type: "file",
		content: Buffer.from([0x89, 0x50, 0x00, 0x01]),
	});
	const file = await get(alice, "file", "?path=logo.png");
	expect(file.statusCode).toBe(200);
	expect(file.headers["content-type"]).toBe("application/octet-stream");
	expect(file.rawPayload).toEqual(Buffer.from([0x89, 0x50, 0x00, 0x01]));
});

dbTest("a file past the editor cap is not opened", async () => {
	world.agent.files.set("lab/huge.txt", {
		type: "file",
		content: Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 0x61),
	});
	const file = await get(alice, "file", "?path=huge.txt");
	expect(file.statusCode).toBe(413);
	expect(file.json().code).toBe("FILE_TOO_LARGE");

	// The same file downloads, because a download is streamed (SPEC.md §11.2).
	const downloaded = await get(alice, "file", "?path=huge.txt&download=1");
	expect(downloaded.statusCode).toBe(200);
	expect(downloaded.rawPayload.length).toBe(MAX_EDITOR_FILE_BYTES + 1);
});

dbTest("the fake agent's test hooks seed and read a file back", async () => {
	const seeded = await fetch(`http://127.0.0.1:${world.agent.port}/__test/files`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ path: "lab/docs/notes.md", content: "seeded\n" }),
	});
	expect(seeded.status).toBe(204);
	// The parent directory was created along the way.
	expect(world.agent.files.get("lab/docs")).toEqual({ type: "dir" });

	const read = await fetch(
		`http://127.0.0.1:${world.agent.port}/__test/files?path=lab/docs/notes.md`,
	);
	expect(((await read.json()) as { content: string }).content).toBe("seeded\n");

	const removed = await fetch(
		`http://127.0.0.1:${world.agent.port}/__test/files?path=lab/docs/notes.md`,
		{ method: "DELETE" },
	);
	expect(removed.status).toBe(204);
	expect(world.agent.files.has("lab/docs/notes.md")).toBe(false);
});

dbTest("the fake agent needs exactly one write condition", async () => {
	const neither = await fetch(
		`http://127.0.0.1:${world.agent.port}/projects/lab/file?path=notes.md`,
		{
			method: "PUT",
			headers: {
				authorization: `Bearer ${AGENT_TOKEN}`,
				"content-type": "text/plain",
			},
			body: "text",
		},
	);
	expect(neither.status).toBe(400);

	const both = await fetch(
		`http://127.0.0.1:${world.agent.port}/projects/lab/file?path=notes.md`,
		{
			method: "PUT",
			headers: {
				authorization: `Bearer ${AGENT_TOKEN}`,
				"content-type": "text/plain",
				"if-match": '"abc"',
				"if-none-match": "*",
			},
			body: "text",
		},
	);
	expect(both.status).toBe(400);
});

// --- Agent failures, caps and content types -------------------------------

dbTest("an unreachable agent is a 503, not a 500", async () => {
	// A port that was listening and is now closed refuses at once.
	const dead = await startStub(() => {});
	const port = (dead.address() as AddressInfo).port;
	await new Promise<void>((resolve) => dead.close(() => resolve()));
	const other = await appAgainst(port);
	try {
		for (const route of ["tree", "file?path=README.md"]) {
			const response = await fetch(
				`${other.origin}/workspaces/${workspaceId}/projects/${projectId}/${route}`,
				{ headers: { cookie: alice.cookieHeader() } },
			);
			expect(response.status).toBe(503);
			expect(((await response.json()) as { code: string }).code).toBe(
				"AGENT_UNAVAILABLE",
			);
		}
	} finally {
		await other.close();
	}
});

dbTest("reading a directory as a file is a 400, not a 503", async () => {
	seed("lab", "src/main.ts", "export {};\n");
	const response = await get(alice, "file", "?path=src");
	expect(response.statusCode).toBe(400);
	expect(response.json().code).toBe("VALIDATION_FAILED");
});

dbTest(
	"an agent that never answers gives up rather than holding the connection",
	async () => {
		// Accept the connection and say nothing at all.
		const wedged = await startStub(() => {});
		const port = (wedged.address() as AddressInfo).port;
		const other = await appAgainst(port);
		try {
			const read = await fetch(
				`${other.origin}/workspaces/${workspaceId}/projects/${projectId}/file?path=README.md`,
				{ headers: { cookie: alice.cookieHeader() } },
			);
			expect(read.status).toBe(503);

			const written = await fetch(
				`${other.origin}/workspaces/${workspaceId}/projects/${projectId}/file?path=README.md`,
				{
					method: "PUT",
					headers: {
						...csrfHeaders(alice, PUBLIC_URL),
						"content-type": "text/plain",
						"if-none-match": "*",
					},
					body: "text",
				},
			);
			expect(written.status).toBe(503);
		} finally {
			await other.close();
			wedged.closeAllConnections();
			await new Promise<void>((resolve) => wedged.close(() => resolve()));
		}
	},
	30000,
);

dbTest(
	"the control plane stops an upload past the cap itself",
	async () => {
		const chunk = Buffer.alloc(4 * 1024 * 1024, 0x61);
		// One chunk more than the cap allows.
		let left = Math.ceil(MAX_UPLOAD_BYTES / chunk.length) + 1;
		const payload = new Readable({
			read() {
				this.push(left > 0 ? chunk : null);
				left -= 1;
			},
		});
		const written = await world.app.inject({
			method: "PUT",
			url: url("file", "?path=huge.bin"),
			headers: {
				...csrfHeaders(alice, PUBLIC_URL),
				"content-type": "application/octet-stream",
				"if-none-match": "*",
			},
			payload,
		});
		expect(written.statusCode).toBe(413);
		expect(written.json().code).toBe("FILE_TOO_LARGE");
		// The refusal is the control plane's own, not one relayed from the agent.
		expect(written.json().message).toBe("That file is larger than the upload limit.");
		expect(world.agent.files.has("lab/huge.bin")).toBe(false);
	},
	30000,
);

dbTest("an agent's HTML content type is never relayed", async () => {
	const rude = await startStub((_request, response) => {
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		response.end("<script>alert(1)</script>");
	});
	const port = (rude.address() as AddressInfo).port;
	const other = await appAgainst(port);
	try {
		const response = await fetch(
			`${other.origin}/workspaces/${workspaceId}/projects/${projectId}/file?path=page.html`,
			{ headers: { cookie: alice.cookieHeader() } },
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/octet-stream");
	} finally {
		await other.close();
		await new Promise<void>((resolve) => rude.close(() => resolve()));
	}
});

// SPEC.md §24.1: a refusal's etag is the agent's, so only a well-formed one
// reaches the browser. SPEC.md §13.5: a file past the editor's budget has no
// etag, and its refusal still reaches the editor as a plain 412.
for (const [label, etag] of [
	["a malformed etag on an agent refusal is not passed on", { etag: "not quoted" }],
	["an agent refusal with no etag is relayed as a 412 without one", {}],
] as const)
	dbTest(label, async () => {
		const rude = await startStub((_request, response) => {
			response.writeHead(412, { "content-type": "application/json", ...etag });
			response.end(
				JSON.stringify({ error: { code: "FILE_CHANGED", message: "stale" } }),
			);
		});
		const port = (rude.address() as AddressInfo).port;
		const other = await appAgainst(port);
		try {
			const response = await fetch(
				`${other.origin}/workspaces/${workspaceId}/projects/${projectId}/file?path=a.txt`,
				{
					method: "PUT",
					headers: {
						...csrfHeaders(alice, PUBLIC_URL),
						"content-type": "text/plain",
						"if-match": "a".repeat(64),
					},
					body: "text",
				},
			);
			expect(response.status).toBe(412);
			expect(((await response.json()) as { code: string }).code).toBe("FILE_CHANGED");
			expect(response.headers.get("etag")).toBeNull();
		} finally {
			await other.close();
			await new Promise<void>((resolve) => rude.close(() => resolve()));
		}
	});

// SPEC.md §24.1: the agent's reply is untrusted, so an endless image body
// is cut off at the cap instead of being buffered whole.
dbTest(
	"an agent's endless image reply is refused without reading it all",
	async () => {
		const chunk = Buffer.alloc(64 * 1024, 0x61);
		let sent = 0;
		let closed = false;
		const endless = await startStub((_request, response) => {
			response.socket?.on("close", () => {
				closed = true;
			});
			response.writeHead(200, { "content-type": "image/png" });
			new Readable({
				read() {
					sent += chunk.length;
					this.push(chunk);
				},
			}).pipe(response);
		});
		const port = (endless.address() as AddressInfo).port;
		const other = await appAgainst(port);
		try {
			const response = await fetch(
				`${other.origin}/workspaces/${workspaceId}/projects/${projectId}/image?path=a.png`,
				{ headers: { cookie: alice.cookieHeader() } },
			);
			expect(response.status).toBe(413);
			await vi.waitFor(() => expect(closed).toBe(true));
			expect(sent).toBeLessThan(4 * MAX_CHAT_IMAGE_BYTES);
		} finally {
			await other.close();
			endless.closeAllConnections();
			await new Promise<void>((resolve) => endless.close(() => resolve()));
		}
	},
	30000,
);

dbTest(
	"two downloads of the same file can stream at once",
	async () => {
		// Headers come back, then the body hangs. A single file takes no
		// long-operation slot, so a second download is not made to wait.
		const stalled = await startStub((_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			response.write("start");
		});
		const port = (stalled.address() as AddressInfo).port;
		const other = await appAgainst(port);
		const fileUrl = `${other.origin}/workspaces/${workspaceId}/projects/${projectId}/file?path=big.txt&download=1`;
		try {
			const first = await fetch(fileUrl, { headers: { cookie: alice.cookieHeader() } });
			expect(first.status).toBe(200);

			const second = await fetch(fileUrl, {
				headers: { cookie: alice.cookieHeader() },
			});
			expect(second.status).toBe(200);
			await first.body?.cancel();
			await second.body?.cancel();
		} finally {
			await other.close();
			stalled.closeAllConnections();
			await new Promise<void>((resolve) => stalled.close(() => resolve()));
		}
	},
	30000,
);

// SPEC.md §11.2, §24.2: the editor's 2 MiB cap holds at the API even when
// the agent sends no length and keeps going.
dbTest(
	"editor relay enforces its own byte cap",
	async () => {
		const chunk = Buffer.alloc(64 * 1024, 0x61);
		let sent = 0;
		let closed = false;
		const endless = await startStub((_request, response) => {
			response.socket?.on("close", () => {
				closed = true;
			});
			// Chunked, so no content-length warns the API in advance.
			response.writeHead(200, { "content-type": "text/plain" });
			new Readable({
				read() {
					sent += chunk.length;
					this.push(chunk);
				},
			}).pipe(response);
		});
		const port = (endless.address() as AddressInfo).port;
		const other = await appAgainst(port);
		try {
			const response = await fetch(
				`${other.origin}/workspaces/${workspaceId}/projects/${projectId}/file?path=big.txt`,
				{ headers: { cookie: alice.cookieHeader() } },
			);
			expect(response.status).toBe(413);
			expect(((await response.json()) as { code: string }).code).toBe("FILE_TOO_LARGE");
			await vi.waitFor(() => expect(closed).toBe(true));
			expect(sent).toBeLessThan(4 * MAX_EDITOR_FILE_BYTES);
		} finally {
			await other.close();
			endless.closeAllConnections();
			await new Promise<void>((resolve) => endless.close(() => resolve()));
		}
	},
	30000,
);

/** A stub whose `slow.txt` sends headers then stalls; anything else answers at once. */
async function stallingStub() {
	let open = 0;
	const server = await startStub((request, response) => {
		if (request.url?.includes("slow.txt")) {
			open += 1;
			response.socket?.once("close", () => {
				open -= 1;
			});
			response.writeHead(200, { "content-type": "text/plain" });
			response.write("start");
			return;
		}
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("done");
	});
	return { server, open: () => open };
}

/**
 * Start a download on a connection of its own and wait for its headers. The
 * returned function drops the connection, as a browser that leaves does.
 */
function startDownload(target: string): Promise<{ status: number; leave: () => void }> {
	return new Promise((resolve, reject) => {
		const request = httpGet(
			target,
			{ agent: false, headers: { cookie: alice.cookieHeader() } },
			(response) => {
				resolve({
					status: response.statusCode ?? 0,
					leave: () => request.destroy(),
				});
			},
		);
		request.on("error", () => {});
		request.once("error", reject);
	});
}

dbTest(
	"stalled file streams cancel and release capacity",
	async () => {
		const stub = await stallingStub();
		const port = (stub.server.address() as AddressInfo).port;
		const other = await appAgainst(port);
		const base = `${other.origin}/workspaces/${workspaceId}/projects/${projectId}/file`;
		try {
			const stalled = [];
			for (let i = 0; i < 4; i += 1) {
				const download = await startDownload(`${base}?path=slow.txt&download=1`);
				expect(download.status).toBe(200);
				stalled.push(download);
			}
			await vi.waitFor(() => expect(stub.open()).toBe(4));
			const full = await fetch(`${base}?path=ok.txt&download=1`, {
				headers: { cookie: alice.cookieHeader() },
			});
			expect(full.status).toBe(429);
			await full.body?.cancel();

			// The browser goes away: every upstream request is dropped with it.
			for (const download of stalled) download.leave();
			await vi.waitFor(() => expect(stub.open()).toBe(0));

			// The slots came back, so the next request goes through.
			const next = await fetch(`${base}?path=ok.txt&download=1`, {
				headers: { cookie: alice.cookieHeader() },
			});
			expect(next.status).toBe(200);
			expect(await next.text()).toBe("done");
		} finally {
			await other.close();
			stub.server.closeAllConnections();
			await new Promise<void>((resolve) => stub.server.close(() => resolve()));
		}
	},
	30000,
);

dbTest(
	"a fifth raw relay on one workspace is refused with 429",
	async () => {
		const stub = await stallingStub();
		const port = (stub.server.address() as AddressInfo).port;
		const other = await appAgainst(port);
		const base = `${other.origin}/workspaces/${workspaceId}/projects/${projectId}/file`;
		const stalled: { leave: () => void }[] = [];
		try {
			for (let i = 0; i < 4; i += 1) {
				const download = await startDownload(`${base}?path=slow.txt&download=1`);
				expect(download.status).toBe(200);
				stalled.push(download);
			}
			const fifth = await fetch(`${base}?path=ok.txt`, {
				headers: { cookie: alice.cookieHeader() },
			});
			expect(fifth.status).toBe(429);
			expect(((await fifth.json()) as { code: string }).code).toBe("TOO_MANY_RELAYS");

			// An upload takes a slot too.
			const upload = await fetch(`${base}?path=new.txt`, {
				method: "PUT",
				headers: {
					...csrfHeaders(alice, PUBLIC_URL),
					"content-type": "text/plain",
					"if-none-match": "*",
				},
				body: "text",
			});
			expect(upload.status).toBe(429);
			expect(((await upload.json()) as { code: string }).code).toBe("TOO_MANY_RELAYS");
			// Only the four downloads reached the agent.
			expect(stub.open()).toBe(4);
		} finally {
			for (const download of stalled) download.leave();
			await vi.waitFor(() => expect(stub.open()).toBe(0));
			await other.close();
			stub.server.closeAllConnections();
			await new Promise<void>((resolve) => stub.server.close(() => resolve()));
		}
	},
	30000,
);

// SPEC.md §24.2: a chat image takes one of the workspace's four relay slots,
// the same four an ordinary file read takes, and gives it back when the
// browser goes away.
dbTest(
	"chat image reads share the four relay slots and give one back when the browser leaves",
	async () => {
		let open = 0;
		const stub = await startStub((request, response) => {
			if (request.url?.includes("slow.png")) {
				open += 1;
				response.socket?.once("close", () => {
					open -= 1;
				});
				// Headers, then a body that never ends.
				response.writeHead(200, { "content-type": "image/png" });
				response.write("start");
				return;
			}
			response.writeHead(200, { "content-type": "image/png" });
			response.end("done");
		});
		const port = (stub.address() as AddressInfo).port;
		const other = await appAgainst(port);
		const base = `${other.origin}/workspaces/${workspaceId}/projects/${projectId}`;
		const waiting: { leave: () => void }[] = [];
		try {
			for (let i = 0; i < 4; i += 1) {
				// The route answers only once it has the whole image, so there
				// are no headers to wait for: the request just stays open.
				const request = httpGet(`${base}/image?path=slow.png`, {
					agent: false,
					headers: { cookie: alice.cookieHeader() },
				});
				request.on("error", () => {});
				waiting.push({ leave: () => request.destroy() });
			}
			await vi.waitFor(() => expect(open).toBe(4));

			// A fifth image, and an ordinary file read, are both refused.
			const fifth = await fetch(`${base}/image?path=ok.png`, {
				headers: { cookie: alice.cookieHeader() },
			});
			expect(fifth.status).toBe(429);
			expect(((await fifth.json()) as { code: string }).code).toBe("TOO_MANY_RELAYS");
			const file = await fetch(`${base}/file?path=ok.txt`, {
				headers: { cookie: alice.cookieHeader() },
			});
			expect(file.status).toBe(429);
			await file.body?.cancel();
			expect(open).toBe(4);

			// The browser goes away: every upstream read is dropped with it.
			for (const request of waiting) request.leave();
			await vi.waitFor(() => expect(open).toBe(0));

			// The slots came back.
			const next = await fetch(`${base}/image?path=ok.png`, {
				headers: { cookie: alice.cookieHeader() },
			});
			expect(next.status).toBe(200);
			expect(await next.text()).toBe("done");
		} finally {
			for (const request of waiting) request.leave();
			await other.close();
			stub.closeAllConnections();
			await new Promise<void>((resolve) => stub.close(() => resolve()));
		}
	},
	30000,
);

// --- The fake agent's own behaviour ---------------------------------------

dbTest("the fake agent takes only a literal * as If-None-Match", async () => {
	const response = await fetch(
		`http://127.0.0.1:${world.agent.port}/projects/lab/file?path=notes.md`,
		{
			method: "PUT",
			headers: {
				authorization: `Bearer ${AGENT_TOKEN}`,
				"content-type": "text/plain",
				"if-none-match": '"abc"',
			},
			body: "text",
		},
	);
	expect(response.status).toBe(400);
	expect(world.agent.files.has("lab/notes.md")).toBe(false);
});

dbTest("the fake agent keeps its files in step with its projects", async () => {
	world.agent.projects.set("lab", { isGitRepo: false });
	seed("lab", "docs/notes.md", "text\n");

	const renamed = await fetch(
		`http://127.0.0.1:${world.agent.port}/projects/lab/rename`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${AGENT_TOKEN}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ to: "lab2" }),
		},
	);
	expect(renamed.status).toBe(204);
	expect(world.agent.files.has("lab/docs/notes.md")).toBe(false);
	expect(world.agent.files.get("lab2/docs/notes.md")).toEqual({
		type: "file",
		content: Buffer.from("text\n"),
	});

	const copied = await fetch(
		`http://127.0.0.1:${world.agent.port}/projects/lab2/duplicate`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${AGENT_TOKEN}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ to: "lab3" }),
		},
	);
	expect(copied.status).toBe(201);
	expect(world.agent.files.get("lab3/docs/notes.md")).toEqual({
		type: "file",
		content: Buffer.from("text\n"),
	});

	const removed = await fetch(`http://127.0.0.1:${world.agent.port}/projects/lab2`, {
		method: "DELETE",
		headers: { authorization: `Bearer ${AGENT_TOKEN}` },
	});
	expect(removed.status).toBe(204);
	expect(world.agent.files.has("lab2/docs/notes.md")).toBe(false);
	expect(world.agent.files.has("lab3/docs/notes.md")).toBe(true);
});

// --- Activity for idle stop (ADR 0032) ---

async function activityRow(): Promise<{
	last_activity_at: Date | null;
	idle_stop_at: Date | null;
}> {
	return world.db
		.selectFrom("workspaces")
		.select(["last_activity_at", "idle_stop_at"])
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
}

async function pendingIdleStop(): Promise<void> {
	await world.db
		.updateTable("workspaces")
		.set({
			last_activity_at: null,
			idle_stop_at: new Date(Date.now() + 5 * 60_000).toISOString(),
		})
		.where("id", "=", workspaceId)
		.execute();
}

dbTest("every file write by the owner is activity", async () => {
	seed("lab", "old.md", "text\n");
	// Only Date is faked, so each write can be a minute after the last.
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
	try {
		const writes = [
			() =>
				world.app.inject({
					method: "PUT",
					url: url("file", "?path=new.md"),
					headers: {
						...csrfHeaders(alice, PUBLIC_URL),
						"if-none-match": "*",
						"content-type": "text/plain",
					},
					payload: "hello\n",
				}),
			() =>
				world.app.inject({
					method: "POST",
					url: url("mkdir"),
					headers: csrfHeaders(alice, PUBLIC_URL),
					payload: { path: "docs" },
				}),
			() =>
				world.app.inject({
					method: "POST",
					url: url("move"),
					headers: csrfHeaders(alice, PUBLIC_URL),
					payload: { from: "old.md", to: "docs/old.md" },
				}),
			() =>
				world.app.inject({
					method: "DELETE",
					url: url("file", "?path=new.md"),
					headers: csrfHeaders(alice, PUBLIC_URL),
				}),
		];
		for (const write of writes) {
			vi.setSystemTime(Date.now() + 61_000);
			await pendingIdleStop();
			const res = await write();
			expect(res.statusCode).toBeLessThan(300);
			const row = await activityRow();
			expect(row.last_activity_at?.getTime()).toBe(Date.now());
			expect(row.idle_stop_at).toBeNull();
		}
	} finally {
		vi.useRealTimers();
	}
});

dbTest("a second write inside the minute writes no activity", async () => {
	const save = () =>
		world.app.inject({
			method: "POST",
			url: url("mkdir"),
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { path: `d${crypto.randomUUID()}` },
		});
	await save();
	expect((await activityRow()).last_activity_at).not.toBeNull();
	await pendingIdleStop();
	await save();
	const row = await activityRow();
	expect(row.last_activity_at).toBeNull();
	expect(row.idle_stop_at).not.toBeNull();
});

dbTest("reading files is not activity", async () => {
	seed("lab", "notes.md", "hi\n");
	await pendingIdleStop();
	expect((await get(alice, "file", "?path=notes.md")).statusCode).toBe(200);
	expect((await get(alice, "tree", "?path=")).statusCode).toBe(200);
	const row = await activityRow();
	expect(row.last_activity_at).toBeNull();
	expect(row.idle_stop_at).not.toBeNull();
});

dbTest("an administrator's file request is not the student's activity", async () => {
	seed("lab", "notes.md", "hi\n");
	await pendingIdleStop();
	const carol = new CookieJar();
	await loginAs(world.app, "carol", carol);
	expect((await get(carol, "file", "?path=notes.md")).statusCode).toBe(404);
	const write = await world.app.inject({
		method: "POST",
		url: url("mkdir"),
		headers: csrfHeaders(carol, PUBLIC_URL),
		payload: { path: "docs" },
	});
	expect(write.statusCode).toBe(404);
	const row = await activityRow();
	expect(row.last_activity_at).toBeNull();
	expect(row.idle_stop_at).not.toBeNull();
});

// ── The per-user write limit (ADR 0034 rulings 16 and 17) ──

dbTest(
	"file and project writes share one per-user limit; reads and other users are not held",
	async () => {
		const limited = buildTestServer(world.db, world.mock.issuer, {
			AGENT_PORT: world.agent.port,
			FILE_WRITE_LIMIT_PER_MINUTE: 3,
		});
		await limited.ready();
		try {
			const jar = new CookieJar();
			await loginAs(limited, "alice", jar);
			const write = (method: "POST" | "PUT", path: string, payload: unknown) =>
				limited.inject({
					method,
					url: `/workspaces/${workspaceId}/projects${path}`,
					headers: {
						...csrfHeaders(jar, PUBLIC_URL),
						"content-type": "application/json",
					},
					payload: JSON.stringify(payload),
				});

			expect(
				(await write("POST", `/${projectId}/mkdir`, { path: "a" })).statusCode,
			).toBe(201);
			expect(
				(await write("POST", `/${projectId}/mkdir`, { path: "b" })).statusCode,
			).toBe(201);
			expect(
				(await write("POST", "", { name: "second", source: "new" })).statusCode,
			).toBe(201);

			const refused = await write("POST", `/${projectId}/mkdir`, { path: "c" });
			expect(refused.statusCode).toBe(429);
			expect(refused.json()).toEqual({
				code: "RATE_LIMITED",
				message: "Too many requests just now. Try again in a minute.",
			});
			expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
			expect(Number(refused.headers["retry-after"])).toBeLessThanOrEqual(60);
			// A project write is held by the same count.
			expect(
				(await write("POST", "", { name: "third", source: "new" })).statusCode,
			).toBe(429);

			const read = await limited.inject({
				method: "GET",
				url: `/workspaces/${workspaceId}/projects/${projectId}/tree`,
				headers: { cookie: jar.cookieHeader() },
			});
			expect(read.statusCode).toBe(200);

			const bob = new CookieJar();
			await loginAs(limited, "bob", bob);
			const theirs = await limited.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/projects/${projectId}/mkdir`,
				headers: csrfHeaders(bob, PUBLIC_URL),
				payload: { path: "x" },
			});
			expect(theirs.statusCode).toBe(404);
		} finally {
			await limited.close();
		}
	},
);
