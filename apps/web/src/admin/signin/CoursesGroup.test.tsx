import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { CoursesGroup } from "./CoursesGroup.js";

afterEach(() => vi.unstubAllGlobals());

const CS101 = {
	id: "55555555-5555-4555-8555-555555555555",
	title: "CS 101 Intro to Programming",
	platformName: "canvas",
	profile: "agentic",
	closedAt: null,
};
const CS240 = {
	id: "66666666-6666-4666-8666-666666666666",
	title: "CS 240 Data Structures",
	platformName: "moodle",
	profile: "traditional",
	closedAt: null,
};

test("each course is a row with its platform and a profile choice that names the course", async () => {
	stubFetch(() => json(200, [CS101, CS240]));
	renderWithQuery(<CoursesGroup />);

	const rows = await screen.findAllByTestId("courses-row");
	expect(rows).toHaveLength(2);
	expect(within(rows[0] as HTMLElement).getByText("canvas")).toBeTruthy();
	const first = screen.getByRole("combobox", { name: `Profile for ${CS101.title}` });
	expect(first.textContent).toContain("Agentic");
	const second = screen.getByRole("combobox", { name: `Profile for ${CS240.title}` });
	expect(second.textContent).toContain("Traditional");
	// The group says what Traditional hides and that it never blocks.
	const group = screen.getByRole("region", { name: "Courses" });
	expect(group.textContent).toContain("never blocks anything");
});

test("choosing a profile sends it for that course and says so", async () => {
	const puts: { url: string; body: unknown }[] = [];
	stubFetch((url, init) => {
		if (init?.method === "PUT") {
			const body = JSON.parse(String(init.body));
			puts.push({ url, body });
			return json(200, { id: CS101.id, profile: body.profile });
		}
		return json(200, [CS101, CS240]);
	});
	renderWithQuery(<CoursesGroup />);

	fireEvent.click(
		await screen.findByRole("combobox", { name: `Profile for ${CS101.title}` }),
	);
	fireEvent.click(await screen.findByRole("option", { name: "Traditional" }));

	await waitFor(() =>
		expect(puts).toEqual([
			{
				url: `/admin/courses/${CS101.id}/profile`,
				body: { profile: "traditional" },
			},
		]),
	);
	expect(await screen.findByText(`${CS101.title} is now Traditional`)).toBeTruthy();
	await waitFor(() =>
		expect(
			screen.getByRole("combobox", { name: `Profile for ${CS101.title}` }).textContent,
		).toContain("Traditional"),
	);
});

test("the choice stays focusable and is marked unavailable while it saves", async () => {
	let finish: (() => void) | undefined;
	stubFetch(async (_url, init) => {
		if (init?.method === "PUT") {
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
			return json(200, { id: CS101.id, profile: "traditional" });
		}
		return json(200, [CS101]);
	});
	renderWithQuery(<CoursesGroup />);

	const select = await screen.findByRole("combobox", {
		name: `Profile for ${CS101.title}`,
	});
	select.focus();
	fireEvent.click(select);
	fireEvent.click(await screen.findByRole("option", { name: "Traditional" }));

	await waitFor(() => expect(select.getAttribute("aria-disabled")).toBe("true"));
	expect((select as HTMLButtonElement).disabled).toBe(false);
	await waitFor(() => expect(document.activeElement).toBe(select));
	finish?.();
	await waitFor(() => expect(select.getAttribute("aria-disabled")).toBeNull());
	expect(document.activeElement).toBe(select);
});

test("a refused change says why and keeps the old profile", async () => {
	stubFetch((_url, init) =>
		init?.method === "PUT"
			? json(500, { code: "INTERNAL", message: "The profile could not be saved." })
			: json(200, [CS101]),
	);
	renderWithQuery(<CoursesGroup />);

	fireEvent.click(
		await screen.findByRole("combobox", { name: `Profile for ${CS101.title}` }),
	);
	fireEvent.click(await screen.findByRole("option", { name: "Traditional" }));

	expect(await screen.findByText("Profile not saved")).toBeTruthy();
	expect(await screen.findByText("The profile could not be saved.")).toBeTruthy();
	expect(
		screen.getByRole("combobox", { name: `Profile for ${CS101.title}` }).textContent,
	).toContain("Agentic");
});

test("with no courses the group says how one appears", async () => {
	stubFetch(() => json(200, []));
	renderWithQuery(<CoursesGroup />);

	expect((await screen.findByTestId("courses-empty")).textContent).toContain(
		"after someone opens Portikus from it",
	);
	expect(screen.queryByTestId("courses-list")).toBeNull();
});

test("a failed load shows the server's message", async () => {
	stubFetch(() => json(500, { code: "INTERNAL", message: "Courses are down." }));
	renderWithQuery(<CoursesGroup />);

	expect((await screen.findByTestId("courses-error")).textContent).toBe(
		"Courses are down.",
	);
});

const CLOSED_AT = "2026-12-05T17:00:00.000Z";
const SAM = {
	userId: "77777777-7777-4777-8777-777777777777",
	displayName: "Sam Student",
	removedAt: "2026-12-01T09:00:00.000Z",
};

/** Serves the admin course list, close and reopen, and one course's removals. */
function serveAdmin(courses: unknown[]) {
	let list = courses as { id: string; closedAt: string | null }[];
	let removals = [SAM];
	const calls: string[] = [];
	stubFetch((url, init) => {
		if (init?.method === "POST") calls.push(`POST ${url}`);
		if (url === "/admin/courses") return json(200, list);
		const close = /^\/admin\/courses\/([^/]+)\/(close|reopen)$/.exec(url);
		if (close) {
			const closedAt = close[2] === "close" ? CLOSED_AT : null;
			list = list.map((course) =>
				course.id === close[1] ? { ...course, closedAt } : course,
			);
			return json(200, { id: close[1], closedAt });
		}
		if (url === `/admin/courses/${CS101.id}/removals`) return json(200, removals);
		if (url === `/admin/courses/${CS101.id}/members/${SAM.userId}/lift`) {
			removals = [];
			return json(200, {});
		}
		return json(404, { code: "NOT_FOUND", message: "no" });
	});
	return calls;
}

test("a closed course says so, with when, and offers Reopen", async () => {
	serveAdmin([{ ...CS101, closedAt: CLOSED_AT }, CS240]);
	renderWithQuery(<CoursesGroup />);

	const [first, second] = (await screen.findAllByTestId(
		"courses-row",
	)) as HTMLElement[];
	const closed = within(first as HTMLElement).getByTestId("courses-row-closed");
	expect(closed.textContent).toContain("Closed");
	expect(closed.querySelector("time")?.getAttribute("datetime")).toBe(CLOSED_AT);
	expect(
		within(first as HTMLElement).getByRole("button", { name: `Reopen ${CS101.title}` }),
	).toBeTruthy();
	expect(within(second as HTMLElement).queryByTestId("courses-row-closed")).toBeNull();
	expect(
		within(second as HTMLElement).getByRole("button", { name: `Close ${CS240.title}` }),
	).toBeTruthy();
});

test("Close asks first, then closes that course and says so", async () => {
	const calls = serveAdmin([CS101, CS240]);
	renderWithQuery(<CoursesGroup />);

	fireEvent.click(await screen.findByRole("button", { name: `Close ${CS240.title}` }));
	const dialog = await screen.findByTestId("dialog-close-course");
	expect(dialog.textContent).toContain(`Close ${CS240.title}?`);
	fireEvent.click(within(dialog).getByRole("button", { name: "Close course" }));

	await waitFor(() => expect(calls).toEqual([`POST /admin/courses/${CS240.id}/close`]));
	expect(await screen.findByText(`${CS240.title} is closed`)).toBeTruthy();
	expect(
		await screen.findByRole("button", { name: `Reopen ${CS240.title}` }),
	).toBeTruthy();
});

test("Reopen asks first, then reopens the course", async () => {
	const calls = serveAdmin([{ ...CS101, closedAt: CLOSED_AT }]);
	renderWithQuery(<CoursesGroup />);

	fireEvent.click(await screen.findByRole("button", { name: `Reopen ${CS101.title}` }));
	fireEvent.click(
		within(await screen.findByTestId("dialog-reopen-course")).getByRole("button", {
			name: "Reopen course",
		}),
	);
	await waitFor(() =>
		expect(calls).toEqual([`POST /admin/courses/${CS101.id}/reopen`]),
	);
	await waitFor(() => expect(screen.queryByTestId("courses-row-closed")).toBeNull());
});

test("the removed students list loads when opened, and Lift asks first", async () => {
	const calls = serveAdmin([CS101]);
	renderWithQuery(<CoursesGroup />);

	const details = (await screen.findByTestId("course-removals")) as HTMLDetailsElement;
	details.open = true;
	fireEvent(details, new Event("toggle"));
	expect(await within(details).findByText("Sam Student")).toBeTruthy();
	expect(details.querySelector("time")?.getAttribute("datetime")).toBe(SAM.removedAt);

	fireEvent.click(
		within(details).getByRole("button", { name: "Lift removal of Sam Student" }),
	);
	const dialog = await screen.findByTestId("dialog-lift-removal");
	expect(dialog.textContent).toContain(
		`Lift the removal of Sam Student from ${CS101.title}?`,
	);
	fireEvent.click(within(dialog).getByRole("button", { name: "Lift removal" }));

	await waitFor(() =>
		expect(calls).toEqual([
			`POST /admin/courses/${CS101.id}/members/${SAM.userId}/lift`,
		]),
	);
	expect(
		await within(details).findByText("Nobody is removed from this course."),
	).toBeTruthy();
});
