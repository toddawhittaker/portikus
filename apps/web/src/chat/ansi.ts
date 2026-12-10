/**
 * Turns the output of a `!` shell command into text runs (SPEC.md §10.8).
 *
 * The output is a program's bytes, so nothing in it is trusted: the result is
 * plain strings plus a class name taken from a fixed table. The caller renders
 * the strings as React text and the class names as `className`, never as markup
 * and never as a style string built from the output.
 *
 * Kept: the Select Graphic Rendition (SGR) codes for the eight standard and
 * eight bright foreground and background colours, bold, dim and the resets
 * that end them. Consumed without effect: 256-colour and truecolour codes (the
 * text stays, unstyled) and every other SGR code. Dropped: every other escape
 * sequence (cursor moves, erase, titles, hyperlinks, character sets) and every
 * other control character. A carriage return that is not part of a line ending
 * returns to the start of the line, so the text it overwrote is dropped, as a
 * progress line looks in a terminal once it has finished. Newlines and tabs
 * stay.
 */

export interface AnsiRun {
	text: string;
	/** Space-separated `pk-ansi-*` classes, or "" for text with no style. */
	className: string;
}

const COLOURS = [
	"black",
	"red",
	"green",
	"yellow",
	"blue",
	"magenta",
	"cyan",
	"white",
] as const;

interface Style {
	bold: boolean;
	dim: boolean;
	fg: string | null;
	bg: string | null;
}

const PLAIN: Style = { bold: false, dim: false, fg: null, bg: null };

const ESC = "\x1b";

/** A character that is neither text nor a tab or newline: escape, C0, DEL, C1. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point
const SPECIAL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function classNameOf(style: Style): string {
	const names: string[] = [];
	if (style.bold) names.push("pk-ansi-bold");
	if (style.dim) names.push("pk-ansi-dim");
	if (style.fg !== null) names.push(`pk-ansi-fg-${style.fg}`);
	if (style.bg !== null) names.push(`pk-ansi-bg-${style.bg}`);
	return names.join(" ");
}

function colourName(index: number, bright: boolean): string {
	return `${bright ? "bright-" : ""}${COLOURS[index]}`;
}

/** The codes that set or clear one style flag, or all of them (0). */
const SIMPLE: Record<number, Partial<Style>> = {
	0: PLAIN,
	1: { bold: true },
	2: { dim: true },
	22: { bold: false, dim: false },
	39: { fg: null },
	49: { bg: null },
};

/** Sets the colour a 30-37, 40-47, 90-97 or 100-107 code names; false for any other code. */
function setColour(style: Style, code: number): boolean {
	const ranges: [number, "fg" | "bg", boolean][] = [
		[30, "fg", false],
		[40, "bg", false],
		[90, "fg", true],
		[100, "bg", true],
	];
	for (const [first, ground, bright] of ranges) {
		if (code >= first && code < first + 8) {
			style[ground] = colourName(code - first, bright);
			return true;
		}
	}
	return false;
}

/** The style after an SGR sequence whose parameters are `params` ("1;31", ""). */
function applySgr(style: Style, params: string): Style {
	const next = { ...style };
	const parts = params === "" ? ["0"] : params.split(";");
	for (let at = 0; at < parts.length; at += 1) {
		const part = parts[at] ?? "";
		// A colon form such as 38:2::255:0:0 is one self-contained parameter.
		if (part.includes(":")) continue;
		const code = part === "" ? 0 : Number(part);
		if (setColour(next, code)) continue;
		const simple = SIMPLE[code];
		if (simple) Object.assign(next, simple);
		else if (code === 38 || code === 48 || code === 58) {
			// 256-colour (5;n) and truecolour (2;r;g;b): consume, do not style.
			const kind = parts[at + 1];
			at += kind === "5" ? 2 : kind === "2" ? 4 : 0;
		}
	}
	return next;
}

/** Reads a CSI sequence whose parameter bytes start at `from`. */
function readCsi(input: string, from: number): { end: number; sgr: string | null } {
	let at = from;
	while (at < input.length && /[\x30-\x3f]/.test(input[at] as string)) at += 1;
	const params = input.slice(from, at);
	const intermediatesAt = at;
	while (at < input.length && /[\x20-\x2f]/.test(input[at] as string)) at += 1;
	const final = input[at];
	if (final === undefined || !/[\x40-\x7e]/.test(final)) {
		// Unterminated, or cut off by another character: drop what was read.
		return { end: at, sgr: null };
	}
	const isSgr = final === "m" && at === intermediatesAt && /^[0-9;:]*$/.test(params);
	return { end: at + 1, sgr: isSgr ? params : null };
}

/** Reads a string sequence (title, hyperlink, device control) whose body starts at `from`. */
function readString(input: string, from: number): number {
	// BEL or ST ends it. A line break ends it too, so a stray opener cannot
	// swallow the rest of the output.
	for (let at = from; at < input.length; at += 1) {
		const char = input[at];
		if (char === "\x07") return at + 1;
		if (char === ESC && input[at + 1] === "\\") return at + 2;
		if (char === "\n") return at;
	}
	return input.length;
}

/** Where the escape sequence that starts at `start` (an ESC) ends, and its SGR parameters. */
function readEscape(input: string, start: number): { end: number; sgr: string | null } {
	const kind = input[start + 1];
	if (kind === undefined) return { end: input.length, sgr: null };
	if (kind === "[") return readCsi(input, start + 2);
	if (kind === "]" || kind === "P" || kind === "X" || kind === "^" || kind === "_") {
		return { end: readString(input, start + 2), sgr: null };
	}
	// Intermediate bytes then one final byte: a character set, a keypad mode.
	// A control character (a newline, another ESC) is never part of it, so the
	// sequence stops before it and the character is kept.
	let at = start + 1;
	while (at < input.length && /[\x20-\x2f]/.test(input[at] as string)) at += 1;
	if (at < input.length && /[\x00-\x1f\x7f]/.test(input[at] as string)) {
		return { end: at, sgr: null };
	}
	return { end: Math.min(at + 1, input.length), sgr: null };
}

/** Drops the text on the current (last) line, for a carriage return. */
function returnToLineStart(runs: AnsiRun[]): void {
	while (runs.length > 0) {
		const last = runs[runs.length - 1] as AnsiRun;
		const newline = last.text.lastIndexOf("\n");
		if (newline >= 0) {
			last.text = last.text.slice(0, newline + 1);
			return;
		}
		runs.pop();
	}
}

export function parseAnsi(input: string): AnsiRun[] {
	const runs: AnsiRun[] = [];
	let style: Style = PLAIN;
	let className = "";
	const push = (text: string): void => {
		if (text === "") return;
		const last = runs[runs.length - 1];
		if (last && last.className === className) last.text += text;
		else runs.push({ text, className });
	};

	SPECIAL.lastIndex = 0;
	let from = 0;
	for (;;) {
		const found = SPECIAL.exec(input);
		push(input.slice(from, found ? found.index : input.length));
		if (!found) break;
		const at = found.index;
		const char = input[at] as string;
		from = at + 1;
		if (char === ESC || char === "\x9b" || char === "\x9d") {
			// C1 CSI and OSC are the one-character forms of ESC [ and ESC ].
			const { end, sgr } =
				char === ESC
					? readEscape(input, at)
					: char === "\x9b"
						? readCsi(input, at + 1)
						: { end: readString(input, at + 1), sgr: null };
			if (sgr !== null) {
				style = applySgr(style, sgr);
				className = classNameOf(style);
			}
			from = end;
		} else if (char === "\r") {
			if (input[at + 1] !== "\n") returnToLineStart(runs);
		}
		SPECIAL.lastIndex = from;
	}
	return runs;
}
