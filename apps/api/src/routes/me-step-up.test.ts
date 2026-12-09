import { randomUUID } from "node:crypto";
import { createApiKey, createOidcClient, hashSessionToken } from "@portikus/auth";
import {
	base32Decode,
	CookieJar,
	loginAs,
	type MockOidcProvider,
	SoftPasskey,
	startMockOidcProvider,
	totpCode,
	totpStep,
} from "@portikus/auth/testing";
import { createDb } from "@portikus/db";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { SelectQueryNode, sql, TableNode } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { toAuthOptions } from "../auth-options.js";
import { ROUTE_POLICY } from "../route-policy.js";
import { buildServer } from "../server.js";
import { STEP_UP_WINDOW_MS, stepUpState } from "../sessions/step-up.js";
import {
	ageProof,
	type LocalAdministrator,
	localAdministrator,
	proveStepUp,
	sendAs,
} from "../testing/step-up.js";
import { stubDex } from "../testing/stub-dex.js";
import { PUBLIC_URL, testConfig } from "../testing/test-support.js";

/**
 * The step-up rule (SPEC.md section 5.3): a listed sensitive action needs a
 * second-factor proof made in the same session within the last 30
 * minutes, counted from the proof and never from activity. API keys and
 * accounts without a Portikus second factor are exempt; a first enrolment
 * owes nothing, but a further factor or new recovery codes do (SPEC.md
 * section 24.13).
 */

let testDb: TestDb;
let mock: MockOidcProvider;
let app: FastifyInstance;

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
	await testDb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 900 })
		.onConflict((oc) => oc.doNothing())
		.execute();
	const config = testConfig(mock.issuer);
	app = buildServer({
		db: testDb.db,
		config,
		logger: collectingLogger("debug").logger,
		oidc: createOidcClient(toAuthOptions(config)),
		dex: stubDex().dex,
	});
	await app.ready();
});

afterEach(async () => {
	vi.useRealTimers();
	await app.close();
});

function get(jar: CookieJar, url: string) {
	return app.inject({ method: "GET", url, headers: { cookie: jar.cookieHeader() } });
}

async function staffTarget(role: "instructor" | "student" = "instructor") {
	const row = await testDb.db
		.insertInto("users")
		.values({
			oidc_issuer: mock.issuer,
			oidc_subject: `target-${randomUUID()}`,
			email: `${randomUUID()}@example.edu`,
			display_name: "Target",
			role,
			disabled_at: new Date().toISOString(),
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

async function waitingInvitation(role: "instructor" | "student" = "instructor") {
	const row = await testDb.db
		.insertInto("account_invitations")
		.values({
			email: `${randomUUID()}@example.edu`,
			display_name: "Invited",
			role,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

interface Guarded {
	name: string;
	/** The route as `ROUTE_POLICY` names it. */
	key: string;
	url: () => Promise<string> | string;
	body?: unknown;
}

const NOBODY = randomUUID();

/** Every window action, with a request that reaches its step-up check. */
const WINDOW_ACTIONS: Guarded[] = [
	{
		name: "upload students' provider keys",
		key: "POST /admin/agent-keys/upload",
		url: () => "/admin/agent-keys/upload",
		body: { provider: "openai", csv: "login,key\r\nnobody@example.edu,short\r\n" },
	},
	{
		name: "revoke a student's provider key",
		key: "DELETE /admin/agent-keys/:userId/:provider",
		url: () => `/admin/agent-keys/${NOBODY}/openai`,
	},
	{
		name: "promote",
		key: "POST /admin/users/:id/promote",
		url: () => `/admin/users/${NOBODY}/promote`,
	},
	{
		name: "make instructor",
		key: "POST /admin/users/:id/make-instructor",
		url: () => `/admin/users/${NOBODY}/make-instructor`,
	},
	{
		name: "re-enable a staff account",
		key: "POST /admin/users/:id/enable",
		url: async () => `/admin/users/${await staffTarget()}/enable`,
	},
	{
		name: "invite an instructor",
		key: "POST /admin/invitations",
		url: () => "/admin/invitations",
		body: { email: "ian@example.edu", name: "Ian Teacher", role: "instructor" },
	},
	{
		name: "email a staff invitation",
		key: "POST /admin/invitations/:id/send",
		url: async () => `/admin/invitations/${await waitingInvitation()}/send`,
	},
	{
		name: "turn account email on",
		key: "PUT /admin/settings",
		url: () => "/admin/settings",
		body: { accountEmailEnabled: true },
	},
	{
		name: "change how long student data is kept",
		key: "PUT /admin/settings",
		url: () => "/admin/settings",
		body: { studentRetentionMonths: 6 },
	},
	{
		name: "create a staff Dex account",
		key: "POST /admin/dex-users",
		url: () => "/admin/dex-users",
		body: {
			email: "ivy@example.edu",
			username: "ivy",
			name: "Ivy Teacher",
			role: "administrator",
		},
	},
	{
		name: "import an instructor",
		key: "POST /admin/accounts/import",
		url: () => "/admin/accounts/import",
		body: {
			csv: "name,email,username,role,kind\nIan Teacher,ian@example.edu,ian,instructor,invite\n",
		},
	},
	{
		name: "reset a password",
		key: "POST /admin/dex-users/:id/reset-password",
		url: () => `/admin/dex-users/${NOBODY}/reset-password`,
	},
	{
		name: "reset a second factor",
		key: "POST /admin/dex-users/:id/reset-second-factor",
		url: () => `/admin/dex-users/${NOBODY}/reset-second-factor`,
	},
	{
		name: "send a reset link",
		key: "POST /admin/dex-users/:id/send-reset-link",
		url: () => `/admin/dex-users/${NOBODY}/send-reset-link`,
	},
	{
		name: "change a Dex account's email",
		key: "PATCH /admin/dex-users/:id",
		url: () => `/admin/dex-users/${NOBODY}`,
		body: { email: "new@example.edu" },
	},
	{
		name: "start a sign-in change",
		key: "POST /admin/signin",
		url: () => "/admin/signin",
	},
	{
		name: "keep a sign-in change",
		key: "POST /admin/signin/keep",
		url: () => "/admin/signin/keep",
	},
	{
		name: "roll back a sign-in change",
		key: "POST /admin/signin/rollback",
		url: () => "/admin/signin/rollback",
	},
	{
		name: "carry LDAP accounts over to a new directory",
		key: "POST /admin/signin/ldap-carry-over",
		url: () => "/admin/signin/ldap-carry-over",
	},
	{ name: "change LMS settings", key: "PUT /admin/lms", url: () => "/admin/lms" },
	{
		name: "link accounts",
		key: "POST /admin/users/:id/links",
		url: () => `/admin/users/${NOBODY}/links`,
	},
	{
		name: "unlink accounts",
		key: "DELETE /admin/users/:id/links/:courseUserId",
		url: () => `/admin/users/${NOBODY}/links/${randomUUID()}`,
	},
	{
		name: "change alert channels",
		key: "PUT /admin/notifications",
		url: () => "/admin/notifications",
	},
	{
		name: "create an API key",
		key: "POST /me/api-keys",
		url: () => "/me/api-keys",
		body: { name: "Laptop" },
	},
	{
		name: "renew an API key",
		key: "POST /me/api-keys/:id/renew",
		url: () => `/me/api-keys/${NOBODY}/renew`,
	},
	{
		name: "rotate an API key",
		key: "POST /me/api-keys/:id/rotate",
		url: () => `/me/api-keys/${NOBODY}/rotate`,
	},
	{
		name: "start another authenticator",
		key: "POST /me/second-factor/totp/start",
		url: () => "/me/second-factor/totp/start",
	},
	{
		name: "confirm another authenticator",
		key: "POST /me/second-factor/totp",
		url: () => "/me/second-factor/totp",
	},
	{
		name: "start a passkey",
		key: "POST /me/second-factor/webauthn/start",
		url: () => "/me/second-factor/webauthn/start",
	},
	{
		name: "add a passkey",
		key: "POST /me/second-factor/webauthn",
		url: () => "/me/second-factor/webauthn",
	},
	{
		name: "replace recovery codes",
		key: "POST /me/second-factor/recovery-codes",
		url: () => "/me/second-factor/recovery-codes",
	},
	{
		name: "rename a second factor",
		key: "PATCH /me/second-factor/:id",
		url: () => `/me/second-factor/${NOBODY}`,
		body: { label: "Renamed" },
	},
	{
		name: "remove a second factor",
		key: "DELETE /me/second-factor/:id",
		url: () => `/me/second-factor/${NOBODY}`,
	},
];

async function attempt(admin: LocalAdministrator, action: Guarded) {
	const method = action.key.split(" ")[0] as "POST" | "PUT" | "PATCH" | "DELETE";
	return sendAs(app, admin.jar, method, await action.url(), action.body ?? {});
}

dbDescribe("each listed action asks for a proof from the last 30 minutes", () => {
	test("the table covers every window route in the policy", () => {
		// Checked inside their routes, as only some requests need the proof.
		expect(ROUTE_POLICY["PUT /admin/settings"]?.stepUp).toBeUndefined();
		expect(ROUTE_POLICY["POST /admin/invitations/:id/send"]?.stepUp).toBeUndefined();
		const covered = new Set(WINDOW_ACTIONS.map((a) => a.key));
		const listed = Object.entries(ROUTE_POLICY)
			.filter(([, policy]) => policy.stepUp === "window")
			.map(([key]) => key);
		for (const key of listed) expect(covered.has(key), key).toBe(true);
	});

	test.each(WINDOW_ACTIONS)(
		"$name: refused with no recent proof, done after a fresh one",
		async (action) => {
			const admin = await localAdministrator(app, testDb.db);
			// A sign-in proof two hours old is no proof for this rule.
			await ageProof(testDb.db, admin.id, 120);
			const stale = await attempt(admin, action);
			expect(stale.statusCode, stale.body).toBe(403);
			expect(stale.json()).toEqual({
				code: "STEP_UP_REQUIRED",
				message: expect.any(String),
				stepUp: { kind: "window" },
			});

			await ageProof(testDb.db, admin.id, 31);
			expect((await attempt(admin, action)).json().code).toBe("STEP_UP_REQUIRED");

			await proveStepUp(app, admin);
			const fresh = await attempt(admin, action);
			expect(fresh.json()?.code, fresh.body).not.toBe("STEP_UP_REQUIRED");
		},
	);
});

dbDescribe("removing or renaming your own second factor", () => {
	async function twoFactors() {
		const admin = await localAdministrator(app, testDb.db);
		const start = await sendAs(app, admin.jar, "POST", "/me/second-factor/totp/start");
		const done = await sendAs(app, admin.jar, "POST", "/me/second-factor/totp", {
			token: start.json().token,
			code: totpCode(base32Decode(start.json().secret), totpStep(Date.now()) + 1),
			label: "Tablet",
		});
		expect(done.statusCode, done.body).toBe(200);
		// A new factor replaces the recovery codes.
		admin.codes = done.json().recoveryCodes as string[];
		const factors = await testDb.db
			.selectFrom("user_second_factors")
			.select(["id", "label"])
			.where("user_id", "=", admin.id)
			.execute();
		const tablet = factors.find((f) => f.label === "Tablet");
		if (!tablet) throw new Error("no second factor was added");
		return { admin, id: tablet.id };
	}

	const labelOf = async (id: string) =>
		(
			await testDb.db
				.selectFrom("user_second_factors")
				.select("label")
				.where("id", "=", id)
				.executeTakeFirst()
		)?.label;

	test("without a fresh proof the factor stays and keeps its name", async () => {
		const { admin, id } = await twoFactors();
		await ageProof(testDb.db, admin.id);
		const rename = await sendAs(app, admin.jar, "PATCH", `/me/second-factor/${id}`, {
			label: "Mine now",
		});
		expect(rename.statusCode, rename.body).toBe(403);
		expect(rename.json().code).toBe("STEP_UP_REQUIRED");
		const removal = await sendAs(app, admin.jar, "DELETE", `/me/second-factor/${id}`);
		expect(removal.statusCode, removal.body).toBe(403);
		expect(removal.json().code).toBe("STEP_UP_REQUIRED");
		expect(await labelOf(id)).toBe("Tablet");
	});

	test("with a fresh proof the factor is renamed, then removed", async () => {
		const { admin, id } = await twoFactors();
		await ageProof(testDb.db, admin.id);
		await proveStepUp(app, admin);
		const rename = await sendAs(app, admin.jar, "PATCH", `/me/second-factor/${id}`, {
			label: "Mine now",
		});
		expect(rename.statusCode, rename.body).toBe(204);
		expect(await labelOf(id)).toBe("Mine now");
		const removal = await sendAs(app, admin.jar, "DELETE", `/me/second-factor/${id}`);
		expect(removal.statusCode, removal.body).toBe(204);
		expect(await labelOf(id)).toBeUndefined();
	});
});

dbDescribe("what is exempt", () => {
	test("student targets of an invitation, an account or a re-enable need no proof", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const invite = await sendAs(app, admin.jar, "POST", "/admin/invitations", {
			email: "sam@example.edu",
			name: "Sam Student",
			role: "student",
		});
		expect(invite.statusCode, invite.body).toBe(201);
		const student = await staffTarget("student");
		const enabled = await sendAs(
			app,
			admin.jar,
			"POST",
			`/admin/users/${student}/enable`,
		);
		expect(enabled.statusCode, enabled.body).toBe(200);
		const imported = await sendAs(app, admin.jar, "POST", "/admin/accounts/import", {
			csv: "name,email,username,role,kind\nSam Two,sam2@example.edu,sam2,student,invite\n",
		});
		expect(imported.statusCode, imported.body).toBe(200);
	});

	test("other platform settings, and an unchanged account-email switch, need no proof", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const grace = await sendAs(app, admin.jar, "PUT", "/admin/settings", {
			shutdownGraceSeconds: 600,
		});
		expect(grace.statusCode, grace.body).toBe(200);
		const same = await sendAs(app, admin.jar, "PUT", "/admin/settings", {
			accountEmailEnabled: false,
		});
		expect(same.statusCode, same.body).toBe(200);
		const sameMonths = await sendAs(app, admin.jar, "PUT", "/admin/settings", {
			studentRetentionMonths: 24,
		});
		expect(sameMonths.statusCode, sameMonths.body).toBe(200);
		const off = await sendAs(app, admin.jar, "PUT", "/admin/settings", {
			accountEmailEnabled: true,
		});
		expect(off.json().code).toBe("STEP_UP_REQUIRED");
	});

	test("emailing a student invitation needs no proof", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const res = await sendAs(
			app,
			admin.jar,
			"POST",
			`/admin/invitations/${await waitingInvitation("student")}/send`,
		);
		// Account email is off here, so the send itself fails after the check.
		expect(res.json()?.code, res.body).not.toBe("STEP_UP_REQUIRED");
	});

	test("an SSO administrator is never asked for the settings or a staff invitation", async () => {
		const carol = new CookieJar();
		await loginAs(app, "carol", carol);
		const settings = await sendAs(app, carol, "PUT", "/admin/settings", {
			accountEmailEnabled: true,
		});
		expect(settings.statusCode, settings.body).toBe(200);
		const send = await sendAs(
			app,
			carol,
			"POST",
			`/admin/invitations/${await waitingInvitation()}/send`,
		);
		expect(send.json()?.code, send.body).not.toBe("STEP_UP_REQUIRED");
	});

	test("an SSO administrator is never asked", async () => {
		const carol = new CookieJar();
		await loginAs(app, "carol", carol);
		const target = await staffTarget();
		const res = await sendAs(app, carol, "POST", `/admin/users/${target}/enable`);
		expect(res.statusCode, res.body).toBe(200);
		const status = await get(carol, "/me/step-up");
		expect(status.json()).toEqual({
			needed: false,
			windowExpiresAt: null,
			passkey: false,
		});
		const proof = await sendAs(app, carol, "POST", "/me/step-up", { code: "123456" });
		expect(proof.statusCode).toBe(400);
	});

	test("an API key of a local-password administrator is never asked", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const made = await createApiKey(testDb.db, admin.id, {
			name: "Agent",
			scope: "destructive",
			periodDays: 30,
		});
		if (!made.ok) throw new Error(made.reason);
		const target = await staffTarget();
		const res = await app.inject({
			method: "POST",
			url: `/admin/users/${target}/enable`,
			headers: { authorization: `Bearer ${made.secret}` },
		});
		expect(res.statusCode, res.body).toBe(200);
	});

	test("a course-launch session owes no proof", async () => {
		const admin = await localAdministrator(app, testDb.db);
		const session = await testDb.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", admin.id)
			.executeTakeFirstOrThrow();
		// Only a course launch writes this method; the column is never updated in place.
		await sql`update sessions set method = 'lti' where id = ${session.id}`.execute(
			testDb.db,
		);
		expect(await stepUpState(testDb.db, session.id)).toEqual({
			owed: false,
			windowExpiresAt: null,
		});
	});

	test("a first enrolment needs no proof", async () => {
		// localAdministrator enrols from a session that has no factor yet.
		const admin = await localAdministrator(app, testDb.db);
		expect(admin.codes).toHaveLength(10);
	});
});

dbDescribe("the proof itself", () => {
	test("a code proof opens a 30-minute window and gives the session a new ID", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const before = await get(admin.jar, "/me/step-up");
		expect(before.json()).toEqual({
			needed: true,
			windowExpiresAt: null,
			passkey: false,
		});
		const oldCookie = admin.jar.cookieHeader();

		const wrong = await sendAs(app, admin.jar, "POST", "/me/step-up", {
			code: "000000",
		});
		expect(wrong.statusCode).toBe(403);
		expect(wrong.json().code).toBe("WRONG_CODE");
		expect(wrong.body).not.toContain("000000");

		const started = Date.now();
		const proved = await proveStepUp(app, admin);
		const expires = Date.parse(proved.json().windowExpiresAt);
		expect(expires - started).toBeGreaterThanOrEqual(STEP_UP_WINDOW_MS - 1000);
		expect(expires - started).toBeLessThanOrEqual(STEP_UP_WINDOW_MS + 5000);
		expect(proved.json().purpose).toBeNull();
		expect(admin.jar.cookieHeader()).not.toBe(oldCookie);
		// The old session ID gets nothing.
		const old = await app.inject({
			method: "GET",
			url: "/auth/me",
			headers: { cookie: oldCookie },
		});
		expect(old.statusCode).toBe(401);
		const after = await get(admin.jar, "/me/step-up");
		expect(after.json().windowExpiresAt).toBe(proved.json().windowExpiresAt);

		const audit = await testDb.db
			.selectFrom("audit_events")
			.select("metadata")
			.where("action", "=", "auth.second_factor_verified")
			.execute();
		expect(audit.at(-1)?.metadata).toMatchObject({ flow: "step_up" });
	});

	test("a passkey proof answers its own challenge", async () => {
		const admin = await localAdministrator(app, testDb.db);
		const key = new SoftPasskey(PUBLIC_URL);
		const reg = await sendAs(
			app,
			admin.jar,
			"POST",
			"/me/second-factor/webauthn/start",
		);
		const added = await sendAs(app, admin.jar, "POST", "/me/second-factor/webauthn", {
			credential: key.register(reg.json()),
			label: "Laptop",
		});
		expect(added.statusCode, added.body).toBe(200);
		await ageProof(testDb.db, admin.id);
		expect((await get(admin.jar, "/me/step-up")).json().passkey).toBe(true);

		const start = await sendAs(app, admin.jar, "POST", "/me/step-up/passkey/start");
		expect(start.statusCode, start.body).toBe(200);
		const proved = await sendAs(app, admin.jar, "POST", "/me/step-up", {
			credential: key.authenticate(start.json()),
		});
		expect(proved.statusCode, proved.body).toBe(200);
		const promote = await sendAs(
			app,
			admin.jar,
			"POST",
			`/admin/users/${NOBODY}/promote`,
		);
		expect(promote.statusCode).toBe(404);
	});

	test("a body with neither or both proofs is refused", async () => {
		const admin = await localAdministrator(app, testDb.db);
		const none = await sendAs(app, admin.jar, "POST", "/me/step-up", {});
		expect(none.statusCode).toBe(400);
		const both = await sendAs(app, admin.jar, "POST", "/me/step-up", {
			code: "123456",
			credential: {
				id: "x",
				rawId: "x",
				type: "public-key",
				response: { clientDataJSON: "" },
			},
		});
		expect(both.statusCode).toBe(400);
	});

	test("a proof unlocks only the session that made it", async () => {
		const first = await localAdministrator(app, testDb.db);
		// A second sign-in of the same account passes the gate with a recovery code.
		const second: LocalAdministrator = {
			jar: new CookieJar(),
			id: first.id,
			codes: first.codes.splice(0, 3),
		};
		await loginAs(app, "admin", second.jar);
		const gate = await sendAs(app, second.jar, "POST", "/me/second-factor/verify", {
			code: second.codes.shift(),
		});
		expect(gate.statusCode, gate.body).toBe(204);
		await ageProof(testDb.db, first.id);

		await proveStepUp(app, first);
		const target = `/admin/users/${NOBODY}/promote`;
		expect((await sendAs(app, first.jar, "POST", target)).statusCode).toBe(404);
		const other = await sendAs(app, second.jar, "POST", target);
		expect(other.json().code).toBe("STEP_UP_REQUIRED");
	});

	test("activity does not extend the window", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id, 29);
		const proofAt = await testDb.db
			.selectFrom("sessions")
			.select("second_factor_at")
			.where("user_id", "=", admin.id)
			.executeTakeFirstOrThrow();
		const target = `/admin/users/${NOBODY}/promote`;
		for (let i = 0; i < 3; i += 1) {
			expect((await get(admin.jar, "/auth/me")).statusCode).toBe(200);
			expect((await sendAs(app, admin.jar, "POST", target)).statusCode).toBe(404);
		}
		const still = await testDb.db
			.selectFrom("sessions")
			.select("second_factor_at")
			.where("user_id", "=", admin.id)
			.executeTakeFirstOrThrow();
		expect(still.second_factor_at).toEqual(proofAt.second_factor_at);

		// Two minutes on, the window has closed however busy the session was.
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
		const later = await sendAs(app, admin.jar, "POST", target);
		expect(later.json().code).toBe("STEP_UP_REQUIRED");
	});

	test("two proofs racing in one session: one opens the window, the other is refused without an error", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const copy = () => {
			const jar = new CookieJar();
			jar.capture(admin.jar.cookieHeader().split("; "));
			return jar;
		};
		const [a, b] = await Promise.all([
			sendAs(app, copy(), "POST", "/me/step-up", { code: admin.codes[0] }),
			sendAs(app, copy(), "POST", "/me/step-up", { code: admin.codes[1] }),
		]);
		expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401]);
	});

	test("a second-factor check racing another in one session is refused without an error", async () => {
		const admin = await localAdministrator(app, testDb.db);
		const jar = new CookieJar();
		await loginAs(app, "admin", jar);
		const copy = () => {
			const one = new CookieJar();
			one.capture(jar.cookieHeader().split("; "));
			return one;
		};
		const [a, b] = await Promise.all([
			sendAs(app, copy(), "POST", "/me/second-factor/verify", { code: admin.codes[0] }),
			sendAs(app, copy(), "POST", "/me/second-factor/verify", { code: admin.codes[1] }),
		]);
		expect([a.statusCode, b.statusCode].sort()).toEqual([204, 401]);
	});

	test("a session still at the sign-in gate cannot step up", async () => {
		const first = await localAdministrator(app, testDb.db);
		const jar = new CookieJar();
		await loginAs(app, "admin", jar);
		const res = await sendAs(app, jar, "POST", "/me/step-up", { code: first.codes[0] });
		expect(res.statusCode).toBe(403);
		expect(res.json().code).toBe("SECOND_FACTOR_REQUIRED");
		const id = hashSessionToken(jar.get("portikus_session") ?? "");
		expect((await stepUpState(testDb.db, id)).owed).toBe(false);
	});
});

dbDescribe("a session that vanishes before the step-up check", () => {
	const REVOKE = `/admin/agent-keys/${NOBODY}/openai`;

	/**
	 * A server whose database deletes the caller's session row right after the
	 * auth hook has read it: the gap between the auth hook and the step-up
	 * preHandler (SPEC.md section 5.3).
	 */
	async function appThatRevokesMidRequest(userId: string) {
		const config = testConfig(mock.issuer);
		const sessionReads = new Set<unknown>();
		let revoked = false;
		const racing = buildServer({
			db: testDb.db.withPlugin({
				transformQuery({ node, queryId }) {
					if (
						SelectQueryNode.is(node) &&
						node.from?.froms.some(
							(from) => TableNode.is(from) && from.table.identifier.name === "sessions",
						)
					) {
						sessionReads.add(queryId);
					}
					return node;
				},
				async transformResult({ result, queryId }) {
					if (!revoked && sessionReads.has(queryId)) {
						revoked = true;
						await testDb.db
							.deleteFrom("sessions")
							.where("user_id", "=", userId)
							.execute();
					}
					return result;
				},
			}),
			config,
			logger: collectingLogger("debug").logger,
			oidc: createOidcClient(toAuthOptions(config)),
			dex: stubDex().dex,
		});
		await racing.ready();
		return racing;
	}

	test("a session revoked mid-request is refused, not let through", async () => {
		const admin = await localAdministrator(app, testDb.db);
		const racing = await appThatRevokesMidRequest(admin.id);
		try {
			const res = await sendAs(racing, admin.jar, "DELETE", REVOKE);
			expect(res.statusCode, res.body).toBe(401);
			expect(res.json().code).toBe("UNAUTHORIZED");
		} finally {
			await racing.close();
		}
	});

	test("a session that is present and stepped up still passes", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await proveStepUp(app, admin);
		const res = await sendAs(app, admin.jar, "DELETE", REVOKE);
		expect(res.statusCode, res.body).toBe(404);
		expect(res.json().code).toBe("NOT_FOUND");
	});

	test("a session that is present and not stepped up gets the step-up answer", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const res = await sendAs(app, admin.jar, "DELETE", REVOKE);
		expect(res.statusCode, res.body).toBe(403);
		expect(res.json().code).toBe("STEP_UP_REQUIRED");
	});
});

dbDescribe("a re-enable that races a role change (SPEC.md section 5.3, #2761)", () => {
	test("the step-up check reads on the re-enable's own connection, so one free connection is enough", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const target = await staffTarget();
		const config = testConfig(mock.issuer);
		const oneConnection = createDb(process.env.TEST_DATABASE_URL as string, 1);
		const narrow = buildServer({
			db: oneConnection,
			config,
			logger: collectingLogger("debug").logger,
			oidc: createOidcClient(toAuthOptions(config)),
			dex: stubDex().dex,
		});
		await narrow.ready();
		try {
			// A second pool connection taken while the row lock is held would wait out the pool timeout.
			const res = await sendAs(
				narrow,
				admin.jar,
				"POST",
				`/admin/users/${target}/enable`,
			);
			expect(res.json().code, res.body).toBe("STEP_UP_REQUIRED");
		} finally {
			await narrow.close();
			await oneConnection.destroy();
		}
	});

	test("a student made staff while the re-enable waits still needs a proof", async () => {
		const admin = await localAdministrator(app, testDb.db);
		await ageProof(testDb.db, admin.id);
		const target = await staffTarget("student");
		let res: Awaited<ReturnType<typeof sendAs>> | undefined;
		await testDb.db.transaction().execute(async (trx) => {
			await trx
				.selectFrom("users")
				.select("id")
				.where("id", "=", target)
				.forUpdate()
				.execute();
			const sent = sendAs(app, admin.jar, "POST", `/admin/users/${target}/enable`);
			sent.then((r) => {
				res = r;
			});
			// Wait until the request is held by the row lock, then make the target staff.
			await vi.waitFor(
				async () => {
					const { rows } = await sql<{ n: number }>`select count(*)::int as n
						from pg_stat_activity
						where datname = current_database() and wait_event_type = 'Lock'`.execute(
						testDb.db,
					);
					expect(rows[0]?.n ?? 0).toBeGreaterThan(0);
				},
				{ timeout: 5000 },
			);
			await trx
				.updateTable("users")
				.set({ role: "instructor" })
				.where("id", "=", target)
				.execute();
		});
		await vi.waitFor(() => expect(res).toBeDefined(), { timeout: 5000 });
		expect(res?.json().code, res?.body).toBe("STEP_UP_REQUIRED");
		const row = await testDb.db
			.selectFrom("users")
			.select("disabled_at")
			.where("id", "=", target)
			.executeTakeFirstOrThrow();
		expect(row.disabled_at).not.toBeNull();
	});
});
