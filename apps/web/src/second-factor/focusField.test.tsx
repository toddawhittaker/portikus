import { expect, test, vi } from "vitest";
import { focusField } from "./focusField.js";

function field(id: string) {
	const input = document.createElement("input");
	input.id = id;
	document.body.append(input);
	return input;
}

test("focuses the field with that id", () => {
	const input = field("a");
	focusField("a");
	expect(document.activeElement).toBe(input);
	input.remove();
});

test("focuses an element it is handed", () => {
	const input = field("b");
	focusField(input);
	expect(document.activeElement).toBe(input);
	input.remove();
});

test("a field that already has focus gets focus again, so its new error is read out", () => {
	const input = field("c");
	input.focus();
	const focused = vi.fn();
	input.addEventListener("focus", focused);
	focusField("c");
	expect(focused).toHaveBeenCalledTimes(1);
	expect(document.activeElement).toBe(input);
	input.remove();
});

test("a missing field or none at all does nothing", () => {
	expect(() => focusField("no-such-field")).not.toThrow();
	expect(() => focusField(null)).not.toThrow();
	expect(() => focusField(undefined)).not.toThrow();
});
