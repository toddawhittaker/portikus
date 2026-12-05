import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Page, test } from "@playwright/test";
import { createProject, createStudent, seedListening, workspacePath } from "./helpers";
import { appFrame, appFrameLocator, previewGateway } from "./preview-gateway";

/**
 * A preview's own service worker never sees a bootstrap ticket
 * (BROWSER-HANDLING.md §9.1, §16.4).
 *
 * A worker whose scope covers the preview origin answers every navigation of
 * a page it controls, the preview frame's included. So the Portikus page
 * spends an embedded grant with a fetch of its own, which no worker of the
 * preview origin can see, and the frame then opens a ticket-free address.
 * The application here registers a worker that records the address of every
 * request it is asked about; after it is installed the preview is launched
 * again, and the worker must have seen the frame's launch but never a ticket.
 *
 * Both layouts are covered: previews on the same site as Portikus, where the
 * edge stand-in holds the preview cookie, and previews on another site,
 * where the browser keeps the partitioned cookie itself
 * (BROWSER-HANDLING.md §7.1, §7.2).
 */

const HOME = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Worker app</title></head>
<body>
	<h1 id="title">Worker app</h1>
	<button id="register" type="button">Register a worker</button>
	<p id="worker">no worker</p>
	<script>
		document.getElementById("register").addEventListener("click", async () => {
			try {
				await navigator.serviceWorker.register("/sw.js");
				await navigator.serviceWorker.ready;
				document.getElementById("worker").textContent = "worker ready";
			} catch (error) {
				document.getElementById("worker").textContent = "worker failed: " + error;
			}
		});
	</script>
</body></html>`;

/**
 * Records every request address in Cache Storage, which outlives the worker
 * being stopped between launches, and answers `/__seen` with the list.
 */
const WORKER = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
	const url = event.request.url;
	if (new URL(url).pathname === "/__seen") {
		event.respondWith(
			caches.open("seen").then(async (cache) => {
				const keys = await cache.keys();
				const urls = await Promise.all(keys.map(async (key) => (await cache.match(key)).text()));
				return new Response(JSON.stringify(urls), { headers: { "content-type": "application/json" } });
			}),
		);
		return;
	}
	event.waitUntil(
		caches.open("seen").then((cache) =>
			cache.put("/__record/" + crypto.randomUUID(), new Response(url)),
		),
	);
	event.respondWith(fetch(event.request));
});
`;

const openApps = new Set<() => Promise<void>>();

test.afterEach(async () => {
	for (const close of [...openApps]) await close();
});

/** Start the application and tell the control plane it is listening. */
async function startWorkerApp(workspaceId: string): Promise<number> {
	const server = createServer((request, response) => {
		const { pathname } = new URL(request.url ?? "/", "http://app.invalid");
		if (pathname === "/sw.js") {
			response.writeHead(200, {
				"content-type": "text/javascript",
				"service-worker-allowed": "/",
			});
			response.end(WORKER);
			return;
		}
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		response.end(HOME);
	});
	const port = await new Promise<number>((resolve) => {
		server.listen(0, "127.0.0.1", () =>
			resolve((server.address() as AddressInfo).port),
		);
	});
	const close = () =>
		new Promise<void>((done) => {
			openApps.delete(close);
			server.closeAllConnections();
			server.close(() => done());
		});
	openApps.add(close);
	await seedListening(workspaceId, [{ port }]);
	return port;
}

/** Every address the application's worker has been asked about. */
async function seenByWorker(page: Page): Promise<string[]> {
	return appFrame(page).evaluate(async () => {
		const answer = await fetch("/__seen");
		return (await answer.json()) as string[];
	});
}

for (const layout of ["same-site", "cross-site"] as const) {
	test(`a preview's service worker never sees a bootstrap ticket (${layout})`, async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		// Across sites the browser keeps the partitioned preview cookie itself.
		await previewGateway(context, { browserCookies: layout === "cross-site" });
		const port = await startWorkerApp(student.workspaceId);
		const project = await createProject(student.workspaceId, { name: "workers" });
		await page.goto(workspacePath(student.workspaceId, project.id));
		await page.getByTestId("right-pane-tab-running").click();
		await page.getByTestId(`running-open-${port}`).click({ timeout: 20_000 });
		const app = appFrameLocator(page);
		await expect(app.locator("#title")).toHaveText("Worker app", { timeout: 20_000 });

		await app.locator("#register").click();
		await expect(app.locator("#worker")).toHaveText("worker ready", {
			timeout: 20_000,
		});

		// Launch the preview again, twice: each reload of Portikus asks for a
		// fresh embedded grant, with the worker now in charge of the origin.
		for (let launch = 0; launch < 2; launch++) {
			await page.reload();
			await expect(app.locator("#title")).toHaveText("Worker app", {
				timeout: 20_000,
			});
		}

		const seen = await seenByWorker(page);
		// The worker really was asked about each launch of the frame…
		expect(seen.filter((url) => url.includes("/__portikus/frame/?b=")).length).toBe(2);
		// …and never about a ticket.
		for (const url of seen) {
			expect(url).not.toContain("/__portikus/bootstrap");
			expect(new URL(url).searchParams.has("t")).toBe(false);
		}
	});
}
