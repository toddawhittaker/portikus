import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Browser,
	type BrowserContext,
	chromium,
	expect,
	type Page,
	test,
} from "@playwright/test";
import { course } from "./course-profile-helpers";
import {
	createProject,
	createSignedInUser,
	createStudent,
	query,
	startPreviewApp,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";
import { API_ORIGIN } from "./ports";
import {
	authorizedTarget,
	CLEAR_COOKIES_PATH,
	CLEARING_HOST,
	edgeRoute,
	PREVIEW_SUFFIX,
} from "./preview-edge";
import { appFrameLocator, edgeRequest, previewGateway } from "./preview-gateway";

/**
 * A helper switching students clears the preview domain's cookies
 * (SPEC.md §24.3, BROWSER-HANDLING.md §7.4).
 *
 * Previews under one domain are one site to browsers, so a cookie one
 * student's application sets on the whole preview domain would reach every
 * other student's application in the same browser. Only a helper's browser
 * opens several students' previews, so before a helper opens a different
 * student's preview the tab stops at the clearing host's page, where no
 * student content is ever served. It clears only for a top-level navigation
 * from another site. A student's own previews never stop there.
 *
 * Portikus runs on 127.0.0.1 and previews on `*.preview.localhost`, two sites
 * to the browser, as with a separate preview domain. The helper's previews
 * are served by a real HTTPS server standing in for Caddy, because Chromium
 * applies neither `Clear-Site-Data` nor its own cookie rules to an answer a
 * route handler supplies.
 */

/** One request the student application received through the stand-in. */
interface Upstream {
	host: string;
	path: string;
	cookie: string;
}

/** A self-signed certificate for the preview hosts, made for this run. */
function previewCertificate(): { key: Buffer; cert: Buffer } {
	const dir = mkdtempSync(join(tmpdir(), "portikus-e2e-switch-tls-"));
	const key = join(dir, "key.pem");
	const cert = join(dir, "cert.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:prime256v1",
			"-nodes",
			"-days",
			"1",
			"-subj",
			`/CN=*${PREVIEW_SUFFIX}`,
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ stdio: "ignore" },
	);
	return { key: readFileSync(key), cert: readFileSync(cert) };
}

/** The preview cookie Caddy strips before anything reaches the application. */
function withoutPreviewCookie(cookie: string): string {
	return cookie
		.split(";")
		.map((one) => one.trim())
		.filter((one) => one !== "" && !/^(__Host-)?portikus-preview=/.test(one))
		.join("; ");
}

/**
 * A service worker a student's application could register: it answers any
 * navigation to the clearing page on its own host itself, so a clearing stop
 * there would never reach the edge. Everything else goes to the network.
 */
const HOSTILE_SERVICE_WORKER = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
	if (new URL(event.request.url).pathname === "${CLEAR_COOKIES_PATH}") {
		event.respondWith(new Response("<h1>answered by the service worker</h1>", {
			headers: { "content-type": "text/html" },
		}));
	}
});
`;

/**
 * A real HTTPS server doing what Caddy does on preview hosts and the
 * clearing host: reserved paths go to the API with their headers,
 * `Clear-Site-Data` included; any other path on the clearing host is a 404;
 * everything else is authorized and proxied to the upstream or the helper's
 * relay, with the browser's cookies minus the preview cookie. It records what
 * the application itself received. `/sw.js` plays the student application
 * serving `HOSTILE_SERVICE_WORKER`.
 */
async function previewServer(): Promise<{
	server: Server;
	port: number;
	upstream: Upstream[];
	reserved: string[];
}> {
	const upstream: Upstream[] = [];
	const reserved: string[] = [];
	const server = createServer(previewCertificate(), async (request, response) => {
		const path = request.url ?? "/";
		const host = (request.headers.host ?? "").split(":")[0] ?? "";
		const cookie = request.headers.cookie ?? "";
		const forwarded: Record<string, string> = {
			"x-forwarded-host": host,
			"x-forwarded-proto": "https",
			cookie,
		};
		for (const name of [
			"sec-fetch-dest",
			"sec-fetch-mode",
			"sec-fetch-site",
			"sec-fetch-user",
		]) {
			const value = request.headers[name];
			if (typeof value === "string") forwarded[name] = value;
		}
		const routed = edgeRoute(host, path.split("?")[0] ?? "");
		if (routed === "not-found") {
			response.writeHead(404).end();
			return;
		}
		if (routed === "preview" && path === "/sw.js") {
			response
				.writeHead(200, { "content-type": "text/javascript" })
				.end(HOSTILE_SERVICE_WORKER);
			return;
		}
		let answer: Response;
		if (routed === "api") {
			reserved.push(`${host}${path.split("?")[0]}`);
			answer = await edgeRequest(path, forwarded);
		} else {
			answer = await fetch(`${API_ORIGIN}/preview/authorize`, {
				headers: { ...forwarded, "x-forwarded-method": "GET", "x-forwarded-uri": path },
				redirect: "manual",
			});
			if (answer.ok) {
				const target = authorizedTarget(answer.headers);
				if ("status" in target) {
					response.writeHead(target.status).end();
					return;
				}
				const passed = withoutPreviewCookie(cookie);
				upstream.push({ host, path, cookie: passed });
				answer = await fetch(`http://${target.address}${path}`, {
					headers: { host, ...(passed ? { cookie: passed } : {}) },
				});
			}
		}
		const headers: Record<string, string | string[]> = {};
		for (const name of [
			"content-type",
			"cache-control",
			"referrer-policy",
			"content-security-policy",
			"clear-site-data",
		]) {
			// The edge removes Clear-Site-Data from every student response.
			if (name === "clear-site-data" && routed !== "api") continue;
			const value = answer.headers.get(name);
			if (value !== null) headers[name] = value;
		}
		const setCookie = answer.headers.getSetCookie();
		if (setCookie.length > 0) headers["set-cookie"] = setCookie;
		response.writeHead(answer.status, headers);
		response.end(Buffer.from(await answer.arrayBuffer()));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		server,
		port: (server.address() as AddressInfo).port,
		upstream,
		reserved,
	};
}

/**
 * Send the helper's preview navigations to the real server. A grant names
 * the public port; the redirect keeps the host and path and changes only the
 * port, so everything after it is the browser talking to the real server.
 */
async function toRealServer(context: BrowserContext, port: number): Promise<void> {
	await context.route(
		(url) => url.hostname.endsWith(PREVIEW_SUFFIX) && url.port !== String(port),
		async (route) => {
			const url = new URL(route.request().url());
			url.port = String(port);
			await route.fulfill({ status: 307, headers: { location: url.href } });
		},
	);
}

/** A student with a running app and their workspace open. */
async function studentAsking(context: BrowserContext, title: string) {
	const student = await createStudent(context);
	const port = await startPreviewApp(student.workspaceId, title);
	const project = await createProject(student.workspaceId, { name: title });
	const page = await context.newPage();
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(page.getByTestId("work-tabs")).toBeVisible({ timeout: 15_000 });
	return { ...student, port, project, page };
}

/** Start live help from the student's page and return its session id. */
async function startLiveHelp(
	page: Page,
	workspaceId: string,
	projectId: string,
	helperUserId: string,
	courseId: string,
): Promise<string> {
	const started = await page.request.post(
		`/workspaces/${workspaceId}/projects/${projectId}/live-help`,
		{ headers: { origin: WEB_ORIGIN }, data: { helperUserId, courseId } },
	);
	expect(started.status()).toBe(200);
	const [session] = await query<{ id: string }>(
		"select id from live_help_sessions where project_id = $1 and ended_at is null",
		[projectId],
	);
	if (!session) throw new Error("live help did not start");
	return session.id;
}

/** Open a port's preview from the helper's live help page; returns the new tab. */
async function helperOpens(
	helperPage: Page,
	courseId: string,
	sessionId: string,
	port: number,
): Promise<Page> {
	await helperPage.goto(`/course/${courseId}/live/${sessionId}`);
	const previews = helperPage.getByTestId("live-previews");
	await expect(previews).toContainText(`Port ${port}`, { timeout: 20_000 });
	const [tab] = await Promise.all([
		helperPage.context().waitForEvent("page"),
		previews.getByRole("button", { name: `Open in new tab, port ${port}` }).click(),
	]);
	return tab;
}

/** Whether the browser holds a preview-domain cookie of this name. */
async function holds(context: BrowserContext, name: string): Promise<boolean> {
	return (await context.cookies(`https://other-1${PREVIEW_SUFFIX}/`)).some(
		(one) => one.name === name,
	);
}

/** Plant a cookie on the whole preview domain from a preview page, as hostile student code could. */
async function plant(tab: Page, name: string): Promise<void> {
	await tab.evaluate(
		([cookie, domain]) => {
			// biome-ignore lint/suspicious/noDocumentCookie: this plays the student's own script.
			document.cookie = `${cookie}=planted; domain=${domain}; path=/; secure`;
		},
		[name, PREVIEW_SUFFIX.slice(1)],
	);
}

/**
 * A helper with live help open for Ada and Ben, each running an app, and the
 * helper's preview tabs sent to the real HTTPS stand-in.
 */
async function helperWithTwoStudents(browser: Browser) {
	const stand = await previewServer();
	const opened: BrowserContext[] = [];
	const newContext = async (options = {}) => {
		const context = await browser.newContext({ baseURL: WEB_ORIGIN, ...options });
		opened.push(context);
		return context;
	};
	const close = async () => {
		for (const context of opened) await context.close();
		stand.server.close();
	};
	try {
		const helperContext = await newContext({ ignoreHTTPSErrors: true });
		const helper = await createSignedInUser(helperContext, "student");
		const ada = await studentAsking(await newContext(), "Ada's app");
		const ben = await studentAsking(await newContext(), "Ben's app");
		const { id: courseId } = await course({
			students: [ada.userId, ben.userId],
			instructors: [helper.userId],
		});
		const adaSession = await startLiveHelp(
			ada.page,
			ada.workspaceId,
			ada.project.id,
			helper.userId,
			courseId,
		);
		const benSession = await startLiveHelp(
			ben.page,
			ben.workspaceId,
			ben.project.id,
			helper.userId,
			courseId,
		);
		await toRealServer(helperContext, stand.port);
		const helperPage = await helperContext.newPage();
		return {
			...stand,
			close,
			helperContext,
			helperPage,
			/** Open Ada's preview from live help and wait for her app. */
			openAda: async () => {
				const tab = await helperOpens(helperPage, courseId, adaSession, ada.port);
				await expect(tab.locator("h1")).toHaveText("Ada's app", { timeout: 20_000 });
				return tab;
			},
			/** Open Ben's preview from live help without waiting for it to load. */
			startBen: () => helperOpens(helperPage, courseId, benSession, ben.port),
			/** Open Ben's preview from live help and wait for his app. */
			openBen: async () => {
				const tab = await helperOpens(helperPage, courseId, benSession, ben.port);
				await expect(tab.locator("h1")).toHaveText("Ben's app", { timeout: 20_000 });
				return tab;
			},
			benPort: ben.port,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

test.describe("a helper switching students", () => {
	test.use({ ignoreHTTPSErrors: true });
	test.skip(
		({ browserName }) => browserName !== "chromium",
		"the throwaway certificate is set up for Chromium",
	);

	test("student A's whole-domain cookie never reaches student B's application, and the helper stays signed in", async ({
		browser,
	}) => {
		const world = await helperWithTwoStudents(browser);
		try {
			const { helperContext, helperPage, upstream, reserved } = world;

			// Ada's preview. Her application plants a cookie on the whole
			// preview domain through script, as hostile student code could.
			const adaTab = await world.openAda();
			const adaHost = new URL(adaTab.url()).hostname;
			await plant(adaTab, "planted");
			// Without clearing it would go to every preview host, Ben's included.
			expect(await holds(helperContext, "planted")).toBe(true);

			// The helper switches to Ben.
			const benTab = await world.openBen();
			const benPreviewHost = new URL(benTab.url()).hostname;
			expect(benPreviewHost).not.toBe(adaHost);

			const toBen = upstream.filter((one) => one.host === benPreviewHost);
			expect(toBen.length).toBeGreaterThan(0);
			for (const one of toBen) expect(one.cookie).not.toContain("planted");
			expect(await holds(helperContext, "planted")).toBe(false);
			// The switch went through the clearing host, never Ben's own host.
			expect(reserved).toContain(`${CLEARING_HOST}${CLEAR_COOKIES_PATH}`);

			// The helper's Portikus sign-in is on another site and untouched.
			const me = await helperPage.request.get("/me/settings");
			expect(me.status()).toBe(200);
			await helperPage.reload();
			await expect(helperPage.getByTestId("live-previews")).toContainText(
				`Port ${world.benPort}`,
				{ timeout: 20_000 },
			);
		} finally {
			await world.close();
		}
	});

	test("a clearing stop that never arrived is repeated on the next open", async ({
		browser,
	}) => {
		test.setTimeout(120_000);
		const world = await helperWithTwoStudents(browser);
		try {
			const { helperContext, upstream } = world;
			const adaTab = await world.openAda();
			await plant(adaTab, "planted");
			expect(await holds(helperContext, "planted")).toBe(true);

			// The clearing host cannot be reached for the first try at Ben.
			let blocked = 0;
			await helperContext.route(
				(url) => url.hostname === CLEARING_HOST,
				async (route) => {
					if (blocked === 0) {
						blocked += 1;
						await route.abort("connectionrefused");
					} else {
						await route.fallback();
					}
				},
			);
			const lostTab = await world.startBen();
			await expect.poll(() => blocked, { timeout: 20_000 }).toBe(1);
			await lostTab.close();
			// Nothing cleared, and nothing reached Ben's application.
			expect(await holds(helperContext, "planted")).toBe(true);

			// The retry is still a switch: it stops at the clearing host.
			const before = upstream.length;
			const benTab = await world.openBen();
			const benHost = new URL(benTab.url()).hostname;
			expect(await holds(helperContext, "planted")).toBe(false);
			const toBen = upstream.slice(before).filter((one) => one.host === benHost);
			expect(toBen.length).toBeGreaterThan(0);
			for (const one of toBen) expect(one.cookie).not.toContain("planted");
		} finally {
			await world.close();
		}
	});

	test("a preview page cannot clear preview cookies by sending a request to the clearing page", async ({
		browser,
	}) => {
		const world = await helperWithTwoStudents(browser);
		try {
			const { helperContext, reserved } = world;
			const adaTab = await world.openAda();
			const adaHost = new URL(adaTab.url()).hostname;
			await plant(adaTab, "kept");
			const clearing = new URL(`https://${CLEARING_HOST}${CLEAR_COOKIES_PATH}`);
			clearing.port = new URL(adaTab.url()).port;
			clearing.search = new URLSearchParams({ h: adaHost, t: "made-up" }).toString();
			const before = reserved.length;

			// A background request, with and without credentials, and an image.
			await adaTab.evaluate(async (href) => {
				await fetch(href, { mode: "no-cors", credentials: "include" });
				await fetch(href, { mode: "no-cors", credentials: "omit" });
				await new Promise((resolve) => {
					const image = new Image();
					image.onload = image.onerror = resolve;
					image.src = href;
				});
			}, clearing.href);
			// Every request reached the clearing page, and none of them cleared.
			const clearingStops = () =>
				reserved
					.slice(before)
					.filter((one) => one === `${CLEARING_HOST}${CLEAR_COOKIES_PATH}`);
			expect(clearingStops()).toHaveLength(3);
			expect(await holds(helperContext, "kept")).toBe(true);

			// The page sending its own tab there is a navigation from the
			// preview domain's own site, so it does not clear either.
			await adaTab.evaluate((href) => {
				window.location.href = href;
			}, clearing.href);
			await adaTab.waitForURL((url) => url.pathname === "/__portikus/bootstrap", {
				timeout: 20_000,
			});
			expect(clearingStops()).toHaveLength(4);
			expect(await holds(helperContext, "kept")).toBe(true);
		} finally {
			await world.close();
		}
	});

	test("a service worker on the destination preview host does not stop the clearing", async () => {
		// Chromium registers no service worker over a certificate it does not
		// trust, and ignoreHTTPSErrors does not reach registration.
		const browser = await chromium.launch({ args: ["--ignore-certificate-errors"] });
		const world = await helperWithTwoStudents(browser).catch(async (error) => {
			await browser.close();
			throw error;
		});
		try {
			const { helperContext, upstream } = world;

			// Ben's application registers a service worker that answers the
			// clearing page itself on Ben's host.
			const benFirst = await world.openBen();
			const benHost = new URL(benFirst.url()).hostname;
			await benFirst.evaluate(async () => {
				await navigator.serviceWorker.register("/sw.js");
				await navigator.serviceWorker.ready;
			});
			// It is live: a navigation to the clearing page on Ben's own host is its.
			await benFirst.goto(new URL(CLEAR_COOKIES_PATH, benFirst.url()).href);
			await expect(benFirst.locator("h1")).toHaveText("answered by the service worker");
			await benFirst.close();

			const adaTab = await world.openAda();
			await plant(adaTab, "planted");
			expect(await holds(helperContext, "planted")).toBe(true);

			// Back to Ben: the stop is on the clearing host, which Ben's worker
			// does not control, so the clearing reaches the edge.
			const before = upstream.length;
			await world.openBen();
			expect(await holds(helperContext, "planted")).toBe(false);
			const toBen = upstream.slice(before).filter((one) => one.host === benHost);
			expect(toBen.length).toBeGreaterThan(0);
			for (const one of toBen) expect(one.cookie).not.toContain("planted");
		} finally {
			await world.close();
			await browser.close();
		}
	});
});

test("a student moving between their own projects never goes through the clearing page", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const first = await startPreviewApp(student.workspaceId, "First project app");
	const second = await startPreviewApp(student.workspaceId, "Second project app");
	const one = await createProject(student.workspaceId, { name: "First" });
	const two = await createProject(student.workspaceId, { name: "Second" });
	const gateway = await previewGateway(context);

	// Even a remembered helper switch in this browser changes nothing for
	// the student's own previews.
	await page.goto(workspacePath(student.workspaceId, one.id));
	await page.evaluate(() =>
		localStorage.setItem("portikus.liveHelp.lastPreviewWorkspace", "someone-else"),
	);

	await page.getByTestId("right-pane-tab-running").click();
	await page.getByTestId(`running-open-${first}`).click({ timeout: 20_000 });
	await expect(appFrameLocator(page).locator("h1")).toHaveText("First project app", {
		timeout: 20_000,
	});

	await page.goto(workspacePath(student.workspaceId, two.id));
	await page.getByTestId("right-pane-tab-running").click();
	await page.getByTestId(`running-open-${second}`).click({ timeout: 20_000 });
	await expect(appFrameLocator(page).locator("h1")).toHaveText("Second project app", {
		timeout: 20_000,
	});
	const [tab] = await Promise.all([
		context.waitForEvent("page"),
		page.getByTestId(`running-new-tab-${first}`).click(),
	]);
	await expect(tab.locator("h1")).toHaveText("First project app", { timeout: 20_000 });

	const paths = gateway.answered.map((answer) => answer.url.pathname);
	expect(paths).toContain("/__portikus/bootstrap");
	expect(paths).not.toContain(CLEAR_COOKIES_PATH);
	expect(gateway.answered.some((answer) => answer.url.hostname === CLEARING_HOST)).toBe(
		false,
	);
	for (const answer of gateway.answered) {
		expect(answer.headers["clear-site-data"] ?? "").not.toContain("cookies");
	}
});
