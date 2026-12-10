/**
 * Hover and completion text is untrusted: it can come from a docstring in a
 * file the student copied (SPEC.md §13.6, §24.3). It is shown as Markdown
 * that is never trusted and never HTML, with only http(s) links and no images.
 */
import type * as Monaco from "monaco-editor";
import { Marked, type Token } from "monaco-editor/base/common/marked/marked.js";
import type { MarkedString, MarkupContent } from "vscode-languageserver-protocol";
import { isSafeLink, sanitizeMarkdown } from "../markdown/sanitize.js";

/** Escaping "@" keeps an email address from becoming a mailto: link. */
function escapeMarkdown(text: string): string {
	return text.replace(/[\\`*_{}[\]()#+\-.!<>|~@]/g, "\\$&");
}

/** The parser Monaco itself draws hovers and suggestion details with. */
const marked = new Marked();

function isRefused(token: Token): boolean {
	return (
		token.type === "image" || (token.type === "link" && !isSafeLink(token.href ?? ""))
	);
}

/** A token's children in source order: inline tokens, list items, or table cells. */
function childrenOf(token: Token): Token[] {
	const cells = [...(token.header ?? []), ...(token.rows ?? []).flat()];
	return [
		...(token.tokens ?? []),
		...(token.items ?? []),
		...cells.flatMap((cell) => cell.tokens),
	];
}

function holdsRefused(token: Token): boolean {
	return isRefused(token) || childrenOf(token).some(holdsRefused);
}

type Found = { token: Token; at: number } | "unplaced" | undefined;

/**
 * The first refused token in `tokens` and where it starts in `source`. Each
 * token is looked for after the one before it, so an earlier code span with
 * the same text is passed over. "unplaced" when a token's source cannot be
 * found as written.
 */
function firstRefused(tokens: Token[], source: string, offset: number): Found {
	let cursor = 0;
	for (const token of tokens) {
		const at = source.indexOf(token.raw, cursor);
		// An http(s) autolink's text comes back HTML-escaped; only a refused link must be placed.
		if (at < 0) {
			if (holdsRefused(token)) return "unplaced";
			continue;
		}
		if (isRefused(token)) return { token, at: offset + at };
		const inner = firstRefused(childrenOf(token), token.raw, offset + at);
		if (inner) return inner;
		cursor = at + token.raw.length;
	}
	return undefined;
}

/** The first link Monaco would draw to something other than http(s), or any image. */
function refusedLink(markdown: string): Found {
	return firstRefused(marked.lexer(markdown, { ...marked.defaults }), markdown, 0);
}

/** Enough rewrites for any real documentation; past it, the whole part is text. */
const MAX_REWRITES = 100;

/**
 * Each link Monaco's own parser would make to anything but http(s), such as
 * the mailto: link it makes of an email address, becomes its text, escaped.
 * Checking the parsed tokens catches what a pattern match on the source
 * misses. Each link is rewritten where it stands, so a code span with the same
 * text keeps it; if a link cannot be found in the source, the whole part is text.
 */
function plainLinks(markdown: string): string {
	let value = markdown;
	for (let rewrite = 0; rewrite < MAX_REWRITES; rewrite++) {
		const found = refusedLink(value);
		if (!found) return value;
		if (found === "unplaced") break;
		const { token, at } = found;
		const text = escapeMarkdown(token.text ?? "");
		value = value.slice(0, at) + text + value.slice(at + token.raw.length);
	}
	return escapeMarkdown(markdown);
}

function fence(language: string, value: string): string {
	const name = language.replace(/[^\w+-]/g, "");
	return `\`\`\`${name}\n${value.replace(/```/g, "` ` `")}\n\`\`\``;
}

function untrusted(value: string): Monaco.IMarkdownString {
	return { value, isTrusted: false, supportHtml: false, supportThemeIcons: false };
}

/** Any LSP hover or documentation content as untrusted Monaco Markdown. */
export function toMarkdown(
	content: MarkupContent | MarkedString | MarkedString[] | string,
): Monaco.IMarkdownString[] {
	const parts = Array.isArray(content) ? content : [content];
	return parts
		.map((part) => {
			if (typeof part === "string") return sanitizeMarkdown(part);
			if ("kind" in part) {
				return part.kind === "markdown"
					? sanitizeMarkdown(part.value)
					: escapeMarkdown(part.value);
			}
			return fence(part.language, part.value);
		})
		.filter((value) => value.trim() !== "")
		.map(plainLinks)
		.map(untrusted);
}
