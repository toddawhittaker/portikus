import type { LtiPlatform } from "@portikus/auth";
import {
	createTestDb,
	dbTest,
	insertTestLtiUser,
	type TestDb,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import {
	courseMemberships,
	INSTRUCTOR,
	ivyOnRoster,
	LEARNER,
	LMS_ISSUER,
	type RosterLms,
	samOnRoster,
	seedRosterCourse,
	startRosterLms,
	toolKeyPem,
} from "../testing/fake-roster-lms.js";
import { type RosterDeps, syncCourseRoster } from "./roster.js";

/**
 * Roster sync's guards against the wrong destination, the wrong course and
 * a roster fetched before a newer launch (SPEC.md 5.2, 24.1; ADR 0058).
 */

let testDb: TestDb;
let lms: RosterLms;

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

function deps(platform: LtiPlatform = lms.platform()): RosterDeps {
	return {
		db: testDb.db,
		lti: { platforms: [platform], toolKeyPem },
		proxyUrl: null,
		log: collectingLogger("debug").logger,
	};
}

function sync(courseId: string, platform?: LtiPlatform) {
	return syncCourseRoster(deps(platform), courseId, "user:test");
}

async function setRosterUrl(courseId: string, url: string) {
	await testDb.db
		.updateTable("lti_contexts")
		.set({ nrps_url: url })
		.where("id", "=", courseId)
		.execute();
}

async function course(courseId: string) {
	return testDb.db
		.selectFrom("lti_contexts")
		.select(["roster_sync_result", "roster_synced_at"])
		.where("id", "=", courseId)
		.executeTakeFirstOrThrow();
}

async function syncAudits() {
	return testDb.db
		.selectFrom("audit_events")
		.select(["result", "metadata"])
		.where("action", "=", "course.roster_synced")
		.execute();
}

/** What a launch writes in its one transaction: the course touched and the membership refreshed. */
async function launchMoves(courseId: string, userId: string, role: string) {
	await testDb.db.transaction().execute(async (trx) => {
		await trx
			.updateTable("lti_contexts")
			.set({ updated_at: new Date().toISOString() })
			.where("id", "=", courseId)
			.execute();
		await trx
			.updateTable("lti_memberships")
			.set({ role, last_launch_at: new Date().toISOString() })
			.where("context_id", "=", courseId)
			.where("user_id", "=", userId)
			.execute();
	});
}

dbTest(
	"a roster on an unapproved origin gets no token request and applies nothing",
	async () => {
		const { ivy, sam, courseId } = await seedRosterCourse(testDb.db, lms);
		await setRosterUrl(courseId, "https://elsewhere.test.invalid/members");
		lms.members = [ivyOnRoster];
		const run = await sync(courseId);
		expect(run.outcome).toBe("invalid");
		expect(run.response.roster.result).toBe("invalid");
		expect(lms.tokenHits + lms.memberHits).toBe(0);
		expect(await courseMemberships(testDb.db, courseId)).toEqual({
			[ivy]: "instructor",
			[sam]: "student",
		});
		expect(await syncAudits()).toEqual([
			{ result: "failed", metadata: { result: "invalid" } },
		]);
	},
);

dbTest(
	"a roster whose next page link cannot be read is invalid and removes nobody",
	async () => {
		const { ivy, sam, courseId } = await seedRosterCourse(testDb.db, lms);
		// Sam is on the page the link fails to name; read as the whole roster,
		// this first page would remove him.
		lms.members = [ivyOnRoster];
		lms.link = '<http://[not-a-host/p2>; rel="next"';
		const run = await sync(courseId);
		expect(run.outcome).toBe("invalid");
		expect(await courseMemberships(testDb.db, courseId)).toEqual({
			[ivy]: "instructor",
			[sam]: "student",
		});
		expect((await course(courseId)).roster_sync_result).toBe("invalid");
		expect(await syncAudits()).toEqual([
			{ result: "failed", metadata: { result: "invalid" } },
		]);
	},
);

dbTest("an origin the registration lists in serviceOrigins is approved", async () => {
	const { courseId } = await seedRosterCourse(testDb.db, lms);
	// The same server under another name is another origin.
	const other = lms.url.replace("127.0.0.1", "localhost");
	await setRosterUrl(courseId, `${other}/members`);
	lms.members = [ivyOnRoster, samOnRoster];

	expect((await sync(courseId)).outcome).toBe("invalid");
	expect(lms.tokenHits).toBe(0);

	const run = await sync(courseId, lms.platform({ serviceOrigins: [other] }));
	expect(run.outcome).toBe("ok");
	expect(lms.memberHits).toBe(1);
});

dbTest("a roster for another course changes no membership", async () => {
	const { ivy, sam, courseId } = await seedRosterCourse(testDb.db, lms);
	await testDb.db
		.insertInto("lti_roster_members")
		.values({
			context_id: courseId,
			subject: "sub-old",
			display_name: "Old",
			role: "student",
		})
		.execute();
	lms.contextId = "cs240";
	// Applied, this roster would remove Sam and promote nobody.
	lms.members = [ivyOnRoster, { user_id: "sub-new", roles: [LEARNER] }];
	const run = await sync(courseId);
	expect(run.outcome).toBe("invalid");
	expect(run.response).toMatchObject({ matched: 0, removed: 0, notStarted: 0 });
	expect(await courseMemberships(testDb.db, courseId)).toEqual({
		[ivy]: "instructor",
		[sam]: "student",
	});
	const rows = await testDb.db
		.selectFrom("lti_roster_members")
		.select("subject")
		.execute();
	expect(rows).toEqual([{ subject: "sub-old" }]);
});

dbTest("a roster that names no course is refused the same way", async () => {
	const { courseId } = await seedRosterCourse(testDb.db, lms);
	lms.contextId = null;
	lms.members = [ivyOnRoster];
	expect((await sync(courseId)).outcome).toBe("invalid");
});

dbTest(
	"a roster fetched before a launch is not applied; the retry applies the newer roster",
	async () => {
		const { ivy, sam, courseId } = await seedRosterCourse(testDb.db, lms);
		// The roster as first fetched has dropped Sam.
		lms.members = [ivyOnRoster];
		const first = lms.hold();
		const running = sync(courseId);
		await first.reached;
		// Sam launches as a teaching assistant, and the LMS now lists him.
		await launchMoves(courseId, sam, "instructor");
		lms.members = [ivyOnRoster, { user_id: "sub-sam", roles: [INSTRUCTOR] }];
		first.release();

		const run = await running;
		expect(run.outcome).toBe("ok");
		expect(lms.memberHits).toBe(2);
		expect(await courseMemberships(testDb.db, courseId)).toEqual({
			[ivy]: "instructor",
			[sam]: "instructor",
		});
		const removed = await testDb.db
			.selectFrom("audit_events")
			.select("target")
			.where("action", "=", "course.member_removed")
			.execute();
		expect(removed).toEqual([]);
	},
);

dbTest(
	"a source that changes during both fetches applies and records nothing",
	async () => {
		const { ivy, sam, courseId } = await seedRosterCourse(testDb.db, lms);
		lms.members = [ivyOnRoster];
		const first = lms.hold();
		const running = sync(courseId);
		await first.reached;
		const second = lms.hold();
		// A launch from a new roster URL on the same LMS.
		await testDb.db
			.updateTable("lti_contexts")
			.set({ nrps_url: `${lms.url}/members?v=2` })
			.where("id", "=", courseId)
			.execute();
		first.release();
		await second.reached;
		await launchMoves(courseId, sam, "student");
		second.release();

		const run = await running;
		expect(run.outcome).toBe("stale");
		expect(run.response).toMatchObject({ matched: 0, removed: 0 });
		expect(await courseMemberships(testDb.db, courseId)).toEqual({
			[ivy]: "instructor",
			[sam]: "student",
		});
		expect(await course(courseId)).toEqual({
			roster_sync_result: null,
			roster_synced_at: null,
		});
		expect(await syncAudits()).toEqual([]);
	},
);

dbTest("a failed fetch that went stale is not recorded or counted", async () => {
	const { sam, courseId } = await seedRosterCourse(testDb.db, lms);
	lms.membersStatus = 500;
	const first = lms.hold();
	const running = sync(courseId);
	await first.reached;
	const second = lms.hold();
	await launchMoves(courseId, sam, "student");
	first.release();
	await second.reached;
	await launchMoves(courseId, sam, "student");
	second.release();

	expect((await running).outcome).toBe("stale");
	expect((await course(courseId)).roster_sync_result).toBeNull();
	expect(await syncAudits()).toEqual([]);
});

dbTest("a member removed in Portikus is not listed as not started", async () => {
	const { courseId } = await seedRosterCourse(testDb.db, lms);
	const rosa = await insertTestLtiUser(testDb.db, LMS_ISSUER, {
		oidc_subject: "sub-rosa",
	});
	await testDb.db
		.insertInto("lti_membership_removals")
		.values({ context_id: courseId, user_id: rosa })
		.execute();
	lms.members = [
		ivyOnRoster,
		samOnRoster,
		{ user_id: "sub-rosa", roles: [LEARNER] },
		{ user_id: "sub-ned", roles: [LEARNER] },
	];
	const run = await sync(courseId);
	expect(run.outcome).toBe("ok");
	expect(run.response.notStarted).toBe(1);
	const rows = await testDb.db
		.selectFrom("lti_roster_members")
		.select("subject")
		.execute();
	expect(rows).toEqual([{ subject: "sub-ned" }]);
	const memberships = await courseMemberships(testDb.db, courseId);
	expect(memberships[rosa]).toBeUndefined();
});
