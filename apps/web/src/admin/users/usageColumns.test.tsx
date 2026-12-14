import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { json, stubFetch } from "../../test-utils.js";
import {
	ADMIN_ME,
	isUsersList,
	listed,
	openTable,
	summary,
	usage,
	usageWindow,
	usersBody,
	uuid,
} from "./test-rows.js";

/** Alice is busy, Bob is quiet and stopped, Cara's window was cut short by a restart. */
function stubUsage() {
	const rows = [
		listed(1, "Alice Example", {
			workspace: summary({
				id: uuid(5),
				usage: usage({
					windows: {
						"1": usageWindow({ seconds: 60, cpuPercent: 80 }),
						"5": usageWindow({ cpuPercent: 60 }),
						"15": usageWindow({ cpuPercent: 30, seconds: 900 }),
					},
				}),
			}),
		}),
		listed(2, "Bob Student", {
			workspace: summary({
				id: uuid(6),
				state: "stopped",
				desiredState: "stopped",
				usage: usage({ windows: { "1": null, "5": null, "15": null } }),
			}),
		}),
		listed(3, "Cara Restarted", {
			workspace: summary({
				id: uuid(7),
				usage: usage({
					windows: {
						"1": usageWindow({ seconds: 60, cpuPercent: 5 }),
						"5": usageWindow({ seconds: 120, short: true, cpuPercent: 5 }),
						"15": usageWindow({ seconds: 120, short: true, cpuPercent: 5 }),
					},
					storage: null,
				}),
			}),
		}),
		listed(4, "Dan Nowork"),
	];
	const urls: string[] = [];
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, ADMIN_ME);
		if (isUsersList(url)) {
			urls.push(url);
			return usersBody(url, rows, false);
		}
		if (url === "/admin/settings") {
			return json(200, { shutdownGraceSeconds: 600, logLevel: null, updatedAt: null });
		}
		throw new Error(`unexpected request: ${url}`);
	});
	return urls;
}

const text = (testId: string) => screen.getByTestId(testId).textContent;

test("CPU, Network and Storage show the five-minute figures, with the Docker share", async () => {
	stubUsage();
	await openTable();
	expect(text(`account-cpu-${uuid(1)}`)).toBe("60%");
	expect(text(`account-network-${uuid(1)}`)).toBe("12.4 down, 0.8 upMbit/s");
	expect(text(`account-storage-${uuid(1)}`)).toBe("4.2 GiB (Docker 3.1)");
});

test("a stopped workspace has a dash for CPU and Network and keeps its storage", async () => {
	stubUsage();
	await openTable();
	for (const column of ["cpu", "network"]) {
		const dash = within(screen.getByTestId(`account-${column}-${uuid(2)}`)).getByRole(
			"img",
		);
		expect(dash.getAttribute("aria-label")).toBe("Not running");
	}
	expect(text(`account-storage-${uuid(2)}`)).toBe("4.2 GiB (Docker 3.1)");
});

test("no workspace, or no disk figure yet, is a named dash", async () => {
	stubUsage();
	await openTable();
	const name = (testId: string) =>
		within(screen.getByTestId(testId)).getByRole("img").getAttribute("aria-label");
	expect(name(`account-cpu-${uuid(4)}`)).toBe("No workspace");
	expect(name(`account-storage-${uuid(4)}`)).toBe("No workspace");
	expect(name(`account-storage-${uuid(3)}`)).toBe("Not reported yet");
});

test("a window cut short by a restart says so", async () => {
	stubUsage();
	await openTable();
	expect(text(`account-cpu-${uuid(3)}`)).toBe("5%Shorter window");
	expect(text(`account-network-${uuid(3)}`)).toBe(
		"12.4 down, 0.8 upMbit/s, shorter window",
	);
	// A steady one carries no marker.
	expect(text(`account-cpu-${uuid(1)}`)).not.toContain("Shorter");
});

test("the window switch asks the server for that window and shows its figures", async () => {
	const urls = stubUsage();
	await openTable();
	const select = screen.getByLabelText("Usage window") as HTMLSelectElement;
	expect(select.value).toBe("5");
	expect(urls.at(-1)).toContain("window=5");
	fireEvent.change(select, { target: { value: "1" } });
	await waitFor(() => expect(text(`account-cpu-${uuid(1)}`)).toBe("80%"));
	expect(urls.some((url) => url.includes("window=1"))).toBe(true);
	fireEvent.change(select, { target: { value: "15" } });
	await waitFor(() => expect(text(`account-cpu-${uuid(1)}`)).toBe("30%"));
});

/** The pointer over a figure; its detail is decorative, so it is found by class, not by role. */
async function hoverFigure(cell: HTMLElement): Promise<HTMLElement> {
	const figure = cell.firstElementChild as HTMLElement;
	fireEvent.pointerMove(figure, { pointerType: "mouse" });
	return waitFor(
		() => {
			const tip = document.querySelector<HTMLElement>(".pk-tooltip");
			if (!tip) throw new Error("no tooltip yet");
			return tip;
		},
		{ timeout: 2000 },
	);
}

const items = (tip: HTMLElement) =>
	[...tip.querySelectorAll("li")].map((li) => li.textContent);

test("a figure is plain text with no tab stop, and its detail is for the pointer only", async () => {
	stubUsage();
	await openTable();
	for (const column of ["cpu", "network", "storage"]) {
		const cell = screen.getByTestId(`account-${column}-${uuid(1)}`);
		expect(within(cell).queryByRole("button")).toBeNull();
		expect(cell.querySelector("[tabindex]")).toBeNull();
	}
	const tip = await hoverFigure(screen.getByTestId(`account-cpu-${uuid(1)}`));
	// Decorative, so a screen reader does not read it a second time.
	expect(tip.getAttribute("aria-hidden")).toBe("true");
	expect(screen.queryByRole("tooltip")).toBeNull();
});

test("hovering a CPU figure lists all three windows, one per item", async () => {
	stubUsage();
	await openTable();
	const tip = await hoverFigure(screen.getByTestId(`account-cpu-${uuid(1)}`));
	expect(items(tip)).toEqual(["1 minute: 80%", "5 minutes: 60%", "15 minutes: 30%"]);
});

test("the Network hover lists the windows and the caps in force", async () => {
	stubUsage();
	await openTable();
	const network = await hoverFigure(screen.getByTestId(`account-network-${uuid(1)}`));
	expect(items(network)).toEqual([
		"1 minute: 12.4 down, 0.8 up",
		"5 minutes: 12.4 down, 0.8 up",
		"15 minutes: 12.4 down, 0.8 up",
		"Caps in force: 200 down, 10 up",
	]);
});

test("the Storage hover lists the split by volume", async () => {
	stubUsage();
	await openTable();
	const storage = await hoverFigure(screen.getByTestId(`account-storage-${uuid(1)}`));
	expect(items(storage)).toEqual([
		"Root: 0.5 GiB",
		"Home: 0.4 GiB",
		"Docker: 3.1 GiB",
		"Recovery: 0.2 GiB",
	]);
});

test("the CPU and Network headers say which window they show", async () => {
	stubUsage();
	await openTable();
	expect(screen.getByTestId("sort-cpu").textContent).toBe("CPU, 5 min");
	expect(screen.getByTestId("sort-network").textContent).toBe("Network, 5 min");
	expect(screen.getByTestId("sort-storage").textContent).toBe("Storage");
	fireEvent.change(screen.getByLabelText("Usage window"), { target: { value: "15" } });
	await waitFor(() =>
		expect(screen.getByTestId("sort-cpu").textContent).toBe("CPU, 15 min"),
	);
	expect(screen.getByTestId("sort-network").textContent).toBe("Network, 15 min");
});

test("changing the window is announced, and says so when the sort changes with it", async () => {
	stubUsage();
	await openTable();
	const announce = () => screen.getByTestId("admin-window-announce").textContent;
	expect(announce()).toBe("");
	fireEvent.change(screen.getByLabelText("Usage window"), { target: { value: "15" } });
	await waitFor(() =>
		expect(announce()).toBe("Usage averaged over the last 15 minutes"),
	);
	fireEvent.click(screen.getByTestId("sort-cpu"));
	fireEvent.change(screen.getByLabelText("Usage window"), { target: { value: "1" } });
	await waitFor(() =>
		expect(announce()).toBe("Usage averaged over the last 1 minute, re-sorted"),
	);
	// Storage does not depend on the window, so its sort is not re-sorted by it.
	fireEvent.click(screen.getByTestId("sort-storage"));
	fireEvent.change(screen.getByLabelText("Usage window"), { target: { value: "5" } });
	await waitFor(() =>
		expect(announce()).toBe("Usage averaged over the last 5 minutes"),
	);
});

test("a table too narrow for the usage columns drops a usage sort back to Account", async () => {
	const urls = stubUsage();
	// Only the Users table's box is watched here; every other observer keeps the no-op from the setup.
	const watchers: ResizeObserverCallback[] = [];
	const Original = globalThis.ResizeObserver;
	vi.stubGlobal(
		"ResizeObserver",
		class extends Original {
			callback: ResizeObserverCallback;
			constructor(callback: ResizeObserverCallback) {
				super(callback);
				this.callback = callback;
			}
			override observe(target: Element) {
				if (target.classList.contains("pk-users-wrap")) {
					watchers.push(this.callback);
					this.callback(
						[{ contentRect: { width: 1200 } } as ResizeObserverEntry],
						this,
					);
				}
			}
		},
	);
	try {
		await openTable();
		fireEvent.click(screen.getByTestId("sort-cpu"));
		await waitFor(() => expect(urls.at(-1)).toContain("sort=cpu"));
		// The box narrows below 56rem.
		act(() => {
			for (const callback of watchers) {
				callback([{ contentRect: { width: 700 } } as ResizeObserverEntry], {} as never);
			}
		});
		await waitFor(() =>
			expect(screen.getByTestId("admin-sort-announce").textContent).toBe(
				"Sorted by Account, ascending",
			),
		);
		expect(
			screen.getByTestId("sort-account").closest("th")?.getAttribute("aria-sort"),
		).toBe("ascending");
	} finally {
		vi.unstubAllGlobals();
	}
});

test("the usage headers sort heaviest first, and the server does the sorting", async () => {
	const urls = stubUsage();
	await openTable();
	const order = () =>
		screen
			.getAllByTestId(/^account-row-/)
			.map((row) => row.getAttribute("data-testid"));
	fireEvent.click(screen.getByTestId("sort-cpu"));
	await waitFor(() =>
		expect(urls.at(-1)).toBe(
			"/admin/users?window=5&sort=cpu&dir=descending&limit=50&offset=0",
		),
	);
	await waitFor(() => expect(order()[0]).toBe(`account-row-${uuid(1)}`));
	expect(screen.getByTestId("sort-cpu").closest("th")?.getAttribute("aria-sort")).toBe(
		"descending",
	);
	fireEvent.click(screen.getByTestId("sort-storage"));
	await waitFor(() => expect(urls.at(-1)).toContain("sort=storage&dir=descending"));
	fireEvent.click(screen.getByTestId("sort-network"));
	await waitFor(() => expect(urls.at(-1)).toContain("sort=network&dir=descending"));
});
