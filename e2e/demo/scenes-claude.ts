// Scenes 9 to 20 of the walk-through video (e2e/demo/STORYBOARD.md): work
// with Claude Code, Docker, checks again, the commit, and the workspace's
// safety nets.
import type { Page } from "@playwright/test";
import { chatTab, chatTabId, type Scene, share } from "./scenes-tour";
import { githubMoved } from "./take";
import {
	ask,
	changedFiles,
	chat,
	claudeTurn,
	closeTab,
	fileTree,
	openFile,
	pageLook,
	previewFrame,
	projectsNav,
	rightTab,
	runToPrompt,
	statusBar,
	themeSwitch,
	workTab,
} from "./workspace-ui";

// The prompts, word for word from the storyboard.
const darkModePrompt =
	"Add a light/dark mode switch to the site header. It should remember the choice. " +
	"Keep it small: colour settings in style.css and one button. To check it, run npm test and nothing else.";
const internshipPrompt =
	"Add my summer internship: Software Engineering Intern at Initech in Austin, Texas, May to August 2026. " +
	"I fixed Y2K38 bugs, moving 32-bit timestamps to 64-bit in the billing system, and wrote tests that set the clock to 2038. " +
	"Just update the data file; don't run anything.";
const dockerPrompt =
	"Write a Dockerfile that builds the site with node:24-alpine and serves it with nginx:alpine, and a .dockerignore. " +
	"Then build the image as portfolio and run it on port 8080. Don't add checks.";
const readmeRest =
	" matches what the site does now, including the dark mode switch and the Docker image, and update it if not. Don't run anything.";
const commitPrompt = "Commit these changes with a clear message, then push to GitHub.";

// The agent row under the project, which shows working, finished or needs input.
const agentRow = (p: Page) =>
	projectsNav(p).locator("[data-testid^='agent-row-']").first();

export const claudeScenes: Scene[] = [
	{
		id: "s09",
		run: async (d) => {
			const p = d.page;
			const view = chat(p);
			await d.say(1);
			await d.click(view.getByTestId("composer-mode"));
			await d.wait(500);
			await d.click(
				p
					.getByRole("menu", { name: /^Permissions / })
					.getByRole("menuitemradio", { name: "Plan", exact: true }),
			);
			await d.wait(800);
			await ask(d, darkModePrompt);
			let asked = 0;
			await claudeTurn(
				d,
				"the dark mode switch",
				async () => (await changedFiles(p)).length > 0,
				async (card) => {
					if (card.plan && asked === 0) await d.say(++asked + 1);
					else if (/npm test/.test(card.text) && asked === 1) await d.say(++asked + 1);
				},
			);
			if (asked < 2)
				throw new Error(
					`the dark mode switch: Claude showed ${asked} of the plan and npm test cards`,
				);
			await d.wait(1000);
			await d.say(4);
			await d.point(view.getByTestId("chat-files-changed").last(), 700);
			await d.wait(2500);
		},
	},
	{
		id: "s10",
		run: async (d) => {
			const p = d.page;
			// The list starts folded: open it, then the first file's diff.
			const changed = chat(p).getByTestId("chat-files-changed").last();
			await d.say(1);
			if (!(await changed.evaluate((e) => (e as HTMLDetailsElement).open)))
				await d.click(changed.locator("summary"));
			await d.wait(1200);
			await d.click(changed.getByTestId("chat-changed-file").first());
			// The diff may open in a tab of its own; if so, it is closed afterwards.
			const selected = p
				.getByRole("tablist", { name: /^Open tabs in / })
				.getByRole("tab", { selected: true });
			const diffId = (await selected.getAttribute("id")) ?? "";
			const diffTab =
				diffId === chatTabId() ? undefined : p.locator(`[role=tab][id="${diffId}"]`);
			await d.wait(4000);
			await d.click(rightTab(p, "Files"));
			await d.wait(800);
			const modified = fileTree(p).getByText("M", { exact: true }).first();
			await d.point(modified, 700);
			await d.wait(2500);
			await d.say(2);
			await d.click(workTab(p, /^Preview 5173/));
			await d.wait(1500);
			const before = await pageLook(p);
			await d.click(themeSwitch(p));
			await d.wait(2500);
			if ((await pageLook(p)) === before)
				throw new Error("the new switch did not change the page");
			await d.click(themeSwitch(p));
			await d.wait(2500);
			// The diff tab is finished with.
			if (diffTab) await closeTab(d, diffTab);
		},
	},
	{
		id: "s11",
		run: async (d) => {
			const p = d.page;
			// Scroll to Experience first; in pick mode the page takes no scrolling.
			const heading = previewFrame(p)
				.getByRole("heading", { name: /^experience$/i })
				.first();
			await heading.scrollIntoViewIfNeeded();
			await d.wait(1000);
			await d.say(1);
			await d.click(p.getByRole("button", { name: "Pick an element" }));
			await d.wait(share(d, 1, 1, 1000));
			await d.say(2);
			// The pointer outlines the heading; Up moves to its section, as the pick layer says.
			await d.point(heading, 800);
			await d.wait(1200);
			const layer = p
				.locator('iframe[title^="Preview of port"]')
				.filter({ visible: true })
				.first()
				.contentFrame()
				.getByRole("application", { name: /^Pick mode/ });
			await layer.focus();
			const status = p.getByTestId("preview-status");
			for (let i = 0; !/^section/.test((await status.textContent()) ?? ""); i++) {
				if (i === 3)
					throw new Error(
						`the pick never reached the Experience section: ${await status.textContent()}`,
					);
				await d.press("ArrowUp");
				await d.wait(900);
			}
			await d.wait(800);
			await d.press("Enter");
			await chatTab(p)
				.and(p.locator("[aria-selected=true]"))
				.waitFor({ timeout: 15_000 });
			await chat(p).getByTestId("composer-chip").first().waitFor();
			await d.wait(1000);
			await ask(d, internshipPrompt);
			await claudeTurn(d, "the internship", async () =>
				(await changedFiles(p)).includes("resume.ts"),
			);
			await d.wait(1000);
			await d.click(workTab(p, /^Preview 5173/));
			const firstJob = previewFrame(p)
				.getByText(/Software Engineering Intern/)
				.first();
			await d.fast(() => firstJob.waitFor({ timeout: 30_000 }));
			await firstJob.scrollIntoViewIfNeeded();
			await d.point(firstJob, 800);
			await d.wait(3000);
		},
	},
	{
		id: "s12",
		run: async (d) => {
			const p = d.page;
			const cardsBefore = d.cards.length;
			await d.click(chatTab(p));
			await d.wait(800);
			await d.say(1);
			await ask(d, dockerPrompt);
			// The beat about the agent row starts only once the row says so.
			const row = agentRow(p);
			await row.getByText(/working/i).waitFor({ timeout: 30_000 });
			await d.say(2);
			await d.point(row, 800);
			await d.wait(share(d, 2, 2, 2500));
			await d.click(workTab(p, /^Preview 5173/));
			await d.wait(1000);
			await d.click(
				previewFrame(p).getByRole("link", { name: "Videos", exact: true }).first(),
			);
			await d.wait(3000);
			// Claude builds and runs the image meanwhile, sped up.
			await d.fast(async () => {
				const until = Date.now() + 8 * 60_000;
				while (/working/i.test((await row.textContent()) ?? "")) {
					if (Date.now() > until)
						throw new Error(
							"the Docker image: Claude was still working after 8 minutes",
						);
					await p.waitForTimeout(500);
				}
			});
			// The pop-up for a chat in this project has no button of its own:
			// F8 reaches it, and the chat tab is one click away.
			const popup = p
				.getByRole("region", { name: /^Notifications/ })
				.getByRole("listitem")
				.first();
			const popped = await popup.waitFor({ timeout: 15_000 }).then(
				() => true,
				() => false,
			);
			if (!popped)
				console.log(
					`demo: no pop-up when Claude stopped; the row says ${(await row.textContent())?.replace(/\s+/g, " ")}`,
				);
			await d.say(3);
			await d.wait(1500);
			await d.press("F8");
			await d.wait(1500);
			if (await popup.isVisible()) {
				await d.point(popup, 600, false);
				await d.wait(1500);
			}
			await d.click(chatTab(p));
			await d.wait(1000);
			await claudeTurn(d, "the Docker image", async () =>
				(await changedFiles(p)).includes("Dockerfile"),
			);
			if (d.cards.length > cardsBefore)
				console.log("demo: Claude stopped for a permission card in the Docker turn");
			await d.say(4);
			await d.click(rightTab(p, "Files"));
			await openFile(d, "Dockerfile");
			await d.wait(share(d, 4, 1, 4000));
			await closeTab(d, workTab(p, "Dockerfile"));
			await d.say(5);
			await d.click(rightTab(p, "Running"));
			const container = p.getByTestId("running-row-8080");
			await d.fast(() => container.getByText("Docker").waitFor({ timeout: 60_000 }));
			await d.point(container.getByText("Docker"), 700);
			await d.wait(2000);
			await d.click(p.getByRole("button", { name: "Preview port 8080" }));
			await d.fast(() =>
				previewFrame(p).getByText("Riley Chen").first().waitFor({ timeout: 60_000 }),
			);
			await d.wait(3500);
		},
	},
	{
		id: "s13",
		run: async (d) => {
			const p = d.page;
			await d.click(chatTab(p));
			const view = chat(p);
			await d.say(1);
			await d.click(view.getByTestId("chat-composer-input"));
			await d.keys("Check ", 60);
			await d.keys("@", 60);
			const files = view.getByRole("listbox", { name: "Files" });
			await files.waitFor();
			await d.wait(1000);
			await d.keys("READ", 90);
			const readme = files.getByRole("option", { name: "README.md", exact: true });
			await d.point(readme, 500, false);
			await d.wait(600);
			await d.press("Enter");
			await d.keys(readmeRest, 28);
			await d.wait(600);
			await d.say(2);
			await d.click(view.getByTestId("chat-composer-send"));
			await claudeTurn(d, "the README", async () =>
				(await changedFiles(p)).includes("README.md"),
			);
			await d.wait(1000);
			await d.click(rightTab(p, "Files"));
			await openFile(d, "README.md");
			const docker = p
				.getByTestId("markdown-preview")
				.filter({ visible: true })
				.getByText(/Docker/)
				.first();
			await docker.waitFor();
			await docker.scrollIntoViewIfNeeded();
			await d.point(docker, 700);
			await d.wait(3500);
			await closeTab(d, workTab(p, "README.md"));
			await d.click(chatTab(p));
			await d.say(3);
			await d.click(view.getByTestId("chat-composer-input"));
			await d.keys("/", 60);
			await view.getByRole("listbox", { name: "Commands" }).waitFor();
			await d.wait(2500);
			await d.press("Escape");
			await d.press("Backspace");
			await d.wait(600);
			await d.keys("! git status", 70);
			await d.wait(500);
			await d.press("Enter");
			const shell = view.getByTestId("chat-shell-output").last();
			await d.fast(() =>
				shell
					.getByText(/On branch/)
					.first()
					.waitFor({ timeout: 120_000 }),
			);
			await d.point(shell, 700);
			await d.wait(3000);
		},
	},
	{
		id: "s14",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(rightTab(p, "Checks"));
			await d.wait(1000);
			for (const id of ["tests", "lint", "build"]) {
				const state = p.getByTestId(`check-state-${id}`);
				if (!(await p.getByTestId(`check-run-${id}`).count()))
					throw new Error(`no ${id} check`);
				await d.click(p.getByTestId(`check-run-${id}`));
				await d.wait(1000);
				await d.fast(() => state.getByText("Passed").waitFor({ timeout: 180_000 }));
				await d.wait(1000);
			}
			await d.point(p.getByTestId("check-state-dev-server"), 700);
			await d.wait(2500);
		},
	},
	{
		id: "s15",
		run: async (d) => {
			const p = d.page;
			await d.click(chatTab(p));
			const view = chat(p);
			const options = view.getByTestId("composer-options");
			if ((await options.getAttribute("aria-expanded")) !== "true")
				await d.click(options);
			await d.say(1);
			await d.point(view.getByTestId("composer-context").first(), 800);
			await d.wait(3500);
			await d.say(2);
			await d.click(view.getByTestId("chat-composer-input"));
			await d.keys("/", 60);
			const commands = view.getByRole("listbox", { name: "Commands" });
			await commands.waitFor();
			const step = share(d, 2, 3, 1800);
			await d.wait(800);
			for (const name of ["/compact", "/handoff", "/clear"]) {
				await d.point(
					commands.getByRole("option", { name: new RegExp(`^${name}\\b`) }),
					600,
					false,
				);
				await d.wait(step);
			}
			await d.say(3);
			await d.keys("clear", 90);
			await d.wait(500);
			// Enter takes /clear from the menu, and Enter again sends it.
			await d.press("Enter");
			await d.wait(700);
			const input = view.getByTestId("chat-composer-input");
			if (((await input.textContent()) ?? "").includes("/clear"))
				await d.press("Enter");
			await view
				.getByTestId("chat-files-changed")
				.first()
				.waitFor({ state: "detached", timeout: 30_000 });
			await d.wait(1500);
			await d.point(view.getByTestId("composer-context").first(), 800);
			await d.wait(3000);
		},
	},
	{
		id: "s16",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await ask(d, commitPrompt);
			let said = false;
			// Beat 2 is about the commit card, whatever Claude asks first.
			await claudeTurn(
				d,
				"the commit and push",
				githubMoved,
				async (card) => {
					if (said || !/git commit/.test(card.text)) return;
					said = true;
					await d.say(2);
				},
				"Include it",
			);
			if (!said)
				throw new Error("the commit and push: Claude never asked before committing");
			await d.wait(1000);
			await d.say(3);
			await d.click(rightTab(p, "Files"));
			const changes = p.getByRole("button", { name: /^Changes \(0\)/ });
			await d.fast(() => changes.waitFor({ timeout: 30_000 }));
			await d.point(changes, 700);
			await d.wait(2000);
			await d.point(statusBar(p).getByText(/^main/), 700);
			await d.wait(1500);
			// The repository is private, so the terminal shows the commit on GitHub's main.
			await d.click(workTab(p, /^Terminal/));
			await d.click(p.locator(".pk-termgroup:not([hidden]) .xterm-screen").first());
			await runToPrompt(d, "clear && git log --oneline --decorate -3");
			await d.wait(4000);
		},
	},
	{
		id: "s17",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(rightTab(p, "Monitor"));
			// Node programs show by their thread name, MainThread; the dev server's
			// row is the clearest one to stop.
			const stop = p.getByRole("button", { name: /^Stop npm run dev / });
			await stop.waitFor({ timeout: 30_000 });
			await d.wait(3000);
			await d.say(2);
			const step = share(d, 2, 4, 2000);
			await d.point(p.getByRole("button", { name: /^Memory / }), 700);
			await d.wait(step);
			await d.point(p.getByRole("button", { name: /^Disk / }), 700);
			await d.wait(step);
			await d.point(p.getByRole("row").filter({ has: stop }), 700);
			await d.wait(step);
			await d.point(stop, 600);
			await d.wait(2500);
		},
	},
	{
		id: "s18",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(
				projectsNav(p).getByRole("button", { name: /^Actions for Riley Chen/ }),
			);
			await d.wait(500);
			await d.click(p.getByRole("menuitem", { name: "Recovery points…" }));
			const dialog = p.getByTestId("dialog-recovery-points");
			await dialog.getByTestId("recovery-list").waitFor();
			await d.wait(1500);
			const before = dialog
				.getByRole("row")
				.filter({ hasText: "Before Claude Code or Codex session" })
				.first();
			if (!(await before.count()))
				console.log(
					"demo: no recovery point made before the Claude session; showing the newest",
				);
			const session = (await before.count())
				? before
				: dialog.getByTestId("recovery-list").getByRole("row").nth(1);
			await d.point(session, 700);
			await d.wait(2500);
			await d.say(2);
			await d.point(session.getByRole("button", { name: /^Restore to / }), 600);
			await d.wait(share(d, 2, 1, 2500));
			await d.click(dialog.getByRole("button", { name: "Close" }));
			await dialog.waitFor({ state: "detached" });
			await d.wait(800);
		},
	},
	{
		id: "s19",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(
				projectsNav(p).getByRole("button", { name: /^Actions for Riley Chen/ }),
			);
			await d.wait(500);
			await d.click(p.getByRole("menuitem", { name: "Share with my instructors…" }));
			const dialog = p.getByTestId("dialog-share-project");
			await dialog.waitFor();
			await d.wait(2500);
			await d.click(dialog.getByTestId("share-start"));
			await dialog.getByTestId("share-stop").waitFor();
			await d.wait(2000);
			await d.press("Escape");
			await dialog.waitFor({ state: "detached" });
			const tag = projectsNav(p).getByText("Shared", { exact: true });
			await tag.waitFor();
			await d.point(tag, 700);
			await d.wait(2500);
		},
	},
	{
		id: "s20",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(p.getByTestId("workspace-status"));
			const dialog = p.getByTestId("dialog-workspace-status");
			await dialog.waitFor();
			await d.wait(1500);
			const keep = dialog.getByRole("region", { name: "Keep running" });
			await keep.scrollIntoViewIfNeeded();
			await d.point(keep, 700);
			await d.wait(1500);
			for (const choice of await keep.getByRole("button").all()) {
				await d.point(choice, 500);
				await d.wait(900);
			}
			await d.wait(1000);
			await d.press("Escape");
			await dialog.waitFor({ state: "detached" });
			await d.wait(1500);
		},
	},
];
