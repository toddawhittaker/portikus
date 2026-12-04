import { expect, type Frame, type Page, test } from "@playwright/test";
import {
	API_ORIGIN,
	createProject,
	createStudent,
	query,
	startPreviewApp,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";
import {
	appFrame,
	appFrameLocator,
	edgeCookieJar,
	frameAnswerFor,
	requireFrameBuild,
	previewGateway as sharedGateway,
} from "./preview-gateway";

/**
 * Preview code running in student A's own browser gets none of the control
 * plane's authority (SPEC.md §24; BROWSER-HANDLING.md
 * §7, §12, §25.1). From inside the preview frame it cannot read `/auth/me`,
 * cannot change anything through the API, and cannot see the session cookie,
 * which is HttpOnly and host-only.
 *
 * Two hops are stood in for. Caddy, as in preview.spec.ts: a small gateway
 * on the page answers the preview host from the real API. And the cookie jar
 * of a same-site deployment: Portikus here runs on 127.0.0.1, which cannot
 * share a site with the preview suffix, so Chromium never attaches the
 * session cookie to the frame's requests. `sameSiteSession` attaches it, with
 * the `Sec-Fetch-Site: same-site` a deployed browser sends, so the API's own
 * checks are what must refuse the request.
 */

const PREVIEW_SUFFIX = ".preview.localhost";

/** Stand in for Caddy for the browser's requests to preview hosts. */
async function previewGateway(page: Page): Promise<void> {
	requireFrameBuild();
	const jar = edgeCookieJar();
	async function proxy(host: string, path: string, cookie: string) {
		const authorized = await fetch(`${API_ORIGIN}/preview/authorize`, {
			headers: { "x-forwarded-host": host, "x-forwarded-proto": "https", cookie },
			redirect: "manual",
		});
		if (!authorized.ok) return authorized;
		const upstream = authorized.headers.get("x-portikus-upstream");
		if (!upstream) throw new Error("the authorization answer named no upstream");
		return fetch(`http://${upstream}${path}`, {
			headers: { host },
			redirect: "manual",
		});
	}

	await page.route(
		(url) => url.hostname.endsWith(PREVIEW_SUFFIX),
		async (route) => {
			const url = new URL(route.request().url());
			const fromBrowser = (await route.request().headerValue("cookie")) ?? "";
			const cookie = jar.withJar(url.host, fromBrowser);
			const path = `${url.pathname}${url.search}`;
			let answer: Response;
			const wrapper = await frameAnswerFor(route.request(), cookie);
			if (wrapper) return route.fulfill(wrapper);
			if (url.pathname.startsWith("/__portikus/")) {
				answer = await fetch(`${API_ORIGIN}${path}`, {
					headers: {
						"x-forwarded-host": url.host,
						"x-forwarded-proto": "https",
						cookie,
					},
					redirect: "manual",
				});
				jar.remember(url.host, answer);
			} else {
				answer = await proxy(url.host, path, cookie);
			}
			return route.fulfill({
				status: answer.status,
				headers: {
					"content-type": answer.headers.get("content-type") ?? "text/plain",
				},
				body: Buffer.from(await answer.arrayBuffer()),
			});
		},
	);
}

/**
 * Give every request the preview frame sends to Portikus the student's
 * session cookie, and record what the API answered.
 */
async function sameSiteSession(
	page: Page,
	sessionToken: string,
): Promise<{ url: string; method: string; status: number; html: boolean }[]> {
	const answered: { url: string; method: string; status: number; html: boolean }[] = [];
	await page.route(`${WEB_ORIGIN}/**`, async (route) => {
		const request = route.request();
		const origin = await request.headerValue("origin");
		// Portikus's own page sends its own origin or none; anything else came
		// from the preview frame (a form post from it says "null").
		if (origin === null || origin === WEB_ORIGIN) return route.fallback();
		const response = await route.fetch({
			headers: {
				...request.headers(),
				cookie: `portikus_session=${sessionToken}`,
				"sec-fetch-site": "same-site",
			},
		});
		answered.push({
			url: request.url(),
			method: request.method(),
			status: response.status(),
			html: (response.headers()["content-type"] ?? "").startsWith("text/html"),
		});
		return route.fulfill({ response });
	});
	return answered;
}

/** Sign A in, open a preview of A's own application, and return the frame. */
async function openOwnPreview(page: Page) {
	const context = page.context();
	const student = await createStudent(context);
	await previewGateway(page);
	const port = await startPreviewApp(student.workspaceId, "Hostile preview");
	const project = await createProject(student.workspaceId, { name: "hostile" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(page.getByTestId("work-tabs")).toBeVisible({ timeout: 15_000 });
	await page.getByTestId("right-pane-tab-running").click();
	await page.getByTestId(`running-open-${port}`).click({ timeout: 20_000 });
	await expect(appFrameLocator(page).locator("h1")).toHaveText("Hostile preview", {
		timeout: 20_000,
	});
	// Routed only now: sending every module of the page load through the
	// route slows that load past its timeout when the whole suite runs.
	const answered = await sameSiteSession(page, student.sessionToken);
	return { student, project, answered, frame: appFrame(page) };
}

test.describe("preview code in the student's own browser", () => {
	test("cannot read /auth/me", async ({ page }) => {
		const { frame, answered } = await openOwnPreview(page);
		for (const origin of [WEB_ORIGIN, API_ORIGIN]) {
			const result = await frame.evaluate(async (target) => {
				try {
					const response = await fetch(`${target}/auth/me`, { credentials: "include" });
					return `read ${response.status}: ${await response.text()}`;
				} catch (error) {
					return `refused: ${(error as Error).name}`;
				}
			}, origin);
			expect(result, origin).toMatch(/^refused/);
		}
		// The request really went, with the session, and was only unreadable.
		expect(answered.some((one) => one.url.endsWith("/auth/me"))).toBe(true);
	});

	test("cannot make a state-changing request", async ({ page }) => {
		const { student, project, answered, frame } = await openOwnPreview(page);
		const id = student.workspaceId;
		const targets = [
			`${WEB_ORIGIN}/workspaces/${id}/stop`,
			`${WEB_ORIGIN}/workspaces/${id}/projects/${project.id}/mkdir`,
			`${WEB_ORIGIN}/auth/logout`,
		];

		await frame.evaluate(async (urls) => {
			for (const url of urls) {
				// A simple request needs no preflight, so it is really sent.
				await fetch(url, {
					method: "POST",
					mode: "no-cors",
					credentials: "include",
				}).catch(() => undefined);
				// A JSON request needs a preflight the API must not approve.
				await fetch(url, {
					method: "POST",
					credentials: "include",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ path: "planted" }),
				}).catch(() => undefined);
			}
		}, targets);

		// A form post, the other way a page sends a cross-origin write.
		await frame.evaluate((url) => {
			const form = document.createElement("form");
			form.method = "POST";
			form.action = url;
			form.target = "sink";
			const sink = document.createElement("iframe");
			sink.name = "sink";
			document.body.append(sink, form);
			form.submit();
		}, `${WEB_ORIGIN}/workspaces/${id}/stop`);
		// The form post is the second POST to stop; wait for its answer.
		await expect
			.poll(
				() =>
					answered.filter((one) => one.method === "POST" && one.url === targets[0])
						.length,
			)
			.toBeGreaterThanOrEqual(2);

		// Every write reached the API carrying the session, and was refused.
		const posts = answered.filter((one) => one.method === "POST");
		for (const target of targets) {
			expect(
				posts.some((one) => one.url === target),
				target,
			).toBe(true);
		}
		for (const post of posts) {
			// A form post is a document request, so the edge serves the page
			// bundle instead of passing it to the API (Caddyfile `@app_page`).
			if (post.html) continue;
			expect(post.status, post.url).toBe(403);
		}
		const [workspace] = await query<{ desired_state: string }>(
			"select desired_state from workspaces where id = $1",
			[id],
		);
		expect(workspace?.desired_state).toBe("running");
		const sessions = await query("select id from sessions where user_id = $1", [
			student.userId,
		]);
		expect(sessions).toHaveLength(1);
		expect((await page.request.get("/auth/me")).status()).toBe(200);
	});

	test("cannot see the session cookie", async ({ request }) => {
		// Script in any frame can read a cookie only when it lacks HttpOnly, and
		// a Domain attribute would send it to preview hosts too. So the check is
		// on the Set-Cookie header of a real sign-in.
		const authorize = await request.get("/auth/login");
		expect(authorize.url()).toContain("/authorize");
		const chosen = await request.get(`${authorize.url()}&user=alice`, {
			maxRedirects: 0,
		});
		const callback = chosen.headers().location;
		expect(callback).toContain("/auth/callback");
		const signedIn = await request.get(callback ?? "", { maxRedirects: 0 });
		const session = signedIn
			.headersArray()
			.filter((header) => header.name.toLowerCase() === "set-cookie")
			.map((header) => header.value)
			.find((value) => /^(__Host-)?portikus_session=/.test(value));
		expect(session).toBeDefined();
		expect(session).toMatch(/;\s*HttpOnly/i);
		expect(session).not.toMatch(/;\s*Domain=/i);
		expect(session).toMatch(/;\s*SameSite=Lax/i);
	});
});

/**
 * Open a WebSocket from inside a preview page and report what came back: the
 * echo of "hi" when the socket opened, or "refused" when it never did.
 */
async function socketAnswer(frame: Frame, url: string): Promise<string> {
	return frame.evaluate(
		(target) =>
			new Promise<string>((resolve) => {
				const socket = new WebSocket(target);
				const timer = setTimeout(() => resolve("timeout"), 10_000);
				socket.onopen = () => socket.send("hi");
				socket.onmessage = (event) => {
					clearTimeout(timer);
					socket.close();
					resolve(String(event.data));
				};
				socket.onerror = () => {
					clearTimeout(timer);
					resolve("refused");
				};
			}),
		url,
	);
}

/** Open one of the student's ports in the Preview tab and return its frame. */
async function previewPort(page: Page, port: number, title: string): Promise<Frame> {
	await page.getByTestId("right-pane-tab-running").click();
	await page.getByTestId(`running-open-${port}`).click({ timeout: 20_000 });
	await expect(appFrameLocator(page).locator("h1")).toHaveText(title, {
		timeout: 20_000,
	});
	return appFrame(page);
}

test.describe("preview WebSockets come from their own preview (SPEC.md §24.3)", () => {
	test("a sibling preview's upgrade is refused while same-origin and bridged upgrades work", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await sharedGateway(context);
		const first = await startPreviewApp(student.workspaceId, "First app");
		const second = await startPreviewApp(student.workspaceId, "Second app");
		const project = await createProject(student.workspaceId, { name: "sockets" });
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByTestId("work-tabs")).toBeVisible({ timeout: 15_000 });

		// The first preview leaves a valid session for its host behind.
		const firstFrame = await previewPort(page, first, "First app");
		const firstHost = new URL(firstFrame.url()).host;
		const frame = await previewPort(page, second, "Second app");
		const ownHost = new URL(frame.url()).host;
		expect(ownHost).not.toBe(firstHost);

		// The first host's cookie alone does not let the second page in.
		expect(await socketAnswer(frame, `wss://${firstHost}/`)).toBe("refused");
		// The page's own development server socket, as HMR uses.
		expect(await socketAnswer(frame, `wss://${ownHost}/`)).toBe("echo:hi");
		// Another port of the workspace through the same-origin bridge.
		expect(
			await socketAnswer(frame, `wss://${ownHost}/__portikus/ports/${first}/`),
		).toBe("echo:hi");

		const [denied] = await query<{ count: string }>(
			`select count(*) from audit_events
			 where action = 'preview.denied' and metadata->>'reason' = 'origin_mismatch'
			 and target = $1`,
			[student.workspaceId],
		);
		expect(Number(denied?.count)).toBeGreaterThanOrEqual(1);
	});
});
