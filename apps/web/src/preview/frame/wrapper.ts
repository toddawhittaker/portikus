import {
	PICK_MESSAGE_VERSION,
	parseParentMessage,
	type WrapperMessage,
} from "../pick/messages.js";
import { PREVIEW_FRAME_ALLOW } from "../previewAllow.js";
import { capturePick } from "./capture.js";
import { startPickMode } from "./overlay.js";
import { drawElement } from "./screenshot.js";

export const STANDALONE_MESSAGE =
	"This page is part of the Portikus preview and works only inside it.";

/** Caddy answers this with the Portikus origin; the wrapper takes no other word for it. */
export const WRAPPER_CONFIG_PATH = "/__portikus/frame/config.json";

export interface WrapperOptions {
	/** Draws the picked element; replaced in unit tests, where there is no canvas. */
	draw?: (element: Element) => Promise<ArrayBuffer | undefined>;
	hoverIntervalMs?: number;
	/** Reads the configuration; replaced in unit tests. */
	fetch?: typeof fetch;
}

/** A message to the Portikus page before the wrapper adds the pick's ID. */
type Reply = WrapperMessage extends infer M
	? M extends unknown
		? Omit<M, "pickId">
		: never
	: never;

/** The origin in the configuration, or null when it is not a plain web origin. */
export function parsePortikusOrigin(data: unknown): string | null {
	try {
		const value = (data as { portikusOrigin?: unknown } | null)?.portikusOrigin;
		if (typeof value !== "string") return null;
		const url = new URL(value);
		const web = url.protocol === "https:" || url.protocol === "http:";
		return web && url.origin === value ? value : null;
	} catch {
		return null;
	}
}

async function loadPortikusOrigin(load: typeof fetch): Promise<string | null> {
	try {
		const response = await load(WRAPPER_CONFIG_PATH, { credentials: "same-origin" });
		return response.ok ? parsePortikusOrigin(await response.json()) : null;
	} catch {
		return null;
	}
}

/**
 * Starts the preview wrapper page (BROWSER-HANDLING.md section 12.1): the
 * student's app in a full-size inner frame, and pick mode on request from
 * the Portikus page.
 */
export function startWrapper(win: Window, options: WrapperOptions = {}): void {
	const doc = win.document;
	// Opened as an ordinary page, the inner frame would run the app outside
	// the preview sandbox (SPEC.md section 24), so make none.
	if (win.parent === win) {
		const note = doc.createElement("p");
		note.className = "standalone";
		note.textContent = STANDALONE_MESSAGE;
		doc.body.append(note);
		return;
	}

	const draw = options.draw ?? drawElement;
	// Until the configuration says where Portikus is, the wrapper answers
	// nothing; if it cannot be read, picking stays off for this page.
	let portikusOrigin: string | null = null;
	let configured = false;
	// The latest start that came before the configuration, kept so a Pick
	// pressed early is not lost; it counts only if its origin is Portikus's.
	let early: { origin: string; pickId: string } | null = null;
	// The pick mode session the Portikus page asked for, if one is under way.
	// A reply for any other is dropped, so a late capture cannot finish a later pick.
	let activePick: string | null = null;
	const post = (pickId: string, message: Reply, transfer: Transferable[] = []) => {
		if (!portikusOrigin || activePick !== pickId) return;
		win.parent.postMessage({ ...message, pickId }, portikusOrigin, transfer);
	};

	const frame = doc.createElement("iframe");
	frame.className = "app";
	frame.title = "Application";
	frame.allow = PREVIEW_FRAME_ALLOW;
	frame.src = "/";
	doc.body.append(frame);

	let leave: (() => void) | null = null;
	// Pressing the Portikus pick button takes focus out of the frame, and the
	// browser then reports the app's body as focused, so the element the
	// student last focused in the app is kept here for the keyboard start.
	let lastFocused: Element | null = null;
	let loads = 0;
	frame.addEventListener("load", () => {
		loads += 1;
		lastFocused = null;
		frame.contentDocument?.addEventListener("focusin", (event) => {
			// The target is from the app's realm, so `instanceof` cannot be used.
			const target = event.target as Node | null;
			lastFocused = target?.nodeType === 1 ? (target as Element) : null;
		});
		// Pick mode, or a capture, holds the old document's elements; a new
		// page ends the pick.
		if (loads > 1 && activePick) {
			const pickId = activePick;
			leave?.();
			leave = null;
			post(pickId, { v: PICK_MESSAGE_VERSION, type: "cancelled" });
			activePick = null;
		}
	});

	const onPick = async (element: Element, pickId: string) => {
		leave = null;
		try {
			const pick = capturePick(element);
			const png = await draw(element);
			if (png) post(pickId, { ...pick, png }, [png]);
			else post(pickId, pick);
		} catch {
			// The Portikus page is waiting in pick mode; let it leave.
			post(pickId, { v: PICK_MESSAGE_VERSION, type: "cancelled" });
		}
		if (activePick === pickId) activePick = null;
	};

	const startPick = (pickId: string) => {
		leave?.();
		activePick = pickId;
		leave = startPickMode({
			frame,
			start: lastFocused,
			hoverIntervalMs: options.hoverIntervalMs,
			onHover: (label) =>
				post(pickId, { v: PICK_MESSAGE_VERSION, type: "hover", label }),
			onPick: (element) => void onPick(element, pickId),
			onCancel: () => {
				leave = null;
				// A student who came from the app goes back to where they were.
				const back = lastFocused?.isConnected ? lastFocused : null;
				if (back && "focus" in back) (back as HTMLElement).focus();
				post(pickId, {
					v: PICK_MESSAGE_VERSION,
					type: "cancelled",
					focusInApp: back !== null,
				});
				if (activePick === pickId) activePick = null;
			},
		});
		// Tells the Portikus page picking works here; without it the page gives up.
		post(pickId, { v: PICK_MESSAGE_VERSION, type: "armed" });
	};

	const begin = (pickId: string) => {
		if (pickId === activePick || !frame.contentDocument) return;
		startPick(pickId);
	};

	void loadPortikusOrigin(options.fetch ?? win.fetch.bind(win)).then((origin) => {
		portikusOrigin = origin;
		configured = true;
		if (origin && early?.origin === origin) begin(early.pickId);
		early = null;
	});

	win.addEventListener("message", (event) => {
		if (event.source !== win.parent) return;
		const message = parseParentMessage(event.data);
		if (!message) return;
		if (!configured) {
			if (message.type === "start")
				early = { origin: event.origin, pickId: message.pickId };
			// A stop from the same page that started it ends the early start,
			// so the page showing Pick off is not followed by a pick.
			else if (early?.pickId === message.pickId && early.origin === event.origin)
				early = null;
			return;
		}
		if (!portikusOrigin || event.origin !== portikusOrigin) return;
		if (message.type === "stop") {
			if (message.pickId !== activePick) return;
			leave?.();
			leave = null;
			activePick = null;
			return;
		}
		begin(message.pickId);
	});
}
