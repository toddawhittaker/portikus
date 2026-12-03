import * as RadixDialog from "@radix-ui/react-dialog";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { Dialog, DialogRoot } from "./dialog";
import { Menu, MenuItem, MenuRoot, MenuTrigger } from "./menu";

// The app opens its dialogs from state; the trigger is only the test's way in, with Radix's focus return.
const DialogTrigger = RadixDialog.Trigger;

function Fixture() {
	return (
		<DialogRoot>
			<DialogTrigger>New project</DialogTrigger>
			<Dialog
				id="d"
				title="New project"
				description="Projects live in ~/projects."
				footer={<button type="button">Create</button>}
			>
				<input aria-label="Name" />
			</Dialog>
		</DialogRoot>
	);
}

function StateFixture() {
	const [open, setOpen] = React.useState(false);
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				Rename
			</button>
			<DialogRoot open={open} onOpenChange={setOpen}>
				<Dialog title="Rename" />
			</DialogRoot>
		</>
	);
}

function MovedFixture() {
	const [open, setOpen] = React.useState(false);
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				Disable
			</button>
			<p tabIndex={-1} data-testid="summary">
				Done
			</p>
			<DialogRoot open={open} onOpenChange={setOpen}>
				<Dialog title="Disable" />
			</DialogRoot>
		</>
	);
}

function MenuFixture() {
	const [menuOpen, setMenuOpen] = React.useState(true);
	const [open, setOpen] = React.useState(false);
	return (
		<>
			<button
				type="button"
				id="menu-trigger"
				aria-haspopup="menu"
				aria-controls="project-menu"
			>
				Project actions
			</button>
			{menuOpen ? (
				<div role="menu" id="project-menu" aria-label="Project actions">
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							setOpen(true);
							setMenuOpen(false);
						}}
					>
						Rename…
					</button>
				</div>
			) : null}
			<DialogRoot open={open} onOpenChange={setOpen}>
				<Dialog title="Rename project" />
			</DialogRoot>
		</>
	);
}

// The real shared Menu: its label names it, so the trigger is found by aria-controls.
function LabelledMenuFixture() {
	const [open, setOpen] = React.useState(false);
	return (
		<>
			<MenuRoot>
				<MenuTrigger>Project actions</MenuTrigger>
				<Menu label="Actions for the project">
					<MenuItem onSelect={() => setOpen(true)}>Rename…</MenuItem>
				</Menu>
			</MenuRoot>
			<DialogRoot open={open} onOpenChange={setOpen}>
				<Dialog title="Rename project" />
			</DialogRoot>
		</>
	);
}

function HiddenItemFixture() {
	const [open, setOpen] = React.useState(false);
	return (
		<>
			<button
				type="button"
				id="hidden-trigger"
				aria-haspopup="menu"
				aria-controls="tab-menu"
			>
				Tab actions
			</button>
			<div role="menu" id="tab-menu" aria-label="Tab actions">
				<button type="button" role="menuitem" onClick={() => setOpen(true)}>
					Rename…
				</button>
			</div>
			<DialogRoot open={open} onOpenChange={setOpen}>
				<Dialog title="Rename tab" />
			</DialogRoot>
		</>
	);
}

function ContextFixture() {
	const [menuOpen, setMenuOpen] = React.useState(false);
	const [open, setOpen] = React.useState(false);
	return (
		<>
			<button type="button" onClick={() => setMenuOpen(true)}>
				README.md
			</button>
			{menuOpen ? (
				<div role="menu" aria-label="Actions for README.md">
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							setOpen(true);
							setMenuOpen(false);
						}}
					>
						Delete…
					</button>
				</div>
			) : null}
			<DialogRoot open={open} onOpenChange={setOpen}>
				<Dialog title="Delete README.md" />
			</DialogRoot>
		</>
	);
}

function ReturnFixture({ target }: { target: () => HTMLElement | null }) {
	return (
		<>
			<h2 id="heading" tabIndex={-1}>
				Heading
			</h2>
			<DialogRoot>
				<DialogTrigger>Open</DialogTrigger>
				<Dialog title="Pick" returnFocusTo={target} />
			</DialogRoot>
		</>
	);
}

describe("Dialog", () => {
	it("opens with its title, description and body", () => {
		render(<Fixture />);
		fireEvent.click(screen.getByText("New project"));

		const dialog = screen.getByRole("dialog");
		expect(dialog.textContent).toContain("Projects live in ~/projects.");
		expect(screen.getByLabelText("Name")).toBeTruthy();
	});

	it("closes on Escape and returns focus to the trigger", async () => {
		render(<Fixture />);
		const trigger = screen.getByText("New project");
		fireEvent.click(trigger);
		expect(screen.getByRole("dialog")).toBeTruthy();

		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

		expect(screen.queryByRole("dialog")).toBeNull();
		// Radix restores focus after the close animation frame.
		await waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	it("closes from the close button", () => {
		render(<Fixture />);
		fireEvent.click(screen.getByText("New project"));

		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("returns focus to the button that opened it from state, with no trigger", async () => {
		render(<StateFixture />);
		const opener = screen.getByText("Rename", { selector: "button" });
		opener.focus();
		fireEvent.click(opener);

		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

		await waitFor(() => expect(document.activeElement).toBe(opener));
	});

	it("leaves focus where the caller moved it while the dialog closed", async () => {
		render(<MovedFixture />);
		const opener = screen.getByText("Disable", { selector: "button" });
		opener.focus();
		fireEvent.click(opener);

		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		const summary = screen.getByTestId("summary");
		summary.focus();

		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(document.activeElement).toBe(summary);
	});

	it("falls back to the menu trigger when the opening menu item is gone", async () => {
		render(<MenuFixture />);
		const item = screen.getByRole("menuitem");
		item.focus();
		fireEvent.click(item);
		expect(item.isConnected).toBe(false);

		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

		await waitFor(() =>
			expect(document.activeElement).toBe(screen.getByText("Project actions")),
		);
	});

	it("finds the trigger of a labelled shared menu through aria-controls", async () => {
		render(<LabelledMenuFixture />);
		const trigger = screen.getByText("Project actions");
		fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
		const menu = screen.getByRole("menu", { name: "Actions for the project" });
		expect(menu.hasAttribute("aria-labelledby")).toBe(false);
		expect(trigger.getAttribute("aria-controls")).toBe(menu.id);
		const item = screen.getByRole("menuitem");
		item.focus();
		fireEvent.click(item);

		fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });

		await waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	it("skips a return target that is still mounted but hidden", async () => {
		render(<HiddenItemFixture />);
		const item = screen.getByRole("menuitem");
		item.focus();
		fireEvent.click(item);
		// jsdom has no layout, so stand in for a menu that closed by hiding.
		item.checkVisibility = () => false;

		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

		await waitFor(() =>
			expect(document.activeElement).toBe(screen.getByText("Tab actions")),
		);
	});

	it("falls back to what had focus before an unlabelled menu opened", async () => {
		// A right-click menu has no trigger button to go back to.
		render(<ContextFixture />);
		const row = screen.getByText("README.md");
		row.focus();
		fireEvent.click(row);
		const item = screen.getByRole("menuitem");
		item.focus();
		fireEvent.click(item);

		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

		await waitFor(() => expect(document.activeElement).toBe(row));
	});

	it("focuses the element returnFocusTo gives on close", async () => {
		render(<ReturnFixture target={() => document.getElementById("heading")} />);
		fireEvent.click(screen.getByText("Open"));
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		await waitFor(() => expect(document.activeElement?.id).toBe("heading"));
	});

	it("lets the element returnFocusTo gives scroll into view", async () => {
		render(<ReturnFixture target={() => document.getElementById("heading")} />);
		const heading = document.getElementById("heading") as HTMLElement;
		const focus = vi.spyOn(heading, "focus");
		fireEvent.click(screen.getByText("Open"));
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		await waitFor(() => expect(focus).toHaveBeenCalled());
		expect(focus.mock.calls[0]?.[0]?.preventScroll).not.toBe(true);
	});

	it("falls back to the trigger when returnFocusTo gives null", async () => {
		render(<ReturnFixture target={() => null} />);
		const trigger = screen.getByText("Open");
		trigger.focus();
		fireEvent.click(trigger);
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		await waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	it("falls back to the trigger when returnFocusTo gives a detached element", async () => {
		const detached = document.createElement("button");
		render(<ReturnFixture target={() => detached} />);
		const trigger = screen.getByText("Open");
		trigger.focus();
		fireEvent.click(trigger);
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		await waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	it("takes the density of the area that opened it", () => {
		render(
			<div data-density="compact">
				<Fixture />
			</div>,
		);
		const trigger = screen.getByText("New project");
		trigger.focus();
		fireEvent.click(trigger);
		expect(screen.getByRole("dialog").getAttribute("data-density")).toBe("compact");
	});

	it("takes the control size of the area that opened it", () => {
		render(
			<div data-density="compact" data-controls="console">
				<Fixture />
			</div>,
		);
		const trigger = screen.getByText("New project");
		trigger.focus();
		fireEvent.click(trigger);
		expect(screen.getByRole("dialog").getAttribute("data-controls")).toBe("console");
	});

	it("keeps the default density when its opener has none", () => {
		render(<Fixture />);
		const trigger = screen.getByText("New project");
		trigger.focus();
		fireEvent.click(trigger);
		expect(screen.getByRole("dialog").getAttribute("data-density")).toBeNull();
	});
});
