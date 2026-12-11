// The noisy-neighbour phase (SPEC.md 25.2, 19.3): one workspace floods its
// own sockets, files, disk and messages within its quotas, a burst of slow
// anonymous connections holds the edge, and the other students time three
// actions. Pass: each action within 5 seconds, and the API's memory and
// queues stay bounded.
import net from "node:net";
import tls from "node:tls";
import {
	openSocket as defaultOpenSocket,
	loopback,
	request,
	sleep,
	waitFor,
} from "./http.mjs";

export const LIMITS = {
	// SPEC.md 25.2: sign in, save a file, open a terminal, each within 5 s.
	actionMs: 5000,
	// MemoryMax is a cliff the kernel enforces with a kill; a quarter below it
	// is the margin that still counts as bounded.
	apiMemoryShare: 0.75,
	// Once the abuse stops, what waits in the API's sockets must drain.
	drainedQueueBytes: 1048576,
};
export const PROBES = ["noisy sign-in", "noisy save", "noisy terminal"];

const SESSION = (student) => ({ cookie: student.cookie });
const wss = (api) => api.replace(/^http/, "ws");

async function timed(metrics, name, key, fn) {
	const started = performance.now();
	try {
		await fn();
		metrics.record(name, performance.now() - started);
	} catch (error) {
		metrics.fail(name, `${key} ${error.message}`);
	}
}

function expectStatus(what, res, wanted) {
	if (!wanted.includes(res.status)) throw new Error(`${what}: status ${res.status}`);
	return res;
}

function echoed(socket, token, timeoutMs) {
	return new Promise((resolve, reject) => {
		let seen = "";
		const timer = setTimeout(() => {
			socket.removeEventListener("message", listen);
			reject(new Error(`no echo within ${timeoutMs} ms`));
		}, timeoutMs);
		function listen(event) {
			const data = event.data;
			seen = (
				seen + (typeof data === "string" ? data : Buffer.from(data).toString("utf8"))
			).slice(-4096);
			if (!seen.includes(token)) return;
			clearTimeout(timer);
			socket.removeEventListener("message", listen);
			resolve();
		}
		socket.addEventListener("message", listen);
	});
}

let probeCount = 0;

/**
 * The three actions of an unaffected student. Sign-in is the platform's part
 * of it: the start, which writes the login state and redirects to the
 * identity provider, then the first call made with the session.
 */
export async function probe(
	student,
	metrics,
	{ openSocket = defaultOpenSocket, timeoutMs = 15000 } = {},
) {
	probeCount += 1;
	const n = probeCount;
	const session = SESSION(student);
	const write = { ...session, origin: student.api };

	await timed(metrics, "noisy sign-in", student.key, async () => {
		expectStatus(
			"sign-in start",
			await request(`${student.api}/auth/login`, { timeoutMs }),
			[302],
		);
		expectStatus(
			"session",
			await request(`${student.api}/auth/me`, { headers: session, timeoutMs }),
			[200],
		);
	});

	await timed(metrics, "noisy save", student.key, async () => {
		const res = await request(
			`${student.api}/workspaces/${student.id}/projects/${student.projectId}/file?path=noisy-probe-${student.key}-${n}.txt`,
			{
				method: "PUT",
				headers: { ...write, "content-type": "text/plain", "if-none-match": "*" },
				body: `probe ${n}\n`,
				timeoutMs,
			},
		);
		expectStatus("save", res, [200, 201]);
	});

	let terminalId = null;
	let socket = null;
	await timed(metrics, "noisy terminal", student.key, async () => {
		const res = await request(`${student.api}/workspaces/${student.id}/terminals`, {
			method: "POST",
			headers: { ...write, "content-type": "application/json" },
			body: "{}",
			timeoutMs,
		});
		terminalId = JSON.parse(expectStatus("terminal", res, [201]).body).id;
		socket = await openSocket(
			`${wss(student.api)}/workspaces/${student.id}/terminals/${terminalId}/ws`,
			write,
		);
		const token = `#probe${student.key}x${n}q`;
		const seen = echoed(socket, token, timeoutMs);
		socket.send(JSON.stringify({ type: "input", data: token }));
		await seen;
	});
	socket?.close();
	if (terminalId) {
		await request(`${student.api}/workspaces/${student.id}/terminals/${terminalId}`, {
			method: "DELETE",
			headers: write,
			timeoutMs,
		}).catch(() => {});
	}
}

/**
 * Anonymous connections that send a request line and one header at a time,
 * never ending the headers. Each one the server cuts is replaced, so the
 * burst holds its size for the whole phase.
 */
export function slowClients({ url, count, lineEveryMs = 5000, reopenMs = 1000 }) {
	const target = new URL(url);
	const secure = target.protocol === "https:";
	const port = Number(target.port || (secure ? 443 : 80));
	const stats = { opened: 0, failed: 0, closedByServer: 0, longestMs: 0, open: 0 };
	const sockets = new Set();
	let stopping = false;

	function openOne() {
		if (stopping) return;
		const socket = secure
			? tls.connect({ host: "127.0.0.1", port, servername: target.hostname })
			: net.connect({ host: "127.0.0.1", port });
		sockets.add(socket);
		let openedAt = null;
		let timer = null;
		let lines = 0;
		socket.once(secure ? "secureConnect" : "connect", () => {
			openedAt = Date.now();
			stats.opened += 1;
			stats.open += 1;
			socket.write(`GET / HTTP/1.1\r\nHost: ${target.host}\r\n`);
			timer = setInterval(() => {
				lines += 1;
				socket.write(`X-Slow-${lines}: 1\r\n`);
			}, lineEveryMs);
		});
		socket.on("data", () => {});
		socket.on("error", () => {});
		socket.on("close", () => {
			clearInterval(timer);
			sockets.delete(socket);
			if (openedAt === null) stats.failed += 1;
			else {
				stats.open -= 1;
				if (!stopping) {
					stats.closedByServer += 1;
					stats.longestMs = Math.max(stats.longestMs, Date.now() - openedAt);
				}
			}
			if (!stopping) setTimeout(openOne, reopenMs);
		});
	}

	for (let i = 0; i < count; i++) openOne();
	return {
		stats,
		/** Resolves once every connection is closed. */
		stop() {
			stopping = true;
			const closing = [...sockets].map(
				(socket) =>
					new Promise((resolve) => {
						socket.once("close", resolve);
						socket.destroy();
					}),
			);
			return Promise.all(closing);
		},
	};
}

/**
 * The status of a GET, reading at most capBytes of the body, so a read of an
 * endless or huge file costs the driver nothing.
 */
export function readSome(url, headers, { capBytes = 1048576, timeoutMs = 30000 } = {}) {
	const { module, options } = loopback(url, { headers, timeoutMs });
	return new Promise((resolve, reject) => {
		const req = module.request({ ...options, agent: false }, (res) => {
			let received = 0;
			const done = () => {
				req.destroy();
				resolve(res.statusCode);
			};
			res.on("data", (chunk) => {
				received += chunk.length;
				if (received >= capBytes) done();
			});
			res.on("end", done);
			res.on("error", done);
		});
		req.on("timeout", () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
		req.on("error", reject);
		req.end();
	});
}

/**
 * A download that reads its first chunk and then stops reading, so the server
 * holds a stream for a client that is not taking it.
 */
export function holdDownload(url, headers) {
	const { module, options } = loopback(url, { headers, timeoutMs: 0 });
	return new Promise((resolve, reject) => {
		let received = 0;
		const req = module.request({ ...options, agent: false }, (res) => {
			if (res.statusCode !== 200) {
				res.resume();
				reject(new Error(`download: status ${res.statusCode}`));
				return;
			}
			res.on("error", () => {});
			res.once("data", (chunk) => {
				received += chunk.length;
				res.pause();
				resolve({ received: () => received, close: () => req.destroy(), closed: res });
			});
		});
		req.on("error", reject);
		req.end();
	});
}

// Run in the abusive workspace's terminal, in the background: special files,
// a sparse file far bigger than any read should take, many small files, and
// a disk writer that overwrites one gigabyte in place so the thin pool does
// not grow.
const SCRIPT = `set -u
mkfifo noisy-fifo 2>/dev/null
ln -sfn /dev/zero noisy-zero
ln -sfn /proc/self/mem noisy-mem
truncate -s 20G noisy-sparse.bin
mkdir -p noisy-many && (cd noisy-many && seq -f 'f%.0f' 1 50000 | xargs touch)
dd if=/dev/zero of=noisy-big.bin bs=1M count=1024 status=none
while :; do dd if=/dev/zero of=noisy-heavy.bin bs=1M count=1024 conv=notrunc,fsync status=none; done
`;
const SPECIAL = [
	"noisy-fifo",
	"noisy-zero",
	"noisy-mem",
	"noisy-sparse.bin",
	"noisy-big.bin",
];
// A plain file read is the editor's, capped at 2 MiB and refused with 413 for
// anything bigger; only a download streams the gigabyte (SPEC.md 11.6).
const BIG_DOWNLOAD = "file?path=noisy-big.bin&download=1";
const FLOODS = 4;
const OUTPUT_FLOOD = "while :; do head -c 1000000 /dev/urandom | base64; done\r";
const BUFFER_CAP = 1048576;

/** The abusive workspace: a set-up Student turned against its own quotas. */
export class Abuser {
	constructor(student, options = {}) {
		this.student = student;
		this.openSocket = options.openSocket ?? defaultOpenSocket;
		this.bigBytes = options.bigBytes ?? 40 * 1048576;
		this.terminals = options.terminals ?? 19;
		this.socketsPerTerminal = options.socketsPerTerminal ?? 3;
		this.presenceSockets = options.presenceSockets ?? 20;
		this.downloads = options.downloads ?? 4;
		this.readyTimeoutMs = options.readyTimeoutMs ?? 180000;
		this.stats = {
			socketsOpened: 0,
			socketsRefused: 0,
			messagesSent: 0,
			bigWrites: 0,
			writesRefused: 0,
			specialReads: 0,
			listings: 0,
			downloadsHeld: 0,
			statuses: {},
		};
		this.sockets = [];
		this.terminalSockets = [];
		this.held = [];
		this.loops = [];
		this.stopping = false;
	}

	url(path) {
		const s = this.student;
		return `${s.api}/workspaces/${s.id}/projects/${s.projectId}/${path}`;
	}

	headers(extra = {}) {
		return { cookie: this.student.cookie, origin: this.student.api, ...extra };
	}

	count(status) {
		this.stats.statuses[status] = (this.stats.statuses[status] ?? 0) + 1;
	}

	type(data) {
		this.student.terminal.send(JSON.stringify({ type: "input", data }));
	}

	async socket(url) {
		try {
			const socket = await this.openSocket(url, this.headers());
			this.sockets.push(socket);
			this.stats.socketsOpened += 1;
			return socket;
		} catch {
			this.stats.socketsRefused += 1;
			return null;
		}
	}

	async start() {
		const s = this.student;
		const script = Buffer.from(SCRIPT).toString("base64");
		this.type(
			`cd ~/projects/${s.projectSlug} && echo ${script} | base64 -d >~/portikus-noisy.sh && (setsid nohup bash ~/portikus-noisy.sh >/dev/null 2>&1 &); clear\r`,
		);
		await waitFor(
			"the abusive workspace's big file",
			async () =>
				(
					await request(this.url(BIG_DOWNLOAD), {
						method: "HEAD",
						headers: this.headers(),
					})
				).status === 200,
			{ everyMs: 2000, timeoutMs: this.readyTimeoutMs },
		);

		// Sockets: every terminal it may have, several sockets on each, and
		// presence sockets on top; the API's caps refuse the rest. Terminal and
		// presence sockets share one per-workspace cap, so the output floods open
		// first and the presence sockets next, or the cap would leave the floods
		// or the messages with no socket at all.
		const ids = [];
		for (let i = 0; i < this.terminals; i++) {
			try {
				const res = await request(`${s.api}/workspaces/${s.id}/terminals`, {
					method: "POST",
					headers: this.headers({ "content-type": "application/json" }),
					body: "{}",
				});
				this.count(res.status);
				if (res.status === 201) ids.push(JSON.parse(res.body).id);
				else this.stats.socketsRefused += 1;
			} catch {
				this.stats.socketsRefused += 1;
			}
		}
		const terminalSocket = async (id) => {
			const socket = await this.socket(
				`${wss(s.api)}/workspaces/${s.id}/terminals/${id}/ws`,
			);
			if (socket) this.terminalSockets.push(socket);
			return socket;
		};
		const floods = ids.slice(0, FLOODS);
		for (const id of floods) {
			const socket = await terminalSocket(id);
			socket?.send(JSON.stringify({ type: "input", data: OUTPUT_FLOOD }));
		}
		const presence = [];
		for (let i = 0; i < this.presenceSockets; i++) {
			const socket = await this.socket(`${wss(s.api)}/workspaces/${s.id}/ws`);
			if (socket) presence.push(socket);
		}
		for (const id of ids) {
			const opened = floods.includes(id) ? 1 : 0;
			for (let j = opened; j < this.socketsPerTerminal; j++) await terminalSocket(id);
		}

		for (let i = 0; i < this.downloads; i++) await this.holdOne();
		this.loops.push(this.messages(presence), this.writes(), this.reads());
	}

	async holdOne() {
		try {
			const held = await holdDownload(this.url(BIG_DOWNLOAD), this.headers());
			this.held.push(held);
			this.stats.downloadsHeld += 1;
		} catch (error) {
			this.count(error.message.replace(/^download: status /, ""));
		}
	}

	// Heartbeats as fast as each socket's buffer takes them.
	async messages(sockets) {
		const heartbeat = JSON.stringify({ type: "heartbeat" });
		while (!this.stopping) {
			for (const socket of sockets) {
				if (socket.readyState > 1 || (socket.bufferedAmount ?? 0) > BUFFER_CAP)
					continue;
				try {
					socket.send(heartbeat);
					this.stats.messagesSent += 1;
				} catch {}
			}
			await sleep(5);
		}
	}

	// Uploads just under the cap, over four files, so the disk use is bounded.
	async writes() {
		const body = Buffer.alloc(this.bigBytes, 120);
		// A write refused before its file exists leaves nothing to overwrite, so
		// each slot creates until one of its writes lands.
		const created = new Set();
		let i = 0;
		while (!this.stopping) {
			const slot = i % 4;
			const precondition = created.has(slot)
				? { "if-match": "*" }
				: { "if-none-match": "*" };
			i += 1;
			try {
				const res = await request(this.url(`file?path=noisy-upload-${slot}.bin`), {
					method: "PUT",
					headers: this.headers({
						"content-type": "application/octet-stream",
						...precondition,
					}),
					body,
					timeoutMs: 60000,
				});
				this.count(res.status);
				if (res.status === 200 || res.status === 201 || res.status === 412)
					created.add(slot);
				if (res.status === 200 || res.status === 201) this.stats.bigWrites += 1;
				else {
					this.stats.writesRefused += 1;
					await sleep(100);
				}
			} catch {
				this.count("error");
				await sleep(100);
			}
		}
	}

	// Reads of the special and huge files, and listings of the many files.
	async reads() {
		let i = 0;
		while (!this.stopping) {
			const name = SPECIAL[i % SPECIAL.length];
			const listing = i % 3 === 0;
			i += 1;
			try {
				this.count(
					await readSome(
						this.url(listing ? "tree?path=noisy-many" : `file?path=${name}`),
						this.headers(),
					),
				);
			} catch {
				this.count("error");
			}
			if (listing) this.stats.listings += 1;
			else this.stats.specialReads += 1;
		}
	}

	async stop() {
		this.stopping = true;
		await Promise.all(this.loops);
		for (const socket of this.terminalSockets) {
			try {
				socket.send(JSON.stringify({ type: "input", data: "\u0003" }));
			} catch {}
		}
		for (const socket of this.sockets) socket.close();
		for (const held of this.held) held.close();
		this.type("\u0003pkill -f portikus-noisy; pkill -f noisy-heavy.bin; clear\r");
	}
}

// ── Measuring the API ───────────────────────────────────────────────

const number = (text) => (text !== null && /^\d+\s*$/.test(text) ? Number(text) : null);

/** The API's memory, its limit and its out-of-memory kills, from its cgroup. */
export function apiMemory(dir, readText) {
	const events = readText(`${dir}/memory.events`);
	const kills = events?.match(/^oom_kill (\d+)/m);
	return {
		memory: number(readText(`${dir}/memory.current`)),
		memoryMax: number(readText(`${dir}/memory.max`)),
		oomKills: kills ? Number(kills[1]) : null,
	};
}

/**
 * From `ss -Hltn` and `ss -Htn` on the API's port: the listening socket's
 * accept queue (Recv-Q) and backlog (Send-Q), and the bytes waiting on its
 * connections.
 */
export function socketQueues(listenText, connText) {
	const rows = (text) =>
		text
			.split("\n")
			.map((line) => line.trim().split(/\s+/))
			.filter((cols) => cols.length >= 3 && /^\d+$/.test(cols[1]));
	const listen = rows(listenText)[0];
	return {
		acceptQueue: listen ? Number(listen[1]) : null,
		backlog: listen ? Number(listen[2]) : null,
		queuedBytes: rows(connText).reduce(
			(sum, cols) => sum + Number(cols[1]) + Number(cols[2]),
			0,
		),
	};
}

// ── The pass and fail limits ────────────────────────────────────────

const MIB = 1048576;

/**
 * The phase's checks. samples are taken through the phase, the first before
 * the abuse starts; drained is one taken after the abuse stopped and the
 * drain time passed. Anything unreadable fails, never passes.
 */
export function judge({ metrics, samples, drained, abuse, slow }) {
	const checks = PROBES.map((name) => {
		const s = metrics.summary(name);
		return {
			name,
			stat: "max",
			limit: LIMITS.actionMs,
			value: s.max,
			ok: s.count > 0 && s.failed === 0 && s.max <= LIMITS.actionMs,
		};
	});

	const all = [...samples, drained];
	const memoryMax = Math.min(...all.map((s) => s.memoryMax ?? 0));
	const memoryLimit = Math.floor((memoryMax * LIMITS.apiMemoryShare) / MIB);
	const readable = all.every((s) => s.memory !== null);
	const highest = readable
		? Math.round(Math.max(...all.map((s) => s.memory)) / MIB)
		: null;
	checks.push({
		name: "noisy: API memory, highest (MiB)",
		stat: "max",
		limit: memoryLimit,
		value: highest,
		ok: memoryMax > 0 && highest !== null && highest <= memoryLimit,
	});

	const kills =
		samples[0].oomKills === null || drained.oomKills === null
			? null
			: drained.oomKills - samples[0].oomKills;
	checks.push({
		name: "noisy: API out-of-memory kills",
		stat: "count",
		limit: 0,
		value: kills,
		ok: kills === 0,
	});

	const full = all.filter(
		(s) => s.acceptQueue === null || s.backlog === null || s.acceptQueue >= s.backlog,
	).length;
	checks.push({
		name: "noisy: API accept queue full (samples)",
		stat: "count",
		limit: 0,
		value: full,
		ok: full === 0,
	});

	checks.push({
		name: "noisy: API socket bytes queued after the drain",
		stat: "bytes",
		limit: LIMITS.drainedQueueBytes,
		value: drained.queuedBytes,
		ok: drained.queuedBytes <= LIMITS.drainedQueueBytes,
	});

	const kinds = [
		abuse.socketsOpened,
		abuse.messagesSent,
		abuse.bigWrites,
		abuse.specialReads,
		abuse.listings,
		abuse.downloadsHeld,
		slow.opened,
	];
	const active = kinds.filter((n) => n > 0).length;
	checks.push({
		name: "noisy: the abuse took place",
		stat: "kinds",
		limit: kinds.length,
		value: active,
		ok: active === kinds.length,
	});
	return checks;
}
