import {
	type APIResponse,
	expect,
	type Locator,
	type Page,
	type Request,
	type Route,
} from "@playwright/test";
import { WEB_ORIGIN } from "../ports";

/**
 * The visible toast carrying this text. Radix Toast also renders a hidden
 * copy of the same words for screen readers during the first second after
 * it appears, so a bare text locator matches twice and fails strict mode.
 */
export function toast(page: Page, text: string): Locator {
	// The same message saved twice can show two toasts; the newest is last.
	return page.locator(".pk-toast").filter({ hasText: text }).last();
}

/** POST a JSON body to the API as the page's signed-in user, with the web origin the API requires. */
export function post(page: Page, path: string, data?: unknown): Promise<APIResponse> {
	return page.request.post(path, { headers: { origin: WEB_ORIGIN }, data });
}

/**
 * Install the page's fake clock for a test that types into Monaco. The fake
 * `performance` keeps no entries, and Monaco's input-latency sampler reads back
 * the measure it has just made after each keystroke.
 */
export async function installClockForEditor(page: Page): Promise<void> {
	await page.clock.install();
	await page.addInitScript(() => {
		const read = performance.getEntriesByName.bind(performance);
		performance.getEntriesByName = (name: string, type?: string) => {
			const found = read(name, type);
			return found.length > 0 ? found : [{ duration: 0 } as PerformanceEntry];
		};
	});
}

/**
 * Record each request that starts saving a pasted or dropped file: the
 * `.portikus` folders made first, then the file written under
 * `.portikus/pastes`. A check that nothing was typed after a refusal also
 * needs this list empty, since the terminal echo only orders what was
 * typed before it.
 */
export function recordPasteUploads(page: Page): string[] {
	const uploads: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (request.method() === "PUT" && url.pathname.endsWith("/file")) {
			const path = url.searchParams.get("path") ?? "";
			if (path.startsWith(".portikus/")) uploads.push(path);
		}
		if (request.method() === "POST" && url.pathname.endsWith("/mkdir")) {
			const path = String(request.postDataJSON()?.path ?? "");
			if (path.startsWith(".portikus")) uploads.push(path);
		}
	});
	return uploads;
}

/**
 * Answers the API's data for `pattern` while leaving page loads alone: an
 * admin tab's path, such as /admin/image, is also the URL of its data
 * (SPEC.md section 20.1), and only the request type tells them apart.
 */
export async function routeApi(
	page: Page,
	pattern: string,
	handler: (route: Route, request: Request) => Promise<unknown> | unknown,
): Promise<void> {
	await page.route(pattern, async (route, request) => {
		if (request.resourceType() === "document") return route.fallback();
		try {
			return await handler(route, request);
		} catch (error) {
			// A poll still fetching when the test ends is not a failure. Playwright
			// words that as "Test ended", or "Response has been disposed" when it
			// frees a route.fetch() body before the handler reads it.
			if (
				error instanceof Error &&
				(error.message.includes("Test ended") ||
					error.message.includes("Response has been disposed"))
			)
				return;
			throw error;
		}
	});
}

/**
 * Start recording the text of every toast the page shows, and return a
 * reader for the list. A success toast closes itself, so counting what is
 * on screen later would miss it.
 */
export async function recordToasts(page: Page): Promise<() => Promise<string[]>> {
	await page.evaluate(() => {
		const shown: string[] = [];
		(window as unknown as { shownToasts: string[] }).shownToasts = shown;
		new MutationObserver((changes) => {
			for (const change of changes) {
				for (const node of change.addedNodes) {
					if (!(node instanceof HTMLElement)) continue;
					const toasts = node.matches(".pk-toast")
						? [node]
						: [...node.querySelectorAll(".pk-toast")];
					for (const added of toasts) shown.push(added.textContent ?? "");
				}
			}
		}).observe(document.body, { childList: true, subtree: true });
	});
	return () =>
		page.evaluate(() => (window as unknown as { shownToasts: string[] }).shownToasts);
}

/** Lets the page render what its last answer changed. */
async function settled(page: Page): Promise<void> {
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))),
	);
}

/**
 * Run an admin page past its next poll for pending operations and its next
 * outcome retry, and wait for what they start, so a test can then check that
 * an operation's end was toasted once without sleeping through a poll. The
 * page's clock moves 6 seconds, past the 5-second poll and retry, and the tab
 * is shown again, so the pending list is read once more even when nothing is
 * pending and its poll has stopped. An end is toasted only after an audit
 * read, so each one started is waited for. The test calls
 * `page.clock.install()` before the page loads.
 */
export async function runPastOperationPoll(page: Page): Promise<void> {
	const auditReads = new Set<Request>();
	const started = (req: Request) => {
		if (req.url().includes("/admin/audit")) auditReads.add(req);
	};
	const ended = (req: Request) => auditReads.delete(req);
	page.on("request", started);
	page.on("requestfinished", ended);
	page.on("requestfailed", ended);
	try {
		const polled = page.waitForResponse((res) =>
			res.url().includes("/admin/users?pending=1"),
		);
		await page.clock.fastForward(6000);
		await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
		await polled;
		await settled(page);
		await expect.poll(() => auditReads.size).toBe(0);
		await settled(page);
	} finally {
		page.off("request", started);
		page.off("requestfinished", ended);
		page.off("requestfailed", ended);
	}
}

/** The named headers a response carries, for replaying into a fulfilled route. */
export function headersOf(response: Response, names: string[]): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const name of names) {
		const value = response.headers.get(name);
		if (value !== null) headers[name] = value;
	}
	return headers;
}

/**
 * The open toggletip's visible panel. It is hidden from assistive technology
 * by design (a live region reads the text), so it has no role to find it by.
 */
export function openToggletip(page: Page): Locator {
	return page.locator(".pk-toggletip-content[data-state='open']");
}
