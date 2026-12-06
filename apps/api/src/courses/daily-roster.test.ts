import {
	createTestDb,
	dbTest,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
	courseMemberships,
	ivyOnRoster,
	LEARNER,
	type RosterLms,
	samOnRoster,
	seedRosterCourse,
	startRosterLms,
	toolKeyPem,
} from "../testing/fake-roster-lms.js";
import {
	dailyRosterTick,
	latestFourAm,
	startDailyRosterTimer,
} from "./daily-roster.js";
import { type RosterDeps, syncCourseRoster } from "./roster.js";

/**
 * The daily roster sync with a fake clock and a fake LMS (SPEC.md 5.2,
 * ADR 0058): what it syncs, what a failure changes, and when it alerts.
 */

let testDb: TestDb;
let lms: RosterLms;
let lines: Record<string, unknown>[];

beforeAll(async () => {
	lms = await startRosterLms();
	testDb = await createTestDb();
});

afterAll(async () => {
	await lms.close();
	await testDb.close();
});

beforeEach(async () => {
	lms.reset();
	await testDb.truncate();
});

function deps(): RosterDeps {
	const collected = collectingLogger("debug");
	lines = collected.lines;
	return {
		db: testDb.db,
		lti: { platforms: [lms.platform()], toolKeyPem },
		proxyUrl: null,
		log: collected.logger,
	};
}

/** `at` moved by whole local days, so a daylight-saving change cannot skip a 04:00. */
function daysLater(at: Date, days: number): Date {
	const moved = new Date(at);
	moved.setDate(moved.getDate() + days);
	return moved;
}

/** Run the tick `days` days from now; each later day is past another 04:00. */
function tickOnDay(days: number) {
	return dailyRosterTick(deps(), daysLater(new Date(), days));
}

async function course(courseId: string) {
	return testDb.db
		.selectFrom("lti_contexts")
		.select([
			"roster_sync_result",
			"roster_synced_at",
			"roster_failed_days",
			"roster_daily_at",
		])
		.where("id", "=", courseId)
		.executeTakeFirstOrThrow();
}

async function adminNotices() {
	return testDb.db
		.selectFrom("notifications")
		.select(["user_id", "title", "body"])
		.orderBy("id")
		.execute();
}

/** A course the daily job last tried in yesterday's window, so today's failure is a consecutive day. */
async function seed() {
	const admin = await insertTestUser(testDb.db, { role: "administrator" });
	const seeded = await seedRosterCourse(testDb.db, lms);
	await testDb.db
		.updateTable("lti_contexts")
		.set({ roster_daily_at: daysLater(latestFourAm(new Date()), -1).toISOString() })
		.where("id", "=", seeded.courseId)
		.execute();
	return { admin, ...seeded };
}

describe("latestFourAm", () => {
	test("is today's 04:00 from 04:00 on, and yesterday's before it", () => {
		const at = (h: number, m: number, s = 0) => new Date(2026, 11, 6, h, m, s);
		expect(latestFourAm(at(4, 0))).toEqual(at(4, 0));
		expect(latestFourAm(at(23, 59))).toEqual(at(4, 0));
		expect(latestFourAm(at(3, 59, 59))).toEqual(new Date(2026, 11, 5, 4, 0));
		expect(latestFourAm(new Date(2026, 0, 1, 1, 0))).toEqual(
			new Date(2025, 11, 31, 4, 0),
		);
	});
});

dbTest(
	"a due course syncs as the platform, and is not due again the same day",
	async () => {
		const { ivy, sam, courseId } = await seed();
		lms.members = [ivyOnRoster, { user_id: "sub-rosa", roles: [LEARNER] }];
		await tickOnDay(0);
		expect(await course(courseId)).toMatchObject({
			roster_sync_result: "ok",
			roster_failed_days: 0,
		});
		expect(await courseMemberships(testDb.db, courseId)).toEqual({
			[ivy]: "instructor",
		});
		const audit = await testDb.db
			.selectFrom("audit_events")
			.select(["actor", "target"])
			.where("action", "=", "course.member_removed")
			.executeTakeFirstOrThrow();
		expect(audit).toEqual({ actor: "platform", target: sam });

		await tickOnDay(0);
		expect(lms.memberHits).toBe(1);
		await tickOnDay(1);
		expect(lms.memberHits).toBe(2);
	},
);

dbTest("the due time is the latest 04:00 server local time", async () => {
	const { courseId } = await seed();
	lms.members = [ivyOnRoster, samOnRoster];
	const today4 = latestFourAm(new Date());
	const next4 = daysLater(today4, 1);
	const triedAt = (at: Date) =>
		testDb.db
			.updateTable("lti_contexts")
			.set({ roster_daily_at: at.toISOString() })
			.where("id", "=", courseId)
			.execute();

	// Tried one second before 04:00: due at 04:00, not a second earlier.
	await triedAt(new Date(next4.getTime() - 1000));
	await dailyRosterTick(deps(), new Date(next4.getTime() - 1));
	expect(lms.memberHits).toBe(0);
	await dailyRosterTick(deps(), next4);
	expect(lms.memberHits).toBe(1);
	expect((await course(courseId)).roster_daily_at).toEqual(next4);

	// Tried exactly at 04:00 is not due until the next 04:00.
	await triedAt(today4);
	await dailyRosterTick(deps(), new Date(next4.getTime() - 1));
	expect(lms.memberHits).toBe(1);
});

dbTest(
	"a closed course is skipped; its instructors may still sync by hand",
	async () => {
		const { courseId } = await seed();
		await testDb.db
			.updateTable("lti_contexts")
			.set({ closed_at: new Date().toISOString() })
			.where("id", "=", courseId)
			.execute();
		const before = (await course(courseId)).roster_daily_at;
		await tickOnDay(1);
		expect(lms.tokenHits + lms.memberHits).toBe(0);
		expect(await course(courseId)).toMatchObject({
			roster_synced_at: null,
			roster_daily_at: before,
		});
	},
);

dbTest("a course with no roster URL is never picked", async () => {
	const { courseId } = await seed();
	await testDb.db
		.updateTable("lti_contexts")
		.set({ nrps_url: null })
		.where("id", "=", courseId)
		.execute();
	await tickOnDay(1);
	expect(lms.tokenHits).toBe(0);
});

dbTest(
	"a failure changes nothing; two failed days alert the administrators once",
	async () => {
		const { admin, ivy, sam, courseId } = await seed();
		lms.membersStatus = 500;
		lms.members = [ivyOnRoster];

		await tickOnDay(0);
		expect(await course(courseId)).toMatchObject({
			roster_sync_result: "fetch_failed",
			roster_failed_days: 1,
		});
		expect(await courseMemberships(testDb.db, courseId)).toEqual({
			[ivy]: "instructor",
			[sam]: "student",
		});
		expect(await adminNotices()).toEqual([]);

		await tickOnDay(1);
		expect((await course(courseId)).roster_failed_days).toBe(2);
		const notices = await adminNotices();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatchObject({
			user_id: admin,
			title: "Course roster not syncing",
		});
		expect(notices[0]?.body).toContain("CS 101 (Test LMS)");

		await tickOnDay(2);
		await tickOnDay(3);
		expect((await course(courseId)).roster_failed_days).toBe(4);
		expect(await adminNotices()).toHaveLength(1);
	},
);

dbTest(
	"a first failure at 03:55 and another at 04:05 are one failed day, not two",
	async () => {
		const { courseId } = await seed();
		await testDb.db
			.updateTable("lti_contexts")
			.set({ roster_daily_at: null })
			.where("id", "=", courseId)
			.execute();
		lms.membersStatus = 500;
		const today4 = latestFourAm(new Date());
		const next4 = daysLater(today4, 1);
		await dailyRosterTick(deps(), new Date(next4.getTime() - 5 * 60_000));
		expect((await course(courseId)).roster_failed_days).toBe(0);
		await dailyRosterTick(deps(), new Date(next4.getTime() + 5 * 60_000));
		expect((await course(courseId)).roster_failed_days).toBe(1);
		expect(await adminNotices()).toEqual([]);
		// The next morning is the second consecutive failed day.
		await dailyRosterTick(deps(), new Date(daysLater(next4, 1).getTime() + 5 * 60_000));
		expect((await course(courseId)).roster_failed_days).toBe(2);
		expect((await adminNotices()).map((n) => n.title)).toEqual([
			"Course roster not syncing",
		]);
		expect(lms.memberHits).toBe(3);
	},
);

dbTest("a failure after a missed day does not count as a consecutive day", async () => {
	const { courseId } = await seed();
	await testDb.db
		.updateTable("lti_contexts")
		.set({ roster_failed_days: 1 })
		.where("id", "=", courseId)
		.execute();
	lms.membersStatus = 500;
	// The job last tried yesterday; skipping today, it fails again the day after.
	await tickOnDay(1);
	expect((await course(courseId)).roster_failed_days).toBe(1);
	expect(await adminNotices()).toEqual([]);
});

dbTest(
	"a success resets the count, so a later failure starts again from one",
	async () => {
		const { courseId } = await seed();
		lms.membersStatus = 500;
		await tickOnDay(0);
		lms.membersStatus = 200;
		lms.members = [ivyOnRoster, samOnRoster];
		await tickOnDay(1);
		expect((await course(courseId)).roster_failed_days).toBe(0);
		lms.membersStatus = 500;
		await tickOnDay(2);
		expect((await course(courseId)).roster_failed_days).toBe(1);
		expect(await adminNotices()).toEqual([]);
	},
);

dbTest(
	"a partial roster (a later page fails) applies nothing and counts a day",
	async () => {
		const { ivy, sam, courseId } = await seed();
		// A wrong-course answer stands for any page that breaks the fetch midway.
		lms.contextId = "another-course";
		lms.members = [ivyOnRoster];
		await tickOnDay(0);
		expect(await course(courseId)).toMatchObject({
			roster_sync_result: "invalid",
			roster_failed_days: 1,
		});
		expect(await courseMemberships(testDb.db, courseId)).toEqual({
			[ivy]: "instructor",
			[sam]: "student",
		});
	},
);

dbTest(
	"a roster with no instructor is refused and alerts naming the course",
	async () => {
		const { ivy, sam, courseId } = await seed();
		lms.members = [samOnRoster];
		await tickOnDay(0);
		expect(await course(courseId)).toMatchObject({
			roster_sync_result: "no_instructor",
			roster_failed_days: 1,
		});
		expect(await courseMemberships(testDb.db, courseId)).toEqual({
			[ivy]: "instructor",
			[sam]: "student",
		});
		const notices = await adminNotices();
		expect(notices.map((n) => n.title)).toEqual(["Course roster refused"]);
		expect(notices[0]?.body).toContain("CS 101 (Test LMS)");

		// Not due again the same day, so no second alert.
		await tickOnDay(0);
		expect(await adminNotices()).toHaveLength(1);
	},
);

dbTest("a failed sync by hand does not count toward the two-day alert", async () => {
	const { courseId } = await seed();
	await testDb.db
		.updateTable("lti_contexts")
		.set({ roster_failed_days: 1, roster_sync_result: "fetch_failed" })
		.where("id", "=", courseId)
		.execute();
	lms.membersStatus = 500;
	await syncCourseRoster(deps(), courseId, "user:someone");
	expect((await course(courseId)).roster_failed_days).toBe(1);
	expect(await adminNotices()).toEqual([]);
});

dbTest(
	"a failed sync by hand after 04:00 does not stop that day's daily run",
	async () => {
		const { courseId } = await seed();
		lms.membersStatus = 500;
		await syncCourseRoster(deps(), courseId, "user:someone");
		expect((await course(courseId)).roster_sync_result).toBe("fetch_failed");
		await tickOnDay(0);
		expect(lms.memberHits).toBe(2);
		expect((await course(courseId)).roster_failed_days).toBe(1);
		await tickOnDay(1);
		expect((await course(courseId)).roster_failed_days).toBe(2);
		expect((await adminNotices()).map((n) => n.title)).toEqual([
			"Course roster not syncing",
		]);
	},
);

dbTest(
	"a daily attempt that stops on staleness counts neither way, and is not tried again that day",
	async () => {
		const { sam, courseId } = await seed();
		lms.members = [ivyOnRoster, samOnRoster];
		const touch = () =>
			testDb.db.transaction().execute(async (trx) => {
				await trx
					.updateTable("lti_contexts")
					.set({ updated_at: new Date().toISOString() })
					.where("id", "=", courseId)
					.execute();
				await trx
					.updateTable("lti_memberships")
					.set({ last_launch_at: new Date().toISOString() })
					.where("user_id", "=", sam)
					.execute();
			});
		const first = lms.hold();
		const tick = tickOnDay(0);
		await first.reached;
		const second = lms.hold();
		await touch();
		first.release();
		await second.reached;
		await touch();
		second.release();
		await tick;
		expect(await course(courseId)).toMatchObject({
			roster_sync_result: null,
			roster_synced_at: null,
			roster_failed_days: 0,
		});
		expect((await course(courseId)).roster_daily_at).not.toBeNull();
		await tickOnDay(0);
		expect(lms.memberHits).toBe(2);
		await tickOnDay(1);
		expect((await course(courseId)).roster_sync_result).toBe("ok");
	},
);

dbTest(
	"a course this API cannot sync is passed over without counting a failure",
	async () => {
		const { courseId } = await seed();
		// A second course whose platform this API does not know: the sync is unavailable.
		const other = await testDb.db
			.insertInto("lti_contexts")
			.values({
				platform_issuer: "https://unknown.test.invalid",
				context_id: "x",
				title: "Other",
				platform_name: "Other LMS",
				nrps_url: "https://unknown.test.invalid/members",
				platform_client_id: "c",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		lms.members = [ivyOnRoster, samOnRoster];
		await tickOnDay(0);
		expect((await course(courseId)).roster_sync_result).toBe("ok");
		expect((await course(other.id)).roster_failed_days).toBe(0);
		expect(lines.filter((line) => line.msg === "daily roster sync error")).toEqual([]);
	},
);

test("the timer ticks every ten minutes, one tick at a time, and stops", async () => {
	vi.useFakeTimers();
	try {
		const select = vi.fn(() => {
			throw new Error("database down");
		});
		const collected = collectingLogger("debug");
		const stop = startDailyRosterTimer({
			db: { selectFrom: select } as unknown as RosterDeps["db"],
			lti: undefined,
			proxyUrl: null,
			log: collected.logger,
		});
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(select).toHaveBeenCalledTimes(1);
		expect(collected.lines.some((line) => line.msg === "daily roster sync error")).toBe(
			true,
		);
		stop();
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		expect(select).toHaveBeenCalledTimes(1);
	} finally {
		vi.useRealTimers();
	}
});
