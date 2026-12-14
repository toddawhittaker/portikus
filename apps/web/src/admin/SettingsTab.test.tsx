import { NOTIFY_FILE_OFF, notificationSettingsView } from "@portikus/contracts";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { json, renderApp, stubFetch, USER } from "../test-utils.js";
import { LIMIT_SETTINGS } from "./test-limit-settings.js";

afterEach(() => vi.unstubAllGlobals());

const GIB = 1024 ** 3;

const SETTINGS = {
	shutdownGraceSeconds: 600,
	logLevel: null,
	cpuGuardThresholdPercent: 80,
	memoryGuardThresholdPercent: 90,
	guardWindowMinutes: 30,
	cpuThrottleSharePercent: 25,
	cpuIdleLiftMinutes: 5,
	cpuIdleLiftPercent: 10,
	cpuThrottleHoldAfter: 3,
	cpuThrottleHoldHours: 24,
	keepRunningMaxHours: 12,
	voiceInputEnabled: true,
	codeHelpLanguages: ["python", "typescript"],
	accountEmailEnabled: false,
	idleStopMinutes: 60,
	acceptableUseText: null,
	codingAgentsAutoUpdate: false,
	acceptableUseVersion: 1,
	studentRetentionMonths: 24,
	retentionUnwarnedCount: 0,
	...LIMIT_SETTINGS,
	updatedAt: "2026-10-14T15:02:00.000Z",
};

/** The Health report the estimate reads the server's memory from. */
function health(totalBytes: number | null) {
	return {
		sampledAt: "2026-10-14T15:00:00.000Z",
		workerStale: false,
		packageUpdate: null,
		controller: { reachable: true, errorCode: null },
		host:
			totalBytes === null
				? null
				: {
						loadAverage: [0.5, 0.4, 0.3],
						cpuCount: 8,
						memory: { usedBytes: 4 * GIB, totalBytes },
						pool: { usedBytes: 50 * GIB, totalBytes: 100 * GIB, metadataPercent: 20 },
						profileLimits: { cpu: "2", memory: "4GiB", processes: "2000" },
						image: { fingerprint: null, serial: null },
					},
		workspacesByState: {},
		agents: { answering: 0, running: 0 },
		last24h: {
			startFailures: 0,
			stopFailures: 0,
			forcedStops: 0,
			provisionFailures: 0,
			controllerOutages: 0,
			signInFailures: 0,
			previewRefusals: 0,
		},
		guard: [],
	};
}

/**
 * Answers the Settings tab's reads; each PUT of the settings lands in
 * `writes`, and `put` decides its answer.
 */
function stubSettings({
	settings = SETTINGS,
	memory = 16 * GIB,
	healthGate,
	put,
}: {
	settings?: Record<string, unknown> | null;
	memory?: number | null;
	/** Holds the Health answer back until it resolves. */
	healthGate?: Promise<void>;
	put?: (body: Record<string, unknown>) => Response;
} = {}) {
	const writes: Record<string, unknown>[] = [];
	let current = settings;
	stubFetch((url, init) => {
		if (url === "/auth/me") return json(200, { ...USER, role: "administrator" });
		if (url === "/admin/root-shell") return json(200, { enabled: false });
		if (url === "/admin/incident") {
			return json(200, { auditRetentionHold: false, staffOnly: false });
		}
		if (url === "/admin/health") {
			return healthGate
				? healthGate.then(() => json(200, health(memory)))
				: json(200, health(memory));
		}
		if (url === "/admin/settings" && init?.method === "PUT") {
			const body = JSON.parse(String(init.body));
			writes.push(body);
			if (put) return put(body);
			current = { ...current, ...body, updatedAt: "2026-10-21T09:00:00.000Z" };
			return json(200, current);
		}
		if (url === "/admin/settings") {
			return current
				? json(200, current)
				: json(500, { code: "INTERNAL", message: "The server did not answer." });
		}
		if (url === "/admin/notifications")
			return json(200, {
				settings: notificationSettingsView(NOTIFY_FILE_OFF),
				job: null,
				storedFileUnreadable: false,
			});
		throw new Error(`unexpected request: ${url}`);
	});
	return writes;
}

/** The text of every element an element's aria-describedby names, in order. */
function describedBy(element: HTMLElement): string {
	return (element.getAttribute("aria-describedby") ?? "")
		.split(" ")
		.map((id) => document.getElementById(id)?.textContent?.trim())
		.join(" ");
}

const input = (testId: string) => screen.getByTestId(testId) as HTMLInputElement;

async function openSettings() {
	renderApp("/admin/settings");
	// Generous: the first render loads the admin app, which is slow on a busy machine.
	await waitFor(() => expect(input("settings-idleStopMinutes").value).toBe("60"), {
		timeout: 20_000,
	});
}

describe("the page", () => {
	test("is nine sections in order, each with a link in the index", async () => {
		stubSettings();
		await openSettings();

		const column = screen.getByTestId("settings-sections");
		const headings = within(column)
			.getAllByRole("heading", { level: 3 })
			.map((heading) => heading.textContent);
		expect(headings).toEqual([
			"When workspaces stop",
			"Resource guard",
			"Network guard",
			"Workspace limits",
			"Student tools",
			"Acceptable use",
			"Student data",
			"Email and alerts",
			"Incident controls",
		]);
		const index = screen.getByRole("navigation", { name: "Settings sections" });
		for (const link of within(index).getAllByRole("link")) {
			const target = document.getElementById(
				(link.getAttribute("href") ?? "").slice(1),
			);
			expect(target?.tagName).toBe("H3");
			expect(target?.textContent).toBe(link.textContent);
		}
		// One Save per section, named for it.
		expect(
			within(column)
				.getAllByRole("button", { name: /^Save/ })
				.map((button) => button.textContent),
		).toEqual([
			"Save stop times",
			"Save resource guard",
			"Save network guard",
			"Save workspace limits",
			"Save student tools",
			"Save and ask everyone to accept",
			"Save student data",
			"Save email and alerts",
		]);
		// The incident switches are not saved by a Save: each is confirmed and proved on its own.
		const incident = within(column).getByTestId("settings-incident");
		expect(within(incident).getAllByRole("switch")).toHaveLength(2);
		expect(within(incident).queryByRole("button", { name: /^Save/ })).toBeNull();
		// No toggletips on this page; each row says what it does in a sentence.
		expect(screen.queryByRole("button", { name: /^About / })).toBeNull();
		expect(screen.queryByTestId("log-level-select")).toBeNull();
		// The first test in the file pays for loading and drawing the whole
		// admin app, which takes more than 5 s on a busy machine.
	}, 30_000);

	test("says once when the settings last changed, from the saved row", async () => {
		stubSettings();
		await openSettings();
		const line = screen.getByTestId("settings-last-changed");
		expect(line.textContent).toMatch(/^Last changed /);
		expect(line.querySelector("time")?.getAttribute("dateTime")).toBe(
			SETTINGS.updatedAt,
		);
	});

	test("shows nothing for a site whose settings never changed", async () => {
		stubSettings({ settings: { ...SETTINGS, updatedAt: null } });
		await openSettings();
		expect(screen.getByTestId("settings-last-changed").textContent).toBe("");
	});

	test("a failed read says so in each section and offers to load again", async () => {
		stubSettings({ settings: null });
		renderApp("/admin/settings");
		const stop = await screen.findByTestId("settings-stop");
		await within(stop).findByText(/These settings could not be loaded\./);
		expect(within(stop).getByRole("alert").textContent).toContain(
			"The server did not answer. Nothing has been changed.",
		);
		// Only one section announces the failure the others share.
		const guard = screen.getByTestId("settings-guard");
		expect(within(guard).getByText(/could not be loaded/)).toBeDefined();
		expect(within(guard).queryByRole("alert")).toBeNull();
		expect(within(stop).getByRole("button", { name: "Load again" })).toBeDefined();
	});
});

describe("When workspaces stop", () => {
	test("each row has its unit and its default in the field's description", async () => {
		stubSettings();
		await openSettings();
		const idle = screen.getByRole("textbox", { name: "Idle stop" });
		const described = (idle.getAttribute("aria-describedby") ?? "")
			.split(" ")
			.map((id) => document.getElementById(id)?.textContent);
		expect(described[0]).toBe("minutes");
		expect(described.join(" ")).toContain("Stops a workspace after this long");
		// The full explanation sits behind its own disclosure, not in the description.
		const more = screen.getByText("More about idle stop").closest("details");
		expect(more?.open).toBe(false);
		expect(more?.textContent).toContain("Still working?");
		expect(described.join(" ")).toContain("Default 60 minutes; 10 to 1,440.");
		expect(screen.getByRole("textbox", { name: "Disconnect grace" })).toBe(
			input("settings-shutdownGraceSeconds"),
		);
		expect(input("settings-shutdownGraceSeconds").value).toBe("10");
		expect(screen.getByRole("textbox", { name: "Longest keep running" })).toBeDefined();
	});

	test("nothing saves on a change; the row and footer say what is not saved", async () => {
		const writes = stubSettings();
		await openSettings();
		const stop = screen.getByTestId("settings-stop");
		expect(screen.getByTestId("settings-stop-state").textContent).toBe(
			"No unsaved changes.",
		);
		fireEvent.change(input("settings-idleStopMinutes"), { target: { value: "45" } });
		expect(within(stop).getByText("Not saved. Was 60 minutes.")).toBeDefined();
		expect(screen.getByTestId("settings-stop-state").textContent).toBe(
			"1 unsaved change",
		);
		expect(within(stop).getByRole("button", { name: "Discard changes" })).toBeDefined();
		expect(writes).toEqual([]);
	});

	test("Save sends only the changed fields, the grace in seconds, then says Saved", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-shutdownGraceSeconds"), {
			target: { value: "90" },
		});
		fireEvent.change(input("settings-idleStopMinutes"), { target: { value: "45" } });
		expect(screen.getByTestId("settings-stop-state").textContent).toBe(
			"2 unsaved changes",
		);
		fireEvent.click(screen.getByRole("button", { name: "Save stop times" }));
		await waitFor(() =>
			expect(screen.getByTestId("settings-stop-state").textContent).toBe("Saved."),
		);
		expect(writes).toEqual([{ shutdownGraceSeconds: 5400, idleStopMinutes: 45 }]);
		expect(input("settings-idleStopMinutes").value).toBe("45");
		expect(screen.queryByText(/Not saved\. Was/)).toBeNull();
	});

	test("a bad value is named under its field and in the footer, and takes focus", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-shutdownGraceSeconds"), {
			target: { value: "15" },
		});
		fireEvent.change(input("settings-idleStopMinutes"), { target: { value: "5" } });
		fireEvent.click(screen.getByRole("button", { name: "Save stop times" }));
		const idle = input("settings-idleStopMinutes");
		await waitFor(() => expect(document.activeElement).toBe(idle));
		expect(idle.getAttribute("aria-invalid")).toBe("true");
		expect(document.getElementById("settings-idleStopMinutes-err")?.textContent).toBe(
			"Enter 0 to turn idle stop off, or a whole number from 10 to 1,440.",
		);
		expect(screen.getByTestId("settings-stop-state").textContent).toBe(
			"Not saved. 2 unsaved changes; fix Idle stop and save again.",
		);
		// The other edit is kept.
		expect(input("settings-shutdownGraceSeconds").value).toBe("15");
		expect(writes).toEqual([]);

		fireEvent.change(idle, { target: { value: "0" } });
		expect(idle.getAttribute("aria-invalid")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Save stop times" }));
		await waitFor(() =>
			expect(writes).toEqual([{ shutdownGraceSeconds: 900, idleStopMinutes: 0 }]),
		);
	});

	test("a grace beyond the database's integer is refused before any request", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-shutdownGraceSeconds"), {
			target: { value: "35791395" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save stop times" }));
		expect(
			await screen.findByText("Enter a number of minutes, 0 or more."),
		).toBeDefined();
		expect(writes).toEqual([]);
	});

	test("a save the server refuses keeps the edits and says why in the footer", async () => {
		stubSettings({
			put: () =>
				json(400, { code: "VALIDATION_FAILED", message: "The settings were refused." }),
		});
		await openSettings();
		fireEvent.change(input("settings-keepRunningMaxHours"), {
			target: { value: "24" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save stop times" }));
		await waitFor(() =>
			expect(screen.getByTestId("settings-stop-state").textContent).toBe(
				"Not saved. The settings were refused.",
			),
		);
		expect(input("settings-keepRunningMaxHours").value).toBe("24");
	});

	test("Discard changes puts the saved values back and leaves focus on Save", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-idleStopMinutes"), { target: { value: "45" } });
		fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
		expect(input("settings-idleStopMinutes").value).toBe("60");
		expect(document.activeElement).toBe(
			screen.getByRole("button", { name: "Save stop times" }),
		);
		expect(screen.queryByRole("button", { name: "Discard changes" })).toBeNull();
		expect(writes).toEqual([]);
	});
});

describe("Resource guard", () => {
	test("the measuring period comes first, then the named groups, the advanced two closed", async () => {
		stubSettings();
		await openSettings();
		const guard = screen.getByTestId("settings-guard");
		expect(
			within(guard)
				.getAllByRole("heading", { level: 4 })
				.map((heading) => heading.textContent),
		).toEqual([
			"Slow down heavy CPU use",
			"Flag high memory",
			"Give full speed back",
			"Keep repeat cases slowed",
		]);
		expect(
			(within(guard).getByTestId("guard-advanced") as HTMLDetailsElement).open,
		).toBe(false);
		expect(
			within(guard)
				.getAllByRole("textbox")
				.map((box) => box.id),
		).toEqual([
			"settings-guardWindowMinutes",
			"settings-cpuGuardThresholdPercent",
			"settings-cpuThrottleSharePercent",
			"settings-memoryGuardThresholdPercent",
			"settings-cpuIdleLiftMinutes",
			"settings-cpuIdleLiftPercent",
			"settings-cpuThrottleHoldAfter",
			"settings-cpuThrottleHoldHours",
		]);
		for (const label of [
			"Measuring period",
			"Heavy CPU use",
			"Speed while slowed",
			"Quiet time",
			"Quiet means under",
			"Slowdowns before a hold",
			"Hold period",
			"High memory",
		]) {
			expect(within(guard).getByRole("textbox", { name: label })).toBeDefined();
		}
	});

	test("Save resource guard sends only what changed, and 0 where it turns a rule off", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-cpuGuardThresholdPercent"), {
			target: { value: "70" },
		});
		fireEvent.change(input("settings-cpuThrottleHoldAfter"), {
			target: { value: "0" },
		});
		expect(screen.getByText("Not saved. Was 80%.")).toBeDefined();
		expect(screen.getByText("Not saved. Was 3 slowdowns.")).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "Save resource guard" }));
		await waitFor(() =>
			expect(writes).toEqual([
				{ cpuGuardThresholdPercent: 70, cpuThrottleHoldAfter: 0 },
			]),
		);
	});

	test("each bad value is marked, and the footer names the first", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-cpuIdleLiftMinutes"), { target: { value: "61" } });
		fireEvent.change(input("settings-cpuThrottleHoldHours"), {
			target: { value: "169" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save resource guard" }));
		await waitFor(() =>
			expect(screen.getByTestId("settings-guard-state").textContent).toBe(
				"Not saved. 2 unsaved changes; fix Quiet time and save again.",
			),
		);
		expect(screen.getByText("Enter a whole number from 1 to 60.")).toBeDefined();
		expect(screen.getByText("Enter a whole number from 1 to 168.")).toBeDefined();
		// The closed advanced rules open, so the boxes the footer names are in view.
		expect((screen.getByTestId("guard-advanced") as HTMLDetailsElement).open).toBe(
			true,
		);
		expect(writes).toEqual([]);
	});

	test("a refused advanced box opens the fold even after it was closed by hand", async () => {
		stubSettings();
		await openSettings();
		const fold = screen.getByTestId("guard-advanced") as HTMLDetailsElement;
		fireEvent.change(input("settings-cpuIdleLiftMinutes"), { target: { value: "61" } });
		// Closed again while a box inside holds a change.
		fold.open = false;
		fireEvent(fold, new Event("toggle"));
		expect(fold.open).toBe(false);
		fireEvent.click(screen.getByRole("button", { name: "Save resource guard" }));
		await waitFor(() =>
			expect(document.activeElement?.id).toBe("settings-cpuIdleLiftMinutes"),
		);
		expect(fold.open).toBe(true);
	});
});

describe("Network guard", () => {
	test("the tick box comes first, then three named groups, with the rules in plain words", async () => {
		stubSettings();
		await openSettings();
		const network = screen.getByTestId("settings-network");
		expect(
			within(network)
				.getAllByRole("heading", { level: 4 })
				.map((heading) => heading.textContent),
		).toEqual(["Count it as heavy", "Slow it to", "Give full speed back"]);
		expect(
			(
				within(network).getByRole("checkbox", {
					name: "Slow workspaces that use the network heavily",
				}) as HTMLInputElement
			).checked,
		).toBe(true);
		expect(
			within(network)
				.getAllByRole("textbox")
				.map((box) => box.id),
		).toEqual([
			"settings-networkGuardWindowMinutes",
			"settings-networkGuardUpThresholdMbit",
			"settings-networkGuardDownThresholdMbit",
			"settings-networkThrottleUpMbit",
			"settings-networkThrottleDownMbit",
			"settings-networkGuardLiftMinutes",
		]);
		const preview = within(network).getByTestId("network-preview").textContent;
		expect(preview).toContain(
			"If a workspace uploads more than 5 Mbit/s for 15 minutes, its upload is held to 2 Mbit/s until it stays quiet for 15 minutes.",
		);
		expect(preview).toContain(
			"If it downloads more than 100 Mbit/s for 15 minutes, its download is held to 10 Mbit/s",
		);
		expect(input("settings-networkGuardUpThresholdMbit").value).toBe("5");
		expect(describedBy(input("settings-networkGuardUpThresholdMbit"))).toContain(
			"Default 5 Mbit/s; 1 to 10,000.",
		);
	});

	test("the sentences follow the boxes before anything is saved, and the tick box turns them off", async () => {
		stubSettings();
		await openSettings();
		const network = screen.getByTestId("settings-network");
		fireEvent.change(input("settings-networkGuardUpThresholdMbit"), {
			target: { value: "8" },
		});
		expect(within(network).getByTestId("network-preview").textContent).toContain(
			"uploads more than 8 Mbit/s for 15 minutes",
		);
		fireEvent.click(
			within(network).getByRole("checkbox", {
				name: "Slow workspaces that use the network heavily",
			}),
		);
		expect(within(network).getByTestId("network-preview").textContent).toContain(
			"The network guard is off",
		);
		expect(within(network).getByText("Not saved. Was on.")).toBeDefined();
	});

	test("Save network guard sends only what changed, the tick box as true or false", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-networkThrottleUpMbit"), {
			target: { value: "1" },
		});
		fireEvent.click(
			screen.getByRole("checkbox", {
				name: "Slow workspaces that use the network heavily",
			}),
		);
		fireEvent.click(screen.getByRole("button", { name: "Save network guard" }));
		await waitFor(() =>
			expect(writes).toEqual([
				{ networkThrottleUpMbit: 1, networkGuardEnabled: false },
			]),
		);
		await waitFor(() =>
			expect(screen.getByTestId("settings-network-state").textContent).toBe("Saved."),
		);
	});

	test("a slowed speed at or above its heavy figure is refused at its field, before any request", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-networkThrottleDownMbit"), {
			target: { value: "100" },
		});
		fireEvent.change(input("settings-networkGuardWindowMinutes"), {
			target: { value: "4" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save network guard" }));
		// The window's own range comes first.
		await waitFor(() =>
			expect(
				input("settings-networkGuardWindowMinutes").getAttribute("aria-invalid"),
			).toBe("true"),
		);
		fireEvent.change(input("settings-networkGuardWindowMinutes"), {
			target: { value: "15" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save network guard" }));
		await waitFor(() =>
			expect(
				input("settings-networkThrottleDownMbit").getAttribute("aria-invalid"),
			).toBe("true"),
		);
		expect(describedBy(input("settings-networkThrottleDownMbit"))).toContain(
			"Enter a speed below the heavy download figure, which is 100 Mbit/s.",
		);
		expect(document.activeElement).toBe(input("settings-networkThrottleDownMbit"));
		expect(writes).toEqual([]);
	});
});

describe("a refusal the server makes", () => {
	const refuse = (message: string) => () =>
		json(400, { code: "VALIDATION_FAILED", message });

	test("a throttle rate another administrator's threshold now undercuts is marked at its field", async () => {
		stubSettings({
			put: refuse("The upload throttle rate must be below the upload threshold."),
		});
		await openSettings();
		fireEvent.change(input("settings-networkGuardUpThresholdMbit"), {
			target: { value: "6" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save network guard" }));
		await waitFor(() =>
			expect(input("settings-networkThrottleUpMbit").getAttribute("aria-invalid")).toBe(
				"true",
			),
		);
		expect(describedBy(input("settings-networkThrottleUpMbit"))).toContain(
			"The upload throttle rate must be below the upload threshold.",
		);
		// The edit stays, so nothing the person typed is lost.
		expect(input("settings-networkGuardUpThresholdMbit").value).toBe("6");
	});

	test("a CPU count above the host's, which the Health read did not know, is marked at the CPU box", async () => {
		stubSettings({ put: refuse("This host has only 4 CPUs.") });
		await openSettings();
		fireEvent.change(input("settings-workspaceCpu"), { target: { value: "8" } });
		fireEvent.click(screen.getByRole("button", { name: "Save workspace limits" }));
		await waitFor(() =>
			expect(input("settings-workspaceCpu").getAttribute("aria-invalid")).toBe("true"),
		);
		expect(describedBy(input("settings-workspaceCpu"))).toContain(
			"This host has only 4 CPUs.",
		);
	});

	test("a memory above the host's is marked at the memory box", async () => {
		stubSettings({ put: refuse("This host has only 8192 MiB of memory.") });
		await openSettings();
		fireEvent.change(input("settings-workspaceMemoryMiB"), {
			target: { value: "16384" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save workspace limits" }));
		await waitFor(() =>
			expect(input("settings-workspaceMemoryMiB").getAttribute("aria-invalid")).toBe(
				"true",
			),
		);
		expect(describedBy(input("settings-workspaceMemoryMiB"))).toContain(
			"This host has only 8192 MiB of memory.",
		);
		expect(input("settings-workspaceCpu").getAttribute("aria-invalid")).not.toBe(
			"true",
		);
		expect(document.activeElement).toBe(input("settings-workspaceMemoryMiB"));
		expect(input("settings-workspaceMemoryMiB").value).toBe("16384");
	});

	test("a refusal while the host's size is unknown is marked at the CPU or memory box this save changed", async () => {
		const message =
			"The host has not reported its CPUs and memory yet, so this limit cannot be checked. Try again in a minute.";
		stubSettings({
			put: () => json(409, { code: "HOST_CAPACITY_UNKNOWN", message }),
		});
		await openSettings();
		fireEvent.change(input("settings-workspaceMemoryMiB"), {
			target: { value: "8192" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save workspace limits" }));
		await waitFor(() =>
			expect(describedBy(input("settings-workspaceMemoryMiB"))).toContain(message),
		);
		expect(document.activeElement).toBe(input("settings-workspaceMemoryMiB"));
	});

	test("the unknown-host refusal for a save that changed neither box says so in the footer", async () => {
		stubSettings({
			put: () =>
				json(409, {
					code: "HOST_CAPACITY_UNKNOWN",
					message: "The host has not reported its CPUs and memory yet.",
				}),
		});
		await openSettings();
		fireEvent.change(input("settings-workspaceProcesses"), {
			target: { value: "2500" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save workspace limits" }));
		await waitFor(() =>
			expect(screen.getByTestId("settings-limits-state").textContent).toContain(
				"The host has not reported",
			),
		);
		expect(input("settings-workspaceProcesses").getAttribute("aria-invalid")).not.toBe(
			"true",
		);
	});

	test("any other refusal still says so in the footer", async () => {
		stubSettings({ put: refuse("Something else was refused.") });
		await openSettings();
		fireEvent.change(input("settings-workspaceMemoryMiB"), {
			target: { value: "8192" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save workspace limits" }));
		await waitFor(() =>
			expect(screen.getByTestId("settings-limits-state").textContent).toContain(
				"Something else was refused.",
			),
		);
		expect(
			input("settings-workspaceMemoryMiB").getAttribute("aria-invalid"),
		).toBeNull();
	});
});

describe("Workspace limits", () => {
	test("two groups: what a running workspace may use, and the sizes a new one starts at", async () => {
		stubSettings();
		await openSettings();
		const limits = screen.getByTestId("settings-limits");
		expect(
			within(limits)
				.getAllByRole("heading", { level: 4 })
				.map((heading) => heading.textContent),
		).toEqual(["While a workspace runs", "When a workspace is created"]);
		expect(
			within(limits)
				.getAllByRole("textbox")
				.map((box) => (box as HTMLInputElement).value),
		).toEqual(["2", "4096", "2000", "10", "200", "25", "20"]);
		// The sizes say they reach new workspaces only, in the line and in the hint.
		expect(describedBy(input("settings-workspaceHomeGiB"))).toContain(
			"Existing workspaces keep theirs.",
		);
		expect(describedBy(input("settings-workspaceHomeGiB"))).toContain(
			"New workspaces only.",
		);
		expect(describedBy(input("settings-workspaceDockerGiB"))).toContain(
			"New workspaces only.",
		);
		expect(
			within(limits).getByText(/^New workspaces only\. A workspace/),
		).toBeDefined();
	});

	test("Save workspace limits sends only what changed, then says Saved", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-workspaceMemoryMiB"), {
			target: { value: "8192" },
		});
		fireEvent.change(input("settings-workspaceHomeGiB"), { target: { value: "40" } });
		expect(screen.getByText("Not saved. Was 4096 MiB.")).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "Save workspace limits" }));
		await waitFor(() =>
			expect(writes).toEqual([{ workspaceMemoryMiB: 8192, workspaceHomeGiB: 40 }]),
		);
	});

	test("each bad value is marked, and a CPU count above the host's is refused at its field", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-workspaceProcesses"), {
			target: { value: "100" },
		});
		fireEvent.change(input("settings-workspaceHomeGiB"), { target: { value: "2000" } });
		fireEvent.click(screen.getByRole("button", { name: "Save workspace limits" }));
		await waitFor(() =>
			expect(input("settings-workspaceProcesses").getAttribute("aria-invalid")).toBe(
				"true",
			),
		);
		expect(input("settings-workspaceHomeGiB").getAttribute("aria-invalid")).toBe(
			"true",
		);
		expect(screen.getByTestId("settings-limits-state").textContent).toContain(
			"fix Processes and save again",
		);
		// The Health report says the host has 8 CPUs.
		fireEvent.change(input("settings-workspaceProcesses"), {
			target: { value: "2000" },
		});
		fireEvent.change(input("settings-workspaceHomeGiB"), { target: { value: "25" } });
		fireEvent.change(input("settings-workspaceCpu"), { target: { value: "9" } });
		fireEvent.click(screen.getByRole("button", { name: "Save workspace limits" }));
		await waitFor(() =>
			expect(describedBy(input("settings-workspaceCpu"))).toContain(
				"This host has only 8 CPUs.",
			),
		);
		expect(document.activeElement).toBe(input("settings-workspaceCpu"));
		expect(writes).toEqual([]);
	});
});

describe("Save with nothing to save", () => {
	test("stays focusable, says there is nothing to save, and writes nothing", async () => {
		const writes = stubSettings();
		await openSettings();
		const save = screen.getByRole("button", { name: "Save student tools" });
		expect(save.getAttribute("aria-disabled")).toBe("true");
		expect(describedBy(save)).toBe("No unsaved changes.");
		save.focus();
		expect(document.activeElement).toBe(save);
		fireEvent.click(save);
		expect(writes).toEqual([]);

		fireEvent.click(screen.getByRole("checkbox", { name: "Allow voice input" }));
		expect(save.getAttribute("aria-disabled")).toBeNull();
		expect(save.hasAttribute("aria-describedby")).toBe(false);
	});
});

describe("Student tools", () => {
	test("lists the shipped languages with their memory, and the rest as coming later", async () => {
		stubSettings();
		await openSettings();
		const list = screen.getByTestId("code-help-languages");
		const python = within(list).getByRole("checkbox", { name: "Python" });
		expect((python as HTMLInputElement).checked).toBe(true);
		expect(python.getAttribute("aria-disabled")).toBeNull();
		expect(
			document.getElementById(python.getAttribute("aria-describedby") ?? "")
				?.textContent,
		).toBe("pyright and ruff, in each workspace. About 185 MiB per student.");
		// HTML, CSS and JSON run in the browser, always on: a sentence, not a box.
		expect(within(list).queryByRole("checkbox", { name: /HTML/ })).toBeNull();
		expect(screen.getByText(/HTML, CSS and JSON\s+always have code help/)).toBeTruthy();
		for (const name of ["Java", "C and C++", "SQL"]) {
			const box = within(list).getByRole("checkbox", { name }) as HTMLInputElement;
			expect(box.getAttribute("aria-disabled")).toBe("true");
			expect(box.disabled).toBe(false);
			expect(
				document.getElementById(box.getAttribute("aria-describedby") ?? "")
					?.textContent,
			).toMatch(/Coming later: its language server is not installed yet/);
			// The click is cancelled, so Space never ticks the box even for a moment.
			expect(fireEvent.click(box)).toBe(false);
		}
		expect(screen.getByTestId("settings-tools-state").textContent).toBe(
			"No unsaved changes.",
		);
	});

	test("the estimate reads the server's memory and follows the ticks", async () => {
		stubSettings();
		await openSettings();
		const estimate = screen.getByTestId("code-help-estimate");
		await waitFor(() =>
			expect(within(estimate).getAllByText("about 32")).toHaveLength(1),
		);
		expect(within(estimate).getByText("about 23")).toBeDefined();
		const headline = screen.getByTestId("code-help-headline");
		expect(headline.tagName).toBe("OUTPUT");
		expect(headline.textContent).toBe(
			"Code help adds at most 242 MiB per student, if every student opens every ticked language.",
		);
		// Only the headline is a live region; the table is not.
		expect(estimate.querySelector("table")?.closest("output")).toBeNull();
		expect(estimate.textContent).toContain("This server has 16 GiB");

		fireEvent.click(screen.getByRole("checkbox", { name: "Python" }));
		expect(headline.textContent).toBe(
			"Code help adds at most 57 MiB per student, if every student opens every ticked language.",
		);
		fireEvent.click(
			screen.getByRole("checkbox", { name: "TypeScript and JavaScript" }),
		);
		expect(headline.textContent).toBe(
			"Code help is off. The editor shows syntax colouring only.",
		);
		expect(within(estimate).getByText("about 80")).toBeDefined();
	});

	test("while the server's memory is still loading, it does not say the memory is unknown", async () => {
		let release = () => {};
		stubSettings({ healthGate: new Promise<void>((resolve) => (release = resolve)) });
		await openSettings();
		const estimate = screen.getByTestId("code-help-estimate");
		expect(within(estimate).getByText("402 MiB")).toBeDefined();
		expect(estimate.textContent).not.toMatch(/not known/);
		expect(estimate.textContent).not.toMatch(/about \d+$/m);
		release();
		await waitFor(() => expect(within(estimate).getByText("about 23")).toBeDefined());
		expect(estimate.textContent).not.toMatch(/not known/);
	});

	test("with the server's memory unknown, it gives memory per student only", async () => {
		stubSettings({ memory: null });
		await openSettings();
		const estimate = screen.getByTestId("code-help-estimate");
		await waitFor(() =>
			expect(within(estimate).getAllByText("Server memory not known yet")).toHaveLength(
				2,
			),
		);
		expect(within(estimate).getByText("402 MiB")).toBeDefined();
		expect(estimate.textContent).toContain("Server memory is not known yet");
	});

	test("unticking one language sends the set that is left, and nothing else", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.click(screen.getByRole("checkbox", { name: "Python" }));
		expect(screen.getByText("Not saved. Was on.")).toBeDefined();
		expect(writes).toEqual([]);
		fireEvent.click(screen.getByRole("button", { name: "Save student tools" }));
		await waitFor(() =>
			expect(writes).toEqual([{ codeHelpLanguages: ["typescript"] }]),
		);
	});

	// SPEC.md section 25.10: voice input works in terminals, files and the chat box.
	test("the voice switch says where students can dictate, chat included", async () => {
		stubSettings();
		await openSettings();
		const description = screen
			.getByRole("checkbox", { name: "Allow voice input" })
			.getAttribute("aria-describedby");
		const text = document.getElementById(description ?? "")?.textContent ?? "";
		expect(text).toContain("terminals, files and the chat box");
	});

	test("a voice-only save leaves code help alone", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.click(screen.getByRole("checkbox", { name: "Allow voice input" }));
		fireEvent.click(screen.getByRole("button", { name: "Save student tools" }));
		await waitFor(() => expect(writes).toEqual([{ voiceInputEnabled: false }]));
	});
});

describe("Acceptable use", () => {
	test("starts on the built-in text, refuses a blank one, and saves the new text", async () => {
		const writes = stubSettings();
		await openSettings();
		const text = screen.getByLabelText("Statement") as HTMLTextAreaElement;
		expect(text.value).toContain("Your Portikus workspace is for coursework");
		expect(screen.getByText(/Version 1, the built-in text\./)).toBeDefined();
		const save = screen.getByRole("button", {
			name: "Save and ask everyone to accept",
		});
		// With nothing changed, the note comes after the line saying so.
		expect(describedBy(save)).toBe(
			"No unsaved changes. Saving a changed statement asks everyone to accept it again at their next page load.",
		);

		fireEvent.change(text, { target: { value: "   " } });
		fireEvent.click(save);
		expect(
			await screen.findByText("Enter the statement, or restore the built-in text."),
		).toBeDefined();
		expect(writes).toEqual([]);

		fireEvent.change(text, { target: { value: "x".repeat(10_001) } });
		expect(screen.getByText(/10,001 of 10,000 characters\./)).toBeDefined();
		fireEvent.click(save);
		expect(
			await screen.findByText("The statement can be at most 10,000 characters."),
		).toBeDefined();
		expect(writes).toEqual([]);

		fireEvent.change(text, { target: { value: "Be kind." } });
		fireEvent.click(save);
		await waitFor(() => expect(writes).toEqual([{ acceptableUseText: "Be kind." }]));
	});

	test("Restore built-in text asks first, then saves at once", async () => {
		const writes = stubSettings({
			settings: { ...SETTINGS, acceptableUseText: "Be kind." },
		});
		await openSettings();
		fireEvent.click(screen.getByRole("button", { name: "Restore built-in text…" }));
		const dialog = await screen.findByRole("alertdialog", {
			name: "Restore the built-in text?",
		});
		fireEvent.click(
			within(dialog).getByRole("button", { name: "Keep this statement" }),
		);
		expect(writes).toEqual([]);

		fireEvent.click(screen.getByRole("button", { name: "Restore built-in text…" }));
		const again = await screen.findByRole("alertdialog");
		fireEvent.click(
			within(again).getByRole("button", { name: "Restore built-in text" }),
		);
		await waitFor(() => expect(writes).toEqual([{ acceptableUseText: null }]));
		await waitFor(() =>
			expect(
				(screen.getByLabelText("Statement") as HTMLTextAreaElement).value,
			).toContain("Your Portikus workspace is for coursework"),
		);
	});
});

describe("Student data", () => {
	test("says what the period does and the schedule, with its default and range", async () => {
		stubSettings();
		await openSettings();
		const card = screen.getByTestId("settings-retention");
		expect(card.textContent).toContain(
			"Each day, students past this period are emailed 30 days ahead",
		);
		expect(card.textContent).toContain("a shorter period starts a fresh 30-day notice");
		const box = input("settings-studentRetentionMonths");
		expect(box.value).toBe("24");
		expect(describedBy(box)).toContain("Default 24 months; 1 to 120.");
		// Every due student was warned: no notice.
		expect(screen.queryByTestId("settings-retention-unwarned")).toBeNull();
	});

	test("Save student data sends the months alone and says Saved", async () => {
		const writes = stubSettings();
		await openSettings();
		fireEvent.change(input("settings-studentRetentionMonths"), {
			target: { value: "5" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save student data" }));
		await waitFor(() =>
			expect(screen.getByTestId("settings-retention-state").textContent).toBe("Saved."),
		);
		expect(writes).toEqual([{ studentRetentionMonths: 5 }]);
		expect(input("settings-studentRetentionMonths").value).toBe("5");
	});

	test.each(["0", "121", "2.5", "six"])(
		"%s months is refused before any request",
		async (value) => {
			const writes = stubSettings();
			await openSettings();
			const box = input("settings-studentRetentionMonths");
			fireEvent.change(box, { target: { value } });
			fireEvent.click(screen.getByRole("button", { name: "Save student data" }));
			await waitFor(() => expect(document.activeElement).toBe(box));
			expect(
				document.getElementById("settings-studentRetentionMonths-err")?.textContent,
			).toBe("Enter a whole number of months from 1 to 120.");
			expect(writes).toEqual([]);
		},
	);

	test("due students who could not be warned are counted, with a link to the email settings", async () => {
		stubSettings({ settings: { ...SETTINGS, retentionUnwarnedCount: 3 } });
		await openSettings();
		const notice = screen.getByTestId("settings-retention-unwarned");
		expect(notice.textContent).toContain(
			"3 students are due for deletion but cannot be warned until email works",
		);
		const link = within(notice).getByRole("link", { name: "Email and alerts" });
		expect(link.getAttribute("href")).toBe("#settings-mail");
		expect(document.getElementById("settings-mail")?.textContent).toBe(
			"Email and alerts",
		);
	});

	test("one unwarned student reads in the singular", async () => {
		stubSettings({ settings: { ...SETTINGS, retentionUnwarnedCount: 1 } });
		await openSettings();
		expect(screen.getByTestId("settings-retention-unwarned").textContent).toContain(
			"1 student is due for deletion",
		);
	});
});

describe("leaving with unsaved changes", () => {
	test("another tab asks first, naming each section and count, never a value", async () => {
		stubSettings();
		const { router } = renderApp("/admin/settings");
		// Generous: the first render loads the admin app, which is slow on a busy machine.
		await waitFor(() => expect(input("settings-idleStopMinutes").value).toBe("60"), {
			timeout: 20_000,
		});
		fireEvent.change(input("settings-idleStopMinutes"), { target: { value: "45" } });
		fireEvent.click(screen.getByRole("checkbox", { name: "Allow voice input" }));

		await act(async () => {
			void router.navigate({ to: "/admin/$tab", params: { tab: "health" } });
		});
		const dialog = await screen.findByRole("alertdialog", {
			name: "Leave without saving?",
		});
		expect(dialog.textContent).toContain(
			"When workspaces stop has 1 unsaved change. Student tools has 1 unsaved change. They are lost if you leave.",
		);
		expect(dialog.textContent).not.toContain("45");

		fireEvent.click(within(dialog).getByRole("button", { name: "Stay on Settings" }));
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
		expect(router.state.location.pathname).toBe("/admin/settings");
		expect(input("settings-idleStopMinutes").value).toBe("45");

		await act(async () => {
			void router.navigate({ to: "/admin/$tab", params: { tab: "health" } });
		});
		fireEvent.click(
			within(await screen.findByRole("alertdialog")).getByRole("button", {
				name: "Leave without saving",
			}),
		);
		await waitFor(() => expect(router.state.location.pathname).toBe("/admin/health"));
	});

	test("with nothing unsaved, or only a jump within the page, nothing asks", async () => {
		stubSettings();
		const { router } = renderApp("/admin/settings");
		// Generous: the first render loads the admin app, which is slow on a busy machine.
		await waitFor(() => expect(input("settings-idleStopMinutes").value).toBe("60"), {
			timeout: 20_000,
		});
		fireEvent.change(input("settings-idleStopMinutes"), { target: { value: "45" } });
		await act(async () => {
			void router.navigate({
				to: "/admin/$tab",
				params: { tab: "settings" },
				hash: "settings-aup",
			});
		});
		expect(screen.queryByRole("alertdialog")).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
		await act(async () => {
			void router.navigate({ to: "/admin/$tab", params: { tab: "health" } });
		});
		await waitFor(() => expect(router.state.location.pathname).toBe("/admin/health"));
		expect(screen.queryByRole("alertdialog")).toBeNull();
	});
});
