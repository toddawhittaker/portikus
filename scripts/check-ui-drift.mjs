#!/usr/bin/env node
// Fails when a stylesheet or component brings back a UI shape that was
// unified on purpose: the old tag chip, a hand-made switch, or a font size
// that is not on the type scale (docs/DESIGN.md, "Type"; packages/ui theme).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Where the checks look. The design mockups under design/ mirror an external
// tool and are left alone.
const ROOTS = /^(apps|packages|e2e)\//;
const SOURCE = /\.(ts|tsx|mts|js|mjs|css|html)$/;
const STYLE_ROOTS = /^(apps\/web\/src|packages\/ui\/src)\//;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SWITCH_HOME = "packages/ui/src/primitives/Switch.tsx";

// A font size is on the scale when it is a type token, inherited, relative to
// the parent (em), or the density token, which is itself 13 or 14 px. A
// `--text-*--line-height` token is a line height, not a size.
const SIZE_OK = [
	/^var\(--text-(?![a-z0-9-]*--)[a-z0-9-]+\)$/,
	/^inherit$/,
	/^\d*\.?\d+em$/,
	/^var\(--pk-font\)$/,
];

// Blanks comments, keeping every newline so line numbers stay true.
function withoutComments(css) {
	return css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
}

function lineOf(src, index) {
	let line = 1;
	for (let i = 0; i < index; i++) if (src.charCodeAt(i) === 10) line++;
	return line;
}

function checkPkTag(path, src, hits) {
	const re = /(?<![\w-])pk-tag(?![A-Za-z0-9_])/g;
	for (const m of src.matchAll(re)) {
		hits.push({
			path,
			line: lineOf(src, m.index),
			message: "the pk-tag class was removed; use <Badge> from @portikus/ui",
		});
	}
}

function checkSwitch(path, src, hits) {
	// A stylesheet may select the real switch; only markup can make a second one.
	if (path !== SWITCH_HOME && !TEST_FILE.test(path) && !path.endsWith(".css")) {
		const re = /\brole\s*[=:]\s*\{?\s*["'`]switch["'`]/g;
		for (const m of src.matchAll(re)) {
			hits.push({
				path,
				line: lineOf(src, m.index),
				message: `role="switch" belongs to Switch; use <Switch> from @portikus/ui`,
			});
		}
	}
	if (!path.endsWith(".css")) return;
	const css = withoutComments(src);
	for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const [, selector = "", body = ""] = m;
		if (!/checkbox/i.test(selector)) continue;
		const appearance = /(?<![\w-])appearance\s*:\s*none/.exec(body);
		if (!appearance) continue;
		const at = m.index + m[0].indexOf(body) + appearance.index;
		hits.push({
			path,
			line: lineOf(css, at),
			message:
				"a checkbox with appearance: none is a hand-made switch; use <Switch> from @portikus/ui",
		});
	}
}

function checkFontSize(path, src, hits) {
	if (!STYLE_ROOTS.test(path)) return;
	if (path.endsWith(".css")) {
		const css = withoutComments(src);
		for (const m of css.matchAll(/(?<![\w-])font-size\s*:\s*([^;}]+)/g)) {
			const value = (m[1] ?? "").replace(/\s*!important\s*$/, "").trim();
			if (SIZE_OK.some((re) => re.test(value))) continue;
			hits.push({
				path,
				line: lineOf(css, m.index),
				message: `font-size: ${value} is off the type scale; use var(--text-xs) to var(--text-2xl) (packages/ui/src/theme.css)`,
			});
		}
	} else if (/\.tsx?$/.test(path)) {
		// An arbitrary Tailwind size in px, rem or pt, e.g. text-[11px] or text-[0.8rem].
		for (const m of src.matchAll(/\btext-\[[^\]]*\d(?:px|rem|pt)\]/g)) {
			hits.push({
				path,
				line: lineOf(src, m.index),
				message: `${m[0]} is off the type scale; use text-xs to text-2xl (packages/ui/src/theme.css)`,
			});
		}
		// An inline size in a style prop: a bare number, or a px, rem or pt
		// literal. A library option such as xterm's `fontSize: 13` is not a
		// style prop and is left alone.
		if (path.endsWith(".tsx")) {
			const size =
				/\bfontSize\s*:\s*(?:\d*\.?\d+(?:px|rem|pt)?\b|["'`]\s*\d*\.?\d+(?:px|rem|pt)\s*["'`])/g;
			for (const prop of src.matchAll(/\bstyle=\{\{[\s\S]*?\}\}/g)) {
				for (const m of prop[0].matchAll(size)) {
					hits.push({
						path,
						line: lineOf(src, prop.index + m.index),
						message: `${m[0]} is off the type scale; use a text-xs to text-2xl class or var(--text-xs) to var(--text-2xl) (packages/ui/src/theme.css)`,
					});
				}
			}
		}
	}
}

export function scanFile(path, src) {
	if (!ROOTS.test(path) || !SOURCE.test(path)) return [];
	const hits = [];
	checkPkTag(path, src, hits);
	checkSwitch(path, src, hits);
	checkFontSize(path, src, hits);
	return hits;
}

function main() {
	const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
		.split("\n")
		.filter((f) => f && ROOTS.test(f) && SOURCE.test(f));
	const hits = [];
	for (const f of files) {
		let src;
		try {
			src = readFileSync(f, "utf8");
		} catch {
			continue; // listed but deleted in the working tree
		}
		hits.push(...scanFile(f, src));
	}
	for (const h of hits) console.log(`${h.path}:${h.line}: ${h.message}`);
	if (hits.length > 0) {
		console.error(`\n${hits.length} UI drift problem(s). Fix each as named above.`);
		process.exit(1);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
