import { createSession } from "@portikus/auth";
import {
	base32Decode,
	CookieJar,
	csrfHeaders,
	loginAs,
	SoftPasskey,
	totpCode,
	totpStep,
} from "@portikus/auth/testing";
import { dbDescribe } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { sql } from "kysely";
import { expect, test, vi } from "vitest";
import { holdOpen, someoneWaits } from "../testing/held-transaction.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * Two-step sign-in for Dex local passwords (SPEC.md section 24.13). The mock
 * provider's "admin" user carries a Dex local-password subject, so its
 * sign-in goes through the real callback; "alice" signs in through another
 * provider and is never asked.
 */

let lines: Record<string, unknown>[];

const world = useApiWorld({
	logger: () => {
		const collected = collectingLogger("debug");
		lines = collected.lines;
		return collected.logger;
	},
});

function get(jar: CookieJar, url: string) {
	return world.app.inject({
		method: "GET",
		url,
		headers: { cookie: jar.cookieHeader() },
	});
}

async function post(jar: CookieJar, url: string, payload: object = {}) {
	const res = await world.app.inject({
		method: "POST",
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
	// Like a browser, keep the new cookie a gate or step-up sets (SPEC.md section 5.3).
	jar.capture(res);
	return res;
}

async function signIn(user: string): Promise<CookieJar> {
	const jar = new CookieJar();
	await loginAs(world.app, user, jar);
	return jar;
}

/** Enrol an authenticator, returning its secret and the recovery codes. */
async function enrol(jar: CookieJar): Promise<{ secret: Buffer; codes: string[] }> {
	const start = await post(jar, "/me/second-factor/totp/start");
	expect(start.statusCode).toBe(200);
	const { token, secret: text } = start.json();
	const secret = base32Decode(text);
	const step = totpStep(Date.now());
	const done = await post(jar, "/me/second-factor/totp", {
		token,
		code: totpCode(secret, step),
		label: "Phone",
	});
	expect(done.statusCode).toBe(200);
	return { secret, codes: done.json().recoveryCodes };
}

/**
 * Thirty wrong codes, ten in each of three ten-minute windows, so the
 * account's daily cap refuses. Leaves the clock in a fresh ten-minute window.
 * `waiting` sessions make a request in each window, as an open tab does, so
 * the idle limit does not end them meanwhile.
 */
async function spendTheDay(
	jar: CookieJar,
	start: number,
	waiting: CookieJar[] = [],
): Promise<void> {
	for (let window = 0; window < 3; window++) {
		vi.setSystemTime(start + window * 11 * 60_000);
		for (const tab of waiting) await get(tab, "/auth/me");
		for (let i = 0; i < 10; i++) {
			const res = await post(jar, "/me/second-factor/verify", { code: "WRONG-CODE" });
			expect(res.statusCode).toBe(403);
		}
	}
	vi.setSystemTime(start + 3 * 11 * 60_000);
}

async function auditActions(): Promise<string[]> {
	const rows = await world.db
		.selectFrom("audit_events")
		.select("action")
		.where("action", "like", "auth.second_factor%")
		.orderBy("id")
		.execute();
	return rows.map((r) => r.action);
}

dbDescribe("the second-factor gate", () => {
	test("a local-password account must enrol before anything else", async () => {
		const jar = await signIn("admin");
		expect((await get(jar, "/auth/me")).json()).toMatchObject({
			secondFactor: "enrol",
		});
		const blocked = await get(jar, "/me/settings");
		expect(blocked.statusCode).toBe(403);
		expect(blocked.json().code).toBe("SECOND_FACTOR_REQUIRED");
		expect((await get(jar, "/me/second-factor")).statusCode).toBe(200);
	});

	test("an account from another provider is never asked", async () => {
		const jar = await signIn("alice");
		expect((await get(jar, "/auth/me")).json()).toMatchObject({ secondFactor: null });
		expect((await get(jar, "/me/settings")).statusCode).toBe(200);
		const status = await get(jar, "/me/second-factor");
		expect(status.statusCode).toBe(400);
		expect(status.json().code).toBe("NOT_LOCAL_PASSWORD");
	});

	test("enrolment shows a QR code and the secret, and lifts the gate for this session", async () => {
		const jar = await signIn("admin");
		const start = await post(jar, "/me/second-factor/totp/start");
		const body = start.json();
		expect(start.headers["cache-control"]).toBe("no-store");
		expect(body.qrCode).toMatch(/^data:image\/svg\+xml;base64,/);
		expect(body.secret).toMatch(/^[A-Z2-7]{32}$/);
		expect(body.uri).toContain(`secret=${body.secret}`);

		const secret = base32Decode(body.secret);
		const done = await post(jar, "/me/second-factor/totp", {
			token: body.token,
			code: totpCode(secret, totpStep(Date.now())),
		});
		expect(done.statusCode).toBe(200);
		expect(done.json().recoveryCodes).toHaveLength(10);
		expect((await get(jar, "/me/settings")).statusCode).toBe(200);

		const status = (await get(jar, "/me/second-factor")).json();
		expect(status.recoveryCodesLeft).toBe(10);
		expect(status.factors).toMatchObject([
			{ kind: "totp", label: "Authenticator app" },
		]);
		expect(await auditActions()).toEqual(["auth.second_factor_enrolled"]);
		// Neither the secret nor a code reaches the log.
		expect(JSON.stringify(lines)).not.toContain(body.secret);
		expect(JSON.stringify(lines)).not.toContain(done.json().recoveryCodes[0]);
	});

	test("a wrong first code or a forged token enrols nothing", async () => {
		const jar = await signIn("admin");
		const { token } = (await post(jar, "/me/second-factor/totp/start")).json();
		const wrong = await post(jar, "/me/second-factor/totp", { token, code: "000000" });
		expect(wrong.statusCode).toBe(403);
		expect(wrong.json().code).toBe("WRONG_CODE");
		const forged = await post(jar, "/me/second-factor/totp", {
			token: `${Date.now() + 60_000}.v1:AAAA`,
			code: "123456",
		});
		expect(forged.statusCode).toBe(400);
		const short = await post(jar, "/me/second-factor/totp", { token, code: "12" });
		expect(short.json().message).toBe("Enter the 6-digit code");
		expect((await get(jar, "/me/second-factor")).json().factors).toEqual([]);
	});

	test("the next sign-in must verify, even before changing a password", async () => {
		const first = await signIn("admin");
		const { secret } = await enrol(first);
		await world.db.updateTable("users").set({ must_change_password: true }).execute();

		const jar = await signIn("admin");
		expect((await get(jar, "/auth/me")).json()).toMatchObject({
			secondFactor: "verify",
		});
		const password = await post(jar, "/me/password", {
			currentPassword: "x",
			newPassword: "a long enough new password",
		});
		expect(password.json().code).toBe("SECOND_FACTOR_REQUIRED");
		// An unverified session cannot add a factor of its own.
		const add = await post(jar, "/me/second-factor/totp/start");
		expect(add.statusCode).toBe(403);

		const wrong = await post(jar, "/me/second-factor/verify", { code: "000000" });
		expect(wrong.statusCode).toBe(403);
		expect(wrong.json().code).toBe("WRONG_CODE");

		const next = totpStep(Date.now()) + 1;
		const ok = await post(jar, "/me/second-factor/verify", {
			code: totpCode(secret, next),
		});
		expect(ok.statusCode).toBe(204);
		expect((await get(jar, "/auth/me")).json()).toMatchObject({
			secondFactor: null,
			mustChangePassword: true,
		});
		expect(await auditActions()).toEqual([
			"auth.second_factor_enrolled",
			"auth.second_factor_failed",
			"auth.second_factor_verified",
		]);
	});

	test("a code works once, across sessions too", async () => {
		const first = await signIn("admin");
		const { secret } = await enrol(first);
		const code = totpCode(secret, totpStep(Date.now()) + 1);
		const a = await signIn("admin");
		const b = await signIn("admin");
		expect((await post(a, "/me/second-factor/verify", { code })).statusCode).toBe(204);
		expect((await post(b, "/me/second-factor/verify", { code })).statusCode).toBe(403);
	});

	test("a new session secret, as on a restored server, leaves the factor working", async () => {
		const { secret } = await enrol(await signIn("admin"));
		await world.app.close();
		world.app = buildTestServer(world.db, world.mock.issuer, {
			SESSION_COOKIE_SECRET: "a rotated session secret, nothing like the first one",
		});
		await world.app.ready();
		const jar = await signIn("admin");
		const ok = await post(jar, "/me/second-factor/verify", {
			code: totpCode(secret, totpStep(Date.now()) + 1),
		});
		expect(ok.statusCode).toBe(204);
	});

	test("another second-factor key cannot open the factor", async () => {
		const { secret } = await enrol(await signIn("admin"));
		await world.app.close();
		world.app = buildTestServer(world.db, world.mock.issuer, {
			SECOND_FACTOR_KEY: "9a".repeat(32),
		});
		await world.app.ready();
		const jar = await signIn("admin");
		const refused = await post(jar, "/me/second-factor/verify", {
			code: totpCode(secret, totpStep(Date.now()) + 1),
		});
		expect(refused.statusCode).toBe(403);
	});

	test("a recovery code signs in once", async () => {
		const first = await signIn("admin");
		const { codes } = await enrol(first);
		const jar = await signIn("admin");
		const code = codes[0] as string;
		expect((await post(jar, "/me/second-factor/verify", { code })).statusCode).toBe(
			204,
		);
		expect((await get(jar, "/me/second-factor")).json().recoveryCodesLeft).toBe(9);
		const again = await signIn("admin");
		expect((await post(again, "/me/second-factor/verify", { code })).statusCode).toBe(
			403,
		);
	});

	test("ten wrong codes per account, then 429, audited once", async () => {
		const first = await signIn("admin");
		const { secret } = await enrol(first);
		const jar = await signIn("admin");
		for (let i = 0; i < 10; i++) {
			const res = await post(jar, "/me/second-factor/verify", { code: "WRONG-CODE" });
			expect(res.statusCode).toBe(403);
		}
		const refused = await post(jar, "/me/second-factor/verify", {
			code: totpCode(secret, totpStep(Date.now()) + 1),
		});
		expect(refused.statusCode).toBe(429);
		expect(refused.json()).toEqual({
			code: "RATE_LIMITED",
			message: "Too many wrong codes. Wait a few minutes, or use a recovery code.",
		});
		await post(jar, "/me/second-factor/verify", { code: "WRONG-CODE" });
		const throttled = await world.db
			.selectFrom("audit_events")
			.select("metadata")
			.where("action", "=", "auth.throttled")
			.execute();
		expect(throttled).toHaveLength(1);
		expect(throttled[0]?.metadata).toMatchObject({ scope: "second-factor" });
	});

	test("thirty wrong codes in a day stop the account for the day and tell its holder once", async () => {
		const first = await signIn("admin");
		const { secret } = await enrol(first);
		const jar = await signIn("admin");
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"], now: start });
		try {
			for (let window = 0; window < 3; window++) {
				vi.setSystemTime(start + window * 11 * 60_000);
				for (let i = 0; i < 10; i++) {
					const res = await post(jar, "/me/second-factor/verify", {
						code: "WRONG-CODE",
					});
					expect(res.statusCode).toBe(403);
				}
			}
			vi.setSystemTime(start + 3 * 11 * 60_000);
			const refused = await post(jar, "/me/second-factor/verify", {
				code: totpCode(secret, totpStep(Date.now())),
			});
			expect(refused.statusCode).toBe(429);
			vi.setSystemTime(start + 4 * 11 * 60_000);
			expect(
				(await post(jar, "/me/second-factor/verify", { code: "WRONG-CODE" }))
					.statusCode,
			).toBe(429);
		} finally {
			vi.useRealTimers();
		}
		const throttled = await world.db
			.selectFrom("audit_events")
			.select("metadata")
			.where("action", "=", "auth.throttled")
			.execute();
		expect(throttled).toHaveLength(1);
		expect(throttled[0]?.metadata).toMatchObject({ scope: "second-factor-daily" });
		const notices = await world.db
			.selectFrom("notifications")
			.select(["body", "kept"])
			.execute();
		expect(notices).toHaveLength(1);
		expect(notices[0]?.kept).toBe(true);
		expect(notices[0]?.body).toContain(
			"Someone entered many wrong two-step sign-in codes for your account today.",
		);
		// Whoever spent the codes knows the password (ADR 0053).
		expect(notices[0]?.body).toContain("change it in Settings");
	});

	test("a passkey post with no challenge gives back only its own try", async () => {
		const first = await signIn("admin");
		const { secret } = await enrol(first);
		const jar = await signIn("admin");
		// Ten posts in the ten-minute window; without the give-back the next try is refused.
		for (let i = 0; i < 10; i++) {
			const res = await post(jar, "/me/second-factor/webauthn/verify", {
				credential: NO_CHALLENGE_CREDENTIAL,
			});
			expect(res.json().code).toBe("PASSKEY_EXPIRED");
		}
		// An app code, which a refused count never lets through.
		const ok = await post(jar, "/me/second-factor/verify", {
			code: totpCode(secret, totpStep(Date.now()) + 1),
		});
		expect(ok.statusCode).toBe(204);
	});

	test("after the daily cap, passkey posts with no challenge give nothing back", async () => {
		const first = await signIn("admin");
		const { secret } = await enrol(first);
		const jar = await signIn("admin");
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"], now: start });
		try {
			await spendTheDay(jar, start);
			// A passkey may still pass the cap, but these reach no check.
			for (let i = 0; i < 10; i++) {
				const res = await post(jar, "/me/second-factor/webauthn/verify", {
					credential: NO_CHALLENGE_CREDENTIAL,
				});
				expect(res.json().code).toBe("PASSKEY_EXPIRED");
			}
			const refused = await post(jar, "/me/second-factor/verify", {
				code: totpCode(secret, totpStep(Date.now())),
			});
			expect(refused.statusCode).toBe(429);
		} finally {
			vi.useRealTimers();
		}
	});

	test("the last factor cannot be removed; a second one can be", async () => {
		const jar = await signIn("admin");
		await enrol(jar);
		const [only] = (await get(jar, "/me/second-factor")).json().factors;
		const remove = (id: string) =>
			world.app.inject({
				method: "DELETE",
				url: `/me/second-factor/${id}`,
				headers: csrfHeaders(jar, PUBLIC_URL),
			});
		const refused = await remove(only.id);
		expect(refused.statusCode).toBe(409);
		expect(refused.json().code).toBe("LAST_SECOND_FACTOR");

		await enrol(jar);
		expect((await remove(only.id)).statusCode).toBe(204);
		expect((await get(jar, "/me/second-factor")).json().factors).toHaveLength(1);
		expect((await remove(only.id)).statusCode).toBe(404);
	});
});

/** Register a software passkey, returning the recovery codes. */
async function enrolPasskey(jar: CookieJar, key: SoftPasskey): Promise<string[]> {
	const start = await post(jar, "/me/second-factor/webauthn/start");
	expect(start.statusCode).toBe(200);
	const done = await post(jar, "/me/second-factor/webauthn", {
		credential: key.register(start.json()),
		label: "Laptop",
	});
	expect(done.statusCode).toBe(200);
	return done.json().recoveryCodes;
}

/** A well-formed passkey answer, posted when no challenge was started. */
const NO_CHALLENGE_CREDENTIAL = {
	id: "x",
	rawId: "x",
	type: "public-key",
	response: { clientDataJSON: "" },
};

async function passkeySignIn(jar: CookieJar, key: SoftPasskey) {
	const start = await post(jar, "/me/second-factor/webauthn/verify/start");
	expect(start.statusCode).toBe(200);
	return post(jar, "/me/second-factor/webauthn/verify", {
		credential: key.authenticate(start.json()),
	});
}

async function auditRows(action: string) {
	return world.db
		.selectFrom("audit_events")
		.select("metadata")
		.where("action", "=", action)
		.orderBy("id")
		.execute();
}

dbDescribe("passkeys", () => {
	test("a refused code offers a passkey to someone who has one", async () => {
		const key = new SoftPasskey(PUBLIC_URL);
		await enrolPasskey(await signIn("admin"), key);
		const jar = await signIn("admin");
		for (let i = 0; i < 10; i++) {
			await post(jar, "/me/second-factor/verify", { code: "WRONG-CODE" });
		}
		const refused = await post(jar, "/me/second-factor/verify", { code: "123456" });
		expect(refused.statusCode).toBe(429);
		expect(refused.json().message).toBe(
			"Too many wrong codes. Wait a few minutes, or use a recovery code or a passkey.",
		);
	});

	test("a passkey enrols at the gate and signs the next session in", async () => {
		const key = new SoftPasskey(PUBLIC_URL);
		const jar = await signIn("admin");
		const start = (await post(jar, "/me/second-factor/webauthn/start")).json();
		expect(start.rp.id).toBe(new URL(PUBLIC_URL).hostname);
		expect(start.authenticatorSelection.userVerification).toBe("preferred");
		const done = await post(jar, "/me/second-factor/webauthn", {
			credential: key.register(start),
		});
		expect(done.json().recoveryCodes).toHaveLength(10);
		expect((await get(jar, "/me/settings")).statusCode).toBe(200);
		expect((await get(jar, "/me/second-factor")).json().factors).toMatchObject([
			{ kind: "webauthn", label: "Passkey" },
		]);

		const next = await signIn("admin");
		expect((await get(next, "/auth/me")).json().secondFactor).toBe("verify");
		expect((await passkeySignIn(next, key)).statusCode).toBe(204);
		expect((await get(next, "/auth/me")).json().secondFactor).toBeNull();

		expect((await auditRows("auth.second_factor_enrolled"))[0]?.metadata).toMatchObject(
			{
				kind: "webauthn",
			},
		);
		expect((await auditRows("auth.second_factor_verified"))[0]?.metadata).toMatchObject(
			{
				kind: "webauthn",
				method: "webauthn",
			},
		);
	});

	test("a challenge answers once, and only its own ceremony", async () => {
		const key = new SoftPasskey(PUBLIC_URL);
		const jar = await signIn("admin");
		const start = (await post(jar, "/me/second-factor/webauthn/start")).json();
		const credential = key.register(start);
		expect(
			(await post(jar, "/me/second-factor/webauthn", { credential })).statusCode,
		).toBe(200);
		const again = await post(jar, "/me/second-factor/webauthn", { credential });
		expect(again.statusCode).toBe(400);
		expect(again.json().code).toBe("PASSKEY_EXPIRED");

		const next = await signIn("admin");
		const options = (
			await post(next, "/me/second-factor/webauthn/verify/start")
		).json();
		const answer = key.authenticate(options);
		const ok = await post(next, "/me/second-factor/webauthn/verify", {
			credential: answer,
		});
		expect(ok.statusCode).toBe(204);
		const other = await signIn("admin");
		const replayed = await post(other, "/me/second-factor/webauthn/verify", {
			credential: answer,
		});
		expect(replayed.json().code).toBe("PASSKEY_EXPIRED");
	});

	test("a copied key whose sign count went back is refused and audited", async () => {
		const key = new SoftPasskey(PUBLIC_URL);
		await enrolPasskey(await signIn("admin"), key);
		expect((await passkeySignIn(await signIn("admin"), key)).statusCode).toBe(204);
		key.counter = 0;
		const jar = await signIn("admin");
		const refused = await passkeySignIn(jar, key);
		expect(refused.statusCode).toBe(403);
		expect(refused.json().code).toBe("WRONG_PASSKEY");
		expect((await get(jar, "/auth/me")).json().secondFactor).toBe("verify");
		expect((await auditRows("auth.second_factor_failed"))[0]?.metadata).toMatchObject({
			kind: "webauthn",
			reason: "cloned",
		});
	});

	test("a passkey from another site is refused", async () => {
		const key = new SoftPasskey("https://evil.example");
		const jar = await signIn("admin");
		const start = (await post(jar, "/me/second-factor/webauthn/start")).json();
		const res = await post(jar, "/me/second-factor/webauthn", {
			credential: key.register(start),
		});
		expect(res.statusCode).toBe(403);
		expect((await get(jar, "/me/second-factor")).json().factors).toEqual([]);
	});

	test("an unverified session cannot add a passkey", async () => {
		await enrol(await signIn("admin"));
		const jar = await signIn("admin");
		expect((await post(jar, "/me/second-factor/webauthn/start")).statusCode).toBe(403);
		// It has no passkey to sign in with either.
		const start = await post(jar, "/me/second-factor/webauthn/verify/start");
		expect(start.json().code).toBe("NO_PASSKEY");
	});
});

dbDescribe("managing factors", () => {
	test("a factor can be renamed by its owner only", async () => {
		const jar = await signIn("admin");
		await enrol(jar);
		const [factor] = (await get(jar, "/me/second-factor")).json().factors;
		const rename = (who: CookieJar, label: string) =>
			world.app.inject({
				method: "PATCH",
				url: `/me/second-factor/${factor.id}`,
				headers: csrfHeaders(who, PUBLIC_URL),
				payload: { label },
			});
		expect((await rename(jar, "  Work phone ")).statusCode).toBe(204);
		expect((await get(jar, "/me/second-factor")).json().factors[0].label).toBe(
			"Work phone",
		);
		expect((await rename(jar, "")).statusCode).toBe(400);
		expect((await rename(await signIn("alice"), "Mine")).statusCode).toBe(404);
	});

	test("new recovery codes replace the old ones", async () => {
		const jar = await signIn("admin");
		const { codes: old } = await enrol(jar);
		const res = await post(jar, "/me/second-factor/recovery-codes");
		expect(res.statusCode).toBe(200);
		expect(res.headers["cache-control"]).toBe("no-store");
		const fresh: string[] = res.json().recoveryCodes;
		expect(fresh).toHaveLength(10);
		expect(fresh).not.toContain(old[0]);
		expect(await auditRows("auth.second_factor_recovery_codes_replaced")).toHaveLength(
			1,
		);

		const next = await signIn("admin");
		const stale = await post(next, "/me/second-factor/verify", { code: old[0] });
		expect(stale.statusCode).toBe(403);
		const ok = await post(next, "/me/second-factor/verify", { code: fresh[0] });
		expect(ok.statusCode).toBe(204);
		expect(JSON.stringify(lines)).not.toContain(fresh[1]);
	});

	test("an unverified session cannot make new recovery codes", async () => {
		await enrol(await signIn("admin"));
		const jar = await signIn("admin");
		const res = await post(jar, "/me/second-factor/recovery-codes");
		expect(res.json().code).toBe("SECOND_FACTOR_REQUIRED");
	});

	test("removal records the kind", async () => {
		const jar = await signIn("admin");
		await enrol(jar);
		await enrolPasskey(jar, new SoftPasskey(PUBLIC_URL));
		const passkey = (await get(jar, "/me/second-factor"))
			.json()
			.factors.find((f: { kind: string }) => f.kind === "webauthn");
		const res = await world.app.inject({
			method: "DELETE",
			url: `/me/second-factor/${passkey.id}`,
			headers: csrfHeaders(jar, PUBLIC_URL),
		});
		expect(res.statusCode).toBe(204);
		expect((await auditRows("auth.second_factor_removed"))[0]?.metadata).toMatchObject({
			kind: "webauthn",
		});
	});
});

dbDescribe("a course launch into a local-password account", () => {
	/** Lena enrolled, plus a launch session into her account as a linked course identity starts. */
	async function launched(): Promise<{ jar: CookieJar; factorId: string }> {
		const own = await signIn("lena");
		await enrol(own);
		const [factor] = (await get(own, "/me/second-factor")).json().factors;
		const row = await world.db
			.selectFrom("users")
			.select("id")
			.where("email", "=", "lena@example.edu")
			.executeTakeFirstOrThrow();
		const session = await createSession(world.db, row.id, 3600, {
			method: "lti",
			courseUserId: null,
		});
		const jar = new CookieJar();
		jar.capture(`portikus_session=${session.token}`);
		return { jar, factorId: factor.id };
	}

	function refusedAsLaunch(res: { statusCode: number; json: () => { code: string } }) {
		expect(res.statusCode).toBe(403);
		expect(res.json().code).toBe("FORBIDDEN");
	}

	test("cannot remove the account's factors, even the last one", async () => {
		const { jar, factorId } = await launched();
		refusedAsLaunch(
			await world.app.inject({
				method: "DELETE",
				url: `/me/second-factor/${factorId}`,
				headers: csrfHeaders(jar, PUBLIC_URL),
			}),
		);
		const left = await world.db
			.selectFrom("user_second_factors")
			.select("id")
			.execute();
		expect(left).toHaveLength(1);
	});

	test("cannot add a factor, rename one, or make new recovery codes", async () => {
		const { jar, factorId } = await launched();
		refusedAsLaunch(await post(jar, "/me/second-factor/totp/start"));
		refusedAsLaunch(
			await post(jar, "/me/second-factor/totp", { token: "x", code: "1" }),
		);
		refusedAsLaunch(await post(jar, "/me/second-factor/webauthn/start"));
		refusedAsLaunch(await post(jar, "/me/second-factor/recovery-codes"));
		refusedAsLaunch(
			await world.app.inject({
				method: "PATCH",
				url: `/me/second-factor/${factorId}`,
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { label: "Attacker" },
			}),
		);
	});
});

/**
 * Once the account's count refuses, a recovery code or a passkey still gets
 * through, counted per session in memory, with no receipt (ADR 0053).
 */
dbDescribe("past a refused count", () => {
	const RECOVERY_SHAPED = "AAAA-BBBB-CCCC-DDDD";

	test("after thirty wrong codes in a day, a recovery code still signs in and gives nothing back", async () => {
		const first = await signIn("admin");
		const { secret, codes } = await enrol(first);
		const attacker = await signIn("admin");
		const holder = await signIn("admin");
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"], now: start });
		try {
			await spendTheDay(attacker, start, [holder]);
			const refused = await post(holder, "/me/second-factor/verify", {
				code: totpCode(secret, totpStep(Date.now())),
			});
			expect(refused.statusCode).toBe(429);
			expect(refused.json().message).toBe(
				"Too many wrong codes today. You can still sign in with a recovery code.",
			);
			const ok = await post(holder, "/me/second-factor/verify", { code: codes[0] });
			expect(ok.statusCode).toBe(204);
			expect((await get(holder, "/auth/me")).json().secondFactor).toBeNull();
			// Nothing was given back: an app code is still refused for the day.
			const later = await signIn("admin");
			const still = await post(later, "/me/second-factor/verify", {
				code: totpCode(secret, totpStep(Date.now()) + 1),
			});
			expect(still.statusCode).toBe(429);
		} finally {
			vi.useRealTimers();
		}
		const verified = await auditRows("auth.second_factor_verified");
		expect(verified.at(-1)?.metadata).toMatchObject({
			method: "recovery_code",
			bypass: true,
		});
	});

	test("an app code is never checked past a refused count, even a right one", async () => {
		const first = await signIn("admin");
		const { secret } = await enrol(first);
		const jar = await signIn("admin");
		for (let i = 0; i < 10; i++) {
			await post(jar, "/me/second-factor/verify", { code: "WRONG-CODE" });
		}
		const right = await post(jar, "/me/second-factor/verify", {
			code: totpCode(secret, totpStep(Date.now()) + 1),
		});
		expect(right.statusCode).toBe(429);
		expect((await get(jar, "/auth/me")).json().secondFactor).toBe("verify");
	});

	test("wrong recovery codes are audited, ten per session, and another session keeps its own", async () => {
		const first = await signIn("admin");
		const { codes } = await enrol(first);
		const attacker = await signIn("admin");
		for (let i = 0; i < 10; i++) {
			await post(attacker, "/me/second-factor/verify", { code: "WRONG-CODE" });
		}
		const before = (await auditRows("auth.second_factor_failed")).length;
		for (let i = 0; i < 10; i++) {
			const res = await post(attacker, "/me/second-factor/verify", {
				code: RECOVERY_SHAPED,
			});
			expect(res.statusCode).toBe(403);
			expect(res.json().code).toBe("WRONG_CODE");
		}
		const failed = await auditRows("auth.second_factor_failed");
		expect(failed).toHaveLength(before + 10);
		expect(failed.at(-1)?.metadata).toMatchObject({ bypass: true });

		// The attacker's session has used its ten; even a right code is refused there.
		const spent = await post(attacker, "/me/second-factor/verify", { code: codes[0] });
		expect(spent.statusCode).toBe(429);
		expect(spent.json().code).toBe("RATE_LIMITED");
		expect(Number(spent.headers["retry-after"])).toBeGreaterThan(0);

		// The holder's own session is not locked out by it.
		const holder = await signIn("admin");
		const ok = await post(holder, "/me/second-factor/verify", { code: codes[0] });
		expect(ok.statusCode).toBe(204);
	});

	test("a passkey still signs in after thirty wrong codes in a day", async () => {
		const key = new SoftPasskey(PUBLIC_URL);
		await enrolPasskey(await signIn("admin"), key);
		const attacker = await signIn("admin");
		const holder = await signIn("admin");
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"], now: start });
		try {
			await spendTheDay(attacker, start, [holder]);
			expect((await passkeySignIn(holder, key)).statusCode).toBe(204);
		} finally {
			vi.useRealTimers();
		}
		expect((await get(holder, "/auth/me")).json().secondFactor).toBeNull();
		expect(
			(await auditRows("auth.second_factor_verified")).at(-1)?.metadata,
		).toMatchObject({ method: "webauthn", bypass: true });
	});

	test("when the counts cannot be kept, a code is refused with 503 SERVICE_BUSY", async () => {
		const first = await signIn("admin");
		const { secret } = await enrol(first);
		const jar = await signIn("admin");
		await sql`alter table signin_counters rename to signin_counters_away`.execute(
			world.db,
		);
		try {
			const res = await post(jar, "/me/second-factor/verify", {
				code: totpCode(secret, totpStep(Date.now()) + 1),
			});
			expect(res.statusCode).toBe(503);
			expect(res.json().code).toBe("SERVICE_BUSY");
		} finally {
			await sql`alter table signin_counters_away rename to signin_counters`.execute(
				world.db,
			);
		}
		expect((await get(jar, "/auth/me")).json().secondFactor).toBe("verify");
		expect(lines.some((l) => l.msg === "sign-in counter store failed")).toBe(true);
	});
});

/**
 * Passing the second-factor gate gives the session a new ID, and the cookie
 * from before stops working (SPEC.md section 5.3).
 */
dbDescribe("a new session ID at the second-factor gate", () => {
	/** A jar holding the same cookies as this one does now. */
	function copyOf(jar: CookieJar): CookieJar {
		const copy = new CookieJar();
		copy.capture(jar.cookieHeader().split("; "));
		return copy;
	}

	async function expectReplaced(before: CookieJar, after: CookieJar): Promise<void> {
		expect(after.cookieHeader()).not.toBe(before.cookieHeader());
		expect((await get(before, "/auth/me")).statusCode).toBe(401);
		const me = await get(after, "/auth/me");
		expect(me.statusCode).toBe(200);
		expect(me.json().secondFactor).toBeNull();
	}

	test("enrolling at the gate replaces the session ID", async () => {
		const jar = await signIn("admin");
		const before = copyOf(jar);
		await enrol(jar);
		await expectReplaced(before, jar);
	});

	test("a code at the gate replaces the session ID", async () => {
		const { secret } = await enrol(await signIn("admin"));
		const jar = await signIn("admin");
		const before = copyOf(jar);
		const res = await post(jar, "/me/second-factor/verify", {
			code: totpCode(secret, totpStep(Date.now()) + 1),
		});
		expect(res.statusCode).toBe(204);
		await expectReplaced(before, jar);
	});

	test("a passkey at the gate replaces the session ID", async () => {
		const key = new SoftPasskey(PUBLIC_URL);
		await enrolPasskey(await signIn("admin"), key);
		const jar = await signIn("admin");
		const before = copyOf(jar);
		expect((await passkeySignIn(jar, key)).statusCode).toBe(204);
		await expectReplaced(before, jar);
	});

	test("a factor added after the gate keeps the session ID", async () => {
		const jar = await signIn("admin");
		await enrol(jar);
		const before = copyOf(jar);
		await enrolPasskey(jar, new SoftPasskey(PUBLIC_URL));
		expect(jar.cookieHeader()).toBe(before.cookieHeader());
		expect((await get(before, "/auth/me")).statusCode).toBe(200);
	});
});

dbDescribe("one enrolment makes one factor (SPEC.md sections 5.3 and 24.13)", () => {
	async function started(jar: CookieJar) {
		const { token, secret } = (await post(jar, "/me/second-factor/totp/start")).json();
		return { token: token as string, secret: base32Decode(secret) };
	}

	async function storedCounts() {
		const factors = await world.db
			.selectFrom("user_second_factors")
			.select("id")
			.execute();
		const codes = await world.db
			.selectFrom("user_recovery_codes")
			.select("code_hash")
			.execute();
		return { factors: factors.length, codes: codes.length };
	}

	test("parallel TOTP confirmations enroll exactly one factor", async () => {
		const jar = await signIn("admin");
		const { token, secret } = await started(jar);
		const payload = { token, code: totpCode(secret, totpStep(Date.now())) };
		const headers = csrfHeaders(jar, PUBLIC_URL);
		const results = await Promise.all(
			[0, 1, 2].map(() =>
				world.app.inject({
					method: "POST",
					url: "/me/second-factor/totp",
					headers,
					payload,
				}),
			),
		);
		const won = results.filter((r) => r.statusCode === 200);
		expect(won).toHaveLength(1);
		expect(await storedCounts()).toEqual({ factors: 1, codes: 10 });
		// The winner's codes are the ones stored.
		const ok = await post(await signIn("admin"), "/me/second-factor/verify", {
			code: won[0]?.json().recoveryCodes[0],
		});
		expect(ok.statusCode).toBe(204);
	});

	test("a confirmed enrollment token cannot be reused", async () => {
		const jar = await signIn("admin");
		const { token, secret } = await started(jar);
		const step = totpStep(Date.now());
		const first = await post(jar, "/me/second-factor/totp", {
			token,
			code: totpCode(secret, step),
		});
		expect(first.statusCode).toBe(200);
		const again = await post(jar, "/me/second-factor/totp", {
			token,
			code: totpCode(secret, step + 1),
		});
		expect(again.statusCode).toBe(400);
		expect(await storedCounts()).toEqual({ factors: 1, codes: 10 });
	});
});

dbDescribe(
	"an enrolment whose session ends meanwhile writes nothing (SPEC.md section 5.3)",
	() => {
		async function sessionIds(): Promise<string[]> {
			const rows = await world.db.selectFrom("sessions").select("id").execute();
			return rows.map((r) => r.id);
		}

		async function storedFactors() {
			const factors = await world.db
				.selectFrom("user_second_factors")
				.select("id")
				.execute();
			const codes = await world.db
				.selectFrom("user_recovery_codes")
				.select("code_hash")
				.execute();
			return { factors: factors.length, codes: codes.length };
		}

		test("a session ended while the confirmation waits on the account lock is refused", async () => {
			const jar = await signIn("admin");
			const mine = await sessionIds();
			const start = (await post(jar, "/me/second-factor/totp/start")).json();
			const secret = base32Decode(start.secret);
			const other = await signIn("admin");
			const id = (await get(jar, "/auth/me")).json().id as string;
			const held = await holdOpen(async (trx) => {
				await trx
					.selectFrom("users")
					.select("id")
					.where("id", "=", id)
					.forUpdate()
					.execute();
			});
			const confirming = world.app.inject({
				method: "POST",
				url: "/me/second-factor/totp",
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { token: start.token, code: totpCode(secret, totpStep(Date.now())) },
			});
			try {
				await expect.poll(() => someoneWaits(world.db)).toBe(true);
				await world.db.deleteFrom("sessions").where("id", "in", mine).execute();
			} finally {
				await held.commit();
			}
			const res = await confirming;
			expect(res.statusCode).toBe(401);
			expect(await storedFactors()).toEqual({ factors: 0, codes: 0 });
			expect(await auditActions()).not.toContain("auth.second_factor_enrolled");
			expect((await get(other, "/auth/me")).statusCode).toBe(200);
		});

		test("a session another transaction is deleting, not yet committed, does not enrol", async () => {
			const jar = await signIn("admin");
			const mine = await sessionIds();
			const start = (await post(jar, "/me/second-factor/totp/start")).json();
			const secret = base32Decode(start.secret);
			const other = await signIn("admin");
			// "End every session" deletes sessions without taking the account's lock.
			const held = await holdOpen(async (trx) => {
				await trx.deleteFrom("sessions").where("id", "in", mine).execute();
			});
			const confirming = world.app.inject({
				method: "POST",
				url: "/me/second-factor/totp",
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { token: start.token, code: totpCode(secret, totpStep(Date.now())) },
			});
			try {
				await expect.poll(() => someoneWaits(world.db)).toBe(true);
			} finally {
				await held.commit();
			}
			const res = await confirming;
			expect(res.statusCode).toBe(401);
			expect(await storedFactors()).toEqual({ factors: 0, codes: 0 });
			expect(await auditActions()).not.toContain("auth.second_factor_enrolled");
			expect((await get(other, "/auth/me")).statusCode).toBe(200);
		});

		test("two gate sessions confirming at once leave exactly one factor", async () => {
			const first = await signIn("admin");
			const second = await signIn("admin");
			const confirm = async (jar: CookieJar) => {
				const start = (await post(jar, "/me/second-factor/totp/start")).json();
				const secret = base32Decode(start.secret);
				return () =>
					world.app.inject({
						method: "POST",
						url: "/me/second-factor/totp",
						headers: csrfHeaders(jar, PUBLIC_URL),
						payload: {
							token: start.token,
							code: totpCode(secret, totpStep(Date.now())),
						},
					});
			};
			const sends = [await confirm(first), await confirm(second)];
			const results = await Promise.all(sends.map((send) => send()));
			expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401]);
			expect(await storedFactors()).toEqual({ factors: 1, codes: 10 });
			const enrolled = (await auditActions()).filter(
				(a) => a === "auth.second_factor_enrolled",
			);
			expect(enrolled).toHaveLength(1);
			// The winner's codes are the ones stored.
			const won = results.find((r) => r.statusCode === 200);
			const ok = await post(await signIn("admin"), "/me/second-factor/verify", {
				code: won?.json().recoveryCodes[0],
			});
			expect(ok.statusCode).toBe(204);
		});
	},
);

dbDescribe("a second-factor change cleans up the account (SPEC.md section 5.3)", () => {
	async function userId(jar: CookieJar): Promise<string> {
		return (await get(jar, "/auth/me")).json().id;
	}

	/** Another signed-in session and a live reset link, which the change must end. */
	async function bystanders(id: string) {
		const other = await signIn("admin");
		const link = await world.db
			.insertInto("account_email_tokens")
			.values({
				user_id: id,
				purpose: "reset",
				token_hash: crypto.randomUUID(),
				created_by: null,
				expires_at: new Date(Date.now() + 30 * 60_000),
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		return { other, linkId: link.id };
	}

	async function expectCleaned(jar: CookieJar, other: CookieJar, linkId: string) {
		expect((await get(jar, "/auth/me")).statusCode).toBe(200);
		expect((await get(other, "/auth/me")).statusCode).toBe(401);
		const link = await world.db
			.selectFrom("account_email_tokens")
			.select("revoked_at")
			.where("id", "=", linkId)
			.executeTakeFirstOrThrow();
		expect(link.revoked_at).not.toBeNull();
	}

	test("adding a factor", async () => {
		const jar = await signIn("admin");
		await enrol(jar);
		const { other, linkId } = await bystanders(await userId(jar));
		await enrolPasskey(jar, new SoftPasskey(PUBLIC_URL));
		await expectCleaned(jar, other, linkId);
	});

	test("removing a factor", async () => {
		const jar = await signIn("admin");
		await enrol(jar);
		await enrolPasskey(jar, new SoftPasskey(PUBLIC_URL));
		const [first] = (await get(jar, "/me/second-factor")).json().factors;
		const { other, linkId } = await bystanders(await userId(jar));
		const res = await world.app.inject({
			method: "DELETE",
			url: `/me/second-factor/${first.id}`,
			headers: csrfHeaders(jar, PUBLIC_URL),
		});
		expect(res.statusCode).toBe(204);
		await expectCleaned(jar, other, linkId);
	});

	test("replacing the recovery codes", async () => {
		const jar = await signIn("admin");
		await enrol(jar);
		const { other, linkId } = await bystanders(await userId(jar));
		expect((await post(jar, "/me/second-factor/recovery-codes")).statusCode).toBe(200);
		await expectCleaned(jar, other, linkId);
	});

	test("a refused removal ends nothing", async () => {
		const jar = await signIn("admin");
		await enrol(jar);
		const [only] = (await get(jar, "/me/second-factor")).json().factors;
		const { other } = await bystanders(await userId(jar));
		const res = await world.app.inject({
			method: "DELETE",
			url: `/me/second-factor/${only.id}`,
			headers: csrfHeaders(jar, PUBLIC_URL),
		});
		expect(res.statusCode).toBe(409);
		expect((await get(other, "/auth/me")).statusCode).toBe(200);
	});
});
