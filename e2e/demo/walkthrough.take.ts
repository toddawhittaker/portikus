/// <reference types="node" />
// The student walk-through video, scene by scene (e2e/demo/STORYBOARD.md),
// recorded against the rehearsal VM that setup-take.sh prepared.
// `make demo-check` runs it without recording and saves a screenshot after
// each scene in .cache/demo/shots; `make demo` records it (DEMO_RECORD=1)
// and build.sh assembles the video.
//
// Controls are found by role and name as the e2e tests do, so a renamed
// control stops the run at that scene instead of recording the wrong thing.
// Claude's replies differ between takes, so its scenes wait on outcomes (a
// file changed, the tests pass, a commit on GitHub), never on its words.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "@playwright/test";
import { renderCards } from "./cards";
import { type Clip, clockMark, Director, overlay } from "./director";
import { claudeScenes } from "./scenes-claude";
import { tourScenes } from "./scenes-tour";
import { asStudent, out, repo, take, warmSocket } from "./take";

const record = process.env.DEMO_RECORD === "1";
const narration = process.env.DEMO_NARRATION || "draft";

// 1440 x 810 CSS pixels at 4/3 scale: 1920 x 1080 frames with readable text.
const viewport = { width: 1440, height: 810 };
const scale = 4 / 3;

// Each scene's narration clips, beat 1 first (STORYBOARD.md, "Beats"). A
// manifest written before speech ends were measured counts the whole clip.
function narrationClips(): Map<string, Clip[]> {
	const file = join(out, "narration", narration, "manifest.json");
	if (!existsSync(file)) {
		if (record)
			throw new Error(`no narration at ${file}; run make demo-narration first`);
		return new Map();
	}
	const manifest: {
		scenes: {
			id: string;
			beats: { n: number; seconds: number; speechEnd?: number }[];
		}[];
	} = JSON.parse(readFileSync(file, "utf8"));
	return new Map(
		manifest.scenes.map((s) => [
			s.id,
			s.beats.map((b) => ({ seconds: b.seconds, speechEnd: b.speechEnd ?? b.seconds })),
		]),
	);
}

const scenes = [...tourScenes, ...claudeScenes];

// Seconds of silence after a scene that ends a topic, before the next one
// speaks; scenes that flow into the next have none. Bringing in Claude is
// the biggest change of all.
const pauseAfter: Record<string, number> = {
	s01: 2,
	s02: 2,
	s04: 2,
	s06: 2,
	s07: 2.5,
	s10: 2,
	s11: 2,
	s12: 2,
	s14: 2,
	s15: 2,
	s16: 2,
	s17: 2,
	s18: 2,
	s19: 2,
};

// The least silence, in seconds, from one beat's last words to the next beat
// in a scene, and after the title card's words; build.sh reads it from
// timeline.json.
const breath = 0.6;

test("the student walk-through", async ({ browser }) => {
	test.setTimeout(90 * 60_000);
	for (const dir of ["shots", "frames"]) {
		rmSync(join(out, dir), { recursive: true, force: true });
		mkdirSync(join(out, dir), { recursive: true });
	}
	const clips = narrationClips();
	if (record) {
		const cardPage = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
		await renderCards(cardPage, repo, out);
		await cardPage.close();
	}
	const ctx = await browser.newContext({
		baseURL: `https://${take.site}`,
		storageState: join(out, "storage-state.json"),
		ignoreHTTPSErrors: true,
		colorScheme: "dark",
		viewport,
		deviceScaleFactor: scale,
	});
	await ctx.addInitScript(overlay, clockMark);
	const page = await ctx.newPage();
	page.setDefaultTimeout(30_000);
	// A diff that fails to load is reported with its status and error, never
	// the file's contents, which only a successful answer carries.
	const isDiff = (url: string) => /\/git\/diff\?/.test(url);
	page.on("response", async (r) => {
		if (!isDiff(r.url()) || r.status() < 400) return;
		const body = (await r.text().catch(() => "")).slice(0, 200);
		console.log(
			`demo: git diff answered ${r.status()} at ${new Date().toISOString()}: ${body}`,
		);
	});
	page.on("requestfailed", (r) => {
		if (isDiff(r.url()))
			console.log(
				`demo: git diff request failed at ${new Date().toISOString()}: ${r.failure()?.errorText}`,
			);
	});
	const d = new Director(page, record, out, clips, breath);
	try {
		await page.goto(
			`/workspaces/${take.workspaceId}/projects/${take.projects["lab-02-html"]}`,
		);
		await page.getByRole("region", { name: "Starting your workspace" }).waitFor();
		await d.start();
		for (const scene of scenes) {
			await test.step(scene.id, () =>
				d.scene(scene.id, scene.run, pauseAfter[scene.id]),
			);
		}
		await d.finish();
	} finally {
		await asStudent(`tmux -L ${warmSocket} kill-server`).catch(() => "");
		await ctx.close();
	}
});
