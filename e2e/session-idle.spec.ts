import { expect, test } from "@playwright/test";
import { createStudent, query, workspacePath } from "./helpers";

/**
 * The 30-minute idle limit (SPEC.md section 5.3). A closed tab sends
 * nothing, so its session ends; an open workspace tab's socket keeps
 * checking the session, which counts as activity. The server clock cannot
 * be moved from the browser, so the last request is made older in the
 * database instead.
 */

async function backdateLastSeen(userId: string, seconds: number): Promise<void> {
	await query(
		"update sessions set last_seen_at = now() - make_interval(secs => $2) where user_id = $1",
		[userId, seconds],
	);
}

async function secondsSinceSeen(userId: string): Promise<number | null> {
	const [row] = await query<{ age: number }>(
		"select extract(epoch from now() - last_seen_at)::float as age from sessions where user_id = $1",
		[userId],
	);
	return row ? row.age : null;
}

/** The workspace's open presence sockets. */
async function openSockets(workspaceId: string): Promise<number> {
	const rows = await query(
		"select 1 from workspace_connections where workspace_id = $1",
		[workspaceId],
	);
	return rows.length;
}

test("a session left for thirty minutes is signed out", async ({ context, page }) => {
	const student = await createStudent(context);
	await backdateLastSeen(student.userId, 30 * 60 + 5);

	await page.goto(workspacePath(student.workspaceId));
	await expect(page.getByTestId("signin")).toBeVisible({ timeout: 15_000 });
	expect((await page.request.get("/auth/me")).status()).toBe(401);
	expect(await secondsSinceSeen(student.userId)).toBeNull();
});

test("a session idle for less than thirty minutes is still signed in", async ({
	context,
	page,
}) => {
	const student = await createStudent(context);
	await backdateLastSeen(student.userId, 29 * 60);

	await page.goto(workspacePath(student.workspaceId));
	await expect(page.getByRole("button", { name: "E2E Student" })).toBeVisible({
		timeout: 15_000,
	});
	await expect(page.getByTestId("signin")).toHaveCount(0);
});

test("an open workspace tab keeps its session alive", async ({ context, page }) => {
	const student = await createStudent(context);
	await page.goto(workspacePath(student.workspaceId));
	await expect
		.poll(() => openSockets(student.workspaceId), { timeout: 15_000 })
		.toBeGreaterThan(0);

	// Ten seconds short of the limit; with no traffic the session would end
	// before the checks below finish.
	await backdateLastSeen(student.userId, 30 * 60 - 10);
	await expect
		.poll(() => secondsSinceSeen(student.userId), { timeout: 10_000 })
		.toBeLessThan(60);

	// Again: the tab's traffic keeps going, not one request after loading.
	await backdateLastSeen(student.userId, 30 * 60 - 10);
	await expect
		.poll(() => secondsSinceSeen(student.userId), { timeout: 10_000 })
		.toBeLessThan(60);
	await expect(page.getByTestId("signin")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "E2E Student" })).toBeVisible();
	expect(await openSockets(student.workspaceId)).toBeGreaterThan(0);
	expect((await page.request.get("/auth/me")).status()).toBe(200);
});
