import { describe, expect, test } from "vitest";
import { isInside, relativeInside, safeArchiveName } from "./inside.js";

describe("isInside", () => {
	const root = "/home/u/projects/p";
	const table: Array<[string, string, boolean]> = [
		["the root itself", root, true],
		["a child", `${root}/a`, true],
		["a deep child", `${root}/a/b/c`, true],
		["a sibling that shares the prefix", `${root}2`, false],
		["a child named with leading dots", `${root}/..a`, true],
		["a climb out", `${root}/../x`, false],
		["a climb that comes back in", `${root}/a/../b`, true],
		["the parent", "/home/u/projects", false],
		["an unrelated path", "/etc/passwd", false],
	];
	test.each(table)("%s", (_name, path, expected) => {
		expect(isInside(root, path)).toBe(expected);
	});

	test("a root of / holds every absolute path", () => {
		expect(isInside("/", "/etc/passwd")).toBe(true);
		expect(isInside("/", "/")).toBe(true);
	});
});

describe("relativeInside", () => {
	const root = "/r";
	test("gives the path below the root, empty for the root, null outside", () => {
		expect(relativeInside(root, "/r/a/b")).toBe("a/b");
		expect(relativeInside(root, "/r/..notes.md")).toBe("..notes.md");
		expect(relativeInside(root, "/r")).toBe("");
		expect(relativeInside(root, "/r2")).toBeNull();
		expect(relativeInside(root, "/r/../x")).toBeNull();
		expect(relativeInside(root, "/x")).toBeNull();
	});
});

describe("safeArchiveName", () => {
	test("accepts names that stay inside", () => {
		for (const name of ["src/app.js", "a..b/c", "..hidden/x", "dir/"]) {
			expect(safeArchiveName(name)).toBe(true);
		}
	});
	test("refuses climbs and absolute names", () => {
		for (const name of ["../x", "a/../../x", "/etc/passwd"]) {
			expect(safeArchiveName(name)).toBe(false);
		}
	});
	test("refuses an empty name", () => {
		expect(safeArchiveName("")).toBe(false);
	});
	test("refuses a NUL byte", () => {
		expect(safeArchiveName("a\0b")).toBe(false);
	});
	test("accepts a drive-letter look-alike, a legal Linux name", () => {
		for (const name of ["C:/x", "c:x", "c:notes.py", "a:b.txt"]) {
			expect(safeArchiveName(name)).toBe(true);
		}
	});
});
