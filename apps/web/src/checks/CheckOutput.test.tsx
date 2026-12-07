/** The check output follows the student's screen-reader setting. */
import { CloseCode, EDITOR_SETTINGS_DEFAULTS } from "@portikus/contracts";
import { ToastProvider } from "@portikus/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../api/queryClient.js";
import { editorSettingsKey } from "../editor/settingsQueries.js";
import { REFUSED_LINK_MESSAGE } from "../links.js";
import { enableWebglRenderer } from "../terminal/webglRenderer.js";
import { CheckOutput } from "./CheckOutput.js";

const dropWebgl = vi.fn();
vi.mock("../terminal/webglRenderer.js", () => ({
	enableWebglRenderer: vi.fn(() => dropWebgl),
}));

const opened = vi.hoisted(() => ({
	terminals: [] as import("@xterm/xterm").Terminal[],
	constructed: [] as unknown[],
	sockets: [] as { onclose?: (event: { code: number }) => void }[],
}));

vi.mock("@xterm/xterm", async () => {
	const actual = await vi.importActual<typeof import("@xterm/xterm")>("@xterm/xterm");
	class RecordingTerminal extends actual.Terminal {
		constructor(options?: ConstructorParameters<typeof actual.Terminal>[0]) {
			super(options);
			opened.terminals.push(this);
			opened.constructed.push(options);
		}
	}
	return { ...actual, Terminal: RecordingTerminal };
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	opened.terminals.length = 0;
	opened.constructed.length = 0;
	opened.sockets.length = 0;
	vi.unstubAllGlobals();
});

function renderOutput(screenReaderMode: boolean) {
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
	vi.stubGlobal(
		"WebSocket",
		class {
			onclose?: (event: { code: number }) => void;
			constructor() {
				opened.sockets.push(this);
			}
			close() {}
		},
	);
	const client = createQueryClient();
	const settings = { ...EDITOR_SETTINGS_DEFAULTS, screenReaderMode, timezones: [] };
	client.setQueryData(editorSettingsKey, settings);
	const { unmount } = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<CheckOutput
					workspaceId="w"
					projectId="p"
					checkId="c"
					name="Tests"
					onFinished={vi.fn()}
				/>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { client, settings, unmount };
}

test("the check output starts without screen-reader mode when the setting is off", async () => {
	renderOutput(false);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	expect(opened.terminals[0]?.options.screenReaderMode).toBe(false);
});

test("the check output enforces the same 4.5:1 contrast as the terminals", async () => {
	renderOutput(false);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	expect(opened.terminals[0]?.options.minimumContrastRatio).toBe(4.5);
});

test("the check output uses screen-reader mode and follows a change live", async () => {
	const { client, settings } = renderOutput(true);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	expect(opened.terminals[0]?.options.screenReaderMode).toBe(true);

	act(() => {
		client.setQueryData(editorSettingsKey, { ...settings, screenReaderMode: false });
	});
	await waitFor(() =>
		expect(opened.terminals[0]?.options.screenReaderMode).toBe(false),
	);
	expect(opened.terminals).toHaveLength(1);
});

test("the GPU renderer starts on the output once and goes with it", async () => {
	const { unmount } = renderOutput(false);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	expect(enableWebglRenderer).toHaveBeenCalledTimes(1);
	expect(dropWebgl).not.toHaveBeenCalled();
	unmount();
	expect(dropWebgl).toHaveBeenCalledTimes(1);
});

test("the output is named after its check", async () => {
	renderOutput(false);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	expect(screen.getByRole("log").getAttribute("aria-label")).toBe("Output of Tests");
});

test("a too-many-sockets close is explained in the output (SPEC.md §24.13)", async () => {
	renderOutput(false);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	const terminal = opened.terminals[0];
	if (!terminal) throw new Error("no terminal");
	const writeln = vi.spyOn(terminal, "writeln");
	opened.sockets[0]?.onclose?.({ code: CloseCode.TOO_MANY_SOCKETS });
	expect(writeln).toHaveBeenCalledWith(
		expect.stringContaining("too many check panels"),
	);
});

test("an OSC 8 hyperlink in the output opens nothing", async () => {
	const open = vi.fn();
	vi.stubGlobal("open", open);
	renderOutput(false);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	const handler = opened.terminals[0]?.options.linkHandler;
	// Without a handler xterm.js asks the student to confirm and then opens the URL.
	if (!handler)
		throw new Error("no link handler: xterm's confirm-and-open default is live");
	const range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };
	for (const url of [
		"https://example.invalid/a",
		"http://localhost:3000/",
		`${window.location.origin}/admin`,
	]) {
		handler.activate(new MouseEvent("click"), url, range);
	}
	expect(open).not.toHaveBeenCalled();
});

test("an address in the output opens nothing and says so", async () => {
	const open = vi.fn();
	vi.stubGlobal("open", open);
	renderOutput(false);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	const handler = opened.terminals[0]?.options.linkHandler;
	act(() =>
		handler?.activate(new MouseEvent("click"), "https://example.invalid/", {} as never),
	);
	expect(open).not.toHaveBeenCalled();
	expect(
		screen.getByText(REFUSED_LINK_MESSAGE).closest('[role="status"]'),
	).not.toBeNull();
});

test("the check output turns xterm's own logging off, so parser errors never reach the console", async () => {
	renderOutput(false);
	await waitFor(() => expect(opened.terminals).toHaveLength(1));
	expect(opened.constructed[0]).toMatchObject({ logLevel: "off" });
});
