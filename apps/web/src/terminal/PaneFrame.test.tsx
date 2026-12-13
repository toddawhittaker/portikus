import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { useContext } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PaneZoomContext } from "../editor/zoom";
import {
	fileZoomKey,
	readPaneZoom,
	resetPaneZooms,
	seedPaneZooms,
	terminalZoomKey,
} from "../layout/paneZoomKeeper";
import { createLayoutStore, LayoutStoreContext } from "../layout/store";
import { PaneFrame, type PaneFrameProps } from "./PaneFrame";

afterEach(cleanup);
beforeEach(() => resetPaneZooms());

function frameProps(): PaneFrameProps {
	return {
		terminalId: "t1",
		name: "root",
		title: "root · /",
		focused: false,
		ended: false,
		alone: false,
		moveTargets: () => [],
		onFocus: vi.fn(),
		onSplit: vi.fn(),
		onMoveToNewTab: vi.fn(),
		onMoveInto: vi.fn(),
		onResetSizes: vi.fn(),
		onLeave: vi.fn(),
		onClose: vi.fn(),
		children: <p data-testid="inside">shell</p>,
	};
}

function renderFrame(overrides: Partial<PaneFrameProps> = {}) {
	const props: PaneFrameProps = { ...frameProps(), ...overrides };
	render(<PaneFrame {...props} />);
	return props;
}

function openMenu() {
	fireEvent.pointerDown(screen.getByTestId("terminal-actions-t1"), {
		button: 0,
		ctrlKey: false,
	});
}

test("the frame shows its title and holds what it is given", () => {
	renderFrame();
	expect(screen.getByText("root · /")).toBeTruthy();
	expect(screen.getByTestId("inside")).toBeTruthy();
	expect(screen.getByLabelText("Terminal: root · /")).toBeTruthy();
});

test("without rename or theme actions the menu offers neither", async () => {
	const props = renderFrame();
	openMenu();
	expect(screen.queryByTestId("terminal-rename")).toBeNull();
	expect(screen.queryByTestId("terminal-theme-toggle")).toBeNull();
	fireEvent.click(screen.getByTestId("terminal-close"));
	// Once the menu has closed, so the caller can move the keyboard on.
	await waitFor(() => expect(props.onClose).toHaveBeenCalledWith("t1"));
});

test("given rename and theme actions, the menu offers both", () => {
	const props = renderFrame({ onRename: vi.fn(), onSetTheme: vi.fn(), theme: "dark" });
	openMenu();
	fireEvent.click(screen.getByTestId("terminal-theme-toggle"));
	expect(props.onSetTheme).toHaveBeenCalledWith("t1", "light");
	openMenu();
	fireEvent.click(screen.getByTestId("terminal-rename"));
	const field = screen.getByTestId("terminal-rename-field");
	fireEvent.change(field, { target: { value: "admin" } });
	fireEvent.keyDown(field, { key: "Enter" });
	expect(props.onRename).toHaveBeenCalledWith("t1", "admin");
});

test("an ended pane cannot be split, and a lone pane cannot move to a new tab", () => {
	renderFrame({ ended: true, alone: true });
	openMenu();
	const disabled = (id: string) =>
		screen.getByTestId(id).closest("[role='menuitem']")?.getAttribute("data-disabled");
	expect(disabled("split-right")).not.toBeNull();
	expect(disabled("terminal-move-to-new-tab")).not.toBeNull();
});

test("a drop zone is shaded on the edge a drag would land", () => {
	renderFrame({ dropEdge: "left" });
	expect(screen.getByTestId("drop-zone-t1").getAttribute("data-edge")).toBe("left");
});

function voice(state: "unsupported" | "idle" | "listening" | "error" = "idle") {
	return {
		state,
		interim: "",
		message: "",
		start: vi.fn(),
		stop: vi.fn(),
		explain: vi.fn(),
	};
}

test("the microphone listens only while it is held", () => {
	const speech = voice();
	renderFrame({ voice: speech });
	const button = screen.getByTestId("terminal-voice-t1");
	expect(button.getAttribute("aria-pressed")).toBe("false");
	fireEvent.pointerDown(button, { button: 0 });
	expect(speech.start).toHaveBeenCalledTimes(1);
	fireEvent.pointerUp(button);
	expect(speech.stop).toHaveBeenCalled();
	// A click alone starts nothing more.
	fireEvent.click(button);
	expect(speech.start).toHaveBeenCalledTimes(1);
});

test("Space held on the microphone listens until it is released", () => {
	const speech = voice();
	renderFrame({ voice: speech });
	const button = screen.getByTestId("terminal-voice-t1");
	fireEvent.keyDown(button, { key: " " });
	fireEvent.keyDown(button, { key: " ", repeat: true });
	expect(speech.start).toHaveBeenCalledTimes(1);
	fireEvent.keyUp(button, { key: " " });
	expect(speech.stop).toHaveBeenCalled();
});

test("while listening the button is pressed and interim words show", () => {
	renderFrame({
		voice: { ...voice("listening"), interim: "git sta", message: "Listening…" },
	});
	expect(screen.getByTestId("terminal-voice-t1").getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(screen.getByTestId("terminal-voice-interim-t1").textContent).toBe("git sta");
	expect(screen.getByTestId("terminal-voice-status-t1").textContent).toBe("Listening…");
});

test("an unsupported browser shows no microphone", () => {
	renderFrame({ voice: voice("unsupported") });
	expect(screen.queryByTestId("terminal-voice-t1")).toBeNull();
});

test("the status region is a polite live region", () => {
	renderFrame({ voice: voice() });
	expect(screen.getByTestId("terminal-voice-status-t1").getAttribute("aria-live")).toBe(
		"polite",
	);
});

test("an error is shown as well as announced", () => {
	renderFrame({ voice: { ...voice("error"), message: "No microphone was found." } });
	expect(screen.getByTestId("terminal-voice-error-t1").textContent).toBe(
		"No microphone was found.",
	);
	expect(screen.getByTestId("terminal-voice-status-t1").textContent).toBe(
		"No microphone was found.",
	);
});

test("an unsupported browser still announces why the microphone went away", () => {
	renderFrame({
		voice: {
			...voice("unsupported"),
			message: "Voice input is not available in this browser.",
		},
	});
	expect(screen.getByTestId("terminal-voice-status-t1").textContent).toBe(
		"Voice input is not available in this browser.",
	);
});

test("losing support while the microphone has focus moves focus to the terminal", () => {
	const terminal = (
		<textarea className="xterm-helper-textarea" data-testid="xterm-input" />
	);
	const { rerender } = render(
		<PaneFrame {...frameProps()} voice={voice()}>
			{terminal}
		</PaneFrame>,
	);
	screen.getByTestId("terminal-voice-t1").focus();
	rerender(
		<PaneFrame {...frameProps()} voice={voice("unsupported")}>
			{terminal}
		</PaneFrame>,
	);
	expect(document.activeElement).toBe(screen.getByTestId("xterm-input"));
});

test("a click with no pointer press explains how to hold", () => {
	const speech = voice();
	renderFrame({ voice: speech });
	fireEvent.click(screen.getByTestId("terminal-voice-t1"), { detail: 0 });
	expect(speech.explain).toHaveBeenCalledWith(
		"Hold Space on this button, or Alt+Shift+M in the terminal, to talk.",
	);
	expect(speech.start).not.toHaveBeenCalled();
});

test("a mouse click does not explain", () => {
	const speech = voice();
	renderFrame({ voice: speech });
	fireEvent.click(screen.getByTestId("terminal-voice-t1"), { detail: 1 });
	expect(speech.explain).not.toHaveBeenCalled();
});

test("Alt+Shift+M held on the microphone listens until it is released", () => {
	const speech = voice();
	renderFrame({ voice: speech });
	const button = screen.getByTestId("terminal-voice-t1");
	fireEvent.keyDown(button, { key: "M", code: "KeyM", altKey: true, shiftKey: true });
	expect(speech.start).toHaveBeenCalledTimes(1);
});

test("a terminal's frame and menu say terminal", () => {
	renderFrame();
	openMenu();
	expect(screen.getByTestId("terminal-leave").textContent).toBe("Leave terminal");
});

test("a chat's frame and menu say chat", () => {
	renderFrame({ chat: true });
	expect(screen.getByLabelText("Chat: root · /")).toBeTruthy();
	expect(screen.queryByLabelText("Terminal: root · /")).toBeNull();
	openMenu();
	expect(screen.getByTestId("terminal-leave").textContent).toBe("Leave chat");
});

/** Shows the zoom the frame hands to what runs inside it. */
function ZoomProbe() {
	return <p data-testid="inside-zoom">{useContext(PaneZoomContext)}</p>;
}

function renderInWorkspace(
	overrides: Partial<PaneFrameProps> = {},
	layout = createLayoutStore("p1"),
) {
	const props: PaneFrameProps = {
		...frameProps(),
		children: <ZoomProbe />,
		...overrides,
	};
	const view = render(
		<LayoutStoreContext.Provider value={layout}>
			<PaneFrame {...props} />
		</LayoutStoreContext.Provider>,
	);
	return { view, layout };
}

const shown = () => screen.getByTestId("pane-zoom-t1").textContent;

/** Each pane zooms on its own (SPEC.md §13.1). */
test("outside a workspace the pane offers no zoom", () => {
	renderFrame({ children: <ZoomProbe /> });
	expect(screen.queryByTestId("pane-zoom-t1")).toBeNull();
	expect(screen.getByTestId("inside-zoom").textContent).toBe("100");
});

test("the buttons zoom the pane, the value goes back to 100%, and the zoom is kept by terminal id", () => {
	renderInWorkspace();
	expect(shown()).toBe("100%");
	fireEvent.click(screen.getByLabelText("Zoom root in"));
	fireEvent.click(screen.getByLabelText("Zoom root in"));
	expect(shown()).toBe("120%");
	expect(screen.getByTestId("inside-zoom").textContent).toBe("120");
	expect(readPaneZoom(terminalZoomKey("p1", "t1"))).toBe(120);
	fireEvent.click(screen.getByLabelText("Zoom root out"));
	expect(shown()).toBe("110%");
	fireEvent.click(screen.getByLabelText("Zoom root to 100%, now 110%"));
	expect(shown()).toBe("100%");
});

test("a pane opens at the zoom the server kept for it, before its first paint", () => {
	seedPaneZooms({ [terminalZoomKey("p1", "t1")]: 70, [fileZoomKey("p1", "t1")]: 200 });
	renderInWorkspace();
	expect(shown()).toBe("70%");
	expect(
		screen.getByTestId("terminal-leaf-t1").style.getPropertyValue("--pane-zoom"),
	).toBe("0.7");
});

test("a pane's zoom outlives its workspace's layout store", () => {
	const { view } = renderInWorkspace();
	fireEvent.click(screen.getByLabelText("Zoom root in"));
	view.unmount();
	renderInWorkspace(undefined, createLayoutStore("p1"));
	expect(shown()).toBe("110%");
});

test("the same terminal id in another project has its own zoom", () => {
	seedPaneZooms({ [terminalZoomKey("p2", "t1")]: 150 });
	renderInWorkspace();
	expect(shown()).toBe("100%");
});

const announced = () => screen.getByRole("status").textContent;

test("a zoom button or key says the new zoom in a polite status region", () => {
	renderInWorkspace({ chat: true });
	const status = screen.getByRole("status");
	expect(status.textContent).toBe("");
	fireEvent.click(screen.getByLabelText("Zoom root in"));
	expect(announced()).toBe("root zoom 110%");
	fireEvent.click(screen.getByLabelText("Zoom root to 100%, now 110%"));
	expect(announced()).toBe("root zoom 100%");
	fireEvent.keyDown(screen.getByTestId("inside-zoom"), {
		code: "Equal",
		key: "+",
		ctrlKey: true,
		shiftKey: true,
	});
	expect(announced()).toBe("root zoom 110%");
});

test("Ctrl + wheel does not announce a zoom", () => {
	renderInWorkspace();
	act(() => {
		screen.getByTestId("inside-zoom").dispatchEvent(
			new WheelEvent("wheel", {
				deltaY: -100,
				ctrlKey: true,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	expect(shown()).toBe("110%");
	expect(announced()).toBe("");
});

test("a pane with no project kept keeps its zoom to itself", () => {
	renderInWorkspace(undefined, createLayoutStore());
	expect(shown()).toBe("100%");
	fireEvent.click(screen.getByLabelText("Zoom root in"));
	expect(shown()).toBe("110%");
	expect(readPaneZoom(terminalZoomKey("p1", "t1"))).toBeUndefined();
});

test("Ctrl + wheel anywhere over the pane zooms it, focused or not, and takes the event", () => {
	renderInWorkspace();
	const event = new WheelEvent("wheel", {
		deltaY: -100,
		ctrlKey: true,
		bubbles: true,
		cancelable: true,
	});
	act(() => {
		screen.getByTestId("inside-zoom").dispatchEvent(event);
	});
	expect(event.defaultPrevented).toBe(true);
	expect(shown()).toBe("110%");
	const plain = new WheelEvent("wheel", {
		deltaY: -100,
		bubbles: true,
		cancelable: true,
	});
	screen.getByTestId("inside-zoom").dispatchEvent(plain);
	expect(plain.defaultPrevented).toBe(false);
	expect(shown()).toBe("110%");
});

test("a chat takes the editor's zoom keys", () => {
	renderInWorkspace({ chat: true });
	const inside = screen.getByTestId("inside-zoom");
	fireEvent.keyDown(inside, { code: "Equal", key: "+", ctrlKey: true, shiftKey: true });
	expect(shown()).toBe("110%");
	fireEvent.keyDown(inside, { code: "Minus", key: "_", ctrlKey: true, shiftKey: true });
	fireEvent.keyDown(inside, { code: "Minus", key: "_", ctrlKey: true, shiftKey: true });
	expect(shown()).toBe("90%");
	fireEvent.keyDown(inside, { code: "Digit0", key: "0", ctrlKey: true });
	expect(shown()).toBe("100%");
});

test("a terminal leaves the zoom keys to the shell", () => {
	renderInWorkspace();
	const inside = screen.getByTestId("inside-zoom");
	const sent = fireEvent.keyDown(inside, {
		code: "Equal",
		key: "+",
		ctrlKey: true,
		shiftKey: true,
	});
	expect(sent).toBe(true);
	fireEvent.keyDown(inside, { code: "Digit0", key: "0", ctrlKey: true });
	expect(shown()).toBe("100%");
});

test("the Move into targets are worked out only while the menu is open", () => {
	const moveTargets = vi.fn(() => [{ tabId: "tab-2", label: "Second" }]);
	const props = renderFrame({ moveTargets });
	expect(moveTargets).not.toHaveBeenCalled();
	openMenu();
	expect(moveTargets).toHaveBeenCalled();
	const sub = screen.getByTestId("terminal-move-into");
	expect(sub.closest("[role='menuitem']")?.getAttribute("data-disabled")).toBeNull();
	fireEvent.keyDown(screen.getByTestId("terminal-move-into"), { key: "ArrowRight" });
	fireEvent.click(screen.getByTestId("terminal-move-into-tab-2"));
	expect(props.onMoveInto).toHaveBeenCalledWith("t1", "tab-2");
});

test("with no other tab to join, Move into is offered but disabled", () => {
	renderFrame({ moveTargets: () => [] });
	openMenu();
	expect(
		screen
			.getByTestId("terminal-move-into")
			.closest("[role='menuitem']")
			?.getAttribute("data-disabled"),
	).not.toBeNull();
});
