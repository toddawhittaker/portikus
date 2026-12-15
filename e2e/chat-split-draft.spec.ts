import { expect, test } from "@playwright/test";
import { openChat } from "./chat-helpers";
import { createStudent } from "./helpers";
import { splitChatPane } from "./split-helpers";

/**
 * Splitting a chat's pane mounts the chat again (SPEC.md §9.3, §10.8); the
 * message being written, its formatting and its attached file are still
 * there afterwards, and still send.
 */
test("splitting a chat pane keeps the unsent message and its attached file", async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	const student = await createStudent(context);
	const { id, view } = await openChat(page, student.workspaceId, "Draft");
	const box = view.getByTestId("chat-composer-input");
	await box.click();
	await page.keyboard.type("keep **this** draft");
	await expect(box.locator("strong")).toHaveText("this");
	await view.getByTestId("chat-composer-file").setInputFiles({
		name: "notes.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("remember"),
	});
	await expect(view.getByTestId("composer-chip")).toHaveCount(1);

	await splitChatPane(page, id, "right", view, box);

	await expect(box).toHaveText("keep this draft");
	await expect(box.locator("strong")).toHaveText("this");
	const chips = view.getByTestId("composer-chip");
	await expect(chips).toHaveCount(1);
	await expect(chips).toContainText("notes.txt");

	// A send before the new socket opens is refused as not connected.
	await expect(view.getByTestId("composer-model")).toBeAttached({ timeout: 15_000 });
	await view.getByTestId("chat-composer-send").click();
	await expect(box).toHaveText("", { timeout: 15_000 });
	await expect(chips).toHaveCount(0);
});
