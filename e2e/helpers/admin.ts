import { type Browser, expect, type Page } from "@playwright/test";
import { query } from "./database";
import { createStudent, loginAs, type TestStudent } from "./sessions";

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

/** How long `openLogsUntil` keeps trying; a test that calls it needs more than this. */
export const LOGS_OPEN_TIMEOUT_MS = 60_000;

/**
 * Open a Logs tab address until `ready` passes, reloading only once the
 * page's own read has finished. The API runs two journal reads at a time and
 * answers the rest "busy" (docs/adr/0036), so when many tests open the Logs
 * tab at once they take turns: under heavy load a read takes up to its 5 s
 * cap, and forty reads on two slots need about a minute.
 */
export async function openLogsUntil(
	page: Page,
	url: string,
	ready: () => Promise<void>,
): Promise<void> {
	const settled = page
		.locator('[data-testid="logs-table"][aria-busy="false"]')
		.or(page.getByTestId("logs-error"))
		.or(page.getByTestId("logs-empty"));
	await expect(async () => {
		await page.goto(url);
		await expect(settled.first()).toBeVisible({ timeout: 15_000 });
		await ready();
	}).toPass({ timeout: LOGS_OPEN_TIMEOUT_MS });
}
