import { describe, expect, test } from "vitest";
// @ts-expect-error The checker is a plain .mjs script with no type declarations.
import { scanFile } from "./check-ui-drift.mjs";

type Hit = { path: string; line: number; message: string };
const scan = (path: string, src: string): Hit[] => scanFile(path, src);

const WEB_CSS = "apps/web/src/chat/chat.css";
const UI_TSX = "packages/ui/src/primitives/Thing.tsx";

describe("the pk-tag class", () => {
	test.each([
		["apps/web/src/a.tsx", `<span className="pk-tag pk-tag-info">x</span>`],
		["packages/ui/src/a.css", ".pk-tag { color: red; }"],
		["e2e/a.spec.ts", `await expect(page.locator(".pk-tag")).toHaveCount(0);`],
	])("is found in %s", (path, src) => {
		const hits = scan(path, src);
		expect(hits[0]).toMatchObject({ path, line: 1 });
		expect(hits[0]?.message).toContain("<Badge>");
	});

	test("a longer name is not the class", () => {
		expect(scan("apps/web/src/a.css", ".pk-tags { color: red; }")).toEqual([]);
	});

	test("the design mockups are left alone", () => {
		expect(scan("design/system/a.css", ".pk-tag { color: red; }")).toEqual([]);
	});
});

describe("hand-made switches", () => {
	test("role=switch in markup outside Switch is found, with its line", () => {
		const hits = scan(
			"apps/web/src/a.tsx",
			`<div>\n<input type="checkbox" role="switch" />\n</div>`,
		);
		expect(hits).toMatchObject([{ line: 2 }]);
		expect(hits[0]?.message).toContain("<Switch>");
	});

	test("an object prop is found too", () => {
		expect(scan("apps/web/src/a.ts", `const p = { role: "switch" };`)).toHaveLength(1);
	});

	test("Switch itself, tests and style selectors are allowed", () => {
		const src = `<input role="switch" />`;
		expect(scan("packages/ui/src/primitives/Switch.tsx", src)).toEqual([]);
		expect(scan("apps/web/src/a.test.tsx", src)).toEqual([]);
		expect(scan("e2e/a.spec.ts", `page.locator('[role="switch"]')`)).toEqual([]);
		expect(
			scan(WEB_CSS, `label:has(> span > input[role="switch"]) { display: flex; }`),
		).toEqual([]);
	});

	test("a checkbox rule with appearance: none is found on its own line", () => {
		const css = `a { color: red; }\ninput[type="checkbox"] {\n\tcolor: red;\n\tappearance: none;\n}\n`;
		const hits = scan(WEB_CSS, css);
		expect(hits).toMatchObject([{ line: 4 }]);
		expect(hits[0]?.message).toContain("<Switch>");
	});

	test("appearance: none on a slider or a select is allowed", () => {
		expect(scan(WEB_CSS, ".pk-slider { appearance: none; }")).toEqual([]);
		expect(scan(WEB_CSS, "select { appearance: none; }")).toEqual([]);
	});

	test("a commented-out checkbox rule is ignored", () => {
		expect(scan(WEB_CSS, `/* input[type="checkbox"] { appearance: none; } */`)).toEqual(
			[],
		);
	});
});

describe("font sizes stay on the type scale", () => {
	test.each([
		"var(--text-xs)",
		"var(--text-2xl)",
		"var(--text-overline)",
		"inherit",
		"0.9em",
		".75em",
		"1em",
		"var(--pk-font)",
	])("%s is allowed", (value) => {
		expect(scan(WEB_CSS, `a { font-size: ${value}; }`)).toEqual([]);
	});

	test.each([
		"11px",
		"12.5px",
		"1rem",
		"0.8rem",
		"small",
		"120%",
		"var(--other)",
		"var(--text-sm--line-height)",
		"var(--text-2xl--line-height)",
	])("%s is found, with its line and the fix", (value) => {
		const hits = scan(
			"packages/ui/src/theme.css",
			`a {\n\tcolor: red;\n\tfont-size: ${value};\n}`,
		);
		expect(hits).toMatchObject([{ line: 3 }]);
		expect(hits[0]?.message).toContain(value);
		expect(hits[0]?.message).toContain("var(--text-xs)");
	});

	test("a value without a closing semicolon and !important are read", () => {
		expect(scan(WEB_CSS, "a { font-size: 11px }")).toHaveLength(1);
		expect(scan(WEB_CSS, "a { font-size: 11px !important; }")).toHaveLength(1);
		expect(scan(WEB_CSS, "a { font-size: var(--text-md) !important; }")).toEqual([]);
	});

	test("a commented-out size and other properties named like it are ignored", () => {
		expect(scan(WEB_CSS, "/* font-size: 11px; */ a { --font-size: 11px; }")).toEqual(
			[],
		);
	});

	test("stylesheets outside the app and the UI package are not checked", () => {
		expect(scan("design/system/a.css", "a { font-size: 11px; }")).toEqual([]);
		expect(scan("apps/api/src/a.css", "a { font-size: 11px; }")).toEqual([]);
	});

	test("Tailwind pixel sizes are found in components", () => {
		const hits = scan(
			UI_TSX,
			`<kbd className="px-1 text-[11px]" />\n<b className="text-[12.5px]" />`,
		);
		expect(hits).toMatchObject([{ line: 1 }, { line: 2 }]);
		expect(hits[0]?.message).toContain("text-xs");
	});

	test.each(["text-[0.8rem]", "text-[12pt]", "text-[length:1.2rem]", "text-[.9rem]"])(
		"the Tailwind size %s is found",
		(cls) => {
			const hits = scan(UI_TSX, `<b className="px-1 md:${cls}" />`);
			expect(hits).toMatchObject([{ line: 1 }]);
			expect(hits[0]?.message).toContain(cls);
		},
	);

	test.each([
		"fontSize: 12",
		"fontSize: 0.75",
		"fontSize: 12px",
		"fontSize: 1rem",
		`fontSize: "11px"`,
		"fontSize: '0.8rem'",
		"fontSize: `13pt`",
	])("the inline size %s is found in a component", (inline) => {
		const hits = scan(
			UI_TSX,
			`const a = 1;\nconst x = <b style={{ color: "red", ${inline} }} />;`,
		);
		expect(hits).toMatchObject([{ line: 2 }]);
		expect(hits[0]?.message).toContain("text-xs");
	});

	test("an inline size from a token, a variable or an em is allowed, and only .tsx is read", () => {
		for (const ok of [
			`fontSize: "var(--text-sm)"`,
			"fontSize: size",
			`fontSize: "inherit"`,
			`fontSize: "0.9em"`,
		]) {
			expect(scan(UI_TSX, `const x = <b style={{ ${ok} }} />;`)).toEqual([]);
		}
		expect(
			scan("packages/ui/src/a.ts", "const x = <b style={{ fontSize: 12 }} />;"),
		).toEqual([]);
		// A library option is not a style prop.
		expect(scan(UI_TSX, "new Xterm({ fontSize: 13 });")).toEqual([]);
	});

	test("Tailwind scale classes and variable sizes are allowed", () => {
		expect(
			scan(
				UI_TSX,
				`<i className="text-xs text-overline text-[length:var(--pk-font)]" />`,
			),
		).toEqual([]);
	});

	test("the editor and terminal zoom sizes are numbers in code, not stylesheet or class sizes", () => {
		expect(
			scan("apps/web/src/editor/zoom.ts", "export const BASE_FONT_SIZE = 13;"),
		).toEqual([]);
	});
});
