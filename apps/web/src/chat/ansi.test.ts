import { describe, expect, it } from "vitest";
import { parseAnsi } from "./ansi";

const ESC = "\x1b";
const text = (input: string) =>
	parseAnsi(input)
		.map((run) => run.text)
		.join("");

describe("parseAnsi: colours and styles", () => {
	it("returns plain text as one unstyled run", () => {
		expect(parseAnsi("hello\nworld\ttab")).toEqual([
			{ text: "hello\nworld\ttab", className: "" },
		]);
	});

	it("returns no runs for no output", () => {
		expect(parseAnsi("")).toEqual([]);
	});

	it("styles a standard foreground and ends it with a reset", () => {
		expect(parseAnsi(`a${ESC}[31mred${ESC}[0mb`)).toEqual([
			{ text: "a", className: "" },
			{ text: "red", className: "pk-ansi-fg-red" },
			{ text: "b", className: "" },
		]);
	});

	it.each([
		[30, "black"],
		[31, "red"],
		[32, "green"],
		[33, "yellow"],
		[34, "blue"],
		[35, "magenta"],
		[36, "cyan"],
		[37, "white"],
	])("maps foreground %i to %s and background %i+10 likewise", (code, name) => {
		expect(parseAnsi(`${ESC}[${code}mx`)[0]?.className).toBe(`pk-ansi-fg-${name}`);
		expect(parseAnsi(`${ESC}[${code + 10}mx`)[0]?.className).toBe(`pk-ansi-bg-${name}`);
		expect(parseAnsi(`${ESC}[${code + 60}mx`)[0]?.className).toBe(
			`pk-ansi-fg-bright-${name}`,
		);
		expect(parseAnsi(`${ESC}[${code + 70}mx`)[0]?.className).toBe(
			`pk-ansi-bg-bright-${name}`,
		);
	});

	it("combines parameters in one sequence", () => {
		expect(parseAnsi(`${ESC}[1;31;44mx`)).toEqual([
			{ text: "x", className: "pk-ansi-bold pk-ansi-fg-red pk-ansi-bg-blue" },
		]);
	});

	it("takes bold and dim, and 22 ends both", () => {
		expect(parseAnsi(`${ESC}[1mA${ESC}[2mB${ESC}[22mC`)).toEqual([
			{ text: "A", className: "pk-ansi-bold" },
			{ text: "B", className: "pk-ansi-bold pk-ansi-dim" },
			{ text: "C", className: "" },
		]);
	});

	it("ends one colour with 39 or 49 and leaves the other", () => {
		expect(parseAnsi(`${ESC}[31;42mA${ESC}[39mB${ESC}[49mC`)).toEqual([
			{ text: "A", className: "pk-ansi-fg-red pk-ansi-bg-green" },
			{ text: "B", className: "pk-ansi-bg-green" },
			{ text: "C", className: "" },
		]);
	});

	it("treats ESC[m as a reset", () => {
		expect(parseAnsi(`${ESC}[31mA${ESC}[mB`)).toEqual([
			{ text: "A", className: "pk-ansi-fg-red" },
			{ text: "B", className: "" },
		]);
	});

	it("nests: a later colour replaces an earlier one and bold stays", () => {
		expect(parseAnsi(`${ESC}[1m${ESC}[31mA${ESC}[32mB${ESC}[0m`)).toEqual([
			{ text: "A", className: "pk-ansi-bold pk-ansi-fg-red" },
			{ text: "B", className: "pk-ansi-bold pk-ansi-fg-green" },
		]);
	});

	it("joins neighbours with the same style into one run", () => {
		expect(parseAnsi(`${ESC}[31mA${ESC}[31mB${ESC}[1m${ESC}[22mC`)).toEqual([
			{ text: "ABC", className: "pk-ansi-fg-red" },
		]);
	});

	it("keeps a style across lines until it is reset", () => {
		expect(parseAnsi(`${ESC}[32mA\nB${ESC}[0m\nC`)).toEqual([
			{ text: "A\nB", className: "pk-ansi-fg-green" },
			{ text: "\nC", className: "" },
		]);
	});

	it("ends an unterminated style at the end of the output, with the text kept", () => {
		expect(parseAnsi(`${ESC}[31mred`)).toEqual([
			{ text: "red", className: "pk-ansi-fg-red" },
		]);
	});

	it("ignores 256-colour and truecolour codes, keeps the text, and still reads what follows", () => {
		expect(parseAnsi(`${ESC}[38;5;196mA${ESC}[0m`)).toEqual([
			{ text: "A", className: "" },
		]);
		expect(parseAnsi(`${ESC}[48;2;10;20;30mA`)).toEqual([{ text: "A", className: "" }]);
		// The 31 after the extended colour is a real parameter; the 5 and 196 are not.
		expect(parseAnsi(`${ESC}[1;38;5;196;31mA`)).toEqual([
			{ text: "A", className: "pk-ansi-bold pk-ansi-fg-red" },
		]);
		// The 1 inside 38;2;1;2;3 is a colour channel, not bold.
		expect(parseAnsi(`${ESC}[38;2;1;2;3mA`)).toEqual([{ text: "A", className: "" }]);
		expect(parseAnsi(`${ESC}[38:2::1:2:3mA`)).toEqual([{ text: "A", className: "" }]);
	});

	it("ignores SGR codes it does not style", () => {
		expect(parseAnsi(`${ESC}[3;4;7;9mA`)).toEqual([{ text: "A", className: "" }]);
	});

	it("renders the Vitest line from a coloured run with no escape left", () => {
		const line = `${ESC}[1m${ESC}[46m RUN ${ESC}[49m${ESC}[22m ${ESC}[36mv5.1.2 ${ESC}[39m${ESC}[90m/home/student/projects/demo-portfolio${ESC}[39m`;
		expect(parseAnsi(line)).toEqual([
			{ text: " RUN ", className: "pk-ansi-bold pk-ansi-bg-cyan" },
			{ text: " ", className: "" },
			{ text: "v5.1.2 ", className: "pk-ansi-fg-cyan" },
			{
				text: "/home/student/projects/demo-portfolio",
				className: "pk-ansi-fg-bright-black",
			},
		]);
	});
});

describe("parseAnsi: other sequences are dropped", () => {
	it.each([
		["cursor up", `A${ESC}[2AB`],
		["cursor position", `A${ESC}[10;20HB`],
		["erase in line", `A${ESC}[2KB`],
		["erase display", `A${ESC}[2JB`],
		["private mode (hide cursor)", `A${ESC}[?25lB`],
		["private mode with an intermediate", `A${ESC}[?1049hB`],
		["a sequence with an intermediate byte", `A${ESC}[0 qB`],
		["a non-SGR sequence ending in m", `A${ESC}[>4;2mB`],
		["OSC title ended by BEL", `A${ESC}]0;my title\x07B`],
		["OSC title ended by ST", `A${ESC}]2;my title${ESC}\\B`],
		[
			"OSC 8 hyperlink around text",
			`A${ESC}]8;;https://example.com\x07${ESC}]8;;\x07B`,
		],
		["a character-set selection", `A${ESC}(BB`],
		["a keypad mode", `A${ESC}=B`],
		["a device control string", `A${ESC}Pq#0;2;0;0;0${ESC}\\B`],
		["the one-character CSI", `A\x9b2KB`],
		["the one-character OSC", `A\x9d0;title\x07B`],
		["a bell", "A\x07B"],
		["a backspace", "A\bB"],
		["a NUL and a delete", "A\x00\x7fB"],
	])("%s", (_name, input) => {
		expect(parseAnsi(input)).toEqual([{ text: "AB", className: "" }]);
	});

	it("keeps the text inside an OSC 8 hyperlink and drops the address", () => {
		const out = `${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\`;
		expect(parseAnsi(out)).toEqual([{ text: "link", className: "" }]);
	});

	it("drops an unterminated sequence at the end without touching earlier text", () => {
		expect(text(`ok${ESC}[`)).toBe("ok");
		expect(text(`ok${ESC}[12`)).toBe("ok");
		expect(text(`ok${ESC}`)).toBe("ok");
		expect(text(`ok${ESC}]0;never ended`)).toBe("ok");
	});

	it("stops an unterminated sequence at the next escape or character that cannot be part of it", () => {
		expect(parseAnsi(`${ESC}[1${ESC}[31mred`)).toEqual([
			{ text: "red", className: "pk-ansi-fg-red" },
		]);
		expect(text(`${ESC}[12é`)).toBe("é");
	});

	it("does not let a stray title opener swallow the lines after it", () => {
		expect(text(`A${ESC}]0;title\nB\nC`)).toBe("A\nB\nC");
	});

	it("keeps newlines and tabs, and joins CR LF into a newline", () => {
		expect(text("a\tb\r\nc\nd")).toBe("a\tb\nc\nd");
	});

	it("drops the line a bare carriage return overwrites", () => {
		expect(text("50%\r100%\ndone")).toBe("100%\ndone");
		expect(text("first\nspin |\rspin /\rspin -")).toBe("first\nspin -");
		expect(parseAnsi(`${ESC}[32mold\rnew${ESC}[0m`)).toEqual([
			{ text: "new", className: "pk-ansi-fg-green" },
		]);
		expect(text("\rA")).toBe("A");
	});
});

describe("parseAnsi: output is only ever text", () => {
	it("keeps markup as literal text", () => {
		const html = `<script>alert(1)</script><img src=x onerror=alert(1)>`;
		expect(parseAnsi(html)).toEqual([{ text: html, className: "" }]);
		expect(parseAnsi(`${ESC}[31m${html}`)).toEqual([
			{ text: html, className: "pk-ansi-fg-red" },
		]);
	});

	it("builds class names only from the fixed table", () => {
		const hostile = `${ESC}[31;"onmouseover=alert(1)mx${ESC}[999;31;1337mY${ESC}[red;blue mZ`;
		for (const run of parseAnsi(hostile)) {
			expect(run.className).toMatch(/^(pk-ansi-[a-z-]+)?( pk-ansi-[a-z-]+)*$/);
		}
	});

	it("handles a large output in one pass", () => {
		const big = `${ESC}[31mline${ESC}[0m\n`.repeat(5000);
		const runs = parseAnsi(big);
		expect(runs.length).toBeLessThanOrEqual(10_001);
		expect(text(big)).toBe("line\n".repeat(5000));
	});
});

describe("parseAnsi: an escape sequence stops at a control character", () => {
	it("keeps the newline after an ESC that ends a line", () => {
		expect(text(`A${ESC}\nB`)).toBe("A\nB");
		expect(text(`A${ESC}\r\nB`)).toBe("A\nB");
	});

	it("keeps the newline after an ESC with intermediate bytes", () => {
		expect(text(`A${ESC}(\nB`)).toBe("A\nB");
	});

	it("keeps a newline that cuts off a CSI sequence", () => {
		expect(text(`A${ESC}[12\nB`)).toBe("A\nB");
	});

	it("starts a new sequence at a second ESC", () => {
		expect(parseAnsi(`${ESC}${ESC}[31mred`)).toEqual([
			{ text: "red", className: "pk-ansi-fg-red" },
		]);
	});
});
