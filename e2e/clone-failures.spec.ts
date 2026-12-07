import { expect, test } from "@playwright/test";
import { createStudent, projectIds, workspacePath } from "./helpers";

/**
 * A clone that fails says why in the student's terms, and never shows Git's
 * own text, which can echo a URL or a helper's diagnostics (SPEC.md §7.6,
 * §24.8). The fake agent fails a clone by a marker in the url and echoes the
 * whole url in its message, as Git does.
 */
const FAILURES: [string, string][] = [
	[
		"git-auth",
		"That repository needs a sign-in. Use a public repository, or set up a Git credential in a terminal first.",
	],
	["git-missing", "No repository was found at that address."],
	["git-unreachable", "The workspace could not reach that address."],
	["git-timeout", "Git took too long and was stopped."],
	["git-output", "Git printed more than the workspace allows."],
	["fail", "Git could not finish that operation."],
	["diskfull", "Your home folder is full. Delete files, then try again."],
];

test("each clone failure shows its own message and none of Git's text", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await page.goto(workspacePath(student.workspaceId));
	const dialog = page.getByTestId("dialog-create-project");
	for (const [marker, message] of FAILURES) {
		// Built at run time, standing in for something private in Git's output.
		const secret = `private-${Math.random().toString(36).slice(2)}`;
		await page.getByTestId("new-project").click();
		await page.getByRole("menuitem", { name: "Clone repository" }).click();
		await expect(dialog).toBeVisible();
		await page.getByTestId("field-name").fill(`Clone ${marker}`);
		await page
			.getByTestId("field-url")
			.fill(`https://git.example/${marker}/${secret}.git`);
		await page.getByTestId("dialog-confirm").click();
		const error = dialog.getByTestId("dialog-error");
		await expect(error).toContainText(message);
		await expect(error).not.toContainText(secret);
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
	}
	expect(await projectIds(student.workspaceId)).toEqual([]);
});
