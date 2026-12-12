#!/usr/bin/env node
/**
 * Split the browser tests into CI shards by measured time, not test count.
 *
 *   node scripts/e2e-shard-list.mjs <index> <total> <out-file>
 *     Writes the spec files for shard <index> of <total> to <out-file>,
 *     one per line, for `playwright test --test-list <out-file>`.
 *
 *   node scripts/e2e-shard-list.mjs --refresh [run-id]
 *     Rebuilds e2e/shard-timings.json from a CI run's shard logs; without a
 *     run id it uses the newest successful CI run that ran every browser shard.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const TIMINGS = fileURLToPath(new URL("../e2e/shard-timings.json", import.meta.url));

/**
 * Pack files into `total` shards, longest first, each into the shard with the
 * least time so far. Files without a timing count as the average.
 */
export function packShards(files, timings, total) {
	const known = files.filter((file) => file in timings).map((file) => timings[file]);
	const average = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
	const weighted = files.map((file) => ({ file, seconds: timings[file] ?? average }));
	// Ties break on the name so every shard computes the same plan.
	weighted.sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : 1));
	const shards = Array.from({ length: total }, () => ({ files: [], seconds: 0 }));
	for (const { file, seconds } of weighted) {
		let target = shards[0];
		for (const shard of shards) if (shard.seconds < target.seconds) target = shard;
		target.files.push(file);
		target.seconds += seconds;
	}
	return shards;
}

const UNIT_SECONDS = { ms: 0.001, s: 1, m: 60 };

/** Sum test durations per spec file from Playwright list reporter output. */
export function parseTimings(log) {
	const timings = {};
	const plain = stripVTControlCharacters(log);
	// Any project but setup, which is not a spec. Playwright prints 233ms, 3.0s
	// and, past a minute, 1.5m.
	const line =
		/\[(?!setup\])[\w-]+\] › e2e\/(\S+?):\d+:\d+ › .*\((\d+(?:\.\d+)?)(ms|s|m)\)\s*$/;
	for (const text of plain.split("\n")) {
		const match = line.exec(text);
		if (!match) continue;
		const seconds = Number(match[2]) * UNIT_SECONDS[match[3]];
		timings[match[1]] = (timings[match[1]] ?? 0) + seconds;
	}
	return timings;
}

/** Add `more` into `found`; a spec that ran in two shard jobs counts both times. */
export function addTimings(found, more) {
	for (const [file, seconds] of Object.entries(more))
		found[file] = (found[file] ?? 0) + seconds;
}

/** Spec files the browser projects would run, relative to the test directory. */
function listSpecFiles() {
	const json = execFileSync(
		"pnpm",
		["exec", "playwright", "test", "--list", "--reporter=json"],
		{
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	const files = new Set();
	const walk = (suite) => {
		for (const spec of suite.specs ?? []) {
			if (spec.tests.some((test) => test.projectName !== "setup")) files.add(spec.file);
		}
		for (const child of suite.suites ?? []) walk(child);
	};
	for (const suite of JSON.parse(json).suites) walk(suite);
	return [...files].sort();
}

const SHARD_PREFIX = "Browser end-to-end tests (shard";

/**
 * True when a run's browser shards all ran and passed. A push run that
 * reused its pull request's pass skips them, so it has no timings to read.
 */
export function ranAllShards(jobs) {
	const shards = jobs.filter((job) => job.name.startsWith(SHARD_PREFIX));
	return shards.length > 0 && shards.every((job) => job.conclusion === "success");
}

function refresh(runId) {
	const gh = (...args) =>
		execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
	const jobsOf = (id) =>
		JSON.parse(gh("run", "view", String(id), "--json", "jobs")).jobs;
	// A docs-only run passes its shards without running a test, so a green
	// shard job is not proof of timings; read the logs and check.
	const timingsOf = (jobs) => {
		const found = {};
		for (const job of jobs.filter((j) => j.name.startsWith(SHARD_PREFIX)))
			addTimings(
				found,
				parseTimings(gh("run", "view", "--job", String(job.databaseId), "--log")),
			);
		return found;
	};
	let id = runId;
	let timings = {};
	if (id) {
		timings = timingsOf(jobsOf(id));
	} else {
		// Any event: the pull request run a main push reused is the one that
		// holds the timings, and timings are estimates, so the newest full
		// green run of ci.yml that ran tests is the best source.
		const ids = JSON.parse(
			gh(
				"run",
				"list",
				"--workflow",
				"ci.yml",
				"--status",
				"success",
				"--limit",
				"30",
				"--json",
				"databaseId",
			),
		).map((run) => run.databaseId);
		for (const candidate of ids) {
			const jobs = jobsOf(candidate);
			if (!ranAllShards(jobs)) continue;
			timings = timingsOf(jobs);
			if (Object.keys(timings).length > 0) {
				id = candidate;
				break;
			}
		}
		if (!id) throw new Error("No recent successful CI run ran every browser shard");
	}
	if (Object.keys(timings).length === 0)
		throw new Error(`Run ${id} has no test timings in its browser shard logs`);
	const sorted = Object.fromEntries(
		Object.keys(timings)
			.sort()
			.map((file) => [file, Math.round(timings[file] * 10) / 10]),
	);
	writeFileSync(TIMINGS, `${JSON.stringify(sorted, null, "\t")}\n`);
	console.log(`Wrote ${Object.keys(sorted).length} files from run ${id} to ${TIMINGS}`);
}

function main(args) {
	if (args[0] === "--refresh") return refresh(args[1]);
	const [index, total, out] = [Number(args[0]), Number(args[1]), args[2]];
	if (!(index >= 1 && index <= total) || !out) {
		console.error(
			"usage: e2e-shard-list.mjs <index> <total> <out-file> | --refresh [run-id]",
		);
		process.exit(2);
	}
	const timings = JSON.parse(readFileSync(TIMINGS, "utf8"));
	const shard = packShards(listSpecFiles(), timings, total)[index - 1];
	writeFileSync(out, `${shard.files.join("\n")}\n`);
	console.log(
		`Shard ${index} of ${total}: ${shard.files.length} files, about ${Math.round(shard.seconds)} s`,
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
