// The recorder's camera crew for the walk-through video (STORYBOARD.md, "How
// it gets made"): a drawn pointer that glides and ripples, typing at a
// typist's pace, fast-forward marks, the DevTools screencast that records the
// frames, each scene's start and end, and the files build.sh reads.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CDPSession, Locator, Page } from "@playwright/test";

// How much faster the video plays a wait wrapped in `fast`.
const speedUp = 8;

type Frame = { t: number; file: string };
type Mark = { name: "fast-start" | "fast-end"; t: number };
type SceneTimes = { id: string; start: number; end: number };
type Demo = {
	__demo: { move(x: number, y: number, ms: number): Promise<void>; ripple(): void };
};

const now = () => Date.now() / 1000;

export class Director {
	page: Page;
	readonly frames: Frame[] = [];
	private readonly marks: Mark[] = [];
	private readonly scenes: SceneTimes[] = [];
	private readonly casts = new Map<Page, CDPSession>();
	private startedAt = 0;

	constructor(
		page: Page,
		private readonly record: boolean,
		private readonly out: string,
		// Each scene's narration length in seconds; a recorded scene lasts at least that long.
		private readonly clipSeconds: Map<string, number>,
	) {
		this.page = page;
	}

	wait(ms: number) {
		return this.page.waitForTimeout(ms);
	}

	// Glides the drawn pointer to a control, as a hand would. With `mouse`
	// false the real mouse stays put, so nothing it crosses reacts to hover.
	async point(loc: Locator, ms = 650, mouse = true) {
		await loc.scrollIntoViewIfNeeded();
		const box = await loc.boundingBox();
		if (!box) throw new Error(`nothing on screen to point at: ${loc}`);
		const x = box.x + Math.min(box.width / 2, 60 + box.width * 0.2);
		const y = box.y + box.height / 2;
		await this.page.evaluate(
			([x, y, ms]) => (window as unknown as Demo).__demo.move(x, y, ms),
			[x, y, ms],
		);
		if (mouse) await this.page.mouse.move(x, y);
	}

	ripple() {
		return this.page.evaluate(() => (window as unknown as Demo).__demo.ripple());
	}

	async click(loc: Locator, ms?: number) {
		await this.point(loc, ms);
		await this.wait(120);
		await this.ripple();
		await loc.click();
	}

	// Drags a control sideways by dx pixels, the drawn pointer moving with it.
	// Returns how far it really moved, since a pane stops at its limit.
	async drag(loc: Locator, dx: number, ms = 700): Promise<number> {
		await this.point(loc);
		const box = await loc.boundingBox();
		if (!box) throw new Error(`nothing on screen to drag: ${loc}`);
		const x = box.x + box.width / 2;
		const y = box.y + box.height / 2;
		await this.page.mouse.move(x, y);
		await this.page.mouse.down();
		await Promise.all([
			this.page.evaluate(
				([x, y, ms]) => (window as unknown as Demo).__demo.move(x, y, ms),
				[x + dx, y, ms],
			),
			this.page.mouse.move(x + dx, y, { steps: 20 }),
		]);
		await this.page.mouse.up();
		const after = await loc.boundingBox();
		return (after?.x ?? box.x) - box.x;
	}

	// Clicks a field and types into it at a typist's pace.
	async type(loc: Locator, text: string, delay = 45) {
		await this.click(loc);
		await loc.pressSequentially(text, { delay });
	}

	// Types at the keyboard's focus, such as a terminal.
	async keys(text: string, delay = 45) {
		await this.page.keyboard.type(text, { delay });
	}

	// A key press, with a ripple where the pointer rests so the viewer sees it.
	async press(key: string) {
		await this.ripple();
		await this.page.keyboard.press(key);
	}

	// A wait the video plays `speedUp` times faster.
	async fast<T>(fn: () => Promise<T>): Promise<T> {
		this.marks.push({ name: "fast-start", t: now() });
		try {
			return await fn();
		} finally {
			this.marks.push({ name: "fast-end", t: now() });
		}
	}

	// Seconds of finished video between two moments, after fast-forwarding.
	private videoSeconds(from: number, to: number): number {
		let seconds = to - from;
		for (let i = 0; i < this.marks.length; i++) {
			const mark = this.marks[i];
			if (mark?.name !== "fast-start") continue;
			const a = Math.max(mark.t, from);
			const b = Math.min(this.marks[i + 1]?.t ?? to, to);
			if (b > a) seconds -= (b - a) * (1 - 1 / speedUp);
		}
		return seconds;
	}

	// Starts the recording clock; scene times count from here.
	async start() {
		await this.watch(this.page);
		this.startedAt = now();
	}

	// Runs one scene. Recording, it holds on the result until the scene's
	// narration has had its time; checking, it saves a screenshot instead.
	async scene(id: string, run: (d: Director) => Promise<void>) {
		const start = now();
		try {
			await run(this);
		} catch (error) {
			await this.page
				.screenshot({ path: join(this.out, "shots", `${id}-failed.png`) })
				.catch(() => {});
			const tree = await this.page
				.locator("body")
				.ariaSnapshot()
				.catch(() => "");
			writeFileSync(join(this.out, "shots", `${id}-failed.txt`), tree);
			throw error;
		}
		if (this.record) {
			const left = (this.clipSeconds.get(id) ?? 0) - this.videoSeconds(start, now());
			if (left > 0) await this.wait(left * 1000);
		} else {
			await this.shot(id);
		}
		this.scenes.push({ id, start, end: now() });
	}

	async shot(name: string) {
		if (this.record) return;
		mkdirSync(join(this.out, "shots"), { recursive: true });
		await this.page.screenshot({ path: join(this.out, "shots", `${name}.png`) });
	}

	// Records a page's frames: the screencast follows whichever page the
	// viewer sees, so a second tab is watched while it is in front.
	async watch(page: Page) {
		if (!this.record || this.casts.has(page)) return;
		const cdp = await page.context().newCDPSession(page);
		cdp.on("Page.screencastFrame", (f) => {
			// Written as it arrives: a whole take held in memory would be gigabytes.
			const file = join(
				this.out,
				"frames",
				`f${String(this.frames.length).padStart(6, "0")}.jpg`,
			);
			writeFileSync(file, Buffer.from(f.data, "base64"));
			this.frames.push({ t: f.metadata.timestamp ?? now(), file });
			cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
		});
		await cdp.send("Page.startScreencast", {
			format: "jpeg",
			quality: 92,
			maxWidth: 1920,
			maxHeight: 1080,
			everyNthFrame: 1,
		});
		this.casts.set(page, cdp);
	}

	async unwatch(page: Page) {
		const cdp = this.casts.get(page);
		if (!cdp) return;
		this.casts.delete(page);
		await cdp.send("Page.stopScreencast").catch(() => {});
		await cdp.detach().catch(() => {});
	}

	// Writes timeline.json (scene times in walk-through seconds) and, when
	// recording, the frames and concat.txt, ffmpeg's frame list with each
	// fast-forward span shortened.
	async finish() {
		const end = now();
		for (const page of [...this.casts.keys()]) await this.unwatch(page);
		const at = (t: number) => this.videoSeconds(this.startedAt, t);
		const timeline = {
			scenes: this.scenes.map((s) => ({
				id: s.id,
				start: Number(at(s.start).toFixed(3)),
				end: Number(at(s.end).toFixed(3)),
			})),
		};
		writeFileSync(
			join(this.out, "timeline.json"),
			`${JSON.stringify(timeline, null, 2)}\n`,
		);
		if (!this.record) return;
		const kept = this.frames
			.filter((f) => f.t >= this.startedAt - 0.05 && f.t <= end)
			.sort((a, b) => a.t - b.t);
		if (kept.length === 0) throw new Error("the screencast recorded no frames");
		const lines: string[] = [];
		kept.forEach((frame, i) => {
			const next = kept[i + 1]?.t ?? end;
			lines.push(
				`file '${frame.file}'`,
				`duration ${Math.max(at(next) - at(frame.t), 0.001).toFixed(4)}`,
			);
		});
		lines.push(lines[lines.length - 2] ?? "");
		writeFileSync(join(this.out, "concat.txt"), `${lines.join("\n")}\n`);
	}
}

// Runs in every top-level page: a drawn mouse pointer, since a scripted
// browser shows none, kept across page loads in sessionStorage.
export function overlay() {
	if (window.top !== window) return;
	const key = "__demo";
	const state = (): { x?: number; y?: number } => {
		try {
			return JSON.parse(sessionStorage.getItem(key) || "{}");
		} catch {
			return {};
		}
	};
	const save = (o: object) => {
		try {
			sessionStorage.setItem(key, JSON.stringify({ ...state(), ...o }));
		} catch {
			// nothing to keep
		}
	};
	let cx = 0;
	let cy = 0;
	const place = (x: number, y: number) => {
		cx = x;
		cy = y;
		const c = document.getElementById("demo-cursor");
		if (c) c.style.transform = `translate(${x - 5}px,${y - 3}px)`;
	};
	const build = () => {
		if (document.getElementById("demo-cursor")) return;
		const css = document.createElement("style");
		css.textContent = `
      #demo-cursor{position:fixed;left:0;top:0;width:28px;height:28px;z-index:2147483647;pointer-events:none;will-change:transform;filter:drop-shadow(0 2px 3px rgba(0,0,0,.55))}
      #demo-cursor svg{display:block}
      .demo-ripple{position:fixed;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:3px solid #f4b942;z-index:2147483646;pointer-events:none;animation:demo-rip .5s ease-out forwards}
      @keyframes demo-rip{from{transform:scale(.3);opacity:1}to{transform:scale(1.4);opacity:0}}`;
		document.documentElement.appendChild(css);
		const c = document.createElement("div");
		c.id = "demo-cursor";
		c.innerHTML =
			'<svg width="28" height="28" viewBox="0 0 28 28"><path d="M5 3 L5 23 L10 18.5 L13.5 26 L17 24.5 L13.6 17.2 L20.5 17 Z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
		document.documentElement.appendChild(c);
		const s = state();
		place(s.x ?? innerWidth * 0.6, s.y ?? innerHeight / 2);
	};
	(window as unknown as Demo).__demo = {
		move(x, y, ms) {
			build();
			const x0 = cx;
			const y0 = cy;
			const t0 = performance.now();
			const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
			return new Promise((done) => {
				const step = (now: number) => {
					const t = Math.min(1, (now - t0) / ms);
					const e = ease(t);
					// A slight arc, like a hand.
					const arc =
						Math.sin(Math.PI * t) * Math.min(60, Math.hypot(x - x0, y - y0) * 0.08);
					place(x0 + (x - x0) * e, y0 + (y - y0) * e - arc);
					save({ x: cx, y: cy });
					if (t < 1) requestAnimationFrame(step);
					else done();
				};
				requestAnimationFrame(step);
			});
		},
		ripple() {
			build();
			const r = document.createElement("div");
			r.className = "demo-ripple";
			r.style.left = `${cx}px`;
			r.style.top = `${cy}px`;
			document.documentElement.appendChild(r);
			setTimeout(() => r.remove(), 600);
		},
	};
	if (document.readyState === "loading")
		document.addEventListener("DOMContentLoaded", build);
	else build();
}
