import { type ChildProcess, spawn } from "node:child_process";
import { isAbsolute, relative, sep } from "node:path";
import {
	MAX_SEARCH_MATCHES,
	PATTERN_INVALID_MESSAGE,
	SEARCH_TIMEOUT_MS,
	type SearchMatch,
	type SearchResponse,
} from "@portikus/contracts";
import { AgentFailure } from "./errors.js";
import { resolveProject } from "./projects.js";

export interface SearchOptions {
	hidden: boolean;
	/** A ripgrep regular expression rather than a literal. */
	regex?: boolean;
	caseSensitive?: boolean;
	wholeWord?: boolean;
	signal?: AbortSignal;
	/** Test seam: receives the ripgrep child as soon as it is spawned. */
	onChild?: (child: ChildProcess) => void;
}

/**
 * How many ripgrep processes may run at once. A browser cancels a superseded
 * search, so only several windows typing together reach this.
 */
export const MAX_RUNNING_SEARCHES = 4;
let runningSearches = 0;

/** The longest slice of any line we return. */
const MAX_LINE_CHARS = 300;

/** How much line text one search may take from ripgrep before it gives up. */
const MAX_TEXT_BYTES = 1024 * 1024;

/** ripgrep's stderr for a pattern it parsed but refused: bad syntax, or too big. */
const REGEX_REFUSED = [
	"regex parse error",
	"compiled regex exceeds size limit",
	"regex could not be compiled",
];

/** How much of ripgrep's stderr is kept, enough for its error heading. */
const STDERR_TAIL_CHARS = 4096;

/** One line of a ripgrep `--json` stream, as much of it as we read. */
interface RgLine {
	type: string;
	data?: {
		path?: { text?: string };
		lines?: { text?: string };
		line_number?: number;
		submatches?: { start?: number; end?: number }[];
	};
}

/**
 * Search one project with ripgrep (STACK.md §10). The query is passed as an
 * argument after `--`, never through a shell, and neither the query nor any
 * match text is logged (STACK.md §15).
 */
export async function searchProject(
	homeDir: string,
	slug: string,
	query: string,
	options: SearchOptions,
): Promise<SearchResponse> {
	const project = await resolveProject(slug, homeDir);
	if (!project.exists) {
		throw new AgentFailure("PROJECT_NOT_FOUND", "no such project");
	}
	if (options.signal?.aborted) {
		return { matches: [], truncated: false };
	}

	const args = searchArgs(options);
	if (options.hidden) {
		args.push("-uu");
	}
	args.push("--", query, project.path);

	// One agent serves one workspace, so this counter is the per-workspace cap.
	if (runningSearches >= MAX_RUNNING_SEARCHES) {
		throw new AgentFailure("BUSY", "too many searches are running");
	}
	const child = spawn("rg", args, {
		stdio: ["ignore", "pipe", "pipe"],
		// An rg config file could otherwise inject flags such as --pre.
		env: { ...process.env, RIPGREP_CONFIG_PATH: "" },
	});
	runningSearches += 1;
	options.onChild?.(child);

	let truncated = false;
	// Once we stop the child ourselves, its exit code means nothing.
	let stopped = false;
	const stop = () => {
		if (!stopped) {
			stopped = true;
			child.kill("SIGKILL");
		}
	};

	const timer = setTimeout(() => {
		truncated = true;
		stop();
	}, SEARCH_TIMEOUT_MS);
	const onAbort = () => stop();
	options.signal?.addEventListener("abort", onAbort, { once: true });

	const collector = new MatchCollector(project.path);
	const handle = (raw: string) => {
		if (collector.accept(raw)) {
			truncated = true;
			stop();
		}
	};

	let buffer = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		buffer += chunk;
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (line.length > 0) {
				handle(line);
			}
			index = buffer.indexOf("\n");
		}
	});
	// Read stderr so a noisy run cannot stall ripgrep; only its tail is kept,
	// to tell a bad pattern from an unreadable file. It is never logged.
	let stderr = "";
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
	});

	try {
		const code = await new Promise<number | null>((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (exitCode) => resolve(exitCode));
		});
		// 0 means matches, 1 means none, 2 an error. An error is either a bad
		// pattern, refused before any file is read, or a path ripgrep could
		// not open (a root-owned Docker volume, say) while it searched the
		// rest; that search ran, so what it found is the answer.
		if (!stopped && code === 2) {
			if (options.regex && REGEX_REFUSED.some((text) => stderr.includes(text))) {
				throw new AgentFailure("PATTERN_INVALID", PATTERN_INVALID_MESSAGE);
			}
		} else if (!stopped && code !== 0 && code !== 1) {
			throw new AgentFailure("SEARCH_FAILED", "search failed");
		}
	} catch (error) {
		if (error instanceof AgentFailure) {
			throw error;
		}
		throw new AgentFailure("SEARCH_FAILED", "search could not be started");
	} finally {
		runningSearches -= 1;
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}

	return { matches: collector.matches.slice(0, MAX_SEARCH_MATCHES), truncated };
}

/** Turns ripgrep's `--json` lines into matches with one line of context each side. */
class MatchCollector {
	readonly matches: SearchMatch[] = [];
	// A context line before a match belongs to that match; one after belongs
	// to the match we last saw. With -C1 there is at most one of each, and a
	// single line can serve as both when two matches are two lines apart.
	private pendingBefore: { line: number; text: string } | undefined;
	// The file ripgrep is currently reporting, from its `begin` message.
	private currentFile: string | undefined;
	// The file the most recent match came from, so context never crosses files.
	private lastMatchFile: string | undefined;
	// Counted before slicing, because that is the text ripgrep made us handle.
	private textBytes = 0;

	constructor(private readonly projectPath: string) {}

	/** Take one line of ripgrep output; true when the search should stop. */
	accept(raw: string): boolean {
		const message = parseRgLine(raw);
		if (message === undefined) {
			return false;
		}
		const data = message.data;
		if (!data) {
			return false;
		}
		if (message.type === "begin" || message.type === "end") {
			this.currentFile = message.type === "begin" ? data.path?.text : undefined;
			this.pendingBefore = undefined;
			return false;
		}
		const lineNumber = data.line_number;
		if (lineNumber === undefined) {
			return false;
		}
		const fullText = stripNewline(data.lines?.text ?? "");
		this.textBytes += Buffer.byteLength(fullText, "utf8");
		if (this.textBytes > MAX_TEXT_BYTES) {
			return true;
		}
		const text = fullText.slice(0, MAX_LINE_CHARS);
		if (message.type === "context") {
			this.addContext(lineNumber, text);
			return false;
		}
		if (message.type !== "match") {
			return false;
		}
		return this.addMatch(data, lineNumber, fullText, text);
	}

	private addContext(lineNumber: number, text: string): void {
		const last = this.matches.at(-1);
		if (
			last &&
			this.currentFile !== undefined &&
			this.currentFile === this.lastMatchFile &&
			isFirstLineAfter(last, lineNumber)
		) {
			last.after.push(text);
		}
		// The same line may still be the `before` of the next match.
		this.pendingBefore = { line: lineNumber, text };
	}

	/** Record a match; true once the result is full. */
	private addMatch(
		data: NonNullable<RgLine["data"]>,
		lineNumber: number,
		fullText: string,
		text: string,
	): boolean {
		// rg reports a path that is not valid UTF-8 as bytes only; without a
		// text path there is nothing safe to return.
		const pathText = data.path?.text;
		const relativePath =
			pathText === undefined ? null : insideProject(this.projectPath, pathText);
		if (pathText === undefined || relativePath === null) {
			this.pendingBefore = undefined;
			return false;
		}
		const before =
			this.currentFile === pathText
				? beforeContext(this.pendingBefore, lineNumber)
				: [];
		this.pendingBefore = undefined;
		this.lastMatchFile = pathText;
		this.matches.push({
			path: relativePath,
			line: lineNumber,
			...matchSpan(fullText, data.submatches?.[0]),
			text,
			before,
			after: [],
		});
		return this.matches.length >= MAX_SEARCH_MATCHES;
	}
}

function parseRgLine(raw: string): RgLine | undefined {
	try {
		return JSON.parse(raw) as RgLine;
	} catch {
		return undefined;
	}
}

/**
 * The ripgrep flags for one search, before `--` and the pattern. `-P` (PCRE2)
 * is never used: its backtracking can run away on a hostile pattern, while
 * the default engine is linear time (SPEC.md §11.5).
 */
export function searchArgs(options: SearchOptions): string[] {
	const args = ["--json", "-C1", "--max-filesize", "1M", "--no-follow"];
	if (!options.regex) args.push("-F");
	args.push(options.caseSensitive ? "-s" : "-i");
	if (options.wholeWord) args.push("-w");
	return args;
}

/** Where the first submatch starts and how many characters it covers. */
function matchSpan(
	lineText: string,
	submatch: { start?: number; end?: number } | undefined,
): { column: number; length?: number } {
	const start = submatch?.start ?? 0;
	const column = toColumn(lineText, start);
	// Without an end the browser falls back to the query's own length.
	if (submatch?.end === undefined) return { column };
	const end = Math.max(start, submatch.end);
	return { column, length: toColumn(lineText, end) - column };
}

/**
 * ripgrep reports the match start as a byte offset; the API returns a
 * 1-based character offset (packages/contracts/src/search.ts).
 */
function toColumn(lineText: string, byteStart: number): number {
	const prefix = Buffer.from(lineText, "utf8").subarray(0, byteStart);
	return prefix.toString("utf8").length + 1;
}

function stripNewline(text: string): string {
	return text.replace(/\r?\n$/, "");
}

/** A path relative to the project, or null when it is not inside it. */
function insideProject(projectPath: string, path: string): string | null {
	const relativePath = relative(projectPath, path);
	if (
		relativePath === "" ||
		isAbsolute(relativePath) ||
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`)
	) {
		return null;
	}
	return relativePath;
}

/** The line right after a match that has no after-context yet. */
function isFirstLineAfter(
	match: { line: number; after: string[] },
	line: number,
): boolean {
	return line === match.line + 1 && match.after.length === 0;
}

/** The context line right before a match, when it was the last one seen. */
function beforeContext(
	pending: { line: number; text: string } | undefined,
	line: number,
): string[] {
	return pending && pending.line === line - 1 ? [pending.text] : [];
}
