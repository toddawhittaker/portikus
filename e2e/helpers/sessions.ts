import * as crypto from "node:crypto";
import {
	type APIRequestContext,
	type Browser,
	type BrowserContext,
	expect,
	type Locator,
	type Page,
} from "@playwright/test";
import {
	DEX_ACCOUNT_ISSUER,
	dexLocalSubject,
} from "../../packages/auth/dist/dex-subject.js";
import { base32Decode, totpCode, totpStep } from "../../packages/auth/dist/totp.js";
import { workspaceInstanceName } from "../../packages/contracts/dist/workspace-names.js";
import { MOCK_ISSUER, WEB_ORIGIN } from "../ports";
import { FAKE_AGENT_TOKEN } from "./constants";
import { query } from "./database";

/** The mock identity provider's users (packages/auth testing). */
export type MockUser =
	| "alice"
	| "bob"
	| "carol"
	| "dave"
	| "erin"
	| "frank"
	| "gail"
	| "lena"
	| "lars"
	| "nina"
	| "olga"
	| "rita"
	| "admin";

/**
 * Log in through the browser: click Sign in, pick a user on the mock
 * provider's account list, and come back to the web app.
 */
export async function loginAs(page: Page, key: MockUser): Promise<void> {
	await page.goto("/");
	await page.click("[data-testid=signin]");
	await page.waitForURL(`${MOCK_ISSUER}/authorize**`);
	await page.click(`[data-testid=mock-user-${key}]`);
	await page.waitForURL(`${WEB_ORIGIN}/**`);
}

/**
 * Log in through the API request context. `/auth/login` redirects to the
 * mock's account list; asking for that same URL with `user=<key>` redirects
 * back through `/auth/callback`. The session cookie stays in the context.
 */
export async function apiLoginAs(
	request: APIRequestContext,
	key: MockUser,
): Promise<void> {
	const authorize = await request.get("/auth/login");
	const authorizeUrl = authorize.url();
	if (!authorizeUrl.includes("/authorize")) {
		throw new Error(`expected the mock authorize page, got ${authorizeUrl}`);
	}
	await request.get(`${authorizeUrl}&user=${key}`);
}

export interface TestStudent {
	userId: string;
	workspaceId: string;
	sessionToken: string;
}

/**
 * Create a user with the given role and a session, and put the session
 * cookie in the browser context.
 */
export async function createSignedInUser(
	context: BrowserContext,
	role: "student" | "instructor" | "administrator",
): Promise<{ userId: string; sessionToken: string }> {
	const subject = `e2e-${crypto.randomUUID()}`;
	const name = {
		student: "E2E Student",
		instructor: "E2E Instructor",
		administrator: "E2E Admin",
	}[role];
	const [user] = await query<{ id: string }>(
		`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
		 values ($1, $2, $3, $4, $5) returning id`,
		[DEX_ACCOUNT_ISSUER, subject, `${subject}@example.edu`, name, role],
	);
	if (!user) throw new Error("could not create the test user");
	const sessionToken = await addSession(context, user.id);
	return { userId: user.id, sessionToken };
}

/**
 * A fresh page for a signed-in instructor, in a browser context of its own.
 * With `workspace`, the instructor also owns a running workspace.
 */
export async function instructorPage(
	browser: Browser,
	options: { workspace?: boolean } = {},
): Promise<Page> {
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	if (options.workspace) await createStudent(context, { role: "instructor" });
	else await createSignedInUser(context, "instructor");
	return context.newPage();
}

/** Give `userId` a session and put its cookie in the browser context. */
export async function addSession(
	context: BrowserContext,
	userId: string,
): Promise<string> {
	const sessionToken = crypto.randomBytes(32).toString("base64url");
	await query(
		`insert into sessions (id, user_id, expires_at)
		 values ($1, $2, now() + interval '1 hour')`,
		[crypto.createHash("sha256").update(sessionToken).digest("hex"), userId],
	);
	await context.addCookies([
		{ name: "portikus_session", value: sessionToken, url: WEB_ORIGIN },
	]);
	return sessionToken;
}

/**
 * A Dex local-password administrator of its own, signed in, like the local
 * administrator (SPEC.md sections 5.1 and 5.3). It never touches the shared
 * "admin" account change-password.spec.ts uses.
 */
export async function createLocalPasswordAdmin(
	context: BrowserContext,
	options: { prefix: string; displayName: string; mustChange: boolean },
): Promise<string> {
	const id = `${options.prefix}-${crypto.randomUUID()}`;
	const [user] = await query<{ id: string }>(
		`insert into users (oidc_issuer, oidc_subject, email, display_name, role,
		   granted_role, must_change_password)
		 values ($1, $2, $3, $4, 'administrator', 'administrator', $5)
		 returning id`,
		[
			DEX_ACCOUNT_ISSUER,
			dexLocalSubject(id),
			`${id}@example.edu`,
			options.displayName,
			options.mustChange,
		],
	);
	if (!user) throw new Error("could not create the test user");
	await addSession(context, user.id);
	// Past two-step sign-in; e2e/second-factor.spec.ts covers it.
	await query("update sessions set second_factor_at = now() where user_id = $1", [
		user.id,
	]);
	return user.id;
}

/**
 * An authenticator app for two-step sign-in (SPEC.md section 24.13): codes
 * computed from the key the setup page shows. Each code works once, so it
 * hands out a later time step each time, waiting for the clock when the
 * one-step drift window is used up.
 */
export class TestAuthenticator {
	private lastStep = 0;
	constructor(private readonly secret: Buffer) {}

	static fromKey(key: string): TestAuthenticator {
		return new TestAuthenticator(base32Decode(key));
	}

	async nextCode(): Promise<string> {
		let now = totpStep(Date.now());
		while (this.lastStep >= now + 1) {
			await new Promise((resolve) => setTimeout(resolve, 1_000));
			now = totpStep(Date.now());
		}
		this.lastStep = Math.max(this.lastStep + 1, now);
		return totpCode(this.secret, this.lastStep);
	}
}

/**
 * Give the signed-in account an authenticator app in Settings, Two-factor
 * sign-in, and close Settings again. The page must already show the app.
 */
export async function addAuthenticatorApp(page: Page): Promise<TestAuthenticator> {
	await page.getByTestId("me").click();
	await page.getByRole("menuitem", { name: "Settings" }).click();
	const dialog = page.getByTestId("dialog-editor-settings");
	await dialog.getByRole("button", { name: "Two-factor sign-in" }).click();
	// The list replacing "Loading…" moves the Add button up; a click aimed before
	// that lands beside it, so wait for the list first.
	await expect(
		dialog.getByRole("list", { name: "Your sign-in methods" }),
	).toBeAttached();
	await dialog.getByRole("button", { name: "Add an authenticator app" }).click();
	const key = (await dialog.getByTestId("totp-secret").textContent()) ?? "";
	const app = TestAuthenticator.fromKey(key);
	await dialog.getByLabel("Code from your app").fill(await app.nextCode());
	await dialog.getByRole("button", { name: "Turn on two-step sign-in" }).click();
	await dialog.getByRole("button", { name: "I have saved them, continue" }).click();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	return app;
}

/**
 * Close the account's 30-minute step-up window, as if its last proof were
 * made 31 minutes ago (SPEC.md section 5.3).
 */
export async function lapseStepUp(userId: string): Promise<void> {
	await query(
		"update sessions set second_factor_at = now() - interval '31 minutes' where user_id = $1",
		[userId],
	);
}

/** The step-up dialog: "Confirm it's you". */
export function stepUpDialog(page: Page): Locator {
	return page.getByRole("alertdialog", { name: "Confirm it's you" });
}

/** Answer the step-up dialog with the app's next code; it closes on success. */
export async function proveStepUp(page: Page, app: TestAuthenticator): Promise<void> {
	const dialog = stepUpDialog(page);
	await dialog.getByLabel("Two-step sign-in code").fill(await app.nextCode());
	await dialog.getByRole("button", { name: "Confirm" }).click();
	await expect(dialog).toBeHidden();
}

/**
 * Finish the setup page with a test authenticator and continue past the
 * recovery codes. Returns the authenticator and the codes it showed.
 */
export async function enrolSecondFactor(
	page: Page,
): Promise<{ app: TestAuthenticator; codes: string[] }> {
	await expect(page).toHaveURL(/\/second-factor$/, { timeout: 15_000 });
	await expect(
		page.getByRole("heading", { name: "Set up two-step sign-in" }),
	).toBeVisible();
	const key = (await page.getByTestId("totp-secret").textContent()) ?? "";
	const app = TestAuthenticator.fromKey(key);
	await page.getByLabel("Code from your app").fill(await app.nextCode());
	await page.getByRole("button", { name: "Turn on two-step sign-in" }).click();
	await expect(
		page.getByRole("heading", { name: "Save your recovery codes" }),
	).toBeVisible();
	const codes = await page
		.getByTestId("recovery-codes")
		.getByRole("listitem")
		.allTextContents();
	await page.getByRole("button", { name: "I have saved them, continue" }).click();
	await expect(page).not.toHaveURL(/\/second-factor$/, { timeout: 15_000 });
	return { app, codes };
}

/**
 * Create a student, their workspace and a session, and put the session
 * cookie in the browser context. The login flow itself is covered by
 * auth.spec.ts; here it would only get in the way of test isolation.
 */
export async function createStudent(
	context: BrowserContext,
	options: { state?: string; role?: "student" | "instructor" } = {},
): Promise<TestStudent> {
	const { userId, sessionToken } = await createSignedInUser(
		context,
		options.role ?? "student",
	);

	const workspaceId = crypto.randomUUID();
	await query(
		`insert into workspaces
		   (id, owner_user_id, label, incus_instance_name, state, desired_state,
		    agent_address, agent_token)
		 values ($1, $2, $3, $4, $5, 'running', '127.0.0.1', $6)`,
		[
			workspaceId,
			userId,
			// Labels are unique, so each test workspace gets the fallback form
			// the API would give a user with no username (SPEC.md §14.3).
			`ws-${workspaceId.replace(/-/g, "").slice(0, 8)}`,
			workspaceInstanceName(workspaceId),
			options.state ?? "running",
			`${FAKE_AGENT_TOKEN}:${workspaceId}`,
		],
	);

	return { userId, workspaceId, sessionToken };
}

/** Revoke every session of one user, as disabling the account would. */
export async function deleteSessions(userId: string): Promise<void> {
	await query("delete from sessions where user_id = $1", [userId]);
}
