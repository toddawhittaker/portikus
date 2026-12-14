import { dbDescribe } from "@portikus/db/testing";
import { expect, test } from "vitest";
import { useApiWorld } from "../testing/test-support.js";
import { claimInvitation } from "./invitations.js";

/** An invitation is claimed atomically and admits exactly once (SPEC.md sections 5.3 and 24.13). */

dbDescribe("claiming an invitation", () => {
	const world = useApiWorld({ mock: false, server: false });

	function signIn(subject: string) {
		return claimInvitation(world.db, {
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
		await world.db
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
		const users = await world.db.selectFrom("users").select("id").execute();
		expect(users).toHaveLength(1);
		const invitation = await world.db
			.selectFrom("account_invitations")
			.select("claimed_by")
			.where("email", "=", "new@example.edu")
			.executeTakeFirstOrThrow();
		expect(invitation.claimed_by).toBe(users[0]?.id);
	});
});
