import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiMembership,
	insertTestLtiUser,
	type TestDb,
} from "../testing.js";
import { down, up } from "./0087_retention_claim_key_share.js";

/**
 * A purge under way blocks a course reopen but not a launch's course upsert
 * (SPEC.md section 24.9).
 */

dbDescribe("migration 0087_retention_claim_key_share", () => {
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

	async function course(): Promise<{ user: string; course: string }> {
		const user = await insertTestLtiUser(t.db, undefined, { role: "student" });
		const course = await insertTestLtiMembership(t.db, user, {
			contextId: "course-0087",
			role: "student",
		});
		return { user, course };
	}

	/** Hold the claim, then run `statement` in another transaction without waiting. */
	async function blockedByClaim(user: string, statement: string): Promise<boolean> {
		return await t.db.transaction().execute(async (claim) => {
			await sql`select public.retention_claim_student(${user})`.execute(claim);
			try {
				await t.db.transaction().execute(async (other) => {
					await sql`set local lock_timeout = '200ms'`.execute(other);
					await sql.raw(statement).execute(other);
				});
				return false;
			} catch (error) {
				if (/lock timeout/.test(String(error))) return true;
				throw error;
			}
		});
	}

	/** The upsert a launch runs (apps/api/src/routes/lti.ts, recordMembership). */
	const launchUpsert = `
		insert into lti_contexts (platform_issuer, context_id, title, platform_name)
		select platform_issuer, context_id, 'Renamed', platform_name
			from lti_contexts where context_id = 'course-0087'
		on conflict (platform_issuer, context_id) do update
			set title = excluded.title, updated_at = now()`;
	const reopenLock =
		"select id from lti_contexts where context_id = 'course-0087' for update";

	test("a launch's course upsert is not blocked by a held claim", async () => {
		const { user } = await course();
		expect(await blockedByClaim(user, launchUpsert)).toBe(false);
	});

	test("a course reopen still waits for a held claim", async () => {
		const { user } = await course();
		expect(await blockedByClaim(user, reopenLock)).toBe(true);
	});

	test("down puts back the share lock that blocks the upsert", async () => {
		const { user } = await course();
		await down(raw());
		expect(await blockedByClaim(user, launchUpsert)).toBe(true);
		await up(raw());
		expect(await blockedByClaim(user, launchUpsert)).toBe(false);
	});
});
