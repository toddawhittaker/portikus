// The recorder's camera crew for the walk-through video (STORYBOARD.md, "How
// it gets made"): a drawn pointer that glides and ripples, typing at a
// typist's pace, fast-forwards and held frames, the DevTools screencast that
// records the frames, each scene's start, end and narration beats, the
// moments a key is typed, and the files build.sh reads.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CDPSession, Locator, Page } from "@playwright/test";
import { lateBy, readClock, showFrames, spanSpeed, topUp, VideoClock } from "./clock";

// Before a hold, the ripple, a key's sound and the last frame settle.
const settleMs = 600;
// The least a `linger` lets the viewer look once the narrator is done.
const glanceMs = 600;

type Frame = { t: number; file: string };
type Box = { x: number; y: number; width: number; height: number };

// Keys closer together than this are one typing burst.
const burstGap = 0.5;

// Where the page draws its own clock (overlay), in CSS pixels, inside the
// status bar's empty middle; build.sh paints it out. Two squares, each
// holding one aligned 8 x 8 block that JPEG keeps as a single grey: the
// first gives the milliseconds, the second the second, modulo 5.
export const clockMark = { x: 486, y: 790, size: 12, gap: 4 };
// The aligned blocks inside the two squares, as read back from the frames.
const markBlocks = { x: 488, y: 792, second: 504 };

// The box being typed into: the focused field, or for a terminal, whose
// focus is a hidden textarea that ignores the terminal's zoom, the row from
// the drawn cursor to the screen's right edge.
const typedBox = (): Box | undefined => {
	const el = document.activeElement as HTMLElement | null;
	if (!el || el === document.body) return undefined;
	const cursor = el.closest(".xterm")?.querySelector(".xterm-cursor");
	const screen = el.closest(".xterm")?.querySelector(".xterm-screen");
	if (cursor && screen) {
		const c = cursor.getBoundingClientRect();
		const s = screen.getBoundingClientRect();
		return { x: c.x - 2, y: c.y - 2, width: s.right - c.x, height: c.height + 4 };
	}
	const r = el.getBoundingClientRect();
	return { x: r.x, y: r.y, width: r.width, height: r.height };
};
type Beat = { n: number; t: number };
// A beat's narration clip: its length, and where its speech stops inside it.
export type Clip = { seconds: number; speechEnd: number };
type SceneTimes = { id: string; start: number; end: number; beats: Beat[] };
type Demo = {
	__demo: { move(x: number, y: number, ms: number): Promise<void>; ripple(): void };
};

const now = () => Date.now() / 1000;

export class Director {
	page: Page;
	readonly frames: Frame[] = [];
	private readonly scenes: SceneTimes[] = [];
	private readonly casts = new Map<Page, CDPSession>();
	private clock = new VideoClock(0);
	// The first key of each typing burst and the box typed into, for the
	// sound and picture check (sync-check.py).
	private readonly bursts: { t: number; box: Box }[] = [];
	private lastKey = 0;
	private current: SceneTimes | undefined;
	private inFast = false;
	// The pause owed after the last scene: topped up by a hold at its end once
	// the next scene's first beat starts.
	private pause:
		| { t: number; last: Beat; speechEnd: number; seconds: number }
		| undefined;
	// Moments a key was typed at normal speed, and which of them were Enter or space.
	private readonly keyTimes: number[] = [];
	private readonly heavyKeyTimes: number[] = [];
	// Every permission card Claude showed, for the report (cards.json).
	readonly cards: { scene: string; text: string }[] = [];

	constructor(
		page: Page,
		private readonly record: boolean,
		private readonly out: string,
		// Each scene's narration clips, beat 1 first; empty without narration.
		private readonly clips: Map<string, Clip[]>,
		// The least silence, in seconds, from one beat's last words to the next beat.
		private readonly breath: number,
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
		await this.point(loc, ms);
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
	async type(loc: Locator, text: string, delay = 45, ms?: number) {
		await this.click(loc, ms);
		await this.keys(text, delay);
	}

	// Types at the keyboard's focus, such as a terminal, one key at a time,
	// noting each key for the typing sound.
	async keys(text: string, delay = 45) {
		if (!this.inFast && now() - this.lastKey > burstGap) {
			const box = await this.page.evaluate(typedBox).catch(() => undefined);
			if (box) this.bursts.push({ t: now(), box });
		}
		for (const key of text) {
			this.keyTyped(key === " ");
			await this.page.keyboard.type(key);
			await this.wait(delay);
		}
	}

	// A key press, with a ripple where the pointer rests so the viewer sees it.
	async press(key: string) {
		await this.ripple();
		this.keyTyped(key === "Enter" || key === " ");
		await this.page.keyboard.press(key);
	}

	// A key in a sped-up span gets no sound.
	private keyTyped(heavy: boolean) {
		if (this.inFast) return;
		const t = now();
		this.lastKey = t;
		this.keyTimes.push(t);
		if (heavy) this.heavyKeyTimes.push(t);
	}

	// Starts narration beat n of the scene (STORYBOARD.md, "Beats"), once the
	// previous beat has finished playing in the video. Scenes call it as the
	// action the paragraph talks about begins, in paragraph order.
	async say(n: number) {
		const scene = this.current;
		if (!scene) throw new Error(`beat ${n} said outside a scene`);
		if (n !== scene.beats.length + 1)
			throw new Error(
				`${scene.id}: beat ${n} said, but beat ${scene.beats.length + 1} is next`,
			);
		if (this.inFast)
			throw new Error(`${scene.id}: beat ${n} would start inside a sped-up span`);
		const previous = scene.beats.at(-1);
		if (this.record && previous) {
			await this.untilBeatEnds(scene.id, previous);
			const speechEnd = this.clips.get(scene.id)?.[previous.n - 1]?.speechEnd ?? 0;
			const wait = topUp(this.at(previous.t) + speechEnd, this.at(now()), this.breath);
			if (wait > 0) await this.wait(wait * 1000);
		}
		const t = now();
		const pause = this.pause;
		if (n === 1 && pause) {
			this.pause = undefined;
			const hold = topUp(
				this.at(pause.last.t) + pause.speechEnd,
				this.at(t),
				pause.seconds,
			);
			if (hold > 0.05) this.clock.holds.push({ t: pause.t, seconds: hold });
		}
		scene.beats.push({ n, t });
	}

	// Beat n's length in seconds while recording, so a scene can spread its
	// pointing across what the narrator says; 0 when checking.
	beatLength(n: number): number {
		if (!this.record || !this.current) return 0;
		return this.clips.get(this.current.id)?.[n - 1]?.seconds ?? 0;
	}

	// Video seconds until a beat's clip has finished; 0 or less once it has.
	private talkLeft(id: string, beat: Beat): number {
		const seconds = this.clips.get(id)?.[beat.n - 1]?.seconds ?? 0;
		return this.at(beat.t) + seconds - this.at(now());
	}

	// Video seconds of the current scene's narration still to play.
	private currentTalkLeft(): number {
		const scene = this.current;
		const beat = scene?.beats.at(-1);
		return this.record && scene && beat ? this.talkLeft(scene.id, beat) : 0;
	}

	// Waits, at normal speed, until a beat's clip has finished in video time.
	private async untilBeatEnds(id: string, beat: Beat) {
		const left = this.talkLeft(id, beat);
		if (left > 0) await this.wait(left * 1000);
	}

	// Waits, at normal speed, until the current beat has finished.
	async untilQuiet() {
		const scene = this.current;
		const beat = scene?.beats.at(-1);
		if (this.record && scene && beat) await this.untilBeatEnds(scene.id, beat);
	}

	// Lets the viewer look for up to ms, but only a glance once the narrator
	// has finished: an idle screen with no voice is dead air.
	linger(ms: number) {
		const left = this.currentTalkLeft() * 1000;
		return this.wait(Math.min(ms, Math.max(left, 0) + glanceMs));
	}

	// Freezes the picture until the current beat has finished: the video
	// holds this frame while the take carries on, so Claude or a build can
	// keep changing the screen without running ahead of the narrator. Call it
	// when the screen is calm: the new thing drawn and the pointer at rest.
	async hold() {
		if (this.inFast) throw new Error("a hold inside a sped-up span");
		if (!this.record || !this.current?.beats.length) return;
		await this.wait(settleMs);
		const left = this.currentTalkLeft();
		if (left > 0.05) this.clock.holds.push({ t: now(), seconds: left });
	}

	// A permission card Claude showed, kept for the report.
	cardSeen(text: string) {
		const scene = this.current?.id ?? "?";
		this.cards.push({ scene, text });
		console.log(`demo: permission card in ${scene}: ${text}`);
	}

	// A wait the video fast-forwards: eight times faster while the narrator
	// talks over it, and faster still if it would outlast the narration.
	async fast<T>(fn: () => Promise<T>): Promise<T> {
		if (this.inFast) return fn();
		const from = now();
		const talkLeft = this.currentTalkLeft();
		this.inFast = true;
		try {
			return await fn();
		} finally {
			this.inFast = false;
			const to = now();
			this.clock.spans.push({ from, to, speed: spanSpeed(to - from, talkLeft) });
		}
	}

	// A moment as seconds of the walk-through video.
	private at(t: number): number {
		return this.clock.at(t);
	}

	// Starts the recording clock; scene times count from here.
	async start() {
		await this.watch(this.page);
		this.clock = new VideoClock(now());
	}

	// Runs one scene. Every beat of its narration must be said; recording, the
	// scene holds on the result until the last beat has finished, and
	// checking, it saves a screenshot instead. After a change of topic,
	// `pauseAfter` seconds of silence follow its last words: its final frame
	// is held for whatever the next scene's lead-in leaves short.
	async scene(id: string, run: (d: Director) => Promise<void>, pauseAfter = 0) {
		const scene: SceneTimes = { id, start: now(), end: 0, beats: [] };
		this.current = scene;
		try {
			await run(this);
			const beats = this.clips.get(id);
			if (beats && beats.length !== scene.beats.length)
				throw new Error(
					`${id}: ${scene.beats.length} beats said, but the narration has ${beats.length}`,
				);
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
		const last = scene.beats.at(-1);
		if (this.record && last) await this.untilBeatEnds(id, last);
		if (!this.record) await this.shot(id);
		scene.end = now();
		const clip = last && this.clips.get(id)?.[last.n - 1];
		// The hold goes a millisecond before the end, so a next scene that
		// speaks at once still comes after it.
		this.pause =
			this.record && last && clip && pauseAfter > 0
				? { t: scene.end - 0.001, last, speechEnd: clip.speechEnd, seconds: pauseAfter }
				: undefined;
		this.scenes.push(scene);
		this.current = undefined;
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

	// Places every frame at the moment its picture was drawn in the page, not
	// when Chrome sent it. Under load the screencast shows the page a second
	// or more late, which put the picture behind the typing and narration;
	// the page's own clock, drawn into each frame by the overlay, says how
	// late. A frame whose clock cannot be read keeps the last lateness seen.
	private placeFramesByContent() {
		if (this.frames.length === 0) return;
		const raw = execFileSync(
			"ffmpeg",
			[
				"-loglevel",
				"error",
				"-f",
				"image2",
				"-i",
				join(this.out, "frames", "f%06d.jpg"),
				"-vf",
				`crop=24:8:${markBlocks.x}:${markBlocks.y},format=gray`,
				"-f",
				"rawvideo",
				"-",
			],
			{ maxBuffer: 1 << 30 },
		);
		const mean = (frame: number, from: number) => {
			let sum = 0;
			for (let row = 0; row < 8; row++)
				for (let col = from; col < from + 8; col++)
					sum += raw[frame * 192 + row * 24 + col] ?? 0;
			return sum / 64;
		};
		let late = 0;
		let unread = 0;
		const lates: number[] = [];
		this.frames.forEach((frame, i) => {
			const shown = readClock(mean(i, 0), mean(i, markBlocks.second - markBlocks.x));
			const lateness = shown === undefined ? undefined : lateBy(frame.t, shown);
			if (lateness === undefined) unread++;
			else late = lateness;
			lates.push(late);
			frame.t -= late;
		});
		lates.sort((a, b) => a - b);
		console.log(
			`demo: frames showed the page late by ${lates[lates.length >> 1]?.toFixed(3)} s typically, ${lates.at(-1)?.toFixed(3)} s at worst; ${unread} of ${this.frames.length} frames had no readable clock`,
		);
	}

	// Writes timeline.json (scene, beat, key and hold times in walk-through
	// seconds), cards.json, and, when recording, concat.txt, ffmpeg's frame
	// list with each fast-forward shortened and each held frame lengthened.
	async finish() {
		const end = now();
		for (const page of [...this.casts.keys()]) await this.unwatch(page);
		if (this.record) this.placeFramesByContent();
		const at = (t: number) => Number(this.at(t).toFixed(3));
		const timeline = {
			scenes: this.scenes.map((s) => ({
				id: s.id,
				start: at(s.start),
				end: at(s.end),
				beats: s.beats.map((b) => ({ n: b.n, start: at(b.t) })),
			})),
			keys: this.keyTimes.map(at),
			heavyKeys: this.heavyKeyTimes.map(at),
			bursts: this.bursts.map((b) => ({ start: at(b.t), box: b.box })),
			clockMark,
			breath: this.breath,
			holds: this.clock.holds.map((h) => ({
				start: at(h.t),
				seconds: Number(h.seconds.toFixed(3)),
			})),
		};
		writeFileSync(
			join(this.out, "cards.json"),
			`${JSON.stringify(this.cards, null, 2)}\n`,
		);
		writeFileSync(
			join(this.out, "timeline.json"),
			`${JSON.stringify(timeline, null, 2)}\n`,
		);
		if (!this.record) return;
		const kept = this.frames
			.filter((f) => f.t >= this.clock.start - 0.05 && f.t <= end)
			.sort((a, b) => a.t - b.t);
		if (kept.length === 0) throw new Error("the screencast recorded no frames");
		const lines: string[] = [];
		for (const frame of showFrames(
			kept.map((f) => ({ file: f.file, at: this.at(f.t) })),
			this.at(end),
		)) {
			lines.push(`file '${frame.file}'`, `duration ${frame.seconds.toFixed(6)}`);
		}
		lines.push(lines[lines.length - 2] ?? "");
		writeFileSync(join(this.out, "concat.txt"), `${lines.join("\n")}\n`);
	}
}

// Runs in every top-level page: a drawn mouse pointer, since a scripted
// browser shows none, kept across page loads in sessionStorage.
export function overlay(mark: typeof clockMark) {
	if (window.top !== window) return;
	// The page's clock, drawn on every animation frame (clock.ts, readClock).
	const drawClock = () => {
		if (document.getElementById("demo-clock-ms")) return;
		const squares = ["demo-clock-ms", "demo-clock-s"].map((id, i) => {
			const el = document.createElement("div");
			el.id = id;
			el.style.cssText = `position:fixed;left:${mark.x + i * (mark.size + mark.gap)}px;top:${mark.y}px;width:${mark.size}px;height:${mark.size}px;z-index:2147483646;pointer-events:none`;
			document.documentElement.appendChild(el);
			return el;
		});
		const tick = () => {
			const t = Date.now();
			const ms = Math.round(20 + ((t % 1000) / 1000) * 215);
			const s = 20 + (Math.floor(t / 1000) % 5) * 50;
			const [a, b] = squares;
			if (a) a.style.background = `rgb(${ms},${ms},${ms})`;
			if (b) b.style.background = `rgb(${s},${s},${s})`;
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	};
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
	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", build);
		document.addEventListener("DOMContentLoaded", drawClock);
	} else {
		build();
		drawClock();
	}
}
