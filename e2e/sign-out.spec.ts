import { expect, type Page, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	query,
	seedFile,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";

/**
 * Sign out from the header ends the session, even when the browser sends
 * the cookie a new session ID has just replaced: the session it became ends
 * too, and nothing signs back in (SPEC.md section 5.3). The
 * acceptable-use gate gives the session its new ID.
 */

const COOKIE = "portikus_session";

for (const colorScheme of ["dark", "light"] as const) {
	test(`Sign out with a just-replaced cookie ends the session (${colorScheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme });
		const student = await createStudent(context);
		await query(
			"update users set acceptable_use_version = null, acceptable_use_accepted_at = null where id = $1",
			[student.userId],
		);
		await page.goto("/");
		await expect(page).toHaveURL(/\/acceptable-use$/, { timeout: 15_000 });
		const cookieNamed = async () =>
			(await context.cookies(WEB_ORIGIN)).find((c) => c.name === COOKIE);
		const before = await cookieNamed();
		if (!before) throw new Error("no session cookie");

		// Accepting gives the session a new ID and the browser the new cookie.
		await page.getByRole("button", { name: "Accept and continue" }).click();
		await expect(page.getByTestId("app-header")).toBeVisible({ timeout: 15_000 });
		const after = await cookieNamed();
		expect(after?.value).not.toBe(before.value);

		// As if the sign-out left before the new cookie arrived.
		// The browser's own request would carry the jar's cookie, so it is sent from here.
		await page.route("**/auth/logout", async (route) => {
			const response = await route.fetch({
				headers: { ...route.request().headers(), cookie: `${COOKIE}=${before.value}` },
				maxRedirects: 0,
			});
			await route.fulfill({ response });
		});
		await page.getByTestId("me").click();
		await page.getByRole("menuitem", { name: "Sign out" }).click();
		await expect(page.getByTestId("signin")).toBeVisible({ timeout: 15_000 });

		// The session the new cookie names has ended too.
		if (after) await context.addCookies([after]);
		expect((await page.request.get("/auth/me")).status()).toBe(401);
		const sessions = await query("select 1 from sessions where user_id = $1", [
			student.userId,
		]);
		expect(sessions).toHaveLength(0);
	});
}

const layoutKeys = (page: Page) =>
	page.evaluate(() =>
		Object.keys(localStorage).filter((name) => name.startsWith("portikus.layout.")),
	);

test("Sign out leaves no layout in the browser, from this tab or a sibling", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Layout leak" });
	await seedFile(student.workspaceId, project.slug, "notes.txt", "hello\n");
	await query("update projects set layout = $2 where id = $1", [
		project.id,
		JSON.stringify({
			tabs: [{ id: "file:notes.txt", root: { type: "file", path: "notes.txt" } }],
		}),
	]);
	const open = async (tab: Page) => {
		await tab.goto(workspacePath(student.workspaceId, project.id));
		await expect(tab.getByTestId("tab-file:notes.txt")).toBeVisible({
			timeout: 15_000,
		});
		await tab.getByTestId("tab-file:notes.txt").click();
	};
	await open(page);
	// One sibling is focused after the sign-out, the other closed.
	const focused = await context.newPage();
	await open(focused);
	const closed = await context.newPage();
	await open(closed);
	await expect.poll(() => layoutKeys(page), { timeout: 10_000 }).not.toEqual([]);

	await page.bringToFront();
	await page.getByTestId("me").click();
	await page.getByRole("menuitem", { name: "Sign out" }).click();
	await expect(page.getByTestId("signin")).toBeVisible({ timeout: 15_000 });

	// Focused, the sibling finds the session gone and leaves for the front door,
	// and its layout saver flushes as it unmounts.
	await focused.bringToFront();
	await focused.evaluate(() => {
		window.dispatchEvent(new Event("focus"));
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect(focused.getByTestId("signin")).toBeVisible({ timeout: 15_000 });
	// Closing flushes on pagehide.
	await closed.close();
	expect(await layoutKeys(page)).toEqual([]);
});
