/**
 * An invitation holder whose ID an account of the earlier sign-in provider
 * already has is sent to a page that explains it, signed in as no one, and
 * the invitation waits (SPEC.md section 24.13).
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEX_ACCOUNT_ISSUER } from "@portikus/auth";
import {
	CookieJar,
	loginAs,
	MOCK_USERS,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import { ACCOUNT_CONFLICT_PATH, type SiteView } from "@portikus/contracts";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { buildTestServer, PUBLIC_URL } from "../testing/test-support.js";

let testDb: TestDb;
let mock: MockOidcProvider;
let dir = "";
let app: FastifyInstance;

const VIEW: SiteView = {
	version: 1,
	apt: true,
	host: "portikus.example.edu",
	port: 443,
	previewSuffix: "preview.portikus.example.edu",
	previewSuffixSetByHand: false,
	provider: "oidc",
	entraTenantId: null,
	googleDomains: [],
	oidcIssuer: "https://login.example.edu",
	clientId: "portikus",
	clientSecretSet: true,
	groupsClaim: "groups",
	groups: { student: "students", instructor: "teachers", admin: "admins" },
	certificateSource: "internal",
};
const EARLIER = "oidc:https://old-login.example.edu";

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
	dir = await mkdtemp(join(tmpdir(), "issuer-conflict-"));
	const viewFile = join(dir, "site-view.json");
	await writeFile(viewFile, JSON.stringify(VIEW));
	app = buildTestServer(testDb.db, mock.issuer, { SITE_VIEW_FILE: viewFile });
});

afterEach(async () => {
	await app.close();
	await rm(dir, { recursive: true, force: true });
});

/** Olga's account from the earlier provider, and an administrator to be told. */
async function seed() {
	await testDb.db
		.insertInto("users")
		.values({
			oidc_issuer: DEX_ACCOUNT_ISSUER,
			oidc_subject: MOCK_USERS.olga?.sub ?? "",
			email: "someone.else@example.edu",
			display_name: "Earlier Olga",
			role: "instructor",
			granted_role: "instructor",
			upstream_issuer: EARLIER,
		})
		.execute();
	await testDb.db
		.insertInto("users")
		.values({
			oidc_issuer: DEX_ACCOUNT_ISSUER,
			oidc_subject: "local-admin",
			display_name: "Admin",
			role: "administrator",
			granted_role: "administrator",
		})
		.execute();
	await testDb.db
		.insertInto("account_invitations")
		.values({
			email: MOCK_USERS.olga?.email ?? "",
			display_name: "Olga",
			role: "student",
		})
		.execute();
}

dbDescribe("an invitation holder at an earlier provider's ID", () => {
	test("is sent to the conflict page, signed in as no one, and the invitation waits", async () => {
		await seed();
		const jar = new CookieJar();
		const result = await loginAs(app, "olga", jar);
		expect(result).toEqual({ status: 302, location: ACCOUNT_CONFLICT_PATH });
		const me = await app.inject({
			method: "GET",
			url: "/auth/me",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(me.statusCode).toBe(401);

		const invitation = await testDb.db
			.selectFrom("account_invitations")
			.select(["claimed_at", "claimed_by"])
			.executeTakeFirstOrThrow();
		expect(invitation).toEqual({ claimed_at: null, claimed_by: null });
		const account = await testDb.db
			.selectFrom("users")
			.select(["display_name", "role", "upstream_issuer"])
			.where("oidc_subject", "=", MOCK_USERS.olga?.sub ?? "")
			.executeTakeFirstOrThrow();
		expect(account).toEqual({
			display_name: "Earlier Olga",
			role: "instructor",
			upstream_issuer: EARLIER,
		});
	});

	test("raises the administrators' notice once however often they try", async () => {
		await seed();
		for (let attempt = 0; attempt < 3; attempt++) {
			expect((await loginAs(app, "olga", new CookieJar())).location).toBe(
				ACCOUNT_CONFLICT_PATH,
			);
		}
		const alerts = await testDb.db
			.selectFrom("notifications")
			.select("title")
			.where("site_alert", "=", true)
			.execute();
		expect(alerts).toHaveLength(1);
		const denied = await testDb.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "auth.login")
			.where("result", "=", "denied")
			.execute();
		expect(denied).toHaveLength(3);
	});
});

dbDescribe("a production install whose site view cannot be read", () => {
	/** Restart the server in production with no site view file. */
	async function withoutView(): Promise<void> {
		await app.close();
		app = buildTestServer(testDb.db, mock.issuer, {
			SITE_VIEW_FILE: join(dir, "missing.json"),
			NODE_ENV: "production",
		});
	}

	test("refuses an upstream sign-in, creates no account and audits why", async () => {
		await withoutView();
		await testDb.db
			.insertInto("account_invitations")
			.values({
				email: MOCK_USERS.olga?.email ?? "",
				display_name: "Olga",
				role: "student",
			})
			.execute();
		const result = await loginAs(app, "olga", new CookieJar());
		expect(result.status).toBe(503);
		const users = await testDb.db.selectFrom("users").select("id").execute();
		expect(users).toHaveLength(0);
		const denied = await testDb.db
			.selectFrom("audit_events")
			.select("metadata")
			.where("action", "=", "auth.login")
			.where("result", "=", "denied")
			.executeTakeFirstOrThrow();
		expect(denied.metadata).toMatchObject({ reason: "site_view_unreadable" });
	});

	test("still lets a local password sign in, so the administrator can repair it", async () => {
		await withoutView();
		const result = await loginAs(app, "admin", new CookieJar());
		expect(result).toEqual({ status: 302, location: "/" });
	});
});
