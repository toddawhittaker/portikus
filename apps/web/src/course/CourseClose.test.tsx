import type { CourseMembersResponse } from "@portikus/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderApp, stubFetch, USER } from "../test-utils.js";

afterEach(() => vi.unstubAllGlobals());

const COURSE = {
	id: "55555555-5555-4555-8555-555555555555",
	title: "CS 101 Intro to Programming",
	platformName: "canvas",
	closedAt: null as string | null,
};
const CLOSED_AT = "2026-12-05T17:00:00.000Z";
const NO_ROSTER = { available: false, syncedAt: null, result: null };

/** Serves the Course page; close and reopen answer with the new state. */
function serve(closedAt: string | null, answer?: () => Response) {
	let current = closedAt;
	const calls: string[] = [];
	stubFetch((url, init) => {
		if (url === "/auth/me") return json(200, USER);
		if (url === `/courses/${COURSE.id}/members`) {
			const body: CourseMembersResponse = {
				course: { ...COURSE, closedAt: current },
				roster: NO_ROSTER,
				members: [],
			};
			return json(200, body);
		}
		if (
			url === `/courses/${COURSE.id}/close` ||
			url === `/courses/${COURSE.id}/reopen`
		) {
			calls.push(`${init?.method} ${url}`);
			const failed = answer?.();
			if (failed) return failed;
			current = url.endsWith("/close") ? CLOSED_AT : null;
			return json(200, { id: COURSE.id, closedAt: current });
		}
		return json(404, { code: "NOT_FOUND", message: "no" });
	});
	return calls;
}

test("an open course offers Close course, which asks first and says what closing does", async () => {
	const calls = serve(null);
	renderApp(`/course/${COURSE.id}`);

	expect(screen.queryByTestId("course-closed-badge")).toBeNull();
	fireEvent.click(await screen.findByRole("button", { name: "Close course" }));
	const dialog = await screen.findByTestId("dialog-close-course");
	expect(dialog.textContent).toContain(`Close ${COURSE.title}?`);
	for (const said of [
		"only downloads their projects",
		"the daily roster sync",
		"live help sessions in this course, which end now",
		"new shares to this course's instructors",
		"instructors' access, roster, history and existing shares",
	]) {
		expect(dialog.textContent).toContain(said);
	}

	// Cancel sends nothing.
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(screen.queryByTestId("dialog-close-course")).toBeNull());
	expect(calls).toEqual([]);

	fireEvent.click(screen.getByRole("button", { name: "Close course" }));
	fireEvent.click(
		within(await screen.findByTestId("dialog-close-course")).getByRole("button", {
			name: "Close course",
		}),
	);
	await waitFor(() => expect(screen.queryByTestId("dialog-close-course")).toBeNull());
	expect(calls).toEqual([`POST /courses/${COURSE.id}/close`]);
	expect((await screen.findByTestId("course-closed-badge")).textContent).toBe("Closed");
	const note = screen.getByTestId("course-closed-note");
	expect(note.querySelector("time")?.getAttribute("datetime")).toBe(CLOSED_AT);
	expect(screen.getByRole("button", { name: "Reopen course" })).toBeTruthy();
	// Said in the page's status region, for those who cannot see the badge appear.
	expect(screen.getByTestId("course-removed").textContent).toBe(
		`Closed ${COURSE.title}`,
	);
});

test("a closed course shows the badge and reopens after a confirm", async () => {
	const calls = serve(CLOSED_AT);
	renderApp(`/course/${COURSE.id}`);

	expect((await screen.findByTestId("course-closed-badge")).textContent).toBe("Closed");
	fireEvent.click(screen.getByRole("button", { name: "Reopen course" }));
	const dialog = await screen.findByTestId("dialog-reopen-course");
	expect(dialog.textContent).toContain(`Reopen ${COURSE.title}?`);
	expect(dialog.textContent).toContain("full workspace back");
	fireEvent.click(within(dialog).getByRole("button", { name: "Reopen course" }));

	await waitFor(() => expect(screen.queryByTestId("course-closed-badge")).toBeNull());
	expect(calls).toEqual([`POST /courses/${COURSE.id}/reopen`]);
	expect(screen.queryByTestId("course-closed-note")).toBeNull();
	expect(screen.getByRole("button", { name: "Close course" })).toBeTruthy();
	expect(screen.getByTestId("course-removed").textContent).toBe(
		`Reopened ${COURSE.title}`,
	);
});

test("a refused close stays open and says why in the dialog", async () => {
	serve(null, () =>
		json(403, { code: "FORBIDDEN", message: "Only its instructors can." }),
	);
	renderApp(`/course/${COURSE.id}`);

	fireEvent.click(await screen.findByRole("button", { name: "Close course" }));
	const dialog = await screen.findByTestId("dialog-close-course");
	fireEvent.click(within(dialog).getByRole("button", { name: "Close course" }));
	expect((await within(dialog).findByRole("alert")).textContent).toBe(
		"Only its instructors can.",
	);
	expect(screen.queryByTestId("course-closed-badge")).toBeNull();
});
