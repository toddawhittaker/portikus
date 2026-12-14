import { afterEach, expect, test, vi } from "vitest";
import {
	readStoredUsageWindow,
	storeUsageWindow,
	USAGE_WINDOW_STORAGE_KEY,
} from "./usageWindowStore.js";

afterEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
});

test("a stored window is read back", () => {
	storeUsageWindow("15");
	expect(localStorage.getItem(USAGE_WINDOW_STORAGE_KEY)).toBe("15");
	expect(readStoredUsageWindow()).toBe("15");
});

test("a missing or unknown stored value falls back to 5 minutes", () => {
	expect(readStoredUsageWindow()).toBe("5");
	localStorage.setItem(USAGE_WINDOW_STORAGE_KEY, "60");
	expect(readStoredUsageWindow()).toBe("5");
});

test("a browser that refuses storage falls back and does not throw on write", () => {
	vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
		throw new Error("denied");
	});
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new Error("denied");
	});
	expect(readStoredUsageWindow()).toBe("5");
	expect(() => storeUsageWindow("1")).not.toThrow();
});
