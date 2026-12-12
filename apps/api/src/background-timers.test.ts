import type { Database } from "@portikus/db";
import type { Logger } from "@portikus/observability";
import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type LogAlertReader, startLogAlerts } from "./alerts/log-alerts.js";
import { allJobs } from "./certificate/jobs.js";
import { startCertificateNotices } from "./certificate/notices.js";
import { startDailyRosterTimer } from "./courses/daily-roster.js";
import { startDigestTimer } from "./digest/send.js";
import { startDefaultSeed } from "./docker/default-seed.js";
import { startAgentsAutoUpdate } from "./image/agents-auto-update.js";
import { startReleaseNotices } from "./image/release-notices.js";
import { startWeeklyPriceTimer } from "./pricing/weekly.js";
import { startTriageTimer } from "./triage/run.js";

/**
 * The API's background jobs (SPEC.md section 20.4): each runs on its own
 * interval, some once at start, logs a failed tick without throwing, and
 * runs no more once stopped.
 */

vi.mock("./certificate/jobs.js", async (original) => ({
	...(await original<typeof import("./certificate/jobs.js")>()),
	allJobs: vi.fn(),
}));

/** An image store whose published image is newer than any on the server, so each tick notifies. */
const IMAGES_DIR = "/timers-test-images";
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	const published = JSON.stringify({
		checkedAt: "2026-09-13T00:00:00.000Z",
		image: "2026.09.13",
		package: null,
	});
	const ours = (path: unknown) => String(path).startsWith("/timers-test-images");
	return {
		...actual,
		readFile: (async (path: string, ...rest: never[]) =>
			ours(path)
				? published
				: actual.readFile(path, ...rest)) as typeof actual.readFile,
		readdir: (async (path: string, ...rest: never[]) =>
			ours(path) ? [] : actual.readdir(path, ...rest)) as typeof actual.readdir,
	};
});

/** Every tick's first step; counts the calls and does what `step` says. */
let calls = 0;
let step: (method: string) => Promise<unknown> = () =>
	Promise.reject(new Error("down"));
function probe(method: string): Promise<unknown> {
	calls += 1;
	return step(method);
}

/** A database whose every query chain ends in {@link probe}. */
function fakeDb(): Kysely<Database> {
	const chain: unknown = new Proxy(() => {}, {
		get: (_target, key) => {
			if (key === "then") return undefined;
			if (String(key).startsWith("execute")) return () => probe(String(key));
			return () => chain;
		},
	});
	return chain as Kysely<Database>;
}

function spyLogger() {
	const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
	return { logger, asLogger: logger as unknown as Logger };
}

type Timer = {
	name: string;
	intervalMs: number;
	runsAtStart: boolean;
	level: "error" | "warn";
	message: string;
	start: (logger: Logger) => () => unknown;
};

const MINUTE = 60_000;

const TIMERS: Timer[] = [
	{
		name: "coding agents auto-update",
		intervalMs: 15 * MINUTE,
		runsAtStart: true,
		level: "error",
		message: "coding agents auto-update error",
		start: (logger) =>
			startAgentsAutoUpdate({
				db: fakeDb(),
				logger,
				jobsDir: "/nowhere",
				imagesDir: "/nowhere",
			}),
	},
	{
		name: "release notices",
		intervalMs: 90_000,
		runsAtStart: true,
		level: "error",
		message: "release notice error",
		start: (logger) =>
			startReleaseNotices({
				db: fakeDb(),
				logger,
				imagesDir: IMAGES_DIR,
				intervalSeconds: 90,
			}),
	},
	{
		name: "certificate notices",
		intervalMs: 90_000,
		runsAtStart: true,
		level: "error",
		message: "certificate notice error",
		start: (logger) =>
			startCertificateNotices({
				db: fakeDb(),
				logger,
				jobsDir: "/nowhere/certificate-jobs",
				intervalSeconds: 90,
			}),
	},
	{
		name: "default seed",
		intervalMs: MINUTE,
		runsAtStart: true,
		level: "error",
		message: "default seed error",
		start: (logger) =>
			startDefaultSeed({ db: fakeDb(), logger, imagesDir: "/nowhere" }),
	},
	{
		name: "weekly prices",
		intervalMs: 60 * MINUTE,
		runsAtStart: false,
		level: "error",
		message: "weekly price check error",
		start: (logger) =>
			startWeeklyPriceTimer({ db: fakeDb(), config: {} as never }, logger),
	},
	{
		name: "weekly digest",
		intervalMs: 10 * MINUTE,
		runsAtStart: false,
		level: "error",
		message: "weekly digest error",
		start: (logger) => startDigestTimer(fakeDb(), logger),
	},
	{
		name: "daily roster",
		intervalMs: 10 * MINUTE,
		runsAtStart: false,
		level: "error",
		message: "daily roster sync error",
		start: (logger) =>
			startDailyRosterTimer({
				db: fakeDb(),
				lti: undefined as never,
				proxyUrl: null,
				log: logger,
			}),
	},
	{
		name: "alert triage",
		intervalMs: 10_000,
		runsAtStart: false,
		level: "error",
		message: "alert triage error",
		start: (logger) =>
			startTriageTimer(
				{ db: fakeDb(), config: {} as never, readErrorLines: async () => [] },
				logger,
			),
	},
	{
		name: "log alerts",
		intervalMs: MINUTE,
		runsAtStart: true,
		level: "warn",
		message: "log alert check failed",
		start: (logger) =>
			startLogAlerts({
				db: fakeDb(),
				logger,
				reader: {
					read: () =>
						probe("read").then(() => ({ lastCursor: null, reason: "end" }) as const),
				} as LogAlertReader,
				notify: async () => {},
				now: () => new Date(),
			}),
	},
];

beforeEach(() => {
	calls = 0;
	step = () => Promise.reject(new Error("down"));
	vi.mocked(allJobs).mockImplementation(() => probe("allJobs") as never);
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
	vi.useRealTimers();
});

describe.each(TIMERS)("the $name timer", (timer) => {
	test("runs at start or not, then on its interval, and stops", async () => {
		const { asLogger } = spyLogger();
		const stop = timer.start(asLogger);
		await vi.advanceTimersByTimeAsync(0);
		const first = timer.runsAtStart ? 1 : 0;
		expect(calls).toBe(first);
		await vi.advanceTimersByTimeAsync(timer.intervalMs - 1);
		expect(calls).toBe(first);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls).toBe(first + 1);
		await vi.advanceTimersByTimeAsync(timer.intervalMs);
		expect(calls).toBe(first + 2);
		await stop();
		await vi.advanceTimersByTimeAsync(5 * timer.intervalMs);
		expect(calls).toBe(first + 2);
	});

	test("logs a failed tick and carries on", async () => {
		const { logger, asLogger } = spyLogger();
		// Log alerts reads before its try, so its failure is in the step after the read.
		if (timer.name === "log alerts") {
			step = (method) =>
				method === "read" ? Promise.resolve() : Promise.reject(new Error("down"));
		}
		const stop = timer.start(asLogger);
		await vi.advanceTimersByTimeAsync(timer.runsAtStart ? 0 : timer.intervalMs);
		if (timer.name !== "log alerts") {
			expect(logger[timer.level]).toHaveBeenCalledTimes(1);
			expect(logger[timer.level].mock.calls[0]?.[1]).toBe(timer.message);
		}
		await vi.advanceTimersByTimeAsync(timer.intervalMs);
		expect(calls).toBeGreaterThanOrEqual(2);
		await stop();
	});
});

/** A slow tick holds the timer: no second tick starts, and stop waits for it. */
async function slowTickHoldsTheTimer(timer: Timer): Promise<void> {
	let release: () => void = () => {};
	step = () =>
		new Promise((_resolve, reject) => {
			release = () => reject(new Error("done"));
		});
	const stop = timer.start(spyLogger().asLogger);
	await vi.advanceTimersByTimeAsync(timer.runsAtStart ? 0 : timer.intervalMs);
	expect(calls).toBe(1);
	await vi.advanceTimersByTimeAsync(3 * timer.intervalMs);
	expect(calls).toBe(1);
	release();
	await vi.advanceTimersByTimeAsync(timer.intervalMs);
	expect(calls).toBe(2);
	let stopped = false;
	const stopping = Promise.resolve(stop()).then(() => {
		stopped = true;
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(stopped).toBe(false);
	release();
	await stopping;
	expect(calls).toBe(2);
}

describe.each(
	TIMERS.filter((t) =>
		[
			"weekly prices",
			"weekly digest",
			"daily roster",
			"alert triage",
			"log alerts",
		].includes(t.name),
	),
)("the $name timer, already guarded", (timer) => {
	test("does not start a tick while the last one runs", () =>
		slowTickHoldsTheTimer(timer));
});

// These four ran a new tick on every interval even while the last still ran.
describe.each(
	TIMERS.filter((t) =>
		[
			"coding agents auto-update",
			"release notices",
			"certificate notices",
			"default seed",
		].includes(t.name),
	),
)("the $name timer, newly guarded", (timer) => {
	test("does not start a tick while the last one runs", () =>
		slowTickHoldsTheTimer(timer));
});

test("the default seed stops retrying once a tick finds the seed done", async () => {
	// Settings already seeded, and no platform default in the audit trail: done.
	step = (method) =>
		Promise.resolve(
			method === "executeTakeFirst"
				? { docker_ghcr_enabled: false, docker_seed_images_set: true }
				: [],
		);
	const { logger, asLogger } = spyLogger();
	startDefaultSeed({ db: fakeDb(), logger: asLogger, imagesDir: "/nowhere" });
	await vi.advanceTimersByTimeAsync(0);
	const afterFirst = calls;
	expect(afterFirst).toBeGreaterThan(0);
	await vi.advanceTimersByTimeAsync(10 * MINUTE);
	expect(calls).toBe(afterFirst);
	expect(logger.error).not.toHaveBeenCalled();
});
