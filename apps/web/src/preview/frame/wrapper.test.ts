import { afterEach, describe, expect, it, vi } from "vitest";
import { PICK_PNG_MAX_BYTES, parseWrapperMessage } from "../pick/messages.js";
import { PREVIEW_FRAME_ALLOW } from "../previewAllow.js";
import {
	parsePortikusOrigin,
	STANDALONE_MESSAGE,
	startWrapper,
	WRAPPER_CONFIG_PATH,
} from "./wrapper.js";

const PORTIKUS = "https://portikus.example";
const A = "pick-a";
const B = "pick-b";
const start = (pickId = A) => ({ v: 1, type: "start", pickId });
const stop = (pickId = A) => ({ v: 1, type: "stop", pickId });

const configAnswer = (body: unknown = { portikusOrigin: PORTIKUS }, ok = true) =>
	vi.fn(async () => ({ ok, json: async () => body }) as Response);

afterEach(() => {
	document.body.innerHTML = "";
});

interface MountOptions {
	draw?: () => Promise<ArrayBuffer | undefined>;
	fetch?: ReturnType<typeof vi.fn>;
}

/** A wrapper running in a frame of the test page, which plays the Portikus page. */
async function mount({
	draw = vi.fn(async () => undefined as ArrayBuffer | undefined),
	fetch = configAnswer(),
}: MountOptions = {}) {
	const outer = document.createElement("iframe");
	document.body.append(outer);
	const win = outer.contentWindow as Window;
	// The armed replies are kept apart, so the other tests see only what they ask about.
	const posted: unknown[] = [];
	const armed: unknown[] = [];
	const targets: unknown[] = [];
	vi.spyOn(win.parent, "postMessage").mockImplementation(
		(message: unknown, target: unknown) => {
			(message as { type: string }).type === "armed"
				? armed.push(message)
				: posted.push(message);
			targets.push(target);
		},
	);
	startWrapper(win, {
		draw,
		hoverIntervalMs: 0,
		fetch: fetch as unknown as typeof globalThis.fetch,
	});
	// The configuration answers on a later turn.
	await new Promise((done) => setTimeout(done, 0));
	const app = win.document.querySelector("iframe.app") as HTMLIFrameElement;
	// jsdom does not load "/", so the app's document is filled by hand.
	const appDoc = app.contentDocument as Document;
	appDoc.open();
	appDoc.write("<!doctype html><html><body><p>App</p></body></html>");
	appDoc.close();
	const send = (data: unknown, source: unknown = win.parent, origin = PORTIKUS) =>
		win.dispatchEvent(
			new MessageEvent("message", { data, source: source as Window, origin }),
		);
	return { win, app, posted, armed, targets, send, draw, fetch };
}

const types = (posted: unknown[]) =>
	posted.map((message) => (message as { type: string }).type);

describe("startWrapper", () => {
	it("makes no inner frame when opened as a normal page", () => {
		const outer = document.createElement("iframe");
		document.body.append(outer);
		const win = outer.contentWindow as Window;
		Object.defineProperty(win, "parent", { value: win });
		startWrapper(win);
		expect(win.document.querySelector("iframe")).toBeNull();
		expect(win.document.body.textContent).toBe(STANDALONE_MESSAGE);
	});

	it("holds the app at / with the preview's allow list, and posts nothing on load", async () => {
		const { app, posted } = await mount();
		expect(app.getAttribute("src")).toBe("/");
		expect(app.allow).toBe(PREVIEW_FRAME_ALLOW);
		app.dispatchEvent(new Event("load"));
		app.dispatchEvent(new Event("load"));
		expect(posted).toEqual([]);
	});

	it("leaves pick mode and posts cancelled when the app loads a new page", async () => {
		const { win, app, send, posted } = await mount();
		app.dispatchEvent(new Event("load"));
		send(start());
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
		app.dispatchEvent(new Event("load"));
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		expect(types(posted)).toEqual(["cancelled"]);
		// The next start reads the new page.
		send(start());
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
	});

	it("posts cancelled when the pick cannot be built", async () => {
		const { win, send, posted } = await mount({
			draw: vi.fn(async () => {
				throw new Error("draw failed");
			}),
		});
		send(start());
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await vi.waitFor(() => expect(types(posted)).toContain("cancelled"));
		expect(types(posted)).not.toContain("picked");
	});

	it("starts the keyboard at the app's last focused element after focus left the frame", async () => {
		const { win, app, send, posted } = await mount();
		app.dispatchEvent(new Event("load"));
		const appDoc = app.contentDocument as Document;
		appDoc.body.innerHTML = `<button id="b">B</button><p>Other</p>`;
		const button = appDoc.querySelector("button") as HTMLElement;
		button.focus();
		// Pressing the Portikus button moves focus out; the app's body reads as focused.
		button.blur();
		expect(appDoc.activeElement).toBe(appDoc.body);
		send(start());
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await vi.waitFor(() => expect(types(posted)).toContain("picked"));
		const pick = posted.find((m) => (m as { type: string }).type === "picked");
		expect(pick).toMatchObject({ selector: "#b" });
	});

	it("starts at the body when the last focused element is gone", async () => {
		const { win, app, send, posted } = await mount();
		app.dispatchEvent(new Event("load"));
		const appDoc = app.contentDocument as Document;
		appDoc.body.innerHTML = `<button id="b">B</button>`;
		const button = appDoc.querySelector("button") as HTMLElement;
		button.focus();
		button.remove();
		send(start());
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await vi.waitFor(() => expect(types(posted)).toContain("picked"));
		const pick = posted.find((m) => (m as { type: string }).type === "picked");
		expect(pick).toMatchObject({ tag: "body" });
	});

	it("ignores start from any source other than its parent", async () => {
		const { win, send } = await mount();
		send(start(), win);
		send(start(), null);
		expect(win.document.querySelector(".pick-layer")).toBeNull();
	});

	it("ignores a start that does not fit the schema", async () => {
		const { win, send } = await mount();
		send({ v: 2, type: "start", pickId: A });
		send({ ...start(), extra: true });
		send({ v: 1, type: "start" });
		expect(win.document.querySelector(".pick-layer")).toBeNull();
	});

	it("ignores stop from another source, and leaves on stop from its parent", async () => {
		const { win, send, posted } = await mount();
		send(start());
		send(stop(), win);
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
		send(stop());
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		expect(types(posted)).not.toContain("cancelled");
	});

	it("starts only one pick mode at a time", async () => {
		const { win, send } = await mount();
		send(start());
		send(start());
		expect(win.document.querySelectorAll(".pick-layer")).toHaveLength(1);
		send(start(B));
		expect(win.document.querySelectorAll(".pick-layer")).toHaveLength(1);
	});

	it("posts cancelled on Escape", async () => {
		const { win, send, posted } = await mount();
		send(start());
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(posted).toContainEqual({
			v: 1,
			type: "cancelled",
			pickId: A,
			focusInApp: false,
		});
		expect(win.document.querySelector(".pick-layer")).toBeNull();
	});

	it("gives the keyboard back to the app element that had it on Escape", async () => {
		const { win, app, send, posted } = await mount();
		app.dispatchEvent(new Event("load"));
		const appDoc = app.contentDocument as Document;
		appDoc.body.innerHTML = `<button id="b">B</button>`;
		const button = appDoc.querySelector("button") as HTMLElement;
		button.focus();
		button.blur();
		send(start());
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(appDoc.activeElement).toBe(button);
		expect(posted).toContainEqual({
			v: 1,
			type: "cancelled",
			pickId: A,
			focusInApp: true,
		});
		expect(parseWrapperMessage(posted.at(-1))).not.toBeNull();
	});

	it("listens for focus again in each page the app loads", async () => {
		const { win, app, send, posted } = await mount();
		app.dispatchEvent(new Event("load"));
		const appDoc = app.contentDocument as Document;
		appDoc.open();
		appDoc.write(`<!doctype html><html><body><a href="#" id="n">N</a></body></html>`);
		appDoc.close();
		app.dispatchEvent(new Event("load"));
		const link = (app.contentDocument as Document).querySelector("a") as HTMLElement;
		link.focus();
		link.blur();
		send(start());
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(posted).toContainEqual({
			v: 1,
			type: "cancelled",
			pickId: A,
			focusInApp: true,
		});
	});

	it("posts one valid pick per start, with the picture when there is one", async () => {
		const png = new ArrayBuffer(16);
		const { win, app, send, posted, draw } = await mount({
			draw: vi.fn(async () => png),
		});
		const appDoc = app.contentDocument as Document;
		appDoc.body.innerHTML = `<button id="b">B</button>`;
		(appDoc.querySelector("button") as HTMLElement).focus();
		send(start());
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await vi.waitFor(() => expect(types(posted)).toContain("picked"));
		const picks = posted.filter((m) => (m as { type: string }).type === "picked");
		expect(picks).toHaveLength(1);
		expect(parseWrapperMessage(picks[0])).toMatchObject({ selector: "#b", png });
		expect(draw).toHaveBeenCalledOnce();
		expect(png.byteLength).toBeLessThan(PICK_PNG_MAX_BYTES);
	});

	it("posts the pick without a picture when none was drawn", async () => {
		const { win, send, posted } = await mount();
		send(start());
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await vi.waitFor(() => expect(types(posted)).toContain("picked"));
		const pick = posted.find((m) => (m as { type: string }).type === "picked");
		expect(pick).not.toHaveProperty("png");
	});
});

const enter = (win: Window) =>
	(win.document.querySelector(".pick-layer") as HTMLElement).dispatchEvent(
		new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
	);

/** A picture whose drawing finishes when the test says so. */
function slowDraw() {
	const waiting: Array<(png: ArrayBuffer | undefined) => void> = [];
	const draw = vi.fn(
		() => new Promise<ArrayBuffer | undefined>((done) => waiting.push(done)),
	);
	return { draw, finish: (index: number, png?: ArrayBuffer) => waiting[index]?.(png) };
}

describe("the wrapper's configuration", () => {
	it("is read from the Portikus-served path, with the preview cookie", async () => {
		const { fetch } = await mount();
		expect(fetch).toHaveBeenCalledWith(WRAPPER_CONFIG_PATH, {
			credentials: "same-origin",
		});
		expect(WRAPPER_CONFIG_PATH).toBe("/__portikus/frame/config.json");
	});

	/** A wrapper whose configuration has not answered yet, and the way to answer it. */
	async function mountWaiting() {
		let answer: (response: Response) => void = () => {};
		const fetch = vi.fn(() => new Promise<Response>((done) => (answer = done)));
		const mounted = await mount({ fetch });
		const settle = async (response: Response) => {
			answer(response);
			await new Promise((done) => setTimeout(done, 0));
		};
		const ok = (origin: string) =>
			({ ok: true, json: async () => ({ portikusOrigin: origin }) }) as Response;
		return { ...mounted, settle, ok };
	}

	it("keeps a start that came before it and begins the pick once it arrives", async () => {
		const { win, send, settle, ok } = await mountWaiting();
		send(start());
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		await settle(ok(PORTIKUS));
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
	});

	it("keeps only the latest start that came before it", async () => {
		const { win, send, posted, settle, ok } = await mountWaiting();
		send(start(A));
		send(start(B));
		await settle(ok(PORTIKUS));
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(posted).toEqual([expect.objectContaining({ type: "cancelled", pickId: B })]);
	});

	it("refuses an early start whose origin is not the configured one", async () => {
		const { win, send, posted, settle, ok } = await mountWaiting();
		send(start(), win.parent, "https://evil.example");
		await settle(ok(PORTIKUS));
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		expect(posted).toEqual([]);
	});

	it("keeps no early start from a window that is not its parent", async () => {
		const { win, send, settle, ok } = await mountWaiting();
		send(start(), win);
		await settle(ok(PORTIKUS));
		expect(win.document.querySelector(".pick-layer")).toBeNull();
	});

	it("drops an early start when it cannot be read", async () => {
		const { win, send, posted, settle } = await mountWaiting();
		send(start());
		await settle({ ok: false } as Response);
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		expect(posted).toEqual([]);
	});

	it("lets the Portikus page stop an early start like any other", async () => {
		const { win, send, settle, ok } = await mountWaiting();
		send(start());
		await settle(ok(PORTIKUS));
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
		send(stop());
		expect(win.document.querySelector(".pick-layer")).toBeNull();
	});

	it("drops an early start that the Portikus page stopped before the configuration came", async () => {
		const { win, send, posted, armed, settle, ok } = await mountWaiting();
		send(start());
		send(stop());
		await settle(ok(PORTIKUS));
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		expect(posted).toEqual([]);
		expect(armed).toEqual([]);
	});

	it("keeps an early start when the stop before the configuration names another pick or comes from another origin", async () => {
		const { win, send, settle, ok } = await mountWaiting();
		send(start(A));
		send(stop(B));
		send(stop(A), win.parent, "https://evil.example");
		await settle(ok(PORTIKUS));
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
	});

	it.each([
		["a failed request", vi.fn(async () => Promise.reject(new Error("offline")))],
		["a refusal", configAnswer({ portikusOrigin: PORTIKUS }, false)],
		[
			"an unreadable body",
			vi.fn(async () => ({
				ok: true,
				json: async () => Promise.reject(new SyntaxError("not JSON")),
			})),
		],
		["no origin in it", configAnswer({})],
		["an origin with a path", configAnswer({ portikusOrigin: `${PORTIKUS}/app` })],
		["an origin that is not a web one", configAnswer({ portikusOrigin: "null" })],
	])("leaves picking off after %s", async (_name, fetch) => {
		const { win, send, posted } = await mount({ fetch });
		send(start());
		send(stop());
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		expect(posted).toEqual([]);
		// The application still loads inside the page.
		expect(win.document.querySelector("iframe.app")).not.toBeNull();
	});

	it.each([
		["https://portikus.example", "https://portikus.example"],
		["http://localhost:3000", "http://localhost:3000"],
		["https://portikus.example:8443", "https://portikus.example:8443"],
		["https://portikus.example/", null],
		["https://portikus.example:443", null],
		["HTTPS://portikus.example", null],
		["https://user@portikus.example", null],
		["javascript:alert(1)", null],
		["*", null],
		["", null],
		[1, null],
		[null, null],
	])("takes %j as the origin %j", (given, expected) => {
		expect(parsePortikusOrigin({ portikusOrigin: given })).toBe(expected);
	});

	it.each([null, undefined, "https://portikus.example", [], 7])(
		"reads no origin from %j",
		(data) => {
			expect(parsePortikusOrigin(data)).toBeNull();
		},
	);
});

describe("who the wrapper obeys and answers", () => {
	it("refuses its own parent window when the message comes from another origin", async () => {
		const { win, send, posted } = await mount();
		send(start(), win.parent, "https://evil.example");
		send(start(), win.parent, "");
		send(start(), win.parent, "null");
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		send(start());
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
		send(stop(), win.parent, "https://evil.example");
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
		expect(posted).toEqual([]);
	});

	it("refuses the right origin from a window that is not its parent", async () => {
		const { win, send } = await mount();
		send(start(), win);
		send(start(), null);
		expect(win.document.querySelector(".pick-layer")).toBeNull();
	});

	it("posts every reply to the configured origin only", async () => {
		const fetch = configAnswer({ portikusOrigin: "https://other.example:8443" });
		const { win, app, send, posted, targets } = await mount({ fetch });
		send(start(A), win.parent, "https://other.example:8443");
		const appDoc = app.contentDocument as Document;
		appDoc.body.innerHTML = `<button id="b">B</button>`;
		(appDoc.querySelector("button") as HTMLElement).focus();
		const layer = win.document.querySelector(".pick-layer") as HTMLElement;
		layer.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
		enter(win);
		await vi.waitFor(() => expect(types(posted)).toContain("picked"));
		expect(targets.length).toBeGreaterThan(0);
		expect(new Set(targets)).toEqual(new Set(["https://other.example:8443"]));
	});

	it("posts nothing to an origin that only looks like the configured one", async () => {
		const { win, send, posted } = await mount();
		send(start(), win.parent, `${PORTIKUS}.evil.example`);
		send(start(), win.parent, "http://portikus.example");
		expect(win.document.querySelector(".pick-layer")).toBeNull();
		expect(posted).toEqual([]);
	});
});

describe("the armed reply", () => {
	it("is posted once when a pick mode begins, to the configured origin and with the pick's ID", async () => {
		const { win, send, armed, targets } = await mount();
		send(start(A));
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
		expect(armed).toEqual([{ v: 1, type: "armed", pickId: A }]);
		expect(targets).toEqual([PORTIKUS]);
		expect(parseWrapperMessage(armed[0])).toEqual({ v: 1, type: "armed", pickId: A });
	});

	it("is posted after an early start once the configuration arrives, and not before", async () => {
		let answer: (response: Response) => void = () => {};
		const fetch = vi.fn(() => new Promise<Response>((done) => (answer = done)));
		const { send, armed } = await mount({ fetch });
		send(start(A));
		expect(armed).toEqual([]);
		answer({ ok: true, json: async () => ({ portikusOrigin: PORTIKUS }) } as Response);
		await new Promise((done) => setTimeout(done, 0));
		expect(armed).toEqual([{ v: 1, type: "armed", pickId: A }]);
	});

	it("is not posted for a start that is refused, repeated or that comes after a failed configuration", async () => {
		const { win, send, armed } = await mount();
		send(start(A), win.parent, "https://evil.example");
		expect(armed).toEqual([]);
		send(start(A));
		send(start(A));
		expect(armed).toHaveLength(1);

		const failed = await mount({ fetch: configAnswer({}, false) });
		failed.send(start(A));
		expect(failed.armed).toEqual([]);
	});
});

describe("the pick's ID", () => {
	it("is echoed on hover, pick and cancel", async () => {
		const { win, send, posted } = await mount();
		send(start(A));
		enter(win);
		await vi.waitFor(() => expect(types(posted)).toContain("picked"));
		expect(
			posted.every((message) => (message as { pickId: string }).pickId === A),
		).toBe(true);
		send(start(B));
		(win.document.querySelector(".pick-layer") as HTMLElement).dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
		expect(posted.at(-1)).toMatchObject({ type: "cancelled", pickId: B });
		expect(parseWrapperMessage(posted.at(-1))).not.toBeNull();
		expect(
			parseWrapperMessage(
				posted.find((m) => (m as { type: string }).type === "picked"),
			),
		).toMatchObject({ pickId: A });
	});

	it("is on every hover label, which goes to the configured origin", async () => {
		const { win, app, send, posted, targets } = await mount();
		const appDoc = app.contentDocument as Document;
		appDoc.body.innerHTML = `<h1 id="h">Hi</h1>`;
		appDoc.elementFromPoint = () => appDoc.querySelector("h1");
		send(start(A));
		(win.document.querySelector(".pick-layer") as HTMLElement).dispatchEvent(
			new MouseEvent("mousemove", { clientX: 5, clientY: 5 }),
		);
		await vi.waitFor(() => expect(types(posted)).toContain("hover"), { timeout: 3000 });
		expect(parseWrapperMessage(posted.at(-1))).toMatchObject({
			type: "hover",
			pickId: A,
		});
		expect(targets.at(-1)).toBe(PORTIKUS);
	});

	it("ignores a stop that names another pick", async () => {
		const { win, send } = await mount();
		send(start(A));
		send(stop(B));
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
		send(stop(A));
		expect(win.document.querySelector(".pick-layer")).toBeNull();
	});

	it("ignores a start that repeats the active pick, and a stop when none is active", async () => {
		const { win, send } = await mount();
		send(stop(A));
		send(start(A));
		const layer = win.document.querySelector(".pick-layer");
		send(start(A));
		expect(win.document.querySelector(".pick-layer")).toBe(layer);
	});

	it("is replaced by a new start, which ends the old pick mode", async () => {
		const { win, send, posted } = await mount();
		send(start(A));
		const first = win.document.querySelector(".pick-layer");
		send(start(B));
		const second = win.document.querySelector(".pick-layer");
		expect(second).not.toBeNull();
		expect(second).not.toBe(first);
		expect(win.document.querySelectorAll(".pick-layer")).toHaveLength(1);
		expect(posted).toEqual([]);
	});

	it("drops a capture that finishes after cancel and a new start, and answers the new pick", async () => {
		const slow = slowDraw();
		const { win, app, send, posted } = await mount({ draw: slow.draw });
		const appDoc = app.contentDocument as Document;
		appDoc.body.innerHTML = `<button id="first">1</button><button id="second">2</button>`;
		(appDoc.querySelector("#first") as HTMLElement).focus();
		send(start(A));
		enter(win);
		await vi.waitFor(() => expect(slow.draw).toHaveBeenCalledTimes(1));

		// The student cancels while the picture is drawn, and picks again.
		send(stop(A));
		(appDoc.querySelector("#second") as HTMLElement).focus();
		send(start(B));
		enter(win);
		await vi.waitFor(() => expect(slow.draw).toHaveBeenCalledTimes(2));

		slow.finish(0, new ArrayBuffer(8));
		await new Promise((done) => setTimeout(done, 0));
		expect(types(posted)).toEqual([]);

		slow.finish(1);
		await vi.waitFor(() => expect(types(posted)).toEqual(["picked"]));
		expect(posted[0]).toMatchObject({ pickId: B, selector: "#second" });
	});

	it("drops a capture that finishes after a new start with no stop between", async () => {
		const slow = slowDraw();
		const { win, send, posted } = await mount({ draw: slow.draw });
		send(start(A));
		enter(win);
		await vi.waitFor(() => expect(slow.draw).toHaveBeenCalledOnce());
		send(start(B));
		slow.finish(0);
		await new Promise((done) => setTimeout(done, 0));
		expect(posted).toEqual([]);
		// The new pick is still on.
		expect(win.document.querySelector(".pick-layer")).not.toBeNull();
	});

	it("drops a failed capture's cancel when the pick has moved on", async () => {
		const failing = vi.fn(() => Promise.reject(new Error("draw failed")));
		const { win, send, posted } = await mount({ draw: failing });
		send(start(A));
		enter(win);
		send(stop(A));
		await new Promise((done) => setTimeout(done, 0));
		expect(posted).toEqual([]);
	});

	it("ends with a cancel when the app loads a new page during the capture, and drops the picture", async () => {
		const slow = slowDraw();
		const { win, app, send, posted } = await mount({ draw: slow.draw });
		app.dispatchEvent(new Event("load"));
		send(start(A));
		enter(win);
		await vi.waitFor(() => expect(slow.draw).toHaveBeenCalledOnce());
		app.dispatchEvent(new Event("load"));
		expect(posted).toEqual([{ v: 1, type: "cancelled", pickId: A }]);
		slow.finish(0, new ArrayBuffer(8));
		await new Promise((done) => setTimeout(done, 0));
		expect(types(posted)).toEqual(["cancelled"]);
	});

	it("ends when the pick completes: a second reply for it cannot happen", async () => {
		const { win, send, posted } = await mount();
		send(start(A));
		enter(win);
		await vi.waitFor(() => expect(types(posted)).toContain("picked"));
		// A stop for the finished pick finds nothing to end.
		send(stop(A));
		expect(types(posted).filter((type) => type === "picked")).toHaveLength(1);
	});
});
