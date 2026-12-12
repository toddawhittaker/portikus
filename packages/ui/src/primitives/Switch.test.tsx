import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Switch } from "./Switch.js";

describe("Switch", () => {
	it("is a switch named by its label, with its state in the checkbox itself", () => {
		const { rerender } = render(
			<Switch label="Light terminal" checked={false} onChange={() => {}} />,
		);
		const toggle = screen.getByRole("switch", { name: "Light terminal" });
		expect(toggle.getAttribute("aria-checked")).toBeNull();
		expect((toggle as HTMLInputElement).checked).toBe(false);
		expect(
			screen.queryByRole("switch", { name: "Light terminal", checked: true }),
		).toBeNull();
		rerender(<Switch label="Light terminal" checked onChange={() => {}} />);
		expect(
			screen.getByRole("switch", { name: "Light terminal", checked: true }),
		).toBeTruthy();
	});

	it("reports the new state on a click anywhere on its label", () => {
		const onChange = vi.fn();
		render(<Switch label="Light terminal" checked={false} onChange={onChange} />);
		fireEvent.click(screen.getByText("Light terminal"));
		expect(onChange).toHaveBeenCalledWith(true);
	});

	it("turns on Enter as well as Space", () => {
		const onChange = vi.fn();
		render(<Switch label="Cache images" checked={true} onChange={onChange} />);
		fireEvent.keyDown(screen.getByRole("switch"), { key: "Enter" });
		expect(onChange).toHaveBeenCalledWith(false);
	});

	it("ignores a held Enter's repeated keydowns", () => {
		const onChange = vi.fn();
		render(<Switch label="Cache images" checked={true} onChange={onChange} />);
		const toggle = screen.getByRole("switch");
		fireEvent.keyDown(toggle, { key: "Enter" });
		fireEvent.keyDown(toggle, { key: "Enter", repeat: true });
		fireEvent.keyDown(toggle, { key: "Enter", repeat: true });
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it("is described by the caller's text", () => {
		render(
			<>
				<Switch label="Cache images" checked onChange={() => {}} describedBy="why" />
				<p id="why">While on, pushes fail.</p>
			</>,
		);
		expect(screen.getByRole("switch").getAttribute("aria-describedby")).toBe("why");
	});

	it("stays focusable when unavailable and ignores a click and Enter", () => {
		const onChange = vi.fn();
		render(
			<Switch label="Assistant" checked={false} onChange={onChange} ariaDisabled />,
		);
		const toggle = screen.getByRole("switch", { name: "Assistant" });
		expect(toggle.getAttribute("aria-disabled")).toBe("true");
		expect(toggle.hasAttribute("disabled")).toBe(false);
		fireEvent.click(toggle);
		fireEvent.keyDown(toggle, { key: "Enter" });
		expect(onChange).not.toHaveBeenCalled();
	});

	it("shows On or Off for the eye, outside its name, after a leading label", () => {
		const { rerender } = render(
			<Switch
				label="Read replies aloud"
				checked={false}
				onChange={() => {}}
				labelFirst
				showState
			/>,
		);
		const toggle = screen.getByRole("switch", { name: "Read replies aloud" });
		const label = toggle.closest("label");
		expect(label?.textContent).toBe("Read replies aloudOff");
		expect(label?.firstElementChild?.textContent).toBe("Read replies aloud");
		rerender(
			<Switch
				label="Read replies aloud"
				checked
				onChange={() => {}}
				labelFirst
				showState
			/>,
		);
		expect(label?.textContent).toBe("Read replies aloudOn");
	});
});
