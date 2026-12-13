import type { AdminUser, AuditEvent } from "@portikus/contracts";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { shortTime } from "../../text.js";
import { ADMIN_REFRESH_MS } from "../queries.js";
import { isUsersList, usersBody } from "../users/test-rows.js";
import {
	AuditTab,
	actionName,
	arrival,
	changeParts,
	filtersFromSearch,
	resultTone,
	targetLabel,
} from "./AuditTab.js";
import { auditQueryString } from "./queries.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const ALICE_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_ALICE_ID = "44444444-4444-4444-8444-444444444444";

function person(id: string, displayName: string, email: string | null) {
	return {
		id,
		displayName,
		email,
		role: "student" as const,
		providerRole: "student" as const,
		grantedRole: null,
		disabledAt: null,
		shutdownGraceSeconds: null,
		dexLocal: false,
		upstream: null,
		retentionHold: false,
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
		workspace: null,
	};
}

const PEOPLE = [
	person(USER_ID, "Carol Admin", "carol@example.edu"),
	person(ALICE_ID, "Alice Student", "alice@example.edu"),
];

/** Answers the people list, the key list with `keys`, and every other request with `audit`. */
function stubAudit(audit: (url: string) => Response, keys: object[] = []) {
	return stubFetch((url) => {
		if (isUsersList(url)) return usersBody(url, PEOPLE, false);
		if (url === "/admin/api-keys") return json(200, { keys });
		return audit(url);
	});
}

/** The audit requests made so far, leaving out the people list. */
function auditCalls(fetch: ReturnType<typeof stubFetch>): string[] {
	return fetch.mock.calls
		.map((call) => String(call[0]))
		.filter((url) => url.startsWith("/admin/audit"));
}

function event(id: number, overrides: Partial<AuditEvent> = {}) {
	return {
		id,
		at: "2026-09-22T10:00:00.000Z",
		actor: `user:${USER_ID}`,
		actorName: "Carol Admin",
		action: "workspace.stop_requested",
		target: `workspace:${WORKSPACE_ID}`,
		result: "success",
		metadata: null,
		via: "session",
		apiKeyId: null,
		...overrides,
	};
}

/** Renders the tab under a router at `path`, as the admin page does. */
function renderTab(path: string) {
	const rootRoute = createRootRoute({ component: AuditTab });
	const router = createRouter({
		routeTree: rootRoute,
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	// biome-ignore lint/suspicious/noExplicitAny: the test router is not the registered one
	renderWithQuery(<RouterProvider router={router as any} />);
}

test("filters come from the search parameters", () => {
	expect(
		filtersFromSearch({ tab: "audit", workspace: WORKSPACE_ID, action: "user." }),
	).toEqual({ workspace: WORKSPACE_ID, user: "", action: "user." });
	expect(filtersFromSearch({ workspace: 5 })).toEqual({
		workspace: "",
		user: "",
		action: "",
	});
});

test("the query string leaves out empty filters", () => {
	expect(auditQueryString({ workspace: "", user: "", action: "" }, null)).toBe("");
	expect(
		auditQueryString({ workspace: WORKSPACE_ID, user: "", action: "a." }, 40),
	).toBe(`?workspace=${WORKSPACE_ID}&action=a.&before=40`);
});

test("a target link asks the API for that target and names it above the table", async () => {
	const fetch = stubAudit(() =>
		json(200, {
			events: [event(7, { metadata: { from: 10, to: 20, reason: "grow" } })],
			nextBefore: null,
		}),
	);

	renderTab(`/admin/audit?workspace=${ALICE_ID}`);

	const row = within(await screen.findByTestId("audit-row-7"));
	expect(row.getByText("Carol Admin")).toBeDefined();
	expect(row.getByText("workspace.stop_requested")).toBeDefined();
	// The details read as words: a field's label, then its value; a change shows the old value too.
	expect(row.getByText("Reason")).toBeDefined();
	expect(row.getByText("grow")).toBeDefined();
	expect(row.getByText("10")).toBeDefined();
	expect(row.getByText("20")).toBeDefined();
	expect(auditCalls(fetch)).toEqual([`/admin/audit?workspace=${ALICE_ID}`]);
	await waitFor(() =>
		expect(screen.getByTestId("audit-filter-target").textContent).toContain(
			"Only events about Alice Student",
		),
	);
	// The target is not a person filter, so the Person field stays empty.
	expect((screen.getByTestId("audit-filter-person") as HTMLInputElement).value).toBe(
		"",
	);
	// Named for accessibility; the table has a caption.
	expect(
		screen.getByRole("table", { name: /Audit events, newest first/ }),
	).toBeDefined();
});

test("Older and Newer page by id", async () => {
	const fetch = stubAudit((url) => {
		if (url === "/admin/audit") {
			return json(200, { events: [event(60), event(59)], nextBefore: 59 });
		}
		if (url === "/admin/audit?before=59") {
			return json(200, { events: [event(3)], nextBefore: null });
		}
		throw new Error(`unexpected request: ${url}`);
	});

	renderTab("/admin/audit");

	await screen.findByTestId("audit-row-60");
	const newer = screen.getByRole("button", { name: "Newer audit events" });
	const older = screen.getByRole("button", { name: "Older audit events" });
	expect(newer.getAttribute("aria-disabled")).toBe("true");

	await waitFor(() =>
		expect(screen.getByTestId("audit-page").textContent).toBe("Page 1, 2 events"),
	);
	expect(screen.getByTestId("audit-page").getAttribute("role")).toBe("status");

	// A paging button that becomes unavailable keeps focus (Gate E).
	older.focus();
	fireEvent.click(older);
	await screen.findByTestId("audit-row-3");
	expect(screen.queryByTestId("audit-row-60")).toBeNull();
	await waitFor(() => expect(older.getAttribute("aria-disabled")).toBe("true"));
	expect(newer.getAttribute("aria-disabled")).toBe(null);
	expect(document.activeElement).toBe(older);
	expect(older.hasAttribute("disabled")).toBe(false);
	expect(screen.getByTestId("audit-page").textContent).toBe("Page 2, 1 event");

	// Clicking the unavailable button does nothing.
	fireEvent.click(older);

	newer.focus();
	fireEvent.click(newer);
	await screen.findByTestId("audit-row-60");
	expect(document.activeElement).toBe(newer);
	expect(newer.hasAttribute("disabled")).toBe(false);
	expect(auditCalls(fetch)).toEqual(["/admin/audit", "/admin/audit?before=59"]);
});

test("applying filters starts again from the newest page", async () => {
	const fetch = stubAudit((url) => {
		if (url === "/admin/audit") {
			return json(200, { events: [event(60)], nextBefore: 60 });
		}
		if (url === "/admin/audit?before=60") {
			return json(200, { events: [event(2)], nextBefore: null });
		}
		if (url === `/admin/audit?user=${USER_ID}&action=user.`) {
			return json(200, {
				events: [event(9, { action: "user.disabled" })],
				nextBefore: null,
			});
		}
		throw new Error(`unexpected request: ${url}`);
	});

	renderTab("/admin/audit");
	await screen.findByTestId("audit-row-60");
	fireEvent.click(screen.getByRole("button", { name: "Older audit events" }));
	await screen.findByTestId("audit-row-2");

	// A name in any case finds the person; the request carries their ID.
	await waitFor(() =>
		expect(document.querySelectorAll("#audit-people option")).toHaveLength(2),
	);
	fireEvent.change(screen.getByRole("combobox", { name: "Person" }), {
		target: { value: " carol admin " },
	});
	fireEvent.change(screen.getByTestId("audit-filter-action"), {
		target: { value: "user." },
	});
	const apply = screen.getByRole("button", { name: "Apply filters" });
	apply.focus();
	fireEvent.click(apply);

	await screen.findByText("user.disabled");
	// Only the results re-key, so the focused Apply button is the same node.
	expect(document.activeElement).toBe(apply);
	expect(fetch).toHaveBeenLastCalledWith(
		`/admin/audit?user=${USER_ID}&action=user.`,
		expect.anything(),
	);
	expect(
		screen
			.getByRole("button", { name: "Newer audit events" })
			.getAttribute("aria-disabled"),
	).toBe("true");
});

test("a name that matches nobody is refused at the field, before any request", async () => {
	const fetch = stubAudit(() => json(200, { events: [], nextBefore: null }));

	renderTab("/admin/audit");
	await screen.findByText("No audit events match.");
	await waitFor(() =>
		expect(document.querySelectorAll("#audit-people option")).toHaveLength(2),
	);
	const field = screen.getByRole("combobox", { name: "Person" });
	fireEvent.change(field, { target: { value: "Bob" } });
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));

	// The error is tied to the field.
	await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
	const described = document.getElementById(
		field.getAttribute("aria-describedby") ?? "",
	);
	expect(described?.textContent).toContain("Choose a person from the list.");
	// Focus moves to the field, so a screen reader hears the error.
	expect(document.activeElement).toBe(field);
	expect(auditCalls(fetch)).toEqual(["/admin/audit"]);

	// A name from the list clears the error on the next Apply.
	fireEvent.change(field, { target: { value: "Alice Student" } });
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
	await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe(null));
	await waitFor(() =>
		expect(auditCalls(fetch)).toContain(`/admin/audit?user=${ALICE_ID}`),
	);
	// Once applied, the field shows the person's name from the address.
	expect((field as HTMLInputElement).value).toBe("Alice Student");
});

test("applying again with the bad name still in the focused field refocuses it, so the error is read again", async () => {
	stubAudit(() => json(200, { events: [], nextBefore: null }));

	renderTab("/admin/audit");
	await screen.findByText("No audit events match.");
	await waitFor(() =>
		expect(document.querySelectorAll("#audit-people option")).toHaveLength(2),
	);
	const field = screen.getByRole("combobox", { name: "Person" });
	fireEvent.change(field, { target: { value: "Bob" } });
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
	await waitFor(() => expect(document.activeElement).toBe(field));

	const focused = vi.fn();
	field.addEventListener("focus", focused);
	fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
	await waitFor(() => expect(focused).toHaveBeenCalledTimes(1));
	expect(document.activeElement).toBe(field);
});

test("Clear empties an action typed but not yet applied", async () => {
	stubAudit(() => json(200, { events: [], nextBefore: null }));
	renderTab("/admin/audit");
	await screen.findByText("No audit events match.");
	const action = screen.getByRole("textbox", {
		name: "Action starts with",
	}) as HTMLInputElement;
	fireEvent.change(action, { target: { value: "backup." } });
	fireEvent.click(screen.getByRole("button", { name: "Clear" }));
	await waitFor(() => expect(action.value).toBe(""));
});

test("a target is named as a person or as their workspace", () => {
	const users = [
		PEOPLE[0],
		{ ...PEOPLE[1], workspace: { id: WORKSPACE_ID } },
	] as AdminUser[];
	expect(targetLabel(USER_ID, users)).toBe("Carol Admin");
	expect(targetLabel(WORKSPACE_ID, users)).toBe("Alice Student's workspace");
	expect(targetLabel(OTHER_ALICE_ID, users)).toBeNull();
	expect(targetLabel(USER_ID, undefined)).toBeNull();
});

test("an API error is announced", async () => {
	stubAudit(() =>
		json(400, {
			code: "VALIDATION_FAILED",
			message: "The workspace filter is not valid.",
		}),
	);

	renderTab("/admin/audit?workspace=nope");

	expect((await screen.findByRole("alert")).textContent).toBe(
		"The workspace filter is not valid.",
	);
});

test("the short time names month, day, hour and minute but not the year", () => {
	const text = shortTime("2026-09-22T10:00:00.000Z");
	expect(text).toMatch(/Sep/);
	expect(text).not.toMatch(/2026/);
});

test("a quota change reads as old and new values with their unit", () => {
	expect(
		changeParts([
			["from", { homeGiB: 5, dockerGiB: 5 }],
			["to", { homeGiB: 10, dockerGiB: 10 }],
		]),
	).toEqual([
		{ label: "Home", from: "5", to: "10 GiB" },
		{ label: "Docker", from: "5", to: "10 GiB" },
	]);
	expect(changeParts([["averagePercent", 96]])).toEqual([
		{ label: "Average", to: "96%" },
	]);
	expect(changeParts([["errorCode", "TIMEOUT"]])).toEqual([
		{ label: "Error code", to: "TIMEOUT" },
	]);
});

test("choosing a row opens the event in full beside the table", async () => {
	stubAudit(() =>
		json(200, {
			events: [event(5, { metadata: { reason: "grow" } })],
			nextBefore: null,
		}),
	);

	renderTab("/admin/audit");

	const row = await screen.findByTestId("audit-row-5");
	const open = within(row).getByRole("button", { name: /^Event details/ });
	expect(open.getAttribute("aria-expanded")).toBe("false");
	fireEvent.click(open);
	const inspector = screen.getByTestId("audit-inspector");
	expect(open.getAttribute("aria-expanded")).toBe("true");
	expect(open.getAttribute("aria-controls")).toBe(inspector.id);
	expect(row.getAttribute("aria-selected")).toBe("true");
	expect(inspector.textContent).toContain("workspace.stop_requested");
	expect(inspector.textContent).toContain('"reason": "grow"');
	fireEvent.click(
		within(inspector).getByRole("button", { name: "Close event details" }),
	);
	expect(screen.queryByTestId("audit-inspector")).toBeNull();
});

test("ok and success are quiet; anything else is an error badge", () => {
	expect(resultTone("ok")).toBe("success");
	expect(resultTone("success")).toBe("success");
	expect(resultTone("denied")).toBe("danger");
	expect(resultTone("failure")).toBe("danger");
	expect(resultTone("failed")).toBe("danger");
});

test("a row shows short IDs with the full ID kept for titles and screen readers", async () => {
	stubAudit(() =>
		json(200, {
			events: [
				event(8, {
					actorName: null,
					target: WORKSPACE_ID,
					result: "denied",
					metadata: { note: "x".repeat(200) },
				}),
			],
			nextBefore: null,
		}),
	);

	renderTab("/admin/audit");

	const row = within(await screen.findByTestId("audit-row-8"));
	const link = row.getByRole("link", { name: new RegExp(WORKSPACE_ID) });
	expect(link.textContent).toBe("22222222");
	expect(link.getAttribute("title")).toBe(WORKSPACE_ID);
	expect(link.getAttribute("href")).toContain(`workspace=${WORKSPACE_ID}`);
	expect(row.getByText(`user:${USER_ID}`).className).toBe("sr-only");
	expect(row.getByText("denied").dataset.tone).toBe("danger");
	const short = row.getByText(shortTime("2026-09-22T10:00:00.000Z"));
	expect(short.getAttribute("aria-hidden")).toBe("true");
	const time = short.closest("time");
	expect(time?.getAttribute("dateTime")).toBe("2026-09-22T10:00:00.000Z");
	// Screen readers hear the full date and time, not the short form.
	const full = new Date("2026-09-22T10:00:00.000Z").toLocaleString();
	expect(row.getByText(full).className).toBe("sr-only");
	// The whole detail value stays in the page even though it is clipped.
	expect(row.getAllByText("x".repeat(200)).length).toBeGreaterThan(0);
	// A clipped value can be read in full by opening a native disclosure.
	const details = row.getByTestId("audit-details-full");
	expect(details.tagName).toBe("DETAILS");
	expect(within(details).getByText("Show full details").tagName).toBe("SUMMARY");
	expect(within(details).getByText("x".repeat(200))).toBeDefined();
});

test("a row with only short details has no disclosure", async () => {
	stubAudit(() =>
		json(200, {
			events: [event(9, { metadata: { note: "short" } })],
			nextBefore: null,
		}),
	);

	renderTab("/admin/audit");

	const row = within(await screen.findByTestId("audit-row-9"));
	expect(row.getByText("short")).toBeDefined();
	expect(row.queryByTestId("audit-details-full")).toBeNull();
});

test("every column header is scoped to its column", async () => {
	stubAudit(() => json(200, { events: [event(1)], nextBefore: null }));

	renderTab("/admin/audit");

	const table = await screen.findByTestId("audit-table");
	const headers = within(table).getAllByRole("columnheader");
	expect(headers).toHaveLength(7);
	for (const header of headers) expect(header.getAttribute("scope")).toBe("col");
});

test("a target with a known owner shows their name, with the short ID under it", async () => {
	stubAudit(() =>
		json(200, {
			events: [event(10, { target: WORKSPACE_ID, targetName: "Alice Student" })],
			nextBefore: null,
		}),
	);

	renderTab("/admin/audit");

	const row = within(await screen.findByTestId("audit-row-10"));
	const link = row.getByRole("link", {
		name: `Show events for target Alice Student, ${WORKSPACE_ID}`,
	});
	expect(link.textContent).toBe("Alice Student");
	// A long name is clipped to one line, so the title carries it in full.
	expect(link.getAttribute("title")).toBe(`Alice Student, ${WORKSPACE_ID}`);
	const short = row.getByText("22222222");
	expect(short.getAttribute("aria-hidden")).toBe("true");
});

test("the tab explains itself, and the action filter and Result column have help", async () => {
	stubAudit(() => json(200, { events: [event(1)], nextBefore: null }));

	renderTab("/admin/audit");

	const table = await screen.findByTestId("audit-table");
	const intro = screen.getByTestId("intro-admin-audit");
	expect(intro.textContent).toContain("who made it");
	expect(intro.querySelector("a")?.getAttribute("href")).toBe(
		"/admin/help#admin-audit",
	);
	expect(
		screen.getByRole("button", { name: "About Action starts with" }),
	).toBeDefined();
	expect(within(table).getByRole("button", { name: "About Result" })).toBeDefined();
});

test("only Time sorts, and it flips the page's own order", async () => {
	stubAudit(() =>
		json(200, {
			events: [
				event(9, { at: "2026-09-22T10:02:00.000Z" }),
				// 8 and 7 share a second, so only the API's order tells them apart.
				event(8, { at: "2026-09-22T10:01:00.000Z" }),
				event(7, { at: "2026-09-22T10:01:00.000Z" }),
			],
			nextBefore: null,
		}),
	);
	renderTab("/admin/audit");
	const table = await screen.findByRole("table", { name: /newest first/ });
	await screen.findByTestId("audit-row-9");
	const ids = () =>
		within(table)
			.getAllByRole("row")
			.slice(1)
			.map((row) => row.getAttribute("data-testid"));
	expect(ids()).toEqual(["audit-row-9", "audit-row-8", "audit-row-7"]);
	expect(
		within(table).getAllByRole("button", { name: /^(Time|Actor|Action)$/ }),
	).toHaveLength(1);

	fireEvent.click(within(table).getByRole("button", { name: "Time" }));
	expect(ids()).toEqual(["audit-row-7", "audit-row-8", "audit-row-9"]);
	expect(screen.getByTestId("audit-sort-announce").textContent).toBe(
		"Sorted by Time, ascending",
	);
	expect(
		within(table).getByRole("columnheader", { name: "Time" }).getAttribute("aria-sort"),
	).toBe("ascending");
	expect(screen.getByRole("table", { name: /oldest first/ })).toBe(table);
});

/** Let one refresh interval pass; the test must have called vi.useFakeTimers. */
async function refresh() {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ADMIN_REFRESH_MS);
	});
}

test("the newest page refreshes on its own and keeps the admin's place", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const long = { note: "x".repeat(200) };
	let events = [event(5, { metadata: long })];
	const fetch = stubAudit(() => json(200, { events, nextBefore: null }));

	renderTab("/admin/audit");

	const row = await screen.findByTestId("audit-row-5");
	const details = within(row).getByTestId("audit-details-full") as HTMLDetailsElement;
	details.open = true;
	const summary = within(details).getByText("Show full details");
	summary.focus();
	const action = screen.getByRole("textbox", { name: /Action starts with/ });
	fireEvent.change(action, { target: { value: "user." } });

	events = [event(6), event(5, { metadata: long })];
	await refresh();

	await screen.findByTestId("audit-row-6");
	expect(auditCalls(fetch)).toEqual(["/admin/audit", "/admin/audit"]);
	// The same row stays on screen, so its open details and focus survive.
	expect(screen.getByTestId("audit-row-5")).toBe(row);
	expect(details.open).toBe(true);
	expect(document.activeElement).toBe(summary);
	expect((action as HTMLInputElement).value).toBe("user.");
});

/** SPEC.md section 25.8: a refresh that adds events says so; the first load and an unchanged refresh say nothing. */
test("a refresh that adds events announces them, and one that adds none does not", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	let events = [event(5)];
	stubAudit(() => json(200, { events, nextBefore: null }));

	renderTab("/admin/audit");
	await screen.findByTestId("audit-row-5");
	const region = screen.getByTestId("audit-new-rows");
	expect(region.getAttribute("role")).toBe("status");
	expect(region.textContent).toBe("");

	await refresh();
	expect(region.textContent).toBe("");

	events = [event(7), event(6), event(5)];
	await refresh();
	await screen.findByTestId("audit-row-7");
	expect(region.textContent).toBe("2 new events");

	await refresh();
	expect(region.textContent).toBe("2 new events");
});

test("an older page is fixed by its cursor and is not refreshed", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetch = stubAudit((url) =>
		url === "/admin/audit"
			? json(200, { events: [event(60)], nextBefore: 60 })
			: json(200, { events: [event(3)], nextBefore: null }),
	);

	renderTab("/admin/audit");

	await screen.findByTestId("audit-row-60");
	fireEvent.click(screen.getByRole("button", { name: "Older audit events" }));
	await screen.findByTestId("audit-row-3");
	expect(auditCalls(fetch)).toEqual(["/admin/audit", "/admin/audit?before=60"]);

	await refresh();
	await refresh();
	expect(auditCalls(fetch)).toEqual(["/admin/audit", "/admin/audit?before=60"]);
});

test("an action reads as words, with its raw name kept for the filter", () => {
	expect(actionName("workspace.quota_updated")).toBe("Workspace quota updated");
	expect(actionName("user.disabled")).toBe("User disabled");
	expect(actionName("")).toBe("");
});

test("a row says whether it came from a session or an API key, with the key's start when known", () => {
	const KEY_ID = "55555555-5555-4555-8555-555555555555";
	const prefixes = new Map([[KEY_ID, "portikus_ab12"]]);
	expect(arrival({ via: "session", apiKeyId: null }, prefixes)?.text).toBe("Session");
	expect(arrival({ via: "api_key", apiKeyId: KEY_ID }, prefixes)?.text).toBe(
		"API key portikus_ab12",
	);
	// A key no longer listed still reads as a key.
	expect(arrival({ via: "api_key", apiKeyId: null }, prefixes)?.text).toBe("API key");
	expect(arrival({ via: "assistant", apiKeyId: null }, prefixes)?.text).toBe(
		"Assistant",
	);
	// Older rows and the worker's record no arrival.
	expect(arrival({ via: null, apiKeyId: null }, prefixes)).toBeNull();
});

test("the Via column shows the key's start for a row made with an API key", async () => {
	const KEY_ID = "55555555-5555-4555-8555-555555555555";
	stubAudit(
		() =>
			json(200, {
				events: [
					event(8, { via: "api_key", apiKeyId: KEY_ID }),
					event(9, { via: "session", apiKeyId: null }),
					event(10, { via: "assistant", apiKeyId: null }),
				],
				nextBefore: null,
			}),
		[
			{
				id: KEY_ID,
				name: "Claude",
				prefix: "portikus_ab12",
				scope: "read",
				periodDays: 30,
				state: "active",
				createdAt: "2026-11-01T10:00:00.000Z",
				expiresAt: null,
				lastUsedAt: null,
				revokedAt: null,
				owner: { id: USER_ID, displayName: "Carol Admin", role: "administrator" },
			},
		],
	);
	renderTab("/admin/audit");
	const keyRow = within(await screen.findByTestId("audit-row-8"));
	await waitFor(() => expect(keyRow.getByText("portikus_ab12")).toBeDefined());
	expect(keyRow.getByText("API key")).toBeDefined();
	expect(
		within(screen.getByTestId("audit-row-9")).getByTestId("audit-via").textContent,
	).toBe("Session");
	expect(
		within(screen.getByTestId("audit-row-10")).getByTestId("audit-via").textContent,
	).toBe("Assistant");
	expect(screen.getByRole("columnheader", { name: /^Via/ })).toBeDefined();
});

test("Download exports the filters now applied, not the page and not unapplied typing", async () => {
	const fetch = stubAudit((url) => {
		if (url === "/me/step-up") {
			return json(200, { needed: false, windowExpiresAt: null, passkey: false });
		}
		if (url === "/admin/audit/export") {
			return new Response('{"id":7}\n', {
				status: 200,
				headers: {
					"content-type": "application/x-ndjson",
					"content-disposition":
						'attachment; filename="portikus-audit-2026-12-08.jsonl"',
				},
			});
		}
		return json(200, { events: [event(7)], nextBefore: 7 });
	});
	URL.createObjectURL = vi.fn(() => "blob:audit");
	URL.revokeObjectURL = vi.fn();
	const saved = vi
		.spyOn(HTMLAnchorElement.prototype, "click")
		.mockImplementation(() => {});

	renderTab("/admin/audit?action=workspace.");
	await screen.findByTestId("audit-row-7");
	// Typing a different filter without applying it does not change what is exported.
	fireEvent.change(screen.getByTestId("audit-filter-action"), {
		target: { value: "user." },
	});
	fireEvent.click(screen.getByTestId("audit-export"));
	const dialog = await screen.findByTestId("audit-export-dialog");
	expect(dialog.textContent).toContain("matches the filters now applied");
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));

	const sent = fetch.mock.calls.find((call) => call[0] === "/admin/audit/export");
	expect(sent?.[1]?.method).toBe("POST");
	expect(JSON.parse(String(sent?.[1]?.body))).toEqual({ action: "workspace." });
	saved.mockRestore();
});
