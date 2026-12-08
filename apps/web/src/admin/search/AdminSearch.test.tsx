import { Dialog, DialogRoot } from "@portikus/ui";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
	useParams,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AdminSearch, isEditable } from "./AdminSearch.js";

afterEach(() => vi.restoreAllMocks());

/** A page with the search and, where the tab would be, the headings the index points at. */
function renderSearch(
	rootShell = false,
	placement: "header" | "rail" = "header",
	ldap = false,
) {
	const root = createRootRoute({
		component: () => (
			<>
				<AdminSearch
					tab="users"
					rootShell={rootShell}
					ldap={ldap}
					placement={placement}
				/>
				{/* The page's own content, where `/` is the shortcut, and what is outside it. */}
				<div data-admin-scope="">
					<input aria-label="A text field" />
					<textarea aria-label="A text area" />
					<input type="checkbox" aria-label="A checkbox" />
				</div>
				<button type="button">Outside the page</button>
				<Outlet />
			</>
		),
	});
	const tab = createRoute({
		getParentRoute: () => root,
		path: "/admin/$tab",
		component: function Tab() {
			// Each tab draws its own heading, as the real tabs do.
			const { tab: shown } = useParams({ strict: false });
			return (
				<main data-admin-scope="">
					<h2 key={shown} data-admin-heading tabIndex={-1}>
						A tab
					</h2>
					<h3 id="settings-mail" tabIndex={-1}>
						Email and alerts
					</h3>
					<h3 id="settings-stop" tabIndex={-1}>
						When workspaces stop
					</h3>
				</main>
			);
		},
	});
	const router = createRouter({
		routeTree: root.addChildren([tab]),
		history: createMemoryHistory({ initialEntries: ["/admin/users"] }),
	});
	// biome-ignore lint/suspicious/noExplicitAny: the test router is not the registered one
	render(<RouterProvider router={router as any} />);
	return router;
}

/** Types `text` into the box in one go, as a paste or a fast typist would. */
function type(input: HTMLElement, text: string): void {
	input.focus();
	fireEvent.change(input, { target: { value: text } });
}

function press(key: string, target: Element = document.activeElement ?? document.body) {
	return fireEvent.keyDown(target, { key });
}

async function box(): Promise<HTMLInputElement> {
	return (await screen.findByRole("combobox", {
		name: "Search settings",
	})) as HTMLInputElement;
}

test("the box is a combobox with its list closed until something is typed", async () => {
	renderSearch();
	const input = await box();
	expect(input.getAttribute("aria-expanded")).toBe("false");
	expect(input.getAttribute("aria-autocomplete")).toBe("list");
	expect(input.getAttribute("aria-keyshortcuts")).toBe("/");
	expect(screen.queryByRole("listbox")).toBeNull();
	expect(document.querySelector("search")).not.toBeNull();
});

test("the box says where it sits, in the header or on a phone's rail", async () => {
	renderSearch(false, "rail");
	await box();
	expect(document.querySelector("search")?.getAttribute("data-placement")).toBe("rail");
});

test("typing opens a listbox, names the first option and says how many matched", async () => {
	renderSearch();
	const input = await box();
	input.focus();
	type(input, "mail");

	const list = screen.getByRole("listbox");
	expect(input.getAttribute("aria-expanded")).toBe("true");
	expect(input.getAttribute("aria-controls")).toBe(list.id);
	const options = within(list).getAllByRole("option");
	expect(options[0]?.textContent).toContain("Email and alerts");
	expect(options[0]?.getAttribute("aria-selected")).toBe("true");
	expect(input.getAttribute("aria-activedescendant")).toBe(options[0]?.id);
	expect(screen.getByRole("status").textContent).toBe(
		options.length === 1 ? "1 result" : `${options.length} results`,
	);
	// Focus never leaves the input.
	expect(document.activeElement).toBe(input);
});

test("the arrow keys move through the options and wrap", async () => {
	renderSearch();
	const input = await box();
	input.focus();
	type(input, "settings");
	const options = screen.getAllByRole("option");
	expect(options.length).toBeGreaterThan(2);

	press("ArrowDown");
	expect(input.getAttribute("aria-activedescendant")).toBe(options[1]?.id);
	expect(options[1]?.getAttribute("aria-selected")).toBe("true");
	expect(options[0]?.getAttribute("aria-selected")).toBe("false");
	press("ArrowUp");
	press("ArrowUp");
	expect(input.getAttribute("aria-activedescendant")).toBe(options.at(-1)?.id);
	press("ArrowDown");
	expect(input.getAttribute("aria-activedescendant")).toBe(options[0]?.id);
});

test("no match is announced, and there is no listbox to point at", async () => {
	renderSearch();
	const input = await box();
	type(input, "zxqv");

	expect(screen.queryByRole("listbox")).toBeNull();
	expect(input.getAttribute("aria-expanded")).toBe("false");
	expect(input.getAttribute("aria-activedescendant")).toBeNull();
	expect(screen.getByRole("status").textContent).toBe("No results");
	expect(screen.getByTestId("admin-search-none").textContent).toContain("zxqv");
});

test("one result is announced in the singular", async () => {
	renderSearch();
	type(await box(), "end every session");
	expect(screen.getByRole("status").textContent).toBe("1 result");
});

test("Enter opens the chosen tab and section and puts focus on it", async () => {
	const router = renderSearch();
	const input = await box();
	type(input, "smtp");
	press("Enter");

	await waitFor(() => expect(document.activeElement?.id).toBe("settings-mail"));
	expect(router.state.location.pathname).toBe("/admin/settings");
	expect(router.state.location.hash).toBe("settings-mail");
	// The box is empty and closed again.
	expect(input.value).toBe("");
	expect(screen.queryByRole("listbox")).toBeNull();
});

test("a click on a result does the same, and the box keeps focus until it moves", async () => {
	const router = renderSearch();
	const input = await box();
	type(input, "idle");
	fireEvent.click(screen.getByRole("option", { name: /When workspaces stop/ }));

	await waitFor(() => expect(document.activeElement?.id).toBe("settings-stop"));
	expect(router.state.location.pathname).toBe("/admin/settings");
});

test("a tab's own result lands on its heading", async () => {
	const router = renderSearch();
	type(await box(), "audit");
	press("Enter");

	await waitFor(() =>
		expect(document.activeElement?.hasAttribute("data-admin-heading")).toBe(true),
	);
	expect(router.state.location.pathname).toBe("/admin/audit");
});

test("Escape clears the box, then gives focus back to where `/` found it", async () => {
	renderSearch();
	const input = await box();
	const before = screen.getByRole("checkbox", { name: "A checkbox" });
	before.focus();
	press("/");
	expect(document.activeElement).toBe(input);
	type(input, "mail");

	press("Escape");
	expect(input.value).toBe("");
	expect(document.activeElement).toBe(input);
	press("Escape");
	expect(document.activeElement).toBe(before);
});

test("Escape on an empty box that Tab or a click reached keeps focus in the box", async () => {
	renderSearch();
	const input = await box();
	input.focus();

	press("Escape");
	expect(document.activeElement).toBe(input);
	type(input, "mail");
	press("Escape");
	press("Escape");
	expect(document.activeElement).toBe(input);
});

test("`/` focuses the box from the page's content, but is a character in a text field", async () => {
	renderSearch();
	const input = await box();
	const checkbox = screen.getByRole("checkbox", { name: "A checkbox" });
	checkbox.focus();

	expect(press("/")).toBe(false);
	expect(document.activeElement).toBe(input);
	expect(input.value).toBe("");

	for (const name of ["A text field", "A text area"]) {
		const field = screen.getByRole("textbox", { name });
		field.focus();
		// Not cancelled, so the browser types the slash.
		expect(press("/")).toBe(true);
		expect(document.activeElement).toBe(field);
	}
});

test("`/` does nothing with focus on the body or outside the page's content and rail (WCAG 2.1.4)", async () => {
	renderSearch();
	const input = await box();
	const outside = screen.getByRole("button", { name: "Outside the page" });
	outside.focus();

	expect(press("/", outside)).toBe(true);
	expect(press("/", document.body)).toBe(true);
	expect(document.activeElement).not.toBe(input);
});

test("`/` with a modifier is left alone", async () => {
	renderSearch();
	const input = await box();
	const checkbox = screen.getByRole("checkbox", { name: "A checkbox" });
	checkbox.focus();

	fireEvent.keyDown(checkbox, { key: "/", ctrlKey: true });
	fireEvent.keyDown(checkbox, { key: "/", metaKey: true });
	fireEvent.keyDown(checkbox, { key: "/", altKey: true });
	fireEvent.keyDown(checkbox, { key: "/", repeat: true });
	expect(document.activeElement).not.toBe(input);

	fireEvent.keyDown(checkbox, { key: "/" });
	expect(document.activeElement).toBe(input);
});

test("`/` is left alone while a real dialog or an open menu is up", async () => {
	renderSearch();
	const input = await box();
	const checkbox = screen.getByRole("checkbox", { name: "A checkbox" });
	const { rerender } = render(
		<DialogRoot open={true}>
			<Dialog title="End every session" role="alertdialog">
				<p>Sure?</p>
			</Dialog>
		</DialogRoot>,
	);
	// The app's dialog is a Radix one: a role, and no aria-modal.
	const dialog = await screen.findByRole("alertdialog");
	expect(dialog.getAttribute("aria-modal")).toBeNull();

	expect(fireEvent.keyDown(checkbox, { key: "/" })).toBe(true);
	expect(document.activeElement).not.toBe(input);

	rerender(
		<DialogRoot open={true}>
			<Dialog title="Edit limits">
				<p>Limits</p>
			</Dialog>
		</DialogRoot>,
	);
	await screen.findByRole("dialog");
	expect(fireEvent.keyDown(checkbox, { key: "/" })).toBe(true);

	rerender(<DialogRoot open={false} />);
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	const menu = document.createElement("div");
	menu.setAttribute("role", "menu");
	document.body.append(menu);
	expect(fireEvent.keyDown(checkbox, { key: "/" })).toBe(true);
	expect(document.activeElement).not.toBe(input);
	menu.remove();

	expect(fireEvent.keyDown(checkbox, { key: "/" })).toBe(false);
	expect(document.activeElement).toBe(input);
});

test("the LDAP carry-over is offered only where LDAP is the sign-in provider", async () => {
	renderSearch(false, "header", false);
	type(await box(), "new directory");
	expect(
		screen.queryByRole("option", { name: /Moving to a new directory/ }),
	).toBeNull();
	expect(screen.getByTestId("admin-search-none")).toBeTruthy();
});

test("with LDAP the carry-over is found", async () => {
	renderSearch(false, "header", true);
	type(await box(), "new directory");
	expect(
		screen.getByRole("option", { name: /Moving to a new directory/ }),
	).toBeTruthy();
});

test("the Root shell entry shows only when root shells are on", async () => {
	renderSearch(true);
	type(await box(), "root shell");
	expect(screen.getByRole("option", { name: /Root shell/ })).toBeTruthy();
});

test("with root shells off, the Root shell entry is not offered", async () => {
	renderSearch(false);
	type(await box(), "root shell");
	expect(screen.queryByRole("option", { name: /Root shell/ })).toBeNull();
});

test("which targets count as editable", () => {
	const make = (html: string) => {
		const host = document.createElement("div");
		host.innerHTML = html;
		return host.firstElementChild;
	};
	expect(isEditable(make('<input type="search">'))).toBe(true);
	expect(isEditable(make("<input>"))).toBe(true);
	expect(isEditable(make("<textarea></textarea>"))).toBe(true);
	expect(isEditable(make("<select></select>"))).toBe(true);
	expect(isEditable(make('<div role="textbox"></div>'))).toBe(true);
	expect(isEditable(make('<input type="checkbox">'))).toBe(false);
	expect(isEditable(make("<button></button>"))).toBe(false);
	expect(isEditable(document.body)).toBe(false);
	expect(isEditable(null)).toBe(false);
});
