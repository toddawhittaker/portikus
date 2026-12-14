import type { Workspace } from "@portikus/contracts";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	FakeWebSocket,
	json,
	renderApp,
	stubFetch,
	USER,
	WORKSPACE,
} from "./test-utils.js";
import { shortTime } from "./text.js";

const THROTTLE = {
	at: "2026-09-25T12:00:00.000Z",
	thresholdPercent: 80,
	windowMinutes: 30,
	sharePercent: 25,
	idleLiftMinutes: null,
	idleLiftPercent: null,
};

beforeEach(() => {
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", FakeWebSocket);
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, USER);
		// Nothing else matters here; an empty answer keeps each pane quiet.
		return json(404, { code: "NOT_FOUND", message: "Not here." });
	});
});

afterEach(() => vi.unstubAllGlobals());

async function openShell() {
	renderApp(`/workspaces/${WORKSPACE.id}`);
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const socket = FakeWebSocket.last as FakeWebSocket;
	act(() => {
		socket.readyState = 1;
		socket.onopen?.();
	});
	return {
		socket,
		push(workspace: Partial<Workspace>) {
			act(() =>
				socket.onmessage?.({
					data: JSON.stringify({
						type: "workspace",
						workspace: { ...WORKSPACE, ...workspace },
					}),
				}),
			);
		},
	};
}

test("a throttle shows the notice; dismissing it lasts until a new throttle", async () => {
	const { push } = await openShell();
	push({ cpuThrottle: THROTTLE });
	expect((await screen.findByTestId("throttle-notice")).textContent).toContain(
		"more than 80% busy for 30 minutes",
	);

	fireEvent.click(
		screen.getByRole("button", { name: "Dismiss the slowed-down notice" }),
	);
	expect(screen.queryByTestId("throttle-notice")).toBeNull();
	expect(document.activeElement).toBe(screen.getByRole("main", { name: "Work area" }));
	// The screen-reader status empties too, so the dismissed message does not linger.
	expect(screen.getByTestId("throttle-announce").textContent).toBe("");

	push({ cpuThrottle: THROTTLE });
	expect(screen.queryByTestId("throttle-notice")).toBeNull();
	expect(screen.getByTestId("throttle-announce").textContent).toBe("");
	push({ cpuThrottle: { ...THROTTLE, at: "2026-09-25T14:00:00.000Z" } });
	expect(screen.getByTestId("throttle-notice")).toBeDefined();
	expect(screen.getByTestId("throttle-announce").textContent).not.toBe("");
});

test("a network throttle shows its own notice and says so when it lifts", async () => {
	const { push } = await openShell();
	push({
		networkThrottle: {
			at: "2026-09-25T12:00:00.000Z",
			windowMinutes: 15,
			up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
			down: null,
		},
	});
	expect((await screen.findByTestId("network-throttle-notice")).textContent).toContain(
		`Slowed to 2 Mbit/s up since ${shortTime("2026-09-25T12:00:00.000Z")} because it uploaded over 5 Mbit/s for 15 minutes`,
	);
	// The CPU notice is its own; this slowdown does not raise it.
	expect(screen.queryByTestId("throttle-notice")).toBeNull();

	push({ networkThrottle: null });
	expect(screen.queryByTestId("network-throttle-notice")).toBeNull();
	expect(await screen.findByText("Your workspace is back to full speed")).toBeDefined();
});

test("Still working? sends activity, and an unanswered stop says why", async () => {
	const { socket, push } = await openShell();
	// Nearly at the deadline, so the stop that follows is the idle stop.
	const stopAt = new Date(Date.now() + 30_000).toISOString();
	const lastActivityAt = new Date(Date.now() + 30_000 - 65 * 60_000).toISOString();
	push({ idleStopAt: stopAt, lastActivityAt });

	const button = await screen.findByRole("button", { name: "Keep working" });
	socket.sent = [];
	fireEvent.click(button);
	expect(socket.sent).toContain(JSON.stringify({ type: "activity" }));

	push({
		idleStopAt: stopAt,
		lastActivityAt,
		state: "stopping",
		desiredState: "stopped",
	});
	push({ idleStopAt: null, state: "stopped", desiredState: "stopped" });
	expect((await screen.findByTestId("idle-stopped")).textContent).toBe(
		"Stopped after 60 minutes without activity.",
	);
	expect(screen.queryByTestId("idle-notice")).toBeNull();
});

test("the throttle notice's Restart workspace… opens the workspace dialog with Restart's confirmation", async () => {
	const { push } = await openShell();
	push({ cpuThrottle: THROTTLE });
	fireEvent.click(await screen.findByRole("button", { name: "Restart workspace…" }));
	expect(screen.getByTestId("dialog-workspace-status")).toBeDefined();
	expect(screen.getByTestId("dialog-workspace-restart")).toBeDefined();
});

test("while the workspace is already changing, Restart workspace… opens the dialog without a confirmation that could not run", async () => {
	const { push } = await openShell();
	push({ cpuThrottle: THROTTLE, pendingOperation: "reset-docker" });
	fireEvent.click(await screen.findByRole("button", { name: "Restart workspace…" }));
	expect(screen.getByTestId("dialog-workspace-status")).toBeDefined();
	expect(screen.queryByTestId("dialog-workspace-restart")).toBeNull();
});

test("side panes show skeletons while starting and a static message once stopped", async () => {
	const { push } = await openShell();
	push({ state: "starting" });
	expect(
		screen.getByRole("region", { name: "Projects" }).getAttribute("aria-busy"),
	).toBe("true");
	push({ state: "stopped", desiredState: "stopped" });
	expect(
		screen.getByRole("region", { name: "Projects" }).getAttribute("aria-busy"),
	).toBeNull();
	expect(screen.getByText("Start your workspace to see your projects")).toBeDefined();
	expect(screen.getByText("Start your workspace to see its files")).toBeDefined();
	// Plain muted text: the pane heading stays the only heading in the pane.
	expect(screen.getByText("Start your workspace to see your projects").tagName).toBe(
		"P",
	);
	expect(document.querySelector("[aria-busy='true']")).toBeNull();
});
