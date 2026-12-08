import { createSession, hashSessionToken, loadSession } from "@portikus/auth";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiUser,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createPreviewLookupCache, createPreviewSession } from "../preview/store.js";
import { afterFirstUnlockedSelect } from "../testing/after-first-select.js";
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

dbDescribe(
	"disableUser decides from the locked row (SPEC.md sections 20.1, 24.13)",
	() => {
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

		test("an account enabled after the first read still ends up disabled by Remove", async () => {
			const db = t.db;
			const admin = await insertTestUser(db, { role: "administrator" });
			const target = await insertTestUser(db);
			await db
				.updateTable("users")
				.set({ disabled_at: new Date().toISOString() })
				.where("id", "=", target)
				.execute();
			const racing = afterFirstUnlockedSelect(db, async () => {
				await db
					.updateTable("users")
					.set({ disabled_at: null })
					.where("id", "=", target)
					.execute();
			});

			const result = await disableUser(racing, {
				actorId: admin,
				targetId: target,
				metadata: {},
				alsoInTransaction: async (trx) => {
					await trx
						.updateTable("users")
						.set({ upstream_issuer: "removed" })
						.where("id", "=", target)
						.execute();
				},
			});

			expect(result).toEqual({ ok: true });
			const row = await db
				.selectFrom("users")
				.select(["disabled_at", "upstream_issuer"])
				.where("id", "=", target)
				.executeTakeFirstOrThrow();
			expect(row.upstream_issuer).toBe("removed");
			expect(row.disabled_at).not.toBeNull();
		});

		test("disabling an account that is already disabled keeps its first time", async () => {
			const db = t.db;
			const admin = await insertTestUser(db, { role: "administrator" });
			const target = await insertTestUser(db);
			const first = "2026-01-02T03:04:05.000Z";
			await db
				.updateTable("users")
				.set({ disabled_at: first })
				.where("id", "=", target)
				.execute();
			expect(
				await disableUser(db, { actorId: admin, targetId: target, metadata: {} }),
			).toEqual({
				ok: true,
			});
			const row = await db
				.selectFrom("users")
				.select("disabled_at")
				.where("id", "=", target)
				.executeTakeFirstOrThrow();
			expect(new Date(row.disabled_at ?? 0).toISOString()).toBe(first);
		});
	},
);

dbDescribe(
	"disableUser forgets the gateway's cached preview lookups once it commits (SPEC.md section 5.3)",
	() => {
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

		/** A student with a live preview, and the gateway's cache holding it. */
		async function cachedPreview() {
			const db = t.db;
			const admin = await insertTestUser(db, { role: "administrator" });
			const student = await insertTestUser(db);
			const own = await createSession(db, student, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			const workspace = await db
				.insertInto("workspaces")
				.values({ owner_user_id: student, label: "ws", state: "running" })
				.returning("id")
				.executeTakeFirstOrThrow();
			const token = await createPreviewSession(db, {
				userId: student,
				sessionId: hashSessionToken(own.token),
				workspaceId: workspace.id,
				port: 3000,
				previewHost: "p.example.edu",
			});
			const lookups = createPreviewLookupCache(db, { PRESENCE_TTL_SECONDS: 60 });
			expect((await lookups.get(token)).user?.id).toBe(student);
			expect(lookups.size).toBe(1);
			return { admin, student, token, lookups };
		}

		test("a disabled account's preview stops at once, not after the cache's two seconds", async () => {
			const { admin, student, token, lookups } = await cachedPreview();
			const result = await disableUser(t.db, {
				actorId: admin,
				targetId: student,
				metadata: {},
			});
			expect(result).toEqual({ ok: true });
			expect(lookups.size).toBe(0);
			expect((await lookups.get(token)).session).toBeNull();
		});

		test("a refused disable leaves the cache alone", async () => {
			const { admin, lookups } = await cachedPreview();
			const result = await disableUser(t.db, {
				actorId: admin,
				targetId: admin,
				metadata: {},
			});
			expect(result).toEqual({ ok: false, reason: "self" });
			expect(lookups.size).toBe(1);
		});

		test("a disable that rolls back leaves the cache alone, since nothing was revoked", async () => {
			const { admin, student, token, lookups } = await cachedPreview();
			await expect(
				disableUser(t.db, {
					actorId: admin,
					targetId: student,
					metadata: {},
					alsoInTransaction: async () => {
						throw new Error("rolled back");
					},
				}),
			).rejects.toThrow("rolled back");
			expect(lookups.size).toBe(1);
			expect((await lookups.get(token)).session).not.toBeNull();
		});
	},
);
