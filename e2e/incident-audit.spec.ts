import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import {
	expectNoViolations,
	expectReflowAt320,
	loginAs,
	proveStepUp,
	query,
	stepUpDialog,
} from "./helpers";
import { codeField, localAdmin, shot } from "./incident-helpers";

/**
 * The audit export and the audit retention hold (SPEC.md sections 5.3, 20.1
 * and 24.11): each is confirmed, then asks for a second-factor proof every
 * time, however recent the last one. The hold changes nothing here while the
 * worker is off, so it can run beside other tests; staff only and End every
 * session are in their own files, which run alone.
 */

// Each proof takes a fresh one-time code, which may wait for the next 30-second step.
test.describe.configure({ timeout: 120_000 });

test.beforeEach(async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
});

const exportButton = (page: Page) => page.getByTestId("audit-export");
const exportDialog = (page: Page) =>
	page.getByRole("alertdialog", { name: "Download the audit trail?" });

/** Rows for a made-up workspace, so other tests' rows never reach the filtered view. */
async function seed(workspaceId: string, count: number): Promise<number[]> {
	const rows = await query<{ id: string }>(
		`insert into audit_events (actor, target, action, result, metadata, at)
		 select 'system', $1, 'workspace.stop_requested', 'success',
		        jsonb_build_object('n', n), now() - make_interval(secs => $2 - n)
		 from generate_series(1, $2::int) as n
		 order by n returning id`,
		[workspaceId, count],
	);
	return rows.map((row) => Number(row.id));
}

/** The exports of one made-up workspace, so another test's export is not counted. */
async function exportedRows(workspaceId: string): Promise<number> {
	const [row] = await query<{ n: string }>(
		"select count(*)::text as n from audit_events where action = 'audit.exported' and metadata::text like $1",
		[`%${workspaceId}%`],
	);
	return Number(row?.n ?? 0);
}

test.describe("Download on the Audit tab", () => {
	test("asks every time, by keyboard, then saves the filter's rows as JSON Lines", async ({
		page,
	}) => {
		const { app } = await localAdmin(page, "incident-export");
		const workspaceId = randomUUID();
		const ids = await seed(workspaceId, 3);
		await seed(randomUUID(), 2);
		await page.goto(`/admin/audit?workspace=${workspaceId}`);
		await expect(page.getByRole("table", { name: /Audit events/ })).toBeVisible({
			timeout: 15_000,
		});
		await expect(page.locator("tbody tr")).toHaveCount(3);
		await shot(page, "audit-download-dark");
		await expectNoViolations(page);

		// The button is reached and opened from the keyboard.
		const download = exportButton(page);
		await expect(download).toHaveAccessibleName("Download audit events as a file");
		await download.focus();
		await page.keyboard.press("Enter");
		const dialog = exportDialog(page);
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText("matches the filters now applied");
		// A destructive confirmation opens on Cancel, never on the action.
		await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
		await shot(dialog, "audit-download-confirm-dark");
		await expectNoViolations(page, '[role="alertdialog"]');
		await page.emulateMedia({ colorScheme: "light" });
		await expectNoViolations(page, '[role="alertdialog"]');
		await page.emulateMedia({ colorScheme: "dark" });

		// Escape asks nothing and gives focus back to the button.
		const before = await exportedRows(workspaceId);
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		await expect(download).toBeFocused();
		expect(await exportedRows(workspaceId)).toBe(before);

		// Tab from Cancel reaches the confirm button; Enter asks for the proof.
		await page.keyboard.press("Enter");
		await expect(dialog).toBeVisible();
		await page.keyboard.press("Tab");
		await expect(dialog.getByTestId("dialog-confirm")).toBeFocused();
		await page.keyboard.press("Enter");
		const proof = stepUpDialog(page);
		await expect(proof).toBeVisible();
		await expect(proof).toContainText("before downloading the audit trail");
		await expect(codeField(page)).toBeFocused();
		await shot(proof, "audit-download-step-up-dark");
		await expectNoViolations(page, '[data-testid="step-up-dialog"]');
		await page.emulateMedia({ colorScheme: "light" });
		await expectNoViolations(page, '[data-testid="step-up-dialog"]');
		await page.emulateMedia({ colorScheme: "dark" });

		// Cancelling the proof saves nothing and leaves the confirmation open.
		await page.keyboard.press("Escape");
		await expect(proof).toBeHidden();
		await expect(dialog).toBeVisible();
		expect(await exportedRows(workspaceId)).toBe(before);

		// A wrong code is read on its field and saves nothing either.
		await dialog.getByTestId("dialog-confirm").click();
		await codeField(page).fill("000000");
		await codeField(page).press("Enter");
		await expect(codeField(page)).toHaveAccessibleDescription(/That code is not right/);
		await expect(codeField(page)).toBeFocused();
		expect(await exportedRows(workspaceId)).toBe(before);

		// The right code saves the file.
		const saved = page.waitForEvent("download");
		await proveStepUp(page, app);
		const file = await saved;
		expect(file.suggestedFilename()).toMatch(
			/^portikus-audit-\d{4}-\d{2}-\d{2}\.jsonl$/,
		);
		const path = await file.path();
		const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
		const rows = lines.map(
			(line) => JSON.parse(line) as { id: number; target: string },
		);
		// Every row of the filter, newest first, and nothing of the other workspace.
		expect(rows.map((row) => row.id)).toEqual([...ids].reverse());
		expect(rows.every((row) => row.target === workspaceId)).toBe(true);
		await expect(
			page.getByText("Audit trail downloaded", { exact: true }),
		).toBeVisible();
		await expect(dialog).toBeHidden();
		await expect(download).toBeFocused();

		// Portikus recorded it, with the filter.
		expect(await exportedRows(workspaceId)).toBe(before + 1);
		const [recorded] = await query<{ metadata: unknown }>(
			"select metadata from audit_events where action = 'audit.exported' and metadata::text like $1 order by id desc limit 1",
			[`%${workspaceId}%`],
		);
		expect(JSON.stringify(recorded?.metadata)).toContain(workspaceId);

		// A proof made a moment ago does not open the door: the next download asks again.
		await download.click();
		await dialog.getByTestId("dialog-confirm").click();
		await expect(stepUpDialog(page)).toBeVisible();
		await page.keyboard.press("Escape");
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(dialog).toBeHidden();
		await expect(download).toBeFocused();
	});

	test("an administrator signed in through the provider is not asked, and a refusal reads in the dialog", async ({
		page,
	}) => {
		await loginAs(page, "carol");
		const workspaceId = randomUUID();
		await seed(workspaceId, 2);
		await page.goto(`/admin/audit?workspace=${workspaceId}`);
		await expect(page.locator("tbody tr")).toHaveCount(2, { timeout: 15_000 });

		// The provider holds her second factor, so no proof is asked.
		await exportButton(page).click();
		const saved = page.waitForEvent("download");
		await exportDialog(page).getByTestId("dialog-confirm").click();
		await saved;
		await expect(stepUpDialog(page)).toHaveCount(0);
		await expect(
			page.getByText("Audit trail downloaded", { exact: true }),
		).toBeVisible();

		// A failure is read inside the dialog, which stays so it can be tried again.
		await page.route("**/admin/audit/export", (route) =>
			route.fulfill({
				status: 500,
				contentType: "application/json",
				body: JSON.stringify({
					code: "INTERNAL",
					message: "The audit trail could not be read.",
				}),
			}),
		);
		await exportButton(page).click();
		const dialog = exportDialog(page);
		await dialog.getByTestId("dialog-confirm").click();
		await expect(dialog.getByRole("alert")).toHaveText(
			"The audit trail could not be read.",
		);
		await shot(dialog, "audit-download-error-dark");
		await expectNoViolations(page, '[role="alertdialog"]');
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(dialog).toBeHidden();
		await expect(exportButton(page)).toBeFocused();
	});

	test("an export that breaks off part way saves no partial file and says so", async ({
		page,
	}) => {
		await loginAs(page, "carol");
		const workspaceId = randomUUID();
		await seed(workspaceId, 2);
		await page.goto(`/admin/audit?workspace=${workspaceId}`);
		await expect(page.locator("tbody tr")).toHaveCount(2, { timeout: 15_000 });
		// The server aborts the stream after the first line, as a failed read would.
		await page.evaluate(() => {
			const real = window.fetch;
			window.fetch = async (input, init) => {
				if (!String(input).includes("/admin/audit/export")) return real(input, init);
				const body = new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"id":2}\n'));
						setTimeout(() => controller.error(new TypeError("network error")), 50);
					},
				});
				return new Response(body, {
					status: 200,
					headers: { "content-type": "application/x-ndjson" },
				});
			};
		});
		let saved = false;
		page.on("download", () => {
			saved = true;
		});
		await exportButton(page).click();
		const dialog = exportDialog(page);
		await dialog.getByTestId("dialog-confirm").click();
		await expect(dialog.getByRole("alert")).toHaveText(
			"The export did not complete, so no file was saved. Try again.",
		);
		await shot(dialog, "audit-download-incomplete-dark");
		await expectNoViolations(page, '[role="alertdialog"]');
		expect(saved).toBe(false);
		await expect(page.getByText("Audit trail downloaded")).toHaveCount(0);
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(exportButton(page)).toBeFocused();
	});

	test("the tab reflows at 320 px with the button in its heading", async ({ page }) => {
		await loginAs(page, "carol");
		await page.goto("/admin/audit");
		await expect(exportButton(page)).toBeVisible({ timeout: 15_000 });
		await expectReflowAt320(page);
		await expect(exportButton(page)).toBeVisible();
		await exportButton(page).click();
		await expect(exportDialog(page)).toBeVisible();
		await expectReflowAt320(page);
		await shot(page, "audit-download-320-dark");
	});
});

test.describe("the audit retention hold on the Settings tab", () => {
	// One site-wide switch: the tests take turns with it.
	test.describe.configure({ mode: "serial" });

	test.afterEach(async () => {
		await query("update settings set audit_retention_hold = false");
	});

	// By test id: while a dialog is open the page behind it is hidden from the role queries.
	const holdSwitch = (page: Page) => page.getByTestId("incident-audit-hold-switch");

	async function open(page: Page) {
		await page.goto("/admin/settings");
		await expect(page.getByTestId("settings-incident")).toBeVisible({
			timeout: 15_000,
		});
		await expect(holdSwitch(page)).toBeVisible();
		await expect(
			page.getByRole("switch", { name: "Keep audit records past 365 days" }),
		).toBeVisible();
	}

	async function holdOnDatabase(): Promise<boolean> {
		const [row] = await query<{ on: boolean }>(
			"select audit_retention_hold as on from settings",
		);
		return row?.on ?? false;
	}

	test("is confirmed, proved every time and saved on its own, by keyboard", async ({
		page,
	}) => {
		const { app } = await localAdmin(page, "incident-hold");
		await open(page);
		await shot(page, "incident-controls-dark");
		const hold = holdSwitch(page);
		await expect(hold).toHaveAttribute("aria-checked", "false");
		await expectNoViolations(page, '[data-testid="settings-incident"]');

		// Space asks; nothing has changed, and Escape puts focus back on the switch.
		await hold.focus();
		await page.keyboard.press("Space");
		const dialog = page.getByRole("alertdialog", { name: "Pause audit deletion?" });
		await expect(dialog).toBeVisible();
		await expect(hold).toHaveAttribute("aria-checked", "false");
		await shot(dialog, "incident-hold-confirm-dark");
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		await expect(hold).toBeFocused();
		expect(await holdOnDatabase()).toBe(false);

		// Confirm, then the proof for this action.
		await page.keyboard.press("Space");
		await dialog.getByRole("button", { name: "Turn on hold" }).click();
		const proof = stepUpDialog(page);
		await expect(proof).toContainText("before changing the audit retention hold");
		await codeField(page).fill("000000");
		await codeField(page).press("Enter");
		await expect(codeField(page)).toHaveAccessibleDescription(/That code is not right/);
		expect(await holdOnDatabase()).toBe(false);
		await proveStepUp(page, app);
		await expect(
			page.getByText("Audit retention hold is on", { exact: true }),
		).toBeVisible();
		await expect(dialog).toBeHidden();
		await expect(hold).toBeFocused();
		await expect(hold).toHaveAttribute("aria-checked", "true");
		await expect(page.getByTestId("incident-audit-hold-active")).toContainText(
			"no audit record is being deleted",
		);
		expect(await holdOnDatabase()).toBe(true);
		// Saved on its own: the page's Saves have nothing to save.
		await expect(page.getByRole("button", { name: "Save stop times" })).toHaveAttribute(
			"aria-disabled",
			"true",
		);
		await shot(page, "incident-hold-on-dark");
		await expectNoViolations(page, '[data-testid="settings-incident"]');
		await page.emulateMedia({ colorScheme: "light" });
		await expectNoViolations(page, '[data-testid="settings-incident"]');
		await page.emulateMedia({ colorScheme: "dark" });

		const [event] = await query<{ metadata: { from: unknown; to: unknown } }>(
			"select metadata from audit_events where action = 'settings.audit_hold_updated' order by id desc limit 1",
		);
		expect(event?.metadata).toMatchObject({ from: false, to: true });

		// Turning it off asks again.
		await hold.focus();
		await page.keyboard.press("Space");
		const resume = page.getByRole("alertdialog", { name: "Resume audit deletion?" });
		await resume.getByRole("button", { name: "Turn off hold" }).click();
		await expect(proof).toBeVisible();
		await proveStepUp(page, app);
		await expect(
			page.getByText("Audit retention hold is off", { exact: true }),
		).toBeVisible();
		await expect(hold).toHaveAttribute("aria-checked", "false");
		expect(await holdOnDatabase()).toBe(false);
	});

	test("cancelling the proof leaves the hold as it was; a failure reads in the dialog", async ({
		page,
	}) => {
		await localAdmin(page, "incident-hold-cancel");
		await open(page);
		const hold = holdSwitch(page);
		await hold.click();
		const dialog = page.getByRole("alertdialog", { name: "Pause audit deletion?" });
		await dialog.getByRole("button", { name: "Turn on hold" }).click();
		await expect(stepUpDialog(page)).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(stepUpDialog(page)).toBeHidden();
		// The confirmation stays, with no error: nothing was tried.
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("alert")).toHaveCount(0);
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(hold).toBeFocused();
		await expect(hold).toHaveAttribute("aria-checked", "false");
		expect(await holdOnDatabase()).toBe(false);

		// A failure from the server stays in the dialog and the switch does not move.
		await page.route("**/admin/incident/audit-hold", (route) =>
			route.fulfill({
				status: 404,
				contentType: "application/json",
				body: JSON.stringify({
					code: "NOT_FOUND",
					message: "Settings are not ready yet.",
				}),
			}),
		);
		await hold.click();
		await dialog.getByRole("button", { name: "Turn on hold" }).click();
		await expect(dialog.getByRole("alert")).toHaveText("Settings are not ready yet.");
		await expect(hold).toHaveAttribute("aria-checked", "false");
		await shot(dialog, "incident-hold-error-dark");
	});

	test("the section reflows at 320 px", async ({ page }) => {
		await loginAs(page, "carol");
		await page.goto("/admin/settings");
		await expect(page.getByTestId("settings-incident")).toBeVisible({
			timeout: 15_000,
		});
		await expectReflowAt320(page);
		await shot(page, "incident-controls-320-dark");
		await expectNoViolations(page, '[data-testid="settings-incident"]');
	});
});
