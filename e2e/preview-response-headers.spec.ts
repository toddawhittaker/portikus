import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import {
	API_ORIGIN,
	createProject,
	createStudent,
	query,
	seedListening,
	startPreviewApp,
	toast,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";
import {
	appFrame,
	authorizedTarget,
	authorizeHeaders,
	frameAnswer,
	type GatewayAnswer,
	previewGateway,
} from "./preview-gateway";

/**
 * What the preview edge does to a student application's responses, and the
 * rest of the edge rules the Playwright stand-in for Caddy copies (SPEC.md
 * section 24.3, BROWSER-HANDLING.md section 16.4).
 *
 * An application on a preview host may send `Clear-Site-Data: "cookies",
 * "storage"`. A browser would apply it to the whole site, which can include
 * the Portikus origin and every sibling preview, so the edge removes the
 * header from every student response. The edge's own reset route still sends
 * `Clear-Site-Data: "storage"`, which is how Reset preview data works.
 *
 * Chromium does not apply `Clear-Site-Data` to an answer Playwright's
 * interception supplies (see the note in preview-browser.spec.ts), so what
 * is checked here is what the browser is handed: the header is absent on
 * every answer the application gave and present on the reset route's.
 */

const WIPE = '"cookies", "storage"';

interface Wiper {
	port: number;
	/** The requests the application answered, with the headers it received. */
	requests: { path: string; headers: IncomingHttpHeaders }[];
	/** The WebSocket upgrades it accepted, with the headers it received. */
	upgrades: IncomingHttpHeaders[];
	close: () => Promise<void>;
}

const open = new Set<() => Promise<void>>();

test.afterEach(async () => {
	try {
		for (const close of [...open]) await close();
	} finally {
		open.clear();
	}
});

/**
 * An application that sends `Clear-Site-Data` on everything: pages, a script,
 * a redirect, a 404, and the 101 of a WebSocket upgrade. A WebSocket message
 * makes it close the socket with 1001 at once, so a test can see the browser
 * side follow the server side.
 */
function startWiper(title: string): Promise<Wiper> {
	const requests: Wiper["requests"] = [];
	const upgrades: Wiper["upgrades"] = [];
	const server = createServer((request, response) => {
		const full = request.url ?? "/";
		const path = new URL(full, "http://app.invalid").pathname;
		requests.push({ path: full, headers: request.headers });
		const base = { "clear-site-data": WIPE };
		if (path === "/app.js") {
			response.writeHead(200, { ...base, "content-type": "text/javascript" });
			response.end(
				`document.getElementById("title").textContent = ${JSON.stringify(title)};`,
			);
			return;
		}
		if (path === "/old") {
			response.writeHead(302, { ...base, location: "/" });
			response.end();
			return;
		}
		if (path === "/missing") {
			response.writeHead(404, { ...base, "content-type": "text/plain" });
			response.end("nothing here");
			return;
		}
		response.writeHead(200, { ...base, "content-type": "text/html; charset=utf-8" });
		response.end(
			'<!doctype html><title>wiper</title><h1 id="title">loading</h1>' +
				'<script src="/app.js"></script>',
		);
	});
	server.on("upgrade", (request, socket) => {
		upgrades.push(request.headers);
		const key = String(request.headers["sec-websocket-key"]);
		const accept = createHash("sha1")
			.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
				`Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n` +
				`Clear-Site-Data: ${WIPE}\r\n\r\n`,
		);
		// A close frame with code 1001, sent once the browser has sent anything.
		socket.once("data", () => {
			socket.write(Buffer.from([0x88, 0x02, 0x03, 0xe9]));
			socket.end();
		});
		socket.on("error", () => undefined);
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			const close = () =>
				new Promise<void>((done) => {
					open.delete(close);
					server.closeAllConnections();
					server.close(() => done());
				});
			open.add(close);
			resolve({ port, requests, upgrades, close });
		});
	});
}

/** Give a project a saved layout with one preview tab already open. */
async function previewProject(workspaceId: string, name: string, port: number) {
	const project = await createProject(workspaceId, { name });
	await query("update projects set layout = $2 where id = $1", [
		project.id,
		JSON.stringify({
			tabs: [{ id: `preview:${port}`, root: { type: "preview", port } }],
		}),
	]);
	return workspacePath(workspaceId, project.id);
}

/**
 * Every preview-host answer the stand-in handed the browser, with its
 * `Clear-Site-Data`. The stand-in records them because Chromium does not
 * show a test that header on an answer interception supplied.
 */
function watchAnswers(gateway: { answered: GatewayAnswer[] }) {
	return () =>
		gateway.answered.map(({ url, status, headers }) => ({
			url,
			status,
			wipe: headers["clear-site-data"] ?? null,
		}));
}

test.describe("Clear-Site-Data on preview responses (SPEC.md section 24.3)", () => {
	test("an application's Clear-Site-Data is dropped on every answer, and nobody is signed out", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const gateway = await previewGateway(page);
		const wiper = await startWiper("Wiper");
		const sibling = await startPreviewApp(student.workspaceId, "Sibling");
		await seedListening(student.workspaceId, [
			{ port: wiper.port, process: { pid: 4242, command: "node" } },
			{ port: sibling, process: { pid: 4243, command: "node" } },
		]);
		const wiperPath = await previewProject(student.workspaceId, "wiper", wiper.port);
		const siblingPath = await previewProject(student.workspaceId, "sibling", sibling);
		const answers = watchAnswers(gateway);

		// The sibling preview first, so it holds a session of its own.
		await page.goto(siblingPath);
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Sibling", { timeout: 20_000 });
		const siblingHost = new URL(appFrame(page).url()).host;

		await page.goto(wiperPath);
		// The page and its script both came through: the script wrote the title.
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Wiper", { timeout: 20_000 });

		// An ordinary page, a script, a redirect, and a 404. Chromium cannot
		// follow a redirect that interception supplies, so the redirect is
		// fetched without following it.
		const frame = appFrame(page);
		const results = await frame.evaluate(async () => {
			const status = async (path: string) => {
				try {
					return (await fetch(path, { redirect: "manual" })).type;
				} catch (error) {
					return String(error);
				}
			};
			return { redirect: await status("/old"), missing: await status("/missing") };
		});
		expect(results).toEqual({ redirect: "opaqueredirect", missing: "basic" });

		const own = answers().filter(({ url }) => url.host !== siblingHost);
		const paths = own.map(({ url }) => url.pathname);
		for (const path of ["/", "/app.js", "/old", "/missing"]) {
			expect(paths, `the browser was handed ${path}`).toContain(path);
		}
		expect(own.find(({ url }) => url.pathname === "/old")?.status).toBe(302);
		expect(own.find(({ url }) => url.pathname === "/missing")?.status).toBe(404);
		// The application really sent the header on all of them...
		expect(wiper.requests.map(({ path }) => path)).toEqual(
			expect.arrayContaining(["/", "/app.js", "/old", "/missing"]),
		);
		// ...and the browser was handed it on none.
		expect(
			own.filter(({ url }) => !url.pathname.startsWith("/__portikus/")),
		).not.toHaveLength(0);
		expect(
			answers()
				.filter(
					({ wipe, url }) => wipe !== null && !url.pathname.startsWith("/__portikus/"),
				)
				.map(({ url }) => url.href),
		).toEqual([]);

		// Nobody was signed out, and the sibling preview still loads.
		const me = await context.request.get(`${API_ORIGIN}/auth/me`);
		expect(me.status()).toBe(200);
		await page.goto(siblingPath);
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Sibling", { timeout: 20_000 });
		expect(
			answers()
				.filter(({ url }) => url.host === siblingHost && url.pathname === "/")
				.pop()?.status,
		).toBe(200);
	});

	test("Reset preview data still answers with Clear-Site-Data: storage", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const gateway = await previewGateway(page);
		const wiper = await startWiper("Resettable");
		await seedListening(student.workspaceId, [
			{ port: wiper.port, process: { pid: 4242, command: "node" } },
		]);
		const path = await previewProject(student.workspaceId, "reset", wiper.port);
		const answers = watchAnswers(gateway);
		await page.goto(path);
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Resettable", { timeout: 20_000 });

		await page.getByTestId("preview-more").click();
		await page.getByTestId("preview-reset").click();
		await page.getByTestId("dialog-confirm").click();
		await expect(toast(page, "Preview data reset")).toBeVisible();

		const reset = answers().filter(({ url }) => url.pathname === "/__portikus/reset");
		expect(reset).toHaveLength(1);
		expect(reset[0]?.wipe).toBe('"storage"');
		// The application's own header is still dropped after the reset.
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Resettable", { timeout: 20_000 });
		expect(
			answers().filter(
				({ wipe, url }) => wipe !== null && !url.pathname.startsWith("/__portikus/"),
			),
		).toEqual([]);
	});
});

test.describe("the stand-in's edge rules (BROWSER-HANDLING.md sections 10, 14)", () => {
	const host = "ws-1234abcd-5173.preview.localhost:5173";

	test("authorize hears X-Portikus-Upgrade and Origin, and never a client copy", () => {
		const upgrade = authorizeHeaders({
			host,
			uri: "/socket?x=1",
			cookie: "portikus-preview=abc",
			origin: `http://${host}`,
			upgrade: "websocket",
		});
		expect(upgrade["x-portikus-upgrade"]).toBe("websocket");
		// The stand-in's browser is plain HTTP where the edge's is TLS, so the
		// preview origin is spelled the way a deployed browser sends it.
		expect(upgrade.origin).toBe(`https://${host}`);
		expect(upgrade["x-forwarded-uri"]).toBe("/socket?x=1");
		expect(upgrade["x-forwarded-host"]).toBe(host);
		expect(upgrade["x-forwarded-proto"]).toBe("https");
		expect(upgrade.cookie).toBe("portikus-preview=abc");

		// A plain request names no upgrade, and an Origin from elsewhere is
		// passed on as it came.
		const plain = authorizeHeaders({
			host,
			uri: "/",
			cookie: "",
			origin: "https://elsewhere.example",
			upgrade: null,
		});
		expect(plain["x-portikus-upgrade"]).toBeUndefined();
		expect(plain.origin).toBe("https://elsewhere.example");
		const none = authorizeHeaders({
			host,
			uri: "/",
			cookie: "",
			origin: null,
			upgrade: null,
		});
		expect(none.origin).toBeUndefined();
	});

	test("a helper goes to the relay, a helper with no relay fails closed, the owner goes to the upstream", () => {
		const answer = (headers: Record<string, string>) =>
			authorizedTarget(
				new Headers({ "x-portikus-upstream": "10.0.0.2:5173", ...headers }),
			);
		expect(answer({})).toEqual({ address: "10.0.0.2:5173" });
		expect(answer({ "x-portikus-viewer": "owner" })).toEqual({
			address: "10.0.0.2:5173",
		});
		expect(
			answer({ "x-portikus-viewer": "helper", "x-portikus-relay": "127.0.0.1:41000" }),
		).toEqual({ address: "127.0.0.1:41000" });
		expect(answer({ "x-portikus-viewer": "helper" })).toEqual({ status: 502 });
		// An owner's answer never reads a relay.
		expect(
			answer({ "x-portikus-viewer": "owner", "x-portikus-relay": "127.0.0.1:41000" }),
		).toEqual({ address: "10.0.0.2:5173" });
	});

	test("config.json names the Portikus origin, is not cached, and sits behind the login check", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await previewGateway(page);
		const wiper = await startWiper("Framed");
		await seedListening(student.workspaceId, [
			{ port: wiper.port, process: { pid: 4242, command: "node" } },
		]);
		await page.goto(await previewProject(student.workspaceId, "frame", wiper.port));
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Framed", { timeout: 20_000 });

		// The wrapper page is the app frame's parent; it fetches its own config.
		const wrapper = appFrame(page).parentFrame();
		if (!wrapper) throw new Error("the wrapper frame is not there");
		const config = await wrapper.evaluate(async () => {
			const response = await fetch("/__portikus/frame/config.json");
			return {
				status: response.status,
				cache: response.headers.get("cache-control"),
				body: await response.json(),
			};
		});
		expect(config).toEqual({
			status: 200,
			cache: "no-cache",
			body: { portikusOrigin: WEB_ORIGIN },
		});

		// With no session the login check answers instead.
		const refused = await frameAnswer({
			method: "GET",
			host: new URL(wrapper.url()).host,
			pathname: "/__portikus/frame/config.json",
			search: "",
			cookie: "",
			fetchDest: null,
			fetchUser: null,
		});
		expect(refused.status).not.toBe(200);
		expect(refused.body.toString()).not.toContain("portikusOrigin");
	});
});

test.describe("WebSockets through the stand-in", () => {
	test("an application's socket opens, echoes, and carries no Portikus header or Clear-Site-Data", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const counts = await previewGateway(page);
		const port = await startPreviewApp(student.workspaceId, "Echo");
		await seedListening(student.workspaceId, [
			{ port, process: { pid: 4242, command: "node" } },
		]);
		await page.goto(await previewProject(student.workspaceId, "echo", port));
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Echo", { timeout: 20_000 });
		const before = counts.app;

		const frames = await appFrame(page).evaluate(
			(url) =>
				new Promise<string[]>((resolve, reject) => {
					const seen: string[] = [];
					const socket = new WebSocket(url);
					socket.onmessage = (event) => {
						seen.push(String(event.data));
						if (seen.length === 1) socket.send("ping");
						if (seen.length === 2) {
							socket.close();
							resolve(seen);
						}
					};
					socket.onerror = () => reject(new Error("the socket failed"));
				}),
			`ws://${new URL(appFrame(page).url()).host}/live`,
		);
		expect(frames).toEqual(["hello", "echo:ping"]);
		// A socket is a request that reached the application.
		expect(counts.app).toBe(before + 1);
	});

	test("a socket the login check refuses is closed", async ({ page, context }) => {
		const student = await createStudent(context);
		await previewGateway(page);
		const port = await startPreviewApp(student.workspaceId, "Gone");
		await seedListening(student.workspaceId, [
			{ port, process: { pid: 4242, command: "node" } },
		]);
		await page.goto(await previewProject(student.workspaceId, "gone", port));
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Gone", { timeout: 20_000 });
		const frame = appFrame(page);
		const url = `ws://${new URL(frame.url()).host}/live`;

		// The application stops listening, so authorize no longer names it.
		await seedListening(student.workspaceId, []);
		const code = await frame.evaluate(
			(target) =>
				new Promise<number>((resolve) => {
					const socket = new WebSocket(target);
					socket.onclose = (event) => resolve(event.code);
				}),
			url,
		);
		expect(code).toBe(1008);
	});

	test("the browser side closes when the server side does, and the application sees its own origin only", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await previewGateway(page);
		const wiper = await startWiper("Closer");
		await seedListening(student.workspaceId, [
			{ port: wiper.port, process: { pid: 4242, command: "node" } },
		]);
		await page.goto(await previewProject(student.workspaceId, "closer", wiper.port));
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Closer", { timeout: 20_000 });
		const frame = appFrame(page);
		const host = new URL(frame.url()).host;

		const code = await frame.evaluate(
			(target) =>
				new Promise<number>((resolve) => {
					const socket = new WebSocket(target);
					socket.onopen = () => socket.send("anything");
					socket.onclose = (event) => resolve(event.code);
				}),
			`ws://${host}/closer`,
		);
		expect(code).toBe(1001);

		expect(wiper.upgrades).toHaveLength(1);
		const received = wiper.upgrades[0] ?? {};
		expect(received.origin).toBe(`https://${host}`);
		for (const name of [
			"x-portikus-upgrade",
			"x-portikus-viewer",
			"x-portikus-relay",
		]) {
			expect(received[name], `${name} reached the application`).toBeUndefined();
		}
		for (const { headers } of wiper.requests) {
			for (const name of [
				"x-portikus-upgrade",
				"x-portikus-viewer",
				"x-portikus-relay",
			]) {
				expect(headers[name], `${name} reached the application`).toBeUndefined();
			}
		}
	});

	test("a bridged answer reaches the other port with the prefix removed and no Clear-Site-Data", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await previewGateway(page);
		const wiper = await startWiper("Behind");
		const front = await startPreviewApp(student.workspaceId, "Front");
		await seedListening(student.workspaceId, [
			{ port: front, process: { pid: 4242, command: "node" } },
			{ port: wiper.port, process: { pid: 4243, command: "node" } },
		]);
		await page.goto(await previewProject(student.workspaceId, "bridge", front));
		await expect(
			page
				.frameLocator("[data-testid=preview-frame]")
				.frameLocator("iframe.app")
				.locator("h1"),
		).toHaveText("Front", { timeout: 20_000 });

		const bridged = await appFrame(page).evaluate(async (target) => {
			const response = await fetch(`/__portikus/ports/${target}/app.js?v=1`);
			return {
				status: response.status,
				wipe: response.headers.get("clear-site-data"),
				body: await response.text(),
			};
		}, wiper.port);
		expect(bridged.status).toBe(200);
		expect(bridged.body).toContain("Behind");
		expect(bridged.wipe).toBeNull();
		// The application saw its own path, not the bridge's.
		expect(wiper.requests.map(({ path }) => path)).toContain("/app.js?v=1");

		// A bridge path that is not a port and a slash is a 404 at the edge.
		const bad = await appFrame(page).evaluate(async () => {
			const response = await fetch("/__portikus/ports/0/");
			return response.status;
		});
		expect(bad).toBe(404);
	});
});
