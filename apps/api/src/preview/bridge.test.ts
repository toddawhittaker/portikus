import { once } from "node:events";
import {
	type AddressInfo,
	connect,
	createServer,
	type Server,
	type Socket,
} from "node:net";
import { collectingLogger } from "@portikus/observability/testing";
import { afterEach, describe, expect, test } from "vitest";
import { createBridgeForwards, parseBridgeUri } from "./bridge.js";
import type { ListeningRegistry } from "./registry.js";

/** BROWSER-HANDLING.md §14, pattern 2: the reserved same-origin prefix. */
describe("parseBridgeUri accepts", () => {
	test.each([
		["/__portikus/ports/8000/", 8000],
		["/__portikus/ports/8000/api/users", 8000],
		["/__portikus/ports/8000/api?q=1#top", 8000],
		["/__portikus/ports/1/", 1],
		["/__portikus/ports/65535/x", 65535],
	])("%s targets port %i", (uri, port) => {
		expect(parseBridgeUri(uri)).toEqual({ kind: "port", port });
	});
});

describe("parseBridgeUri refuses", () => {
	test.each([
		"/__portikus/ports/08000/x",
		"/__portikus/ports/+8000/x",
		"/__portikus/ports/-1/x",
		"/__portikus/ports/ 8000/x",
		"/__portikus/ports/8000x/y",
		"/__portikus/ports/0/x",
		"/__portikus/ports/65536/x",
		"/__portikus/ports/123456/x",
		"/__portikus/ports/8e3/x",
		"/__portikus/ports/8000",
		"/__portikus/ports//x",
		"/__portikus/ports/",
		"/__portikus/ports/%38%30/x",
	])("%s", (uri) => {
		expect(parseBridgeUri(uri)).toEqual({ kind: "invalid" });
	});
});

describe("parseBridgeUri leaves other requests alone", () => {
	test.each([
		"/",
		"/api/users",
		"/__portikus/portsomething/8000/",
		"//__portikus/ports/8000/",
		"",
	])("%s", (uri) => {
		expect(parseBridgeUri(uri)).toEqual({ kind: "none" });
	});

	test("a missing or non-string header is not a bridge request", () => {
		expect(parseBridgeUri(undefined)).toEqual({ kind: "none" });
		expect(parseBridgeUri(42)).toEqual({ kind: "none" });
	});

	test("a repeated header uses its first value", () => {
		expect(parseBridgeUri(["/__portikus/ports/8000/", "/evil"])).toEqual({
			kind: "port",
			port: 8000,
		});
	});
});

// ── The helper relay (SPEC.md §14.4, §24.7; BROWSER-HANDLING.md §10) ──

/** An upstream that echoes every byte back, standing in for a student's app. */
async function echoServer(): Promise<{ port: number; server: Server }> {
	const server = createServer((socket) => socket.pipe(socket));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { port: (server.address() as AddressInfo).port, server };
}

/** Open a client through a relay address and prove it carries bytes. */
async function connectThrough(address: string): Promise<Socket> {
	const [host, port] = address.split(":");
	const socket = connect(Number(port), host);
	await once(socket, "connect");
	await echoes(socket);
	return socket;
}

async function echoes(socket: Socket): Promise<void> {
	const word = `ping-${Math.random()}`;
	await new Promise<void>((resolve, reject) => {
		let seen = "";
		const onData = (chunk: Buffer) => {
			seen += String(chunk);
			if (seen !== word) return;
			socket.off("data", onData).off("close", onClose);
			resolve();
		};
		const onClose = () =>
			reject(new Error(`the socket closed after ${JSON.stringify(seen)}`));
		socket.on("data", onData).once("close", onClose);
		socket.write(word);
	});
}

/** Resolve once the socket closes, failing if that takes longer than `ms`. */
function closesWithin(socket: Socket, ms: number): Promise<void> {
	if (socket.closed) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`still open after ${ms} ms`)), ms);
		socket.once("close", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

describe("the helper relay", () => {
	const opened: { close(): unknown }[] = [];
	afterEach(async () => {
		for (const one of opened.splice(0)) await one.close();
	});

	function bridgeWith(stillAllowed: (sessionId: string) => Promise<boolean>) {
		const bridge = createBridgeForwards({
			// The relay never asks the registry anything.
			registry: {} as ListeningRegistry,
			logger: collectingLogger().logger,
			stillAllowed,
		});
		opened.push(bridge);
		return bridge;
	}

	async function upstream() {
		const echo = await echoServer();
		opened.push({ close: () => new Promise((done) => echo.server.close(done)) });
		return { host: "127.0.0.1", port: echo.port };
	}

	function client(socket: Socket): Socket {
		opened.push({ close: () => socket.destroy() });
		return socket;
	}

	test("listens on loopback and carries bytes both ways", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const address = await bridge.relay({
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			upstream: target,
		});
		expect(address).toMatch(/^127\.0\.0\.1:[1-9][0-9]*$/);
		client(await connectThrough(address));
	});

	test("one relay per preview session and port", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const input = { sessionId: "s1", workspaceId: "w1", port: 5173, upstream: target };
		const first = await bridge.relay(input);
		expect(await bridge.relay(input)).toBe(first);
		expect(await bridge.relay({ ...input, port: 8000 })).not.toBe(first);
		expect(await bridge.relay({ ...input, sessionId: "s2" })).not.toBe(first);
	});

	test("closing one session closes only its relays", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const mine = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s1",
					workspaceId: "w1",
					port: 5173,
					upstream: target,
				}),
			),
		);
		const other = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s2",
					workspaceId: "w1",
					port: 5173,
					upstream: target,
				}),
			),
		);
		await bridge.closeForSession("s1");
		await closesWithin(mine, 500);
		await echoes(other);
	});

	test("a closed session never gets a relay again", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const input = { sessionId: "s1", workspaceId: "w1", port: 5173, upstream: target };
		await bridge.relay(input);
		await bridge.closeForSession("s1");
		await expect(bridge.relay(input)).rejects.toThrow();
	});

	test("the re-check closes a session no longer allowed within 2 seconds", async () => {
		const allowed = new Set(["s1", "s2"]);
		const bridge = bridgeWith(async (id) => allowed.has(id));
		const target = await upstream();
		const revoked = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s1",
					workspaceId: "w1",
					port: 5173,
					upstream: target,
				}),
			),
		);
		const kept = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s2",
					workspaceId: "w1",
					port: 5173,
					upstream: target,
				}),
			),
		);
		allowed.delete("s1");
		await closesWithin(revoked, 2000);
		await echoes(kept);
	});

	test("a failing re-check closes the relay but does not ban the session", async () => {
		let failing = true;
		const bridge = bridgeWith(async () => {
			if (failing) throw new Error("database unavailable");
			return true;
		});
		const target = await upstream();
		const input = { sessionId: "s1", workspaceId: "w1", port: 5173, upstream: target };
		const socket = client(await connectThrough(await bridge.relay(input)));
		await closesWithin(socket, 2000);

		failing = false;
		client(await connectThrough(await bridge.relay(input)));
	});

	test("a re-check that says no closes the relay but does not ban the session", async () => {
		let allowed = false;
		const bridge = bridgeWith(async () => allowed);
		const target = await upstream();
		const input = { sessionId: "s1", workspaceId: "w1", port: 5173, upstream: target };
		const socket = client(await connectThrough(await bridge.relay(input)));
		await closesWithin(socket, 2000);

		allowed = true;
		client(await connectThrough(await bridge.relay(input)));
	});

	test("closing the relay before it is listening rejects the caller", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const pending = bridge.relay({
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			upstream: target,
		});
		const outcome = Promise.race([
			pending.then(
				() => "resolved",
				() => "rejected",
			),
			new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 1000)),
		]);
		await bridge.closeForSession("s1");
		expect(await outcome).toBe("rejected");
	});

	test("one slow check does not delay another session's close", async () => {
		const allowed = new Set(["s1", "s2"]);
		const bridge = bridgeWith(async (id) => {
			if (id === "s1") return new Promise<boolean>(() => undefined);
			return allowed.has(id);
		});
		const target = await upstream();
		await bridge.relay({
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			upstream: target,
		});
		const revoked = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s2",
					workspaceId: "w1",
					port: 5173,
					upstream: target,
				}),
			),
		);
		allowed.delete("s2");
		await closesWithin(revoked, 2000);
	});

	test("a check that never answers closes the session's relays without a ban", async () => {
		let answering = false;
		const bridge = bridgeWith(async () => {
			if (answering) return true;
			return new Promise<boolean>(() => undefined);
		});
		const target = await upstream();
		const input = { sessionId: "s1", workspaceId: "w1", port: 5173, upstream: target };
		const socket = client(await connectThrough(await bridge.relay(input)));
		await closesWithin(socket, 2000);

		answering = true;
		client(await connectThrough(await bridge.relay(input)));
	});

	test("a late answer from a check that missed its deadline is ignored", async () => {
		let asked = 0;
		const bridge = bridgeWith(async () => {
			asked += 1;
			if (asked > 1) return true;
			// Misses the deadline, then says no after the relay has reopened.
			await new Promise((resolve) => setTimeout(resolve, 1300));
			return false;
		});
		const target = await upstream();
		const input = { sessionId: "s1", workspaceId: "w1", port: 5173, upstream: target };
		const first = client(await connectThrough(await bridge.relay(input)));
		await closesWithin(first, 2000);
		const reopened = client(await connectThrough(await bridge.relay(input)));
		await new Promise((resolve) => setTimeout(resolve, 1000));
		await echoes(reopened);
	});

	test("a session whose check is still running is not asked again before its deadline", async () => {
		let asked = 0;
		const bridge = bridgeWith(async () => {
			asked += 1;
			return new Promise<boolean>(() => undefined);
		});
		const target = await upstream();
		await bridge.relay({
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			upstream: target,
		});
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect(asked).toBe(1);
	});

	test("a check that takes over half a second is logged", async () => {
		const { logger, lines } = collectingLogger();
		const bridge = createBridgeForwards({
			registry: {} as ListeningRegistry,
			logger,
			stillAllowed: () =>
				new Promise((resolve) => setTimeout(() => resolve(true), 600)),
		});
		opened.push(bridge);
		const target = await upstream();
		await bridge.relay({
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			upstream: target,
		});
		await new Promise((resolve) => setTimeout(resolve, 2000));
		const slow = lines.find((line) => line.msg === "helper relay check was slow");
		expect(slow).toBeDefined();
		expect(slow?.durationMs).toBeGreaterThanOrEqual(500);
		expect(JSON.stringify(slow)).not.toContain("s1");
	});

	test("stopping a workspace closes its relays and leaves others", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const stopped = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s1",
					workspaceId: "w1",
					port: 5173,
					upstream: target,
				}),
			),
		);
		const running = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s2",
					workspaceId: "w2",
					port: 5173,
					upstream: target,
				}),
			),
		);
		await bridge.closeForWorkspace("w1");
		await closesWithin(stopped, 500);
		await echoes(running);
	});

	test("an upstream that refuses the connection closes the client", async () => {
		const bridge = bridgeWith(async () => true);
		const gone = await upstream();
		await opened.pop()?.close();
		const [host, port] = (
			await bridge.relay({
				sessionId: "s1",
				workspaceId: "w1",
				port: 5173,
				upstream: gone,
			})
		).split(":");
		const socket = client(connect(Number(port), host));
		socket.on("error", () => undefined);
		await closesWithin(socket, 2000);
	});
});
