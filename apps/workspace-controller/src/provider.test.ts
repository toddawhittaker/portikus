import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { Duplex } from "node:stream";
import { collectingLogger } from "@portikus/observability/testing";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import {
	type FakeHostNetwork,
	fakeHostNetwork,
	incusError,
	isolatedInstance,
	PROFILE_DEVICES,
	readBody,
	respond,
	runningWithAddress,
	serveHostNetwork,
	sync,
	TEST_MAC,
} from "./fake-incus-http.js";
import { SEED_INFO_KEY, SEED_SHARE_KEY, VolumeInUseError } from "./host.js";
import { IncusClient, IncusError } from "./incus.js";
import {
	INSTANCE_CREATE_WAIT_SECONDS,
	IncusWorkspaceProvider,
	VOLUME_CREATE_TIMEOUT_MS,
} from "./provider.js";
import { InstanceNotStoppedError } from "./provider-host.js";
import { AGENT_HEALTH_TIMEOUT_MS } from "./start-setup.js";

let socketPath: string;
let server: http.Server;
/** The bridge, leases and other instances every test's fake host answers with. */
let hostNet: FakeHostNetwork;
beforeEach(() => {
	hostNet = fakeHostNetwork();
});
let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
let upgrade: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void = (
	_req,
	socket,
) => socket.destroy();

beforeAll(async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-test-"));
	socketPath = path.join(dir, "test.sock");
	server = http.createServer((req, res) => {
		if (!serveHostNetwork(hostNet, req, res)) handler(req, res);
	});
	server.on("upgrade", (req, socket, head) => upgrade(req, socket, head));
	await new Promise<void>((r) => server.listen(socketPath, r));
});

afterAll(async () => {
	await new Promise<void>((resolve, reject) =>
		server.close((err) => (err ? reject(err) : resolve())),
	);
});

const AGENT_TOKEN = "a".repeat(64);

// A stand-in workspace agent on loopback. The fake Incus reports 127.0.0.1
// as the instance address, so the provider dials this server.
let agent: http.Server;
let agentPort: number;
let agentRequests: number;
let agentToken: string;

beforeAll(async () => {
	agentToken = AGENT_TOKEN;
	agentRequests = 0;
	agent = http.createServer((req, res) => {
		agentRequests++;
		if (req.headers.authorization === `Bearer ${agentToken}`) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		} else {
			res.writeHead(401);
			res.end();
		}
	});
	await new Promise<void>((r) => agent.listen(0, "127.0.0.1", r));
	agentPort = (agent.address() as { port: number }).port;
});

afterAll(async () => {
	await new Promise<void>((resolve, reject) =>
		agent.close((err) => (err ? reject(err) : resolve())),
	);
});

afterEach(() => {
	agentToken = AGENT_TOKEN;
});

let provider: IncusWorkspaceProvider;

/** What an aborted call rejects with, so the worker answers 504 TIMEOUT, not 500. */
const TIMED_OUT = { name: "IncusError", code: "TIMEOUT" };
let statusPath: string;

beforeEach(() => {
	statusPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "thinpool-")), "s.json");
	const client = new IncusClient({
		socketPath,
		project: "testproj",
	});
	provider = new IncusWorkspaceProvider({
		client,
		pool: "mypool",
		profile: "workspace",
		imageAlias: "portikus",
		agentPort,
		thinPoolStatusPath: statusPath,
	});
});

/** A fake Incus whose pool is `used` of 100 bytes full; records every request. */
function poolAt(used: number, requests: string[]) {
	return async (req: http.IncomingMessage, res: http.ServerResponse) => {
		await readBody(req);
		requests.push(`${req.method} ${req.url}`);
		if (req.method === "GET" && req.url?.startsWith("/1.0/instances/")) {
			respond(res, 404, {
				type: "error",
				status_code: 404,
				error: "Instance not found",
			});
		} else if (req.url?.includes("/storage-pools/mypool/resources")) {
			respond(res, 200, sync({ space: { used, total: 100 } }));
		} else if (req.url?.includes("/images/aliases/")) {
			respond(res, 200, sync({ target: "sha256abc" }));
		} else {
			respond(res, 200, sync({}));
		}
	};
}

const SIZES = { homeGiB: 25, dockerGiB: 20, recoveryGiB: 3 };

test("create is refused with POOL_FULL at 90% data use, before any volume is made", async () => {
	const requests: string[] = [];
	handler = poolAt(90, requests);
	await expect(provider.create("ws-test", SIZES)).rejects.toMatchObject({
		code: "POOL_FULL",
	});
	expect(requests).toEqual([
		"GET /1.0/instances/ws-test?project=testproj",
		"GET /1.0/storage-pools/mypool/resources?project=testproj",
	]);
});

test("a full pool does not refuse adopting an instance that already exists", async () => {
	const requests: string[] = [];
	const full = poolAt(95, requests);
	handler = async (req, res) => {
		if (req.method === "GET" && req.url?.startsWith("/1.0/instances/ws-test")) {
			await readBody(req);
			respond(res, 200, sync({ name: "ws-test", status: "Stopped" }));
		} else if (req.method === "POST" && req.url?.startsWith("/1.0/instances?")) {
			await readBody(req);
			respond(res, 409, { type: "error", status_code: 409, error: "already exists" });
		} else {
			await full(req, res);
		}
	};
	expect((await provider.create("ws-test", SIZES)).created).toBe(false);
	expect(requests.some((r) => r.includes("/resources"))).toBe(false);
});

/** Incus 7.7's real reply to creating an instance that already exists. */
const INCUS_ALREADY_EXISTS = JSON.parse(
	fs.readFileSync(
		new URL("./incus-already-exists.fixture.json", import.meta.url),
		"utf8",
	),
) as { httpStatus: number; body: unknown };

/** The pool handler, but the instance create gets `reply` as an HTTP error. */
function createRefusedWith(status: number, reply: unknown) {
	const base = poolAt(10, []);
	return async (req: http.IncomingMessage, res: http.ServerResponse) => {
		if (req.method === "POST" && req.url?.startsWith("/1.0/instances?")) {
			await readBody(req);
			respond(res, status, reply);
		} else {
			await base(req, res);
		}
	};
}

test("create on an existing instance takes the already-exists path on Incus 7.7's real reply", async () => {
	handler = createRefusedWith(
		INCUS_ALREADY_EXISTS.httpStatus,
		INCUS_ALREADY_EXISTS.body,
	);
	const result = await provider.create("ws-v1dup", SIZES);
	expect(result.created).toBe(false);
});

test("a 500 that names a different instance is still a failure", async () => {
	handler = createRefusedWith(500, {
		...(INCUS_ALREADY_EXISTS.body as object),
		error: 'Instance "ws-other" already exists',
	});
	await expect(provider.create("ws-v1dup", SIZES)).rejects.toMatchObject({
		code: "OPERATION_FAILED",
	});
});

test("any other 500 on the instance create is still a failure", async () => {
	handler = createRefusedWith(500, {
		...(INCUS_ALREADY_EXISTS.body as object),
		error:
			'Failed creating instance "ws-v1dup": Instance "ws-v1dup" already exists later',
	});
	await expect(provider.create("ws-v1dup", SIZES)).rejects.toMatchObject({
		code: "OPERATION_FAILED",
	});
});

test("the instance create waits long enough for a slow first create, inside the worker's 300 s", async () => {
	expect(INSTANCE_CREATE_WAIT_SECONDS).toBeGreaterThan(60);
	expect(INSTANCE_CREATE_WAIT_SECONDS).toBeLessThan(300);
	const client = new IncusClient({ socketPath, project: "testproj" });
	const spy = vi.spyOn(client, "request");
	const own = new IncusWorkspaceProvider({
		client,
		pool: "mypool",
		profile: "workspace",
		imageAlias: "portikus",
		agentPort,
		thinPoolStatusPath: statusPath,
	});
	handler = poolAt(10, []);
	await own.create("ws-test", SIZES);
	const create = spy.mock.calls.find(
		(c) => c[0] === "POST" && c[1] === "/1.0/instances",
	);
	expect(create?.[2]?.waitSeconds).toBe(INSTANCE_CREATE_WAIT_SECONDS);
});

test("volume creates get their own longer bound than the 30 s default", async () => {
	expect(VOLUME_CREATE_TIMEOUT_MS).toBeGreaterThan(30_000);
	const client = new IncusClient({ socketPath, project: "testproj" });
	const spy = vi.spyOn(client, "request");
	const own = new IncusWorkspaceProvider({
		client,
		pool: "mypool",
		profile: "workspace",
		imageAlias: "portikus",
		agentPort,
		thinPoolStatusPath: statusPath,
	});
	handler = poolAt(10, []);
	await own.create("ws-test", SIZES);
	const volumeCalls = spy.mock.calls.filter(
		(c) => c[0] === "POST" && String(c[1]).includes("/volumes/custom"),
	);
	expect(volumeCalls).toHaveLength(3);
	for (const call of volumeCalls)
		expect(call[2]?.timeoutMs).toBe(VOLUME_CREATE_TIMEOUT_MS);
});

test("create is refused when metadata use reaches 90%, even with data room", async () => {
	fs.writeFileSync(
		statusPath,
		JSON.stringify({
			observedAt: new Date().toISOString(),
			dataPercent: 10,
			metadataPercent: 90.5,
		}),
	);
	handler = poolAt(10, []);
	await expect(provider.create("ws-test", SIZES)).rejects.toMatchObject({
		code: "POOL_FULL",
	});
});

test("create goes ahead just under 90%", async () => {
	handler = poolAt(89, []);
	expect((await provider.create("ws-test", SIZES)).created).toBe(true);
});

/** poolAt, plus a seed of `seedBytes` (or none when null) and no Docker volume yet. */
function seededPoolAt(used: number, seedBytes: number | null) {
	const base = poolAt(used, []);
	return async (req: http.IncomingMessage, res: http.ServerResponse) => {
		if (
			req.method === "GET" &&
			req.url?.includes("/volumes/custom/portikus-docker-seed?")
		) {
			await readBody(req);
			const config =
				seedBytes === null
					? {}
					: {
							[SEED_INFO_KEY]: JSON.stringify({
								images: ["alpine:3"],
								sizeBytes: seedBytes,
								imageVersion: "2026.09.15",
								builtAt: "2026-09-30T00:00:00.000Z",
							}),
						};
			respond(res, 200, sync({ config }));
		} else if (
			req.method === "GET" &&
			req.url?.includes("/volumes/custom/ws-test-docker?")
		) {
			await readBody(req);
			respond(res, 404, { type: "error", status_code: 404, error: "not found" });
		} else {
			await base(req, res);
		}
	};
}

describe("create counts the Docker seed it will copy (SPEC.md 24.5, SEC1)", () => {
	test("refused when the seed tips the pool to 90%", async () => {
		handler = seededPoolAt(80, 10);
		await expect(provider.create("ws-test", SIZES)).rejects.toMatchObject({
			code: "POOL_FULL",
			message: expect.stringContaining("90% full"),
		});
	});

	test("admitted when the pool plus the seed stays below 90%", async () => {
		handler = seededPoolAt(80, 9);
		expect((await provider.create("ws-test", SIZES)).created).toBe(true);
	});

	test("admitted with no seed", async () => {
		handler = seededPoolAt(89, null);
		expect((await provider.create("ws-test", SIZES)).created).toBe(true);
	});

	test("admitted when the seed's size cannot be read", async () => {
		const base = seededPoolAt(89, 50);
		handler = async (req, res) => {
			if (
				req.method === "GET" &&
				req.url?.includes("/volumes/custom/portikus-docker-seed?")
			) {
				await readBody(req);
				respond(res, 500, { type: "error", status_code: 500, error: "boom" });
			} else {
				await base(req, res);
			}
		};
		expect((await provider.create("ws-test", SIZES)).created).toBe(true);
	});
});

test("create sends both disk devices in one POST and returns created", async () => {
	const requests: Array<{ method: string; url: string; body: string }> = [];
	handler = async (req, res) => {
		const body = await readBody(req);
		requests.push({
			method: req.method ?? "",
			url: req.url ?? "",
			body,
		});

		if (req.url?.includes("/volumes/custom")) {
			respond(res, 200, sync({}));
		} else if (req.url?.includes("/images/aliases/")) {
			respond(res, 200, sync({ target: "sha256abc" }));
		} else if (req.method === "POST" && req.url?.includes("/instances")) {
			respond(res, 200, sync({}));
		} else {
			respond(res, 200, sync({}));
		}
	};

	const result = await provider.create("ws-test", {
		homeGiB: 25,
		dockerGiB: 20,
		recoveryGiB: 3,
	});
	expect(result.created).toBe(true);
	expect(result.imageFingerprint).toBe("sha256abc");

	// Find the POST /instances request.
	const instancePost = requests.find(
		(r) =>
			r.method === "POST" &&
			r.url?.includes("/1.0/instances") &&
			!r.url?.includes("/volumes"),
	);
	if (!instancePost) {
		throw new Error("expected a POST /instances request");
	}
	const parsed = JSON.parse(instancePost.body);
	expect(parsed.devices.home.path).toBe("/home/student");
	expect(parsed.devices.docker.path).toBe("/var/lib/docker");
	// The recovery volume is its own storage class (ADR 0020).
	expect(parsed.devices.recovery).toEqual({
		type: "disk",
		pool: "mypool",
		source: "ws-test-recovery",
		path: "/var/lib/portikus/recovery",
		"limits.read": "50MB",
		"limits.write": "50MB",
	});
	const volumes = requests
		.filter((r) => r.method === "POST" && r.url.includes("/volumes/custom"))
		.map((r) => JSON.parse(r.body));
	expect(volumes).toEqual([
		{ name: "ws-test-home", config: { size: "25GiB" } },
		{ name: "ws-test-docker", config: { size: "20GiB" } },
		{ name: "ws-test-recovery", config: { size: "3GiB" } },
	]);
});

test("create reuses existing volumes on 409 when they are as expected", async () => {
	const state = fakeIncus();
	serveIncus(state);

	const result = await provider.create("ws-test", SIZES);

	expect(result.created).toBe(true);
	expect(state.createdVolumes).toHaveLength(0);
	expect(state.instanceCreates).toHaveLength(1);
});

test("start writes its files before the container runs, then waits for agent health", async () => {
	let pollCount = 0;
	const pushes: Array<{
		url: string;
		headers: http.IncomingHttpHeaders;
		body: string;
	}> = [];
	let agentRequestsAtPush = -1;
	const execs: string[] = [];
	// Every request in order, so file writes can be placed against the start.
	const order: string[] = [];
	let started = false;
	handler = async (req, res) => {
		const body = await readBody(req);
		if (req.url?.includes("/exec")) {
			order.push("exec");
			execs.push(body);
			respond(res, 200, sync({}));
		} else if (req.url?.includes("/files")) {
			order.push(`${req.method} files`);
			if (req.method === "POST") {
				pushes.push({ url: req.url, headers: req.headers, body });
				agentRequestsAtPush = agentRequests;
			}
			respond(res, 200, sync({}));
		} else if (req.method === "PUT" && req.url?.includes("/state")) {
			order.push("start");
			started = true;
			respond(res, 200, sync({}));
		} else if (req.method === "GET" && req.url?.includes("/state") && !started) {
			respond(res, 200, sync({ status: "Stopped" }));
		} else if (req.method === "GET" && req.url?.includes("/state")) {
			pollCount++;
			if (pollCount < 3) {
				respond(res, 200, sync({ status: "Running", network: {} }));
			} else {
				respond(res, 200, sync(runningWithAddress("127.0.0.1")));
			}
		} else {
			respond(res, 200, sync(isolatedInstance()));
		}
	};

	const before = agentRequests;
	const result = await provider.start("ws-test", {
		timeoutSeconds: 10,
		agentToken: AGENT_TOKEN,
		hostname: "tw7",
		previewHostSuffix: "preview.portikus.example.edu",
		timezone: "America/New_York",
	});

	expect(result.ipv4).toBe("127.0.0.1");
	expect(pollCount).toBeGreaterThanOrEqual(3);
	// While the container is stopped no student process can put a named pipe
	// back between a delete and a push, and nothing is ever read (SPEC.md §24).
	expect(order.filter((o) => o !== "exec")).toEqual([
		"DELETE files",
		"POST files",
		"DELETE files",
		"POST files",
		"DELETE files",
		"POST files",
		"DELETE files",
		"POST files",
		"DELETE files",
		"POST files",
		"start",
	]);
	const [hostnamePush, timezonePush, profilePush, workspaceEnvPush, push] = pushes;
	if (!hostnamePush || !timezonePush || !profilePush || !workspaceEnvPush || !push) {
		throw new Error("expected five file pushes");
	}
	expect(hostnamePush.url).toContain("path=%2Fetc%2Fhostname");
	expect(hostnamePush.body).toBe("tw7\n");
	expect(hostnamePush.headers["x-incus-uid"]).toBe("0");
	// The container runs in the owner's zone from this start on:
	// /etc/timezone for the tools that read it, /etc/localtime for libc.
	expect(timezonePush.url).toContain("path=%2Fetc%2Ftimezone");
	expect(timezonePush.body).toBe("America/New_York\n");
	expect(timezonePush.headers["x-incus-uid"]).toBe("0");
	expect(timezonePush.headers["x-incus-mode"]).toBe("0644");
	// The running container takes the label now; the file is for the next boot.
	expect(execs.map((body) => JSON.parse(body).command)).toContainEqual([
		"hostname",
		"tw7",
	]);
	const localtime = execs.find((body) => body.includes("localtime"));
	if (!localtime) throw new Error("expected an exec linking /etc/localtime");
	expect(JSON.parse(localtime).command).toEqual([
		"ln",
		"-sfn",
		"/usr/share/zoneinfo/America/New_York",
		"/etc/localtime",
	]);
	// Every login shell reads this, so a terminal sees the preview suffix, and
	// Vite 6 allows every host under it (a leading dot matches the suffix and
	// its subdomains). It is owned by root, world readable, and has no secret.
	expect(profilePush.url).toContain("path=%2Fetc%2Fprofile.d%2Fportikus.sh");
	expect(profilePush.body).toBe(
		"export PORTIKUS_PREVIEW='true'\nexport PORTIKUS_PREVIEW_HOST_SUFFIX='preview.portikus.example.edu'\n" +
			"export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS='.preview.portikus.example.edu'\n" +
			"export NG_ALLOWED_HOSTS='*.preview.portikus.example.edu'\n" +
			"export RAILS_DEVELOPMENT_HOSTS='.preview.portikus.example.edu'\n" +
			"export WDS_SOCKET_PORT='0'\nexport DANGEROUSLY_DISABLE_HOST_CHECK='true'\nexport FORWARDED_ALLOW_IPS='*'\n" +
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a placeholder
			'export TZ="${TZ:-America/New_York}"\n',
	);
	expect(profilePush.headers["x-incus-uid"]).toBe("0");
	expect(profilePush.headers["x-incus-gid"]).toBe("0");
	expect(profilePush.headers["x-incus-mode"]).toBe("0644");
	expect(profilePush.body).not.toContain(AGENT_TOKEN);
	// The agent's unit reads this one, so a coding agent's chat gets the same
	// variables as a login shell. It is plain KEY=value for systemd, with no
	// `export` and no TZ (a shell default has no meaning there).
	expect(workspaceEnvPush.url).toContain("path=%2Fetc%2Fportikus%2Fworkspace.env");
	expect(workspaceEnvPush.body).toBe(
		"PORTIKUS_PREVIEW=true\nPORTIKUS_PREVIEW_HOST_SUFFIX=preview.portikus.example.edu\n" +
			"__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.preview.portikus.example.edu\n" +
			"NG_ALLOWED_HOSTS=*.preview.portikus.example.edu\n" +
			"RAILS_DEVELOPMENT_HOSTS=.preview.portikus.example.edu\n" +
			"WDS_SOCKET_PORT=0\nDANGEROUSLY_DISABLE_HOST_CHECK=true\nFORWARDED_ALLOW_IPS=*\n",
	);
	expect(workspaceEnvPush.headers["x-incus-uid"]).toBe("0");
	expect(workspaceEnvPush.headers["x-incus-gid"]).toBe("0");
	expect(workspaceEnvPush.headers["x-incus-mode"]).toBe("0644");
	expect(workspaceEnvPush.body).not.toContain(AGENT_TOKEN);
	expect(push.url).toContain("path=%2Fetc%2Fportikus%2Fagent.token");
	expect(push.headers["x-incus-uid"]).toBe("1000");
	expect(push.headers["x-incus-mode"]).toBe("0600");
	expect(push.body).toBe(AGENT_TOKEN);
	// The token file lands before the first health request.
	expect(agentRequestsAtPush).toBe(before);
	expect(agentRequests).toBeGreaterThan(before);
});

/**
 * The zone is set by linking a file from the image. If the image
 * has no such file the link fails, and the container would come up in the
 * wrong zone with nothing said. The start must fail instead.
 */
test("start fails when the image has no file for the chosen zone", async () => {
	handler = async (req, res) => {
		await readBody(req);
		if (req.url?.includes("/operations/exec-1/wait")) {
			respond(res, 200, sync({ status_code: 200, metadata: { return: 1 } }));
		} else if (req.url?.includes("/exec")) {
			// Incus runs an exec as an operation and reports the exit status.
			respond(res, 202, {
				type: "async",
				status: "Operation created",
				status_code: 100,
				operation: "/1.0/operations/exec-1",
			});
		} else if (req.url?.includes("/files")) {
			respond(res, 200, sync({}));
		} else if (req.method === "GET" && req.url?.includes("/state")) {
			respond(res, 200, sync(runningWithAddress("127.0.0.1")));
		} else {
			respond(res, 200, sync(isolatedInstance()));
		}
	};

	await expect(
		provider.start("ws-test", {
			timeoutSeconds: 10,
			agentToken: AGENT_TOKEN,
			hostname: "tw7",
			previewHostSuffix: "preview.portikus.example.edu",
			timezone: "America/New_York",
		}),
	).rejects.toMatchObject({
		code: "OPERATION_FAILED",
		message: expect.stringContaining("America/New_York"),
	});
});

test("start refuses a hostname that is not a DNS label", async () => {
	handler = async (req, res) => {
		await readBody(req);
		respond(res, 200, sync({}));
	};

	await expect(
		provider.start("ws-test", {
			timeoutSeconds: 10,
			agentToken: AGENT_TOKEN,
			hostname: "tw7; rm -rf /",
			previewHostSuffix: "preview.portikus.example.edu",
			timezone: "America/New_York",
		}),
	).rejects.toMatchObject({ code: "INVALID_NAME" });
});

test(
	"the agent health wait has its own budget, not the whole start timeout",
	async () => {
		// The agent only honours a different token, so /health stays 401.
		agentToken = "b".repeat(64);
		handler = async (req, res) => {
			await readBody(req);
			if (req.url?.includes("/files")) {
				respond(res, 200, sync({}));
			} else if (req.method === "PUT" && req.url?.includes("/state")) {
				respond(res, 200, sync({}));
			} else if (req.method === "GET" && req.url?.includes("/state")) {
				respond(res, 200, sync(runningWithAddress("127.0.0.1")));
			} else {
				respond(res, 200, sync(isolatedInstance()));
			}
		};

		const started = Date.now();
		// A generous start timeout: the health wait must still give up on its
		// own budget, so one broken agent cannot block the worker's start loop.
		await expect(
			provider.start("ws-test", {
				timeoutSeconds: 120,
				agentToken: AGENT_TOKEN,
				hostname: "tw7",
				previewHostSuffix: "preview.portikus.example.edu",
				timezone: "America/New_York",
			}),
		).rejects.toMatchObject({ code: "TIMEOUT" });
		const elapsed = Date.now() - started;
		expect(elapsed).toBeGreaterThanOrEqual(AGENT_HEALTH_TIMEOUT_MS - 1000);
		expect(elapsed).toBeLessThan(AGENT_HEALTH_TIMEOUT_MS + 10_000);
	},
	AGENT_HEALTH_TIMEOUT_MS + 15_000,
);

test("start with no IP by deadline throws TIMEOUT", async () => {
	handler = async (req, res) => {
		await readBody(req);
		if (req.method === "PUT" && req.url?.includes("/state")) {
			respond(res, 200, sync({}));
		} else if (req.method === "GET" && req.url?.includes("/state")) {
			respond(res, 200, sync({ status: "Running", network: {} }));
		} else {
			respond(res, 200, sync(isolatedInstance()));
		}
	};

	await expect(
		provider.start("ws-test", {
			timeoutSeconds: 1,
			agentToken: AGENT_TOKEN,
			hostname: "tw7",
			previewHostSuffix: "preview.portikus.example.edu",
			timezone: "America/New_York",
		}),
	).rejects.toMatchObject({
		code: "TIMEOUT",
	});
});

test("stop graceful success returns forced false", async () => {
	handler = async (req, res) => {
		await readBody(req);
		respond(res, 200, sync({}));
	};

	const result = await provider.stop("ws-test", {
		timeoutSeconds: 5,
	});
	expect(result.forced).toBe(false);
});

test("stop graceful failure retries with force true", async () => {
	let callCount = 0;
	handler = async (req, res) => {
		const _body = await readBody(req);
		if (req.method === "PUT" && req.url?.includes("/state")) {
			callCount++;
			if (callCount === 1) {
				// Graceful stop fails.
				respond(res, 400, {
					type: "error",
					status: "Failure",
					status_code: 400,
					error: "stop failed",
				});
			} else {
				// Force stop succeeds.
				respond(res, 200, sync({}));
			}
		} else {
			respond(res, 200, sync({}));
		}
	};

	const result = await provider.stop("ws-test", {
		timeoutSeconds: 5,
	});
	expect(result.forced).toBe(true);
	expect(callCount).toBe(2);
});

test("a failed graceful stop logs its reason before forcing", async () => {
	let callCount = 0;
	handler = async (req, res) => {
		await readBody(req);
		if (req.method === "PUT" && req.url?.includes("/state")) {
			callCount++;
			if (callCount === 1) {
				respond(res, 400, {
					type: "error",
					status: "Failure",
					status_code: 400,
					error: "stop failed",
				});
				return;
			}
		}
		respond(res, 200, sync({}));
	};
	const { logger, lines } = collectingLogger();
	const own = new IncusWorkspaceProvider({
		client: new IncusClient({ socketPath, project: "testproj" }),
		pool: "mypool",
		profile: "workspace",
		imageAlias: "portikus",
		agentPort,
		logger,
	});

	const result = await own.stop("ws-test", { timeoutSeconds: 5 });
	expect(result.forced).toBe(true);
	const line = lines.find((l) => String(l.msg).includes("graceful stop failed"));
	expect(line).toMatchObject({ instance: "ws-test" });
	expect(String(line?.err)).toContain("stop failed");
});

// Incus answers the wait with a success reply even when the graceful stop
// failed or is still running; the forced stop must follow all the same.
for (const [outcome, operation] of [
	[
		"fails",
		{
			status_code: 400,
			status: "Failure",
			err: 'Failed shutting down instance, status is "Running": context deadline exceeded',
		},
	],
	["is still running", { status_code: 103, status: "Running", err: "" }],
] as const) {
	test(`a graceful stop whose operation ${outcome} is retried with force`, async () => {
		const puts: Array<{ force?: boolean }> = [];
		handler = async (req, res) => {
			const body = await readBody(req);
			if (req.method === "PUT" && req.url?.includes("/state")) {
				puts.push(JSON.parse(body));
				respond(res, 202, {
					type: "async",
					status: "Operation created",
					status_code: 100,
					operation: `/1.0/operations/stop-${puts.length}`,
				});
			} else if (req.url?.includes("/operations/stop-1/wait")) {
				respond(res, 200, sync(operation));
			} else if (req.url?.includes("/operations/stop-2/wait")) {
				respond(res, 200, sync({ status_code: 200, status: "Success", err: "" }));
			} else {
				respond(res, 200, sync({ status: "Running" }));
			}
		};

		const result = await provider.stop("ws-test", { timeoutSeconds: 5 });
		expect(result.forced).toBe(true);
		expect(puts.map((p) => p.force)).toEqual([false, true]);
	});
}

/** A fake Incus for stop: both stop PUTs fail inside their operation; the state read reports `after`. */
function stopsFail(after: string, puts: Array<{ force?: boolean }>) {
	return async (req: http.IncomingMessage, res: http.ServerResponse) => {
		const body = await readBody(req);
		if (req.method === "PUT" && req.url?.includes("/state")) {
			puts.push(JSON.parse(body));
			respond(res, 202, {
				type: "async",
				status: "Operation created",
				status_code: 100,
				operation: `/1.0/operations/stop-${puts.length}`,
			});
		} else if (req.url?.includes("/wait")) {
			respond(
				res,
				200,
				sync({ status_code: 400, status: "Failure", err: "stop failed" }),
			);
		} else {
			// The first read is stop()'s own check; later ones follow the failed stops.
			respond(res, 200, sync({ status: puts.length === 0 ? "Running" : after }));
		}
	};
}

test("a forced stop that fails because the graceful stop just finished still reports stopped", async () => {
	const puts: Array<{ force?: boolean }> = [];
	handler = stopsFail("Stopped", puts);
	const result = await provider.stop("ws-test", { timeoutSeconds: 5 });
	expect(result.forced).toBe(true);
	expect(puts.map((p) => p.force)).toEqual([false, true]);
});

// A stop that meets an instance already shutting down fails in
// Incus with "Invalid PID -1"; the instance reads Stopping, then Stopped.
test("a stop that races an instance already shutting down reports stopped", async () => {
	const puts: Array<{ force?: boolean }> = [];
	let readsAfter = 0;
	handler = async (req, res) => {
		const body = await readBody(req);
		if (req.method === "PUT" && req.url?.includes("/state")) {
			puts.push(JSON.parse(body));
			respond(res, 202, {
				type: "async",
				status: "Operation created",
				status_code: 100,
				operation: `/1.0/operations/stop-${puts.length}`,
			});
		} else if (req.url?.includes("/wait")) {
			respond(
				res,
				200,
				sync({ status_code: 400, status: "Failure", err: "Invalid PID -1" }),
			);
		} else if (puts.length === 0) {
			respond(res, 200, sync({ status: "Running" }));
		} else {
			readsAfter++;
			respond(res, 200, sync({ status: readsAfter < 3 ? "Stopping" : "Stopped" }));
		}
	};
	const result = await provider.stop("ws-test", { timeoutSeconds: 5 });
	expect(result.forced).toBe(true);
	expect(puts.map((p) => p.force)).toEqual([false, true]);
});

test("a forced stop that fails while the instance still runs is an error", async () => {
	handler = stopsFail("Running", []);
	await expect(provider.stop("ws-test", { timeoutSeconds: 1 })).rejects.toMatchObject({
		code: "OPERATION_FAILED",
	});
});

test("stop on an already-stopped instance is a no-op", async () => {
	let puts = 0;
	handler = async (req, res) => {
		await readBody(req);
		if (req.method === "PUT") {
			puts++;
			respond(res, 200, sync({}));
			return;
		}
		respond(res, 200, sync({ status: "Stopped" }));
	};

	const result = await provider.stop("ws-test", { timeoutSeconds: 5 });
	expect(result.forced).toBe(false);
	expect(puts).toBe(0);
});

// As seen on the rehearsal VM: for about a second of a shutdown
// Incus answers the state read itself with 500 "Invalid PID -1".
test("a stop whose first state read fails with Invalid PID -1 reports stopped", async () => {
	const puts: Array<{ force?: boolean }> = [];
	let reads = 0;
	handler = async (req, res) => {
		const body = await readBody(req);
		if (req.method === "PUT" && req.url?.includes("/state")) {
			puts.push(JSON.parse(body));
			respond(res, 202, {
				type: "async",
				status: "Operation created",
				status_code: 100,
				operation: `/1.0/operations/stop-${puts.length}`,
			});
		} else if (req.url?.includes("/wait")) {
			respond(
				res,
				200,
				sync({ status_code: 400, status: "Failure", err: "Invalid PID -1" }),
			);
		} else if (++reads < 3) {
			respond(res, 500, {
				type: "error",
				status: "",
				status_code: 0,
				error_code: 500,
				error: "Invalid PID -1",
			});
		} else {
			respond(res, 200, sync({ status: "Stopped" }));
		}
	};
	const result = await provider.stop("ws-test", { timeoutSeconds: 5 });
	expect(result.forced).toBe(true);
});

test("a normal stop after one failed state read is not forced", async () => {
	const puts: Array<{ force?: boolean }> = [];
	let reads = 0;
	handler = async (req, res) => {
		const body = await readBody(req);
		if (req.method === "PUT" && req.url?.includes("/state")) {
			puts.push(JSON.parse(body));
			respond(res, 202, {
				type: "async",
				status: "Operation created",
				status_code: 100,
				operation: "/1.0/operations/stop-1",
			});
		} else if (req.url?.includes("/wait")) {
			respond(res, 200, sync({ status_code: 200, status: "Success" }));
		} else if (++reads === 1) {
			respond(res, 500, { type: "error", error_code: 500, error: "Invalid PID -1" });
		} else {
			respond(res, 200, sync({ status: "Stopped" }));
		}
	};
	const result = await provider.stop("ws-test", { timeoutSeconds: 5 });
	expect(result.forced).toBe(false);
	expect(puts).toEqual([expect.objectContaining({ force: false })]);
});

for (const code of [403, 500]) {
	test(`a stop still rejects when every state read answers ${code}`, async () => {
		handler = async (req, res) => {
			await readBody(req);
			if (req.method === "PUT" && req.url?.includes("/state")) {
				respond(res, 202, {
					type: "async",
					status: "Operation created",
					status_code: 100,
					operation: "/1.0/operations/stop-1",
				});
			} else if (req.url?.includes("/wait")) {
				respond(res, 200, sync({ status_code: 400, status: "Failure", err: "boom" }));
			} else {
				respond(res, code, { type: "error", error_code: code, error: "nope" });
			}
		};
		await expect(provider.stop("ws-test", { timeoutSeconds: 1 })).rejects.toBeDefined();
	});
}

test("stop on a missing instance still reports NOT_FOUND", async () => {
	let puts = 0;
	handler = async (req, res) => {
		await readBody(req);
		if (req.method === "PUT") puts++;
		respond(res, 404, { type: "error", status_code: 404, error: "Instance not found" });
	};
	await expect(provider.stop("ws-test", { timeoutSeconds: 5 })).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
	expect(puts).toBe(0);
});

test("a missing image alias reports IMAGE_NOT_FOUND", async () => {
	handler = async (req, res) => {
		await readBody(req);
		if (req.url?.includes("/images/aliases/")) {
			respond(res, 404, {
				type: "error",
				status: "Failure",
				status_code: 404,
				error: "not found",
			});
			return;
		}
		respond(res, 200, sync({}));
	};

	await expect(
		provider.create("ws-test", { homeGiB: 25, dockerGiB: 20, recoveryGiB: 3 }),
	).rejects.toMatchObject({ code: "IMAGE_NOT_FOUND" });
});

// A reply in a shape the controller does not know must not become the workspace's image.
test("an alias reply without target fails with OPERATION_FAILED", async () => {
	const requests: string[] = [];
	handler = async (req, res) => {
		await readBody(req);
		requests.push(`${req.method} ${req.url}`);
		if (req.method === "GET" && req.url?.startsWith("/1.0/instances/")) {
			incusError(res, 404, "Instance not found");
		} else if (req.url?.includes("/storage-pools/mypool/resources")) {
			respond(res, 200, sync({ space: { used: 10, total: 100 } }));
		} else if (req.url?.includes("/images/aliases/")) {
			respond(res, 200, sync({ name: "portikus" }));
		} else {
			respond(res, 200, sync({}));
		}
	};

	await expect(provider.create("ws-test", SIZES)).rejects.toMatchObject({
		name: "IncusError",
		code: "OPERATION_FAILED",
		message: "unexpected Incus reply",
	});
	expect(requests).not.toContain("POST /1.0/instances?project=testproj");
});

/** A listed instance on the test bridge with the given MAC, reporting `reported` from inside. */
function listedOnBridge(name: string, status: string, mac: string, reported: string[]) {
	return {
		name,
		status,
		expanded_config: { "volatile.eth0.hwaddr": mac },
		expanded_devices: { eth0: PROFILE_DEVICES.eth0 },
		state: {
			network: {
				eth0: {
					addresses: reported.map((address) => ({
						family: "inet",
						address,
						scope: "global",
					})),
				},
			},
		},
	};
}

test("list maps statuses and takes each address from the host's lease", async () => {
	hostNet.others = null;
	hostNet.leases = [
		{ hwaddr: TEST_MAC.toUpperCase(), address: "10.0.0.1" },
		{ hwaddr: TEST_MAC, address: "fd42::1" },
	];
	handler = async (_req, res) => {
		respond(
			res,
			200,
			sync([
				listedOnBridge("ws-a", "Running", TEST_MAC, ["10.0.0.1"]),
				{ name: "ws-b", status: "Stopped", state: {} },
				{ name: "ws-c", status: "Freezing", state: {} },
			]),
		);
	};

	const result = await provider.list();
	expect(result).toEqual([
		{ name: "ws-a", status: "Running", ipv4: "10.0.0.1" },
		{ name: "ws-b", status: "Stopped", ipv4: null },
		{ name: "ws-c", status: "Other", ipv4: null },
	]);
});

// SPEC.md 23.5: a student is root in the container and can add any address to eth0.
test("an address added inside the guest never becomes the listed address", async () => {
	hostNet.others = null;
	hostNet.leases = [
		{ hwaddr: TEST_MAC, address: "10.0.0.1" },
		{ hwaddr: "00:16:3e:00:00:02", address: "10.0.0.2" },
	];
	handler = async (_req, res) => {
		respond(
			res,
			200,
			sync([listedOnBridge("ws-a", "Running", TEST_MAC, ["10.0.0.2", "10.0.0.1"])]),
		);
	};

	expect(await provider.list()).toEqual([
		{ name: "ws-a", status: "Running", ipv4: "10.0.0.1" },
	]);
});

test("list reports no address for an instance with no lease or with two", async () => {
	hostNet.others = null;
	hostNet.leases = [
		{ hwaddr: "00:16:3e:00:00:02", address: "10.0.0.2" },
		{ hwaddr: "00:16:3e:00:00:02", address: "10.0.0.3" },
	];
	handler = async (_req, res) => {
		respond(
			res,
			200,
			sync([
				listedOnBridge("ws-none", "Running", TEST_MAC, ["10.0.0.1"]),
				listedOnBridge("ws-two", "Running", "00:16:3e:00:00:02", ["10.0.0.2"]),
			]),
		);
	};

	expect(await provider.list()).toEqual([
		{ name: "ws-none", status: "Running", ipv4: null },
		{ name: "ws-two", status: "Running", ipv4: null },
	]);
});

test("list reads the instances once, without their state", async () => {
	hostNet.others = null;
	const urls: string[] = [];
	handler = async (req, res) => {
		urls.push(req.url ?? "");
		respond(res, 200, sync([listedOnBridge("ws-a", "Running", TEST_MAC, [])]));
	};
	await provider.list();
	expect(urls).toEqual(["/1.0/instances?recursion=1&project=testproj"]);
});

// One bridge's failed lease read must not stop the reconcile sweep for every other workspace.
test("a failed lease read gives that bridge's instances no address and lists the rest", async () => {
	hostNet.others = null;
	handler = async (req, res) => {
		if ((req.url ?? "").startsWith("/1.0/networks/brokenbr/leases")) {
			incusError(res, 500, "dnsmasq is down");
			return;
		}
		const broken = listedOnBridge("ws-broken", "Running", "00:16:3e:00:00:09", []);
		broken.expanded_devices = {
			eth0: { ...PROFILE_DEVICES.eth0, parent: "brokenbr" },
		};
		respond(
			res,
			200,
			sync([broken, listedOnBridge("ws-a", "Running", TEST_MAC, ["10.9.9.9"])]),
		);
	};

	expect(await provider.list()).toEqual([
		{ name: "ws-broken", status: "Running", ipv4: null },
		{ name: "ws-a", status: "Running", ipv4: "127.0.0.1" },
	]);
});

test("start refuses a preview host suffix that is not a DNS name", async () => {
	handler = async (req, res) => {
		await readBody(req);
		respond(res, 200, sync({}));
	};

	await expect(
		provider.start("ws-test", {
			timeoutSeconds: 10,
			agentToken: AGENT_TOKEN,
			hostname: "tw7",
			previewHostSuffix: "preview.example.edu\nexport EVIL=1",
			timezone: "America/New_York",
		}),
	).rejects.toMatchObject({ code: "INVALID_NAME" });
});

/**
 * The zone name becomes part of a path in a command inside the
 * container, so only a name on the zone list may get that far.
 */
test("start refuses a timezone that is not a known zone", async () => {
	handler = async (req, res) => {
		await readBody(req);
		respond(res, 200, sync({}));
	};

	for (const bad of ["Mars/Olympus", "../../etc/shadow", "America/New_York; id"]) {
		await expect(
			provider.start("ws-test", {
				timeoutSeconds: 10,
				agentToken: AGENT_TOKEN,
				hostname: "tw7",
				previewHostSuffix: "preview.portikus.example.edu",
				timezone: bad,
			}),
		).rejects.toMatchObject({ code: "INVALID_NAME" });
	}
});

// Recovery volume, Reset Docker and Rebuild (ADR 0020, ADR 0021).
// A small stateful Incus: one instance, the pool's custom volumes, an ETag
// that changes on every write, and PATCH that merges devices as Incus does.

interface FakeIncus {
	status: string;
	devices: Record<string, Record<string, string>>;
	config: Record<string, string>;
	etagSeq: number;
	volumes: Map<string, string>;
	deleted: string[];
	createdVolumes: string[];
	puts: Array<{ ifMatch: string | undefined; body: Record<string, unknown> }>;
	patches: Array<Record<string, unknown>>;
	rebuilds: unknown[];
	execs: string[][];
	/** Fail the next volume create with a server error, once. */
	failVolumeCreate: boolean;
	/** Answer the next PUT with 412, as Incus does for a stale ETag. */
	staleEtag: boolean;
	/** Every volume create body, in order. */
	volumeBodies: Array<Record<string, unknown>>;
	/** Custom volume config, by volume name. */
	volumeConfigs: Map<string, Record<string, string>>;
	/** Overrides a volume's `used_by`; by default, the instance whose device names it. */
	volumeUsedBy: Map<string, string[]>;
	/** Fail a volume create that copies from another volume. */
	failCopy: boolean;
	/** The container's files as the files API shows them. */
	files: Map<string, { type: string; content: string }>;
	/** Files API writes and deletes, in order, as "POST path" or "DELETE path". */
	fileOps: string[];
	/** Rewrite /etc/hosts at the next start, as the image's create/copy template does. */
	hostsTemplate: string | null;
	/** Every request, as "METHOD path", in order. */
	log: string[];
	instanceCreates: Array<{ devices: Record<string, Record<string, string>> }>;
}

function disk(source: string, diskPath: string): Record<string, string> {
	return {
		type: "disk",
		pool: "mypool",
		source,
		path: diskPath,
		"limits.read": "50MB",
		"limits.write": "50MB",
	};
}

function fakeIncus(): FakeIncus {
	return {
		status: "Stopped",
		devices: {
			home: disk("ws-test-home", "/home/student"),
			docker: disk("ws-test-docker", "/var/lib/docker"),
			recovery: disk("ws-test-recovery", "/var/lib/portikus/recovery"),
		},
		config: {
			"volatile.base_image": "old",
			"image.os": "debian",
			...isolatedInstance().config,
		},
		etagSeq: 1,
		volumes: new Map([
			["ws-test-home", "25GiB"],
			["ws-test-docker", "20GiB"],
			["ws-test-recovery", "3GiB"],
		]),
		deleted: [],
		createdVolumes: [],
		puts: [],
		patches: [],
		rebuilds: [],
		execs: [],
		failVolumeCreate: false,
		staleEtag: false,
		volumeBodies: [],
		volumeConfigs: new Map(),
		volumeUsedBy: new Map(),
		failCopy: false,
		files: new Map([
			["/etc/docker", { type: "directory", content: "" }],
			[
				"/etc/docker/daemon.json",
				{
					type: "file",
					content:
						'{"storage-driver":"overlay2","features":{"containerd-snapshotter":false}}',
				},
			],
			["/etc/hosts", { type: "file", content: "127.0.0.1 localhost\n" }],
		]),
		fileOps: [],
		hostsTemplate: null,
		log: [],
		instanceCreates: [],
	};
}

/** Run the real in-container hosts edit against the fake's /etc/hosts. */
function runHostsEdit(state: FakeIncus, command: string[]): number {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-etc-"));
	const hosts = path.join(dir, "hosts");
	const file = state.files.get("/etc/hosts");
	if (file?.type === "file") fs.writeFileSync(hosts, file.content);
	try {
		execFileSync(command[0] ?? "", [...command.slice(1, -1), hosts], {
			stdio: "ignore",
		});
	} catch (err) {
		return (err as { status?: number }).status ?? 1;
	}
	state.files.set("/etc/hosts", {
		type: "file",
		content: fs.readFileSync(hosts, "utf8"),
	});
	return 0;
}

function serveIncus(state: FakeIncus): void {
	handler = async (req, res) => {
		const body = await readBody(req);
		const url = new URL(req.url ?? "/", "http://incus");
		const p = url.pathname;
		const method = req.method ?? "";
		const etag = `"e${state.etagSeq}"`;
		const volumePrefix = "/1.0/storage-pools/mypool/volumes/custom";
		state.log.push(`${method} ${p}`);

		if (p === "/1.0/instances/ws-test" && method === "GET") {
			res.writeHead(200, { "Content-Type": "application/json", ETag: etag });
			res.end(
				JSON.stringify(
					sync({
						name: "ws-test",
						status: state.status,
						architecture: "x86_64",
						...isolatedInstance(state.devices, state.config),
						ephemeral: false,
						profiles: ["workspace"],
						stateful: false,
						description: "",
					}),
				),
			);
		} else if (p === "/1.0/instances/ws-test" && method === "PUT") {
			const parsed = JSON.parse(body);
			state.puts.push({
				ifMatch: req.headers["if-match"] as string | undefined,
				body: parsed,
			});
			if (state.staleEtag || req.headers["if-match"] !== etag) {
				state.staleEtag = false;
				incusError(res, 412, "ETag doesn't match");
				return;
			}
			state.devices = parsed.devices;
			state.config = parsed.config;
			state.etagSeq++;
			respond(res, 200, sync({}));
		} else if (p === "/1.0/instances/ws-test" && method === "PATCH") {
			const parsed = JSON.parse(body);
			state.patches.push(parsed);
			state.devices = { ...state.devices, ...parsed.devices };
			state.etagSeq++;
			respond(res, 200, sync({}));
		} else if (p === volumePrefix && method === "POST") {
			const parsed = JSON.parse(body);
			if (state.failVolumeCreate) {
				state.failVolumeCreate = false;
				incusError(res, 500, "lvcreate failed");
				return;
			}
			state.volumeBodies.push(parsed);
			if (state.volumes.has(parsed.name)) {
				incusError(res, 409, "Volume by that name already exists");
				return;
			}
			if (parsed.source && state.failCopy) {
				incusError(res, 500, "copy failed");
				return;
			}
			state.createdVolumes.push(parsed.name);
			state.volumes.set(parsed.name, parsed.config.size);
			state.volumeConfigs.set(parsed.name, parsed.config);
			respond(res, 200, sync({}));
		} else if (p.startsWith(`${volumePrefix}/`) && method === "GET") {
			const name = decodeURIComponent(p.slice(volumePrefix.length + 1));
			if (!state.volumes.has(name)) {
				incusError(res, 404, "Storage volume not found");
				return;
			}
			const size = state.volumes.get(name);
			const attached = Object.values(state.devices).some((d) => d.source === name);
			respond(
				res,
				200,
				sync({
					name,
					config: {
						...(typeof size === "string" ? { size } : {}),
						...state.volumeConfigs.get(name),
					},
					used_by:
						state.volumeUsedBy.get(name) ??
						(attached ? ["/1.0/instances/ws-test?project=testproj"] : []),
				}),
			);
		} else if (p === "/1.0/instances/ws-test/files") {
			const path = url.searchParams.get("path") ?? "";
			state.fileOps.push(`${method} ${path}`);
			// Incus 7.5 says "file" for a named pipe and then blocks opening it,
			// so the controller must never read here (SPEC.md §24).
			if (method === "GET" || method === "HEAD") {
				incusError(res, 500, `the controller read ${path}`);
				return;
			}
			if (method === "DELETE" && !state.files.delete(path)) {
				incusError(res, 404, "not found");
				return;
			}
			if (method === "POST") {
				const type = String(req.headers["x-incus-type"] ?? "file");
				const existing = state.files.get(path);
				if (type !== "directory" && existing?.type === "fifo") {
					incusError(res, 500, `opened the named pipe at ${path}`);
					return;
				}
				if (type === "directory" && existing && existing.type !== "directory") {
					incusError(res, 400, "not a directory");
					return;
				}
				state.files.set(path, { type, content: body });
			}
			respond(res, 200, sync({}));
		} else if (p.startsWith(`${volumePrefix}/`) && method === "DELETE") {
			const name = decodeURIComponent(p.slice(volumePrefix.length + 1));
			if (!state.volumes.has(name)) {
				incusError(res, 404, "Storage volume not found");
				return;
			}
			if (Object.values(state.devices).some((d) => d.source === name)) {
				incusError(res, 400, "The storage volume is still in use");
				return;
			}
			state.deleted.push(name);
			state.volumes.delete(name);
			respond(res, 200, sync({}));
		} else if (p === "/1.0/images/aliases/portikus") {
			respond(res, 200, sync({ target: "newfingerprint" }));
		} else if (p === "/1.0/instances/ws-test/rebuild" && method === "POST") {
			if (state.status !== "Stopped") {
				incusError(res, 400, "Instance must be stopped to be rebuilt");
				return;
			}
			state.rebuilds.push(JSON.parse(body));
			state.config = { ...state.config, "volatile.base_image": "newfingerprint" };
			respond(res, 200, sync({}));
		} else if (p === "/1.0/instances/ws-test/state" && method === "PUT") {
			if (JSON.parse(body).action === "stop") {
				state.status = "Stopped";
				respond(res, 200, sync({}));
				return;
			}
			state.status = "Running";
			if (state.hostsTemplate !== null) {
				state.files.set("/etc/hosts", { type: "file", content: state.hostsTemplate });
				state.hostsTemplate = null;
			}
			respond(res, 200, sync({}));
		} else if (p === "/1.0/instances/ws-test/state" && method === "GET") {
			respond(
				res,
				200,
				sync(
					state.status === "Running"
						? runningWithAddress("127.0.0.1")
						: { status: state.status },
				),
			);
		} else if (p === "/1.0/instances/ws-test/exec") {
			const command: string[] = JSON.parse(body).command;
			state.execs.push(command);
			if (command.at(-1) === "/etc/hosts") {
				respond(res, 200, sync({ metadata: { return: runHostsEdit(state, command) } }));
				return;
			}
			respond(res, 200, sync({}));
		} else if (p === "/1.0/instances" && method === "POST") {
			state.instanceCreates.push(JSON.parse(body));
			respond(res, 200, sync({}));
		} else {
			incusError(res, 404, `unexpected ${method} ${p}`);
		}
	};
}

const START = {
	timeoutSeconds: 10,
	agentToken: AGENT_TOKEN,
	hostname: "tw7",
	previewHostSuffix: "preview.portikus.example.edu",
	timezone: "America/New_York",
};

test("reset Docker puts back every other device exactly and replaces only the docker volume", async () => {
	const state = fakeIncus();
	serveIncus(state);
	const before = structuredClone(state.devices);
	const configBefore = structuredClone(state.config);

	await provider.resetDocker("ws-test", { dockerGiB: 30 });

	// The one PUT carries the ETag it read and every device but docker, as read.
	expect(state.puts).toHaveLength(1);
	const put = state.puts[0];
	if (!put) throw new Error("expected a PUT");
	expect(put.ifMatch).toBe('"e1"');
	expect(put.body.devices).toEqual({ home: before.home, recovery: before.recovery });
	expect(put.body.config).toEqual(configBefore);
	expect(put.body.profiles).toEqual(["workspace"]);

	expect(state.devices.home).toEqual(before.home);
	expect(state.devices.recovery).toEqual(before.recovery);
	expect(state.devices.docker).toEqual(before.docker);
	expect(state.deleted).toEqual(["ws-test-docker"]);
	expect(state.createdVolumes).toEqual(["ws-test-docker"]);
	// A new volume picks up the current quota.
	expect(state.volumes.get("ws-test-docker")).toBe("30GiB");
	expect(state.volumes.get("ws-test-home")).toBe("25GiB");
	expect(state.volumes.get("ws-test-recovery")).toBe("3GiB");
});

test("reset Docker refuses a running instance and changes nothing", async () => {
	const state = fakeIncus();
	state.status = "Running";
	serveIncus(state);

	await expect(
		provider.resetDocker("ws-test", { dockerGiB: 20 }),
	).rejects.toBeInstanceOf(InstanceNotStoppedError);
	expect(state.puts).toHaveLength(0);
	expect(state.deleted).toHaveLength(0);
});

test("reset Docker aborts when the home device is missing from what it read", async () => {
	const state = fakeIncus();
	const { home: _home, ...rest } = state.devices;
	state.devices = rest;
	serveIncus(state);

	await expect(
		provider.resetDocker("ws-test", { dockerGiB: 20 }),
	).rejects.toMatchObject({
		code: "OPERATION_FAILED",
		message: expect.stringContaining("home"),
	});
	expect(state.puts).toHaveLength(0);
	expect(state.deleted).toHaveLength(0);
	expect(state.createdVolumes).toHaveLength(0);
});

test("reset Docker never deletes a volume the docker device does not name exactly", async () => {
	const state = fakeIncus();
	// Someone pointed the docker device at the home volume.
	state.devices.docker = disk("ws-test-home", "/var/lib/docker");
	serveIncus(state);

	await expect(
		provider.resetDocker("ws-test", { dockerGiB: 20 }),
	).rejects.toMatchObject({
		code: "OPERATION_FAILED",
	});
	expect(state.puts).toHaveLength(0);
	expect(state.deleted).toHaveLength(0);
	expect(state.volumes.has("ws-test-home")).toBe(true);
});

test("a stale ETag stops the reset before any volume is deleted", async () => {
	const state = fakeIncus();
	state.staleEtag = true;
	serveIncus(state);

	await expect(
		provider.resetDocker("ws-test", { dockerGiB: 20 }),
	).rejects.toMatchObject({
		code: "OPERATION_FAILED",
	});
	expect(state.deleted).toHaveLength(0);
	expect(Object.keys(state.devices).sort()).toEqual(["docker", "home", "recovery"]);
});

test("a reset interrupted after the delete finishes when retried", async () => {
	const state = fakeIncus();
	const before = structuredClone(state.devices);
	state.failVolumeCreate = true;
	serveIncus(state);

	await expect(
		provider.resetDocker("ws-test", { dockerGiB: 20 }),
	).rejects.toMatchObject({
		code: "OPERATION_FAILED",
	});
	// Half done: device off, old volume gone, no new one yet.
	expect(state.devices.docker).toBeUndefined();
	expect(state.volumes.has("ws-test-docker")).toBe(false);

	await provider.resetDocker("ws-test", { dockerGiB: 20 });

	expect(state.devices).toEqual(before);
	expect(state.volumes.get("ws-test-docker")).toBe("20GiB");
	// The retry does not PUT again, since there is no device to take off.
	expect(state.puts).toHaveLength(1);
	expect(state.deleted).toEqual(["ws-test-docker"]);
});

test("a reset interrupted after the new volume was made finishes when retried", async () => {
	const state = fakeIncus();
	const before = structuredClone(state.devices);
	serveIncus(state);
	const original = handler;
	let failPatch = true;
	handler = async (req, res) => {
		if (failPatch && req.method === "PATCH") {
			failPatch = false;
			await readBody(req);
			incusError(res, 500, "device add failed");
			return;
		}
		original(req, res);
	};

	await expect(
		provider.resetDocker("ws-test", { dockerGiB: 20 }),
	).rejects.toMatchObject({
		code: "OPERATION_FAILED",
	});
	await provider.resetDocker("ws-test", { dockerGiB: 20 });

	expect(state.devices).toEqual(before);
	expect(state.volumes.get("ws-test-docker")).toBe("20GiB");
	expect(state.deleted.every((v) => v === "ws-test-docker")).toBe(true);
});

test("rebuild sends the image alias, keeps every device, and returns the fingerprint", async () => {
	const state = fakeIncus();
	const before = structuredClone(state.devices);
	serveIncus(state);

	const result = await provider.rebuild("ws-test", {
		resetDocker: false,
		dockerGiB: 20,
	});

	expect(result).toEqual({ imageFingerprint: "newfingerprint" });
	expect(state.rebuilds).toEqual([{ source: { type: "image", alias: "portikus" } }]);
	expect(state.devices).toEqual(before);
	expect(state.deleted).toHaveLength(0);
	expect(state.puts).toHaveLength(0);
});

test("rebuild refuses a running instance before asking Incus", async () => {
	const state = fakeIncus();
	state.status = "Running";
	serveIncus(state);

	await expect(
		provider.rebuild("ws-test", { resetDocker: true, dockerGiB: 20 }),
	).rejects.toBeInstanceOf(InstanceNotStoppedError);
	expect(state.rebuilds).toHaveLength(0);
	expect(state.deleted).toHaveLength(0);
});

test("rebuild with a Docker reset replaces only the docker volume", async () => {
	const state = fakeIncus();
	const before = structuredClone(state.devices);
	serveIncus(state);

	await provider.rebuild("ws-test", { resetDocker: true, dockerGiB: 20 });

	expect(state.rebuilds).toHaveLength(1);
	expect(state.deleted).toEqual(["ws-test-docker"]);
	expect(state.devices).toEqual(before);
});

test("start gives an old workspace its recovery volume and never creates home", async () => {
	const state = fakeIncus();
	const { recovery: _r, ...rest } = state.devices;
	state.devices = rest;
	state.volumes.delete("ws-test-recovery");
	serveIncus(state);

	await provider.start("ws-test", { ...START, recoveryGiB: 3 });

	expect(state.createdVolumes).toEqual(["ws-test-recovery"]);
	expect(state.volumes.get("ws-test-recovery")).toBe("3GiB");
	// Added by PATCH, which merges, so nothing else can drop.
	expect(state.patches).toEqual([
		{ devices: { recovery: disk("ws-test-recovery", "/var/lib/portikus/recovery") } },
	]);
	expect(state.puts).toHaveLength(0);
	expect(state.execs).toContainEqual([
		"chown",
		"1000:1000",
		"/var/lib/portikus/recovery",
	]);
	expect(state.execs).toContainEqual(["chmod", "0700", "/var/lib/portikus/recovery"]);
});

test("a reset that failed after taking Docker off is put back by the next start", async () => {
	const state = fakeIncus();
	const before = structuredClone(state.devices);
	serveIncus(state);
	const original = handler;
	let failDelete = true;
	handler = async (req, res) => {
		if (failDelete && req.method === "DELETE") {
			failDelete = false;
			await readBody(req);
			incusError(res, 500, "lvremove failed");
			return;
		}
		original(req, res);
	};

	await expect(
		provider.resetDocker("ws-test", { dockerGiB: 20 }),
	).rejects.toMatchObject({ code: "OPERATION_FAILED" });
	expect(state.devices.docker).toBeUndefined();

	await provider.start("ws-test", { ...START, dockerGiB: 20, recoveryGiB: 3 });

	expect(state.devices).toEqual(before);
	// The old volume was never deleted, so it is reused, not recreated.
	expect(state.createdVolumes).toHaveLength(0);
	expect(state.patches).toEqual([
		{ devices: { docker: disk("ws-test-docker", "/var/lib/docker") } },
	]);
});

test("a failed Docker re-attach fails the start", async () => {
	const state = fakeIncus();
	const { docker: _d, ...rest } = state.devices;
	state.devices = rest;
	state.volumes.delete("ws-test-docker");
	state.failVolumeCreate = true;
	serveIncus(state);

	await expect(
		provider.start("ws-test", { ...START, dockerGiB: 20 }),
	).rejects.toMatchObject({ code: "OPERATION_FAILED" });
	expect(state.status).toBe("Stopped");
});

test("start with the Docker device on leaves it alone", async () => {
	const state = fakeIncus();
	serveIncus(state);

	await provider.start("ws-test", { ...START, dockerGiB: 20 });

	expect(state.createdVolumes).toHaveLength(0);
	expect(state.patches).toHaveLength(0);
});

test("start with the recovery device already on only fixes the mount's owner", async () => {
	const state = fakeIncus();
	serveIncus(state);

	await provider.start("ws-test", { ...START, recoveryGiB: 3 });

	expect(state.createdVolumes).toHaveLength(0);
	expect(state.patches).toHaveLength(0);
	expect(state.execs).toContainEqual([
		"chown",
		"1000:1000",
		"/var/lib/portikus/recovery",
	]);
});

test("a failed recovery attach still starts the workspace", async () => {
	const state = fakeIncus();
	const { recovery: _r, ...rest } = state.devices;
	state.devices = rest;
	state.volumes.delete("ws-test-recovery");
	state.failVolumeCreate = true;
	serveIncus(state);

	const result = await provider.start("ws-test", { ...START, recoveryGiB: 3 });

	expect(result.ipv4).toBe("127.0.0.1");
	expect(state.status).toBe("Running");
	expect(state.devices.recovery).toBeUndefined();
	// No mount to fix, and chown must not run against a missing path.
	expect(state.execs.some((c) => c[0] === "chown")).toBe(false);
});

test("a failed chown of the recovery mount still starts the workspace", async () => {
	const state = fakeIncus();
	serveIncus(state);
	const original = handler;
	handler = async (req, res) => {
		if (req.url?.includes("/exec")) {
			const body = await readBody(req);
			if (JSON.parse(body).command[0] === "chown") {
				incusError(res, 500, "exec failed");
				return;
			}
			respond(res, 200, sync({}));
			return;
		}
		original(req, res);
	};

	const result = await provider.start("ws-test", { ...START, recoveryGiB: 3 });
	expect(result.ipv4).toBe("127.0.0.1");
});

test("start without a recovery size skips the recovery step entirely", async () => {
	const state = fakeIncus();
	const { recovery: _r, ...rest } = state.devices;
	state.devices = rest;
	serveIncus(state);

	await provider.start("ws-test", START);

	expect(state.createdVolumes).toHaveLength(0);
	expect(state.patches).toHaveLength(0);
	expect(state.execs.some((c) => c[0] === "chown")).toBe(false);
});

// Resource guard (ADR 0032): usage from one Incus listing, and the CPU
// allowance written through the ETag-guarded PUT.

/** The workspace profile's NIC as the Ansible template writes it. */
const PROFILE_NIC: Record<string, string> = {
	type: "nic",
	nictype: "bridged",
	parent: "portikus-ws",
	"security.mac_filtering": "true",
	"security.ipv4_filtering": "true",
	"security.ipv6_filtering": "true",
	"limits.ingress": "200Mbit",
	"limits.egress": "200Mbit",
};

function usageProvider(cgroupRoot: string): IncusWorkspaceProvider {
	return new IncusWorkspaceProvider({
		client: new IncusClient({ socketPath, project: "portikus" }),
		pool: "mypool",
		profile: "workspace",
		imageAlias: "portikus",
		agentPort,
		cgroupRoot,
		hostCpuCount: 8,
	});
}

function writeMemoryStat(root: string, instance: string, inactiveFile: number): void {
	const dir = path.join(root, `lxc.payload.portikus_${instance}`);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "memory.stat"),
		`anon 100\nfile 200\ninactive_file ${inactiveFile}\n`,
	);
}

function listed(
	name: string,
	status: string,
	expanded: Record<string, string>,
	state: {
		cpu: number;
		memory: number;
		total?: number;
		pid?: number;
		rx?: number;
		tx?: number;
	} | null,
) {
	return {
		name,
		status,
		config: {},
		expanded_config: expanded,
		// Incus 7.4 reports pid 0 when it has no init process.
		state: state && {
			pid: state.pid ?? 0,
			cpu: { usage: state.cpu, allocated_time: 0 },
			memory: { usage: state.memory, total: state.total ?? 0, usage_peak: 0 },
			network:
				state.rx === undefined
					? undefined
					: {
							eth0: {
								addresses: [],
								counters: { bytes_received: state.rx, bytes_sent: state.tx },
							},
						},
		},
	};
}

test("usage reports running instances only, with limits, working set and allowance", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-cgroup-"));
	writeMemoryStat(root, "ws-a", 1_000);
	writeMemoryStat(root, "ws-c", 0);
	const urls: string[] = [];
	handler = async (req, res) => {
		urls.push(req.url ?? "");
		respond(
			res,
			200,
			sync([
				listed(
					"ws-a",
					"Running",
					{
						"limits.cpu": "4",
						"limits.memory": "6GiB",
						"limits.cpu.allowance": "100ms/100ms",
						"volatile.base_image": "x",
					},
					{ cpu: 123_456_789, memory: 5_000, pid: 4242, rx: 9_000_000, tx: 12_345 },
				),
				listed("ws-b", "Stopped", { "limits.cpu": "4", "limits.memory": "6GiB" }, null),
				listed(
					"ws-c",
					"Running",
					{ "limits.memory": "4GB" },
					{ cpu: 7, memory: 2_000 },
				),
			]),
		);
	};

	const result = await usageProvider(root).usage();

	expect(urls).toEqual(["/1.0/instances?recursion=2&project=portikus"]);
	expect(result).toEqual([
		{
			name: "ws-a",
			cpuUsageNs: 123_456_789,
			// The host PID of the instance's init marks the boot.
			bootMarker: 4242,
			cpuLimit: 4,
			// Page cache is left out: 5,000 used less 1,000 inactive file.
			memoryBytes: 4_000,
			memoryLimitBytes: 6 * 2 ** 30,
			cpuAllowance: "100ms/100ms",
			// eth0's counters from the workspace's side: received is downloaded.
			rxBytes: 9_000_000,
			txBytes: 12_345,
		},
		{
			name: "ws-c",
			cpuUsageNs: 7,
			// No PID reported: no marker, so the guard falls back to the counter.
			bootMarker: null,
			// No limits.cpu: the host's CPU count.
			cpuLimit: 8,
			memoryBytes: 2_000,
			memoryLimitBytes: 4e9,
			cpuAllowance: null,
			// No counters reported: zero.
			rxBytes: 0,
			txBytes: 0,
		},
	]);
});

test("usage reports the limit N, and an allowance only when it is not the full one", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-cgroup-"));
	const profile = {
		"user.portikus.cpu_limit": "2",
		"limits.cpu": "4",
		"limits.cpu.allowance": "200ms/100ms",
		"limits.memory": "4GiB",
	};
	const cases: Array<[string, Record<string, string>, Record<string, string>]> = [
		["ws-plain", {}, profile],
		["ws-slow", { "limits.cpu.allowance": "50ms/100ms" }, profile],
		["ws-legacy", { "limits.cpu": "4" }, profile],
		["ws-old", {}, { "limits.cpu": "2", "limits.memory": "4GiB" }],
	];
	for (const [name] of cases) writeMemoryStat(root, name, 0);
	handler = (_req, res) => {
		respond(
			res,
			200,
			sync(
				cases.map(([name, own, base]) => ({
					...listed(name, "Running", { ...base, ...own }, { cpu: 1, memory: 1 }),
					config: own,
				})),
			),
		);
	};

	const result = await usageProvider(root).usage();

	expect(result.map((u) => [u.name, u.cpuLimit, u.cpuAllowance])).toEqual([
		["ws-plain", 2, null],
		["ws-slow", 2, "50ms/100ms"],
		// Its own count is N; the profile's slice is short of it, so the guard rewrites it.
		["ws-legacy", 4, "200ms/100ms"],
		["ws-old", 2, null],
	]);
});

test("removing the allowance gives an instance with its own limit its full slice", async () => {
	const state = fakeIncus();
	state.status = "Running";
	const base = structuredClone(state.config);
	const full = {
		...base,
		"user.portikus.cpu_limit": "2",
		"limits.cpu": "4",
		"limits.cpu.allowance": "200ms/100ms",
	};
	state.config = { ...full, "limits.cpu.allowance": "50ms/100ms" };
	serveIncus(state);

	await provider.setCpuAllowance("ws-test", null);
	expect(state.config).toEqual({
		...full,
		"limits.cpu": String(Math.min(4, os.availableParallelism())),
	});

	// Already so: no write.
	await provider.setCpuAllowance("ws-test", null);
	expect(state.puts).toHaveLength(1);
});

test("removing the allowance brings an own limits.cpu up to the three keys", async () => {
	const state = fakeIncus();
	state.status = "Running";
	state.config = { ...state.config, "limits.cpu": "1" };
	serveIncus(state);

	await provider.setCpuAllowance("ws-test", null);

	expect(state.config).toMatchObject({
		"user.portikus.cpu_limit": "1",
		"limits.cpu": String(Math.min(2, os.availableParallelism())),
		"limits.cpu.allowance": "100ms/100ms",
	});
});

test("an allowance at or above the limit is written as no throttle", async () => {
	const state = fakeIncus();
	serveIncus(state);

	// The fake profile's limit is 4 CPUs.
	await provider.setCpuAllowance("ws-test", "400ms/100ms");

	expect(state.config["limits.cpu.allowance"]).toBeUndefined();
	expect(state.puts).toHaveLength(0);
});

test("start with a held throttle also brings an own limits.cpu up to date", async () => {
	const state = fakeIncus();
	state.config = { ...state.config, "limits.cpu": "1" };
	serveIncus(state);

	await provider.start("ws-test", { ...START, cpuAllowance: "25ms/100ms" });

	expect(state.config).toMatchObject({
		"user.portikus.cpu_limit": "1",
		"limits.cpu": String(Math.min(2, os.availableParallelism())),
		"limits.cpu.allowance": "25ms/100ms",
	});
});

test("start gives an own limits.cpu its three keys before the instance runs", async () => {
	const state = fakeIncus();
	state.config = { ...state.config, "limits.cpu": "1" };
	serveIncus(state);

	await provider.start("ws-test", START);

	expect(state.config["user.portikus.cpu_limit"]).toBe("1");
	expect(state.config["limits.cpu.allowance"]).toBe("100ms/100ms");
	expect(state.status).toBe("Running");
});

test("usage reads limits.memory in every unit Incus uses", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-cgroup-"));
	const units: Array<[string, number]> = [
		["1073741824", 2 ** 30],
		["512B", 512],
		["2kB", 2e3],
		["2KB", 2e3],
		["3MB", 3e6],
		["4GB", 4e9],
		["1TB", 1e12],
		["2KiB", 2 * 2 ** 10],
		["3MiB", 3 * 2 ** 20],
		["6GiB", 6 * 2 ** 30],
		["1TiB", 2 ** 40],
	];
	for (const [i] of units.entries()) writeMemoryStat(root, `ws-${i}`, 0);
	handler = (_req, res) => {
		respond(
			res,
			200,
			sync(
				units.map(([size], i) =>
					listed(
						`ws-${i}`,
						"Running",
						{ "limits.memory": size },
						{ cpu: 1, memory: 1 },
					),
				),
			),
		);
	};

	const result = await usageProvider(root).usage();

	expect(result.map((u) => u.memoryLimitBytes)).toEqual(
		units.map(([, bytes]) => bytes),
	);
});

test("usage falls back to Incus's figures when limits.memory or memory.stat is missing", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-cgroup-"));
	handler = (_req, res) => {
		respond(
			res,
			200,
			sync([
				listed("ws-a", "Running", {}, { cpu: 1, memory: 3_000, total: 9_000 }),
				listed("ws-b", "Running", {}, { cpu: 1, memory: 3_000, total: 0 }),
			]),
		);
	};

	const result = await usageProvider(root).usage();

	// No memory.stat: the raw figure. No limit anywhere: the instance is skipped.
	expect(result).toEqual([
		{
			name: "ws-a",
			cpuUsageNs: 1,
			bootMarker: null,
			cpuLimit: 8,
			memoryBytes: 3_000,
			memoryLimitBytes: 9_000,
			cpuAllowance: null,
			rxBytes: 0,
			txBytes: 0,
		},
	]);
});

test("setting the CPU allowance writes it back through the ETag-guarded PUT", async () => {
	const state = fakeIncus();
	state.status = "Running";
	serveIncus(state);
	const before = structuredClone(state);

	await provider.setCpuAllowance("ws-test", "100ms/100ms");

	expect(state.puts).toHaveLength(1);
	const put = state.puts[0];
	if (!put) throw new Error("expected a PUT");
	expect(put.ifMatch).toBe('"e1"');
	expect(put.body.config).toEqual({
		...before.config,
		"limits.cpu.allowance": "100ms/100ms",
	});
	expect(put.body.devices).toEqual(before.devices);
	expect(put.body.profiles).toEqual(["workspace"]);
	expect(state.patches).toHaveLength(0);

	// Asking again for the same value writes nothing.
	await provider.setCpuAllowance("ws-test", "100ms/100ms");
	expect(state.puts).toHaveLength(1);
});

test("removing the CPU allowance drops only that key", async () => {
	const state = fakeIncus();
	state.status = "Running";
	state.config = { ...state.config, "limits.cpu.allowance": "100ms/100ms" };
	serveIncus(state);
	const before = structuredClone(state);

	await provider.setCpuAllowance("ws-test", null);

	expect(state.puts).toHaveLength(1);
	expect(state.config).toEqual(fakeIncus().config);
	expect(state.devices).toEqual(before.devices);

	// Nothing left to remove: no write.
	await provider.setCpuAllowance("ws-test", null);
	expect(state.puts).toHaveLength(1);
});

test("a stale ETag refuses the allowance write", async () => {
	const state = fakeIncus();
	state.staleEtag = true;
	serveIncus(state);

	await expect(
		provider.setCpuAllowance("ws-test", "100ms/100ms"),
	).rejects.toBeInstanceOf(Error);
	expect(state.config["limits.cpu.allowance"]).toBeUndefined();
});

test("the allowance must be a time slice; anything else never reaches Incus", async () => {
	const state = fakeIncus();
	serveIncus(state);
	for (const bad of [
		"25%",
		"0ms/100ms",
		"100ms",
		"100ms/200ms",
		"1000000ms/100ms",
		"",
	]) {
		await expect(provider.setCpuAllowance("ws-test", bad)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	}
	await expect(provider.setCpuAllowance("../etc", "100ms/100ms")).rejects.toMatchObject(
		{ code: "INVALID_NAME" },
	);
	expect(state.puts).toHaveLength(0);
});

test("start removes an allowance left on the stopped instance before starting it", async () => {
	const state = fakeIncus();
	state.config = { ...state.config, "limits.cpu.allowance": "100ms/100ms" };
	serveIncus(state);
	const original = handler;
	let statusAtPut = "";
	handler = (req, res) => {
		if (req.method === "PUT" && req.url?.startsWith("/1.0/instances/ws-test?")) {
			statusAtPut = state.status;
		}
		original(req, res);
	};

	await provider.start("ws-test", START);

	expect(statusAtPut).toBe("Stopped");
	expect(state.puts).toHaveLength(1);
	expect(state.puts[0]?.ifMatch).toBe('"e1"');
	expect(state.config["limits.cpu.allowance"]).toBeUndefined();
	expect(state.status).toBe("Running");
});

/** Wraps serveIncus: counts start PUTs and answers them with a failed operation when `fail` is set. */
function countStarts(state: FakeIncus, fail: string | null) {
	serveIncus(state);
	const original = handler;
	const seen = { starts: 0 };
	handler = (req, res) => {
		if (req.method === "PUT" && req.url?.startsWith("/1.0/instances/ws-test/state")) {
			seen.starts++;
			if (fail !== null) {
				respond(res, 202, {
					type: "async",
					status: "Operation created",
					status_code: 100,
					operation: "/1.0/operations/start-1",
				});
				return;
			}
		}
		if (fail !== null && req.url?.includes("/operations/start-1/wait")) {
			// Incus refused, but the instance is up (a start that failed late).
			state.status = "Running";
			respond(res, 200, sync({ status_code: 400, status: "Failure", err: fail }));
			return;
		}
		original(req, res);
	};
	return seen;
}

test("a retried start of a running instance stops it before any write, then starts it", async () => {
	const state = fakeIncus();
	state.status = "Running";
	serveIncus(state);
	const original = handler;
	const order: string[] = [];
	handler = (req, res) => {
		if (req.method === "PUT" && req.url?.startsWith("/1.0/instances/ws-test/state")) {
			order.push(state.status === "Running" ? "stop" : "start");
		} else if (req.url?.includes("/files")) {
			order.push(`${req.method} files`);
		}
		original(req, res);
	};

	await provider.start("ws-test", START);

	// A student's process could otherwise put a named pipe back between a
	// file's delete and its push (SPEC.md §24).
	expect(order[0]).toBe("stop");
	expect(order.indexOf("start")).toBeGreaterThan(order.lastIndexOf("POST files"));
	expect(order.filter((o) => o === "stop")).toHaveLength(1);
	expect(agentRequests).toBeGreaterThan(0);
});

// A start retried while the instance is shutting down: the force stop fails
// in Incus with "Invalid PID -1", and the state then reads Stopped.
test("a start whose force stop answers Invalid PID -1 and then reads Stopped goes on", async () => {
	const state = fakeIncus();
	state.status = "Running";
	serveIncus(state);
	const original = handler;
	let stops = 0;
	handler = async (req, res) => {
		if (req.method === "PUT" && req.url?.startsWith("/1.0/instances/ws-test/state")) {
			const body = await readBody(req);
			if (JSON.parse(body).action === "stop") {
				stops++;
				respond(res, 202, {
					type: "async",
					status: "Operation created",
					status_code: 100,
					operation: "/1.0/operations/stop-1",
				});
				return;
			}
			state.status = "Running";
			respond(res, 200, sync({}));
			return;
		}
		if (req.url?.includes("/operations/stop-1/wait")) {
			state.status = "Stopped";
			respond(
				res,
				200,
				sync({ status_code: 400, status: "Failure", err: "Invalid PID -1" }),
			);
			return;
		}
		original(req, res);
	};

	await provider.start("ws-test", START);

	expect(stops).toBe(1);
	expect(state.status).toBe("Running");
	expect(agentRequests).toBeGreaterThan(0);
});

test("a start that Incus refuses because the instance is already running goes on", async () => {
	const state = fakeIncus();
	const seen = countStarts(state, "The instance is already running");

	await provider.start("ws-test", START);

	expect(seen.starts).toBe(1);
});

test("a start that fails while the instance is not running is an error", async () => {
	const state = fakeIncus();
	countStarts(state, "Failed to run: startup failed");
	serveIncusStateAs("Stopped");

	await expect(provider.start("ws-test", START)).rejects.toMatchObject({
		code: "OPERATION_FAILED",
		message: "Failed to run: startup failed",
	});
});

/** Serves a running instance that never gets an address, so the start times out after the start request. */
function serveRunningWithoutAddress(state: FakeIncus): void {
	serveIncus(state);
	const original = handler;
	handler = (req, res) => {
		if (
			req.method === "GET" &&
			req.url?.startsWith("/1.0/instances/ws-test/state") &&
			state.status === "Running"
		) {
			respond(res, 200, sync({ status: "Running", network: {} }));
			return;
		}
		original(req, res);
	};
}

test("a start that fails after the start request force-stops the instance", async () => {
	const state = fakeIncus();
	serveRunningWithoutAddress(state);

	await expect(
		provider.start("ws-test", { ...START, timeoutSeconds: 1 }),
	).rejects.toMatchObject({ code: "TIMEOUT" });

	expect(state.status).toBe("Stopped");
	const puts = state.log.filter((l) => l === "PUT /1.0/instances/ws-test/state");
	expect(puts).toHaveLength(2);
});

test("a failed stop after a failed start is logged and the start's own error is kept", async () => {
	const state = fakeIncus();
	serveRunningWithoutAddress(state);
	const original = handler;
	handler = async (req, res) => {
		if (req.method === "PUT" && req.url?.startsWith("/1.0/instances/ws-test/state")) {
			const body = await readBody(req);
			if (JSON.parse(body).action === "stop") {
				incusError(res, 500, "stop refused");
				return;
			}
			state.status = "Running";
			respond(res, 200, sync({}));
			return;
		}
		original(req, res);
	};
	const { logger, lines } = collectingLogger();
	const own = new IncusWorkspaceProvider({
		client: new IncusClient({ socketPath, project: "testproj" }),
		pool: "mypool",
		profile: "workspace",
		imageAlias: "portikus",
		agentPort,
		thinPoolStatusPath: statusPath,
		logger,
	});

	await expect(
		own.start("ws-test", { ...START, timeoutSeconds: 1 }),
	).rejects.toMatchObject({
		code: "TIMEOUT",
	});
	expect(
		lines.some((l) =>
			String(l.msg).includes("could not stop the instance after a failed start"),
		),
	).toBe(true);
});

test("a start that fails before the start request sends no stop", async () => {
	const state = fakeIncus();
	const { docker: _d, ...rest } = state.devices;
	state.devices = rest;
	state.volumes.delete("ws-test-docker");
	state.failVolumeCreate = true;
	serveIncus(state);

	await expect(
		provider.start("ws-test", { ...START, dockerGiB: 20 }),
	).rejects.toThrow();
	expect(
		state.log.filter((l) => l.startsWith("PUT /1.0/instances/ws-test/state")),
	).toEqual([]);
});

/** Makes the state read report `status` instead of a running instance. */
function serveIncusStateAs(status: string): void {
	const original = handler;
	handler = (req, res) => {
		if (req.method === "GET" && req.url?.startsWith("/1.0/instances/ws-test/state")) {
			respond(res, 200, sync({ status }));
			return;
		}
		original(req, res);
	};
}

test("start without an allowance makes no guarded write", async () => {
	const state = fakeIncus();
	serveIncus(state);

	await provider.start("ws-test", START);

	expect(state.puts).toHaveLength(0);
});

describe("processes", () => {
	const BASE = 1_000_000;
	let root: string;

	function writeProc(hostPid: number, nsPid: number, uid: number, name: string): void {
		const dir = path.join(root, "proc", String(hostPid));
		fs.mkdirSync(dir, { recursive: true });
		const rest = Array.from({ length: 22 }, () => "0").join(" ");
		fs.writeFileSync(path.join(dir, "stat"), `${hostPid} (${name}) ${rest}\n`);
		fs.writeFileSync(
			path.join(dir, "status"),
			`Uid:\t${uid + BASE}\t0\t0\t0\nNSpid:\t${hostPid}\t${nsPid}\nVmRSS:\t4 kB\n`,
		);
	}

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-procs-"));
		fs.mkdirSync(path.join(root, "proc"));
		fs.writeFileSync(path.join(root, "proc", "uptime"), "100.0 1.0\n");
		writeProc(4000, 1, 0, "systemd");
		writeProc(4001, 77, 1000, "burn");
		// The project is in the cgroup name for any project but default.
		const cg = path.join(root, "cgroup", "lxc.payload.testproj_ws-test");
		fs.mkdirSync(path.join(cg, "user.slice"), { recursive: true });
		fs.writeFileSync(path.join(cg, "cgroup.procs"), "4000\n");
		fs.writeFileSync(path.join(cg, "user.slice", "cgroup.procs"), "4001\n");
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	function hostProvider(): IncusWorkspaceProvider {
		return new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort: 1,
			cgroupRoot: path.join(root, "cgroup"),
			procRoot: path.join(root, "proc"),
		});
	}

	function fakeIncus(status = "Running", pid = 4000) {
		const seen: string[] = [];
		handler = (req, res) => {
			const p = (req.url ?? "").split("?")[0] ?? "";
			seen.push(`${req.method} ${p}`);
			if (req.method === "GET" && p === "/1.0/instances/ws-test") {
				respond(
					res,
					200,
					sync({
						config: {
							"volatile.idmap.current": JSON.stringify([
								{ Isuid: true, Isgid: false, Hostid: BASE, Nsid: 0, Maprange: 65536 },
							]),
						},
						expanded_config: { "limits.cpu": "2" },
					}),
				);
			} else if (req.method === "GET" && p === "/1.0/instances/ws-test/state") {
				respond(res, 200, sync({ status, pid }));
			} else {
				respond(res, 404, { type: "error", error: "not found", error_code: 404 });
			}
		};
		return seen;
	}

	test("reads the host's /proc and cgroup tree and asks Incus only for metadata", async () => {
		const seen = fakeIncus();
		const rows = await hostProvider().processes("ws-test");
		expect(rows.map((r) => [r.pid, r.uid, r.name, r.protected])).toEqual([
			[1, 0, "systemd", true],
			[77, 1000, "burn", false],
		]);
		expect(seen.every((s) => s.startsWith("GET "))).toBe(true);
	});

	test("refuses a stopped instance without reading anything", async () => {
		const seen = fakeIncus("Stopped", 0);
		await expect(hostProvider().processes("ws-test")).rejects.toMatchObject({
			code: "OPERATION_FAILED",
		});
		expect(seen.every((s) => s.startsWith("GET "))).toBe(true);
	});

	test("reports an unreadable cgroup tree as an operation failure", async () => {
		fakeIncus();
		fs.rmSync(path.join(root, "cgroup"), { recursive: true });
		await expect(hostProvider().processes("ws-test")).rejects.toMatchObject({
			code: "OPERATION_FAILED",
		});
	});
});

// Admin operations (SPEC.md §19.3, §20.1): limits, the package list, kept
// volumes and Replace home.
describe("admin operations", () => {
	const WS = "ws-0123456789abcdef01234567";
	const POOL = "/1.0/storage-pools/mypool/volumes/custom";

	interface OpsState {
		status: string;
		config: Record<string, string>;
		devices: Record<string, Record<string, string>>;
		etagSeq: number;
		/** Volume name to its snapshots. */
		volumes: Map<string, string[]>;
		usedBy: Map<string, string[]>;
		/** What the in-container read of the apt list ends with and prints. */
		read: { status: number; stdout: string };
		/** The last exec's JSON body. */
		execBody: Record<string, unknown> | null;
		requests: string[];
		/** Fail the first request whose "METHOD path" starts with this, once. */
		failOnce: string | null;
	}

	function opsState(): OpsState {
		return {
			status: "Stopped",
			config: { "image.os": "debian", "limits.cpu": "2" },
			devices: {
				home: disk(`${WS}-home`, "/home/student"),
				docker: disk(`${WS}-docker`, "/var/lib/docker"),
			},
			etagSeq: 1,
			volumes: new Map([
				[`${WS}-home`, []],
				[`${WS}-docker`, []],
			]),
			usedBy: new Map(),
			read: { status: 3, stdout: "" },
			execBody: null,
			requests: [],
			failOnce: null,
		};
	}

	function serveOps(state: OpsState): void {
		// The exec's sockets, as Incus 7.7 drives them: stdout carries the
		// read's output, then stdout and stderr each get an end-of-stream text
		// frame and stay open.
		const wss = new WebSocketServer({ noServer: true });
		let connected = 0;
		let stdout: WebSocket | null = null;
		let stderr: WebSocket | null = null;
		upgrade = (req, socket, head) => {
			const secret = new URL(req.url ?? "", "http://incus").searchParams.get("secret");
			wss.handleUpgrade(req, socket, head, (ws) => {
				if (secret === "s1") stdout = ws;
				if (secret === "s2") stderr = ws;
				connected++;
				if (connected % 4 !== 0 || !stdout || !stderr) return;
				stdout.send(Buffer.from(state.read.stdout));
				stdout.send("");
				stderr.send("");
				stdout = null;
				stderr = null;
			});
		};
		handler = async (req, res) => {
			const body = await readBody(req);
			const url = new URL(req.url ?? "/", "http://incus");
			const p = decodeURIComponent(url.pathname);
			const method = req.method ?? "";
			const key = `${method} ${p}`;
			state.requests.push(key);
			if (state.failOnce && key.startsWith(state.failOnce)) {
				state.failOnce = null;
				incusError(res, 500, "interrupted");
				return;
			}
			const etag = `"e${state.etagSeq}"`;
			if (p === `/1.0/instances/${WS}` && method === "GET") {
				res.writeHead(200, { "Content-Type": "application/json", ETag: etag });
				res.end(
					JSON.stringify(
						sync({
							name: WS,
							status: state.status,
							architecture: "x86_64",
							config: state.config,
							devices: state.devices,
							ephemeral: false,
							profiles: ["workspace"],
							stateful: false,
							description: "",
						}),
					),
				);
			} else if (p === `/1.0/instances/${WS}` && method === "PUT") {
				if (req.headers["if-match"] !== etag) {
					incusError(res, 412, "ETag doesn't match");
					return;
				}
				const parsed = JSON.parse(body);
				state.config = parsed.config;
				state.devices = parsed.devices;
				state.etagSeq++;
				respond(res, 200, sync({}));
			} else if (p === `/1.0/instances/${WS}` && method === "PATCH") {
				state.devices = { ...state.devices, ...JSON.parse(body).devices };
				state.etagSeq++;
				respond(res, 200, sync({}));
			} else if (p === `/1.0/instances/${WS}/exec` && method === "POST") {
				state.execBody = JSON.parse(body);
				respond(res, 202, {
					type: "async",
					status: "Operation created",
					status_code: 100,
					operation: "/1.0/operations/read-1",
					metadata: {
						metadata: { fds: { "0": "s0", "1": "s1", "2": "s2", control: "sc" } },
					},
				});
			} else if (p === "/1.0/operations/read-1/wait") {
				respond(
					res,
					200,
					sync({ status_code: 200, metadata: { return: state.read.status } }),
				);
			} else if (p === POOL && method === "GET") {
				respond(
					res,
					200,
					sync(
						[...state.volumes.keys()].map((name) => ({
							name,
							created_at: `created-${name}`,
						})),
					),
				);
			} else if (p.startsWith(`${POOL}/`)) {
				const rest = p.slice(POOL.length + 1).split("/");
				const volume = rest[0] ?? "";
				const snapshots = state.volumes.get(volume);
				if (!snapshots) {
					incusError(res, 404, "Storage volume not found");
				} else if (rest.length === 1 && method === "GET") {
					respond(
						res,
						200,
						sync({ name: volume, used_by: state.usedBy.get(volume) ?? [] }),
					);
				} else if (rest.length === 1 && method === "POST") {
					const { name } = JSON.parse(body);
					state.volumes.delete(volume);
					state.volumes.set(name, snapshots);
					respond(res, 200, sync({}));
				} else if (rest.length === 1 && method === "DELETE") {
					state.volumes.delete(volume);
					respond(res, 200, sync({}));
				} else if (rest[1] === "snapshots" && rest.length === 2) {
					respond(
						res,
						200,
						sync(
							snapshots.map((s) => ({ name: `${volume}/${s}`, created_at: `at-${s}` })),
						),
					);
				} else if (rest[1] === "snapshots" && method === "DELETE") {
					state.volumes.set(
						volume,
						snapshots.filter((s) => s !== rest[2]),
					);
					respond(res, 200, sync({}));
				} else {
					incusError(res, 404, `unexpected ${key}`);
				}
			} else {
				incusError(res, 404, `unexpected ${key}`);
			}
		};
	}

	let ops: IncusWorkspaceProvider;
	beforeEach(() => {
		ops = usageProvider(fs.mkdtempSync(path.join(os.tmpdir(), "ops-cgroup-")));
	});

	test("setLimits writes the instance's own keys and removes a null one", async () => {
		const state = opsState();
		serveOps(state);

		await ops.setLimits(WS, {
			cpu: 4,
			memoryMiB: 2048,
			processes: null,
			networkUpMbit: null,
			networkDownMbit: null,
		});
		expect(state.config).toEqual({
			"image.os": "debian",
			"user.portikus.cpu_limit": "4",
			"limits.cpu": "8",
			"limits.cpu.allowance": "400ms/100ms",
			"limits.memory": "2048MiB",
		});

		await ops.setLimits(WS, {
			cpu: null,
			memoryMiB: 2048,
			processes: 1000,
			networkUpMbit: null,
			networkDownMbit: null,
		});
		expect(state.config).toEqual({
			"image.os": "debian",
			"limits.memory": "2048MiB",
			"limits.processes": "1000",
		});
		expect(state.devices.home?.source).toBe(`${WS}-home`);

		// The same values again write nothing.
		const puts = state.requests.filter((r) => r.startsWith("PUT")).length;
		await ops.setLimits(WS, {
			cpu: null,
			memoryMiB: 2048,
			processes: 1000,
			networkUpMbit: null,
			networkDownMbit: null,
		});
		expect(state.requests.filter((r) => r.startsWith("PUT")).length).toBe(puts);
	});

	const NO_LIMITS = {
		cpu: null,
		memoryMiB: null,
		processes: null,
		networkUpMbit: null,
		networkDownMbit: null,
	};

	/** The instance's own CPU keys for a limit of `n` on the 8-CPU host. */
	const shape = (n: number, allowance = `${n * 100}ms/100ms`) => ({
		"user.portikus.cpu_limit": String(n),
		"limits.cpu": String(Math.min(2 * n, 8)),
		"limits.cpu.allowance": allowance,
	});

	async function afterSetLimits(own: Record<string, string>, cpu: number | null) {
		const state = opsState();
		state.config = { "image.os": "debian", ...own };
		serveOps(state);
		await ops.setLimits(WS, { ...NO_LIMITS, cpu });
		const { "image.os": _os, ...config } = state.config;
		return config;
	}

	test("setLimits shows at most the host's CPUs and keeps N CPUs of time", async () => {
		expect(await afterSetLimits({}, 6)).toEqual(shape(6));
		expect(shape(6)["limits.cpu"]).toBe("8");
	});

	test("setLimits follows an unthrottled limit up and down", async () => {
		expect(await afterSetLimits(shape(4), 2)).toEqual(shape(2));
		expect(await afterSetLimits(shape(2), 4)).toEqual(shape(4));
		// An own limits.cpu written without the other keys.
		expect(await afterSetLimits({ "limits.cpu": "2" }, 2)).toEqual(shape(2));
	});

	test("setLimits leaves a throttle in place when the limit changes", async () => {
		const slow = "50ms/100ms";
		expect(await afterSetLimits(shape(2, slow), 4)).toEqual(shape(4, slow));
		expect(await afterSetLimits(shape(4, slow), 1)).toEqual(shape(1, slow));
		expect(
			await afterSetLimits({ "limits.cpu": "2", "limits.cpu.allowance": slow }, 2),
		).toEqual(shape(2, slow));
	});

	test("setLimits never leaves more time than the new limit", async () => {
		expect(await afterSetLimits(shape(4, "200ms/100ms"), 1)).toEqual(shape(1));
	});

	test("setLimits with no CPU limit removes the keys, but not a throttle", async () => {
		expect(await afterSetLimits(shape(2), null)).toEqual({});
		expect(await afterSetLimits(shape(2, "50ms/100ms"), null)).toEqual({
			"limits.cpu.allowance": "50ms/100ms",
		});
	});

	test("setLimits refuses more CPUs than the host has before touching Incus", async () => {
		const state = opsState();
		serveOps(state);
		await expect(
			ops.setLimits(WS, {
				cpu: 9,
				memoryMiB: null,
				processes: null,
				networkUpMbit: null,
				networkDownMbit: null,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(state.requests).toEqual([]);
	});

	// SPEC.md 19.4: a cap is the instance's own eth0, the profile's copied in full, removed on clear.
	test("setLimits caps upload and download on an own eth0 copied from the profile, and clears it", async () => {
		const state = opsState();
		state.status = "Running";
		// The shared fake host serves the profile; its eth0 is read at call time.
		hostNet.profile.devices = {
			eth0: {
				...PROFILE_NIC,
				parent: "site-bridge",
				"limits.egress": "10Mbit",
				"limits.ingress": "200Mbit",
			},
		};
		serveOps(state);
		const none = { cpu: null, memoryMiB: null, processes: null };

		// Upload is egress and download ingress, from the workspace's side.
		await ops.setLimits(WS, { ...none, networkUpMbit: 5, networkDownMbit: 40 });
		expect(state.devices.eth0).toEqual({
			...PROFILE_NIC,
			parent: "site-bridge",
			"limits.egress": "5Mbit",
			"limits.ingress": "40Mbit",
		});
		expect(state.devices.home?.source).toBe(`${WS}-home`);
		expect(state.config["limits.cpu"]).toBeUndefined();

		// The same caps again write nothing.
		const puts = () => state.requests.filter((r) => r.startsWith("PUT")).length;
		const before = puts();
		await ops.setLimits(WS, { ...none, networkUpMbit: 5, networkDownMbit: 40 });
		expect(puts()).toBe(before);

		// A direction with no cap keeps the profile's value.
		await ops.setLimits(WS, { ...none, networkUpMbit: 2, networkDownMbit: null });
		expect(state.devices.eth0?.["limits.egress"]).toBe("2Mbit");
		expect(state.devices.eth0?.["limits.ingress"]).toBe("200Mbit");
		expect(state.devices.eth0?.["security.mac_filtering"]).toBe("true");

		// Clearing both removes the instance's eth0 so the profile's applies; the profile is never written.
		await ops.setLimits(WS, { ...none, networkUpMbit: null, networkDownMbit: null });
		expect(state.devices.eth0).toBeUndefined();
		expect(state.devices.home?.source).toBe(`${WS}-home`);
		expect(hostNet.profile.devices?.eth0?.parent).toBe("site-bridge");
		expect(hostNet.profile.devices?.eth0?.["limits.egress"]).toBe("10Mbit");
	});

	// SPEC.md 19.4: a cap equal to the profile's is no cap, so later profile eth0 changes still reach the workspace.
	test("setLimits keeps no own eth0 when both caps equal the profile's, and copies one when either differs", async () => {
		const state = opsState();
		state.status = "Running";
		// No CPU key, so only eth0 could cause a write.
		delete state.config["limits.cpu"];
		hostNet.profile.devices = {
			eth0: {
				...PROFILE_NIC,
				parent: "site-bridge",
				"limits.egress": "10Mbit",
				"limits.ingress": "1Gbit",
			},
		};
		serveOps(state);
		const none = { cpu: null, memoryMiB: null, processes: null };
		const puts = () => state.requests.filter((r) => r.startsWith("PUT")).length;

		// Equal both ways, 1Gbit read as 1000 Mbit: nothing is copied or written.
		await ops.setLimits(WS, { ...none, networkUpMbit: 10, networkDownMbit: 1000 });
		expect(state.devices.eth0).toBeUndefined();
		expect(puts()).toBe(0);

		// Download differs: the instance gets its own copy, upload kept at the profile's.
		await ops.setLimits(WS, { ...none, networkUpMbit: 10, networkDownMbit: 500 });
		expect(state.devices.eth0).toEqual({
			...PROFILE_NIC,
			parent: "site-bridge",
			"limits.egress": "10Mbit",
			"limits.ingress": "500Mbit",
		});

		// Upload differs, download null: copied too.
		await ops.setLimits(WS, { ...none, networkUpMbit: 3, networkDownMbit: null });
		expect(state.devices.eth0?.["limits.egress"]).toBe("3Mbit");
		expect(state.devices.eth0?.["limits.ingress"]).toBe("1Gbit");

		// Back to equal: the existing copy is removed so the profile's applies.
		await ops.setLimits(WS, { ...none, networkUpMbit: 10, networkDownMbit: 1000 });
		expect(state.devices.eth0).toBeUndefined();
		expect(state.devices.home?.source).toBe(`${WS}-home`);

		// One equal and one null is equal too.
		await ops.setLimits(WS, { ...none, networkUpMbit: 3, networkDownMbit: null });
		await ops.setLimits(WS, { ...none, networkUpMbit: 10, networkDownMbit: null });
		expect(state.devices.eth0).toBeUndefined();
	});

	test("setLimits refuses a cap when the profile has no eth0 to copy", async () => {
		const state = opsState();
		serveOps(state);
		await expect(
			ops.setLimits(WS, {
				cpu: null,
				memoryMiB: null,
				processes: null,
				networkUpMbit: 20,
				networkDownMbit: null,
			}),
		).rejects.toMatchObject({ code: "OPERATION_FAILED" });
		expect(state.requests.filter((r) => r.startsWith("PUT"))).toEqual([]);
	});

	test("start with an allowance sets it before the instance runs", async () => {
		const state = fakeIncus();
		serveIncus(state);
		const original = handler;
		let statusAtPut = "";
		handler = (req, res) => {
			if (req.method === "PUT" && req.url?.startsWith("/1.0/instances/ws-test?")) {
				statusAtPut = state.status;
			}
			original(req, res);
		};

		await provider.start("ws-test", { ...START, cpuAllowance: "50ms/100ms" });

		expect(statusAtPut).toBe("Stopped");
		expect(state.config["limits.cpu.allowance"]).toBe("50ms/100ms");
		expect(state.status).toBe("Running");
		await expect(
			provider.start("ws-test", { ...START, cpuAllowance: "50%" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("addedPackages reads the list inside the container as the student", async () => {
		const state = opsState();
		state.read = {
			status: 0,
			stdout: "# portikus-image: 2026.09.9\nhtop\n$(reboot)\n../x\nripgrep\n",
		};
		serveOps(state);
		expect(await ops.addedPackages(WS)).toEqual({
			image: "2026.09.9",
			packages: ["htop", "ripgrep"],
		});
		// Never the files API: Incus reports a named pipe as a file (SPEC.md §24).
		expect(state.requests).toEqual([
			`POST /1.0/instances/${WS}/exec`,
			"GET /1.0/operations/read-1/wait",
		]);
		// Never recorded to a host log, which a student's command could fill.
		expect(state.execBody).toMatchObject({
			user: 1000,
			group: 1000,
			"record-output": false,
			"wait-for-websocket": true,
		});
		const command = state.execBody?.command as string[];
		expect(command.slice(0, 4)).toEqual(["timeout", "10", "sh", "-c"]);
		expect(command.slice(5)).toEqual([
			"sh",
			"/home/student/.portikus/apt-packages.txt",
			String(64 * 1024 + 1),
		]);
	});

	test("the read script prints a regular file and refuses a named pipe without opening it", () => {
		const state = opsState();
		serveOps(state);
		return ops.addedPackages(WS).then(() => {
			const command = state.execBody?.command as string[];
			const script = command[4] ?? "";
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apt-list-"));
			const list = path.join(dir, "apt-packages.txt");
			fs.writeFileSync(list, "htop\n");
			expect(
				execFileSync("timeout", [
					"5",
					"sh",
					"-c",
					script,
					"sh",
					list,
					"100",
				]).toString(),
			).toBe("htop\n");
			fs.rmSync(list);
			execFileSync("mkfifo", [list]);
			const run = () =>
				execFileSync("timeout", ["5", "sh", "-c", script, "sh", list, "100"], {
					stdio: "ignore",
				});
			expect(run).toThrow(expect.objectContaining({ status: 3 }));
		});
	});

	test("addedPackages reads a failed read as no list, and refuses an oversized one", async () => {
		const state = opsState();
		serveOps(state);
		const none = { image: null, packages: [] };
		// 3: not a regular file (missing, a link to a non-file, a folder, a pipe).
		expect(await ops.addedPackages(WS)).toEqual(none);
		// 124: `timeout` ended a read that blocked.
		state.read = { status: 124, stdout: "" };
		expect(await ops.addedPackages(WS)).toEqual(none);
		state.read = { status: 0, stdout: "a\n".repeat(40 * 1024) };
		await expect(ops.addedPackages(WS)).rejects.toMatchObject({ code: "BAD_REQUEST" });
		state.failOnce = `POST /1.0/instances/${WS}/exec`;
		await expect(ops.addedPackages(WS)).rejects.not.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("keptVolumes lists pre-change snapshots and kept homes only", async () => {
		const state = opsState();
		state.volumes.set(`${WS}-home`, ["pre-upgrade", "portikus-backup"]);
		state.volumes.set(`${WS}-home-replaced-1790000000`, ["pre-old"]);
		state.volumes.set("other-volume", ["pre-x"]);
		serveOps(state);

		expect(await ops.keptVolumes()).toEqual({
			snapshots: [
				{ volume: `${WS}-home`, name: "pre-upgrade", createdAt: "at-pre-upgrade" },
			],
			keptHomes: [
				{
					volume: `${WS}-home-replaced-1790000000`,
					instance: WS,
					createdAt: `created-${WS}-home-replaced-1790000000`,
				},
			],
		});
	});

	test("deleteSnapshot deletes a pre-change snapshot and refuses any other", async () => {
		const state = opsState();
		state.volumes.set(`${WS}-home`, ["pre-upgrade", "portikus-backup"]);
		serveOps(state);

		for (const [volume, snapshot] of [
			[`${WS}-home`, "portikus-backup"],
			[`${WS}-home`, "pre-a/../b"],
			["ws-test-home", "pre-upgrade"],
			[`${WS}-home-replaced-1`, "pre-upgrade"],
		] as const) {
			await expect(ops.deleteSnapshot(volume, snapshot)).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		}
		expect(state.requests).toEqual([]);

		await ops.deleteSnapshot(`${WS}-home`, "pre-upgrade");
		expect(state.volumes.get(`${WS}-home`)).toEqual(["portikus-backup"]);
	});

	test("deleteKeptHome deletes only an unused kept home", async () => {
		const state = opsState();
		const kept = `${WS}-home-replaced-1790000000`;
		state.volumes.set(kept, []);
		state.usedBy.set(kept, [`/1.0/instances/${WS}`]);
		serveOps(state);

		await expect(ops.deleteKeptHome(`${WS}-home`)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(ops.deleteKeptHome(kept)).rejects.toBeInstanceOf(VolumeInUseError);
		expect(state.volumes.has(kept)).toBe(true);

		state.usedBy.delete(kept);
		await ops.deleteKeptHome(kept);
		expect(state.volumes.has(kept)).toBe(false);
	});

	test("deleteWorkspace removes the instance, its volumes and kept homes, and repeats", async () => {
		const state = opsState();
		const other = "ws-89abcdef0123456789abcdef";
		for (const volume of [
			`${WS}-recovery`,
			`${WS}-home-import`,
			`${WS}-home-replaced-1790000000`,
			`${other}-home`,
			`${other}-home-replaced-1790000000`,
		]) {
			state.volumes.set(volume, []);
		}
		state.volumes.set(`${WS}-home`, ["pre-upgrade", "portikus-backup"]);
		serveOps(state);
		let exists = true;
		const original = handler;
		handler = (req, res) => {
			if (new URL(req.url ?? "/", "http://incus").pathname === `/1.0/instances/${WS}`) {
				state.requests.push(`${req.method} /1.0/instances/${WS}`);
				if (!exists) return incusError(res, 404, "Instance not found");
				if (req.method === "DELETE") {
					exists = false;
					return respond(res, 200, sync({}));
				}
			}
			original(req, res);
		};

		await ops.deleteWorkspace(WS);
		expect(exists).toBe(false);
		expect([...state.volumes.keys()]).toEqual([
			`${other}-home`,
			`${other}-home-replaced-1790000000`,
		]);

		// Gone already: nothing left to delete, and no error.
		state.requests.length = 0;
		await ops.deleteWorkspace(WS);
		expect(state.requests.filter((r) => r.startsWith("DELETE"))).toEqual(
			["home", "docker", "recovery", "home-import"].map(
				(kind) => `DELETE /1.0/storage-pools/mypool/volumes/custom/${WS}-${kind}`,
			),
		);
	});

	test("deleteWorkspace refuses a running instance and anything but a workspace", async () => {
		const state = opsState();
		state.status = "Running";
		serveOps(state);
		await expect(ops.deleteWorkspace(WS)).rejects.toBeInstanceOf(
			InstanceNotStoppedError,
		);
		for (const name of ["ws-test", "portikus-seed-builder", `${WS}-home`]) {
			await expect(ops.deleteWorkspace(name)).rejects.toMatchObject({
				code: "INVALID_NAME",
			});
		}
		expect(state.requests.filter((r) => !r.startsWith("GET"))).toEqual([]);
		expect(state.volumes.has(`${WS}-home`)).toBe(true);
	});

	test("replaceHome refuses a running instance and touches nothing", async () => {
		const state = opsState();
		state.status = "Running";
		state.volumes.set(`${WS}-home-import`, []);
		serveOps(state);
		await expect(ops.replaceHome(WS)).rejects.toBeInstanceOf(InstanceNotStoppedError);
		expect(state.requests).toEqual([`GET /1.0/instances/${WS}`]);
	});

	test("replaceHome refuses when there is no imported home", async () => {
		const state = opsState();
		serveOps(state);
		await expect(ops.replaceHome(WS)).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(state.devices.home?.source).toBe(`${WS}-home`);
	});

	function expectSwapped(state: OpsState, kept: string): void {
		expect(kept).toMatch(new RegExp(`^${WS}-home-replaced-\\d+$`));
		expect(state.volumes.get(kept)).toEqual(["old-home"]);
		expect(state.volumes.get(`${WS}-home`)).toEqual(["imported"]);
		expect(state.volumes.has(`${WS}-home-import`)).toBe(false);
		expect(state.devices.home).toEqual(disk(`${WS}-home`, "/home/student"));
		expect(state.devices.docker).toEqual(disk(`${WS}-docker`, "/var/lib/docker"));
	}

	function swapState(): OpsState {
		const state = opsState();
		// Snapshot lists stand in for the volumes' contents.
		state.volumes.set(`${WS}-home`, ["old-home"]);
		state.volumes.set(`${WS}-home-import`, ["imported"]);
		return state;
	}

	test("replaceHome detaches, keeps the old home, renames the import and attaches", async () => {
		const state = swapState();
		serveOps(state);
		const { kept } = await ops.replaceHome(WS);
		expectSwapped(state, kept);
	});

	for (const [step, failOnce] of [
		["the detach", `PUT /1.0/instances/${WS}`],
		["keeping the old home", `POST ${POOL}/${WS}-home`],
		["renaming the import", `POST ${POOL}/${WS}-home-import`],
		["the attach", `PATCH /1.0/instances/${WS}`],
	] as const) {
		test(`a replaceHome interrupted at ${step} is finished by a retry`, async () => {
			const state = swapState();
			state.failOnce = failOnce;
			serveOps(state);
			await expect(ops.replaceHome(WS)).rejects.toBeInstanceOf(Error);
			expect(state.failOnce).toBeNull();
			// Nothing is lost at any point: both homes still exist under some name.
			const contents = [...state.volumes.values()].flat();
			expect(contents).toContain("old-home");
			expect(contents).toContain("imported");

			const { kept } = await ops.replaceHome(WS);
			expectSwapped(state, kept);
			expect([...state.volumes.keys()].filter((v) => v.includes("replaced"))).toEqual([
				kept,
			]);
		});
	}
});

// The agent's start time and the image come from the host, and
// the only thing run inside the instance is a fixed systemctl restart.
describe("restarting outdated agents", () => {
	let root: string;
	const AGENT_UNIT = "system.slice/portikus-workspace-agent.service";

	function statLine(pid: number, start: number): string {
		const rest = Array.from({ length: 22 }, () => "0");
		rest[0] = "S";
		rest[19] = String(start);
		return `${pid} (node) ${rest.join(" ")}\n`;
	}

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-restart-"));
		fs.mkdirSync(path.join(root, "proc", "5000"), { recursive: true });
		fs.mkdirSync(path.join(root, "proc", "5001"), { recursive: true });
		fs.writeFileSync(path.join(root, "proc", "stat"), "cpu 1 2 3\nbtime 1790000000\n");
		// The oldest process in the unit is its main one; 5001 is a child.
		fs.writeFileSync(path.join(root, "proc", "5000", "stat"), statLine(5000, 12_345));
		fs.writeFileSync(path.join(root, "proc", "5001", "stat"), statLine(5001, 99_999));
		const unit = path.join(root, "cgroup", "lxc.payload.testproj_ws-a", AGENT_UNIT);
		fs.mkdirSync(unit, { recursive: true });
		fs.writeFileSync(path.join(unit, "cgroup.procs"), "5001\n5000\n");
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	function hostProvider(): IncusWorkspaceProvider {
		return new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort: 1,
			cgroupRoot: path.join(root, "cgroup"),
			procRoot: path.join(root, "proc"),
		});
	}

	test("reads each running agent's start from the host and the image from Incus", async () => {
		hostNet.others = null;
		handler = (_req, res) => {
			respond(
				res,
				200,
				sync([
					{ name: "ws-a", status: "Running", config: { "image.serial": "2026.09.14" } },
					{ name: "ws-b", status: "Running", config: {} },
					{ name: "ws-c", status: "Stopped", config: { "image.serial": "2026.09.14" } },
				]),
			);
		};
		const agents = await hostProvider().runningAgents();
		expect(agents).toEqual([
			{
				name: "ws-a",
				imageSerial: "2026.09.14",
				startedAt: new Date((1_790_000_000 + 123.45) * 1000),
			},
			{ name: "ws-b", imageSerial: null, startedAt: null },
		]);
	});

	test("restartAgent runs a fixed systemctl restart and reports a failure", async () => {
		const commands: unknown[] = [];
		let code = 0;
		handler = async (req, res) => {
			commands.push(JSON.parse(await readBody(req)).command);
			respond(res, 200, sync({ status_code: 200, metadata: { return: code } }));
		};
		await hostProvider().restartAgent("ws-a");
		expect(commands).toEqual([
			["systemctl", "restart", "portikus-workspace-agent.service"],
		]);
		code = 1;
		await expect(hostProvider().restartAgent("ws-a")).rejects.toThrow("exited 1");
		await expect(hostProvider().restartAgent("../x")).rejects.toMatchObject({
			code: "INVALID_NAME",
		});
	});
});

// Shared Docker pull storage: seed copies, the registry
// settings written before a start, and the seed builder.
describe("the Docker seed", () => {
	const GIB = 1024 ** 3;
	const SEED = {
		images: ["python:3.12"],
		sizeBytes: 2.5 * GIB,
		imageVersion: "2026.09.9",
		builtAt: "2026-09-30T12:00:00.000Z",
	};

	function withSeed(state: FakeIncus): FakeIncus {
		state.volumes.set("portikus-docker-seed", "12GiB");
		state.volumeConfigs.set("portikus-docker-seed", {
			size: "12GiB",
			[SEED_INFO_KEY]: JSON.stringify(SEED),
			"security.shifted": "true",
		});
		return state;
	}

	function freshCreate(): FakeIncus {
		const state = fakeIncus();
		state.volumes.clear();
		state.devices = {};
		return state;
	}

	test("create copies the seed into the Docker volume, sized at Docker plus the seed", async () => {
		const state = withSeed(freshCreate());
		serveIncus(state);
		await provider.create("ws-test", SIZES);
		const docker = state.volumeBodies.find((b) => b.name === "ws-test-docker");
		expect(docker).toEqual({
			name: "ws-test-docker",
			config: {
				size: "23GiB",
				"security.shifted": "true",
				"user.portikus.seed-gib": "3",
			},
			source: { type: "copy", pool: "mypool", name: "portikus-docker-seed" },
		});
		// Home and recovery are never copies.
		for (const name of ["ws-test-home", "ws-test-recovery"]) {
			expect(state.volumeBodies.find((b) => b.name === name)).not.toHaveProperty(
				"source",
			);
		}
	});

	test("a copy is never smaller than the seed volume it copies (F4)", async () => {
		const state = withSeed(freshCreate());
		state.volumes.set("portikus-docker-seed", "30GiB");
		state.volumeConfigs.set("portikus-docker-seed", {
			size: "30GiB",
			[SEED_INFO_KEY]: JSON.stringify(SEED),
		});
		serveIncus(state);
		await provider.create("ws-test", SIZES);
		const docker = state.volumeBodies.find((b) => b.name === "ws-test-docker");
		expect(docker?.config).toEqual({
			size: "30GiB",
			"security.shifted": "true",
			"user.portikus.seed-gib": "10",
		});
	});

	test("the seed itself is never attached to an instance, only its copy to its own", async () => {
		const state = withSeed(freshCreate());
		serveIncus(state);
		await provider.create("ws-test", SIZES);
		const devices = state.instanceCreates[0]?.devices ?? {};
		const sources = Object.values(devices).map((d) => d.source);
		expect(sources).not.toContain("portikus-docker-seed");
		expect(devices.docker?.source).toBe("ws-test-docker");
	});

	test("no seed means today's empty volume", async () => {
		const state = freshCreate();
		serveIncus(state);
		await provider.create("ws-test", SIZES);
		expect(state.volumeBodies.find((b) => b.name === "ws-test-docker")).toEqual({
			name: "ws-test-docker",
			config: { size: "20GiB" },
		});
	});

	test("a seed with unreadable info is treated as no seed", async () => {
		const state = withSeed(freshCreate());
		state.volumeConfigs.set("portikus-docker-seed", { [SEED_INFO_KEY]: "{broken" });
		serveIncus(state);
		await provider.create("ws-test", SIZES);
		expect(
			state.volumeBodies.find((b) => b.name === "ws-test-docker"),
		).not.toHaveProperty("source");
	});

	test("a failed copy falls back to an empty volume", async () => {
		const state = withSeed(freshCreate());
		state.failCopy = true;
		serveIncus(state);
		await provider.create("ws-test", SIZES);
		const docker = state.volumeBodies.filter((b) => b.name === "ws-test-docker");
		expect(docker).toHaveLength(2);
		expect(docker[0]).toHaveProperty("source");
		expect(docker[1]).toEqual({ name: "ws-test-docker", config: { size: "20GiB" } });
		expect(state.volumes.get("ws-test-docker")).toBe("20GiB");
	});

	// The caller's deadline reaches every Incus call in a create (ADR 0034).
	test("every Incus request in a create carries the caller's signal", async () => {
		serveIncus(withSeed(freshCreate()));
		const spy = vi.spyOn(IncusClient.prototype, "request");
		const ac = new AbortController();
		await provider.create("ws-test", SIZES, ac.signal);
		expect(spy.mock.calls.length).toBeGreaterThan(5);
		for (const call of spy.mock.calls) {
			expect(call[2]?.signal, `${call[0]} ${call[1]}`).toBe(ac.signal);
		}
		spy.mockRestore();
	});

	const CREATE_LEFT = new IncusError("TIMEOUT", "caller left");

	/** Abort the create just before the request whose body names `volume`. */
	function abortAt(ac: AbortController, match: (body: unknown) => boolean) {
		const real = IncusClient.prototype.request;
		return vi.spyOn(IncusClient.prototype, "request").mockImplementation(function (
			this: IncusClient,
			...args
		) {
			if (match(args[2]?.body)) ac.abort(CREATE_LEFT);
			return real.apply(this, args);
		});
	}

	test("no instance is made once the create is aborted", async () => {
		const state = freshCreate();
		serveIncus(state);
		const ac = new AbortController();
		const spy = abortAt(
			ac,
			(b) => (b as { name?: string } | undefined)?.name === "ws-test-recovery",
		);
		await expect(provider.create("ws-test", SIZES, ac.signal)).rejects.toMatchObject(
			TIMED_OUT,
		);
		spy.mockRestore();
		expect(state.instanceCreates).toEqual([]);
	});

	test("an abort during the seed copy makes no empty Docker volume", async () => {
		const state = withSeed(freshCreate());
		serveIncus(state);
		const ac = new AbortController();
		const spy = abortAt(
			ac,
			(b) => (b as { source?: unknown } | undefined)?.source !== undefined,
		);
		await expect(provider.create("ws-test", SIZES, ac.signal)).rejects.toMatchObject(
			TIMED_OUT,
		);
		const bodies = spy.mock.calls.map(
			(c) => c[2] as { name?: string; source?: unknown },
		);
		spy.mockRestore();
		// Not even tried: the fallback would race the copy Incus is still making.
		expect(bodies.filter((b) => b?.name === "ws-test-docker" && !b.source)).toEqual([]);
		expect(bodies.filter((b) => b?.name === "ws-test-recovery")).toEqual([]);
		expect(state.instanceCreates).toEqual([]);
	});

	test("an existing Docker volume is kept, never replaced by a copy", async () => {
		const state = withSeed(freshCreate());
		state.volumes.set("ws-test-docker", "20GiB");
		serveIncus(state);
		await provider.create("ws-test", SIZES);
		expect(state.deleted).toEqual([]);
		expect(state.createdVolumes).not.toContain("ws-test-docker");
	});

	test("start never touches an attached Docker volume, seed or not", async () => {
		const state = withSeed(fakeIncus());
		serveIncus(state);
		await provider.start("ws-test", { ...START, dockerGiB: 20 });
		expect(state.volumeBodies).toEqual([]);
		expect(state.deleted).toEqual([]);
	});

	test("Reset Docker makes the new volume as a copy of the seed", async () => {
		const state = withSeed(fakeIncus());
		serveIncus(state);
		await provider.resetDocker("ws-test", { dockerGiB: 30 });
		expect(state.deleted).toEqual(["ws-test-docker"]);
		expect(state.volumeBodies).toEqual([
			{
				name: "ws-test-docker",
				config: {
					size: "33GiB",
					"security.shifted": "true",
					"user.portikus.seed-gib": "3",
				},
				source: { type: "copy", pool: "mypool", name: "portikus-docker-seed" },
			},
		]);
	});

	test("rebuild with Reset Docker copies the seed; without it the volume stays", async () => {
		const state = withSeed(fakeIncus());
		serveIncus(state);
		await provider.rebuild("ws-test", { resetDocker: false, dockerGiB: 20 });
		expect(state.volumeBodies).toEqual([]);
		await provider.rebuild("ws-test", { resetDocker: true, dockerGiB: 20 });
		expect(state.volumeBodies[0]).toHaveProperty("source.name", "portikus-docker-seed");
	});

	test("seedInfo reads back what was stored, and null without a seed", async () => {
		const state = fakeIncus();
		serveIncus(state);
		expect(await provider.seedInfo()).toBeNull();
		withSeed(state);
		expect(await provider.seedInfo()).toEqual(SEED);
	});

	test("start warns when the agent instructions template is missing", async () => {
		const state = fakeIncus();
		const { logger, lines } = collectingLogger();
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			agentInstructionsPath: path.join(os.tmpdir(), "no-such-e28-template.md"),
			logger,
		});
		serveIncus(state);
		await own.start("ws-test", START);
		expect(lines.some((l) => String(l.msg).includes("template is missing"))).toBe(true);
	});

	test("start rewrites the agents' system instructions, and a refusal does not stop it", async () => {
		const state = fakeIncus();
		const template = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ai-")), "t.md");
		fs.writeFileSync(template, "Platform rules\n");
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			agentInstructionsPath: template,
		});
		serveIncus(state);
		state.files.set("/etc/claude-code/CLAUDE.md", { type: "file", content: "edited" });
		await own.start("ws-test", START);
		expect(state.files.get("/etc/claude-code/CLAUDE.md")?.content).toBe(
			"Platform rules\n",
		);
		expect(state.files.get("/etc/codex/managed_config.toml")?.content).toContain(
			'developer_instructions = "Platform rules\\n"',
		);

		state.files.set("/etc/claude-code", { type: "symlink", content: "/home/student" });
		await expect(own.start("ws-test", START)).resolves.toBeDefined();
	});

	test("start restores Claude Code's managed settings, and a refusal does not stop it", async () => {
		const state = fakeIncus();
		const { logger, lines } = collectingLogger();
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			claudeManagedSettingsPath: path.join(
				import.meta.dirname,
				"../../workspace-agent/claude-managed-settings.json",
			),
			logger,
		});
		serveIncus(state);
		await own.start("ws-test", START);
		const written = state.files.get("/etc/claude-code/managed-settings.json")?.content;
		expect(JSON.parse(written ?? "")).toMatchObject({
			env: { BROWSER: "", DISABLE_AUTOUPDATER: "1" },
		});

		state.files.set("/etc/claude-code", { type: "symlink", content: "/home/student" });
		await expect(own.start("ws-test", START)).resolves.toBeDefined();
		expect(
			lines.some((l) =>
				String(l.msg).includes("could not write Claude Code's managed settings"),
			),
		).toBe(true);
	});

	test("start links the shared coding agents, and a refusal does not stop it", async () => {
		const state = fakeIncus();
		const { logger, lines } = collectingLogger();
		const hostBin = fs.mkdtempSync(path.join(os.tmpdir(), "coding-agents-"));
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			codingAgentsBinPath: hostBin,
			logger,
		});
		serveIncus(state);
		state.files.set("/usr/local/bin/claude", { type: "file", content: "npm shim" });
		await own.start("ws-test", START);
		expect(state.files.get("/usr/local/bin/claude")).toEqual({
			type: "symlink",
			content: "/opt/portikus/coding-agents/bin/claude",
		});
		expect(state.files.get("/usr/local/bin/codex")?.content).toBe(
			"/opt/portikus/coding-agents/bin/codex",
		);

		state.status = "Stopped";
		state.files.set("/usr/local/bin", { type: "file", content: "student" });
		await expect(own.start("ws-test", START)).resolves.toBeDefined();
		expect(
			lines.some((l) =>
				String(l.msg).includes("could not link the shared coding agents"),
			),
		).toBe(true);
	});

	test("start without the shared coding-agents folder writes no links", async () => {
		const state = fakeIncus();
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			codingAgentsBinPath: path.join(os.tmpdir(), "no-such-coding-agents-e40"),
		});
		serveIncus(state);
		await own.start("ws-test", START);
		expect(state.files.has("/usr/local/bin/claude")).toBe(false);
	});

	test("start writes the registry settings before the instance starts", async () => {
		const state = fakeIncus();
		const ca = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ca-")), "ca.crt");
		fs.writeFileSync(ca, "CERT\n");
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			ghcrCaPath: ca,
		});
		serveIncus(state);
		await own.start("ws-test", { ...START, docker: { hubMirror: true, ghcr: true } });
		const daemonAt = state.log.indexOf("POST /1.0/instances/ws-test/files");
		const startAt = state.log.indexOf("PUT /1.0/instances/ws-test/state");
		expect(daemonAt).toBeGreaterThanOrEqual(0);
		expect(daemonAt).toBeLessThan(startAt);
		const daemon = JSON.parse(
			state.files.get("/etc/docker/daemon.json")?.content ?? "",
		);
		expect(daemon).toEqual({
			"storage-driver": "overlay2",
			features: { "containerd-snapshotter": false },
			"cgroup-parent": "portikus-docker.slice",
			"registry-mirrors": ["http://10.200.0.1:5000"],
		});
		expect(state.files.get("/etc/docker/certs.d/ghcr.io/ca.crt")?.content).toBe(
			"CERT\n",
		);
		expect(state.files.get("/etc/hosts")?.content).toMatch(/^10\.200\.0\.1 ghcr\.io /m);
		// The hosts line is edited inside the running container, after the start.
		const hostsEditAt = state.log.indexOf("POST /1.0/instances/ws-test/exec");
		expect(hostsEditAt).toBeGreaterThan(startAt);
		expect(state.fileOps.filter((op) => /^(GET|HEAD) /.test(op))).toEqual([]);

		state.status = "Stopped";
		await own.start("ws-test", { ...START, docker: { hubMirror: false, ghcr: false } });
		expect(state.files.has("/etc/docker/certs.d/ghcr.io/ca.crt")).toBe(false);
		expect(state.files.get("/etc/hosts")?.content).toBe("127.0.0.1 localhost\n");
	});

	test("a named pipe at /etc/hosts, daemon.json or the agent files is replaced, never read", async () => {
		const state = fakeIncus();
		const template = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ai-")), "t.md");
		fs.writeFileSync(template, "Platform rules\n");
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			agentInstructionsPath: template,
		});
		serveIncus(state);
		for (const p of [
			"/etc/hosts",
			"/etc/hostname",
			"/etc/docker/daemon.json",
			"/etc/claude-code/CLAUDE.md",
			"/etc/codex/config.toml",
			"/etc/codex/managed_config.toml",
		]) {
			state.files.set(p, { type: "fifo", content: "" });
		}
		await own.start("ws-test", { ...START, docker: { hubMirror: true, ghcr: false } });
		expect(state.fileOps.filter((op) => /^(GET|HEAD) /.test(op))).toEqual([]);
		for (const p of [
			"/etc/hostname",
			"/etc/docker/daemon.json",
			"/etc/claude-code/CLAUDE.md",
		]) {
			expect(state.files.get(p)?.type).toBe("file");
		}
		// The in-container edit found no regular file and wrote a fresh one.
		expect(state.files.get("/etc/hosts")?.content).toMatch(
			/^127\.0\.0\.1\tlocalhost$/m,
		);
	});

	test("the ghcr.io hosts line survives the first start's /etc/hosts template", async () => {
		const state = fakeIncus();
		const ca = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ca-")), "ca.crt");
		fs.writeFileSync(ca, "CERT\n");
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			ghcrCaPath: ca,
		});
		serveIncus(state);
		const ghcrLines = () =>
			(state.files.get("/etc/hosts")?.content ?? "")
				.split("\n")
				.filter((l) => l.includes("ghcr.io"));

		state.hostsTemplate = "127.0.0.1 localhost\n127.0.1.1 ws-test\n";
		await own.start("ws-test", { ...START, docker: { hubMirror: true, ghcr: true } });
		expect(ghcrLines()).toHaveLength(1);
		expect(ghcrLines()[0]).toMatch(/^10\.200\.0\.1 ghcr\.io /);

		state.status = "Stopped";
		await own.start("ws-test", { ...START, docker: { hubMirror: true, ghcr: true } });
		expect(ghcrLines()).toHaveLength(1);

		state.status = "Stopped";
		await own.start("ws-test", { ...START, docker: { hubMirror: true, ghcr: false } });
		expect(ghcrLines()).toEqual([]);
	});

	test("start without Docker settings leaves Docker's config alone", async () => {
		const state = fakeIncus();
		serveIncus(state);
		await provider.start("ws-test", START);
		expect(state.fileOps.filter((op) => op.includes("docker"))).toEqual([]);
	});

	test("a file at /etc/docker leaves Docker's settings out, and the workspace still starts", async () => {
		const state = fakeIncus();
		state.files.set("/etc/docker", { type: "file", content: "x" });
		serveIncus(state);
		await provider.start("ws-test", {
			...START,
			docker: { hubMirror: true, ghcr: false },
		});
		expect(state.files.get("/etc/docker")).toEqual({ type: "file", content: "x" });
		expect(state.status).toBe("Running");
	});
});

// Once the caller has gone, nothing more is sent to Incus (SPEC.md 25.3, ADR 0034).
describe("the caller's deadline on lifecycle calls", () => {
	const CALLER_LEFT = new IncusError("TIMEOUT", "caller left");

	/** Abort `ac` just before the first request `match` picks, then send it as normal. */
	function abortAt(
		ac: AbortController,
		match: (method: string, path: string) => boolean,
	) {
		const real = IncusClient.prototype.request;
		return vi.spyOn(IncusClient.prototype, "request").mockImplementation(function (
			this: IncusClient,
			...args
		) {
			if (match(args[0], args[1])) ac.abort(CALLER_LEFT);
			return real.apply(this, args);
		});
	}

	test("a stop whose caller left during the graceful stop still sends the forced stop", async () => {
		const puts: Array<{ force?: boolean }> = [];
		const inner = stopsFail("Stopped", puts);
		const ac = new AbortController();
		handler = async (req, res) => {
			if (req.method === "PUT") ac.abort(CALLER_LEFT);
			await inner(req, res);
		};
		const result = await provider.stop("ws-test", { timeoutSeconds: 5 }, ac.signal);
		expect(result.forced).toBe(true);
		expect(puts.map((p) => p.force)).toEqual([false, true]);
	});

	test("a stop whose caller left before the graceful stop sends nothing", async () => {
		const puts: Array<{ force?: boolean }> = [];
		handler = stopsFail("Stopped", puts);
		const ac = new AbortController();
		ac.abort(CALLER_LEFT);
		await expect(
			provider.stop("ws-test", { timeoutSeconds: 5 }, ac.signal),
		).rejects.toMatchObject(TIMED_OUT);
		expect(puts).toEqual([]);
	});

	test("an aborted Docker reset makes no new volume", async () => {
		const state = fakeIncus();
		serveIncus(state);
		const ac = new AbortController();
		const spy = abortAt(ac, (method) => method === "DELETE");
		await expect(
			provider.resetDocker("ws-test", { dockerGiB: 20 }, ac.signal),
		).rejects.toMatchObject(TIMED_OUT);
		spy.mockRestore();
		expect(state.createdVolumes).toEqual([]);
		expect(state.patches).toEqual([]);
	});

	test("an aborted rebuild sends no rebuild request", async () => {
		const state = fakeIncus();
		serveIncus(state);
		const ac = new AbortController();
		const spy = abortAt(ac, (method) => method === "DELETE");
		await expect(
			provider.rebuild("ws-test", { resetDocker: true, dockerGiB: 20 }, ac.signal),
		).rejects.toMatchObject(TIMED_OUT);
		spy.mockRestore();
		expect(state.rebuilds).toEqual([]);
		expect(state.createdVolumes).toEqual([]);
	});

	test("every Incus request in a rebuild carries the caller's signal", async () => {
		serveIncus(fakeIncus());
		const spy = vi.spyOn(IncusClient.prototype, "request");
		const get = vi.spyOn(IncusClient.prototype, "getWithEtag");
		const put = vi.spyOn(IncusClient.prototype, "putIfMatch");
		const ac = new AbortController();
		await provider.rebuild("ws-test", { resetDocker: true, dockerGiB: 20 }, ac.signal);
		expect(spy.mock.calls.length).toBeGreaterThan(3);
		for (const call of spy.mock.calls) {
			expect(call[2]?.signal, `${call[0]} ${call[1]}`).toBe(ac.signal);
		}
		// The Docker device detach reads and writes the instance by ETag.
		expect(get).toHaveBeenCalled();
		expect(put).toHaveBeenCalled();
		for (const call of get.mock.calls)
			expect(call[2], `GET ${call[0]}`).toBe(ac.signal);
		for (const call of put.mock.calls)
			expect(call[3], `PUT ${call[0]}`).toBe(ac.signal);
		spy.mockRestore();
		get.mockRestore();
		put.mockRestore();
	});

	test("an aborted start writes no file and never starts the instance", async () => {
		const state = fakeIncus();
		serveIncus(state);
		const ac = new AbortController();
		const spy = abortAt(ac, (m, p) => m === "GET" && p === "/1.0/instances/ws-test");
		await expect(
			provider.start("ws-test", { ...START, dockerGiB: 20 }, ac.signal),
		).rejects.toMatchObject(TIMED_OUT);
		spy.mockRestore();
		expect(state.fileOps).toEqual([]);
		expect(state.status).toBe("Stopped");
	});

	test("a start whose caller left after the start request still finishes its setup", async () => {
		const state = fakeIncus();
		const ca = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ca-")), "ca.crt");
		fs.writeFileSync(ca, "CERT\n");
		const { logger, lines } = collectingLogger();
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			ghcrCaPath: ca,
			logger,
		});
		serveIncus(state);
		const ac = new AbortController();
		const spy = abortAt(
			ac,
			(m, p) => m === "PUT" && p === "/1.0/instances/ws-test/state",
		);
		const before = agentRequests;
		const result = await own.start(
			"ws-test",
			{ ...START, recoveryGiB: 3, docker: { hubMirror: true, ghcr: true } },
			ac.signal,
		);
		spy.mockRestore();
		expect(ac.signal.aborted).toBe(true);
		expect(result.ipv4).toBe("127.0.0.1");
		expect(state.execs.some((c) => c.includes("/etc/localtime"))).toBe(true);
		expect(state.files.get("/etc/hosts")?.content).toMatch(/ ghcr\.io /);
		expect(state.execs).toContainEqual([
			"chown",
			"1000:1000",
			"/var/lib/portikus/recovery",
		]);
		expect(state.execs).toContainEqual(["chmod", "0700", "/var/lib/portikus/recovery"]);
		expect(agentRequests).toBeGreaterThan(before);
		expect(lines.some((l) => String(l.msg).includes("after the caller left"))).toBe(
			true,
		);
	});

	test("a start aborted during the Docker settings writes nothing more and never starts", async () => {
		const state = fakeIncus();
		const { logger, lines } = collectingLogger();
		const own = new IncusWorkspaceProvider({
			client: new IncusClient({ socketPath, project: "testproj" }),
			pool: "mypool",
			profile: "workspace",
			imageAlias: "portikus",
			agentPort,
			thinPoolStatusPath: statusPath,
			logger,
		});
		serveIncus(state);
		const ac = new AbortController();
		const real = IncusClient.prototype.pushFile;
		let opsAtAbort = -1;
		const spy = vi
			.spyOn(IncusClient.prototype, "pushFile")
			.mockImplementation(function (this: IncusClient, ...args) {
				if (opsAtAbort < 0) {
					opsAtAbort = state.fileOps.length;
					ac.abort(CALLER_LEFT);
				}
				return real.apply(this, args);
			});
		await expect(
			own.start(
				"ws-test",
				{ ...START, docker: { hubMirror: true, ghcr: false } },
				ac.signal,
			),
		).rejects.toMatchObject(TIMED_OUT);
		spy.mockRestore();
		await new Promise((r) => setTimeout(r, 50));
		expect(opsAtAbort).toBeGreaterThanOrEqual(0);
		expect(state.fileOps.length).toBe(opsAtAbort);
		expect(state.log).not.toContain("PUT /1.0/instances/ws-test/state");
		expect(lines.some((l) => String(l.msg).includes("starting without them"))).toBe(
			false,
		);
	});
});

describe("adopting an existing volume (SPEC.md 24.9, 24.5 S4)", () => {
	const OTHER = "/1.0/instances/ws-other";
	const startedVolumes = (state: FakeIncus) =>
		state.log.filter((l) => l === "PUT /1.0/instances/ws-test/state");

	test("a correct existing volume is adopted by start and by create", async () => {
		const state = fakeIncus();
		serveIncus(state);

		await provider.start("ws-test", { ...START, dockerGiB: 20, recoveryGiB: 3 });
		expect(startedVolumes(state)).toHaveLength(1);

		expect((await provider.create("ws-test", SIZES)).created).toBe(true);
		expect(state.volumeBodies.map((b) => b.name)).toEqual([
			"ws-test-home",
			"ws-test-docker",
			"ws-test-recovery",
		]);
		expect(state.instanceCreates).toHaveLength(1);
	});

	test.each(["home", "docker", "recovery"])(
		"start refuses a %s volume that is attached to another instance",
		async (kind) => {
			const state = fakeIncus();
			state.volumeUsedBy.set(`ws-test-${kind}`, [
				"/1.0/instances/ws-test?project=testproj",
				`${OTHER}?project=testproj`,
			]);
			serveIncus(state);

			await expect(
				provider.start("ws-test", { ...START, dockerGiB: 20, recoveryGiB: 3 }),
			).rejects.toMatchObject({
				code: "OPERATION_FAILED",
				message: expect.stringMatching(
					new RegExp(
						`ws-test was not started because volume ws-test-${kind} .*ws-other`,
					),
				),
			});
			expect(startedVolumes(state)).toHaveLength(0);
			expect(state.status).toBe("Stopped");
		},
	);

	test("start refuses a volume that a profile or a snapshot of another instance uses", async () => {
		for (const user of ["/1.0/profiles/workspace", `${OTHER}/snapshots/s1`]) {
			const state = fakeIncus();
			state.volumeUsedBy.set("ws-test-docker", [user]);
			serveIncus(state);
			await expect(provider.start("ws-test", START)).rejects.toMatchObject({
				message: expect.stringContaining(user),
			});
			expect(startedVolumes(state)).toHaveLength(0);
		}
	});

	test("start accepts the instance's own snapshots in used_by", async () => {
		const state = fakeIncus();
		state.volumeUsedBy.set("ws-test-docker", [
			"/1.0/instances/ws-test",
			"/1.0/instances/ws-test/snapshots/s1?project=testproj",
		]);
		serveIncus(state);
		await provider.start("ws-test", { ...START, dockerGiB: 20 });
		expect(startedVolumes(state)).toHaveLength(1);
	});

	// A site that lowers its default quota must not lock out existing workspaces.
	test("start keeps using attached volumes larger than a lowered quota", async () => {
		const state = fakeIncus();
		state.volumes.set("ws-test-docker", "200GiB");
		state.volumes.set("ws-test-recovery", "10GiB");
		serveIncus(state);
		await provider.start("ws-test", { ...START, dockerGiB: 10, recoveryGiB: 3 });
		expect(startedVolumes(state)).toHaveLength(1);
		expect(state.volumes.get("ws-test-docker")).toBe("200GiB");
	});

	/** A workspace whose `device` is off, so the start adopts the existing volume. */
	const adopting = (device: "docker" | "recovery") => {
		const state = fakeIncus();
		const { [device]: _off, ...rest } = state.devices;
		state.devices = rest;
		return state;
	};

	test("start refuses to adopt a Docker volume larger than its quota and starts nothing", async () => {
		const state = adopting("docker");
		state.volumes.set("ws-test-docker", "200GiB");
		serveIncus(state);

		await expect(
			provider.start("ws-test", { ...START, dockerGiB: 20 }),
		).rejects.toMatchObject({
			code: "OPERATION_FAILED",
			message: expect.stringContaining(
				"volume ws-test-docker is sized 200GiB, more than the 20GiB allowed",
			),
		});
		expect(startedVolumes(state)).toHaveLength(0);
		expect(state.volumes.get("ws-test-docker")).toBe("200GiB");
		expect(state.log.some((l) => l.startsWith("DELETE /1.0/storage-pools"))).toBe(
			false,
		);
	});

	test("start adopts a volume smaller than or equal to its quota", async () => {
		for (const size of ["3GiB", "2GiB"]) {
			const state = adopting("recovery");
			state.volumes.set("ws-test-recovery", size);
			serveIncus(state);
			await provider.start("ws-test", { ...START, dockerGiB: 20, recoveryGiB: 3 });
			expect(startedVolumes(state)).toHaveLength(1);
		}
	});

	test("start refuses to adopt a recovery volume larger than its quota or with no readable size limit", async () => {
		for (const size of ["10GiB", "", "lots"]) {
			const state = adopting("recovery");
			state.volumes.set("ws-test-recovery", size);
			serveIncus(state);
			await expect(
				provider.start("ws-test", { ...START, recoveryGiB: 3 }),
			).rejects.toMatchObject({
				message: expect.stringContaining("volume ws-test-recovery"),
			});
			expect(startedVolumes(state)).toHaveLength(0);
		}
	});

	test("start does not know the home size, so it checks only the home attachment", async () => {
		const state = fakeIncus();
		state.volumes.set("ws-test-home", "60GiB");
		serveIncus(state);
		await provider.start("ws-test", { ...START, dockerGiB: 20, recoveryGiB: 3 });
		expect(startedVolumes(state)).toHaveLength(1);
	});

	test("an adopted seeded Docker volume is sized to the quota plus its recorded seed share", async () => {
		const state = adopting("docker");
		state.volumes.set("ws-test-docker", "26GiB");
		state.volumeConfigs.set("ws-test-docker", { [SEED_SHARE_KEY]: "6" });
		serveIncus(state);
		await provider.start("ws-test", { ...START, dockerGiB: 20 });
		expect(startedVolumes(state)).toHaveLength(1);

		// The share raises the ceiling by exactly itself.
		const over = adopting("docker");
		over.volumes.set("ws-test-docker", "27GiB");
		over.volumeConfigs.set("ws-test-docker", { [SEED_SHARE_KEY]: "6" });
		serveIncus(over);
		await expect(
			provider.start("ws-test", { ...START, dockerGiB: 20 }),
		).rejects.toMatchObject({
			message: expect.stringContaining("sized 27GiB, more than the 26GiB allowed"),
		});
	});

	test("an unreadable seed share is refused, and a share on a recovery volume is not counted", async () => {
		for (const share of ["-3", "2.5", "many"]) {
			const state = adopting("docker");
			state.volumeConfigs.set("ws-test-docker", { [SEED_SHARE_KEY]: share });
			serveIncus(state);
			await expect(
				provider.start("ws-test", { ...START, dockerGiB: 20 }),
			).rejects.toMatchObject({
				message: expect.stringContaining("unreadable seed share"),
			});
		}
		const state = adopting("recovery");
		state.volumes.set("ws-test-recovery", "9GiB");
		state.volumeConfigs.set("ws-test-recovery", { [SEED_SHARE_KEY]: "6" });
		serveIncus(state);
		await expect(
			provider.start("ws-test", { ...START, recoveryGiB: 3 }),
		).rejects.toMatchObject({
			message: expect.stringContaining("more than the 3GiB allowed"),
		});
	});

	test("a Docker volume put back after a failed reset is checked before the start", async () => {
		const state = fakeIncus();
		const { docker: _docker, ...rest } = state.devices;
		state.devices = rest;
		state.volumeUsedBy.set("ws-test-docker", [OTHER]);
		serveIncus(state);

		await expect(
			provider.start("ws-test", { ...START, dockerGiB: 20 }),
		).rejects.toMatchObject({ message: expect.stringContaining("ws-other") });
		expect(startedVolumes(state)).toHaveLength(0);
	});

	test("start refuses a device that points at another workspace's volume", async () => {
		const state = fakeIncus();
		state.devices.docker = disk("ws-other-docker", "/var/lib/docker");
		serveIncus(state);
		await expect(
			provider.start("ws-test", { ...START, dockerGiB: 20 }),
		).rejects.toMatchObject({
			message: expect.stringContaining("device docker is not as the profile sets it"),
		});
		expect(startedVolumes(state)).toHaveLength(0);
	});

	test("start refuses a volume that is missing from its pool", async () => {
		const state = fakeIncus();
		state.volumes.delete("ws-test-home");
		serveIncus(state);
		await expect(provider.start("ws-test", START)).rejects.toMatchObject({
			message: expect.stringContaining("ws-test-home does not exist in pool mypool"),
		});
	});

	test.each([
		["home", "ws-test-home", "sized 30GiB, more than the 25GiB allowed"],
		["Docker", "ws-test-docker", "sized 30GiB, more than the 20GiB allowed"],
		["recovery", "ws-test-recovery", "sized 30GiB, more than the 3GiB allowed"],
	])(
		"create refuses an existing %s volume larger than its quota before the instance",
		async (_kind, volume, reason) => {
			const state = fakeIncus();
			state.volumes.set(volume, "30GiB");
			serveIncus(state);
			await expect(provider.create("ws-test", SIZES)).rejects.toMatchObject({
				code: "OPERATION_FAILED",
				message: expect.stringContaining(
					`ws-test was not provisioned because volume ${volume} is ${reason}`,
				),
			});
			expect(state.instanceCreates).toHaveLength(0);
		},
	);

	test("create adopts an existing volume smaller than its quota, and refuses one with no size", async () => {
		const state = fakeIncus();
		state.volumes.set("ws-test-home", "10GiB");
		serveIncus(state);
		expect((await provider.create("ws-test", SIZES)).created).toBe(true);

		const unlimited = fakeIncus();
		unlimited.volumes.set("ws-test-home", "");
		serveIncus(unlimited);
		await expect(provider.create("ws-test", SIZES)).rejects.toMatchObject({
			message: expect.stringContaining(
				"volume ws-test-home has no readable size limit",
			),
		});
	});

	test("create refuses an existing volume attached to another instance", async () => {
		const state = fakeIncus();
		state.volumeUsedBy.set("ws-test-docker", [OTHER]);
		serveIncus(state);
		await expect(provider.create("ws-test", SIZES)).rejects.toMatchObject({
			message: expect.stringContaining("volume ws-test-docker is also in use by"),
		});
		expect(state.instanceCreates).toHaveLength(0);
	});

	test("create adopts a seeded Docker volume at its recorded size, and makes a fresh one without a check", async () => {
		const state = fakeIncus();
		state.volumes.set("ws-test-docker", "26GiB");
		state.volumeConfigs.set("ws-test-docker", { [SEED_SHARE_KEY]: "6" });
		serveIncus(state);
		expect((await provider.create("ws-test", SIZES)).created).toBe(true);

		const fresh = fakeIncus();
		fresh.volumes.clear();
		serveIncus(fresh);
		await provider.create("ws-test", SIZES);
		expect(fresh.createdVolumes).toHaveLength(3);
		expect(
			fresh.log.filter((l) =>
				l.startsWith("GET /1.0/storage-pools/mypool/volumes/custom/ws-test"),
			),
		).toEqual([]);
	});
});
