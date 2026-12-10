/**
 * File names in a reply that open the file (SPEC.md §10.8). Matching is in
 * two steps: a rehype step marks text that is written like a path, and the
 * reply decides at draw time whether that path is a file the page already
 * knows. Only marks are added to the parsed document, never HTML, so the
 * reply's text-only rules still hold (SPEC.md §24.3).
 */
import type { GitStatus, TreeResponse } from "@portikus/contracts";
import { projectPath } from "./toolView.js";

/** A project file a reply names, with the line it points at if any. */
export interface FileRef {
	path: string;
	line?: number;
}

/** Where a marked candidate keeps its text as written. */
export const FILE_MARK = "dataChatFile";

/**
 * The project file a piece of text names, or null. `path`, `./path`,
 * `/home/student/projects/<slug>/path` and any of them with `:line` or
 * `:line:column` are read; a home path, a URL, or a path that leaves the
 * project is not.
 */
export function parseFileRef(text: string, slug: string | undefined): FileRef | null {
	const written = text.trim();
	if (written === "" || /\s/.test(written) || written.startsWith("~")) return null;
	const match = /^(.*?)(?::(\d+)(?::\d+)?)?$/.exec(written);
	const raw = match?.[1] ?? "";
	if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
	const path = projectPath(slug, raw);
	if (path === null || path === "") return null;
	const line = match?.[2] === undefined ? undefined : Number(match[2]);
	return line === undefined || line < 1 ? { path } : { path, line };
}

/** Punctuation that ends a sentence or wraps a word, not part of a path. */
const LEADING = /^[("'“‘[<]+/;
const TRAILING = /[)"'”’\]>,;:!?.]+$/;

/**
 * The words in prose that are written like a path: they hold a `/`, or a
 * `.` followed by a letter or digit, as a file name's extension does. Each
 * is given by its place in the text with surrounding punctuation left out.
 * Bare words are never candidates in prose, so a file named like a common
 * word does not turn the word into a link everywhere.
 */
export function proseCandidates(text: string): { start: number; end: number }[] {
	const found: { start: number; end: number }[] = [];
	for (const word of text.matchAll(/\S+/g)) {
		const lead = LEADING.exec(word[0])?.[0].length ?? 0;
		const core = word[0].slice(lead).replace(TRAILING, "");
		if (core === "" || !/\/|\.[a-z0-9]/i.test(core)) continue;
		const start = (word.index ?? 0) + lead;
		found.push({ start, end: start + core.length });
	}
	return found;
}

interface HastNode {
	type: string;
	tagName?: string;
	value?: string;
	properties?: Record<string, unknown>;
	children?: HastNode[];
}

function mark(text: string, children: HastNode[]): HastNode {
	return {
		type: "element",
		tagName: "span",
		properties: { [FILE_MARK]: text },
		children,
	};
}

function splitText(value: string): HastNode[] {
	const parts: HastNode[] = [];
	let at = 0;
	for (const { start, end } of proseCandidates(value)) {
		if (start > at) parts.push({ type: "text", value: value.slice(at, start) });
		const word = value.slice(start, end);
		parts.push(mark(word, [{ type: "text", value: word }]));
		at = end;
	}
	if (at < value.length) parts.push({ type: "text", value: value.slice(at) });
	return parts;
}

/**
 * Inline code whose whole text is one word, and path-like words in prose,
 * are marked. Code blocks are left alone: they are code to read and copy,
 * and their text is highlighted as written. Text inside a link already
 * goes somewhere, so it is left alone too.
 */
function markNode(node: HastNode): void {
	if (!node.children) return;
	const next: HastNode[] = [];
	for (const child of node.children) {
		if (child.type === "text" && child.value !== undefined) {
			next.push(...splitText(child.value));
		} else if (child.type === "element" && child.tagName === "code") {
			const only = child.children?.length === 1 ? child.children[0] : undefined;
			const text = only?.type === "text" ? (only.value ?? "") : "";
			next.push(text !== "" && !/\s/.test(text.trim()) ? mark(text, [child]) : child);
		} else {
			if (
				child.type === "element" &&
				child.tagName !== "pre" &&
				child.tagName !== "a"
			) {
				markNode(child);
			}
			next.push(child);
		}
	}
	node.children = next;
}

/** The rehype step that marks a reply's path-like text. */
export function rehypeFileMarks() {
	return (tree: HastNode) => markNode(tree);
}

/** The files a project is known to have, and which of them Git sees as changed. */
export interface KnownFiles {
	files: ReadonlySet<string>;
	changed: ReadonlySet<string>;
}

/**
 * What the page already knows exists: every file in the tree listings it has
 * fetched, and every path Git reports as changed but not deleted. A file in
 * a folder the tree has not opened is unknown, so it stays plain text.
 */
export function knownFiles(
	listings: Iterable<[dir: string, pages: TreeResponse[]]>,
	git: GitStatus | undefined,
): KnownFiles {
	const files = new Set<string>();
	const changed = new Set<string>();
	for (const [dir, pages] of listings) {
		for (const page of pages) {
			for (const entry of page.entries) {
				if (entry.type === "file")
					files.add(dir === "" ? entry.name : `${dir}/${entry.name}`);
			}
		}
	}
	for (const entry of git?.entries ?? []) {
		if (entry.x === "D" || entry.y === "D") continue;
		files.add(entry.path);
		changed.add(entry.path);
	}
	return { files, changed };
}
