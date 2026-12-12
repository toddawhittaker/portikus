import { ToastProvider } from "@portikus/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../api/queryClient.js";
import { setSessionEndedHandler } from "../../api/sessionEnded.js";
import { json, renderApp, stubFetch } from "../../test-utils.js";
import { AccountMenu, accountMenuGroups, removeApplies } from "./AccountMenu.js";
import { bulkApplies } from "./BulkActions.js";
import {
	ADMIN_ME,
	account,
	isUsersList,
	listed,
	NONE,
	usersBody,
} from "./test-rows.js";

/** Remove for a single sign-on or LDAP account on the Users tab (SPEC.md sections 20.1, 24.13). */

afterEach(() => vi.unstubAllGlobals());

const LEE = listed(1, "Lee Directory", { upstream: "active" });
const RAE = listed(2, "Rae Removed", {
	upstream: "removed",
	disabledAt: "2026-09-01T00:00:00.000Z",
	markers: { ...NONE, disabled: true },
});
const PAT = listed(3, "Pat Password", { dexLocal: true });
const ME = listed(9, "Carol Admin", {
	role: "administrator",
	providerRole: "administrator",
	upstream: "active",
});

test("Remove applies to someone else's active single sign-on or LDAP account only", () => {
	expect(removeApplies(LEE, "me")).toBe(true);
	expect(removeApplies(LEE, LEE.id)).toBe(false);
	expect(removeApplies(RAE, "me")).toBe(false);
	expect(removeApplies(PAT, "me")).toBe(false);
	expect(removeApplies(account("Course", null), "me")).toBe(false);
});

test("a removed account is never offered Enable, a disabled one still is", () => {
	expect(bulkApplies("enable", RAE, "me")).toBe(false);
	expect(accountMenuGroups(RAE, "me").confirm.flat()).not.toContain("enable");
	const disabled = { ...LEE, disabledAt: RAE.disabledAt };
	expect(bulkApplies("enable", disabled, "me")).toBe(true);
});

/** Answers the list; the remove POST answers `answer`, and lands in `writes`. */
function stubRemove(answer: () => Response) {
	const writes: string[] = [];
	stubFetch((url, init) => {
		if (url === "/auth/me") return json(200, ADMIN_ME);
		if (isUsersList(url)) return usersBody(url, [LEE, RAE, PAT, ME]);
		if (url === "/admin/settings") {
			return json(200, { shutdownGraceSeconds: 600, logLevel: null, updatedAt: null });
		}
		if (init?.method === "POST") {
			writes.push(url);
			return answer();
		}
		throw new Error(`unexpected request: ${url}`);
	});
	return writes;
}

async function openMenu(user: { id: string; displayName: string }) {
	renderApp("/admin");
	fireEvent.keyDown(await screen.findByTestId(`account-menu-${user.id}`), {
		key: "Enter",
	});
	return screen.findByRole("menu", { name: `Actions for ${user.displayName}` });
}

test("the menu ends with Remove user…, which is typed by name before it posts", async () => {
	const writes = stubRemove(() =>
		json(200, { ...LEE, upstream: "removed", disabledAt: "2026-12-08T00:00:00.000Z" }),
	);
	const menu = await openMenu(LEE);
	const items = within(menu).getAllByRole("menuitem");
	expect(items.at(-1)?.textContent).toBe("Remove user…");
	fireEvent.click(within(menu).getByText("Remove user…"));

	const dialog = await screen.findByRole("alertdialog", {
		name: "Remove Lee Directory?",
	});
	expect(dialog.textContent).toContain("cannot be enabled again");
	expect(dialog.textContent).toContain("workspace stays");
	expect(dialog.textContent).toContain("Sign-in tab");
	const confirm = within(dialog).getByRole("button", { name: "Remove" });
	fireEvent.click(confirm);
	expect(writes).toEqual([]);

	fireEvent.change(within(dialog).getByLabelText(/Type Lee Directory to confirm/), {
		target: { value: "Lee Directory" },
	});
	fireEvent.click(confirm);
	await waitFor(() => expect(writes).toEqual([`/admin/users/${LEE.id}/remove`]));
	expect(await screen.findByText("Lee Directory removed")).toBeDefined();
	await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
});

test("a refusal stays in the dialog, which can be cancelled", async () => {
	stubRemove(() =>
		json(400, {
			code: "VALIDATION_FAILED",
			message: "At least one other enabled administrator must remain.",
		}),
	);
	const menu = await openMenu(LEE);
	fireEvent.click(within(menu).getByText("Remove user…"));
	const dialog = await screen.findByRole("alertdialog");
	fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
		target: { value: "Lee Directory" },
	});
	fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
	const error = await within(dialog).findByTestId("sso-remove-error");
	expect(error.getAttribute("role")).toBe("alert");
	expect(error.textContent).toContain("other enabled administrator");
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
});

test("a removed account's menu offers neither Remove nor Enable, a password account no Remove", async () => {
	stubRemove(() => json(500, null));
	const removed = await openMenu(RAE);
	const names = (menu: HTMLElement) =>
		within(menu)
			.getAllByRole("menuitem")
			.map((item) => item.textContent);
	expect(names(removed)).not.toContain("Remove user…");
	expect(names(removed)).not.toContain("Enable account…");
	fireEvent.keyDown(removed, { key: "Escape" });
	await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
	fireEvent.keyDown(screen.getByTestId(`account-menu-${PAT.id}`), { key: "Enter" });
	const password = await screen.findByRole("menu", {
		name: "Actions for Pat Password",
	});
	expect(names(password)).not.toContain("Remove user…");
	// Carol is signed in, has no workspace, and her own account offers nothing.
	expect(screen.queryByTestId(`account-menu-${ME.id}`)).toBeNull();
});

test("the dialog stays open while the account turns removed under it, and the menu goes after it closes", async () => {
	setSessionEndedHandler(() => {});
	// A staff account without a workspace: Remove is the last action it offers.
	const staff = listed(1, "Lee Staff", {
		role: "instructor",
		providerRole: "instructor",
		upstream: "active",
	});
	const client = createQueryClient();
	const tree = (user: typeof staff) => (
		<QueryClientProvider client={client}>
			<ToastProvider>
				<AccountMenu user={user} currentUserId="me" onConfirm={() => {}} />
			</ToastProvider>
		</QueryClientProvider>
	);
	const view = render(tree(staff));
	fireEvent.keyDown(screen.getByTestId(`account-menu-${staff.id}`), { key: "Enter" });
	const menu = await screen.findByRole("menu", { name: "Actions for Lee Staff" });
	fireEvent.click(within(menu).getByText("Remove user…"));
	await screen.findByRole("alertdialog", { name: "Remove Lee Staff?" });

	// The list refetches as removed, and no action is left: the dialog must not unmount.
	view.rerender(
		tree({ ...staff, upstream: "removed", disabledAt: "2026-12-08T00:00:00.000Z" }),
	);
	const dialog = screen.getByRole("alertdialog", { name: "Remove Lee Staff?" });
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
	expect(screen.queryByTestId(`account-menu-${staff.id}`)).toBeNull();
});
