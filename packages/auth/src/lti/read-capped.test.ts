import { describe, expect, test } from "vitest";
import { BodyTooLargeError, readCapped } from "./read-capped.js";

describe("readCapped", () => {
	test("returns a body within the cap", async () => {
		expect(await readCapped(new Response("hello"), 5)).toBe("hello");
	});

	test("returns an empty string for a response with no body", async () => {
		expect(await readCapped(new Response(null), 5)).toBe("");
	});

	test("throws BodyTooLargeError once the body passes the cap", async () => {
		const error = await readCapped(new Response("hello!"), 5).catch((e) => e);
		expect(error).toBeInstanceOf(BodyTooLargeError);
		expect(error.message).toBe("response body over 5 bytes");
	});

	test("stops reading a body that arrives in chunks past the cap", async () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(4));
				controller.enqueue(new Uint8Array(4));
				controller.close();
			},
		});
		await expect(readCapped(new Response(body), 5)).rejects.toBeInstanceOf(
			BodyTooLargeError,
		);
	});
});
