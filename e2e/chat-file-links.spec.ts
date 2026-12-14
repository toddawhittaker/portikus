import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { scriptedChat } from "./chat-helpers";
import {
	createProject,
	createStudent,
	expectNoViolations,
	newTerminal,
	query,
	seedFile,
	seedGit,
	terminalIds,
	workspacePath,
	workTabs,
} from "./helpers";

/**
 * A file a reply names opens in the work area when the project has it: its
 * diff when Git sees it changed, the editor otherwise, at the line when one
 * is given. A name that is not a project file stays text (SPEC.md §10.8,
 * §25.8). The socket is scripted with the reply.
 */

const SLUG = "file-links";
const ROOT = `/home/student/projects/${SLUG}`;

const REPLY = [
	"I fixed `src/app.ts` and left a note in `notes.md:2`.",
	`The page is ${ROOT}/index.html.`,
	"Your plan is in `~/.claude/plans/plan.md`, and `missing.ts` was never made.",
].join(" ");

async function openReply(page: Page, context: BrowserContext) {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, {
		name: "File Links",
		slug: SLUG,
		gitInit: true,
	});
	await seedFile(student.workspaceId, SLUG, "src/app.ts", "b\nc\n");
	await seedFile(student.workspaceId, SLUG, "notes.md", "one\ntwo\n");
	await seedFile(student.workspaceId, SLUG, "index.html", "<p>hi</p>\n");
	await seedGit(student.workspaceId, SLUG, {
		status: {
			repo: true,
			branch: "main",
			detached: false,
			upstream: null,
			ahead: 0,
			behind: 0,
			conflicts: 0,
			entries: [{ path: "src/app.ts", x: ".", y: "M", unmerged: false }],
			ignored: [],
			truncated: false,
		},
		diffs: {
			"src/app.ts": {
				status: "M",
				before: "a\n",
				after: "b\nc\n",
				binary: false,
				tooLarge: false,
			},
		},
	});
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });
	await newTerminal(page);
	await expect
		.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
		.toBe(1);
	const [id] = await terminalIds(student.workspaceId, project.id);
	if (!id) throw new Error("the terminal row was not created");
	await query(
		"update terminals set kind = 'chat', agent = 'claude', name = 'Claude Code' where id = $1",
		[id],
	);
	await page.routeWebSocket(/\/chat$/, (ws) => {
		const send = scriptedChat(ws, "00000000-0000-4000-8000-000000000000");
		send("snapshot", { cards: [], turnRunning: false, truncated: false });
		send("message", { id: "u1", role: "user", markdown: "Fix `src/app.ts`" });
		send("turn.started", { at: Date.now() - 5_000 });
		send("message", { id: "a1", role: "assistant", markdown: REPLY });
		send("turn.finished", { at: Date.now(), status: "done" });
		send("settings", {
			agent: "claude",
			model: "default",
			effort: "high",
			mode: "default",
		});
	});
	await page.reload();
	const view = page.getByTestId(`chat-view-${id}`);
	await expect(view.getByTestId("chat-assistant-message")).toBeVisible({
		timeout: 15_000,
	});
	return view;
}

test("a changed file a reply names opens its diff when clicked", async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	const view = await openReply(page, context);
	const reply = view.getByTestId("chat-assistant-message");
	await reply.getByRole("button", { name: "Open src/app.ts" }).click();
	await expect(page.getByTestId("diff-pane-src/app.ts")).toBeVisible({
		timeout: 15_000,
	});
	// The student's own message names the file too, but only replies link.
	await expect(
		view.getByTestId("chat-user-message").getByRole("button", { name: /^Open/ }),
	).toHaveCount(0);
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`file names open by keyboard, and other names stay text (${colorScheme})`, async ({
		page,
		context,
	}) => {
		test.setTimeout(90_000);
		await page.emulateMedia({ colorScheme });
		const view = await openReply(page, context);
		const reply = view.getByTestId("chat-assistant-message");
		const links = reply.getByRole("button", { name: /^Open / });
		await expect(links).toHaveText(["src/app.ts", "notes.md:2", `${ROOT}/index.html`]);
		await expect(reply.getByText("~/.claude/plans/plan.md")).toBeVisible();
		await expect(reply.getByText("missing.ts")).toBeVisible();
		await expectNoViolations(page, `[data-testid^="chat-view-"]`);

		const note = reply.getByRole("button", { name: "Open notes.md:2" });
		await note.focus();
		await expect(note).toBeFocused();
		await page.keyboard.press("Enter");
		const editor = page.getByTestId("editor-notes.md");
		await expect(editor).toBeVisible();
		// Opened at the line the reply named. The tab shows at once; Monaco is
		// what takes the time to load.
		await expect(editor.locator(".active-line-number")).toHaveText("2", {
			timeout: 15_000,
		});

		await workTabs(page).getByRole("tab", { name: "Claude Code (GUI)" }).click();
		await reply.getByRole("button", { name: `Open ${ROOT}/index.html` }).press("Space");
		await expect(page.getByTestId("editor-index.html")).toBeVisible({
			timeout: 15_000,
		});
	});
}
