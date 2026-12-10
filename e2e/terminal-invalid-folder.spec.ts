import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	expectNoViolations,
	newTerminal,
	toast,
	workspacePath,
	workTabs,
} from "./helpers";
import { FAKE_AGENT_URL } from "./ports";

/**
 * A terminal whose folder the workspace agent refuses (SPEC.md §24.1, §24.8).
 * The agent is student-controlled, so the browser gets the API's own words,
 * never the agent's message.
 */

const SENTINEL = "AGENT-SENTINEL-folder";

for (const colorScheme of ["dark", "light"] as const) {
	test(`a refused folder answers in the API's words, not the agent's (${colorScheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme });
		const student = await createStudent(context);
		// The fake agent is shared by every worker, so the folder is unique.
		const project = await createProject(student.workspaceId, {
			name: "Gone Folder",
			slug: `gone-${randomUUID().slice(0, 8)}`,
		});
		const refused = await fetch(`${FAKE_AGENT_URL}/__test/refused-cwd`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: project.path, message: `${SENTINEL} HOME=/root` }),
		});
		expect(refused.status).toBe(204);

		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });
		const answer = page.waitForResponse(
			(response) =>
				response.request().method() === "POST" &&
				response.url().endsWith(`/workspaces/${student.workspaceId}/terminals`),
		);
		await newTerminal(page);
		const response = await answer;
		expect(response.status()).toBe(400);
		expect(await response.json()).toEqual({
			code: "VALIDATION_FAILED",
			message: "That folder is not available in your workspace.",
		});

		const shown = toast(page, "That folder is not available in your workspace.");
		await expect(shown).toBeVisible();
		await expect(page.locator("body")).not.toContainText(
			"Something went wrong with the terminal",
		);
		await expect(page.locator("body")).not.toContainText(SENTINEL);
		await expectNoViolations(page, ".pk-toast");
		await page.screenshot({
			path: `test-results/terminal-invalid-folder-${colorScheme}.png`,
		});
	});
}
