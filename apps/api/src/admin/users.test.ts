import { createSession, hashSessionToken, loadSession } from "@portikus/auth";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiUser,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { disableUser } from "./users.js";

/** Disabling a linked course account (SPEC.md sections 5.2, 5.3 and 20.1). */

dbDescribe("disableUser on a linked course account", () => {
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

	test("ends the sessions and previews launched through it; the SSO account's own sign-in stays", async () => {
		const db = t.db;
		const admin = await insertTestUser(db, { role: "administrator" });
		const sso = await insertTestUser(db);
		const course = await insertTestLtiUser(db, "https://lms.example.edu");
		await db
			.insertInto("account_links")
			.values({
				course_user_id: course,
				user_id: sso,
				platform_issuer: "https://lms.example.edu",
				archived_at: null,
			})
			.execute();
		const launch = await createSession(db, sso, 3600, {
			method: "lti",
			courseUserId: course,
		});
		const own = await createSession(db, sso, 3600, {
			method: "oidc",
			courseUserId: null,
		});
		const workspace = await db
			.insertInto("workspaces")
			.values({ owner_user_id: sso, label: "linked-ws", state: "running" })
			.returning("id")
			.executeTakeFirstOrThrow();
		await db
			.insertInto("preview_sessions")
			.values({
				token_hash: "preview-through-launch",
				user_id: sso,
				session_id: hashSessionToken(launch.token),
				workspace_id: workspace.id,
				port: 3000,
				preview_host: "p.example.edu",
			})
			.execute();

		const result = await disableUser(db, {
			actorId: admin,
			targetId: course,
			metadata: {},
		});
		expect(result).toEqual({ ok: true });

		const sessions = await db.selectFrom("sessions").select("id").execute();
		expect(sessions.map((row) => row.id)).toEqual([hashSessionToken(own.token)]);
		expect(await db.selectFrom("preview_sessions").select("id").execute()).toEqual([]);
		expect((await loadSession(db, own.token))?.id).toBe(sso);
		// A new SSO sign-in is untouched: the destination account stays enabled.
		const after = await db
			.selectFrom("users")
			.select("disabled_at")
			.where("id", "=", sso)
			.executeTakeFirstOrThrow();
		expect(after.disabled_at).toBeNull();
	});
});
