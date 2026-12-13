import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useNewRowsAnnouncement } from "./announce.js";

const ROW = { one: "row", other: "rows" };

function setup(initial: (string | number)[] | undefined, scope = "a", first = true) {
	return renderHook(
		({ ids, scope: current, first: onFirst }) =>
			useNewRowsAnnouncement(ids, current, ROW, onFirst),
		{ initialProps: { ids: initial, scope, first } },
	);
}

/** SPEC.md §25.8: a table that refreshes on its own says when it gained rows, once. */
describe("useNewRowsAnnouncement", () => {
	it("says nothing for the first load", () => {
		const { result } = setup(["1", "2"]);
		expect(result.current).toBe("");
	});

	it("says nothing while there is no settled answer, and the first answer is the baseline", () => {
		const { result, rerender } = setup(undefined);
		rerender({ ids: undefined, scope: "a", first: true });
		expect(result.current).toBe("");
		rerender({ ids: ["1"], scope: "a", first: true });
		expect(result.current).toBe("");
	});

	it("announces how many rows a refresh added", () => {
		const { result, rerender } = setup(["1"]);
		rerender({ ids: ["3", "2", "1"], scope: "a", first: true });
		expect(result.current).toBe("2 new rows");
	});

	it("uses the singular for one row", () => {
		const { result, rerender } = setup(["1"]);
		rerender({ ids: ["2", "1"], scope: "a", first: true });
		expect(result.current).toBe("1 new row");
	});

	it("leaves the words alone on a refresh that adds none, or only removes rows", () => {
		const { result, rerender } = setup(["1", "2"]);
		rerender({ ids: ["1", "2"], scope: "a", first: true });
		expect(result.current).toBe("");
		rerender({ ids: ["1"], scope: "a", first: true });
		expect(result.current).toBe("");
		rerender({ ids: ["1", "5"], scope: "a", first: true });
		expect(result.current).toBe("1 new row");
		rerender({ ids: ["1", "5"], scope: "a", first: true });
		expect(result.current).toBe("1 new row");
	});

	it("changes the text for two refreshes in a row that add the same count", () => {
		const { result, rerender } = setup(["1"]);
		rerender({ ids: ["2", "1"], scope: "a", first: true });
		const first = result.current;
		rerender({ ids: ["3", "2", "1"], scope: "a", first: true });
		expect(result.current).not.toBe(first);
		expect(result.current.trim()).toBe("1 new row");
	});

	it("does not count rows that arrive with a new filter, sort or page", () => {
		const { result, rerender } = setup(["1"]);
		act(() => rerender({ ids: ["7", "8", "9"], scope: "b", first: true }));
		expect(result.current).toBe("");
		rerender({ ids: ["7", "8", "9", "10"], scope: "b", first: true });
		expect(result.current).toBe("1 new row");
	});

	it("names the rows with the noun it was given", () => {
		const { result, rerender } = renderHook(
			({ ids }) =>
				useNewRowsAnnouncement(ids, "a", { one: "account", other: "accounts" }, true),
			{ initialProps: { ids: ["1"] } },
		);
		rerender({ ids: ["2", "1"] });
		expect(result.current).toBe("1 new account");
		rerender({ ids: ["4", "3", "2", "1"] });
		expect(result.current.trim()).toBe("2 new accounts");
	});

	it("says nothing past the first page, and does not count its rows as new on coming back", () => {
		const { result, rerender } = setup(["1", "2"], "page-1");
		act(() => rerender({ ids: ["8", "9"], scope: "page-2", first: false }));
		rerender({ ids: ["7", "8", "9"], scope: "page-2", first: false });
		expect(result.current).toBe("");
		rerender({ ids: ["1", "2", "3"], scope: "page-1", first: true });
		expect(result.current).toBe("");
		rerender({ ids: ["0", "1", "2", "3"], scope: "page-1", first: true });
		expect(result.current).toBe("1 new row");
	});

	it("counts numeric ids and an emptied list", () => {
		const { result, rerender } = setup([]);
		rerender({ ids: [4], scope: "a", first: true });
		expect(result.current).toBe("1 new row");
	});
});
