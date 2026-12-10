import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import {
	BACKUP_CHANNEL_LOCK,
	hostReport,
	hostStatus,
	resetBackups,
} from "./backup-channel";
import { OFFSITE_KEY, resetKey, SERVER_KEY } from "./backup-key";
import {
	addAuthenticatorApp,
	createLocalPasswordAdmin,
	expectNoViolations,
	gotoAdmin,
	lapseStepUp,
	lockSharedState,
	loginAs,
	proveStepUp,
	query,
	stepUpDialog,
	toast,
} from "./helpers";

/**
 * The backup key on a server that backs itself up (ADR 0044): the reminder
 * until the first download, the confirmed download, and the upload with its
 * explicit replace step, against the real API and a fake root helper
 * (e2e/fake-backup-key-server.mjs), with the section's automated
 * accessibility checks (SPEC.md section 25.8) at the end. The helper holds
 * one key, so everything that uses it runs here, in order.
 */
test.describe.configure({ mode: "serial" });

// The channel's lock keeps the specs that report as the backup host out, and
// keeps a second copy of this file (--repeat-each) off the one key.
let release: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
	// Another holder may run a whole file first, one-time-code waits and all.
	test.setTimeout(300_000);
	release = await lockSharedState(BACKUP_CHANNEL_LOCK);
});

test.afterAll(async () => {
	await release?.();
});

test.beforeEach(async () => {
	resetKey();
	await resetBackups();
});

async function openTab(page: Page) {
	await loginAs(page, "carol");
	await page.goto("/admin/backups");
	await expect(page.getByTestId("backups-key-group")).toBeVisible();
}

async function keyAudits(action: string) {
	return query<{ result: string; metadata: Record<string, unknown> }>(
		"select result, metadata from audit_events where action = $1 order by id",
		[action],
	);
}

test("the reminder shows until the key is downloaded, and the download is the key file", async ({
	page,
}) => {
	const before = (await keyAudits("backup.key_downloaded")).length;
	await openTab(page);
	await expect(page.getByTestId("backup-key-reminder")).toContainText(
		"Backup key not yet downloaded.",
	);
	await expect(page.getByTestId("backup-key-recipient")).toHaveText(
		SERVER_KEY.recipient,
	);

	await page.getByTestId("backup-key-download").click();
	const dialog = page.getByTestId("backup-key-download-dialog");
	await expect(dialog).toContainText("unlocks every backup of this server");
	await expect(dialog).toContainText("Store it off this server");

	const downloading = page.waitForEvent("download");
	await dialog.getByTestId("dialog-confirm").click();
	const download = await downloading;
	expect(download.suggestedFilename()).toBe("portikus-backup-key.txt");
	const path = await download.path();
	expect(await readFile(path, "utf8")).toBe(SERVER_KEY.file);

	await expect(toast(page, "Backup key downloaded")).toBeVisible();
	await expect(dialog).toHaveCount(0);
	await expect(page.getByTestId("backup-key-reminder")).toHaveCount(0);
	await expect(page.getByTestId("backup-key-downloaded")).not.toHaveText("Not yet");

	const rows = await keyAudits("backup.key_downloaded");
	expect(rows).toHaveLength(before + 1);
	expect(rows.at(-1)).toEqual({
		result: "ok",
		metadata: { recipient: SERVER_KEY.recipient },
	});

	// A new visit still knows it was downloaded.
	await page.reload();
	await expect(page.getByTestId("backups-key-group")).toBeVisible();
	await expect(page.getByTestId("backup-key-reminder")).toHaveCount(0);
});

test("the download is sent with no-store", async ({ page }) => {
	await openTab(page);
	await page.getByTestId("backup-key-download").click();
	const answered = page.waitForResponse("**/admin/backups/key/download");
	await page
		.getByTestId("backup-key-download-dialog")
		.getByTestId("dialog-confirm")
		.click();
	const response = await answered;
	expect(response.headers()["cache-control"]).toBe("no-store");
	expect(response.headers()["content-disposition"]).toBe(
		'attachment; filename="portikus-backup-key.txt"',
	);
});

test("uploading another server's key asks before replacing this one", async ({
	page,
}) => {
	await openTab(page);
	await page.getByTestId("backup-key-upload").click();
	const upload = page.getByTestId("backup-key-upload-dialog");
	await upload.getByLabel("Backup key file").setInputFiles({
		name: "portikus-backup-key.txt",
		mimeType: "text/plain",
		buffer: Buffer.from(OFFSITE_KEY.file),
	});
	await upload.getByTestId("dialog-confirm").click();

	const replace = page.getByTestId("backup-key-replace-dialog");
	await expect(replace).toContainText(
		"The current key is set aside on the server, readable only by root",
	);
	// Nothing has changed yet.
	await replace.getByRole("button", { name: "Cancel" }).click();
	await expect(replace).toHaveCount(0);
	await expect(page.getByTestId("backup-key-upload")).toBeFocused();
	await expect(page.getByTestId("backup-key-recipient")).toHaveText(
		SERVER_KEY.recipient,
	);

	// Escape on the replace step also returns focus to "Upload backup key".
	await page.getByTestId("backup-key-upload").click();
	await page
		.getByTestId("backup-key-upload-dialog")
		.getByLabel("Backup key file")
		.setInputFiles({
			name: "portikus-backup-key.txt",
			mimeType: "text/plain",
			buffer: Buffer.from(OFFSITE_KEY.file),
		});
	await page
		.getByTestId("backup-key-upload-dialog")
		.getByTestId("dialog-confirm")
		.click();
	await expect(replace).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(replace).toHaveCount(0);
	await expect(page.getByTestId("backup-key-upload")).toBeFocused();

	await page.getByTestId("backup-key-upload").click();
	await page
		.getByTestId("backup-key-upload-dialog")
		.getByLabel("Backup key file")
		.setInputFiles({
			name: "portikus-backup-key.txt",
			mimeType: "text/plain",
			buffer: Buffer.from(OFFSITE_KEY.file),
		});
	await page
		.getByTestId("backup-key-upload-dialog")
		.getByTestId("dialog-confirm")
		.click();
	await page
		.getByTestId("backup-key-replace-dialog")
		.getByTestId("dialog-confirm")
		.click();

	await expect(toast(page, "Backup key replaced")).toBeVisible();
	await expect(page.getByTestId("backup-key-recipient")).toHaveText(
		OFFSITE_KEY.recipient,
	);
	// An upload is not a download: the reminder stays until a real one.
	await expect(page.getByTestId("backup-key-reminder")).toBeVisible();
	const rows = await keyAudits("backup.key_uploaded");
	expect(rows.slice(-2)).toEqual([
		{ result: "refused", metadata: { reason: "exists" } },
		{
			result: "ok",
			metadata: {
				recipient: OFFSITE_KEY.recipient,
				outcome: "installed",
				replacedRecipient: SERVER_KEY.recipient,
			},
		},
	]);
});

test("a backup host's first report while the upload dialog is open leaves the dialog and its answer alone", async ({
	page,
}) => {
	await openTab(page);
	await expect(page.getByTestId("backups-not-connected")).toBeVisible();
	await page.getByTestId("backup-key-upload").click();
	const upload = page.getByTestId("backup-key-upload-dialog");
	await upload.getByLabel("Backup key file").setInputFiles({
		name: "portikus-backup-key.txt",
		mimeType: "text/plain",
		buffer: Buffer.from(OFFSITE_KEY.file),
	});

	// The page polls every 5 seconds; the report switches it to the host's layout.
	hostReport(hostStatus());
	await expect(page.getByTestId("backups-status")).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId("backups-not-connected")).toHaveCount(0);
	await expect(upload).toBeVisible();

	await upload.getByTestId("dialog-confirm").click();
	await page
		.getByTestId("backup-key-replace-dialog")
		.getByTestId("dialog-confirm")
		.click();
	await expect(toast(page, "Backup key replaced")).toBeVisible();
	await expect(page.getByTestId("backup-key-recipient")).toHaveText(
		OFFSITE_KEY.recipient,
	);
});

test("a file that is not a key is refused in the dialog", async ({ page }) => {
	await openTab(page);
	await page.getByTestId("backup-key-upload").click();
	const upload = page.getByTestId("backup-key-upload-dialog");
	await upload.getByLabel("Backup key file").setInputFiles({
		name: "notes.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("not a key\n"),
	});
	await upload.getByTestId("dialog-confirm").click();
	await expect(upload.getByRole("alert")).toContainText("not a backup key");
	// The shared file field ties the error to the input.
	await expect(upload.getByLabel("Backup key file")).toHaveAttribute(
		"aria-invalid",
		"true",
	);
	await expect(page.getByTestId("backup-key-replace-dialog")).toHaveCount(0);
	await upload.getByRole("button", { name: "Cancel" }).click();
	await expect(page.getByTestId("backup-key-recipient")).toHaveText(
		SERVER_KEY.recipient,
	);
});

test("the replace step starts on Cancel and shows its own errors", async ({ page }) => {
	await openTab(page);
	await page.getByTestId("backup-key-upload").focus();
	await page.keyboard.press("Enter");
	const upload = page.getByTestId("backup-key-upload-dialog");
	await upload.getByLabel("Backup key file").setInputFiles({
		name: "portikus-backup-key.txt",
		mimeType: "text/plain",
		buffer: Buffer.from(OFFSITE_KEY.file),
	});
	await expect(upload.getByTestId("dialog-confirm")).not.toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await upload.getByTestId("dialog-confirm").focus();
	await page.keyboard.press("Enter");

	// A second Enter must not replace the key: the warning step starts on Cancel.
	const replace = page.getByTestId("backup-key-replace-dialog");
	await expect(replace).toBeVisible();
	await expect(replace.getByRole("button", { name: "Cancel" })).toBeFocused();

	// A failure while replacing stays on the replace step.
	await page.route("**/admin/backups/key", (route) =>
		route.request().method() === "POST"
			? route.fulfill({
					status: 500,
					json: { code: "INTERNAL", message: "The server could not save the key." },
				})
			: route.fallback(),
	);
	await replace.getByTestId("dialog-confirm").click();
	await expect(replace.getByRole("alert")).toBeVisible();
	await expect(upload).toHaveCount(0);
	await replace.getByRole("button", { name: "Cancel" }).click();
	await expect(page.getByTestId("backup-key-recipient")).toHaveText(
		SERVER_KEY.recipient,
	);
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`the key section and its dialogs have no automatic accessibility violations (${colorScheme})`, async ({
		page,
	}) => {
		await page.emulateMedia({ colorScheme });
		await openTab(page);
		await expect(page.getByTestId("backup-key-reminder")).toBeVisible();
		// Marked as a warning, not a plain card: a warning-coloured leading edge and icon.
		const marks = await page.getByTestId("backup-key-reminder").evaluate((node) => {
			const probe = document.createElement("span");
			probe.style.color = "var(--status-warning)";
			node.append(probe);
			const warning = getComputedStyle(probe).color;
			probe.remove();
			const style = getComputedStyle(node);
			const icon = node.querySelector(".pk-attention-icon");
			return {
				warning,
				edge: style.borderInlineStartColor,
				edgeWidth: style.borderInlineStartWidth,
				otherEdge: style.borderInlineEndColor,
				icon: icon ? getComputedStyle(icon).color : null,
			};
		});
		expect(marks.edge).toBe(marks.warning);
		expect(marks.otherEdge).not.toBe(marks.warning);
		expect(Number.parseFloat(marks.edgeWidth)).toBeGreaterThanOrEqual(3);
		expect(marks.icon).toBe(marks.warning);
		await expectNoViolations(page);

		const download = page.getByTestId("backup-key-download");
		await download.click();
		await expect(page.getByTestId("backup-key-download-dialog")).toBeVisible();
		await expectNoViolations(page);
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("backup-key-download-dialog")).toHaveCount(0);
		await expect(download).toBeFocused();

		await page.getByTestId("backup-key-upload").click();
		const upload = page.getByTestId("backup-key-upload-dialog");
		await expect(upload).toBeVisible();
		await expectNoViolations(page);
		// The error, announced and tied to the file field.
		await upload.getByLabel("Backup key file").setInputFiles({
			name: "notes.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("not a key\n"),
		});
		await upload.getByTestId("dialog-confirm").click();
		await expect(upload.getByRole("alert")).toBeVisible();
		await expectNoViolations(page);

		await upload.getByLabel("Backup key file").setInputFiles({
			name: "portikus-backup-key.txt",
			mimeType: "text/plain",
			buffer: Buffer.from(OFFSITE_KEY.file),
		});
		await upload.getByTestId("dialog-confirm").click();
		await expect(page.getByTestId("backup-key-replace-dialog")).toBeVisible();
		await expectNoViolations(page);
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("backup-key-replace-dialog")).toHaveCount(0);
	});
}

test("a local-password administrator proves the second factor for every export, and to replace the key", async ({
	page,
}) => {
	// Several one-time codes, each of which may wait for the next 30-second step.
	test.setTimeout(120_000);
	const userId = await createLocalPasswordAdmin(page.context(), {
		prefix: "backup-key-step-up",
		displayName: "Backup Key Step Up",
		mustChange: false,
	});
	await gotoAdmin(page);
	const app = await addAuthenticatorApp(page);
	await page.goto("/admin/backups");
	await expect(page.getByTestId("backups-key-group")).toBeVisible();
	const confirm = page.getByTestId("backup-key-download-dialog");
	const before = (await keyAudits("backup.key_downloaded")).length;

	// The window is open, yet the export asks, and says why.
	await page.getByTestId("backup-key-download").click();
	await confirm.getByTestId("dialog-confirm").click();
	const dialog = stepUpDialog(page);
	await expect(dialog).toContainText(
		"For your security, confirm it's you before exporting the backup key.",
	);
	const downloading = page.waitForEvent("download");
	await proveStepUp(page, app);
	expect((await downloading).suggestedFilename()).toBe("portikus-backup-key.txt");
	await expect(confirm).toHaveCount(0);

	// Straight after a proof it asks again; Cancel exports nothing and keeps the confirm.
	await page.getByTestId("backup-key-download").first().click();
	// Escape is pressed from inside the DOM change that adds the dialog, before its
	// effects have run: it must cancel the proof, not reach the confirm beneath.
	await page.evaluate(() => {
		const watch = new MutationObserver(() => {
			if (!document.getElementById("pk-step-up")) return;
			watch.disconnect();
			document.documentElement.dataset.earlyEscape = "sent";
			document.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
		watch.observe(document.body, { childList: true, subtree: true });
	});
	await confirm.getByTestId("dialog-confirm").click();
	await expect(page.locator("html")).toHaveAttribute("data-early-escape", "sent");
	await expect(dialog).toBeHidden();
	await expect(confirm).toBeVisible();
	await expect(toast(page, "Could not download the backup key")).toHaveCount(0);
	expect(await keyAudits("backup.key_downloaded")).toHaveLength(before + 1);
	await confirm.getByRole("button", { name: "Cancel" }).click();

	// Replacing the key asks once the 30-minute window has lapsed.
	await lapseStepUp(userId);
	await page.getByTestId("backup-key-upload").click();
	const upload = page.getByTestId("backup-key-upload-dialog");
	await upload.getByLabel("Backup key file").setInputFiles({
		name: "portikus-backup-key.txt",
		mimeType: "text/plain",
		buffer: Buffer.from(OFFSITE_KEY.file),
	});
	await upload.getByTestId("dialog-confirm").click();
	await page
		.getByTestId("backup-key-replace-dialog")
		.getByTestId("dialog-confirm")
		.click();
	await expect(dialog).toContainText("before making this change");
	await proveStepUp(page, app);
	await expect(toast(page, "Backup key replaced")).toBeVisible();
	await expect(page.getByTestId("backup-key-recipient")).toHaveText(
		OFFSITE_KEY.recipient,
	);
});

test("a poll sent before the step-up proof, answered after it, does not end the session", async ({
	page,
}) => {
	// One one-time code for setup and one for the proof.
	test.setTimeout(120_000);
	const userId = await createLocalPasswordAdmin(page.context(), {
		prefix: "backup-key-poll",
		displayName: "Backup Key Poll",
		mustChange: false,
	});
	await gotoAdmin(page);
	const app = await addAuthenticatorApp(page);
	await page.goto("/admin/backups");
	await expect(page.getByTestId("backups-key-group")).toBeVisible();
	await lapseStepUp(userId);

	// The proof gives the session a new ID, so a poll already on its way with the
	// old cookie is refused with 401 (SPEC.md section 5.3). Hold one poll with
	// the old cookie until the proof has answered, and the replace until it has.
	let proofAnswered: () => void = () => {};
	const proved = new Promise<void>((resolve) => {
		proofAnswered = resolve;
	});
	let stalePollAnswered: () => void = () => {};
	const stalePollDone = new Promise<void>((resolve) => {
		stalePollAnswered = resolve;
	});
	let holding = false;
	let staleStatus = 0;
	await page.route(/\/admin\/backups$/, async (route) => {
		if (!holding || route.request().method() !== "GET") return route.continue();
		holding = false;
		const cookies = await page.context().cookies();
		const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
		await proved;
		const headers = { ...(await route.request().allHeaders()), cookie };
		const response = await route.fetch({ headers });
		staleStatus = response.status();
		await route.fulfill({ response });
		setTimeout(stalePollAnswered, 300);
	});
	let proofMade = false;
	await page.route(/\/admin\/backups\/key$/, async (route) => {
		if (proofMade && route.request().method() === "POST") await stalePollDone;
		await route.continue();
	});
	page.on("response", (response) => {
		if (response.url().endsWith("/me/step-up") && response.ok()) {
			proofMade = true;
			proofAnswered();
		}
	});

	await page.getByTestId("backup-key-upload").click();
	const upload = page.getByTestId("backup-key-upload-dialog");
	await upload.getByLabel("Backup key file").setInputFiles({
		name: "portikus-backup-key.txt",
		mimeType: "text/plain",
		buffer: Buffer.from(OFFSITE_KEY.file),
	});
	await upload.getByTestId("dialog-confirm").click();
	await page
		.getByTestId("backup-key-replace-dialog")
		.getByTestId("dialog-confirm")
		.click();
	await expect(stepUpDialog(page)).toBeVisible();
	holding = true;
	await page.waitForRequest(
		(sent) => /\/admin\/backups$/.test(sent.url()) && sent.method() === "GET",
	);
	await proveStepUp(page, app);

	await expect(toast(page, "Backup key replaced")).toBeVisible();
	expect(staleStatus).toBe(401);
	await expect(page).toHaveURL(/\/admin\/backups$/);
	await expect(page.getByTestId("backup-key-recipient")).toHaveText(
		OFFSITE_KEY.recipient,
	);
});
