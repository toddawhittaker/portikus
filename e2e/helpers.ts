import * as crypto from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import {
	type APIRequestContext,
	type APIResponse,
	type Browser,
	type BrowserContext,
	expect,
	type Locator,
	type Page,
	type Request,
	type Route,
} from "@playwright/test";
import pg from "pg";
import {
	DEX_ACCOUNT_ISSUER,
	dexLocalSubject,
} from "../packages/auth/dist/dex-subject.js";
import { base32Decode, totpCode, totpStep } from "../packages/auth/dist/totp.js";
import {
	API_ORIGIN,
	FAKE_AGENT_URL,
	MOCK_ISSUER,
	TEST_DATABASE_URL,
	WEB_ORIGIN,
} from "./ports";

/**
 * The visible toast carrying this text. Radix Toast also renders a hidden
 * copy of the same words for screen readers during the first second after
 * it appears, so a bare text locator matches twice and fails strict mode.
 */
export function toast(page: Page, text: string): Locator {
	// The same message saved twice can show two toasts; the newest is last.
	return page.locator(".pk-toast").filter({ hasText: text }).last();
}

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

/**
 * Database helpers for the terminal tests. The worker does not run in the
 * end-to-end environment, so no container is ever created. Each test makes
 * its own student, workspace and session straight in the database and points
 * the workspace at the fake workspace agent that playwright.config.ts starts.
 */

export { API_ORIGIN, DEX_ACCOUNT_ISSUER, MOCK_ISSUER, WEB_ORIGIN };

/** Matches the fake agent started by playwright.config.ts. */
export const FAKE_AGENT_TOKEN = "e2e-agent-token";

/** The e2e API's anonymous request limit per address per minute (SPEC.md section 24.13). */
export const E2E_ANONYMOUS_LIMIT = 5000;
/** The one password e2e/fake-dex-login.mjs accepts. */
export const FAKE_DEX_RIGHT_PASSWORD = "the-right-password-1234";

/** The lock for specs that change the one row in the settings table. */
export const SETTINGS_ROW_LOCK = "e2e-settings-row";

/** Held shared by specs that need the microphone, and alone by the spec that turns it off. */
export const VOICE_SWITCH_LOCK = "e2e-voice-switch";

/**
 * Held shared by specs that need code help on for both languages, and alone
 * by the specs that change the language set.
 */
export const CODE_HELP_SWITCH_LOCK = "e2e-code-help-switch";

/** The stored form of every code-help language that has shipped (e2e cannot import the contracts). */
export const CODE_HELP_ALL_LANGUAGES = "{python,typescript}";

/**
 * Take a lock that every Playwright worker shares, for a spec that changes
 * site-wide state other workers would see: `--repeat-each` puts each repeat
 * of a serial group on its own worker. Take it in `beforeAll` and release it
 * in `afterAll`, which runs after the last page closes, so no page of one
 * holder is still saving while the next holder runs. A PostgreSQL advisory
 * lock lives with its connection, so a crashed worker releases it.
 */
export async function lockSharedState(
	name: string,
	{ shared = false }: { shared?: boolean } = {},
): Promise<() => Promise<void>> {
	const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
	await client.connect();
	// Shared holders run alongside each other; an exclusive holder waits for them all.
	const lock = shared ? "pg_advisory_lock_shared" : "pg_advisory_lock";
	await client.query(`select ${lock}(hashtext($1))`, [name]);
	return async () => {
		await client.end();
	};
}

/** Run one statement on the test database. A client per call needs no teardown. */
export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
	text: string,
	values: unknown[] = [],
): Promise<T[]> {
	const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
	await client.connect();
	try {
		const result = await client.query<T>(text, values);
		return result.rows;
	} finally {
		await client.end();
	}
}

/** POST a JSON body to the API as the page's signed-in user, with the web origin the API requires. */
export function post(page: Page, path: string, data?: unknown): Promise<APIResponse> {
	return page.request.post(path, { headers: { origin: WEB_ORIGIN }, data });
}

/**
 * Answer a workspace's pending administrator stop as the worker would, with
 * the outcome the host saw (ADR 0087); the worker does not run here. Returns
 * the signal that was asked for.
 */
export async function answerProcessStop(
	workspaceId: string,
	outcome: "not_found" | "changed" | "protected" | "exited" | "running" | "failed",
): Promise<string> {
	let id = "";
	let signal = "";
	await expect
		.poll(async () => {
			const rows = await query<{ id: string; signal: string }>(
				"select id, signal from workspace_process_stops where workspace_id = $1 and done_at is null",
				[workspaceId],
			);
			id = rows[0]?.id ?? "";
			signal = rows[0]?.signal ?? "";
			return id;
		})
		.not.toBe("");
	await query(
		"update workspace_process_stops set outcome = $2, done_at = now() where id = $1",
		[id, outcome],
	);
	return signal;
}

/** Put code help back on for every language; call while holding the settings row lock. */
export async function resetCodeHelpLanguages(): Promise<void> {
	await query("update settings set code_help_languages = $1 where id = 1", [
		CODE_HELP_ALL_LANGUAGES,
	]);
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
			`ws-${workspaceId.replace(/-/g, "").slice(0, 24)}`,
			options.state ?? "running",
			`${FAKE_AGENT_TOKEN}:${workspaceId}`,
		],
	);

	return { userId, workspaceId, sessionToken };
}

export async function setWorkspaceState(
	workspaceId: string,
	state: string,
): Promise<void> {
	await query("update workspaces set state = $2, updated_at = now() where id = $1", [
		workspaceId,
		state,
	]);
}

/**
 * Wait until the saved layout holds a leaf for this terminal. The browser
 * writes the layout at most once a second (SPEC.md §7.5), and an ended
 * terminal with no saved pane is listing history rather than a tab
 * (SPEC.md §9.7), so a test that ends a terminal and then expects its tab
 * or pane back has to wait for the write first.
 */
export async function waitForSavedLeaf(
	projectId: string,
	terminalId: string,
): Promise<void> {
	await expect
		.poll(
			async () => {
				const rows = await query<{ layout: unknown }>(
					"select layout from projects where id = $1",
					[projectId],
				);
				return JSON.stringify(rows[0]?.layout ?? null).includes(terminalId);
			},
			{ timeout: 15_000 },
		)
		.toBe(true);
}

/** Mark a terminal ended, the way stopping a workspace does. */
export async function endTerminal(terminalId: string): Promise<void> {
	await query("update terminals set ended_at = now() where id = $1", [terminalId]);
}

export type AgentState = "working" | "needs-input" | "finished";

/** Replace the coding-agent states the fake agent reports; each post is the whole list. */
export async function setAgents(
	workspaceId: string,
	terminals: { terminalId: string; agent: "claude" | "codex"; state: AgentState }[],
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/coding-agents`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, terminals }),
	});
	if (!response.ok)
		throw new Error(`the fake agent refused the states: ${response.status}`);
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
 * Resolves when the page's workspace socket brings a coding-agents list with
 * an agent working. The connection's first list is its baseline, so a later
 * change is news (SPEC.md §8.5). Call it before the page opens the socket.
 */
export function agentsSeenWorking(page: Page): Promise<void> {
	return new Promise((resolve) => {
		page.on("websocket", (socket) => {
			if (!/\/workspaces\/[^/]+\/ws$/.test(socket.url())) return;
			socket.on("framereceived", ({ payload }) => {
				const text = String(payload);
				if (text.includes('"coding-agents"') && text.includes('"working"')) resolve();
			});
		});
	});
}

export async function terminalIds(
	workspaceId: string,
	projectId?: string,
): Promise<string[]> {
	const rows = projectId
		? await query<{ id: string }>(
				`select id from terminals where workspace_id = $1 and project_id = $2
				 order by position`,
				[workspaceId, projectId],
			)
		: await query<{ id: string }>(
				"select id from terminals where workspace_id = $1 order by position",
				[workspaceId],
			);
	return rows.map((row) => row.id);
}

/** Where a project directory lives inside the workspace (SPEC.md §7.1). */
function projectPath(slug: string): string {
	return `/home/student/projects/${slug}`;
}

/** The web route of a workspace, and of one project inside it. */
export function workspacePath(workspaceId: string, projectId?: string): string {
	return projectId
		? `/workspaces/${workspaceId}/projects/${projectId}`
		: `/workspaces/${workspaceId}`;
}

/** The work area's tab strip. */
export function workTabs(page: Page): Locator {
	return page.getByTestId("work-tabs");
}

/** Open a new terminal from the launcher menu. */
export async function newTerminal(page: Page): Promise<void> {
	await page.getByTestId("launcher").click();
	await page.getByRole("menuitem", { name: "Terminal", exact: true }).click();
}

/** Wait for a pane's terminal WebSocket to be open. */
export async function expectConnected(page: Page, terminalId: string): Promise<void> {
	await expect(
		page.locator(`[data-testid=terminal-pane-${terminalId}]`),
	).toHaveAttribute("data-connected", "true", { timeout: 15_000 });
}

export interface TestProject {
	id: string;
	slug: string;
	name: string;
	path: string;
}

/**
 * Create a project the way a student would end up with one: a row in the
 * database and a directory the fake agent reports from `~/projects`.
 */
export async function createProject(
	workspaceId: string,
	options: { name: string; slug?: string; gitInit?: boolean },
): Promise<TestProject> {
	const slug = options.slug ?? slugOf(options.name);
	const path = projectPath(slug);
	const [row] = await query<{ id: string }>(
		`insert into projects (workspace_id, slug, name, path, source)
		 values ($1, $2, $3, $4, 'new') returning id`,
		[workspaceId, slug, options.name, path],
	);
	if (!row) throw new Error("could not create the test project");
	await seedProjectDir(workspaceId, slug, options.gitInit ?? true);
	return { id: row.id, slug, name: options.name, path };
}

/**
 * Seed a directory under one workspace's `~/projects`, with no row. The fake
 * agent keeps a listing per workspace, so tests running side by side do not
 * discover each other's directories.
 */
export async function seedProjectDir(
	workspaceId: string,
	slug: string,
	isGitRepo = true,
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/projects`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ slug, isGitRepo, key: workspaceId }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused to seed ${slug}: ${response.status}`);
	}
}

/**
 * Seed one file inside a seeded project directory, the way a shell or a
 * coding agent would create it. Missing parent directories are created.
 */
export async function seedFile(
	workspaceId: string,
	slug: string,
	path: string,
	content: string | Buffer,
): Promise<void> {
	// Bytes travel as base64, so an image arrives intact.
	const body =
		typeof content === "string"
			? { content }
			: { content: content.toString("base64"), encoding: "base64" };
	const response = await fetch(`${FAKE_AGENT_URL}/__test/files`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, path: `${slug}/${path}`, ...body }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused to seed ${path}: ${response.status}`);
	}
}

/**
 * Open a project whose saved layout already has one file tab, with the file
 * already on disk (SPEC.md §13.1).
 */
export async function openFileTab(
	page: Page,
	student: TestStudent,
	name: string,
	path: string,
	content: string | Buffer,
): Promise<TestProject> {
	const project = await createProject(student.workspaceId, { name });
	await seedFile(student.workspaceId, project.slug, path, content);
	await query("update projects set layout = $2 where id = $1", [
		project.id,
		JSON.stringify({ tabs: [{ id: `file:${path}`, root: { type: "file", path } }] }),
	]);
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(page.getByTestId(`file-pane-${path}`)).toBeVisible({ timeout: 15_000 });
	return project;
}

/** Read a seeded file back, to check what a write actually stored. */
export async function readSeededFile(
	workspaceId: string,
	slug: string,
	path: string,
): Promise<string> {
	const query = new URLSearchParams({ key: workspaceId, path: `${slug}/${path}` });
	const response = await fetch(`${FAKE_AGENT_URL}/__test/files?${query}`);
	if (!response.ok) {
		throw new Error(`the fake agent has no ${path}: ${response.status}`);
	}
	return ((await response.json()) as { content: string }).content;
}

/** Remove a directory from the fake agent, as deleting it in a shell would. */
export async function removeProjectDir(
	workspaceId: string,
	slug: string,
): Promise<void> {
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/projects/${encodeURIComponent(slug)}?key=${workspaceId}`,
		{ method: "DELETE" },
	);
	if (!response.ok) {
		throw new Error(`the fake agent refused to remove ${slug}: ${response.status}`);
	}
}

/**
 * Rename a project directory the way `mv` in the workspace shell does: the
 * same directory under a new name, so its identity is unchanged.
 */
export async function moveProjectDir(
	workspaceId: string,
	from: string,
	to: string,
): Promise<void> {
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/projects/${encodeURIComponent(from)}/move?key=${workspaceId}`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ to }),
		},
	);
	if (!response.ok) {
		throw new Error(`the fake agent refused to move ${from}: ${response.status}`);
	}
}

/** The directories the fake agent currently has for this workspace. */
export async function projectDirs(workspaceId: string): Promise<string[]> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/projects?key=${workspaceId}`);
	if (!response.ok) {
		throw new Error(`the fake agent refused to list: ${response.status}`);
	}
	return ((await response.json()) as { slugs: string[] }).slugs;
}

/**
 * Seed the Git answers the fake agent gives for one project: the status of
 * the repository and a diff per path (SPEC.md §12.1, §12.6).
 */
export async function seedGit(
	workspaceId: string,
	slug: string,
	answer: { status?: unknown; diffs?: Record<string, unknown> },
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/git`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, slug, ...answer }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the Git seed: ${response.status}`);
	}
}

/** Seed the matches the fake agent answers a search of one project with. */
export async function seedSearch(
	workspaceId: string,
	slug: string,
	matches: unknown[],
	truncated = false,
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/search`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, slug, matches, truncated }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the search seed: ${response.status}`);
	}
}

/** What the last search of one project asked the fake agent for. */
export async function lastSearch(
	workspaceId: string,
	slug: string,
): Promise<{ q: string; hidden: boolean } | null> {
	const query = new URLSearchParams({ key: workspaceId, slug });
	const response = await fetch(`${FAKE_AGENT_URL}/__test/search/last?${query}`);
	if (!response.ok) {
		throw new Error(`the fake agent refused to report: ${response.status}`);
	}
	return (await response.json()) as { q: string; hidden: boolean } | null;
}

/**
 * Push one events frame to every browser watching this project, the way a
 * change on disk would (SPEC.md §11.4). Returns how many sockets got it.
 */
export async function pushEvent(
	workspaceId: string,
	slug: string,
	frame: unknown,
): Promise<number> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/events`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, slug, frame }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the event: ${response.status}`);
	}
	return ((await response.json()) as { sent: number }).sent;
}

/**
 * Seed what the workspace is listening on (BROWSER-HANDLING.md §11.1). The
 * list replaces whatever was there, so passing an empty array is how a test
 * says the application has stopped. `previewReachability` may be left out: it
 * defaults to "reachable", the way an application bound to 0.0.0.0 looks.
 * Pass "unknown" for one bound only to loopback, which makes the API ask the
 * agent for a forward before it issues a grant.
 */
export async function seedListening(
	workspaceId: string,
	services: {
		port: number;
		addresses?: string[];
		protocolHint?: "http" | "https" | "unknown";
		previewReachability?: "reachable" | "forwarded" | "unknown";
		system?: boolean;
		process?: { pid?: number; command?: string; commandLine?: string };
		container?: { id?: string; name?: string };
	}[],
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/listening`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, services }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the listening seed: ${response.status}`);
	}
}

/**
 * Start a real HTTP and WebSocket application inside the fake agent and
 * report it as listening, so a preview test drives actual traffic. It answers
 * a small HTML page on `GET /` and echoes every WebSocket frame back with an
 * `echo:` prefix. Returns the port it bound.
 */
export async function startPreviewApp(
	workspaceId: string,
	title = "Portikus test app",
	/** Sent as `X-Frame-Options` by the app, for the refused-framing path. */
	frameOptions?: string,
): Promise<number> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/app`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, title, frameOptions }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused to start an app: ${response.status}`);
	}
	return ((await response.json()) as { port: number }).port;
}

export async function projectIds(workspaceId: string): Promise<string[]> {
	const rows = await query<{ id: string }>(
		"select id from projects where workspace_id = $1 order by created_at",
		[workspaceId],
	);
	return rows.map((row) => row.id);
}

/** The same rule as `slugify` in packages/contracts, kept local to e2e. */
function slugOf(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 63)
		.replace(/-+$/g, "");
}

/** Revoke every session of one user, as disabling the account would. */
export async function deleteSessions(userId: string): Promise<void> {
	await query("delete from sessions where user_id = $1", [userId]);
}

type StorageFigure = { usedBytes: number; totalBytes: number } | null;

/**
 * Set the storage figures the fake agent reports in `/usage` for one
 * workspace (SPEC.md §19.2). A class left out reports null.
 */
export async function seedStorage(
	workspaceId: string,
	figures: { home?: StorageFigure; docker?: StorageFigure; recovery?: StorageFigure },
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/storage`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, ...figures }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the storage seed: ${response.status}`);
	}
}

/** Make this workspace's next recovery points fail as full, or stop doing so. */
export async function setRecoveryFull(
	workspaceId: string,
	full: boolean,
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/recovery`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, storageFull: full }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the recovery seed: ${response.status}`);
	}
}

/** Make this workspace's restores fail as partly done (RESTORE_INCOMPLETE). */
export async function setRestoreIncomplete(workspaceId: string): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/recovery`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, restoreIncomplete: true }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the recovery seed: ${response.status}`);
	}
}

/** The WCAG levels every axe scan checks: 2.0, 2.1 and 2.2 AA (SPEC.md 25.8). */
export const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

/**
 * An axe builder for the page once every finite CSS transition and animation
 * has finished. Axe reads computed colours, so a dialog opening or a theme
 * changing mid-scan reports intermediate colours as contrast failures.
 */
export async function settledAxe(page: Page): Promise<AxeBuilder> {
	await page.waitForFunction(() =>
		document
			.getAnimations()
			.every(
				(a) =>
					a.playState !== "running" ||
					a.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY,
			),
	);
	return new AxeBuilder({ page });
}

/** Scan the page, or only the given selectors, and expect no WCAG violations. */
export async function expectNoViolations(
	page: Page,
	...include: string[]
): Promise<void> {
	let builder = (await settledAxe(page)).withTags(WCAG_TAGS);
	for (const selector of include) builder = builder.include(selector);
	const results = await builder.analyze();
	expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

/**
 * Narrow the window to 320 px, the width of a 1280 px window at 400% zoom,
 * and expect neither the page nor its <main> to scroll sideways (WCAG 1.4.10).
 */
export async function expectReflowAt320(page: Page): Promise<void> {
	await page.setViewportSize({ width: 320, height: 640 });
	const overflow = await page.evaluate(() => {
		const root = document.documentElement;
		const main = document.querySelector("main");
		return {
			page: root.scrollWidth - root.clientWidth,
			main: main ? main.scrollWidth - main.clientWidth : 0,
		};
	});
	expect(overflow).toEqual({ page: 0, main: 0 });
}

/**
 * Wait until a terminal has echoed a marker typed now. Input frames reach the
 * agent in order, so anything an earlier action typed shows before the marker
 * does; an assertion that something was not typed is safe after this returns.
 */
export async function waitForTerminalEcho(
	page: Page,
	terminalId: string,
): Promise<void> {
	const marker = `settled-${crypto.randomUUID().slice(0, 8)}`;
	const pane = page.locator(`[data-testid=terminal-pane-${terminalId}]`);
	await pane.locator(".xterm-screen").click();
	await page.keyboard.insertText(marker);
	await expect(pane.locator(".xterm-rows")).toContainText(marker);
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

/** Put lines on a fake-agent terminal's screen without typing for them. */
export async function printLines(terminalId: string, lines: string[]): Promise<void> {
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/terminals/${terminalId}/output`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ lines }),
		},
	);
	if (!response.ok) throw new Error(`could not print lines: ${response.status}`);
}

/** The WCAG 2 contrast ratio between two rgb() colours. */
export function contrast(first: string, second: string): number {
	const luminance = (colour: string) => {
		const [r, g, b] = (colour.match(/[\d.]+/g) ?? []).slice(0, 3).map((part) => {
			const channel = Number(part) / 255;
			return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
	};
	const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
	return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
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

/** Open the admin page for a session already signed in, and wait for the accounts table. */
export async function gotoAdmin(page: Page): Promise<void> {
	await page.goto("/admin");
	await expect(page.getByTestId("admin-accounts")).toBeVisible({ timeout: 15_000 });
}

/** Carol, the mock provider's administrator, on the admin page. */
export async function openAdmin(page: Page): Promise<void> {
	await loginAs(page, "carol");
	await gotoAdmin(page);
}

/** A student with a workspace, made in a context of its own so carol keeps her session. */
export async function studentIn(
	browser: Browser,
	prefix: string,
): Promise<TestStudent & { name: string }> {
	const context = await browser.newContext();
	const student = await createStudent(context);
	await context.close();
	const name = `${prefix} ${student.userId.slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [
		student.userId,
		name,
	]);
	return { ...student, name };
}

/** The reason `finishOperation` audits for a failed Replace home, in the worker's words. */
const REPLACE_HOME_ERROR = "the host could not import the home: no space left";

/** Play the worker's end of an operation: clear it, then audit the result (ADR 0021). */
export async function finishOperation(
	workspaceId: string,
	action: string,
	ok: boolean,
): Promise<void> {
	await query(
		`update workspaces set pending_operation = null, pending_operation_at = null,
		 pending_operation_by = null, state = $2, error_code = $3 where id = $1`,
		[workspaceId, ok ? "stopped" : "error", ok ? null : "CONTROLLER_TIMEOUT"],
	);
	// Replace home audits its reason in words; the others an error code (apps/worker).
	const failure =
		action === "workspace.home_replace_failed"
			? { error: REPLACE_HOME_ERROR }
			: { errorCode: "CONTROLLER_TIMEOUT" };
	await query(
		`insert into audit_events (actor, target, action, result, metadata)
		 values ('worker', $1, $2, $3, $4)`,
		[workspaceId, action, ok ? "ok" : "failed", JSON.stringify(ok ? {} : failure)],
	);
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

/**
 * Filter the admin table to a user and open their detail panel. `tab` opens
 * that inspector tab, `readyRegion` waits for a region of the panel to show,
 * and `filter` is what to type when it differs from the user's name.
 */
export async function openDetail(
	page: Page,
	name: string,
	options: { tab?: string; readyRegion?: string; filter?: string } = {},
) {
	await page.getByTestId("admin-filter-text").fill(options.filter ?? name);
	await page.getByRole("button", { name: `Show details for ${name}` }).click();
	const panel = page.getByRole("region", { name });
	if (options.tab) {
		const tab = panel.getByRole("tab", { name: options.tab });
		await tab.click();
		await expect(tab).toHaveAttribute("aria-selected", "true");
	}
	if (options.readyRegion) {
		await expect(
			panel.getByRole("region", { name: options.readyRegion }),
		).toBeVisible();
	}
	return panel;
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
