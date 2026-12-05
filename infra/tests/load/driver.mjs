// The load test driver (SPEC.md 25.1 and 25.2). It runs on the VM, reads its
// configuration as JSON on standard input (the session tokens are in it, so
// never on the command line), and writes the results as JSON to a file.
//
// Phases: provision N workspaces; start them within the ramp; hold steady
// activity; then the noisy-neighbour phase, where the last student's
// workspace turns abusive (noisy.mjs); report. Cleanup belongs to
// load-test.sh, which recorded the users.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { Metrics, request, sleep } from "./http.mjs";
import {
	Abuser,
	apiMemory,
	judge,
	probe,
	slowClients,
	socketQueues,
} from "./noisy.mjs";
import { Student } from "./student.mjs";

const config = JSON.parse(fs.readFileSync(0, "utf8"));
const metrics = new Metrics();
const stopped = () => fs.existsSync(config.stopFile);
const log = (line) =>
	console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

// SPEC.md section 25.1, in milliseconds.
const CRITERIA = [
	{ name: "start", stat: "p95", limit: 10000 },
	{ name: "echo", stat: "p95", limit: 150 },
	{ name: "file-event", stat: "p95", limit: 1000 },
	{ name: "git-refresh", stat: "p95", limit: 2000 },
	{ name: "health", stat: "max", limit: 2000 },
	{ name: "completion python", stat: "p95", limit: 1000 },
	{ name: "completion typescript", stat: "p95", limit: 1000 },
];
// SPEC.md section 25.1: with code help on, this much of the VM stays free.
const MIN_AVAILABLE_MIB = 2048;

// ── Resource sampling, from /proc and the cgroup tree ───────────────

const SERVICES = {
	api: "system.slice/portikus-api.service",
	worker: "system.slice/portikus-worker.service",
	controller: "system.slice/portikus-controller.service",
	caddy: "system.slice/caddy.service",
	postgres: "system.slice/system-postgresql.slice",
	incus: "system.slice/incus.service",
};

const readText = (path) => {
	try {
		return fs.readFileSync(path, "utf8");
	} catch {
		return null;
	}
};
const field = (text, name) => {
	const match = text?.match(new RegExp(`^${name}\\s+(\\d+)`, "m"));
	return match ? Number(match[1]) : null;
};

function cgroupSample(dir) {
	const base = `/sys/fs/cgroup/${dir}`;
	const current = readText(`${base}/memory.current`);
	if (current === null) return null;
	return {
		memory: Number(current),
		anon: field(readText(`${base}/memory.stat`), "anon"),
		cpuUsec: field(readText(`${base}/cpu.stat`), "usage_usec"),
	};
}

// The language servers' processes, by their command lines as the agent's
// server table starts them.
const SERVER_COMMANDS = {
	python: (cmd) => cmd.includes("langserver.index.js"),
	typescript: (cmd) => cmd.includes("typescript-linux-x64") && cmd.includes("\0--lsp"),
	ruff: (cmd) => cmd.includes("/bin/ruff\0server"),
};

function cgroupPids(dir) {
	const pids = (readText(`${dir}/cgroup.procs`) ?? "").split("\n").filter(Boolean);
	let entries = [];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return pids;
	}
	for (const entry of entries)
		if (entry.isDirectory()) pids.push(...cgroupPids(`${dir}/${entry.name}`));
	return pids;
}

/** Resident bytes of each language server in a workspace, 0 when not running. */
function serverMemory(instance) {
	const totals = Object.fromEntries(Object.keys(SERVER_COMMANDS).map((id) => [id, 0]));
	for (const pid of cgroupPids(`/sys/fs/cgroup/lxc.payload.portikus_${instance}`)) {
		const cmd = readText(`/proc/${pid}/cmdline`);
		if (!cmd) continue;
		const id = Object.keys(SERVER_COMMANDS).find((key) => SERVER_COMMANDS[key](cmd));
		if (id)
			totals[id] += (field(readText(`/proc/${pid}/status`), "VmRSS:") ?? 0) * 1024;
	}
	return totals;
}

function sample(students) {
	const meminfo = readText("/proc/meminfo");
	const cpu = readText("/proc/stat")
		.split("\n")[0]
		.trim()
		.split(/\s+/)
		.slice(1)
		.map(Number);
	const pressure = (kind) =>
		Number(readText(`/proc/pressure/${kind}`)?.match(/some avg10=([\d.]+)/)?.[1] ?? 0);
	const workspaces = {};
	const servers = {};
	for (const student of students) {
		if (student.instance) {
			workspaces[student.key] = cgroupSample(
				`lxc.payload.portikus_${student.instance}`,
			);
			servers[student.key] = serverMemory(student.instance);
		}
	}
	const services = {};
	for (const [name, dir] of Object.entries(SERVICES))
		services[name] = cgroupSample(dir);
	return {
		at: Date.now(),
		memAvailableKib: field(meminfo, "MemAvailable:"),
		memTotalKib: field(meminfo, "MemTotal:"),
		cpuBusy: cpu[0] + cpu[1] + cpu[2] + cpu[5] + cpu[6] + cpu[7],
		cpuTotal: cpu.reduce((a, b) => a + b, 0),
		load1: Number(readText("/proc/loadavg").split(" ")[0]),
		cpuPressure: pressure("cpu"),
		memoryPressure: pressure("memory"),
		workspaces,
		servers,
		services,
	};
}

// ── The run ─────────────────────────────────────────────────────────

async function main() {
	const students = config.students.map(
		(s) =>
			new Student({
				key: s.key,
				token: s.token,
				api: config.api,
				metrics,
				previewPort: config.previewPort,
			}),
	);
	const samples = [];
	const phases = {};

	// All at once, as a class does on its first day.
	log(`Creating ${students.length} workspaces at the same moment...`);
	phases.provisionStart = Date.now();
	await Promise.all(
		students.map(async (student) => {
			try {
				await student.provision();
			} catch (error) {
				student.dead = true;
				metrics.fail("provision", `${student.key} ${error.message}`);
			}
		}),
	);
	const live = () => students.filter((s) => !s.dead);
	log(`Provisioned ${live().length} of ${students.length}.`);
	samples.push({ phase: "idle", ...sample(students) });

	// /health every two seconds from here to the end.
	let healthOn = true;
	const health = (async () => {
		while (healthOn) {
			try {
				const res = await request(`${config.api}/health`, { timeoutMs: 10000 });
				if (res.status === 200) metrics.record("health", res.ms);
				else metrics.fail("health", `status ${res.status}`);
			} catch (error) {
				metrics.fail("health", error.message);
			}
			await sleep(2000);
		}
	})();
	let phase = "ramp";
	const sampler = setInterval(
		() => samples.push({ phase, ...sample(students) }),
		config.sampleSeconds * 1000,
	);

	log(`Starting ${live().length} workspaces over ${config.rampSeconds} s...`);
	phases.rampStart = Date.now();
	const gap = (config.rampSeconds * 1000) / Math.max(1, live().length);
	await Promise.all(
		live().map(async (student, index) => {
			await sleep(index * gap);
			if (stopped()) return;
			try {
				await student.start();
			} catch (error) {
				student.dead = true;
				metrics.fail("start", `${student.key} ${error.message}`);
				return;
			}
			try {
				await student.setUp();
			} catch (error) {
				student.dead = true;
				metrics.fail("setup", `${student.key} ${error.message}`);
			}
		}),
	);
	log(`${live().length} of ${students.length} are running and set up.`);

	phase = "steady";
	phases.steadyStart = Date.now();
	const end = phases.steadyStart + config.steadySeconds * 1000;
	samples.push({ phase, ...sample(students) });
	log(
		`Holding steady activity for ${config.steadySeconds} s, every ${config.tickSeconds} s per workspace...`,
	);
	const progress = setInterval(() => {
		const echo = metrics.summary("echo");
		log(
			`  ${Math.round((Date.now() - phases.steadyStart) / 1000)} s: echo p95 ${Math.round(echo.p95 ?? 0)} ms, failures ${[...metrics.failures.values()].reduce((a, b) => a + b, 0)}`,
		);
	}, 60000);
	await Promise.all(
		live().map(async (student) => {
			const tick = config.tickSeconds * 1000;
			let nextPoint = Date.now() + Math.random() * config.recoverySeconds * 1000;
			await sleep(Math.random() * tick);
			while (Date.now() < end && !stopped()) {
				const began = Date.now();
				await student.act();
				if (Date.now() >= nextPoint) {
					await student.recoveryPoint();
					nextPoint += config.recoverySeconds * 1000;
				}
				await sleep(Math.max(0, tick - (Date.now() - began)));
			}
		}),
	);
	clearInterval(progress);
	phases.steadyEnd = Date.now();
	samples.push({ phase, ...sample(students) });
	clearInterval(sampler);
	healthOn = false;
	await health;
	const noisy =
		config.noisySeconds > 0 && !stopped() ? await noisyPhase(students, phases) : null;
	for (const student of students) student.close();

	const result = report(students, samples, phases, noisy);
	fs.writeFileSync(config.resultFile, JSON.stringify(result, null, 2));
	process.exit(stopped() ? 2 : result.passed ? 0 : 1);
}

// ── The noisy-neighbour phase (SPEC.md 25.2) ───────────────────────

const ss = (args) => {
	try {
		return execFileSync("ss", args, { encoding: "utf8", timeout: 5000 });
	} catch {
		return "";
	}
};
function apiSample() {
	const port = `sport = :${config.apiPort}`;
	return {
		at: Date.now(),
		...apiMemory(`/sys/fs/cgroup/${SERVICES.api}`, readText),
		...socketQueues(ss(["-Hltn", port]), ss(["-Htn", port])),
	};
}

async function noisyPhase(students, phases) {
	const probes = new Metrics();
	const activity = new Metrics();
	const abusive = students[students.length - 1];
	const normal = students.slice(0, -1).filter((s) => !s.dead);
	phases.noisyStart = Date.now();
	if (abusive.dead || normal.length === 0) {
		log("Noisy-neighbour phase: no live abusive or normal student, so it cannot run.");
		return {
			ran: false,
			checks: [
				{ name: "noisy: the phase ran", stat: "count", limit: 1, value: 0, ok: false },
			],
		};
	}
	// The normal students' own activity goes on, measured apart from the
	// steady phase so its criteria stay about steady load.
	for (const student of normal) student.metrics = activity;

	const samples = [apiSample()];
	const sampler = setInterval(() => samples.push(apiSample()), 2000);
	log(
		`Noisy-neighbour phase: workspace ${abusive.key} turns abusive; ${normal.length} students carry on...`,
	);
	const abuser = new Abuser(abusive);
	try {
		await abuser.start();
	} catch (error) {
		probes.fail("abuser start", error.message);
	}
	const burst = slowClients({ url: config.api, count: config.slowClients });
	log(
		`  ${config.slowClients} slow anonymous connections held; probing for ${config.noisySeconds} s...`,
	);
	const end = Date.now() + config.noisySeconds * 1000;
	const every = config.probeSeconds * 1000;
	await Promise.all(
		normal.map(async (student, index) => {
			let nextProbe = Date.now() + (index * every) / normal.length;
			while (Date.now() < end && !stopped()) {
				const began = Date.now();
				if (began >= nextProbe) {
					await probe(student, probes);
					nextProbe += every;
				} else await student.act();
				await sleep(Math.max(0, config.tickSeconds * 1000 - (Date.now() - began)));
			}
		}),
	);
	await abuser.stop();
	await burst.stop();
	phases.noisyEnd = Date.now();
	log(`  Abuse stopped; ${config.drainSeconds} s for the API to drain...`);
	await sleep(config.drainSeconds * 1000);
	clearInterval(sampler);
	const drained = apiSample();
	const checks = judge({
		metrics: probes,
		samples,
		drained,
		abuse: abuser.stats,
		slow: burst.stats,
	});
	return {
		ran: true,
		checks,
		probes: Object.fromEntries(
			probes.names().map((name) => [name, probes.summary(name)]),
		),
		activity: Object.fromEntries(
			activity.names().map((name) => [name, activity.summary(name)]),
		),
		abuse: abuser.stats,
		slow: burst.stats,
		errors: [...probes.errors, ...activity.errors],
		samples,
		drained,
	};
}

// ── The report ──────────────────────────────────────────────────────

const mib = (bytes) => Math.round(bytes / 1048576);
const round = (n) => (n === null || n === undefined ? "-" : Math.round(n));

function footprint(steady, key, pick) {
	const values = steady
		.map((s) => s.workspaces[key])
		.filter(Boolean)
		.map(pick);
	return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function report(students, samples, phases, noisy) {
	const steady = samples.filter((s) => s.phase === "steady");
	const first = steady[0];
	const last = steady[steady.length - 1];
	const idle = samples.find((s) => s.phase === "idle");
	const seconds = (last.at - first.at) / 1000 || 1;

	const perWorkspace = students
		.filter((s) => !s.dead && first.workspaces[s.key] && last.workspaces[s.key])
		.map((s) => ({
			key: s.key,
			memoryMib: mib(footprint(steady, s.key, (w) => w.memory)),
			anonMib: mib(footprint(steady, s.key, (w) => w.anon)),
			cpuCores:
				(last.workspaces[s.key].cpuUsec - first.workspaces[s.key].cpuUsec) /
				1e6 /
				seconds,
		}));
	const mean = (list, pick) =>
		list.length ? list.reduce((a, b) => a + pick(b), 0) / list.length : null;
	const services = Object.fromEntries(
		Object.keys(SERVICES).map((name) => {
			const a = first.services[name];
			const b = last.services[name];
			return [
				name,
				a && b
					? {
							memoryMib: mib(b.memory),
							cpuCores: (b.cpuUsec - a.cpuUsec) / 1e6 / seconds,
						}
					: null,
			];
		}),
	);
	const minAvailable = Math.min(...samples.map((s) => s.memAvailableKib));

	// Resident memory of each language server, over every live workspace in
	// every steady sample; "total" is one student's three servers together.
	const live = students.filter((s) => !s.dead).map((s) => s.key);
	const readings = steady.flatMap((s) =>
		live.map((key) => s.servers[key]).filter(Boolean),
	);
	const serverMib = Object.fromEntries(
		[...Object.keys(SERVER_COMMANDS), "total"].map((id) => {
			const values = readings.map((r) =>
				id === "total" ? Object.values(r).reduce((a, b) => a + b, 0) : r[id],
			);
			return [
				id,
				{
					meanMib: values.length
						? mib(values.reduce((a, b) => a + b, 0) / values.length)
						: null,
					maxMib: values.length ? mib(Math.max(...values)) : null,
				},
			];
		}),
	);
	const cpuBusy = (last.cpuBusy - first.cpuBusy) / (last.cpuTotal - first.cpuTotal);

	const latency = Object.fromEntries(
		metrics.names().map((name) => [name, metrics.summary(name)]),
	);
	const totalFailures = [...metrics.failures.values()].reduce((a, b) => a + b, 0);
	const checks = CRITERIA.map((c) => {
		const value = latency[c.name]?.[c.stat] ?? null;
		return { ...c, value, ok: value !== null && value <= c.limit };
	});
	checks.push({
		name: "failed operations",
		stat: "count",
		limit: 0,
		value: totalFailures,
		ok: totalFailures === 0,
	});
	checks.push({
		name: "VM memory available, lowest (MiB)",
		stat: "min",
		limit: MIN_AVAILABLE_MIB,
		value: Math.round(minAvailable / 1024),
		ok: minAvailable / 1024 >= MIN_AVAILABLE_MIB,
	});
	checks.push({
		name: "workspaces active",
		stat: "count",
		limit: students.length,
		value: students.filter((s) => !s.dead).length,
		ok: students.every((s) => !s.dead),
	});
	if (noisy) checks.push(...noisy.checks);
	const vm = {
		memTotalMib: Math.round(first.memTotalKib / 1024),
		memAvailableIdleMib: Math.round(idle.memAvailableKib / 1024),
		memAvailableMinMib: Math.round(minAvailable / 1024),
		memUsedByRunMib: Math.round((idle.memAvailableKib - minAvailable) / 1024),
		cpuBusyPercent: Math.round(cpuBusy * 1000) / 10,
		load1Max: Math.max(...samples.map((s) => s.load1)),
		cpuPressureMax: Math.max(...samples.map((s) => s.cpuPressure)),
		memoryPressureMax: Math.max(...samples.map((s) => s.memoryPressure)),
	};
	const result = {
		passed: checks.every((c) => c.ok),
		n: students.length,
		config: { ...config, students: undefined },
		phases,
		checks,
		latency,
		footprint: {
			memoryMibMean: round(mean(perWorkspace, (w) => w.memoryMib)),
			memoryMibMax: Math.max(...perWorkspace.map((w) => w.memoryMib)),
			anonMibMean: round(mean(perWorkspace, (w) => w.anonMib)),
			cpuCoresMean:
				Math.round((mean(perWorkspace, (w) => w.cpuCores) ?? 0) * 1000) / 1000,
			perWorkspace,
		},
		languageServers: serverMib,
		services,
		vm,
		errors: metrics.errors,
		samples,
		noisy,
	};

	console.log("");
	console.log(
		`--- Load test, N=${students.length}, steady ${Math.round(seconds)} s ---`,
	);
	console.log(
		"Operation                      count  fail    p50    p95    p99    max  (ms)",
	);
	for (const [name, s] of Object.entries(latency)) {
		console.log(
			`${name.padEnd(30)} ${String(s.count).padStart(5)} ${String(s.failed).padStart(5)} ${[s.p50, s.p95, s.p99, s.max].map((v) => String(round(v)).padStart(6)).join(" ")}`,
		);
	}
	console.log("");
	console.log(
		`Per workspace: memory ${result.footprint.memoryMibMean} MiB mean (${result.footprint.memoryMibMax} max), anonymous ${result.footprint.anonMibMean} MiB, CPU ${result.footprint.cpuCoresMean} cores`,
	);
	for (const [id, s] of Object.entries(serverMib)) {
		console.log(
			`Language server ${id}: resident ${s.meanMib ?? "-"} MiB mean (${s.maxMib ?? "-"} max) per workspace`,
		);
	}
	for (const [name, s] of Object.entries(services)) {
		if (s)
			console.log(
				`Service ${name}: memory ${s.memoryMib} MiB, CPU ${Math.round(s.cpuCores * 1000) / 1000} cores`,
			);
	}
	console.log(
		`VM: ${vm.memTotalMib} MiB, available ${vm.memAvailableIdleMib} MiB before the start and ${vm.memAvailableMinMib} MiB at the lowest; CPU busy ${vm.cpuBusyPercent}% in the steady phase; load max ${vm.load1Max}; pressure max cpu ${vm.cpuPressureMax}% memory ${vm.memoryPressureMax}%`,
	);
	if (noisy?.ran) {
		console.log("");
		console.log(
			`Noisy-neighbour phase: abuse ${JSON.stringify({ ...noisy.abuse, statuses: undefined })}, statuses ${JSON.stringify(noisy.abuse.statuses)}`,
		);
		console.log(
			`Slow anonymous connections: ${noisy.slow.opened} opened, ${noisy.slow.closedByServer} cut by the server, longest ${noisy.slow.longestMs} ms, ${noisy.slow.failed} refused`,
		);
		for (const [name, s] of Object.entries({ ...noisy.probes, ...noisy.activity })) {
			console.log(
				`${name.padEnd(30)} ${String(s.count).padStart(5)} ${String(s.failed).padStart(5)} ${[s.p50, s.p95, s.p99, s.max].map((v) => String(round(v)).padStart(6)).join(" ")}`,
			);
		}
	}
	console.log("");
	for (const c of checks) {
		console.log(
			`${c.ok ? "PASS" : "FAIL"}  ${c.name} ${c.stat} ${round(c.value)} (limit ${c.limit})`,
		);
	}
	const errors = [...metrics.errors, ...(noisy?.errors ?? [])];
	if (errors.length) {
		console.log("");
		console.log("First failures:");
		for (const line of errors.slice(0, 20)) console.log(`  ${line}`);
	}
	return result;
}

main().catch((error) => {
	console.error(`driver: ${error.stack ?? error.message}`);
	process.exit(3);
});
