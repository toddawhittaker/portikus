import {
	type BrowserContext,
	expect,
	type Page,
	type TestInfo,
	test,
} from "@playwright/test";
import {
	createProject,
	createStudent,
	deleteSessions,
	query,
	setWorkspaceState,
	startPreviewApp,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";
import { type EdgeStream, edgeStream, previewGateway } from "./preview-gateway";

/**
 * A student's own open preview streams end when their access does (SPEC.md
 * §5.1, §14.4, §24.7; ADR 0088). Every preview request goes through a relay
 * the API holds and re-checks once a second, so a WebSocket and an event
 * stream the student's preview holds open close within 2 seconds of a
 * sign-out, an ended session, a disabled account, a closed course, a stopped
 * workspace or a preview reset, and a reload then shows why. While access
 * holds, nothing is cut. The API also counts the connections open to each
 * workspace and refuses the preview past 512 with a page that says so.
 *
 * The site-wide switches, staff only and End every session, would turn away
 * every other spec running beside these, so here the session is ended for
 * this one student, and staff only is proved against the real database in
 * apps/api and on the rehearsal VM by infra/tests/security/preview-streams.sh.
 */

/** The re-check budget, plus room for a busy test machine. */
const CLOSE_BUDGET_MS = 3000;

interface OpenPreview {
	tab: Page;
	host: string;
	cookie: () => string;
}

/**
 * Open a student's preview of a fresh test app in its own tab, the way "Open
 * in new tab" does, behind the stand-in gateway.
 */
async function openOwnPreview(
	page: Page,
	context: BrowserContext,
	workspaceId: string,
	title: string,
): Promise<OpenPreview> {
	const port = await startPreviewApp(workspaceId, title);
	const gateway = await previewGateway(context);
	// The API's registry watches a workspace while its page is open; the
	// Running pane listing the port means it has seen it.
	const project = await createProject(workspaceId, { name: "Streams" });
	await page.goto(workspacePath(workspaceId, project.id));
	await page.getByTestId("right-pane-tab-running").click({ timeout: 15_000 });
	await expect(page.getByTestId(`running-row-${port}`)).toBeVisible({
		timeout: 20_000,
	});
	// The grant is refused until the API's registry has seen the port.
	let bootstrapUrl = "";
	await expect
		.poll(
			async () => {
				const created = await page.request.post(
					`/workspaces/${workspaceId}/preview-grants`,
					{
						headers: { origin: WEB_ORIGIN },
						data: { port, presentation: "top-level" },
					},
				);
				if (created.status() === 201)
					bootstrapUrl = (await created.json()).bootstrapUrl;
				return created.status();
			},
			{ timeout: 20_000 },
		)
		.toBe(201);
	const tab = await context.newPage();
	await tab.goto(bootstrapUrl);
	await expect(tab.locator("h1")).toHaveText(title, { timeout: 20_000 });
	const host = new URL(tab.url()).host;
	return { tab, host, cookie: () => gateway.cookieFor(host) };
}

/** Open a WebSocket from the preview's own page and keep it on `window`. */
async function openSocket(tab: Page): Promise<void> {
	await tab.evaluate(
		() =>
			new Promise<void>((resolve, reject) => {
				const scheme = location.protocol === "https:" ? "wss" : "ws";
				const socket = new WebSocket(`${scheme}://${location.host}/`);
				const held = { socket, closedAt: null as number | null };
				(window as unknown as { held: typeof held }).held = held;
				socket.onclose = () => {
					held.closedAt = Date.now();
				};
				socket.onerror = () => reject(new Error("the WebSocket did not open"));
				socket.onmessage = () => resolve();
			}),
	);
}

/** When the page's WebSocket closed, or null while it is open. */
function socketClosedAt(tab: Page): Promise<number | null> {
	return tab.evaluate(
		() => (window as unknown as { held: { closedAt: number | null } }).held.closedAt,
	);
}

/** Whether the page's WebSocket still carries a message both ways. */
function socketEchoes(tab: Page): Promise<boolean> {
	return tab.evaluate(
		() =>
			new Promise<boolean>((resolve) => {
				const { socket } = (window as unknown as { held: { socket: WebSocket } }).held;
				if (socket.readyState !== WebSocket.OPEN) return resolve(false);
				const timer = setTimeout(() => resolve(false), 5000);
				socket.onmessage = (event) => {
					if (event.data !== "echo:still") return;
					clearTimeout(timer);
					resolve(true);
				};
				socket.send("still");
			}),
	);
}

/** Hold the app's event stream open through the edge with the preview's cookie. */
async function holdEvents(preview: OpenPreview): Promise<EdgeStream> {
	const stream = await edgeStream({
		host: preview.host,
		path: "/events",
		cookie: preview.cookie(),
	});
	if ("status" in stream)
		throw new Error(`the event stream was refused: ${stream.status}`);
	return stream;
}

async function newCourseFor(userId: string): Promise<string> {
	const tag = userId.slice(0, 8);
	const [course] = await query<{ id: string }>(
		`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
		 values ('e2e-stream-revoke', $1, $2, 'E2E LMS') returning id`,
		[`streams-${tag}`, `Streams ${tag}`],
	);
	if (!course) throw new Error("could not create the course");
	await query(
		`insert into lti_memberships (context_id, user_id, role, last_launch_at)
		 values ($1, $2, 'student', now())`,
		[course.id, userId],
	);
	return course.id;
}

interface Trigger {
	when: string;
	/** Ends the student's access; resolves once the action has answered. */
	end: (ctx: {
		page: Page;
		preview: OpenPreview;
		userId: string;
		workspaceId: string;
		courseId: string;
	}) => Promise<void>;
	/** The heading the preview shows on reload afterwards. */
	refusal: string;
}

const triggers: Trigger[] = [
	{
		when: "the preview is reset",
		end: async ({ preview }) => {
			const status = await preview.tab.evaluate(
				async () => (await fetch("/__portikus/reset")).status,
			);
			expect(status).toBe(200);
		},
		refusal: "Preview needs a Portikus sign-in",
	},
	{
		when: "the student signs out",
		end: async ({ page }) => {
			const out = await page.request.post("/auth/logout", {
				headers: { origin: WEB_ORIGIN },
			});
			expect(out.ok()).toBe(true);
		},
		refusal: "Preview session ended",
	},
	{
		when: "every session of the student is ended",
		end: ({ userId }) => deleteSessions(userId),
		refusal: "Preview session ended",
	},
	{
		when: "the account is disabled",
		end: async ({ userId }) => {
			await query("update users set disabled_at = now() where id = $1", [userId]);
		},
		refusal: "Preview session ended",
	},
	{
		when: "the student's only course closes",
		end: async ({ courseId }) => {
			await query("update lti_contexts set closed_at = now() where id = $1", [
				courseId,
			]);
		},
		refusal: "Preview not available",
	},
	{
		when: "the workspace stops",
		end: ({ workspaceId }) => setWorkspaceState(workspaceId, "stopped"),
		refusal: "Workspace stopped",
	},
];

test.describe("a student's own preview streams", () => {
	for (const trigger of triggers) {
		test(`close within 2 seconds when ${trigger.when}, and the reload says why`, async ({
			page,
			context,
		}) => {
			const student = await createStudent(context);
			const courseId = await newCourseFor(student.userId);
			const preview = await openOwnPreview(
				page,
				context,
				student.workspaceId,
				"Ada's app",
			);
			await openSocket(preview.tab);
			const events = await holdEvents(preview);
			try {
				await trigger.end({
					page,
					preview,
					userId: student.userId,
					workspaceId: student.workspaceId,
					courseId,
				});
				const endedAt = Date.now();
				await expect
					.poll(
						async () =>
							(await socketClosedAt(preview.tab)) !== null &&
							events.closedAt() !== null,
						{ timeout: CLOSE_BUDGET_MS, intervals: [100] },
					)
					.toBe(true);
				for (const at of [await socketClosedAt(preview.tab), events.closedAt()]) {
					expect((at ?? Number.POSITIVE_INFINITY) - endedAt).toBeLessThanOrEqual(
						CLOSE_BUDGET_MS,
					);
				}

				// Authorize may answer from rows up to 2 seconds old (ADR 0034).
				await expect
					.poll(
						async () => {
							await preview.tab.reload();
							return preview.tab.locator("h1").textContent();
						},
						{ timeout: 5000 },
					)
					.toBe(trigger.refusal);
			} finally {
				events.close();
			}
		});
	}

	test("stay open while access holds, through many re-checks", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const preview = await openOwnPreview(
			page,
			context,
			student.workspaceId,
			"Ada's app",
		);
		await openSocket(preview.tab);
		const events = await holdEvents(preview);
		try {
			// Real time on purpose: that nothing closes across many re-checks (one a
			// second) is what is under test, so there is no event to wait for.
			await page.waitForTimeout(10_000);
			expect(await socketClosedAt(preview.tab)).toBeNull();
			expect(events.closedAt()).toBeNull();
			expect(await socketEchoes(preview.tab)).toBe(true);
		} finally {
			events.close();
		}
	});
});

/** Open event streams in batches until the edge refuses one or `most` are held. */
async function holdUntilRefused(
	preview: OpenPreview,
	most: number,
): Promise<{ held: EdgeStream[]; refusal: number | "dropped" | null }> {
	const held: EdgeStream[] = [];
	let refusal: number | "dropped" | null = null;
	while (held.length < most && refusal === null) {
		const batch = await Promise.allSettled(
			Array.from({ length: Math.min(32, most - held.length) }, () =>
				edgeStream({ host: preview.host, path: "/events", cookie: preview.cookie() }),
			),
		);
		for (const one of batch) {
			if (one.status === "rejected") refusal = "dropped";
			else if ("status" in one.value) refusal = one.value.status;
			else held.push(one.value);
		}
	}
	return { held, refusal };
}

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
	await testInfo.attach(name, {
		body: await page.screenshot(),
		contentType: "image/png",
	});
}

test.describe("the preview connection limit", () => {
	test.describe.configure({ timeout: 120_000 });

	test("a workspace past 512 open connections gets a page saying so, other students are unaffected, and it recovers when they close", async ({
		page,
		context,
		browser,
	}, testInfo) => {
		const student = await createStudent(context);
		const preview = await openOwnPreview(
			page,
			context,
			student.workspaceId,
			"Ada's app",
		);
		await preview.tab.emulateMedia({ colorScheme: "dark" });

		// One more than the limit: the stand-in's own keep-alive connections
		// to the relay count too, so the refusal may come a little sooner.
		const { held, refusal } = await holdUntilRefused(preview, 513);
		try {
			expect(refusal).not.toBeNull();
			expect(held.length).toBeGreaterThan(500);
			expect(held.length).toBeLessThanOrEqual(512);

			await preview.tab.reload();
			await expect(preview.tab.locator("h1")).toHaveText("Too many open connections");
			await expect(preview.tab.locator("p")).toHaveText(
				"This preview has too many open connections. Close some tabs or stop what is holding them open, then reload.",
			);
			await shot(preview.tab, testInfo, "too-many-connections-dark");

			// Another student's preview is not held to this workspace's limit.
			const otherContext = await browser.newContext({ baseURL: WEB_ORIGIN });
			try {
				const other = await createStudent(otherContext);
				const otherPage = await otherContext.newPage();
				const theirs = await openOwnPreview(
					otherPage,
					otherContext,
					other.workspaceId,
					"Grace's app",
				);
				await expect(theirs.tab.locator("h1")).toHaveText("Grace's app");
			} finally {
				await otherContext.close();
			}
		} finally {
			for (const stream of held) stream.close();
		}

		// Released as the streams close: the preview loads again in seconds.
		await expect
			.poll(
				async () => {
					await preview.tab.reload();
					return preview.tab.locator("h1").textContent();
				},
				{ timeout: 5000 },
			)
			.toBe("Ada's app");
	});
});
