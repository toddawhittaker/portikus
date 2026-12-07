import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordAudit } from "@portikus/db";
import {
	createTestDb,
	hasTestDb,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
	countSignInFailures,
	createAlertSources,
	ROOT_FS_ALERT_PERCENT,
	rootFsUsedPercent,
	SIGNIN_FAILURE_THRESHOLD,
	SIGNIN_WINDOW_MINUTES,
} from "./alert-sources.js";

const skip = !hasTestDb();
let tdb: TestDb;
let admin: string;
const flag = join(tmpdir(), `portikus-reboot-required-${process.pid}`);
const incusFile = join(tmpdir(), `portikus-incus-status-${process.pid}.json`);

beforeAll(async () => {
	if (skip) return;
	tdb = await createTestDb();
});

afterAll(async () => {
	if (skip) return;
	await rm(flag, { force: true });
	await rm(incusFile, { force: true });
	await tdb.close();
});

beforeEach(async () => {
	if (skip) return;
	await tdb.truncate();
	await rm(flag, { force: true });
	await rm(incusFile, { force: true });
	admin = await insertTestUser(tdb.db, { role: "administrator" });
	// The worker seeds this row before it starts the alert loop.
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 30 })
		.execute();
});

async function titles(): Promise<string[]> {
	const rows = await tdb.db
		.selectFrom("notifications")
		.select("title")
		.where("user_id", "=", admin)
		.orderBy("created_at")
		.execute();
	return rows.map((r) => r.title);
}

async function failures(n: number, action: string, result: string): Promise<void> {
	for (let i = 0; i < n; i++)
		await recordAudit(tdb.db, { actor: "anonymous", target: "x", action, result });
}

test.skipIf(skip)("the reboot flag raises one notice until it clears", async () => {
	const { logger } = collectingLogger();
	const tick = createAlertSources({
		db: tdb.db,
		logger,
		rebootFile: flag,
		rootFsPercent: async () => 10,
	});
	await tick();
	expect(await titles()).toEqual([]);
	await writeFile(flag, "");
	await tick();
	await tick();
	expect(await titles()).toEqual([
		"The server needs a reboot to finish a security update",
	]);
	await rm(flag);
	await tick();
	await writeFile(flag, "");
	await tick();
	expect(await titles()).toHaveLength(2);
});

test.skipIf(skip)(
	"failed sign-ins count password and second-factor failures, throttling and refused logins only",
	async () => {
		await failures(2, "auth.password_failed", "failed");
		await failures(1, "auth.login", "denied");
		await failures(1, "auth.login", "failed");
		await failures(5, "auth.login", "ok");
		await failures(2, "auth.second_factor_failed", "failed");
		await failures(1, "auth.throttled", "denied");
		await failures(3, "preview.denied", "denied");
		expect(await countSignInFailures(tdb.db, new Date())).toBe(7);
		const later = new Date(Date.now() + (SIGNIN_WINDOW_MINUTES + 1) * 60_000);
		expect(await countSignInFailures(tdb.db, later)).toBe(0);
	},
);

test.skipIf(skip)(
	"a sign-in failure spike raises one notice until it clears",
	async () => {
		const { logger } = collectingLogger();
		let clock = new Date();
		const tick = createAlertSources({
			db: tdb.db,
			logger,
			now: () => clock,
			rebootFile: flag,
			rootFsPercent: async () => 10,
		});
		await failures(SIGNIN_FAILURE_THRESHOLD - 1, "auth.password_failed", "failed");
		await tick();
		expect(await titles()).toEqual([]);
		await failures(1, "auth.login", "denied");
		await tick();
		await tick();
		expect(await titles()).toEqual([
			`${SIGNIN_FAILURE_THRESHOLD} failed sign-ins in the last ${SIGNIN_WINDOW_MINUTES} minutes`,
		]);
		clock = new Date(Date.now() + (SIGNIN_WINDOW_MINUTES + 1) * 60_000);
		await tick();
		expect(await titles()).toHaveLength(1);
	},
);

test.skipIf(skip)(
	"a nearly full root filesystem raises one danger notice until it clears",
	async () => {
		const { logger } = collectingLogger();
		let fill = ROOT_FS_ALERT_PERCENT - 1;
		const tick = createAlertSources({
			db: tdb.db,
			logger,
			rebootFile: flag,
			rootFsPercent: async () => fill,
		});
		await tick();
		expect(await titles()).toEqual([]);
		fill = ROOT_FS_ALERT_PERCENT + 2.5;
		await tick();
		await tick();
		expect(await titles()).toEqual([
			`The server's system disk is ${ROOT_FS_ALERT_PERCENT + 2}% full`,
		]);
		const tone = await tdb.db
			.selectFrom("notifications")
			.select("tone")
			.executeTakeFirstOrThrow();
		expect(tone.tone).toBe("danger");
		fill = 50;
		await tick();
		fill = ROOT_FS_ALERT_PERCENT;
		await tick();
		expect(await titles()).toHaveLength(2);
	},
);

// The raised state lives in the database, so a new worker process (a restart
// or a deploy) is a second instance over the same rows (SPEC.md sections 24.4
// and 24.13).
test.skipIf(skip)(
	"a reboot flag still present after a restart is not announced again, and one that clears and returns is",
	async () => {
		const { logger } = collectingLogger();
		const build = () =>
			createAlertSources({
				db: tdb.db,
				logger,
				rebootFile: flag,
				rootFsPercent: async () => 10,
			});
		await writeFile(flag, "");
		await build()();
		await build()();
		expect(await titles()).toHaveLength(1);
		await rm(flag);
		await build()();
		await writeFile(flag, "");
		await build()();
		expect(await titles()).toHaveLength(2);
	},
);

test.skipIf(skip)(
	"a sign-in spike still going after a restart is not announced again, and one that clears and returns is",
	async () => {
		const { logger } = collectingLogger();
		let clock = new Date();
		const build = () =>
			createAlertSources({
				db: tdb.db,
				logger,
				now: () => clock,
				rebootFile: flag,
				rootFsPercent: async () => 10,
			});
		await failures(SIGNIN_FAILURE_THRESHOLD, "auth.password_failed", "failed");
		await build()();
		await build()();
		expect(await titles()).toHaveLength(1);
		// The first failures age out of the window, then a new burst arrives.
		const later = () => new Date(Date.now() + (SIGNIN_WINDOW_MINUTES + 1) * 60_000);
		clock = later();
		await build()();
		await tdb.db.deleteFrom("audit_events").execute();
		await failures(SIGNIN_FAILURE_THRESHOLD, "auth.password_failed", "failed");
		clock = new Date();
		await build()();
		expect(await titles()).toHaveLength(2);
	},
);

test.skipIf(skip)(
	"a full root filesystem still full after a restart is not announced again, and one that clears and returns is",
	async () => {
		const { logger } = collectingLogger();
		let fill = ROOT_FS_ALERT_PERCENT + 2;
		const build = () =>
			createAlertSources({
				db: tdb.db,
				logger,
				rebootFile: flag,
				rootFsPercent: async () => fill,
			});
		await build()();
		await build()();
		expect(await titles()).toHaveLength(1);
		fill = 50;
		await build()();
		fill = ROOT_FS_ALERT_PERCENT + 2;
		await build()();
		expect(await titles()).toHaveLength(2);
	},
);

test.skipIf(skip)(
	"a missing settings row sends nothing and logs the failure (SPEC.md section 24.13)",
	async () => {
		await tdb.db.deleteFrom("settings").execute();
		await writeFile(flag, "");
		const { logger, lines } = collectingLogger("warn");
		const tick = createAlertSources({
			db: tdb.db,
			logger,
			rebootFile: flag,
			rootFsPercent: async () => ROOT_FS_ALERT_PERCENT + 2,
		});
		await tick();
		await tick();
		expect(await titles()).toEqual([]);
		expect(lines.filter((l) => l.msg === "alert source check failed")).toHaveLength(2);
	},
);

test("the root filesystem reading is a percentage", async () => {
	const pct = await rootFsUsedPercent();
	expect(pct).toBeGreaterThanOrEqual(0);
	expect(pct).toBeLessThanOrEqual(100);
});

// The root Incus check writes the file; the worker only reads it (SPEC.md section 24.4).
async function incusTick(installed: string, candidate: string, write = true) {
	if (write) await writeFile(incusFile, JSON.stringify({ installed, candidate }));
	const { logger } = collectingLogger();
	await createAlertSources({
		db: tdb.db,
		logger,
		rebootFile: flag,
		incusStatusFile: incusFile,
		rootFsPercent: async () => 10,
	})();
}

test.skipIf(skip)(
	"a newer Incus release raises one notice naming both versions, not repeated, and again after the versions match",
	async () => {
		await incusTick("6.9-1", "6.9-1");
		expect(await titles()).toEqual([]);
		await incusTick("6.9-1", "6.10-1");
		await incusTick("6.9-1", "6.10-1");
		const notice = await tdb.db
			.selectFrom("notifications")
			.select(["title", "body", "tone"])
			.executeTakeFirstOrThrow();
		expect(notice.title).toContain("6.10-1");
		expect(notice.body).toContain("6.9-1");
		expect(notice.tone).toBe("warning");
		expect(await titles()).toHaveLength(1);
		// A candidate newer still, while raised, is not announced again.
		await incusTick("6.9-1", "6.11-1");
		expect(await titles()).toHaveLength(1);
		await incusTick("6.11-1", "6.11-1");
		await incusTick("6.11-1", "6.12-1");
		expect(await titles()).toHaveLength(2);
	},
);

test.skipIf(skip)(
	"a newer Incus release still raised after a restart is not announced again",
	async () => {
		await incusTick("6.9-1", "6.10-1");
		await incusTick("6.9-1", "6.10-1");
		expect(await titles()).toHaveLength(1);
	},
);

test.skipIf(skip)(
	"a missing or malformed Incus status file raises nothing and keeps the flag",
	async () => {
		await incusTick("", "", false);
		for (const bad of [
			"not json",
			"[]",
			"null",
			"{}",
			'{"installed":"6.9-1"}',
			'{"installed":6,"candidate":"6.10-1"}',
			'{"installed":"6.9-1","candidate":"6.10 <b>"}',
			'{"installed":"(none)","candidate":"6.10-1"}',
		]) {
			await writeFile(incusFile, bad);
			await incusTick("", "", false);
		}
		expect(await titles()).toEqual([]);
		await incusTick("6.9-1", "6.10-1");
		await writeFile(incusFile, "garbage");
		await incusTick("", "", false);
		await rm(incusFile);
		await incusTick("", "", false);
		// Still raised, so the same difference is not announced a second time.
		await incusTick("6.9-1", "6.10-1");
		expect(await titles()).toHaveLength(1);
	},
);
