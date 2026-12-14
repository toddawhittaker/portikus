import type { LogLine, LogPage } from "@portikus/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../../api/request.js";
import { json, renderApp, stubFetch, USER } from "../../test-utils.js";
import { LIMIT_SETTINGS } from "../test-limit-settings.js";
import { isUsersList, usersBody } from "../users/test-rows.js";
import { emptyText } from "./filters.js";
import { linesText, partialText, refreshNote, shownColumns } from "./LogResults.js";
import { levelText, levelTone, messageOf, statusClass } from "./line.js";
import { refreshInterval, retryBusy } from "./queries.js";

afterEach(() => vi.unstubAllGlobals());

const ALICE = USER.id;
const WS = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function cursor(index: number): string {
	const hex = "0".repeat(32);
	return `s=${hex};i=${index.toString(16)};b=${hex};m=1;t=1;x=1`;
}

function logLine(
	index: number,
	line: Record<string, unknown>,
	userName: string | null = null,
): LogLine {
	return {
		cursor: cursor(index),
		at: "2026-09-26T10:00:00.000Z",
		service: "api",
		line: { level: "warn", service: "api", time: "2026-09-26T10:00:00.000Z", ...line },
		userName,
	};
}

function page(lines: LogLine[], nextCursor: string | null = null): LogPage {
	return { lines, nextCursor, scanComplete: true, skippedLines: 0 };
}

/** Alice as the Users list has her, with her workspace. */
const ALICE_ROW = {
	id: ALICE,
	displayName: "Alice Example",
	email: "alice@example.edu",
	role: "student",
	providerRole: "student",
	grantedRole: null,
	disabledAt: null,
	shutdownGraceSeconds: null,
	preferredUsername: null,
	issuer: null,
	lastLoginAt: null,
	markers: {
		disabled: false,
		archived: false,
		duplicateEmail: false,
		stale: false,
		notSignedInYet: false,
		linked: false,
	},
	workspace: {
		id: WS,
		label: "alice",
		state: "running",
		desiredState: "running",
		activeConnections: 0,
		lastActiveConnectionAt: null,
		quotaConfig: { homeGiB: 10, dockerGiB: 20 },
		quotaApplied: null,
		image: { label: "2026.09.9", fingerprint: null, current: true },
		archivedAt: null,
		pendingOperation: null,
		cpuThrottle: null,
		memoryFlag: null,
		networkThrottle: null,
		networkUpMbit: 10,
		networkDownMbit: 200,
		usage: null,
	},
	dexLocal: false,
	upstream: null,
	retentionHold: false,
};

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
	updatedAt: null,
};

/**
 * Serves `/admin/logs` from `answer` and records every query string; the
 * users list and settings answer too, and `onWrite` sees each settings PUT.
 */
function stubLogs(
	answer: (params: URLSearchParams) => Response,
	onWrite?: (body: Record<string, unknown>) => Response | undefined,
) {
	const requested: URLSearchParams[] = [];
	stubFetch((url, init) => {
		if (url === "/auth/me") return json(200, { ...USER, role: "administrator" });
		if (url.startsWith("/admin/logs?")) {
			const params = new URLSearchParams(url.split("?")[1]);
			requested.push(params);
			return answer(params);
		}
		if (isUsersList(url)) return usersBody(url, [ALICE_ROW], false);
		if (url === "/admin/settings" && init?.method === "PUT") {
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			return onWrite?.(body) ?? json(200, { ...SETTINGS, ...body });
		}
		if (url === "/admin/settings") return json(200, SETTINGS);
		return json(200, {});
	});
	return requested;
}

test("level tags name the level in words, coloured where it applies", () => {
	expect(levelText("fatal")).toBe("Fatal");
	expect(levelText("warn")).toBe("Warn");
	expect(levelText("trace")).toBe("trace");
	expect(levelTone("fatal")).toBe("danger");
	expect(levelTone("error")).toBe("danger");
	expect(levelTone("warn")).toBe("warning");
	expect(levelTone("info")).toBe("neutral");
	expect(statusClass("503")).toBe("text-status-error");
	expect(statusClass("404")).toBe("text-status-warning");
	expect(statusClass("200")).toBeUndefined();
	expect(statusClass("")).toBeUndefined();
	expect(messageOf({ msg: "request", error: "Too many terminals" })).toBe(
		"Too many terminals",
	);
	expect(messageOf({ msg: "request" })).toBe("request");
	expect(linesText(1, false)).toBe("1 line");
	expect(linesText(100, true)).toBe("100 lines, older lines available");
});

test("a busy journal is tried twice more, an unavailable one is not", () => {
	const busy = new ApiError(429, "busy", "RATE_LIMITED");
	expect(retryBusy(0, busy)).toBe(true);
	expect(retryBusy(1, busy)).toBe(true);
	expect(retryBusy(2, busy)).toBe(false);
	expect(retryBusy(0, new ApiError(503, "no", "LOGS_UNAVAILABLE"))).toBe(false);
});

test("automatic refresh pauses once older lines are loaded", () => {
	expect(refreshInterval(0)).toBe(30_000);
	expect(refreshInterval(1)).toBe(30_000);
	expect(refreshInterval(2)).toBe(false);
	expect(refreshInterval(1, false)).toBe(false);
	expect(refreshNote(true, false)).toBe("Refreshes every 30 seconds.");
	expect(refreshNote(false, false)).toBe("Automatic refresh is off.");
	expect(refreshNote(true, true)).toContain("paused while older lines are shown");
});

test("Auto refresh is a visible toggle with a note saying what it does (WCAG 2.2.2)", async () => {
	stubLogs(() => json(200, page([logLine(1, { msg: "one" })])));
	renderApp("/admin/logs");
	await screen.findByText("one");
	const toggle = screen.getByRole("button", { name: "Auto refresh" });
	expect(toggle.getAttribute("aria-pressed")).toBe("true");
	expect(screen.getByTestId("logs-refresh-note").textContent).toBe(
		"Refreshes every 30 seconds.",
	);
	fireEvent.click(toggle);
	expect(toggle.getAttribute("aria-pressed")).toBe("false");
	expect(screen.getByTestId("logs-refresh-note").textContent).toBe(
		"Automatic refresh is off.",
	);
});

test("Auto refresh stays off when a new filter is applied", async () => {
	stubLogs(() => json(200, page([logLine(1, { msg: "one" })])));
	renderApp("/admin/logs");
	await screen.findByText("one");
	fireEvent.click(screen.getByRole("button", { name: "Auto refresh" }));
	fireEvent.click(screen.getByRole("checkbox", { name: "Info" }));
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
	await waitFor(() =>
		expect(screen.getByTestId("logs-refresh-note").textContent).toBe(
			"Automatic refresh is off.",
		),
	);
	await screen.findByText("one");
	expect(
		screen.getByRole("button", { name: "Auto refresh" }).getAttribute("aria-pressed"),
	).toBe("false");
});

test("Refresh announces the count again even when it has not changed", async () => {
	stubLogs((params) =>
		params.get("cursor")
			? json(200, page([logLine(1, { msg: "older" })], cursor(1)))
			: json(
					200,
					page([logLine(5, { msg: "newest" }), logLine(4, { msg: "next" })], cursor(4)),
				),
	);
	renderApp("/admin/logs");
	await screen.findByText("newest");
	fireEvent.click(screen.getByRole("button", { name: "Load older lines" }));
	await screen.findByText("older");
	const announce = screen.getByTestId("logs-announce");
	const seen: string[] = [];
	const observer = new MutationObserver(() => seen.push(announce.textContent ?? ""));
	observer.observe(announce, { childList: true, subtree: true, characterData: true });
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() => expect(seen.at(-1)).toMatch(/^2 lines/));
	observer.disconnect();
	expect(seen).toContain("");
});

test("older pages keep the first page's start time, so a preset window does not slide", async () => {
	const requested = stubLogs((params) =>
		params.get("cursor")
			? json(200, page([logLine(1, { msg: "older" })]))
			: json(200, page([logLine(5, { msg: "newest" })], cursor(5))),
	);
	renderApp("/admin/logs");
	await screen.findByText("newest");
	await new Promise((resolve) => setTimeout(resolve, 20));
	fireEvent.click(screen.getByRole("button", { name: "Load older lines" }));
	await screen.findByText("older");
	expect(requested[1]?.get("since")).toBe(requested[0]?.get("since"));
});

test("Load older stays focusable while busy, then hands focus to the first new row", async () => {
	stubLogs((params) =>
		params.get("cursor")
			? json(200, page([logLine(1, { msg: "older" })]))
			: json(200, page([logLine(5, { msg: "newest" })], cursor(5))),
	);
	renderApp("/admin/logs");
	await screen.findByText("newest");
	const older = screen.getByRole("button", { name: "Load older lines" });
	older.focus();
	fireEvent.click(older);
	expect(older.hasAttribute("disabled")).toBe(false);
	await screen.findByText("older");
	const toggles = screen.getAllByTestId("log-row-toggle");
	await waitFor(() => expect(document.activeElement).toBe(toggles[1]));
	expect(screen.getByTestId("logs-announce").textContent).toBe("2 lines");
});

test("a header sorts the loaded lines, the caption says so, and Load older still focuses the new line", async () => {
	stubLogs((params) =>
		params.get("cursor")
			? json(200, page([logLine(1, { msg: "older", level: "error" })]))
			: json(
					200,
					page(
						[logLine(5, { msg: "newest", level: "info" }), logLine(4, { msg: "next" })],
						cursor(4),
					),
				),
	);
	renderApp("/admin/logs");
	await screen.findByText("newest");
	const table = screen.getByTestId("logs-table");
	const messages = () =>
		screen.getAllByTestId("log-message").map((cell) => cell.textContent);
	expect(messages()).toEqual(["newest", "next"]);

	fireEvent.click(within(table).getByRole("button", { name: "Level" }));
	// The first press puts the most severe on top: Warn before Info.
	expect(messages()).toEqual(["next", "newest"]);
	expect(table.querySelector("caption")?.textContent).toBe(
		"Loaded log lines, sorted by Level, descending",
	);

	fireEvent.click(screen.getByRole("button", { name: "Load older lines" }));
	await screen.findByText("older");
	expect(messages()).toEqual(["older", "next", "newest"]);
	// The new line is the error, now first in the table.
	await waitFor(() =>
		expect(document.activeElement).toBe(screen.getAllByTestId("log-row-toggle")[0]),
	);
});

test("Refresh puts focus on the Logs heading before it goes away", async () => {
	stubLogs((params) =>
		params.get("cursor")
			? json(200, page([logLine(1, { msg: "older" })], cursor(1)))
			: json(200, page([logLine(5, { msg: "newest" })], cursor(5))),
	);
	renderApp("/admin/logs");
	await screen.findByText("newest");
	fireEvent.click(screen.getByRole("button", { name: "Load older lines" }));
	await screen.findByText("older");
	const refresh = screen.getByRole("button", { name: "Refresh" });
	refresh.focus();
	fireEvent.click(refresh);
	await waitFor(() => expect(screen.queryByTestId("logs-refresh")).toBeNull());
	expect(document.activeElement).toBe(
		screen.getByRole("heading", { level: 2, name: "Logs" }),
	);
});

test("the row toggle is at least 24 pixels square", async () => {
	stubLogs(() => json(200, page([logLine(1, { msg: "one" })])));
	renderApp("/admin/logs");
	const toggle = await screen.findByTestId("log-row-toggle");
	expect(toggle.className).toContain("min-h-6");
	expect(toggle.className).toContain("min-w-6");
});

test("rows show named fields as text, and a row expands to the whole line", async () => {
	stubLogs(() =>
		json(
			200,
			page([
				logLine(
					1,
					{
						code: "TERMINAL_LIMIT",
						msg: "request",
						error: "<b>A workspace</b> may have at most 20 terminals open.",
						route: "/workspaces/:id/terminals",
						status: 409,
						userId: ALICE,
						workspaceId: WS,
					},
					"Alice Example",
				),
				logLine(2, { level: "error", msg: "boom", userId: WS }),
			]),
		),
	);

	renderApp("/admin/logs");

	const rows = await screen.findAllByTestId("log-row");
	expect(rows).toHaveLength(2);
	const first = rows[0] as HTMLElement;
	expect(within(first).getByTestId("log-level").textContent).toBe("Warn");
	expect(within(first).getByText("TERMINAL_LIMIT")).toBeDefined();
	expect(within(first).getByText("Alice Example")).toBeDefined();
	expect(within(first).getByText("409")).toBeDefined();
	// The route reads whole, and may wrap only before a slash.
	const route = within(first).getByTestId("log-route");
	expect(route.textContent).toBe("/workspaces/:id/terminals");
	expect(route.querySelectorAll("wbr")).toHaveLength(3);
	// The line is text, never markup.
	const message = within(first).getByTestId("log-message");
	expect(message.textContent).toBe(
		"<b>A workspace</b> may have at most 20 terminals open.",
	);
	expect(message.querySelector("b")).toBeNull();
	// An unknown user shows the short id; the full id is there for screen readers.
	expect(within(rows[1] as HTMLElement).getByText("aaaaaaaa")).toBeDefined();
	expect(screen.getByTestId("logs-count").textContent).toBe("2 lines");

	const toggle = within(first).getByTestId("log-row-toggle");
	expect(toggle.getAttribute("aria-expanded")).toBe("false");
	fireEvent.click(toggle);
	expect(toggle.getAttribute("aria-expanded")).toBe("true");
	const detail = screen.getByTestId("log-row-detail");
	expect(toggle.getAttribute("aria-controls")).toBe(detail.id);
	expect(detail.textContent).toContain('"code": "TERMINAL_LIMIT"');
	expect(detail.querySelector("b")).toBeNull();
});

test("loading older lines pauses refresh and offers Refresh, which starts over", async () => {
	const requested = stubLogs((params) =>
		params.get("cursor")
			? json(200, page([logLine(1, { msg: "older" })]))
			: json(200, page([logLine(5, { msg: "newest" })], cursor(5))),
	);

	renderApp("/admin/logs");

	expect(await screen.findByText("newest")).toBeDefined();
	expect(screen.queryByTestId("logs-refresh")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Load older lines" }));

	expect(await screen.findByText("older")).toBeDefined();
	expect(requested.at(-1)?.get("cursor")).toBe(cursor(5));
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

	await waitFor(() => expect(screen.queryByText("older")).toBeNull());
	expect(await screen.findByText("newest")).toBeDefined();
	expect(screen.queryByTestId("logs-refresh")).toBeNull();
	expect(requested.at(-1)?.has("cursor")).toBe(false);
});

test("a busy journal and an unavailable one say so", async () => {
	const busy = stubLogs(() =>
		json(429, {
			code: "RATE_LIMITED",
			message: "Log search is busy. Try again in a moment.",
		}),
	);
	const first = renderApp("/admin/logs");
	// Two quiet retries a second apart, then the message.
	expect((await screen.findByRole("alert", {}, { timeout: 5_000 })).textContent).toBe(
		"Log search is busy. Try again in a moment.",
	);
	expect(busy).toHaveLength(3);
	first.unmount();

	stubLogs(() =>
		json(503, {
			code: "LOGS_UNAVAILABLE",
			message:
				"The platform's logs cannot be read right now. On the VM, journalctl still shows them.",
		}),
	);
	renderApp("/admin/logs");
	expect((await screen.findByRole("alert")).textContent).toContain(
		"The platform's logs cannot be read right now.",
	);
});

test("skipped entries and a stopped scan are explained", async () => {
	stubLogs(() =>
		json(200, {
			lines: [],
			nextCursor: cursor(9),
			scanComplete: false,
			skippedLines: 3,
		}),
	);
	renderApp("/admin/logs");
	expect((await screen.findByTestId("logs-skipped")).textContent).toContain(
		"3 journal entries were not a Portikus log line",
	);
	expect(screen.getByTestId("logs-partial").textContent).toBe(partialText(true));
	// The search did not finish, so it does not claim there are no lines.
	expect(screen.queryByTestId("logs-empty")).toBeNull();
});

test("a stopped scan with nothing to resume asks for a narrower range", async () => {
	stubLogs(() =>
		json(200, { lines: [], nextCursor: null, scanComplete: false, skippedLines: 0 }),
	);
	renderApp("/admin/logs");
	expect((await screen.findByTestId("logs-partial")).textContent).toBe(
		"The search stopped at its time limit before it found a line. Narrow the time range and try again.",
	);
	expect(screen.queryByTestId("logs-older")).toBeNull();
});

test("applying filters puts them in the URL and the request, the person as an ID", async () => {
	const requested = stubLogs(() => json(200, page([])));
	const { router } = renderApp("/admin/logs");
	await screen.findByTestId("logs-empty");
	// The level note is a toggletip beside Levels now, not a line of its own.
	expect(screen.queryByTestId("logs-level-note")).toBeNull();
	expect(screen.getByRole("button", { name: "About Levels" })).toBeDefined();
	expect(screen.getByRole("group", { name: "Levels" })).toBeDefined();
	// The people list is there to pick from.
	await waitFor(() =>
		expect(document.querySelector("#logs-people option")?.getAttribute("value")).toBe(
			"Alice Example",
		),
	);
	const person = screen.getByRole("combobox", { name: "Person" });
	expect(person.getAttribute("list")).toBe("logs-people");

	fireEvent.click(screen.getByRole("checkbox", { name: "Info" }));
	fireEvent.click(screen.getByRole("checkbox", { name: "Worker" }));
	fireEvent.change(screen.getByLabelText("Text"), { target: { value: "terminal" } });
	fireEvent.change(person, { target: { value: "Alice Example" } });
	fireEvent.change(screen.getByLabelText("Time"), { target: { value: "1h" } });
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));

	await waitFor(() =>
		expect(router.state.location.search).toMatchObject({
			level: "error,warn,info",
			service: "api,controller,network",
			since: "1h",
			q: "terminal",
			user: ALICE,
		}),
	);
	await waitFor(() => expect(requested.at(-1)?.get("q")).toBe("terminal"));
	expect(requested.at(-1)?.get("level")).toBe("error,warn,info");
	expect(requested.at(-1)?.get("service")).toBe("api,controller,network");
	expect(requested.at(-1)?.get("user")).toBe(ALICE);
	// The field keeps showing the name, not the ID.
	expect(
		(screen.getByRole("combobox", { name: "Person" }) as HTMLInputElement).value,
	).toBe("Alice Example");

	fireEvent.click(screen.getByRole("button", { name: "Clear" }));
	await waitFor(() => expect(router.state.location.search).toEqual({}));
	expect(
		(screen.getByRole("combobox", { name: "Person" }) as HTMLInputElement).value,
	).toBe("");
});

test("a link with a user ID shows the person's name", async () => {
	stubLogs(() => json(200, page([])));
	renderApp(`/admin/logs?user=${ALICE}`);
	const person = (await screen.findByRole("combobox", {
		name: "Person",
	})) as HTMLInputElement;
	await waitFor(() => expect(person.value).toBe("Alice Example"));
});

test("a workspace link is a checkbox naming its owner, and unticking it drops the filter", async () => {
	const requested = stubLogs(() => json(200, page([])));
	const { router } = renderApp(`/admin/logs?workspace=${WS}&since=1h`);
	const only = await screen.findByRole("checkbox", {
		name: "Only Alice Example's workspace",
	});
	expect((only as HTMLInputElement).checked).toBe(true);
	await waitFor(() => expect(requested.at(-1)?.get("workspace")).toBe(WS));

	fireEvent.click(only);
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
	await waitFor(() => expect(router.state.location.search).toEqual({ since: "1h" }));
	expect(screen.queryByRole("checkbox", { name: /workspace$/ })).toBeNull();
});

test("a name typed before the people list loads asks to wait, not to choose again", async () => {
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, { ...USER, role: "administrator" });
		if (url.startsWith("/admin/logs?")) return json(200, page([]));
		// The people list never arrives.
		if (isUsersList(url)) return new Promise<Response>(() => {}) as unknown as Response;
		if (url === "/admin/settings") return json(200, SETTINGS);
		return json(200, {});
	});
	renderApp("/admin/logs");
	await screen.findByTestId("logs-empty");
	const person = screen.getByRole("combobox", { name: "Person" });
	fireEvent.change(person, { target: { value: "Alice Example" } });
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
	expect(
		await screen.findByText(
			"The list of people is still loading. Try again in a moment.",
		),
	).toBeDefined();
	expect(screen.queryByText("Choose a person from the list.")).toBeNull();
});

test("an unknown person or no level is refused in the form", async () => {
	stubLogs(() => json(200, page([])));
	const { router } = renderApp("/admin/logs");
	await screen.findByTestId("logs-empty");

	const person = screen.getByRole("combobox", { name: "Person" });
	fireEvent.change(person, { target: { value: "Nobody Here" } });
	fireEvent.click(screen.getByRole("checkbox", { name: "Error" }));
	fireEvent.click(screen.getByRole("checkbox", { name: "Warn" }));
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));

	expect(await screen.findByText("Choose at least one level.")).toBeDefined();
	expect(screen.getByText("Choose a person from the list.")).toBeDefined();
	expect(person.getAttribute("aria-invalid")).toBe("true");
	expect(router.state.location.search).toEqual({});
	// Focus goes to the first bad field, so its error is heard.
	expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "Error" }));

	fireEvent.click(screen.getByRole("checkbox", { name: "Error" }));
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
	await waitFor(() => expect(document.activeElement).toBe(person));

	// Enter in the bad field itself: focus leaves and returns, so the error is heard again.
	const focused = vi.fn();
	person.addEventListener("focus", focused);
	fireEvent.submit(person.closest("form") as HTMLFormElement);
	expect(focused).toHaveBeenCalledTimes(1);
	expect(document.activeElement).toBe(person);
});

test("an empty result says once what was searched and what to widen", async () => {
	stubLogs(() => json(200, page([])));
	renderApp("/admin/logs");
	expect((await screen.findByTestId("logs-empty")).textContent).toBe(
		"No lines in the last day at Error or Warn. Try a longer time, or include Info.",
	);
	// No "0 lines" beside it, and no header row over nothing.
	expect(screen.getByTestId("logs-count").textContent).toBe("");
	expect(screen.queryByTestId("logs-table")).toBeNull();
	await waitFor(() =>
		expect(screen.getByTestId("logs-announce").textContent).toBe(
			"No lines in the last day at Error or Warn. Try a longer time, or include Info.",
		),
	);
});

test("the empty text follows the filters", () => {
	const base = {
		levels: ["error", "warn"] as ("error" | "warn" | "info" | "debug")[],
		services: [],
		since: "1d",
		until: "",
		q: "",
		user: "",
		workspace: "",
	};
	expect(emptyText({ ...base, since: "1h", levels: ["error"] })).toBe(
		"No lines in the last hour at Error. Try a longer time, or include Warn.",
	);
	expect(emptyText({ ...base, since: "7d" })).toBe(
		"No lines in the last 7 days at Error or Warn. Try including Info.",
	);
	expect(
		emptyText({ ...base, since: "7d", levels: ["error", "warn", "info", "debug"] }),
	).toBe("No lines in the last 7 days at Error, Warn, Info or Debug.");
	expect(
		emptyText({
			...base,
			since: "7d",
			levels: ["error", "warn", "info", "debug"],
			user: ALICE,
		}),
	).toBe(
		"No lines in the last 7 days at Error, Warn, Info or Debug match the other filters. Try removing a filter.",
	);
	expect(
		emptyText({
			...base,
			since: "2026-09-01T00:00:00.000Z",
			until: "2026-09-02T00:00:00.000Z",
		}),
	).toBe("No lines in this time range at Error or Warn. Try including Info.");
});

test("the service log level sits on the Logs tab, starts on the default and saves", async () => {
	const writes: Record<string, unknown>[] = [];
	stubLogs(
		() => json(200, page([])),
		(body) => {
			writes.push(body);
			return undefined;
		},
	);
	renderApp("/admin/logs");

	const select = (await screen.findByRole("combobox", {
		name: "Services log at",
	})) as HTMLSelectElement;
	await waitFor(() => expect(select.disabled).toBe(false));
	expect(select.value).toBe("default");
	expect(within(select).getByText("Service default")).toBeDefined();

	fireEvent.change(select, { target: { value: "debug" } });
	fireEvent.click(screen.getByTestId("log-level-save"));
	await waitFor(() => expect(writes).toEqual([{ logLevel: "debug" }]));
	expect(await screen.findByText("Log level saved")).toBeDefined();

	fireEvent.change(select, { target: { value: "default" } });
	fireEvent.click(screen.getByTestId("log-level-save"));
	await waitFor(() => expect(writes[1]).toEqual({ logLevel: null }));
});

test("a failed log-level save is an alert tied to the select", async () => {
	stubLogs(
		() => json(200, page([])),
		() => json(500, { code: "INTERNAL", message: "Something broke" }),
	);
	renderApp("/admin/logs");

	const select = (await screen.findByTestId("log-level-select")) as HTMLSelectElement;
	await waitFor(() => expect(select.disabled).toBe(false));
	fireEvent.change(select, { target: { value: "debug" } });
	fireEvent.click(screen.getByTestId("log-level-save"));

	const error = await screen.findByRole("alert");
	expect(error.textContent).toBe("Something broke");
	expect(select.getAttribute("aria-invalid")).toBe("true");
	expect(select.getAttribute("aria-describedby")).toBe(error.id);
});

test("a column empty on every loaded line is left out", () => {
	expect(shownColumns([logLine(1, { msg: "request" })])).toEqual({
		status: false,
		user: false,
		workspace: false,
	});
	expect(
		shownColumns([
			logLine(1, { msg: "request" }),
			logLine(
				2,
				{ code: "RATE_LIMITED", route: "/a", status: 429, workspaceId: WS },
				"Alice",
			),
		]),
	).toEqual({ status: true, user: true, workspace: true });
});
