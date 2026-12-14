/**
 * The jsdom setup shared by the ui and web test projects (it lives here
 * because this package already depends on React Testing Library): React Testing
 * Library cleanup, plus the browser APIs Radix, dnd-kit,
 * react-resizable-panels and xterm.js reach for but jsdom does not have.
 */
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// Vitest runs without globals here, so React Testing Library cannot register its
// own automatic cleanup. Unmount between tests so queries see one render at a time.
afterEach(cleanup);

// Browser storage outlives a test within a worker, so one test's remembered
// choice would otherwise be read by the next test file.
afterEach(() => {
	localStorage.clear();
	sessionStorage.clear();
});

// The first render of a lazy route (the admin page) imports it cold, which
// takes over the default one second when the worker is busy.
configure({ asyncUtilTimeout: 5_000 });

if (!globalThis.ResizeObserver) {
	globalThis.ResizeObserver = class {
		observe() {}
		unobserve() {}
		disconnect() {}
	} as unknown as typeof ResizeObserver;
}

if (!globalThis.matchMedia) {
	globalThis.matchMedia = ((query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addListener: () => {},
		removeListener: () => {},
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => false,
	})) as unknown as typeof matchMedia;
}

if (!globalThis.DOMRect) {
	globalThis.DOMRect = class {
		constructor(
			public x = 0,
			public y = 0,
			public width = 0,
			public height = 0,
		) {}
		top = 0;
		left = 0;
		right = 0;
		bottom = 0;
		toJSON() {
			return this;
		}
	} as unknown as typeof DOMRect;
}

if (!Element.prototype.hasPointerCapture) {
	Element.prototype.hasPointerCapture = () => false;
	Element.prototype.setPointerCapture = () => {};
	Element.prototype.releasePointerCapture = () => {};
}

if (!Element.prototype.scrollIntoView) {
	Element.prototype.scrollIntoView = () => {};
}

// jsdom has no canvas, and xterm.js measures fonts through one. Returning null
// makes it fall back instead of printing a "Not implemented" warning.
HTMLCanvasElement.prototype.getContext = (() =>
	null) as unknown as typeof HTMLCanvasElement.prototype.getContext;

// jsdom has no layout, so TanStack Router's scroll restoration has nothing to do.
window.scrollTo = (() => {}) as unknown as typeof window.scrollTo;
