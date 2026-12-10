import { expect, type Page, test } from "@playwright/test";
import {
	createProject,
	createSignedInUser,
	createStudent,
	query,
	startPreviewApp,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";
import { appFrame, appFrameLocator, previewGateway } from "./preview-gateway";

/**
 * A helper's preview streams end with their access (SPEC.md §14.4, §24.7;
 * BROWSER-HANDLING.md §9.2, §10). Every preview's traffic goes through a
 * relay the API holds, one per preview session, so when live help ends the
 * instructor's open WebSockets, direct and bridged, close within 2 seconds.
 * The student's own preview is not cut while the student's access holds:
 * its socket stays open and its page keeps loading.
 */

const PREVIEW_SUFFIX = ".preview.localhost";

async function courseWith(studentId: string, instructorId: string): Promise<string> {
	const tag = instructorId.slice(0, 8);
	const [course] = await query<{ id: string }>(
		`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
		 values ('e2e-live-help', $1, $2, 'E2E LMS') returning id`,
		[`revoke-${tag}`, `Revoke ${tag}`],
	);
	if (!course) throw new Error("could not create the course");
	await query(
		`insert into lti_memberships (context_id, user_id, role, last_launch_at)
		 values ($1, $2, 'instructor', now()), ($1, $3, 'student', now())`,
		[course.id, instructorId, studentId],
	);
	return course.id;
}

/** Open WebSockets in a page, kept on `window` so later checks can read them. */
async function openSockets(page: Page | ReturnType<typeof appFrame>, urls: string[]) {
	await page.evaluate(async (targets) => {
		const held: { socket: WebSocket; closedAt: number | null }[] = [];
		(window as unknown as { held: typeof held }).held = held;
		await Promise.all(
			targets.map(
				(target) =>
					new Promise<void>((resolve, reject) => {
						const socket = new WebSocket(target);
						const entry = { socket, closedAt: null as number | null };
						held.push(entry);
						socket.onclose = () => {
							entry.closedAt = Date.now();
						};
						socket.onerror = () => reject(new Error(`${target} did not open`));
						socket.onmessage = () => resolve();
						socket.onopen = () => socket.send("hi");
					}),
			),
		);
	}, urls);
}

/** When each held socket closed, or null for one still open. */
function closedAt(
	page: Page | ReturnType<typeof appFrame>,
): Promise<(number | null)[]> {
	return page.evaluate(() =>
		(window as unknown as { held: { closedAt: number | null }[] }).held.map(
			(one) => one.closedAt,
		),
	);
}

/** Whether the first held socket still carries a message both ways. */
function stillEchoes(page: Page | ReturnType<typeof appFrame>): Promise<boolean> {
	return page.evaluate(
		() =>
			new Promise<boolean>((resolve) => {
				const held = (window as unknown as { held: { socket: WebSocket }[] }).held;
				const socket = held[0]?.socket;
				if (!socket || socket.readyState !== WebSocket.OPEN) return resolve(false);
				const timer = setTimeout(() => resolve(false), 5000);
				socket.onmessage = (event) => {
					if (event.data !== "echo:again") return;
					clearTimeout(timer);
					resolve(true);
				};
				socket.send("again");
			}),
	);
}

test("ending live help closes the helper's preview sockets within 2 seconds and leaves the student's", async ({
	page,
	context,
	browser,
}) => {
	const student = await createStudent(context);
	const port = await startPreviewApp(student.workspaceId, "Ada's app");
	const api = await startPreviewApp(student.workspaceId, "Ada's API");
	const project = await createProject(student.workspaceId, { name: "Live Work" });
	await previewGateway(context);
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(page.getByTestId("work-tabs")).toBeVisible({ timeout: 15_000 });

	// The student's own preview, with its own development-server socket open.
	await page.getByTestId("right-pane-tab-running").click();
	await page.getByTestId(`running-open-${port}`).click({ timeout: 20_000 });
	await expect(appFrameLocator(page).locator("h1")).toHaveText("Ada's app", {
		timeout: 20_000,
	});
	const studentFrame = appFrame(page);
	const studentHost = new URL(studentFrame.url()).host;
	await openSockets(studentFrame, [`wss://${studentHost}/`]);

	const instructorContext = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		const instructor = await createSignedInUser(instructorContext, "student");
		const courseId = await courseWith(student.userId, instructor.userId);
		const started = await page.request.post(
			`/workspaces/${student.workspaceId}/projects/${project.id}/live-help`,
			{
				headers: { origin: WEB_ORIGIN },
				data: { helperUserId: instructor.userId, courseId },
			},
		);
		expect(started.status()).toBe(200);
		const [session] = await query<{ id: string }>(
			"select id from live_help_sessions where project_id = $1 and ended_at is null",
			[project.id],
		);

		await previewGateway(instructorContext);
		const helperPage = await instructorContext.newPage();
		await helperPage.goto(`/course/${courseId}/live/${session?.id}`);
		const previews = helperPage.getByTestId("live-previews");
		await expect(previews).toContainText(`Port ${port}`, { timeout: 20_000 });
		const [tab] = await Promise.all([
			instructorContext.waitForEvent("page"),
			previews.getByRole("button", { name: `Open in new tab, port ${port}` }).click(),
		]);
		await expect(tab.locator("h1")).toHaveText("Ada's app", { timeout: 20_000 });
		const helperHost = new URL(tab.url()).host;
		expect(new URL(tab.url()).hostname.endsWith(PREVIEW_SUFFIX)).toBe(true);

		// A direct socket and one through the same-origin port bridge.
		await openSockets(tab, [
			`wss://${helperHost}/`,
			`wss://${helperHost}/__portikus/ports/${api}/`,
		]);
		expect(await closedAt(tab)).toEqual([null, null]);

		const stopped = await page.request.post(
			`/workspaces/${student.workspaceId}/live-help/stop`,
			{ headers: { origin: WEB_ORIGIN } },
		);
		expect(stopped.status()).toBe(200);
		const endedAt = Date.now();

		await expect
			.poll(async () => (await closedAt(tab)).every((at) => at !== null), {
				timeout: 2000,
				intervals: [100],
			})
			.toBe(true);
		for (const at of await closedAt(tab)) {
			expect((at ?? Number.POSITIVE_INFINITY) - endedAt).toBeLessThanOrEqual(2000);
		}

		// The student's socket was never touched, and their preview still loads.
		expect(await closedAt(studentFrame)).toEqual([null]);
		expect(await stillEchoes(studentFrame)).toBe(true);
		const reload = await studentFrame.evaluate(async () => (await fetch("/")).status);
		expect(reload).toBe(200);
	} finally {
		await instructorContext.close();
	}
});
