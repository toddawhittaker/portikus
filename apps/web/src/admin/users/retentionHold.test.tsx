import type { AdminUser } from "@portikus/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, stubFetch } from "../../test-utils.js";
import { holdApplies, holdMenuText } from "./retentionHold.js";
import {
	ADMIN_ME,
	account,
	isUsersList,
	openTable,
	ROWS,
	usersBody,
	uuid,
} from "./test-rows.js";

afterEach(() => vi.unstubAllGlobals());

test("only a student, or an account still carrying a hold, is offered the hold", () => {
	expect(holdApplies(account("Ann", null))).toBe(true);
	expect(holdApplies(account("Ann", null, { role: "instructor" }))).toBe(false);
	expect(holdApplies(account("Ann", null, { role: "administrator" }))).toBe(false);
	// Promoted after the hold was set: it can still be released.
	expect(
		holdApplies(account("Ann", null, { role: "instructor", retentionHold: true })),
	).toBe(true);
	expect(holdMenuText(false)).toBe("Hold student data");
	expect(holdMenuText(true)).toBe("Release data hold");
});

/** The Users list, with Alice's hold kept server-side; PUTs land in `puts`, or answer `refuse`. */
function stubHolds(refuse?: string) {
	const rows: AdminUser[] = ROWS.map((row) => ({ ...row }));
	const puts: { url: string; body: unknown }[] = [];
	stubFetch((url, init) => {
		if (url === "/auth/me") return json(200, ADMIN_ME);
		if (isUsersList(url)) return usersBody(url, rows, false);
		if (url === "/admin/settings") {
			return json(200, { shutdownGraceSeconds: 600, logLevel: null, updatedAt: null });
		}
		const hold = url.match(/^\/admin\/users\/([^/]+)\/retention-hold$/);
		if (hold && init?.method === "PUT") {
			const body = JSON.parse(String(init.body)) as { hold: boolean };
			puts.push({ url, body });
			if (refuse) return json(400, { code: "VALIDATION_FAILED", message: refuse });
			const row = rows.find((item) => item.id === hold[1]);
			if (!row) throw new Error(`no row ${hold[1]}`);
			row.retentionHold = body.hold;
			return json(200, row);
		}
		throw new Error(`unexpected request: ${url}`);
	});
	return puts;
}

function openMenu(userId: string) {
	fireEvent.keyDown(screen.getByTestId(`account-menu-${userId}`), { key: "Enter" });
}

test("a student's menu holds their data, the row shows it, and the menu then releases it", async () => {
	const puts = stubHolds();
	await openTable();
	expect(screen.queryByTestId(`account-hold-${uuid(1)}`)).toBeNull();

	openMenu(uuid(1));
	const item = await screen.findByTestId("account-menu-retention-hold");
	expect(item.textContent).toBe("Hold student data");
	fireEvent.click(item);
	await waitFor(() =>
		expect(puts).toEqual([
			{ url: `/admin/users/${uuid(1)}/retention-hold`, body: { hold: true } },
		]),
	);
	expect(await screen.findByText("Alice Example's data is held")).toBeDefined();
	const tag = await screen.findByTestId(`account-hold-${uuid(1)}`);
	expect(tag.textContent).toBe("Data held");

	openMenu(uuid(1));
	const release = await screen.findByTestId("account-menu-retention-hold");
	expect(release.textContent).toBe("Release data hold");
	fireEvent.click(release);
	await waitFor(() => expect(puts[1]?.body).toEqual({ hold: false }));
	expect(
		await screen.findByText("Released the hold on Alice Example's data"),
	).toBeDefined();
	await waitFor(() =>
		expect(screen.queryByTestId(`account-hold-${uuid(1)}`)).toBeNull(),
	);
});

test("a refused hold says why and leaves the row as it was", async () => {
	stubHolds("Only a student's data can be held.");
	await openTable();
	openMenu(uuid(1));
	fireEvent.click(await screen.findByTestId("account-menu-retention-hold"));
	const toast = await screen.findByText("Could not hold the data");
	expect(toast).toBeDefined();
	expect(screen.getByText("Only a student's data can be held.")).toBeDefined();
	expect(screen.queryByTestId(`account-hold-${uuid(1)}`)).toBeNull();
});

test("an administrator's menu has no hold", async () => {
	stubHolds();
	await openTable();
	// Gina Granted is a disabled administrator: her menu offers Enable only.
	openMenu(uuid(4));
	const menu = await screen.findByRole("menu", { name: "Actions for Gina Granted" });
	expect(within(menu).queryByTestId("account-menu-retention-hold")).toBeNull();
});
