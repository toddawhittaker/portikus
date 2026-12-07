import { expect, test } from "@playwright/test";
import { createStudent, query, workspacePath } from "./helpers";

/**
 * A burst of messages on a workspace socket is dropped or folded into one
 * update, never queued against the database (SPEC.md §24.2), so the
 * student's open page keeps getting live workspace updates through it.
 */

test("the workspace page stays live while a second socket floods messages", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await page.goto(workspacePath(student.workspaceId));
	await page.getByTestId("workspace-status").click();
	await expect(page.getByTestId("workspace-status-state")).toBeVisible({
		timeout: 15_000,
	});

	// The same student's second socket sends a heavy burst, activity included.
	const opened = await page.evaluate(async (workspaceId) => {
		const scheme = location.protocol === "https:" ? "wss" : "ws";
		const flood = new WebSocket(
			`${scheme}://${location.host}/workspaces/${workspaceId}/ws`,
		);
		await new Promise((resolve, reject) => {
			flood.addEventListener("open", resolve, { once: true });
			flood.addEventListener("error", reject, { once: true });
		});
		flood.send(JSON.stringify({ type: "activity" }));
		for (let i = 0; i < 2000; i += 1) flood.send(JSON.stringify({ type: "heartbeat" }));
		(window as unknown as { flood: WebSocket }).flood = flood;
		return flood.readyState === WebSocket.OPEN;
	}, student.workspaceId);
	expect(opened).toBe(true);

	// The owner's activity inside the budget still reaches the database.
	await expect
		.poll(
			async () =>
				(
					await query<{ last_activity_at: Date | null }>(
						"select last_activity_at from workspaces where id = $1",
						[student.workspaceId],
					)
				)[0]?.last_activity_at ?? null,
			{ timeout: 10_000 },
		)
		.not.toBeNull();

	// A change made during the flood reaches the page within a few polls.
	await query(
		"update workspaces set state = 'stopped', desired_state = 'stopped', updated_at = now() where id = $1",
		[student.workspaceId],
	);
	await expect(page.getByTestId("workspace-start")).toBeEnabled({ timeout: 5_000 });

	// The flooding socket was not closed for its burst.
	const stillOpen = await page.evaluate(
		() =>
			(window as unknown as { flood: WebSocket }).flood.readyState === WebSocket.OPEN,
	);
	expect(stillOpen).toBe(true);
});
