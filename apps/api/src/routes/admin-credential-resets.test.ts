import {
	createOidcClient,
	createSession,
	DEX_ACCOUNT_ISSUER,
	dexLocalSubject,
	LOCAL_ADMIN_USER_ID,
	precreateDexAccount,
} from "@portikus/auth";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { dbDescribe } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { beforeEach, expect, test } from "vitest";
import {
	consumeAccountEmailToken,
	issueAccountEmailToken,
} from "../account-email/tokens.js";
import { INSTALL_ADMIN_REFUSAL } from "../admin/install-admin.js";
import { RESET_NOTICE_TITLES } from "../admin/reset-notice.js";
import { toAuthOptions } from "../auth-options.js";
import { buildServer } from "../server.js";
import { failAuditFor } from "../testing/fail-audit.js";
import { holdOpen, someoneWaits } from "../testing/held-transaction.js";
import { stubDex } from "../testing/stub-dex.js";
import { PUBLIC_URL, testConfig, useApiWorld } from "../testing/test-support.js";

/**
 * Administrator resets of a password or second factor tell the holder,
 * and the install administrator is protected from other administrators
 * (SPEC.md sections 5.1 and 24.13).
 */

let app: FastifyInstance;
let stub: ReturnType<typeof stubDex>;

const world = useApiWorld({ server: false });

beforeEach(async () => {
	stub = stubDex();
	const config = testConfig(world.mock.issuer);
	app = buildServer({
		db: world.db,
		config,
		logger: collectingLogger("debug").logger,
		oidc: createOidcClient(toAuthOptions(config)),
		dex: stub.dex,
		previewPollIntervalMs: 50,
	});
	await app.ready();
	return async () => {
		await app.close();
	};
});

async function adminJar(): Promise<CookieJar> {
	const jar = new CookieJar();
	await loginAs(app, "carol", jar);
	return jar;
}

function post(jar: CookieJar, url: string) {
	return app.inject({ method: "POST", url, headers: csrfHeaders(jar, PUBLIC_URL) });
}

/** A Dex local account with a password in the stub, as `Add user` makes. */
async function dexAccount(
	dexUserId: string,
	email: string,
	role: "student" | "administrator",
) {
	const id = await precreateDexAccount(world.db, {
		userId: dexUserId,
		email,
		username: email.split("@")[0] ?? "x",
		displayName: email,
		role,
	});
	stub.passwords.set(email, { email, username: "x", userId: dexUserId, hash: "h" });
	return id;
}

async function idOf(subject: string): Promise<string> {
	const row = await world.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", subject)
		.executeTakeFirstOrThrow();
	return row.id;
}

async function notices(userId: string) {
	return world.db
		.selectFrom("notifications")
		.select(["title", "body", "tone"])
		.where("user_id", "=", userId)
		.execute();
}

async function auditRows(action: string) {
	return world.db
		.selectFrom("audit_events")
		.select(["actor", "target", "result", "metadata"])
		.where("action", "=", action)
		.orderBy("id")
		.execute();
}

dbDescribe("Reset two-factor sign-in", () => {
	test("clears the factors, ends sessions, audits, and tells the holder", async () => {
		const carol = await adminJar();
		const hal = await dexAccount(crypto.randomUUID(), "hal@example.edu", "student");
		await world.db
			.insertInto("user_second_factors")
			.values({ user_id: hal, kind: "totp", secret: "s", label: "phone" })
			.execute();
		await createSession(world.db, hal, 3600, { method: "oidc", courseUserId: null });
		const link = await issueAccountEmailToken(world.db, {
			userId: hal,
			purpose: "reset",
			createdBy: null,
		});

		const res = await post(carol, `/admin/dex-users/${hal}/reset-second-factor`);
		expect(res.statusCode).toBe(200);
		// Every credential change ends the account's emailed links (SPEC.md section 5.3).
		expect(await consumeAccountEmailToken(world.db, link.token, "reset")).toBeNull();

		const factors = await world.db
			.selectFrom("user_second_factors")
			.select("id")
			.where("user_id", "=", hal)
			.execute();
		expect(factors).toEqual([]);
		const sessions = await world.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", hal)
			.execute();
		expect(sessions).toEqual([]);
		expect(await auditRows("auth.second_factor_reset")).toEqual([
			{ actor: `user:${await idOf("carol")}`, target: hal, result: "ok", metadata: {} },
		]);
		const [notice] = await notices(hal);
		expect(notice?.title).toBe(RESET_NOTICE_TITLES.second_factor);
		expect(notice?.body).toMatch(
			/^An administrator reset your two-factor sign-in on \d{4}-\d{2}-\d{2}\. If you did not ask for this, tell your instructor or the site administrator\.$/,
		);
	});

	test("takes the account's lock before it touches a session row (SPEC.md section 24)", async () => {
		// The enrolment confirm locks the account, then the enrolling session. The
		// reset must take them in the same order, or the two deadlock.
		const carol = await adminJar();
		const hal = await dexAccount(crypto.randomUUID(), "hal@example.edu", "student");
		await world.db
			.insertInto("user_second_factors")
			.values({ user_id: hal, kind: "totp", secret: "s", label: "phone" })
			.execute();
		await createSession(world.db, hal, 3600, { method: "oidc", courseUserId: null });
		const held = await holdOpen(async (trx) => {
			await trx
				.selectFrom("users")
				.select("id")
				.where("id", "=", hal)
				.forUpdate()
				.execute();
		});
		const resetting = post(carol, `/admin/dex-users/${hal}/reset-second-factor`);
		try {
			await expect.poll(() => someoneWaits(world.db)).toBe(true);
			// A session row the reset has already changed or deleted is locked by it.
			const free = await world.db
				.selectFrom("sessions")
				.select("id")
				.where("user_id", "=", hal)
				.forUpdate()
				.skipLocked()
				.execute();
			expect(free).toHaveLength(1);
		} finally {
			await held.commit();
		}
		expect((await resetting).statusCode).toBe(200);
		const left = await world.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", hal)
			.execute();
		expect(left).toEqual([]);
	});

	test("refuses the caller's own account and an account with no Dex password", async () => {
		const carol = await adminJar();
		const own = await post(
			carol,
			`/admin/dex-users/${await idOf("carol")}/reset-second-factor`,
		);
		expect(own.statusCode).toBe(400);
		await loginAs(app, "alice", new CookieJar());
		const sso = await post(
			carol,
			`/admin/dex-users/${await idOf("alice")}/reset-second-factor`,
		);
		expect(sso.statusCode).toBe(400);
	});
});

dbDescribe("A reset whose audit row cannot be written does not happen", () => {
	async function sessionsOf(userId: string) {
		return world.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", userId)
			.execute();
	}

	test("the password stays, and so do the sessions", async () => {
		const carol = await adminJar();
		const hal = await dexAccount(crypto.randomUUID(), "hal@example.edu", "student");
		await createSession(world.db, hal, 3600, { method: "oidc", courseUserId: null });
		const restore = await failAuditFor(world.db, "dex_user.password_reset");
		try {
			const res = await post(carol, `/admin/dex-users/${hal}/reset-password`);
			expect(res.statusCode).toBeGreaterThanOrEqual(500);
		} finally {
			await restore();
		}
		expect(stub.passwords.get("hal@example.edu")?.hash).toBe("h");
		expect(await sessionsOf(hal)).toHaveLength(1);
		expect(await notices(hal)).toEqual([]);
	});

	test("the second factor stays, and so do the sessions", async () => {
		const carol = await adminJar();
		const hal = await dexAccount(crypto.randomUUID(), "hal@example.edu", "student");
		await world.db
			.insertInto("user_second_factors")
			.values({ user_id: hal, kind: "totp", secret: "s", label: "phone" })
			.execute();
		await createSession(world.db, hal, 3600, { method: "oidc", courseUserId: null });
		const restore = await failAuditFor(world.db, "auth.second_factor_reset");
		try {
			const res = await post(carol, `/admin/dex-users/${hal}/reset-second-factor`);
			expect(res.statusCode).toBe(500);
		} finally {
			await restore();
		}
		const factors = await world.db
			.selectFrom("user_second_factors")
			.select("id")
			.where("user_id", "=", hal)
			.execute();
		expect(factors).toHaveLength(1);
		expect(await sessionsOf(hal)).toHaveLength(1);
	});
});

dbDescribe("The holder is told", () => {
	test("a password reset writes a notice", async () => {
		const carol = await adminJar();
		const hal = await dexAccount(crypto.randomUUID(), "hal@example.edu", "student");
		expect(
			(await post(carol, `/admin/dex-users/${hal}/reset-password`)).statusCode,
		).toBe(200);
		const list = await notices(hal);
		expect(list.map((n) => n.title)).toEqual([RESET_NOTICE_TITLES.password]);
		expect(list[0]?.body).toContain("An administrator reset your password on ");
	});

	test("both resets give one notice that names both", async () => {
		const carol = await adminJar();
		const hal = await dexAccount(crypto.randomUUID(), "hal@example.edu", "student");
		await post(carol, `/admin/dex-users/${hal}/reset-password`);
		await post(carol, `/admin/dex-users/${hal}/reset-second-factor`);
		const list = await notices(hal);
		expect(list.map((n) => n.title)).toEqual([RESET_NOTICE_TITLES.both]);
		expect(list[0]?.body).toContain(
			"An administrator reset your password and your two-factor sign-in on ",
		);
	});
});

dbDescribe("Install administrator protection", () => {
	const actions: [string, (id: string) => string, string][] = [
		[
			"reset password",
			(id) => `/admin/dex-users/${id}/reset-password`,
			"dex_user.password_reset",
		],
		[
			"reset second factor",
			(id) => `/admin/dex-users/${id}/reset-second-factor`,
			"auth.second_factor_reset",
		],
		["remove", (id) => `/admin/dex-users/${id}/remove`, "dex_user.removed"],
		["disable", (id) => `/admin/users/${id}/disable`, "user.disabled"],
		["demote", (id) => `/admin/users/${id}/demote`, "user.role_changed"],
		["promote", (id) => `/admin/users/${id}/promote`, "user.role_changed"],
		[
			"make instructor",
			(id) => `/admin/users/${id}/make-instructor`,
			"user.role_changed",
		],
		[
			"remove instructor",
			(id) => `/admin/users/${id}/remove-instructor`,
			"user.role_changed",
		],
	];

	for (const [name, url, action] of actions) {
		test(`another administrator cannot ${name} it, and the attempt is audited`, async () => {
			const carol = await adminJar();
			const installAdmin = await dexAccount(
				LOCAL_ADMIN_USER_ID,
				"admin@example.edu",
				"administrator",
			);
			const res = await post(carol, url(installAdmin));
			expect(res.statusCode).toBe(403);
			expect(res.json().message).toBe(INSTALL_ADMIN_REFUSAL);
			const rows = await auditRows(action);
			expect(rows).toEqual([
				{
					actor: `user:${await idOf("carol")}`,
					target: installAdmin,
					result: "denied",
					metadata: expect.objectContaining({ reason: "install_administrator" }),
				},
			]);
			const row = await world.db
				.selectFrom("users")
				.select(["role", "disabled_at"])
				.where("id", "=", installAdmin)
				.executeTakeFirstOrThrow();
			expect(row).toEqual({ role: "administrator", disabled_at: null });
			expect(await notices(installAdmin)).toEqual([]);
		});
	}

	test("the install administrator can act on itself and on others", async () => {
		const carol = await adminJar();
		const carolId = await idOf("carol");
		// Carol's own account becomes the install administrator.
		await world.db
			.updateTable("users")
			.set({
				oidc_issuer: DEX_ACCOUNT_ISSUER,
				oidc_subject: dexLocalSubject(LOCAL_ADMIN_USER_ID),
			})
			.where("id", "=", carolId)
			.execute();
		// A Dex local account must pass the second-factor gate first.
		await world.db
			.updateTable("sessions")
			.set({ second_factor_at: new Date().toISOString() })
			.where("user_id", "=", carolId)
			.execute();
		// Not the guard's 403: only the existing self-refusal applies.
		const own = await post(carol, `/admin/users/${carolId}/disable`);
		expect(own.statusCode).toBe(400);
		expect(own.json().message).not.toBe(INSTALL_ADMIN_REFUSAL);
		expect(await auditRows("user.disabled")).toEqual([]);
		const hal = await dexAccount(crypto.randomUUID(), "hal@example.edu", "student");
		expect((await post(carol, `/admin/users/${hal}/make-instructor`)).statusCode).toBe(
			200,
		);
	});
});
