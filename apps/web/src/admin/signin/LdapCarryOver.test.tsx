import type { AdminSignin } from "@portikus/contracts";
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { LdapCarryOver } from "./LdapCarryOver.js";

/** Carrying LDAP accounts over to a new directory (SPEC.md sections 20.1, 24.13). */

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const LDAP: NonNullable<AdminSignin["current"]> = {
	provider: "ldap",
	entraTenantId: null,
	googleDomains: [],
	oidcIssuer: null,
	clientId: null,
	clientSecretSet: false,
	groupsClaim: "groups",
	groups: { student: "students", instructor: "teachers", admin: "admins" },
	ldapHost: "ad.example.edu",
};

function serve(page: AdminSignin, answer = () => json(200, { accounts: 3 })) {
	const posts: unknown[] = [];
	stubFetch((_url, init) => {
		if (init?.method === "POST") {
			posts.push(JSON.parse(String(init.body)));
			return answer();
		}
		return json(200, page);
	});
	return posts;
}

function fill(host: string, dn: string, same: boolean) {
	fireEvent.change(screen.getByLabelText("New directory server"), {
		target: { value: host },
	});
	fireEvent.change(screen.getByLabelText("New user base DN"), {
		target: { value: dn },
	});
	const box = screen.getByRole("checkbox", { name: "These are the same people" });
	if ((box as HTMLInputElement).checked !== same) fireEvent.click(box);
}

test.each([
	[
		"another provider is in force",
		{ current: { ...LDAP, provider: "oidc" as const }, job: null },
	],
	[
		"a sign-in trial is open",
		{
			current: LDAP,
			job: {
				id: "11111111-2222-4333-8444-555555555555",
				kind: "signin" as const,
				state: "trial" as const,
				code: null,
				requestedAt: null,
				startedAt: new Date().toISOString(),
				finishedAt: null,
				trialEndsAt: new Date(Date.now() + 29 * 60_000).toISOString(),
			},
		},
	],
	["the server was not installed with apt", { current: null, job: null }],
])("hidden while %s", async (_name, page) => {
	serve({ ...page, lastTest: null });
	renderWithQuery(<LdapCarryOver />);
	await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
	await act(async () => {});
	expect(screen.queryByTestId("admin-signin-ldap")).toBeNull();
});

test("the form does not repeat the group's name as a second landmark", async () => {
	serve({ current: LDAP, job: null, lastTest: null });
	renderWithQuery(<LdapCarryOver />);
	await screen.findByTestId("admin-signin-ldap");
	expect(
		screen.getAllByRole("region", { name: "Moving to a new directory?" }),
	).toHaveLength(1);
	expect(screen.queryByRole("form")).toBeNull();
});

test("shown while LDAP is in force, naming the directory in use and the other way out", async () => {
	serve({ current: LDAP, job: null, lastTest: null });
	renderWithQuery(<LdapCarryOver />);
	const group = await screen.findByTestId("admin-signin-ldap");
	expect(
		screen.getByRole("heading", { name: "Moving to a new directory?" }),
	).toBeDefined();
	expect(group.textContent).toContain("In use now: ad.example.edu");
	expect(group.textContent).toContain("Users tab");
});

test("asks for a host, a base DN and the same-people box, focusing the first gap", async () => {
	const posts = serve({ current: LDAP, job: null, lastTest: null });
	renderWithQuery(<LdapCarryOver />);
	fireEvent.click(await screen.findByTestId("ldap-carry-submit"));
	const host = screen.getByLabelText("New directory server");
	await waitFor(() => expect(document.activeElement).toBe(host));
	expect(host.getAttribute("aria-invalid")).toBe("true");
	expect(screen.getByText(/Give the user base DN/)).toBeDefined();

	fill("ldaps://ad2.example.edu", "ou=People,dc=example,dc=edu", false);
	fireEvent.click(screen.getByTestId("ldap-carry-submit"));
	expect(
		await screen.findByText(/Give a host name, optionally with :port/),
	).toBeDefined();
	fill("ad2.example.edu", "ou=People,dc=example,dc=edu", false);
	fireEvent.click(screen.getByTestId("ldap-carry-submit"));
	const box = screen.getByRole("checkbox", { name: "These are the same people" });
	await waitFor(() => expect(document.activeElement).toBe(box));
	const alert = screen.getByRole("alert");
	expect(alert.textContent).toContain("Users tab");
	// A screen reader reads the error when focus lands on the box.
	expect(box.getAttribute("aria-invalid")).toBe("true");
	expect(box.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
	fireEvent.click(box);
	expect(box.getAttribute("aria-invalid")).toBeNull();
	expect(screen.queryByRole("alertdialog")).toBeNull();
	expect(posts).toEqual([]);
});

test("confirmed, it carries the accounts over and says to run setup next", async () => {
	const posts = serve({ current: LDAP, job: null, lastTest: null });
	renderWithQuery(<LdapCarryOver />);
	await screen.findByTestId("admin-signin-ldap");
	fill(" ad2.example.edu:3269 ", "ou=People,dc=example,dc=edu", true);
	fireEvent.click(screen.getByTestId("ldap-carry-submit"));
	const dialog = await screen.findByRole("alertdialog", {
		name: "Carry LDAP accounts over to ad2.example.edu:3269?",
	});
	expect(dialog.textContent).toContain("sudo portikus setup");
	fireEvent.click(within(dialog).getByRole("button", { name: "Carry accounts over" }));
	const done = await screen.findByTestId("ldap-carry-done");
	expect(posts).toEqual([
		{
			host: "ad2.example.edu:3269",
			userBaseDn: "ou=People,dc=example,dc=edu",
			samePeople: true,
		},
	]);
	expect(done.textContent).toContain(
		"3 LDAP accounts now belong to ad2.example.edu:3269",
	);
	expect(done.textContent).toContain("LDAP sign-in is refused until you do");
	await waitFor(() => expect(document.activeElement).toBe(done));
	expect(done.getAttribute("role")).toBe("status");
	expect(done.className).toContain("pk-focus-ring");
	expect(done.className).not.toContain("outline-none");
	expect(
		(screen.getByLabelText("New directory server") as HTMLInputElement).value,
	).toBe("");
});

test("a refusal is shown under the button", async () => {
	serve({ current: LDAP, job: null, lastTest: null }, () =>
		json(400, {
			code: "VALIDATION_FAILED",
			message:
				"That is the directory in force already, so there is nothing to carry over.",
		}),
	);
	renderWithQuery(<LdapCarryOver />);
	await screen.findByTestId("admin-signin-ldap");
	fill("ad.example.edu", "ou=People,dc=example,dc=edu", true);
	fireEvent.click(screen.getByTestId("ldap-carry-submit"));
	const dialog = await screen.findByRole("alertdialog");
	fireEvent.click(within(dialog).getByRole("button", { name: "Carry accounts over" }));
	const error = await screen.findByTestId("ldap-carry-error");
	expect(error.getAttribute("role")).toBe("alert");
	expect(error.textContent).toContain("directory in force");
	expect(screen.queryByTestId("ldap-carry-done")).toBeNull();
});
