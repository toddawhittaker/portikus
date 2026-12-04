import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { claimInvitation } from "./invitations.js";

/** An invitation is claimed atomically and admits exactly once (SPEC.md sections 5.3 and 24.13). */

dbDescribe("claiming an invitation", () => {
	let t: TestDb;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	function signIn(subject: string) {
		return claimInvitation(t.db, {
			identity: {
				issuer: "https://idp.example.test",
				subject,
				email: "new@example.edu",
				displayName: "New Student",
				preferredUsername: null,
			},
			providerRole: "student",
			emailVerified: true,
		});
	}

	test("racing claims of one invitation: exactly one succeeds", async () => {
		await t.db
			.insertInto("account_invitations")
			.values({
				email: "new@example.edu",
				display_name: "New Student",
				role: "student",
			})
			.execute();
		const results = await Promise.all(
			Array.from({ length: 4 }, (_, i) => signIn(`subject-${i}`)),
		);
		expect(results.filter((r) => r !== null)).toHaveLength(1);
		const users = await t.db.selectFrom("users").select("id").execute();
		expect(users).toHaveLength(1);
		const invitation = await t.db
			.selectFrom("account_invitations")
			.select("claimed_by")
			.where("email", "=", "new@example.edu")
			.executeTakeFirstOrThrow();
		expect(invitation.claimed_by).toBe(users[0]?.id);
	});
});
