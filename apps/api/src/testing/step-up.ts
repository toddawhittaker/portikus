import {
	base32Decode,
	CookieJar,
	csrfHeaders,
	loginAs,
	totpCode,
	totpStep,
} from "@portikus/auth/testing";
import type { StepUpPurpose } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { Kysely } from "kysely";
import { PUBLIC_URL } from "./test-support.js";

/**
 * Test helpers for the step-up proof (SPEC.md section 5.3). The mock
 * provider's `admin` is a Dex local password, so its sessions owe proofs
 * once it has a second factor.
 */

export interface LocalAdministrator {
	jar: CookieJar;
	id: string;
	/** Unused recovery codes, each good for one proof. */
	codes: string[];
}

/** A state-changing request from a signed-in browser. */
export async function sendAs(
	app: FastifyInstance,
	jar: CookieJar,
	method: "POST" | "PUT" | "PATCH" | "DELETE",
	url: string,
	payload: unknown = {},
): Promise<LightMyRequestResponse> {
	const res = await app.inject({
		method,
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: payload as object,
	});
	// Like a browser, keep the new cookie a gate or step-up sets.
	jar.capture(res);
	return res;
}

/** Sign in as the local-password `admin`, enrol an authenticator and make it an administrator. */
export async function localAdministrator(
	app: FastifyInstance,
	db: Kysely<Database>,
	jar = new CookieJar(),
): Promise<LocalAdministrator> {
	await loginAs(app, "admin", jar);
	const start = await sendAs(app, jar, "POST", "/me/second-factor/totp/start");
	const secret = base32Decode(start.json().secret);
	const done = await sendAs(app, jar, "POST", "/me/second-factor/totp", {
		token: start.json().token,
		code: totpCode(secret, totpStep(Date.now())),
		label: "Phone",
	});
	if (done.statusCode !== 200) throw new Error(`enrolment failed: ${done.body}`);
	const me = await app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	const id = me.json().id as string;
	await db
		.updateTable("users")
		.set({ role: "administrator", granted_role: "administrator" })
		.where("id", "=", id)
		.execute();
	return { jar, id, codes: done.json().recoveryCodes as string[] };
}

/** Age every session's last proof of this account, past the window by default. */
export async function ageProof(
	db: Kysely<Database>,
	userId: string,
	minutesAgo = 31,
): Promise<void> {
	await db
		.updateTable("sessions")
		.set({ second_factor_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() })
		.where("user_id", "=", userId)
		.execute();
}

/** Make a step-up proof with the next recovery code, optionally for an every-time purpose. */
export async function proveStepUp(
	app: FastifyInstance,
	admin: LocalAdministrator,
	purpose?: StepUpPurpose,
): Promise<LightMyRequestResponse> {
	const code = admin.codes.shift();
	if (code === undefined) throw new Error("no recovery codes left");
	const res = await sendAs(app, admin.jar, "POST", "/me/step-up", {
		code,
		...(purpose === undefined ? {} : { purpose }),
	});
	if (res.statusCode !== 200) throw new Error(`step-up failed: ${res.body}`);
	return res;
}
