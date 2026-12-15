#!/usr/bin/env node
// Stands in for journalctl in e2e and route tests (docs/adr/0036). Each line
// of FAKE_JOURNAL_FILE is one entry of portikus-api.service, as the API's
// standard output would reach the journal, except that a line starting
// "kernel:" is a kernel-transport entry holding the rest of the line. It
// honours the arguments the API passes: _SYSTEMD_UNIT= and _TRANSPORT=kernel
// matches, --reverse, --since, --until, --after-cursor and --grep.
import { readFileSync } from "node:fs";

const ZEROS = "0".repeat(32);
const args = process.argv.slice(2);
const value = (name) =>
	args
		.filter((arg) => arg.startsWith(`--${name}=`))
		.map((arg) => arg.slice(name.length + 3));

let text = "";
try {
	text = readFileSync(process.env.FAKE_JOURNAL_FILE ?? "", "utf8");
} catch {
	// No file yet: an empty journal.
}

const lines = text.split("\n").filter((line) => line !== "");

// A line's time is parsed only when it is read, as the real journal reads only
// the entries it walks, so a read's cost does not grow with the whole run.
const times = new Map();
/** A line's time in microseconds; a line with none keeps the previous line's. */
function microsAt(index) {
	let at = index;
	while (at >= 0 && !times.has(at)) {
		let time = Number.NaN;
		try {
			time = Date.parse(JSON.parse(lines[at]).time);
		} catch {
			// Not JSON: keeps the previous line's time.
		}
		if (!Number.isNaN(time)) {
			times.set(at, BigInt(time) * 1000n);
			break;
		}
		at -= 1;
	}
	const micros = at < 0 ? 0n : times.get(at);
	for (let fill = at + 1; fill <= index; fill += 1) times.set(fill, micros);
	return micros;
}

function entryAt(index) {
	const line = lines[index];
	const micros = microsAt(index);
	if (line.startsWith("kernel:")) {
		return { index, micros, unit: null, message: line.slice(7) };
	}
	return { index, micros, unit: "portikus-api.service", message: line };
}

/** The first line whose time is at or after `micros`; times never go back in a journal. */
function firstAtOrAfter(micros) {
	let low = 0;
	let high = lines.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (microsAt(middle) < micros) low = middle + 1;
		else high = middle;
	}
	return low;
}

// systemd 257 refuses a start time together with a cursor.
if (
	value("since").length > 0 &&
	(value("cursor").length > 0 ||
		value("after-cursor").length > 0 ||
		value("cursor-file").length > 0)
) {
	process.stderr.write(
		"Please specify only one of --since=, --cursor=, --cursor-file=, and --after-cursor=.\n",
	);
	process.exit(1);
}

const units = args
	.filter((arg) => arg.startsWith("_SYSTEMD_UNIT="))
	.map((arg) => arg.slice("_SYSTEMD_UNIT=".length));
const kernel = args.includes("_TRANSPORT=kernel");
const since = value("since")[0];
const until = value("until")[0];
const after = value("after-cursor")[0];
const grep = value("grep")[0];
const reverse = args.includes("--reverse");
const micros = (at) => BigInt(at.slice(1)) * 1_000_000n;

const sinceMicros = since ? micros(since) : null;
const untilMicros = until ? micros(until) : null;
const afterIndex = after
	? Number.parseInt(/;i=([0-9a-f]+);/.exec(after)?.[1] ?? "", 16)
	: null;

/**
 * The lines in the window, in the order asked for: it starts where the window
 * starts and stops where it ends, so a read the API stops early costs little.
 */
function* window() {
	if (reverse) {
		let index =
			untilMicros === null ? lines.length - 1 : firstAtOrAfter(untilMicros + 1n) - 1;
		if (afterIndex !== null) index = Math.min(index, afterIndex - 1);
		for (; index >= 0; index -= 1) {
			if (sinceMicros !== null && microsAt(index) < sinceMicros) return;
			yield entryAt(index);
		}
	} else {
		let index = sinceMicros === null ? 0 : firstAtOrAfter(sinceMicros);
		if (afterIndex !== null) index = Math.max(index, afterIndex + 1);
		for (; index < lines.length; index += 1) {
			if (untilMicros !== null && microsAt(index) > untilMicros) return;
			yield entryAt(index);
		}
	}
}

const pattern = grep ? new RegExp(grep, "i") : null;
let matched = 0;
for (const entry of window()) {
	if (entry.unit === null ? !kernel : !units.includes(entry.unit)) continue;
	if (pattern && !pattern.test(entry.message)) continue;
	matched += 1;
	const cursor = `s=${ZEROS};i=${entry.index.toString(16)};b=${ZEROS};m=0;t=${entry.micros.toString(16)};x=0`;
	process.stdout.write(
		`${JSON.stringify({
			__CURSOR: cursor,
			__REALTIME_TIMESTAMP: entry.micros.toString(),
			...(entry.unit === null
				? { _TRANSPORT: "kernel" }
				: { _SYSTEMD_UNIT: entry.unit }),
			MESSAGE: entry.message,
		})}\n`,
	);
}
// Like journalctl, --grep with no match exits 1.
process.exitCode = grep && matched === 0 ? 1 : 0;
