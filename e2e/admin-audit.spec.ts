import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import {
	createStudent,
	loginAs,
	openToggletip,
	query,
	settledAxe,
	WCAG_TAGS,
	WEB_ORIGIN,
} from "./helpers";

/**
 * The Audit tab (SPEC.md §24.11): newest first, pages of 50 by id, filtered
 * by workspace. Each test seeds rows for its own made-up workspace id, so
 * other tests' audit rows never show up in the filtered view.
 */
/** A row's change summary for the seeded `n`, read as its label and value ("N 55"). */
const seq = (n: number) => new RegExp(`N ${n}(?!\\d)`);

test.describe("admin audit", () => {
	async function seedEvents(workspaceId: string, count: number): Promise<void> {
		// One statement so the ids rise with `n`: row n = count is the newest.
		await query(
			`insert into audit_events (actor, target, action, result, metadata, at)
			 select 'system', $1, 'workspace.stop_requested', 'success',
			        jsonb_build_object('n', n), now() - make_interval(secs => $2 - n)
			 from generate_series(1, $2::int) as n
			 order by n`,
			[workspaceId, count],
		);
	}

	test("a workspace link filters to that workspace, and Older pages back", async ({
		page,
	}) => {
		const workspaceId = randomUUID();
		const otherId = randomUUID();
		await seedEvents(workspaceId, 55);
		await seedEvents(otherId, 1);

		await loginAs(page, "carol");
		await page.goto(`/admin/audit?workspace=${workspaceId}`);

		const table = page.getByRole("table", { name: /Audit events, newest first/ });
		await expect(table).toBeVisible({ timeout: 15_000 });
		// An unknown target is named by its short ID above the table.
		await expect(page.getByTestId("audit-filter-target")).toContainText(
			`Only events about ${workspaceId.slice(0, 8)}`,
		);
		const rows = table.locator("tbody tr");
		await expect(rows).toHaveCount(50);
		await expect(rows.first()).toContainText(seq(55));
		await expect(table).not.toContainText(otherId);

		const pageStatus = page.getByTestId("audit-page");
		await expect(pageStatus).toHaveText("Page 1, 50 events");

		// Paging by keyboard keeps focus on the button, even when it becomes
		// unavailable on the last page (Gate E).
		const older = page.getByRole("button", { name: "Older audit events" });
		await older.focus();
		await page.keyboard.press("Enter");
		await expect(rows).toHaveCount(5);
		await expect(rows.first()).toContainText(seq(5));
		await expect(rows.last()).toContainText(seq(1));
		await expect(older).toBeDisabled();
		await expect(older).toBeFocused();
		await expect(pageStatus).toHaveText("Page 2, 5 events");

		await page.getByRole("button", { name: "Newer audit events" }).click();
		await expect(rows).toHaveCount(50);
		await expect(rows.first()).toContainText(seq(55));
		await expect(pageStatus).toHaveText("Page 1, 50 events");
	});

	test("choosing a person shows their events and their workspace's, by name", async ({
		page,
		browser,
	}) => {
		const context = await browser.newContext({ baseURL: WEB_ORIGIN });
		const student = await createStudent(context, { state: "stopped" });
		await context.close();
		const tag = student.userId.slice(0, 8);
		const name = `Audit Person ${tag}`;
		await query("update users set display_name = $2 where id = $1", [
			student.userId,
			name,
		]);
		const [carol] = await query<{ id: string; display_name: string }>(
			"select id, display_name from users where oidc_subject = 'carol'",
		);
		await query(
			`insert into audit_events (actor, target, action, result, metadata)
			 values ($1, $2, 'e2e.person.account', 'ok', null),
			        ($1, $3, 'e2e.person.workspace', 'ok', null),
			        ('worker', $4, 'e2e.person.other', 'ok', null)`,
			[`user:${carol?.id}`, student.userId, student.workspaceId, randomUUID()],
		);

		await loginAs(page, "carol");
		await page.goto("/admin/audit?action=e2e.person.");
		const table = page.getByRole("table", { name: /Audit events, newest first/ });
		await expect(table).toBeVisible({ timeout: 15_000 });

		const person = page.getByRole("combobox", { name: "Person" });
		// Apply resolves names against the people list, which loads after the table.
		await expect(page.locator(`#audit-people option[value="${name}"]`)).toBeAttached();
		await person.fill(name.toLowerCase());
		const apply = page.getByRole("button", { name: "Apply filters" });
		await apply.click();
		// The filter is the person's ID in the address, so the view can be linked.
		await expect(page).toHaveURL(new RegExp(`user=${student.userId}`));
		await expect(person).toHaveValue(name);

		const rows = table.locator("tbody tr");
		await expect(rows).toHaveCount(2);
		await expect(rows.first()).toContainText("e2e.person.workspace");
		await expect(rows.last()).toContainText("e2e.person.account");
		// Target and actor cells name the people, not their IDs.
		for (const row of [rows.first(), rows.last()]) {
			await expect(row.getByTestId("audit-target-link")).toHaveText(name);
			await expect(row).toContainText(carol?.display_name ?? "");
		}
		// Only the results re-render, so Apply keeps focus (Gate E).
		await expect(apply).toBeFocused();

		// A name that matches nobody is refused at the field.
		await person.fill(`Nobody ${tag}`);
		await apply.click();
		await expect(person).toHaveAttribute("aria-invalid", "true");
		await expect(person).toHaveAccessibleDescription("Choose a person from the list.");
	});

	test("the Via column says Assistant for a change the built-in assistant made", async ({
		page,
	}) => {
		const action = `e2e.via.${randomUUID().slice(0, 8)}`;
		await query(
			`insert into audit_events (actor, target, action, result, metadata, via)
			 values ('system', $1, $2, 'ok', null, 'assistant'),
			        ('system', $1, $2, 'ok', null, 'session')`,
			[randomUUID(), action],
		);

		await loginAs(page, "carol");
		await page.goto(`/admin/audit?action=${action}`);
		const table = page.getByRole("table", { name: /Audit events, newest first/ });
		await expect(table).toBeVisible({ timeout: 15_000 });
		const rows = table.locator("tbody tr");
		await expect(rows).toHaveCount(2);
		await expect(rows.first().getByTestId("audit-via")).toHaveText("Session");
		await expect(rows.last().getByTestId("audit-via")).toHaveText("Assistant");
	});

	test("the filter inputs and buttons line up, with and without help or an error", async ({
		page,
	}) => {
		await loginAs(page, "carol");
		await page.goto("/admin/audit");
		const input = page.getByRole("combobox", { name: "Person" });
		const apply = page.getByRole("button", { name: "Apply filters" });
		await expect(apply).toBeVisible({ timeout: 15_000 });
		// A web font swapping in can rewrap the intro above and move the row between the two reads.
		await page.evaluate(() => document.fonts.ready);
		async function expectAligned() {
			const inputBox = await input.boundingBox();
			const applyBox = await apply.boundingBox();
			if (!inputBox || !applyBox) throw new Error("filter controls have no box");
			expect(
				Math.abs(inputBox.y + inputBox.height - (applyBox.y + applyBox.height)),
			).toBeLessThanOrEqual(1);
		}
		await expectAligned();
		// Action starts with has a help button beside its label; Person has none.
		// Both inputs still start and end on the same lines.
		const action = page.getByRole("textbox", { name: "Action starts with" });
		await expect(
			page.getByRole("button", { name: "About Action starts with" }),
		).toBeVisible();
		const [personBox, actionBox] = await Promise.all([
			input.boundingBox(),
			action.boundingBox(),
		]);
		if (!personBox || !actionBox) throw new Error("filter inputs have no box");
		expect(Math.abs(personBox.y - actionBox.y)).toBeLessThanOrEqual(0.5);
		expect(Math.abs(personBox.height - actionBox.height)).toBeLessThanOrEqual(0.5);
		await input.fill(`nobody-${randomUUID()}`);
		await apply.click();
		await expect(input).toHaveAttribute("aria-invalid", "true");
		await expectAligned();
	});

	test("rows show short IDs, result tags, and a target link that filters", async ({
		page,
	}) => {
		const target = randomUUID();
		const other = randomUUID();
		const [carol] = await query<{ id: string }>(
			"select id from users where oidc_subject = 'carol'",
		);
		const actor = `user:${carol?.id}`;
		// A made-up action prefix keeps other tests' rows out of the first page.
		const prefix = `e2e.t4_${target.slice(0, 8)}.`;
		await query(
			`insert into audit_events (actor, target, action, result, metadata)
			 values ($1, $2, $4 || 'a', 'ok', null),
			        ($1, $2, $4 || 'a', 'denied', null),
			        ('worker', $2, $4 || 'b', 'failure', null),
			        ('worker', $3, $4 || 'b', 'ok', null)`,
			[actor, target, other, prefix],
		);

		await loginAs(page, "carol");
		await page.goto(`/admin/audit?action=${prefix}`);
		const table = page.getByRole("table", { name: /Audit events, newest first/ });
		await expect(table).toBeVisible({ timeout: 15_000 });

		const link = table.getByRole("link", { name: new RegExp(target) }).first();
		await expect(link).toHaveText(target.slice(0, 8));
		await expect(link).toHaveAttribute("title", target);

		await link.click();
		await expect(page).toHaveURL(new RegExp(`workspace=${target}`));
		const targetFilter = page.getByTestId("audit-filter-target");
		await expect(targetFilter).toContainText(target.slice(0, 8));
		await expect(table.locator("tbody tr")).toHaveCount(3);
		await expect(table).not.toContainText(other.slice(0, 8));
		for (const [result, tone] of [
			["ok", "success"],
			["denied", "danger"],
			["failure", "danger"],
		] as const) {
			await expect(
				table.locator(".pk-badge", { hasText: new RegExp(`^${result}$`) }).first(),
			).toHaveAttribute("data-tone", tone);
		}

		// Show all targets drops the target filter.
		await targetFilter.getByRole("button", { name: "Show all targets" }).click();
		await expect(page).not.toHaveURL(/workspace=/);
		await expect(targetFilter).toHaveCount(0);
	});

	/** A real admin action that records one audit event about the workspace. */
	async function setMemoryLimit(
		page: Page,
		workspaceId: string,
		memoryMiB: number,
	): Promise<void> {
		const res = await page.request.put(`/admin/workspaces/${workspaceId}/limits`, {
			data: { cpu: null, memoryMiB, processes: null },
			headers: { origin: WEB_ORIGIN },
		});
		expect(res.status()).toBe(204);
	}

	test("a new event appears on the newest page without a reload", async ({
		page,
		browser,
	}) => {
		const context = await browser.newContext({ baseURL: WEB_ORIGIN });
		const student = await createStudent(context, { state: "stopped" });
		await context.close();

		await loginAs(page, "carol");
		await page.goto(`/admin/audit?workspace=${student.workspaceId}`);
		await expect(page.getByTestId("audit-page")).toHaveText("Page 1, 0 events", {
			timeout: 15_000,
		});
		const rows = page.getByRole("table", { name: /Audit events/ }).locator("tbody tr");
		await expect(rows).toHaveCount(0);

		await setMemoryLimit(page, student.workspaceId, 4096);
		await expect(rows).toHaveCount(1, { timeout: 10_000 });
		await expect(rows.first()).toContainText("workspace.limits_updated");
		await expect(page.getByTestId("audit-page")).toHaveText("Page 1, 1 event");

		await setMemoryLimit(page, student.workspaceId, 6144);
		await expect(rows).toHaveCount(2, { timeout: 10_000 });
		await expect(rows.first()).toContainText("6144");
	});

	/** SPEC.md §25.8: a refresh that adds rows says so in a polite live region; one that adds none stays quiet. */
	test("a refresh that adds an event is announced, and one that adds none is not", async ({
		page,
		browser,
	}) => {
		const context = await browser.newContext({ baseURL: WEB_ORIGIN });
		const student = await createStudent(context, { state: "stopped" });
		await context.close();

		await loginAs(page, "carol");
		await page.goto(`/admin/audit?workspace=${student.workspaceId}`);
		await expect(page.getByTestId("audit-page")).toHaveText("Page 1, 0 events", {
			timeout: 15_000,
		});
		const region = page.getByTestId("audit-new-rows");
		await expect(region).toHaveAttribute("role", "status");
		await expect(region).toHaveAttribute("aria-live", "polite");
		const nextRefresh = () =>
			page.waitForResponse(
				(response) =>
					response.request().method() === "GET" &&
					new URL(response.url()).pathname === "/admin/audit",
				{ timeout: 15_000 },
			);

		// The first load and a refresh with nothing new say nothing.
		await expect(region).toHaveText("");
		await nextRefresh();
		expect(await region.textContent()).toBe("");

		await setMemoryLimit(page, student.workspaceId, 4096);
		await expect(region).toHaveText("1 new event", { timeout: 15_000 });
		const spoken = await region.textContent();

		// Another refresh with nothing new leaves the words as they were.
		await nextRefresh();
		expect(await region.textContent()).toBe(spoken);

		// A second new event is spoken again, so its text differs from the first.
		await setMemoryLimit(page, student.workspaceId, 6144);
		await expect
			.poll(async () => region.textContent(), { timeout: 15_000 })
			.not.toBe(spoken);
		await expect(region).toHaveText("1 new event");
	});

	test("a refresh keeps an open details row and the typed filter", async ({
		page,
		browser,
	}) => {
		const context = await browser.newContext({ baseURL: WEB_ORIGIN });
		const student = await createStudent(context, { state: "stopped" });
		await context.close();
		await query(
			`insert into audit_events (actor, target, action, result, metadata)
			 values ('worker', $1, 'e2e.refresh.long', 'ok', $2::jsonb)`,
			[student.workspaceId, JSON.stringify({ note: "x".repeat(200) })],
		);

		await loginAs(page, "carol");
		await page.goto(`/admin/audit?workspace=${student.workspaceId}`);
		const rows = page.getByRole("table", { name: /Audit events/ }).locator("tbody tr");
		await expect(rows).toHaveCount(1, { timeout: 15_000 });
		const details = rows.first().getByTestId("audit-details-full");
		await details.getByText("Show full details").click();
		await expect(details).toHaveJSProperty("open", true);
		const action = page.getByRole("textbox", { name: "Action starts with" });
		await action.fill("workspace.");

		await setMemoryLimit(page, student.workspaceId, 4096);
		await expect(rows).toHaveCount(2, { timeout: 10_000 });
		await expect(rows.first()).toContainText("workspace.limits_updated");
		await expect(rows.last().getByTestId("audit-details-full")).toHaveJSProperty(
			"open",
			true,
		);
		await expect(action).toHaveValue("workspace.");
	});

	for (const colorScheme of ["light", "dark"] as const) {
		test(`the Audit tab has no automatic accessibility violations (${colorScheme})`, async ({
			page,
			browser,
		}) => {
			const context = await browser.newContext({ baseURL: WEB_ORIGIN });
			const student = await createStudent(context, { state: "stopped" });
			await context.close();
			await query(
				`insert into audit_events (actor, target, action, result, metadata)
				 values ('worker', $1, 'e2e.a11y.named', 'denied', '{"note":"x"}'::jsonb)`,
				[student.workspaceId],
			);

			await page.emulateMedia({ colorScheme });
			await loginAs(page, "carol");
			await page.goto(`/admin/audit?workspace=${student.workspaceId}`);
			await expect(page.getByTestId("audit-target-link")).toHaveText("E2E Student", {
				timeout: 15_000,
			});
			// The error state of the Person field is checked too.
			await page
				.getByRole("combobox", { name: "Person" })
				.fill(`nobody-${randomUUID()}`);
			await page.getByRole("button", { name: "Apply filters" }).click();
			await expect(page.getByRole("combobox", { name: "Person" })).toHaveAttribute(
				"aria-invalid",
				"true",
			);

			await expect(page.getByTestId("intro-admin-audit")).toBeVisible();
			// An open toggletip is checked too; it opens on click and closes on Escape.
			const result = page.getByRole("button", { name: "About Result" });
			await result.click();
			const tip = openToggletip(page);
			await expect(tip).toContainText("denied means Portikus refused it");

			const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
			expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
			await page.keyboard.press("Escape");
			await expect(tip).toBeHidden();
			await expect(result).toBeFocused();
		});
	}
});
