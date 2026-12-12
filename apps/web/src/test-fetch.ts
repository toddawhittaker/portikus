import { vi } from "vitest";

/** Apart from test-utils so a test that mocks the router can use them without loading it. */
export function json(status: number, body: unknown): Response {
	return new Response(status === 204 ? null : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/** Answers each request by URL and method; anything unmatched is a test failure. */
export function stubFetch(
	handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
	// Typed as the app calls it, with a string, so a test reads `mock.calls` without casts.
	const mock = vi.fn(async (input: string, init?: RequestInit) =>
		handler(String(input), init),
	);
	vi.stubGlobal("fetch", mock);
	return mock;
}
