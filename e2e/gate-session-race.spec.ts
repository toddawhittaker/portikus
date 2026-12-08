import * as crypto from "node:crypto";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
	addAuthenticatorApp,
	addSession,
	createLocalPasswordAdmin,
	createSignedInUser,
	createStudent,
	deleteSessions,
	gotoAdmin,
	query,
	TestAuthenticator,
	WEB_ORIGIN,
} from "./helpers";

/**
 * Each sign-in gate route (second factor, password change, acceptable use)
 * gives the session a new ID, so a request the page sent with the old cookie
 * and the server answers after the change is refused with 401. The page sends
 * that request once more after the gate answers rather than ending the
 * session; any other 401 still ends it (SPEC.md section 5.3).
 */

const SESSION_CHECK = /\/auth\/me$/;

/** Let the page's queries go stale, then wake it as a returning tab does, so it checks the session again. */
async function refetchOnReturn(page: Page): Promise<void> {
	await page.clock.fastForward(6_000);
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
}

/**
 * Hold one session check the page sends with the old cookie until the gate
 * route matching `gate` has given the session its new ID, then send it on
 * with that old cookie, which the server refuses. The gate's own answer
 * reaches the page only after that refusal has, so the 401 arrives while the
 * gate is still out. Returns what the refused check got and where the page
 * was just before the gate's answer reached it.
 */
async function raceGate(
	page: Page,
	gate: RegExp,
	submit: () => Promise<void>,
): Promise<{ staleStatus: number; urlBeforeGateAnswer: string }> {
	let rotated: () => void = () => {};
	const rotation = new Promise<void>((resolve) => {
		rotated = resolve;
	});
	let staleSettled: () => void = () => {};
	const staleDone = new Promise<void>((resolve) => {
		staleSettled = resolve;
	});
	let gateAnswered: () => void = () => {};
	const gateDone = new Promise<void>((resolve) => {
		gateAnswered = resolve;
	});
	let holding = false;
	let staleStatus = 0;
	let urlBeforeGateAnswer = "";
	await page.route(SESSION_CHECK, async (route) => {
		if (!holding || route.request().method() !== "GET") return route.fallback();
		holding = false;
		const cookies = await page.context().cookies();
		const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
		await rotation;
		const headers = { ...(await route.request().allHeaders()), cookie };
		const response = await route.fetch({ headers });
		staleStatus = response.status();
		await route.fulfill({ response });
		// Time for the page to act on the refusal before the gate answers.
		setTimeout(staleSettled, 300);
	});
	await page.route(gate, async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		const response = await route.fetch();
		rotated();
		await staleDone;
		urlBeforeGateAnswer = page.url();
		await route.fulfill({ response });
		gateAnswered();
	});

	holding = true;
	const held = page.waitForRequest(
		(sent) => SESSION_CHECK.test(sent.url()) && sent.method() === "GET",
	);
	await refetchOnReturn(page);
	await held;
	await submit();
	await gateDone;
	return { staleStatus, urlBeforeGateAnswer };
}

/** A local-password administrator of their own who has not passed two-step sign-in yet. */
async function adminBeforeSecondFactor(
	context: BrowserContext,
	prefix: string,
): Promise<string> {
	const userId = await createLocalPasswordAdmin(context, {
		prefix,
		displayName: "Gate Race Admin",
		mustChange: false,
	});
	await query("update sessions set second_factor_at = null where user_id = $1", [
		userId,
	]);
	return userId;
}

test("a session check refused while two-step setup changes the session ID is sent again", async ({
	page,
	context,
}) => {
	await adminBeforeSecondFactor(context, "gate-race-enrol");
	await page.clock.install();
	await page.goto("/");
	await expect(page).toHaveURL(/\/second-factor$/, { timeout: 15_000 });
	const key = (await page.getByTestId("totp-secret").textContent()) ?? "";
	const app = TestAuthenticator.fromKey(key);
	await page.getByLabel("Code from your app").fill(await app.nextCode());

	const race = await raceGate(page, /\/me\/second-factor\/totp$/, () =>
		page.getByRole("button", { name: "Turn on two-step sign-in" }).click(),
	);

	await expect(
		page.getByRole("heading", { name: "Save your recovery codes" }),
	).toBeVisible();
	expect(race.staleStatus).toBe(401);
	expect(race.urlBeforeGateAnswer).toMatch(/\/second-factor$/);
	await page.getByRole("button", { name: "I have saved them, continue" }).click();
	await expect(page.getByTestId("app-header")).toBeVisible({ timeout: 15_000 });
	await expect(page).toHaveURL(/\/admin/);
});

test("a session check refused while a sign-in code changes the session ID is sent again", async ({
	page,
	context,
}) => {
	// One one-time code for setup and one for the sign-in check.
	test.setTimeout(120_000);
	const userId = await createLocalPasswordAdmin(context, {
		prefix: "gate-race-verify",
		displayName: "Gate Race Admin",
		mustChange: false,
	});
	await gotoAdmin(page);
	const app = await addAuthenticatorApp(page);
	await query("update sessions set second_factor_at = null where user_id = $1", [
		userId,
	]);
	await page.clock.install();
	await page.goto("/");
	await expect(page).toHaveURL(/\/second-factor$/, { timeout: 15_000 });
	await page.getByLabel("Code from your app").fill(await app.nextCode());

	const race = await raceGate(page, /\/me\/second-factor\/verify$/, () =>
		page.getByRole("button", { name: "Continue" }).click(),
	);

	expect(race.staleStatus).toBe(401);
	expect(race.urlBeforeGateAnswer).toMatch(/\/second-factor$/);
	await expect(page.getByTestId("app-header")).toBeVisible({ timeout: 15_000 });
	await expect(page).toHaveURL(/\/admin/);
});

test("a session check refused while a forced password change changes the session ID is sent again", async ({
	page,
	context,
	browser,
}) => {
	// A Dex user of their own, added by an administrator, so the one-time password is real.
	const admin = await browser.newContext();
	await createSignedInUser(admin, "administrator");
	const suffix = crypto.randomUUID().slice(0, 8);
	const added = await admin.request.post("/admin/dex-users", {
		headers: { origin: WEB_ORIGIN },
		data: {
			email: `gate-race-${suffix}@example.edu`,
			username: `gate-race-${suffix}`,
			name: `Gate Race ${suffix}`,
			role: "student",
		},
	});
	expect(added.status(), await added.text()).toBe(200);
	const { user, password } = (await added.json()) as {
		user: { id: string };
		password: string;
	};
	await admin.close();
	await addSession(context, user.id);
	await query("update sessions set second_factor_at = now() where user_id = $1", [
		user.id,
	]);

	await page.clock.install();
	await page.goto("/");
	await expect(page).toHaveURL(/\/change-password$/, { timeout: 15_000 });
	const next = `gate race ${crypto.randomUUID()}`;
	await page.getByLabel("Current or one-time password").fill(password);
	await page.getByLabel("New password", { exact: true }).fill(next);
	await page.getByLabel("New password again").fill(next);

	const race = await raceGate(page, /\/me\/password$/, () =>
		page.getByRole("button", { name: "Change password" }).click(),
	);

	expect(race.staleStatus).toBe(401);
	expect(race.urlBeforeGateAnswer).toMatch(/\/change-password$/);
	// The next gate, or the person's home: signed in either way.
	await expect(page).not.toHaveURL(/\/change-password$/, { timeout: 15_000 });
	await expect(page).toHaveURL(/\/(acceptable-use|workspaces\/|course)/);
});

test("a session check refused while accepting the statement changes the session ID is sent again", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await query(
		"update users set acceptable_use_version = null, acceptable_use_accepted_at = null where id = $1",
		[student.userId],
	);
	await page.clock.install();
	await page.goto("/");
	await expect(page).toHaveURL(/\/acceptable-use$/, { timeout: 15_000 });

	const race = await raceGate(page, /\/me\/acceptable-use$/, () =>
		page.getByRole("button", { name: "Accept and continue" }).click(),
	);

	expect(race.staleStatus).toBe(401);
	expect(race.urlBeforeGateAnswer).toMatch(/\/acceptable-use$/);
	await expect(page).toHaveURL(new RegExp(`/workspaces/${student.workspaceId}`), {
		timeout: 15_000,
	});
});

test("a 401 with no gate under way still ends the session", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await query(
		"update users set acceptable_use_version = null, acceptable_use_accepted_at = null where id = $1",
		[student.userId],
	);
	await page.clock.install();
	await page.goto("/");
	await expect(page).toHaveURL(/\/acceptable-use$/, { timeout: 15_000 });
	await deleteSessions(student.userId);
	await refetchOnReturn(page);

	await expect(page).toHaveURL(/\/session-ended$/, { timeout: 15_000 });
});
