import {
	ChatImageMediaType,
	type ChatToolOutputPart,
	decodedBase64Bytes,
	MAX_CHAT_IMAGE_BYTES,
	MAX_CHAT_SERVER_FRAME_BYTES,
} from "@portikus/contracts";
import type { z } from "zod";

/**
 * What a tool row is built from, shared by both drivers' mappers (SPEC.md
 * §10.8): titles, shortened inputs and image parts.
 */

export type Block = Record<string, unknown>;

export function stringOf(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

const MAX_TITLE_CHARS = 200;

/** A row or card title, cut to what one line shows. */
export function shortTitle(text: string): string {
	return text.length > MAX_TITLE_CHARS
		? `${text.slice(0, MAX_TITLE_CHARS - 1)}…`
		: text;
}

/** One image block as a tool output part; anything SVG or unknown is text. */
export function imagePart(block: Block): ChatToolOutputPart {
	const source = (block.source ?? {}) as Block;
	const mediaType = ChatImageMediaType.safeParse(source.media_type);
	const data = stringOf(source.data);
	if (!mediaType.success || source.type !== "base64" || data === undefined) {
		return { type: "text", text: "[image in a format the chat does not show]" };
	}
	if (decodedBase64Bytes(data) > MAX_CHAT_IMAGE_BYTES) {
		return { type: "imageOmitted", mediaType: mediaType.data };
	}
	return { type: "image", mediaType: mediaType.data, data };
}

/** Anything JSON can carry, as the contract's `z.json()` fields expect. */
export type Json = z.infer<ReturnType<typeof z.json>>;

function asJson(value: unknown): Json {
	return JSON.parse(JSON.stringify(value ?? null)) as Json;
}

/**
 * Most bytes a card's input may take, so a snapshot holding many open
 * cards still fits one server frame.
 */
export const MAX_CARD_INPUT_BYTES = MAX_CHAT_SERVER_FRAME_BYTES / 32;
const SHORTENED = "… (shortened)";

function jsonBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function shortenStrings(value: Json, limit: number): Json {
	if (typeof value === "string") {
		return value.length > limit ? `${value.slice(0, limit)}${SHORTENED}` : value;
	}
	if (Array.isArray(value)) return value.map((item) => shortenStrings(item, limit));
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, shortenStrings(item, limit)]),
	);
}

/**
 * A card's input for display, its long strings cut, with a visible marker,
 * until it fits MAX_CARD_INPUT_BYTES. The tool still runs on the full input.
 */
export function shortenedInput(input: unknown, maxBytes = MAX_CARD_INPUT_BYTES): Json {
	const full = asJson(input);
	let limit = Math.floor(maxBytes / 2);
	let shown = full;
	while (jsonBytes(shown) > maxBytes && limit >= 1) {
		shown = shortenStrings(full, limit);
		limit = Math.floor(limit / 2);
	}
	return shown;
}
