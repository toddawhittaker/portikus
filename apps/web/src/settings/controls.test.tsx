import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RangeField } from "./controls.js";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

function setup(onCommit: (value: number) => void) {
	render(
		<RangeField
			label="Level"
			hint="A level."
			value={50}
			min={0}
			max={100}
			step={5}
			format={(value) => `${value}%`}
			onCommit={onCommit}
		/>,
	);
	return screen.getByRole("slider", { name: "Level" }) as HTMLInputElement;
}

/** One arrow-key step: the browser fires input, then change. */
function step(slider: HTMLInputElement, value: string) {
	fireEvent.change(slider, { target: { value } });
}

// The Trends range control owns pk-range; a slider that shared it would pick up its box rules.
test("the slider has its own class, not the Trends range control's", () => {
	const slider = setup(vi.fn());
	expect(slider.classList.contains("pk-slider")).toBe(true);
	expect(slider.classList.contains("pk-range")).toBe(false);
});

test("a run of key steps is saved once, with the last value", () => {
	const onCommit = vi.fn();
	const slider = setup(onCommit);
	for (const value of ["55", "60", "65", "70"]) {
		step(slider, value);
		vi.advanceTimersByTime(50);
	}
	expect(onCommit).not.toHaveBeenCalled();
	vi.advanceTimersByTime(400);
	expect(onCommit).toHaveBeenCalledTimes(1);
	expect(onCommit).toHaveBeenCalledWith(70);
});

test("the shown value follows each step before anything is saved", () => {
	const onCommit = vi.fn();
	const slider = setup(onCommit);
	step(slider, "55");
	expect(screen.getByText("55%")).toBeTruthy();
	expect(onCommit).not.toHaveBeenCalled();
});

test("leaving the slider saves at once", () => {
	const onCommit = vi.fn();
	const slider = setup(onCommit);
	step(slider, "60");
	step(slider, "65");
	fireEvent.blur(slider);
	expect(onCommit).toHaveBeenCalledTimes(1);
	expect(onCommit).toHaveBeenCalledWith(65);
	vi.advanceTimersByTime(1000);
	expect(onCommit).toHaveBeenCalledTimes(1);
});

test("letting go of the pointer saves at once, even if the change event comes after", () => {
	const onCommit = vi.fn();
	const slider = setup(onCommit);
	fireEvent.pointerDown(slider);
	fireEvent.input(slider, { target: { value: "30" } });
	fireEvent.pointerUp(slider);
	// A browser fires "change" right after the release.
	slider.dispatchEvent(new Event("change", { bubbles: true }));
	expect(onCommit).toHaveBeenCalledTimes(1);
	expect(onCommit).toHaveBeenCalledWith(30);
	vi.advanceTimersByTime(1000);
	expect(onCommit).toHaveBeenCalledTimes(1);
});

test("a step with nothing pending saves nothing on blur", () => {
	const onCommit = vi.fn();
	const slider = setup(onCommit);
	fireEvent.blur(slider);
	expect(onCommit).not.toHaveBeenCalled();
});

test("closing the dialog with a step pending still saves it", () => {
	const onCommit = vi.fn();
	const slider = setup(onCommit);
	step(slider, "80");
	cleanup();
	expect(onCommit).toHaveBeenCalledTimes(1);
	expect(onCommit).toHaveBeenCalledWith(80);
});
