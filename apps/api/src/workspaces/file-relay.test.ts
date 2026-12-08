import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { INLINE_TYPES, idleWatch, relayedEtag, relayedLength } from "./file-relay.js";

/**
 * A download has no total time limit, but one that stops sending for the
 * idle budget is given up, so a stalled agent cannot hold the relay open
 * (SPEC.md §7.6, §24.2).
 */

afterEach(() => {
	vi.useRealTimers();
});

test("a body that stops sending is given up after the idle budget", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let push: (chunk: Uint8Array) => void = () => {};
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			push = (chunk) => controller.enqueue(chunk);
		},
	});
	const abort = vi.fn();
	const reader = idleWatch(body, 1000, abort).getReader();

	// Each chunk restarts the budget.
	await vi.advanceTimersByTimeAsync(900);
	push(new Uint8Array(1));
	await reader.read();
	await vi.advanceTimersByTimeAsync(900);
	expect(abort).not.toHaveBeenCalled();

	await vi.advanceTimersByTimeAsync(100);
	expect(abort).toHaveBeenCalledOnce();
});

test("a body that ends in time never fires the idle budget", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const abort = vi.fn();
	const watched = idleWatch(new Response("done").body as ReadableStream, 1000, abort);
	expect(await new Response(watched).text()).toBe("done");
	await vi.advanceTimersByTimeAsync(5000);
	expect(abort).not.toHaveBeenCalled();
});

// SPEC.md §24.1: header values from the agent are untrusted.
test("only a well-formed etag from the agent is passed on", () => {
	expect(relayedEtag('"abc123"')).toBe('"abc123"');
	expect(relayedEtag('W/"abc"')).toBe('W/"abc"');
	// The agent's own etag is the file's SHA-256 in hex, unquoted.
	expect(relayedEtag("a".repeat(64))).toBe("a".repeat(64));
	expect(relayedEtag("A".repeat(64))).toBeNull();
	expect(relayedEtag("abc123")).toBeNull();
	expect(relayedEtag('"a b"')).toBeNull();
	expect(relayedEtag(`"${"a".repeat(129)}"`)).toBeNull();
	expect(relayedEtag(null)).toBeNull();
});

test("only a content-length of plain digits from the agent is passed on", () => {
	expect(relayedLength("42")).toBe("42");
	expect(relayedLength("4.2")).toBeNull();
	expect(relayedLength("-1")).toBeNull();
	expect(relayedLength("42, 42")).toBeNull();
	expect(relayedLength(null)).toBeNull();
});

// The file tab shows exactly what this relay serves inline: an extension on
// one list and not the other is either a viewer that gets a download or a
// type served that nothing shows (SPEC.md §11.6, §24.3).
test("the web viewer's extensions are the ones served inline", () => {
	const source = readFileSync(
		new URL("../../../web/src/files/viewable.ts", import.meta.url),
		"utf8",
	);
	const block = /const KINDS[^=]*=\s*\{([^}]*)\}/.exec(source)?.[1] ?? "";
	const viewable = [...block.matchAll(/^\s*(\w+):/gm)].map((match) => match[1]);
	expect(viewable.length).toBeGreaterThan(0);
	expect(viewable.sort()).toEqual(Object.keys(INLINE_TYPES).sort());
});
