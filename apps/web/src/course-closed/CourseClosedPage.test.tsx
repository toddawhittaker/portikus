import type { Project } from "@portikus/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, project, renderApp, stubFetch, USER, WORKSPACE } from "../test-utils.js";
import { gatePath } from "../useMe.js";
import { pendingText, START_POLL_MS, START_TIMEOUT_MS } from "./CourseClosedPage.js";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const POST_COURSE = { ...USER, postCourse: true };
const BASE = `/workspaces/${WORKSPACE.id}`;
const ACTIVE = project({
	id: "44444444-4444-4444-8444-444444444441",
	name: "todo-api",
});
const ARCHIVED = project({
	id: "44444444-4444-4444-8444-444444444442",
	slug: "old-lab",
	name: "old-lab",
	state: "archived",
	archivedAt: "2026-11-01T00:00:00.000Z",
});

/** Serves a post-course student; `state` is what GET /workspaces/:id answers next. */
function serve(options: {
	me?: typeof USER;
	state?: () => string;
	onStart?: () => void;
	check?: () => Response;
	projects?: { active: unknown[]; archived: unknown[] };
}) {
	const calls: string[] = [];
	stubFetch((url, init) => {
		calls.push(`${init?.method ?? "GET"} ${url}`);
		if (url === "/auth/me") return json(200, options.me ?? POST_COURSE);
		if (url === "/workspaces") return json(200, { ...WORKSPACE, state: "stopped" });
		if (url === BASE)
			return json(200, { ...WORKSPACE, state: options.state?.() ?? "running" });
		if (url === `${BASE}/start`) {
			options.onStart?.();
			return json(202, {});
		}
		if (url === `${BASE}/projects?state=active`)
			return json(200, { projects: options.projects?.active ?? [ACTIVE] });
		if (url === `${BASE}/projects?state=archived`)
			return json(200, { projects: options.projects?.archived ?? [ARCHIVED] });
		if (url.includes("/download?path=&check=1"))
			return options.check?.() ?? new Response(null, { status: 204 });
		return json(404, { code: "NOT_FOUND", message: "no" });
	});
	return calls;
}

test("the gate sends a post-course student to /course-closed, after the other gates", () => {
	const me = (user: Partial<typeof USER> & { postCourse: boolean }) =>
		({ status: "authenticated", user: { ...USER, ...user } }) as const;
	expect(gatePath(me({ postCourse: true }))).toBe("/course-closed");
	expect(gatePath(me({ postCourse: false }))).toBeNull();
	// The account gates come first, in the server's order.
	expect(gatePath(me({ postCourse: true, mustAcceptUse: true }))).toBe(
		"/acceptable-use",
	);
	expect(gatePath(me({ postCourse: true, mustChangePassword: true }))).toBe(
		"/change-password",
	);
});

test("any page of a post-course student goes to the download view", async () => {
	serve({});
	const { router } = renderApp(`${BASE}/projects/${ACTIVE.id}`);
	await waitFor(() => expect(router.state.location.pathname).toBe("/course-closed"));
	expect(
		await screen.findByRole("heading", { level: 1, name: "Your course has ended" }),
	).toBeTruthy();
});

test("it lists active and archived projects with a Download for each, and nothing else", async () => {
	serve({});
	renderApp("/course-closed");

	const list = await screen.findByTestId("course-closed-projects");
	const rows = within(list).getAllByRole("listitem");
	expect(rows.map((row) => row.textContent)).toEqual([
		expect.stringContaining("todo-api"),
		expect.stringContaining("old-labArchived"),
	]);
	expect(within(list).getByRole("button", { name: "Download todo-api" })).toBeTruthy();
	expect(within(list).getByRole("button", { name: "Download old-lab" })).toBeTruthy();
	// Downloads and Sign out only: no link into the workspace, terminal or editor.
	expect(screen.queryAllByRole("link")).toEqual([]);
	expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
	expect(document.title).toBe("Course closed, Portikus");
	await waitFor(() =>
		expect(document.activeElement?.textContent).toBe("Your course has ended"),
	);
});

test("with no projects it says so", async () => {
	serve({ projects: { active: [], archived: [] } });
	renderApp("/course-closed");
	expect((await screen.findByTestId("course-closed-empty")).textContent).toBe(
		"You have no projects to download.",
	);
});

test("a stopped workspace is started, polled until running, then the zip downloads", async () => {
	let state = "stopped";
	const clicks: string[] = [];
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		clicks.push(`${this.getAttribute("href")} as ${this.download}`);
	});
	const calls = serve({
		state: () => state,
		onStart: () => {
			state = "starting";
		},
	});
	renderApp("/course-closed");

	fireEvent.click(await screen.findByRole("button", { name: "Download old-lab" }));
	const status = screen.getByTestId("course-closed-status");
	await waitFor(() =>
		expect(status.textContent).toBe(
			"Starting your workspace to download old-lab. This can take a minute.",
		),
	);
	await waitFor(() => expect(calls).toContain(`POST ${BASE}/start`));
	expect(clicks).toEqual([]);

	state = "running";
	await waitFor(
		() =>
			expect(clicks).toEqual([
				`${BASE}/projects/${ARCHIVED.id}/download as old-lab.zip`,
			]),
		{ timeout: 5000 },
	);
	await waitFor(() =>
		expect(status.textContent).toBe("The download of old-lab has started."),
	);
	expect(calls.filter((call) => call === `POST ${BASE}/start`)).toHaveLength(1);
}, 15_000);

test("a running workspace downloads at once, without a start", async () => {
	const clicks: string[] = [];
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		clicks.push(this.download);
	});
	const calls = serve({ state: () => "running" });
	renderApp("/course-closed");

	await waitFor(() => expect(calls).toContain(`GET ${BASE}`));
	fireEvent.click(await screen.findByRole("button", { name: "Download todo-api" }));
	await waitFor(() => expect(clicks).toEqual(["todo-api.zip"]));
	expect(calls).not.toContain(`POST ${BASE}/start`);
});

test("a workspace that fails to start says so", async () => {
	let state = "stopped";
	serve({
		state: () => state,
		onStart: () => {
			state = "error";
		},
	});
	renderApp("/course-closed");

	fireEvent.click(await screen.findByRole("button", { name: "Download todo-api" }));
	expect((await screen.findByTestId("course-closed-error")).textContent).toContain(
		"Your workspace could not start",
	);
	expect(screen.getByTestId("course-closed-status").textContent).toBe("");
});

test("a refused download explains itself", async () => {
	serve({
		check: () => json(413, { code: "FILE_TOO_LARGE", message: "too big" }),
	});
	renderApp("/course-closed");

	fireEvent.click(await screen.findByRole("button", { name: "Download todo-api" }));
	expect((await screen.findByTestId("course-closed-error")).textContent).toContain(
		"Downloads are limited to",
	);
});

test("once the course reopens, the page goes back to the workspace", async () => {
	serve({ me: USER });
	const { router } = renderApp("/course-closed");
	await waitFor(() =>
		expect(router.state.location.pathname).not.toBe("/course-closed"),
	);
});

test("the status line names the project in both phases", () => {
	const one = project({ name: "lab-1" }) as Project;
	expect(pendingText(null)).toBe("");
	expect(pendingText({ project: one, phase: "starting" })).toContain(
		"Starting your workspace",
	);
	expect(pendingText({ project: one, phase: "downloading" })).toBe(
		"Preparing lab-1. Your browser saves the zip file when it is ready.",
	);
});

test("the project lists wait for the workspace id, so no request names an empty one", async () => {
	const calls = serve({});
	renderApp("/course-closed");
	await screen.findByTestId("course-closed-projects");
	expect(calls.filter((call) => call.includes("/workspaces//"))).toEqual([]);
	expect(screen.queryByRole("alert")).toBeNull();
});

test("a workspace last seen in error is started before any failure is judged", async () => {
	let state = "error";
	const clicks: string[] = [];
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		clicks.push(this.download);
	});
	const calls = serve({
		state: () => state,
		onStart: () => {
			state = "starting";
		},
	});
	renderApp("/course-closed");
	// The cached read says error, with the workspace asked to run.
	await waitFor(() => expect(calls).toContain(`GET ${BASE}`));

	fireEvent.click(await screen.findByRole("button", { name: "Download todo-api" }));
	await waitFor(() => expect(calls).toContain(`POST ${BASE}/start`));
	expect(screen.queryByTestId("course-closed-error")).toBeNull();
	state = "running";
	await waitFor(() => expect(clicks).toEqual(["todo-api.zip"]), { timeout: 5000 });
	expect(screen.queryByTestId("course-closed-error")).toBeNull();
}, 15_000);

test("a workspace that never comes up gives up after the deadline and stops polling", async () => {
	const calls = serve({ state: () => "starting" });
	renderApp("/course-closed");

	fireEvent.click(await screen.findByRole("button", { name: "Download todo-api" }));
	await waitFor(() => expect(calls).toContain(`GET ${BASE}`));
	const now = Date.now();
	vi.spyOn(Date, "now").mockReturnValue(now + START_TIMEOUT_MS + 1);
	expect(
		(await screen.findByTestId("course-closed-error", undefined, { timeout: 5000 }))
			.textContent,
	).toContain("Your workspace could not start");
	expect(screen.getByTestId("course-closed-status").textContent).toBe("");
	const polls = calls.filter((call) => call === `GET ${BASE}`).length;
	await new Promise((resolve) => setTimeout(resolve, START_POLL_MS + 500));
	expect(calls.filter((call) => call === `GET ${BASE}`).length).toBe(polls);
}, 15_000);

test("while one download runs, the other Download buttons are unavailable", async () => {
	serve({ state: () => "starting" });
	renderApp("/course-closed");

	fireEvent.click(await screen.findByRole("button", { name: "Download todo-api" }));
	const other = screen.getByRole("button", { name: "Download old-lab" });
	await waitFor(() => expect(other.getAttribute("aria-disabled")).toBe("true"));
	expect(
		screen.getByRole("button", { name: "Download todo-api" }).getAttribute("aria-busy"),
	).toBe("true");
});
