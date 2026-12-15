import { expect, test } from "@playwright/test";
import { openChat, receivedFrames } from "./chat-helpers";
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

/**
 * A message sent just before the split whose echo the old socket never
 * delivered: the new socket's replay shows it arrived, so the composer
 * empties and Send does not offer it again (SPEC.md §10.8).
 */
test("a message sent just before a split is not offered again after it", async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	const student = await createStudent(context);
	// The socket that carries the send goes quiet, so its echo never comes.
	await page.routeWebSocket(/\/chat$/, (ws) => {
		const server = ws.connectToServer();
		let quiet = false;
		ws.onMessage((frame) => {
			server.send(frame);
			if (JSON.parse(String(frame)).type === "send") quiet = true;
		});
		server.onMessage((frame) => {
			if (!quiet) ws.send(frame);
		});
	});
	const { id, view } = await openChat(page, student.workspaceId, "Echo");
	const box = view.getByTestId("chat-composer-input");
	const send = view.getByTestId("chat-composer-send");
	await expect(view.getByTestId("composer-model")).toBeAttached({ timeout: 15_000 });
	await box.click();
	await page.keyboard.type("only once");
	await view.getByTestId("chat-composer-file").setInputFiles({
		name: "notes.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("remember"),
	});
	await expect(view.getByTestId("composer-chip")).toHaveCount(1);
	await send.click();
	await expect(send).toHaveAccessibleDescription(
		"Wait for your last message to reach Claude.",
	);
	await expect(box).toHaveText("only once");

	await splitChatPane(page, id, "right", view, view.getByText("Earlier question"));

	await expect(box).toHaveText("", { timeout: 15_000 });
	await expect(view.getByTestId("composer-chip")).toHaveCount(0);
	await expect(send).toHaveAttribute("aria-disabled", "true");
	await expect(send).toHaveAccessibleDescription(
		"Type a message or attach a file first.",
	);
	expect(await receivedFrames(id, "send")).toHaveLength(1);
});
