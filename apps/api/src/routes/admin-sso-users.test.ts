/**
 * Removing a single sign-on or LDAP account (SPEC.md sections 20.1, 24.13):
 * the safeguards of a local password's Remove, then a namespace no provider
 * has, so the account is never enabled, signed in to or carried over again.
 */
import { randomBytes } from "node:crypto";
import {
	DEX_ACCOUNT_ISSUER,
	dexLocalSubject,
	dexSubject,
	LOCAL_ADMIN_USER_ID,
} from "@portikus/auth";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { AdminUser, AdminUserList, Role } from "@portikus/contracts";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { REMOVED_NAMESPACE } from "../site/removed-namespace.js";
import { buildTestServer, PUBLIC_URL } from "../testing/test-support.js";

let testDb: TestDb;
let mock: MockOidcProvider;
let app: FastifyInstance;

const LDAP_NS = "ldap:ad.example.edu:636/ou=people,dc=example,dc=edu";

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({ redirectUris: [`${PUBLIC_URL}/auth/callback`] });
});

afterAll(async () => {
	await testDb.close();
	await mock.close();
});

beforeEach(async () => {
	await testDb.truncate();
	app = buildTestServer(testDb.db, mock.issuer);
	await app.ready();
	return async () => {
		await app.close();
	};
});

async function adminJar(who = "carol"): Promise<CookieJar> {
	const jar = new CookieJar();
	await loginAs(app, who, jar);
	return jar;
}

function post(jar: CookieJar, url: string) {
	return app.inject({ method: "POST", url, headers: csrfHeaders(jar, PUBLIC_URL) });
}

async function idOf(subject: string): Promise<string> {
	const row = await testDb.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", subject)
		.executeTakeFirstOrThrow();
	return row.id;
}

/** An account Dex signs in through `connector`, with a workspace, a session and a key. */
async function account(
	connector: string,
	options: { issuer?: string; role?: Role; upstream?: string | null } = {},
): Promise<string> {
	const name = `p${randomBytes(4).toString("hex")}`;
	const issuer = options.issuer ?? DEX_ACCOUNT_ISSUER;
	const subject = issuer === DEX_ACCOUNT_ISSUER ? dexSubject(name, connector) : name;
	const row = await testDb.db
		.insertInto("users")
		.values({
			oidc_issuer: issuer,
			oidc_subject: subject,
			email: `${name}@example.edu`,
			display_name: name,
			role: options.role ?? "instructor",
			upstream_issuer: options.upstream === undefined ? LDAP_NS : options.upstream,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	const id = row.id;
	await testDb.db
		.insertInto("workspaces")
		.values({
			owner_user_id: id,
			incus_instance_name: `ws-${name}`,
			label: name,
			state: "running",
			desired_state: "running",
		})
		.execute();
	await testDb.db
		.insertInto("sessions")
		.values({
			id: randomBytes(16).toString("hex"),
			user_id: id,
			expires_at: new Date(Date.now() + 3600_000).toISOString(),
		})
		.execute();
	await testDb.db
		.insertInto("api_keys")
		.values({
			user_id: id,
			name: "laptop",
			token_hash: randomBytes(32).toString("hex"),
			display_prefix: "pk_test",
		})
		.execute();
	return id;
}

async function user(id: string) {
	return testDb.db
		.selectFrom("users")
		.select(["disabled_at", "upstream_issuer"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
}

async function auditRows(action: string) {
	return testDb.db
		.selectFrom("audit_events")
		.select(["actor", "target", "result", "metadata"])
		.where("action", "=", action)
		.orderBy("id")
		.execute();
}

/** Waits until some statement of this database is blocked on a row lock. */
async function waitForLockWaiter(): Promise<void> {
	for (let i = 0; i < 100; i++) {
		const { rows } = await sql<{ n: number }>`
			select count(*)::int as n from pg_stat_activity
			where datname = current_database() and wait_event_type = 'Lock'`.execute(
			testDb.db,
		);
		if ((rows[0]?.n ?? 0) > 0) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("no statement waited on a lock");
}

async function listed(jar: CookieJar, id: string): Promise<AdminUser | undefined> {
	const res = await app.inject({
		method: "GET",
		url: "/admin/users",
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
	return (res.json() as AdminUserList).users.find((u) => u.id === id);
}

dbDescribe("Remove for a single sign-on or LDAP account", () => {
	test("disables the account for good, ends its access and keeps its workspace", async () => {
		const carol = await adminJar();
		const id = await account("ldap");
		expect((await listed(carol, id))?.upstream).toBe("active");

		const res = await post(carol, `/admin/users/${id}/remove`);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json()).toMatchObject({ id, upstream: "removed", dexLocal: false });
		expect((res.json() as AdminUser).disabledAt).not.toBeNull();
		expect(await user(id)).toMatchObject({ upstream_issuer: REMOVED_NAMESPACE });

		const sessions = await testDb.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", id)
			.execute();
		expect(sessions).toEqual([]);
		const keys = await testDb.db
			.selectFrom("api_keys")
			.select("revoked_at")
			.where("user_id", "=", id)
			.execute();
		expect(keys).toEqual([{ revoked_at: expect.any(Date) }]);
		// The workspace stops and stays for an administrator to archive.
		const workspaces = await testDb.db
			.selectFrom("workspaces")
			.select(["archived_at", "desired_state"])
			.where("owner_user_id", "=", id)
			.execute();
		expect(workspaces).toEqual([{ archived_at: null, desired_state: "stopped" }]);

		const carolId = await idOf("carol");
		expect(await auditRows("user.removed")).toEqual([
			{
				actor: `user:${carolId}`,
				target: id,
				result: "ok",
				metadata: {
					connector: "ldap",
					ip: expect.any(String),
					userAgent: expect.any(String),
				},
			},
		]);
		expect(await auditRows("user.disabled")).toHaveLength(1);
		expect(await auditRows("api_key.revoked")).toEqual([
			expect.objectContaining({
				metadata: expect.objectContaining({ reason: "user_disabled" }),
			}),
		]);
		expect((await listed(carol, id))?.upstream).toBe("removed");
	});

	test("an OIDC account and an already disabled one are removed too", async () => {
		const carol = await adminJar();
		const oidc = await account("oidc", { upstream: "oidc:https://login.example.edu" });
		expect((await post(carol, `/admin/users/${oidc}/remove`)).statusCode).toBe(200);
		expect(await auditRows("user.removed")).toEqual([
			expect.objectContaining({
				metadata: expect.objectContaining({ connector: "oidc" }),
			}),
		]);

		// Not yet bound to a namespace, and disabled before.
		const disabled = await account("ldap", { upstream: null });
		const at = new Date("2026-01-01T00:00:00Z");
		await testDb.db
			.updateTable("users")
			.set({ disabled_at: at.toISOString() })
			.where("id", "=", disabled)
			.execute();
		expect((await post(carol, `/admin/users/${disabled}/remove`)).statusCode).toBe(200);
		expect(await user(disabled)).toEqual({
			disabled_at: at,
			upstream_issuer: REMOVED_NAMESPACE,
		});
	});

	test("a removed account is never enabled again", async () => {
		const carol = await adminJar();
		const id = await account("ldap", { role: "student" });
		expect((await post(carol, `/admin/users/${id}/remove`)).statusCode).toBe(200);

		const enable = await post(carol, `/admin/users/${id}/enable`);
		expect(enable.statusCode).toBe(409);
		expect(enable.json()).toMatchObject({ code: "ACCOUNT_REMOVED" });
		expect((await user(id)).disabled_at).not.toBeNull();
		expect(await auditRows("user.enabled")).toEqual([]);

		const again = await post(carol, `/admin/users/${id}/remove`);
		expect(again.statusCode).toBe(409);
		expect(again.json()).toMatchObject({ code: "ACCOUNT_REMOVED" });
		expect(await auditRows("user.removed")).toHaveLength(1);
	});

	test("two Removes at once: one wins, the other is refused and writes nothing", async () => {
		const carol = await adminJar();
		const id = await account("ldap", { role: "student" });
		const results = await Promise.all([
			post(carol, `/admin/users/${id}/remove`),
			post(carol, `/admin/users/${id}/remove`),
		]);
		expect(results.map((res) => res.statusCode).sort()).toEqual([200, 409]);
		const refused = results.find((res) => res.statusCode === 409);
		expect(refused?.json()).toMatchObject({ code: "ACCOUNT_REMOVED" });
		expect(await auditRows("user.removed")).toHaveLength(1);
		expect(await auditRows("user.disabled")).toHaveLength(1);
		expect(await auditRows("api_key.revoked")).toHaveLength(1);
	});

	test("an Enable that loses the race with a Remove answers 409, not 404", async () => {
		const carol = await adminJar();
		const id = await account("ldap", { role: "student" });
		let enable: ReturnType<typeof post> | undefined;
		await testDb.db.transaction().execute(async (trx) => {
			await trx
				.selectFrom("users")
				.select("id")
				.where("id", "=", id)
				.forUpdate()
				.execute();
			// The Enable passes its first check, then waits on the row this transaction holds.
			enable = post(carol, `/admin/users/${id}/enable`);
			await waitForLockWaiter();
			await trx
				.updateTable("users")
				.set({ upstream_issuer: REMOVED_NAMESPACE })
				.where("id", "=", id)
				.execute();
		});
		const res = await enable;
		expect(res?.statusCode, res?.body).toBe(409);
		expect(res?.json()).toMatchObject({ code: "ACCOUNT_REMOVED" });
		expect(await auditRows("user.enabled")).toEqual([]);
	});

	test("a local password, a course account and a missing account are refused", async () => {
		const carol = await adminJar();
		const local = await account("local", { upstream: "local" });
		const course = await account("", {
			issuer: "https://lms.example.edu",
			upstream: null,
		});
		for (const id of [local, course]) {
			const res = await post(carol, `/admin/users/${id}/remove`);
			expect(res.statusCode).toBe(400);
			expect(res.json().message).toContain("single sign-on or LDAP");
			expect((await user(id)).disabled_at).toBeNull();
		}
		expect((await listed(carol, local))?.upstream).toBeNull();
		expect((await listed(carol, course))?.upstream).toBeNull();
		const missing = await post(carol, `/admin/users/${crypto.randomUUID()}/remove`);
		expect(missing.statusCode).toBe(404);
		expect((await post(carol, "/admin/users/not-a-uuid/remove")).statusCode).toBe(400);
		expect(await auditRows("user.removed")).toEqual([]);
	});

	test("an administrator cannot remove their own account", async () => {
		const carol = await adminJar();
		const carolId = await idOf("carol");
		await testDb.db
			.updateTable("users")
			.set({
				oidc_issuer: DEX_ACCOUNT_ISSUER,
				oidc_subject: dexSubject("carol", "ldap"),
			})
			.where("id", "=", carolId)
			.execute();
		const res = await post(carol, `/admin/users/${carolId}/remove`);
		expect(res.statusCode).toBe(400);
		expect(res.json().message).toBe("You cannot disable your own account.");
		expect(await user(carolId)).toMatchObject({
			disabled_at: null,
			upstream_issuer: null,
		});
		expect(await auditRows("user.removed")).toEqual([]);
	});

	test("the last enabled administrator stays", async () => {
		const carol = await adminJar();
		const other = await account("ldap", { role: "administrator" });
		// Carol is disabled in the database, so the other is the last one standing.
		await testDb.db
			.updateTable("users")
			.set({ disabled_at: new Date().toISOString() })
			.where("role", "=", "administrator")
			.where("id", "!=", other)
			.execute();
		const res = await post(carol, `/admin/users/${other}/remove`);
		expect(res.statusCode).not.toBe(200);
		expect(await user(other)).toMatchObject({
			disabled_at: null,
			upstream_issuer: LDAP_NS,
		});
	});

	test("the install administrator is refused and audited", async () => {
		const carol = await adminJar();
		const install = await testDb.db
			.insertInto("users")
			.values({
				oidc_issuer: DEX_ACCOUNT_ISSUER,
				oidc_subject: dexLocalSubject(LOCAL_ADMIN_USER_ID),
				email: "admin@example.edu",
				display_name: "Admin",
				role: "administrator",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		const res = await post(carol, `/admin/users/${install.id}/remove`);
		expect(res.statusCode).toBe(403);
		expect(await auditRows("user.removed")).toEqual([
			expect.objectContaining({ result: "denied" }),
		]);
	});

	test("needs an administrator and the CSRF check", async () => {
		const id = await account("ldap");
		const alice = await adminJar("alice");
		expect((await post(alice, `/admin/users/${id}/remove`)).statusCode).toBe(403);
		const carol = await adminJar();
		const crossSite = await app.inject({
			method: "POST",
			url: `/admin/users/${id}/remove`,
			headers: { cookie: carol.cookieHeader() },
		});
		expect(crossSite.statusCode).toBe(403);
		expect(await user(id)).toMatchObject({
			disabled_at: null,
			upstream_issuer: LDAP_NS,
		});
	});
});
