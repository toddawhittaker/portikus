import {
	createTestDb,
	dbTest,
	insertTestLtiMembership,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import type { FastifyRequest } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest";
import {
	liveHelpAudience,
	shareAudience,
	sharesCourseWith,
	taughtCourseId,
	teachesCourse,
	teachesCourseAsInstructor,
} from "./membership.js";

let testDb: TestDb;

beforeAll(async () => {
	testDb = await createTestDb();
});

afterAll(async () => {
	await testDb.close();
});

beforeEach(async () => {
	await testDb.truncate();
});

/** Two courses: Ivy teaches CS 101, where Sam studies; Olga teaches CS 202, where Pat studies. */
async function seed() {
	const db = testDb.db;
	const ivy = await insertTestUser(db, { role: "instructor" });
	const sam = await insertTestUser(db);
	const olga = await insertTestUser(db, { role: "instructor" });
	const pat = await insertTestUser(db);
	const cs101 = await insertTestLtiMembership(db, ivy, {
		contextId: "cs101",
		role: "instructor",
	});
	await insertTestLtiMembership(db, sam, { contextId: "cs101" });
	const cs202 = await insertTestLtiMembership(db, olga, {
		contextId: "cs202",
		role: "instructor",
	});
	await insertTestLtiMembership(db, pat, { contextId: "cs202" });
	return { ivy, sam, olga, pat, cs101, cs202 };
}

describe("teachesCourse", () => {
	dbTest("is true only for an instructor of that course", async () => {
		const { ivy, sam, olga, cs101 } = await seed();
		const db = testDb.db;
		expect(await teachesCourse(db, { userId: ivy, courseId: cs101 })).toBe(true);
		// A student of the course, and an instructor of another course, do not teach it.
		expect(await teachesCourse(db, { userId: sam, courseId: cs101 })).toBe(false);
		expect(await teachesCourse(db, { userId: olga, courseId: cs101 })).toBe(false);
		expect(
			await teachesCourse(db, {
				userId: ivy,
				courseId: "00000000-0000-4000-8000-000000000000",
			}),
		).toBe(false);
	});

	dbTest("ignores the account role; only the membership counts", async () => {
		const { cs101 } = await seed();
		const admin = await insertTestUser(testDb.db, { role: "administrator" });
		expect(await teachesCourse(testDb.db, { userId: admin, courseId: cs101 })).toBe(
			false,
		);
	});
});

describe("sharesCourseWith", () => {
	dbTest("is true for a member of a course the instructor teaches", async () => {
		const { ivy, sam, cs101 } = await seed();
		expect(
			await sharesCourseWith(testDb.db, {
				instructorId: ivy,
				memberId: sam,
				courseId: cs101,
			}),
		).toBe(true);
	});

	dbTest("is false across courses", async () => {
		const { ivy, sam, olga, pat, cs101, cs202 } = await seed();
		const db = testDb.db;
		// Pat is not in Ivy's course.
		expect(
			await sharesCourseWith(db, { instructorId: ivy, memberId: pat, courseId: cs101 }),
		).toBe(false);
		// Olga teaches CS 202, which Sam is not in.
		expect(
			await sharesCourseWith(db, {
				instructorId: olga,
				memberId: sam,
				courseId: cs202,
			}),
		).toBe(false);
		// Naming the member's own course does not help an instructor who does not teach it.
		expect(
			await sharesCourseWith(db, {
				instructorId: olga,
				memberId: sam,
				courseId: cs101,
			}),
		).toBe(false);
		// Ivy teaches CS 101, but the course named must be that one.
		expect(
			await sharesCourseWith(db, { instructorId: ivy, memberId: sam, courseId: cs202 }),
		).toBe(false);
	});

	dbTest("is false for a student looking at a classmate", async () => {
		const { sam, cs101 } = await seed();
		const classmate = await insertTestUser(testDb.db);
		await insertTestLtiMembership(testDb.db, classmate, { contextId: "cs101" });
		expect(
			await sharesCourseWith(testDb.db, {
				instructorId: sam,
				memberId: classmate,
				courseId: cs101,
			}),
		).toBe(false);
	});

	dbTest("is false once the member's membership is removed", async () => {
		const { ivy, sam, cs101 } = await seed();
		await testDb.db
			.deleteFrom("lti_memberships")
			.where("context_id", "=", cs101)
			.where("user_id", "=", sam)
			.execute();
		expect(
			await sharesCourseWith(testDb.db, {
				instructorId: ivy,
				memberId: sam,
				courseId: cs101,
			}),
		).toBe(false);
	});
});

describe("shareAudience", () => {
	dbTest(
		"lists each of the user's courses with its other instructors, by name",
		async () => {
			const db = testDb.db;
			const sam = await insertTestUser(db, { display_name: "Sam" });
			const ivy = await insertTestUser(db, { display_name: "Ivy", role: "instructor" });
			const ian = await insertTestUser(db, { display_name: "Ian", role: "instructor" });
			const olga = await insertTestUser(db, {
				display_name: "Olga",
				role: "instructor",
			});
			const cleo = await insertTestUser(db, { display_name: "Cleo" });
			const memberships = [
				[sam, "cs101", "CS 101", "student"],
				[ivy, "cs101", "CS 101", "instructor"],
				[ian, "cs101", "CS 101", "instructor"],
				[cleo, "cs101", "CS 101", "student"],
				// Sam teaches this one, and is not their own audience.
				[sam, "lab", "Algorithms Lab", "instructor"],
				[olga, "other", "CS 999", "instructor"],
			] as const;
			for (const [user, contextId, title, role] of memberships) {
				await insertTestLtiMembership(db, user, { contextId, title, role });
			}
			expect(await shareAudience(db, sam)).toEqual([
				{
					courseId: expect.any(String),
					courseTitle: "Algorithms Lab",
					instructors: [],
				},
				{
					courseId: expect.any(String),
					courseTitle: "CS 101",
					instructors: ["Ian", "Ivy"],
				},
			]);
			expect(await shareAudience(db, olga)).toEqual([
				{ courseId: expect.any(String), courseTitle: "CS 999", instructors: [] },
			]);
			expect(await shareAudience(db, await insertTestUser(db))).toEqual([]);
		},
	);
});

describe("taughtCourseId", () => {
	const asRequest = (userId: string, params: unknown) =>
		({ user: { id: userId }, params }) as unknown as FastifyRequest;

	dbTest("gives the course id only to its instructor", async () => {
		const { ivy, sam, cs101 } = await seed();
		const db = testDb.db;
		expect(await taughtCourseId(db, asRequest(ivy, { courseId: cs101 }))).toBe(cs101);
		expect(await taughtCourseId(db, asRequest(sam, { courseId: cs101 }))).toBeNull();
		// A malformed id is treated like a course that does not exist.
		expect(await taughtCourseId(db, asRequest(ivy, { courseId: "cs101" }))).toBeNull();
	});
});

describe("an administrator who keeps a teaching membership (SPEC.md section 5.2)", () => {
	async function promote(userId: string) {
		await testDb.db
			.updateTable("users")
			.set({ role: "administrator" })
			.where("id", "=", userId)
			.execute();
	}

	dbTest("shares no course with its students", async () => {
		const { ivy, sam, cs101 } = await seed();
		await promote(ivy);
		expect(
			await sharesCourseWith(testDb.db, {
				instructorId: ivy,
				memberId: sam,
				courseId: cs101,
			}),
		).toBe(false);
	});

	dbTest("is left out of the live help and share audiences", async () => {
		const { ivy, sam } = await seed();
		const ian = await insertTestUser(testDb.db, {
			display_name: "Ian",
			role: "instructor",
		});
		await insertTestLtiMembership(testDb.db, ian, {
			contextId: "cs101",
			role: "instructor",
		});
		await promote(ivy);
		const audience = await liveHelpAudience(testDb.db, sam);
		expect(audience.map((course) => course.instructors)).toEqual([
			[{ userId: ian, displayName: "Ian" }],
		]);
		expect((await shareAudience(testDb.db, sam))[0]?.instructors).toEqual(["Ian"]);
	});

	dbTest(
		"does not teach as an instructor, though it still sees the course",
		async () => {
			const { ivy, cs101 } = await seed();
			expect(
				await teachesCourseAsInstructor(testDb.db, { userId: ivy, courseId: cs101 }),
			).toBe(true);
			await promote(ivy);
			expect(
				await teachesCourseAsInstructor(testDb.db, { userId: ivy, courseId: cs101 }),
			).toBe(false);
			expect(await teachesCourse(testDb.db, { userId: ivy, courseId: cs101 })).toBe(
				true,
			);
		},
	);
});

describe("a closed course", () => {
	dbTest("is left out of the live help and share audiences (SPEC.md 5.2)", async () => {
		const { ivy, sam, cs101 } = await seed();
		const cs240 = await insertTestLtiMembership(testDb.db, ivy, {
			contextId: "cs240",
			role: "instructor",
		});
		await insertTestLtiMembership(testDb.db, sam, { contextId: "cs240" });
		expect(
			(await liveHelpAudience(testDb.db, sam)).map((c) => c.courseId).sort(),
		).toEqual([cs101, cs240].sort());
		await testDb.db
			.updateTable("lti_contexts")
			.set({ closed_at: new Date().toISOString() })
			.where("id", "=", cs101)
			.execute();
		expect((await liveHelpAudience(testDb.db, sam)).map((c) => c.courseId)).toEqual([
			cs240,
		]);
		expect((await shareAudience(testDb.db, sam)).map((c) => c.courseId)).toEqual([
			cs240,
		]);
		// Its instructor still teaches it.
		expect(await teachesCourse(testDb.db, { userId: ivy, courseId: cs101 })).toBe(true);
	});
});
