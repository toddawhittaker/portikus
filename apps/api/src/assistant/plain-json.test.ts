import { expect, test } from "vitest";
import { plainJson } from "./plain-json.js";

test("plainJson drops undefined fields and copies, so the original stays unshared", () => {
	const input = { name: "x", skipped: undefined, nested: { at: new Date(0) } };
	const copy = plainJson<Record<string, unknown>>(input);
	expect(copy).toEqual({ name: "x", nested: { at: "1970-01-01T00:00:00.000Z" } });
	expect(copy.nested).not.toBe(input.nested);
});

test("plainJson throws on a value JSON cannot hold", () => {
	const cyclic: Record<string, unknown> = {};
	cyclic.self = cyclic;
	expect(() => plainJson(cyclic)).toThrow();
});
