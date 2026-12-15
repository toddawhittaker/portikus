import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
	createStudent,
	expectNoViolations,
	holdSharedState,
	loginAs,
	query,
	routeApi,
	SETTINGS_ROW_LOCK,
	WEB_ORIGIN,
} from "./helpers";
import {
	IMAGE_JOBS_DIR,
	IMAGE_STORE_LOCK,
	IMAGES_DIR,
	putCodingAgents,
	putImage,
	resetImageStore,
	setAliases,
	takeRequest,
	writeLog,
	writeStatus,
} from "./image-jobs";

/**
 * The Workspace image section (docs/SPEC.md section 22.4;
 * ADR 0030). The tests play the root job against a fake job directory:
 * they take each request file the API writes and answer with the status,
 * log, manifest and health the real job would write.
 */

// One job directory for the whole file, so the tests run in order, and a
// repeat of the file on another worker waits for this one.
test.describe.configure({ mode: "serial" });

let releaseStore: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
	releaseStore = await holdSharedState(IMAGE_STORE_LOCK);
});

test.afterAll(async () => {
	await releaseStore?.();
});

const OLD = "2026.09.8";
const CURRENT = "2026.09.9";
const NEWEST = "2026.09.10";
const BROKEN = "2026.09.9-local.202609271200";

function fingerprint(): string {
	return crypto.randomUUID().replace(/-/g, "").repeat(2);
}

let fpCurrent: string;
let fpOld: string;

test.beforeEach(async () => {
	fpCurrent = fingerprint();
	fpOld = fingerprint();
	await resetImageStore();
	await putImage({ version: OLD, fingerprint: fpOld, health: "passed" });
	await putImage({ version: CURRENT, fingerprint: fpCurrent, health: "passed" });
	await setAliases(CURRENT, OLD);
});

async function open(page: Page) {
	await loginAs(page, "carol");
	await page.goto("/admin/image");
	await expect(
		page.getByRole("heading", { level: 2, name: "Workspace image", exact: true }),
	).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId("image-default")).toHaveText(CURRENT);
}

function confirmDialog(page: Page) {
	return page.getByTestId("image-confirm");
}

async function requestFiles(): Promise<string[]> {
	return (await readdir(IMAGE_JOBS_DIR)).filter((n) => n.startsWith("request-"));
}

test("update to the latest published image: progress, log, diff, then Make default", async ({
	page,
}) => {
	await open(page);
	await page.getByRole("button", { name: "Update to latest published" }).click();
	await confirmDialog(page).getByRole("button", { name: "Update" }).click();

	const { id, request } = await takeRequest();
	expect(request).toEqual({ kind: "fetch" });
	await writeStatus(id, "fetch", "running", "Downloading", null);
	await writeLog(id, ["fetching image-2026.09.10"]);

	const job = page.getByTestId("image-job");
	await expect(job.getByTestId("image-job-state")).toContainText("Downloading");
	await expect(job.getByTestId("image-job-log")).toContainText(
		"fetching image-2026.09.10",
	);
	// While it runs, nothing else can be asked for.
	await expect(
		page.getByRole("button", { name: "Rebuild with latest packages" }),
	).toHaveAttribute("aria-disabled", "true");

	// The page polls every two seconds: a new step and line arrive without a reload.
	await writeStatus(id, "fetch", "running", "Checking health", NEWEST);
	await writeLog(id, [
		"fetching image-2026.09.10",
		"signature good",
		"starting imgcheck-1",
	]);
	await expect(job.getByTestId("image-job-state")).toContainText("Checking health", {
		timeout: 5_000,
	});
	await expect(job.getByTestId("image-job-log")).toContainText("starting imgcheck-1");

	await putImage({
		version: NEWEST,
		fingerprint: fingerprint(),
		health: "passed",
		nodeVersion: "v24.9.0",
		packages: { curl: "8.14.1-3", git: "1:2.47.3-0", zsh: "5.9-8" },
	});
	await writeStatus(id, "fetch", "succeeded", "Done", NEWEST);

	const result = page.getByTestId("image-job-result");
	await expect(result).toBeVisible({ timeout: 5_000 });
	await expect(result.getByTestId("image-diff-tools")).toContainText(
		"v24.8.0 to v24.9.0",
	);
	await expect(result.getByTestId("image-diff-packages")).toContainText(
		"Added zsh 5.9-8",
	);
	await expect(result.getByTestId("image-diff-packages")).toContainText(
		"Changed curl: 8.14.1-2 to 8.14.1-3",
	);

	await result.getByRole("button", { name: `Make default: ${NEWEST}` }).click();
	await expect(confirmDialog(page)).toContainText(`Make ${NEWEST} the default image?`);
	await confirmDialog(page).getByRole("button", { name: "Make default" }).click();
	const activate = await takeRequest();
	expect(activate.request).toEqual({ kind: "activate", version: NEWEST });
	// The pressed button is gone, so focus lands on the job heading, not the page body.
	await expect(page.locator("#image-job-title")).toBeFocused();

	// The root job moves the aliases; the page follows.
	await setAliases(NEWEST, CURRENT);
	await writeStatus(activate.id, "activate", "succeeded", "Done", NEWEST);
	await expect(page.getByTestId("image-default")).toHaveText(NEWEST, {
		timeout: 5_000,
	});
	await expect(page.getByTestId("image-previous")).toHaveText(CURRENT);
});

test("the job log is polled every two seconds while the job runs", async ({ page }) => {
	await open(page);
	await page.getByRole("button", { name: "Update to latest published" }).click();
	await confirmDialog(page).getByRole("button", { name: "Update" }).click();
	const { id } = await takeRequest();
	await writeStatus(id, "fetch", "running", "Downloading", null);

	const times: number[] = [];
	page.on("request", (req) => {
		if (req.url().includes(`/admin/image/jobs/${id}`)) times.push(Date.now());
	});
	await expect.poll(() => times.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
	const gaps = times.slice(1).map((t, i) => t - (times[i] ?? t));
	for (const gap of gaps) {
		expect(gap).toBeGreaterThan(1_500);
		expect(gap).toBeLessThan(3_500);
	}

	// Once it finishes, the polling stops.
	await writeStatus(
		id,
		"fetch",
		"failed",
		"Failed",
		null,
		"The signature did not verify.",
	);
	await expect(page.getByTestId("image-job-message")).toHaveText(
		"The signature did not verify.",
		{ timeout: 5_000 },
	);
	const settled = times.length;
	// Real time on purpose: that the polling stops is what is under test, and
	// 4.5 s is past two of its 2.5 s intervals.
	await page.waitForTimeout(4_500);
	expect(times.length).toBeLessThanOrEqual(settled + 1);
});

test("rebuild asks for Node and Python, then confirms", async ({ page }) => {
	await open(page);
	await page.getByRole("button", { name: "Rebuild with latest packages" }).click();
	const dialog = page.getByTestId("image-rebuild-dialog");
	await expect(dialog).toBeVisible();
	await dialog.getByLabel("Node").click();
	await page.getByRole("option", { name: "Node 26" }).click();
	await dialog.getByLabel("Python").click();
	await page.getByRole("option", { name: "Debian's plus Python 3.14 from uv" }).click();
	await dialog.getByRole("button", { name: "Rebuild" }).click();
	await expect(dialog).toHaveCount(0);

	const { id, request } = await takeRequest();
	expect(request).toEqual({ kind: "build", node: "26", python: "uv-3.14" });
	await writeStatus(id, "build", "running", "Building with distrobuilder", null);
	await expect(page.getByTestId("image-job-kind")).toHaveText(
		"Rebuild with latest packages: Node 26, Debian's plus Python 3.14 from uv",
		{ timeout: 5_000 },
	);
	await expect(page.getByTestId("image-job-state")).toContainText(
		"Building with distrobuilder",
	);
});

test("an image that failed its health check cannot be made default", async ({
	page,
}) => {
	await putImage({ version: BROKEN, fingerprint: fingerprint(), health: "failed" });
	await open(page);
	const row = page.getByTestId(`image-row-${BROKEN}`);
	await expect(row.getByTestId(`image-health-${BROKEN}`)).toHaveText("Failed");
	const make = row.getByRole("button", { name: `Make default: ${BROKEN}` });
	await expect(make).toHaveAttribute("aria-disabled", "true");
	await expect(make).toHaveAccessibleDescription("This image failed its health check.");
	// aria-disabled keeps it focusable; a forced click must still do nothing.
	await make.click({ force: true });
	await expect(confirmDialog(page)).toHaveCount(0);
	expect(await requestFiles()).toEqual([]);

	// Asking the API directly is refused too.
	const res = await page.request.post("/admin/image/jobs", {
		headers: { origin: WEB_ORIGIN },
		data: { kind: "activate", version: BROKEN },
	});
	expect(res.status()).toBe(409);
	expect((await res.json()).code).toBe("IMAGE_NOT_HEALTHY");
	expect(await requestFiles()).toEqual([]);
});

test("roll back swaps the default and the previous image", async ({ page }) => {
	await open(page);
	await page.getByRole("button", { name: "Roll back" }).click();
	await expect(confirmDialog(page)).toContainText(`Roll back to ${OLD}?`);
	await confirmDialog(page).getByRole("button", { name: "Roll back" }).click();
	const { id, request } = await takeRequest();
	expect(request).toEqual({ kind: "rollback" });
	await setAliases(OLD, CURRENT);
	await writeStatus(id, "rollback", "succeeded", "Done", OLD);
	await expect(page.getByTestId("image-default")).toHaveText(OLD, { timeout: 5_000 });
	await expect(page.getByTestId("image-previous")).toHaveText(CURRENT);
});

test("a request refused before its kind was known shows as refused", async ({
	page,
}) => {
	const id = crypto.randomUUID();
	await mkdir(join(IMAGE_JOBS_DIR, id), { recursive: true });
	await writeStatus(id, null, "refused", "Refused", null, "unknown kind");
	await open(page);
	const job = page.getByTestId("image-job");
	await expect(job.getByTestId("image-job-kind")).toHaveText("Unknown request");
	await expect(job.getByTestId("image-job-state")).toContainText("Refused");
	await expect(job.getByTestId("image-job-message")).toHaveText("unknown kind");
});

test("shows how many workspaces run each image version", async ({ page, browser }) => {
	const context = await browser.newContext();
	const a = await createStudent(context);
	const b = await createStudent(context);
	const c = await createStudent(context);
	await context.close();
	await query("update workspaces set image_version = $1 where id = any($2)", [
		fpCurrent,
		[a.workspaceId, b.workspaceId],
	]);
	await query("update workspaces set image_version = $1 where id = $2", [
		fpOld,
		c.workspaceId,
	]);
	await open(page);
	await expect(page.getByTestId(`image-workspaces-${CURRENT}`)).toHaveText("2");
	await expect(page.getByTestId(`image-workspaces-${OLD}`)).toHaveText("1");
	await expect(page.getByTestId("image-default-workspaces")).toHaveText("2");
});

test("delete an old image: the confirmation counts its workspaces, then it is gone", async ({
	page,
	browser,
}) => {
	const fpNewest = fingerprint();
	await putImage({ version: NEWEST, fingerprint: fpNewest, health: "passed" });
	const context = await browser.newContext();
	const a = await createStudent(context);
	const b = await createStudent(context);
	await context.close();
	await query("update workspaces set image_version = $1 where id = any($2)", [
		fpNewest,
		[a.workspaceId, b.workspaceId],
	]);
	await open(page);
	await page.getByRole("button", { name: `Delete: ${NEWEST}` }).click();
	await expect(confirmDialog(page)).toContainText(`Delete image ${NEWEST}?`);
	await expect(confirmDialog(page)).toContainText(
		"2 workspaces were made from this image. They keep working",
	);
	await confirmDialog(page).getByRole("button", { name: "Delete image" }).click();

	const { id, request } = await takeRequest();
	expect(request).toEqual({ kind: "delete", version: NEWEST });
	await writeStatus(id, "delete", "running", "Deleting the image", NEWEST);
	const job = page.getByTestId("image-job");
	await expect(job.getByTestId("image-job-kind")).toHaveText(`Delete ${NEWEST}`);
	await expect(job.getByTestId("image-job-state")).toContainText("Deleting the image");
	// The root job removes the store directory, as the real one does.
	await rm(join(IMAGES_DIR, NEWEST), { recursive: true });
	await writeStatus(
		id,
		"delete",
		"succeeded",
		"Done",
		NEWEST,
		`Deleted image ${NEWEST}.`,
	);
	await expect(page.getByTestId(`image-row-${NEWEST}`)).toHaveCount(0, {
		timeout: 5_000,
	});
	const audits = await query<{ metadata: unknown }>(
		"select metadata from audit_events where action = 'image.job_requested' and target = $1",
		[id],
	);
	expect(audits.map((r) => r.metadata)).toEqual([{ kind: "delete", version: NEWEST }]);
});

test("the default and the previous image cannot be deleted, in the page or the API", async ({
	page,
}) => {
	await open(page);
	for (const [version, reason] of [
		[CURRENT, "The default image is never deleted."],
		[OLD, "Kept so you can roll back."],
	] as const) {
		const button = page.getByRole("button", { name: `Delete: ${version}` });
		await expect(button).toHaveAttribute("aria-disabled", "true");
		await expect(button).toHaveAccessibleDescription(reason);
		await button.click({ force: true });
		await expect(confirmDialog(page)).toHaveCount(0);
		const res = await page.request.post("/admin/image/jobs", {
			headers: { origin: WEB_ORIGIN },
			data: { kind: "delete", version },
		});
		expect(res.status()).toBe(409);
		expect((await res.json()).code).toBe("IMAGE_IN_USE");
	}
	expect(await requestFiles()).toEqual([]);
});

test("shows each image's compressed size and the main disk's free space", async ({
	page,
}) => {
	await putImage({
		version: CURRENT,
		fingerprint: fpCurrent,
		health: "passed",
		sizeBytes: 880803840,
	});
	await open(page);
	await expect(page.getByTestId(`image-size-${CURRENT}`)).toHaveText("840 MB");
	// A dash on screen, read out as "Not measured yet".
	await expect(page.getByTestId(`image-size-${OLD}`)).toHaveText("—Not measured yet");
	const disk = page.getByRole("meter", { name: "Main disk space" });
	await expect(disk).toHaveAttribute(
		"aria-valuetext",
		/^[0-9.]+ [KMGT]?B of [0-9.]+ [KMGT]?B used, [0-9.]+ [KMGT]?B free(, nearly full)?$/,
	);
	await expect(page.getByTestId("image-disk-free")).toContainText(" free");
	// The row label and the meter's name are the same words.
	await expect(
		page.getByRole("term").filter({ hasText: /^Main disk space$/ }),
	).toBeVisible();
});

test("a second request while one waits is refused", async ({ page }) => {
	await open(page);
	const first = await page.request.post("/admin/image/jobs", {
		headers: { origin: WEB_ORIGIN },
		data: { kind: "fetch" },
	});
	expect(first.status()).toBe(202);
	const second = await page.request.post("/admin/image/jobs", {
		headers: { origin: WEB_ORIGIN },
		data: { kind: "rollback" },
	});
	expect(second.status()).toBe(409);
	expect((await second.json()).code).toBe("IMAGE_JOB_BUSY");
	expect(await requestFiles()).toHaveLength(1);
	await page.reload();
	await expect(page.getByTestId("image-job-state")).toContainText("Waiting to start", {
		timeout: 15_000,
	});
	await expect(page.getByRole("button", { name: "Roll back" })).toHaveAttribute(
		"aria-disabled",
		"true",
	);
});

/** A status file with chosen times, for a job that started long ago. */
async function putOldStatus(
	id: string,
	state: "running" | "succeeded",
	startedAgoMs: number,
): Promise<void> {
	await mkdir(join(IMAGE_JOBS_DIR, id), { recursive: true });
	const at = (ms: number) => new Date(Date.now() - ms).toISOString();
	await writeFile(
		join(IMAGE_JOBS_DIR, id, "status.json"),
		JSON.stringify({
			id,
			kind: "fetch",
			state,
			step: state === "running" ? "Downloading" : "Done",
			version: null,
			message: null,
			startedAt: at(startedAgoMs),
			finishedAt: state === "running" ? null : at(startedAgoMs - 60_000),
		}),
	);
}

test("a job killed while running, hours ago, shows the job before it and does not block a rebuild", async ({
	page,
}) => {
	const hour = 3_600_000;
	await putOldStatus("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "succeeded", 4 * hour);
	await putOldStatus("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "running", 3.5 * hour);
	await open(page);
	await expect(page.getByTestId("image-job-state")).toContainText("Finished Done");
	await page.getByRole("button", { name: "Rebuild with latest packages" }).click();
	const dialog = page.getByTestId("image-rebuild-dialog");
	await dialog.getByRole("button", { name: "Rebuild" }).click();
	await expect(dialog).toHaveCount(0);
	const { request } = await takeRequest();
	expect(request.kind).toBe("build");
});

/** What the daily `image-job check` would write, a newer image and package. */
async function putPublished(
	image: string,
	pkg: { installed: string; available: string },
) {
	await writeFile(
		join(IMAGES_DIR, "published.json"),
		JSON.stringify({ checkedAt: new Date().toISOString(), image, package: pkg }),
	);
}

async function openNotifications(page: Page) {
	await page.getByTestId("me").click();
	await page.getByRole("menuitem", { name: "Notifications" }).click();
	return page.getByTestId("dialog-notifications");
}

test("a newer published image shows a notice and notifies the administrator once, until it is on the server", async ({
	page,
}) => {
	await putPublished(NEWEST, { installed: "0.1.695", available: "0.1.700" });
	await open(page);
	const notice = page.getByTestId("image-newer-published");
	await expect(notice).toContainText(`Image ${NEWEST} is published`);
	await notice.getByRole("button", { name: `Update to ${NEWEST}` }).click();
	await expect(confirmDialog(page)).toContainText(
		"Update to the latest published image?",
	);
	await confirmDialog(page).getByRole("button", { name: "Cancel" }).click();

	// The API's release-notice timer, not the page load, sends the notices,
	// so reload until its next tick has run.
	let dialog = page.getByTestId("dialog-notifications");
	await expect(async () => {
		await page.reload();
		await expect(notice).toBeVisible();
		dialog = await openNotifications(page);
		await expect(
			dialog
				.getByTestId("notification")
				.filter({ hasText: `Workspace image ${NEWEST} is published` }),
		).toHaveCount(1, { timeout: 1_000 });
	}).toPass({ timeout: 20_000 });
	await expect(
		dialog
			.getByTestId("notification")
			.filter({ hasText: "Portikus 0.1.700 is available" }),
	).toHaveCount(1);
	await page.keyboard.press("Escape");

	// The Health tab names the package and the command; the platform never upgrades itself.
	await page.goto("/admin/health");
	const pkg = page.getByTestId("health-package-update");
	await expect(pkg).toContainText("Portikus 0.1.700 is available", { timeout: 15_000 });
	await expect(pkg.locator("code")).toHaveText("sudo apt update && sudo apt upgrade");

	// Once that version is on the server, the notice goes.
	await putImage({ version: NEWEST, fingerprint: fingerprint(), health: "passed" });
	await page.goto("/admin/image");
	await expect(page.getByTestId("image-default")).toHaveText(CURRENT, {
		timeout: 15_000,
	});
	await expect(notice).toHaveCount(0);
});

/*
 * Coding agents: Claude Code and Codex in the shared folder, updated and
 * rolled back without a new image (docs/SPEC.md sections 21.7 and 22.4).
 */

function agentsCard(page: Page) {
	return page.getByTestId("image-agents");
}

function agentsConfirm(page: Page) {
	return page.getByTestId("image-agents-confirm");
}

test("update coding agents: confirm, progress with every action off, then the new versions and why one stayed", async ({
	page,
}) => {
	await putCodingAgents({
		claude: { current: "2.1.5", previous: "2.1.4" },
		codex: { current: "0.46.0", previous: "0.45.0" },
	});
	await open(page);
	const card = agentsCard(page);
	await expect(card.getByTestId("image-agents-current-claude")).toHaveText("2.1.5");
	await expect(card.getByTestId("image-agents-previous-codex")).toHaveText("0.45.0");

	await card.getByRole("button", { name: "Update coding agents" }).click();
	await expect(agentsConfirm(page)).toContainText(
		"Students get the new version the next time they start it. Open sessions keep the version they started with.",
	);
	await agentsConfirm(page).getByRole("button", { name: "Update" }).click();
	const { id, request } = await takeRequest();
	expect(request).toEqual({ kind: "agents-update" });
	await writeStatus(id, "agents-update", "running", "Downloading Codex", null);
	await writeLog(id, ["Claude Code: the vendor offered 2.1.3, older than 2.1.5"]);

	const job = page.getByTestId("image-job");
	await expect(job.getByTestId("image-job-kind")).toHaveText("Update coding agents");
	await expect(job.getByTestId("image-job-state")).toContainText("Downloading Codex");
	// Like the image actions, nothing can be asked for while the job runs.
	for (const name of [
		"Update coding agents",
		"Roll back Claude Code",
		"Roll back Codex",
		"Rebuild with latest packages",
	]) {
		const button = page.getByRole("button", { name, exact: true });
		await expect(button).toHaveAttribute("aria-disabled", "true");
		await expect(button).toHaveAccessibleDescription(
			"An image job is waiting or running. Wait until it finishes.",
		);
	}
	await page
		.getByRole("button", { name: "Update coding agents" })
		.click({ force: true });
	await expect(agentsConfirm(page)).toHaveCount(0);

	const message =
		"Claude Code was left at 2.1.5: the vendor offered 2.1.3, which is older. Codex switched to 0.47.0.";
	await putCodingAgents({
		claude: { current: "2.1.5", previous: "2.1.4" },
		codex: { current: "0.47.0", previous: "0.46.0" },
	});
	await writeStatus(id, "agents-update", "succeeded", "Done", null, message);
	await expect(job.getByTestId("image-job-message")).toHaveText(message, {
		timeout: 5_000,
	});
	await expect(job.getByTestId("image-job-state")).toContainText(message);
	await expect(card.getByTestId("image-agents-current-codex")).toHaveText("0.47.0");
	await expect(card.getByTestId("image-agents-previous-codex")).toHaveText("0.46.0");
	await expect(
		page.getByRole("button", { name: "Update coding agents" }),
	).not.toHaveAttribute("aria-disabled");
});

test("an update where one tool failed its check shows the job failed and what switched", async ({
	page,
}) => {
	await putCodingAgents({
		claude: { current: "2.1.5", previous: "2.1.4" },
		codex: { current: "0.47.0", previous: "0.46.0" },
	});
	const id = crypto.randomUUID();
	await mkdir(join(IMAGE_JOBS_DIR, id), { recursive: true });
	const message =
		"Claude Code switched to 2.1.5. Codex 0.48.0 failed its health check (codex --version) and was not switched.";
	await writeStatus(
		id,
		"agents-update",
		"failed",
		"Checking the coding agents",
		null,
		message,
	);
	// The assistant reads as on, so the failed job offers Diagnose (SPEC.md section 20.5).
	await routeApi(page, "**/assistant/status", (route) =>
		route.fulfill({ json: { enabled: true, reason: null } }),
	);
	await page.emulateMedia({ colorScheme: "dark" });
	await open(page);
	const job = page.getByTestId("image-job");
	await expect(job.getByTestId("image-job-state")).toContainText("Failed");
	await expect(job.getByTestId("image-job-message")).toHaveText(message);
	const diagnose = job.getByRole("button", {
		name: "Diagnose the failed image job",
		exact: true,
	});
	await expect(diagnose).toBeVisible();
	// It keeps its own width rather than stretching across the job group.
	const [button, group] = await Promise.all([
		diagnose.boundingBox(),
		job.boundingBox(),
	]);
	expect(button?.width ?? 0).toBeLessThan((group?.width ?? 0) / 2);
	await job.screenshot({ path: "/tmp/epic69/fr2/shots/image-job-diagnose-dark.png" });
	await expectNoViolations(page, "main");
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page, "main");
	await job.screenshot({ path: "/tmp/epic69/fr2/shots/image-job-diagnose-light.png" });
});

test("roll back sends only the chosen tool, and the page shows the swap", async ({
	page,
}) => {
	await putCodingAgents({
		claude: { current: "2.1.5", previous: "2.1.4" },
		codex: { current: "0.47.0", previous: "0.46.0" },
	});
	await open(page);
	await page.getByRole("button", { name: "Roll back Codex" }).click();
	await expect(agentsConfirm(page)).toContainText("Roll back Codex to 0.46.0?");
	await agentsConfirm(page).getByRole("button", { name: "Roll back" }).click();
	const { id, request } = await takeRequest();
	expect(request).toEqual({ kind: "agents-rollback", tool: "codex" });
	// The confirmed button stays, so focus goes back to it.
	await expect(page.getByRole("button", { name: "Roll back Codex" })).toBeFocused();

	await putCodingAgents({
		claude: { current: "2.1.5", previous: "2.1.4" },
		codex: { current: "0.46.0", previous: "0.47.0" },
	});
	await writeStatus(
		id,
		"agents-rollback",
		"succeeded",
		"Done",
		null,
		"Codex switched back to 0.46.0.",
	);
	const card = agentsCard(page);
	await expect(card.getByTestId("image-agents-current-codex")).toHaveText("0.46.0", {
		timeout: 5_000,
	});
	await expect(card.getByTestId("image-agents-previous-codex")).toHaveText("0.47.0");
	await expect(card.getByTestId("image-agents-current-claude")).toHaveText("2.1.5");
	await expect(page.getByTestId("image-job-kind")).toHaveText("Roll back Codex");
});

test("roll back is off for a tool with no previous version, in the page and the API", async ({
	page,
}) => {
	await putCodingAgents({
		claude: { current: "2.1.5", previous: null },
		codex: { current: "0.47.0", previous: "0.46.0" },
	});
	await open(page);
	const button = page.getByRole("button", { name: "Roll back Claude Code" });
	await expect(button).toHaveAttribute("aria-disabled", "true");
	await expect(button).toHaveAccessibleDescription("No previous version.");
	await expect(agentsCard(page).getByTestId("image-agents-previous-claude")).toHaveText(
		"None",
	);
	await button.click({ force: true });
	await expect(agentsConfirm(page)).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "Roll back Codex" }),
	).not.toHaveAttribute("aria-disabled");
	const res = await page.request.post("/admin/image/jobs", {
		headers: { origin: WEB_ORIGIN },
		data: { kind: "agents-rollback", tool: "claude" },
	});
	expect(res.status()).toBe(409);
	expect((await res.json()).code).toBe("CODING_AGENT_NO_PREVIOUS");
	expect(await requestFiles()).toEqual([]);
});

test("the update-available chip shows only on a tool the daily check found newer", async ({
	page,
}) => {
	await putCodingAgents({
		claude: { current: "2.1.287", previous: null },
		codex: { current: "0.162.1", previous: null },
	});
	await open(page);
	await expect(agentsCard(page).getByText("Update available")).toHaveCount(0);

	await writeFile(
		join(IMAGES_DIR, "published.json"),
		JSON.stringify({
			checkedAt: new Date().toISOString(),
			image: null,
			package: null,
			codingAgents: { claude: "2.1.312", codex: "0.162.1" },
		}),
	);
	await page.reload();
	await expect(page.getByTestId("image-agents-row-claude")).toContainText(
		"Update available: 2.1.312",
		{ timeout: 15_000 },
	);
	await expect(page.getByTestId("image-agents-newer-codex")).toHaveCount(0);
});

test("the nightly update switch beside Update coding agents is off by default and saves each change", async ({
	page,
}) => {
	const release = await holdSharedState(SETTINGS_ROW_LOCK);
	const stored = async () =>
		(
			await query("select coding_agents_auto_update as on from settings where id = 1")
		)[0]?.on;
	try {
		await query("update settings set coding_agents_auto_update = false where id = 1");
		await putCodingAgents({
			claude: { current: "2.1.5", previous: null },
			codex: { current: "0.162.1", previous: null },
		});
		await open(page);
		const card = agentsCard(page);
		await expect(
			card.getByRole("button", { name: "Update coding agents" }),
		).toBeVisible();
		const toggle = card.getByRole("switch", {
			name: "Update automatically each night",
		});
		await expect(toggle).not.toBeChecked();
		await expect(toggle).toHaveAccessibleDescription(
			/once between 08:00 and 09:00 UTC/,
		);

		await toggle.click();
		// Radix also copies the toast into a hidden live region; this is the visible toast.
		await expect(
			page.getByRole("listitem").filter({ hasText: "Nightly update turned on" }),
		).toBeVisible();
		await expect(toggle).toBeChecked();
		expect(await stored()).toBe(true);
		const audit = await query(
			"select metadata from audit_events where action = 'settings.coding_agents_auto_update_updated' order by id desc limit 1",
		);
		expect(audit[0]?.metadata).toMatchObject({ from: false, to: true });

		await page.reload();
		await expect(
			agentsCard(page).getByRole("switch", { name: "Update automatically each night" }),
		).toBeChecked({ timeout: 15_000 });
		await agentsCard(page)
			.getByRole("switch", { name: "Update automatically each night" })
			.click();
		// Radix also copies the toast into a hidden live region; this is the visible toast.
		await expect(
			page.getByRole("listitem").filter({ hasText: "Nightly update turned off" }),
		).toBeVisible();
		expect(await stored()).toBe(false);
	} finally {
		await query("update settings set coding_agents_auto_update = false where id = 1");
		await release();
	}
});

test("before setup writes the shared folder, Coding agents says how to set it up", async ({
	page,
}) => {
	await open(page);
	const card = agentsCard(page);
	await expect(card.getByTestId("image-agents-none")).toContainText(
		"sudo portikus setup",
	);
	await expect(card.getByRole("button")).toHaveCount(0);
});

test("comparing an older image with one that has no claude or codex leaves the agents out", async ({
	page,
}) => {
	await putImage({
		version: NEWEST,
		fingerprint: fingerprint(),
		health: "passed",
		sharedAgents: true,
		nodeVersion: "v24.9.0",
	});
	await open(page);
	await page.getByRole("button", { name: `Show changes in ${NEWEST}` }).click();
	const diff = page.getByTestId("image-diff-dialog").getByTestId("image-diff");
	await expect(diff.getByTestId("image-diff-tools")).toContainText("Changed node");
	await expect(diff).not.toContainText("claude");
	await expect(diff).not.toContainText("codex");
});

test("one failed poll keeps the page and says so, then the next poll clears it", async ({
	page,
}) => {
	await open(page);
	await page.getByRole("button", { name: "Update to latest published" }).click();
	await confirmDialog(page).getByRole("button", { name: "Update" }).click();
	const { id } = await takeRequest();
	await writeStatus(id, "fetch", "running", "Downloading", null);
	await writeLog(id, ["fetching image-2026.09.10"]);
	const job = page.getByTestId("image-job");
	await expect(job.getByTestId("image-job-log")).toContainText("fetching image");

	let failing = true;
	await routeApi(page, "**/admin/image", (route) =>
		failing
			? route.fulfill({
					status: 502,
					contentType: "application/json",
					body: JSON.stringify({ code: "BAD_GATEWAY", message: "Bad gateway." }),
				})
			: route.fallback(),
	);
	const alert = page.getByRole("alert").filter({ hasText: "Could not refresh" });
	await expect(alert).toBeVisible({ timeout: 10_000 });
	// The sections stay, instead of the page turning into an error line.
	await expect(page.getByTestId("image-default")).toHaveText(CURRENT);
	await expect(job).toBeVisible();

	failing = false;
	await expect(alert).toHaveCount(0, { timeout: 10_000 });
	await expect(page.getByTestId("image-default")).toHaveText(CURRENT);
});
