import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	createOutboundFetch,
	OUTBOUND_DESTINATIONS,
	OutboundBodyTooLargeError,
} from "./outbound-fetch.js";

// A forward proxy that refuses every request with an error page, as Squid
// does for a destination outside its allow-list.
let proxy: http.Server;
let proxyUrl: string;

beforeAll(async () => {
	proxy = http.createServer((req, res) => {
		req.resume();
		res.writeHead(403, { "content-type": "text/html" }).end("x".repeat(4000));
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

afterAll(async () => {
	proxy.closeAllConnections();
	await new Promise((resolve) => proxy.close(resolve));
});

/** Let the response stream ask for data before the caller acts on it. */
async function settle(): Promise<void> {
	for (let i = 0; i < 5; i += 1) await null;
}

test("cancelling a refused response's body does not throw outside the caller", async () => {
	const uncaught: unknown[] = [];
	const record = (error: unknown) => uncaught.push(error);
	process.on("uncaughtException", record);
	try {
		const outbound = createOutboundFetch(proxyUrl, OUTBOUND_DESTINATIONS.ltiToken);
		for (let i = 0; i < 3; i += 1) {
			const response = await outbound("http://lms.invalid/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: "grant_type=client_credentials",
			});
			expect(response.status).toBe(403);
			await settle();
			await response.body?.cancel();
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	} finally {
		process.off("uncaughtException", record);
	}
	expect(uncaught).toEqual([]);
});

test("a refused response's body can still be read in full", async () => {
	const outbound = createOutboundFetch(proxyUrl, OUTBOUND_DESTINATIONS.ltiToken);
	const response = await outbound("http://lms.invalid/token", {
		method: "POST",
		body: "a=b",
	});
	expect(response.status).toBe(403);
	expect(await response.text()).toBe("x".repeat(4000));
});

// --- destination rows (SPEC.md section 24.1, "Outbound requests") ---

interface Hit {
	url: string;
	authorization: string | undefined;
	body: string;
}

/**
 * A server that records every request it gets. As a forward proxy it sees
 * the absolute URL; as the destination it sees the path. `answer` decides
 * the reply.
 */
async function recorder(
	answer: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; hits: Hit[]; close: () => Promise<void> }> {
	const hits: Hit[] = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			hits.push({ url: req.url ?? "", authorization: req.headers.authorization, body });
			answer(req, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		hits,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

const credentialed = OUTBOUND_DESTINATIONS.ltiRoster;

describe.each([
	["directly", false],
	["through the proxy", true],
])("a credentialed call %s", (_, viaProxy) => {
	test("never follows a redirect: one request, the 3xx comes back", async () => {
		const server = await recorder((req, res) => {
			res.writeHead(302, { location: `${req.url === "/next" ? "/again" : "/next"}` });
			res.end();
		});
		try {
			const target = `${server.url}/members`;
			const outbound = createOutboundFetch(viaProxy ? server.url : null, credentialed);
			const response = await outbound(target, {
				method: "POST",
				headers: { authorization: "Bearer synthetic-token" },
				body: "synthetic-body",
				redirect: "follow",
			});
			expect(response.status).toBe(302);
			expect(response.ok).toBe(false);
			await response.body?.cancel();
			expect(server.hits).toHaveLength(1);
			expect(server.hits[0]?.url).toBe(viaProxy ? target : "/members");
		} finally {
			await server.close();
		}
	});

	test("a body past the row's maxBytes fails the read", async () => {
		const row = { ...credentialed, maxBytes: 1000 };
		const server = await recorder((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.write("x".repeat(600));
			res.end("y".repeat(600));
		});
		try {
			const outbound = createOutboundFetch(viaProxy ? server.url : null, row);
			const response = await outbound(`${server.url}/members`, {});
			await expect(response.text()).rejects.toBeInstanceOf(OutboundBodyTooLargeError);
			const small = await createOutboundFetch(viaProxy ? server.url : null, {
				...row,
				maxBytes: 1200,
			})(`${server.url}/members`, {});
			expect((await small.text()).length).toBe(1200);
		} finally {
			await server.close();
		}
	});

	test("the row's timeout aborts a call with no answer, and a stalled body", async () => {
		const row = { ...credentialed, timeoutMs: 150 };
		const server = await recorder((req, res) => {
			// No answer at all, or headers then nothing.
			if (req.url?.endsWith("/stall")) {
				res.writeHead(200);
				res.write("partial");
			}
		});
		try {
			const outbound = createOutboundFetch(viaProxy ? server.url : null, row);
			const silent = await outbound(`${server.url}/silent`, {}).catch((e) => e);
			expect(silent).toBeInstanceOf(Error);
			const stalled = await outbound(`${server.url}/stall`, {});
			await expect(stalled.text()).rejects.toBeDefined();
		} finally {
			await server.close();
		}
	});

	test("a normal answer comes back whole", async () => {
		const server = await recorder((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		});
		try {
			const outbound = createOutboundFetch(viaProxy ? server.url : null, credentialed);
			const response = await outbound(`${server.url}/members`, {
				headers: { authorization: "Bearer synthetic-token" },
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ ok: true });
			expect(server.hits[0]?.authorization).toBe("Bearer synthetic-token");
		} finally {
			await server.close();
		}
	});
});

test("every HTTP row has a positive timeout and size limit", () => {
	for (const row of Object.values(OUTBOUND_DESTINATIONS)) {
		expect(row.timeoutMs).toBeGreaterThan(0);
		if (row.transport === "http") expect(row.maxBytes).toBeGreaterThan(0);
	}
});
