import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiMembership,
	insertTestLtiUser,
	type TestDb,
} from "../testing.js";
import { down, up } from "./0086_retention_claim_courses.js";

/**
 * The retention claim locks the student's course rows, so a course reopen
 * waits for a purge under way (SPEC.md section 24.9).
 */

dbDescribe("migration 0086_retention_claim_courses", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	async function closedCourse(): Promise<{ user: string; course: string }> {
		const user = await insertTestLtiUser(t.db, undefined, { role: "student" });
		const course = await insertTestLtiMembership(t.db, user, {
			contextId: "course-0086",
			role: "student",
		});
		await sql`update lti_contexts set closed_at = now() - interval '800 days'
			where id = ${course}`.execute(t.db);
		return { user, course };
	}

	/** Claim the student, then try to lock the course row without waiting. */
	async function courseLockedByClaim(user: string, course: string): Promise<boolean> {
		return await t.db.transaction().execute(async (claim) => {
			await sql`select public.retention_claim_student(${user})`.execute(claim);
			try {
				await t.db.transaction().execute(async (other) => {
					await sql`select id from lti_contexts where id = ${course} for update nowait`.execute(
						other,
					);
				});
				return false;
			} catch (error) {
				if (/could not obtain lock/.test(String(error))) return true;
				throw error;
			}
		});
	}

	test("the claim locks the student's courses, and down puts back the old claim", async () => {
		const { user, course } = await closedCourse();
		expect(await courseLockedByClaim(user, course)).toBe(true);
		await down(raw());
		expect(await courseLockedByClaim(user, course)).toBe(false);
		await up(raw());
		expect(await courseLockedByClaim(user, course)).toBe(true);
	});

	test("the claim leaves another student's course unlocked", async () => {
		const { user } = await closedCourse();
		const otherUser = await insertTestLtiUser(t.db, undefined, { role: "student" });
		const other = await insertTestLtiMembership(t.db, otherUser, {
			contextId: "course-other-0086",
			role: "student",
		});
		expect(await courseLockedByClaim(user, other)).toBe(false);
	});

	test("the claim still answers whether the student may be deleted", async () => {
		const { user } = await closedCourse();
		const { rows } = await sql<{ ok: boolean }>`
			select public.retention_claim_student(${user}) as ok
		`.execute(t.db);
		// Closed long ago but never warned, so not deletable yet.
		expect(rows).toEqual([{ ok: false }]);
	});
});
