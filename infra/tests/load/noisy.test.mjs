// The noisy-neighbour phase's measurement and limits (SPEC.md 25.2), against
// fake targets on 127.0.0.1: no VM, no Caddy, no API.
// Usage: node --test infra/tests/load/noisy.test.mjs
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { after, before, test } from "node:test";
import { Metrics, sleep } from "./http.mjs";
import {
	Abuser,
	apiMemory,
	holdDownload,
	judge,
	LIMITS,
	PROBES,
	probe,
	slowClients,
	socketQueues,
} from "./noisy.mjs";

// ── A fake API ──────────────────────────────────────────────────────

const fake = {
	delayMs: {},
	status: {},
	seen: [],
	streams: 0,
	files: new Set(),
	refusePuts: 0,
};
const server = http.createServer(async (req, res) => {
	const route = `${req.method} ${req.url.split("?")[0].replace(/\/[0-9a-f-]{8,}/g, "/:id")}`;
	fake.seen.push(route);
	req.resume();
	await new Promise((resolve) => req.on("end", resolve));
	await sleep(fake.delayMs[route] ?? 0);
	const status = fake.status[route];
	if (status) {
		res.writeHead(status).end();
		return;
	}
	if (route === "GET /auth/login") {
		res.writeHead(302, { location: "/dex/auth" }).end();
	} else if (route === "GET /auth/me") {
		res.writeHead(req.headers.cookie ? 200 : 401).end("{}");
	} else if (
		route === "PUT /workspaces/:id/projects/:id/file" &&
		req.url.includes("noisy-upload")
	) {
		// The product's conditional write, behind a relay cap that is full at first.
		const path = new URL(req.url, "http://x").searchParams.get("path");
		const exists = fake.files.has(path);
		if (fake.refusePuts > 0) {
			fake.refusePuts -= 1;
			res.writeHead(429).end();
		} else if (req.headers["if-match"] === "*" && !exists) {
			res.writeHead(404).end();
		} else if (req.headers["if-none-match"] === "*" && exists) {
			res.writeHead(412).end();
		} else {
			fake.files.add(path);
			res.writeHead(200).end("{}");
		}
	} else if (route === "POST /workspaces/:id/terminals") {
		res.writeHead(201).end(JSON.stringify({ id: "t-1" }));
	} else if (
		["GET", "HEAD"].some((m) => route === `${m} /workspaces/:id/projects/:id/file`) &&
		req.url.includes("noisy-big.bin") &&
		!req.url.includes("download=1")
	) {
		// As the product does: an editor read of a file over 2 MiB is refused.
		res.writeHead(413).end();
	} else if (
		route === "GET /workspaces/:id/projects/:id/file" &&
		req.url.includes("noisy-big.bin")
	) {
		// A download far bigger than any socket buffer, written as fast as it drains.
		fake.streams += 1;
		res.writeHead(200);
		const chunk = Buffer.alloc(64 * 1024);
		const pump = () => {
			while (res.write(chunk));
		};
		res.on("drain", pump);
		res.on("close", () => {
			fake.streams -= 1;
		});
		pump();
	} else {
		res.writeHead(200).end("{}");
	}
});
let api;
before(async () => {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	api = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
	server.closeAllConnections();
	server.close();
});

/**
 * A socket that echoes terminal input, the way a shell shows what is typed.
 * cap refuses sockets past that many, as the per-workspace connection cap does.
 */
function fakeSocket({ refuse = false, cap = Infinity } = {}) {
	let opened = 0;
	return async () => {
		if (refuse || opened >= cap) throw new Error("socket error 429");
		opened += 1;
		const target = new EventTarget();
		target.sent = [];
		target.bufferedAmount = 0;
		target.send = (data) => {
			target.sent.push(data);
			const message = JSON.parse(data);
			if (message.type === "input") {
				const event = new Event("message");
				event.data = message.data;
				setTimeout(() => target.dispatchEvent(event), 1);
			}
		};
		target.closed = false;
		target.close = () => {
			target.closed = true;
		};
		fakeSocket.opened.push(target);
		return target;
	};
}
fakeSocket.opened = [];

const student = () => ({
	key: "01",
	api,
	cookie: "__Host-portikus_session=abc",
	id: "0123456789abcdef",
	projectId: "fedcba9876543210",
	projectSlug: "load-test",
});

// ── The three actions ───────────────────────────────────────────────

test("a probe times sign-in, a save and a terminal, and closes what it opened", async () => {
	fake.delayMs = { "GET /auth/me": 120 };
	fake.status = {};
	fake.seen = [];
	const metrics = new Metrics();
	await probe(student(), metrics, { openSocket: fakeSocket() });
	for (const name of PROBES) assert.equal(metrics.summary(name).count, 1, name);
	assert.ok(
		metrics.summary("noisy sign-in").max >= 120,
		"sign-in includes the session check",
	);
	assert.equal(metrics.failures.size, 0, metrics.errors.join("\n"));
	assert.ok(fake.seen.includes("GET /auth/login"), "sign-in starts at /auth/login");
	assert.ok(fake.seen.includes("PUT /workspaces/:id/projects/:id/file"));
	assert.ok(
		fake.seen.includes("DELETE /workspaces/:id/terminals/t-1"),
		"the probe's terminal is removed",
	);
	assert.ok(fakeSocket.opened.at(-1).closed, "the terminal socket is closed");
});

test("a refused action is a failure, not a sample, and the other actions still run", async () => {
	fake.delayMs = {};
	fake.status = { "PUT /workspaces/:id/projects/:id/file": 503 };
	const metrics = new Metrics();
	await probe(student(), metrics, { openSocket: fakeSocket() });
	assert.equal(metrics.summary("noisy save").count, 0);
	assert.equal(metrics.failed("noisy save"), 1);
	assert.equal(metrics.summary("noisy terminal").count, 1);
	assert.match(metrics.errors[0], /noisy save: 01 .*503/);
});

test("a sign-in start that does not redirect fails", async () => {
	fake.status = { "GET /auth/login": 429 };
	const metrics = new Metrics();
	await probe(student(), metrics, { openSocket: fakeSocket() });
	assert.equal(metrics.failed("noisy sign-in"), 1);
	fake.status = {};
});

test("a terminal that never echoes fails within the action timeout", async () => {
	const silent = async () => {
		const target = new EventTarget();
		target.send = () => {};
		target.close = () => {};
		return target;
	};
	const metrics = new Metrics();
	await probe(student(), metrics, { openSocket: silent, timeoutMs: 200 });
	assert.equal(metrics.failed("noisy terminal"), 1);
});

// ── Slow anonymous connections ──────────────────────────────────────

test("slow clients hold connections open with headers that never end, and replace what the server cuts", async () => {
	const received = [];
	const edge = net.createServer((socket) => {
		let text = "";
		socket.on("data", (chunk) => {
			text += chunk;
		});
		// Like Caddy's read_header timeout: cut a request whose headers never end.
		setTimeout(() => {
			received.push(text);
			socket.destroy();
		}, 150);
	});
	await new Promise((resolve) => edge.listen(0, "127.0.0.1", resolve));
	const burst = slowClients({
		url: `http://127.0.0.1:${edge.address().port}/`,
		count: 5,
		lineEveryMs: 40,
		reopenMs: 10,
	});
	await sleep(500);
	await burst.stop();
	edge.close();
	assert.ok(
		burst.stats.opened > 5,
		`cut connections are replaced (${burst.stats.opened})`,
	);
	assert.ok(burst.stats.closedByServer >= 5);
	assert.ok(burst.stats.longestMs >= 150 && burst.stats.longestMs < 1000);
	assert.ok(received.length >= 5);
	for (const text of received) {
		assert.match(text, /^GET \/ HTTP\/1\.1\r\nHost: /);
		assert.ok(!text.includes("\r\n\r\n"), "the headers never end");
	}
	assert.equal(burst.stats.open, 0, "stop closes every connection");
});

test("a refused slow connection is counted as failed, not opened", async () => {
	const closed = net.createServer();
	await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
	const port = closed.address().port;
	await new Promise((resolve) => closed.close(resolve));
	const burst = slowClients({
		url: `http://127.0.0.1:${port}/`,
		count: 2,
		reopenMs: 20,
	});
	await sleep(150);
	await burst.stop();
	assert.equal(burst.stats.opened, 0);
	assert.ok(burst.stats.failed >= 2);
});

// ── A download held open ────────────────────────────────────────────

test("a held download reads one chunk, then holds the connection without reading", async () => {
	const url = `${api}/workspaces/0123456789abcdef/projects/fedcba9876543210/file?path=noisy-big.bin&download=1`;
	const held = await holdDownload(url, {});
	await sleep(100);
	assert.equal(fake.streams, 1, "the server still has the download open");
	assert.ok(
		held.received() < 8 * 1024 * 1024,
		`it stopped reading (${held.received()} bytes)`,
	);
	held.close();
	await sleep(50);
	assert.equal(fake.streams, 0);
});

test("a refused download rejects", async () => {
	fake.status = { "GET /refused": 503 };
	await assert.rejects(holdDownload(`${api}/refused`, {}), /status 503/);
	fake.status = {};
});

// ── The abusive workspace ───────────────────────────────────────────

test("the abuser floods every kind of input and stops all of it", async () => {
	fake.status = {};
	fake.seen = [];
	fakeSocket.opened = [];
	const terminal = await fakeSocket()();
	const abuser = new Abuser(
		{ ...student(), terminal },
		{
			openSocket: fakeSocket(),
			bigBytes: 1024,
			terminals: 3,
			socketsPerTerminal: 2,
			presenceSockets: 2,
			downloads: 2,
			readyTimeoutMs: 2000,
		},
	);
	await abuser.start();
	await sleep(300);
	await abuser.stop();
	await sleep(100);
	const s = abuser.stats;
	assert.ok(s.socketsOpened >= 3 * 2 + 2, `sockets ${s.socketsOpened}`);
	assert.ok(
		s.messagesSent > 0 && s.bigWrites > 0 && s.specialReads > 0 && s.listings > 0,
	);
	assert.equal(s.downloadsHeld, 2);
	assert.equal(fake.streams, 0, "stop ends the held downloads");
	assert.ok(
		fakeSocket.opened.every((socket) => socket.closed || socket === terminal),
		"stop closes the flood sockets",
	);
	const typed = terminal.sent.map((m) => JSON.parse(m).data).join("");
	assert.match(
		typed,
		/base64 -d >~\/portikus-noisy\.sh/,
		"the disk and file script is written",
	);
	assert.match(typed, /pkill -f portikus-noisy/, "and stopped");
	const before = fake.seen.length;
	await sleep(100);
	assert.equal(fake.seen.length, before, "no request after stop");
});

test("refused sockets and writes are counted, not fatal", async () => {
	fake.status = { "PUT /workspaces/:id/projects/:id/file": 429 };
	const terminal = await fakeSocket()();
	const abuser = new Abuser(
		{ ...student(), terminal },
		{
			openSocket: fakeSocket({ refuse: true }),
			bigBytes: 1024,
			terminals: 2,
			socketsPerTerminal: 1,
			presenceSockets: 1,
			downloads: 1,
			readyTimeoutMs: 2000,
		},
	);
	await abuser.start();
	await sleep(100);
	await abuser.stop();
	assert.equal(abuser.stats.socketsOpened, 0);
	assert.ok(abuser.stats.socketsRefused >= 3);
	assert.ok(abuser.stats.writesRefused > 0);
	assert.equal(abuser.stats.bigWrites, 0);
	assert.ok(abuser.stats.statuses["429"] > 0);
	fake.status = {};
});

test("a write refused before its file exists still creates the file later", async () => {
	fake.status = {};
	fake.files = new Set();
	fake.refusePuts = 4;
	const terminal = await fakeSocket()();
	const abuser = new Abuser(
		{ ...student(), terminal },
		{
			openSocket: fakeSocket(),
			bigBytes: 1024,
			terminals: 0,
			presenceSockets: 0,
			downloads: 0,
		},
	);
	await abuser.start();
	await sleep(1000);
	await abuser.stop();
	assert.ok(abuser.stats.statuses["429"] >= 4, "the first writes were refused");
	assert.ok(
		abuser.stats.bigWrites > 0,
		`writes landed: ${JSON.stringify(abuser.stats)}`,
	);
	assert.equal(
		abuser.stats.statuses["404"],
		undefined,
		"no overwrite of a missing file",
	);
});

test("under the shared socket cap, the output floods and the messages still get sockets", async () => {
	fake.status = {};
	fakeSocket.opened = [];
	const terminal = await fakeSocket()();
	const abuser = new Abuser(
		{ ...student(), terminal },
		{
			openSocket: fakeSocket({ cap: 6 }),
			bigBytes: 1024,
			terminals: 5,
			socketsPerTerminal: 3,
			presenceSockets: 2,
			downloads: 0,
		},
	);
	await abuser.start();
	await sleep(100);
	await abuser.stop();
	const floods = fakeSocket.opened.filter((socket) =>
		socket.sent.some((m) => JSON.parse(m).data?.includes("/dev/urandom")),
	);
	assert.equal(floods.length, 4, "four terminals run the output flood");
	assert.ok(abuser.stats.messagesSent > 0, "the presence sockets carry messages");
	assert.equal(abuser.stats.socketsOpened, 6);
	assert.ok(abuser.stats.socketsRefused > 0, "the cap refused the rest");
});

// ── Reading the API's memory and queues ─────────────────────────────

test("the API's memory comes from its cgroup", () => {
	const files = {
		"/cg/memory.current": "314572800\n",
		"/cg/memory.max": "1073741824\n",
		"/cg/memory.events": "low 0\nhigh 0\nmax 3\noom 1\noom_kill 1\noom_group_kill 0\n",
	};
	const read = (path) => files[path] ?? null;
	assert.deepEqual(apiMemory("/cg", read), {
		memory: 314572800,
		memoryMax: 1073741824,
		oomKills: 1,
	});
	files["/cg/memory.max"] = "max\n";
	assert.equal(apiMemory("/cg", read).memoryMax, null, "no limit is no figure");
	assert.deepEqual(apiMemory("/missing", read), {
		memory: null,
		memoryMax: null,
		oomKills: null,
	});
});

test("the API's queues come from ss: the accept queue, its backlog and the bytes waiting", () => {
	const listen = "LISTEN 3      511      127.0.0.1:3000      0.0.0.0:*\n";
	const conns = [
		"ESTAB 0      0          127.0.0.1:3000  127.0.0.1:51000",
		"ESTAB 1024   2048       127.0.0.1:3000  127.0.0.1:51002",
		"ESTAB 0      65536      [::1]:3000      [::1]:51004",
	].join("\n");
	assert.deepEqual(socketQueues(listen, conns), {
		acceptQueue: 3,
		backlog: 511,
		queuedBytes: 1024 + 2048 + 65536,
	});
	assert.deepEqual(socketQueues("", ""), {
		acceptQueue: null,
		backlog: null,
		queuedBytes: 0,
	});
});

// ── The pass and fail limits ────────────────────────────────────────

const MIB = 1048576;
function healthy() {
	const metrics = new Metrics();
	for (const name of PROBES)
		for (const ms of [800, 1200, 4999]) metrics.record(name, ms);
	const sample = {
		memory: 300 * MIB,
		memoryMax: 1024 * MIB,
		oomKills: 0,
		acceptQueue: 0,
		backlog: 511,
		queuedBytes: 4096,
	};
	return {
		metrics,
		samples: [sample, { ...sample, memory: 700 * MIB, acceptQueue: 12 }, sample],
		drained: { ...sample, queuedBytes: 0 },
		abuse: {
			socketsOpened: 40,
			messagesSent: 9000,
			bigWrites: 30,
			specialReads: 50,
			listings: 20,
			downloadsHeld: 4,
		},
		slow: { opened: 400 },
	};
}
const failing = (checks) => checks.filter((c) => !c.ok).map((c) => c.name);

test("a run inside every limit passes every check", () => {
	const checks = judge(healthy());
	assert.deepEqual(failing(checks), []);
	assert.deepEqual(
		checks.slice(0, 3).map((c) => [c.name, c.stat, c.limit, c.value]),
		PROBES.map((name) => [name, "max", LIMITS.actionMs, 4999]),
	);
});

test("one action over 5 seconds fails that action", () => {
	const run = healthy();
	run.metrics.record("noisy terminal", 5001);
	assert.deepEqual(failing(judge(run)), ["noisy terminal"]);
});

test("one failed action fails it, however fast the rest", () => {
	const run = healthy();
	run.metrics.fail("noisy save", "01 status 503");
	assert.deepEqual(failing(judge(run)), ["noisy save"]);
});

test("an action never measured fails", () => {
	const run = healthy();
	run.metrics = new Metrics();
	assert.deepEqual(failing(judge(run)), PROBES);
});

test("API memory above three quarters of its limit, or unreadable, fails", () => {
	const run = healthy();
	run.samples[1].memory = 769 * MIB;
	assert.deepEqual(failing(judge(run)), ["noisy: API memory, highest (MiB)"]);
	const unread = healthy();
	unread.samples[2].memory = null;
	assert.deepEqual(failing(judge(unread)), ["noisy: API memory, highest (MiB)"]);
	const unlimited = healthy();
	for (const s of unlimited.samples) s.memoryMax = null;
	assert.deepEqual(failing(judge(unlimited)), ["noisy: API memory, highest (MiB)"]);
});

test("an out-of-memory kill in the API fails", () => {
	const run = healthy();
	run.drained.oomKills = 1;
	assert.deepEqual(failing(judge(run)), ["noisy: API out-of-memory kills"]);
});

test("a full accept queue in any sample fails, and so does an unread one", () => {
	const run = healthy();
	run.samples[1].acceptQueue = 511;
	assert.deepEqual(failing(judge(run)), ["noisy: API accept queue full (samples)"]);
	const unread = healthy();
	unread.samples[0].acceptQueue = null;
	assert.deepEqual(failing(judge(unread)), ["noisy: API accept queue full (samples)"]);
});

test("bytes still queued on the API's sockets after the drain fail", () => {
	const run = healthy();
	run.drained.queuedBytes = LIMITS.drainedQueueBytes + 1;
	assert.deepEqual(failing(judge(run)), [
		"noisy: API socket bytes queued after the drain",
	]);
});

test("a phase whose abuse did not happen fails, so it cannot pass by doing nothing", () => {
	for (const kind of [
		"socketsOpened",
		"messagesSent",
		"bigWrites",
		"specialReads",
		"listings",
		"downloadsHeld",
	]) {
		const run = healthy();
		run.abuse[kind] = 0;
		assert.deepEqual(failing(judge(run)), ["noisy: the abuse took place"], kind);
	}
	const run = healthy();
	run.slow.opened = 0;
	assert.deepEqual(failing(judge(run)), ["noisy: the abuse took place"]);
});
