import {
	dbTest,
	insertTestLtiMembership,
	insertTestLtiUser,
	insertTestUser,
} from "@portikus/db/testing";
import { describe, expect } from "vitest";
import { useApiWorld } from "../testing/test-support.js";
import { effectiveProfile, setCourseProfile } from "./profile.js";

/** Which profile a person gets, and the audited change of a course's profile (SPEC.md §8.7). */

const world = useApiWorld({ mock: false, server: false });

/** A course with this profile, taught by an instructor of its own; returns its id and context id. */
async function course(contextId: string, profile: "agentic" | "traditional") {
	const teacher = await insertTestLtiUser(world.db, undefined, { role: "instructor" });
	const id = await insertTestLtiMembership(world.db, teacher, {
		contextId,
		role: "instructor",
	});
	await world.db
		.updateTable("lti_contexts")
		.set({ profile })
		.where("id", "=", id)
		.execute();
	return { id, contextId };
}

/** A student-role user with a student seat in each given course. */
async function student(...courses: Array<{ contextId: string }>) {
	const id = await insertTestLtiUser(world.db);
	for (const { contextId } of courses) {
		await insertTestLtiMembership(world.db, id, { contextId });
	}
	return { id, role: "student" as const };
}

describe("effectiveProfile", () => {
	dbTest("a user in no course gets the whole interface", async () => {
		expect(await effectiveProfile(world.db, await student())).toBe("agentic");
	});

	dbTest("a student of a Traditional course gets Traditional", async () => {
		const cs = await course("cs", "traditional");
		expect(await effectiveProfile(world.db, await student(cs))).toBe("traditional");
	});

	dbTest("a student of an Agentic course gets Agentic", async () => {
		const cs = await course("cs", "agentic");
		expect(await effectiveProfile(world.db, await student(cs))).toBe("agentic");
	});

	dbTest("the fullest profile among several courses wins", async () => {
		const plain = await course("plain", "traditional");
		const rich = await course("rich", "agentic");
		const other = await course("other", "traditional");
		expect(await effectiveProfile(world.db, await student(plain, rich))).toBe(
			"agentic",
		);
		expect(await effectiveProfile(world.db, await student(plain, other))).toBe(
			"traditional",
		);
	});

	dbTest(
		"only student memberships count: teaching an Agentic course does not lift a student seat",
		async () => {
			const taught = await course("taught", "agentic");
			const studied = await course("studied", "traditional");
			const id = await insertTestLtiUser(world.db);
			await insertTestLtiMembership(world.db, id, {
				contextId: taught.contextId,
				role: "instructor",
			});
			await insertTestLtiMembership(world.db, id, { contextId: studied.contextId });
			expect(await effectiveProfile(world.db, { id, role: "student" })).toBe(
				"traditional",
			);
		},
	);

	dbTest(
		"an instructor or administrator always gets Agentic, even with a student seat",
		async () => {
			const cs = await course("cs", "traditional");
			for (const role of ["instructor", "administrator"] as const) {
				const id = await insertTestUser(world.db, { role });
				await insertTestLtiMembership(world.db, id, { contextId: cs.contextId });
				expect(await effectiveProfile(world.db, { id, role })).toBe("agentic");
			}
		},
	);
});

describe("setCourseProfile", () => {
	dbTest("changes the profile and audits from and to", async () => {
		const cs = await course("cs", "agentic");
		const actor = await insertTestUser(world.db, { role: "administrator" });
		const result = await setCourseProfile(world.db, {
			courseId: cs.id,
			profile: "traditional",
			actorUserId: actor,
		});
		expect(result).toEqual({ id: cs.id, profile: "traditional" });

		const stored = await world.db
			.selectFrom("lti_contexts")
			.select("profile")
			.where("id", "=", cs.id)
			.executeTakeFirstOrThrow();
		expect(stored.profile).toBe("traditional");

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "course.profile_changed")
			.execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			actor: `user:${actor}`,
			target: cs.id,
			result: "ok",
			metadata: { from: "agentic", to: "traditional" },
		});
	});

	dbTest("setting the profile it already has writes no audit row", async () => {
		const cs = await course("cs", "traditional");
		const actor = await insertTestUser(world.db, { role: "administrator" });
		const result = await setCourseProfile(world.db, {
			courseId: cs.id,
			profile: "traditional",
			actorUserId: actor,
		});
		expect(result).toEqual({ id: cs.id, profile: "traditional" });
		const rows = await world.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "course.profile_changed")
			.execute();
		expect(rows).toEqual([]);
	});

	dbTest("a course that does not exist is null and writes nothing", async () => {
		const actor = await insertTestUser(world.db, { role: "administrator" });
		const result = await setCourseProfile(world.db, {
			courseId: crypto.randomUUID(),
			profile: "traditional",
			actorUserId: actor,
		});
		expect(result).toBeNull();
		const rows = await world.db.selectFrom("audit_events").select("id").execute();
		expect(rows).toEqual([]);
	});

	dbTest("the change rolls back when the audit row cannot be written", async () => {
		const cs = await course("cs", "agentic");
		// PostgreSQL text cannot hold a NUL byte, so the audit insert fails.
		await expect(
			setCourseProfile(world.db, {
				courseId: cs.id,
				profile: "traditional",
				actorUserId: "bad\u0000actor",
			}),
		).rejects.toThrow();
		const stored = await world.db
			.selectFrom("lti_contexts")
			.select("profile")
			.where("id", "=", cs.id)
			.executeTakeFirstOrThrow();
		expect(stored.profile).toBe("agentic");
	});
});
