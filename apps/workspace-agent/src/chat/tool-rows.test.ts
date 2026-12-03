import { MAX_CHAT_IMAGE_BYTES } from "@portikus/contracts";
import { describe, expect, test } from "vitest";
import { imagePart, shortenedInput, shortTitle } from "./tool-rows.js";

describe("image parts", () => {
	test("SVG is never shown as an image", () => {
		expect(
			imagePart({
				type: "image",
				source: { type: "base64", media_type: "image/svg+xml", data: "PHN2Zz4=" },
			}),
		).toEqual({ type: "text", text: "[image in a format the chat does not show]" });
	});

	test("an image over the cap is omitted", () => {
		const data = "A".repeat(Math.ceil((MAX_CHAT_IMAGE_BYTES + 3) / 3) * 4);
		expect(
			imagePart({
				type: "image",
				source: { type: "base64", media_type: "image/png", data },
			}),
		).toEqual({ type: "imageOmitted", mediaType: "image/png" });
	});
});

describe("shortened inputs", () => {
	test("a small input is shown whole, and many short strings still fit", () => {
		expect(shortenedInput({ command: "ls" })).toEqual({ command: "ls" });
		const many = { items: Array.from({ length: 2000 }, () => "y".repeat(200)) };
		expect(
			Buffer.byteLength(JSON.stringify(shortenedInput(many, 64 * 1024))),
		).toBeLessThanOrEqual(64 * 1024);
	});
});

describe("titles", () => {
	test("a title of 200 characters is kept whole, and a longer one ends in an ellipsis at 200", () => {
		expect(shortTitle("a".repeat(200))).toBe("a".repeat(200));
		const cut = shortTitle("a".repeat(201));
		expect(cut).toBe(`${"a".repeat(199)}…`);
		expect(cut).toHaveLength(200);
	});
});
