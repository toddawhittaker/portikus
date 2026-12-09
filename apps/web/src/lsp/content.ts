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

/** The first link Monaco would draw to something other than http(s), or any image. */
function refusedLink(markdown: string): Token | undefined {
	let found: Token | undefined;
	marked.walkTokens(marked.lexer(markdown, { ...marked.defaults }), (token) => {
		const refused =
			token.type === "image" ||
			(token.type === "link" && !isSafeLink(token.href ?? ""));
		if (refused && !found) found = token;
	});
	return found;
}

/** Enough rewrites for any real documentation; past it, the whole part is text. */
const MAX_REWRITES = 100;

/**
 * Each link Monaco's own parser would make to anything but http(s), such as
 * the mailto: link it makes of an email address, becomes its text, escaped.
 * Checking the parsed tokens catches what a pattern match on the source
 * misses; if a link cannot be found in the source, the whole part is text.
 */
function plainLinks(markdown: string): string {
	let value = markdown;
	for (let rewrite = 0; rewrite < MAX_REWRITES; rewrite++) {
		const token = refusedLink(value);
		if (!token) return value;
		const at = value.indexOf(token.raw);
		if (at < 0) break;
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
