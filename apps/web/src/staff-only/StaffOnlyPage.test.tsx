import { screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderApp, stubFetch, USER, WORKSPACE } from "../test-utils.js";
import { gatePath, type MeState } from "../useMe.js";

/** The staff-only page and how a student reaches it (SPEC.md sections 5.1 and 24.11). */

afterEach(() => vi.unstubAllGlobals());

const STUDENT = { ...USER, staffOnly: true };

function serve(
	me: () => Record<string, unknown>,
	extra?: (url: string) => Response | null,
) {
	const calls: string[] = [];
	stubFetch((url) => {
		calls.push(url);
		if (url === "/auth/me") return json(200, me());
		const other = extra?.(url);
		if (other) return other;
		if (url === "/workspaces") return json(200, WORKSPACE);
		return json(404, { code: "NOT_FOUND", message: "no" });
	});
	return calls;
}

const as = (user: Record<string, unknown>) =>
	({ status: "authenticated", user: { ...USER, ...user } }) as unknown as MeState;

test("the gate sends a student to /staff-only before every other gate", () => {
	expect(gatePath(as({ staffOnly: true }))).toBe("/staff-only");
	expect(gatePath(as({ staffOnly: false }))).toBeNull();
	// First, as on the server: no password change, statement, factor or closed course comes first.
	expect(
		gatePath(
			as({
				staffOnly: true,
				mustChangePassword: true,
				mustAcceptUse: true,
				postCourse: true,
				secondFactor: "verify",
			}),
		),
	).toBe("/staff-only");
	expect(gatePath({ status: "anonymous" })).toBeNull();
	expect(gatePath({ status: "forbidden" })).toBeNull();
});

test("any page of a student goes to the staff-only page", async () => {
	serve(() => STUDENT);
	const { router } = renderApp(`/workspaces/${WORKSPACE.id}`);
	await waitFor(() => expect(router.state.location.pathname).toBe("/staff-only"));
	expect(
		await screen.findByRole("heading", {
			level: 1,
			name: "Portikus is open to staff only right now",
		}),
	).toBeTruthy();
});

test("it says the work is kept, offers Sign out, and links nowhere", async () => {
	serve(() => STUDENT);
	renderApp("/staff-only");
	const heading = await screen.findByRole("heading", { level: 1 });
	expect(document.activeElement).toBe(heading);
	const page = screen.getByTestId("page-staff-only");
	expect(page.textContent).toContain("Your work is kept");
	expect(page.textContent).toContain("Try again later");
	expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
	// No downloads, no projects and no way into the workspace from here.
	expect(page.querySelectorAll("a[href]")).toHaveLength(0);
	expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
	expect(document.title).toContain("Staff only");
	expect(page.querySelector("form[action='/auth/logout'][method='post']")).toBeTruthy();
});

test("a closed course does not take a staff-only student to the downloads", async () => {
	serve(() => ({ ...STUDENT, postCourse: true }));
	const { router } = renderApp("/course-closed");
	await waitFor(() => expect(router.state.location.pathname).toBe("/staff-only"));
});

test("staff and a student with the site open are sent to the workspace, not held here", async () => {
	serve(() => ({ ...USER, role: "administrator" as const }));
	const { router } = renderApp("/staff-only");
	await waitFor(() => expect(router.state.location.pathname).toBe("/"));
});

test("nobody signed in is sent to sign in", async () => {
	stubFetch(() => json(401, { code: "UNAUTHENTICATED", message: "no" }));
	const { router } = renderApp("/staff-only");
	await waitFor(() => expect(router.state.location.pathname).not.toBe("/staff-only"));
});

test("a STAFF_ONLY answer mid-session reads the session again and moves the student", async () => {
	let on = false;
	const calls = serve(
		() => ({ ...USER, staffOnly: on }),
		(url) => {
			if (url !== "/workspaces") return null;
			// The administrator turned the switch on after the student loaded the page.
			on = true;
			return json(403, {
				code: "STAFF_ONLY",
				message:
					"Portikus is open to staff only right now. Your work is kept. Try again later.",
			});
		},
	);
	const { router } = renderApp("/");
	await waitFor(() => expect(router.state.location.pathname).toBe("/staff-only"));
	// /auth/me was read once at load and again after the refusal.
	expect(calls.filter((url) => url === "/auth/me").length).toBeGreaterThanOrEqual(2);
});
