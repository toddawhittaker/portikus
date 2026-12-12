import { createApiKey, createOidcClient } from "@portikus/auth";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { Database } from "@portikus/db";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { toAuthOptions } from "../auth-options.js";
import { buildServer } from "../server.js";
import { inLockOrder } from "../testing/lock-order.js";
import { stubDex } from "../testing/stub-dex.js";
import { MATRIX_MOCK_USERS, PUBLIC_URL, testConfig } from "../testing/test-support.js";
import { KEY_STAFF_CHANGE_TITLE } from "./staff-changes.js";
import { listKeyStaffChanges, undoKeyStaffChanges } from "./staff-undo.js";

/**
 * Staff changes made with a key (SPEC.md sections 20.3, 20.4 and 24.11):
 * each raises one kept site alert naming the key, the action and the target;
 * the same change in a browser raises none; revoking or expiring the key
 * lists the changes still in effect and undoes the ones asked for, each with
 * its own audit rows.
 */

let testDb: TestDb;
let mock: MockOidcProvider;
let app: FastifyInstance;

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({
		users: MATRIX_MOCK_USERS,
		redirectUris: [`${PUBLIC_URL}/auth/callback`],
	});
});

afterAll(async () => {
	await testDb.close();
	await mock.close();
});

beforeEach(async () => {
	await testDb.truncate();
	const config = testConfig(mock.issuer);
	app = buildServer({
		db: testDb.db,
		config,
		logger: collectingLogger("debug").logger,
		oidc: createOidcClient(toAuthOptions(config)),
		dex: stubDex().dex,
	});
	await app.ready();
	return async () => {
		await app.close();
	};
});

async function signIn(user: string): Promise<{ jar: CookieJar; id: string }> {
	const jar = new CookieJar();
	await loginAs(app, user, jar);
	const me = await app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	return { jar, id: me.json().id };
}

function get(jar: CookieJar, url: string) {
	return app.inject({ method: "GET", url, headers: { cookie: jar.cookieHeader() } });
}

async function post(jar: CookieJar, url: string, payload: object = {}) {
	const res = await app.inject({
		method: "POST",
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
	jar.capture(res);
	return res;
}

async function makeKey(userId: string, name = "Robot") {
	const made = await createApiKey(testDb.db, userId, {
		name,
		scope: "destructive",
		periodDays: 30,
	});
	if (!made.ok) throw new Error(made.reason);
	return { id: made.key.id, secret: made.secret, prefix: made.key.prefix };
}

function withKey(secret: string, url: string, payload?: object) {
	return app.inject({
		method: "POST",
		url,
		headers: { authorization: `Bearer ${secret}` },
		...(payload ? { payload } : {}),
	});
}

/** The key alerts each administrator holds. */
async function keyAlerts(adminId: string) {
	return testDb.db
		.selectFrom("notifications")
		.select(["body", "tone", "kept", "site_alert"])
		.where("user_id", "=", adminId)
		.where("title", "=", KEY_STAFF_CHANGE_TITLE)
		.execute();
}

async function roleOf(userId: string) {
	const row = await testDb.db
		.selectFrom("users")
		.select(["role", "granted_role", "disabled_at"])
		.where("id", "=", userId)
		.executeTakeFirstOrThrow();
	return row;
}

dbDescribe("the alert for a staff change made with a key", () => {
	test("a key-made administrator grant raises one kept site alert naming the key's name and prefix, the action and the target", async () => {
		const carol = await signIn("carol");
		const alice = await signIn("alice");
		const key = await makeKey(carol.id);
		const res = await withKey(key.secret, `/admin/users/${alice.id}/promote`);
		expect(res.statusCode, res.body).toBe(200);
		const alerts = await keyAlerts(carol.id);
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toMatchObject({ tone: "danger", kept: true, site_alert: true });
		expect(alerts[0]?.body).toContain(`"Robot" (${key.prefix})`);
		expect(alerts[0]?.body).toContain("granted the administrator role to");
		expect(alerts[0]?.body).toContain("Alice");
		// A repeat that changes nothing raises nothing.
		const again = await withKey(key.secret, `/admin/users/${alice.id}/promote`);
		expect(again.statusCode).toBe(200);
		expect(await keyAlerts(carol.id)).toHaveLength(1);
	});

	test("a browser-made grant raises no key alert", async () => {
		const carol = await signIn("carol");
		const alice = await signIn("alice");
		const bob = await signIn("bob");
		expect((await post(carol.jar, `/admin/users/${alice.id}/promote`)).statusCode).toBe(
			200,
		);
		expect(
			(await post(carol.jar, `/admin/users/${bob.id}/make-instructor`)).statusCode,
		).toBe(200);
		expect(await keyAlerts(carol.id)).toEqual([]);
	});

	test("an instructor grant, a staff invitation and a staff re-enable each alert; a student invitation does not", async () => {
		const carol = await signIn("carol");
		const alice = await signIn("alice");
		const ivy = await signIn("ivy");
		const key = await makeKey(carol.id);
		expect(
			(await withKey(key.secret, `/admin/users/${alice.id}/make-instructor`))
				.statusCode,
		).toBe(200);
		expect(
			(
				await withKey(key.secret, "/admin/invitations", {
					email: "sam@example.edu",
					name: "Sam",
					role: "administrator",
				})
			).statusCode,
		).toBe(201);
		expect(
			(
				await withKey(key.secret, "/admin/invitations", {
					email: "stu@example.edu",
					name: "Stu",
					role: "student",
				})
			).statusCode,
		).toBe(201);
		expect((await post(carol.jar, `/admin/users/${ivy.id}/disable`)).statusCode).toBe(
			200,
		);
		expect(
			(await withKey(key.secret, `/admin/users/${ivy.id}/enable`)).statusCode,
		).toBe(200);
		// Enabling an account that was never disabled changes nothing and raises nothing.
		expect(
			(await withKey(key.secret, `/admin/users/${ivy.id}/enable`)).statusCode,
		).toBe(200);
		const bodies = (await keyAlerts(carol.id)).map((a) => a.body);
		expect(bodies).toHaveLength(3);
		expect(bodies[0]).toContain("granted the instructor role to");
		expect(bodies[1]).toContain("invited sam@example.edu to join as an administrator");
		expect(bodies[2]).toContain("re-enabled the staff account of");
	});

	test("an administrator cannot delete it", async () => {
		const carol = await signIn("carol");
		const alice = await signIn("alice");
		const key = await makeKey(carol.id);
		await withKey(key.secret, `/admin/users/${alice.id}/promote`);
		const row = await testDb.db
			.selectFrom("notifications")
			.select("id")
			.where("user_id", "=", carol.id)
			.where("title", "=", KEY_STAFF_CHANGE_TITLE)
			.executeTakeFirstOrThrow();
		const cleared = await app.inject({
			method: "DELETE",
			url: "/me/notifications",
			headers: csrfHeaders(carol.jar, PUBLIC_URL),
		});
		expect(cleared.statusCode, cleared.body).toBeLessThan(300);
		const read = await app.inject({
			method: "PATCH",
			url: `/me/notifications/${row.id}`,
			headers: csrfHeaders(carol.jar, PUBLIC_URL),
			payload: { read: true },
		});
		expect(read.statusCode, read.body).toBe(200);
		expect(await keyAlerts(carol.id)).toHaveLength(1);
	});
});

dbDescribe("revoking or expiring a key lists and undoes its staff changes", () => {
	/** A key that granted, invited and re-enabled, plus one grant made in a browser. */
	async function world() {
		const carol = await signIn("carol");
		const alice = await signIn("alice");
		const bob = await signIn("bob");
		const ivy = await signIn("ivy");
		const key = await makeKey(carol.id);
		await withKey(key.secret, `/admin/users/${alice.id}/promote`);
		await withKey(key.secret, `/admin/users/${bob.id}/make-instructor`);
		const invited = await withKey(key.secret, "/admin/invitations", {
			email: "sam@example.edu",
			name: "Sam",
			role: "instructor",
		});
		await post(carol.jar, `/admin/users/${ivy.id}/disable`);
		await withKey(key.secret, `/admin/users/${ivy.id}/enable`);
		return { carol, alice, bob, ivy, key, invitationId: invited.json().id as string };
	}

	test("the list holds only changes still in effect", async () => {
		const { carol, alice, bob, ivy, key, invitationId } = await world();
		const before = await get(carol.jar, `/me/api-keys/${key.id}/staff-changes`);
		expect(before.statusCode, before.body).toBe(200);
		expect(
			before
				.json()
				.changes.map((c: { kind: string; role: string; userId: string | null }) => [
					c.kind,
					c.role,
					c.userId,
				]),
		).toEqual([
			["reenable", "instructor", ivy.id],
			["invitation", "instructor", null],
			["role_grant", "instructor", bob.id],
			["role_grant", "administrator", alice.id],
		]);

		// Undone in the browser, disabled again, the invitation revoked: none stand now.
		await post(carol.jar, `/admin/users/${bob.id}/remove-instructor`);
		await post(carol.jar, `/admin/users/${ivy.id}/disable`);
		await post(carol.jar, `/admin/users/${ivy.id}/enable`);
		await post(carol.jar, `/admin/invitations/${invitationId}/revoke`);
		// Removed and granted again in the browser: the grant standing now is not the key's.
		await post(carol.jar, `/admin/users/${alice.id}/demote`);
		await post(carol.jar, `/admin/users/${alice.id}/promote`);
		const after = await get(carol.jar, `/me/api-keys/${key.id}/staff-changes`);
		expect(after.json().changes).toEqual([]);
	});

	test("revoking with an undo list reverses each change, audits each, and stops the key", async () => {
		const { carol, alice, bob, ivy, key, invitationId } = await world();
		const listed = (
			await get(carol.jar, `/admin/api-keys/staff-changes?keyId=${key.id}`)
		).json().changes as { id: number }[];
		expect(listed).toHaveLength(4);
		const res = await post(carol.jar, `/me/api-keys/${key.id}/revoke`, {
			undo: listed.map((c) => c.id),
		});
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json()).toEqual({
			affected: 1,
			undone: listed.map((c) => c.id),
			notUndone: [],
		});
		expect(await roleOf(alice.id)).toMatchObject({
			role: "student",
			granted_role: null,
		});
		expect(await roleOf(bob.id)).toMatchObject({ role: "student", granted_role: null });
		expect((await roleOf(ivy.id)).disabled_at).not.toBeNull();
		const invitation = await testDb.db
			.selectFrom("account_invitations")
			.select("revoked_at")
			.where("id", "=", invitationId)
			.executeTakeFirstOrThrow();
		expect(invitation.revoked_at).not.toBeNull();
		expect(
			(await withKey(key.secret, `/admin/users/${alice.id}/promote`)).statusCode,
		).toBe(401);

		const undoRows = await testDb.db
			.selectFrom("audit_events")
			.select(["actor", "action", "target", "via"])
			.where(sql<string>`metadata->>'undoes'`, "is not", null)
			.orderBy("id")
			.execute();
		expect(undoRows.map((r) => [r.action, r.target])).toEqual([
			["user.disabled", ivy.id],
			["admin.invitation_revoked", `invitation:${invitationId}`],
			["user.role_changed", bob.id],
			["user.role_changed", alice.id],
		]);
		for (const row of undoRows) {
			expect(row).toMatchObject({ actor: `user:${carol.id}`, via: "session" });
		}
		// Undoing in the browser raises no key alert, and nothing is left to list.
		expect(await keyAlerts(carol.id)).toHaveLength(4);
		expect(
			(await get(carol.jar, `/admin/api-keys/staff-changes?userId=${carol.id}`)).json(),
		).toEqual({ changes: [] });
	});

	test("an administrator's expire undoes only what it names, and reports what it could not", async () => {
		const { carol, alice, bob, key } = await world();
		const listed = (await get(carol.jar, "/admin/api-keys/staff-changes")).json()
			.changes as {
			id: number;
			userId: string | null;
		}[];
		const aliceGrant = listed.find((c) => c.userId === alice.id);
		const res = await post(carol.jar, `/admin/api-keys/${key.id}/expire`, {
			undo: [aliceGrant?.id, 999_999],
		});
		expect(res.json()).toEqual({
			affected: 1,
			undone: [aliceGrant?.id],
			notUndone: [{ id: 999_999, message: "This change is no longer in effect." }],
		});
		expect((await roleOf(alice.id)).role).toBe("student");
		expect((await roleOf(bob.id)).role).toBe("instructor");
	});

	test("a change undone and made again in a browser after the list was read is not undone", async () => {
		const { carol, alice, ivy, key } = await world();
		const listed = await listKeyStaffChanges(testDb.db, { keyId: key.id });
		const aliceGrant = listed.find((c) => c.userId === alice.id);
		const ivyReenable = listed.find((c) => c.kind === "reenable");
		if (!aliceGrant || !ivyReenable) throw new Error("world changed");
		// The browser changes land after the undo has read its list, before its first transaction.
		let raced = false;
		const racing = new Proxy(testDb.db, {
			get(target, prop) {
				if (prop !== "transaction") {
					const value = Reflect.get(target, prop, target);
					return typeof value === "function" ? value.bind(target) : value;
				}
				return () => ({
					execute: async <T>(fn: (trx: Kysely<Database>) => Promise<T>) => {
						if (!raced) {
							raced = true;
							await post(carol.jar, `/admin/users/${alice.id}/demote`);
							await post(carol.jar, `/admin/users/${alice.id}/promote`);
							await post(carol.jar, `/admin/users/${ivy.id}/disable`);
							await post(carol.jar, `/admin/users/${ivy.id}/enable`);
						}
						return target.transaction().execute(fn);
					},
				});
			},
		});
		const outcome = await undoKeyStaffChanges(
			racing,
			{ keyId: key.id },
			[ivyReenable.id, aliceGrant.id],
			carol.id,
			{},
		);
		expect(raced).toBe(true);
		expect(outcome).toEqual({
			undone: [],
			notUndone: [
				{ id: ivyReenable.id, message: "This change is no longer in effect." },
				{ id: aliceGrant.id, message: "This change is no longer in effect." },
			],
		});
		// The browser's grant and re-enable stand, and no undo was audited.
		expect(await roleOf(alice.id)).toMatchObject({
			role: "administrator",
			granted_role: "administrator",
		});
		expect((await roleOf(ivy.id)).disabled_at).toBeNull();
		const undoRows = await testDb.db
			.selectFrom("audit_events")
			.select("id")
			.where(sql<string>`metadata->>'undoes'`, "is not", null)
			.execute();
		expect(undoRows).toEqual([]);
	});

	test("a revoke with no undo list leaves every change in place", async () => {
		const { carol, alice, key } = await world();
		const res = await post(carol.jar, `/admin/api-keys/${key.id}/revoke`);
		expect(res.json()).toEqual({ affected: 1, undone: [], notUndone: [] });
		expect((await roleOf(alice.id)).role).toBe("administrator");
	});

	describe("the locks an undo takes and its last-administrator refusal", () => {
		const LAST = "At least one other enabled administrator must remain.";

		async function disable(userId: string) {
			await testDb.db
				.updateTable("users")
				.set({ disabled_at: new Date().toISOString() })
				.where("id", "=", userId)
				.execute();
		}

		test("undoing an administrator grant locks the administrators in id order", async () => {
			const carol = await signIn("carol");
			const alice = await signIn("alice");
			const bob = await signIn("bob");
			const key = await makeKey(carol.id);
			await withKey(key.secret, `/admin/users/${alice.id}/promote`);
			await withKey(key.secret, `/admin/users/${bob.id}/promote`);
			const grant = (await listKeyStaffChanges(testDb.db, { keyId: key.id })).find(
				(c) => c.userId === alice.id,
			);
			if (!grant) throw new Error("no grant listed");
			const outcome = await inLockOrder(testDb.db, [carol.id, alice.id, bob.id], () =>
				undoKeyStaffChanges(testDb.db, { keyId: key.id }, [grant.id], carol.id, {}),
			);
			expect(outcome).toEqual({ undone: [grant.id], notUndone: [] });
		});

		test("undoing a re-enable locks the administrators and the account in id order", async () => {
			const carol = await signIn("carol");
			const alice = await signIn("alice");
			const bob = await signIn("bob");
			const ivy = await signIn("ivy");
			const key = await makeKey(carol.id);
			await post(carol.jar, `/admin/users/${alice.id}/promote`);
			await post(carol.jar, `/admin/users/${bob.id}/promote`);
			await post(carol.jar, `/admin/users/${ivy.id}/make-instructor`);
			await post(carol.jar, `/admin/users/${ivy.id}/disable`);
			await withKey(key.secret, `/admin/users/${ivy.id}/enable`);
			const reenable = (await listKeyStaffChanges(testDb.db, { keyId: key.id })).find(
				(c) => c.kind === "reenable",
			);
			if (!reenable) throw new Error("no re-enable listed");
			const outcome = await inLockOrder(
				testDb.db,
				[carol.id, alice.id, bob.id, ivy.id],
				() =>
					undoKeyStaffChanges(
						testDb.db,
						{ keyId: key.id },
						[reenable.id],
						carol.id,
						{},
					),
			);
			expect(outcome).toEqual({ undone: [reenable.id], notUndone: [] });
		});

		test("undoing the grant of the last enabled administrator is refused", async () => {
			const carol = await signIn("carol");
			const alice = await signIn("alice");
			const key = await makeKey(carol.id);
			await withKey(key.secret, `/admin/users/${alice.id}/promote`);
			const grant = (await listKeyStaffChanges(testDb.db, { keyId: key.id })).find(
				(c) => c.userId === alice.id,
			);
			if (!grant) throw new Error("no grant listed");
			await disable(carol.id);
			const outcome = await undoKeyStaffChanges(
				testDb.db,
				{ keyId: key.id },
				[grant.id],
				carol.id,
				{},
			);
			expect(outcome).toEqual({
				undone: [],
				notUndone: [{ id: grant.id, message: LAST }],
			});
			expect(await roleOf(alice.id)).toMatchObject({ role: "administrator" });
		});

		test("undoing the re-enable of the last enabled administrator is refused", async () => {
			const carol = await signIn("carol");
			const ivy = await signIn("ivy");
			const key = await makeKey(carol.id);
			await post(carol.jar, `/admin/users/${ivy.id}/promote`);
			await post(carol.jar, `/admin/users/${ivy.id}/disable`);
			await withKey(key.secret, `/admin/users/${ivy.id}/enable`);
			const reenable = (await listKeyStaffChanges(testDb.db, { keyId: key.id })).find(
				(c) => c.kind === "reenable",
			);
			if (!reenable) throw new Error("no re-enable listed");
			await disable(carol.id);
			const outcome = await undoKeyStaffChanges(
				testDb.db,
				{ keyId: key.id },
				[reenable.id],
				carol.id,
				{},
			);
			expect(outcome).toEqual({
				undone: [],
				notUndone: [{ id: reenable.id, message: LAST }],
			});
			expect((await roleOf(ivy.id)).disabled_at).toBeNull();
		});
	});

	test("an owner who is not an administrator cannot undo, and sees no one else's key", async () => {
		const carol = await signIn("carol");
		const ivy = await signIn("ivy");
		const key = await makeKey(ivy.id);
		const theirs = await makeKey(carol.id);
		expect(
			(await get(ivy.jar, `/me/api-keys/${theirs.id}/staff-changes`)).statusCode,
		).toBe(404);
		expect((await get(ivy.jar, "/admin/api-keys/staff-changes")).statusCode).toBe(403);
		const res = await post(ivy.jar, `/me/api-keys/${key.id}/revoke`, { undo: [1] });
		expect(res.statusCode).toBe(403);
	});
});

dbDescribe(
	"a key's re-enable that races a role change (SPEC.md sections 20.4, 24.11, #2761)",
	() => {
		test("a student made staff while it waits is alerted and can be undone", async () => {
			const carol = await signIn("carol");
			const ivy = await signIn("ivy");
			await testDb.db
				.updateTable("users")
				.set({
					role: "student",
					granted_role: null,
					disabled_at: new Date().toISOString(),
				})
				.where("id", "=", ivy.id)
				.execute();
			const key = await makeKey(carol.id);
			let status: number | undefined;
			await testDb.db.transaction().execute(async (trx) => {
				await trx
					.selectFrom("users")
					.select("id")
					.where("id", "=", ivy.id)
					.forUpdate()
					.execute();
				withKey(key.secret, `/admin/users/${ivy.id}/enable`).then((r) => {
					status = r.statusCode;
				});
				// Wait until the request is held by the row lock, then make the target staff.
				await expect
					.poll(
						async () => {
							const { rows } = await sql<{ n: number }>`select count(*)::int as n
							from pg_stat_activity
							where datname = current_database() and wait_event_type = 'Lock'`.execute(
								testDb.db,
							);
							return rows[0]?.n ?? 0;
						},
						{ timeout: 5000 },
					)
					.toBeGreaterThan(0);
				await trx
					.updateTable("users")
					.set({ role: "instructor" })
					.where("id", "=", ivy.id)
					.execute();
			});
			await expect.poll(() => status, { timeout: 5000 }).toBe(200);
			const bodies = (await keyAlerts(carol.id)).map((a) => a.body);
			expect(bodies).toEqual([
				expect.stringContaining("re-enabled the staff account of"),
			]);
			const listed = await listKeyStaffChanges(testDb.db, { keyId: key.id });
			expect(listed.map((c) => c.kind)).toEqual(["reenable"]);
		});
	},
);
