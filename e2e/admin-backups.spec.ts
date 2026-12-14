import { expect, type Page, type Request, test } from "@playwright/test";
import {
	BACKUP_CHANNEL_LOCK,
	backupSet,
	hostPull,
	hostReport,
	hostStatus,
	resetBackups,
	setVmListing,
} from "./backup-channel";
import {
	createStudent,
	finishOperation,
	lockSharedState,
	loginAs,
	openAdmin,
	query,
	recordToasts,
	settledAxe,
	studentIn,
	toast,
	WCAG_TAGS,
	WEB_ORIGIN,
} from "./helpers";

/**
 * The admin Backups tab (SPEC.md §20.1, §24.9; ADR 0024, ADR 0040), with the
 * host's side played through the real `backup-channel` pull and report. The
 * channel has one status row and one queue, so these tests run in order.
 */
test.describe.configure({ mode: "serial" });

const OLD = "20260920T023000Z";
const NEW = "20260924T023000Z";
/** The host reports every 30 seconds; the page polls every 5. */
const SOON = { timeout: 15_000 };

async function student(page: Page) {
	const context = await page.context().browser()?.newContext({ baseURL: WEB_ORIGIN });
	if (!context) throw new Error("no browser");
	const made = await createStudent(context);
	await context.close();
	const [row] = await query<{ label: string; incus_instance_name: string }>(
		"select label, incus_instance_name from workspaces where id = $1",
		[made.workspaceId],
	);
	if (!row) throw new Error("no workspace");
	return { ...made, label: row.label, instance: row.incus_instance_name };
}

/** Opens a backup set's row menu and returns its Delete item. */
async function openSetDelete(page: Page, stamp: string) {
	await page.getByTestId(`backup-set-${stamp}`).getByTestId("backup-set-menu").click();
	const item = page.getByTestId("backup-set-delete");
	await expect(item).toBeVisible();
	return item;
}

async function closeSetMenu(page: Page) {
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("backup-set-delete")).toHaveCount(0);
}

/** A set's delete is waiting: its row menu's Delete reads "Deleting…" and does nothing. */
async function expectSetDeleting(page: Page, stamp: string) {
	const item = await openSetDelete(page, stamp);
	await expect(item).toHaveText("Deleting…", SOON);
	await expect(item).toHaveAttribute("aria-disabled", "true");
	await closeSetMenu(page);
}

/** Lets the page render what its last answer changed. */
async function settled(page: Page) {
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))),
	);
}

async function openTab(page: Page) {
	await loginAs(page, "carol");
	await page.goto("/admin/backups");
	await expect(page.getByRole("heading", { name: "Backups", level: 2 })).toBeVisible();
}

let release: (() => Promise<void>) | undefined;

// Other specs hold the backup channel for a whole file, so it is waited for
// here with a budget of its own, as those specs wait for it.
test.beforeAll(async () => {
	test.setTimeout(600_000);
	release = await lockSharedState(BACKUP_CHANNEL_LOCK);
});

test.afterAll(async () => {
	await release?.();
});

test.beforeEach(async () => {
	await resetBackups();
});

test("a site whose host never reported says backups are not connected", async ({
	page,
}) => {
	await openTab(page);
	await expect(page.getByText("Backups are not connected on this site")).toBeVisible();
	await expect(page.getByTestId("backup-run")).toHaveCount(0);
});

test("the status card shows a fresh host, and a stale one turns Back up now off", async ({
	page,
}) => {
	hostReport(
		hostStatus({
			lastRun: {
				startedAt: "2026-09-27T02:30:00.000Z",
				endedAt: "2026-09-27T02:31:00.000Z",
				result: "failed",
			},
			lastFailure: { at: "2026-09-27T02:31:00.000Z", reason: "the pool was busy" },
			keyInstalled: false,
		}),
	);
	await openTab(page);
	await expect(page.getByTestId("backups-host")).toHaveText(/^Reporting/);
	await expect(page.getByTestId("backups-last-run")).toHaveText(/^Failed/);
	await expect(page.getByTestId("backups-last-failure")).toContainText(
		"the pool was busy",
	);
	await expect(page.getByTestId("backups-key")).toHaveText(/^Not installed/);
	await expect(page.getByTestId("backup-run")).not.toHaveAttribute("aria-disabled");

	await query(
		"update backup_status set host_reported_at = now() - interval '10 minutes' where id = 1",
	);
	await expect(page.getByTestId("backups-host-stale")).toContainText(
		"The host has not reported since",
		SOON,
	);
	await expect(page.getByTestId("backup-run")).toHaveAttribute("aria-disabled", "true");
	await expect(page.getByTestId("backup-run-note")).toHaveText(
		"Back up now waits until the host reports again.",
	);
});

test("Back up now goes through the host and the new set appears", async ({ page }) => {
	const ws = await student(page);
	hostReport(hostStatus({ sets: [backupSet(OLD, [ws.instance])] }));
	await openTab(page);
	await page.getByTestId("backup-run").click();
	await expect(toast(page, "Backup requested")).toBeVisible();
	await expect(page.getByTestId("backup-run")).toHaveAttribute("aria-disabled", "true");

	const claimed = hostPull();
	expect(claimed?.kind).toBe("backup");
	hostReport(
		hostStatus({
			running: claimed?.id ?? null,
			sets: [backupSet(OLD, [ws.instance])],
		}),
	);
	await expect(page.getByTestId("backups-running")).toHaveText("Back up now", SOON);

	hostReport(
		hostStatus({
			sets: [backupSet(NEW, [ws.instance]), backupSet(OLD, [ws.instance])],
		}),
		{ id: claimed?.id as string, state: "done", error: null, stamp: NEW },
	);
	await expect(page.getByTestId(`backup-set-${NEW}`)).toBeVisible(SOON);
	await expect(page.getByTestId("backup-request").first()).toContainText("Done");
	await expect(page.getByTestId("backup-run")).not.toHaveAttribute("aria-disabled");
});

test("an old set is deleted by the host; the newest complete set is refused", async ({
	page,
}) => {
	const ws = await student(page);
	hostReport(
		hostStatus({
			sets: [backupSet(NEW, [ws.instance]), backupSet(OLD, [ws.instance])],
		}),
	);
	await openTab(page);

	const newest = page.getByTestId(`backup-set-${NEW}`);
	await expect(newest).toContainText("The newest complete set is always kept.");
	const keptDelete = await openSetDelete(page, NEW);
	await expect(keptDelete).toHaveAttribute("aria-disabled", "true");
	await keptDelete.click({ force: true });
	await expect(page.getByTestId("backup-delete-dialog")).toHaveCount(0);
	// A Delete that can act wears the danger colour; one that cannot does not.
	const keptColour = await keptDelete.evaluate((item) => getComputedStyle(item).color);
	await closeSetMenu(page);
	const liveDelete = await openSetDelete(page, OLD);
	const looks = await liveDelete.evaluate((item) => {
		const danger = document.createElement("span");
		danger.style.color = "var(--status-danger)";
		item.append(danger);
		const red = getComputedStyle(danger).color;
		danger.remove();
		return { red, text: getComputedStyle(item).color };
	});
	expect(looks.text).toBe(looks.red);
	expect(keptColour).not.toBe(looks.red);
	await closeSetMenu(page);
	// The API refuses it too, whatever the page shows.
	const refused = await page.request.delete(`/admin/backups/sets/${NEW}`, {
		headers: { origin: WEB_ORIGIN },
	});
	expect(refused.status()).toBe(409);
	expect((await refused.json()).code).toBe("BACKUP_NEWEST_SET");

	await (await openSetDelete(page, OLD)).click();
	const dialog = page.getByTestId("backup-delete-dialog");
	await expect(dialog).toContainText("Workspaces can no longer be restored from it.");
	await dialog.getByTestId("dialog-confirm").click();
	await expect(toast(page, "Delete requested")).toBeVisible();
	// Focus returns to the row's menu, which stays mounted while the host works.
	const oldMenu = page.getByTestId(`backup-set-${OLD}`).getByTestId("backup-set-menu");
	await expect(oldMenu).toBeFocused();
	await expect(
		page.getByTestId(`backup-set-${OLD}`).getByRole("checkbox"),
	).toHaveAttribute("aria-disabled", "true", SOON);
	const deleting = await openSetDelete(page, OLD);
	await expect(deleting).toHaveText("Deleting…");
	await expect(deleting).toHaveAttribute("aria-disabled", "true");
	await closeSetMenu(page);
	await expect(oldMenu).toBeFocused();

	const claimed = hostPull();
	expect(claimed).toMatchObject({ kind: "delete_set", args: { stamp: OLD } });
	hostReport(hostStatus({ sets: [backupSet(NEW, [ws.instance])] }), {
		id: claimed?.id as string,
		state: "done",
		error: null,
		stamp: null,
	});
	await expect(page.getByTestId(`backup-set-${OLD}`)).toHaveCount(0, SOON);
	// The row took the focused button with it, so focus lands on the list heading.
	await expect(page.getByRole("heading", { name: "Backup sets" })).toBeFocused();
});

test("sets the host's retention floor keeps cannot be ticked or deleted, and say why", async ({
	page,
}) => {
	const ws = await student(page);
	const OLDER = "20260915T023000Z";
	const OLDEST = "20260910T023000Z";
	const BROKEN = "20260925T023000Z";
	const ASKED = "20260926T023000Z";
	hostReport(
		hostStatus({
			sets: [
				backupSet(ASKED, [ws.instance], { requested: true }),
				backupSet(BROKEN, [ws.instance], {
					complete: false,
					failedVolumes: ["v-home"],
				}),
				backupSet(NEW, [ws.instance]),
				backupSet(OLD, [ws.instance]),
				backupSet(OLDER, [ws.instance]),
				backupSet(OLDEST, [ws.instance]),
			],
			floor: { keepComplete: 3 },
		}),
	);
	await openTab(page);

	const reason = "Kept by the server: the newest 3 nightly sets";
	for (const stamp of [NEW, OLD, OLDER]) {
		const row = page.getByTestId(`backup-set-${stamp}`);
		await expect(row).toContainText(`${reason}.`);
		const box = row.getByRole("checkbox");
		await expect(box).toHaveAttribute("aria-disabled", "true");
		await expect(box).toHaveAccessibleDescription(reason);
		const remove = await openSetDelete(page, stamp);
		await expect(remove).toHaveAttribute("aria-disabled", "true");
		await expect(remove).toHaveAccessibleName(`Delete set… ${reason}.`);
		if (stamp === OLDER) {
			await remove.click({ force: true });
			await expect(page.getByTestId("backup-delete-dialog")).toHaveCount(0);
		}
		await closeSetMenu(page);
	}

	// Neither the requested set nor the incomplete one counts toward the
	// three, so both can go, and the oldest is past them.
	const asked = page.getByTestId(`backup-set-${ASKED}`);
	await expect(asked).not.toContainText("Kept by the server");
	await expect(await openSetDelete(page, ASKED)).not.toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await closeSetMenu(page);
	await page.getByRole("checkbox", { name: "Select all backup sets" }).check();
	for (const stamp of [ASKED, BROKEN, OLDEST]) {
		await expect(
			page.getByTestId(`backup-set-${stamp}`).getByRole("checkbox"),
		).toBeChecked();
	}
	for (const stamp of [NEW, OLD, OLDER]) {
		await expect(
			page.getByTestId(`backup-set-${stamp}`).getByRole("checkbox"),
		).not.toBeChecked();
	}
	await expect(page.getByTestId("backup-selected-count")).toHaveText("3 selected");
});

test("the status card shows the sets the server keeps, read-only, and where to change them", async ({
	page,
}) => {
	hostReport(
		hostStatus({
			sets: [backupSet(NEW, []), backupSet(OLD, [])],
			floor: { keepComplete: 3, keep: 30 },
		}),
	);
	await openTab(page);
	const row = page.getByTestId("backups-keep");
	await expect(row).toHaveText(
		/^The newest 30 complete sets(\. To change it, run sudo dpkg-reconfigure portikus on this server\.|, as set on the backup host\.)$/,
	);
	await expect(row.getByRole("button")).toHaveCount(0);
	await expect(row.getByRole("textbox")).toHaveCount(0);
	await expect(page.getByTestId("backups-status")).toContainText("Sets kept");
	const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
	expect(results.violations).toEqual([]);

	// An older host reports no such number, so the card has no such row.
	hostReport(hostStatus({ sets: [backupSet(NEW, [])], floor: { keepComplete: 3 } }));
	await expect(row).toHaveCount(0, SOON);
});

test("an older host that reports no floor keeps only the newest complete set marked", async ({
	page,
}) => {
	const ws = await student(page);
	const OLDER = "20260915T023000Z";
	hostReport(
		hostStatus({
			sets: [
				backupSet(NEW, [ws.instance]),
				backupSet(OLD, [ws.instance]),
				backupSet(OLDER, [ws.instance]),
			],
		}),
	);
	await openTab(page);
	await expect(
		page.getByTestId(`backup-set-${NEW}`).getByRole("checkbox"),
	).toHaveAccessibleDescription("The newest complete set is always kept");
	for (const stamp of [OLD, OLDER]) {
		const row = page.getByTestId(`backup-set-${stamp}`);
		await expect(row.getByRole("checkbox")).not.toHaveAttribute(
			"aria-disabled",
			"true",
		);
		await expect(row).not.toContainText("Kept by the server");
	}
});

test("with no complete nightly set, the newest complete set is kept even if requested", async ({
	page,
}) => {
	const ws = await student(page);
	const BROKEN = "20260925T023000Z";
	hostReport(
		hostStatus({
			sets: [
				backupSet(BROKEN, [ws.instance], {
					complete: false,
					failedVolumes: ["v-home"],
				}),
				backupSet(NEW, [ws.instance], { requested: true }),
				backupSet(OLD, [ws.instance], { requested: true }),
			],
			floor: { keepComplete: 3 },
		}),
	);
	await openTab(page);
	const kept = page.getByTestId(`backup-set-${NEW}`);
	await expect(kept.getByRole("checkbox")).toHaveAccessibleDescription(
		"The newest complete set is always kept",
	);
	await expect(await openSetDelete(page, NEW)).toHaveAttribute("aria-disabled", "true");
	await closeSetMenu(page);
	await expect(
		page.getByTestId(`backup-set-${OLD}`).getByRole("checkbox"),
	).not.toHaveAttribute("aria-disabled", "true");
});

test("empty lists are one line each, and Clean up stays closed until there is something to delete", async ({
	page,
}) => {
	hostReport(hostStatus({}));
	await page.setViewportSize({ width: 1440, height: 900 });
	await openTab(page);
	await expect(page.getByTestId("backups-status")).toBeVisible();
	// No table is drawn just for its headers.
	await expect(page.getByText("No backup sets yet.")).toBeVisible();
	await expect(page.getByText("No workspaces restored recently.")).toBeVisible();
	await expect(page.getByRole("table")).toHaveCount(0);

	// With no requests, Restores and Recent requests share one Activity card.
	const activity = page.getByTestId("backups-activity");
	await expect(activity.getByRole("heading", { level: 3 })).toHaveText("Activity");
	await expect(activity.getByRole("heading", { level: 4 })).toHaveText([
		"Restores",
		"Recent requests",
	]);
	await expect(page.getByTestId("backups-restores")).toHaveCount(0);

	// The Clean up count sits on the heading's baseline, with no colon.
	const summary = page.getByTestId("backups-cleanup-summary");
	const heading = summary.getByRole("heading", { level: 3 });
	await expect(heading).toHaveText("Clean up");
	await expect(summary).not.toContainText(":");
	// An empty inline-block's bottom edge is the text baseline of its parent.
	const baseline = (testId: string) =>
		page.getByTestId(testId).evaluate((el) => {
			const probe = document.createElement("span");
			probe.style.display = "inline-block";
			const target = el.matches("summary") ? el.querySelector("h3") : el;
			target?.append(probe);
			const bottom = probe.getBoundingClientRect().bottom;
			probe.remove();
			return Math.round(bottom);
		});
	expect(await baseline("backups-cleanup-count")).toBe(
		await baseline("backups-cleanup-summary"),
	);
	await expect(page.getByText("No pre-change dumps.")).toBeHidden();
	await summary.click();
	await expect(page.getByText("No pre-change dumps.")).toBeVisible();

	// At this width the status facts sit beside the nights strip, not under it.
	const nights = await page.getByTestId("backups-nights").boundingBox();
	const host = await page.getByTestId("backups-host").boundingBox();
	expect(host?.y).toBeLessThan((nights?.y ?? 0) + (nights?.height ?? 0));
	expect(host?.x).toBeGreaterThan((nights?.x ?? 0) + (nights?.width ?? 0));
});

test("a set the host could not verify is marked and cannot be restored", async ({
	page,
}) => {
	const instance = `ws-${"a".repeat(24)}`;
	hostReport(
		hostStatus({
			sets: [
				backupSet(NEW, [instance], { verified: false }),
				backupSet(OLD, [instance], { verified: true }),
			],
		}),
	);
	await openTab(page);
	const forged = page.getByTestId(`backup-set-${NEW}`);
	await expect(forged).toContainText(
		"Not verified. This server's key did not make this set, so it cannot be restored.",
	);
	const restore = forged.getByTestId("backup-set-restore");
	await expect(restore).toHaveAttribute("aria-disabled", "true");
	await expect(restore).toHaveAccessibleDescription(/cannot be restored/);
	await restore.dispatchEvent("click");
	await expect(page.getByTestId("backup-restore-dialog")).toHaveCount(0);
	const genuine = page.getByTestId(`backup-set-${OLD}`);
	await expect(genuine).not.toContainText("Not verified");
	await expect(genuine.getByTestId("backup-set-restore")).not.toHaveAttribute(
		"aria-disabled",
	);
});

test("a refusal from the host is shown with its reason", async ({ page }) => {
	hostReport(
		hostStatus({
			dumps: [
				{
					file: "portikus-pre-upgrade.dump",
					sizeBytes: 4096,
					modifiedAt: "2026-09-26T09:00:00.000Z",
				},
			],
		}),
	);
	await openTab(page);
	await page.getByTestId("backup-dump-delete").click();
	await page.getByTestId("backup-delete-dialog").getByTestId("dialog-confirm").click();
	await expect(page.getByTestId("backup-dump")).toContainText("Deleting…");

	const claimed = hostPull();
	expect(claimed).toMatchObject({
		kind: "delete_dump",
		args: { file: "portikus-pre-upgrade.dump" },
	});
	hostReport(hostStatus({ dumps: [] }), {
		id: claimed?.id as string,
		state: "failed",
		error: "refused by the host: no such dump",
		stamp: null,
	});
	await expect(page.getByTestId("backup-requests")).toContainText(
		"refused by the host: no such dump",
		SOON,
	);
	await expect(page.getByText("No pre-change dumps.")).toBeVisible();
});

test("restore into a side copy, then replace home with a typed confirmation", async ({
	page,
}) => {
	// The page's clock runs on its own until the end, where it moves one poll ahead.
	await page.clock.install();
	const ws = await student(page);
	// Its own name, so the end toast is told apart from other tests' toasts.
	const name = `Replace ${ws.userId.slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [ws.userId, name]);
	const stopped = await student(page);
	await query("update workspaces set state = 'stopped' where id = $1", [
		stopped.workspaceId,
	]);
	hostReport(hostStatus({ sets: [backupSet(NEW, [ws.instance, stopped.instance])] }));
	await openTab(page);

	await page.getByTestId(`backup-set-${NEW}`).getByTestId("backup-set-restore").click();
	const dialog = page.getByTestId("backup-restore-dialog");
	await expect(dialog.getByTestId("backup-restore-folder")).toHaveText(
		"~/restored-2026-09-24-0230",
	);
	await dialog.getByLabel("Workspace").click();
	await page
		.getByRole("option", { name: `E2E Student (${stopped.label}), stopped` })
		.click();
	await expect(dialog.locator("#backup-restore-stopped")).toContainText(
		"Start this workspace first.",
	);
	// The always-mounted status region carries the same words for screen readers.
	await expect(
		dialog.getByRole("status").filter({ hasText: "Start this workspace first." }),
	).toHaveCount(1);
	await expect(dialog.getByTestId("backup-restore-confirm")).toHaveAttribute(
		"aria-disabled",
		"true",
	);

	await dialog.getByLabel("Workspace").click();
	await page.getByRole("option", { name: `${name} (${ws.label})` }).click();
	await dialog.getByTestId("backup-restore-confirm").click();
	await expect(toast(page, "Restore requested")).toBeVisible();
	await expect(dialog).toHaveCount(0);
	const copy = page.getByTestId("backup-copy");
	await expect(copy).toContainText("Waiting for the host");

	const claimed = hostPull();
	expect(claimed).toMatchObject({
		kind: "restore_copy",
		args: { stamp: NEW, instance: ws.instance, dir: "restored-2026-09-24-0230" },
	});
	await expect(copy).toContainText("Copying", SOON);
	hostReport(hostStatus({ sets: [backupSet(NEW, [ws.instance, stopped.instance])] }), {
		id: claimed?.id as string,
		state: "done",
		error: null,
		stamp: null,
	});
	await expect(copy).toContainText("Copied", SOON);
	const [notice] = await query<{ body: string }>(
		"select body from notifications where user_id = $1",
		[ws.userId],
	);
	expect(notice?.body).toContain("into ~/restored-2026-09-24-0230");

	await copy.getByTestId("backup-copy-replace").click();
	const replace = page.getByTestId("backup-replace-dialog");
	await expect(replace).toContainText(
		"Each active project gets a recovery point first.",
	);
	await expect(replace).toContainText("The current home folder is kept");
	const confirm = replace.getByTestId("dialog-confirm");
	await expect(confirm).toBeDisabled();
	await replace.getByRole("textbox").fill("not-the-label");
	await expect(confirm).toBeDisabled();
	await replace.getByRole("textbox").fill(ws.label);
	await confirm.click();
	await expect(toast(page, "Home replace requested")).toBeVisible();
	const [row] = await query<{ pending_operation: string | null }>(
		"select pending_operation from workspaces where id = $1",
		[ws.workspaceId],
	);
	expect(row?.pending_operation).toBe("replace-home");

	// Staying on the Backups tab, the admin hears how it ended, once.
	const shownToasts = await recordToasts(page);
	await finishOperation(ws.workspaceId, "workspace.home_replaced", true);
	const title = `Home folder replace for ${name} finished`;
	await expect(toast(page, title)).toBeVisible(SOON);
	await expect(page.getByRole("heading", { name: "Backups", level: 2 })).toBeVisible();
	// A later poll or outcome retry brings no second toast. The page's clock
	// moves past both, and the tab is shown again, so the pending list is read
	// once more even when nothing is pending and its poll has stopped. Each
	// audit read they start is waited for, as an end is announced only after one.
	const auditReads = new Set<Request>();
	const started = (req: Request) => {
		if (req.url().includes("/admin/audit")) auditReads.add(req);
	};
	const ended = (req: Request) => auditReads.delete(req);
	page.on("request", started);
	page.on("requestfinished", ended);
	page.on("requestfailed", ended);
	const polled = page.waitForResponse((res) =>
		res.url().includes("/admin/users?pending=1"),
	);
	await page.clock.fastForward(6000);
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
	await polled;
	await settled(page);
	await expect.poll(() => auditReads.size).toBe(0);
	await settled(page);
	expect((await shownToasts()).filter((text) => text.includes(title))).toHaveLength(1);
});

test("pre-change snapshots and kept homes are deleted through the platform", async ({
	page,
}) => {
	const ws = await student(page);
	hostReport(hostStatus({ sets: [backupSet(NEW, [ws.instance])] }));
	await setVmListing({
		snapshots: [
			{
				volume: `${ws.instance}-home`,
				name: "pre-upgrade",
				createdAt: "2026-09-26T09:00:00.000Z",
			},
		],
		keptHomes: [
			{
				volume: `${ws.instance}-home-replaced-1790000000`,
				instance: ws.instance,
				createdAt: "2026-09-25T09:00:00.000Z",
			},
		],
	});
	await openTab(page);

	await page.getByTestId("backup-snapshot-delete").click();
	await page.getByTestId("backup-delete-dialog").getByTestId("dialog-confirm").click();
	await expect(page.getByTestId("backup-snapshot")).toContainText("Deleting…");

	await page.getByTestId("backup-kept-home-delete").click();
	const dialog = page.getByTestId("backup-delete-dialog");
	await expect(dialog).toContainText("Once deleted it cannot be put back.");
	await dialog.getByTestId("dialog-confirm").click();
	await expect(page.getByTestId("backup-kept-home")).toContainText("Deleting…");

	const rows = await query<{ kind: string; args: Record<string, string> }>(
		"select kind, args from backup_requests order by requested_at",
	);
	expect(rows).toEqual([
		{
			kind: "delete_snapshot",
			args: { volume: `${ws.instance}-home`, snapshot: "pre-upgrade" },
		},
		{
			kind: "delete_kept_home",
			args: { volume: `${ws.instance}-home-replaced-1790000000` },
		},
	]);
	// These are VM work for the worker; the host is never handed them.
	expect(hostPull()).toBeNull();
});

test("ticked items across lists go with one confirm, one audited request each; a refused one stays ticked", async ({
	page,
}) => {
	const ws = await student(page);
	const OLDER = "20260915T023000Z";
	const DUMP = "portikus-pre-multi-a.dump";
	const KEPT_DUMP = "portikus-pre-multi-b.dump";
	hostReport(
		hostStatus({
			sets: [
				backupSet(NEW, [ws.instance]),
				backupSet(OLD, [ws.instance]),
				backupSet(OLDER, [ws.instance]),
			],
			dumps: [DUMP, KEPT_DUMP].map((file) => ({
				file,
				sizeBytes: 4096,
				modifiedAt: "2026-09-26T09:00:00.000Z",
			})),
		}),
	);
	const [started] = await query<{ at: string }>("select now()::text as at");
	await openTab(page);

	// The newest complete set cannot be ticked, and says why.
	const newest = page.getByTestId(`backup-set-${NEW}`).getByRole("checkbox");
	await expect(newest).toHaveAttribute("aria-disabled", "true");
	await expect(newest).toHaveAccessibleDescription(
		"The newest complete set is always kept",
	);
	await newest.click({ force: true });
	await expect(newest).not.toBeChecked();

	await page.getByRole("checkbox", { name: "Select all backup sets" }).check();
	await expect(
		page.getByTestId(`backup-set-${OLD}`).getByRole("checkbox"),
	).toBeChecked();
	await expect(
		page.getByTestId(`backup-set-${OLDER}`).getByRole("checkbox"),
	).toBeChecked();
	await expect(newest).not.toBeChecked();
	await page.getByRole("checkbox", { name: `Select ${DUMP}` }).check();
	await expect(page.getByTestId("backup-selected-count")).toHaveText("3 selected");

	// The host refuses the oldest set this once.
	await page.route(`**/admin/backups/sets/${OLDER}`, (route) =>
		route.request().method() === "DELETE"
			? route.fulfill({
					status: 409,
					json: {
						code: "BACKUP_RUNNING",
						message: "A backup is running. Try after it ends.",
					},
				})
			: route.fallback(),
	);
	const deleteSelected = page.getByTestId("backups-dumps-title-delete-selected");
	// The count is the tab's, and the ticks are in two lists, so the label says so.
	await expect(deleteSelected).toHaveText("Delete 3 selected on this tab…");
	await deleteSelected.click();
	const dialog = page.getByTestId("backup-delete-dialog");
	await expect(dialog.getByRole("heading")).toHaveText("Delete 3 items?");
	await expect(dialog).toContainText("2 backup sets and 1 database dump.");
	await expect(dialog).not.toContainText(DUMP);
	await dialog.getByTestId("dialog-confirm").click();

	const failed = dialog.getByRole("alert");
	await expect(failed).toContainText(
		"Delete requested for 1 backup set and 1 database dump. This was not deleted:",
	);
	await expect(failed).toContainText("A backup is running. Try after it ends.");
	await expect(dialog.getByRole("heading")).toHaveText(/^Delete the backup set from /);
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toHaveCount(0);

	// The refused set stays ticked; the requested ones show their delete waiting.
	await expect(
		page.getByTestId(`backup-set-${OLDER}`).getByRole("checkbox"),
	).toBeChecked();
	await expectSetDeleting(page, OLD);
	await expect(
		page.getByTestId(`backup-set-${OLD}`).getByRole("checkbox"),
	).toHaveAttribute("aria-disabled", "true", SOON);
	await expect(page.getByTestId("backup-selected-count")).toHaveText("1 selected");

	// Each item was its own request and its own audit entry (SPEC.md section 24.11).
	const rows = await query<{ kind: string; args: Record<string, string> }>(
		"select kind, args from backup_requests order by requested_at",
	);
	expect(rows).toEqual([
		{ kind: "delete_set", args: { stamp: OLD } },
		{ kind: "delete_dump", args: { file: DUMP } },
	]);
	const audited = await query<{ action: string; target: string }>(
		"select action, target from audit_events where action like 'backup.%_delete_requested' and at >= $1::timestamptz order by id",
		[started?.at],
	);
	expect(audited).toEqual([
		{ action: "backup.set_delete_requested", target: OLD },
		{ action: "backup.dump_delete_requested", target: DUMP },
	]);

	// Once the host can take it, the leftover goes on its own.
	await page.unroute(`**/admin/backups/sets/${OLDER}`);
	const leftover = page.getByTestId("backups-sets-title-delete-selected");
	await expect(leftover).toHaveText("Delete 1 selected…");
	await leftover.click();
	await expect(dialog.getByRole("heading")).toHaveText(/^Delete the backup set from /);
	await dialog.getByTestId("dialog-confirm").click();
	await expect(toast(page, "Delete requested")).toBeVisible();
	await expect(dialog).toHaveCount(0);
	// The button went with the selection, so focus lands on the list heading.
	await expect(page.getByRole("heading", { name: "Backup sets" })).toBeFocused();
	await expect(page.getByTestId("backup-selected-count")).toHaveText("");
	await expectSetDeleting(page, OLDER);
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`with backups not connected, Restore from backup in a panel says only that (${colorScheme})`, async ({
		page,
	}) => {
		const ws = await student(page);
		const [owner] = await query<{ display_name: string }>(
			"select display_name from users where id = $1",
			[ws.userId],
		);
		// No host has reported (the beforeEach reset), so the API sends host: null.
		await page.emulateMedia({ colorScheme });
		await loginAs(page, "carol");
		await page.goto(`/admin/users?user=${ws.userId}`);
		const panel = page.getByTestId("workspace-detail");
		await panel
			.getByRole("button", {
				name: `Restore from backup: ${owner?.display_name}'s workspace`,
			})
			.click({ timeout: 15_000 });
		const dialog = page.getByRole("dialog", { name: "Restore from backup" });
		await expect(dialog.getByTestId("backup-restore-none")).toHaveText(
			"Backups are not connected on this site.",
		);
		await expect(dialog).not.toContainText("No backup set holds this workspace yet.");
		await expect(dialog.getByTestId("backup-restore-folder")).toHaveCount(0);
		await expect(dialog.getByTestId("backup-restore-confirm")).toHaveAttribute(
			"aria-disabled",
			"true",
		);
		const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
	});
}

// The worker does not run here, so the test plays its end of the replace.
for (const { colorScheme, ok } of [
	{ colorScheme: "light", ok: true },
	{ colorScheme: "dark", ok: false },
] as const) {
	test(`a Replace home shows a moving badge on the Users row, then announces how it ended (${colorScheme})`, async ({
		page,
		browser,
	}) => {
		const ws = await studentIn(browser, "Replace");
		await query(
			"update workspaces set pending_operation = 'replace-home' where id = $1",
			[ws.workspaceId],
		);
		await page.emulateMedia({ colorScheme });
		await openAdmin(page);
		await page.getByTestId("admin-filter-text").fill(ws.name);
		const row = page.getByTestId(`account-row-${ws.userId}`);
		await expect(row.getByText("Replacing home folder…")).toBeVisible();
		await expect(row.locator(".pk-spin")).toHaveCount(1);
		const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

		await finishOperation(
			ws.workspaceId,
			ok ? "workspace.home_replaced" : "workspace.home_replace_failed",
			ok,
		);
		const end = toast(
			page,
			`Home folder replace for ${ws.name} ${ok ? "finished" : "failed"}`,
		);
		await expect(end).toBeVisible(SOON);
		await expect(end.getByRole(ok ? "status" : "alert")).toHaveCount(1);
		if (!ok) {
			// The worker's reason, as it wrote it, then what to do next.
			await expect(end).toContainText(
				"The host could not import the home: no space left. Look for the error in the Logs tab, then try again from the Backups tab.",
			);
		}
		await expect(row.getByText("Replacing home folder…")).toHaveCount(0, SOON);
	});
}
