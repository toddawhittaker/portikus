import { once } from "node:events";
import { type AddressInfo, connect, createServer, Server, type Socket } from "node:net";
import { collectingLogger } from "@portikus/observability/testing";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	createBridgeForwards,
	type PreviewViewer,
	parseBridgeUri,
	RELAY_CHECK_DEADLINE_MS,
	RELAY_RECHECK_MS,
	type RelayCheck,
	RelayLimitError,
	type RelayLimits,
	RelayListenError,
} from "./bridge.js";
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

// ── The preview relay (SPEC.md §14.4, §24.7; BROWSER-HANDLING.md §10; ADR 0088) ──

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

/**
 * The re-check timing most tests run at: a fifth of production's, so a test
 * that waits on a tick waits a fraction of a second. The tests that pin the
 * SPEC.md section 24.7 budget, or a delay measured against the tick, use the
 * production values.
 */
const TICK_MS = 200;
const FAST_CHECKS = { recheckMs: TICK_MS, checkDeadlineMs: 180 };
// A tick longer than the tolerance the "as soon as it answers" test asserts.
const SLOW_TICK_CHECKS = { recheckMs: 400, checkDeadlineMs: 360 };
const PRODUCTION_CHECKS = {
	recheckMs: RELAY_RECHECK_MS,
	checkDeadlineMs: RELAY_CHECK_DEADLINE_MS,
};

const opened: { close(): unknown }[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const one of opened.splice(0)) await one.close();
});

/**
 * The batched re-check built from a per-session answer, asked in turn, so
 * a session that never answers holds up the whole batch, as one slow query
 * does.
 */
function batchOf(
	stillAllowed: (sessionId: string, viewer: PreviewViewer) => Promise<boolean>,
): (checks: RelayCheck[]) => Promise<Set<string>> {
	return async (checks) => {
		const allowed = new Set<string>();
		for (const { sessionId, viewer } of checks) {
			if (await stillAllowed(sessionId, viewer)) allowed.add(sessionId);
		}
		return allowed;
	};
}

function bridgeWith(
	stillAllowed: (sessionId: string, viewer: PreviewViewer) => Promise<boolean>,
	limits?: Partial<RelayLimits>,
) {
	const bridge = createBridgeForwards({
		// The relay never asks the registry anything.
		registry: {} as ListeningRegistry,
		logger: collectingLogger().logger,
		stillAllowed: batchOf(stillAllowed),
		limits: { ...FAST_CHECKS, ...limits },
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

describe("a helper's preview relay", () => {
	test("listens on loopback and carries bytes both ways", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const address = await bridge.relay({
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			viewer: "helper",
			upstream: target,
		});
		expect(address).toMatch(/^127\.0\.0\.1:[1-9][0-9]*$/);
		client(await connectThrough(address));
	});

	test("one relay per preview session and port", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const input = {
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			viewer: "helper" as const,
			upstream: target,
		};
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
					viewer: "helper",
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
					viewer: "helper",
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
		const input = {
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			viewer: "helper" as const,
			upstream: target,
		};
		await bridge.relay(input);
		await bridge.closeForSession("s1");
		await expect(bridge.relay(input)).rejects.toThrow();
	});

	test("the re-check closes a session no longer allowed within 2 seconds", async () => {
		const allowed = new Set(["s1", "s2"]);
		const bridge = bridgeWith(async (id) => allowed.has(id), PRODUCTION_CHECKS);
		const target = await upstream();
		const revoked = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s1",
					workspaceId: "w1",
					port: 5173,
					viewer: "helper",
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
					viewer: "helper",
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
		const input = {
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			viewer: "helper" as const,
			upstream: target,
		};
		const socket = client(await connectThrough(await bridge.relay(input)));
		await closesWithin(socket, 2000);

		failing = false;
		client(await connectThrough(await bridge.relay(input)));
	});

	test("a re-check that says no closes the relay but does not ban the session", async () => {
		let allowed = false;
		const bridge = bridgeWith(async () => allowed);
		const target = await upstream();
		const input = {
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			viewer: "helper" as const,
			upstream: target,
		};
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
			viewer: "helper",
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

	test("a check that never answers closes the session's relays without a ban", async () => {
		let answering = false;
		const bridge = bridgeWith(async () => {
			if (answering) return true;
			return new Promise<boolean>(() => undefined);
		});
		const target = await upstream();
		const input = {
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			viewer: "helper" as const,
			upstream: target,
		};
		const socket = client(await connectThrough(await bridge.relay(input)));
		await closesWithin(socket, 2000);

		answering = true;
		client(await connectThrough(await bridge.relay(input)));
	});

	test("a late no from a check that missed its deadline still closes the session", async () => {
		let asked = 0;
		const bridge = bridgeWith(async () => {
			asked += 1;
			if (asked > 1) return true;
			// Misses the deadline, then says no after the relay has reopened.
			await new Promise((resolve) => setTimeout(resolve, 580));
			return false;
		});
		const target = await upstream();
		const input = {
			sessionId: "s1",
			workspaceId: "w1",
			port: 5173,
			viewer: "helper" as const,
			upstream: target,
		};
		const first = client(await connectThrough(await bridge.relay(input)));
		await closesWithin(first, 2000);
		const reopened = client(await connectThrough(await bridge.relay(input)));
		await closesWithin(reopened, 2000);
	});

	test("a helper whose relay opens while an earlier check is stalled is cut at the deadline", async () => {
		// The test drives the re-check tick itself. On a busy machine a real
		// tick drifts late and can land while the helper is still proving its
		// relay carries bytes, cutting it before the test could see it open.
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
		});
		const bridge = bridgeWith(
			async () => new Promise<boolean>(() => undefined),
			PRODUCTION_CHECKS,
		);
		const target = await upstream();
		const owner = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s1",
					workspaceId: "w1",
					port: 5173,
					viewer: "owner",
					upstream: target,
				}),
			),
		);
		// The first tick starts the check that stalls; its deadline passes.
		await vi.advanceTimersByTimeAsync(2000);
		const helper = client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s2",
					workspaceId: "w1",
					port: 5173,
					viewer: "helper",
					upstream: target,
				}),
			),
		);
		await vi.advanceTimersByTimeAsync(2000);
		vi.useRealTimers();
		await closesWithin(helper, 2000);
		await echoes(owner);
	});

	test("a check that takes over half a second is logged", async () => {
		const { logger, lines } = collectingLogger();
		const bridge = createBridgeForwards({
			registry: {} as ListeningRegistry,
			logger,
			stillAllowed: batchOf(
				() => new Promise((resolve) => setTimeout(() => resolve(true), 600)),
			),
			// Only the tick is shortened: the check must still beat its deadline.
			limits: { recheckMs: TICK_MS },
		});
		opened.push(bridge);
		const target = await upstream();
		client(
			await connectThrough(
				await bridge.relay({
					sessionId: "s1",
					workspaceId: "w1",
					port: 5173,
					viewer: "helper",
					upstream: target,
				}),
			),
		);
		await new Promise((resolve) => setTimeout(resolve, 1100));
		const slow = lines.find((line) => line.msg === "preview relay check was slow");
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
					viewer: "helper",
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
					viewer: "helper",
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
				viewer: "helper",
				upstream: gone,
			})
		).split(":");
		const socket = client(connect(Number(port), host));
		socket.on("error", () => undefined);
		await closesWithin(socket, 2000);
	});
});

/** Wait until `done` is true, polling, failing after `ms`. */
async function until(done: () => boolean, ms = 3000): Promise<void> {
	const started = Date.now();
	while (!done()) {
		if (Date.now() - started > ms) throw new Error(`not true after ${ms} ms`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/**
 * What a dial to an address meets: nothing bound ("refused"), a listener
 * that accepts and drops the connection at once ("dropped"), or a
 * connection that stays up ("open").
 */
function dial(address: string): Promise<"refused" | "dropped" | "open"> {
	const [host, port] = address.split(":");
	const socket = client(connect(Number(port), host));
	return new Promise((resolve) => {
		let connected = false;
		const timer = setTimeout(() => resolve("open"), 500);
		socket.on("connect", () => {
			connected = true;
		});
		socket.on("error", () => undefined);
		socket.on("close", () => {
			clearTimeout(timer);
			resolve(connected ? "dropped" : "refused");
		});
	});
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("an owner's preview relay", () => {
	const owner = (sessionId: string, target: { host: string; port: number }) => ({
		sessionId,
		workspaceId: "w1",
		port: 5173,
		viewer: "owner" as const,
		upstream: target,
	});

	test("the re-check asks as the viewer the relay was opened for", async () => {
		const asked: string[] = [];
		const bridge = bridgeWith(async (id, viewer) => {
			asked.push(`${id}:${viewer}`);
			return true;
		});
		client(await connectThrough(await bridge.relay(owner("s1", await upstream()))));
		await until(() => asked.length > 0);
		expect(asked[0]).toBe("s1:owner");
	});

	test("closes within 2 seconds when access ends, and leaves another session's relay to the same port", async () => {
		const allowed = new Set(["s1", "s2"]);
		const bridge = bridgeWith(async (id) => allowed.has(id), PRODUCTION_CHECKS);
		const target = await upstream();
		const revoked = client(
			await connectThrough(await bridge.relay(owner("s1", target))),
		);
		const kept = client(await connectThrough(await bridge.relay(owner("s2", target))));
		allowed.delete("s1");
		await closesWithin(revoked, 2000);
		await echoes(kept);
	});

	test("a check that fails leaves the streams open until a check refuses", async () => {
		let answer: "error" | "no" = "error";
		const bridge = bridgeWith(async () => {
			if (answer === "error") throw new Error("database unavailable");
			return false;
		});
		const socket = client(
			await connectThrough(await bridge.relay(owner("s1", await upstream()))),
		);
		await sleep(TICK_MS * 2.5);
		await echoes(socket);
		answer = "no";
		await closesWithin(socket, 2000);
	});

	test("a check that misses its deadline leaves the streams open until its answer refuses", async () => {
		const bridge = bridgeWith(async () => {
			await sleep(600);
			return false;
		});
		const socket = client(
			await connectThrough(await bridge.relay(owner("s1", await upstream()))),
		);
		// The first check starts within a tick and passes its deadline a little later.
		await sleep(TICK_MS + FAST_CHECKS.checkDeadlineMs + 100);
		await echoes(socket);
		await closesWithin(socket, 2500);
	});

	test("a slow but working check that says no closes the streams as soon as it answers", async () => {
		let allowed = true;
		const answeredAt: number[] = [];
		const bridge = bridgeWith(async () => {
			const answer = allowed;
			await sleep(480);
			answeredAt.push(Date.now());
			return answer;
		}, SLOW_TICK_CHECKS);
		const socket = client(
			await connectThrough(await bridge.relay(owner("s1", await upstream()))),
		);
		await sleep(600);
		await echoes(socket);
		allowed = false;
		const revokedAt = Date.now();
		await closesWithin(socket, 4000);
		const closedAt = Date.now();
		// It closed when the first answer given after the revocation arrived,
		// not at a later tick.
		const answer = answeredAt.find((at) => at >= revokedAt + 480);
		expect(answer).toBeDefined();
		expect(closedAt - (answer ?? 0)).toBeLessThan(200);
	});

	test("one check a tick asks about every session with an open connection", async () => {
		// Ticks run by hand, so the count cannot depend on how fast a loaded
		// machine opens the connections. Sockets and the deadline stay real.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const batches: RelayCheck[][] = [];
		const bridge = createBridgeForwards({
			registry: {} as ListeningRegistry,
			logger: collectingLogger().logger,
			stillAllowed: async (checks) => {
				batches.push(checks);
				return new Set(checks.map((check) => check.sessionId));
			},
			limits: FAST_CHECKS,
		});
		opened.push(bridge);
		const target = await upstream();
		for (const id of ["s1", "s2", "s3", "s4", "s5"]) {
			client(await connectThrough(await bridge.relay(owner(id, target))));
		}
		client(
			await connectThrough(
				await bridge.relay({ ...owner("s6", target), viewer: "helper" }),
			),
		);
		// The relay may see the last connection a moment after the client does.
		let all: RelayCheck[] | undefined;
		await until(() => {
			vi.advanceTimersByTime(TICK_MS);
			all = batches.find((batch) => batch.length === 6);
			return all !== undefined;
		});
		expect(new Set(all?.map((check) => `${check.sessionId}:${check.viewer}`))).toEqual(
			new Set([
				"s1:owner",
				"s2:owner",
				"s3:owner",
				"s4:owner",
				"s5:owner",
				"s6:helper",
			]),
		);
		const started = batches.length;
		await vi.advanceTimersByTimeAsync(TICK_MS);
		expect(batches.length - started).toBe(1);
	});

	test("a stalled check is reported once, not once a tick", async () => {
		const { logger, lines } = collectingLogger();
		const bridge = createBridgeForwards({
			registry: {} as ListeningRegistry,
			logger,
			stillAllowed: () => new Promise(() => undefined),
			limits: FAST_CHECKS,
		});
		opened.push(bridge);
		client(await connectThrough(await bridge.relay(owner("s1", await upstream()))));
		client(await connectThrough(await bridge.relay(owner("s2", await upstream()))));
		await sleep(TICK_MS * 4.5);
		const late = lines.filter(
			(line) => line.msg === "preview relay check did not answer in time",
		);
		expect(late).toHaveLength(1);
	});

	test("a session with no open connection is not checked", async () => {
		let asked = 0;
		const bridge = bridgeWith(async () => {
			asked += 1;
			return true;
		});
		const address = await bridge.relay(owner("s1", await upstream()));
		await sleep(TICK_MS * 1.5);
		expect(asked).toBe(0);
		client(await connectThrough(address));
		await until(() => asked > 0);
	});
});

describe("the preview connection limits", () => {
	/** A connection the relay refused: accepted, then dropped with nothing carried. */
	async function refusedThrough(address: string): Promise<void> {
		expect(await dial(address)).toBe("dropped");
	}

	const at = (
		sessionId: string,
		workspaceId: string,
		port: number,
		target: { host: string; port: number },
	) => ({ sessionId, workspaceId, port, viewer: "owner" as const, upstream: target });

	test("one workspace is held to its limit across sessions and ports, and the gateway to its own", async () => {
		const bridge = bridgeWith(async () => true, {
			connectionsPerWorkspace: 3,
			connectionsTotal: 5,
			connectionsFloor: 0,
		});
		const target = await upstream();
		const a = await bridge.relay(at("s1", "w1", 5173, target));
		const b = await bridge.relay(at("s2", "w1", 8000, target));
		client(await connectThrough(a));
		client(await connectThrough(a));
		expect(bridge.full("w1")).toBe(false);
		client(await connectThrough(b));
		expect(bridge.full("w1")).toBe(true);
		await refusedThrough(a);
		await refusedThrough(b);

		// Another workspace still connects, up to the gateway's total.
		const c = await bridge.relay(at("s3", "w2", 5173, target));
		client(await connectThrough(c));
		expect(bridge.full("w2")).toBe(false);
		client(await connectThrough(c));
		expect(bridge.full("w2")).toBe(true);
		await refusedThrough(c);
	});

	test("a full gateway never refuses a workspace below its floor", async () => {
		// Two workspaces at their own limit fill the gateway, as four at 512
		// fill 2,048; a third still gets its floor, and no more.
		const bridge = bridgeWith(async () => true, {
			connectionsPerWorkspace: 3,
			connectionsTotal: 6,
			connectionsFloor: 2,
		});
		const target = await upstream();
		for (const workspace of ["w1", "w2"]) {
			const address = await bridge.relay(at(`s-${workspace}`, workspace, 5173, target));
			for (let i = 0; i < 3; i += 1) client(await connectThrough(address));
		}
		expect(bridge.full("w1")).toBe(true);

		const third = await bridge.relay(at("s3", "w3", 5173, target));
		expect(bridge.full("w3")).toBe(false);
		client(await connectThrough(third));
		client(await connectThrough(third));
		expect(bridge.full("w3")).toBe(true);
		await refusedThrough(third);
	});

	test("above its floor a workspace is refused while the gateway is full", async () => {
		const bridge = bridgeWith(async () => true, {
			connectionsPerWorkspace: 4,
			connectionsTotal: 4,
			connectionsFloor: 1,
		});
		const target = await upstream();
		const first = await bridge.relay(at("s1", "w1", 5173, target));
		for (let i = 0; i < 3; i += 1) client(await connectThrough(first));
		const second = await bridge.relay(at("s2", "w2", 5173, target));
		client(await connectThrough(second));
		// The gateway is full: w1, above its floor, is refused below its own limit.
		expect(bridge.full("w1")).toBe(true);
		await refusedThrough(first);
	});

	test("a refusal is logged once a minute per workspace, with no session or address", async () => {
		const { logger, lines } = collectingLogger();
		const bridge = createBridgeForwards({
			registry: {} as ListeningRegistry,
			logger,
			stillAllowed: batchOf(async () => true),
			limits: { connectionsPerWorkspace: 1 },
		});
		opened.push(bridge);
		const address = await bridge.relay(at("s1", "w1", 5173, await upstream()));
		client(await connectThrough(address));
		await refusedThrough(address);
		expect(bridge.full("w1")).toBe(true);
		const logged = lines.filter(
			(line) => line.msg === "preview connection limit reached",
		);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toMatchObject({ workspaceId: "w1", limit: "workspace" });
		expect(JSON.stringify(logged[0])).not.toContain("s1");
		expect(JSON.stringify(logged[0])).not.toContain(address);
	});

	/**
	 * Fill a workspace's one-connection limit, end that connection the given
	 * way, and show the count came back to zero exactly once: one connection
	 * fits again, and a second is still refused.
	 */
	async function releasedBy(
		end: (ctx: {
			bridge: ReturnType<typeof bridgeWith>;
			socket: Socket;
			upstreamSockets: Set<Socket>;
			allowed: { value: boolean };
		}) => Promise<void> | void,
	): Promise<void> {
		const allowed = { value: true };
		const bridge = bridgeWith(async () => allowed.value, {
			connectionsPerWorkspace: 1,
		});
		const upstreamSockets = new Set<Socket>();
		const server = createServer((socket) => {
			upstreamSockets.add(socket);
			socket.pipe(socket);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		opened.push({
			close: () => {
				for (const one of upstreamSockets) one.destroy();
				return new Promise((done) => server.close(done));
			},
		});
		const target = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
		const address = await bridge.relay(at("s1", "w1", 5173, target));
		const socket = client(await connectThrough(address));
		expect(bridge.full("w1")).toBe(true);

		await end({ bridge, socket, upstreamSockets, allowed });
		await until(() => !bridge.full("w1"));
		// A second release of the same connection must not push the count below zero.
		await sleep(100);
		allowed.value = true;
		const again = await bridge.relay(at("s9", "w1", 5173, target));
		client(await connectThrough(again));
		expect(bridge.full("w1")).toBe(true);
		await refusedThrough(again);
	}

	test("the count is released when the client closes", async () => {
		await releasedBy(({ socket }) => {
			socket.destroy();
		});
	});

	test("the count is released when the upstream closes", async () => {
		await releasedBy(({ upstreamSockets }) => {
			for (const one of upstreamSockets) one.destroy();
		});
	});

	test("the count is released when the session is closed", async () => {
		await releasedBy(({ bridge }) => bridge.closeForSession("s1"));
	});

	test("the count is released when the workspace is closed", async () => {
		await releasedBy(({ bridge }) => bridge.closeForWorkspace("w1"));
	});

	test("the count is released when a re-check refuses", async () => {
		await releasedBy(async ({ socket, allowed }) => {
			allowed.value = false;
			await closesWithin(socket, 2000);
		});
	});

	test("the count is released when the dial to the workspace fails", async () => {
		const bridge = bridgeWith(async () => true, { connectionsPerWorkspace: 1 });
		const gone = await upstream();
		await opened.pop()?.close();
		const address = await bridge.relay(at("s1", "w1", 5173, gone));
		expect(await dial(address)).toBe("dropped");
		await until(() => !bridge.full("w1"));
		const live = await bridge.relay(at("s2", "w1", 5173, await upstream()));
		client(await connectThrough(live));
		expect(bridge.full("w1")).toBe(true);
		await refusedThrough(live);
	});

	test("a workspace may have only so many relays, and an idle one makes room", async () => {
		const bridge = bridgeWith(async () => true, {
			relaysPerWorkspace: 2,
			idleCloseMs: 200,
		});
		const target = await upstream();
		await bridge.relay(at("s1", "w1", 5173, target));
		await bridge.relay(at("s1", "w1", 8000, target));
		await expect(bridge.relay(at("s2", "w1", 5173, target))).rejects.toBeInstanceOf(
			RelayLimitError,
		);
		// The same relay again is not a new one, and another workspace is unaffected.
		await bridge.relay(at("s1", "w1", 5173, target));
		await bridge.relay(at("s3", "w2", 5173, target));
		await sleep(TICK_MS * 2.5);
		client(await connectThrough(await bridge.relay(at("s2", "w1", 5173, target))));
	});

	test("a relay that cannot listen fails with its own error, not as a closed session", async () => {
		const bridge = bridgeWith(async () => true);
		const target = await upstream();
		const listen = vi
			.spyOn(Server.prototype, "listen")
			.mockImplementationOnce(function (this: Server) {
				const error = Object.assign(new Error("listen EMFILE"), { code: "EMFILE" });
				process.nextTick(() => this.emit("error", error));
				return this;
			});
		try {
			await expect(bridge.relay(at("s1", "w1", 5173, target))).rejects.toBeInstanceOf(
				RelayListenError,
			);
		} finally {
			listen.mockRestore();
		}
		// The session is not closed: the next try gets a working relay.
		client(await connectThrough(await bridge.relay(at("s1", "w1", 5173, target))));
	});

	test("the default limits are the ones SPEC.md section 24.7 names", async () => {
		const bridge = await import("./bridge.js");
		expect(bridge.PREVIEW_CONNECTIONS_PER_WORKSPACE).toBe(512);
		expect(bridge.PREVIEW_CONNECTIONS_TOTAL).toBe(2048);
		expect(bridge.PREVIEW_CONNECTIONS_FLOOR).toBe(32);
		expect(bridge.RELAYS_PER_WORKSPACE).toBe(64);
		expect(bridge.RELAY_IDLE_CLOSE_MS).toBe(60_000);
		expect(bridge.RELAY_PORT_HOLD_MS).toBe(10_000);
		expect(bridge.RELAY_RECHECK_MS).toBe(1000);
		expect(bridge.RELAY_CHECK_DEADLINE_MS).toBe(900);
	});
});

describe("a relay's idle close and port hold", () => {
	const input = (target: { host: string; port: number }) => ({
		sessionId: "s1",
		workspaceId: "w1",
		port: 5173,
		viewer: "owner" as const,
		upstream: target,
	});

	test("a relay with no connection and no request closes after the idle time", async () => {
		const bridge = bridgeWith(async () => true, { idleCloseMs: 300 });
		const target = await upstream();
		const first = await bridge.relay(input(target));
		await sleep(TICK_MS * 3);
		expect(await dial(first)).toBe("dropped");
		expect(await bridge.relay(input(target))).not.toBe(first);
	});

	test("each request starts the idle time again", async () => {
		const bridge = bridgeWith(async () => true, { idleCloseMs: 400 });
		const target = await upstream();
		const first = await bridge.relay(input(target));
		for (let step = 0; step < 8; step += 1) {
			await sleep(100);
			expect(await bridge.relay(input(target))).toBe(first);
		}
	});

	test("an open connection keeps the relay, however quiet", async () => {
		const bridge = bridgeWith(async () => true, { idleCloseMs: 300 });
		const target = await upstream();
		const first = await bridge.relay(input(target));
		const socket = client(await connectThrough(first));
		await sleep(TICK_MS * 3);
		await echoes(socket);
		expect(await bridge.relay(input(target))).toBe(first);
	});

	test("a closed relay's port refuses every connection for the hold, and no new relay takes it", async () => {
		const bridge = bridgeWith(async () => true, { portHoldMs: 400 });
		const target = await upstream();
		const first = await bridge.relay(input(target));
		await bridge.closeForSession("s1");
		expect(await dial(first)).toBe("dropped");
		const fresh = await Promise.all(
			Array.from({ length: 20 }, (_, n) =>
				bridge.relay({ ...input(target), sessionId: `other-${n}` }),
			),
		);
		expect(fresh).not.toContain(first);
		await sleep(500);
		expect(await dial(first)).toBe("refused");
	});
});
