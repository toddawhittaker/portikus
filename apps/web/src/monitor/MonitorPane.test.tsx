/**
 * The Monitor tab (SPEC.md §18.3): the figures, the process list, and a
 * refresh that runs only while the tab is shown.
 */

import { ToastProvider } from "@portikus/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { RightPaneContext } from "../shell/rightPane.js";
import { json, openToggletip } from "../test-utils.js";
import { shortTime } from "../text.js";
import { MonitorPane, type NetworkCaps, networkCapsOf } from "./MonitorPane.js";

const WORKSPACE = "22222222-2222-4222-8222-222222222222";

const USAGE = {
	observedAt: "2026-01-01T00:00:00.000Z",
	cpuPercent: 12.5,
	memory: { usedBytes: 512 * 1024, totalBytes: 1024 * 1024 },
	disk: { usedBytes: 2 * 1024 * 1024, totalBytes: 4 * 1024 * 1024 },
	network: { receiveBytesPerSecond: 2048, transmitBytesPerSecond: null },
	processes: [
		{
			pid: 7,
			cpuPercent: 10,
			residentBytes: 4096,
			command: "node",
			startTicks: 100,
			stoppable: true,
			commandLine: null,
		},
		{
			pid: 9,
			cpuPercent: 1,
			residentBytes: 1024,
			command: "python",
			startTicks: 100,
			stoppable: true,
			commandLine: null,
		},
	],
	storage: { home: null, docker: null, recovery: null },
};

function renderPane(networkCaps?: NetworkCaps | null) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<MonitorPane workspaceId={WORKSPACE} networkCaps={networkCaps} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

test("shows CPU, memory, disk, network rates and the process list", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane();
	await waitFor(() =>
		expect(screen.getByTestId("monitor-cpu").textContent).toBe("12.5%"),
	);
	expect(screen.getByTestId("monitor-memory").textContent).toBe("512 KB / 1.0 MB");
	expect(screen.getByTestId("monitor-disk").textContent).toBe("2.0 MB / 4.0 MB");
	expect(screen.getByTestId("monitor-receive").textContent).toBe("2.0 KB/s");
	expect(screen.getByTestId("monitor-transmit").textContent).toBe("—");
	const rows = screen.getAllByTestId(/monitor-process-/);
	expect(rows[0]?.textContent).toContain("node");
	expect(rows[1]?.textContent).toContain("python");
	expect(screen.getByTestId("monitor").textContent).not.toContain("btop");
});

// SPEC.md 19.4: upload and download have their own caps.
test("a workspace's upload and download caps show beside the network rates", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane({ upMbit: 10, downMbit: 2500 });
	const line = await screen.findByTestId("monitor-network-limit");
	expect(line.textContent).toBe("up to 10 Mbit/s up, 2,500 Mbit/s down");
	// Read as "Network, up to 10 Mbit/s up, 2,500 Mbit/s down", ahead of the live rates.
	expect(line.previousElementSibling?.textContent).toBe("Network");
	expect(line.nextElementSibling?.nextElementSibling).toBe(
		screen.getByTestId("monitor-receive"),
	);
	// A fixed limit is not a warning: no notice, no alert.
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByTestId("monitor").textContent).not.toContain("at its limit");
});

test("each slowed direction says since when, by its own time", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane({
		upMbit: 2,
		downMbit: 20,
		throttle: {
			at: "2026-09-26T12:00:00.000Z",
			windowMinutes: 15,
			up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
			down: {
				at: "2026-09-26T12:20:00.000Z",
				averageMbit: 140,
				thresholdMbit: 100,
				rateMbit: 20,
			},
		},
	});
	const slowed = await screen.findByTestId("monitor-network-throttle");
	expect(slowed.textContent).toContain(
		`2 Mbit/s up since ${shortTime("2026-09-26T12:00:00.000Z")}`,
	);
	expect(slowed.textContent).toContain(
		`20 Mbit/s down since ${shortTime("2026-09-26T12:20:00.000Z")}`,
	);
});

test("a throttled workspace says how far it was slowed and why, under Network", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane({
		upMbit: 2,
		downMbit: 200,
		throttle: {
			at: "2026-09-26T12:00:00.000Z",
			windowMinutes: 15,
			up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
			down: null,
		},
	});
	const slowed = await screen.findByTestId("monitor-network-throttle");
	expect(slowed.textContent).toBe(
		`Slowed to 2 Mbit/s up since ${shortTime("2026-09-26T12:00:00.000Z")} because it uploaded over 5 Mbit/s for 15 minutes`,
	);
	expect(slowed.previousElementSibling?.textContent).toBe("Guard");
	// The effective caps still read on their own row, ahead of it.
	expect(screen.getByTestId("monitor-network-limit").textContent).toBe(
		"up to 2 Mbit/s up, 200 Mbit/s down",
	);
});

test("without a throttle there is no Slowed row", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane({ upMbit: 10, downMbit: 200, throttle: null });
	await screen.findByTestId("monitor-network-limit");
	expect(screen.queryByTestId("monitor-network-throttle")).toBeNull();
	expect(screen.queryByText("Guard")).toBeNull();
});

test("with no known cap the Monitor has no network limit line", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane(null);
	await screen.findByTestId("monitor-cpu");
	expect(screen.queryByTestId("monitor-network-limit")).toBeNull();
	expect(screen.queryByText("Network")).toBeNull();
	cleanup();
	renderPane();
	await screen.findByTestId("monitor-cpu");
	expect(screen.queryByTestId("monitor-network-limit")).toBeNull();
});

test("a throttled workspace shows its Guard row even when a cap is unknown", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane({
		upMbit: null,
		downMbit: 200,
		throttle: {
			at: "2026-09-26T12:00:00.000Z",
			windowMinutes: 15,
			up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
			down: null,
		},
	});
	const slowed = await screen.findByTestId("monitor-network-throttle");
	expect(slowed.textContent).toContain("Slowed to 2 Mbit/s up");
	expect(slowed.previousElementSibling?.textContent).toBe("Guard");
	// The cap that is known still shows.
	expect(screen.getByTestId("monitor-network-limit").textContent).toBe(
		"up to 200 Mbit/s down",
	);
});

test("one known cap shows alone, whichever it is, and two unknown ones show no line", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	const view = renderPane({ upMbit: 10, downMbit: null });
	expect((await screen.findByTestId("monitor-network-limit")).textContent).toBe(
		"up to 10 Mbit/s up",
	);
	view.unmount();
	const none = renderPane({ upMbit: null, downMbit: null });
	await screen.findByTestId("monitor-receive");
	expect(screen.queryByTestId("monitor-network-limit")).toBeNull();
	none.unmount();
});

test("networkCapsOf keeps the throttle when a cap is unknown, and is null with no workspace", () => {
	expect(networkCapsOf(undefined)).toBeNull();
	expect(
		networkCapsOf({ networkUpMbit: null, networkDownMbit: 5, networkThrottle: null }),
	).toEqual({ upMbit: null, downMbit: 5, throttle: null });
});

test("clicking a column sorts it, and clicking again reverses it", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () =>
			json(200, {
				...USAGE,
				processes: [
					{
						pid: 10,
						cpuPercent: 50,
						residentBytes: 100,
						command: "node10",
						startTicks: 100,
						stoppable: true,
						commandLine: null,
					},
					{
						pid: 2,
						cpuPercent: 1,
						residentBytes: 5000,
						command: "node2",
						startTicks: 100,
						stoppable: true,
						commandLine: null,
					},
				],
			}),
		),
	);
	renderPane();
	await waitFor(() => expect(screen.getByTestId("monitor-process-2")).toBeTruthy());
	const pids = () =>
		screen
			.getAllByTestId(/monitor-process-/)
			.map((row) => row.getAttribute("data-testid"));

	// Default is CPU descending, so the busier process is first.
	expect(pids()).toEqual(["monitor-process-10", "monitor-process-2"]);

	const spoken = screen.getByTestId("monitor-sort-announce");
	expect(spoken.textContent).toBe("");

	fireEvent.click(screen.getByRole("button", { name: "PID" }));
	expect(pids()).toEqual(["monitor-process-2", "monitor-process-10"]);
	expect(spoken.textContent).toBe("Sorted by PID, ascending");
	fireEvent.click(screen.getByRole("button", { name: "PID" }));
	expect(pids()).toEqual(["monitor-process-10", "monitor-process-2"]);
	expect(spoken.textContent).toBe("Sorted by PID, descending");

	// Memory, like CPU, starts with the biggest.
	fireEvent.click(screen.getByRole("button", { name: "Memory" }));
	expect(pids()).toEqual(["monitor-process-2", "monitor-process-10"]);
	expect(spoken.textContent).toBe("Sorted by Memory, descending");
	expect(
		screen.getByRole("columnheader", { name: "Memory" }).getAttribute("aria-sort"),
	).toBe("descending");
	expect(
		screen.getByRole("columnheader", { name: "PID" }).hasAttribute("aria-sort"),
	).toBe(false);
});

test("refreshes once a second while shown and stops when it goes away", async () => {
	vi.useFakeTimers();
	const calls = vi.fn(async () => json(200, USAGE));
	vi.stubGlobal("fetch", calls);
	const view = renderPane();
	await act(async () => {});
	expect(calls.mock.calls.length).toBeGreaterThan(0);
	const first = calls.mock.calls.length;
	await act(async () => {
		await vi.advanceTimersByTimeAsync(1000);
	});
	expect(calls.mock.calls.length).toBeGreaterThan(first);
	const shown = calls.mock.calls.length;
	view.unmount();
	await act(async () => {
		await vi.advanceTimersByTimeAsync(5000);
	});
	expect(calls.mock.calls.length).toBe(shown);
});

test("the Monitor heading is for screen readers only; the tab names the pane", () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane();
	const heading = screen.getByRole("heading", { level: 2, name: "Monitor" });
	expect(heading.className).toBe("sr-only");
	// In a pane head like the other surfaces, so their bodies start level.
	expect(heading.parentElement?.className).toContain("pk-pane-head");
});

const OWN = {
	pid: 7,
	cpuPercent: 10,
	residentBytes: 4096,
	command: "node",
	startTicks: 123,
	stoppable: true,
	commandLine: "node server.js --port 3000",
};
const SYSTEM = {
	pid: 1,
	cpuPercent: 0,
	residentBytes: 1024,
	command: "systemd",
	startTicks: 1,
	stoppable: false,
	commandLine: null,
};

function errorBody(status: number, code: string): Response {
	return new Response(JSON.stringify({ code, message: code }), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/** Usage answers with `processes`; a stop answers with the next queued response. */
function stubStops(processes: unknown[], stops: Response[]) {
	const calls: { url: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/stop")) {
				calls.push({ url, body: JSON.parse(String(init?.body)) });
				return stops.shift() ?? json(200, { pid: 7, exited: true });
			}
			return json(200, { ...USAGE, processes });
		}),
	);
	return calls;
}

test("Stop is offered only on processes the student may stop", async () => {
	stubStops([OWN, SYSTEM], []);
	renderPane();
	await screen.findByRole("button", { name: "Stop node (PID 7)" });
	expect(screen.queryByRole("button", { name: /Stop systemd/ })).toBeNull();
	expect(
		screen
			.getByTestId("monitor-process-1")
			.querySelector("[title]")
			?.getAttribute("title"),
	).toBe("systemd");
});

test("every row has two fixed action cells: the command disclosure, then the danger-red Stop", async () => {
	const chevronOnly = { ...OWN, pid: 8, stoppable: false };
	const stopOnly = { ...OWN, pid: 9, commandLine: null };
	stubStops([OWN, SYSTEM, chevronOnly, stopOnly], []);
	renderPane();
	await screen.findByRole("button", { name: "Stop node (PID 7)" });
	const slots = (pid: number) =>
		Array.from(
			screen.getByTestId(`monitor-process-${pid}`).querySelectorAll(".pk-action-slot"),
		);
	for (const pid of [7, 1, 8, 9]) expect(slots(pid)).toHaveLength(2);
	expect(slots(7)[0]?.querySelector("[aria-expanded]")).not.toBeNull();
	expect(slots(7)[1]?.getAttribute("data-testid")).toBeNull();
	expect(slots(7)[1]?.querySelector("[data-testid='monitor-stop-7']")).not.toBeNull();
	// A missing button leaves its own cell empty rather than moving the other.
	expect(slots(8)[1]?.childElementCount).toBe(0);
	expect(slots(9)[0]?.childElementCount).toBe(0);
	expect(slots(9)[1]?.querySelector("[data-testid='monitor-stop-9']")).not.toBeNull();
	expect(slots(1).every((slot) => slot.childElementCount === 0)).toBe(true);
	expect(
		screen.getByTestId("monitor-stop-7").classList.contains("pk-iconbtn-danger"),
	).toBe(true);
});

test("stopping sends the start ticks, hides the row, announces it and moves focus to the heading", async () => {
	const calls = stubStops([OWN, SYSTEM], [json(200, { pid: 7, exited: true })]);
	renderPane();
	fireEvent.click(await screen.findByRole("button", { name: "Stop node (PID 7)" }));
	const dialog = screen.getByTestId("dialog-stop-process");
	expect(dialog.textContent).toContain("Stop node?");
	expect(dialog.textContent).toContain("PID 7");
	fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));

	await waitFor(() => expect(screen.queryByTestId("dialog-stop-process")).toBeNull());
	expect(calls[0]?.url).toBe(`/workspaces/${WORKSPACE}/processes/7/stop`);
	expect(calls[0]?.body).toEqual({ startTicks: 123, force: false });
	expect(screen.queryByTestId("monitor-process-7")).toBeNull();
	expect(screen.getByTestId("monitor-stop-announce").textContent).toBe(
		"node (PID 7) stopped.",
	);
	await waitFor(() =>
		expect(document.activeElement).toBe(
			screen.getByTestId("monitor-processes-heading"),
		),
	);
});

test("a process that outlives Stop keeps the dialog open and offers Force stop", async () => {
	const calls = stubStops(
		[OWN],
		[json(200, { pid: 7, exited: false }), json(200, { pid: 7, exited: true })],
	);
	renderPane();
	fireEvent.click(await screen.findByRole("button", { name: "Stop node (PID 7)" }));
	fireEvent.click(
		within(screen.getByTestId("dialog-stop-process")).getByRole("button", {
			name: "Stop",
		}),
	);

	const force = await screen.findByRole("button", { name: "Force stop" });
	expect(screen.getByTestId("stop-process-status").textContent).toBe(
		"node is still running.",
	);
	expect(screen.getByTestId("stop-process-status").getAttribute("role")).toBe("status");
	fireEvent.click(force);
	await waitFor(() => expect(screen.queryByTestId("dialog-stop-process")).toBeNull());
	expect(calls.map((call) => call.body)).toEqual([
		{ startTicks: 123, force: false },
		{ startTicks: 123, force: true },
	]);
});

test.each([
	[404, "PROCESS_NOT_FOUND", "That program has already stopped."],
	[
		409,
		"PROCESS_CHANGED",
		"That process ID now belongs to a different program. Refresh and try again.",
	],
	[
		403,
		"PROCESS_PROTECTED",
		"Portikus needs this process, so it cannot be stopped here.",
	],
	[
		500,
		"INTERNAL",
		"That program could not be stopped. Try again, or end it from a terminal.",
	],
])("a %i %s refusal shows in the dialog in plain words", async (status, code, text) => {
	stubStops([OWN], [errorBody(status, code)]);
	renderPane();
	fireEvent.click(await screen.findByRole("button", { name: "Stop node (PID 7)" }));
	fireEvent.click(
		within(screen.getByTestId("dialog-stop-process")).getByRole("button", {
			name: "Stop",
		}),
	);
	await waitFor(() =>
		expect(screen.getByTestId("stop-process-status").textContent).toBe(text),
	);
	expect(screen.getByTestId("dialog-stop-process")).toBeTruthy();
});

test("the disclosure reveals the student's own full command line", async () => {
	stubStops([OWN, SYSTEM], []);
	renderPane();
	const toggle = await screen.findByRole("button", {
		name: "Show the full command for PID 7",
	});
	expect(
		screen.queryByRole("button", { name: "Show the full command for PID 1" }),
	).toBeNull();
	expect(toggle.getAttribute("aria-expanded")).toBe("false");
	fireEvent.click(toggle);
	expect(toggle.getAttribute("aria-expanded")).toBe("true");
	expect(screen.getByTestId("monitor-command-7").textContent).toBe(
		"node server.js --port 3000",
	);
	expect(toggle.getAttribute("aria-controls")).toBe("monitor-command-7");
	fireEvent.click(toggle);
	expect(screen.queryByTestId("monitor-command-7")).toBeNull();
});

test("the sort comes from the right pane, so a notice can open Monitor sorted", async () => {
	stubStops(
		[
			{ ...OWN, pid: 3, cpuPercent: 90, residentBytes: 10 },
			{ ...OWN, pid: 4, cpuPercent: 1, residentBytes: 9000 },
		],
		[],
	);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<RightPaneContext.Provider
				value={{
					pane: "monitor",
					show: () => {},
					monitorSort: { column: "memory", direction: "descending" },
					setMonitorSort: () => {},
					monitorFocus: false,
					setMonitorFocus: () => {},
				}}
			>
				<ToastProvider>
					<MonitorPane workspaceId={WORKSPACE} />
				</ToastProvider>
			</RightPaneContext.Provider>
		</QueryClientProvider>,
	);
	await screen.findByTestId("monitor-process-4");
	expect(
		screen
			.getAllByTestId(/monitor-process-/)
			.map((row) => row.getAttribute("data-testid")),
	).toEqual(["monitor-process-4", "monitor-process-3"]);
	expect(
		screen.getByRole("columnheader", { name: "Memory" }).getAttribute("aria-sort"),
	).toBe("descending");
});

/** Usage answers with whatever `list.rows` holds when asked. */
function stubLive(rows: unknown[], stops: Response[] = []) {
	const list = { rows };
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).endsWith("/stop")) {
				return stops.shift() ?? json(200, { pid: 7, exited: true });
			}
			return json(200, { ...USAGE, processes: list.rows });
		}),
	);
	return list;
}

test("when a sample takes away the focused row, focus goes to the Processes heading", async () => {
	const list = stubLive([OWN, SYSTEM]);
	renderPane();
	const stop = await screen.findByRole("button", { name: "Stop node (PID 7)" });
	stop.focus();
	list.rows = [SYSTEM];
	await waitFor(() => expect(screen.queryByTestId("monitor-process-7")).toBeNull(), {
		timeout: 3000,
	});
	await waitFor(() =>
		expect(document.activeElement).toBe(
			screen.getByTestId("monitor-processes-heading"),
		),
	);
});

test("after 'already stopped' and Cancel, the row leaving moves focus to the heading", async () => {
	const list = stubLive([OWN, SYSTEM], [errorBody(404, "PROCESS_NOT_FOUND")]);
	renderPane();
	fireEvent.click(await screen.findByRole("button", { name: "Stop node (PID 7)" }));
	const dialog = screen.getByTestId("dialog-stop-process");
	fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
	await waitFor(() =>
		expect(screen.getByTestId("stop-process-status").textContent).toBe(
			"That program has already stopped.",
		),
	);
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(screen.queryByTestId("dialog-stop-process")).toBeNull());
	list.rows = [SYSTEM];
	await waitFor(
		() =>
			expect(document.activeElement).toBe(
				screen.getByTestId("monitor-processes-heading"),
			),
		{ timeout: 3000 },
	);
});

test("the row order holds while focus is in the list, and sorts again when it leaves", async () => {
	const busy = { ...OWN, pid: 3, cpuPercent: 90 };
	const quiet = { ...OWN, pid: 4, cpuPercent: 1 };
	const list = stubLive([busy, quiet]);
	renderPane();
	const order = () =>
		screen
			.getAllByTestId(/monitor-process-\d/)
			.map((row) => row.getAttribute("data-testid"));
	(await screen.findByRole("button", { name: "Stop node (PID 4)" })).focus();
	expect(order()).toEqual(["monitor-process-3", "monitor-process-4"]);
	list.rows = [busy, { ...quiet, cpuPercent: 99 }];
	await waitFor(
		() => expect(screen.getByTestId("monitor-process-4").textContent).toContain("99"),
		{
			timeout: 3000,
		},
	);
	expect(order()).toEqual(["monitor-process-3", "monitor-process-4"]);
	act(() => screen.getByTestId("monitor-processes-heading").focus());
	await waitFor(() =>
		expect(order()).toEqual(["monitor-process-4", "monitor-process-3"]),
	);
});

/** node (7) runs npm (20), which runs esbuild (21); python (9) is on its own. */
const TREE = [
	{ ...OWN, ppid: 1 },
	{ ...OWN, pid: 20, command: "npm", startTicks: 200, ppid: 7, commandLine: null },
	{ ...OWN, pid: 21, command: "esbuild", startTicks: 210, ppid: 20, commandLine: null },
	{ ...OWN, pid: 9, command: "python", startTicks: 90, ppid: 1, commandLine: null },
];

/** Usage answers with `processes`; a tree action answers with the next queued response. */
function stubTreeActions(processes: unknown[], answers: Response[]) {
	const calls: { url: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/stop-tree") || url.endsWith("/lower-priority")) {
				calls.push({ url, body: JSON.parse(String(init?.body)) });
				return answers.shift() ?? json(200, {});
			}
			return json(200, { ...USAGE, processes });
		}),
	);
	return calls;
}

async function openStop(name: string) {
	fireEvent.click(await screen.findByRole("button", { name: `Stop ${name}` }));
	return screen.getByTestId("dialog-stop-process");
}

test("the stop dialog offers to stop the children only when the sample shows some", async () => {
	stubTreeActions(TREE, []);
	renderPane();
	let dialog = await openStop("node (PID 7)");
	expect(
		within(dialog).getByRole("checkbox", { name: "Also stop its 2 child processes" }),
	).toBeTruthy();
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(screen.queryByTestId("dialog-stop-process")).toBeNull());
	dialog = await openStop("python (PID 9)");
	expect(within(dialog).queryByRole("checkbox")).toBeNull();
	expect(
		within(dialog).getByRole("button", { name: "Lower its priority instead" }),
	).toBeTruthy();
});

test("stopping with children shows the child count, then hides the whole tree", async () => {
	const calls = stubTreeActions(TREE, [
		json(200, { pid: 7, exited: true, signalled: 3, refused: 0, remaining: [] }),
	]);
	renderPane();
	const dialog = await openStop("node (PID 7)");
	expect(dialog.textContent).toContain("PID 7 is asked to stop.");
	fireEvent.click(
		within(dialog).getByRole("checkbox", { name: "Also stop its 2 child processes" }),
	);
	expect(dialog.textContent).toContain(
		"PID 7 and its 2 child processes are asked to stop.",
	);
	// Nothing is sent before the student confirms.
	expect(calls).toEqual([]);
	fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));

	await waitFor(() => expect(screen.queryByTestId("dialog-stop-process")).toBeNull());
	expect(calls[0]).toEqual({
		url: `/workspaces/${WORKSPACE}/processes/7/stop-tree`,
		body: { startTicks: 123, force: false },
	});
	for (const pid of [7, 20, 21]) {
		expect(screen.queryByTestId(`monitor-process-${pid}`)).toBeNull();
	}
	expect(screen.getByTestId("monitor-process-9")).toBeTruthy();
	expect(screen.getByTestId("monitor-stop-announce").textContent).toBe(
		"node (PID 7) and its children stopped.",
	);
});

test("Force stop of a tree names the survivors from the first answer", async () => {
	const survivor = { pid: 21, startTicks: 210 };
	const calls = stubTreeActions(TREE, [
		json(200, {
			pid: 7,
			exited: false,
			signalled: 3,
			refused: 1,
			remaining: [survivor],
		}),
		json(200, { pid: 7, exited: true, signalled: 1, refused: 0, remaining: [] }),
	]);
	renderPane();
	const dialog = await openStop("node (PID 7)");
	fireEvent.click(within(dialog).getByRole("checkbox"));
	fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
	const force = await screen.findByRole("button", { name: "Force stop" });
	expect(screen.getByTestId("stop-process-status").textContent).toBe(
		"1 process is still running.",
	);
	// The choices belong to the first press only.
	expect(within(dialog).queryByRole("checkbox")).toBeNull();
	fireEvent.click(force);
	await waitFor(() => expect(screen.queryByTestId("dialog-stop-process")).toBeNull());
	expect(calls.map((call) => call.body)).toEqual([
		{ startTicks: 123, force: false },
		{ startTicks: 123, force: true, remaining: [survivor] },
	]);
});

test("Lower its priority instead sends only the start ticks and shows the outcome", async () => {
	const calls = stubTreeActions(TREE, [
		json(200, { pid: 7, lowered: 3, refused: 0 }),
		json(200, { pid: 7, lowered: 0, refused: 1 }),
	]);
	renderPane();
	let dialog = await openStop("node (PID 7)");
	fireEvent.click(
		within(dialog).getByRole("button", { name: "Lower its priority instead" }),
	);
	await waitFor(() => expect(screen.queryByTestId("dialog-stop-process")).toBeNull());
	expect(await screen.findByText("Lowered the priority of node (PID 7).")).toBeTruthy();
	expect(screen.getByText("3 processes now run after everything else.")).toBeTruthy();
	// The browser never names a nice value; the agent only ever lowers.
	expect(calls[0]).toEqual({
		url: `/workspaces/${WORKSPACE}/processes/7/lower-priority`,
		body: { startTicks: 123 },
	});
	// Nothing was stopped.
	expect(screen.getByTestId("monitor-process-7")).toBeTruthy();
	dialog = await openStop("node (PID 7)");
	fireEvent.click(
		within(dialog).getByRole("button", { name: "Lower its priority instead" }),
	);
	expect(
		await screen.findByText(
			"node (PID 7) already runs at the lowest priority. One process Portikus needs was left alone.",
		),
	).toBeTruthy();
});

test("a session leader whose children were re-parented still offers to stop them", async () => {
	stubTreeActions(
		[
			{ ...OWN, ppid: 1, session: 7 },
			{ ...OWN, pid: 20, command: "npm", startTicks: 200, ppid: 1, session: 7 },
			{ ...OWN, pid: 9, command: "python", startTicks: 90, ppid: 1, session: 9 },
		],
		[],
	);
	renderPane();
	const dialog = await openStop("node (PID 7)");
	expect(
		within(dialog).getByRole("checkbox", { name: "Also stop its 1 child process" }),
	).toBeTruthy();
});

test("while a stop is pending, Lower its priority instead stays focusable and does nothing", async () => {
	let finish: (answer: Response) => void = () => {};
	const pending = new Promise<Response>((resolve) => {
		finish = resolve;
	});
	const calls = stubTreeActions(TREE, [pending as unknown as Response]);
	renderPane();
	const dialog = await openStop("node (PID 7)");
	fireEvent.click(within(dialog).getByRole("checkbox"));
	fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
	const lower = within(dialog).getByRole("button", {
		name: "Lower its priority instead",
	});
	await waitFor(() => expect(lower.getAttribute("aria-disabled")).toBe("true"));
	expect(lower.hasAttribute("disabled")).toBe(false);
	fireEvent.click(lower);
	expect(calls.map((call) => call.url)).toEqual([
		`/workspaces/${WORKSPACE}/processes/7/stop-tree`,
	]);
	finish(json(200, { pid: 7, exited: true, signalled: 3, refused: 0, remaining: [] }));
	await waitFor(() => expect(screen.queryByTestId("dialog-stop-process")).toBeNull());
});

test("a refused Lower priority is explained", async () => {
	stubTreeActions(TREE, [errorBody(409, "PROCESS_CHANGED")]);
	renderPane();
	const dialog = await openStop("node (PID 7)");
	fireEvent.click(
		within(dialog).getByRole("button", { name: "Lower its priority instead" }),
	);
	expect(
		await screen.findByText(
			"That process ID now belongs to a different program. Refresh and try again.",
		),
	).toBeTruthy();
});

test("Processes explains what Stop may end", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => json(200, USAGE)),
	);
	renderPane();
	const tip = await screen.findByRole("button", { name: "About Processes" });
	// Beside the heading, not inside it, so the heading's name stays "Processes".
	expect(screen.getByRole("heading", { level: 3, name: "Processes" })).toBeTruthy();
	fireEvent.click(tip);
	expect(openToggletip().textContent).toContain("busiest first");
});

test("heavy CPU and memory are tinted and named in words, measured against the workspace", async () => {
	const limit = USAGE.memory.totalBytes;
	stubStops(
		[
			{ ...OWN, pid: 20, cpuPercent: 10, residentBytes: 1024 },
			{ ...OWN, pid: 21, cpuPercent: 50, residentBytes: limit * 0.5 },
			{ ...OWN, pid: 22, cpuPercent: 80, residentBytes: Math.round(limit * 0.8) },
		],
		[],
	);
	renderPane();
	await screen.findByTestId("monitor-process-20");
	const cells = (pid: number) => {
		const [cpu, mem] = Array.from(
			screen.getByTestId(`monitor-process-${pid}`).querySelectorAll("td"),
		).slice(1, 3);
		return { cpu, mem };
	};
	expect(cells(20).cpu?.getAttribute("data-load")).toBeNull();
	expect(cells(20).mem?.getAttribute("data-load")).toBeNull();
	expect(cells(20).cpu?.textContent).toBe("10.0%");
	expect(cells(21).cpu?.getAttribute("data-load")).toBe("high");
	expect(cells(21).cpu?.textContent).toBe("50.0% (high)");
	expect(cells(21).mem?.getAttribute("data-load")).toBe("high");
	expect(cells(22).cpu?.getAttribute("data-load")).toBe("near-limit");
	expect(cells(22).cpu?.textContent).toBe("80.0% (near limit)");
	expect(cells(22).mem?.textContent).toContain("(near limit)");
});

test("a missing CPU sample or a zero memory limit leaves the row plain", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () =>
			json(200, {
				...USAGE,
				memory: { usedBytes: 0, totalBytes: 0 },
				processes: [{ ...OWN, pid: 30, cpuPercent: null, residentBytes: 1 << 30 }],
			}),
		),
	);
	renderPane();
	await screen.findByTestId("monitor-process-30");
	expect(
		screen.getByTestId("monitor-process-30").querySelector("[data-load]"),
	).toBeNull();
});
