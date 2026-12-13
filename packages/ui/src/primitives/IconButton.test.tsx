import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IconButton } from "./IconButton.js";

describe("IconButton", () => {
	it("exposes its label to assistive technology", () => {
		render(<IconButton icon="more" label="Project actions" />);
		expect(screen.getByRole("button", { name: "Project actions" })).toBeDefined();
	});

	it("shows the label and shortcut in the tooltip", () => {
		render(
			<IconButton
				icon="plus"
				label="New tab"
				shortcut={["Mod", "Alt", "T"]}
				tooltipOpen={true}
			/>,
		);
		const tooltips = screen.getAllByText("New tab");
		expect(tooltips.length).toBeGreaterThan(0);
		expect(screen.getAllByLabelText("Shortcut: Control Alt T").length).toBeGreaterThan(
			0,
		);
	});

	it("calls onClick", () => {
		const onClick = vi.fn();
		render(<IconButton icon="x" label="Close" onClick={onClick} />);
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(onClick).toHaveBeenCalledTimes(1);
	});

	it("opens its tooltip when focused", async () => {
		render(<IconButton icon="more" label="Project actions" />);
		act(() => screen.getByRole("button", { name: "Project actions" }).focus());
		expect(await screen.findByRole("tooltip")).toBeDefined();
	});

	it("shows the tooltip text in place of the label, keeping the label as the name", () => {
		render(
			<IconButton
				icon="more"
				label="Pick an element"
				tooltip="Pick an element: open an agent first"
				tooltipOpen={true}
			/>,
		);
		expect(screen.getByRole("button", { name: "Pick an element" })).toBeDefined();
		expect(
			screen.getAllByText("Pick an element: open an agent first").length,
		).toBeGreaterThan(0);
		expect(screen.queryByText("Pick an element")).toBeNull();
	});

	it("with no tooltip prop the tooltip is the label, described to assistive technology", async () => {
		render(<IconButton icon="more" label="Project actions" />);
		const button = screen.getByRole("button", { name: "Project actions" });
		act(() => button.focus());
		const tooltip = await screen.findByRole("tooltip");
		expect(tooltip.textContent).toContain("Project actions");
		expect(button.getAttribute("aria-describedby")).not.toBeNull();
	});

	it("keeps its resting colours on hover while aria-disabled, and changes them otherwise", () => {
		render(
			<>
				<IconButton icon="more" label="Off" aria-disabled="true" />
				<IconButton
					icon="more"
					label="Off secondary"
					variant="secondary"
					aria-disabled="true"
				/>
				<IconButton icon="more" label="On" />
			</>,
		);
		const off = screen.getByRole("button", { name: "Off" }).className;
		expect(off).toContain("aria-disabled:hover:bg-transparent");
		expect(off).toContain("aria-disabled:hover:text-ink-muted");
		expect(screen.getByRole("button", { name: "Off secondary" }).className).toContain(
			"aria-disabled:hover:bg-surface-raised",
		);
		// The enabled hover fill is still there for every button.
		expect(screen.getByRole("button", { name: "On" }).className).toContain(
			"hover:bg-surface-hover",
		);
	});

	it("a decorative tooltip leaves the description blank", async () => {
		render(
			<IconButton
				icon="more"
				label="Pick an element"
				tooltip="Pick an element: why not"
				decorative={true}
			/>,
		);
		const button = screen.getByRole("button", { name: "Pick an element" });
		act(() => button.focus());
		expect(
			(await screen.findAllByText("Pick an element: why not")).length,
		).toBeGreaterThan(0);
		// Radix still links the tooltip, but its description is blank.
		const described = document.getElementById(
			button.getAttribute("aria-describedby") ?? "",
		);
		expect(described?.textContent?.trim()).toBe("");
	});
});
