import { ToastProvider } from "@portikus/ui";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { type UseXtermOptions, useXterm } from "./useXterm";
import { enableWebglRenderer } from "./webglRenderer";

const dropWebgl = vi.fn();
vi.mock("./webglRenderer", () => ({
	enableWebglRenderer: vi.fn(() => dropWebgl),
}));

const opened = vi.hoisted(() => ({
	options: [] as unknown[],
}));

vi.mock("@xterm/xterm", async () => {
	const actual = await vi.importActual<typeof import("@xterm/xterm")>("@xterm/xterm");
	class RecordingTerminal extends actual.Terminal {
		constructor(options?: ConstructorParameters<typeof actual.Terminal>[0]) {
			super(options);
			opened.options.push(options);
		}
	}
	return { ...actual, Terminal: RecordingTerminal };
});

// jsdom has no cells to measure, so fitting changes nothing unless a test
// names the grid the pane fits to.
const fitted = vi.hoisted(() => ({
	to: null as { cols: number; rows: number } | null,
}));

vi.mock("@xterm/addon-fit", async () => {
	const actual =
		await vi.importActual<typeof import("@xterm/addon-fit")>("@xterm/addon-fit");
	class SizingFitAddon extends actual.FitAddon {
		private term: import("@xterm/xterm").Terminal | undefined;
		override activate(term: import("@xterm/xterm").Terminal) {
			this.term = term;
			super.activate(term);
		}
		override fit() {
			if (fitted.to) this.term?.resize(fitted.to.cols, fitted.to.rows);
			else super.fit();
		}
	}
	return { ...actual, FitAddon: SizingFitAddon };
});

afterEach(() => {
	fitted.to = null;
	Object.defineProperty(document, "fonts", { value: undefined, configurable: true });
	opened.options.length = 0;
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

/** jsdom has neither of these, and xterm.js needs both. */
function stubBrowserApis() {
	vi.stubGlobal(
		"matchMedia",
		vi.fn(() => ({
			matches: false,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		})),
	);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
}

type Options = Omit<UseXtermOptions, "host">;

function Host(options: Options) {
	const host = useRef<HTMLDivElement | null>(null);
	useXterm({ host, ...options });
	return <div data-testid="host" ref={host} />;
}

function renderHost(overrides: Partial<Options> = {}) {
	stubBrowserApis();
	const dispose = vi.fn();
	const options: Options = {
		name: "root",
		theme: "dark",
		screenReaderMode: false,
		visible: true,
		focusOnMount: false,
		describedBy: "hint",
		onFocus: vi.fn(),
		onLeave: vi.fn(),
		openUrl: vi.fn(),
		attach: vi.fn(() => ({ resized: vi.fn(), dispose })),
		...overrides,
	};
	const view = render(
		<ToastProvider>
			<Host {...options} />
		</ToastProvider>,
	);
	return { view, options, dispose };
}

function firePaste(view: ReturnType<typeof render>, items: unknown[], text: string) {
	const target = view.container.querySelector("textarea");
	if (!target) throw new Error("no xterm textarea");
	const event = new Event("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", {
		value: { items, getData: () => text },
	});
	act(() => {
		target.dispatchEvent(event);
	});
}

test("the terminal is attached once when it opens and let go when it unmounts", () => {
	const { view, options, dispose } = renderHost();
	expect(options.attach).toHaveBeenCalledTimes(1);
	const textarea = view.container.querySelector("textarea");
	expect(textarea?.getAttribute("aria-describedby")).toBe("hint");
	view.rerender(
		<ToastProvider>
			<Host {...options} theme="light" />
		</ToastProvider>,
	);
	// A new theme is set on the live terminal, not by building another.
	expect(options.attach).toHaveBeenCalledTimes(1);
	view.unmount();
	expect(dispose).toHaveBeenCalledTimes(1);
});

test("the GPU renderer starts on the open terminal and goes with it", () => {
	const { view } = renderHost();
	expect(enableWebglRenderer).toHaveBeenCalledTimes(1);
	expect(dropWebgl).not.toHaveBeenCalled();
	view.unmount();
	expect(dropWebgl).toHaveBeenCalledTimes(1);
});

test("a click in the terminal reports focus", () => {
	const { view, options } = renderHost();
	const surface = view.getByTestId("host");
	act(() => {
		surface.dispatchEvent(new Event("pointerdown", { bubbles: true }));
	});
	expect(options.onFocus).toHaveBeenCalled();
});

test("a pasted picture goes to pasteImage and never reaches the terminal as text", () => {
	const pasteImage = vi.fn();
	const { view } = renderHost({ pasteImage });
	const image = new Blob(["png"], { type: "image/png" });
	firePaste(view, [{ type: "image/png", getAsFile: () => image }], "");
	expect(pasteImage).toHaveBeenCalledWith(image, "image/png");
});

test("a bare F8 is left to the page and never sent to the shell", () => {
	const sent: string[] = [];
	const attach = vi.fn((term: { onData: (cb: (d: string) => void) => void }) => {
		term.onData((data) => sent.push(data));
		return { resized: vi.fn(), dispose: vi.fn() };
	});
	const { view } = renderHost({ attach: attach as never });
	const textarea = view.container.querySelector("textarea");
	if (!textarea) throw new Error("no xterm textarea");
	const press = (init: KeyboardEventInit) => {
		const event = new KeyboardEvent("keydown", {
			key: "F8",
			code: "F8",
			keyCode: 119,
			bubbles: true,
			cancelable: true,
			...init,
		});
		act(() => {
			textarea.dispatchEvent(event);
		});
		return event;
	};
	const bare = press({});
	expect(sent).toEqual([]);
	// xterm cancels a key it handles, which would hide F8 from the page.
	expect(bare.defaultPrevented).toBe(false);
	// A shifted F8 still belongs to the shell.
	press({ shiftKey: true });
	expect(sent.length).toBeGreaterThan(0);
});

/** Render a terminal that records what it sends, and a way to fire keys at it. */
function renderKeyed() {
	const sent: string[] = [];
	const attach = vi.fn((term: { onData: (cb: (d: string) => void) => void }) => {
		term.onData((data) => sent.push(data));
		return { resized: vi.fn(), dispose: vi.fn() };
	});
	const { view } = renderHost({ attach: attach as never });
	const textarea = view.container.querySelector("textarea");
	if (!textarea) throw new Error("no xterm textarea");
	const fire = (type: string, init: KeyboardEventInit) => {
		const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
		act(() => {
			textarea.dispatchEvent(event);
		});
		return event;
	};
	return { sent, fire };
}

const SPACE = { key: " ", code: "Space", keyCode: 32, charCode: 32 };

test("Space types exactly one space and cancels the page scroll", () => {
	const { sent, fire } = renderKeyed();
	const down = fire("keydown", SPACE);
	// Safari scrolls the page on a Space keydown nobody cancels (SPEC.md §9.1).
	expect(down.defaultPrevented).toBe(true);
	const press = fire("keypress", SPACE);
	expect(press.defaultPrevented).toBe(false);
	expect(sent).toEqual([" "]);
	// Shift+Space is still a space.
	fire("keydown", { ...SPACE, shiftKey: true });
	fire("keypress", { ...SPACE, shiftKey: true });
	expect(sent).toEqual([" ", " "]);
});

test("Ctrl+Space still sends NUL through xterm", () => {
	const { sent, fire } = renderKeyed();
	fire("keydown", { ...SPACE, ctrlKey: true });
	expect(sent).toEqual(["\u0000"]);
});

test("a Space while composing is left to the input method", () => {
	const { sent, fire } = renderKeyed();
	const composing = fire("keydown", { ...SPACE, isComposing: true });
	const ime = fire("keydown", { ...SPACE, keyCode: 229 });
	expect(composing.defaultPrevented).toBe(false);
	expect(ime.defaultPrevented).toBe(false);
	expect(sent).toEqual([]);
});

test("without pasteImage a pasted picture is ignored", () => {
	const { view } = renderHost();
	expect(() =>
		firePaste(view, [{ type: "image/png", getAsFile: () => new Blob(["png"]) }], ""),
	).not.toThrow();
});

/** The pane's zoom sets the terminal's text size (SPEC.md §13.1). */
test("a new text size reaches the terminal and its new grid is sent on", () => {
	const resized = vi.fn();
	const opened: { term?: { options: { fontSize?: number; lineHeight?: number } } } = {};
	const attach = vi.fn((term) => {
		opened.term = term;
		return { resized, dispose: vi.fn() };
	});
	const { view, options } = renderHost({ attach, fontSize: 21 });
	expect(opened.term?.options.fontSize).toBe(21);
	// Rows close enough that box-drawing borders join up.
	expect(opened.term?.options.lineHeight).toBe(1.1);
	view.rerender(
		<ToastProvider>
			<Host {...options} fontSize={21} />
		</ToastProvider>,
	);
	expect(resized).not.toHaveBeenCalled();
	view.rerender(
		<ToastProvider>
			<Host {...options} fontSize={28} />
		</ToastProvider>,
	);
	expect(opened.term?.options.fontSize).toBe(28);
	expect(resized).toHaveBeenCalledTimes(1);
	expect(options.attach).toHaveBeenCalledTimes(1);
});

/** Hold the code face back until the returned function is called. */
function codeFaceLoadsLater(): () => void {
	let loaded: () => void = () => {};
	Object.defineProperty(document, "fonts", {
		configurable: true,
		value: {
			check: () => false,
			load: () =>
				new Promise<FontFace[]>((resolve) => {
					loaded = () => resolve([]);
				}),
		},
	});
	return () => loaded();
}

/** Give the pane a box, so it can be fitted. */
function measurable(view: ReturnType<typeof render>) {
	const host = view.getByTestId("host");
	Object.defineProperty(host, "clientWidth", { value: 600, configurable: true });
	Object.defineProperty(host, "clientHeight", { value: 400, configurable: true });
}

// The code face's cells differ from the fallback's, so the grid it fits to
// has to reach tmux, or tmux keeps drawing the old one (SPEC.md §9.7).
test("when the code face arrives and the grid changes, the new size is sent on", async () => {
	const load = codeFaceLoadsLater();
	const resized = vi.fn();
	const { view } = renderHost({ attach: vi.fn(() => ({ resized, dispose: vi.fn() })) });
	measurable(view);
	fitted.to = { cols: 90, rows: 33 };
	load();
	await vi.waitFor(() => expect(resized).toHaveBeenCalledOnce());
});

// Every size sent makes tmux repaint, which a screen reader reads out.
test("when the code face arrives and the grid stays the same, nothing is sent", async () => {
	const load = codeFaceLoadsLater();
	const resized = vi.fn();
	const { view } = renderHost({ attach: vi.fn(() => ({ resized, dispose: vi.fn() })) });
	measurable(view);
	load();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(view.getByTestId("host").querySelector(".xterm")).not.toBeNull();
	expect(resized).not.toHaveBeenCalled();
});

test("an OSC 8 hyperlink goes to openUrl, the same path detected links take", () => {
	const attach = vi.fn((term) => {
		attached.term = term;
		return { resized: vi.fn(), dispose: vi.fn() };
	});
	const attached: { term?: import("@xterm/xterm").Terminal } = {};
	const { options } = renderHost({ attach: attach as never });
	const handler = attached.term?.options.linkHandler;
	if (!handler)
		throw new Error("no link handler: xterm's confirm-and-open default is live");
	const range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };
	handler.activate(new MouseEvent("click"), "https://example.invalid/a", range);
	expect(options.openUrl).toHaveBeenCalledWith("https://example.invalid/a");
});

test("the terminal turns xterm's own logging off, so parser errors never reach the console", () => {
	renderHost();
	expect(opened.options).toHaveLength(1);
	expect(opened.options[0]).toMatchObject({ logLevel: "off" });
});
