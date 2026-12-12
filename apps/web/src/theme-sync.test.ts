/**
 * The theme's colours live in packages/ui/src/theme.css, and three places copy
 * values out of it because they cannot read a custom property: the Monaco
 * scheme (editor/schemes/portikus.ts), the chat's code highlighting
 * (chat/highlight.css) and the xterm.js colour schemes (terminal/useXterm.ts).
 * Nothing else ties the copies to the tokens, so this test does (DESIGN.md,
 * colour; SPEC.md section 25.8, contrast in both themes).
 *
 * A copy that differs from its token on purpose is listed as a known
 * difference with the reason. The test checks it still differs, so an entry
 * cannot outlive the difference it excuses.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PORTIKUS } from "./editor/schemes/portikus.js";
import { terminalTheme } from "./terminal/useXterm.js";

const THEME_CSS = readFileSync(
	join(import.meta.dirname, "../../../packages/ui/src/theme.css"),
	"utf8",
);
const HIGHLIGHT_CSS = readFileSync(
	join(import.meta.dirname, "chat/highlight.css"),
	"utf8",
);

type Declarations = Map<string, string>;

interface Block {
	/** The enclosing at-rule preludes, outermost first, such as "@media (prefers-color-scheme: dark)". */
	within: string[];
	selector: string;
	declarations: Declarations;
}

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Every rule with declarations in a stylesheet. A plain scan over the braces:
 * the theme file has no strings or url() values that hold one.
 */
function parseBlocks(css: string): Block[] {
	const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const blocks: Block[] = [];
	const open: { prelude: string; body: string }[] = [];
	let pending = "";
	for (const ch of source) {
		if (ch === "{") {
			open.push({ prelude: tidy(pending), body: "" });
			pending = "";
		} else if (ch === "}") {
			const closed = open.pop();
			if (!closed) throw new Error("Unbalanced } in stylesheet");
			if (!closed.prelude.startsWith("@")) {
				blocks.push({
					within: open.map((rule) => rule.prelude),
					selector: closed.prelude,
					declarations: declarations(closed.body),
				});
			}
			pending = "";
		} else if (open.length > 0) {
			// Text inside a rule is declarations until a nested rule opens.
			const current = open[open.length - 1];
			if (current) current.body += ch;
			pending += ch;
		} else {
			pending += ch;
		}
	}
	if (open.length > 0) throw new Error("Unbalanced { in stylesheet");
	return blocks;
}

function declarations(body: string): Declarations {
	const found: Declarations = new Map();
	for (const part of body.split(";")) {
		const colon = part.indexOf(":");
		if (colon < 0) continue;
		const name = tidy(part.slice(0, colon));
		if (name.startsWith("--"))
			found.set(name, tidy(part.slice(colon + 1)).toLowerCase());
	}
	return found;
}

/** The one block with this selector, and the at-rule it sits in if any. */
function only(blocks: Block[], selector: string, within: string[] = []): Declarations {
	const hits = blocks.filter(
		(block) =>
			block.selector === selector && block.within.join("|") === within.join("|"),
	);
	if (hits.length !== 1) {
		throw new Error(
			`Expected one "${selector}" block in theme.css, found ${hits.length}`,
		);
	}
	return (hits[0] as Block).declarations;
}

const theme = parseBlocks(THEME_CSS);

/** Page tokens, light: the :root block that holds the colours (the others hold shadows and spacing). */
const PAGE_LIGHT = only(theme, ":root");
const PAGE_DARK = only(theme, '[data-theme="dark"]');
const PAGE_DARK_BY_PREFERENCE = only(theme, ':root:not([data-theme="light"])', [
	"@media (prefers-color-scheme: dark)",
]);
/** Terminal tokens: dark is also the :root default, light needs its attribute. */
const TERMINAL = {
	dark: only(theme, ':root, [data-terminal-theme="dark"]'),
	light: only(theme, '[data-terminal-theme="light"]'),
};
const PAGE = { light: PAGE_LIGHT, dark: PAGE_DARK };

type Mode = "light" | "dark";
const MODES: Mode[] = ["light", "dark"];

function token(from: Declarations, name: string): string {
	const value = from.get(name);
	if (value === undefined) throw new Error(`${name} is not defined in theme.css`);
	return value;
}

/** A hex colour in one spelling: lower case, with the '#'. */
function hex(colour: string): string {
	const bare = colour.trim().toLowerCase().replace(/^#/, "");
	return `#${bare}`;
}

/** The opaque part of a colour: an 8-digit hex without its alpha. */
function opaque(colour: string): string {
	return hex(colour).slice(0, 7);
}

/** One copied colour: where it is, the token it copies, and a reason if it differs on purpose. */
interface Copy {
	/** The key in the copying file. */
	key: string;
	token: string;
	/** The modes in which the copy is known to differ from its token, with why. */
	differs?: Partial<Record<Mode, string>>;
}

/** Check one mode's copies against that mode's token declarations. */
function checkCopies(
	copies: Copy[],
	mode: Mode,
	tokens: Declarations,
	copied: (key: string) => string | undefined,
	normalise: (colour: string) => string = hex,
): string[] {
	const problems: string[] = [];
	for (const copy of copies) {
		const actual = copied(copy.key);
		if (actual === undefined) {
			problems.push(`${mode} ${copy.key}: missing from the copying file`);
			continue;
		}
		const expected = token(tokens, copy.token);
		const same = normalise(actual) === normalise(expected);
		const reason = copy.differs?.[mode];
		if (reason === undefined && !same) {
			problems.push(
				`${mode} ${copy.key} is ${normalise(actual)} but ${copy.token} is ${normalise(expected)} in theme.css`,
			);
		} else if (reason !== undefined && same) {
			problems.push(
				`${mode} ${copy.key} now matches ${copy.token} (${normalise(expected)}): remove its known difference`,
			);
		}
	}
	return problems;
}

describe("theme.css dark values", () => {
	it("are the same tokens with the same values in the explicit theme and the OS preference", () => {
		const names = new Set([...PAGE_DARK.keys(), ...PAGE_DARK_BY_PREFERENCE.keys()]);
		expect(names.size).toBeGreaterThan(30);
		const mismatches = [...names].flatMap((name) => {
			const explicit = PAGE_DARK.get(name);
			const preferred = PAGE_DARK_BY_PREFERENCE.get(name);
			return explicit === preferred
				? []
				: [
						`${name}: [data-theme="dark"] has ${explicit}, the preference block has ${preferred}`,
					];
		});
		expect(mismatches).toEqual([]);
	});
});

describe("the Monaco scheme (editor/schemes/portikus.ts)", () => {
	/** Editor colours that copy a page token. */
	const EDITOR: Copy[] = [
		{ key: "editor.background", token: "--surface-work" },
		{ key: "editor.foreground", token: "--ink" },
		{ key: "editor.lineHighlightBackground", token: "--surface" },
		{ key: "editor.selectionBackground", token: "--surface-selected" },
		{
			// The cursor is the bright accent on a dark ground, where --accent is too dim.
			key: "editorCursor.foreground",
			token: "--accent",
			differs: {
				dark: "the cursor is a brighter teal than --accent on the dark ground",
			},
		},
		{
			// 4.5:1 on the editor ground (portikus.test.ts); --ink-faint is a shade off.
			key: "editorLineNumber.foreground",
			token: "--ink-faint",
			differs: {
				light: "the faint ink is #675f53 in the editor, #5f574c in the page",
				dark: "the faint ink is #aaa396 in the editor, #b8b1a4 in the page",
			},
		},
		{ key: "editorLineNumber.activeForeground", token: "--ink" },
		{
			// The guide is a hairline: the line colour on light, a quieter hover tone on dark.
			key: "editorIndentGuide.background1",
			token: "--line",
			differs: { dark: "the guide is --surface-hover (#2f2d29), quieter than --line" },
		},
		{ key: "editorWidget.background", token: "--surface-raised" },
		{ key: "textLink.foreground", token: "--accent-text" },
		{
			// The pressed link is a step brighter than --accent-active on the dark ground.
			key: "textLink.activeForeground",
			token: "--accent-active",
			differs: { dark: "the pressed link is #a6e8de, brighter than --accent-active" },
		},
		{ key: "editorWidget.border", token: "--line" },
	];

	/** The palette's neutrals and red, which are page tokens; the rest of the palette is no token. */
	const PALETTE: Copy[] = [
		{ key: "identifier", token: "--ink" },
		{ key: "invalid", token: "--status-error" },
		{
			key: "comment",
			token: "--ink-faint",
			differs: {
				light: "comments use the editor's faint ink #675f53, not --ink-faint #5f574c",
				dark: "comments use the editor's faint ink #aaa396, not --ink-faint #b8b1a4",
			},
		},
	];

	it.each(MODES)("editor colours copy the %s page tokens", (mode) => {
		const colors = PORTIKUS[mode].colors;
		expect(checkCopies(EDITOR, mode, PAGE[mode], (key) => colors[key])).toEqual([]);
	});

	it.each(MODES)("syntax neutrals and red copy the %s page tokens", (mode) => {
		// Token colours are hex without the '#'.
		const tokens = PORTIKUS[mode].tokens;
		const problems = checkCopies(PALETTE, mode, PAGE[mode], (key) => tokens[key]);
		expect(problems).toEqual([]);
	});
});

describe("the chat's code highlighting (chat/highlight.css)", () => {
	const block = only(parseBlocks(HIGHLIGHT_CSS), ".pk-chat-hl");

	/** The two values of a `light-dark(light, dark)` declaration. */
	function pair(name: string): Record<Mode, string> {
		const value = block.get(name);
		const match = value?.match(
			/^light-dark\(\s*(#[0-9a-f]{3,8})\s*,\s*(#[0-9a-f]{3,8})\s*\)$/,
		);
		if (!match)
			throw new Error(
				`${name} in highlight.css is not light-dark(<hex>, <hex>): ${value}`,
			);
		return { light: match[1] as string, dark: match[2] as string };
	}

	/** Each highlight colour and the editor syntax token whose colour it repeats. */
	const SYNTAX: Record<string, string> = {
		"--hl-keyword": "keyword",
		"--hl-string": "string",
		"--hl-number": "number",
		"--hl-title": "type",
		"--hl-type": "type",
	};

	it.each(MODES)("repeats the editor's %s syntax colours", (mode) => {
		const problems = Object.entries(SYNTAX).flatMap(([name, syntax]) => {
			const actual = hex(pair(name)[mode]);
			const editor = hex(PORTIKUS[mode].tokens[syntax] ?? "");
			return actual === editor
				? []
				: [`${mode} ${name} is ${actual} but the editor's ${syntax} is ${editor}`];
		});
		expect(problems).toEqual([]);
	});

	it("takes its comment colour from the page token, not a copy", () => {
		expect(block.get("--hl-comment")).toBe("var(--ink-faint)");
	});
});

describe("the xterm.js colour schemes (terminal/useXterm.ts)", () => {
	/** xterm option names and the terminal token each copies. */
	const TERMINAL_COPIES: Copy[] = [
		{ key: "background", token: "--terminal-bg" },
		{ key: "foreground", token: "--terminal-fg" },
		{ key: "cursor", token: "--terminal-cursor" },
		{ key: "selectionBackground", token: "--terminal-selection" },
		...["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"].flatMap(
			(name) => [
				{ key: name, token: `--ansi-${name}` },
				{
					key: `bright${name[0]?.toUpperCase()}${name.slice(1)}`,
					token: `--ansi-bright-${name}`,
				},
			],
		),
	];

	/** The scrollbar thumb is --terminal-muted at three opacities; the alpha is the thumb's own. */
	const SCROLLBAR: Copy[] = [
		"scrollbarSliderBackground",
		"scrollbarSliderHoverBackground",
		"scrollbarSliderActiveBackground",
	].map((key) => ({ key, token: "--terminal-muted" }));

	it.each(MODES)("copies the %s terminal tokens", (mode) => {
		const xterm = terminalTheme(mode);
		expect(
			checkCopies(TERMINAL_COPIES, mode, TERMINAL[mode], (key) => xterm[key]),
		).toEqual([]);
	});

	it.each(MODES)("draws the %s scrollbar thumb in --terminal-muted", (mode) => {
		const xterm = terminalTheme(mode);
		expect(
			checkCopies(SCROLLBAR, mode, TERMINAL[mode], (key) => xterm[key], opaque),
		).toEqual([]);
	});

	it("sets every colour in the light and dark schemes", () => {
		expect(Object.keys(terminalTheme("light")).sort()).toEqual(
			Object.keys(terminalTheme("dark")).sort(),
		);
	});
});
