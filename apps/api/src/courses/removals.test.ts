import { describe, expect, test } from "vitest";
import { groupRemovals } from "./removals.js";

/** One person removed once is one entry, even after an unlink copied the row (SPEC.md 5.2). */

const LTI = "lti:https://lms.test.invalid";
const SSO = "https://sso.test.invalid";
const MARK = "2026-12-01 10:00:00.123456+00/ivy";

function row(id: string, mark: string, issuer: string) {
	return { id, mark, oidc_issuer: issuer };
}

const ids = (groups: Array<Array<{ id: string }>>) =>
	groups.map((group) => group.map((r) => r.id));

describe("groupRemovals", () => {
	test("an SSO row and the course account's copy of it are one entry, course account first", () => {
		const groups = groupRemovals(
			[row("sso", MARK, SSO), row("course", MARK, LTI)],
			LTI,
		);
		expect(ids(groups)).toEqual([["course", "sso"]]);
	});

	test("rows with different marks stay separate", () => {
		const groups = groupRemovals(
			[row("sso", MARK, SSO), row("course", `${MARK}x`, LTI)],
			LTI,
		);
		expect(ids(groups)).toEqual([["sso"], ["course"]]);
	});

	test("two course accounts, or two SSO accounts, with one mark are not one person", () => {
		expect(ids(groupRemovals([row("a", MARK, LTI), row("b", MARK, LTI)], LTI))).toEqual(
			[["a"], ["b"]],
		);
		expect(ids(groupRemovals([row("a", MARK, SSO), row("b", MARK, SSO)], LTI))).toEqual(
			[["a"], ["b"]],
		);
	});

	test("another platform's course account is not this course's pair", () => {
		const other = "lti:https://other-lms.test.invalid";
		const groups = groupRemovals([row("a", MARK, other), row("b", MARK, SSO)], LTI);
		expect(ids(groups)).toEqual([["a"], ["b"]]);
	});

	test("three rows with one mark are left separate", () => {
		const groups = groupRemovals(
			[row("a", MARK, LTI), row("b", MARK, SSO), row("c", MARK, SSO)],
			LTI,
		);
		expect(ids(groups)).toEqual([["a"], ["b"], ["c"]]);
	});

	test("the order of the first row of each entry is kept", () => {
		const groups = groupRemovals(
			[
				row("x", "m1", SSO),
				row("sso", MARK, SSO),
				row("y", "m2", LTI),
				row("course", MARK, LTI),
			],
			LTI,
		);
		expect(ids(groups)).toEqual([["x"], ["course", "sso"], ["y"]]);
	});
});
