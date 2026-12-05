import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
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
import { authorizedTarget, PREVIEW_SUFFIX } from "./preview-edge";
import { appFrameLocator, previewGateway } from "./preview-gateway";

/**
 * A helper switching students clears the preview domain's cookies
 * (SPEC.md §24.3, BROWSER-HANDLING.md §7.4).
 *
 * Previews under one domain are one site to browsers, so a cookie one
 * student's application sets on the whole preview domain would reach every
 * other student's application in the same browser. Only a helper's browser
 * opens several students' previews, so before a helper opens a different
 * student's preview the tab stops at the destination host's clear-cookies
 * page. A student's own previews never stop there.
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
 * A real HTTPS server doing what Caddy does on preview hosts: reserved paths
 * go to the API with their headers, `Clear-Site-Data` included; everything
 * else is authorized and proxied to the upstream or the helper's relay, with
 * the browser's cookies minus the preview cookie. It records what the
 * application itself received.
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
		for (const name of ["sec-fetch-dest", "sec-fetch-site", "sec-fetch-user"]) {
			const value = request.headers[name];
			if (typeof value === "string") forwarded[name] = value;
		}
		let answer: Response;
		if (path.startsWith("/__portikus/")) {
			reserved.push(`${host}${path.split("?")[0]}`);
			answer = await fetch(`${API_ORIGIN}${path}`, {
				headers: forwarded,
				redirect: "manual",
			});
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
			if (name === "clear-site-data" && !path.startsWith("/__portikus/")) continue;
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

/** A course with one instructor and these students. */
async function courseWith(instructorId: string, studentIds: string[]): Promise<string> {
	const tag = instructorId.slice(0, 8);
	const [course] = await query<{ id: string }>(
		`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
		 values ('e2e-live-help', $1, $2, 'E2E LMS') returning id`,
		[`switch-${tag}`, `Switch ${tag}`],
	);
	if (!course) throw new Error("could not create the course");
	await query(
		`insert into lti_memberships (context_id, user_id, role, last_launch_at)
		 values ($1, $2, 'instructor', now())`,
		[course.id, instructorId],
	);
	for (const studentId of studentIds) {
		await query(
			`insert into lti_memberships (context_id, user_id, role, last_launch_at)
			 values ($1, $2, 'student', now())`,
			[course.id, studentId],
		);
	}
	return course.id;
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

test.describe("a helper switching students", () => {
	test.use({ ignoreHTTPSErrors: true });

	test("student A's whole-domain cookie never reaches student B's application, and the helper stays signed in", async ({
		browser,
		browserName,
	}) => {
		test.skip(
			browserName !== "chromium",
			"the throwaway certificate is set up for Chromium",
		);
		const { server, port: serverPort, upstream, reserved } = await previewServer();
		const opened: BrowserContext[] = [];
		const newContext = async (options = {}) => {
			const context = await browser.newContext({ baseURL: WEB_ORIGIN, ...options });
			opened.push(context);
			return context;
		};
		try {
			const helperContext = await newContext({ ignoreHTTPSErrors: true });
			const helper = await createSignedInUser(helperContext, "student");
			const ada = await studentAsking(await newContext(), "Ada's app");
			const ben = await studentAsking(await newContext(), "Ben's app");
			const courseId = await courseWith(helper.userId, [ada.userId, ben.userId]);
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

			await toRealServer(helperContext, serverPort);
			const helperPage = await helperContext.newPage();

			// Ada's preview. Her application plants a cookie on the whole
			// preview domain through script, as hostile student code could.
			const adaTab = await helperOpens(helperPage, courseId, adaSession, ada.port);
			await expect(adaTab.locator("h1")).toHaveText("Ada's app", { timeout: 20_000 });
			const adaHost = new URL(adaTab.url()).hostname;
			await adaTab.evaluate((domain) => {
				// biome-ignore lint/suspicious/noDocumentCookie: this plays the student's own script.
				document.cookie = `planted=from-ada; domain=${domain}; path=/; secure`;
			}, PREVIEW_SUFFIX.slice(1));
			// Without clearing it would go to every preview host, Ben's included.
			expect(
				(await helperContext.cookies(`https://other-1${PREVIEW_SUFFIX}/`)).some(
					(one) => one.name === "planted",
				),
			).toBe(true);

			// The helper switches to Ben.
			const benTab = await helperOpens(helperPage, courseId, benSession, ben.port);
			await expect(benTab.locator("h1")).toHaveText("Ben's app", { timeout: 20_000 });
			const benPreviewHost = new URL(benTab.url()).hostname;
			expect(benPreviewHost).not.toBe(adaHost);

			const toBen = upstream.filter((one) => one.host === benPreviewHost);
			expect(toBen.length).toBeGreaterThan(0);
			for (const one of toBen) expect(one.cookie).not.toContain("planted");
			expect(
				(await helperContext.cookies(`https://${benPreviewHost}/`)).some(
					(one) => one.name === "planted",
				),
			).toBe(false);
			// The switch went through clear-cookies on Ben's host.
			expect(reserved).toContain(`${benPreviewHost}/__portikus/clear-cookies`);

			// The helper's Portikus sign-in is on another site and untouched.
			const me = await helperPage.request.get("/me/settings");
			expect(me.status()).toBe(200);
			await helperPage.reload();
			await expect(helperPage.getByTestId("live-previews")).toContainText(
				`Port ${ben.port}`,
				{ timeout: 20_000 },
			);
		} finally {
			for (const context of opened) await context.close();
			server.close();
		}
	});
});

test("a student moving between their own projects never goes through clear-cookies", async ({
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
	expect(paths).not.toContain("/__portikus/clear-cookies");
	for (const answer of gateway.answered) {
		expect(answer.headers["clear-site-data"] ?? "").not.toContain("cookies");
	}
});
