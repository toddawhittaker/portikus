import http from "node:http";
import type { AddressInfo } from "node:net";
import { silentLogger } from "@portikus/observability";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeHostNetwork, isolatedInstance } from "./fake-incus-http.js";
import type { IncusClient } from "./incus.js";
import { IncusError } from "./incus.js";
import { IncusWorkspaceProvider } from "./provider.js";
import {
	AGENT_HEALTH_TIMEOUT_MS,
	AGENT_TOKEN_PATH,
	PROFILE_PATH,
	setHostname,
	setTimezone,
	WORKSPACE_ENV_PATH,
	waitForAddress,
	waitForAgent,
	writeStartFiles,
} from "./start-setup.js";

/**
 * An in-memory Incus that records each file write with the container's
 * state at that moment, and fails the test outright on a write while it
 * runs: a student's named pipe could race the delete-then-push then.
 */
function fakeClient(
	opts: { hostnameStatus?: number; lnStatus?: number; timedOutExecs?: boolean } = {},
) {
	const state = { status: "Stopped" };
	const writes: Array<{ path: string; status: string }> = [];
	const client = {
		project: "portikus",
		async get(path: string): Promise<unknown> {
			return client.request("GET", path);
		},
		async request(
			method: string,
			path: string,
			opts?: { body?: unknown },
		): Promise<unknown> {
			const body = opts?.body;
			if (method === "GET" && path.endsWith("/state")) {
				return {
					status: state.status,
					network: {
						eth0: {
							addresses: [{ family: "inet", scope: "global", address: "127.0.0.1" }],
						},
					},
				};
			}
			if (method === "PUT" && path.endsWith("/state")) {
				state.status =
					(body as { action: string }).action === "start" ? "Running" : "Stopped";
				return {};
			}
			const host = fakeHostNetwork();
			if (path.endsWith("/leases")) return host.leases;
			if (path.startsWith("/1.0/profiles/")) return host.profile;
			if (path.startsWith("/1.0/networks/")) return host.bridge;
			if (path.startsWith("/1.0/instances?")) return host.others;
			return isolatedInstance();
		},
		async getWithEtag(): Promise<{ metadata: unknown; etag: string }> {
			return { metadata: { status: state.status, config: {} }, etag: "e1" };
		},
		async putIfMatch(): Promise<void> {},
		async replaceFile(_name: string, path: string): Promise<void> {
			writes.push({ path, status: state.status });
		},
		async pushFile(_name: string, path: string): Promise<void> {
			writes.push({ path, status: state.status });
		},
		async exec(_name: string, command: string[]) {
			// The start's checks in the student's home all run under timeout(1).
			if (opts.timedOutExecs && command[0] === "timeout") {
				throw new IncusError("TIMEOUT", "exec timed out");
			}
			let status = 0;
			if (command[0] === "hostname") status = opts.hostnameStatus ?? 0;
			if (command[0] === "ln") status = opts.lnStatus ?? 0;
			return { status, stdout: Buffer.alloc(0), tooLarge: false };
		},
	};
	return { client, state, writes };
}

let agent: http.Server;
let agentPort: number;

beforeEach(async () => {
	agent = http.createServer((_req, res) => res.end('{"ok":true}'));
	await new Promise<void>((r) => agent.listen(0, "127.0.0.1", r));
	agentPort = (agent.address() as AddressInfo).port;
});

afterEach(async () => {
	await new Promise((r) => agent.close(r));
});

function provider(client: unknown, logger = silentLogger()): IncusWorkspaceProvider {
	return new IncusWorkspaceProvider({
		client: client as IncusClient,
		pool: "mypool",
		profile: "workspace",
		imageAlias: "portikus",
		agentPort,
		logger,
		agentInstructionsPath: "/nonexistent/instructions.md",
	});
}

const START = {
	timeoutSeconds: 10,
	agentToken: "secret-token",
	hostname: "my-label",
	previewHostSuffix: "preview.example.org",
	timezone: "Europe/London",
};

describe("workspace start", () => {
	test("writes every file while the container is stopped (SPEC.md section 24)", async () => {
		const fake = fakeClient();
		fake.state.status = "Running";
		await provider(fake.client).start("ws-test", START);

		const paths = fake.writes.map((w) => w.path);
		expect(paths).toEqual(
			expect.arrayContaining([
				"/etc/hostname",
				"/etc/timezone",
				PROFILE_PATH,
				WORKSPACE_ENV_PATH,
				AGENT_TOKEN_PATH,
			]),
		);
		expect(fake.writes.every((w) => w.status === "Stopped")).toBe(true);
		expect(fake.state.status).toBe("Running");
	});

	test("the profile and the agent's environment file carry the same preview variables", async () => {
		const contents = new Map<string, string>();
		await writeStartFiles(
			{
				async replaceFile(_name: string, path: string, body: string) {
					contents.set(path, body);
				},
			},
			"ws-test",
			{
				hostname: "my-label",
				timezone: "Europe/London",
				previewHostSuffix: "preview.example.org",
				agentToken: "secret-token",
			},
		);
		const pairs = (body: string, prefix: string) =>
			body
				.split("\n")
				.filter((line) => line !== "")
				.filter((line) => line.startsWith(prefix) && !/^(export )?TZ=/.test(line))
				.map((line) => line.slice(prefix.length));
		const env = contents.get(WORKSPACE_ENV_PATH) ?? "";
		const profile = contents.get(PROFILE_PATH) ?? "";
		expect(pairs(env, "")).toEqual([
			"PORTIKUS_PREVIEW=true",
			"PORTIKUS_PREVIEW_HOST_SUFFIX=preview.example.org",
			"__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.preview.example.org",
			"NG_ALLOWED_HOSTS=*.preview.example.org",
			"RAILS_DEVELOPMENT_HOSTS=.preview.example.org",
			"WDS_SOCKET_PORT=0",
			"DANGEROUSLY_DISABLE_HOST_CHECK=true",
			"FORWARDED_ALLOW_IPS=*",
		]);
		// The profile quotes each value, so a shell never expands the `*`.
		expect(
			pairs(profile, "export ").map((line) => line.replace(/='(.*)'$/, "=$1")),
		).toEqual(pairs(env, ""));
		expect(profile).toContain("export NG_ALLOWED_HOSTS='*.preview.example.org'\n");
		expect(env).not.toContain("secret-token");
		expect(env).not.toContain("export");
	});

	test("a failed hostname command warns and the start succeeds", async () => {
		const fake = fakeClient({ hostnameStatus: 1 });
		const logger = silentLogger();
		const warn = vi.spyOn(logger, "warn");

		const result = await provider(fake.client, logger).start("ws-test", START);

		expect(result).toEqual({ ipv4: "127.0.0.1" });
		expect(warn).toHaveBeenCalledWith(
			{ instance: "ws-test", status: 1 },
			expect.stringContaining("hostname"),
		);
		// ADR 0012: the agent token never reaches a log line.
		expect(JSON.stringify(warn.mock.calls)).not.toContain(START.agentToken);
	});

	test("a timed-out starting model seed or Explore check warns with its error code", async () => {
		const fake = fakeClient({ timedOutExecs: true });
		const logger = silentLogger();
		const warn = vi.spyOn(logger, "warn");

		const result = await provider(fake.client, logger).start("ws-test", START);

		expect(result).toEqual({ ipv4: "127.0.0.1" });
		for (const words of ["starting model", "Explore agent"]) {
			expect(warn).toHaveBeenCalledWith(
				{ instance: "ws-test", code: "TIMEOUT", err: "exec timed out" },
				expect.stringContaining(words),
			);
		}
	});

	test("a missing timezone file fails the start", async () => {
		const fake = fakeClient({ lnStatus: 1 });
		await expect(provider(fake.client).start("ws-test", START)).rejects.toMatchObject({
			code: "OPERATION_FAILED",
		});
	});
});

describe("setHostname and setTimezone", () => {
	test("setHostname runs hostname with the label and stays quiet on success", async () => {
		const fake = fakeClient();
		const exec = vi.spyOn(fake.client, "exec");
		const logger = silentLogger();
		const warn = vi.spyOn(logger, "warn");

		await setHostname(fake.client, logger, "ws-test", "my-label", 10);

		expect(exec).toHaveBeenCalledWith(
			"ws-test",
			["hostname", "my-label"],
			{ timeoutSeconds: 10 },
			undefined,
		);
		expect(warn).not.toHaveBeenCalled();
	});

	test("setTimezone throws an IncusError naming the missing zone file", async () => {
		const fake = fakeClient({ lnStatus: 1 });
		const err = await setTimezone(fake.client, "ws-test", "Europe/London", 10).catch(
			(e) => e,
		);
		expect(err).toBeInstanceOf(IncusError);
		expect((err as Error).message).toContain("/usr/share/zoneinfo/Europe/London");
	});
});

// The caller's signal only ends the agent wait early; its own 15 s stays (ADR 0034).
describe("waitForAgent and the caller's signal", () => {
	let agent: http.Server;
	let port: number;
	let polls: number;

	beforeEach(async () => {
		polls = 0;
		agent = http.createServer((_req, res) => {
			polls++;
			res.writeHead(503);
			res.end();
		});
		await new Promise<void>((r) => agent.listen(0, "127.0.0.1", r));
		port = (agent.address() as AddressInfo).port;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await new Promise<void>((r) => agent.close(() => r()));
	});

	test("keeps its 15 s limit while the caller's budget allows", async () => {
		// Each clock read jumps 6 s, so the 15 s limit ends the wait after a few polls.
		const realNow = Date.now();
		let reads = 0;
		vi.spyOn(Date, "now").mockImplementation(() => realNow + 6_000 * reads++);
		const caller = new AbortController();
		const err = await waitForAgent(
			silentLogger(),
			"127.0.0.1",
			port,
			"t",
			caller.signal,
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(IncusError);
		expect((err as IncusError).code).toBe("TIMEOUT");
		expect((err as Error).message).toContain(`${AGENT_HEALTH_TIMEOUT_MS}ms`);
		expect(polls).toBeGreaterThan(0);
		expect(caller.signal.aborted).toBe(false);
	});

	test("an aborted caller ends the wait without another poll", async () => {
		const caller = new AbortController();
		caller.abort(new IncusError("TIMEOUT", "the caller hung up"));
		await expect(
			waitForAgent(silentLogger(), "127.0.0.1", port, "t", caller.signal),
		).rejects.toThrow("the caller hung up");
		expect(polls).toBe(0);
	});
});

// A replaced agent must not satisfy readiness with a redirect, a huge or broken body,
// or anything but the health reply (SPEC.md 23.5, 24.2).
describe("waitForAgent readiness check", () => {
	const servers: http.Server[] = [];

	async function listen(handler: http.RequestListener): Promise<number> {
		const s = http.createServer(handler);
		servers.push(s);
		await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
		return (s.address() as AddressInfo).port;
	}

	/** Two polls, then the clock jumps past the 15 s limit so a rejected reply ends in TIMEOUT. */
	function fastClock() {
		const realNow = Date.now();
		let reads = 0;
		vi.spyOn(Date, "now").mockImplementation(() => realNow + 6_000 * reads++);
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
	});

	async function rejected(port: number): Promise<unknown> {
		fastClock();
		return waitForAgent(silentLogger(), "127.0.0.1", port, "t").catch(
			(e: unknown) => e,
		);
	}

	test("a valid health reply is ready", async () => {
		const port = await listen((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		});
		await expect(
			waitForAgent(silentLogger(), "127.0.0.1", port, "t"),
		).resolves.toBeUndefined();
	});

	test("a redirect to a server answering 200 is not ready", async () => {
		let followed = 0;
		const target = await listen((_req, res) => {
			followed++;
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		});
		const port = await listen((_req, res) => {
			res.writeHead(302, { location: `http://127.0.0.1:${target}/health` });
			res.end();
		});
		const err = await rejected(port);
		expect((err as IncusError).code).toBe("TIMEOUT");
		expect(followed).toBe(0);
	});

	test("an oversized body is not ready", async () => {
		const port = await listen((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(`{"ok":true,"pad":"${"x".repeat(100_000)}"}`);
		});
		expect(((await rejected(port)) as IncusError).code).toBe("TIMEOUT");
	});

	test("a body cut mid-stream is not ready", async () => {
		const port = await listen((req, res) => {
			res.writeHead(200, { "content-length": "11" });
			res.write('{"ok"');
			setImmediate(() => req.socket.destroy());
		});
		expect(((await rejected(port)) as IncusError).code).toBe("TIMEOUT");
	});

	test("a 200 with a malformed or wrong body is not ready", async () => {
		for (const body of ["", "not json", '{"ok":false}', "{}"]) {
			const port = await listen((_req, res) => {
				res.writeHead(200);
				res.end(body);
			});
			expect(((await rejected(port)) as IncusError).code).toBe("TIMEOUT");
			vi.restoreAllMocks();
		}
	});
});

// The start's own limit ending mid-wait is a TIMEOUT the worker answers with 504, not a 500.
describe("waitForAddress and its signal", () => {
	const neverRunning = {
		async get(): Promise<unknown> {
			return { status: "Starting" };
		},
	} as unknown as Pick<IncusClient, "get">;

	test("its own limit running out mid-sleep is a TIMEOUT", async () => {
		const err = await waitForAddress(
			neverRunning,
			"ws-test",
			Date.now() + 60_000,
			AbortSignal.timeout(50),
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(IncusError);
		expect((err as IncusError).code).toBe("TIMEOUT");
	});

	test("a caller's abort reason is rethrown", async () => {
		const caller = new AbortController();
		const reason = new Error("the caller hung up");
		setTimeout(() => caller.abort(reason), 50);
		await expect(
			waitForAddress(neverRunning, "ws-test", Date.now() + 60_000, caller.signal),
		).rejects.toBe(reason);
	});
});
