import { expect, type Page, test } from "@playwright/test";
import type { HostOffsiteStatus } from "../packages/contracts/src/backups";
import {
	BACKUP_CHANNEL_LOCK,
	hostReport,
	hostStatus,
	resetBackups,
} from "./backup-channel";
import {
	expectNoViolations,
	expectReflowAt320,
	lockSharedState,
	loginAs,
	openToggletip,
} from "./helpers";

/**
 * The off-site copy's status on the Backups tab (SPEC.md §24.9, ADR 0050):
 * read-only, reported by the host through the real `backup-channel report`
 * like the rest of the tab, in each state and both themes (SPEC.md §25.8).
 * The channel has one status row, so each test holds its lock.
 */
const SET = "20260927T023000Z";
const PUSH = {
	finishedAt: "2026-09-27T03:05:00+00:00",
	newestSet: SET,
	host: "backup.example.org",
};

let release: (() => Promise<void>) | undefined;

// Each test holds the channel only while it runs, as other specs share it.
test.beforeEach(async () => {
	// Waiting for another spec to let go of the channel counts against the test.
	test.setTimeout(600_000);
	release = await lockSharedState(BACKUP_CHANNEL_LOCK);
	await resetBackups();
});

test.afterEach(async () => {
	await resetBackups();
	await release?.();
	release = undefined;
});

async function openWith(
	page: Page,
	offsite: HostOffsiteStatus | undefined,
	colorScheme: "light" | "dark",
) {
	hostReport(hostStatus(offsite ? { offsite } : {}));
	await page.emulateMedia({ colorScheme });
	await loginAs(page, "carol");
	await page.goto("/admin/backups");
	await expect(page.getByTestId("backups-status")).toBeVisible();
}

/** Nothing in the row can change the setup: its only control is the help button. */
async function expectReadOnly(page: Page) {
	const row = page.getByTestId("backups-offsite");
	await expect(row.getByRole("button")).toHaveCount(0);
	await expect(row.getByRole("link")).toHaveCount(0);
	await expect(row.getByRole("textbox")).toHaveCount(0);
}

const STATES: {
	name: string;
	offsite: HostOffsiteStatus;
	expected: RegExp[];
	absent: RegExp[];
}[] = [
	{
		name: "not set up",
		offsite: { setUp: false, lastPush: null },
		expected: [/^Not set up\./, /Backups: copying them off the server/],
		absent: [/succeeded|failed|journalctl/],
	},
	{
		name: "last push succeeded",
		offsite: { setUp: true, lastPush: { result: "success", ...PUSH } },
		expected: [
			/^Last copy succeeded to backup\.example\.org, .*2026/,
			/Newest set sent: .*2026/,
		],
		absent: [/failed|journalctl|Not set up/],
	},
	{
		name: "last push failed",
		offsite: { setUp: true, lastPush: { result: "failed", ...PUSH } },
		expected: [
			/^Last copy failed to backup\.example\.org, .*2026/,
			/journal: journalctl -u portikus-backup-offsite$/,
		],
		absent: [/succeeded|Not set up/],
	},
];

for (const colorScheme of ["light", "dark"] as const) {
	for (const state of STATES) {
		test(`the off-site copy shows ${state.name}, read-only and accessible (${colorScheme})`, async ({
			page,
		}) => {
			await openWith(page, state.offsite, colorScheme);
			const row = page.getByTestId("backups-offsite");
			for (const text of state.expected) await expect(row).toHaveText(text);
			for (const text of state.absent) await expect(row).not.toHaveText(text);
			await expectReadOnly(page);
			await expectNoViolations(page);

			// The help opens and closes from the keyboard, back onto its button.
			const tip = page.getByRole("button", { name: "About the off-site copy" });
			await tip.focus();
			await page.keyboard.press("Enter");
			await expect(openToggletip(page)).toContainText(
				"nothing on this page changes it",
			);
			await expectNoViolations(page);
			await page.keyboard.press("Escape");
			await expect(openToggletip(page)).toHaveCount(0);
			await expect(tip).toBeFocused();

			// The long journal command wraps instead of scrolling the page sideways.
			await expectReflowAt320(page);
		});
	}
}

test("set up with no copy sent yet says so", async ({ page }) => {
	await openWith(page, { setUp: true, lastPush: null }, "light");
	await expect(page.getByTestId("backups-offsite")).toHaveText(
		"Set up; no copy sent yet.",
	);
	await expectReadOnly(page);
});

test("a failed push without a host or set still says where to look", async ({
	page,
}) => {
	await openWith(
		page,
		{
			setUp: true,
			lastPush: {
				result: "failed",
				finishedAt: PUSH.finishedAt,
				newestSet: null,
				host: null,
			},
		},
		"dark",
	);
	await expect(page.getByTestId("backups-offsite")).toHaveText(
		/^Last copy failed, .*journalctl -u portikus-backup-offsite$/,
	);
});

test("a host that reports no off-site part shows no off-site row", async ({ page }) => {
	await openWith(page, undefined, "light");
	await expect(page.getByTestId("backups-key")).toBeVisible();
	await expect(page.getByTestId("backups-offsite")).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "About the off-site copy" }),
	).toHaveCount(0);
});
